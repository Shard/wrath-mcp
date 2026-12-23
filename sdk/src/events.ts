/**
 * The typed event stream over `GET /events?token=...`.
 *
 * Three things this owns:
 *   - decoding frames into `GameEvent`s (protocol.ts does the schema work);
 *   - delivery: listeners, `waitFor`, and an `AsyncIterable` view;
 *   - continuity: `seq` is a per-session counter, so a reconnect that skipped
 *     events is detectable, and is surfaced as an explicit `stream_gap` event
 *     rather than being papered over. The state cache is only as trustworthy as
 *     the stream it was fed, so a gap has to be visible in-band.
 *
 * Buffering matters more than it looks. `POST /session` blocks for the whole
 * login handshake, which means the login events arrive while the caller is
 * awaiting the HTTP response. `waitFor` therefore searches the retained buffer
 * *before* waiting for future events.
 */

import {
  parseEventFrame,
  type GameEvent,
  type KnownEvent,
  type KnownOpcode,
} from "./protocol";
import { settleOnLaterTurns } from "./turn";

/** Opcode of a gap marker. Lowercase, so it can never collide with an `SMSG_*`. */
export const STREAM_GAP = "stream_gap";
/** Opcode of a frame the SDK could not read at all. */
export const STREAM_ERROR = "stream_error";

/**
 * The module's walk-time estimate for a move, `etaMs` on `WB_MOVE_PROGRESS` and
 * `WB_MOVE_RESULT` (module/PROTOCOL.md, move_to, "Walk time"), lifted off the
 * event as it is ingested and kept here against the event object. It is the
 * SDK's own input to `moveTo`'s budget note and nothing else: no event the
 * buffer, a listener, a wait or `recent()` hands out carries it, no schema
 * types it, and `moveEtaMs` is not exported from the package.
 */
const moveEtas = new WeakMap<object, number>();
const ETA_OPCODES: ReadonlySet<string> = new Set(["WB_MOVE_PROGRESS", "WB_MOVE_RESULT"]);

function liftMoveEta(event: StreamEvent): void {
  if (!ETA_OPCODES.has(event.opcode)) return;
  const data = event.data as Record<string, unknown> | null | undefined;
  if (data === null || typeof data !== "object" || !("etaMs" in data)) return;
  const eta = data.etaMs;
  delete data.etaMs;
  if (typeof eta === "number" && Number.isFinite(eta) && eta > 0) moveEtas.set(event, eta);
}

/** The walk-time estimate (ms) the module put on this move event, if it put one. SDK-internal. */
export function moveEtaMs(event: StreamEvent | undefined): number | undefined {
  return event === undefined ? undefined : moveEtas.get(event);
}

/**
 * Opcodes delivered to listeners, waits and consumers but not retained in the
 * buffer `recent()` and a wait's lookback read. A party member out of sight
 * sends its party frame about twice a second while it walks, plus one for
 * each regen tick and hit; four of them would push half of the 500 retained
 * events out in under a minute and with them the chat lines `waitForChat`
 * looks back over. The state cache folds every one (`group().members[i].stats`
 * keeps the latest values), and the runner's event window treats them as
 * ambient (operator decision, Mark, 2026-10-21). A creature's threat list
 * comes the same way, about once a second for each creature fighting in
 * range, and so does a world state's change, about three a second for each
 * moving capture-point slider in an outdoor PvP zone; the cache folds both
 * (a unit's `threat`, `self.worldStates`). The threat list's removal and
 * clear, and the zone's initial world states, are kept. A spell modifier's
 * total comes one packet per family bit, tens at a login; the cache folds each
 * into the cooldowns it works out.
 */
const UNRETAINED_OPCODES: ReadonlySet<string> = new Set([
  "SMSG_PARTY_MEMBER_STATS",
  "SMSG_PARTY_MEMBER_STATS_FULL",
  "SMSG_THREAT_UPDATE",
  "SMSG_HIGHEST_THREAT_UPDATE",
  "SMSG_UPDATE_WORLD_STATE",
  "SMSG_SET_FLAT_SPELL_MODIFIER",
  "SMSG_SET_PCT_SPELL_MODIFIER",
]);

const STREAM_GAP_ID = -1;
const STREAM_ERROR_ID = -2;

/**
 * Events between `fromSeq` and `toSeq` (inclusive) were never delivered to this
 * SDK — almost always a reconnect across a socket drop. Its own `seq` is the
 * seq of the first event that *did* arrive after the hole, so it sorts into
 * place in the stream.
 */
