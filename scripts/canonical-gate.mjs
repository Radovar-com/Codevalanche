#!/usr/bin/env node
/**
 * Canonical gate for Codevalanche — CLI shell.
 *
 * Why this exists: before 2026-07-25 the project had no single gate. `npm test` ran
 * `test:codevalanche-v2` (443 of 715 test files) and silently excluded `tests/codevalanche-desktop-*`
 * — the 182 files covering the Codex/Claude Full Access surface the product actually ships.
 * A suite could be red and a release could still be called green.
 *
 * This runner executes every phase, enforces a hard per-phase timeout that kills the whole
 * process tree, and always prints one final report — including for phases that timed out.
 * A phase that does not finish is reported as TIMEOUT, never as green.
 *
 * All decision logic lives in `canonical-gate-lib.mjs` and is pinned by `tests/gate/`.
 *
 * Usage:
 *   node scripts/canonical-gate.mjs                    # all phases, scope=all
 *   node scripts/canonical-gate.mjs --scope=mvp        # block on MVP-surface failures only
 *   node scripts/canonical-gate.mjs --only=tests       # only the test phases
 *   node scripts/canonical-gate.mjs --only=test:codevalanche-desktop
 *   node scripts/canonical-gate.mjs --timeout=60       # per-phase minutes (default 45)
 *   node scripts/canonical-gate.mjs --receipt=path.json
 */

import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildPhaseEnv,
  computeVerdict,
  decidePhaseStatus,
  evaluateRepoState,
  extractFailures,
  firstFailures,
  killTree,
  parseTestSummary,
  renderReport,
  summarize,
} from './canonical-gate-lib.mjs';
import { GATE_PHASES } from './canonical-gate-phases.mjs';
import { createCanonicalPhaseSession } from './gate/canonical-phase-checkpoints.mjs';
import { buildCanonicalPhasePlan, canonicalPhaseBlockReason, canonicalNpmArguments as directNpmArguments } from './canonical-gate-plan.mjs';
import { readVerificationScripts, VERIFICATION_ENTRY, verificationNpmArgs } from './testing/verification-suites.mjs';

/**
 * The gate reads HEAD and the dirty count itself, before and after. It used to trust a
 * GATE_HEAD environment variable set by the caller, which meant a receipt could name a commit
 * nobody verified — and the first complete run duly produced a receipt stamped with a HEAD two
 * commits behind the tree it measured.
 */
function captureRepoState() {
  try {
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const status = execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' });
    return { head, dirty: status.split(/\r?\n/).filter(Boolean).length };
  } catch {
    return null;
  }
}

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};

// 45 was the first guess and it was wrong: the measured `test:codevalanche-v2` inventory ran
// 98 minutes, so the first real gate:mvp reported that phase as TIMEOUT and lost the result.
// 120 gives it headroom without making a genuine hang invisible for hours.
const TIMEOUT_MS = Number(arg('timeout', '120')) * 60_000;
const ONLY = arg('only', '');
const RECEIPT = arg('receipt', '');
const SCOPE = arg('scope', 'all');
const CHECKPOINT_ROOT = arg('checkpoint-root', '');
const RESUME = argv.includes('--resume');
const NPM_CLI = arg('npm-cli', '');
if ((RESUME && !CHECKPOINT_ROOT) || (CHECKPOINT_ROOT && (!NPM_CLI || !path.isAbsolute(NPM_CLI)))) {
  console.error('checkpoint/resume requires an absolute --checkpoint-root and the actual --npm-cli path');
  process.exit(2);
}
const PHASES = GATE_PHASES;

