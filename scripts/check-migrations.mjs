#!/usr/bin/env node
// Checks that this build's storage migrations only append to the ones a build
// already installed has recorded. Cloudroom records a hash for each migration
// index and refuses to start a plugin whose statement at a recorded index has
// changed ("migration N does not match the recorded statement"), so a build
// that edits, reorders or reuses an index can't be updated in place.
//
//   node scripts/check-migrations.mjs [ref ...]
//
// Each ref (default: origin/main) is compared with the working tree. A ref
// given as "warn:<ref>" only warns: CI uses it for origin/rupa, the build the
// fleet machine runs now, so a PR that can't go onto rupa yet says so without
// failing.
import console from 'node:console';
import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import process from 'node:process';
import ts from 'typescript';

const SCHEMA = 'src/core/schema.ts';

async function migrationsFrom(source, label) {
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    fileName: 'schema.ts',
  }).outputText;
  const mod = await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);
  if (!Array.isArray(mod.MIGRATIONS)) throw new Error(`${label}: ${SCHEMA} exports no MIGRATIONS array`);
  return [mod.MIGRATIONS, ...(Array.isArray(mod.MAIN_ORDER) ? [mod.MAIN_ORDER] : [])];
}

function showAtRef(ref) {
  try {
    return execFileSync('git', ['show', `${ref}:${SCHEMA}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
}

const refs = process.argv.slice(2);
if (refs.length === 0) refs.push('origin/main');

// A build may carry its steps in two orders and picks the one the database recorded (src/core/migration-order.ts).
const orders = await migrationsFrom(readFileSync(SCHEMA, 'utf8'), 'this build');
let failed = false;

for (const arg of refs) {
  const warnOnly = arg.startsWith('warn:');
  const ref = warnOnly ? arg.slice(5) : arg;
  const source = showAtRef(ref);
  if (source === null) {
    console.log(`${ref}: not found, skipped`);
    continue;
  }
  const [installed] = await migrationsFrom(source, ref);
  const against = (current) =>
    installed.flatMap((sql, i) => {
      if (i >= current.length) return [`migration ${i} exists on ${ref} but this build has only ${current.length}`];
      return current[i] === sql ? [] : [`migration ${i} differs from ${ref}`];
    });
  const current = orders.find((o) => against(o).length === 0) ?? orders[0];
  const problems = against(current);
  if (problems.length === 0) {
    console.log(`${ref}: ok, this build keeps its ${installed.length} migrations and adds ${current.length - installed.length}`);
    continue;
  }
  const level = warnOnly ? 'warning' : 'error';
  for (const p of problems) console.log(`::${level} file=${SCHEMA}::${p}`);
  console.log(
    warnOnly
      ? `${ref}: this build can't be updated in place over ${ref} yet.`
      : `${ref}: never edit, reorder or reuse a migration that ${ref} has. Rebase onto ${ref} and append new migrations after its last one.`,
  );
  if (!warnOnly) failed = true;
}

process.exit(failed ? 1 : 0);
