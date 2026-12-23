import { describe, expect, test } from "bun:test";

import {
  connect,
  DROP_BLOCK_FRACTION,
  estimateFallDamage,
  FALL_MIN_DAMAGE_DIST,
  inventoryResultText,
  meshZHint,
  WrathRequestError,
  WrathTransportError,
} from "../src/client";
import { EventAbortedError, EventTimeoutError } from "../src/events";
import {
  addKill,
  attackStopped,
  BACKPACK_SLOT,
  BAG_GUID,
  BAG_SLOT,
  BAGGED_GUID,
  chatEcho,
  corpseQuery,
  corpseReclaimDelay,
  deathReleaseCleared,
  CREATURE_ENTRY,
  CREATURE_GUID,
  creatureCreate,
  creatureHealth,
  creatureMove,
  creatureOutOfRange,
  creatureQuery,
  frames,
  gossipWithQuests,
  inventoryChangeFailure,
  inventorySlot,
  inventorySlotCleared,
  inventorySlotMove,
  ITEM_ENTRY,
  ITEM_GUID,
  ITEM_GUID_HI,
  ITEM_GUID_LO,
  itemCreate,
  itemPushed,
  itemQuery,
  loginSequence,
  lootRelease,
  lootResponse,
  monsterMove,
  moveProgress,
  moveResult,
  newWorld,
  transferAborted,
  teleportAck,
  transferPending,
  offerReward,
  OTHER_QUEST_ID,
  playerCreate,
  playerName,
  PLAYER_GUID,
  QUEST_ID,
  questAccepted,
  questChained,
  questComplete,
  questDetails,
  questGiverList,
  questGiverStatus,
  questGiverStatusMultiple,
  questLogFull,
  questProgress,
  questQueryResponse,
  questRewarded,
  requestItems,
  SELF_GUID,
  selfArrived,
  selfCreate,
  selfHealth,
  selfProgress,
  swing,
  trainerBuyFailed,
  trainerBuySucceeded,
  trainerList,
  wornBagCreate,
  wornBagQuery,
  wornBagSlot,
  CHEST_GUID,
  lootError,
  castFailed,
  chestCreate,
  chestLootResponse,
  questAreasAnswer,
} from "./fixtures";
import { startStub, type StubServer } from "./server";

/** Resolve once the stub has recorded at least `n` actions (the SDK's requests are asynchronous). */
async function waitForActions(stub: { actions: { action: string }[] }, n: number, timeoutMs = 2000): Promise<{ action: string }[]> {
  const deadline = Date.now() + timeoutMs;
  while (stub.actions.length < n) {
    if (Date.now() > deadline) throw new Error(`stub saw ${stub.actions.length} actions, wanted ${n}`);
    await new Promise((r) => setTimeout(r, 5));
  }
  return stub.actions;
}

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("client: the happy path through the slice", () => {
  test("connect -> createSession -> say -> chat -> logout, with the cache following along", async () => {
    const stub = startStub({ onConnect: () => frames(loginSequence) });
    const client = await connect({ baseUrl: stub.baseUrl, token: "run-test", events: { reconnect: false } });

    const health = await client.health();
    expect(health.module).toBe("mod-wrathbench");

    const session = await client.createSession({ character: "Fenwick", race: 1, class: 1, gender: 0 });
    expect(session.inWorld).toBe(true);
    expect(session.guid).toBe("7");

    // The login events arrived while the POST was in flight; the cache has them.
    await client.events.waitForOpcode("SMSG_LOGIN_VERIFY_WORLD", { timeout: 2000 });
    expect(client.state.self.guid).toBe("7");
    expect(client.state.self.name).toBe("Fenwick");
    expect(client.state.self.level?.value).toBe(3);
    expect(client.state.self.position?.value.map).toBe(0);
    expect(client.state.characters?.value).toHaveLength(2);

    const ack = await client.say("ping from the fixture");
    expect(ack.action).toBe("say");
    stub.push(JSON.stringify(chatEcho));

    const entry = await client.waitForChat("ping from the fixture", { timeout: 2000 });
    expect(entry.senderGuid).toBe("7");
    expect(entry.seq).toBe(4);
    expect(client.state.chat.at(-1)?.message).toBe("ping from the fixture");

    const bye = await client.logout();
    expect(bye.ok).toBe(true);

    client.close();
    await stub.stop();
  });

  test("waitForChat accepts a predicate and can time out", async () => {
    const stub = startStub();
    const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
    const pending = client.waitForChat((e) => e.message.startsWith("ping"), { timeout: 1000 });
    stub.push(JSON.stringify(chatEcho));
    expect((await pending).message).toBe("ping from the fixture");

    await expect(client.waitForChat("never said", { timeout: 20 })).rejects.toBeInstanceOf(
      EventTimeoutError,
    );
    client.close();
    await stub.stop();
  });

  test("connect can skip the subscription for a health-only client", async () => {
    const stub = startStub();
    const client = await connect({ baseUrl: stub.baseUrl, token: "t", subscribeEvents: false });
    expect((await client.health()).ok).toBe(true);
    expect(client.events.connected).toBe(false);
    client.close();
    await stub.stop();
  });
});

describe("client: operator-bound account", () => {
  test("a bound account fills an omitted createSession account", async () => {
    const stub = startStub();
    const client = await connect({
      baseUrl: stub.baseUrl,
      token: "t",
      account: "RUNNER6",
      subscribeEvents: false,
    });
    // The RUNNER6→RUNNER defect: the model omits the account entirely.
    await client.createSession({ character: "Qwenlocal", race: 1, class: 2 });
    expect(stub.sessions).toHaveLength(1);
    expect(stub.sessions[0]?.account).toBe("RUNNER6");
    client.close();
    await stub.stop();
  });

  test("a bound account overrides an account the model typed", async () => {
    const stub = startStub();
    const client = await connect({
      baseUrl: stub.baseUrl,
      token: "t",
      account: "RUNNER6",
      subscribeEvents: false,
    });
    // The model should never pass an account; if it does, the bound one wins so
    // it cannot land on someone else's account by typing the default.
    await client.createSession({ character: "Qwenlocal", account: "RUNNER", race: 1, class: 2 });
    expect(stub.sessions[0]?.account).toBe("RUNNER6");
    client.close();
    await stub.stop();
  });

  test("with no bound account the request's own account is preserved (standalone)", async () => {
    const stub = startStub();
    const client = await connect({ baseUrl: stub.baseUrl, token: "t", subscribeEvents: false });
    await client.createSession({ character: "Fenwick", account: "PROBE", race: 1, class: 1 });
    expect(stub.sessions[0]?.account).toBe("PROBE");
    client.close();
    await stub.stop();
  });

  test("a bound account wins over a deleteCharacter account too", async () => {
    const stub = startStub();
    const client = await connect({
      baseUrl: stub.baseUrl,
      token: "t",
      account: "RUNNER6",
      subscribeEvents: false,
    });
    await client.deleteCharacter("Qwenlocal", { account: "RUNNER", retryDelayMs: 5 });
    expect(stub.characterDeletes[0]?.account).toBe("RUNNER6");
    client.close();
    await stub.stop();
  });
});

