/**
 * A plain use of a door (`interact`, `CMSG_GAMEOBJ_USE`) is answered with how
 * the door stands after it, as every client in range is sent its state
 * (`goState`), and when it closes again: the door's auto-close time, from the
 * template data the game object query answer carries (index 2 for a door or a
 * button). The core toggles a door at rest on a use and puts it back after
 * that time (`GameObject::UseDoorOrButton`). Frames are hand-written from
 * module/PROTOCOL.md's tables; names and ids are invented.
 */
import { describe, expect, test } from "bun:test";

import { connect, type WrathClient } from "../src/client";
import { parseEventFrame } from "../src/protocol";
import { StateCache } from "../src/state";
import { frames, loginSequence, selfCreate } from "./fixtures";
import { startStub, type StubServer } from "./server";

const TS = 1_700_000_000_000;
const frame = (seq: number, opcode: string, data: unknown) => ({ seq, opcode, opcodeId: 0x100, ts: TS + seq, data });
const push = (stub: StubServer, f: unknown) => stub.push(JSON.stringify(f));

const DOOR_GUID = "17370386827624601";
const DOOR_ENTRY = 40211;

/** A template's 24 data fields with the auto-close time at index 2. */
const data = (autoCloseMs: number) => [0, 0, autoCloseMs, ...Array<number>(21).fill(0)];

/** The door within reach, at `goState` 1 (shut) unless said otherwise. */
const doorCreate = (goState = 1, goType = 0, goFlags = 0x20) =>
  frame(20, "SMSG_UPDATE_OBJECT", {
    blocks: 1,
    objects: [
      {
        update: "create",
        guid: DOOR_GUID,
        objectType: "gameObject",
        pos: { x: -1233, y: 987.25, z: 42.125, o: 0 },
        fields: { entry: DOOR_ENTRY, goType, goFlags, goState },
      },
    ],
  });
const doorQuery = (extra: Record<string, unknown> = { data: data(3000) }, type = 0) =>
  frame(21, "SMSG_GAMEOBJECT_QUERY_RESPONSE", { entry: DOOR_ENTRY, found: true, name: "Ember Gate", type, displayId: 413, castBarCaption: "", ...extra });
const doorState = (seq: number, goState: number) =>
  frame(seq, "SMSG_UPDATE_OBJECT", { blocks: 1, objects: [{ update: "values", guid: DOOR_GUID, fields: { goState } }] });
const party = frame(22, "SMSG_GROUP_LIST", {
  groupType: 0,
  left: false,
  raid: false,
  subGroup: 0,
  memberFlags: 0,
  roles: 0,
  groupGuid: "1",
  counter: 1,
  leaderGuid: "7",
  members: [{ name: "Brannoc", guid: "41", online: true, subGroup: 0, flags: 0, roles: 0 }],
});

async function inWorld(stub: StubServer, lastSeq: number): Promise<WrathClient> {
  const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
  await client.createSession({ character: "Fenwick" });
  await client.events.waitFor((e) => e.seq === lastSeq, { timeout: 2000 });
  return client;
}

async function untilAction(stub: StubServer, action: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (stub.actions.some((a) => a.action === action)) return;
    await Bun.sleep(5);
  }
  throw new Error(`stub never saw action ${action}`);
}

/** `interact` on the door in a world of `world`, the server answering the use with `after` (no state change when undefined). */
async function use(world: unknown[], after?: number) {
  const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate, ...(world as never[])]) });
  const last = (world[world.length - 1] as { seq: number }).seq;
  const client = await inWorld(stub, last);
  const pending = client.interact(DOOR_GUID);
  await untilAction(stub, "interact");
  if (after !== undefined) push(stub, doorState(90, after));
  const r = await pending;
  const hints = client.drainActionHints();
  client.close();
  await stub.stop();
  return { r, hints };
}

describe("interact on a door says how it stands after the use", () => {
  test("a shut door opens: open, its auto-close time, and a note to go through at once", async () => {
    const { r, hints } = await use([doorCreate(), doorQuery()], 0);
    expect(r).toEqual({
      ok: true,
      action: "interact",
      open: true,
      autoCloseMs: 3000,
      note: '"Ember Gate" is open now; it closes again on its own after 3s, so go through at once',
    });
    // A success: nothing is tallied as a failed call's hint.
    expect(hints).toEqual([]);
  });

  test("in a party, the note says whoever is not through by then finds it shut again", async () => {
    const { r } = await use([doorCreate(), doorQuery(), party], 0);
    expect(r).toMatchObject({
      open: true,
      note:
        '"Ember Gate" is open now; it closes again on its own after 3s, so go through at once; ' +
        "anyone in your party not through by then finds it shut again",
    });
  });

  test("a door that stands open at rest is shut by the use, and opens again after its time", async () => {
    const { r } = await use([doorCreate(0), doorQuery()], 1);
    expect(r).toMatchObject({ open: false, autoCloseMs: 3000, note: 'your use shut "Ember Gate"; it opens again on its own after 3s' });
  });

  test("a door a use already holds open does not change: said as open already", async () => {
    const { r } = await use([doorCreate(0), doorQuery()]);
    expect(r).toMatchObject({ open: true, note: '"Ember Gate" is open already, and your use changed nothing; go through before it closes again' });
  });

  test("a shut door that stays shut: said as still closed", async () => {
    const { r } = await use([doorCreate(), doorQuery()]);
    expect(r).toMatchObject({ open: false, note: '"Ember Gate" still shows closed after your use; find what opens it' });
  });

  test("an auto-close time of 0 is never: open, and nothing about closing", async () => {
    const { r } = await use([doorCreate(), doorQuery({ data: data(0) })], 0);
    expect(r).toMatchObject({ open: true, autoCloseMs: 0, note: '"Ember Gate" is open now' });
  });

  test("with no template data the time is not claimed", async () => {
    const { r } = await use([doorCreate(), doorQuery({})], 0);
    expect(r).toMatchObject({ open: true, note: '"Ember Gate" is open now; it closes again on its own after a few seconds, so go through at once' });
    expect(r).not.toHaveProperty("autoCloseMs");
  });
});

