/**
 * The arena: the queue and match state from the status packets
 * (module/PROTOCOL.md), what each call sends and answers against a stub, and
 * the two readings a match changes for `state.units()`, each beside the same
 * world outside an arena. Ids, names and numbers are invented.
 */
import { describe, expect, test } from "bun:test";

import { connect, type WrathClient } from "../src/client";
import { parseEventFrame, type GameEvent } from "../src/protocol";
import { arenaJoinText, StateCache } from "../src/state";
import { CREATURE_GUID, creatureCreate, creatureQuery, frames, loginSequence, SELF_GUID, selfArrived, selfCreate } from "./fixtures";
import { type RecordedAction, startStub, type StubServer } from "./server";

let seq = 1000;
/** Stamped now: the phases and countdowns are worked out against the clock. */
const frame = (opcode: string, data: unknown, ts = Date.now()) => ({ seq: ++seq, opcode, opcodeId: 0x100, ts, data });
const toEvents = (fs: readonly unknown[]): GameEvent[] =>
  fs.map((f) => {
    const parsed = parseEventFrame(JSON.stringify(f));
    if (!parsed.ok) throw new Error(`fixture did not parse: ${parsed.error}`);
    return parsed.event;
  });
const replay = (fs: readonly unknown[]) => StateCache.replay(toEvents([...loginSequence, selfCreate, ...fs]), { seed: { guid: SELF_GUID, name: "Fenwick" } });

const QUEUE = { slot: 0, arenaType: 3, arena: true, bgTypeId: 6, rated: false };
const EMPTY = { slot: 0, status: 0 };
const WAITING = { ...QUEUE, status: 1, averageWaitMs: 90_000, waitedMs: 4_000 };
const INVITED = { ...QUEUE, status: 2, map: 559, mapName: "Fixture Ring", inviteLeftMs: 80_000 };
const inMatch = (over: Record<string, unknown>) => ({ ...QUEUE, status: 3, map: 559, mapName: "Fixture Ring", closesInMs: 0, elapsedMs: 0, arenaFaction: 1, ...over });
const status = (data: unknown) => frame("SMSG_BATTLEFIELD_STATUS", data);
const at = (data: unknown) => replay([status(data)]).arena()!;

const MATE = "41";
const FOE = "42";
const FOE2 = "43";
const score = (guid: string, arenaFaction: number, killingBlows: number, damage: number, healing: number) => ({ guid, arenaFaction, killingBlows, damage, healing });
const log = (over: Record<string, unknown> = {}) =>
  frame("MSG_PVP_LOG_DATA", { ended: true, winner: 1, teams: [], players: [score(SELF_GUID, 1, 2, 9000, 10), score(MATE, 1, 0, 100, 7000), score(FOE, 0, 0, 5000, 0), score(FOE2, 0, 1, 4000, 20)], ...over });

describe("state.arena()", () => {
  test("nothing until a status arrives, and a battleground's or an empty slot's leaves it so", () => {
    expect(replay([]).arena()).toBeUndefined();
    expect(replay([status(EMPTY)]).arena()).toBeUndefined();
    expect(replay([status({ ...WAITING, arena: false })]).arena()).toBeUndefined();
  });

  test("each phase carries its own numbers and no other's", () => {
    expect(at(WAITING)).toMatchObject({ phase: "waiting", size: 3, rated: false, waitedSeconds: 4, averageWaitSeconds: 90 });
    expect(at(WAITING).inviteSecondsLeft).toBeUndefined();
    expect(at(INVITED)).toMatchObject({ phase: "invited", inviteSecondsLeft: 80, map: { id: 559, name: "Fixture Ring" } });
    expect(at(INVITED).side).toBeUndefined();
    expect(at(inMatch({ elapsedMs: 20_000 }))).toMatchObject({ phase: "preparing", side: "gold", startsInSeconds: 40 });
    expect(at(inMatch({ elapsedMs: 75_000, arenaFaction: 0 }))).toMatchObject({ phase: "in_progress", side: "green", elapsedSeconds: 15 });
    expect(at(inMatch({ elapsedMs: 75_000 })).startsInSeconds).toBeUndefined();
    expect(at(inMatch({ elapsedMs: 200_000, closesInMs: 120_000 }))).toMatchObject({ phase: "ended", closesInSeconds: 120 });
    expect(replay([status(WAITING), status(EMPTY)]).arena()).toMatchObject({ phase: "none", size: undefined, result: undefined });
  });

  test("the preparation turns into the match on the clock, with no packet to say so", () => {
    const cache = replay([frame("SMSG_BATTLEFIELD_STATUS", inMatch({ elapsedMs: 0 }), Date.now() - 61_000)]);
    expect(cache.arena()).toMatchObject({ phase: "in_progress", elapsedSeconds: 1 });
  });

  test("the result: the winner, whether it is you, and everyone's line; it outlasts the match", () => {
    const cache = replay([status(inMatch({ elapsedMs: 200_000, closesInMs: 120_000 })), log(), frame("SMSG_NAME_QUERY_RESPONSE", { guid: FOE, found: true, name: "Ordrick" }), status(EMPTY)]);
    const r = cache.arena()!.result!;
    expect(cache.arena()!.phase).toBe("none");
    expect([r.winner, r.won]).toEqual(["gold", true]);
    expect(r.scoreboard.map((s) => [s.side, s.you, s.killingBlows, s.damage, s.healing])).toEqual([["gold", true, 2, 9000, 10], ["gold", false, 0, 100, 7000], ["green", false, 0, 5000, 0], ["green", false, 1, 4000, 20]]);
    expect(r.scoreboard[2]!.name).toBe("Ordrick");
    expect(replay([log({ winner: 0 })]).arena()!.result).toMatchObject({ winner: "green", won: false });
    expect(replay([log({ winner: 2 })]).arena()!.result).toMatchObject({ winner: undefined, won: false });
  });

  test("a new login empties the slot", () => {
    const cache = replay([status(WAITING)]);
    cache.apply(toEvents([(loginSequence as { opcode: string }[]).find((f) => f.opcode === "SMSG_LOGIN_VERIFY_WORLD")!])[0]!);
    expect(cache.arena()?.phase ?? "none").toBe("none");
  });
});