describe("client: movement", () => {
  test("the default signal aborts a pending moveTo, issues one stop, and leaves later waits alive", async () => {
    const stub = startStub({ onConnect: () => frames(loginSequence) });
    // A provider, as the runner passes it: consulted at the start of each wait.
    let current: AbortSignal | undefined;
    const client = await connect({
      baseUrl: stub.baseUrl,
      token: "t",
      events: { reconnect: false },
      signal: () => current,
    });
    await client.createSession({ character: "Fenwick" });

    const ac = new AbortController();
    current = ac.signal;
    const walk = client.moveTo({ x: 1, y: 2, z: 3 }, { timeout: 5000 });
    await Bun.sleep(20); // let the move_to ack land so the wait is armed
    ac.abort(new Error("snippet abandoned"));
    await expect(walk).rejects.toBeInstanceOf(EventAbortedError);
    await expect(walk).rejects.toThrow(/snippet abandoned/);
    await Bun.sleep(20);
    // Exactly one stop, after the move_to — deterministic, no game semantics.
    expect(stub.actions.map((a) => a.action)).toEqual(["move_to", "stop"]);

    // A late verdict for the aborted move is ignored; a fresh eval's signal
    // does not inherit the old abort.
    stub.push(JSON.stringify(moveResult("arrived", 1, 30)));
    current = new AbortController().signal;
    const again = client.moveTo({ x: 4, y: 5, z: 6 }, { timeout: 2000 });
    stub.push(JSON.stringify(moveResult("arrived", 2, 31)));
    expect((await again).status).toBe("arrived");
    expect(stub.actions.filter((a) => a.action === "stop")).toHaveLength(1);

    client.close();
    await stub.stop();
  });

  test("a wait against an already-aborted default signal settles at once; waitForTransfer rethrows the abort", async () => {
    const stub = startStub({ onConnect: () => frames(loginSequence) });
    const ac = new AbortController();
    const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false }, signal: ac.signal });
    await client.createSession({ character: "Fenwick" });
    ac.abort();
    // Not a TransferResult: an abort is the absence of a verdict, never a status.
    await expect(client.waitForTransfer({ timeout: 2000 })).rejects.toBeInstanceOf(EventAbortedError);
    await expect(client.killTarget(CREATURE_GUID, { timeout: 2000 })).rejects.toBeInstanceOf(EventAbortedError);
    client.close();
    await stub.stop();
  });

  test("moveTo resolves on the WB_MOVE_RESULT carrying its own moveId", async () => {
    const stub = startStub({ onConnect: () => frames(loginSequence) });
    const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
    await client.createSession({ character: "Fenwick" });

    const pending = client.moveTo({ x: -1205, y: 981, z: 42 }, { timeout: 2000 });
    // A result for a *different* move must not settle this one.
    stub.push(JSON.stringify(moveResult("arrived", 99, 30)));
    stub.push(JSON.stringify(moveResult("arrived", 1, 31)));
    const result = await pending;

    expect(result.ok).toBe(true);
    expect(result.status).toBe("arrived");
    expect(result.moveId).toBe(1);
    expect(result.seq).toBe(31);
    expect(result.position).toEqual({ x: -1205, y: 981, z: 42, o: 1.2 });
    // The server-confirmed position is on the cache too, with its provenance.
    expect(client.state.self.position?.value.x).toBe(-1205);
    expect(client.state.self.position?.seq).toBe(31);

    client.close();
    await stub.stop();
  });

  test("moveTo(x, y, z) as three positional numbers is repaired to a point", async () => {
    // Deterministic repair: weak models write moveTo this way across
    // every family (nemotron/hy3/gpt-oss, 2026-08-22). Same outcome as the
    // object form; every other bad shape still throws.
    const stub = startStub({ onConnect: () => frames(loginSequence) });
    const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
    await client.createSession({ character: "Fenwick" });

    // @ts-expect-error — the repaired call is untyped JS as a model writes it
    const pending = client.moveTo(-1205, 981, 42, { timeout: 2000 });
    stub.push(JSON.stringify(moveResult("arrived", 1, 31)));
    const result = await pending;
    expect(result.ok).toBe(true);
    expect(result.position).toEqual({ x: -1205, y: 981, z: 42, o: 1.2 });

    // A genuinely broken shape is still rejected loudly, with the message the
    // shape earns: two numbers are a half-written point, not a guid.
    // @ts-expect-error — deliberately wrong
    await expect(client.moveTo(-1205, 981)).rejects.toThrow(/needs a point object \{ x, y, z \}, got number/);
    // A non-numeric string is a name now: nothing in view answers to it, and
    // moveTo answers an unresolvable target with a value, not a throw.
    expect(await client.moveTo("here")).toMatchObject({ ok: false, status: "unknown_target" });
    // A malformed guid on a unit-shaped object is still the loud reject.
    // @ts-expect-error — deliberately wrong
    await expect(client.moveTo({ guid: "12abc34" })).rejects.toThrow(/neither a point nor a decimal guid string/);

    client.close();
    await stub.stop();
  });

  test("a game-level failure comes back as a result, not an exception", async () => {
    for (const status of ["too_far", "no_mesh", "target_off_mesh", "start_off_mesh", "path_incomplete", "interrupted", "stopped", "superseded"] as const) {
      const stub = startStub({ onConnect: () => frames(loginSequence) });
      const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
      await client.createSession({ character: "Fenwick" });

      const pending = client.moveTo({ x: 1, y: 2, z: 3 }, { timeout: 2000 });
      stub.push(JSON.stringify(moveResult(status, 1, 30)));
      const result = await pending;

      expect(result.ok).toBe(false);
      expect(result.status).toBe(status);
      // Where the character actually ended up — what the next decision needs.
      expect(result.position?.x).toBe(-1205);
      client.close();
      await stub.stop();
    }
  });

  test("a move that never moved sends the stop the module left unsent", async () => {
    // fleet-nav-probe-sonnet-20260822-c3: a walking move (heartbeats carrying
    // MOVEMENTFLAG_FORWARD) was superseded by a sweep of moveTo calls that all
    // failed `start_off_mesh`. `DoMoveTo` finishes the superseded move without
    // a MSG_MOVE_STOP and a planning failure sends no packet at all, so the
    // server's last word stayed "walking forward": ~10 minutes of Hearthstone
    // use_item answering SMSG_CAST_FAILED result 51 (SPELL_FAILED_MOVING)
    // while the character stood still, ended by one `stop`. The repair is
    // deterministic: after a move that did not move, "stop walking" has one reading.
    for (const status of ["too_far", "no_mesh", "target_off_mesh", "start_off_mesh", "path_incomplete", "drop"] as const) {
      const stub = startStub({ onConnect: () => frames(loginSequence) });
      const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
      await client.createSession({ character: "Fenwick" });

      const pending = client.moveTo({ x: 1, y: 2, z: 3 }, { timeout: 2000 });
      stub.push(JSON.stringify(moveResult(status, 1, 30)));
      expect((await pending).status).toBe(status);
      expect(stub.actions.map((a) => a.action)).toEqual(["move_to", "stop"]);
      client.close();
      await stub.stop();
    }

    // The statuses where something did move, or something else is moving now:
    // the module already sent the stop (arrived, interrupted), a stop is what
    // ended it (stopped), or a newer move is walking and stopping it would
    // change game semantics (superseded).
    for (const status of ["arrived", "interrupted", "stopped", "superseded"] as const) {
      const stub = startStub({ onConnect: () => frames(loginSequence) });
      const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
      await client.createSession({ character: "Fenwick" });

      const pending = client.moveTo({ x: 1, y: 2, z: 3 }, { timeout: 2000 });
      stub.push(JSON.stringify(moveResult(status, 1, 30)));
      expect((await pending).status).toBe(status);
      expect(stub.actions.map((a) => a.action)).toEqual(["move_to"]);
      client.close();
      await stub.stop();
    }
  });

  describe("a refusal already given is not re-asked on the wire", () => {
    /**
     * One 25-second snippet re-issued a refused `moveTo` 4014 times — ~160
     * requests a second through the module's bridge for a planning verdict about
     * a destination and a position that had not changed. The repeat inside the
     * memo window is answered from the refusal the server already gave.
     */
    const dispatches = (stub: { actions: { action: string }[] }): number =>
      stub.actions.filter((a) => a.action === "move_to").length;

    /** Where the state cache says the character is; a walk moves it. */
    const walked = (seq: number): string =>
      JSON.stringify({ ...moveProgress, seq, data: { moveId: 9, pos: { x: -1190, y: 981, z: 42, o: 1.2 } } });

    async function refused(
      client: Awaited<ReturnType<typeof connect>>,
      stub: ReturnType<typeof startStub>,
      point: { x: number; y: number; z: number },
      status: string,
      moveId: number,
      seq: number,
    ) {
      const pending = client.moveTo(point, { timeout: 2000 });
      stub.push(JSON.stringify(moveResult(status, moveId, seq)));
      return pending;
    }

    async function session() {
      const stub = startStub({ onConnect: () => frames(loginSequence) });
      const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
      await client.createSession({ character: "Fenwick" });
      return { stub, client, done: async () => { client.close(); await stub.stop(); } };
    }

    test("the same refused destination, repeated at once, is one request and the same verdict", async () => {
      const { stub, client, done } = await session();
      const point = { x: 1, y: 2, z: 3 };
      const first = await refused(client, stub, point, "drop", 1, 30);
      expect(first.status).toBe("drop");

      // What the loop did: the same call again, and again, with nothing to
      // answer it on the stream. Both are asked inside the window (each is
      // answered only when it runs out, so asked in sequence the second would
      // be a fresh question).
      const repeats = await Promise.all([client.moveTo(point), client.moveTo({ ...point })]);
      for (const r of repeats) expect(r).toEqual(first);
      expect(dispatches(stub)).toBe(1);

      // The hint tally still counts calls, not dispatches: the model is told
      // about every refusal it asked for, exactly as before.
      const drained = client.drainActionHints();
      expect(drained).toHaveLength(1);
      expect(drained[0]?.status).toBe("drop");
      expect(drained[0]?.count).toBe(3);
      await done();
    });

    test("every status where nothing moved is remembered; one where something did is not", async () => {
      for (const status of ["too_far", "no_mesh", "target_off_mesh", "start_off_mesh", "path_incomplete", "drop"] as const) {
        const { stub, client, done } = await session();
        await refused(client, stub, { x: 1, y: 2, z: 3 }, status, 1, 30);
        await client.moveTo({ x: 1, y: 2, z: 3 });
        expect(dispatches(stub)).toBe(1);
        await done();
      }
      // `interrupted` is a move that started and stopped, not a refusal: the
      // character is somewhere new and the question is open again.
      for (const status of ["interrupted", "stopped", "superseded", "arrived"] as const) {
        const { stub, client, done } = await session();
        await refused(client, stub, { x: 1, y: 2, z: 3 }, status, 1, 30);
        const again = refused(client, stub, { x: 1, y: 2, z: 3 }, status, 2, 31);
        expect((await again).status).toBe(status);
        expect(dispatches(stub)).toBe(2);
        await done();
      }
    });

    test("a different destination, a character that moved, or a later retry all go to the wire", async () => {
      const { stub, client, done } = await session();
      await refused(client, stub, { x: 1, y: 2, z: 3 }, "drop", 1, 30);

      // A destination a yard away is a different question.
      expect((await refused(client, stub, { x: 2, y: 2, z: 3 }, "drop", 2, 31)).status).toBe("drop");
      expect(dispatches(stub)).toBe(2);

      // The character walked: the refusal was about where it was standing.
      stub.push(walked(32));
      await client.events.waitForOpcode("WB_MOVE_PROGRESS", { timeout: 2000 });
      expect((await refused(client, stub, { x: 2, y: 2, z: 3 }, "drop", 3, 33)).status).toBe("drop");
      expect(dispatches(stub)).toBe(3);

      // And the window is short: after it, the question is asked again.
      await Bun.sleep(300);
      expect((await refused(client, stub, { x: 2, y: 2, z: 3 }, "drop", 4, 34)).status).toBe("drop");
      expect(dispatches(stub)).toBe(4);
      await done();
    });

    test("a dispatched move by any route clears the memory", async () => {
      const { stub, client, done } = await session();
      const point = { x: 1, y: 2, z: 3 };
      await refused(client, stub, point, "start_off_mesh", 1, 30);
      // The async sibling cannot be answered from memory — its `moveId` is the
      // module's to mint — so it dispatches, and what it dispatched is now the
      // live move.
      await client.moveToAsync(point);
      expect((await refused(client, stub, point, "start_off_mesh", 3, 31)).status).toBe("start_off_mesh");
      expect(dispatches(stub)).toBe(3);
      await done();
    });

    test("the remembered refusal is answered when its window runs out, not at once", async () => {
      // A 0.5 probe's background routine looped `await sdk.moveTo(point)` on a
      // refused `drop`: answered at once from memory, it ran ~60,000 calls a
      // second inside the sandbox. Only the timing changed: same verdict, no
      // request, tallied as before.
      const { stub, client, done } = await session();
      const point = { x: 1, y: 2, z: 3 };
      const first = await refused(client, stub, point, "drop", 1, 30);
      const refusedAt = Date.now();
      const repeat = await client.moveTo(point);
      expect(Date.now() - refusedAt).toBeGreaterThanOrEqual(200);
      expect(repeat).toEqual(first);
      expect(dispatches(stub)).toBe(1);
      expect(client.drainActionHints()[0]).toMatchObject({ status: "drop", count: 2 });
      await done();
    });

    test("a naive retry loop runs at most once per window", async () => {
      const { stub, client, done } = await session();
      const point = { x: 1, y: 2, z: 3 };
      // The server refuses every dispatched move the same way, as it would.
      let answered = 0;
      const responder = setInterval(() => {
        while (answered < dispatches(stub)) {
          answered++;
          stub.push(JSON.stringify(moveResult("drop", answered, 100 + answered)));
        }
      }, 2);
      try {
        let calls = 0;
        const until = Date.now() + 600;
        while (Date.now() < until) {
          const r = await client.moveTo(point, { timeout: 2000 });
          expect(r.status).toBe("drop");
          calls++;
        }
        // About one dispatch and one remembered answer per 250ms window: a
        // handful of calls in 600ms, where the instant answer made millions.
        expect(calls).toBeLessThanOrEqual(8);
        expect(dispatches(stub)).toBeLessThanOrEqual(4);
        expect(calls).toBeGreaterThan(dispatches(stub));
      } finally {
        clearInterval(responder);
      }
      await done();
    });

    test("the snippet's signal ends the wait for a remembered refusal, and nothing is sent", async () => {
      const stub = startStub({ onConnect: () => frames(loginSequence) });
      let current: AbortSignal | undefined;
      const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false }, signal: () => current });
      await client.createSession({ character: "Fenwick" });
      const point = { x: 1, y: 2, z: 3 };
      await refused(client, stub, point, "drop", 1, 30);
      const sent = stub.actions.length;

      const ac = new AbortController();
      current = ac.signal;
      const repeat = client.moveTo(point);
      const started = Date.now();
      setTimeout(() => ac.abort(new Error("snippet abandoned")), 20);
      await expect(repeat).rejects.toBeInstanceOf(EventAbortedError);
      await expect(repeat).rejects.toThrow(/remembered refusal.*snippet abandoned/);
      expect(Date.now() - started).toBeLessThan(200);
      await Bun.sleep(20);
      // Nothing is walking, so there is nothing to stop.
      expect(stub.actions.length).toBe(sent);
      client.close();
      await stub.stop();
    });
  });

  test("hint-bearing failures are tallied per status on the client's own channel and drained once", async () => {
    // The hint rides inside the result object, so a snippet that keeps only
    // `.status` never shows it to the model (run a11: 41 `too_far`, hint read 0
    // times). The client records it as well; the sandbox drains this.
    const stub = startStub({ onConnect: () => frames(loginSequence) });
    const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
    await client.createSession({ character: "Fenwick" });
    expect(client.drainActionHints()).toEqual([]);

    for (let i = 0; i < 3; i++) {
      const pending = client.moveTo({ x: 10 + i, y: 20, z: 30 }, { timeout: 2000 });
      stub.push(JSON.stringify(moveResult("too_far", i + 1, 30 + i)));
      await pending;
    }
    const p = client.moveTo({ x: 99, y: 98, z: 97 }, { timeout: 2000 });
    stub.push(JSON.stringify(moveResult("target_off_mesh", 4, 40)));
    await p;
    // An arrival is not a hint-bearing failure and must not be recorded.
    const ok = client.moveTo({ x: 1, y: 2, z: 3 }, { timeout: 2000 });
    stub.push(JSON.stringify(moveResult("arrived", 5, 41)));
    await ok;

    const drained = client.drainActionHints();
    expect(drained.length).toBe(2);
    const tooFar = drained.find((h) => h.status === "too_far");
    expect(tooFar?.action).toBe("moveTo");
    expect(tooFar?.count).toBe(3);
    // The last occurrence's hint and point: nearest to where the character is.
    expect(tooFar?.point).toEqual({ x: 12, y: 20, z: 30 });
    expect(tooFar?.hint).toContain("one move (moveTo or moveToAsync alike) covers ~250y");
    expect(drained.find((h) => h.status === "target_off_mesh")?.count).toBe(1);
    // Drained exactly once.
    expect(client.drainActionHints()).toEqual([]);

    client.close();
    await stub.stop();
  });

  test("a superseded moveTo carries a hint on its result, and is not tallied (operator, 2026-11-18)", async () => {
    // The result tells the caller its move was replaced by a newer one; the
    // harness channel, like moveToAsync's, does not report the steering.
    const stub = startStub({ onConnect: () => frames(loginSequence) });
    const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
    await client.createSession({ character: "Fenwick" });
    // A few yards from the login position, so no per-call note joins the hint.
    const point = { x: -1230, y: 987, z: 42 };
    const pending = client.moveTo(point, { timeout: 2000 });
    stub.push(JSON.stringify(moveResult("superseded", 1, 30)));
    const result = await pending;
    if (result.ok) throw new Error("unreachable");
    expect(result.status).toBe("superseded");
    // The fact only: a follower re-sending moveTo toward a moving target is steering, not a fault.
    expect(result.hint).toBe("a newer moveTo replaced this one and is the move walking now.");
    expect(client.drainActionHints()).toEqual([]);
    // Still no stop and no memory: a newer move is walking.
    expect(stub.actions.map((a) => a.action)).toEqual(["move_to"]);
    client.close();
    await stub.stop();
  });

  test("a stopped moveTo carries a hint naming where a stop comes from, and is not tallied (operator, 2026-11-18)", async () => {
    // The module ends a move `stopped` only for a `stop` action, and only this
    // run's client sends one; with no hint the README's "every failure status
    // carries a hint" was untrue for it.
    const stub = startStub({ onConnect: () => frames(loginSequence) });
    const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
    await client.createSession({ character: "Fenwick" });
    // A few yards from the login position, so no per-call note joins the hint.
    const point = { x: -1230, y: 987, z: 42 };
    const pending = client.moveTo(point, { timeout: 2000 });
    await untilAction(stub, "move_to");
    await client.stop();
    stub.push(JSON.stringify(moveResult("stopped", 1, 30)));
    const result = await pending;
    if (result.ok) throw new Error("unreachable");
    expect(result.status).toBe("stopped");
    expect(result.position?.x).toBe(-1205);
    // The operator's wording (2026-10-16), whole.
    expect(result.hint).toBe(
      "stop() ended this move, called from within this run: by your own code, after another moveTo was refused, or at a snippet's time limit.",
    );
    // The caller's own stop is the steering: the result says it, the harness channel does not.
    expect(client.drainActionHints()).toEqual([]);
    // The caller's own stop is the only one: moveTo adds none, and remembers nothing.
    expect(stub.actions.map((a) => a.action)).toEqual(["move_to", "stop"]);
    client.close();
    await stub.stop();
  });

  test("a moveTo to an unknown target is recorded too, and its hint is the one the caller got", async () => {
    const stub = startStub({ onConnect: () => frames(loginSequence) });
    const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
    await client.createSession({ character: "Fenwick" });
    const r = await client.moveTo("999999999");
    expect(r.ok).toBe(false);
    const drained = client.drainActionHints();
    expect(drained.length).toBe(1);
    expect(drained[0]?.status).toBe("unknown_target");
    expect(drained[0]?.hint).toBe(r.ok ? undefined : r.hint);
    client.close();
    await stub.stop();
  });

  test("target_off_mesh names the nearest walkable ground within 20y, or that there is none (operator decision, 2026-10-05)", async () => {
    const stub = startStub({ onConnect: () => frames(loginSequence) });
    const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
    await client.createSession({ character: "Fenwick" });

    const p1 = client.moveTo({ x: -5620, y: -2580, z: 369 }, { timeout: 2000 });
    const near = moveResult("target_off_mesh", 1, 30) as { data: Record<string, unknown> };
    near.data.nearest = { x: -5611.5, y: -2574.2, z: 366.8 };
    stub.push(JSON.stringify(near));
    const r1 = await p1;
    if (r1.ok) throw new Error("unreachable");
    expect(r1.nearest).toEqual({ x: -5611.5, y: -2574.2, z: 366.8 });
    expect(r1.hint).toContain(
      "(-5620.0, -2580.0, z 369.0) is not on walkable ground; the nearest walkable ground within 20y is " +
        "(-5611.5, -2574.2, z 366.8), 10y away and 2y below the point asked for. Pick a point on a road or floor, " +
        "or where an NPC stands.",
    );

    const p2 = client.moveTo({ x: -5700, y: -2680, z: 330 }, { timeout: 2000 });
    const none = moveResult("target_off_mesh", 2, 31) as { data: Record<string, unknown> };
    none.data.nearest = null;
    stub.push(JSON.stringify(none));
    const r2 = await p2;
    if (r2.ok) throw new Error("unreachable");
    expect(r2.nearest).toBeNull();
    expect(r2.hint).toContain(
      "(-5700.0, -2680.0, z 330.0) is not on walkable ground, and nothing walkable lies within 20y of it. Pick a point on a road or floor",
    );

    // Walkable ground straight over the point asked for (Westfall, 2026-10-20:
    // a z read off the character's own lower level, 15.7y under the road): the
    // hint names that z and how far up it is, never "0y away".
    const p3 = client.moveTo({ x: -10667.9, y: 1285.86, z: 31.7263 }, { timeout: 2000 });
    const over = moveResult("target_off_mesh", 3, 32) as { data: Record<string, unknown> };
    over.data.nearest = { x: -10667.9, y: 1285.86, z: 47.4651 };
    stub.push(JSON.stringify(over));
    const r3 = await p3;
    if (r3.ok) throw new Error("unreachable");
    expect(r3.hint).toContain(
      "(-10667.9, 1285.9, z 31.7) is not on walkable ground; walkable ground at this x,y is at z 47.5, 16y above " +
        "the point asked for. Move to that z, or pick a point on a road or floor, or where an NPC stands.",
    );
    expect(r3.hint).not.toContain("0y away");
    client.close();
    await stub.stop();
  });

  test("a refused stop after a failed move never masks the move verdict", async () => {
    const stub = startStub({
      onConnect: () => frames(loginSequence),
      failAction: (action) => (action === "stop" ? json({ ok: false, error: "not_in_world" }, 409) : undefined),
    });
    const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
    await client.createSession({ character: "Fenwick" });
    const pending = client.moveTo({ x: 1, y: 2, z: 3 }, { timeout: 2000 });
    stub.push(JSON.stringify(moveResult("start_off_mesh", 1, 30)));
    const result = await pending;
    expect(result.ok).toBe(false);
    expect(result.status).toBe("start_off_mesh");
    client.close();
    await stub.stop();
  });

  test("each typed failure carries its own recovery hint; path_incomplete carries reachedPos", async () => {
    // The module now names the cause, so the hint is only
    // the recovery that follows from it.
    const stub = startStub({ onConnect: () => frames(loginSequence) });
    const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
    await client.createSession({ character: "Fenwick" });

    const p1 = client.moveTo({ x: 10, y: 20, z: 30 }, { timeout: 2000 });
    stub.push(JSON.stringify(moveResult("target_off_mesh", 1, 30)));
    const r1 = await p1;
    expect(r1.ok).toBe(false);
    if (r1.ok) throw new Error("unreachable");
    expect(r1.hint).toContain("10.0, 20.0");
    expect(r1.hint).toContain("not on walkable ground");
    // A module that predates `nearest` says nothing about it.
    expect(r1.hint).toContain(
      "(10.0, 20.0, z 30.0) is not on walkable ground. Pick a point on a road or floor, or where an NPC stands.",
    );
    expect(r1.reachedPos).toBeUndefined();
    expect(r1.nearest).toBeUndefined();

    // A destination of its own per status: a repeat of a refused one inside the
    // memo window is answered from the refusal already given, not the wire.
    const p2 = client.moveTo({ x: 11, y: 20, z: 30 }, { timeout: 2000 });
    const partial = moveResult("path_incomplete", 2, 31) as { data: Record<string, unknown> };
    partial.data.reachedPos = { x: 5, y: 6, z: 7 };
    stub.push(JSON.stringify(partial));
    const r2 = await p2;
    if (r2.ok) throw new Error("unreachable");
    expect(r2.status).toBe("path_incomplete");
    expect(r2.reachedPos).toEqual({ x: 5, y: 6, z: 7 });
    expect(r2.hint).toContain("ends at reachedPos (5.0, 6.0, z 7.0), 23y below the point asked for. ");
    // The way out a stranded character has, named last.
    expect(r2.hint).toEndWith('With no way out, unstuck() is the game\'s "I\'m stuck".');

    const p3 = client.moveTo({ x: 12, y: 20, z: 30 }, { timeout: 2000 });
    stub.push(JSON.stringify(moveResult("no_mesh", 3, 32)));
    const r3 = await p3;
    if (r3.ok) throw new Error("unreachable");
    expect(r3.hint).toContain("harness data limitation");

    const p4 = client.moveTo({ x: 13, y: 20, z: 30 }, { timeout: 2000 });
    stub.push(JSON.stringify(moveResult("start_off_mesh", 4, 33)));
    const r4 = await p4;
    if (r4.ok) throw new Error("unreachable");
    expect(r4.hint).toContain("transport deck");
    client.close();
    await stub.stop();
  });

  test("target_off_mesh on a known transport dock names the car and says it is not here", async () => {
    // The tram platform with no car on it: the rail bed is not mesh, so the
    // module says target_off_mesh. The generic hint ("pick a floor") would
    // send the agent away from the one point boarding works at; with the car
    // observed docking there (WB_TRANSPORT_PROGRESS docked:true) the hint
    // says whose dock it is and where the car is now.
    const stub = startStub({ onConnect: () => frames(loginSequence) });
    const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
    await client.createSession({ character: "Fenwick" });
    const tram = (seq: number, pos: { x: number; y: number; z: number }, docked: boolean, progressMs: number) =>
      JSON.stringify({
        seq,
        opcode: "WB_TRANSPORT_PROGRESS",
        opcodeId: 0xff06,
        ts: 1_700_000_000_000 + seq,
        data: { guid: "9001", entry: 176081, pos: { ...pos, o: 0 }, progressMs, periodMs: 143_330, docked },
      });
    stub.push(
      JSON.stringify({
        seq: 20,
        opcode: "SMSG_UPDATE_OBJECT",
        opcodeId: 0x0a9,
        ts: 1_700_000_000_020,
        data: {
          blocks: 1,
          objects: [{ update: "create", guid: "9001", objectType: "gameObject", pos: { x: 4.5, y: 8.4, z: -4.3, o: 0 }, fields: { entry: 176081, goType: 11 } }],
        },
      }),
    );
    stub.push(
      JSON.stringify({
        seq: 21,
        opcode: "SMSG_GAMEOBJECT_QUERY_RESPONSE",
        opcodeId: 0x05f,
        ts: 1_700_000_000_021,
        data: { entry: 176081, found: true, name: "Subway", type: 11, displayId: 3831, castBarCaption: "" },
      }),
    );
    stub.push(tram(22, { x: 4.5, y: 8.4, z: -4.3 }, true, 5_000));
    stub.push(tram(23, { x: 4.5, y: 1200.0, z: -4.3 }, false, 40_000));
    await client.events.waitFor((e) => e.seq === 23, { timeout: 2000 });

    const p1 = client.moveTo({ x: 4.5, y: 8.4, z: -4.3 }, { timeout: 2000 });
    stub.push(JSON.stringify(moveResult("target_off_mesh", 1, 30)));
    const r1 = await p1;
    expect(r1.ok).toBe(false);
    if (r1.ok) throw new Error("unreachable");
    expect(r1.status).toBe("target_off_mesh");
    expect(r1.hint).toContain("where Subway (guid 9001) docks");
    expect(r1.hint).toContain("it is moving, now at (4.5, 1200.0) 40s into its 143s cycle");
    expect(r1.hint).toContain("not a z problem");
    expect(r1.hint).not.toContain("Pick a point on a road");

    // Far from any dock the generic hint stands.
    const p2 = client.moveTo({ x: 400, y: 8.4, z: -4.3 }, { timeout: 2000 });
    stub.push(JSON.stringify(moveResult("target_off_mesh", 2, 31)));
    const r2 = await p2;
    if (r2.ok) throw new Error("unreachable");
    expect(r2.hint).toContain("Pick a point on a road");

    // A no-car attempt that the module judged a drop onto the rail bed is a
    // typed failure, never `arrived` and never aboard.
    const p3 = client.moveTo({ x: 4.5, y: 8.4, z: -4.3 }, { timeout: 2000 });
    const ev = moveResult("drop", 3, 32) as { data: Record<string, unknown> };
    ev.data.reachedPos = { x: 14.0, y: 8.4, z: -4.3 };
    ev.data.dz = -6.2;
    stub.push(JSON.stringify(ev));
    const r3 = await p3;
    expect(r3.ok).toBe(false);
    expect(r3.status).toBe("drop");
    expect((r3 as { onTransport?: unknown }).onTransport).toBeUndefined();

    // The module reports a car only within view range of the character; its
    // last report as it leaves (inRange: false, no docked) is where it was
    // last seen, and the hint says so rather than "now at" with a stale clock.
    stub.push(
      JSON.stringify({
        seq: 33,
        opcode: "WB_TRANSPORT_PROGRESS",
        opcodeId: 0xff06,
        ts: 1_700_000_000_033,
        data: { guid: "9001", entry: 176081, pos: { x: 4.5, y: 105.0, z: -4.3, o: 0 }, progressMs: 44_000, inRange: false },
      }),
    );
    await client.events.waitFor((e) => e.seq === 33, { timeout: 2000 });
    expect(client.state.units({ type: "gameObject" }).find((u) => u.guid === "9001")?.docked).toBeUndefined();
    const p4 = client.moveTo({ x: 4.5, y: 9.0, z: -4.3 }, { timeout: 2000 });
    stub.push(JSON.stringify(moveResult("target_off_mesh", 4, 34)));
    const r4 = await p4;
    if (r4.ok) throw new Error("unreachable");
    expect(r4.hint).toContain(
      "(4.5, 9.0) is where Subway (guid 9001) docks, and the car is not there now: it is too far away to be " +
        "reported, last seen at (4.5, 105.0). The empty rail bed",
    );
    client.close();
    await stub.stop();
  });

  test("drop carries the edge, the step and the target, with a hint about levels", async () => {
    // Navigation-cause amendment earned by nav-probe c4 (map 369): a route that falls 7.64y
    // over 1y of 2D travel is a ledge. The module refuses the walk and says
    // where the edge is; the hint says to change level by ramp or stairs.
    const stub = startStub({ onConnect: () => frames(loginSequence) });
    const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
    await client.createSession({ character: "Fenwick" });

    const p = client.moveTo({ x: 10, y: 20, z: -6.9 }, { timeout: 2000 });
    const ev = moveResult("drop", 1, 30) as { data: Record<string, unknown> };
    ev.data.reachedPos = { x: 9.2, y: 19.5, z: 0.7 };
    ev.data.dz = -7.64;
    ev.data.target = { x: 10, y: 20, z: -6.9 };
    stub.push(JSON.stringify(ev));
    const r = await p;
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("unreachable");
    expect(r.status).toBe("drop");
    expect(r.reachedPos).toEqual({ x: 9.2, y: 19.5, z: 0.7 });
    expect(r.dz).toBe(-7.64);
    expect(r.hint).toContain("route to (10.0, 20.0, z -6.9) steps off a ledge of 7.6 yards at (9.2, 19.5)");
    expect(r.hint).toContain("stopped at the edge");
    expect(r.hint).toContain("ramp/stairs");
    // Nothing moved, so the SDK sends the stop the module left unsent.
    expect(stub.actions.map((a) => a.action)).toEqual(["move_to", "stop"]);
    client.close();
    await stub.stop();
  });

  describe("the drop guard judges the fall the way the server charges it (operator decision, 2026-10-05)", () => {
    // codex-astra freeplay (2026-10): 295 `drop` refusals, every one a 2.8–5.3y
    // step, and corpse runs blocked by them. The module still reports the
    // ledge; the SDK takes it on its own unless the fall would cost
    // DROP_BLOCK_FRACTION of current health, and `force` overrides either way.
    const ghostFlag = (seq: number): unknown => ({
      seq,
      opcode: "SMSG_UPDATE_OBJECT",
      opcodeId: 0x0a9,
      ts: 1_700_000_000_000 + seq,
      data: { blocks: 1, objects: [{ update: "values", guid: SELF_GUID, fields: { playerFlags: 0x10 } }] },
    });
    const dropAt = (moveId: number, seq: number, dz: number, extra: Record<string, unknown> = {}): unknown => {
      const ev = moveResult("drop", moveId, seq) as { data: Record<string, unknown> };
      ev.data.reachedPos = { x: 9.2, y: 19.5, z: 0.7 };
      ev.data.dz = dz;
      ev.data.target = { x: 10, y: 20, z: 0.7 + dz };
      Object.assign(ev.data, extra);
      return ev;
    };

    test("estimateFallDamage is Player::HandleFall's equation", () => {
      expect(estimateFallDamage(5, 100)).toBe(0);
      expect(estimateFallDamage(13.4, 100)).toBe(0);
      expect(estimateFallDamage(FALL_MIN_DAMAGE_DIST, 100)).toBe(0);
      // 0.018 * 30 - 0.2426 = 0.2974 of max health.
      expect(estimateFallDamage(30, 100)).toBe(29);
      expect(estimateFallDamage(30, 1000)).toBe(297);
      // Safe Fall shortens the fall: 30 - 17 = 13 → under the free height.
      expect(estimateFallDamage(30, 100, 17)).toBe(0);
      // Capped at max health.
      expect(estimateFallDamage(200, 100)).toBe(100);
      expect(DROP_BLOCK_FRACTION).toBe(0.8);
    });

    test("a short ledge is taken on its own: the move is re-issued with force and the arrival says so", async () => {
      const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate]) });
      const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
      await client.createSession({ character: "Fenwick" });
      const p = client.moveTo({ x: 10, y: 20, z: -6.9 }, { timeout: 2000 });
      stub.push(JSON.stringify(dropAt(1, 30, -7.64)));
      // The re-issue carries force; its verdict is the move's.
      const forced = await waitForActions(stub, 2);
      expect(forced[0]).toMatchObject({ action: "move_to", x: 10, y: 20, z: -6.9 });
      expect(forced[0]).not.toHaveProperty("force");
      expect(forced[1]).toMatchObject({ action: "move_to", x: 10, y: 20, z: -6.9, force: true });
      stub.push(JSON.stringify(moveResult("arrived", 2, 31)));
      const r = await p;
      expect(r.ok).toBe(true);
      expect(r.status).toBe("arrived");
      expect(r.hint).toContain(`took the 7.6-yard drop at (9.2, 19.5): a fall under ${FALL_MIN_DAMAGE_DIST} yards does no damage`);
      // No stop: something moved, and nothing was refused.
      expect(stub.actions.map((a) => a.action)).toEqual(["move_to", "move_to"]);
      client.close();
      await stub.stop();
    });

    test("a fall that hurts but leaves health is taken, with its estimate in the hint", async () => {
      // selfCreate: 80/100 health. 30y: 29 damage < 0.8 * 80.
      const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate]) });
      const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
      await client.createSession({ character: "Fenwick" });
      const p = client.moveTo({ x: 10, y: 20, z: -29.3 }, { timeout: 2000 });
      stub.push(JSON.stringify(dropAt(1, 30, -30)));
      await waitForActions(stub, 2);
      stub.push(JSON.stringify(moveResult("arrived", 2, 31)));
      const r = await p;
      expect(r.ok).toBe(true);
      expect(r.hint).toContain("took the 30.0-yard drop at (9.2, 19.5): estimated fall damage ~29 of 80 health");
      client.close();
      await stub.stop();
    });

    test("a fall that would take ~80% of current health is refused, with the estimate and the override", async () => {
      // 60y: (0.018 * 60 - 0.2426) * 100 = 83 >= 0.8 * 80.
      const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate]) });
      const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
      await client.createSession({ character: "Fenwick" });
      const p = client.moveTo({ x: 10, y: 20, z: -59.3 }, { timeout: 2000 });
      stub.push(JSON.stringify(dropAt(1, 30, -60)));
      const r = await p;
      expect(r.ok).toBe(false);
      if (r.ok) throw new Error("unreachable");
      expect(r.status).toBe("drop");
      expect(r.reachedPos).toEqual({ x: 9.2, y: 19.5, z: 0.7 });
      expect(r.dz).toBe(-60);
      expect(r.hint).toContain(
        "the route to (10.0, 20.0, z -59.3) steps off a ledge of 60.0 yards at (9.2, 19.5); a fall of 60.0 yards " +
          "would deal about 83 damage against 80 health, so the character stopped at the edge. Pass { force: true } " +
          "to moveTo to take the drop anyway, or find the ramp/stairs.",
      );
      // One request, then the stop the module left unsent — never a forced re-issue.
      expect(stub.actions.map((a) => a.action)).toEqual(["move_to", "stop"]);
      client.close();
      await stub.stop();
    });

    test("Safe Fall from the module shortens the fall in the estimate", async () => {
      // 60y minus 40y Safe Fall → 20y: (0.018 * 20 - 0.2426) * 100 = 11.
      const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate]) });
      const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
      await client.createSession({ character: "Fenwick" });
      const p = client.moveTo({ x: 10, y: 20, z: -59.3 }, { timeout: 2000 });
      stub.push(JSON.stringify(dropAt(1, 30, -60, { safeFall: 40 })));
      await waitForActions(stub, 2);
      stub.push(JSON.stringify(moveResult("arrived", 2, 31)));
      const r = await p;
      expect(r.ok).toBe(true);
      expect(r.hint).toContain("estimated fall damage ~11 of 80 health");
      client.close();
      await stub.stop();
    });

    test("a ghost takes any drop: the dead take no fall damage", async () => {
      const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate, ghostFlag(18)]) });
      const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
      await client.createSession({ character: "Fenwick" });
      const p = client.moveTo({ x: 10, y: 20, z: -99.3 }, { timeout: 2000 });
      stub.push(JSON.stringify(dropAt(1, 30, -100)));
      const forced = await waitForActions(stub, 2);
      expect(forced[1]).toMatchObject({ force: true });
      stub.push(JSON.stringify(moveResult("arrived", 2, 31)));
      const r = await p;
      expect(r.ok).toBe(true);
      expect(r.hint).toContain("took the 100.0-yard drop at (9.2, 19.5): a ghost takes no fall damage");
      client.close();
      await stub.stop();
    });

    test("a step up is refused, forced or not, and the hint says force does not apply to climbs", async () => {
      const climb =
        "the route climbs a 5.0-yard step at (9.2, 19.5) that cannot be walked up, so the character stopped at " +
        "the edge; force does not apply to climbs. Pick a destination on this level, or find the ramp/stairs.";
      const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate]) });
      const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
      await client.createSession({ character: "Fenwick" });
      const p = client.moveTo({ x: 10, y: 20, z: 5.7 }, { timeout: 2000 });
      // A climb is answered path_incomplete with its positive dz, never drop.
      stub.push(JSON.stringify(dropAt(1, 30, 5, { status: "path_incomplete" })));
      const r = await p;
      expect(r.ok).toBe(false);
      expect(r.status).toBe("path_incomplete");
      expect(r.hint).toContain(climb);
      expect(stub.actions.map((a) => a.action)).toEqual(["move_to", "stop"]);
      // Forced: the module refuses the climb the same way, and the SDK neither re-issues nor offers force.
      const p2 = client.moveTo({ x: 11, y: 20, z: 5.7 }, { timeout: 2000, force: true });
      stub.push(JSON.stringify(dropAt(2, 31, 5, { status: "path_incomplete" })));
      const r2 = await p2;
      expect(r2.ok).toBe(false);
      expect(r2.hint).toContain(climb);
      expect(r2.hint).not.toContain("force: true");
      expect(stub.actions.filter((a) => a.action === "move_to")).toHaveLength(2);
      client.close();
      await stub.stop();
    });

    test("with health unobserved the ledge is left alone and the hint says why", async () => {
      const stub = startStub({ onConnect: () => frames(loginSequence) });
      const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
      await client.createSession({ character: "Fenwick" });
      const p = client.moveTo({ x: 10, y: 20, z: -6.9 }, { timeout: 2000 });
      stub.push(JSON.stringify(dropAt(1, 30, -7.64)));
      const r = await p;
      expect(r.ok).toBe(false);
      expect(r.hint).toContain("the route drops 7.6 yards at (9.2, 19.5), and own health is unobserved, so the fall could not be judged");
      expect(r.hint).toContain("Pass { force: true }");
      client.close();
      await stub.stop();
    });

    test("a step whose foot lies under the ground is never taken: no re-issue, no force offered, and the hint names the surface", async () => {
      // The Dun Algaz road: a request 4y under the surface, whose foot the
      // core's normalization snapped to a tunnel roof 45y down. The module
      // refuses it with `surfaceZ`; the SDK's judgement is not a fall estimate
      // (395 damage against 693 health would have taken it) but the ground.
      const buried = (moveId: number, seq: number): unknown => {
        const ev = moveResult("drop", moveId, seq) as { data: Record<string, unknown> };
        ev.data.reachedPos = { x: -4090.4, y: -2460.0, z: 153.9 };
        ev.data.dz = -45.08;
        ev.data.target = { x: -4090, y: -2460, z: 150 };
        ev.data.surfaceZ = 154.04;
        return ev;
      };
      // The surface may be a floor over a lower level, not the ground (operator, 2026-11-18).
      const expected =
        "stopped at the edge (-4090.4, -2460.0): the drop ahead lands at z 108.8, under a surface at z 154.0: the " +
        "ground here, or a floor or roof with a level beneath it. Your target z 150.0 is under that surface: for a " +
        "point on it, retry with its z; for one on a level beneath (a cellar, a cave), walk in by that level's own " +
        "entrance. force does not apply.";
      const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate]) });
      const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
      await client.createSession({ character: "Fenwick" });
      const p = client.moveTo({ x: -4090, y: -2460, z: 150 }, { timeout: 2000 });
      stub.push(JSON.stringify(buried(1, 30)));
      const r = await p;
      expect(r.ok).toBe(false);
      if (r.ok) throw new Error("unreachable");
      expect(r.status).toBe("drop");
      expect(r.dz).toBe(-45.08);
      expect(r.surfaceZ).toBe(154.04);
      expect(r.reachedPos).toEqual({ x: -4090.4, y: -2460.0, z: 153.9 });
      expect(r.hint).toContain(expected);
      expect(r.hint).not.toContain("force: true");
      // One request, then the stop the module left unsent — never a forced re-issue.
      expect(stub.actions.map((a) => a.action)).toEqual(["move_to", "stop"]);
      // Forced (a fresh point, past the rejection memo): the module refuses
      // the same way, and the hint is the same.
      const p2 = client.moveTo({ x: -4091, y: -2460, z: 150 }, { timeout: 2000, force: true });
      stub.push(JSON.stringify(buried(2, 31)));
      const r2 = await p2;
      expect(r2.ok).toBe(false);
      if (r2.ok) throw new Error("unreachable");
      expect(r2.status).toBe("drop");
      expect(r2.surfaceZ).toBe(154.04);
      expect(r2.hint).toContain(expected);
      expect(r2.hint).not.toContain("force: true");
      expect(stub.actions.filter((a) => a.action === "move_to")).toHaveLength(2);
      client.close();
      await stub.stop();
    });

    test("a ghost does not take a step whose foot lies under the ground", async () => {
      const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate, ghostFlag(18)]) });
      const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
      await client.createSession({ character: "Fenwick" });
      const p = client.moveTo({ x: 10, y: 20, z: -3.5 }, { timeout: 2000 });
      stub.push(JSON.stringify(dropAt(1, 30, -4.2, { surfaceZ: 0.6 })));
      const r = await p;
      expect(r.ok).toBe(false);
      if (r.ok) throw new Error("unreachable");
      expect(r.status).toBe("drop");
      expect(r.hint).toContain("the drop ahead lands at z -3.5, under a surface at z 0.6: the ground here, or a floor or roof");
      expect(stub.actions.map((a) => a.action)).toEqual(["move_to", "stop"]);
      client.close();
      await stub.stop();
    });

    test("a buried foot under a target z on the surface is the route's, and the hint does not send the caller after a z", async () => {
      // Deadmines cove: a request at z 3.04, above the 2.31 surface, whose
      // route still ends at the mesh's own point under it. No z the caller
      // picks changes that, so the hint does not blame the request's z.
      const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate]) });
      const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
      await client.createSession({ character: "Fenwick" });
      const p = client.moveTo({ x: -128, y: -834, z: 3.04 }, { timeout: 2000 });
      const ev = moveResult("drop", 1, 30) as { data: Record<string, unknown> };
      ev.data.reachedPos = { x: -126.9, y: -832.3, z: 2.46 };
      ev.data.dz = -3.69;
      ev.data.target = { x: -128, y: -834, z: 3.04 };
      ev.data.surfaceZ = 2.31;
      stub.push(JSON.stringify(ev));
      const r = await p;
      expect(r.ok).toBe(false);
      if (r.ok) throw new Error("unreachable");
      expect(r.status).toBe("drop");
      expect(r.hint).toContain(
        "stopped at the edge (-126.9, -832.3): the route ends under a structure, landing at z -1.2 below the " +
          "surface at z 2.3, whatever z you ask for — changing the target z will not help. Pick a destination at " +
          "another x,y or approach from another side. force does not apply.",
      );
      expect(r.hint).not.toContain("Your target z");
      expect(r.hint).not.toContain("force: true");
      expect(stub.actions.map((a) => a.action)).toEqual(["move_to", "stop"]);
      client.close();
      await stub.stop();
    });

    test("force on moveTo and moveToAsync rides the request, and a forced drop verdict is not re-issued", async () => {
      const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate]) });
      const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
      await client.createSession({ character: "Fenwick" });
      const p = client.moveTo({ x: 10, y: 20, z: -6.9 }, { timeout: 2000, force: true });
      await waitForActions(stub, 1);
      expect(stub.actions[0]).toMatchObject({ action: "move_to", force: true });
      // A `drop` on a forced move (a runtime refusal the module no longer gives, but the
      // vocabulary allows) is the verdict; nothing is re-issued.
      stub.push(JSON.stringify(dropAt(1, 30, -7.64)));
      const r = await p;
      expect(r.ok).toBe(false);
      expect(r.status).toBe("drop");
      expect(r.hint).toContain("or pass { force: true } to take it anyway");
      await client.moveToAsync({ x: 1, y: 2, z: 3 }, { force: true });
      await client.moveToAsync({ x: 1, y: 2, z: 3 });
      const moves = stub.actions.filter((a) => a.action === "move_to");
      expect(moves[1]).toMatchObject({ force: true });
      expect(moves[2]).not.toHaveProperty("force");
      client.close();
      await stub.stop();
    });
  });

  test("the meshZ hint says 'quote it' within 3y and 'a different level' beyond", async () => {
    expect(meshZHint({ x: 1, y: 2, z: 80 }, 81.5)).toContain("The mesh owns z; quote 81.5");
    expect(meshZHint({ x: 1, y: 2, z: 80 }, 77)).toContain("quote 77.0");
    const far = meshZHint({ x: 1, y: 2, z: 0.7 }, -6.9);
    expect(far).toContain("z -6.9, not 0.7");
    expect(far).toContain("ended 7.6 yards below the requested point");
    expect(far).toContain("not what put it there");
    expect(far).not.toContain("quote");
    // Above the request by more than the band: the z asked for was under the
    // ground and the module ended the walk on it (the Dun Algaz road, z 150
    // asked for under a surface at 154.2) — a stale z to quote, not a level.
    // Wording approved by the operator, 2026-10-14.
    const lifted = meshZHint({ x: -4090, y: -2460, z: 150 }, 154.2);
    expect(lifted).toBe("arrived on the ground at (-4090.0, -2460.0, z 154.2); the requested z 150.0 was 4.2 yards underground.");
  });

  test("the meshZ hint reads 'ended N yards below' off where the character ended, and says nothing of a bed it swims over", () => {
    // Blackfathom's flooded temple: a swimmer asked for (4160, 889, -19.5)
    // ended held at z -18.1 over a bed the mesh settled at -22.6, and was told
    // it had ended 3.1 yards below, on another level; (4147, 903, -18) ended
    // at -17.8 over -22.8 the same way.
    expect(meshZHint({ x: 4160, y: 889, z: -19.5 }, -22.6, -18.12)).toBeUndefined();
    expect(meshZHint({ x: 4147, y: 903, z: -18 }, -22.85, -17.76)).toBeUndefined();
    // On the ground the numbers are the character's: a body 0.3y over the
    // polygon a level below says how far below the request it stands.
    const below = meshZHint({ x: 1, y: 2, z: 0.7 }, -6.9, -6.6);
    expect(below).toContain("ended 7.3 yards below the requested point");
  });

  test("arrived with meshZ says which z the mesh used; a plain arrived carries neither", async () => {
    const stub = startStub({ onConnect: () => frames(loginSequence) });
    const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
    await client.createSession({ character: "Fenwick" });

    const p1 = client.moveTo({ x: -1205, y: 981, z: 80 }, { timeout: 2000 });
    const withZ = moveResult("arrived", 1, 30) as { data: Record<string, unknown> };
    withZ.data.meshZ = 42;
    stub.push(JSON.stringify(withZ));
    const r1 = await p1;
    expect(r1.ok).toBe(true);
    if (!r1.ok || r1.status !== "arrived") throw new Error("unreachable");
    expect(r1.meshZ).toBe(42);
    expect(r1.hint).toContain("z 42.0, not 80.0");
    // 38y is a level, not a stale z: the hint must not say "quote it".
    expect(r1.hint).toContain("38.0 yards below");
    expect(r1.hint).not.toContain("quote");

    // A short walk, so the caller's 2s timeout draws no mesh-slack note either.
    const p2 = client.moveTo({ x: -1200, y: 983, z: 42 }, { timeout: 2000 });
    stub.push(JSON.stringify(moveResult("arrived", 2, 31)));
    const r2 = await p2;
    if (!r2.ok || r2.status !== "arrived") throw new Error("unreachable");
    expect(r2.meshZ).toBeUndefined();
    expect(r2.hint).toBeUndefined();

    // Aboard a transport at the end of the move: the module says which.
    const p4 = client.moveTo({ x: 4.5, y: 9.0, z: -4.3 }, { timeout: 2000 });
    const aboard = moveResult("arrived", 3, 33) as { data: Record<string, unknown> };
    aboard.data.onTransport = { guid: "12345", entry: 176081 };
    stub.push(JSON.stringify(aboard));
    const r4 = await p4;
    if (!r4.ok || r4.status !== "arrived") throw new Error("unreachable");
    expect(r4.onTransport).toEqual({ guid: "12345", entry: 176081 });

    // A status the SDK has no recipe for (one a later module could add)
    // passes through with no hint invented.
    const p3 = client.moveTo({ x: -1200, y: 983, z: 42 }, { timeout: 2000 });
    stub.push(JSON.stringify(moveResult("a_later_status", 4, 34)));
    const r3 = await p3;
    if (r3.ok) throw new Error("unreachable");
    expect(r3.status).toBe("a_later_status");
    expect(r3.hint).toBeUndefined();
    client.close();
    await stub.stop();
  });

  test("transferred resolves on SMSG_NEW_WORLD, even one that landed before the move result", async () => {
    // The postcondition is the server naming the new map,
    // never the dispatch. The server sends NEW_WORLD in the tick the portal
    // fires; the module's `transferred` result follows on the next world tick.
    const stub = startStub({ onConnect: () => frames(loginSequence) });
    const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
    await client.createSession({ character: "Fenwick" });

    const pending = client.moveTo({ x: -4839, y: -1330, z: 508 }, { timeout: 2000 });
    stub.push(JSON.stringify(transferPending(369, 30)));
    stub.push(JSON.stringify(newWorld(369, 31)));
    stub.push(JSON.stringify(moveResult("transferred", 1, 32)));
    const result = await pending;
    expect(result.ok).toBe(true);
    if (!result.ok || result.status !== "transferred") throw new Error("unreachable");
    expect(result.to).toEqual({ map: 369, x: 69.25, y: 10.26, z: -4.3, o: 3.1 });
    expect(result.position.x).toBe(-1205); // old-map position from the result
    expect(result.hint).toContain("map 369");
    // The cache holds the *arrival* point, not the old-map pos the result
    // carried: a `transferred` result is never folded into self position.
    expect(client.state.self.position?.value).toEqual({ map: 369, x: 69.25, y: 10.26, z: -4.3, o: 3.1 });
    client.close();
    await stub.stop();
  });

  test("teleported (same-map port) resolves on the own-guid MSG_MOVE_TELEPORT_ACK, never waits for NEW_WORLD", async () => {
    // a Hearthstone mid-move used to answer `transferred`, and
    // moveTo then waited 90s for an SMSG_NEW_WORLD that never comes on a
    // same-map port. The module now says `teleported`, and the arrival point
    // is the server's own teleport ack, sent before the result.
    const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate]) });
    const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
    await client.createSession({ character: "Fenwick" });

    const pending = client.moveTo({ x: -4839, y: -1330, z: 508 }, { timeout: 2000 });
    await untilAction(stub, "move_to");
    stub.push(JSON.stringify(teleportAck(30)));
    stub.push(JSON.stringify(moveResult("teleported", 1, 31)));
    const result = await pending;
    expect(result.ok).toBe(true);
    if (!result.ok || result.status !== "teleported") throw new Error("unreachable");
    expect(result.to).toEqual({ x: -8833.4, y: 625.9, z: 93.9, o: 0.5 });
    expect(result.position.x).toBe(-1205); // pre-teleport position from the result
    expect(result.hint).toContain("same-map teleport");
    // Self position is the arrival, on the same map; the result's pre-teleport
    // `pos` (seq 31, later) did not overwrite it.
    expect(client.state.self.position?.value).toEqual({ map: 0, x: -8833.4, y: 625.9, z: 93.9, o: 0.5 });
    expect(client.state.self.position?.seq).toBe(30);
    client.close();
    await stub.stop();
  });

  test("teleported with no teleport ack observed is ok:false, status intact, no 90s wait", async () => {
    // The ack wait is a fixed 5s (it normally hits the buffer), so give the
    // test room for exactly that.
    const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate]) });
    const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
    await client.createSession({ character: "Fenwick" });

    const started = Date.now();
    const pending = client.moveTo({ x: 1, y: 2, z: 3 }, { timeout: 60_000 });
    await untilAction(stub, "move_to");
    stub.push(JSON.stringify(moveResult("teleported", 1, 31)));
    const result = await pending;
    expect(result.ok).toBe(false);
    expect(result.status).toBe("teleported");
    if (result.ok) throw new Error("unreachable");
    expect(result.hint).toContain("MSG_MOVE_TELEPORT_ACK");
    expect(Date.now() - started).toBeLessThan(20_000);
    client.close();
    await stub.stop();
  }, 15_000);

  test("transferred with the transfer still pending at the deadline is ok:false, status intact", async () => {
    const stub = startStub({ onConnect: () => frames(loginSequence) });
    const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
    await client.createSession({ character: "Fenwick" });

    const pending = client.moveTo({ x: 1, y: 2, z: 3 }, { timeout: 300 });
    stub.push(JSON.stringify(transferPending(369, 30)));
    stub.push(JSON.stringify(moveResult("transferred", 1, 31)));
    const result = await pending;
    expect(result.ok).toBe(false);
    expect(result.status).toBe("transferred");
    if (result.ok) throw new Error("unreachable");
    expect(result.hint).toContain("map 369");
    expect(result.hint).toContain("waitForTransfer");
    client.close();
    await stub.stop();
  });

  test("a moveTo timeout says the character is still walking and how far is left", async () => {
    // fleet-nav-probe-freeplay-sonnet-20260823-c4: 27/27 short-timeout moves
    // had their verdict arrive *after* the timeout, and the bare "timed out"
    // message led the model to supersede a move that was about to succeed.
    const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate]) });
    const client = await inWorld(stub);

    const walk = client.moveTo({ x: -1000, y: 987.25, z: 42 }, { timeout: 1500 });
    await untilAction(stub, "move_to");
    stub.push(JSON.stringify(moveProgress)); // walked ~15y of the way, no verdict
    const err = (await walk.catch((e: unknown) => e)) as EventTimeoutError;
    expect(err).toBeInstanceOf(EventTimeoutError);
    expect(err.message).toContain("~15y covered");
    expect(err.message).toContain("~220y still to go");
    expect(err.message).toContain("the character is still walking");
    expect(err.message).toContain("this move's verdict will arrive later");
    expect(err.message).toContain("1.5–2× the straight line");
    expect(err.message).toContain("sdk.moveToAsync(target)");

    client.close();
    await stub.stop();
  });

  test("a timeout shorter than the likely walk is called out on the verdict, with no deadline set", async () => {
    // The pre-flight hint must not depend on a caller budget: the probes that
    // hit this had no deadline at all.
    const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate]) });
    const client = await inWorld(stub);

    const pending = client.moveTo({ x: -1000, y: 987.25, z: 42 }, { timeout: 5000 });
    await untilAction(stub, "move_to");
    stub.push(JSON.stringify(moveResult("arrived", 1, 31)));
    const result = await pending;

    expect(result.status).toBe("arrived");
    expect(result.hint).toContain("~235y in a straight line");
    expect(result.hint).toContain("against the 5s timeout it was given");
    expect(result.hint).toContain("1.5–2× the straight line");
    expect(result.hint).toContain("sdk.moveToAsync(target)");

    client.close();
    await stub.stop();
  });

  test("a generous caller timeout draws no mesh-slack hint", async () => {
    const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate]) });
    const client = await inWorld(stub);

    const pending = client.moveTo({ x: -1234.5, y: 990, z: 42 }, { timeout: 10_000 });
    await untilAction(stub, "move_to");
    stub.push(JSON.stringify(moveResult("arrived", 1, 31)));
    const result = await pending;

    expect(result.status).toBe("arrived");
    expect(result.hint).toBeUndefined();

    client.close();
    await stub.stop();
  });

  test("waitForTransfer: aborted, wrong_map, no_transfer, and a stale NEW_WORLD is not this transfer", async () => {
    const stub = startStub({ onConnect: () => frames(loginSequence) });
    const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
    await client.createSession({ character: "Fenwick" });

    // An earlier, completed transfer sits in the buffer; it must not answer a later wait.
    stub.push(JSON.stringify(newWorld(1, 30)));
    await client.events.waitFor((e) => e.seq === 30, { timeout: 1000 });
    const none = await client.waitForTransfer({ timeout: 200 });
    expect(none.status).toBe("no_transfer");

    const p1 = client.waitForTransfer({ timeout: 1000 });
    stub.push(JSON.stringify(transferPending(369, 31)));
    stub.push(JSON.stringify(transferAborted(369, 1, 32)));
    const r1 = await p1;
    expect(r1.ok).toBe(false);
    if (r1.status !== "aborted") throw new Error("unreachable");
    expect(r1.reason).toBe(1);
    expect(client.state.self.transfer).toBeUndefined();

    const p2 = client.waitForTransfer({ timeout: 1000, expectMap: 369 });
    stub.push(JSON.stringify(newWorld(0, 33)));
    const r2 = await p2;
    if (r2.status !== "wrong_map") throw new Error("unreachable");
    expect(r2.expected).toBe(369);
    expect(r2.actual).toBe(0);

    const p3 = client.waitForTransfer({ timeout: 200 });
    stub.push(JSON.stringify(transferPending(369, 34)));
    const r3 = await p3;
    if (r3.status !== "waiting") throw new Error("unreachable");
    expect(r3.toMap).toBe(369);
    client.close();
    await stub.stop();
  });

  test("a relog cannot resolve a moveTo against the previous session's stale result", async () => {
    // The module's moveId generator is per-session and restarts when the
    // session is recreated, so after a relog a fresh ack can reuse a moveId
    // that a stale buffered result still carries (probes
    // with 8s timeouts "resolved" in 59ms against pre-relog payloads). The
    // stub pins moveId 1 on every ack to force exactly that collision.
    const stub = startStub({
      onConnect: () => frames(loginSequence),
      routes: { action: () => json({ ok: true, action: "move_to", moveId: 1 }, 200) },
    });
    const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
    await client.createSession({ character: "Fenwick" });

    // First session: a completed move leaves its result in the buffer.
    const first = client.moveTo({ x: 1, y: 2, z: 3 }, { timeout: 2000 });
    stub.push(JSON.stringify(moveResult("arrived", 1, 36)));
    expect((await first).status).toBe("arrived");

    // Relog: the module recreates the session; seq and moveId both restart.
    await client.logout();
    await client.createSession({ character: "Fenwick" });
    for (const f of frames(loginSequence)) stub.push(f);

    // The stale result (moveId 1, seq 36) is still buffered. It must not
    // settle the new session's move: absence of a fresh result is a timeout.
    await expect(client.moveTo({ x: 4, y: 5, z: 6 }, { timeout: 100 })).rejects.toBeInstanceOf(
      EventTimeoutError,
    );

    // The new session's own result still resolves, buffered or live.
    const pending = client.moveTo({ x: 4, y: 5, z: 6 }, { timeout: 2000 });
    stub.push(JSON.stringify(moveResult("arrived", 1, 5)));
    const result = await pending;
    expect(result.status).toBe("arrived");
    expect(result.seq).toBe(5);

    client.close();
    await stub.stop();
  });

  test("a moveTo left pending across a recreate cannot resolve against the new session's colliding moveId", async () => {
    // The forward twin of the stale-buffer test above: the epoch guard must be
    // an *exact* match, not a floor. A move still pending when its session is
    // torn down and recreated has no verdict — the new session's first move
    // also carries moveId 1 (the module's generator is per-session), and it
    // must not settle the old waiter with the wrong session's position.
    const stub = startStub({
      onConnect: () => frames(loginSequence),
      routes: { action: () => json({ ok: true, action: "move_to", moveId: 1 }, 200) },
    });
    const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
    await client.createSession({ character: "Fenwick" });

    // A move that never gets its result before the session goes away. Settle
    // is captured eagerly so the rejection is never left unhandled.
    const stale = client
      .moveTo({ x: 1, y: 2, z: 3 }, { timeout: 900 })
      .then((r) => ({ settled: "resolved" as const, r }), (e: unknown) => ({ settled: "rejected" as const, e }));
    // Let the ack land so the waiter is registered before the recreate.
    await Bun.sleep(30);

    // Recreate the session; seq and moveId both restart.
    await client.logout();
    await client.createSession({ character: "Fenwick" });
    for (const f of frames(loginSequence)) stub.push(f);

    // The NEW session's result for ITS moveId 1 arrives while the old waiter
    // is still pending. The old moveTo must time out, not claim this verdict.
    stub.push(JSON.stringify(moveResult("arrived", 1, 5)));
    const outcome = await stale;
    expect(outcome.settled).toBe("rejected");
    if (outcome.settled === "rejected") expect(outcome.e).toBeInstanceOf(EventTimeoutError);

    // The new session's own moveTo still sees that (buffered) result.
    const fresh = await client.moveTo({ x: 1, y: 2, z: 3 }, { timeout: 2000 });
    expect(fresh.status).toBe("arrived");
    expect(fresh.seq).toBe(5);

    client.close();
    await stub.stop();
  });

  test("a request the module refuses still throws; a missing result times out", async () => {
    const refusing = startStub({
      routes: { action: () => json({ ok: false, error: "missing_position" }, 400) },
    });
    const a = await connect({ baseUrl: refusing.baseUrl, token: "t", subscribeEvents: false });
    const err = (await a.moveTo({ x: 1, y: 2, z: 3 }).catch((e) => e)) as WrathRequestError;
    expect(err).toBeInstanceOf(WrathRequestError);
    expect(err.code).toBe("missing_position");
    expect(err.kind).toBe("request");
    await refusing.stop();

    // No result event: the absence of an outcome is not an outcome.
    const silent = startStub();
    const b = await connect({ baseUrl: silent.baseUrl, token: "t", events: { reconnect: false } });
    await expect(b.moveTo({ x: 1, y: 2, z: 3 }, { timeout: 50 })).rejects.toBeInstanceOf(
      EventTimeoutError,
    );
    b.close();
    await silent.stop();
  });

  test("stop and face ack their own shapes", async () => {
    const stub = startStub();
    const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
    expect((await client.stop()).action).toBe("stop");
    expect((await client.face(1.57)).orientation).toBe(1.57);
    expect((await client.face({ x: 1, y: 2 })).action).toBe("face");
    client.close();
    await stub.stop();
  });

  test("face refuses a guid or a name locally and says to pass the unit's position", async () => {
    const stub = startStub();
    const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
    const sent = stub.actions.length;
    // The signature takes a number or a point; a model passing a guid is the case under test.
    const err = (await client.face(CREATURE_GUID as unknown as number).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(TypeError);
    expect(err.message).toContain("not a guid or a name");
    expect(err.message).toContain("sdk.face({ x: unit.x, y: unit.y })");
    expect(stub.actions.length).toBe(sent);
    client.close();
    await stub.stop();
  });
});

describe("client: waiting on the world", () => {
  test("waitForNearby resolves once the cache — not one event — satisfies it", async () => {
    const stub = startStub({ onConnect: () => frames(loginSequence) });
    const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
    await client.createSession({ character: "Fenwick" });

    // A named creature needs two events: the create block and the query answer.
    const pending = client.waitForNearby(
      (o) => o.objectType?.value === "unit" && o.name !== undefined,
      { timeout: 2000 },
    );
    stub.push(JSON.stringify(creatureCreate));
    stub.push(JSON.stringify(creatureQuery));
    const obj = await pending;

    expect(obj.name?.value).toBe("Thistlebore");
    expect(obj.level?.value).toBe(4);
    expect(client.state.closest()?.guid).toBe(obj.guid);

    // Already satisfied: resolves from the cache without another event.
    expect((await client.waitForNearby((o) => o.guid === obj.guid, { timeout: 50 })).guid).toBe(
      obj.guid,
    );
    client.close();
    await stub.stop();
  });

  test("waitForNearby times out rather than inventing an object", async () => {
    const stub = startStub();
    const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
    await expect(client.waitForNearby(() => true, { timeout: 30 })).rejects.toBeInstanceOf(
      EventTimeoutError,
    );
    client.close();
    await stub.stop();
  });
});

describe("client: the two error channels", () => {
  test("a request error is a WrathRequestError of kind request", async () => {
    const stub = startStub({
      routes: { session: () => json({ ok: false, error: "token_in_use" }, 409) },
    });
    const client = await connect({ baseUrl: stub.baseUrl, token: "t", subscribeEvents: false });
    const err = (await client.createSession({ character: "Fenwick" }).catch((e) => e)) as WrathRequestError;
    expect(err).toBeInstanceOf(WrathRequestError);
    expect(err.status).toBe(409);
    expect(err.code).toBe("token_in_use");
    expect(err.kind).toBe("request");
    await stub.stop();
  });

  test("a synchronous game rejection is kind game, with the result code parsed out", async () => {
    const stub = startStub({
      routes: {
        session: () => json({ ok: false, error: "char_create_failed_code_47" }, 502),
      },
    });
    const client = await connect({ baseUrl: stub.baseUrl, token: "t", subscribeEvents: false });
    const err = (await client.createSession({ character: "Fenwick" }).catch((e) => e)) as WrathRequestError;
    expect(err.kind).toBe("game");
    expect(err.charCreateResultCode).toBe(47);
    expect(err.status).toBe(502);
    await stub.stop();
  });

  test("login_failed and timeout are game-level too", async () => {
    for (const [code, status] of [
      ["login_failed", 502],
      ["timeout", 504],
    ] as const) {
      const stub = startStub({ routes: { session: () => json({ ok: false, error: code }, status) } });
      const client = await connect({ baseUrl: stub.baseUrl, token: "t", subscribeEvents: false });
      const err = (await client.createSession({ character: "F" }).catch((e) => e)) as WrathRequestError;
      expect(err.kind).toBe("game");
      expect(err.code).toBe(code);
      await stub.stop();
    }
  });

  test("an error code this SDK revision does not know still parses", async () => {
    const stub = startStub({
      routes: { action: () => json({ ok: false, error: "some_future_code" }, 400) },
    });
    const client = await connect({ baseUrl: stub.baseUrl, token: "t", subscribeEvents: false });
    const err = (await client.say("hi").catch((e) => e)) as WrathRequestError;
    expect(err.code).toBe("some_future_code");
    expect(err.kind).toBe("request");
    await stub.stop();
  });

  test("an unreachable module is a transport error", async () => {
    const stub = startStub();
    const port = new URL(stub.baseUrl).port;
    await stub.stop();
    const client = await connect({
      baseUrl: `http://127.0.0.1:${port}`,
      token: "t",
      subscribeEvents: false,
      requestTimeoutMs: 500,
    });
    await expect(client.health()).rejects.toBeInstanceOf(WrathTransportError);
  });

  test("a response that does not match the protocol is a transport error", async () => {
    const stub = startStub({ routes: { health: () => json({ ok: true, module: 42 }, 200) } });
    const client = await connect({ baseUrl: stub.baseUrl, token: "t", subscribeEvents: false });
    await expect(client.health()).rejects.toBeInstanceOf(WrathTransportError);
    await stub.stop();
  });

  test("a non-JSON body is a transport error", async () => {
    const stub = startStub({ routes: { health: () => new Response("<html>", { status: 200 }) } });
    const client = await connect({ baseUrl: stub.baseUrl, token: "t", subscribeEvents: false });
    await expect(client.health()).rejects.toBeInstanceOf(WrathTransportError);
    await stub.stop();
  });
});

// ------------------------------------------------ quest/combat helper machines
//
// Each of these drives a helper against the stub and pushes the events the
// module would have emitted, so what is under test is the state machine: which
// actions it sends, in which order, and which outcome it settles on.

/** A client already in the world, with our own create block folded in. */
async function inWorld(stub: StubServer) {
  const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
  await client.createSession({ character: "Fenwick" });
  await client.events.waitForOpcode("SMSG_LOGIN_VERIFY_WORLD", { timeout: 2000 });
  return client;
}

