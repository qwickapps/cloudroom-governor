/** Priority tiers. Lower number = more important. */
export type Priority = 0 | 1 | 2 | 3;

export const PRIORITY_LABELS: Record<Priority, string> = {
  0: 'P0 director/emergency',
  1: 'P1 interactive',
  2: 'P2 subagent/background',
  3: 'P3 batch/loop',
};

export const ROLES = ['director', 'emergency', 'worker', 'loop'] as const;
export type Role = (typeof ROLES)[number];

/** Roles allowed to draw on the P0 reserved pool. */
export const P0_ROLES: readonly Role[] = ['director', 'emergency'];

export type Machine = 'local' | 'cloud';

export interface ModelPolicy {
  model_id: string;
  display_name: string;
  /** Default room-cli --provider for this model when a request omits it. */
  provider: string;
  /** Value passed to room-cli --model. Null means use model_id. */
  cli_model: string | null;
  max_concurrent: number;
  reserved_slots: number;
  window_seconds: number;
  window_token_budget: number;
  reserved_budget_pct: number;
  min_launch_interval_ms: number;
  /** Utilization at which P2 is paused. */
  p2_pause_pct: number;
  /** Utilization at which P3 is paused. */
  p3_pause_pct: number;
  /** Utilization at which every tier, P0 included, is stopped. */
  hard_stop_pct: number;
  enabled: number;
  updated_at: number;
}

export type PolicyInput = Partial<Omit<ModelPolicy, 'updated_at'>> & { model_id: string };

export interface DispatchRequest {
  projectId: string;
  machine?: Machine;
  provider?: string;
  modelId: string;
  priority: Priority;
  role: Role;
  parentThreadId?: string;
  title?: string;
  prompt: string;
}

export type QueueStatus = 'queued' | 'dispatching' | 'dispatched' | 'cancelled' | 'failed';

export interface QueueRow {
  queue_id: string;
  project_id: string;
  machine: Machine;
  provider: string;
  model_id: string;
  priority: Priority;
  role: Role;
  parent_thread_id: string | null;
  title: string | null;
  prompt: string;
  enqueued_at: number;
  not_before: number;
  attempts: number;
  last_error: string | null;
  resumed_from_thread: string | null;
  status: QueueStatus;
  dispatched_at: number | null;
  thread_id: string | null;
}

export type LeaseStatus = 'starting' | 'running' | 'preempted' | 'released' | 'failed';

export interface LeaseRow {
  lease_id: string;
  queue_id: string;
  thread_id: string | null;
  model_id: string;
  priority: Priority;
  role: Role;
  project_id: string;
  machine: Machine;
  provider: string;
  title: string | null;
  prompt: string;
  parent_thread_id: string | null;
  enqueued_at: number;
  acquired_at: number;
  heartbeat_at: number;
  tokens_seen: number;
  missing_since: number | null;
  usage_final: number;
  status: LeaseStatus;
  released_at: number | null;
  release_reason: string | null;
}

export type EventKind =
  | 'enqueued'
  | 'dispatched'
  | 'spawn_failed'
  | 'gave_up'
  | 'preempted'
  | 'released'
  | 'cancelled'
  | 'recovered'
  | 'policy_updated'
  | 'policy_deleted'
  | 'settings_updated';

export interface GovernorEvent {
  id: number;
  at: number;
  kind: EventKind;
  model_id: string | null;
  queue_id: string | null;
  lease_id: string | null;
  thread_id: string | null;
  priority: number | null;
  detail: string | null;
}