export interface StreamGapEvent {
  readonly seq: number;
  readonly opcode: typeof STREAM_GAP;
  readonly opcodeId: typeof STREAM_GAP_ID;
  readonly ts: number;
  readonly synthetic: true;
  readonly data: { readonly fromSeq: number; readonly toSeq: number; readonly missing: number };
}

/** A frame arrived but was not a readable event envelope. Never dropped silently. */
export interface StreamErrorEvent {
  readonly seq: number;
  readonly opcode: typeof STREAM_ERROR;
  readonly opcodeId: typeof STREAM_ERROR_ID;
  readonly ts: number;
  readonly synthetic: true;
  readonly data: { readonly message: string; readonly frame: string };
}

/** Anything the stream delivers: a real event, or an SDK-generated marker. */
export type StreamEvent = GameEvent | StreamGapEvent | StreamErrorEvent;

/** Opcode -> event type, for the `on`/`once` overloads. */
export type EventByOpcode = { [K in KnownOpcode]: Extract<KnownEvent, { opcode: K }> } & {
  [STREAM_GAP]: StreamGapEvent;
  [STREAM_ERROR]: StreamErrorEvent;
};

export type Unsubscribe = () => void;

export interface EventStreamOptions {
  /** Full websocket URL, e.g. `ws://worldserver:8086/events`. */
  url: string;
  token: string;
  /**
   * The credential for the upgrade's `Authorization: Bearer` header
   * (PROTOCOL.md, "Authentication"): the lease secret issued for `token`, or
   * the operator's port secret. Undefined sends no header, which the module
   * refuses with 401 — only a stub or a pre-auth module accepts that.
   */
  secret?: string;
  /**
   * How many events to retain for `waitFor`/`recent`. Default 500. The party
   * frame packets (`SMSG_PARTY_MEMBER_STATS`, `_FULL`), the threat list
   * updates (`SMSG_THREAT_UPDATE`, `SMSG_HIGHEST_THREAT_UPDATE`) and world
   * state changes (`SMSG_UPDATE_WORLD_STATE`) are never retained: listeners
   * and waits see them as they arrive, and the state cache keeps them.
   */
  bufferSize?: number;
  /** First seq expected on a fresh session. Default 0 (the module starts there). */
  expectFromSeq?: number;
  /** Reconnect after an unexpected close. Default true. */
  reconnect?: boolean;
  /** Backoff bounds in ms. Defaults 250 / 5000. */
  reconnectMinDelayMs?: number;
  reconnectMaxDelayMs?: number;
  /**
   * Per-attempt bound on the WebSocket handshake, in ms. Default 5000.
   *
   * The reconnect ladder only reschedules on close or error, so without this a
   * handshake that stalls in `CONNECTING` never fails and never retries — one
   * stuck TCP/WS connect silently consumes the caller's whole wait budget. At
   * expiry the pending socket is closed and the attempt counts as failed, which
   * advances the backoff ladder. Kept well under `waitFor`'s 10000ms default so
   * a stall inside a wait still gets a retry before the wait gives up.
   */
  connectTimeoutMs?: number;
  /** Injectable for tests; defaults to the global. */
  webSocketImpl?: typeof WebSocket;
  now?: () => number;
}

/** Options for `EventStream.connect()`. */
export interface ConnectStreamOptions {
  /**
   * Ask the module for the reattach replay on the socket this call opens
   * (module/PROTOCOL.md, "/events"): the `WB_SESSION_STATE` then marks
   * `replay: true` and is followed by everything a connected client holds,
   * closed by `WB_REPLAY_DONE`. For a caller whose cache holds nothing — a
   * restarted sandbox child, a resumed run. Ignored while the stream is
   * already open; never set by the stream's own reconnects.
   */
  replay?: boolean;
}