/** Wait until the stub has recorded an action, so a push can follow it. */
async function untilAction(stub: StubServer, action: string, from = 0): Promise<number> {
  for (let i = 0; i < 200; i++) {
    const at = stub.actions.findIndex((a, idx) => idx >= from && a.action === action);
    if (at >= 0) return at;
    await Bun.sleep(5);
  }
  throw new Error(`stub never saw action ${action}; saw ${stub.actions.map((a) => a.action).join(",")}`);
}

const combatWorld = () => frames([...loginSequence, selfCreate, creatureCreate, creatureQuery]);
/**
 * Ourselves walked up to the fixture creature, which stands ~35y from the
 * login position: NPC interaction calls are refused locally past the reach
 * ceiling.
 */
const walkedUp = () => selfArrived(20, { x: -1202, y: 980, z: 42 });
/** The combat world with ourselves walked up to the creature (`walkedUp`). */
const npcWorld = () => frames([...loginSequence, selfCreate, creatureCreate, creatureQuery, walkedUp()]);
const chestWorld = () => frames([...loginSequence, selfCreate, chestCreate]);

/**
 * The fixture creature launched just now on a spline toward `self` (a mob
 * chasing us), over an hour: for a whole test it is still at its start, while
 * the spline's destination is our own position.
 */
const chaseFrom = (start: { x: number; y: number; z: number }, self: { x: number; y: number; z: number }, seq: number) => ({
  ...monsterMove,
  seq,
  ts: Date.now(),
  data: { ...monsterMove.data, pos: start, destination: { x: self.x, y: self.y, z: self.z }, durationMs: 3_600_000 },
});

describe("client: attackStart selects what it attacks", () => {
  const OTHER = "17379391038838735001";
  const selected = (guid: string, seq: number) => ({
    seq,
    opcode: "SMSG_UPDATE_OBJECT",
    opcodeId: 0x0a9,
    ts: Date.now(),
    data: { blocks: 1, objects: [{ update: "values", guid: SELF_GUID, fields: { targetGuid: guid } }] },
  });
  const sent = (stub: StubServer) => stub.actions.map((a) => `${a.action} ${a.guid ?? ""}`.trim());

  test("the selection goes out ahead of the swing, once while it holds", async () => {
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    const ack = await client.attackStart(CREATURE_GUID);
    expect(ack).toMatchObject({ ok: true, action: "attack_start" });
    expect(sent(stub)).toEqual([`set_target ${CREATURE_GUID}`, `attack_start ${CREATURE_GUID}`]);
    stub.push(JSON.stringify(selected(CREATURE_GUID, 60)));
    await client.events.waitFor((e) => e.seq === 60, { timeout: 2000 });
    await client.attackStop();
    await client.attackStart(CREATURE_GUID);
    expect(sent(stub).slice(2)).toEqual(["attack_stop", `attack_start ${CREATURE_GUID}`]);
    client.close();
    await stub.stop();
  });

  test("a target already set is not set again; another, a cleared one and one the server changed are", async () => {
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    await client.setTarget(CREATURE_GUID);
    await client.attackStart(CREATURE_GUID);
    await client.attackStart(OTHER);
    await client.setTarget(CREATURE_GUID);
    await client.attackStart(CREATURE_GUID);
    await client.clearTarget();
    await client.attackStart(CREATURE_GUID);
    expect(sent(stub)).toEqual([
      `set_target ${CREATURE_GUID}`, `attack_start ${CREATURE_GUID}`,
      `set_target ${OTHER}`, `attack_start ${OTHER}`,
      `set_target ${CREATURE_GUID}`, `attack_start ${CREATURE_GUID}`,
      "clear_target", `set_target ${CREATURE_GUID}`, `attack_start ${CREATURE_GUID}`,
    ]);
    stub.push(JSON.stringify(selected("0", 61)));
    await client.events.waitFor((e) => e.seq === 61, { timeout: 2000 });
    await client.attackStart(CREATURE_GUID);
    expect(sent(stub).slice(-2)).toEqual([`set_target ${CREATURE_GUID}`, `attack_start ${CREATURE_GUID}`]);
    client.close();
    await stub.stop();
  });

  test("an attack refused before it is sent selects nothing", async () => {
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    expect(() => client.attackStart("nobody of that name")).toThrow();
    expect(() => client.attackStart(undefined as unknown as string)).toThrow();
    expect(stub.actions).toEqual([]);
    client.close();
    await stub.stop();
  });
});

describe("client: killTarget", () => {
  test("targets, faces, swings, and settles when the target's health hits zero", async () => {
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);

    const fight = client.killTarget(CREATURE_GUID, {
      timeout: 5000,
      refaceIntervalMs: 20,
      pollIntervalMs: 10,
      // Long enough that the re-approach never fires in this test.
      reapproachIntervalMs: 60_000,
      // Wider than the fixture's ~35y gap, so neither approach walks: this
      // test is about the swing loop, not about closing the distance.
      meleeRange: 100,
    });
    await untilAction(stub, "attack_start");
    // A client faces continuously; the module needs telling, or swings miss.
    await Bun.sleep(60);
    stub.push(JSON.stringify(creatureHealth(0, 61)));
    const result = await fight;

    expect(result).toMatchObject({
      ok: true,
      status: "killed",
      guid: CREATURE_GUID,
      swings: 0,
      attacking: false,
    });
    expect(result.detail).toContain("auto-attack stopped");
    const sent = stub.actions.map((a) => a.action);
    expect(sent.slice(0, 3)).toEqual(["set_target", "face", "attack_start"]);
    // Re-faced while swinging, and stopped swinging on the way out.
    expect(sent.filter((a) => a === "face").length).toBeGreaterThan(1);
    expect(sent.at(-1)).toBe("attack_stop");
    expect(stub.actions[0]?.guid).toBe(CREATURE_GUID);

    client.close();
    await stub.stop();
  });

  test("counts our own swings and ignores the ones aimed at us", async () => {
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    const fight = client.killTarget(CREATURE_GUID, {
      timeout: 5000,
      pollIntervalMs: 10,
      meleeRange: 100,
    });
    await untilAction(stub, "attack_start");
    stub.push(JSON.stringify(swing(SELF_GUID, CREATURE_GUID, 62)));
    stub.push(JSON.stringify(swing(CREATURE_GUID, SELF_GUID, 63)));
    stub.push(JSON.stringify(swing(SELF_GUID, CREATURE_GUID, 64)));
    stub.push(JSON.stringify(creatureHealth(0, 65)));
    const result = await fight;
    expect(result.swings).toBe(2);
    client.close();
    await stub.stop();
  });

  test("our own death ends the fight, and says so", async () => {
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    const fight = client.killTarget(CREATURE_GUID, {
      timeout: 5000,
      pollIntervalMs: 10,
      meleeRange: 100,
    });
    await untilAction(stub, "attack_start");
    stub.push(JSON.stringify(selfHealth(0, 66)));
    const result = await fight;
    expect(result.ok).toBe(false);
    expect(result.status).toBe("player_died");
    client.close();
    await stub.stop();
  });

  test("a target that leaves view alive is lost, not killed", async () => {
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    const fight = client.killTarget(CREATURE_GUID, {
      timeout: 5000,
      pollIntervalMs: 10,
      meleeRange: 100,
    });
    await untilAction(stub, "attack_start");
    stub.push(JSON.stringify({ ...creatureOutOfRange, seq: 67 }));
    const result = await fight;
    expect(result.ok).toBe(false);
    expect(result.status).toBe("lost");
    client.close();
    await stub.stop();
  });

  test("a guid the cache never held is not reported as 'target left view alive'", async () => {
    // The old detail claimed a mob "left view alive" for a guid that never
    // named anything observable — a false statement about a fight that never
    // existed. never-seen and genuinely-lost must read differently.
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    const result = await client.killTarget("999", { timeout: 5000, pollIntervalMs: 10, meleeRange: 100 });
    expect(result.ok).toBe(false);
    expect(result.status).toBe("lost");
    expect(result.detail).toContain("never in view");
    expect(result.detail).not.toContain("left view");
    client.close();
    await stub.stop();
  });

  test("a non-canonical guid string still finds the cached target", async () => {
    // The nearby-cache keys are canonical decimal strings; the caller's guid
    // is canonicalised the same way, so "0<guid>" fights the same mob instead
    // of insta-reporting it lost.
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    const fight = client.killTarget(`0${CREATURE_GUID}`, {
      timeout: 5000,
      pollIntervalMs: 10,
      meleeRange: 100,
    });
    await untilAction(stub, "attack_start");
    stub.push(JSON.stringify(creatureHealth(0, 61)));
    const result = await fight;
    expect(result.ok).toBe(true);
    expect(result.status).toBe("killed");
    expect(result.guid).toBe(CREATURE_GUID);
    client.close();
    await stub.stop();
  });

  test("a guid string that does not parse is rejected before any opcode", async () => {
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    await expect(client.killTarget("Kobold Worker")).rejects.toThrow(/neither a decimal guid nor the name of anything in view/);
    expect(stub.actions).toHaveLength(0);
    client.close();
    await stub.stop();
  });

  test("a UnitView from state.units(...) can be passed straight in", async () => {
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    const unit = client.state.units().find((u) => u.guid === CREATURE_GUID)!;
    expect(unit).toBeDefined();
    const fight = client.killTarget(unit, {
      timeout: 5000,
      pollIntervalMs: 10,
      meleeRange: 100,
    });
    await untilAction(stub, "attack_start");
    stub.push(JSON.stringify(creatureHealth(0, 61)));
    const result = await fight;
    expect(result.ok).toBe(true);
    expect(result.status).toBe("killed");
    expect(result.guid).toBe(CREATURE_GUID);
    expect(stub.actions[0]?.guid).toBe(CREATURE_GUID);
    client.close();
    await stub.stop();
  });

  test("passing a plain object with no .guid is rejected with a pointer to state.units", async () => {
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    await expect(client.killTarget({ name: "boar" } as never)).rejects.toThrow(
      /killTarget\(guid\).*no usable \.guid.*state\.units/s,
    );
    expect(stub.actions).toHaveLength(0);
    client.close();
    await stub.stop();
  });

  test("a target that will not die times out as a value, not a throw", async () => {
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    const result = await client.killTarget(CREATURE_GUID, {
      timeout: 60,
      pollIntervalMs: 10,
      meleeRange: 100,
    });
    expect(result.ok).toBe(false);
    expect(result.status).toBe("timeout");
    client.close();
    await stub.stop();
  });

  test.each(["moving", "stunned", "falling"])("a face refused %s does not end the fight", async (code) => {
    // The module answers `face` with `409 moving` while a move is running,
    // `409 stunned` while a stun holds the character, and `409 falling` in
    // the air. A real client
    // faces continuously and cannot fail at it, so the loop has to shrug
    // these off — otherwise every fight dies on a re-face tick.
    const stub = startStub({
      onConnect: () => combatWorld(),
      failAction: (action) =>
        action === "face" ? json({ ok: false, error: code }, 409) : undefined,
    });
    const client = await inWorld(stub);
    const fight = client.killTarget(CREATURE_GUID, {
      timeout: 5000,
      refaceIntervalMs: 20,
      pollIntervalMs: 10,
      reapproachIntervalMs: 60_000,
      meleeRange: 100,
    });
    await untilAction(stub, "attack_start");
    await Bun.sleep(60);
    stub.push(JSON.stringify(creatureHealth(0, 84)));
    expect((await fight).ok).toBe(true);
    expect(stub.actions.filter((a) => a.action === "face").length).toBeGreaterThan(1);
    client.close();
    await stub.stop();
  });

  test("closes to melee before the first swing, and re-approaches after", async () => {
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    const fight = client.killTarget(CREATURE_GUID, {
      timeout: 5000,
      pollIntervalMs: 10,
      reapproachIntervalMs: 20,
      meleeRange: 5,
    });
    // The creature is ~35y away in the fixtures, so the walk comes first: a
    // swing from 35 yards is a 0-swing timeout waiting to happen.
    const moveAt = await untilAction(stub, "move_to");
    stub.push(JSON.stringify(moveResult("arrived", 1, 68)));
    const attackAt = await untilAction(stub, "attack_start", moveAt);
    expect(attackAt).toBeGreaterThan(moveAt);
    stub.push(JSON.stringify(creatureHealth(0, 69)));
    expect((await fight).ok).toBe(true);
    client.close();
    await stub.stop();
  });

  test("a mob chasing us is approached and faced where it is, not at its destination (ourselves)", async () => {
    // A chaser's spline ends on us, so aiming at the destination measured
    // 0y, skipped the approach and faced our own feet.
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    const self = client.state.self.position!.value;
    const start = { x: -1200, y: 980, z: 42 };
    stub.push(JSON.stringify(chaseFrom(start, self, 60)));
    await Bun.sleep(20);
    const fight = client.killTarget(CREATURE_GUID, {
      timeout: 5000,
      pollIntervalMs: 10,
      reapproachIntervalMs: 60_000,
      meleeRange: 5,
    });
    const moveAt = await untilAction(stub, "move_to");
    const walk = stub.actions[moveAt] as unknown as { x: number; y: number };
    expect(Math.hypot(walk.x - start.x, walk.y - start.y)).toBeLessThan(0.5);
    stub.push(JSON.stringify(moveResult("arrived", 1, 68)));
    const attackAt = await untilAction(stub, "attack_start", moveAt);
    const faced = stub.actions.slice(moveAt, attackAt).filter((a) => a.action === "face") as unknown as {
      x: number;
      y: number;
    }[];
    expect(faced.length).toBeGreaterThan(0);
    for (const f of faced) expect(Math.hypot(f.x - start.x, f.y - start.y)).toBeLessThan(0.5);
    stub.push(JSON.stringify(creatureHealth(0, 69)));
    expect((await fight).ok).toBe(true);
    client.close();
    await stub.stop();
  });

  test("a timeout leaves the character swinging, and says so", async () => {
    // Defect A: the old helper disarmed on the way out of *every* fight,
    // including one both combatants walked out of alive. The server swings from
    // one CMSG_ATTACKSWING until it is cancelled, so cancelling mid-fight is
    // how a character stands there and dies.
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    const result = await client.killTarget(CREATURE_GUID, {
      timeout: 60,
      pollIntervalMs: 10,
      meleeRange: 100,
    });
    expect(result.status).toBe("timeout");
    expect(result.attacking).toBe(true);
    expect(result.detail).toContain("still auto-attacking");
    expect(stub.actions.map((a) => a.action)).not.toContain("attack_stop");
    // In range the whole time (meleeRange 100 against ~35y): a fight, and the
    // detail says so.
    expect(result.reached).toBe(true);
    expect(result.distance).toBeCloseTo(35.3, 1);
    expect(result.detail).toStartWith("timed out with both alive; ");
    client.close();
    await stub.stop();
  });

  test("an approach that runs out the timeout reads as never reaching melee range, with how far the walk got", async () => {
    // A DeepSeek probe read "timed out with both alive (approach never
    // finished); still auto-attacking" as a fight it had lost: the walk had
    // used the whole deadline and no swing was ever possible.
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    // The walk's own floor is 1s, so this waits that long for a verdict that
    // never comes, part of the way there.
    const fight = client.killTarget(CREATURE_GUID, { timeout: 50, pollIntervalMs: 10, meleeRange: 5 });
    await untilAction(stub, "move_to");
    stub.push(JSON.stringify({ ...moveProgress, seq: 70 })); // ~15y walked, ~21y to go
    const result = await fight;
    expect(result).toMatchObject({ ok: false, status: "timeout", swings: 0, attacking: true, reached: false });
    expect(result.distance).toBeCloseTo(20.6, 1);
    expect(result.detail).toMatch(
      /^never reached melee range: ~1[45]y covered, ~21y still to go to \(-1200\.0, 980\.0\) when the timeout ran out; the character is still walking; nothing in view targets you; your health 80%; still auto-attacking/,
    );
    expect(result.detail).not.toContain("both alive");
    client.close();
    await stub.stop();
  });

  test("a walk that arrives clears what an earlier walk said, and reaching melee range is recorded", async () => {
    // The opening walk is superseded (another caller's moveTo); the re-approach
    // arrives and the fight is won. The old detail still said "(approach:
    // superseded)" on the kill.
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    const fight = client.killTarget(CREATURE_GUID, {
      timeout: 5000,
      pollIntervalMs: 10,
      reapproachIntervalMs: 20,
      meleeRange: 5,
    });
    const first = await untilAction(stub, "move_to");
    // The superseded verdict leaves us 5.1y off: just outside melee range.
    stub.push(JSON.stringify(moveResult("superseded", 1, 70)));
    const second = await untilAction(stub, "move_to", first + 1);
    const close = moveResult("arrived", 2, 71) as { data: { pos: Record<string, number> } };
    close.data.pos = { x: -1201, y: 980, z: 42, o: 0 };
    stub.push(JSON.stringify(close));
    await untilAction(stub, "attack_start", second);
    stub.push(JSON.stringify(creatureHealth(0, 72)));
    const result = await fight;
    expect(result).toMatchObject({ ok: true, status: "killed", reached: true, distance: 1 });
    expect(result.detail).toBe("target died; auto-attack stopped");
    client.close();
    await stub.stop();
  });

  test("a lost target also leaves the character swinging", async () => {
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    const fight = client.killTarget(CREATURE_GUID, {
      timeout: 5000,
      pollIntervalMs: 10,
      meleeRange: 100,
    });
    await untilAction(stub, "attack_start");
    stub.push(JSON.stringify({ ...creatureOutOfRange, seq: 90 }));
    const result = await fight;
    expect(result.status).toBe("lost");
    expect(result.attacking).toBe(true);
    expect(stub.actions.map((a) => a.action)).not.toContain("attack_stop");
    client.close();
    await stub.stop();
  });

  test("disengage: true breaks off even when the fight did not end", async () => {
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    const result = await client.killTarget(CREATURE_GUID, {
      timeout: 60,
      pollIntervalMs: 10,
      meleeRange: 100,
      disengage: true,
    });
    expect(result.status).toBe("timeout");
    expect(result.attacking).toBe(false);
    expect(stub.actions.at(-1)?.action).toBe("attack_stop");
    client.close();
    await stub.stop();
  });

  test("abortBelowHealthPct breaks off on our own health, with the numbers", async () => {
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    const fight = client.killTarget(CREATURE_GUID, {
      timeout: 5000,
      pollIntervalMs: 10,
      meleeRange: 100,
      abortBelowHealthPct: 30,
    });
    await untilAction(stub, "attack_start");
    // The fixture character is 80/100; drop it to 20/100.
    stub.push(JSON.stringify(selfHealth(20, 91)));
    const result = await fight;

    expect(result.ok).toBe(false);
    expect(result.status).toBe("aborted_low_health");
    expect(result.healthPct).toBe(20);
    expect(result.detail).toContain("30% floor");
    // Breaking off is the whole point, so this is the one case that disarms.
    expect(result.attacking).toBe(false);
    expect(stub.actions.at(-1)?.action).toBe("attack_stop");
    client.close();
    await stub.stop();
  });

  test("an unobserved health never trips the low-health abort", async () => {
    // No self create block in this world, so `state.self.health` is undefined —
    // which must not read as 0%.
    const stub = startStub({ onConnect: () => frames([...loginSequence, creatureCreate, creatureQuery]) });
    const client = await inWorld(stub);
    const result = await client.killTarget(CREATURE_GUID, {
      timeout: 60,
      pollIntervalMs: 10,
      meleeRange: 100,
      abortBelowHealthPct: 90,
    });
    expect(result.status).toBe("timeout");
    expect(result.healthPct).toBeUndefined();
    client.close();
    await stub.stop();
  });

  test("a mid-fight ATTACKSTOP from the server is re-armed", async () => {
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    const fight = client.killTarget(CREATURE_GUID, {
      timeout: 5000,
      pollIntervalMs: 10,
      refaceIntervalMs: 60_000,
      reapproachIntervalMs: 60_000,
      meleeRange: 100,
    });
    const first = await untilAction(stub, "attack_start");
    // Ours, we are not dead, and the victim is still the target: swing again.
    stub.push(JSON.stringify(attackStopped(SELF_GUID, CREATURE_GUID, false, 92)));
    await untilAction(stub, "attack_start", first + 1);
    stub.push(JSON.stringify(creatureHealth(0, 93)));
    expect((await fight).ok).toBe(true);
    client.close();
    await stub.stop();
  });

  test("an ATTACKSTOP that is not ours, or names another victim, is ignored", async () => {
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    const fight = client.killTarget(CREATURE_GUID, {
      timeout: 5000,
      pollIntervalMs: 10,
      refaceIntervalMs: 60_000,
      reapproachIntervalMs: 60_000,
      meleeRange: 100,
    });
    await untilAction(stub, "attack_start");
    stub.push(JSON.stringify(attackStopped(CREATURE_GUID, SELF_GUID, false, 94)));
    stub.push(JSON.stringify(attackStopped(SELF_GUID, PLAYER_GUID, false, 95)));
    stub.push(JSON.stringify(attackStopped(SELF_GUID, CREATURE_GUID, true, 96)));
    await Bun.sleep(60);
    expect(stub.actions.filter((a) => a.action === "attack_start")).toHaveLength(1);
    stub.push(JSON.stringify(creatureHealth(0, 97)));
    expect((await fight).ok).toBe(true);
    client.close();
    await stub.stop();
  });
});

describe("client: chests", () => {
  test("interact on a chest is refused with the way that works", async () => {
    const stub = startStub({ onConnect: () => chestWorld() });
    const client = await inWorld(stub);
    await client.waitForNearby((o) => o.guid === CHEST_GUID, { timeout: 2000 });
    const res = await client.interact(CHEST_GUID);
    expect(res).toMatchObject({ ok: false, status: "chest" });
    if (res.ok) throw new Error("unreachable");
    expect(res.hint).toContain("lootCorpse");
    expect(stub.actions.map((a) => a.action)).not.toContain("interact");
    client.close();
    await stub.stop();
  });

  test("lootCorpse on a chest casts the Opening ladder, then empties the window the client's way", async () => {
    const stub = startStub({ onConnect: () => chestWorld() });
    const client = await inWorld(stub);
    await client.waitForNearby((o) => o.guid === CHEST_GUID, { timeout: 2000 });
    const pending = client.lootCorpse(CHEST_GUID, { timeout: 2000 });
    // Open Kneeling (6478) first; the lock is a plain "Open" (5), so the
    // server refuses it before the cast starts and the ladder moves on.
    const first = await untilAction(stub, "cast_spell");
    expect(stub.actions[first]).toMatchObject({ action: "cast_spell", spellId: 6478, targetGuid: CHEST_GUID });
    stub.push(JSON.stringify(castFailed(70, 6478)));
    const second = await untilAction(stub, "cast_spell", first + 1);
    expect(stub.actions[second]).toMatchObject({ action: "cast_spell", spellId: 3365, targetGuid: CHEST_GUID });
    stub.push(JSON.stringify(chestLootResponse(71, 25)));
    await untilAction(stub, "loot_release");
    stub.push(JSON.stringify(itemPushed(72)));
    stub.push(JSON.stringify(lootRelease(73)));
    const loot = await pending;
    expect(loot).toMatchObject({ ok: true, status: "looted", gold: 25, items: [{ itemId: ITEM_ENTRY, count: 1 }] });
    // The auto-loot sequence is sent from the SDK: no loot_all (CMSG_LOOT is
    // dropped for a game object guid), one store per slot, money, release.
    const after = stub.actions.slice(second + 1).map((a) => a.action);
    expect(after).toEqual(["loot_item", "loot_money", "loot_release"]);
    expect(stub.actions.map((a) => a.action)).not.toContain("loot_all");
    client.close();
    await stub.stop();
  });

  test("a chest no open-hand spell fits is not_opened, with the last refusal", async () => {
    const stub = startStub({ onConnect: () => chestWorld() });
    const client = await inWorld(stub);
    await client.waitForNearby((o) => o.guid === CHEST_GUID, { timeout: 2000 });
    const pending = client.lootCorpse(CHEST_GUID, { timeout: 2000 });
    let from = 0;
    for (const [i, spellId] of [6478, 3365, 6247, 6477].entries()) {
      from = (await untilAction(stub, "cast_spell", from)) + 1;
      stub.push(JSON.stringify(castFailed(80 + i, spellId)));
    }
    const loot = await pending;
    expect(loot).toMatchObject({ ok: false, status: "not_opened", reason: 12, items: [] });
    expect(stub.actions.filter((a) => a.action === "cast_spell")).toHaveLength(4);
    client.close();
    await stub.stop();
  });

  test("a refusal other than bad-targets ends the ladder at once", async () => {
    const stub = startStub({ onConnect: () => chestWorld() });
    const client = await inWorld(stub);
    await client.waitForNearby((o) => o.guid === CHEST_GUID, { timeout: 2000 });
    const pending = client.lootCorpse(CHEST_GUID, { timeout: 2000 });
    await untilAction(stub, "cast_spell");
    stub.push(JSON.stringify(castFailed(70, 6478, 45))); // SPELL_FAILED_MOVING
    const loot = await pending;
    expect(loot).toMatchObject({ ok: false, status: "not_opened", reason: 45 });
    expect(stub.actions.filter((a) => a.action === "cast_spell")).toHaveLength(1);
    client.close();
    await stub.stop();
  });
});

describe("client: lootCorpse", () => {
  test("an emptied corpse reports what was actually stored", async () => {
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    const pending = client.lootCorpse(CREATURE_GUID, { timeout: 2000 });
    await untilAction(stub, "loot_all");
    // Solo loot: the window slot arrives as LOOT_SLOT_TYPE_OWNER (4).
    stub.push(JSON.stringify(lootResponse(70)));
    stub.push(JSON.stringify(itemPushed(71)));
    stub.push(JSON.stringify(lootRelease(72)));
    const loot = await pending;
    expect(loot.ok).toBe(true);
    expect(loot.gold).toBe(37);
    expect(loot.items).toEqual([{ itemId: ITEM_ENTRY, count: 1 }]);
    client.close();
    await stub.stop();
  });

  test("a push that trails the release is still counted", async () => {
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    const pending = client.lootCorpse(CREATURE_GUID, { timeout: 2000 });
    await untilAction(stub, "loot_all");
    stub.push(JSON.stringify(lootResponse(70, 0))); // ALLOW_LOOT counts too
    stub.push(JSON.stringify(lootRelease(71)));
    stub.push(JSON.stringify(itemPushed(72)));
    const loot = await pending;
    expect(loot).toMatchObject({ ok: true, status: "looted", items: [{ itemId: ITEM_ENTRY, count: 1 }] });
    client.close();
    await stub.stop();
  });

  test("a window whose items never reach the bag is not a success", async () => {
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    const pending = client.lootCorpse(CREATURE_GUID, { timeout: 300 });
    await untilAction(stub, "loot_all");
    stub.push(JSON.stringify(lootResponse(70)));
    stub.push(JSON.stringify(lootRelease(71)));
    // No SMSG_ITEM_PUSH_RESULT ever arrives: bags full, or a broken replay.
    const loot = await pending;
    expect(loot.ok).toBe(false);
    if (loot.ok || loot.status !== "none_stored") throw new Error(`unexpected ${loot.status}`);
    expect(loot.items).toEqual([]);
    expect(loot.window.map((i) => i.itemId)).toEqual([ITEM_ENTRY]);
    expect(loot.gold).toBe(37);
    client.close();
    await stub.stop();
  });

  test("group-only slot types are not expected to be stored", async () => {
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    const pending = client.lootCorpse(CREATURE_GUID, { timeout: 2000 });
    await untilAction(stub, "loot_all");
    stub.push(JSON.stringify(lootResponse(70, 3))); // LOCKED: shown, never auto-stored
    stub.push(JSON.stringify(lootRelease(71)));
    const loot = await pending;
    // Nothing was expected, so nothing missing: gold-only success, no items.
    expect(loot).toMatchObject({ ok: true, status: "looted", gold: 37, items: [] });
    client.close();
    await stub.stop();
  });

  test("a corpse with nothing on it is an answer, not a failure", async () => {
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    const pending = client.lootCorpse(CREATURE_GUID, { timeout: 2000 });
    await untilAction(stub, "loot_all");
    stub.push(JSON.stringify(lootRelease(72)));
    const loot = await pending;
    expect(loot).toEqual({ ok: false, status: "empty", gold: 0, items: [] });
    client.close();
    await stub.stop();
  });

  test("silence is neither, and throws", async () => {
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    await expect(client.lootCorpse(CREATURE_GUID, { timeout: 40 })).rejects.toBeInstanceOf(
      EventTimeoutError,
    );
    client.close();
    await stub.stop();
  });

  test("a loot the server refuses settles at once with the reason, not a timeout", async () => {
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    // A long timeout: the refusal, not the clock, must end the wait.
    const pending = client.lootCorpse(CREATURE_GUID, { timeout: 60_000 });
    await untilAction(stub, "loot_all");
    const sent = Date.now();
    stub.push(JSON.stringify(lootError(70, 4))); // LOOT_ERROR_TOO_FAR
    const loot = await pending;
    expect(Date.now() - sent).toBeLessThan(5_000);
    expect(loot).toEqual({
      ok: false,
      status: "refused",
      gold: 0,
      items: [],
      reason: 4,
      error: "too_far",
      hint: "loot refused: too far away; move within reach of the corpse and retry",
    });
    // No release was waited on or sent: the server opened nothing.
    expect(stub.actions.map((a) => a.action)).not.toContain("loot_release");
    expect(client.state.lastLoot()).toBeUndefined();
    client.close();
    await stub.stop();
  });

  test("a refusal code the SDK does not name is still a refusal", async () => {
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    const pending = client.lootCorpse(CREATURE_GUID, { timeout: 2000 });
    await untilAction(stub, "loot_all");
    stub.push(JSON.stringify(lootError(70, 99)));
    const loot = await pending;
    expect(loot).toMatchObject({ ok: false, status: "refused", reason: 99, error: "unknown" });
    client.close();
    await stub.stop();
  });

  test("a chest whose loot the server refuses after the cast is refused too", async () => {
    const stub = startStub({ onConnect: () => chestWorld() });
    const client = await inWorld(stub);
    await client.waitForNearby((o) => o.guid === CHEST_GUID, { timeout: 2000 });
    const pending = client.lootCorpse(CHEST_GUID, { timeout: 2000 });
    await untilAction(stub, "cast_spell");
    stub.push(JSON.stringify(lootError(70, 0, CHEST_GUID))); // LOOT_ERROR_DIDNT_KILL
    const loot = await pending;
    expect(loot).toMatchObject({ ok: false, status: "refused", reason: 0, error: "didnt_kill" });
    // The client's store/money/release sequence is for a window; none opened.
    expect(stub.actions.map((a) => a.action)).not.toContain("loot_release");
    client.close();
    await stub.stop();
  });
});

