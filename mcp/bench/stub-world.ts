/**
 * The benchmark's module, in a process of its own so none of its cost is
 * counted: the test suite's stub (`test/fixtures/stub-module.ts`) with a room
 * of units in view, pushing frames at the rate it is told over IPC. The frames
 * are invented and shaped as module/PROTOCOL.md has them; the mix is mostly
 * movement, as a room of creatures is, with health and power updates, a few
 * create and out-of-range blocks and the odd chat line.
 */

import { selfCreateFrame, startStubModule } from "../test/fixtures/stub-module";

type Frame = { opcode: string; opcodeId: number; data: unknown };

const UNITS = 60;
const unitGuid = (i: number): string => String(17365880163140632000n + BigInt(i));
const update = (...objects: unknown[]): Frame => ({ opcode: "SMSG_UPDATE_OBJECT", opcodeId: 0x0a9, data: { blocks: objects.length, objects } });

function unitCreate(i: number): Frame {
  return update({
    update: "create",
    guid: unitGuid(i),
    objectType: "unit",
    moveFlags: 0,
    runSpeed: 7.5,
    pos: { x: -1200 + i, y: 980 + (i % 7), z: 42, o: 1.5 },
    fields: { entry: 90000 + (i % 12), health: 1200, maxHealth: 1200, level: 20, faction: 7, unitFlags: 0, displayId: 111, powerType: 0, power1: 50, maxPower1: 100, race: 0, class: 0, gender: 0 },
  });
}

/** Frame `n` of the stream: of every 20, 13 are movement, 5 values, 1 a unit leaving and coming back, 1 chat. */
function frame(n: number): Frame {
  const i = n % UNITS;
  const k = n % 20;
  if (k < 7) return { opcode: "SMSG_MONSTER_MOVE", opcodeId: 0x0dd, data: { guid: unitGuid(i), pos: { x: -1200 + i, y: 980, z: 42 }, destination: { x: -1200 + i + (n % 9), y: 985, z: 42 }, durationMs: 2000 } };
  if (k < 13) return { opcode: "MSG_MOVE_HEARTBEAT", opcodeId: 0x0ee, data: { guid: unitGuid(i), flags: 1, pos: { x: -1200 + i + (n % 9), y: 980, z: 42, o: 2 } } };
  if (k < 18) return update({ update: "values", guid: unitGuid(i), fields: { health: 1200 - (n % 1000), power1: n % 100 } });
  if (k === 18) return n % 40 === 18 ? update({ update: "outOfRange", guids: [unitGuid(i)] }) : unitCreate((i + UNITS - 20) % UNITS);
  return { opcode: "SMSG_MESSAGECHAT", opcodeId: 0x096, data: { type: 1, language: 7, senderGuid: "8", message: `fixture line ${n}`, chatTag: 0 } };
}

const stub = startStubModule({ onLogin: (s) => [selfCreateFrame(s), ...Array.from({ length: UNITS }, (_, i) => unitCreate(i))] });
let timer: ReturnType<typeof setInterval> | undefined;
let n = 0;

process.on("message", (m: { rate?: number; stop?: boolean }) => {
  clearInterval(timer);
  if (m.rate !== undefined) {
    const from = n;
    const rate = m.rate;
    const t0 = performance.now();
    timer = setInterval(() => {
      for (const due = from + Math.floor(((performance.now() - t0) / 1000) * rate); n < due; n++) stub.push(null, frame(n));
    }, 5);
  }
  if (m.stop === true) process.send!({ sent: n });
});
process.on("disconnect", () => process.exit(0));
process.send!({ baseUrl: stub.baseUrl });