let selected;
try {
  selected = buildCanonicalPhasePlan(PHASES, ONLY);
} catch (error) {
  console.error(error.message);
  process.exit(2);
}
const npmScripts = JSON.parse(readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')).scripts ?? {};
const packageScripts = readVerificationScripts(process.cwd(), npmScripts);

function canonicalNpmArguments(phase) {
  const direct = directNpmArguments(phase);
  if (Object.hasOwn(npmScripts, phase.script) || !Object.hasOwn(npmScripts, VERIFICATION_ENTRY)) return direct;
  return verificationNpmArgs(npmScripts, phase.script, [], { lifecycle: !phase.lifecycleInPlan });
}

function blockedPhase(phase, reason) {
  return { id: phase.id, covers: phase.covers, status: 'FAIL', exitCode: null, seconds: 0,
    summary: reason, failures: [], pass: null, fail: null, skipped: null, todo: null,
    reportedFailures: null, failureDetails: [] };
}

function runPhase(phase, ledgerRoot, receiptPort = null) {
  return new Promise((resolve) => {
    const started = Date.now();
    const phaseArgs = canonicalNpmArguments(phase);
    if (receiptPort?.producerReceipt) phaseArgs.push('--', '--observe-test-outcomes', '--receipt', receiptPort.producerReceipt);
    const child = spawn(receiptPort ? process.execPath : 'npm', receiptPort ? [NPM_CLI, ...phaseArgs] : phaseArgs, {
      shell: receiptPort === null,
      cwd: process.cwd(),
      env: buildPhaseEnv(process.env, ledgerRoot),
    });

    let output = '';
    const collect = (buf) => {
      receiptPort?.onOutput(buf);
      output += buf.toString();
      // Keep memory bounded on very chatty suites.
      if (output.length > 8_000_000) output = output.slice(-4_000_000);
    };
    child.once('spawn', () => receiptPort?.onStarted());
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);

    let timedOut = false;
    let settled = false;
    let timer = null;
    let reaper = null;

    const finish = (payload) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (reaper) clearTimeout(reaper);
      resolve(payload);
    };

    const result = (status, code, summary, failures) => {
      const counters = phase.kind === 'tap' ? parseTestSummary(output) : null;
      return {
      id: phase.id,
      covers: phase.covers,
      status,
      exitCode: code,
      seconds: Math.round((Date.now() - started) / 1000),
      summary,
      failures,
      // Measured values consumed by production readiness; absent evidence stays unknown.
      pass: counters?.pass ?? null,
      fail: counters?.fail ?? null,
      skipped: counters?.skipped ?? null,
      todo: counters?.todo ?? null,
      // The phase's OWN failure count, so the verdict can detect failures that file
      // attribution does not account for instead of silently reporting fewer.
      reportedFailures: counters?.fail ?? null,
      // Per-test detail, so a deferral can name one test instead of silencing its file.
      failureDetails: extractFailures(output),
      };
    };

    timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      // If `close` still never arrives after killing the tree, do not hang the whole gate.
      reaper = setTimeout(
        () =>
          finish(
            result('TIMEOUT', null, `killed after ${Math.round(TIMEOUT_MS / 60000)}m; child never reported exit`, []),
          ),
        15_000,
      );
    }, TIMEOUT_MS);

    child.on('error', (err) => finish(result('FAIL', null, `could not start: ${err.message}`, [])));

    child.on('close', (code) => {
      if (timedOut) {
        finish(result('TIMEOUT', code, `killed after ${Math.round(TIMEOUT_MS / 60000)}m`, firstFailures(output)));
        return;
      }
      // The exit code alone is not the verdict: a tap phase that exited 0 having run
      // nothing is a FAIL, and the reason is put FIRST in the summary so the report says
      // what happened rather than a bare colour.
      const decided = decidePhaseStatus(phase, code, output);
      const summary = decided.reason ? `${decided.reason} [${summarize(phase, output)}]` : summarize(phase, output);
      finish(result(decided.status, code, summary, firstFailures(output)));
    });
  });
}

const selectedIds = new Set(selected.map((phase) => phase.id));
const excludedIds = PHASES.filter((phase) => !selectedIds.has(phase.id)).map((phase) => phase.id);
console.log(`canonical selection: requested=${ONLY || 'all'}; selected=${selected.map((phase) => phase.id).join(',')}; excluded=${excludedIds.join(',') || 'none'} (outside requested phase scope)`);
const repoStateBefore = captureRepoState();
const scratchRoot = mkdtempSync(path.join(os.tmpdir(), 'codevalanche-gate-'));

const results = [];
const phaseSession = CHECKPOINT_ROOT ? createCanonicalPhaseSession({
  root: process.cwd(), outputRoot: CHECKPOINT_ROOT, phases: selected, scripts: packageScripts, resume: RESUME, scope: SCOPE,
  executionPolicy: { timeoutMs: TIMEOUT_MS },
  inputPaths: ['scripts/canonical-gate.mjs', 'scripts/canonical-gate-phases.mjs', 'scripts/canonical-gate-plan.mjs', 'scripts/release/production-readiness-internal.mjs', NPM_CLI],
  commandForPhase: phase => ({ command: process.execPath, args: [NPM_CLI, ...canonicalNpmArguments(phase)] }),
}) : null;
try {
  for (const phase of selected) {
    process.stdout.write(`→ ${phase.id} … `);
    // A scratch ledger per phase, so one suite's leftovers cannot reach the next one either.
    const blockReason = canonicalPhaseBlockReason(phase, results, packageScripts);
    const r = phaseSession
      ? await phaseSession.run(phase, port => blockReason ? blockedPhase(phase, blockReason) : runPhase(phase, path.join(scratchRoot, phase.id.replace(/[:/]/g, '_'), 'ledger'), port), { blockedReason: blockReason ?? null })
      : blockReason ? blockedPhase(phase, blockReason) : await runPhase(phase, path.join(scratchRoot, phase.id.replace(/[:/]/g, '_'), 'ledger'));
    results.push(r);
    process.stdout.write(`${r.status} (${r.seconds}s) — ${r.summary}\n`);
  }
} finally {
  rmSync(scratchRoot, { recursive: true, force: true });
}

const repoState = evaluateRepoState(repoStateBefore, captureRepoState());
const verdict = computeVerdict(results, SCOPE, repoState);
console.log('');
for (const line of renderReport(results, SCOPE, verdict)) console.log(line);

if (RECEIPT) {
  writeFileSync(
    RECEIPT,
    JSON.stringify(
      {
        schema: 'codevalanche.canonical-gate@1',
        ...(phaseSession ? { phaseSession: phaseSession.report() } : {}),
        generatedAt: new Date().toISOString(),
        scope: SCOPE,
        // Measured by the gate itself, not supplied by the caller.
        head: repoStateBefore?.head ?? null,
        dirtyEntries: repoStateBefore?.dirty ?? null,
        repoState,
        phases: results,
        mvpFailures: verdict.mvpFailures,
        deferredFailures: verdict.deferredFailures,
        unattributed: verdict.unattributed,
        green: verdict.green,
        timeoutMinutes: TIMEOUT_MS / 60000,
      },
      null,
      2,
    ),
  );
  console.log(`receipt: ${RECEIPT}`);
}

process.exit(verdict.green ? 0 : 1);
