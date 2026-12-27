/** Priority tiers. Lower number = more important. */
export type Priority = 0 | 1 | 2 | 3;

export const PRIORITIES: readonly Priority[] = [0, 1, 2, 3];

export const PRIORITY_LABELS: Record<Priority, string> = {
  0: 'P0 director/emergency',
  1: 'P1 interactive',
  2: 'P2 subagent/background',
  3: 'P3 automation/loop',
};

export const ROLES = ['director', 'emergency', 'interactive', 'worker', 'loop'] as const;
export type Role = (typeof ROLES)[number];

/** Roles allowed to draw on the P0 reserve. */
export const P0_ROLES: readonly Role[] = ['director', 'emergency'];

export interface ModelPolicy {
  /** Stable policy id, e.g. "local-qwen". */
  id: string;
  display_name: string;
  /** Cloudroom provider id the policy applies to (claude-code, codex, opencode, pi, acp-*, ...). */
  provider: string;
  /** Model the policy applies to. `*` matches every model of the provider; `*` inside matches any text. */
  model_pattern: string;
  max_concurrent: number;
  reserved_slots: number;
  window_seconds: number;
  window_token_budget: number;
  reserved_budget_pct: number;
  min_launch_interval_ms: number;
  /** Utilization at which P2 is held. */
  p2_pause_pct: number;
  /** Utilization at which P3 is held. */
  p3_pause_pct: number;
  /** Utilization at which every non-P0 tier is held, and running P2/P3 threads are stopped. */
  hard_stop_pct: number;
  /**
   * Provider whose account usage windows (5h, weekly, ...) set this policy's budget, read with
   * `bb.sdk.system.usageLimits`. Null: the policy uses its own token budget.
   */
  quota_provider: string | null;
  /**
   * Where the policy's work is spent when it has no account: 'local' (a machine of yours, no
   * quota; a fine fallback). Null: its own token budget, and for an ACP lane an unverified
   * upstream, which runs only when picked and is never a fallback.
   */
  upstream: 'local' | null;
  /**
   * Alternative lanes, in order, for P2/P3/P0 work this policy can't admit: comma-separated
   * `provider` or `provider:model` (e.g. `codex, acp-hermes-agent:custom:qwen4-think:default_model`).
   * Empty: no alternatives; the work waits.
   */
  fallbacks: string;
  enabled: number;
  updated_at: number;
}

export type PolicyInput = Partial<Omit<ModelPolicy, 'updated_at'>> & { id: string };

export type LeaseStatus = 'running' | 'preempting';

export interface LeaseRow {
  thread_id: string;
  policy_id: string;
  priority: Priority;
  role: Role;
  acquired_at: number;
  status: LeaseStatus;
  preempt_requested_at: number | null;
  preempted_for: string | null;
  missing_since: number | null;
}

export interface ThreadClassRow {
  thread_id: string;
  policy_id: string | null;
  priority: Priority;
  role: Role;
  source: string;
  title: string | null;
  project_id: string | null;
  provider: string | null;
  model: string | null;
  first_seen_at: number;
  pinned: number;
  host_id: string | null;
  preset: string | null;
  priority_reason: string | null;
}

export interface WaiterRow {
  thread_id: string;
  policy_id: string;
  priority: Priority;
  role: Role;
  first_seen_at: number;
  last_asked_at: number;
  reason: string;
  send_at: number | null;
}

export type EventKind =
  | 'admitted'
  | 'held'
  | 'preempted'
  | 'resumed'
  | 'released'
  | 'rate_limited'
  | 'policy_updated'
  | 'policy_deleted'
  | 'settings_updated'
  | 'priority_set'
  | 'stop_failed'
  | 'resume_failed'
  | 'resume_deferred'
  | 'hard_stop'
  | 'quota_unavailable'
  | 'quota_paused'
  | 'rerouted'
  | 'reroute_stuck'
  | 'returned'
  | 'reroute_failed'
  | 'no_lane'
  | 'auto_policy'
  | 'lane_manual'
  | 'preset_set'
  | 'preset_updated'
  | 'reserved'
  | 'reserve_released'
  | 'retry_scheduled'
  | 'recovery_escalated'
  | 'context_give_up'
  | 'change_proposed'
  | 'change_applied'
  | 'change_undone'
  | 'change_discarded'
  | 'moved_by_hand'
  | 'stall_restarted'
  | 'stall_escalated'
  | 'stall_left'
  | 'silent_stall'
  | 'director_stalled'
  | 'host_busy'
  | 'host_ok'
  | 'lane_closed'
  | 'provider_down'
  | 'provider_up';

export interface GovernorEvent {
  id: number;
  at: number;
  kind: EventKind;
  policy_id: string | null;
  thread_id: string | null;
  priority: number | null;
  detail: string | null;
}