describe("what a match changes for units()", () => {
  const player = (guid: string, fields: Record<string, number>, objectType = "player") =>
    frame("SMSG_UPDATE_OBJECT", { blocks: 1, objects: [{ update: "create", guid, objectType, pos: { x: -1230, y: 987, z: 42, o: 0 }, fields: { health: 50, maxHealth: 50, unitFlags: 0x8, ...fields } }] });
  const self = (fields: Record<string, number>) => frame("SMSG_UPDATE_OBJECT", { blocks: 1, objects: [{ update: "values", guid: SELF_GUID, self: true, fields }] });
  const party = frame("SMSG_GROUP_LIST", {
    groupType: 1, left: false, raid: false, subGroup: 0, memberFlags: 0, roles: 0, groupGuid: "1", counter: 1, leaderGuid: SELF_GUID,
    members: [{ name: "Ally", guid: MATE, online: true, subGroup: 0, flags: 0, roles: 0 }],
  });
  const area = (instanceType: number) => frame("WB_AREA", { mapId: 559, mapName: "Fixture Ring", instanceType, zoneId: 1, zoneName: "Ring", areaId: 1, areaName: "Ring" });
  /** One faction's row for all: friendly to each other by it. */
  const ROW = {
    faction: 900, factionRow: 900, factionRowFaction: 901, factionRowFlags: 0, factionRowGroup: 3, factionRowFriendGroup: 2, factionRowEnemyGroup: 4, factionRowRepIndex: -1,
    factionRowEnemy0: 0, factionRowEnemy1: 0, factionRowEnemy2: 0, factionRowEnemy3: 0, factionRowFriend0: 0, factionRowFriend1: 0, factionRowFriend2: 0, factionRowFriend3: 0,
  };
  const FFA = 0x04;
  const read = (cache: StateCache, guid: string) => cache.units().find((u) => u.guid === guid)!;

  test("free-for-all on both: the other side is hostile whatever its faction, a teammate and your pet are not, a guard keeps its row", () => {
    const cache = replay([self({ ...ROW, pvpFlags: FFA | 1 }), party, player(MATE, { ...ROW, pvpFlags: FFA }), player(FOE, { ...ROW, pvpFlags: FFA }), player("60", { ...ROW, pvpFlags: FFA, summonedByGuid: SELF_GUID as never }, "unit"), player("61", { ...ROW, unitFlags: 0, pvpFlags: FFA }, "unit")]);
    expect(read(cache, FOE).reaction).toBe("hostile");
    expect(read(cache, MATE).reaction).toBe("friendly");
    expect(read(cache, "60").reaction).toBe("friendly");
    expect(read(cache, "61").reaction).toBe("friendly");
    expect(cache.units({ reaction: "hostile" }).map((u) => u.guid)).toEqual([FOE]);
  });

  test("nothing changes without the bit on both: neither, one side only, or an ordinary PvP flag", () => {
    for (const [mine, theirs] of [[0, 0], [FFA, 0], [0, FFA], [1, 1]] as const) {
      const cache = replay([self({ ...ROW, pvpFlags: mine }), player(FOE, { ...ROW, pvpFlags: theirs })]);
      expect([mine, theirs, read(cache, FOE).reaction]).toEqual([mine, theirs, "friendly"]);
    }
    // A module that serves no pvpFlags at all reads as before.
    expect(read(replay([self(ROW), player(FOE, ROW)]), FOE).reaction).toBe("friendly");
  });

  test("leaving the match clears the bit and the enemy reads friendly again", () => {
    const cache = replay([self({ ...ROW, pvpFlags: FFA }), player(FOE, { ...ROW, pvpFlags: FFA })]);
    cache.apply(toEvents([self({ pvpFlags: 0 })])[0]!);
    expect(read(cache, FOE).reaction).toBe("friendly");
  });

  test("another player's teleport within the map moves it at once", () => {
    const cache = replay([player(FOE, ROW), frame("MSG_MOVE_TELEPORT", { guid: FOE, flags: 0, pos: { x: -1210, y: 987, z: 60, o: 1 } })]);
    expect(read(cache, FOE)).toMatchObject({ x: -1210, y: 987, z: 60 });
  });

  test("a released player reads dead in an arena and nowhere else", () => {
    const ghost = player(FOE, { ...ROW, health: 1, playerFlags: 0x10 });
    const live = player(FOE2, { ...ROW, health: 1, playerFlags: 0 });
    const inside = replay([area(4), ghost, live]);
    expect([read(inside, FOE).dead, read(inside, FOE2).dead]).toEqual([true, false]);
    expect(inside.units({ type: "player", alive: true }).map((u) => u.guid)).toEqual([FOE2]);
    for (const kind of [0, 1, 2, 3]) expect([kind, read(replay([area(kind), ghost]), FOE).dead]).toEqual([kind, false]);
    expect(read(replay([ghost]), FOE).dead).toBe(false);
  });
});

