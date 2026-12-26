/**
 * The dispatch checkpoint must answer Cloudroom well inside its 10 s limit, or the message fails with
 * "did not decide within 10000ms" and no `sendAt`: the work is stranded instead of waiting.
 *
 * Decisions run one at a time (a cap check and the taking of its slot are one step), so under load a
 * slow Cloudroom call, or a queue of starts, pushes every later message past the limit. This gate answers
 * before the limit, every time:
 *
 * - The decision keeps running. Its answer is used if it comes in time; otherwise the message is deferred
 *   with a short, jittered `sendAt` that grows with each deferral in a row (a bounded defer, never "proceed").
 * - One decision per thread at a time: a second attempt for the same thread joins the one still running, so
 *   a late result and a re-asked message never take two slots or run twice. A late answer is not lost: the
 *   work it did (a slot, a held message) is what the next attempt finds, and a lease for a message that was
 *   deferred is the same lease the next attempt rides.
 * - A transient failure (timeout, connection, HTTP 409/5xx) defers the same way. Work no route or paid budget
 *   governs fails open after a few deferrals in a row, as it always did; governed work keeps waiting.
 *
 * Pure of Cloudroom: the clock, the jitter and the timer are injected.
 */
import type { Decision } from './governor.js';

export const DISPATCH_DEADLINE_MS = 6_000;
/** A decision running longer than this is treated as hung: the next ask starts a fresh one instead of joining it. */
export const JOIN_MAX_AGE_MS = 30_000;
export const DEFER_BASE_MS = 5_000;
export const DEFER_MAX_MS = 60_000;

const TRANSIENT = /timed? ?out|timeout|ETIMEDOUT|ECONN\w*|EAI_AGAIN|EPIPE|fetch failed|socket hang up|network|aborted|\b409\b|\b5\d\d\b|temporar|unavailable|busy/i;

/** Whether a failure is the kind that goes away by itself, so the message should be asked again, not failed open at once. */
export function isTransient(err: unknown): boolean {
  const text = err instanceof Error ? `${err.name} ${err.message}` : String(err);
  return TRANSIENT.test(text);
}

/** Wait before deferral number `n` (1 = first): doubling from the base, capped, ±25% jitter. Never below 1 s. */
export function deferMs(n: number, rand: () => number = Math.random, base = DEFER_BASE_MS, max = DEFER_MAX_MS): number {
  const raw = Math.min(max, base * 2 ** Math.max(0, n - 1));
  const jitter = 0.75 + 0.5 * Math.min(1, Math.max(0, rand()));
  return Math.max(1_000, Math.round(Math.min(max, raw * jitter)));
}

export interface GateOptions {
  now: () => number;
  rand?: () => number;
  deadlineMs?: number;
  /** The thread ended while its decision was still running: give back what the late decision took. */
  onLateEnded?: (threadId: string, ended: { gone: boolean; deleted: boolean }) => void | Promise<void>;
  log?: (level: 'info' | 'warn', msg: string) => void;
}

export class DispatchGate {
  private inflight = new Map<string, Promise<Decision>>();
  private deferred = new Map<string, number>();
  private late = 0;
  private endedWhile = new Map<string, { gone: boolean; deleted: boolean }>();
  /** Every decision still running per thread, including a superseded slow one. */
  private live = new Map<string, Set<Promise<Decision>>>();
  private startedAt = new WeakMap<Promise<Decision>, number>();
  /** Decisions whose message has already been deferred. */
  private overdue = new WeakSet<Promise<Decision>>();

  constructor(private readonly o: GateOptions) {}

  /** Decisions still running (tests and status). */
  get running(): number {
    return this.inflight.size;
  }
  /** Decisions that finished after their message was already deferred. */
  get lateCount(): number {
    return this.late;
  }

