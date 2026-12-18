import { errMsg, type TickReport, type UsageGovernor } from './governor.js';
import { reconcileLeases, type ReconcileReport } from './reconciler.js';

export interface LoopHealth {
  startedAt: number | null;
  lastLoopAt: number | null;
  lastLoopMs: number | null;
  lastError: string | null;
  lastErrorAt: number | null;
  loops: number;
  roomCliReachable: boolean | null;
}

/**
 * Control loop: reconcile leases, then tick the scheduler, every tick_interval_ms.
 * Unlike the spec's setInterval, a pass never overlaps the previous one, and a failing
 * `thread list` doesn't stop the scheduler from admitting queued work.
 */
export class GovernorDaemon {
  readonly health: LoopHealth = {
    startedAt: null,
    lastLoopAt: null,
    lastLoopMs: null,
    lastError: null,
    lastErrorAt: null,
    loops: 0,
    roomCliReachable: null,
  };
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private stopped = true;
  private lastPrune = 0;

  constructor(private readonly gov: UsageGovernor) {}

  async start(): Promise<void> {
    this.stopped = false;
    this.health.startedAt = this.gov.clock.now();
    try {
      const live = await this.gov.roomCli.listThreads();
      this.health.roomCliReachable = true;
      this.gov.recoverOrphans(live);
    } catch (err) {
      this.health.roomCliReachable = false;
      this.recordError(`startup: ${errMsg(err)}`);
    }
    this.schedule(0);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Run one reconcile + tick pass now. Safe to call while the loop runs. */
  async runOnce(): Promise<{ reconcile: ReconcileReport | null; tick: TickReport }> {
    const t0 = Date.now();
    let reconcile: ReconcileReport | null = null;
    try {
      reconcile = await reconcileLeases(this.gov);
      this.health.roomCliReachable = true;
    } catch (err) {
      this.health.roomCliReachable = false;
      this.recordError(`reconcile: ${errMsg(err)}`);
    }
    const tick = await this.gov.tick();
    const now = this.gov.clock.now();
    if (now - this.lastPrune > 3_600_000) {
      this.gov.prune();
      this.lastPrune = now;
    }
    this.health.loops += 1;
    this.health.lastLoopAt = now;
    this.health.lastLoopMs = Date.now() - t0;
    return { reconcile, tick };
  }

  private schedule(delay: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => void this.loop(), delay);
  }

  private async loop(): Promise<void> {
    if (this.running || this.stopped) return;
    this.running = true;
    try {
      await this.runOnce();
    } catch (err) {
      this.recordError(`loop: ${errMsg(err)}`);
    } finally {
      this.running = false;
      this.schedule(this.gov.settings().tick_interval_ms);
    }
  }

  private recordError(message: string): void {
    this.health.lastError = message;
    this.health.lastErrorAt = this.gov.clock.now();
    console.error(`[usage-governor] ${message}`);
  }
}