const le = (n: bigint, bytes: number): string => Array.from({ length: bytes }, (_, i) => Number((n >> BigInt(8 * i)) & 0xffn).toString(16).padStart(2, "0")).join("");
const AT_CREATURE = { x: -1202, y: 980, z: 42 };

async function atMaster(answers: Record<string, () => readonly unknown[]>, run: (c: WrathClient, sent: (opcode: string) => string[], stub: StubServer) => Promise<void>, before: readonly unknown[] = []): Promise<void> {
  const stub = startStub({
    onConnect: () => [...frames([...loginSequence, selfCreate, creatureCreate, creatureQuery, selfArrived(20, AT_CREATURE)]), ...before.map((f) => JSON.stringify(f))],
    rawAnswer: (a: RecordedAction) => answers[String(a.opcode)]?.().map((f) => JSON.stringify(f)),
  });
  const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
  try {
    await client.createSession({ character: "Fenwick" });
    await client.events.waitForOpcode("SMSG_CREATURE_QUERY_RESPONSE", { timeout: 2000 });
    await Bun.sleep(20);
    await run(client, (opcode) => stub.actions.filter((a) => a.opcode === opcode).map((a) => String(a.payload)), stub);
  } finally {
    client.close();
    await stub.stop();
  }
}
const GROUP = (leaderGuid: string) =>
  frame("SMSG_GROUP_LIST", { groupType: 0, left: false, raid: false, subGroup: 0, memberFlags: 0, roles: 0, groupGuid: "1", counter: 1, leaderGuid, members: [{ name: "Ally", guid: MATE, online: true, subGroup: 0, flags: 0, roles: 0 }] });
const newWorld = () => frame("SMSG_NEW_WORLD", { map: 559, x: 1, y: 2, z: 3, o: 0 });
/** The queue's bytes, as the status packet had them: size, mark, list id, tail. */
const PORT = `03${"0e"}${le(6n, 4)}${le(0x1f90n, 2)}`;

