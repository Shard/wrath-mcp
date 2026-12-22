/**
 * The key the client compares after every event is what the quest log itself
 * reads, for any fields.
 */
import { expect, test } from "bun:test";
import { questLogKey, StateCache, type Observed } from "../src/state";

test("the quest log's key is the log's ids and completion, slot by slot", () => {
  const state = new StateCache();
  const fields = state.self.fields as Map<string, Observed<number>>;
  const fromLog = (): string => state.questLog.map((q) => `${q.questId}:${q.complete ? 1 : 0}`).join(",");
  let n = 7;
  const next = (below: number): number => (n = (n * 48271) % 2147483647) % below;
  for (let i = 0; i < 2000; i++) {
    const key = `quest${next(27)}${["Id", "State", "CountsLo"][next(3)]}`;
    if (next(5) === 0) fields.delete(key);
    else fields.set(key, { value: next(4), seq: i, ts: i });
    expect(questLogKey(fields)).toBe(fromLog());
  }
  expect(fromLog()).not.toBe("");
});