describe("client: quests", () => {
  test("acceptQuestFrom reads the quest list out of a gossip menu", async () => {
    const stub = startStub({ onConnect: () => npcWorld(), rawAnswer: questAreasAnswer(500) });
    const client = await inWorld(stub);
    const pending = client.acceptQuestFrom(CREATURE_GUID, QUEST_ID, { timeout: 2000 });
    await untilAction(stub, "quest_list");
    // A gossip-flagged questgiver answers with SMSG_GOSSIP_MESSAGE, not
    // SMSG_QUESTGIVER_QUEST_LIST, and the quests ride along inside it.
    stub.push(JSON.stringify(gossipWithQuests([QUEST_ID, OTHER_QUEST_ID], 73)));
    await untilAction(stub, "quest_accept");
    stub.push(JSON.stringify({ ...(questAccepted as object), seq: 74 }));
    const result = await pending;
    expect(result.ok).toBe(true);
    expect(result).toMatchObject({ status: "accepted", questId: QUEST_ID });
    expect(client.state.quest(QUEST_ID)?.questId).toBe(QUEST_ID);
    client.close();
    await stub.stop();
  });

  test("acceptQuestFrom reads the plain questgiver list too", async () => {
    const stub = startStub({ onConnect: () => npcWorld(), rawAnswer: questAreasAnswer(500) });
    const client = await inWorld(stub);
    const pending = client.acceptQuestFrom(CREATURE_GUID, QUEST_ID, { timeout: 2000 });
    await untilAction(stub, "quest_list");
    stub.push(JSON.stringify(questGiverList([QUEST_ID], 75)));
    await untilAction(stub, "quest_accept");
    stub.push(JSON.stringify({ ...(questAccepted as object), seq: 76 }));
    expect((await pending).ok).toBe(true);
    client.close();
    await stub.stop();
  });

  test("acceptQuestFrom takes a quest a single-quest NPC answered with its details", async () => {
    const stub = startStub({ onConnect: () => npcWorld(), rawAnswer: questAreasAnswer(500) });
    const client = await inWorld(stub);
    const pending = client.acceptQuestFrom(CREATURE_GUID, QUEST_ID, { timeout: 2000 });
    await untilAction(stub, "quest_list");
    stub.push(JSON.stringify(questDetails(QUEST_ID, 73)));
    await untilAction(stub, "quest_accept");
    stub.push(JSON.stringify({ ...(questAccepted as object), seq: 74 }));
    expect(await pending).toMatchObject({ ok: true, status: "accepted", questId: QUEST_ID, title: `fixture quest ${QUEST_ID}` });
    client.close();
    await stub.stop();
  });

  test("an auto-accept quest the hello already added is accepted with nothing more sent", async () => {
    const stub = startStub({ onConnect: () => npcWorld(), rawAnswer: questAreasAnswer(500) });
    const client = await inWorld(stub);
    const pending = client.acceptQuestFrom(CREATURE_GUID, QUEST_ID, { timeout: 2000 });
    await untilAction(stub, "quest_list");
    stub.push(JSON.stringify({ ...(questAccepted as object), seq: 73 }));
    stub.push(JSON.stringify(questDetails(QUEST_ID, 74)));
    expect(await pending).toMatchObject({ ok: true, status: "accepted", questId: QUEST_ID });
    expect(stub.actions.map((a) => a.action)).not.toContain("quest_accept");
    client.close();
    await stub.stop();
  });

  // The core adds an auto-accept quest to the log on the packet that shows its
  // details (a single-quest hello, or CMSG_QUESTGIVER_QUERY_QUEST) and sends
  // the details at once; the quest-log field rides the map's next object
  // flush, a few world ticks later on a continent. Asking again inside that
  // gap gets a menu without the quest. Live, at the orc, undead and draenei
  // starts, questsAvailableFrom then acceptQuestFrom at once came back
  // not_offered with an empty menu.
  /** The menu a non-gossip NPC answers the hello with once its one quest is taken: no options, no quests. */
  const emptyMenu = (seq: number) => ({
    seq,
    opcode: "SMSG_GOSSIP_MESSAGE",
    opcodeId: 0x17d,
    ts: 1_700_000_000_000 + seq,
    data: { guid: CREATURE_GUID, menuId: 0, textId: 16777215, options: [], quests: [] },
  });

  test("a quest the previous hello auto-accepted is already_in_log when its log field trails the next answer", async () => {
    const stub = startStub({ onConnect: () => npcWorld(), rawAnswer: questAreasAnswer(500) });
    const client = await inWorld(stub);
    const listed = client.questsAvailableFrom(CREATURE_GUID, { timeout: 2000 });
    await untilAction(stub, "quest_list");
    stub.push(JSON.stringify(questDetails(QUEST_ID, 73)));
    expect(await listed).toMatchObject({ ok: true, quests: [{ questId: QUEST_ID }] });
    expect(client.state.quest(QUEST_ID)).toBeUndefined();

    const before = stub.actions.length;
    const pending = client.acceptQuestFrom(CREATURE_GUID, QUEST_ID, { timeout: 2000 });
    await untilAction(stub, "quest_list", before);
    stub.push(JSON.stringify(emptyMenu(74)));
    await Bun.sleep(20);
    stub.push(JSON.stringify({ ...(questAccepted as object), seq: 75 }));
    expect(await pending).toMatchObject({
      ok: true,
      status: "already_in_log",
      questId: QUEST_ID,
      title: `fixture quest ${QUEST_ID}`,
    });
    expect(stub.actions.map((a) => a.action)).not.toContain("quest_accept");
    client.close();
    await stub.stop();
  });

  test("the same when the log field lands between the second hello and its answer", async () => {
    const stub = startStub({ onConnect: () => npcWorld(), rawAnswer: questAreasAnswer(500) });
    const client = await inWorld(stub);
    const listed = client.questsAvailableFrom(CREATURE_GUID, { timeout: 2000 });
    await untilAction(stub, "quest_list");
    stub.push(JSON.stringify(questDetails(QUEST_ID, 73)));
    await listed;
    const before = stub.actions.length;
    const pending = client.acceptQuestFrom(CREATURE_GUID, QUEST_ID, { timeout: 2000 });
    await untilAction(stub, "quest_list", before);
    stub.push(JSON.stringify({ ...(questAccepted as object), seq: 74 }));
    stub.push(JSON.stringify(emptyMenu(75)));
    expect(await pending).toMatchObject({ ok: true, status: "already_in_log", questId: QUEST_ID });
    expect(stub.actions.map((a) => a.action)).not.toContain("quest_accept");
    client.close();
    await stub.stop();
  });

  test("a gossip NPC whose quest query auto-accepted lists its other quests; the queried one is already_in_log", async () => {
    const stub = startStub({ onConnect: () => npcWorld(), rawAnswer: questAreasAnswer(500) });
    const client = await inWorld(stub);
    await client.questDetails(CREATURE_GUID, QUEST_ID);
    stub.push(JSON.stringify(questDetails(QUEST_ID, 73)));
    await client.events.waitFor((e) => e.seq === 73, { timeout: 2000 });
    const pending = client.acceptQuestFrom(CREATURE_GUID, QUEST_ID, { timeout: 2000 });
    await untilAction(stub, "quest_list");
    stub.push(JSON.stringify(gossipWithQuests([OTHER_QUEST_ID], 74)));
    await Bun.sleep(20);
    stub.push(JSON.stringify({ ...(questAccepted as object), seq: 75 }));
    expect(await pending).toMatchObject({ ok: true, status: "already_in_log", questId: QUEST_ID });
    client.close();
    await stub.stop();
  });

  test("an offered-alone quest that never lands is not_offered after a short wait, with the menu as it was", async () => {
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    const listed = client.questsAvailableFrom(CREATURE_GUID, { timeout: 2000 });
    await untilAction(stub, "quest_list");
    stub.push(JSON.stringify(questDetails(QUEST_ID, 73)));
    await listed;
    const before = stub.actions.length;
    const pending = client.acceptQuestFrom(CREATURE_GUID, QUEST_ID, { timeout: 150 });
    await untilAction(stub, "quest_list", before);
    stub.push(JSON.stringify(gossipWithQuests([OTHER_QUEST_ID], 74)));
    const result = await pending;
    if (result.ok || result.status !== "not_offered") throw new Error(`unexpected ${result.status}`);
    expect(result.offered.map((q) => q.questId)).toEqual([OTHER_QUEST_ID]);
    client.close();
    await stub.stop();
  });

  test("with no details window from that NPC for that quest, not_offered does not wait", async () => {
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    const pending = client.acceptQuestFrom(CREATURE_GUID, QUEST_ID, { timeout: 5000 });
    await untilAction(stub, "quest_list");
    const answered = Date.now();
    stub.push(JSON.stringify(gossipWithQuests([OTHER_QUEST_ID], 74)));
    const result = await pending;
    expect(Date.now() - answered).toBeLessThan(500);
    if (result.ok || result.status !== "not_offered") throw new Error(`unexpected ${result.status}`);
    expect(result.offered.map((q) => q.questId)).toEqual([OTHER_QUEST_ID]);
    client.close();
    await stub.stop();
  });

  test("a single-quest NPC offering another quest is not_offered, naming it", async () => {
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    const pending = client.acceptQuestFrom(CREATURE_GUID, QUEST_ID, { timeout: 2000 });
    await untilAction(stub, "quest_list");
    stub.push(JSON.stringify(questDetails(OTHER_QUEST_ID, 73)));
    const result = await pending;
    if (result.ok || result.status !== "not_offered") throw new Error(`unexpected ${result.status}`);
    expect(result.offered.map((q) => q.questId)).toEqual([OTHER_QUEST_ID]);
    client.close();
    await stub.stop();
  });

  test("a quest a turn-in chain already added is not asked for again", async () => {
    const stub = startStub({ onConnect: () => [...combatWorld(), JSON.stringify(questAccepted)], rawAnswer: questAreasAnswer(500) });
    const client = await inWorld(stub);
    await client.events.waitFor((e) => e.seq === 30, { timeout: 2000 });
    const result = await client.acceptQuestFrom(CREATURE_GUID, QUEST_ID, { timeout: 2000 });
    expect(result).toMatchObject({ ok: true, status: "already_in_log" });
    expect(stub.actions.map((a) => a.action)).not.toContain("quest_list");
    client.close();
    await stub.stop();
  });

  test("a questgiver that does not offer it says what it did offer", async () => {
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    const pending = client.acceptQuestFrom(CREATURE_GUID, QUEST_ID, { timeout: 2000 });
    await untilAction(stub, "quest_list");
    stub.push(JSON.stringify(gossipWithQuests([OTHER_QUEST_ID], 77)));
    const result = await pending;
    expect(result.ok).toBe(false);
    if (result.ok || result.status !== "not_offered") throw new Error(`unexpected ${result.status}`);
    expect(result.offered.map((q) => q.questId)).toEqual([OTHER_QUEST_ID]);
    client.close();
    await stub.stop();
  });

  test("an accept whose item does not fit is inventory_full at once, not a timeout", async () => {
    // The core adds nothing to the log and answers with the InventoryResult
    // for the item the quest hands over on accept (50: bags full).
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    const started = Date.now();
    const pending = client.acceptQuestFrom(CREATURE_GUID, QUEST_ID, { timeout: 5000 });
    await untilAction(stub, "quest_list");
    stub.push(JSON.stringify(questGiverList([QUEST_ID], 86)));
    await untilAction(stub, "quest_accept");
    stub.push(JSON.stringify(inventoryChangeFailure(87, 50)));
    const result = await pending;
    expect(Date.now() - started).toBeLessThan(2000);
    if (result.ok || result.status !== "inventory_full") throw new Error(`unexpected ${result.status}`);
    expect(result).toMatchObject({ questId: QUEST_ID, result: 50 });
    expect(result.hint).toContain("free a bag slot");
    expect(client.state.quest(QUEST_ID)).toBeUndefined();
    expect(client.drainActionHints()[0]).toMatchObject({ action: "acceptQuestFrom", status: "inventory_full" });
    client.close();
    await stub.stop();
  });

  test("an accept on a full quest log is quest_log_full at once, not a timeout", async () => {
    // Player::SatisfyQuestLog: the core adds nothing and sends the bodiless
    // SMSG_QUESTLOG_FULL, the client's "Quest log is full."
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    const started = Date.now();
    const pending = client.acceptQuestFrom(CREATURE_GUID, QUEST_ID, { timeout: 5000 });
    await untilAction(stub, "quest_list");
    stub.push(JSON.stringify(questGiverList([QUEST_ID], 86)));
    await untilAction(stub, "quest_accept");
    stub.push(JSON.stringify(questLogFull(87)));
    const result = await pending;
    expect(Date.now() - started).toBeLessThan(2000);
    if (result.ok || result.status !== "quest_log_full") throw new Error(`unexpected ${result.status}`);
    expect(result.questId).toBe(QUEST_ID);
    expect(result.hint).toContain("25 quests");
    expect(result.hint).toContain("questAbandon");
    expect(client.state.quest(QUEST_ID)).toBeUndefined();
    expect(client.drainActionHints()[0]).toMatchObject({ action: "acceptQuestFrom", status: "quest_log_full" });
    client.close();
    await stub.stop();
  });

  test("an accept the server refuses is refused with the reason at once, not a timeout", async () => {
    // Player::CanTakeQuest(quest, true) on the accept: SMSG_QUESTGIVER_QUEST_INVALID
    // with a QuestFailedReason (1: level too low), and nothing is added.
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    const started = Date.now();
    const pending = client.acceptQuestFrom(CREATURE_GUID, QUEST_ID, { timeout: 5000 });
    await untilAction(stub, "quest_list");
    stub.push(JSON.stringify(questGiverList([QUEST_ID], 86)));
    await untilAction(stub, "quest_accept");
    stub.push(JSON.stringify({ seq: 87, opcode: "SMSG_QUESTGIVER_QUEST_INVALID", opcodeId: 0x18f, ts: 1_700_000_000_870, data: { reason: 1 } }));
    const result = await pending;
    expect(Date.now() - started).toBeLessThan(2000);
    const hint = `the server will not give you quest ${QUEST_ID}: your level is too low for it (QuestFailedReason 1)`;
    expect(result).toMatchObject({ ok: false, status: "refused", questId: QUEST_ID, reason: 1, hint });
    expect(client.drainActionHints()[0]).toMatchObject({ action: "acceptQuestFrom", status: "refused", hint });
    client.close();
    await stub.stop();
  });

  test("a full-log refusal from before the accept is not read as its answer", async () => {
    // An auto-accept hello on a full log sends its own SMSG_QUESTLOG_FULL
    // before the accept; only one after the accept answers it.
    const stub = startStub({ onConnect: () => [...npcWorld(), JSON.stringify(questLogFull(31))], rawAnswer: questAreasAnswer(500) });
    const client = await inWorld(stub);
    await client.events.waitFor((e) => e.seq === 31, { timeout: 2000 });
    const pending = client.acceptQuestFrom(CREATURE_GUID, QUEST_ID, { timeout: 2000 });
    await untilAction(stub, "quest_list");
    stub.push(JSON.stringify(questGiverList([QUEST_ID], 88)));
    await untilAction(stub, "quest_accept");
    stub.push(JSON.stringify({ ...(questAccepted as object), seq: 89 }));
    expect(await pending).toMatchObject({ ok: true, status: "accepted", questId: QUEST_ID });
    client.close();
    await stub.stop();
  });

  test("an inventory failure from before the accept is not read as its answer", async () => {
    const stub = startStub({ onConnect: () => [...npcWorld(), JSON.stringify(inventoryChangeFailure(31, 50))], rawAnswer: questAreasAnswer(500) });
    const client = await inWorld(stub);
    await client.events.waitFor((e) => e.seq === 31, { timeout: 2000 });
    const pending = client.acceptQuestFrom(CREATURE_GUID, QUEST_ID, { timeout: 2000 });
    await untilAction(stub, "quest_list");
    stub.push(JSON.stringify(questGiverList([QUEST_ID], 88)));
    await untilAction(stub, "quest_accept");
    stub.push(JSON.stringify({ ...(questAccepted as object), seq: 89 }));
    expect(await pending).toMatchObject({ ok: true, status: "accepted", questId: QUEST_ID });
    client.close();
    await stub.stop();
  });

  test("turnInQuest chooses a reward and reports the XP the server granted", async () => {
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    const pending = client.turnInQuest(CREATURE_GUID, QUEST_ID, 0, { timeout: 2000 });
    await untilAction(stub, "quest_complete");
    stub.push(JSON.stringify(offerReward(QUEST_ID, 78)));
    await untilAction(stub, "quest_choose_reward");
    stub.push(JSON.stringify(questRewarded(QUEST_ID, 79)));
    const result = await pending;
    expect(result).toEqual({ ok: true, status: "complete", questId: QUEST_ID, xp: 400, money: 250 });
    client.close();
    await stub.stop();
  });

  test("a reward window with a choice and no index returns the choices and chooses nothing", async () => {
    const OTHER_ITEM = ITEM_ENTRY + 1;
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    const pending = client.turnInQuest(CREATURE_GUID, QUEST_ID, undefined, { timeout: 2000 });
    await untilAction(stub, "quest_complete");
    stub.push(JSON.stringify(offerReward(QUEST_ID, 78, [{ itemId: ITEM_ENTRY, count: 1 }, { itemId: OTHER_ITEM, count: 2 }])));
    // The module's item query for the first choice answers; the second's has not arrived.
    stub.push(JSON.stringify({ ...itemQuery, seq: 79 }));
    const result = await pending;
    if (result.ok || result.status !== "choose_reward") throw new Error(`unexpected ${JSON.stringify(result)}`);
    expect(result.choices.map(({ item: _item, ...rest }) => rest)).toEqual([
      { index: 0, itemId: ITEM_ENTRY, count: 1, name: "Gritstone Charm", quality: 1 },
      { index: 1, itemId: OTHER_ITEM, count: 2, name: undefined, quality: undefined },
    ]);
    expect(result.choices[0]?.item?.sellPrice).toBe(40);
    expect(result.choices[1]?.item).toBeUndefined();
    expect(result.hint).toContain(`turnInQuest(npc, ${QUEST_ID}, index)`);
    expect(stub.actions.map((a) => a.action)).not.toContain("quest_choose_reward");
    expect(client.drainActionHints()[0]).toMatchObject({ action: "turnInQuest", status: "choose_reward" });

    // The second call, with the index, takes it.
    const from = stub.actions.length;
    const again = client.turnInQuest(CREATURE_GUID, QUEST_ID, 1, { timeout: 2000 });
    await untilAction(stub, "quest_complete", from);
    stub.push(JSON.stringify(offerReward(QUEST_ID, 80, [{ itemId: ITEM_ENTRY, count: 1 }, { itemId: OTHER_ITEM, count: 2 }])));
    const at = await untilAction(stub, "quest_choose_reward", from);
    expect(stub.actions[at]).toMatchObject({ rewardIndex: 1 });
    stub.push(JSON.stringify(questRewarded(QUEST_ID, 81)));
    expect(await again).toMatchObject({ ok: true, status: "complete" });
    client.close();
    await stub.stop();
  });

  test("a reward window with one choice and no index completes as before", async () => {
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    const pending = client.turnInQuest(CREATURE_GUID, QUEST_ID, undefined, { timeout: 2000 });
    await untilAction(stub, "quest_complete");
    stub.push(JSON.stringify(offerReward(QUEST_ID, 78)));
    const at = await untilAction(stub, "quest_choose_reward");
    expect(stub.actions[at]).toMatchObject({ rewardIndex: 0 });
    stub.push(JSON.stringify(questRewarded(QUEST_ID, 79)));
    expect(await pending).toMatchObject({ ok: true, status: "complete" });
    client.close();
    await stub.stop();
  });

  test("a completable REQUEST_ITEMS is answered with the client's Continue, and the reward window that follows is chosen from", async () => {
    // Re-asking with quest_complete gets REQUEST_ITEMS again forever on
    // item-delivery quests (roster-opus-20260822); a client's "Continue" is
    // CMSG_QUESTGIVER_REQUEST_REWARD, which the core answers with OFFER_REWARD.
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    const pending = client.turnInQuest(CREATURE_GUID, QUEST_ID, 0, { timeout: 2000 });
    await untilAction(stub, "quest_complete");
    stub.push(JSON.stringify(requestItems(QUEST_ID, true, 80)));
    const at = await untilAction(stub, "quest_request_reward");
    expect(stub.actions[at]).toMatchObject({ guid: CREATURE_GUID, questId: QUEST_ID });
    expect(stub.actions.map((a) => a.action)).not.toContain("quest_choose_reward");
    stub.push(JSON.stringify(offerReward(QUEST_ID, 81)));
    const chose = await untilAction(stub, "quest_choose_reward");
    expect(stub.actions[chose]).toMatchObject({ rewardIndex: 0 });
    stub.push(JSON.stringify(questRewarded(QUEST_ID, 82)));
    expect((await pending).ok).toBe(true);
    expect(stub.actions.map((a) => a.action)).toEqual(["quest_complete", "quest_request_reward", "quest_choose_reward"]);
    client.close();
    await stub.stop();
  });

  test("a collect quest's reward choices show through the same window (operator decision B, 2026-10-05)", async () => {
    const OTHER_ITEM = ITEM_ENTRY + 1;
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    const pending = client.turnInQuest(CREATURE_GUID, QUEST_ID, undefined, { timeout: 2000 });
    await untilAction(stub, "quest_complete");
    stub.push(JSON.stringify(requestItems(QUEST_ID, true, 80)));
    await untilAction(stub, "quest_request_reward");
    stub.push(JSON.stringify(offerReward(QUEST_ID, 81, [{ itemId: ITEM_ENTRY, count: 1 }, { itemId: OTHER_ITEM, count: 2 }])));
    stub.push(JSON.stringify({ ...itemQuery, seq: 82 }));
    const result = await pending;
    if (result.ok || result.status !== "choose_reward") throw new Error(`unexpected ${JSON.stringify(result)}`);
    expect(result.choices.map((c) => [c.index, c.itemId])).toEqual([[0, ITEM_ENTRY], [1, OTHER_ITEM]]);
    expect(stub.actions.map((a) => a.action)).toEqual(["quest_complete", "quest_request_reward"]);
    client.close();
    await stub.stop();
  });

  test("a completable REQUEST_ITEMS whose Continue the server never answers times out naming the window", async () => {
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    const pending = client.turnInQuest(CREATURE_GUID, QUEST_ID, 0, { timeout: 300 });
    await untilAction(stub, "quest_complete");
    stub.push(JSON.stringify(requestItems(QUEST_ID, true, 80)));
    await untilAction(stub, "quest_request_reward");
    await expect(pending).rejects.toThrow(/reward window for quest .* after its request-items window said it was completable/);
    client.close();
    await stub.stop();
  });

  test("a reward that does not fit is inventory_full, not a timeout", async () => {
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    const pending = client.turnInQuest(CREATURE_GUID, QUEST_ID, 0, { timeout: 2000 });
    await untilAction(stub, "quest_complete");
    stub.push(JSON.stringify(offerReward(QUEST_ID, 84)));
    await untilAction(stub, "quest_choose_reward");
    // The server refuses the hand-over: no QUEST_COMPLETE ever comes.
    stub.push(JSON.stringify(inventoryChangeFailure(85)));
    const result = await pending;
    expect(result.ok).toBe(false);
    if (result.ok || result.status !== "inventory_full") throw new Error(`unexpected ${result.status}`);
    expect(result.result).toBe(48);
    expect(result.hint).toContain("free a bag slot");
    client.close();
    await stub.stop();
  });

  test("a questgiver refusing an unfinished quest is a value", async () => {
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    const pending = client.turnInQuest(CREATURE_GUID, QUEST_ID, 0, { timeout: 2000 });
    await untilAction(stub, "quest_complete");
    stub.push(JSON.stringify(requestItems(QUEST_ID, false, 83)));
    const result = await pending;
    expect(result).toMatchObject({ ok: false, status: "not_complete", questId: QUEST_ID });
    if (result.ok || result.status !== "not_complete") throw new Error(`unexpected ${result.status}`);
    expect(result.hint).toContain("unfinished");
    client.close();
    await stub.stop();
  });

  test("a grossly out-of-range questgiver fails fast as too_far", async () => {
    // The server silently ignores an out-of-range quest_complete; without the
    // pre-check the call burns its whole timeout (roster-opus-20260822).
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    const FAR_GUID = "17365880163140632599";
    const far = structuredClone(creatureCreate);
    (far.data.objects[0] as { guid: string }).guid = FAR_GUID;
    (far.data.objects[0] as { pos: { x: number } }).pos.x = -1100.0; // ~134y off
    far.seq = 90;
    stub.push(JSON.stringify(far));
    await Bun.sleep(20);
    const result = await client.turnInQuest(FAR_GUID, QUEST_ID, 0, { timeout: 2000 });
    expect(result).toMatchObject({ ok: false, status: "too_far", questId: QUEST_ID });
    if (result.ok || result.status !== "too_far") throw new Error(`unexpected ${result.status}`);
    expect(result.hint).toContain("moveTo");
    expect(stub.actions.some((a) => a.action === "quest_complete")).toBe(false);
    client.close();
    await stub.stop();
  });

  test("a turn-in timeout quotes the distance and rules range out when it is close", async () => {
    // laguna-s-2.1 stood 0.1y from the *giver* of quest 783 (McBride ends it)
    // and re-read "the NPC may be out of interact range" for 135 turns. The
    // SDK knows the distance locally, so the message stops offering range as a
    // live possibility when it is not one.
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    const NEAR_GUID = "17365880163140632777";
    const self = client.state.self.position?.value;
    if (!self) throw new Error("no login position");
    const near = structuredClone(creatureCreate);
    (near.data.objects[0] as { guid: string }).guid = NEAR_GUID;
    (near.data.objects[0] as { pos: { x: number; y: number; z: number } }).pos = {
      ...(near.data.objects[0] as { pos: { x: number; y: number; z: number; o: number } }).pos,
      x: self.x + 0.8,
      y: self.y,
      z: self.z,
    };
    near.seq = 91;
    stub.push(JSON.stringify(near));
    await Bun.sleep(20);

    const err = (await client
      .turnInQuest(NEAR_GUID, QUEST_ID, 0, { timeout: 150 })
      .catch((e: unknown) => e)) as Error & { distance?: number };
    expect(err).toBeInstanceOf(EventTimeoutError);
    expect(err.message).toContain("distance: 0.8y");
    expect(err.message).toContain("range is NOT the cause");
    expect(err.message).toContain(`does not end quest ${QUEST_ID}`);
    expect(err.message).toContain("search_reference");
    expect(err.distance).toBe(0.8);
    client.close();
    await stub.stop();
  });

  test("a quest-list timeout quotes the distance and says to close it when it is far", async () => {
    // 20y: out of a small NPC's reach, but within a large one's, so the call
    // still goes out and the silence is explained afterwards.
    const stub = startStub({
      onConnect: () => [...combatWorld(), JSON.stringify(selfArrived(20, { x: -1220, y: 980, z: 42 }))],
    });
    const client = await inWorld(stub);
    await Bun.sleep(20);
    const err = (await client
      .questsAvailableFrom(CREATURE_GUID, { timeout: 150 })
      .catch((e: unknown) => e)) as Error & { distance?: number };
    expect(err).toBeInstanceOf(EventTimeoutError);
    expect(err.message).toContain("distance: 20y");
    expect(err.message).toContain("interact range is ~5y");
    expect(err.message).toContain("move to the NPC first");
    expect(err.distance).toBe(20);
    expect(stub.actions.some((a) => a.action === "quest_list")).toBe(true);
    client.close();
    await stub.stop();
  });

  test("past the reach ceiling every quest call is too_far at once, with nothing sent", async () => {
    // creatureCreate stands ~35y from the login position: farther than any
    // questgiver reaches, so the server's silence is not waited for.
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    await Bun.sleep(20);
    const started = Date.now();
    const offer = await client.questsAvailableFrom(CREATURE_GUID, { timeout: 5000 });
    const accept = await client.acceptQuestFrom(CREATURE_GUID, QUEST_ID, { timeout: 5000 });
    const turnIn = await client.turnInQuest(CREATURE_GUID, QUEST_ID, 0, { timeout: 5000 });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(offer).toMatchObject({ ok: false, status: "too_far", quests: [], distance: 35 });
    expect(accept).toMatchObject({ ok: false, status: "too_far", questId: QUEST_ID, distance: 35 });
    expect(turnIn).toMatchObject({ ok: false, status: "too_far", questId: QUEST_ID, distance: 35 });
    if (offer.ok || offer.status !== "too_far") throw new Error("unreachable");
    expect(offer.hint).toBe("the questgiver is 35y away — interact range is ~5y; moveTo it first");
    const sent = stub.actions.map((a) => a.action);
    for (const action of ["quest_list", "quest_accept", "quest_complete"]) expect(sent).not.toContain(action);
    expect(client.drainActionHints().map((h) => `${h.action}:${h.status}`)).toEqual([
      "questsAvailableFrom:too_far",
      "acceptQuestFrom:too_far",
      "turnInQuest:too_far",
    ]);
    client.close();
    await stub.stop();
  });

  test("a refusal while the log says complete names the wrong questgiver", async () => {
    // roster-sonnet-20260822: three not_completes against a log that said
    // complete:true — the honest status is that another NPC ends this quest.
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    stub.push(JSON.stringify(questAccepted));
    stub.push(JSON.stringify(questComplete));
    await Bun.sleep(20); // let the state cache apply the log updates
    const pending = client.turnInQuest(CREATURE_GUID, QUEST_ID, 0, { timeout: 2000 });
    await untilAction(stub, "quest_complete");
    stub.push(JSON.stringify(requestItems(QUEST_ID, false, 84)));
    const result = await pending;
    expect(result).toMatchObject({ ok: false, status: "wrong_questgiver", questId: QUEST_ID });
    if (result.ok || result.status !== "wrong_questgiver") throw new Error(`unexpected ${result.status}`);
    expect(result.hint).toContain("different NPC");
    client.close();
    await stub.stop();
  });

  test("waitForQuestObjective settles on the quest log's own completion bit", async () => {
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    stub.push(JSON.stringify(questAccepted));
    const pending = client.waitForQuestObjective(QUEST_ID, { timeout: 2000 });
    // Kill credit alone must not settle it: no QUESTUPDATE_COMPLETE arrives for
    // a kill objective at the pinned commit, and ADD_KILL is not the log.
    stub.push(JSON.stringify(addKill));
    stub.push(JSON.stringify(questProgress));
    stub.push(JSON.stringify(questComplete));
    const quest = await pending;
    expect(quest.questId).toBe(QUEST_ID);
    expect(quest.complete).toBe(true);
    expect(quest.counts).toEqual([3, 5, 7, 9]);
    client.close();
    await stub.stop();
  });

  test("an objective that never completes throws rather than inventing a status", async () => {
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    stub.push(JSON.stringify(questAccepted));
    await expect(client.waitForQuestObjective(QUEST_ID, { timeout: 40 })).rejects.toBeInstanceOf(
      EventTimeoutError,
    );
    client.close();
    await stub.stop();
  });
});

describe("client: questsAvailableFrom", () => {
  test("reads the offer out of a gossip menu", async () => {
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    const pending = client.questsAvailableFrom(CREATURE_GUID, { timeout: 2000 });
    await untilAction(stub, "quest_list");
    stub.push(JSON.stringify(gossipWithQuests([QUEST_ID, OTHER_QUEST_ID], 91)));
    const result = await pending;
    expect(result.ok).toBe(true);
    expect(result.quests.map((q) => q.questId)).toEqual([QUEST_ID, OTHER_QUEST_ID]);
    expect(result.quests[0]?.title).toBe(`fixture quest ${QUEST_ID}`);
    expect(result.quests[0]?.icon).toBe(2);
    client.close();
    await stub.stop();
  });

  test("reads the plain questgiver list too", async () => {
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    const pending = client.questsAvailableFrom(CREATURE_GUID, { timeout: 2000 });
    await untilAction(stub, "quest_list");
    stub.push(JSON.stringify(questGiverList([QUEST_ID], 92)));
    const result = await pending;
    expect(result.quests.map((q) => q.questId)).toEqual([QUEST_ID]);
    client.close();
    await stub.stop();
  });

  test("an empty offer is an answer, not an error", async () => {
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    const pending = client.questsAvailableFrom(CREATURE_GUID, { timeout: 2000 });
    await untilAction(stub, "quest_list");
    stub.push(JSON.stringify(gossipWithQuests([], 93)));
    const result = await pending;
    expect(result).toEqual({ ok: true, quests: [] });
    client.close();
    await stub.stop();
  });

  test("a single-quest NPC answering with the quest's details is a one-row offer", async () => {
    // Player::SendPreparedQuest skips the list when the menu holds one quest
    // and the NPC has no gossip flag: the hello is answered with the details.
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    const pending = client.questsAvailableFrom(CREATURE_GUID, { timeout: 2000 });
    await untilAction(stub, "quest_list");
    stub.push(JSON.stringify(questDetails(QUEST_ID, 94)));
    const result = await pending;
    expect(result).toEqual({
      ok: true,
      quests: [{ questId: QUEST_ID, title: `fixture quest ${QUEST_ID}`, icon: 2, level: undefined }],
    });
    client.close();
    await stub.stop();
  });

  test("a single-quest window from another guid is not this NPC's answer", async () => {
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    const pending = client.questsAvailableFrom(CREATURE_GUID, { timeout: 150 }).catch((e: unknown) => e);
    await untilAction(stub, "quest_list");
    stub.push(JSON.stringify(questDetails(QUEST_ID, 95, ITEM_GUID)));
    const err = (await pending) as Error;
    expect(err).toBeInstanceOf(EventTimeoutError);
    expect(err.message).toContain("SMSG_QUESTGIVER_QUEST_DETAILS");
    client.close();
    await stub.stop();
  });

  test("a turn-in window for a quest already in the log is nothing on offer, with the turn-in named", async () => {
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    stub.push(JSON.stringify(questAccepted));
    await client.events.waitFor((e) => e.seq === 30, { timeout: 2000 });
    const pending = client.questsAvailableFrom(CREATURE_GUID, { timeout: 2000 });
    await untilAction(stub, "quest_list");
    stub.push(JSON.stringify(requestItems(QUEST_ID, false, 96)));
    const result = await pending;
    if (result.ok || result.status !== "nothing_on_offer") throw new Error(`unexpected ${JSON.stringify(result)}`);
    expect(result.quests).toEqual([]);
    expect(result.hint).toContain(`turnInQuest(npc, ${QUEST_ID})`);
    expect(client.drainActionHints()[0]).toMatchObject({ action: "questsAvailableFrom", status: "nothing_on_offer" });
    client.close();
    await stub.stop();
  });

  test("a quest that completes on the spot, not in the log, is offered", async () => {
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    const pending = client.questsAvailableFrom(CREATURE_GUID, { timeout: 2000 });
    await untilAction(stub, "quest_list");
    stub.push(JSON.stringify(offerReward(QUEST_ID, 97)));
    const result = await pending;
    expect(result).toEqual({
      ok: true,
      quests: [{ questId: QUEST_ID, title: "fixture quest", icon: undefined, level: undefined }],
    });
    client.close();
    await stub.stop();
  });

  test("a silence from an NPC marked available says no quest window came back, not that it offers something unseen", async () => {
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    stub.push(JSON.stringify(questGiverStatus(CREATURE_GUID, 8, 98))); // available
    await client.events.waitFor((e) => e.seq === 98, { timeout: 2000 });
    const err = (await client.questsAvailableFrom(CREATURE_GUID, { timeout: 60 }).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(EventTimeoutError);
    expect(err.message).toContain("no quest window came back — check events.recent() for what did arrive");
    expect(err.message).not.toContain("nothing to give");
    client.close();
    await stub.stop();
  });

  test("silence throws rather than reporting an empty offer", async () => {
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    await expect(
      client.questsAvailableFrom(CREATURE_GUID, { timeout: 40 }),
    ).rejects.toBeInstanceOf(EventTimeoutError);
    client.close();
    await stub.stop();
  });
});

describe("client: a questgiver game object", () => {
  // CMSG_QUESTGIVER_HELLO resolves creatures only, so the core drops it on a
  // game object's guid; a client asks a questgiver object (a wanted poster, a
  // Candy Bucket) by using it, CMSG_GAMEOBJ_USE, whose questgiver case sends
  // the same quest menu. Live, on 2026-10-18, a Candy Bucket 1.5y away
  // marked `available` timed out on questsAvailableFrom.
  const QUEST_OBJECT = "17370386750538516300";
  const GOOBER = "17370386750538516301";
  const objectCreate = (guid: string, seq: number, goType: number) => ({
    seq,
    opcode: "SMSG_UPDATE_OBJECT",
    opcodeId: 0x0a9,
    ts: 1_700_000_000_000 + seq,
    data: {
      blocks: 1,
      objects: [
        {
          update: "create",
          guid,
          objectType: "gameObject",
          pos: { x: -1201, y: 981, z: 42, o: 0 },
          fields: { entry: 180000 + seq, goType },
        },
      ],
    },
  });
  const objectWorld = () =>
    frames([
      ...loginSequence,
      selfCreate,
      objectCreate(QUEST_OBJECT, 18, 2),
      objectCreate(GOOBER, 19, 10),
      selfArrived(20, { x: -1202, y: 980, z: 42 }),
    ]);

  async function objectsInView(stub: StubServer): ReturnType<typeof inWorld> {
    const client = await inWorld(stub);
    await client.waitForNearby((o) => o.guid === GOOBER, { timeout: 2000 });
    await client.events.waitFor((e) => e.seq === 20, { timeout: 2000 });
    return client;
  }

  const questActions = (stub: StubServer) =>
    stub.actions.filter((a) => a.action === "interact" || a.action === "quest_list");

  test("questsAvailableFrom uses the object, as a client does, and reads its quest list", async () => {
    const stub = startStub({ onConnect: () => objectWorld() });
    const client = await objectsInView(stub);
    const pending = client.questsAvailableFrom(QUEST_OBJECT, { timeout: 2000 });
    await untilAction(stub, "interact");
    stub.push(JSON.stringify(questGiverList([QUEST_ID, OTHER_QUEST_ID], 91, QUEST_OBJECT)));
    const result = await pending;
    expect(result.ok).toBe(true);
    expect(result.quests.map((q) => q.questId)).toEqual([QUEST_ID, OTHER_QUEST_ID]);
    expect(questActions(stub)).toEqual([expect.objectContaining({ action: "interact", guid: QUEST_OBJECT })]);
    client.close();
    await stub.stop();
  });

  test("an object with one quest that completes on the spot answers with its window, a one-row offer", async () => {
    const stub = startStub({ onConnect: () => objectWorld() });
    const client = await objectsInView(stub);
    const pending = client.questsAvailableFrom(QUEST_OBJECT, { timeout: 2000 });
    await untilAction(stub, "interact");
    stub.push(JSON.stringify(requestItems(QUEST_ID, true, 92, QUEST_OBJECT)));
    expect(await pending).toEqual({
      ok: true,
      quests: [{ questId: QUEST_ID, title: "fixture quest", icon: undefined, level: undefined }],
    });
    client.close();
    await stub.stop();
  });

  test("an object's gossip menu with no quests is an empty offer", async () => {
    const stub = startStub({ onConnect: () => objectWorld() });
    const client = await objectsInView(stub);
    const pending = client.questsAvailableFrom(QUEST_OBJECT, { timeout: 2000 });
    await untilAction(stub, "interact");
    stub.push(JSON.stringify(gossipWithQuests([], 93, QUEST_OBJECT)));
    expect(await pending).toEqual({ ok: true, quests: [] });
    client.close();
    await stub.stop();
  });

  test("acceptQuestFrom uses the object, then accepts from it", async () => {
    const stub = startStub({ onConnect: () => objectWorld(), rawAnswer: questAreasAnswer(500) });
    const client = await objectsInView(stub);
    const pending = client.acceptQuestFrom(QUEST_OBJECT, QUEST_ID, { timeout: 2000 });
    await untilAction(stub, "interact");
    stub.push(JSON.stringify(questDetails(QUEST_ID, 94, QUEST_OBJECT)));
    const at = await untilAction(stub, "quest_accept");
    expect(stub.actions[at]).toMatchObject({ action: "quest_accept", guid: QUEST_OBJECT, questId: QUEST_ID });
    stub.push(JSON.stringify({ ...(questAccepted as object), seq: 95 }));
    expect(await pending).toMatchObject({ ok: true, status: "accepted", questId: QUEST_ID });
    expect(questActions(stub).map((a) => a.action)).toEqual(["interact"]);
    client.close();
    await stub.stop();
  });

  test("an object of another type is never used by a quest question", async () => {
    // Using a goober, a door or a trap acts on it; asking it about quests
    // must not. It gets the hello, as before.
    const stub = startStub({ onConnect: () => objectWorld() });
    const client = await objectsInView(stub);
    const err = await client.questsAvailableFrom(GOOBER, { timeout: 60 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EventTimeoutError);
    expect(questActions(stub)).toEqual([expect.objectContaining({ action: "quest_list", guid: GOOBER })]);
    client.close();
    await stub.stop();
  });
});

describe("client: trainers", () => {
  test("trainerList derives learnable and affordable per spell", async () => {
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    // Coinage is a self-only PRIVATE field; it only exists once observed.
    stub.push(JSON.stringify(selfProgress)); // money 12345
    await Bun.sleep(20);
    const pending = client.trainerList(CREATURE_GUID, { timeout: 2000 });
    await untilAction(stub, "trainer_list");
    stub.push(
      JSON.stringify(
        trainerList([
          { spellId: 100, state: 0, cost: 100 },
          { spellId: 200, state: 0, cost: 999_999 },
          { spellId: 300, state: 1, cost: 10 },
          { spellId: 400, state: 2, cost: 10 },
        ]),
      ),
    );
    const result = await pending;
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.trainerType).toBe(0);
    expect(result.spells.map((s) => s.learnable)).toEqual([true, true, false, false]);
    expect(result.spells.map((s) => s.affordable)).toEqual([true, false, true, true]);
    // The wire fields survive untouched alongside the derived ones.
    expect(result.spells[0]).toMatchObject({ spellId: 100, cost: 100, reqLevel: 4, reqSkill: 0 });
    client.close();
    await stub.stop();
  });

  test("affordable is undefined while money is unobserved, never guessed", async () => {
    // No create block of our own yet: nothing has stated the coinage.
    const stub = startStub({ onConnect: () => frames([...loginSequence, creatureCreate, creatureQuery, walkedUp()]) });
    const client = await inWorld(stub);
    expect(client.state.money).toBeUndefined();
    const pending = client.trainerList(CREATURE_GUID, { timeout: 2000 });
    await untilAction(stub, "trainer_list");
    stub.push(JSON.stringify(trainerList([{ spellId: 100, state: 0, cost: 100 }])));
    const result = await pending;
    expect(result.spells[0]?.affordable).toBeUndefined();
    expect(result.spells[0]?.learnable).toBe(true);
    client.close();
    await stub.stop();
  });

  test("a trainer list for another NPC does not answer this one", async () => {
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    const pending = client.trainerList(CREATURE_GUID, { timeout: 2000 });
    await untilAction(stub, "trainer_list");
    stub.push(JSON.stringify(trainerList([{ spellId: 1, state: 0, cost: 1 }], 63, SELF_GUID)));
    stub.push(JSON.stringify(trainerList([{ spellId: 100, state: 0, cost: 5 }], 64)));
    const result = await pending;
    expect(result.spells.map((s) => s.spellId)).toEqual([100]);
    client.close();
    await stub.stop();
  });

  test("a silent trainer times out with what was awaited", async () => {
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    const err = await client.trainerList(CREATURE_GUID, { timeout: 40 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EventTimeoutError);
    expect((err as EventTimeoutError).waitingFor).toContain("SMSG_TRAINER_LIST");
    client.close();
    await stub.stop();
  });

  test("buySpell reports the spell the server said it taught", async () => {
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    const pending = client.buySpell(CREATURE_GUID, 100, { timeout: 2000 });
    await untilAction(stub, "trainer_buy_spell");
    // A verdict for a different spell must not settle this one.
    stub.push(JSON.stringify(trainerBuySucceeded(999, 65)));
    stub.push(JSON.stringify(trainerBuySucceeded(100, 66)));
    expect(await pending).toEqual({ ok: true, status: "learned", spellId: 100 });
    client.close();
    await stub.stop();
  });

  test("a refusal is a value carrying the server's reason and a hint", async () => {
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    const pending = client.buySpell(CREATURE_GUID, 100, { timeout: 2000 });
    await untilAction(stub, "trainer_buy_spell");
    stub.push(JSON.stringify(trainerBuyFailed(100, 1, 67)));
    const result = await pending;
    expect(result.ok).toBe(false);
    if (result.ok || result.status !== "buy_failed") throw new Error("unreachable");
    expect(result.reason).toBe(1);
    expect(result.hint).toContain("not enough money");
    expect(result.hint).toContain("trainerList");
    client.close();
    await stub.stop();
  });

  test("an unknown reason code still reports the number", async () => {
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    const pending = client.buySpell(CREATURE_GUID, 100, { timeout: 2000 });
    await untilAction(stub, "trainer_buy_spell");
    stub.push(JSON.stringify(trainerBuyFailed(100, 77, 68)));
    const result = await pending;
    if (result.ok || result.status !== "buy_failed") throw new Error("unreachable");
    expect(result.reason).toBe(77);
    expect(result.hint).toContain("reason 77");
    client.close();
    await stub.stop();
  });

  test("no verdict at all throws rather than inventing one", async () => {
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    const err = await client.buySpell(CREATURE_GUID, 100, { timeout: 40 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EventTimeoutError);
    expect((err as EventTimeoutError).waitingFor).toContain("SMSG_TRAINER_BUY_SUCCEEDED");
    client.close();
    await stub.stop();
  });
});

describe("client: equipItem", () => {
  // A world where backpack slot 23 holds the fixture item, named and all.
  const bagWorld = () =>
    frames([...loginSequence, selfCreate, inventorySlot, itemCreate, itemQuery]);

  test("an item that reaches an equipment slot is equipped, with the slot it landed in", async () => {
    const stub = startStub({ onConnect: () => bagWorld() });
    const client = await inWorld(stub);
    const pending = client.equipItem(255, BACKPACK_SLOT, { timeout: 2000 });
    await untilAction(stub, "equip_item");
    // 15 is EQUIPMENT_SLOT_MAINHAND: the item leaves the backpack for it.
    stub.push(JSON.stringify(inventorySlotMove(70, BACKPACK_SLOT, 15)));
    const result = await pending;
    expect(result).toEqual({
      ok: true,
      status: "equipped",
      bag: 255,
      slot: BACKPACK_SLOT,
      itemId: ITEM_ENTRY,
      name: "Gritstone Charm",
      equippedSlot: 15,
      replaced: undefined,
    });
    client.close();
    await stub.stop();
  });

  test("a refusal is not ok: it carries the server's InventoryResult and a hint", async () => {
    const stub = startStub({ onConnect: () => bagWorld() });
    const client = await inWorld(stub);
    const pending = client.equipItem(255, BACKPACK_SLOT, { timeout: 2000 });
    await untilAction(stub, "equip_item");
    // 8 is EQUIP_ERR_NO_REQUIRED_PROFICIENCY — the paladin-with-an-axe refusal
    // that fleet-nav-probe-sonnet-20260822-c3 saw reported as ok: true.
    stub.push(JSON.stringify(inventoryChangeFailure(71, 8)));
    const result = await pending;
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.status).toBe("not_equipped");
    if (result.status !== "not_equipped") throw new Error("unreachable");
    expect(result.reason).toBe(8);
    expect(result.hint).toContain("proficiency");
    expect(result.hint).toContain("Gritstone Charm");
    expect(result.hint).toContain(`bag 255 slot ${BACKPACK_SLOT}`);
    client.close();
    await stub.stop();
  });

  test("a level refusal reports the level the server named", async () => {
    const stub = startStub({ onConnect: () => bagWorld() });
    const client = await inWorld(stub);
    const pending = client.equipItem(255, BACKPACK_SLOT, { timeout: 2000 });
    await untilAction(stub, "equip_item");
    stub.push(JSON.stringify(inventoryChangeFailure(72, 1, { requiredLevel: 6 })));
    const result = await pending;
    if (result.ok || result.status !== "not_equipped") throw new Error("unreachable");
    expect(result.reason).toBe(1);
    expect(result.requiredLevel).toBe(6);
    expect(result.hint).toContain("needs level 6");
    client.close();
    await stub.stop();
  });

  test("an unknown code still reports the number", async () => {
    const stub = startStub({ onConnect: () => bagWorld() });
    const client = await inWorld(stub);
    const pending = client.equipItem(255, BACKPACK_SLOT, { timeout: 2000 });
    await untilAction(stub, "equip_item");
    stub.push(JSON.stringify(inventoryChangeFailure(73, 99)));
    const result = await pending;
    if (result.ok || result.status !== "not_equipped") throw new Error("unreachable");
    expect(result.reason).toBe(99);
    expect(result.hint).toContain("InventoryResult 99");
    client.close();
    await stub.stop();
  });

  test("another item's refusal does not settle this equip", async () => {
    const stub = startStub({ onConnect: () => bagWorld() });
    const client = await inWorld(stub);
    const pending = client.equipItem(255, BACKPACK_SLOT, { timeout: 2000 });
    await untilAction(stub, "equip_item");
    // A background loot's bag-full names a different item guid: not our answer.
    stub.push(JSON.stringify(inventoryChangeFailure(74, 50, { itemGuid: "12345" })));
    stub.push(JSON.stringify(inventorySlotMove(75, BACKPACK_SLOT, 15)));
    const result = await pending;
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.equippedSlot).toBe(15);
    client.close();
    await stub.stop();
  });

  test("an item that only leaves the backpack still counts as equipped", async () => {
    const stub = startStub({ onConnect: () => bagWorld() });
    const client = await inWorld(stub);
    const pending = client.equipItem(255, BACKPACK_SLOT, { timeout: 2000 });
    await untilAction(stub, "equip_item");
    // The equipment slot's own field was not seen, only the backpack emptying.
    stub.push(JSON.stringify(inventorySlotCleared(76, BACKPACK_SLOT)));
    const result = await pending;
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.equippedSlot).toBeUndefined();
    client.close();
    await stub.stop();
  });

  test("a bag-to-bag shuffle is not an equip", async () => {
    const stub = startStub({ onConnect: () => bagWorld() });
    const client = await inWorld(stub);
    const pending = client.equipItem(255, BACKPACK_SLOT, { timeout: 200 });
    await untilAction(stub, "equip_item");
    stub.push(JSON.stringify(inventorySlotMove(77, BACKPACK_SLOT, BACKPACK_SLOT + 1)));
    const result = await pending;
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.status).toBe("unconfirmed");
    client.close();
    await stub.stop();
  });

  test("a refusal is recorded for the harness, not only returned", async () => {
    const stub = startStub({ onConnect: () => bagWorld() });
    const client = await inWorld(stub);
    const pending = client.equipItem(255, BACKPACK_SLOT, { timeout: 2000 });
    await untilAction(stub, "equip_item");
    // 60 is EQUIP_ERR_NOT_IN_COMBAT — the code a run reverse-engineered from
    // context because nothing ever named it.
    stub.push(JSON.stringify(inventoryChangeFailure(78, 60)));
    const result = await pending;
    if (result.ok || result.status !== "not_equipped") throw new Error("unreachable");
    expect(result.hint).toContain("not while in combat");
    const drained = client.drainActionHints();
    expect(drained).toHaveLength(1);
    expect(drained[0]!.action).toBe("equipItem");
    expect(drained[0]!.status).toBe("not_equipped");
    expect(drained[0]!.hint).toContain("not while in combat");
    // Drained means drained: a second read is empty.
    expect(client.drainActionHints()).toEqual([]);
    client.close();
    await stub.stop();
  });

  test("an unconfirmed equip is recorded for the harness too", async () => {
    const stub = startStub({ onConnect: () => bagWorld() });
    const client = await inWorld(stub);
    const result = await client.equipItem(255, BACKPACK_SLOT, { timeout: 60 });
    expect(result.ok).toBe(false);
    const drained = client.drainActionHints();
    expect(drained).toHaveLength(1);
    expect(drained[0]!.status).toBe("unconfirmed");
    client.close();
    await stub.stop();
  });

  test("silence is unconfirmed, not success", async () => {
    const stub = startStub({ onConnect: () => bagWorld() });
    const client = await inWorld(stub);
    const result = await client.equipItem(255, BACKPACK_SLOT, { timeout: 60 });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.status).toBe("unconfirmed");
    expect(result.hint).toContain("state.bag()");
    client.close();
    await stub.stop();
  });
});

