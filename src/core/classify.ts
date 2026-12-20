import type { GovernorSettings } from './settings.js';
import { P0_ROLES, ROLES, type Priority, type Role } from './types.js';

export interface ClassifyInput {
  parentThreadId: string | null;
  originPluginId: string | null;
  /** This plugin's namespace of the thread's plugin metadata (untrusted: any agent can write it). */
  metadata: Record<string, unknown> | null;
  /**
   * The metadata of the plugin Cloudroom stamped as the thread's origin, when that plugin is in
   * tier_metadata_plugins. Read only on the first dispatch.
   */
  originMetadata?: { pluginId: string; data: Record<string, unknown> } | null;
}

/** The presets an origin plugin's metadata may pick (when they exist); any other gets the default. */
export const ORIGIN_PRESETS: readonly string[] = ['super-smart', 'smart', 'average', 'lightweight'];
const ORIGIN_ROLES: readonly Role[] = ['interactive', 'worker', 'loop'];

export interface ThreadClass {
  priority: Priority;
  role: Role;
  /** Which rule decided, for the dashboard. */
  source: string;
}

const isPriority = (v: unknown): v is Priority => v === 0 || v === 1 || v === 2 || v === 3;
const isRole = (v: unknown): v is Role => typeof v === 'string' && (ROLES as readonly string[]).includes(v);

/**
 * Decide a thread's tier the first time the governor sees it.
 * Rules, first match wins:
 *  1. `priority` (and optional `role`) in the thread's usage-governor metadata. Priority 0 counts
 *     only with trust_metadata_p0, because any agent can write metadata.
 *  1b. Priority 1 or 2 in the metadata of a trusted origin plugin (tier_metadata_plugins), with a
 *     role among interactive, worker and loop (else worker). Never 0 or 3.
 *  2. Started by a plugin in p0_origin_plugins (the Director): P0, role director.
 *  3. Started by a plugin in p3_origin_plugins (Automations): P3, role loop.
 *  4. Has a parent thread (a subagent): subagent_priority, role worker.
 *  5. Anything else: default_priority, role interactive.
 */
export function classify(input: ClassifyInput, s: GovernorSettings): ThreadClass {
  const m = input.metadata ?? {};
  if (isPriority(m.priority) && (m.priority !== 0 || s.trust_metadata_p0)) {
    let role: Role = isRole(m.role) ? m.role : m.priority === 0 ? 'emergency' : m.priority === 3 ? 'loop' : 'worker';
    if (m.priority === 0 && !P0_ROLES.includes(role)) role = 'emergency';
    if (m.priority !== 0 && P0_ROLES.includes(role)) role = 'worker';
    return { priority: m.priority, role, source: 'thread metadata' };
  }
  const o = input.originMetadata;
  if (o && (o.data.priority === 1 || o.data.priority === 2)) {
    const role: Role = typeof o.data.role === 'string' && (ORIGIN_ROLES as readonly string[]).includes(o.data.role) ? (o.data.role as Role) : 'worker';
    return { priority: o.data.priority, role, source: `metadata from ${o.pluginId}` };
  }
  if (input.originPluginId && s.p0_origin_plugins.includes(input.originPluginId)) {
    return { priority: 0, role: 'director', source: `started by ${input.originPluginId}` };
  }
  if (input.originPluginId && s.p3_origin_plugins.includes(input.originPluginId)) {
    return { priority: 3, role: 'loop', source: `started by ${input.originPluginId}` };
  }
  if (input.parentThreadId) {
    return { priority: s.subagent_priority as Priority, role: 'worker', source: 'subagent' };
  }
  return { priority: s.default_priority as Priority, role: s.default_priority === 1 ? 'interactive' : 'worker', source: 'default' };
}