describe("joinArena, acceptArena, leaveArena", () => {
  test("a join sends the battlemaster, the bracket and whether the party comes, and answers on the queue's status", async () => {
    await atMaster({ CMSG_BATTLEMASTER_JOIN_ARENA: () => [status(WAITING)] }, async (c, sent) => {
      expect(await c.joinArena(CREATURE_GUID, { size: 3 })).toMatchObject({ ok: true, status: "queued", arena: { phase: "waiting", size: 3 } });
      expect(await c.joinArena(CREATURE_GUID, { size: 5, group: true })).toMatchObject({ ok: true });
      expect(sent("CMSG_BATTLEMASTER_JOIN_ARENA")).toEqual([`${le(BigInt(CREATURE_GUID), 8)}010000`, `${le(BigInt(CREATURE_GUID), 8)}020100`]);
    }, [GROUP(SELF_GUID)]);
  });

  test("the server's refusal is told in words, and its silence as silence", async () => {
    await atMaster({ CMSG_BATTLEMASTER_JOIN_ARENA: () => [frame("SMSG_GROUP_JOINED_BATTLEGROUND", { result: -3 })] }, async (c) => {
      expect(await c.joinArena(CREATURE_GUID, { size: 2 })).toEqual({ ok: false, status: "refused", result: -3, hint: `the server refused joinArena: ${arenaJoinText(-3)}` });
      expect(c.drainActionHints()).toHaveLength(1);
    });
    await atMaster({}, async (c) => {
      expect(await c.joinArena(CREATURE_GUID, { size: 2, timeout: 50 })).toMatchObject({ ok: false, status: "no_answer" });
    });
  });

  test("nothing is sent from out of reach, by a member who does not lead, from inside a match, or for a size that is none", async () => {
    const far = selfArrived(21, { x: AT_CREATURE.x + 40, y: AT_CREATURE.y, z: AT_CREATURE.z });
    await atMaster({}, async (c, sent) => {
      expect(await c.joinArena(CREATURE_GUID, { size: 3 })).toMatchObject({ ok: false, status: "too_far" });
      expect(sent("CMSG_BATTLEMASTER_JOIN_ARENA")).toEqual([]);
    }, [far]);
    await atMaster({}, async (c, sent) => {
      expect(await c.joinArena(CREATURE_GUID, { size: 3, group: true })).toMatchObject({ ok: false, status: "not_leader" });
      await expect(c.joinArena(CREATURE_GUID, { size: 4 as never })).rejects.toThrow(/pass \{ size \} as 2, 3 or 5/);
      expect(sent("CMSG_BATTLEMASTER_JOIN_ARENA")).toEqual([]);
    }, [GROUP(MATE)]);
    await atMaster({}, async (c, sent) => {
      expect(await c.joinArena(CREATURE_GUID, { size: 3 })).toMatchObject({ ok: false, status: "in_match" });
      expect(sent("CMSG_BATTLEMASTER_JOIN_ARENA")).toEqual([]);
    }, [status(inMatch({}))]);
  });

  test("accepting gives the queue's bytes back with 1 and waits for the map; declining gives them with 0", async () => {
    await atMaster({ CMSG_BATTLEFIELD_PORT: () => [newWorld(), status(inMatch({ elapsedMs: 1000 }))] }, async (c, sent) => {
      expect(await c.acceptArena()).toMatchObject({ ok: true, status: "entered" });
      expect(sent("CMSG_BATTLEFIELD_PORT")).toEqual([`${PORT}01`]);
    }, [status(INVITED)]);
    await atMaster({ CMSG_BATTLEFIELD_PORT: () => [status(EMPTY)] }, async (c, sent) => {
      expect(await c.leaveArena()).toEqual({ ok: true, status: "left_queue" });
      expect(sent("CMSG_BATTLEFIELD_PORT")).toEqual([`${PORT}00`]);
      expect(await c.leaveArena()).toMatchObject({ ok: false, status: "not_in_arena" });
      expect(await c.acceptArena()).toMatchObject({ ok: false, status: "not_invited" });
      expect(sent("CMSG_BATTLEFIELD_PORT")).toHaveLength(1);
    }, [status(INVITED)]);
  });

  test("a match is left by its own opcode; in combat only once it is over", async () => {
    const fighting = frame("SMSG_UPDATE_OBJECT", { blocks: 1, objects: [{ update: "values", guid: SELF_GUID, self: true, fields: { unitFlags: 0x80000 } }] });
    await atMaster({ CMSG_LEAVE_BATTLEFIELD: () => [newWorld()] }, async (c, sent, stub) => {
      expect(await c.leaveArena()).toMatchObject({ ok: false, status: "in_combat" });
      expect(sent("CMSG_LEAVE_BATTLEFIELD")).toEqual([]);
      stub.push(JSON.stringify(status(inMatch({ elapsedMs: 200_000, closesInMs: 120_000 }))));
      await Bun.sleep(50);
      expect(await c.leaveArena()).toEqual({ ok: true, status: "left_match" });
      expect(sent("CMSG_LEAVE_BATTLEFIELD")).toEqual([PORT]);
    }, [status(inMatch({ elapsedMs: 90_000 })), fighting]);
  });
});