describe("client: sellItem reports what the server did", () => {
  // The pinned core accepts a sale with update fields alone (the item leaves
  // the bags, coinage rises) and refuses one with SMSG_SELL_ITEM. These build
  // both, in the shapes module/PROTOCOL.md gives.
  const values = (seq: number, guid: string, fields: Record<string, number>) => ({
    seq,
    opcode: "SMSG_UPDATE_OBJECT",
    opcodeId: 0x0a9,
    ts: 1_700_000_000_000 + seq,
    data: { blocks: 1, objects: [{ update: "values", guid, fields }] },
  });
  /** `HandleSellItemOpcode`'s refusal. The vendor guid is 0 when the core could not find the vendor. */
  const sellRefused = (seq: number, result: number, itemGuid = ITEM_GUID, vendorGuid = "0") => ({
    seq,
    opcode: "SMSG_SELL_ITEM",
    opcodeId: 0x1a1,
    ts: 1_700_000_000_000 + seq,
    data: { vendorGuid, itemGuid, result },
  });
  /** selfProgress puts 12345 copper on the character. */
  const MONEY = 12345;
  // Backpack slot 23 holds a stack of five Gritstone Charms; money observed.
  const bagWorld = () => frames([...loginSequence, selfCreate, selfProgress, inventorySlot, itemCreate, itemQuery]);
  // A worn bag in slot 19 holds two more charms (BAGGED_GUID) in its slot 2.
  const wornBagWorld = () => frames([...loginSequence, selfCreate, selfProgress, wornBagSlot, wornBagCreate, wornBagQuery]);

  test("a whole stack leaving the backpack, with the money for it, is sold", async () => {
    const stub = startStub({ onConnect: () => bagWorld() });
    const client = await inWorld(stub);
    const pending = client.sellItem(CREATURE_GUID, ITEM_GUID, undefined, { timeout: 2000 });
    await untilAction(stub, "sell_item");
    expect(stub.actions.at(-1)).toMatchObject({ action: "sell_item", guid: CREATURE_GUID, itemGuid: ITEM_GUID });
    // One player update, as the core sends it for a whole-stack sale: the slot
    // zeroed, the guid written into the first buyback slot (74), and the
    // coinage raised. The buyback write is here so that a wider inventory view
    // cannot make a sale look unsold.
    stub.push(
      JSON.stringify(
        values(70, SELF_GUID, {
          [`invSlot${BACKPACK_SLOT}Lo`]: 0,
          [`invSlot${BACKPACK_SLOT}Hi`]: 0,
          invSlot74Lo: ITEM_GUID_LO,
          invSlot74Hi: ITEM_GUID_HI,
          money: MONEY + 200,
        }),
      ),
    );
    expect(await pending).toEqual({
      ok: true,
      status: "sold",
      itemGuid: ITEM_GUID,
      itemId: ITEM_ENTRY,
      name: "Gritstone Charm",
      count: 5,
      earned: 200,
    });
    expect(client.drainActionHints()).toEqual([]);
    client.close();
    await stub.stop();
  });

  test("part of a stack is sold when its count drops, and waits for the money that follows", async () => {
    const stub = startStub({ onConnect: () => bagWorld() });
    const client = await inWorld(stub);
    let settled = false;
    const pending = client.sellItem(CREATURE_GUID, ITEM_GUID, 2, { timeout: 2000 }).finally(() => (settled = true));
    await untilAction(stub, "sell_item");
    expect(stub.actions.at(-1)).toMatchObject({ action: "sell_item", count: 2 });
    // The core sends the split item's own update at once and the coinage on
    // the next tick.
    stub.push(JSON.stringify(values(70, ITEM_GUID, { stackCount: 3 })));
    await Bun.sleep(30);
    expect(settled).toBe(false);
    stub.push(JSON.stringify(values(71, SELF_GUID, { money: MONEY + 80 })));
    const result = await pending;
    expect(result).toMatchObject({ ok: true, status: "sold", count: 2, earned: 80 });
    client.close();
    await stub.stop();
  });

  test("an item sold out of a worn bag is seen leaving that bag", async () => {
    const stub = startStub({ onConnect: () => wornBagWorld() });
    const client = await inWorld(stub);
    const pending = client.sellItem(CREATURE_GUID, BAGGED_GUID, undefined, { timeout: 2000 });
    await untilAction(stub, "sell_item");
    stub.push(
      JSON.stringify({
        seq: 70,
        opcode: "SMSG_UPDATE_OBJECT",
        opcodeId: 0x0a9,
        ts: 1_700_000_000_070,
        data: {
          blocks: 2,
          objects: [
            { update: "values", guid: BAG_GUID, fields: { bagSlot2Lo: 0, bagSlot2Hi: 0 } },
            { update: "values", guid: SELF_GUID, fields: { money: MONEY + 76 } },
          ],
        },
      }),
    );
    expect(await pending).toMatchObject({ ok: true, status: "sold", itemGuid: BAGGED_GUID, count: 2, earned: 76 });
    client.close();
    await stub.stop();
  });

  test("with money never observed, the item leaving is enough and earned stays unknown", async () => {
    const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate, inventorySlot, itemCreate, itemQuery]) });
    const client = await inWorld(stub);
    const pending = client.sellItem(CREATURE_GUID, ITEM_GUID, undefined, { timeout: 2000 });
    await untilAction(stub, "sell_item");
    stub.push(JSON.stringify(inventorySlotCleared(70, BACKPACK_SLOT)));
    expect(await pending).toMatchObject({ ok: true, status: "sold", earned: undefined });
    client.close();
    await stub.stop();
  });

  test("an item gone with no money by the deadline is still sold, with earned unknown", async () => {
    const stub = startStub({ onConnect: () => bagWorld() });
    const client = await inWorld(stub);
    const pending = client.sellItem(CREATURE_GUID, ITEM_GUID, undefined, { timeout: 100 });
    await untilAction(stub, "sell_item");
    stub.push(JSON.stringify(inventorySlotCleared(70, BACKPACK_SLOT)));
    expect(await pending).toMatchObject({ ok: true, status: "sold", count: 5, earned: undefined });
    client.close();
    await stub.stop();
  });

  // Every code HandleSellItemOpcode sends at the pinned core, with its sentence.
  const refusals: readonly [number, string, string][] = [
    [1, "SELL_ERR_CANT_FIND_ITEM", "refused: you do not have that item (SELL_ERR_CANT_FIND_ITEM) — re-read state.bag() for its guid"],
    [2, "SELL_ERR_CANT_SELL_ITEM", "refused: the vendor will not buy that item (SELL_ERR_CANT_SELL_ITEM) — no sell price, a non-empty bag, or count over the stack"],
    [3, "SELL_ERR_CANT_FIND_VENDOR", "refused: too far from the vendor, or it is not a vendor (SELL_ERR_CANT_FIND_VENDOR) — move within 5 yards and retry"],
    [5, "SELL_ERR_UNK", "refused: the sale would take your money past the gold cap (SELL_ERR_UNK)"],
    [7, "SELL_ERR_CANT_SELL_TO_THIS_MERCHANT", "refused: this vendor does not buy items (SELL_ERR_CANT_SELL_TO_THIS_MERCHANT) — sell to another vendor"],
  ];
  for (const [code, name, hint] of refusals) {
    test(`SellResult ${code} is refused with ${name}, its hint, and is recorded for the harness`, async () => {
      const stub = startStub({ onConnect: () => bagWorld() });
      const client = await inWorld(stub);
      const pending = client.sellItem(CREATURE_GUID, ITEM_GUID, undefined, { timeout: 2000 });
      await untilAction(stub, "sell_item");
      // Only CANT_FIND_VENDOR goes out with a zero vendor guid; the rest name it.
      stub.push(JSON.stringify(sellRefused(70, code, ITEM_GUID, code === 3 ? "0" : CREATURE_GUID)));
      expect(await pending).toEqual({
        ok: false,
        status: "refused",
        itemGuid: ITEM_GUID,
        itemId: ITEM_ENTRY,
        name: "Gritstone Charm",
        result: code,
        reason: name,
        hint,
      });
      expect(client.drainActionHints()).toMatchObject([{ action: "sellItem", status: "refused", count: 1, hint }]);
      // Still in the backpack: a refusal is not a sale.
      expect(client.state.bag().items.map((i) => i.guid)).toContain(ITEM_GUID);
      client.close();
      await stub.stop();
    });
  }

  test("a named code the handler never sends renders as its name, an unknown one as its number", async () => {
    const stub = startStub({ onConnect: () => bagWorld() });
    const client = await inWorld(stub);
    let pending = client.sellItem(CREATURE_GUID, ITEM_GUID, undefined, { timeout: 2000 });
    await untilAction(stub, "sell_item");
    stub.push(JSON.stringify(sellRefused(70, 6)));
    expect(await pending).toMatchObject({ status: "refused", result: 6, reason: "SELL_ERR_ONLY_EMPTY_BAG", hint: "refused (SELL_ERR_ONLY_EMPTY_BAG)" });
    pending = client.sellItem(CREATURE_GUID, ITEM_GUID, undefined, { timeout: 2000 });
    await untilAction(stub, "sell_item", 1);
    stub.push(JSON.stringify(sellRefused(71, 42)));
    expect(await pending).toMatchObject({ status: "refused", result: 42, reason: undefined, hint: "refused (SellResult 42, a code the SDK does not name)" });
    client.close();
    await stub.stop();
  });

  test("another item's refusal does not settle this sale", async () => {
    const stub = startStub({ onConnect: () => bagWorld() });
    const client = await inWorld(stub);
    const pending = client.sellItem(CREATURE_GUID, ITEM_GUID, undefined, { timeout: 2000 });
    await untilAction(stub, "sell_item");
    stub.push(JSON.stringify(sellRefused(70, 3, "12345")));
    stub.push(JSON.stringify(values(71, SELF_GUID, { [`invSlot${BACKPACK_SLOT}Lo`]: 0, [`invSlot${BACKPACK_SLOT}Hi`]: 0, money: MONEY + 200 })));
    expect(await pending).toMatchObject({ ok: true, status: "sold" });
    client.close();
    await stub.stop();
  });

  test("silence is a timeout, not a sale, and is recorded for the harness", async () => {
    const stub = startStub({ onConnect: () => bagWorld() });
    const client = await inWorld(stub);
    const result = await client.sellItem(CREATURE_GUID, ITEM_GUID, undefined, { timeout: 60 });
    const hint = "no answer from the server — the item is still in your bags; re-read state.bag() before retrying";
    expect(result).toEqual({ ok: false, status: "timeout", itemGuid: ITEM_GUID, itemId: ITEM_ENTRY, name: "Gritstone Charm", hint });
    expect(client.drainActionHints()).toMatchObject([{ action: "sellItem", status: "timeout", count: 1, hint }]);
    client.close();
    await stub.stop();
  });

  test("a guid the bags never held cannot be seen to go: its silence is a timeout too", async () => {
    const stub = startStub({ onConnect: () => bagWorld() });
    const client = await inWorld(stub);
    const result = await client.sellItem(CREATURE_GUID, "12345", undefined, { timeout: 60 });
    expect(result).toMatchObject({ ok: false, status: "timeout", itemGuid: "12345", itemId: undefined, name: undefined });
    client.close();
    await stub.stop();
  });

  test("a batch made out of range: each sell reads its own refusal, and the harness hears one hint counted eight times", async () => {
    const stub = startStub({ onConnect: () => bagWorld() });
    const client = await inWorld(stub);
    const results = [];
    for (let i = 0; i < 8; i++) {
      const pending = client.sellItem(CREATURE_GUID, ITEM_GUID, undefined, { timeout: 2000 });
      await untilAction(stub, "sell_item", i);
      stub.push(JSON.stringify(sellRefused(70 + i, 3)));
      results.push(await pending);
    }
    expect(results.map((r) => [r.ok, r.status])).toEqual(Array.from({ length: 8 }, () => [false, "refused"]));
    const hints = client.drainActionHints();
    expect(hints).toHaveLength(1);
    expect(hints[0]).toMatchObject({ action: "sellItem", status: "refused", count: 8 });
    client.close();
    await stub.stop();
  });
});

describe("inventoryResultText", () => {
  test("names the codes runs actually hit, and stays silent on the rest", () => {
    // Spot checks against the pinned core's Item.h EQUIP_ERR_* list.
    expect(inventoryResultText(60)).toBe("not while in combat");
    expect(inventoryResultText(50)).toBe("your bags are full");
    expect(inventoryResultText(1)).toContain("level is too low");
    expect(inventoryResultText(8)).toContain("proficiency");
    expect(inventoryResultText(88)).toContain("talent");
    // OK, NONE and the enum's gap carry no client string, so neither do we,
    // and an out-of-range code is never guessed at.
    expect(inventoryResultText(0)).toBeUndefined();
    expect(inventoryResultText(59)).toBeUndefined();
    expect(inventoryResultText(83)).toBeUndefined();
    expect(inventoryResultText(999)).toBeUndefined();
  });

  test("every named code is a short sentence, never advice", () => {
    for (let code = 1; code <= 89; code++) {
      const text = inventoryResultText(code);
      if (text === undefined) continue;
      expect(text.length).toBeLessThanOrEqual(120);
      expect(text).not.toContain("InventoryResult");
    }
  });
});

describe("client: deleteCharacter", () => {
  test("retries past the core's silent window until the delete lands", async () => {
    const stub = startStub({
      // The module answers 504 while the core still tracks an offline session.
      characterDelete: (attempt, body) =>
        attempt < 2
          ? json({ ok: false, error: "timeout" }, 504)
          : json({ ok: true, character: body.character, deleted: true }, 200),
    });
    const client = await connect({ baseUrl: stub.baseUrl, token: "t", subscribeEvents: false });
    const res = await client.deleteCharacter("Fenwick", { account: "PROBE", retryDelayMs: 5 });
    expect(res.deleted).toBe(true);
    expect(stub.characterDeletes).toHaveLength(3);
    // A fresh token per attempt: the parked session of a timed-out attempt may
    // still be holding the previous one.
    expect(new Set(stub.characterDeletes.map((d) => d.token)).size).toBe(3);
    expect(stub.characterDeletes[0]?.account).toBe("PROBE");
    await stub.stop();
  });

  test("a real refusal is not retried", async () => {
    const stub = startStub({
      characterDelete: () => json({ ok: false, error: "character_not_found" }, 400),
    });
    const client = await connect({ baseUrl: stub.baseUrl, token: "t", subscribeEvents: false });
    await expect(client.deleteCharacter("Nobody", { retryDelayMs: 5 })).rejects.toBeInstanceOf(
      WrathRequestError,
    );
    expect(stub.characterDeletes).toHaveLength(1);
    await stub.stop();
  });

  test("giving up is a transport error naming the character", async () => {
    const stub = startStub({
      characterDelete: () => json({ ok: false, error: "timeout" }, 504),
    });
    const client = await connect({ baseUrl: stub.baseUrl, token: "t", subscribeEvents: false });
    const err = (await client
      .deleteCharacter("Fenwick", { attempts: 3, retryDelayMs: 5 })
      .catch((e) => e)) as Error;
    expect(err).toBeInstanceOf(WrathTransportError);
    expect(err.message).toContain("Fenwick");
    expect(stub.characterDeletes).toHaveLength(3);
    await stub.stop();
  });
});

describe("guids are opaque decimal strings: guid arguments at the client surface", () => {
  test("a model-conjured bigint is repaired to the wire's decimal string", async () => {
    const stub = startStub();
    const client = await connect({ baseUrl: stub.baseUrl, token: "t", subscribeEvents: false });
    await client.setTarget(BigInt(CREATURE_GUID) as unknown as string);
    expect(stub.actions[0]).toMatchObject({ action: "set_target", guid: CREATURE_GUID });
    expect(typeof stub.actions[0]?.guid).toBe("string");
    await stub.stop();
  });

  test("killTarget returns its guid as the same opaque string, JSON-serialisable", async () => {
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    const fight = client.killTarget(CREATURE_GUID, {
      timeout: 5000,
      pollIntervalMs: 10,
      reapproachIntervalMs: 60_000,
      meleeRange: 100,
    });
    await untilAction(stub, "attack_start");
    stub.push(JSON.stringify(creatureHealth(0, 61)));
    const result = await fight;
    expect(result.status).toBe("killed");
    expect(result.guid).toBe(CREATURE_GUID);
    expect(typeof result.guid).toBe("string");
    expect(() => JSON.stringify(result)).not.toThrow();
    client.close();
    await stub.stop();
  });
});

describe("client: flight master window and activateTaxi", () => {
  const TS = 1_700_000_000_000;
  const menu = (seq: number, withTaxi = true): string =>
    JSON.stringify({
      seq,
      opcode: "SMSG_GOSSIP_MESSAGE",
      opcodeId: 0x17d,
      ts: TS + seq,
      data: {
        guid: CREATURE_GUID,
        menuId: 4360,
        textId: 100,
        options: withTaxi
          ? [{ optionId: 0, icon: 2, text: "I need a ride." }, { optionId: 1, icon: 0, text: "Tell me about the city." }]
          : [{ optionId: 1, icon: 0, text: "Tell me about the city." }],
        quests: [],
      },
    });
  const window = (seq: number): string =>
    JSON.stringify({
      seq,
      opcode: "SMSG_SHOWTAXINODES",
      opcodeId: 0x1a9,
      ts: TS + seq,
      data: {
        showWindow: true,
        guid: CREATURE_GUID,
        currentNode: 6,
        currentNodeName: "Ironforge, Dun Morogh",
        mask: [0xa0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
        known: [{ nodeId: 6, name: "Ironforge, Dun Morogh" }, { nodeId: 8, name: "Thelsamar, Loch Modan" }],
      },
    });
  const reply = (seq: number, code: number): string =>
    JSON.stringify({ seq, opcode: "SMSG_ACTIVATETAXIREPLY", opcodeId: 0x1ae, ts: TS + seq, data: { reply: code, ok: code === 0 } });

  test("showTaxiNodes: hello, the taxi option by icon, then the window", async () => {
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    const pending = client.showTaxiNodes(CREATURE_GUID, { timeout: 2000 });
    await untilAction(stub, "gossip_hello");
    stub.push(menu(300));
    const at = await untilAction(stub, "gossip_select");
    expect(stub.actions[at]).toMatchObject({ action: "gossip_select", guid: CREATURE_GUID, menuId: 4360, optionId: 0 });
    stub.push(window(301));
    const w = await pending;
    expect(w.current).toEqual({ nodeId: 6, name: "Ironforge, Dun Morogh" });
    expect(w.known.map((n) => n.nodeId)).toEqual([6, 8]);
    client.close();
    await stub.stop();
  });

  test("showTaxiNodes: a master with nothing else to say sends the window straight from the hello", async () => {
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    const pending = client.showTaxiNodes(CREATURE_GUID, { timeout: 2000 });
    await untilAction(stub, "gossip_hello");
    stub.push(window(310));
    const w = await pending;
    expect(w.current.nodeId).toBe(6);
    expect(stub.actions.some((a) => a.action === "gossip_select")).toBe(false);
    client.close();
    await stub.stop();
  });

  test("showTaxiNodes: a menu without a taxi option throws and lists the options", async () => {
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    const pending = client.showTaxiNodes(CREATURE_GUID, { timeout: 2000 });
    await untilAction(stub, "gossip_hello");
    stub.push(menu(320, false));
    const err = await pending.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("no taxi option");
    expect((err as Error).message).toContain("Tell me about the city.");
    // No node was discovered, so there was nothing to greet again for.
    expect(stub.actions.filter((a) => a.action === "gossip_hello")).toHaveLength(1);
    client.close();
    await stub.stop();
  });

  test("showTaxiNodes: at a master not yet visited, the hello that discovers the node is followed by a second, which opens the window", async () => {
    // Player::PrepareGossipMenu returns once SendLearnNewTaxiNode has taught
    // the node: SMSG_NEW_TAXI_PATH, the node's status, then a menu cut short
    // before its taxi option. A player clicks again.
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    const pending = client.showTaxiNodes(CREATURE_GUID, { timeout: 2000 });
    await untilAction(stub, "gossip_hello");
    stub.push(JSON.stringify({ seq: 350, opcode: "SMSG_NEW_TAXI_PATH", opcodeId: 0x1af, ts: TS + 350, data: {} }));
    stub.push(JSON.stringify({ seq: 351, opcode: "SMSG_TAXINODE_STATUS", opcodeId: 0x1ab, ts: TS + 351, data: { guid: CREATURE_GUID, known: true } }));
    stub.push(
      JSON.stringify({ seq: 352, opcode: "SMSG_GOSSIP_MESSAGE", opcodeId: 0x17d, ts: TS + 352, data: { guid: CREATURE_GUID, menuId: 4360, textId: 100, options: [], quests: [] } }),
    );
    const hellos = () => stub.actions.filter((a) => a.action === "gossip_hello");
    const deadline = Date.now() + 2000;
    while (hellos().length < 2 && Date.now() < deadline) await Bun.sleep(5);
    expect(hellos()).toHaveLength(2);
    expect(hellos()[1]).toMatchObject({ guid: CREATURE_GUID });
    stub.push(menu(353));
    await untilAction(stub, "gossip_select");
    stub.push(window(354));
    const w = await pending;
    expect(w.current.nodeId).toBe(6);
    expect(hellos()).toHaveLength(2);
    client.close();
    await stub.stop();
  });

  test("showTaxiNodes: a second menu still without a taxi option throws; the master is greeted twice at most", async () => {
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    const pending = client.showTaxiNodes(CREATURE_GUID, { timeout: 2000 });
    await untilAction(stub, "gossip_hello");
    stub.push(JSON.stringify({ seq: 360, opcode: "SMSG_NEW_TAXI_PATH", opcodeId: 0x1af, ts: TS + 360, data: {} }));
    stub.push(menu(361, false));
    const deadline = Date.now() + 2000;
    while (stub.actions.filter((a) => a.action === "gossip_hello").length < 2 && Date.now() < deadline) await Bun.sleep(5);
    stub.push(menu(362, false));
    const err = await pending.catch((e: unknown) => e);
    expect((err as Error).message).toContain("no taxi option");
    expect(stub.actions.filter((a) => a.action === "gossip_hello")).toHaveLength(2);
    client.close();
    await stub.stop();
  });

  test("activateTaxi: sends the window's current node and the resolved destination, and reads the reply", async () => {
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    stub.push(window(330));
    await client.events.waitForOpcode("SMSG_SHOWTAXINODES", { timeout: 2000 });
    const pending = client.activateTaxi(CREATURE_GUID, "thelsamar", { timeout: 2000 });
    const at = await untilAction(stub, "raw");
    const guidHex = BigInt(CREATURE_GUID).toString(16).padStart(16, "0").match(/../g)!.reverse().join("");
    expect(stub.actions[at]).toMatchObject({ action: "raw", opcode: "CMSG_ACTIVATETAXI", payload: `${guidHex}0600000008000000` });
    stub.push(reply(331, 0));
    expect(await pending).toEqual({
      ok: true,
      status: "accepted",
      reply: 0,
      from: { nodeId: 6, name: "Ironforge, Dun Morogh" },
      via: [],
      to: { nodeId: 8, name: "Thelsamar, Loch Modan" },
    });
    client.close();
    await stub.stop();
  });

  test("activateTaxi: a refusal is a value with the server's code and a hint, and is recorded for the harness", async () => {
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    stub.push(window(340));
    await client.events.waitForOpcode("SMSG_SHOWTAXINODES", { timeout: 2000 });
    const pending = client.activateTaxi(CREATURE_GUID, 8, { timeout: 2000 });
    await untilAction(stub, "raw");
    stub.push(reply(341, 3));
    const result = await pending;
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.status).toBe("refused");
    expect(result.reply).toBe(3);
    expect(result.hint).toContain("not enough money");
    const hints = client.drainActionHints();
    expect(hints).toHaveLength(1);
    expect(hints[0]).toMatchObject({ action: "activateTaxi", status: "refused", count: 1 });
    client.close();
    await stub.stop();
  });

  test("activateTaxi: the silence a destination two hops away gets is an unanswered value naming the route, recorded for the harness", async () => {
    // Player::ActivateTaxiPathTo returns without a reply when no single path
    // joins the two nodes, so ERR_TAXINOSUCHPATH never names that case.
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    stub.push(window(345));
    await client.events.waitForOpcode("SMSG_SHOWTAXINODES", { timeout: 2000 });
    const result = await client.activateTaxi(CREATURE_GUID, 8, { timeout: 60 });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.status).toBe("unanswered");
    expect(result.reply).toBeUndefined();
    expect(result.via).toEqual([]);
    expect(result.to.nodeId).toBe(8);
    expect(result.hint).toBe(
      "no reply: the server stays silent when no single flight path joins two consecutive nodes. Give the route as " +
        "hops — activateTaxi(guid, [hop, ..., 8]) — or fly one hop toward it first.",
    );
    const hints = client.drainActionHints();
    expect(hints).toHaveLength(1);
    expect(hints[0]).toMatchObject({ action: "activateTaxi", status: "unanswered", count: 1 });
    client.close();
    await stub.stop();
  });

  test("activateTaxi: a hop list is CMSG_ACTIVATETAXIEXPRESS with the current node first, every hop resolved against the window", async () => {
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    stub.push(window(346));
    await client.events.waitForOpcode("SMSG_SHOWTAXINODES", { timeout: 2000 });
    const pending = client.activateTaxi(CREATURE_GUID, ["Thelsamar", 6], { timeout: 2000 });
    const at = await untilAction(stub, "raw");
    const guidHex = BigInt(CREATURE_GUID).toString(16).padStart(16, "0").match(/../g)!.reverse().join("");
    // u64 guid, u32 count 3, then the chain: current 6, hop 8, destination 6.
    expect(stub.actions[at]).toMatchObject({
      action: "raw",
      opcode: "CMSG_ACTIVATETAXIEXPRESS",
      payload: `${guidHex}03000000060000000800000006000000`,
    });
    stub.push(reply(347, 0));
    const result = await pending;
    expect(result.ok).toBe(true);
    expect(result.via.map((n) => n.nodeId)).toEqual([8]);
    expect(result.to.nodeId).toBe(6);
    // A hop outside the window is refused before anything is sent, like a destination.
    const bad = await client.activateTaxi(CREATURE_GUID, [8, 9]).catch((e: unknown) => e);
    expect((bad as Error).message).toContain("not in the window");
    const empty = await client.activateTaxi(CREATURE_GUID, []).catch((e: unknown) => e);
    expect((empty as Error).message).toContain("hop list is empty");
    expect(stub.actions.filter((a) => a.action === "raw")).toHaveLength(1);
    client.close();
    await stub.stop();
  });

  test("activateTaxi: no window observed, an unknown name, or an ambiguous one throws before anything is sent", async () => {
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    const none = await client.activateTaxi(CREATURE_GUID, 7).catch((e: unknown) => e);
    expect((none as Error).message).toContain("showTaxiNodes");
    stub.push(window(350));
    await client.events.waitForOpcode("SMSG_SHOWTAXINODES", { timeout: 2000 });
    const unknown = await client.activateTaxi(CREATURE_GUID, "Stormwind").catch((e: unknown) => e);
    expect((unknown as Error).message).toContain("Thelsamar");
    const notKnown = await client.activateTaxi(CREATURE_GUID, 9).catch((e: unknown) => e);
    expect((notKnown as Error).message).toContain("not in the window");
    const ambiguous = await client.activateTaxi(CREATURE_GUID, "o").catch((e: unknown) => e);
    expect((ambiguous as Error).message).toContain("matches 2 nodes");
    expect(stub.actions.some((a) => a.action === "raw")).toBe(false);
    client.close();
    await stub.stop();
  });
});

describe("client: bindAtInnkeeper", () => {
  const TS = 1_700_000_000_000;
  const menu = (seq: number): string =>
    JSON.stringify({
      seq,
      opcode: "SMSG_GOSSIP_MESSAGE",
      opcodeId: 0x17d,
      ts: TS + seq,
      data: {
        guid: CREATURE_GUID,
        menuId: 345,
        textId: 100,
        options: [
          { optionId: 0, icon: 0, text: "Trick or Treat!" },
          { optionId: 2, icon: 5, text: "Make this inn your home." },
          { optionId: 3, icon: 1, text: "Let me browse your goods." },
        ],
        quests: [],
      },
    });
  const confirm = (seq: number): string =>
    JSON.stringify({ seq, opcode: "SMSG_BINDER_CONFIRM", opcodeId: 0x2eb, ts: TS + seq, data: { guid: CREATURE_GUID } });
  const bound = (seq: number): string =>
    JSON.stringify({
      seq,
      opcode: "SMSG_BINDPOINTUPDATE",
      opcodeId: 0x155,
      ts: TS + seq,
      data: { x: -4840.7, y: -857.1, z: 502, map: 0, areaId: 1537, areaName: "Ironforge" },
    });

  test("hello, the home option, the confirm answered with CMSG_BINDER_ACTIVATE, the new bind point", async () => {
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    const pending = client.bindAtInnkeeper(CREATURE_GUID, { timeout: 2000 });
    await untilAction(stub, "gossip_hello");
    stub.push(menu(400));
    const sel = await untilAction(stub, "gossip_select");
    expect(stub.actions[sel]).toMatchObject({ action: "gossip_select", guid: CREATURE_GUID, menuId: 345, optionId: 2 });
    stub.push(confirm(401));
    const rawAt = await untilAction(stub, "raw");
    const guidHex = BigInt(CREATURE_GUID).toString(16).padStart(16, "0").match(/../g)!.reverse().join("");
    expect(stub.actions[rawAt]).toMatchObject({ action: "raw", opcode: "CMSG_BINDER_ACTIVATE", payload: guidHex });
    stub.push(bound(402));
    const result = await pending;
    expect(result).toEqual({
      ok: true,
      status: "bound",
      bindPoint: { map: 0, x: -4840.7, y: -857.1, z: 502, area: { id: 1537, name: "Ironforge" } },
    });
    expect(client.state.self.bindPoint?.value.area.name).toBe("Ironforge");
    client.close();
    await stub.stop();
  });

  test("an explicit option is resolved against the open menu; a menu without a home option throws", async () => {
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    const pending = client.bindAtInnkeeper(CREATURE_GUID, { timeout: 2000, option: "browse" });
    await untilAction(stub, "gossip_hello");
    stub.push(menu(410));
    const sel = await untilAction(stub, "gossip_select");
    expect(stub.actions[sel]).toMatchObject({ optionId: 3 });
    // No confirm ever comes for a vendor option: the absence is a timeout, not an outcome.
    const err = await pending.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EventTimeoutError);
    client.close();
    await stub.stop();
  });
});

describe("client: gossipSelect by observed option text", () => {
  const gossipMenu = (seq: number): string =>
    JSON.stringify({
      seq,
      opcode: "SMSG_GOSSIP_MESSAGE",
      opcodeId: 0x17d,
      ts: 1_700_000_000_000 + seq,
      data: {
        guid: CREATURE_GUID,
        menuId: 7,
        textId: 100,
        options: [
          { optionId: 1, icon: 0, text: "Train me" },
          { optionId: 2, icon: 0, text: "Make me a Guild Master" },
          { optionId: 3, icon: 0, text: "I want to train in a new skill" },
        ],
        quests: [],
      },
    });
  const gossipComplete = (seq: number): string =>
    JSON.stringify({
      seq,
      opcode: "SMSG_GOSSIP_COMPLETE",
      opcodeId: 0x17e,
      ts: 1_700_000_000_000 + seq,
      data: {},
    });

  async function withMenu() {
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    stub.push(gossipMenu(200));
    await client.events.waitForOpcode("SMSG_GOSSIP_MESSAGE", { timeout: 2000 });
    return { stub, client };
  }

  test("resolves an exact option text to its optionId and the menu's menuId", async () => {
    const { stub, client } = await withMenu();
    await client.gossipSelect(CREATURE_GUID, "Train me");
    const sent = stub.actions.at(-1)!;
    expect(sent.action).toBe("gossip_select");
    expect(sent).toMatchObject({ guid: CREATURE_GUID, menuId: 7, optionId: 1 });
    client.close();
    await stub.stop();
  });

  test("resolves a unique substring, case-insensitively", async () => {
    const { stub, client } = await withMenu();
    await client.gossipSelect(CREATURE_GUID, "guild master");
    expect(stub.actions.at(-1)).toMatchObject({ menuId: 7, optionId: 2 });
    client.close();
    await stub.stop();
  });

  test("an ambiguous substring rejects with both matching texts and dispatches nothing", async () => {
    const { stub, client } = await withMenu();
    const before = stub.actions.length;
    await expect(client.gossipSelect(CREATURE_GUID, "train")).rejects.toThrow(
      /Train me[\s\S]*I want to train in a new skill|I want to train in a new skill[\s\S]*Train me/,
    );
    expect(stub.actions.length).toBe(before);
    client.close();
    await stub.stop();
  });

  test("an unmatched text rejects with the option list", async () => {
    const { stub, client } = await withMenu();
    await expect(client.gossipSelect(CREATURE_GUID, "nonsense")).rejects.toThrow(/no option.*matches.*Train me/s);
    client.close();
    await stub.stop();
  });

  test("a numeric option uses the menu's menuId and must be on the menu", async () => {
    const { stub, client } = await withMenu();
    await client.gossipSelect(CREATURE_GUID, 2);
    expect(stub.actions.at(-1)).toMatchObject({ menuId: 7, optionId: 2 });
    await expect(client.gossipSelect(CREATURE_GUID, 9)).rejects.toThrow(/no option 9/);
    client.close();
    await stub.stop();
  });

  test("the raw menuId+optionId form is unchanged", async () => {
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    // No menu observed, yet the raw form still dispatches: it does not consult the fold.
    await client.gossipSelect(CREATURE_GUID, 42, 3);
    expect(stub.actions.at(-1)).toMatchObject({ action: "gossip_select", menuId: 42, optionId: 3 });
    client.close();
    await stub.stop();
  });

  describe("coded options", () => {
    const codedMenu = (seq: number): string =>
      JSON.stringify({
        seq,
        opcode: "SMSG_GOSSIP_MESSAGE",
        opcodeId: 0x17d,
        ts: 1_700_000_000_000 + seq,
        data: {
          guid: CREATURE_GUID,
          menuId: 9,
          textId: 100,
          options: [
            { optionId: 0, icon: 0, text: "Browse", coded: false },
            { optionId: 1, icon: 0, text: "Enter the passphrase", coded: true },
          ],
          quests: [],
        },
      });

    async function withCodedMenu() {
      const stub = startStub({ onConnect: () => combatWorld() });
      const client = await inWorld(stub);
      stub.push(codedMenu(200));
      await client.events.waitForOpcode("SMSG_GOSSIP_MESSAGE", { timeout: 2000 });
      return { stub, client };
    }

    test("a code rides the action for a coded option, by text and by id", async () => {
      const { stub, client } = await withCodedMenu();
      await client.gossipSelect(CREATURE_GUID, "passphrase", "open sesame");
      expect(stub.actions.at(-1)).toMatchObject({ action: "gossip_select", menuId: 9, optionId: 1, code: "open sesame" });
      await client.gossipSelect(CREATURE_GUID, 1, "second try");
      expect(stub.actions.at(-1)).toMatchObject({ menuId: 9, optionId: 1, code: "second try" });
      client.close();
      await stub.stop();
    });

    test("a coded option with no code rejects and dispatches nothing", async () => {
      const { stub, client } = await withCodedMenu();
      const before = stub.actions.length;
      await expect(client.gossipSelect(CREATURE_GUID, "passphrase")).rejects.toThrow(/takes a code and none was given/);
      expect(stub.actions.length).toBe(before);
      client.close();
      await stub.stop();
    });

    test("a code on an option that is not coded rejects and dispatches nothing", async () => {
      const { stub, client } = await withCodedMenu();
      const before = stub.actions.length;
      await expect(client.gossipSelect(CREATURE_GUID, "Browse", "x")).rejects.toThrow(/does not take a code/);
      expect(stub.actions.length).toBe(before);
      client.close();
      await stub.stop();
    });

    test("a plain option sends no code field", async () => {
      const { stub, client } = await withCodedMenu();
      await client.gossipSelect(CREATURE_GUID, "Browse");
      expect(stub.actions.at(-1)).not.toHaveProperty("code");
      client.close();
      await stub.stop();
    });

    test("the raw form takes the code as its last argument and sends it as given", async () => {
      const stub = startStub({ onConnect: () => combatWorld() });
      const client = await inWorld(stub);
      await client.gossipSelect(CREATURE_GUID, 9, 1, "open sesame");
      expect(stub.actions.at(-1)).toMatchObject({ action: "gossip_select", menuId: 9, optionId: 1, code: "open sesame" });
      await client.gossipSelect(CREATURE_GUID, 9, 0);
      expect(stub.actions.at(-1)).not.toHaveProperty("code");
      client.close();
      await stub.stop();
    });
  });

  test("with no menu open, the by-text form rejects with a pointer to gossipHello", async () => {
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    await expect(client.gossipSelect(CREATURE_GUID, "Train me")).rejects.toThrow(
      /no gossip menu.*gossipHello/s,
    );
    client.close();
    await stub.stop();
  });

  test("a gossip complete closes the menu, so a later by-text select rejects", async () => {
    const { stub, client } = await withMenu();
    stub.push(gossipComplete(201));
    await client.events.waitForOpcode("SMSG_GOSSIP_COMPLETE", { timeout: 2000 });
    await expect(client.gossipSelect(CREATURE_GUID, "Train me")).rejects.toThrow(/no gossip menu/);
    client.close();
    await stub.stop();
  });
});

