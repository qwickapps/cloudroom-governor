import os from 'node:os';
import path from 'node:path';

/** State directory: CLOUDROOM_PLUGIN_STATE_DIR (spec, assumed to be set by Cloudroom), GOVERNOR_STATE_DIR, or ~/.cloudroom-governor. */
export function stateDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.GOVERNOR_STATE_DIR || env.CLOUDROOM_PLUGIN_STATE_DIR || path.join(os.homedir(), '.cloudroom-governor');
}

export function dbPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.GOVERNOR_DB || path.join(stateDir(env), 'governance.db');
}

export const DEFAULT_PORT = 39890;

export function httpPort(env: NodeJS.ProcessEnv = process.env): number {
  const p = Number(env.GOVERNOR_PORT);
  return Number.isInteger(p) && p > 0 && p < 65536 ? p : DEFAULT_PORT;
}

export function httpHost(env: NodeJS.ProcessEnv = process.env): string {
  return env.GOVERNOR_HOST || '127.0.0.1';
}