export interface WaitForOptions {
  /** Reject with `EventTimeoutError` after this many ms. Default 10000. */
  timeout?: number;
  /** Only consider events with `seq >= sinceSeq`. Default: consider all. */
  sinceSeq?: number;
  /**
   * Only consider events ingested at *exactly* this session epoch (see
   * `EventStream.epoch`). The guard for per-session correlation ids (`moveId`,
   * `seq`) that restart when the module recreates the session: a stale buffered
   * event from a previous session can carry the same id as a fresh request —
   * and, in the other direction, a *later* session's event can carry the same
   * id as a request left pending across a teardown/recreate. An exact match
   * excludes both; the pending waiter then times out, which is the honest
   * answer (the session that issued the request never produced the event).
   */
  epoch?: number;
  /**
   * Only consider events ingested at or after this session epoch. A one-sided
   * floor: it excludes earlier sessions' events but still admits *later*
   * sessions', so it is the wrong guard for per-session correlation ids — use
   * `epoch` for those. Kept for waits that mean "anything from this boundary
   * on", where later epochs are legitimately acceptable.
   */
  sinceEpoch?: number;
  /** Search the retained buffer before waiting. Default true. */
  includeBuffered?: boolean;
  /**
   * What this wait is for, in words (e.g. `WB_MOVE_RESULT for moveId 3`).
   * Rendered into the `EventTimeoutError`, so a timeout says what never
   * arrived instead of just "an event".
   */
  description?: string;
  /**
   * Reject with `EventAbortedError` when this fires. The runner threads the
   * per-snippet signal in by default (`ConnectOptions.signal`), so a wait
   * left behind by an abandoned snippet settles instead of outliving it.
   */
  signal?: AbortSignal;
}

export class EventTimeoutError extends Error {
  override readonly name = "EventTimeoutError";
  /** What was being waited for, when the caller said. */
  readonly waitingFor: string | undefined;
  constructor(
    readonly timeoutMs: number,
    waitingFor?: string,
  ) {
    super(`timed out after ${timeoutMs}ms waiting for ${waitingFor ?? "an event"}`);
    this.waitingFor = waitingFor;
  }
}

/**
 * The wait was cancelled by its `AbortSignal` before anything arrived — the
 * absence of a verdict, like `EventTimeoutError`, never a game outcome.
 * `reason` is whatever the signal was aborted with.
 */
export class EventAbortedError extends Error {
  override readonly name = "EventAbortedError";
  readonly waitingFor: string | undefined;
  /** The timeout the aborted wait was given, when it had one: a sandbox can say it outlasted the snippet. */
  readonly timeoutMs: number | undefined;
  constructor(
    readonly reason: unknown,
    waitingFor?: string,
    timeoutMs?: number,
  ) {
    const why = reason instanceof Error ? reason.message : reason === undefined ? "aborted" : String(reason);
    super(`aborted while waiting for ${waitingFor ?? "an event"}: ${why}`);
    this.waitingFor = waitingFor;
    this.timeoutMs = timeoutMs;
  }
}