// ------------------------------------------------ client-parity queries (27/28)

describe("client: questgiver status and quest query, issued the way a client does", () => {
  /** A questgiver-flagged create block for a fresh guid, near our own position. */
  function questGiverCreate(guid: string, seq: number, fields: Record<string, number> = { npcFlags: 2 }) {
    const block = structuredClone(creatureCreate);
    (block.data.objects[0] as { guid: string }).guid = guid;
    (block.data.objects[0] as { fields: Record<string, number> }).fields = { entry: 823, ...fields };
    block.seq = seq;
    return block;
  }
  const GIVER = "17365880163140632801";
  const GUARD = "17365880163140632802";

  test("a questgiver-flagged unit coming into view is queried once; a guard is not", async () => {
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    stub.push(JSON.stringify(questGiverCreate(GIVER, 91)));
    stub.push(JSON.stringify(questGiverCreate(GUARD, 92, { npcFlags: 0 })));
    const at = await untilAction(stub, "questgiver_status_query");
    expect(stub.actions[at]).toMatchObject({ action: "questgiver_status_query", guid: GIVER });
    await Bun.sleep(200);
    expect(stub.actions.filter((a) => a.action === "questgiver_status_query")).toHaveLength(1);
    // The answer folds onto the unit.
    stub.push(JSON.stringify(questGiverStatus(GIVER, 8, 93)));
    await Bun.sleep(20);
    expect(client.state.units({ questGiver: "available" }).map((r) => r.guid)).toEqual([GIVER]);
    client.close();
    await stub.stop();
  });

  test("a questgiver gameobject is queried too; a status already in the burst suppresses the query", async () => {
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    const GO = "17365880163140632803";
    stub.push(JSON.stringify(questGiverCreate(GO, 91, { goType: 2 })));
    // The login STATUS_MULTIPLE names GIVER in the same burst as its create.
    stub.push(JSON.stringify(questGiverCreate(GIVER, 92)));
    stub.push(JSON.stringify(questGiverStatusMultiple([{ guid: GIVER, status: 10 }], 93)));
    await untilAction(stub, "questgiver_status_query");
    await Bun.sleep(200);
    const sent = stub.actions.filter((a) => a.action === "questgiver_status_query").map((a) => a.guid);
    expect(sent).toEqual([GO]);
    expect(client.state.units({ questGiver: "reward" }).map((r) => r.guid)).toEqual([GIVER]);
    client.close();
    await stub.stop();
  });

  test("a unit that leaves view and returns is queried again", async () => {
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    stub.push(JSON.stringify(questGiverCreate(GIVER, 91)));
    await untilAction(stub, "questgiver_status_query");
    const gone = structuredClone(creatureOutOfRange) as { seq: number; data: { objects: { guids: string[] }[] } };
    gone.seq = 92;
    gone.data.objects[0]!.guids = [GIVER];
    stub.push(JSON.stringify(gone));
    await Bun.sleep(20);
    stub.push(JSON.stringify(questGiverCreate(GIVER, 93)));
    await untilAction(stub, "questgiver_status_query", 1);
    expect(stub.actions.filter((a) => a.action === "questgiver_status_query")).toHaveLength(2);
    client.close();
    await stub.stop();
  });

  test("a questgiver back in view after a trip to another map is queried again; a same-map arrival asks nothing", async () => {
    // A new map evicts every object the old one put in view, and no
    // out-of-range names them, so the asked-already set has to follow the
    // cache: otherwise the first map's questgivers come back with no marker
    // until the next quest-log change.
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    stub.push(JSON.stringify(questGiverCreate(GIVER, 91)));
    await untilAction(stub, "questgiver_status_query");
    stub.push(JSON.stringify(questGiverStatus(GIVER, 8, 92)));
    await Bun.sleep(20);
    expect(client.state.nearby.get(GIVER)?.questGiver?.value).toBe(8);

    // A same-map arrival keeps the objects and their markers: nothing to ask.
    stub.push(JSON.stringify(newWorld(0, 93)));
    stub.push(JSON.stringify(questGiverCreate(GIVER, 94)));
    await Bun.sleep(200);
    expect(stub.actions.filter((a) => a.action === "questgiver_status_query")).toHaveLength(1);
    expect(client.state.nearby.get(GIVER)?.questGiver?.value).toBe(8);

    // Out to another map and back.
    stub.push(JSON.stringify(newWorld(1, 95)));
    stub.push(JSON.stringify(newWorld(0, 96)));
    stub.push(JSON.stringify(questGiverCreate(GIVER, 97)));
    const again = await untilAction(stub, "questgiver_status_query", 1);
    expect(stub.actions[again]).toMatchObject({ guid: GIVER });
    stub.push(JSON.stringify(questGiverStatus(GIVER, 10, 98)));
    await Bun.sleep(20);
    expect(client.state.units({ questGiver: "reward" }).map((r) => r.guid)).toEqual([GIVER]);

    // A reattach that finds the character on another map evicts the same way:
    // here the socket was down for both legs of a second round trip.
    const reattach = (seq: number, map: number) =>
      JSON.stringify({
        seq,
        opcode: "WB_SESSION_STATE",
        opcodeId: 0xff03,
        ts: 1_700_000_000_000 + seq,
        data: { character: "Fenwick", guid: SELF_GUID, inWorld: true, map, x: -1234.5, y: 987.25, z: 42.125, o: 3.5, level: 3 },
      });
    stub.push(reattach(99, 1));
    stub.push(reattach(100, 0));
    stub.push(JSON.stringify(questGiverCreate(GIVER, 101)));
    const third = await untilAction(stub, "questgiver_status_query", again + 1);
    expect(stub.actions[third]).toMatchObject({ guid: GIVER });
    client.close();
    await stub.stop();
  });

  test("a quest entering the log is queried once; completion refreshes every marker; re-accept re-queries", async () => {
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    // The login fold of the (empty) quest log does not ask for markers: the
    // core sends STATUS_MULTIPLE unprompted at login.
    await Bun.sleep(200);
    expect(stub.actions.map((a) => a.action)).not.toContain("questgiver_status_multiple_query");

    stub.push(JSON.stringify(questAccepted));
    const q = await untilAction(stub, "quest_query");
    expect(stub.actions[q]).toMatchObject({ action: "quest_query", questId: QUEST_ID });
    await untilAction(stub, "questgiver_status_multiple_query");
    stub.push(JSON.stringify(questQueryResponse()));
    await Bun.sleep(20);
    expect(client.state.quest(QUEST_ID)?.title).toBe("Kobold Camp Cleanup");

    // Counters moving do not refresh markers; the complete bit does.
    const before = stub.actions.length;
    stub.push(JSON.stringify(questProgress));
    await Bun.sleep(200);
    expect(stub.actions.length).toBe(before);
    stub.push(JSON.stringify(questComplete));
    await untilAction(stub, "questgiver_status_multiple_query", before);
    expect(stub.actions.filter((a) => a.action === "quest_query")).toHaveLength(1);

    // Abandon (slot emptied) then re-accept: the template is cached, so no
    // second quest_query — but the marker refresh fires for each log change.
    const empty = structuredClone(questAccepted) as { seq: number; data: { objects: { fields: Record<string, number> }[] } };
    empty.seq = 40;
    empty.data.objects[0]!.fields = { quest0Id: 0, quest0State: 0 };
    stub.push(JSON.stringify(empty));
    await Bun.sleep(200);
    const re = structuredClone(questAccepted) as { seq: number };
    re.seq = 41;
    stub.push(JSON.stringify(re));
    await Bun.sleep(200);
    expect(stub.actions.filter((a) => a.action === "quest_query")).toHaveLength(1);
    expect(client.state.quest(QUEST_ID)?.objectives).toHaveLength(4);
    client.close();
    await stub.stop();
  });

  test("a turn-in silence names the observed marker when it is not `reward`", async () => {
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    const self = client.state.self.position?.value;
    if (!self) throw new Error("no login position");
    const near = questGiverCreate(GIVER, 91);
    (near.data.objects[0] as { pos: { x: number; y: number; z: number; o: number } }).pos = { x: self.x + 0.8, y: self.y, z: self.z, o: 0 };
    stub.push(JSON.stringify(near));
    stub.push(JSON.stringify(questGiverStatus(GIVER, 8, 92)));
    await Bun.sleep(20);
    const err = (await client.turnInQuest(GIVER, QUEST_ID, 0, { timeout: 150 }).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(EventTimeoutError);
    expect(err.message).toContain("range is NOT the cause");
    expect(err.message).toContain("questgiver status is `available`, not `reward`");
    expect(err.message).toContain(`not quest ${QUEST_ID}'s ender`);
    expect(err.message).toContain('state.units({ questGiver: "reward" })');
    client.close();
    await stub.stop();
  });

  test("a `none` marker answers a quest list before it is sent; no marker means the silence says nothing", async () => {
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    stub.push(JSON.stringify(questGiverStatus(CREATURE_GUID, 0, 91)));
    await Bun.sleep(20);
    // 2026-08-30: the marker is the server's own answer, received before the
    // call, so a 10s EventTimeoutError would only confirm it — a value instead.
    const none = await client.questsAvailableFrom(CREATURE_GUID, { timeout: 150 });
    expect(none).toMatchObject({ ok: false, status: "nothing_on_offer", quests: [] });
    if (none.ok) throw new Error("unreachable");
    expect(none.hint).toContain("questgiver status is `none`");
    expect(none.hint).toContain("Nothing was sent");
    expect(stub.actions.map((a) => a.action)).not.toContain("quest_list");
    expect(client.drainActionHints()[0]).toMatchObject({ action: "questsAvailableFrom", status: "nothing_on_offer" });
    const bare = (await client.questsAvailableFrom(PLAYER_GUID, { timeout: 150 }).catch((e: unknown) => e)) as Error;
    expect(bare.message).not.toContain("questgiver status");
    client.close();
    await stub.stop();
  });

  test("the raw queries are on the client for a caller who wants one now", async () => {
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    await client.questQuery(QUEST_ID);
    await client.questGiverStatusQuery(CREATURE_GUID);
    await client.questGiverStatusQuery();
    expect(stub.actions.map((a) => a.action)).toEqual([
      "quest_query",
      "questgiver_status_query",
      "questgiver_status_multiple_query",
    ]);
    expect(stub.actions[0]).toMatchObject({ questId: QUEST_ID });
    expect(stub.actions[1]).toMatchObject({ guid: CREATURE_GUID });
    client.close();
    await stub.stop();
  });
});

describe("client: talents and the raw escape hatch", () => {
  const talentsInfo = (seq: number, talents: { talentId: number; rank: number }[], unspent = 0) =>
    JSON.stringify({
      seq,
      opcode: "SMSG_TALENTS_INFO",
      opcodeId: 0x4c0,
      ts: 1_700_000_000_000 + seq,
      data: { pet: false, unspentPoints: unspent, specCount: 1, activeSpec: 0, specs: [{ talents }] },
    });

  test("learnTalent reads the verdict off the SMSG_TALENTS_INFO answer", async () => {
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    const pending = client.learnTalent(42, 0, { timeout: 2000 });
    const at = await untilAction(stub, "learn_talent");
    expect(stub.actions[at]).toMatchObject({ action: "learn_talent", talentId: 42, rank: 0 });
    stub.push(talentsInfo(60, [{ talentId: 42, rank: 0 }]));
    const result = await pending;
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.talents.talents).toEqual([{ talentId: 42, rank: 0 }]);

    const refused = client.learnTalent(43, 1, { timeout: 2000 });
    await untilAction(stub, "learn_talent", at + 1);
    stub.push(talentsInfo(61, [{ talentId: 42, rank: 0 }], 0));
    const r2 = await refused;
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.hint).toContain("unspentPoints is 0");
    await stub.stop();
  });

  test("raw packs a field list little-endian and sends the allowlisted opcode by name", async () => {
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    const ack = await client.raw("CMSG_TEXT_EMOTE", [
      { u32: 0x0102 },
      { u8: 7 },
      { guid: "4294967296" }, // 0x1_0000_0000
      { packedGuid: "4294967296" },
      { cstring: "hi" },
      { i32: -1 },
      { u16: 0xabcd },
      { bytes: "ff" },
    ]);
    expect(ack.opcode).toBe("CMSG_TEXT_EMOTE");
    expect(ack.payload).toBe("02010000" + "07" + "0000000001000000" + "1001" + "686900" + "ffffffff" + "cdab" + "ff");
    expect(stub.actions.at(-1)).toMatchObject({ action: "raw", opcode: "CMSG_TEXT_EMOTE", payload: ack.payload });

    // Bodiless, hex, and bytes forms.
    expect((await client.raw("CMSG_GROUP_DISBAND")).payload).toBe("");
    expect((await client.raw("CMSG_GROUP_DISBAND", "ABCD")).payload).toBe("abcd");
    expect((await client.raw("CMSG_GROUP_DISBAND", Uint8Array.from([1, 255]))).payload).toBe("01ff");
    await stub.stop();
  });

  test("raw rejects a non-opcode name and a malformed payload before anything is sent", async () => {
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    const before = stub.actions.length;
    expect(() => client.raw("say", "")).toThrow(/CMSG_\* \(or bidirectional MSG_\*\) name/);
    expect(() => client.raw("CMSG_EMOTE", "abc")).toThrow(/hex string/);
    expect(() => client.raw("CMSG_EMOTE", [{ u8: 300 }])).toThrow(/payload/);
    expect(() => client.raw("CMSG_EMOTE", [{ u9: 3 } as never])).toThrow(/field/);
    expect(stub.actions.length).toBe(before);
    await stub.stop();
  });

  test("the module's raw refusals render hints", async () => {
    const stub = startStub({
      onConnect: () => combatWorld(),
      failAction: (a) =>
        a === "raw" ? json({ ok: false, error: "opcode_not_allowed", action: "raw", opcode: "CMSG_EMOTE" }, 400) : undefined,
    });
    const client = await inWorld(stub);
    const err = await client.raw("CMSG_EMOTE", [{ u32: 1 }]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WrathRequestError);
    expect((err as WrathRequestError).message).toContain("allowlist");
    await stub.stop();
  });
});

describe("client: reclaimCorpse owns the delay and answers with a verdict", () => {
  /** Login plus our own create block, then whatever health this world needs. */
  const deadWorld = (health: number, extra: readonly unknown[] = []) =>
    frames([...loginSequence, selfCreate, selfHealth(health, 90), ...extra]);

  test("a ghost whose delay has already elapsed reclaims, and says so", async () => {
    // A delay announced 60s ago: nothing left to wait out, so it dispatches now.
    const stub = startStub({
      onConnect: () => deadWorld(1, [corpseReclaimDelay(30_000, 91, Date.now() - 60_000)]),
    });
    const client = await inWorld(stub);
    const pending = client.reclaimCorpse(undefined, { timeout: 4000, attemptTimeout: 1500 });
    await untilAction(stub, "reclaim_corpse");
    stub.push(JSON.stringify(deathReleaseCleared(92)));
    const result = await pending;
    expect(result.ok).toBe(true);
    expect(result.status).toBe("reclaimed");
    expect(result.attempts).toBe(1);
    expect(result.delayMs).toBe(30_000);
    expect(result.waitedMs).toBeGreaterThanOrEqual(0);
    client.close();
    await stub.stop();
  });

  test("health leaving the ghost's 1 confirms a reclaim on its own", async () => {
    const stub = startStub({ onConnect: () => deadWorld(1) });
    const client = await inWorld(stub);
    const pending = client.reclaimCorpse(undefined, { timeout: 4000, attemptTimeout: 1500 });
    await untilAction(stub, "reclaim_corpse");
    stub.push(JSON.stringify(selfHealth(20, 93)));
    const result = await pending;
    expect(result.ok).toBe(true);
    expect(result.status).toBe("reclaimed");
    client.close();
    await stub.stop();
  });

  test("the announced delay is waited out before anything is dispatched", async () => {
    const stub = startStub({
      onConnect: () => deadWorld(1, [corpseReclaimDelay(400, 91, Date.now())]),
    });
    const client = await inWorld(stub);
    const started = Date.now();
    const pending = client.reclaimCorpse(undefined, { timeout: 4000, attemptTimeout: 1500 });
    await untilAction(stub, "reclaim_corpse");
    const waited = Date.now() - started;
    expect(waited).toBeGreaterThanOrEqual(300);
    stub.push(JSON.stringify(deathReleaseCleared(94)));
    expect((await pending).ok).toBe(true);
    client.close();
    await stub.stop();
  });

  test("no delay event at all means dispatch now, not a made-up 30s wait", async () => {
    const stub = startStub({ onConnect: () => deadWorld(1) });
    const client = await inWorld(stub);
    const started = Date.now();
    const pending = client.reclaimCorpse(undefined, { timeout: 4000, attemptTimeout: 1500 });
    await untilAction(stub, "reclaim_corpse");
    expect(Date.now() - started).toBeLessThan(1000);
    stub.push(JSON.stringify(deathReleaseCleared(95)));
    const result = await pending;
    expect(result.status).toBe("reclaimed");
    expect(result.delayMs).toBeUndefined();
    client.close();
    await stub.stop();
  });

  test("a silent refusal with nothing else observed is re-sent, and reported once as still_ghost", async () => {
    const stub = startStub({ onConnect: () => deadWorld(1) });
    const client = await inWorld(stub);
    const result = await client.reclaimCorpse(undefined, { timeout: 700, attemptTimeout: 150 });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.status).toBe("not_reclaimed");
    expect(result.reason).toBe("still_ghost");
    expect(result.attempts).toBeGreaterThan(1);
    expect(result.hint).toContain("39y");
    expect(result.hint).toContain("spiritHealerActivate");
    expect(result.hint).not.toMatch(/\d+ reclaims went out/);
    client.close();
    await stub.stop();
  });

  test("a ghost far from its corpse is told too_far with the distance, the radius and the healer's price", async () => {
    // Died at the create-block position, released 387y away; the corpse query
    // confirms the corpse at the death spot. Level 3: no sickness at that level.
    const stub = startStub({
      onConnect: () =>
        deadWorld(1, [
          corpseQuery(91, { map: 0, x: -1234.5, y: 987.25, z: 42.125 }),
          selfArrived(92, { x: -1234.5 + 387, y: 987.25, z: 42.125 }),
        ]),
    });
    const client = await inWorld(stub);
    // A distance waiting cannot close is answered at once, with nothing sent,
    // rather than after the whole default budget.
    const started = Date.now();
    const result = await client.reclaimCorpse();
    expect(Date.now() - started).toBeLessThan(1000);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("too_far");
    expect(result.attempts).toBe(0);
    expect(stub.actions.filter((a) => a.action === "reclaim_corpse")).toHaveLength(0);
    expect(result.distance).toBe(387);
    expect(result.radius).toBe(39);
    expect(result.corpse?.source).toBe("corpse_query");
    expect(result.hint).toContain("387y");
    expect(result.hint).toContain("moveTo(state.self.corpse.value)");
    expect(result.hint).toContain("25% durability");
    expect(result.hint).toContain("no resurrection sickness at your level");
    client.close();
    await stub.stop();
  });

  test("a ghost just past the radius is still sent the reclaim, since the core's reach adds both sizes", async () => {
    const stub = startStub({
      onConnect: () =>
        deadWorld(1, [
          corpseQuery(91, { map: 0, x: -1234.5, y: 987.25, z: 42.125 }),
          selfArrived(92, { x: -1234.5 + 40, y: 987.25, z: 42.125 }),
        ]),
    });
    const client = await inWorld(stub);
    const pending = client.reclaimCorpse(undefined, { timeout: 4000, attemptTimeout: 1500 });
    await untilAction(stub, "reclaim_corpse");
    stub.push(JSON.stringify(deathReleaseCleared(93)));
    expect((await pending).status).toBe("reclaimed");
    client.close();
    await stub.stop();
  });

  test("a corpse inside a dungeon is corpse_in_instance at once, with nothing sent and no radius advice", async () => {
    // The live case: died in the Deadmines (map 36), released to map 0 beside
    // the entrance; the corpse query answers with the entrance and corpseMap 36.
    const stub = startStub({
      onConnect: () =>
        deadWorld(1, [
          corpseQuery(91, { map: 0, x: -1100.5, y: 1600.25, z: 50.5, corpseMap: 36 }),
          selfArrived(92, { x: -1102, y: 1598.5, z: 52 }),
        ]),
    });
    const client = await inWorld(stub);
    const started = Date.now();
    const result = await client.reclaimCorpse();
    expect(Date.now() - started).toBeLessThan(1000);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("corpse_in_instance");
    expect(result.attempts).toBe(0);
    expect(stub.actions.filter((a) => a.action === "reclaim_corpse")).toHaveLength(0);
    expect(result.corpse).toEqual({ map: 0, x: -1100.5, y: 1600.25, z: 50.5, source: "corpse_query", instanceMap: 36 });
    expect(result.hint).toStartWith(
      "your corpse is inside the dungeon on map 36, which a reclaim can't reach from map 0 — as a ghost, walk into " +
        "that dungeon's portal and you come back to life at its entrance (half health, no sickness); " +
        "state.self.corpse.value is the server's entrance marker, not the portal itself, or spiritHealerActivate(guid)",
    );
    expect(result.hint).not.toContain("39y");
    expect(result.hint).not.toContain("delay");
    client.close();
    await stub.stop();
  });

  test("a corpse on another map is wrong_map, and no corpse at all is no_corpse", async () => {
    const other = startStub({
      onConnect: () => deadWorld(1, [corpseQuery(91, { map: 1, x: 10, y: 10, z: 10 })]),
    });
    const c1 = await inWorld(other);
    const r1 = await c1.reclaimCorpse(undefined, { timeout: 400, attemptTimeout: 120 });
    if (r1.ok) throw new Error("unreachable");
    expect(r1.reason).toBe("wrong_map");
    expect(r1.hint).toContain("map 1");
    c1.close();
    await other.stop();

    const none = startStub({ onConnect: () => deadWorld(1, [corpseQuery(91)]) });
    const c2 = await inWorld(none);
    const r2 = await c2.reclaimCorpse(undefined, { timeout: 400, attemptTimeout: 120 });
    if (r2.ok) throw new Error("unreachable");
    expect(r2.reason).toBe("no_corpse");
    expect(r2.hint).toContain("spiritHealerActivate");
    c2.close();
    await none.stop();
  });

  test("a delay still running after the dispatches is delay_not_elapsed with the seconds left", async () => {
    // Delay announced 29s ago of 30s: the first pass waits ~1s, but the budget
    // is shorter, so one attempt goes out at most and the delay is still the cause.
    const stub = startStub({
      onConnect: () => deadWorld(1, [corpseReclaimDelay(30_000, 91, Date.now() - 29_700)]),
    });
    const client = await inWorld(stub);
    const result = await client.reclaimCorpse(undefined, { timeout: 200, attemptTimeout: 50 });
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("delay_not_elapsed");
    expect(result.secondsLeft).toBe(1);
    client.close();
    await stub.stop();
  });

  test("a corpse still unreleased is named, and nothing is sent", async () => {
    const stub = startStub({ onConnect: () => deadWorld(0) });
    const client = await inWorld(stub);
    const result = await client.reclaimCorpse();
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("not_released");
    expect(result.hint).toContain("repop()");
    expect(result.attempts).toBe(0);
    expect(stub.actions.filter((a) => a.action === "reclaim_corpse")).toHaveLength(0);
    client.close();
    await stub.stop();
  });

  test("a living character is told there is nothing to reclaim", async () => {
    const stub = startStub({ onConnect: () => deadWorld(40) });
    const client = await inWorld(stub);
    const result = await client.reclaimCorpse();
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("not_dead");
    expect(stub.actions.filter((a) => a.action === "reclaim_corpse")).toHaveLength(0);
    client.close();
    await stub.stop();
  });

  test("a delay longer than the budget sends nothing and says how much is left", async () => {
    const stub = startStub({
      onConnect: () => deadWorld(1, [corpseReclaimDelay(30_000, 91, Date.now())]),
    });
    const client = await inWorld(stub);
    const result = await client.reclaimCorpse(undefined, { timeout: 300, attemptTimeout: 100 });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("delay_not_elapsed");
    expect(result.attempts).toBe(0);
    expect(result.hint).toContain("still to run");
    expect(stub.actions.filter((a) => a.action === "reclaim_corpse")).toHaveLength(0);
    client.close();
    await stub.stop();
  });

  test("a delay announced before the event buffer turned over still holds, and past the budget is answered at once", async () => {
    // The delay was announced 10s ago and has 110s to run; 520 later events
    // have pushed it out of the 500-event buffer, so only the state cache
    // still knows it. Nothing is sent, and the default 25s budget is not spent.
    const filler = Array.from({ length: 520 }, (_, i) => ({
      seq: 92 + i,
      opcode: "SMSG_NOTIFICATION",
      opcodeId: 0x1cb,
      ts: Date.now(),
      data: { text: `filler ${i}` },
    }));
    const stub = startStub({
      onConnect: () => deadWorld(1, [corpseReclaimDelay(120_000, 91, Date.now() - 10_000)]),
    });
    const client = await inWorld(stub);
    for (const f of filler) stub.push(JSON.stringify(f));
    await client.events.waitFor((e) => e.seq === 92 + 519, { timeout: 2000 });
    expect(client.events.recent().some((e) => e.opcode === "SMSG_CORPSE_RECLAIM_DELAY")).toBe(false);
    const started = Date.now();
    const result = await client.reclaimCorpse();
    expect(Date.now() - started).toBeLessThan(1000);
    if (result.ok) throw new Error("unreachable");
    expect(result).toMatchObject({ status: "not_reclaimed", reason: "delay_not_elapsed", attempts: 0, delayMs: 120_000 });
    expect(result.secondsLeft).toBeGreaterThanOrEqual(109);
    expect(result.secondsLeft).toBeLessThanOrEqual(110);
    expect(result.hint).toContain("nothing was sent");
    expect(stub.actions.filter((a) => a.action === "reclaim_corpse")).toHaveLength(0);
    client.close();
    await stub.stop();
  });

  test("unobserved health with the dispatch out is unconfirmed, not a guess", async () => {
    const stub = startStub({ onConnect: () => frames([...loginSequence]) });
    const client = await inWorld(stub);
    const result = await client.reclaimCorpse(undefined, { timeout: 400, attemptTimeout: 120 });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.status).toBe("unconfirmed");
    expect(result.reason).toBe("no_observation");
    expect(result.hint).toContain("state.self.health");
    client.close();
    await stub.stop();
  });

  test("reclaimCorpseAsync is still the bare dispatch", async () => {
    const stub = startStub({ onConnect: () => deadWorld(1) });
    const client = await inWorld(stub);
    const ack = await client.reclaimCorpseAsync();
    expect(ack.ok).toBe(true);
    expect(stub.actions.at(-1)?.action).toBe("reclaim_corpse");
    client.close();
    await stub.stop();
  });
});

/**
 * `moveTo` taking the thing at the destination, not only the destination
 * (earned surface). The trajectory: the 2026-08-23 navigation fan-out,
 * where 4 of 7 runs threw a raw `TypeError` reading `.x` off a unit lookup that
 * had returned nothing — the model never learned it was the lookup that failed.
 */
describe("client: moveTo target resolution", () => {
  const movePos = (stub: StubServer): { x: number; y: number; z: number } => {
    const move = stub.actions.filter((a) => a.action === "move_to").at(-1) as unknown as {
      x: number;
      y: number;
      z: number;
    };
    return { x: move.x, y: move.y, z: move.z };
  };

  test("a unit and its guid both resolve to the position the state cache holds", async () => {
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    const unit = client.state.units({ entry: CREATURE_ENTRY })[0]!;

    const byUnit = client.moveTo(unit, { timeout: 2000 });
    await untilAction(stub, "move_to");
    expect(movePos(stub)).toEqual({ x: -1200, y: 980, z: 42 });
    // A unit target carries its guid as the module's planning hint (ground-z
    // resolution, PROTOCOL.md move_to); a point (below, in the next test)
    // sends none.
    expect(stub.actions.filter((a) => a.action === "move_to").at(-1)?.guid).toBe(CREATURE_GUID);
    stub.push(JSON.stringify(moveResult("arrived", 1, 30)));
    expect((await byUnit).ok).toBe(true);

    // The guid form reads the cache at call time, so a unit that has moved
    // since is walked to where it is now, not where the caller last saw it.
    stub.push(JSON.stringify(creatureMove));
    await Bun.sleep(20);
    const byGuid = client.moveTo(CREATURE_GUID, { timeout: 2000 });
    await untilAction(stub, "move_to", 1);
    expect(movePos(stub)).toEqual({ x: -1210, y: 985, z: 42 });
    stub.push(JSON.stringify(moveResult("arrived", 2, 31)));
    expect((await byGuid).ok).toBe(true);

    client.close();
    await stub.stop();
  });

  test("a unit on a spline resolves to where it is along it, not to the spline's end", async () => {
    // A mob chasing us has us as its destination: walking there is no walk.
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    const self = client.state.self.position!.value;
    const start = { x: -1200, y: 980, z: 42 };
    stub.push(JSON.stringify(chaseFrom(start, self, 60)));
    await Bun.sleep(20);
    const walk = client.moveTo(CREATURE_GUID, { timeout: 2000 });
    await untilAction(stub, "move_to");
    const to = movePos(stub);
    expect(Math.hypot(to.x - start.x, to.y - start.y)).toBeLessThan(0.5);
    expect(Math.hypot(to.x - self.x, to.y - self.y)).toBeGreaterThan(30);
    stub.push(JSON.stringify(moveResult("arrived", 1, 61)));
    expect((await walk).ok).toBe(true);
    client.close();
    await stub.stop();
  });

  test("a guid nothing in view answers to is a typed verdict, never a TypeError", async () => {
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);

    const result = await client.moveTo("123456789");
    expect(result.ok).toBe(false);
    expect(result.status).toBe("unknown_target");
    expect(result.position).toBeUndefined();
    expect(result.hint).toContain("not in view");
    expect(result.hint).toContain("state.closest(...)");
    // Nothing was dispatched: there was nowhere to walk.
    expect(stub.actions.filter((a) => a.action === "move_to")).toHaveLength(0);

    // moveToAsync answers the same refusal the same way, with nothing sent.
    expect(await client.moveToAsync("123456789")).toEqual({ ok: false, status: "unknown_target", hint: result.hint as string });
    expect(stub.actions.filter((a) => a.action === "move_to")).toHaveLength(0);
    // A point is untouched by any of this.
    const walk = client.moveTo({ x: 1, y: 2, z: 3 }, { timeout: 2000 });
    await untilAction(stub, "move_to");
    expect(stub.actions.filter((a) => a.action === "move_to").at(-1)?.guid).toBeUndefined();
    stub.push(JSON.stringify(moveResult("arrived", 1, 30)));
    expect((await walk).status).toBe("arrived");

    client.close();
    await stub.stop();
  });

  test("a unit that left view walks to the coordinates it carried, and says so", async () => {
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    const unit = client.state.units({ entry: CREATURE_ENTRY })[0]!;
    stub.push(JSON.stringify(creatureOutOfRange));
    await Bun.sleep(20);
    expect(client.state.nearby.has(CREATURE_GUID)).toBe(false);

    const walk = client.moveTo(unit, { timeout: 2000 });
    await untilAction(stub, "move_to");
    expect(movePos(stub)).toEqual({ x: -1200, y: 980, z: 42 });
    stub.push(JSON.stringify(moveResult("arrived", 1, 30)));
    const result = await walk;
    expect(result.ok).toBe(true);
    // Silent wrong behaviour is the one forbidden outcome.
    expect(result.hint).toContain("not in view any more");

    client.close();
    await stub.stop();
  });

  test("the abandon error names the distance covered, the distance left, and moveToAsync", async () => {
    // The 2026-08-23 fan-out: 6 of 7 runs hit the 30s snippet abandon with a
    // moveTo in flight, and one re-issued the identical blocking call 5 times.
    const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate]) });
    let current: AbortSignal | undefined;
    const client = await connect({
      baseUrl: stub.baseUrl,
      token: "t",
      events: { reconnect: false },
      signal: () => current,
    });
    await client.createSession({ character: "Fenwick" });
    await client.events.waitForOpcode("SMSG_LOGIN_VERIFY_WORLD", { timeout: 2000 });

    const ac = new AbortController();
    current = ac.signal;
    const walk = client.moveTo({ x: -1000, y: 987.25, z: 42.125 }, { timeout: 5000 });
    await untilAction(stub, "move_to");
    // It got a third of the way before the snippet ran out of time.
    stub.push(JSON.stringify(moveProgress));
    await Bun.sleep(20);
    ac.abort(new Error("snippet abandoned by the harness (timeout)"));

    const err = (await walk.catch((e: unknown) => e)) as Error & { moveAbandon?: string };
    expect(err).toBeInstanceOf(EventAbortedError);
    expect(err.message).toContain("~15y covered");
    expect(err.message).toContain("~220y still to go");
    expect(err.message).toContain("sdk.moveToAsync(target)");
    expect(err.moveAbandon).toContain("still walking when this was abandoned");
    // Its advice is the sentence a host with a program drops (mcp `SDK_MOVE_ABANDON_ADVICE`):
    // a change here is a change there.
    expect(err.moveAbandon).toEndWith(
      " A move that long does not fit one snippet — issue it with sdk.moveToAsync(target), or from a background routine, and poll " +
        "state.self.position (or watch the WB_MOVE_RESULT event) instead of awaiting it inline.",
    );

    client.close();
    await stub.stop();
  });

  test("a walk longer than the caller's remaining budget says so in the hint, and still walks", async () => {
    const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate]) });
    const client = await connect({
      baseUrl: stub.baseUrl,
      token: "t",
      events: { reconnect: false },
      // The runner passes the instant the snippet will be abandoned.
      deadline: () => Date.now() + 5_000,
    });
    await client.createSession({ character: "Fenwick" });
    await client.events.waitForOpcode("SMSG_LOGIN_VERIFY_WORLD", { timeout: 2000 });

    const walk = client.moveTo({ x: -1000, y: 987.25, z: 42.125 }, { timeout: 2000 });
    await untilAction(stub, "move_to");
    stub.push(JSON.stringify(moveResult("arrived", 1, 30)));
    const result = await walk;
    // No status change and no cap: the move was issued exactly as asked.
    expect(result.ok).toBe(true);
    expect(result.status).toBe("arrived");
    expect(result.hint).toContain("~235y");
    expect(result.hint).toContain("7yd/s");
    expect(result.hint).toContain("sdk.moveToAsync(target)");

    // A deadline already past is an unknown budget, not a budget of zero: a
    // background routine inherits the launching snippet's deadline and keeps
    // walking legitimately, and telling it to use a background routine would be
    // the remediation contradicting itself.
    const routine = await connect({
      baseUrl: stub.baseUrl,
      token: "t",
      events: { reconnect: false },
      deadline: () => Date.now() - 60_000,
    });
    await routine.createSession({ character: "Fenwick" });
    const leg = routine.moveTo({ x: -1000, y: 987.25, z: 42.125 }, { timeout: 2000 });
    await untilAction(stub, "move_to", 1);
    stub.push(JSON.stringify(moveResult("arrived", 2, 31)));
    // The budget sentence is gone; the caller's own short timeout is still
    // worth saying, and says nothing about budgets.
    const legHint = (await leg).hint ?? "";
    expect(legHint).not.toContain("of its budget left");
    expect(legHint).toContain("often outlasts a timeout that short");
    routine.close();

    // With no deadline known, nothing is said either.
    const quiet = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
    await quiet.createSession({ character: "Fenwick" });
    const plain = quiet.moveTo({ x: -1000, y: 987.25, z: 42.125 }, { timeout: 2000 });
    await untilAction(stub, "move_to", 2);
    stub.push(JSON.stringify(moveResult("arrived", 3, 32)));
    const plainHint = (await plain).hint ?? "";
    expect(plainHint).not.toContain("of its budget left");
    expect(plainHint).toContain("often outlasts a timeout that short");

    quiet.close();
    client.close();
    await stub.stop();
  });
});