describe("a game object template's auto-close time", () => {
  const fold = (type: number, extra: Record<string, unknown>) => {
    // Through the wire schema, as the module serves it.
    const parsed = parseEventFrame(JSON.stringify(frame(1, "SMSG_GAMEOBJECT_QUERY_RESPONSE", { entry: 7, found: true, name: "Thing", type, ...extra })));
    if (!parsed.ok) throw new Error(parsed.error);
    const cache = new StateCache();
    cache.apply(parsed.event);
    return cache.gameObjects.get(7)!.value;
  };

  test("a door's and a button's are data index 2, in ms", () => {
    expect(fold(0, { data: data(2500) }).autoCloseMs).toBe(2500);
    expect(fold(1, { data: data(4000) }).autoCloseMs).toBe(4000);
  });

  test("another type, or an answer without data, has none", () => {
    expect(fold(3, { data: data(2500) })).not.toHaveProperty("autoCloseMs");
    expect(fold(0, {})).not.toHaveProperty("autoCloseMs");
  });
});

describe("a move stopped at a shut door says when it closes again", () => {
  test("the door hint's plain case carries the auto-close time", async () => {
    const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate, doorCreate(), doorQuery()]) });
    const client = await inWorld(stub, 21);
    const pending = client.moveTo({ x: -1220, y: 987, z: 42 });
    await untilAction(stub, "move_to");
    const door = { guid: DOOR_GUID, entry: DOOR_ENTRY, x: -1233, y: 987.25, z: 42.125 };
    push(stub, frame(90, "WB_MOVE_RESULT", { moveId: 1, status: "path_incomplete", pos: { x: -1234.5, y: 987.25, z: 42.125, o: 0 }, reachedPos: { x: -1234, y: 987.25, z: 42.125 }, door }));
    const r = await pending;
    expect(r.hint).toEndWith(`Open it with interact("${DOOR_GUID}") (it closes again after 3s), or find what opens it.`);
    client.close();
    await stub.stop();
  });
});

describe("a door held open by an earlier use", () => {
  test("is answered at once from the state the client holds: open, and the use changed nothing", async () => {
    // GO_FLAG_IN_USE (0x01) on an open door: the core ignores a use until its auto-close time resets it.
    const started = Date.now();
    const { r } = await use([doorCreate(0, 0, 0x21), doorQuery()]);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(r).toMatchObject({
      open: true,
      autoCloseMs: 3000,
      note: '"Ember Gate" is open already, held by an earlier use, so your use changed nothing; go through before it closes again',
    });
  });
});

describe("interact on a button says how it stands after the use", () => {
  const button = (goState = 1, goFlags = 0x20) => [doorCreate(goState, 1, goFlags), doorQuery({ data: data(3000) }, 1)];

  test("pressed: open, and when it resets", async () => {
    const { r } = await use(button(), 0);
    expect(r).toMatchObject({ open: true, autoCloseMs: 3000, note: '"Ember Gate" is pressed now; it resets on its own after 3s' });
  });

  test("held pressed by an earlier use: answered at once", async () => {
    const { r } = await use(button(0, 0x21));
    expect(r).toMatchObject({ open: true, note: '"Ember Gate" is pressed already, held by an earlier use, so your use changed nothing' });
  });

  test("unpressed and unchanged: said as such", async () => {
    const { r } = await use(button());
    expect(r).toMatchObject({ open: false, note: '"Ember Gate" still shows unpressed after your use' });
  });
});

describe("a door's or a button's row carries open", () => {
  const rowAfter = async (world: unknown[]) => {
    const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate, ...(world as never[])]) });
    const client = await inWorld(stub, (world[world.length - 1] as { seq: number }).seq);
    const row = client.state.units({ type: "gameObject" }).find((u) => u.guid === DOOR_GUID);
    client.close();
    await stub.stop();
    return row;
  };

  test("a shut door reads false, an open one true, a pressed button true", async () => {
    expect((await rowAfter([doorCreate(1), doorQuery()]))?.open).toBe(false);
    expect((await rowAfter([doorCreate(0), doorQuery()]))?.open).toBe(true);
    expect((await rowAfter([doorCreate(0, 1), doorQuery({}, 1)]))?.open).toBe(true);
  });

  test("anything else, or a door whose state was not seen, has none", async () => {
    expect((await rowAfter([doorCreate(1, 3), doorQuery({}, 3)]))?.open).toBeUndefined();
    const unseen = frame(20, "SMSG_UPDATE_OBJECT", {
      blocks: 1,
      objects: [{ update: "create", guid: DOOR_GUID, objectType: "gameObject", pos: { x: -1233, y: 987.25, z: 42.125, o: 0 }, fields: { entry: DOOR_ENTRY, goType: 0 } }],
    });
    expect((await rowAfter([unseen, doorQuery()]))?.open).toBeUndefined();
  });
});
