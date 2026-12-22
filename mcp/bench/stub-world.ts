/**
 * The benchmark's module, in a process of its own so none of its cost is
 * counted: the test suite's stub (`test/fixtures/stub-module.ts`) with a room
 * of units in view (`frames.ts`), pushing frames at the rate it is told over
 * IPC.
 */

import { frame, unitCreate, UNITS } from "./frames";
import { selfCreateFrame, startStubModule } from "../test/fixtures/stub-module";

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