describe("client: queryTalentTree and resetTalents", () => {
  const TS = 1_700_000_000_000;
  const tree = (seq: number): string =>
    JSON.stringify({
      seq,
      opcode: "WB_TALENT_TREE",
      opcodeId: 0xff08,
      ts: TS + seq,
      data: {
        class: 1,
        unspentPoints: 1,
        tabs: [{ tabId: 161, name: "Arms", page: 0, talents: [{ talentId: 124, name: "Improved Heroic Strike", row: 0, col: 0, maxRank: 3, ranks: [12282, 12663, 12664] }] }],
      },
    });
  const menu = (seq: number, withUnlearn = true): string =>
    JSON.stringify({
      seq,
      opcode: "SMSG_GOSSIP_MESSAGE",
      opcodeId: 0x17d,
      ts: TS + seq,
      data: {
        guid: CREATURE_GUID,
        menuId: 4675,
        textId: 100,
        options: withUnlearn
          ? [{ optionId: 0, icon: 3, text: "I seek training." }, { optionId: 1, icon: 3, text: "I wish to unlearn my talents." }]
          : [{ optionId: 0, icon: 3, text: "I seek training." }],
        quests: [],
      },
    });
  const confirm = (seq: number, cost: number, nothing = false): string =>
    JSON.stringify({
      seq,
      opcode: "MSG_TALENT_WIPE_CONFIRM",
      opcodeId: 0x2aa,
      ts: TS + seq,
      data: { guid: nothing ? "0" : CREATURE_GUID, cost, nothingToReset: nothing },
    });
  const talents = (seq: number, rows: { talentId: number; rank: number }[], unspent: number): string =>
    JSON.stringify({
      seq,
      opcode: "SMSG_TALENTS_INFO",
      opcodeId: 0x4c0,
      ts: TS + seq,
      data: { pet: false, unspentPoints: unspent, specCount: 1, activeSpec: 0, specs: [{ talents: rows }] },
    });

  test("queryTalentTree sends talent_tree and returns the folded tree with learned ranks", async () => {
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    stub.push(talents(500, [{ talentId: 124, rank: 0 }], 1));
    await client.events.waitForOpcode("SMSG_TALENTS_INFO", { timeout: 2000 });
    const pending = client.queryTalentTree({ timeout: 2000 });
    const at = await untilAction(stub, "talent_tree");
    expect(stub.actions[at]).toMatchObject({ action: "talent_tree" });
    stub.push(tree(501));
    const t = await pending;
    expect(t.tabs[0]!.name).toBe("Arms");
    expect(t.tabs[0]!.talents[0]).toMatchObject({ talentId: 124, pointsSpent: 1, maxRank: 3 });
    expect(client.state.talentTree()?.seq).toBe(501);
    client.close();
    await stub.stop();
  });

  test("resetTalents: hello, the unlearn option, the confirm echoed raw, the talents packet", async () => {
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    const pending = client.resetTalents(CREATURE_GUID, { timeout: 2000 });
    await untilAction(stub, "gossip_hello");
    stub.push(menu(510));
    const sel = await untilAction(stub, "gossip_select");
    expect(stub.actions[sel]).toMatchObject({ action: "gossip_select", guid: CREATURE_GUID, menuId: 4675, optionId: 1 });
    stub.push(confirm(511, 10000));
    const rawAt = await untilAction(stub, "raw");
    const guidHex = BigInt(CREATURE_GUID).toString(16).padStart(16, "0").match(/../g)!.reverse().join("");
    expect(stub.actions[rawAt]).toMatchObject({ action: "raw", opcode: "MSG_TALENT_WIPE_CONFIRM", payload: guidHex });
    stub.push(talents(512, [], 3));
    const result = await pending;
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.cost).toBe(10000);
    expect(result.talents.unspentPoints).toBe(3);
    expect(result.talents.talents).toEqual([]);
    client.close();
    await stub.stop();
  });

  test("resetTalents: the guid-0 confirm is a refusal value; a menu without the option throws", async () => {
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    const pending = client.resetTalents(CREATURE_GUID, { timeout: 2000 });
    await untilAction(stub, "gossip_hello");
    stub.push(menu(520));
    await untilAction(stub, "gossip_select");
    stub.push(confirm(521, 0, true));
    const result = await pending;
    expect(result).toMatchObject({ ok: false, status: "refused", cost: 0 });
    expect(stub.actions.some((a) => a.action === "raw")).toBe(false);
    expect(client.drainActionHints()[0]).toMatchObject({ action: "resetTalents", status: "refused" });

    const noOption = client.resetTalents(CREATURE_GUID, { timeout: 2000 });
    await untilAction(stub, "gossip_hello", 1);
    stub.push(menu(530, false));
    const noOptionResult = await noOption;
    expect(noOptionResult).toMatchObject({ ok: false, status: "no_option" });
    expect(client.drainActionHints()[0]).toMatchObject({ action: "resetTalents", status: "no_option" });
    client.close();
    await stub.stop();
  });
});

describe("client: pet, group, mail and bank helpers", () => {
  const TS = 1_700_000_000_000;
  const PET_GUID = "17365880163140632999";
  const frame = (seq: number, opcode: string, data: unknown): string => JSON.stringify({ seq, opcode, opcodeId: 0x100, ts: TS + seq, data });
  const guidHex = (g: string) => BigInt(g).toString(16).padStart(16, "0").match(/../g)!.reverse().join("");
  const u32Hex = (n: number) => (n >>> 0).toString(16).padStart(8, "0").match(/../g)!.reverse().join("");
  const petBar = (seq: number) =>
    frame(seq, "SMSG_PET_SPELLS", {
      guid: PET_GUID,
      removed: false,
      family: 0,
      durationMs: 0,
      reactState: 1,
      commandState: 1,
      flags: 0,
      actionBar: [],
      spells: [{ spellId: 3110, active: 0xc1, autocast: true, rank: 1, name: "Firebolt" }],
      cooldowns: [],
    });

  test("petAttack / petFollow / petCast build the CMSG_PET_ACTION button the pet frame sends; no pet throws", async () => {
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    expect(await client.petFollow()).toMatchObject({ ok: false, status: "no_pet" });
    expect(client.drainActionHints()[0]?.hint).toContain("summon one first");
    stub.push(petBar(500));
    await client.events.waitForOpcode("SMSG_PET_SPELLS", { timeout: 2000 });
    await client.petAttack(CREATURE_GUID);
    let at = await untilAction(stub, "raw");
    expect(stub.actions[at]).toMatchObject({ action: "raw", opcode: "CMSG_PET_ACTION", payload: guidHex(PET_GUID) + u32Hex(2 | (0x07 << 24)) + guidHex(CREATURE_GUID) });
    await client.petFollow();
    at = await untilAction(stub, "raw", at + 1);
    expect(stub.actions[at]).toMatchObject({ payload: guidHex(PET_GUID) + u32Hex(1 | (0x07 << 24)) + guidHex("0") });
    // No packet answers a react or follow/stay button (seen live); the ack folds the bar.
    expect(client.state.pet()?.command).toBe("follow");
    await client.petStay();
    at = await untilAction(stub, "raw", at + 1);
    expect(client.state.pet()?.command).toBe("stay");
    await client.petReact("aggressive");
    at = await untilAction(stub, "raw", at + 1);
    expect(stub.actions[at]).toMatchObject({ payload: guidHex(PET_GUID) + u32Hex(2 | (0x06 << 24)) + guidHex("0") });
    expect(client.state.pet()?.reaction).toBe("aggressive");
    await client.petCast("fire", CREATURE_GUID);
    at = await untilAction(stub, "raw", at + 1);
    expect(stub.actions[at]).toMatchObject({ payload: guidHex(PET_GUID) + u32Hex(3110 | (0x81 << 24)) + guidHex(CREATURE_GUID) });
    expect(await client.petCast("Growl")).toMatchObject({ ok: false, status: "unknown_spell" });
    await client.petDismiss();
    at = await untilAction(stub, "raw", at + 1);
    expect(stub.actions[at]).toMatchObject({ payload: guidHex(PET_GUID) + u32Hex(3 | (0x07 << 24)) + guidHex("0") });
    client.close();
    await stub.stop();
  });

  test("inviteToGroup reads the party result; acceptGroupInvite and leaveGroup wait for the list", async () => {
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    const invite = client.inviteToGroup("Quilby", { timeout: 2000 });
    let at = await untilAction(stub, "raw");
    expect(stub.actions[at]).toMatchObject({ opcode: "CMSG_GROUP_INVITE", payload: "5175696c62790000000000" });
    stub.push(frame(510, "SMSG_PARTY_COMMAND_RESULT", { operation: 0, name: "Quilby", result: 5, value: 0 }));
    expect(await invite).toMatchObject({ ok: false, status: "refused", result: 5 });
    expect(client.drainActionHints()[0]?.hint).toContain("already in a group");

    const raws = stub.actions.length;
    expect(await client.acceptGroupInvite({ timeout: 2000 })).toEqual({
      ok: false,
      status: "no_offer",
      inGroup: false,
      hint:
        "no group invitation is pending (state.group()?.pendingInvite is undefined): nobody has invited you, " +
        "or the invite already expired; nothing was sent",
    });
    expect(stub.actions.length).toBe(raws);
    stub.push(frame(511, "SMSG_GROUP_INVITE", { canAccept: true, inviterName: "Ordrick" }));
    await client.events.waitForOpcode("SMSG_GROUP_INVITE", { timeout: 2000 });
    const accept = client.acceptGroupInvite({ timeout: 2000 });
    at = await untilAction(stub, "raw", at + 1);
    expect(stub.actions[at]).toMatchObject({ opcode: "CMSG_GROUP_ACCEPT", payload: "00000000" });
    stub.push(
      frame(512, "SMSG_GROUP_LIST", {
        groupType: 0, left: false, raid: false, subGroup: 0, memberFlags: 0, roles: 0, groupGuid: "1", counter: 1,
        members: [{ name: "Ordrick", guid: "9", online: true, subGroup: 0, flags: 0, roles: 0 }], leaderGuid: "9", lootMethod: 0,
      }),
    );
    expect(await accept).toMatchObject({ inGroup: true });
    // In the party already (a party formed before the run): told so, nothing sent.
    const sent = stub.actions.length;
    expect(await client.acceptGroupInvite({ timeout: 2000 })).toEqual({
      ok: false,
      status: "no_offer",
      inGroup: true,
      hint: "no group invitation is pending, and you are already in a group (state.group().inGroup): there is nothing to accept; nothing was sent",
    });
    expect(stub.actions.length).toBe(sent);
    const leave = client.leaveGroup({ timeout: 2000 });
    at = await untilAction(stub, "raw", at + 1);
    expect(stub.actions[at]).toMatchObject({ opcode: "CMSG_GROUP_DISBAND", payload: "" });
    stub.push(frame(513, "SMSG_GROUP_LIST", { groupType: 0x10, left: true, raid: false, subGroup: 0, memberFlags: 0, roles: 0, groupGuid: "1", counter: 2, members: [], leaderGuid: "0" }));
    expect((await leave).inGroup).toBe(false);
    client.close();
    await stub.stop();
  });

  test("openMailbox, sendMail, mailList and takeMailMoney: the frame first, then the bodies and verdicts", async () => {
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    expect(() => client.mailList()).toThrow(/no mailbox frame/);
    expect(await client.deleteMail(1)).toMatchObject({ ok: false, status: "no_mailbox" });
    const open = client.openMailbox(CREATURE_GUID, { timeout: 2000 });
    await untilAction(stub, "interact");
    let at = await untilAction(stub, "raw");
    // No SMSG_SHOW_MAILBOX: the core sends none for a game-object mailbox; the first list answering is the frame.
    expect(stub.actions[at]).toMatchObject({ opcode: "CMSG_GET_MAIL_LIST", payload: guidHex(CREATURE_GUID) });
    stub.push(frame(520, "SMSG_MAIL_LIST_RESULT", { total: 0, count: 0, mails: [] }));
    expect((await open).guid).toBe(CREATURE_GUID);

    const send = client.sendMail("Quilby", "hi", "text", { money: 100, timeout: 2000 });
    at = await untilAction(stub, "raw", at + 1);
    expect(stub.actions[at]).toMatchObject({
      opcode: "CMSG_SEND_MAIL",
      payload: guidHex(CREATURE_GUID) + "5175696c627900" + "686900" + "7465787400" + u32Hex(41) + u32Hex(0) + "00" + u32Hex(100) + u32Hex(0) + "0000000000000000" + "00",
    });
    stub.push(frame(521, "SMSG_SEND_MAIL_RESULT", { mailId: 0, action: 0, result: 0 }));
    expect(await send).toMatchObject({ ok: true, status: "sent" });

    const list = client.mailList({ timeout: 2000 });
    at = await untilAction(stub, "raw", at + 1);
    expect(stub.actions[at]).toMatchObject({ opcode: "CMSG_GET_MAIL_LIST", payload: guidHex(CREATURE_GUID) });
    stub.push(
      frame(522, "SMSG_MAIL_LIST_RESULT", {
        total: 1, count: 1,
        mails: [{ mailId: 7, type: 0, senderGuid: "9", cod: 0, stationery: 41, money: 100, flags: 0, read: false, daysLeft: 29, templateId: 0, subject: "hi", body: "text", items: [] }],
      }),
    );
    // The sender is a guid the module has never named: the list asks CMSG_NAME_QUERY and joins the answer.
    at = await untilAction(stub, "raw", at + 1);
    expect(stub.actions[at]).toMatchObject({ opcode: "CMSG_NAME_QUERY", payload: guidHex("9") });
    stub.push(frame(523, "SMSG_NAME_QUERY_RESPONSE", { guid: 9, found: true, name: "Ordrick" }));
    expect((await list).mails[0]).toMatchObject({ mailId: 7, money: 100, senderName: "Ordrick" });

    const take = client.takeMailMoney(7, { timeout: 2000 });
    at = await untilAction(stub, "raw", at + 1);
    expect(stub.actions[at]).toMatchObject({ opcode: "CMSG_MAIL_TAKE_MONEY", payload: guidHex(CREATURE_GUID) + u32Hex(7) });
    stub.push(frame(524, "SMSG_SEND_MAIL_RESULT", { mailId: 7, action: 1, result: 6 }));
    expect(await take).toMatchObject({ ok: false, status: "refused", result: 6 });
    client.close();
    await stub.stop();
  });

  test("openBank, bankDeposit (lands in a bank slot) and bankWithdraw (refused by the server)", async () => {
    const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate, creatureCreate, creatureQuery, walkedUp(), inventorySlot, itemCreate, itemQuery]) });
    const client = await inWorld(stub);
    await client.events.waitForOpcode("SMSG_ITEM_QUERY_SINGLE_RESPONSE", { timeout: 2000 });
    const open = client.openBank(CREATURE_GUID, { timeout: 2000 });
    let at = await untilAction(stub, "raw");
    expect(stub.actions[at]).toMatchObject({ opcode: "CMSG_BANKER_ACTIVATE", payload: guidHex(CREATURE_GUID) });
    stub.push(frame(530, "SMSG_SHOW_BANK", { guid: CREATURE_GUID }));
    expect((await open).guid).toBe(CREATURE_GUID);

    expect(await client.bankDeposit(255, 30)).toMatchObject({ ok: false, status: "no_item" });
    const deposit = client.bankDeposit(255, BACKPACK_SLOT, { timeout: 2000 });
    at = await untilAction(stub, "raw", at + 1);
    expect(stub.actions[at]).toMatchObject({ opcode: "CMSG_AUTOBANK_ITEM", payload: "ff" + BACKPACK_SLOT.toString(16) });
    stub.push(
      frame(531, "SMSG_UPDATE_OBJECT", {
        blocks: 1,
        objects: [{ update: "values", guid: SELF_GUID, fields: { [`invSlot${BACKPACK_SLOT}Lo`]: 0, [`invSlot${BACKPACK_SLOT}Hi`]: 0, invSlot39Lo: ITEM_GUID_LO, invSlot39Hi: ITEM_GUID_HI } }],
      }),
    );
    expect(await deposit).toMatchObject({ ok: true, status: "moved", bag: 255, slot: 39, guid: ITEM_GUID });

    const withdraw = client.bankWithdraw(255, 39, { timeout: 2000 });
    at = await untilAction(stub, "raw", at + 1);
    expect(stub.actions[at]).toMatchObject({ opcode: "CMSG_AUTOSTORE_BANK_ITEM", payload: "ff27" });
    stub.push(frame(532, "SMSG_INVENTORY_CHANGE_FAILURE", { result: 4 }));
    expect(await withdraw).toMatchObject({ ok: false, status: "refused", result: 4 });
    client.close();
    await stub.stop();
  });

  test("another item's refusal does not settle a bank move", async () => {
    const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate, creatureCreate, creatureQuery, walkedUp(), inventorySlot, itemCreate, itemQuery]) });
    const client = await inWorld(stub);
    await client.events.waitForOpcode("SMSG_ITEM_QUERY_SINGLE_RESPONSE", { timeout: 2000 });
    const open = client.openBank(CREATURE_GUID, { timeout: 2000 });
    let at = await untilAction(stub, "raw");
    stub.push(frame(540, "SMSG_SHOW_BANK", { guid: CREATURE_GUID }));
    await open;

    const deposit = client.bankDeposit(255, BACKPACK_SLOT, { timeout: 2000 });
    at = await untilAction(stub, "raw", at + 1);
    expect(stub.actions[at]).toMatchObject({ opcode: "CMSG_AUTOBANK_ITEM" });
    // A background loot's bag-full names a different item guid: not our answer,
    // so the wait falls through to where the item actually landed.
    stub.push(frame(541, "SMSG_INVENTORY_CHANGE_FAILURE", { result: 50, itemGuid: "12345" }));
    stub.push(
      frame(542, "SMSG_UPDATE_OBJECT", {
        blocks: 1,
        objects: [{ update: "values", guid: SELF_GUID, fields: { [`invSlot${BACKPACK_SLOT}Lo`]: 0, [`invSlot${BACKPACK_SLOT}Hi`]: 0, invSlot39Lo: ITEM_GUID_LO, invSlot39Hi: ITEM_GUID_HI } }],
      }),
    );
    expect(await deposit).toMatchObject({ ok: true, status: "moved", bag: 255, slot: 39, guid: ITEM_GUID });
    client.close();
    await stub.stop();
  });
});

describe("client: the softened inputs and the harness hints they refuse with (2026-08-29)", () => {
  const TS = 1_700_000_000_000;
  const PET_GUID = "17365880163140632999";
  const frame = (seq: number, opcode: string, data: unknown): string => JSON.stringify({ seq, opcode, opcodeId: 0x100, ts: TS + seq, data });
  const guidHex = (g: string) => BigInt(g).toString(16).padStart(16, "0").match(/../g)!.reverse().join("");
  const u32Hex = (n: number) => (n >>> 0).toString(16).padStart(8, "0").match(/../g)!.reverse().join("");
  const carried = () => frames([...loginSequence, selfCreate, creatureCreate, creatureQuery, walkedUp(), inventorySlot, itemCreate, itemQuery]);

  test("a helper target may be the name of something in view; two matches refuse and list them", async () => {
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    // Exact name, case-insensitive and whitespace-tolerant.
    await client.interact("  thistlebore ");
    expect(stub.actions.at(-1)).toMatchObject({ action: "interact", guid: CREATURE_GUID });

    // A second unit with a name the query matches makes it two readings.
    stub.push(
      frame(601, "SMSG_UPDATE_OBJECT", {
        blocks: 1,
        objects: [
          {
            update: "create", guid: "17365880163140632777", objectType: "unit", moveFlags: 0, runSpeed: 7.5,
            pos: { x: -1201.0, y: 981.0, z: 42.0, o: 1.5 },
            fields: { entry: 777, health: 10, maxHealth: 10, level: 2, faction: 7, unitFlags: 0, displayId: 1, powerType: 0, power1: 1, maxPower1: 1, race: 0, class: 0, gender: 0 },
          },
        ],
      }),
    );
    stub.push(frame(602, "SMSG_CREATURE_QUERY_RESPONSE", { entry: 777, found: true, name: "Thistlebore Whelp" }));
    await client.events.waitFor((e) => e.seq === 602, { timeout: 2000 });
    await expect(client.killTarget(" thistle ")).rejects.toThrow(/matches 2 things in view/);
    await expect(client.killTarget("nothing here")).rejects.toThrow(/neither a decimal guid nor the name of anything in view/);
    client.close();
    await stub.stop();
  });

  test("moveTo takes a name and answers an unresolvable one as a value with a hint", async () => {
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    const walk = client.moveTo("Thistlebore", { timeout: 2000 });
    await untilAction(stub, "move_to");
    stub.push(JSON.stringify(moveResult("arrived", 1, 700)));
    expect((await walk).ok).toBe(true);
    const miss = await client.moveTo("Ragnaros");
    expect(miss).toMatchObject({ ok: false, status: "unknown_target" });
    expect(client.drainActionHints()[0]).toMatchObject({ action: "moveTo", status: "unknown_target" });
    client.close();
    await stub.stop();
  });

  test("an item-taking call takes the item's name; a name that names nothing is a no_item value with a hint", async () => {
    const stub = startStub({ onConnect: () => carried() });
    const client = await inWorld(stub);
    await client.events.waitForOpcode("SMSG_ITEM_QUERY_SINGLE_RESPONSE", { timeout: 2000 });
    // The name form leaves argument 2 free, so the options object may sit there.
    const equip = client.equipItem("gritstone", { timeout: 500 });
    const at = await untilAction(stub, "equip_item");
    expect(stub.actions[at]).toMatchObject({ action: "equip_item", bag: 255, slot: BACKPACK_SLOT });
    await equip;
    client.drainActionHints();

    // …and a trailing count keeps its meaning rather than being read as a slot.
    await client.destroyItem("Gritstone Charm", 5);
    expect(stub.actions.at(-1)).toMatchObject({ action: "destroy_item", bag: 255, slot: BACKPACK_SLOT, count: 5 });
    await client.useItem("Gritstone Charm", CREATURE_GUID);
    expect(stub.actions.at(-1)).toMatchObject({ action: "use_item", bag: 255, slot: BACKPACK_SLOT, targetGuid: CREATURE_GUID });

    const missing = await client.equipItem("Thunderfury");
    expect(missing).toMatchObject({ ok: false, status: "no_item" });
    if (!missing.ok && missing.status === "no_item") expect(missing.hint).toContain("Gritstone Charm");
    expect(client.drainActionHints()[0]).toMatchObject({ action: "equipItem", status: "no_item" });
    expect(() => client.useItem("Thunderfury")).toThrow(/nothing in state\.bag\(\) is named/);
    // A numeric bag still needs its slot, and says so instead of guessing one.
    expect(await client.equipItem(255)).toMatchObject({ ok: false, status: "no_item" });
    client.close();
    await stub.stop();
  });

  test("several stacks of one item are one referent to useItem and equipItem; different items, and destroyItem, still refuse (2026-12-02)", async () => {
    // A second charm stack in the worn bag (bag 19 slot 2), and a different
    // item at backpack slot 24 whose name also contains "Gritstone".
    const OTHER_ENTRY = 55509;
    const OTHER_LO = 4329;
    const OTHER_GUID = ((BigInt(ITEM_GUID_HI) << 32n) | BigInt(OTHER_LO)).toString();
    const reseq = (f: unknown, seq: number) => ({ ...(f as object), seq });
    const twoStacks = [...loginSequence, selfCreate, inventorySlot, itemCreate, itemQuery, reseq(wornBagSlot, 40), reseq(wornBagCreate, 41), reseq(wornBagQuery, 42)];
    const other = [
      frame(43, "SMSG_UPDATE_OBJECT", { blocks: 1, objects: [{ update: "values", guid: SELF_GUID, fields: { invSlot24Lo: OTHER_LO, invSlot24Hi: ITEM_GUID_HI } }] }),
      frame(44, "SMSG_UPDATE_OBJECT", { blocks: 1, objects: [{ update: "create", guid: OTHER_GUID, objectType: "item", fields: { entry: OTHER_ENTRY, stackCount: 1 } }] }),
      frame(45, "SMSG_ITEM_QUERY_SINGLE_RESPONSE", { itemId: OTHER_ENTRY, found: true, name: "Gritstone Idol", quality: 1 }),
    ];
    const stub = startStub({ onConnect: () => frames([...twoStacks, ...other.map((f) => JSON.parse(f) as object)]) });
    const client = await inWorld(stub);
    await client.events.waitFor((e) => e.seq === 45, { timeout: 2000 });
    const charms = client.state.bag().items.filter((i) => i.name === "Gritstone Charm");
    expect(charms.map((i) => [i.bag, i.slot])).toEqual([[255, BACKPACK_SLOT], [BAG_SLOT, 2]]);

    // Identical stacks: the first in state.bag() order acts, backpack first.
    await client.useItem("Gritstone Charm", CREATURE_GUID);
    expect(stub.actions.at(-1)).toMatchObject({ action: "use_item", bag: 255, slot: BACKPACK_SLOT, targetGuid: CREATURE_GUID });
    const equip = client.equipItem("gritstone charm", { timeout: 500 });
    const at = await untilAction(stub, "equip_item");
    expect(stub.actions[at]).toMatchObject({ action: "equip_item", bag: 255, slot: BACKPACK_SLOT });
    await equip;
    client.drainActionHints();
    // A fuzzy match that lands on identical stacks still says what it matched.
    const fuzzy = await client.useItem("Gritstone Charn");
    expect(stub.actions.at(-1)).toMatchObject({ action: "use_item", bag: 255, slot: BACKPACK_SLOT });
    expect(fuzzy).toMatchObject({ resolved: { input: "Gritstone Charn", name: "Gritstone Charm" } });

    // Bag and slot stay the specific form.
    await client.useItem(BAG_SLOT, 2);
    expect(stub.actions.at(-1)).toMatchObject({ action: "use_item", bag: BAG_SLOT, slot: 2 });

    // Two different items still refuse, and name what matched.
    expect(() => client.useItem("gritstone")).toThrow(/matches 3 items in state\.bag\(\).*"Gritstone Charm" at bag 255 slot 23.*"Gritstone Idol" at bag 255 slot 24/);
    const mixed = await client.equipItem("gritstone");
    expect(mixed).toMatchObject({ ok: false, status: "no_item" });
    if (!mixed.ok && mixed.status === "no_item") expect(mixed.hint).toContain("Gritstone Idol");
    client.drainActionHints();

    // Where the stack is the point, identical stacks still refuse.
    expect(() => client.destroyItem("Gritstone Charm")).toThrow(/matches 2 items/);
    client.close();
    await stub.stop();
  });

  test("pet refusals are values with hints: no_pet, unknown_reaction, ambiguous_spell, passive_spell", async () => {
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    expect(await client.petStay()).toMatchObject({ ok: false, status: "no_pet" });
    expect(await client.petReact("berserk")).toMatchObject({ ok: false, status: "unknown_reaction" });
    const early = client.drainActionHints();
    expect(early.map((h) => `${h.action}:${h.status}`).sort()).toEqual(["petReact:unknown_reaction", "petStay:no_pet"]);

    stub.push(
      frame(610, "SMSG_PET_SPELLS", {
        guid: PET_GUID, removed: false, family: 0, durationMs: 0, reactState: 1, commandState: 1, flags: 0, actionBar: [],
        spells: [
          { spellId: 3110, active: 0xc1, autocast: true, rank: 1, name: "Firebolt" },
          { spellId: 3111, active: 0xc1, autocast: false, rank: 2, name: "Firebolt Rank 2" },
          { spellId: 3112, active: 0x01, autocast: false, rank: 1, name: "Demon Armor" },
        ],
        cooldowns: [],
      }),
    );
    await client.events.waitForOpcode("SMSG_PET_SPELLS", { timeout: 2000 });
    // Case-insensitive react words reach the wire.
    expect(await client.petReact("  Aggressive ")).toMatchObject({ ok: true, status: "sent" });
    expect(stub.actions.at(-1)).toMatchObject({ opcode: "CMSG_PET_ACTION", payload: guidHex(PET_GUID) + u32Hex(2 | (0x06 << 24)) + guidHex("0") });
    const ambiguous = await client.petCast("fire");
    expect(ambiguous).toMatchObject({ ok: false, status: "ambiguous_spell" });
    if (!ambiguous.ok) expect(ambiguous.hint).toContain("3111");
    expect(await client.petCast("Demon Armor")).toMatchObject({ ok: false, status: "passive_spell" });
    // The exact name still resolves past the substring tie.
    expect(await client.petCast("Firebolt")).toMatchObject({ ok: true, status: "sent" });
    expect(client.drainActionHints().map((h) => h.status).sort()).toEqual(["ambiguous_spell", "passive_spell"]);
    client.close();
    await stub.stop();
  });

  test("a bank move with no frame open is refused before anything is sent, and hints are labelled per call", async () => {
    const stub = startStub({ onConnect: () => carried() });
    const client = await inWorld(stub);
    await client.events.waitForOpcode("SMSG_ITEM_QUERY_SINGLE_RESPONSE", { timeout: 2000 });
    const before = stub.actions.length;
    const closed = await client.bankDeposit("Gritstone Charm");
    expect(closed).toMatchObject({ ok: false, status: "no_bank" });
    if (!closed.ok) expect(closed.hint).toContain("openBank");
    expect(stub.actions.length).toBe(before);
    expect(client.drainActionHints()[0]).toMatchObject({ action: "bankDeposit", status: "no_bank" });

    const open = client.openBank(CREATURE_GUID, { timeout: 2000 });
    let at = await untilAction(stub, "raw");
    stub.push(frame(620, "SMSG_SHOW_BANK", { guid: CREATURE_GUID }));
    await open;
    const deposit = client.bankDeposit("gritstone", { timeout: 2000 });
    at = await untilAction(stub, "raw", at + 1);
    expect(stub.actions[at]).toMatchObject({ opcode: "CMSG_AUTOBANK_ITEM", payload: "ff" + BACKPACK_SLOT.toString(16) });
    stub.push(frame(621, "SMSG_INVENTORY_CHANGE_FAILURE", { result: 4 }));
    expect(await deposit).toMatchObject({ ok: false, status: "refused" });
    expect(client.drainActionHints()[0]).toMatchObject({ action: "bankDeposit", status: "refused" });
    client.close();
    await stub.stop();
  });

  test("mail refuses without a frame as a value, attaches items by name, and labels its hints per call", async () => {
    const stub = startStub({ onConnect: () => carried() });
    const client = await inWorld(stub);
    await client.events.waitForOpcode("SMSG_ITEM_QUERY_SINGLE_RESPONSE", { timeout: 2000 });
    expect(await client.sendMail("Quilby", "s", "b")).toMatchObject({ ok: false, status: "no_mailbox" });
    expect(client.drainActionHints()[0]).toMatchObject({ action: "sendMail", status: "no_mailbox" });

    const open = client.openMailbox(CREATURE_GUID, { timeout: 2000 });
    await untilAction(stub, "interact");
    const opened = await untilAction(stub, "raw");
    stub.push(frame(630, "SMSG_MAIL_LIST_RESULT", { total: 0, count: 0, mails: [] }));
    await open;
    const send = client.sendMail("  Quilby ", "s", "b", { items: ["gritstone"], timeout: 2000 });
    const at = await untilAction(stub, "raw", opened + 1);
    expect(stub.actions[at]).toMatchObject({ opcode: "CMSG_SEND_MAIL" });
    // The named attachment resolved to the carried item's guid, indexed 0.
    expect((stub.actions[at] as unknown as { payload: string }).payload).toContain("00" + guidHex(ITEM_GUID));
    stub.push(frame(631, "SMSG_SEND_MAIL_RESULT", { mailId: 0, action: 0, result: 3 }));
    expect(await send).toMatchObject({ ok: false, status: "refused" });
    expect(client.drainActionHints()[0]).toMatchObject({ action: "sendMail", status: "refused" });
    expect(await client.sendMail("Quilby", "s", "b", { items: ["Thunderfury"] })).toMatchObject({ ok: false, status: "no_item" });
    client.close();
    await stub.stop();
  });

  test("learnTalent takes a talent by name once the tree is read, and defaults rank to the next point", async () => {
    const stub = startStub({ onConnect: () => combatWorld() });
    const client = await inWorld(stub);
    // Without the tree a name cannot be resolved, and the refusal says so.
    expect(await client.learnTalent("Improved Heroic Strike")).toMatchObject({ ok: false, status: "no_tree" });
    expect(client.drainActionHints()[0]).toMatchObject({ action: "learnTalent", status: "no_tree" });

    const query = client.queryTalentTree({ timeout: 2000 });
    await untilAction(stub, "talent_tree");
    stub.push(
      frame(640, "WB_TALENT_TREE", {
        class: 1, unspentPoints: 2,
        tabs: [{ tabId: 161, name: "Arms", page: 0, talents: [{ talentId: 124, name: "Improved Heroic Strike", row: 0, col: 0, maxRank: 3, ranks: [12282, 12663, 12664] }] }],
      }),
    );
    await query;
    stub.push(frame(641, "SMSG_TALENTS_INFO", { pet: false, unspentPoints: 2, specCount: 1, activeSpec: 0, specs: [{ talents: [{ talentId: 124, rank: 0 }] }] }));
    await client.events.waitForOpcode("SMSG_TALENTS_INFO", { timeout: 2000 });

    const learn = client.learnTalent("heroic strike", { timeout: 2000 });
    const at = await untilAction(stub, "learn_talent");
    // One point is already in, so the next one is wire rank 1.
    expect(stub.actions[at]).toMatchObject({ action: "learn_talent", talentId: 124, rank: 1 });
    stub.push(frame(642, "SMSG_TALENTS_INFO", { pet: false, unspentPoints: 1, specCount: 1, activeSpec: 0, specs: [{ talents: [{ talentId: 124, rank: 1 }] }] }));
    expect(await learn).toMatchObject({ ok: true, status: "learned", talentId: 124, rank: 1 });
    expect(await client.learnTalent("Bladestorm")).toMatchObject({ ok: false, status: "unknown_talent" });
    client.close();
    await stub.stop();
  });
});

/**
 * METHODOLOGY, "A name in view is a valid referent, with bounded fuzz": the
 * three tiers reach the same unit, a non-exact match says so in the result
 * rather than in a hint, two matches refuse, and nothing guid-shaped is ever
 * fuzzed.
 */
describe("client: a name in view is a referent", () => {
  const namedWorld = () =>
    frames([...loginSequence, selfCreate, creatureCreate, creatureQuery, playerCreate, playerName]);

  test("an exact name acts, and says nothing about resolving — there was nothing to resolve", async () => {
    const stub = startStub({ onConnect: () => namedWorld() });
    const client = await inWorld(stub);
    const ack = await client.interact("  thistlebore ");
    expect(stub.actions[0]?.guid).toBe(CREATURE_GUID);
    expect(ack).not.toHaveProperty("resolved");
    client.close();
    await stub.stop();
  });

  test("a unique substring acts and the result carries what it landed on", async () => {
    const stub = startStub({ onConnect: () => namedWorld() });
    const client = await inWorld(stub);
    const ack = await client.interact("thistle");
    expect(stub.actions[0]?.guid).toBe(CREATURE_GUID);
    expect(ack.resolved).toEqual({ input: "thistle", name: "Thistlebore", guid: CREATURE_GUID });
    client.close();
    await stub.stop();
  });

  test("a unique near-miss acts and the result carries what it landed on", async () => {
    const stub = startStub({ onConnect: () => namedWorld() });
    const client = await inWorld(stub);
    const ack = await client.interact("Thistlebode");
    expect(stub.actions[0]?.guid).toBe(CREATURE_GUID);
    expect(ack.resolved).toEqual({ input: "Thistlebode", name: "Thistlebore", guid: CREATURE_GUID });
    client.close();
    await stub.stop();
  });

  test("a name two things answer to refuses with both, and dispatches nothing", async () => {
    const stub = startStub({ onConnect: () => namedWorld() });
    const client = await inWorld(stub);
    // "b" is in both "Thistlebore" and "Quilby".
    expect(() => client.interact("b")).toThrow(/matches 2 things in view.*does not choose between referents/s);
    expect(stub.actions).toHaveLength(0);
    client.close();
    await stub.stop();
  });

  test("the raw tier takes a name too — setTarget reaches the wire as the guid", async () => {
    const stub = startStub({ onConnect: () => namedWorld() });
    const client = await inWorld(stub);
    const ack = await client.setTarget("thistle");
    expect(stub.actions.at(-1)).toMatchObject({ action: "set_target", guid: CREATURE_GUID });
    expect(ack.resolved).toEqual({ input: "thistle", name: "Thistlebore", guid: CREATURE_GUID });
    client.close();
    await stub.stop();
  });

  test("sellItem's itemGuid stays strict — an item guid is not a unit in view", async () => {
    const stub = startStub({ onConnect: () => namedWorld() });
    const client = await inWorld(stub);
    // The vendor resolves by name; the item does not: a name there is never
    // rewritten into the guid of a unit standing nearby, and never sent. It
    // used to reach the module and come back as `invalid_guid`, worded for a
    // unit ("pass unit.guid"); now the call says what the argument is.
    expect(() => client.sellItem("thistle", "thistle", undefined, { timeout: 20 })).toThrow(
      'sellItem(vendor, itemGuid): "thistle" is not an item guid. sellItem takes the item\'s own guid, ' +
        "the .guid of its row in state.bag().items; no row there is named that",
    );
    expect(stub.actions.some((a) => a.action === "sell_item")).toBe(false);
    expect(() => client.sellItem("thistle", undefined as never)).toThrow(/sellItem\(\.\.\., itemGuid\)/);
    client.close();
    await stub.stop();
  });

  test("a raw payload's guid field takes a name in view, resolved the same way", async () => {
    const stub = startStub({ onConnect: () => namedWorld() });
    const client = await inWorld(stub);
    const ack = await client.raw("CMSG_TEXT_EMOTE", [{ u32: 1 }, { guid: "thistle" }]);
    const exact = await client.raw("CMSG_TEXT_EMOTE", [{ u32: 1 }, { guid: "Thistlebore" }]);
    expect(ack.payload).toBe(exact.payload); // the same bytes a guid would have produced
    expect(ack.resolved).toEqual([{ input: "thistle", name: "Thistlebore", guid: CREATURE_GUID }]);
    expect(exact.resolved).toBeUndefined();
    // packedGuid encodes differently (mask + non-zero bytes), so it gets its
    // own end-to-end check rather than riding on the guid one.
    const packed = await client.raw("CMSG_TEXT_EMOTE", [{ packedGuid: "thistle" }]);
    const packedExact = await client.raw("CMSG_TEXT_EMOTE", [{ packedGuid: CREATURE_GUID }]);
    expect(packed.payload).toBe(packedExact.payload);
    client.close();
    await stub.stop();
  });

  test("a raw payload refuses an ambiguous name rather than picking, and sends nothing", async () => {
    const stub = startStub({ onConnect: () => namedWorld() });
    const client = await inWorld(stub);
    const before = stub.actions.length;
    expect(() => client.raw("CMSG_TEXT_EMOTE", [{ packedGuid: "b" }])).toThrow(/matches 2 things in view/);
    expect(stub.actions).toHaveLength(before);
    client.close();
    await stub.stop();
  });

  test("the rest of a raw payload is left alone — a cstring is not a referent, nor is a u64", async () => {
    const stub = startStub({ onConnect: () => namedWorld() });
    const client = await inWorld(stub);
    // "Thistle" as a mail recipient or invite target is a player the server
    // resolves; rewriting it against what is in view would retarget the call.
    const ack = await client.raw("CMSG_TEXT_EMOTE", [{ cstring: "Thistle" }, { u64: "4294967296" }]);
    expect(ack.payload).toBe("54686973746c6500" + "0000000001000000");
    expect(ack.resolved).toBeUndefined();
    client.close();
    await stub.stop();
  });

  test("an opcode name is never fuzzed — a near miss goes to the module as typed", async () => {
    const stub = startStub({ onConnect: () => namedWorld() });
    const client = await inWorld(stub);
    const ack = await client.raw("CMSG_TEXT_EMOT", [{ u32: 1 }]);
    // The module owns the allowlist and answers for it; the SDK must not
    // "correct" the name to the opcode it nearly spells.
    expect(ack.opcode).toBe("CMSG_TEXT_EMOT");
    expect(stub.actions.at(-1)).toMatchObject({ opcode: "CMSG_TEXT_EMOT" });
    client.close();
    await stub.stop();
  });

  test("a guid is never fuzzed — one digit off is that guid, not the unit it nearly names", async () => {
    const stub = startStub({ onConnect: () => namedWorld() });
    const client = await inWorld(stub);
    const nearMiss = `${CREATURE_GUID.slice(0, -1)}9`;
    expect(nearMiss).not.toBe(CREATURE_GUID);
    const ack = await client.interact(nearMiss);
    expect(stub.actions[0]?.guid).toBe(nearMiss);
    expect(ack).not.toHaveProperty("resolved");
    client.close();
    await stub.stop();
  });
});

