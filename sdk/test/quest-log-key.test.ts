/**
 * After every event the client asks whether the quest log changed, by a key
 * read from the fields (`questLogKey`) where it once built `state.questLog`.
 * The two are held together here: same key, and the same queries sent, at the
 * same event, frame by frame.
 *
 * Only a create or a values block of our own character writes a quest slot,
 * and only a replay's create clears one (`StateCache.applyCreate`,
 * `mergeFields`), so those are walked by hand; every other fixture frame is
 * then folded over a log with quests in it.
 */
import { expect, test } from "bun:test";
import { WrathClient } from "../src/client";
import { questLogKey, StateCache, type Observed, type QuestLogEntry } from "../src/state";
import * as fixtures from "./fixtures";

/** The check as it was. */
const builtKey = (log: readonly QuestLogEntry[]): string => log.map((q) => `${q.questId}:${q.complete ? 1 : 0}`).join(",");

interface Tracker {
  state: StateCache;
  questLogKey: string | undefined;
  questQueried: Set<number>;
  multipleTimer: ReturnType<typeof setTimeout> | undefined;
  trackQuestLog: () => void;
  fireAndForget: (body: { action: string }) => void;
}

/** A client that sends nothing: each event answers what the check decided, its template queries and whether it owes a marker refresh. */
function client(before: boolean): (frame: object) => { key: string; sent: unknown[]; refresh: boolean } {
  const c = new WrathClient({ baseUrl: "http://127.0.0.1:9", token: "t", secret: "s" });
  const t = c as unknown as Tracker;
  let sent: unknown[] = [];
  t.fireAndForget = (body) => void sent.push(body);
  if (before) {
    t.trackQuestLog = () => {
      const log = t.state.questLog;
      const key = builtKey(log);
      if (key === t.questLogKey) return;
      const first = t.questLogKey === undefined;
      t.questLogKey = key;
      const inLog = new Set(log.map((q) => q.questId));
      for (const id of t.questQueried) if (!inLog.has(id)) t.questQueried.delete(id);
      for (const id of inLog) {
        if (t.questQueried.has(id)) continue;
        t.questQueried.add(id);
        if (!t.state.quests.has(id)) t.fireAndForget({ action: "quest_query", questId: id } as { action: string });
      }
      if (first || t.multipleTimer !== undefined) return;
      t.multipleTimer = setTimeout(() => {}, 0);
    };
  }
  return (frame) => {
    sent = [];
    c.events.ingest(JSON.stringify(frame));
    const refresh = t.multipleTimer !== undefined;
    clearTimeout(t.multipleTimer);
    t.multipleTimer = undefined;
    expect(questLogKey(t.state.self.fields)).toBe(builtKey(t.state.questLog));
    return { key: t.questLogKey ?? "never", sent, refresh };
  };
}

function pair(): (frame: object) => { key: string; sent: unknown[]; refresh: boolean } {
  const [now, before] = [client(false), client(true)];
  return (frame) => {
    const a = now(frame);
    expect([frame, a]).toEqual([frame, before(frame)]);
    return a;
  };
}

const SELF = fixtures.SELF_GUID;
const objects = (seq: number, ...blocks: object[]): object => ({ seq, opcode: "SMSG_UPDATE_OBJECT", opcodeId: 169, ts: 1_700_000_000_000 + seq, data: { blocks: blocks.length, objects: blocks } });
const values = (fields: object, guid: string = SELF): object => ({ update: "values", guid, fields });
const create = (fields: object): object => ({ ...fixtures.selfCreate.data.objects[0]!, fields: { ...fixtures.selfCreate.data.objects[0]!.fields, ...fields } });
const replay = (seq: number): object => ({
  seq, opcode: "WB_SESSION_STATE", opcodeId: 65_000, ts: 1_700_000_000_000 + seq,
  data: { character: "Fenwick", guid: SELF, inWorld: true, map: 0, x: 1, y: 2, z: 3, o: 0, level: 1, replay: true },
});

