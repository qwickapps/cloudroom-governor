/**
 * Recovery from failed turns: what kind of failure it was, whether to try again, and when.
 *
 * Pure functions; `GovernorCore.turnFailed` applies them. A retry goes back through Cloudroom's
 * `message.dispatch` checkpoint, so the governor admits, paces and moves it like any other start:
 * recovery never adds a second rate limiter or model router.
 */

/** A failed turn, as Cloudroom's `turn.failed` event reports it. */
export interface FailedTurn {
  threadId: string;
  /** The failed turn's request id (a retry's own id when a retry failed). What `threads.retry` takes. */
  requestId: string;
  /** Cloudroom's error category (`connection-failed`, `rate-limit`, ...), or null when it reported none. */
  category: string | null;
  httpStatus: number | null;
  /** The provider's own error code (`cyberPolicy`, `misalignmentPolicyViolation`), or null. */
  providerCode?: string | null;
  /** True: the provider took the input before failing, so a retry continues the turn instead of re-sending it. */
  inputAccepted: boolean;
  /** 1 is the original dispatch, 2 the first retry, and so on. */
  attemptNumber: number;
  /** Why Cloudroom itself ended the turn (`host-daemon-restarted`), or null for provider failures. */
  interruptionReason: string | null;
  /** The turn started before the machine last booted: it may be what took the machine down. */
  turnStartedBeforeBoot: boolean;
}

export type FailureClass = 'rate-limit' | 'transient' | 'restart' | 'stall' | 'context' | 'fatal' | 'refusal' | 'unknown';

export interface FailureVerdict {
  cls: FailureClass;
  /** Try again (subject to the attempt cap and the storm guard). */
  retry: boolean;
  /** At most this many retries for this class; null: the `recovery_max_attempts` setting. */
  maxRetries: number | null;
  /** Compact the thread's context before the retry. */
  compact: boolean;
  /** Plain words for events and the dashboard. */
  why: string;
}

/** The provider or the network failed; the same request is likely to work a little later. */
const TRANSIENT = new Set(['connection-failed', 'stream-disconnected', 'overloaded', 'internal', 'max-output-tokens']);

/**
 * Failures that say the provider or the network is unreachable or overloaded, which count towards
 * marking a provider down. Narrower than TRANSIENT: a reply cut at its output limit
 * (`max-output-tokens`) or an `internal` error is about that request, not the provider.
 */
const OUTAGE = new Set(['connection-failed', 'stream-disconnected', 'overloaded']);

/** Whether a failed turn counts towards a provider outage: OUTAGE categories, or with none, HTTP 5xx or 408. */
export function countsAsOutage(f: FailedTurn): boolean {
  if (f.interruptionReason) return false; // Cloudroom ended the turn itself
  if (f.category) return OUTAGE.has(f.category);
  const h = f.httpStatus;
  return h !== null && (h >= 500 || h === 408);
}

/** Retrying the same request can't help: a person (or a config change) has to step in. */
const FATAL = new Set([
  'unauthorized',
  'billing',
  'bad-request',
  'sandbox',
  'budget-exceeded',
  'max-turns',
  'too-many-failed-attempts',
  'structured-output-retries',
  'thread-rollback-failed',
  'active-turn-not-steerable',
]);

export function classifyFailure(f: FailedTurn): FailureVerdict {
  if (f.interruptionReason === 'host-daemon-restarted') {
    if (f.turnStartedBeforeBoot) {
      // Cloudroom's own advice: a turn that may have taken the machine down is not resumed on its own.
      return { cls: 'restart', retry: false, maxRetries: 0, compact: false, why: 'the machine restarted during this turn, which may have caused it' };
    }
    return { cls: 'restart', retry: true, maxRetries: null, compact: false, why: 'the app restarted during the turn' };
  }
  if (f.interruptionReason === 'provider-turn-idle') {
    // Cloudroom's own idle watchdog stopped a turn that made no progress: a stall, run again.
    return { cls: 'stall', retry: true, maxRetries: null, compact: false, why: 'Cloudroom stopped it after it made no progress' };
  }
  const c = f.category;
  // The provider declined the task (content or cyber policy), which is not a limit: the same provider refuses again.
  // One retry, on another provider (the governor skips the refusing one for this thread).
  if (c === 'policy') return { cls: 'refusal', retry: true, maxRetries: 1, compact: false, why: `the provider refused it${f.providerCode ? ` (${f.providerCode})` : ''}` };
  if (c === 'rate-limit') return { cls: 'rate-limit', retry: true, maxRetries: null, compact: false, why: 'the provider rate-limited it' };
  if (c && TRANSIENT.has(c)) return { cls: 'transient', retry: true, maxRetries: null, compact: false, why: `the provider failed (${c})` };
  if (c === 'context-window-exceeded') return { cls: 'context', retry: true, maxRetries: 1, compact: true, why: 'its context window was full' };
  if (c && FATAL.has(c)) return { cls: 'fatal', retry: false, maxRetries: 0, compact: false, why: `retrying won't help (${c})` };
  // No category: go by the HTTP status when there is one.
  const h = f.httpStatus;
  if (h !== null && (h >= 500 || h === 408)) return { cls: 'transient', retry: true, maxRetries: null, compact: false, why: `the provider failed (HTTP ${h})` };
  if (h === 429) return { cls: 'rate-limit', retry: true, maxRetries: null, compact: false, why: 'the provider rate-limited it (HTTP 429)' };
  if (h === 401 || h === 403) return { cls: 'fatal', retry: false, maxRetries: 0, compact: false, why: `retrying won't help (HTTP ${h})` };
  // Unknown: one more try, then a person looks.
  return { cls: 'unknown', retry: true, maxRetries: 1, compact: false, why: c ? `it failed (${c})` : 'it failed for a reason the provider did not give' };
}

/**
 * Wait before retry number `retry` (1 = the first retry): `base` doubling each time, capped at
 * `max`, with ±20% jitter so threads that failed together don't all come back at once.
 */
export function backoffMs(retry: number, base: number, max: number, rand: () => number = Math.random): number {
  const raw = Math.min(max, base * 2 ** Math.max(0, retry - 1));
  const jitter = 0.8 + 0.4 * Math.min(1, Math.max(0, rand()));
  return Math.round(Math.min(max, raw * jitter));
}
