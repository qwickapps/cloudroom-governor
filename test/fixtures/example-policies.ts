// The policies 0.6 and earlier seeded on every install: a local Qwen pool and a Hermes agent pool.
// They fit one person's fleet, so new installs no longer get them (Raaj, Dec 19: nothing in a
// published plugin may assume our own setup). The tests still use them as an example fleet.
import { SEED_POLICIES, type SeedPolicy } from '../../src/core/schema.js';

export const EXAMPLE_POLICIES: readonly SeedPolicy[] = [
  {
    id: 'local-qwen',
    display_name: 'Local Qwen',
    provider: '*',
    model_pattern: '*qwen*',
    max_concurrent: 4,
    reserved_slots: 1,
    window_seconds: 3600,
    window_token_budget: 2_000_000,
    reserved_budget_pct: 0.25,
    min_launch_interval_ms: 2000,
    quota_provider: null,
    upstream: 'local',
    fallbacks: '',
  },
  {
    id: 'hermes',
    display_name: 'Hermes free/cheap pool',
    provider: 'acp-hermes-agent',
    model_pattern: '*',
    max_concurrent: 12,
    reserved_slots: 2,
    window_seconds: 3600,
    window_token_budget: 5_000_000,
    reserved_budget_pct: 0.15,
    min_launch_interval_ms: 1500,
    quota_provider: null,
    upstream: null,
    fallbacks: '',
  },
];

/** The defaults plus the example fleet, in the order the tests expect. */
export const TEST_POLICIES: readonly SeedPolicy[] = [EXAMPLE_POLICIES[0]!, ...SEED_POLICIES, EXAMPLE_POLICIES[1]!];