test("frame by frame, whatever changes the log is seen by both checks, and nothing else is", () => {
  const fold = pair();
  const steps: [string, object, string, number, boolean][] = [
    // what, the frame, the key after it, the templates asked for, a marker refresh owed
    ["login: our own create, a quest in it", objects(0, create({ quest0Id: 11 })), "11:0", 1, false],
    ["accepted", objects(1, values({ quest3Id: 12, quest3State: 0, quest3CountsLo: 0 })), "11:0,12:0", 1, true],
    ["a counter", objects(2, values({ quest3CountsLo: 2, quest3CountsHi: 1, quest3Time: 9 })), "11:0,12:0", 0, false],
    ["the complete bit", objects(3, values({ quest3State: 1 })), "11:0,12:1", 0, true],
    ["another state bit beside it", objects(4, values({ quest3State: 3 })), "11:0,12:1", 0, false],
    ["failed, not complete", objects(5, values({ quest3State: 2 })), "11:0,12:0", 0, true],
    ["a state ahead of its quest", objects(6, values({ quest24State: 1 })), "11:0,12:0", 0, false],
    ["the last slot's quest, complete by then", objects(7, values({ quest24Id: 13 })), "11:0,12:0,13:1", 1, true],
    ["past the last slot", objects(8, values({ quest25Id: 14 })), "11:0,12:0,13:1", 0, false],
    ["another player's fields", objects(9, values({ quest0Id: 99 }, fixtures.PLAYER_GUID)), "11:0,12:0,13:1", 0, false],
    ["restated as it is", objects(10, values({ quest0Id: 11, quest0State: 0 })), "11:0,12:0,13:1", 0, false],
    ["two blocks of one frame, there and back", objects(11, values({ quest0Id: 0 }), values({ quest0Id: 11 })), "11:0,12:0,13:1", 0, false],
    ["one slot's quest replaced by another", objects(12, values({ quest0Id: 15 })), "15:0,12:0,13:1", 1, true],
    ["moved to another slot", objects(13, values({ quest0Id: 0, quest5Id: 15 })), "12:0,15:0,13:1", 0, true],
    ["turned in or abandoned", objects(14, values({ quest3Id: 0, quest3State: 0 })), "15:0,13:1", 0, true],
    ["back again, asked again", objects(15, values({ quest3Id: 12 })), "12:0,15:0,13:1", 1, true],
    ["a second create with no replay merges", objects(16, create({ quest1Id: 16 })), "16:0,12:0,15:0,13:1", 1, true],
    ["a replay is announced", replay(17), "16:0,12:0,15:0,13:1", 0, false],
    ["and its create is the whole log", objects(18, create({ quest1Id: 16, quest1State: 1 })), "16:1", 0, true],
    ["the log empties", objects(19, values({ quest1Id: 0 })), "", 0, true],
  ];
  for (const [what, frame, key, asked, refresh] of steps) {
    const got = fold(frame);
    const queries = got.sent.filter((b) => (b as { action: string }).action === "quest_query");
    expect([what, got.key, queries.length, got.refresh]).toEqual([what, key, asked, refresh]);
  }
});

test("every fixture frame, over a log with quests in it", () => {
  const isFrame = (v: unknown): v is { seq: number; opcode: string } => typeof v === "object" && v !== null && "opcode" in v && "data" in v;
  const all = Object.values(fixtures).flatMap((v): unknown[] => (Array.isArray(v) ? v : [v])).filter(isFrame);
  const opcodes = new Set(all.map((f) => f.opcode));
  expect(opcodes.size).toBeGreaterThanOrEqual(18);
  const fold = pair();
  fold(objects(1, create({ quest0Id: 11, quest1Id: fixtures.QUEST_ID, quest1State: 1 })));
  let seq = 2;
  for (const f of all) {
    fold({ ...f, seq: seq++ });
    fold(objects(seq++, values({ quest0Id: seq % 3 === 0 ? 0 : 11, quest1State: seq % 2 })));
  }
});

test("any fields at all", () => {
  const state = new StateCache();
  const fields = state.self.fields as Map<string, Observed<number>>;
  let n = 7;
  const next = (below: number): number => (n = (n * 48271) % 2147483647) % below;
  for (let i = 0; i < 2000; i++) {
    const key = `quest${next(27)}${["Id", "State", "CountsLo"][next(3)]}`;
    if (next(5) === 0) fields.delete(key);
    else fields.set(key, { value: next(4), seq: i, ts: i });
    expect(questLogKey(fields)).toBe(builtKey(state.questLog));
  }
  expect(builtKey(state.questLog)).not.toBe("");
});