  /**
   * Answer for `threadId` within the deadline. `work` is started only when no decision for the thread is running.
   */
  async answer(threadId: string, work: () => Promise<Decision>): Promise<Decision> {
    const deadline = this.o.deadlineMs ?? DISPATCH_DEADLINE_MS;
    let task = this.inflight.get(threadId);
    // A decision that has run far too long is hung: joining it would strand the thread for good.
    if (task && this.o.now() - (this.startedAt.get(task) ?? 0) > JOIN_MAX_AGE_MS) {
      this.safeLog('warn', `dispatch for ${threadId} has been deciding for over ${JOIN_MAX_AGE_MS / 1000} s: starting a fresh decision`);
      this.inflight.delete(threadId);
      task = undefined;
    }
    if (!task) {
      const mine: Promise<Decision> = work();
      this.startedAt.set(mine, this.o.now());
      (this.live.get(threadId) ?? this.live.set(threadId, new Set()).get(threadId)!).add(mine);
      task = mine;
      this.inflight.set(threadId, mine);
      // Whatever happens, the entry goes away when the work ends; a late answer is counted, never dropped silently.
      mine.then(
        () => this.settled(threadId, mine, true),
        () => this.settled(threadId, mine, false),
      );
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = Symbol('deadline');
    const first = await Promise.race([
      task.then(
        (d) => ({ ok: true as const, d }),
        (err: unknown) => ({ ok: false as const, err }),
      ),
      new Promise<typeof timedOut>((resolve) => {
        timer = setTimeout(() => resolve(timedOut), deadline);
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (first === timedOut) {
      this.overdue.add(task);
      return this.defer(threadId, 'it is still being decided');
    }
    if (first.ok) {
      this.deferred.delete(threadId);
      return first.d;
    }
    if (isTransient(first.err)) {
      this.safeLog('warn', `dispatch for ${threadId} hit a temporary failure (${errText(first.err)}): asking again later`);
      return this.defer(threadId, 'Cloudroom was slow to answer');
    }
    throw first.err;
  }

  /** The thread was archived or deleted: a decision still running must not leave a slot or a waiter behind. */
  noteEnded(threadId: string, ended: { gone: boolean; deleted: boolean }): void {
    if (this.live.get(threadId)?.size) this.endedWhile.set(threadId, ended);
    this.deferred.delete(threadId);
  }

  private settled(threadId: string, task: Promise<Decision>, ok: boolean): void {
    if (this.inflight.get(threadId) === task) this.inflight.delete(threadId);
    // The thread is gone, so nothing it took can ever run, whether the decision was late or not. Every decision that ends
    // while the thread is marked gone releases (a superseded hung one too); the mark clears when none is left running.
    const ended = this.endedWhile.get(threadId);
    if (ended) {
      this.safeLog('info', `dispatch for ${threadId} finished after the thread was archived or deleted: releasing what it took`);
      // A release or a logger that throws (even synchronously) must never become an unhandled rejection.
      void (async () => this.o.onLateEnded?.(threadId, ended))().catch((err: unknown) => this.safeLog('warn', `releasing ${threadId} after a late decision failed: ${errText(err)}`));
    }
    const left = this.live.get(threadId);
    left?.delete(task);
    if (!left?.size) {
      this.live.delete(threadId);
      this.endedWhile.delete(threadId);
    }
    if (this.overdue.has(task)) {
      this.late++;
      this.safeLog('info', `dispatch for ${threadId} finished after its message was deferred (${ok ? 'answer kept as state, asked again' : 'failed'})`);
    }
  }

  private safeLog(level: 'info' | 'warn', text: string): void {
    try {
      this.o.log?.(level, text);
    } catch {
      // a logger that throws must not break a decision
    }
  }

  private defer(threadId: string, why: string): Decision {
    const n = (this.deferred.get(threadId) ?? 0) + 1;
    this.deferred.set(threadId, n);
    const wait = deferMs(n, this.o.rand);
    return { action: 'wait', reason: `Optimus: ${why}; not started, asking again in ${Math.round(wait / 1000)} s`, sendAt: this.o.now() + wait };
  }

  /** A message that went through (or ended) clears its thread's run of deferrals. */
  clear(threadId: string): void {
    this.deferred.delete(threadId);
  }
}

function errText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 120);
}

/** The same Cloudroom call, but it gives up after `ms` (a hung call must not hold up every decision behind it). */
export function withTimeout<T>(call: () => Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
    Promise.resolve().then(call).then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/**
 * A port whose reads on the decision path give up after 4 s instead of hanging. Changes (a thread move, a stop) are
 * never cut short: a call that timed out could still be applied afterwards, leaving a slot and an account out of step
 * with the thread. A slow change defers the message through the gate instead.
 */
/** The provider read asks every machine and runs only in the background: a slow laptop took 31 s (Dec 26), so it has its own limit. */
const PROVIDERS_MS = 30_000;

export function boundPort<P extends object>(port: P, readMs = 4_000, providersMs = PROVIDERS_MS): P {
  const reads = new Set(['threadStatus', 'tokenCounters', 'threadCatalog', 'models', 'providers', 'contextUsage']);
  return new Proxy(port, {
    get(target, key, receiver) {
      const v = Reflect.get(target, key, receiver) as unknown;
      if (typeof v !== 'function' || typeof key !== 'string' || !reads.has(key)) return v;
      return (...args: unknown[]) => withTimeout(() => (v as (...a: unknown[]) => Promise<unknown>).apply(target, args), key === 'providers' ? providersMs : readMs, key);
    },
  });
}