/** `url` with no query, fragment or credentials: what an error message may name. */
function withoutQuery(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return url.replace(/[?#].*$/s, "");
  }
}

export class EventStreamClosedError extends Error {
  override readonly name = "EventStreamClosedError";
  constructor(message = "event stream closed") {
    super(message);
  }
}

type AnyHandler = (event: StreamEvent) => void;

/** Tag linking a `once` wrapper back to the handler the caller passed, so `off` can find it. */
const ORIGINAL = Symbol("wrathbench.originalHandler");
type WrappedHandler = AnyHandler & { [ORIGINAL]?: AnyHandler };

/** How a rejected `off` argument is quoted back (rejections say what arrived). */
function describeArg(v: unknown): string {
  if (typeof v === "function") return "a function";
  if (typeof v === "string") return JSON.stringify(v);
  if (v === undefined) return "undefined";
  if (v === null) return "null";
  return `${String(v)} (${typeof v})`;
}

interface Waiter {
  predicate: (event: StreamEvent) => boolean;
  resolve: (event: StreamEvent) => void;
  reject: (err: Error) => void;
  settled: boolean;
}

interface Consumer {
  queue: StreamEvent[];
  notify: (() => void) | undefined;
  done: boolean;
}

/** A caller awaiting `connect()`, with the failed attempts it has sat through so far. */
interface ConnectWaiter {
  resolve: () => void;
  reject: (err: Error) => void;
  failures: number;
}

export class EventStream implements AsyncIterable<StreamEvent> {
  readonly token: string;

  private readonly url: string;
  /**
   * The stream's address as error text names it: the URL without its query,
   * so the session token never reaches an error message, a snippet's result
   * or whatever records it.
   */
  private readonly where: string;
  /** Set by `connect({ replay: true })`, consumed by the next socket opened. */
  private replayOnOpen = false;
  // An ECMAScript private field, not TS `private`: the sandbox shares the
  // ambient client's event stream with snippet code, and a `#`-field is absent
  // from `Object.keys`/`Reflect.ownKeys`/`JSON.stringify`/`Bun.inspect`, so the
  // leased credential cannot be read off `sdk.events` (the client's `#secret`
  // says the same; docs/CONTRACTS.md, the per-token secret scope).
  #secret: string | undefined;
  private readonly bufferSize: number;
  private readonly reconnectEnabled: boolean;
  private readonly minDelay: number;
  private readonly maxDelay: number;
  private readonly connectTimeout: number;
  private readonly WS: typeof WebSocket;
  private readonly now: () => number;

  private socket: WebSocket | undefined;
  private closedByUser = false;
  private readonly connectWaiters = new Set<ConnectWaiter>();
  /** Failed attempts a `connect()` caller sits through before giving up; see `connect`. */
  private readonly connectPatience: number;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  /** Deadline on the attempt currently in `CONNECTING`, if any. */
  private openTimer: ReturnType<typeof setTimeout> | undefined;
  private attempt = 0;

  private readonly buffer: StreamEvent[] = [];
  /** Ingest epoch of each buffered event, in lockstep with `buffer`. */
  private readonly bufferEpochs: number[] = [];
  private readonly opcodeHandlers = new Map<string, Set<AnyHandler>>();
  private readonly anyHandlers = new Set<AnyHandler>();
  private readonly waiters = new Set<Waiter>();
  private readonly consumers = new Set<Consumer>();

  /** seq we expect next. Drives gap detection. */
  private expectedSeq: number;
  private sawAnyEvent = false;
  private gapCount = 0;
  private epochCounter = 0;

  constructor(options: EventStreamOptions) {
    this.token = options.token;
    this.url = `${options.url}?token=${encodeURIComponent(options.token)}`;
    this.where = withoutQuery(options.url);
    this.#secret = options.secret;
    this.bufferSize = options.bufferSize ?? 500;
    this.expectedSeq = options.expectFromSeq ?? 0;
    this.reconnectEnabled = options.reconnect ?? true;
    this.minDelay = options.reconnectMinDelayMs ?? 250;
    this.maxDelay = options.reconnectMaxDelayMs ?? 5000;
    this.connectTimeout = options.connectTimeoutMs ?? 5000;
    this.WS = options.webSocketImpl ?? WebSocket;
    this.now = options.now ?? Date.now;
    // One failed attempt per growing rung of the backoff ladder, plus the one
    // that would first be scheduled at the flat cap. Defaults (250/5000): 6.
    // Bounded so a degenerate min delay of 0 cannot loop.
    let patience = 1;
    while (patience < 32 && this.minDelay * 2 ** (patience - 1) < this.maxDelay) patience++;
    this.connectPatience = patience;
  }

  // ------------------------------------------------------------- lifecycle

  /**
   * Resolves once the socket is open. Rejects only when the stream cannot get
   * there on its own: reconnect is disabled and the attempt failed, or the
   * server stayed unreachable through a whole climb of the backoff ladder
   * (every growing rung, so ~8s of immediate refusals or up to ~38s of stalled
   * handshakes with the defaults).
   *
   * The promise tracks the *stream*, not one attempt: a first handshake that
   * stalls in a loaded container fails its attempt, the ladder retries, and the
   * caller sees the retry's success. Exactly one attempt is ever in flight —
   * `connect()` joins an attempt or pending retry rather than opening a second
   * socket — so calling it again after a rejection is safe and, if the ladder
   * has since brought the stream back, resolves at once.
   *
   * A `connect()` after `close()` reopens the stream. A real client that hangs
   * up can dial again, and the alternative was worse: a snippet that closed
   * this stream (a cleanup loop calling `.close()` on everything closable) left
   * a stream whose `connect()` could only ever reject, so the caller's only
   * honest option was to stop observing for the rest of the run. The reopen
   * carries the ladder's own continuity: `expectedSeq` survives the close, so
   * whatever the module emitted while the socket was down shows up as one
   * `stream_gap` — never a replay, never a silent skip. Two things the close
   * really did end stay ended, because they were the caller's to end: the
   * `waitFor`s it rejected, and the async iterators it finished.
   */
  connect(options: ConnectStreamOptions = {}): Promise<void> {
    // The deliberate reopen: the close is no longer in force, and the next
    // failure ladder starts from its first rung rather than the cap.
    if (this.closedByUser) {
      this.closedByUser = false;
      this.attempt = 0;
    }
    if (this.connected) return Promise.resolve();
    // Asked for by a caller that holds nothing (a restarted sandbox child, a
    // resumed run): the next socket this opens subscribes with `replay=1`,
    // and the module answers it with the reattach replay (PROTOCOL.md,
    // "/events"). The ladder's own reconnects never ask — a live cache
    // wants the plain state frame, not its view dropped and restated.
    if (options.replay === true) this.replayOnOpen = true;
    return new Promise<void>((resolve, reject) => {
      this.connectWaiters.add({ resolve, reject, failures: 0 });
      // A socket in CONNECTING (or CLOSING, whose close will reschedule) or a
      // pending retry already owns the next attempt. Otherwise nothing will
      // try — never started, or reconnect is off and the last attempt failed.
      if (this.socket === undefined && this.reconnectTimer === undefined) this.openSocket();
    });
  }

  get connected(): boolean {
    return this.socket?.readyState === 1;
  }

  /** Number of `stream_gap` events emitted so far. */
  get gaps(): number {
    return this.gapCount;
  }

  /**
   * The current session epoch. Advances whenever the stream detects a session
   * boundary (the module's `seq` restarting) and whenever `advanceEpoch()`
   * marks one explicitly. Capture it before issuing a request and pass it as
   * `waitFor`'s `epoch` to keep a per-session correlation id (`moveId`) from
   * matching an event of any *other* session — a stale buffered result from an
   * earlier one, or a colliding fresh result from a later one.
   */
  get epoch(): number {
    return this.epochCounter;
  }

  /**
   * Mark a session boundary explicitly. Called by the client before
   * `POST /session`, so the boundary exists even if the recreated session's
   * first events never reach this stream (a dropped socket would otherwise
   * delay the seq-restart detection past the next request).
   */
  advanceEpoch(): void {
    this.epochCounter++;
  }

  /**
   * Stop observing: the socket goes, the ladder stops, and the waits and
   * iterators this stream was serving are settled. Not terminal — `connect()`
   * reopens it, keeping the gap accounting (see `connect`).
   */
  close(): void {
    this.closedByUser = true;
    // Before the socket goes: a fake that dispatches `close` synchronously would
    // otherwise settle these as an attempt failure instead of a user close.
    this.rejectConnectWaiters(new EventStreamClosedError());
    if (this.reconnectTimer !== undefined) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.clearOpenTimer();
    this.socket?.close();
    this.socket = undefined;
    for (const w of this.waiters) {
      if (!w.settled) {
        w.settled = true;
        w.reject(new EventStreamClosedError());
      }
    }
    this.waiters.clear();
    for (const c of this.consumers) {
      c.done = true;
      c.notify?.();
    }
  }

  private clearOpenTimer(): void {
    if (this.openTimer !== undefined) clearTimeout(this.openTimer);
    this.openTimer = undefined;
  }

  /**
   * One connect attempt. Its outcome settles the `connect()` waiters through
   * `attemptOpened`/`attemptFailed`; nobody holds a promise on the attempt
   * itself, which is what keeps one attempt's failure from being sticky.
   */
  private openSocket(): void {
    let settled = false;
    // Set by the open deadline below. The deadline already closed this socket
    // and advanced the ladder, so the `close` it provokes must not do either
    // again — otherwise one stalled attempt burns two rungs.
    let timedOut = false;
    // Bun's WebSocket takes request headers as a second-argument option (the
    // WHATWG signature has only protocols there, hence the cast). Custom
    // implementations receive the same object and may ignore it.
    // The replay flag rides this one subscribe and no later one: whether this
    // attempt succeeds or the ladder retries it, the request was made once.
    const url = this.replayOnOpen ? `${this.url}&replay=1` : this.url;
    this.replayOnOpen = false;
    const ws =
      this.#secret === undefined
        ? new this.WS(url)
        : new (this.WS as unknown as new (url: string, init: { headers: Record<string, string> }) => WebSocket)(
            url,
            { headers: { authorization: `Bearer ${this.#secret}` } },
          );
    this.socket = ws;

    // A handshake still pending at the deadline is a failed attempt: close the
    // half-open socket, fail the attempt, and let the ladder move on.
    this.clearOpenTimer();
    this.openTimer = setTimeout(() => {
      this.openTimer = undefined;
      if (settled) return;
      settled = true;
      timedOut = true;
      if (this.socket === ws) this.socket = undefined;
      try {
        ws.close();
      } catch {
        /* a half-open socket that refuses to close is still abandoned here */
      }
      this.attemptFailed(
        new EventStreamClosedError(`connection to ${this.where} did not open within ${this.connectTimeout}ms`),
      );
      this.scheduleReconnect();
    }, this.connectTimeout);

    ws.addEventListener("open", () => {
      this.clearOpenTimer();
      this.attempt = 0;
      if (!settled) {
        settled = true;
        this.attemptOpened();
      }
    });
    ws.addEventListener("message", (ev: MessageEvent) => {
      this.ingest(typeof ev.data === "string" ? ev.data : String(ev.data));
    });
    // A socket this stream has already let go of — `close()` dropped it, and a
    // reopen may since have started a fresh attempt. Its error and its close
    // are not news: counting them would fail somebody else's attempt, and
    // clearing the open deadline would clear the live socket's.
    const abandoned = (): boolean => this.socket !== ws && !timedOut;

    ws.addEventListener("error", () => {
      if (timedOut || abandoned()) return;
      this.clearOpenTimer();
      if (!settled) {
        settled = true;
        this.attemptFailed(new EventStreamClosedError(`failed to connect to ${this.where}`));
      }
    });
    ws.addEventListener("close", () => {
      if (timedOut || abandoned()) return;
      this.clearOpenTimer();
      this.socket = undefined;
      if (!settled) {
        settled = true;
        this.attemptFailed(new EventStreamClosedError(`connection to ${this.where} closed before open`));
      } else if (this.closedByUser || !this.reconnectEnabled) {
        // An open socket dropped and nothing will retry: a caller that joined
        // during CLOSING must not wait for an attempt that never comes.
        this.rejectConnectWaiters(new EventStreamClosedError(`connection to ${this.where} closed`));
      }
      this.scheduleReconnect();
    });
  }

  /** The attempt in flight opened: every `connect()` caller is satisfied. */
  private attemptOpened(): void {
    const waiters = [...this.connectWaiters];
    this.connectWaiters.clear();
    for (const w of waiters) w.resolve();
  }

  /**
   * The attempt in flight failed. A caller gives up when no retry is coming,
   * or once it has sat through `connectPatience` failures — a whole climb of
   * the ladder. The stream itself keeps retrying at the cap regardless; the
   * rejection is the caller's verdict, not the stream's.
   */
  private attemptFailed(err: Error): void {
    const willRetry = this.reconnectEnabled && !this.closedByUser;
    for (const w of [...this.connectWaiters]) {
      w.failures++;
      if (willRetry && w.failures < this.connectPatience) continue;
      this.connectWaiters.delete(w);
      w.reject(
        w.failures > 1
          ? new EventStreamClosedError(`${err.message} (${w.failures} attempts; the stream keeps retrying)`)
          : err,
      );
    }
  }

  private rejectConnectWaiters(err: Error): void {
    const waiters = [...this.connectWaiters];
    this.connectWaiters.clear();
    for (const w of waiters) w.reject(err);
  }

  private scheduleReconnect(): void {
    if (this.closedByUser || !this.reconnectEnabled) return;
    if (this.reconnectTimer !== undefined) return;
    const delay = Math.min(this.maxDelay, this.minDelay * 2 ** this.attempt++);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.closedByUser) return;
      this.openSocket();
    }, delay);
  }

  // -------------------------------------------------------------- ingestion

  /**
   * Feed one raw frame. Public so a replay harness (and the tests) can drive a
   * stream without a socket.
   */
  ingest(frame: string): void {
    const parsed = parseEventFrame(frame);
    if (!parsed.ok) {
      this.emit({
        seq: this.expectedSeq,
        opcode: STREAM_ERROR,
        opcodeId: STREAM_ERROR_ID,
        ts: this.now(),
        synthetic: true,
        data: { message: parsed.error, frame },
      });
      return;
    }
    const event = parsed.event;
    liftMoveEta(event);

    if (!this.sawAnyEvent || event.seq >= this.expectedSeq) {
      if (event.seq > this.expectedSeq) {
        this.emit({
          seq: event.seq,
          opcode: STREAM_GAP,
          opcodeId: STREAM_GAP_ID,
          ts: event.ts,
          synthetic: true,
          data: {
            fromSeq: this.expectedSeq,
            toSeq: event.seq - 1,
            missing: event.seq - this.expectedSeq,
          },
        });
        this.gapCount++;
      }
      this.expectedSeq = event.seq + 1;
    } else {
      // seq went backwards: the session was torn down and recreated under the
      // same token, so the counter restarted. Not a gap; re-baseline, and mark
      // the session boundary so per-session correlation ids cannot leak across.
      this.expectedSeq = event.seq + 1;
      this.epochCounter++;
    }
    this.sawAnyEvent = true;
    this.emit(event);
  }

  private emit(event: StreamEvent): void {
    if (!UNRETAINED_OPCODES.has(event.opcode)) {
      this.buffer.push(event);
      this.bufferEpochs.push(this.epochCounter);
      if (this.buffer.length > this.bufferSize) {
        const drop = this.buffer.length - this.bufferSize;
        this.buffer.splice(0, drop);
        this.bufferEpochs.splice(0, drop);
      }
    }

    for (const h of this.anyHandlers) h(event);
    const set = this.opcodeHandlers.get(event.opcode);
    if (set) for (const h of [...set]) h(event);

    for (const w of [...this.waiters]) {
      if (w.settled) continue;
      let hit = false;
      try {
        hit = w.predicate(event);
      } catch {
        hit = false;
      }
      if (hit) {
        w.settled = true;
        this.waiters.delete(w);
        w.resolve(event);
      }
    }

    for (const c of this.consumers) {
      c.queue.push(event);
      c.notify?.();
    }
  }

  // --------------------------------------------------------------- delivery

  /** Events retained in the buffer, oldest first. */
  recent(limit?: number): StreamEvent[] {
    return limit === undefined ? [...this.buffer] : this.buffer.slice(-limit);
  }

  on<K extends keyof EventByOpcode>(opcode: K, handler: (event: EventByOpcode[K]) => void): Unsubscribe;
  on(opcode: string, handler: (event: StreamEvent) => void): Unsubscribe;
  on(opcode: string, handler: (event: never) => void): Unsubscribe {
    const h = handler as AnyHandler;
    // "*" has exactly one reading (every event): route it to onAny instead of
    // registering under a literal opcode that can never fire.
    if (opcode === "*") return this.onAny(h);
    let set = this.opcodeHandlers.get(opcode);
    if (!set) {
      set = new Set();
      this.opcodeHandlers.set(opcode, set);
    }
    set.add(h);
    return () => {
      set.delete(h);
    };
  }

  /** Every event, in arrival order. */
  onAny(handler: (event: StreamEvent) => void): Unsubscribe {
    this.anyHandlers.add(handler);
    return () => {
      this.anyHandlers.delete(handler);
    };
  }

  once<K extends keyof EventByOpcode>(opcode: K, handler: (event: EventByOpcode[K]) => void): Unsubscribe;
  once(opcode: string, handler: (event: StreamEvent) => void): Unsubscribe;
  once(opcode: string, handler: (event: never) => void): Unsubscribe {
    const h = handler as unknown as AnyHandler;
    const wrapper: AnyHandler = (event: StreamEvent) => {
      off();
      h(event);
    };
    // So `off(opcode, handler)` can find the wrapper by the handler the caller
    // actually passed to `once` — otherwise removal would silently miss.
    (wrapper as WrappedHandler)[ORIGINAL] = h;
    const off = this.on(opcode, wrapper);
    return off;
  }

  /**
   * Remove a handler registered with `on` (or `once`) for one opcode.
   *
   * The unsubscribe function `on` returns is still the primary way to detach —
   * this is the symmetrical spelling models reach for out of EventEmitter habit
   * (21 uncaught `events.off is not a function` in one 2026-08-22 run), and it
   * removes exactly the same registration. Returns whether a handler was found:
   * removing something already gone is a no-op, not an error. Wrong arguments
   * are an error: a silently ignored call is the forbidden outcome.
   */
  off<K extends keyof EventByOpcode>(opcode: K, handler: (event: EventByOpcode[K]) => void): boolean;
  off(opcode: string, handler: (event: StreamEvent) => void): boolean;
  off(opcode: string, handler: (event: never) => void): boolean {
    if (typeof opcode !== "string" || typeof handler !== "function") {
      throw new TypeError(
        `events.off(opcode, handler): received (${describeArg(opcode)}, ${describeArg(handler)}), ` +
          'expected an opcode string and the handler you passed to on(), e.g. events.off("SMSG_CHAT", h). ' +
          "For onAny(), call the unsubscribe function it returned.",
      );
    }
    const h = handler as unknown as AnyHandler;
    if (opcode === "*") return this.anyHandlers.delete(h);
    const set = this.opcodeHandlers.get(opcode);
    if (!set) return false;
    if (set.delete(h)) return true;
    // A `once` registration is a wrapper around the caller's function.
    for (const candidate of set) {
      if ((candidate as WrappedHandler)[ORIGINAL] === h) return set.delete(candidate);
    }
    return false;
  }

  /**
   * Resolve with the first event matching `predicate`.
   *
   * Searches the retained buffer first (see the note at the top of this file):
   * a `waitFor` issued after `POST /session` returned must still be able to see
   * the login events that arrived during the call.
   */
  waitFor(predicate: (event: StreamEvent) => boolean, options: WaitForOptions = {}): Promise<StreamEvent> {
    const { timeout = 10_000, sinceSeq, epoch, sinceEpoch, includeBuffered = true, description, signal } = options;
    // A live event is always tested at its own epoch: `emit` runs synchronously
    // inside `ingest`, after any epoch bump, so `epochCounter` is exact here.
    const matches = (e: StreamEvent): boolean =>
      (sinceSeq === undefined || e.seq >= sinceSeq) &&
      (epoch === undefined || this.epochCounter === epoch) &&
      (sinceEpoch === undefined || this.epochCounter >= sinceEpoch) &&
      predicate(e);

    if (includeBuffered) {
      // Buffered events were ingested at earlier epochs; test the recorded one.
      const idx = this.buffer.findIndex(
        (e, i) =>
          (epoch === undefined || (this.bufferEpochs[i] ?? this.epochCounter) === epoch) &&
          (sinceEpoch === undefined || (this.bufferEpochs[i] ?? this.epochCounter) >= sinceEpoch) &&
          (sinceSeq === undefined || e.seq >= sinceSeq) &&
          predicate(e),
      );
      if (idx >= 0) return Promise.resolve(this.buffer[idx] as StreamEvent);
    }
    if (signal?.aborted) return Promise.reject(new EventAbortedError(signal.reason, description, timeout));

    return new Promise<StreamEvent>((resolve, reject) => {
      const waiter: Waiter = { predicate: matches, resolve: () => {}, reject: () => {}, settled: false };
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer);
        this.waiters.delete(waiter);
        signal?.removeEventListener("abort", onAbort);
      };
      waiter.resolve = (e) => {
        cleanup();
        resolve(e);
      };
      waiter.reject = (err) => {
        cleanup();
        reject(err);
      };
      function onAbort() {
        if (waiter.settled) return;
        waiter.settled = true;
        waiter.reject(new EventAbortedError(signal?.reason, description, timeout));
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => {
        if (waiter.settled) return;
        waiter.settled = true;
        waiter.reject(new EventTimeoutError(timeout, description));
      }, timeout);
      this.waiters.add(waiter);
    });
  }

  /** Wait for the next event with this opcode. */
  waitForOpcode<K extends keyof EventByOpcode>(
    opcode: K,
    options?: WaitForOptions,
  ): Promise<EventByOpcode[K]> {
    return this.waitFor((e) => e.opcode === opcode, {
      description: `a ${String(opcode)} event`,
      ...options,
    }) as Promise<EventByOpcode[K]>;
  }

  /**
   * Iterate events from *now* forward. Each iterator is an independent
   * consumer, so two loops both see every event.
   */
  async *[Symbol.asyncIterator](): AsyncIterator<StreamEvent> {
    const consumer: Consumer = { queue: [], notify: undefined, done: false };
    this.consumers.add(consumer);
    try {
      for (;;) {
        while (consumer.queue.length > 0) {
          yield consumer.queue.shift() as StreamEvent;
        }
        if (consumer.done) return;
        await new Promise<void>((resolve) => {
          consumer.notify = () => {
            consumer.notify = undefined;
            resolve();
          };
        });
      }
    } finally {
      this.consumers.delete(consumer);
    }
  }
}

/**
 * `waitFor` as the SDK's own waits call it: a buffered answer resolves in the
 * caller's turn, as it always has (turn.ts, on why the I/O paths keep theirs).
 */
export const waitForInTurn = EventStream.prototype.waitFor;

// A caller's wait the buffer already answers settles on a later turn (turn.ts).
settleOnLaterTurns(EventStream.prototype, ["waitFor", "waitForOpcode"]);