describe("client: quest-start items and the questgiver marker pre-check (2026-08-30)", () => {
  const TS = 1_700_000_000_000;
  const START_QUEST = 1646;
  const frame = (seq: number, opcode: string, data: unknown): string => JSON.stringify({ seq, opcode, opcodeId: 0x100, ts: TS + seq, data });
  /** The Gritstone Charm carried, with a tooltip that says it starts a quest. */
  const tome = () =>
    frames([
      ...loginSequence,
      selfCreate,
      creatureCreate,
      creatureQuery,
      inventorySlot,
      itemCreate,
      { ...(itemQuery as object), data: { ...(itemQuery as { data: object }).data, name: "Tome of Divinity", startQuest: START_QUEST } },
    ]);
  const details = (seq: number, guid: string, questId: number) =>
    frame(seq, "SMSG_QUESTGIVER_QUEST_DETAILS", {
      guid,
      questId,
      title: "The Tome of Divinity",
      details: "Read it.",
      objectives: "Speak to someone.",
      choiceRewards: [],
      rewards: [],
      money: 0,
      xp: 0,
    });

  test("useItem on a quest-start item waits for the server's offer and names the item as the questgiver", async () => {
    const stub = startStub({ onConnect: () => tome(), rawAnswer: questAreasAnswer(500) });
    const client = await inWorld(stub);
    await client.events.waitForOpcode("SMSG_ITEM_QUERY_SINGLE_RESPONSE", { timeout: 2000 });
    const pending = client.useItem("Tome of Divinity", undefined, undefined, { timeout: 2000 });
    const at = await untilAction(stub, "use_item");
    expect(stub.actions[at]).toMatchObject({ action: "use_item", bag: 255, slot: BACKPACK_SLOT });
    stub.push(details(90, ITEM_GUID, START_QUEST));
    const used = await pending;
    expect(used.ok).toBe(true);
    expect(used.questOffer).toEqual({ questId: START_QUEST, title: "The Tome of Divinity", itemGuid: ITEM_GUID });

    // Taking it: the item guid stands where an NPC guid would, and there is no
    // quest list to ask for — the details query is the offer.
    const accept = client.acceptQuestFrom(used.questOffer!.itemGuid, START_QUEST, { timeout: 2000 });
    const q = await untilAction(stub, "quest_details");
    expect(stub.actions[q]).toMatchObject({ action: "quest_details", guid: ITEM_GUID, questId: START_QUEST });
    stub.push(details(91, ITEM_GUID, START_QUEST));
    const a = await untilAction(stub, "quest_accept");
    expect(stub.actions[a]).toMatchObject({ action: "quest_accept", guid: ITEM_GUID, questId: START_QUEST });
    stub.push(frame(92, "SMSG_UPDATE_OBJECT", { blocks: 1, objects: [{ update: "values", guid: SELF_GUID, fields: { quest0Id: START_QUEST, quest0State: 0, quest0CountsLo: 0, quest0CountsHi: 0, quest0Time: 0, quest1Id: 0 } }] }));
    const result = await accept;
    expect(result).toMatchObject({ ok: true, status: "accepted", questId: START_QUEST, title: "The Tome of Divinity" });
    expect(stub.actions.map((x) => x.action)).not.toContain("quest_list");
    client.close();
    await stub.stop();
  });

  test("a quest-start item whose quest the server refuses settles useItem and acceptQuestFrom with the reason", async () => {
    // HandleQuestgiverQueryQuestOpcode: CanTakeQuest(quest, true) answers the
    // query with SMSG_QUESTGIVER_QUEST_INVALID (7: already completed).
    const stub = startStub({ onConnect: () => tome() });
    const client = await inWorld(stub);
    await client.events.waitForOpcode("SMSG_ITEM_QUERY_SINGLE_RESPONSE", { timeout: 2000 });
    const started = Date.now();
    const used = client.useItem("Tome of Divinity", undefined, undefined, { timeout: 5000 });
    await untilAction(stub, "use_item");
    stub.push(frame(90, "SMSG_QUESTGIVER_QUEST_INVALID", { reason: 7 }));
    const hint = `the server will not give you quest ${START_QUEST}: you have already completed it (QuestFailedReason 7)`;
    expect(await used).toMatchObject({ ok: false, status: "quest_refused", questId: START_QUEST, reason: 7, hint });

    const accept = client.acceptQuestFrom(ITEM_GUID, START_QUEST, { timeout: 5000 });
    await untilAction(stub, "quest_details");
    stub.push(frame(91, "SMSG_QUESTGIVER_QUEST_INVALID", { reason: 7 }));
    expect(await accept).toMatchObject({ ok: false, status: "refused", questId: START_QUEST, reason: 7, hint });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(stub.actions.map((x) => x.action)).not.toContain("quest_accept");
    client.close();
    await stub.stop();
  });

  test("acceptQuestFrom(itemGuid) on a full quest log is quest_log_full at once, not a timeout", async () => {
    const stub = startStub({ onConnect: () => tome() });
    const client = await inWorld(stub);
    await client.events.waitForOpcode("SMSG_ITEM_QUERY_SINGLE_RESPONSE", { timeout: 2000 });
    const started = Date.now();
    const accept = client.acceptQuestFrom(ITEM_GUID, START_QUEST, { timeout: 5000 });
    await untilAction(stub, "quest_details");
    stub.push(details(91, ITEM_GUID, START_QUEST));
    await untilAction(stub, "quest_accept");
    stub.push(JSON.stringify(questLogFull(92)));
    const result = await accept;
    expect(Date.now() - started).toBeLessThan(2000);
    expect(result).toMatchObject({ ok: false, status: "quest_log_full", questId: START_QUEST });
    client.close();
    await stub.stop();
  });

  test("acceptQuestFrom(itemGuid) refuses a quest the item's tooltip says it does not start", async () => {
    const stub = startStub({ onConnect: () => tome() });
    const client = await inWorld(stub);
    await client.events.waitForOpcode("SMSG_ITEM_QUERY_SINGLE_RESPONSE", { timeout: 2000 });
    await expect(client.acceptQuestFrom(ITEM_GUID, OTHER_QUEST_ID, { timeout: 200 })).rejects.toThrow(/starts quest 1646, not 909/);
    expect(stub.actions.map((x) => x.action)).not.toContain("quest_details");
    client.close();
    await stub.stop();
  });

  test("useItem on an ordinary item is the plain ack: nothing is waited for", async () => {
    const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate, creatureCreate, creatureQuery, inventorySlot, itemCreate, itemQuery]) });
    const client = await inWorld(stub);
    await client.events.waitForOpcode("SMSG_ITEM_QUERY_SINGLE_RESPONSE", { timeout: 2000 });
    const used = await client.useItem("Gritstone Charm");
    expect(used.ok).toBe(true);
    expect(used).not.toHaveProperty("questOffer");
    client.close();
    await stub.stop();
  });

  test("item_not_usable says what is known: no spell and no quest, or a module build that predates quest-start items", async () => {
    const refuse = (a: string) => (a === "use_item" ? json({ ok: false, error: "item_not_usable", action: a }, 400) : undefined);
    const plain = startStub({ onConnect: () => frames([...loginSequence, selfCreate, creatureCreate, creatureQuery, inventorySlot, itemCreate, itemQuery]), failAction: refuse });
    const c1 = await inWorld(plain);
    await c1.events.waitForOpcode("SMSG_ITEM_QUERY_SINGLE_RESPONSE", { timeout: 2000 });
    const e1 = (await c1.useItem("Gritstone Charm").catch((e: unknown) => e)) as WrathRequestError;
    expect(e1).toBeInstanceOf(WrathRequestError);
    expect(e1.message).toContain("no on-use spell and no quest to start");
    expect(e1.message).not.toContain("no on-use effect");
    c1.close();
    await plain.stop();

    const start = startStub({ onConnect: () => tome(), failAction: refuse });
    const c2 = await inWorld(start);
    await c2.events.waitForOpcode("SMSG_ITEM_QUERY_SINGLE_RESPONSE", { timeout: 2000 });
    const e2 = (await c2.useItem("Tome of Divinity").catch((e: unknown) => e)) as WrathRequestError;
    expect(e2.message).toContain(`starts quest ${START_QUEST}`);
    expect(e2.message).toContain("predates quest-start items");
    c2.close();
    await start.stop();
  });

  test("acceptQuestFrom on a turn-in-only NPC is nothing_on_offer at once, with the marker's hint and nothing sent", async () => {
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    stub.push(JSON.stringify(questGiverStatus(CREATURE_GUID, 6, 91))); // reward_rep
    await Bun.sleep(20);
    const before = Date.now();
    const result = await client.acceptQuestFrom(CREATURE_GUID, QUEST_ID, { timeout: 10_000 });
    expect(Date.now() - before).toBeLessThan(1000);
    expect(result).toMatchObject({ ok: false, status: "nothing_on_offer", questId: QUEST_ID, offered: [] });
    if (result.ok || result.status !== "nothing_on_offer") throw new Error("unreachable");
    expect(result.hint).toContain("questgiver status is `reward_rep`");
    expect(stub.actions.map((a) => a.action)).not.toContain("quest_list");
    expect(client.drainActionHints()[0]).toMatchObject({ action: "acceptQuestFrom", status: "nothing_on_offer" });

    // An offering marker still asks, as before.
    stub.push(JSON.stringify(questGiverStatus(CREATURE_GUID, 8, 92))); // available
    await Bun.sleep(20);
    const pending = client.questsAvailableFrom(CREATURE_GUID, { timeout: 2000 });
    await untilAction(stub, "quest_list");
    stub.push(JSON.stringify(questGiverList([QUEST_ID], 93)));
    expect((await pending).quests.map((q) => q.questId)).toEqual([QUEST_ID]);
    client.close();
    await stub.stop();
  });

  test("turnInQuest at an NPC whose current marker says incomplete or none is not_ready at once, with nothing sent", async () => {
    // Three 0.5 probes waited out the 10s timeout 4+ times a run on a turn-in
    // the marker had already ruled out.
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    stub.push(JSON.stringify(questAccepted)); // seq 30: in the log, not done
    stub.push(JSON.stringify(questGiverStatus(CREATURE_GUID, 5, 91))); // incomplete
    await Bun.sleep(20);
    const before = Date.now();
    const incomplete = await client.turnInQuest(CREATURE_GUID, QUEST_ID, 0, { timeout: 10_000 });
    expect(Date.now() - before).toBeLessThan(1000);
    expect(incomplete).toMatchObject({ ok: false, status: "not_ready", questId: QUEST_ID, marker: "incomplete" });
    if (incomplete.ok || incomplete.status !== "not_ready") throw new Error("unreachable");
    expect(incomplete.hint).toContain("questgiver status is `incomplete`, not `reward`");
    expect(incomplete.hint).toContain("Nothing was sent.");

    stub.push(JSON.stringify(questGiverStatus(CREATURE_GUID, 0, 92))); // none
    await Bun.sleep(20);
    const none = await client.turnInQuest(CREATURE_GUID, QUEST_ID, 0, { timeout: 10_000 });
    expect(none).toMatchObject({ ok: false, status: "not_ready", questId: QUEST_ID, marker: "none" });
    if (none.ok || none.status !== "not_ready") throw new Error("unreachable");
    expect(none.hint).toContain(`not quest ${QUEST_ID}'s ender`);
    // Whole on the harness channel (the runner renders 320 characters).
    for (const r of [incomplete, none]) expect(r.hint.length).toBeLessThan(320);

    expect(stub.actions.map((a) => a.action)).not.toContain("quest_complete");
    const drained = client.drainActionHints();
    expect(drained).toHaveLength(1);
    expect(drained[0]).toMatchObject({ action: "turnInQuest", status: "not_ready", count: 2, hint: none.hint });
    client.close();
    await stub.stop();
  });

  test("a marker older than the last quest-log or level change still sends the turn-in", async () => {
    // Completing the last objective and turning in at once is the common
    // case: the complete bit lands before the marker refresh does, so the
    // cached marker still reads `incomplete` for a quest that is done.
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    stub.push(JSON.stringify(questAccepted)); // seq 30
    stub.push(JSON.stringify(questGiverStatus(CREATURE_GUID, 5, 91))); // incomplete
    stub.push(JSON.stringify({ ...(questComplete as object), seq: 92 }));
    await Bun.sleep(20);
    expect(client.state.quest(QUEST_ID)?.complete).toBe(true);
    const pending = client.turnInQuest(CREATURE_GUID, QUEST_ID, 0, { timeout: 2000 });
    await untilAction(stub, "quest_complete");
    stub.push(JSON.stringify(offerReward(QUEST_ID, 93)));
    await untilAction(stub, "quest_choose_reward");
    stub.push(JSON.stringify(questRewarded(QUEST_ID, 94)));
    expect(await pending).toMatchObject({ ok: true, status: "complete", questId: QUEST_ID });

    // A level change dates a `none` the same way: the server computes markers
    // from what the character can take, and the level is part of that.
    stub.push(JSON.stringify(questGiverStatus(CREATURE_GUID, 0, 95))); // none
    stub.push(JSON.stringify({ ...(selfProgress as object), seq: 96 })); // level 4
    await Bun.sleep(20);
    const after = stub.actions.length;
    const sent = client.turnInQuest(CREATURE_GUID, QUEST_ID, 0, { timeout: 150 }).catch((e: unknown) => e);
    await untilAction(stub, "quest_complete", after);
    expect(await sent).toBeInstanceOf(EventTimeoutError);
    client.close();
    await stub.stop();
  });

  test("turnInQuest on a quest the log shows complete sends past a current `none`, and the server's offer completes it", async () => {
    // fleet-codex-sol-61-freeplay-gpt-6-1-sol-20261018-a3, turn 2117: Balos
    // Jacken answered the status query `none` while hostile (the core shows
    // no marker to enemies), then surrendered with quest 1286 complete.
    // turnInQuest refused on that `none` with nothing sent, while a raw
    // choose-reward took the quest the server offered. The marker is a hint;
    // a complete quest in the log is asked about.
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    stub.push(JSON.stringify(questAccepted)); // seq 30
    stub.push(JSON.stringify(questComplete)); // seq 32
    stub.push(JSON.stringify(questGiverStatus(CREATURE_GUID, 0, 91))); // none, newer than every field
    await Bun.sleep(20);
    expect(client.state.quest(QUEST_ID)?.complete).toBe(true);

    const pending = client.turnInQuest(CREATURE_GUID, QUEST_ID, 0, { timeout: 2000 });
    await untilAction(stub, "quest_complete");
    stub.push(JSON.stringify(offerReward(QUEST_ID, 92)));
    await untilAction(stub, "quest_choose_reward");
    stub.push(JSON.stringify(questRewarded(QUEST_ID, 93)));
    expect(await pending).toMatchObject({ ok: true, status: "complete", questId: QUEST_ID });
    expect(client.drainActionHints()).toEqual([]);
    client.close();
    await stub.stop();
  });

  test("a marker older than the NPC's last faction change no longer refuses: the surrender that turns an NPC friendly", async () => {
    // The core answers `none` to a creature hostile to us whatever it has,
    // and nothing re-asks when a scripted NPC's faction flips (Balos
    // Jacken's surrender to faction 35). questsAvailableFrom has no quest log
    // to fall back on, so the dating is what lets it ask.
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    stub.push(JSON.stringify(questGiverStatus(CREATURE_GUID, 0, 91))); // none, asked while hostile
    await Bun.sleep(20);
    const refused = await client.questsAvailableFrom(CREATURE_GUID, { timeout: 10_000 });
    expect(refused).toMatchObject({ ok: false, status: "nothing_on_offer", quests: [] });
    expect(stub.actions.map((a) => a.action)).not.toContain("quest_list");
    client.drainActionHints();

    stub.push(frame(92, "SMSG_UPDATE_OBJECT", { blocks: 1, objects: [{ update: "values", guid: CREATURE_GUID, fields: { faction: 35 } }] }));
    await Bun.sleep(20);
    expect(client.state.nearby.get(CREATURE_GUID)?.questGiver?.value).toBe(0);
    const listed = client.questsAvailableFrom(CREATURE_GUID, { timeout: 2000 });
    await untilAction(stub, "quest_list");
    stub.push(JSON.stringify(questGiverList([OTHER_QUEST_ID], 93)));
    expect((await listed).quests.map((q) => q.questId)).toEqual([OTHER_QUEST_ID]);
    expect(client.drainActionHints()).toEqual([]);
    client.close();
    await stub.stop();
  });

  test("a marker older than the last quest-log change still asks for the quest list", async () => {
    // Right after a turn-in the NPC's marker still reads `reward` until the
    // refreshed one lands, and the next quest of its chain is on offer by
    // then: refusing on the old marker would refuse a quest the server offers.
    const stub = startStub({ onConnect: () => npcWorld(), rawAnswer: questAreasAnswer(95) });
    const client = await inWorld(stub);
    stub.push(JSON.stringify(questAccepted)); // seq 30
    stub.push(JSON.stringify(questGiverStatus(CREATURE_GUID, 10, 91))); // reward
    // The turn-in empties the slot; no marker refresh has arrived yet.
    stub.push(frame(92, "SMSG_UPDATE_OBJECT", { blocks: 1, objects: [{ update: "values", guid: SELF_GUID, fields: { quest0Id: 0 } }] }));
    await Bun.sleep(20);
    expect(client.state.quest(QUEST_ID)).toBeUndefined();

    const accept = client.acceptQuestFrom(CREATURE_GUID, OTHER_QUEST_ID, { timeout: 2000 });
    await untilAction(stub, "quest_list");
    stub.push(JSON.stringify(questGiverList([OTHER_QUEST_ID], 93)));
    await untilAction(stub, "quest_accept");
    stub.push(JSON.stringify({ ...(questChained as object), seq: 94 }));
    expect(await accept).toMatchObject({ ok: true, status: "accepted", questId: OTHER_QUEST_ID });

    // questsAvailableFrom reads the marker the same way.
    const after = stub.actions.length;
    const listed = client.questsAvailableFrom(CREATURE_GUID, { timeout: 2000 });
    await untilAction(stub, "quest_list", after);
    stub.push(JSON.stringify(questGiverList([], 96)));
    expect(await listed).toEqual({ ok: true, quests: [] });
    expect(client.drainActionHints()).toEqual([]);
    client.close();
    await stub.stop();
  });

  /**
   * A quest in the log, complete, at an NPC whose `reward` marker is newer
   * than every quest-log field, turned in through the stub up to the
   * server's SMSG_QUESTGIVER_QUEST_COMPLETE (seq 94) and nothing after it.
   */
  async function turnedInJustNow(stub: StubServer, client: Awaited<ReturnType<typeof inWorld>>) {
    stub.push(JSON.stringify(questAccepted)); // seq 30
    stub.push(JSON.stringify(questComplete)); // seq 32
    stub.push(JSON.stringify(questGiverStatus(CREATURE_GUID, 10, 91))); // reward
    await Bun.sleep(20);
    const turnIn = client.turnInQuest(CREATURE_GUID, QUEST_ID, 0, { timeout: 2000 });
    await untilAction(stub, "quest_complete");
    stub.push(JSON.stringify(offerReward(QUEST_ID, 93)));
    await untilAction(stub, "quest_choose_reward");
    stub.push(JSON.stringify(questRewarded(QUEST_ID, 94)));
    expect(await turnIn).toMatchObject({ ok: true, status: "complete", questId: QUEST_ID });
  }

  test("accepting the next quest of a chain on the tick the turn-in lands asks the NPC, not its pre-turn-in marker", async () => {
    // run-20261020-041059 at 04:15:11: SMSG_QUESTGIVER_QUEST_COMPLETE for 7
    // (seq 6042), then the server's own STATUS_MULTIPLE with McBride at
    // `available` (6044), then the slot clearing (6045). The snippet asked
    // McBride for 15 the moment the completion resolved turnInQuest, while
    // the cache still held `reward` from before the turn-in and no field had
    // moved yet; the call answered nothing_on_offer with nothing sent.
    const stub = startStub({ onConnect: () => npcWorld(), rawAnswer: questAreasAnswer(500) });
    const client = await inWorld(stub);
    await turnedInJustNow(stub, client);
    const accept = client.acceptQuestFrom(CREATURE_GUID, OTHER_QUEST_ID, { timeout: 2000 });
    const at = await untilAction(stub, "quest_list");
    expect(stub.actions[at]).toMatchObject({ action: "quest_list", guid: CREATURE_GUID });
    stub.push(JSON.stringify(questGiverStatusMultiple([{ guid: CREATURE_GUID, status: 8 }], 95)));
    stub.push(frame(96, "SMSG_UPDATE_OBJECT", { blocks: 1, objects: [{ update: "values", guid: SELF_GUID, fields: { quest0Id: 0, quest0State: 0 } }] }));
    stub.push(JSON.stringify(questGiverList([OTHER_QUEST_ID], 97)));
    await untilAction(stub, "quest_accept");
    stub.push(JSON.stringify({ ...(questChained as object), seq: 98 }));
    expect(await accept).toMatchObject({ ok: true, status: "accepted", questId: OTHER_QUEST_ID });
    expect(client.drainActionHints()).toEqual([]);

    // The shortcut stands once a marker newer than the exchange and the
    // fields arrives: the client's own refresh after the log change.
    stub.push(JSON.stringify(questGiverStatusMultiple([{ guid: CREATURE_GUID, status: 0 }], 99))); // none
    await Bun.sleep(20);
    const after = stub.actions.length;
    const listed = await client.questsAvailableFrom(CREATURE_GUID, { timeout: 10_000 });
    expect(listed).toMatchObject({ ok: false, status: "nothing_on_offer", quests: [] });
    expect(stub.actions.slice(after).map((a) => a.action)).not.toContain("quest_list");
    client.close();
    await stub.stop();
  });

  test("questsAvailableFrom on the tick the turn-in lands asks the NPC too", async () => {
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    await turnedInJustNow(stub, client);
    const listed = client.questsAvailableFrom(CREATURE_GUID, { timeout: 2000 });
    await untilAction(stub, "quest_list");
    stub.push(JSON.stringify(questGiverList([OTHER_QUEST_ID], 95)));
    expect(await listed).toMatchObject({ ok: true, quests: [{ questId: OTHER_QUEST_ID }] });
    client.close();
    await stub.stop();
  });

  test("a level-up or an abandon the fields do not show yet dates the marker as well", async () => {
    // A level-up's SMSG_LEVELUP_INFO and an abandon's ack both come before the
    // field update the next world tick carries, so a marker that predates
    // either is no answer either.
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    stub.push(JSON.stringify(questAccepted)); // seq 30
    stub.push(JSON.stringify(questGiverStatus(CREATURE_GUID, 0, 91))); // none
    stub.push(frame(92, "SMSG_LEVELUP_INFO", { level: 4, healthGained: 10 }));
    await Bun.sleep(20);
    const levelled = client.questsAvailableFrom(CREATURE_GUID, { timeout: 2000 });
    await untilAction(stub, "quest_list");
    stub.push(JSON.stringify(questGiverList([OTHER_QUEST_ID], 93)));
    expect(await levelled).toMatchObject({ ok: true, quests: [{ questId: OTHER_QUEST_ID }] });

    stub.push(JSON.stringify(questGiverStatus(CREATURE_GUID, 0, 94))); // none, after the level-up
    await Bun.sleep(20);
    await client.questAbandon(QUEST_ID);
    const after = stub.actions.length;
    const abandoned = client.questsAvailableFrom(CREATURE_GUID, { timeout: 2000 });
    await untilAction(stub, "quest_list", after);
    stub.push(JSON.stringify(questGiverList([QUEST_ID], 95)));
    expect(await abandoned).toMatchObject({ ok: true, quests: [{ questId: QUEST_ID }] });
    client.close();
    await stub.stop();
  });

  test("a relog drops the old session's markers and asks again, so an old `incomplete` refuses nothing", async () => {
    // `seq` restarts with every session, so a marker kept from the last one
    // cannot be ordered against the new session's fields: the new self create
    // block re-stamps the quest log and level at low seqs, and the old marker
    // read as newer than all of them.
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    stub.push(JSON.stringify(questAccepted)); // seq 30
    stub.push(JSON.stringify(questGiverStatus(CREATURE_GUID, 5, 91))); // incomplete
    stub.push(JSON.stringify({ ...(questComplete as object), seq: 92 })); // the last objective done
    await Bun.sleep(20);

    // A relog on the same map before the marker refresh lands.
    await client.deleteSession();
    await client.createSession({ character: "Fenwick" });
    const self = structuredClone(selfCreate);
    self.seq = 4;
    (self.data.objects[0] as { fields: Record<string, number> }).fields = {
      ...selfCreate.data.objects[0]!.fields,
      quest0Id: QUEST_ID,
      quest0State: 1,
    };
    const giver = structuredClone(creatureCreate);
    giver.seq = 5;
    (giver.data.objects[0] as { fields: Record<string, number> }).fields = { ...creatureCreate.data.objects[0]!.fields, npcFlags: 2 };
    for (const f of [...loginSequence, self, giver, { ...creatureQuery, seq: 6 }, selfArrived(7, { x: -1202, y: 980, z: 42 })]) {
      stub.push(JSON.stringify(f));
    }
    await Bun.sleep(20);
    expect(client.state.quest(QUEST_ID)?.complete).toBe(true);
    expect(client.state.nearby.get(CREATURE_GUID)?.questGiver).toBeUndefined();
    // The questgiver came into view in a new session: a client asks its marker.
    const asked = await untilAction(stub, "questgiver_status_query");
    expect(stub.actions[asked]).toMatchObject({ guid: CREATURE_GUID });

    const pending = client.turnInQuest(CREATURE_GUID, QUEST_ID, 0, { timeout: 2000 });
    await untilAction(stub, "quest_complete");
    stub.push(JSON.stringify(offerReward(QUEST_ID, 8)));
    await untilAction(stub, "quest_choose_reward");
    stub.push(JSON.stringify(questRewarded(QUEST_ID, 9)));
    expect(await pending).toMatchObject({ ok: true, status: "complete", questId: QUEST_ID });
    client.close();
    await stub.stop();
  });

  test("after a relog, the new session's marker answers although a zero slot field kept the last session's seq", async () => {
    // A create block never carries a zero-valued field, so the new session's
    // own create leaves an empty slot, or an active quest's zero state, as
    // the last session stamped it. Late in a long session that seq is far
    // above anything the new one has produced, and every new marker read as
    // older than it: both pre-checks stayed quiet for most of the session.
    const stub = startStub({ onConnect: () => npcWorld() });
    const client = await inWorld(stub);
    stub.push(JSON.stringify(questAccepted)); // seq 30: slot 0 taken, state 0
    // Late in the session another quest left slot 1.
    stub.push(frame(4000, "SMSG_UPDATE_OBJECT", { blocks: 1, objects: [{ update: "values", guid: SELF_GUID, fields: { quest1Id: 0, quest1State: 0 } }] }));
    await Bun.sleep(20);

    await client.deleteSession();
    await client.createSession({ character: "Fenwick" });
    // Slot 0's quest is restated; its zero state and the empty slot 1 are not.
    const self = structuredClone(selfCreate);
    self.seq = 4;
    (self.data.objects[0] as { fields: Record<string, number> }).fields = { ...selfCreate.data.objects[0]!.fields, quest0Id: QUEST_ID };
    const giver = structuredClone(creatureCreate);
    giver.seq = 5;
    (giver.data.objects[0] as { fields: Record<string, number> }).fields = { ...creatureCreate.data.objects[0]!.fields, npcFlags: 2 };
    for (const f of [...loginSequence, self, giver, { ...creatureQuery, seq: 6 }, selfArrived(7, { x: -1202, y: 980, z: 42 })]) {
      stub.push(JSON.stringify(f));
    }
    await untilAction(stub, "questgiver_status_query");
    stub.push(JSON.stringify(questGiverStatus(CREATURE_GUID, 5, 8))); // incomplete, this session's answer
    await Bun.sleep(20);
    expect(client.state.quest(QUEST_ID)?.complete).toBe(false);

    const before = stub.actions.length;
    const turnIn = await client.turnInQuest(CREATURE_GUID, QUEST_ID, 0, { timeout: 300 }).catch((e: unknown) => e);
    expect(turnIn).toMatchObject({ ok: false, status: "not_ready", marker: "incomplete" });
    const listed = await client.questsAvailableFrom(CREATURE_GUID, { timeout: 300 }).catch((e: unknown) => e);
    expect(listed).toMatchObject({ ok: false, status: "nothing_on_offer" });
    expect(stub.actions.slice(before)).toEqual([]);
    client.close();
    await stub.stop();
  });
});

describe("connect() closes the stream it fails to open", () => {
  /**
   * A socket that always refuses, the way a refused TCP connect or a rejected
   * upgrade arrives. Every instance is one attempt of the reconnect ladder, so
   * counting instances counts the ladder's climbs.
   */
  class RefusedSocket {
    static instances: RefusedSocket[] = [];
    readyState = 0;
    private readonly handlers = new Map<string, ((ev: unknown) => void)[]>();

    constructor(readonly url: string) {
      RefusedSocket.instances.push(this);
      setTimeout(() => {
        this.readyState = 3;
        this.dispatch("error");
        this.dispatch("close");
      }, 0);
    }

    addEventListener(type: string, handler: (ev: unknown) => void): void {
      const list = this.handlers.get(type) ?? [];
      list.push(handler);
      this.handlers.set(type, list);
    }

    close(): void {
      this.readyState = 3;
    }

    private dispatch(type: string): void {
      for (const h of this.handlers.get(type) ?? []) h({ type });
    }
  }

  test("a rejected events.connect() leaves no ladder still climbing", async () => {
    RefusedSocket.instances = [];
    await expect(
      connect({
        token: "t",
        baseUrl: "http://refused",
        events: {
          connectTimeoutMs: 20,
          reconnectMinDelayMs: 5,
          reconnectMaxDelayMs: 10,
          webSocketImpl: RefusedSocket as unknown as typeof WebSocket,
        },
      }),
    ).rejects.toThrow(/failed to connect to ws:\/\/refused/);

    // The discriminating assertion: not "the client says it is disconnected"
    // — it would say that either way — but that the socket count stops moving.
    // Before the fix the discarded client's stream kept retrying forever with
    // nobody holding a reference able to close it.
    const atRejection = RefusedSocket.instances.length;
    expect(atRejection).toBeGreaterThan(0);
    await Bun.sleep(80);
    expect(RefusedSocket.instances.length).toBe(atRejection);
  });
});

describe("client: useItem reads the server's first word on the item's cast", () => {
  const TS = 1_700_000_000_000;
  const USE_SPELL = 4242;
  const frame = (seq: number, opcode: string, data: unknown): string => JSON.stringify({ seq, opcode, opcodeId: 0x100, ts: TS + seq, data });
  /** The Gritstone Charm carried, with a tooltip naming an on-use spell. */
  const usable = () =>
    frames([
      ...loginSequence,
      selfCreate,
      creatureCreate,
      creatureQuery,
      inventorySlot,
      itemCreate,
      {
        ...(itemQuery as object),
        data: { ...(itemQuery as { data: object }).data, spells: [{ spellId: USE_SPELL, trigger: 0, charges: 0, name: "Gritstone" }] },
      },
    ]);
  const ready = async (stub: ReturnType<typeof startStub>) => {
    const client = await inWorld(stub);
    await client.events.waitForOpcode("SMSG_ITEM_QUERY_SINGLE_RESPONSE", { timeout: 2000 });
    return client;
  };

  test("not_ready is a cast_failed value whose hint names where the time left is, delivered to the harness too", async () => {
    const stub = startStub({ onConnect: () => usable() });
    const client = await ready(stub);
    const pending = client.useItem("Gritstone Charm");
    await untilAction(stub, "use_item");
    stub.push(frame(90, "SMSG_CAST_FAILED", { spellId: USE_SPELL, result: 67 }));
    const used = await pending;
    expect(used).toMatchObject({ ok: false, status: "cast_failed", spellId: USE_SPELL, result: 67, reason: "not_ready" });
    if (used.ok || used.status !== "cast_failed") throw new Error("unreachable");
    expect(used.hint).toContain("not_ready");
    expect(used.hint).toContain("state.cooldowns() has the time left");
    expect(client.drainActionHints()[0]).toMatchObject({ action: "useItem", status: "cast_failed" });
    client.close();
    await stub.stop();
  });

  test("another spell's failure is not the item's answer; the item's own cast starting is the ack", async () => {
    const stub = startStub({ onConnect: () => usable() });
    const client = await ready(stub);
    const pending = client.useItem("Gritstone Charm");
    await untilAction(stub, "use_item");
    // What a repop sends alongside: failures for spells that are not this item's.
    stub.push(frame(90, "SMSG_CAST_FAILED", { spellId: 55164, result: 27 }));
    stub.push(frame(91, "SMSG_SPELL_START", { casterGuid: SELF_GUID, spellId: USE_SPELL, castTimeMs: 10_000 }));
    const used = await pending;
    expect(used).toEqual({ ok: true, action: "use_item" });
    expect(client.drainActionHints()).toEqual([]);
    client.close();
    await stub.stop();
  });

  test("an item refusal (SMSG_INVENTORY_CHANGE_FAILURE on the item) is a refused value with the client's text", async () => {
    const stub = startStub({ onConnect: () => usable() });
    const client = await ready(stub);
    const pending = client.useItem("Gritstone Charm");
    await untilAction(stub, "use_item");
    stub.push(frame(90, "SMSG_INVENTORY_CHANGE_FAILURE", { result: 38, itemGuid: ITEM_GUID, itemGuid2: "0" }));
    const used = await pending;
    expect(used).toMatchObject({ ok: false, status: "refused", result: 38 });
    if (used.ok) throw new Error("unreachable");
    expect(used.hint).toContain("you are dead");
    expect(client.drainActionHints()[0]).toMatchObject({ action: "useItem", status: "refused" });
    client.close();
    await stub.stop();
  });

  test("silence is the plain ack, never a guess", async () => {
    const stub = startStub({ onConnect: () => usable() });
    const client = await ready(stub);
    const used = await client.useItem("Gritstone Charm");
    expect(used).toEqual({ ok: true, action: "use_item" });
    expect(client.drainActionHints()).toEqual([]);
    client.close();
    await stub.stop();
  });
});

describe("client: spiritHealerActivate answers with the resurrection or the silence explained", () => {
  test("the resurrect observed is resurrected", async () => {
    const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate, selfHealth(1, 90), creatureCreate, creatureQuery, walkedUp()]) });
    const client = await inWorld(stub);
    const pending = client.spiritHealerActivate(CREATURE_GUID, { timeout: 2000 });
    await untilAction(stub, "spirit_healer_activate");
    stub.push(JSON.stringify(deathReleaseCleared(91)));
    // Where the healer left you, from the cache: a spirit-healer resurrection
    // is in place, where the ghost stood to speak to it.
    const result = await pending;
    expect(result).toMatchObject({ ok: true, status: "resurrected", position: { x: -1202, y: 980, z: 42 } });
    expect(result).toEqual({ ok: true, status: "resurrected", position: client.state.self.position!.value, zone: undefined, area: undefined });
    client.close();
    await stub.stop();
  });

  test("silence from a healer out of interact range is unconfirmed with the distance, and the hint reaches the harness", async () => {
    // 20y: out of a small NPC's reach, but within the largest's, so the
    // activation still goes out and the silence is explained afterwards.
    const stub = startStub({
      onConnect: () => frames([...loginSequence, selfCreate, selfHealth(1, 90), creatureCreate, creatureQuery, selfArrived(20, { x: -1220, y: 980, z: 42 })]),
    });
    const client = await inWorld(stub);
    const result = await client.spiritHealerActivate(CREATURE_GUID, { timeout: 200 });
    expect(stub.actions.map((a) => a.action)).toContain("spirit_healer_activate");
    expect(result).toMatchObject({ ok: false, status: "unconfirmed", distance: 20 });
    if (result.ok) throw new Error("unreachable");
    expect(result.hint).toContain("20y from the spirit healer");
    expect(result.hint).toContain("moveTo");
    expect(client.drainActionHints()[0]).toMatchObject({ action: "spiritHealerActivate", status: "unconfirmed" });
    client.close();
    await stub.stop();
  });

  test("a healer past the reach ceiling is too_far at once, with nothing sent", async () => {
    const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate, selfHealth(1, 90), creatureCreate, creatureQuery]) });
    const client = await inWorld(stub);
    const started = Date.now();
    const result = await client.spiritHealerActivate(CREATURE_GUID, { timeout: 5000 });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(result).toEqual({
      ok: false,
      status: "too_far",
      distance: 35,
      hint: "the spirit healer is 35y away — interact range is ~5y; moveTo it first",
    });
    expect(stub.actions.map((a) => a.action)).not.toContain("spirit_healer_activate");
    expect(client.drainActionHints()[0]).toMatchObject({ action: "spiritHealerActivate", status: "too_far" });
    client.close();
    await stub.stop();
  });

  test("silence with no position for the guid says so instead of guessing a distance", async () => {
    const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate, selfHealth(1, 90)]) });
    const client = await inWorld(stub);
    const result = await client.spiritHealerActivate("424242", { timeout: 200 });
    expect(result).toMatchObject({ ok: false, status: "unconfirmed", distance: undefined });
    if (result.ok) throw new Error("unreachable");
    expect(result.hint).toContain("no observed position");
    client.close();
    await stub.stop();
  });
});
