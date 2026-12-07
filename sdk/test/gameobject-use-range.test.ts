/**
 * A plain use of a game object (`interact`, `CMSG_GAMEOBJ_USE`) that the
 * server would ignore for range is refused locally as `too_far`, nothing
 * sent, where it used to ack `ok` while nothing happened in the world. The
 * core measures a use by the object's model box grown by the type's
 * interaction distance and the player's combat reach (`GameObject::
 * IsInRange3d`); the cache does not hold the box, so only a use past the
 * farthest any model of the type reaches is refused. Frames
 * are hand-written from module/PROTOCOL.md's tables; names and ids are
 * invented.
 */
import { describe, expect, test } from "bun:test";

import { connect, type WrathClient } from "../src/client";
import { frames, loginSequence, SELF_GUID, selfCreate } from "./fixtures";
import { startStub, type StubServer } from "./server";

const TS = 1_700_000_000_000;
const frame = (seq: number, opcode: string, data: unknown) => ({ seq, opcode, opcodeId: 0x100, ts: TS + seq, data });
const json = (body: unknown, status: number) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** The login position, `selfCreate`'s. */
const AT = { x: -1234.5, y: 987.25, z: 42.125 };
const GO_GUID = "17370386827624777";
const GO_ENTRY = 40777;

const selfScale = (scale: number | undefined) =>
  frame(18, "SMSG_UPDATE_OBJECT", { blocks: 1, objects: [{ update: "values", guid: SELF_GUID, fields: scale === undefined ? {} : { scale } }] });

/** A game object `dx` yards east of the login position, of type `goType`, with its scale and flags. */
const objectAt = (dx: number, goType: number, name: string, extra: { scale?: number; goFlags?: number } = { scale: 1 }) => [
  frame(20, "SMSG_UPDATE_OBJECT", {
    blocks: 1,
    objects: [
      {
        update: "create",
        guid: GO_GUID,
        objectType: "gameObject",
        pos: { x: AT.x + dx, y: AT.y, z: AT.z, o: 0 },
        fields: { entry: GO_ENTRY, goType, ...extra },
      },
    ],
  }),
  frame(21, "SMSG_GAMEOBJECT_QUERY_RESPONSE", { entry: GO_ENTRY, found: true, name, type: goType, displayId: 9, castBarCaption: "" }),
];

async function inWorld(stub: StubServer): Promise<WrathClient> {
  const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
  await client.createSession({ character: "Fenwick" });
  await client.events.waitFor((e) => e.seq === 21, { timeout: 2000 });
  return client;
}

const world = (dx: number, goType: number, name: string, opts?: { self?: number | undefined; go?: { scale?: number; goFlags?: number } }) =>
  frames([...loginSequence, selfCreate, selfScale(opts && "self" in opts ? opts.self : 1), ...objectAt(dx, goType, name, opts?.go)]);

describe("interact past the reach the server measures a use by", () => {
  test("a gate far past any door's model is too_far, nothing sent, with the reach of a door", async () => {
    const stub = startStub({ onConnect: () => world(500, 0, "Iron Portcullis") });
    const client = await inWorld(stub);
    const hint = "the Iron Portcullis is 500y away — interact range is ~7y; moveTo it first";
    expect(await client.interact(GO_GUID)).toEqual({ ok: false, status: "too_far", distance: 500, hint });
    expect(stub.actions.filter((a) => a.action === "interact")).toEqual([]);
    expect(client.drainActionHints()).toMatchObject([{ action: "interact", status: "too_far", hint }]);
    client.close();
    await stub.stop();
  });

  test("a wide gate is used from 9y of its origin, where its model's box reaches", async () => {
    const stub = startStub({ onConnect: () => world(9, 0, "Iron Portcullis") });
    const client = await inWorld(stub);
    expect(await client.interact("Iron Portcullis")).toMatchObject({ ok: true, action: "interact" });
    expect(stub.actions.map((a) => a.action)).toEqual(["interact"]);
    client.close();
    await stub.stop();
  });

  test("a button is judged by the largest button's model: used at 115y, too_far at 117y", async () => {
    for (const [dx, sent] of [
      [115, true],
      [117, false],
    ] as const) {
      const stub = startStub({ onConnect: () => world(dx, 1, "Rusty Lever") });
      const client = await inWorld(stub);
      const r = await client.interact(GO_GUID);
      if (sent) expect(r).toMatchObject({ ok: true, action: "interact" });
      else expect(r).toEqual({ ok: false, status: "too_far", distance: 117, hint: "the Rusty Lever is 117y away — interact range is ~7y; moveTo it first" });
      expect(stub.actions.some((a) => a.action === "interact")).toBe(sent);
      client.close();
      await stub.stop();
    }
  });

  test("a bigger object reaches further: a chair too_far at 20y is used from there at scale 4", async () => {
    for (const [scale, sent] of [
      [1, false],
      [4, true],
    ] as const) {
      const stub = startStub({ onConnect: () => world(20, 7, "Oak Bench", { self: 1, go: { scale } }) });
      const client = await inWorld(stub);
      expect(await client.interact(GO_GUID)).toMatchObject(sent ? { ok: true, action: "interact" } : { ok: false, status: "too_far", distance: 20 });
      expect(stub.actions.some((a) => a.action === "interact")).toBe(sent);
      client.close();
      await stub.stop();
    }
  });

  test("a type no template gives a model is not judged: the use goes out", async () => {
    const stub = startStub({ onConnect: () => world(500, 4, "Soul Anchor") });
    const client = await inWorld(stub);
    expect(await client.interact(GO_GUID)).toMatchObject({ ok: true, action: "interact" });
    client.close();
    await stub.stop();
  });

  test("a door flagged locked goes to the module, whose lock answer comes first", async () => {
    const stub = startStub({
      onConnect: () => world(24, 0, "Vault Door", { self: 1, go: { scale: 1, goFlags: 0x22 } }),
      failAction: (a) => (a === "interact" ? json({ ok: false, error: "locked", entry: GO_ENTRY, keys: [] }, 409) : undefined),
    });
    const client = await inWorld(stub);
    expect(await client.interact(GO_GUID)).toMatchObject({ ok: false, status: "locked" });
    expect(stub.actions.map((a) => a.action)).toEqual(["interact"]);
    client.close();
    await stub.stop();
  });

  test("with the character's own scale unobserved, the use goes out as before", async () => {
    const stub = startStub({ onConnect: () => world(500, 0, "Iron Portcullis", { self: undefined, go: { scale: 1 } }) });
    const client = await inWorld(stub);
    expect(await client.interact(GO_GUID)).toMatchObject({ ok: true, action: "interact" });
    client.close();
    await stub.stop();
  });
});
