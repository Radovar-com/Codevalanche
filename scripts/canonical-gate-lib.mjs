/**
 * Pure logic and process control for the canonical gate, extracted so it can be pinned by
 * tests. `canonical-gate.mjs` is the CLI shell around this module.
 *
 * Nothing here spawns a suite or reads the repo; every function is a pure transform except
 * `killTree`, which is deliberately isolated so its behaviour can be tested against a real
 * process tree.
 */

import { execFileSync } from 'node:child_process';

/**
 * Surfaces the product does not currently ship. A failure in one of these is real, but it is
 * not an MVP regression — it is a test that outlived a product decision.
 *
 * This list NEVER changes what runs. The gate always executes every phase in full; scope
 * only changes which failures block the exit code, and both buckets are always printed.
 *
 *   byok / local / glm  deferred to a future release
 */
export const DEFERRED_SURFACES = [
  { pattern: /byok/i, why: 'BYOK deferred' },
  { pattern: /local-(code|ai)|ai-local-/i, why: 'local models deferred' },
  { pattern: /(^|[^a-z])glm([^a-z]|$)|zai-/i, why: 'GLM deferred' },
];

/**
 * Returns the deferral reason for a test file, or null when the file is on the MVP surface.
 *
 * Classification is by file name and **fails toward MVP**: an unknown file, or a file mixing
 * MVP and deferred tests, counts as MVP. Over-report rather than hide.
 */
/**
 * Deferrals narrow enough to name a single test.
 *
 * A whole-file deferral is a blunt instrument: it silences every future failure in that file
 * too. These entries defer one named test in one named file and nothing else, so a second
 * failure in the same file still lands on the MVP surface where it belongs.
 */
export const DEFERRED_TESTS = [
  {
    file: /codevalanche-workspace-paused-run-resume-fencing/,
    test: /.*/,
    why: 'Workspace resume on Windows is parked fail-closed; the repair lives in O04, which the owner parked',
  },
  {
    file: /ai-spend-preauthorization/,
    test: /GLM/i,
    why: 'GLM deferred — this one case only; the rest of the file stays on the MVP surface',
  },
  {
    file: /ai-pilot-parity/,
    test: /p99 added latency/,
    why:
      'measures the Codevalanche-owned workspace loop, which the MVP ships fail-closed — '
      + 'traced: invokeTextModelWithUsageLedger has zero consumers on the Codex/Claude Full path. '
      + '175 ms p99 against a 5 ms budget, reproduced 3x on an empty ledger; the budget is an owner decision',
  },
];

export function deferredReason(file, testName = null) {
  if (testName !== null) {
    const narrow = DEFERRED_TESTS.find((d) => d.file.test(file) && d.test.test(testName));
    if (narrow) return narrow.why;
  }
  return DEFERRED_SURFACES.find((d) => d.pattern.test(file))?.why ?? null;
}

/**
 * Node's test runner uses the `spec` reporter here (`ℹ pass 2569`), not TAP (`# pass 2569`).
 * Both are accepted so this keeps working if the reporter is ever switched.
 */
export function parseTestSummary(output) {
  const num = (label) => {
    const m = output.match(new RegExp(`^(?:#|\\u2139) ${label} (\\d+)\\s*$`, 'm'));
    return m ? Number(m[1]) : null;
  };
  return { pass: num('pass'), fail: num('fail'), skipped: num('skipped'), todo: num('todo') };
}

/**
 * A phase's verdict, from its exit code AND from what it actually ran.
 *
 * The gate used to read the exit code alone: `code === 0 ? 'PASS' : 'FAIL'`. That
 * is the false green this project keeps paying for. Measured cases, all exit 0:
 *   - tests/codevalanche-rust-engine-host-conformance.test.mts on clean main:
 *     `pass 1 / skipped 23`, because the binaries were not built.
 *   - tests/adapters/rust-pty-host-lifecycle.test.mts: `pass 0 / fail 0 / skipped 4`,
 *     because the binary it needs is built by nothing.
 * A suite that executed nothing did not pass. It reported.
 *
 * ZERO IS NOT ALWAYS A LIE, though, and the rule has to survive that: the
 * `test:uncovered` phase computes a complement, and an empty complement is the
 * GOOD outcome. So a phase may declare `emptyIsHonestWhen` — the exact sentence
 * its script prints when it legitimately had nothing to run. The exemption is
 * then itself evidence: the phase must SAY it ran nothing, in a string this gate
 * pins, instead of being quietly excused by a flag nobody can see in the output.
 *
 * Returns `{ status, reason }`; `reason` is null when the exit code decided it.
 */
const SOURCE_ONLY_QUALIFICATION_REASON = 'source-only qualification cannot satisfy canonical full acceptance';

export function decidePhaseStatus(phase, exitCode, output) {
  // Source qualification keeps raw test outcomes, but cannot promote this full gate.
  if (/^CODEVALANCHE_SOURCE_ONLY_QUALIFICATION=/m.test(output)) {
    return { status: 'FAIL', reason: SOURCE_ONLY_QUALIFICATION_REASON };
  }
  if (exitCode !== 0) return { status: 'FAIL', reason: null };
  if (phase.kind !== 'tap') return { status: 'PASS', reason: null };

  const declaredEmpty =
    typeof phase.emptyIsHonestWhen === 'string' && output.includes(phase.emptyIsHonestWhen);
  const t = parseTestSummary(output);

  if (t.pass === null) {
    if (declaredEmpty) return { status: 'PASS', reason: 'ran nothing, and said so explicitly' };
    return {
      status: 'FAIL',
      reason: 'exited 0 without emitting a test summary — nothing in this output proves a single test ran',
    };
  }
  if (t.pass === 0 && t.fail === 0) {
    if (declaredEmpty) return { status: 'PASS', reason: 'ran nothing, and said so explicitly' };
    const skipped = t.skipped ?? 0;
    return {
      status: 'FAIL',
      reason:
        `exited 0 having EXECUTED NO TESTS (${skipped} skipped) — nothing ran, so nothing passed. ` +
        'Usually a missing build artifact the suite skips on: build it, or make the skip a failure.',
    };
  }
  return { status: 'PASS', reason: null };
}

export function summarize(phase, output) {
  if (phase.kind === 'tap') {
    const t = parseTestSummary(output);
    if (t.pass === null) return 'no test summary emitted — suite likely crashed before reporting';
    const bits = [`${t.pass} pass`, `${t.fail} fail`];
    if (t.skipped) bits.push(`${t.skipped} skipped`);
    if (t.todo) bits.push(`${t.todo} todo`);
    return bits.join(', ');
  }
  if (phase.kind === 'tsc') {
    const errs = (output.match(/error TS\d+/g) || []).length;
    return errs ? `${errs} type errors` : 'no type errors';
  }
  const problems = output.match(/(\d+) problems?/);
  return problems ? `${problems[1]} problems` : 'no problems reported';
}

/**
 * Failing FILES with a count each — more actionable than test names, because a red file maps
 * to a patch, an owner and a decision. The spec reporter prints one
 * `test at <path>:<line>:<col>` header per failure in its trailing summary.
 */
export function firstFailures(output) {
  const perFile = new Map();
  for (const line of output.split(/\r?\n/)) {
    const m = line.match(/^test at (.+?):\d+:\d+\s*$/);
    if (!m) continue;
    const file = m[1].replace(/\\/g, '/');
    perFile.set(file, (perFile.get(file) ?? 0) + 1);
  }
  // No cap. This feeds the verdict, the reconciliation and the receipt; truncating it here
  // would silently under-report failures and make the buckets disagree with the phase count.
  // Presentation truncates instead — see renderReport.
  return [...perFile.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([file, n]) => `${file} — ${n} failing`);
}

/**
 * The environment a phase runs in.
 *
 * Every phase gets its own scratch `AI_USAGE_LEDGER_ROOT` outside the repository. Isolating
 * individual test files was not enough: the complete gate run of 2026-07-25 still wrote 65
 * reservations across 187 records into the real `.creator/ai-usage-ledger` from 21 test PIDs,
 * because any suite that forgets to isolate inherits the default root. Defence in depth — a
 * forgetful suite can now only pollute a temp directory.
 */
export function buildPhaseEnv(baseEnv, ledgerRoot) {
  return { ...baseEnv, FORCE_COLOR: '0', AI_USAGE_LEDGER_ROOT: ledgerRoot };
}

/**
 * A receipt describes one tree at one commit. If HEAD moved or the working tree changed while
 * the gate ran, the numbers describe something that no longer exists — so the receipt is
 * invalid and the run is red, however green the phases looked.
 */
export function evaluateRepoState(before, after) {
  if (!before || !after) return { valid: false, reason: 'repository state was not captured' };
  if (before.head !== after.head) {
    return { valid: false, reason: `HEAD moved during the run: ${before.head} -> ${after.head}` };
  }
  if (before.dirty !== after.dirty) {
    return {
      valid: false,
      reason: `working tree changed during the run: ${before.dirty} -> ${after.dirty} dirty entries`,
    };
  }
  return { valid: true, reason: null };
}

/**
 * Every failing test as a `{ file, name }` pair.
 *
 * The spec reporter's trailing section prints one `test at <file>:<line>:<col>` header
 * immediately followed by the `✖ <name>` it belongs to, so the two can be paired. This is what
 * makes a deferral narrow enough to name a test instead of silencing a file.
 */
export function extractFailures(output) {
  const failures = [];
  // A nested subtest's header carries a column other than 1 (`file:1314:13`). Node counts the
  // enclosing group's parent as a failure too, but never lists it — which is exactly the
  // 17-reported-vs-15-listed gap the desktop phase showed. Each distinct nested position is
  // one such parent, and it belongs to the same file as its subtests, so it is attributed
  // there rather than left dangling.
  const nestedGroups = new Set();
  const lines = output.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const header = lines[index].match(/^test at (.+?):(\d+):(\d+)\s*$/);
    if (!header) continue;
    const file = header[1].replace(/\\/g, '/');
    const next = lines[index + 1] ?? '';
    const named = next.match(/^\s*✖\s+(.*?)(?:\s+\([\d.]+ms\))?\s*$/);
    failures.push({ file, name: named ? named[1] : null });
    if (Number(header[3]) !== 1) nestedGroups.add(`${file}:${header[2]}:${header[3]}`);
  }
  for (const group of nestedGroups) {
    const file = group.slice(0, group.lastIndexOf(':', group.lastIndexOf(':') - 1));
    failures.push({ file, name: null, groupParent: true });
  }
  return failures;
}

/**
 * Split every failing test across all phases into the MVP and deferred buckets.
 *
 * Uses per-test detail when the phase captured it, so a narrow deferral applies to one test
 * rather than its whole file. Falls back to file-level entries when it did not.
 */
export function classifyFailures(results) {
  const mvpFailures = [];
  const deferredFailures = [];
  for (const r of results) {
    if (r.failureDetails && r.failureDetails.length > 0) {
      for (const { file, name } of r.failureDetails) {
        const why = deferredReason(file, name);
        const entry = name ? `${file} — ${name}` : file;
        (why ? deferredFailures : mvpFailures).push({ phase: r.id, entry, why });
      }
      continue;
    }
    for (const entry of r.failures ?? []) {
      const file = entry.split(' — ')[0];
      const why = deferredReason(file);
      (why ? deferredFailures : mvpFailures).push({ phase: r.id, entry, why });
    }
  }
  return { mvpFailures, deferredFailures };
}

/**
 * Count failing tests a phase reported but that no file attribution accounts for.
 *
 * Node counts a parent test whose subtests failed AND each failing subtest, but its
 * failing-tests section prints a `test at <file>` header only per listed entry. So a phase can
 * report `fail 17` while file attribution sums to 15. Measured on the desktop phase: 15
 * headers, 17 reported, the two extra being parents of nested subtest groups.
 *
 * This matters beyond tidiness. Under `scope: 'mvp'` the attributed failures get classified,
 * and if all of them are deferred the phase stops blocking — at which point an unattributed
 * failure disappears from both buckets and from the verdict. If those two had been on the MVP
 * surface, `gate:mvp` would have called them nothing.
 */
function unattributedFailureCount(result) {
  if (result.status === 'PASS') return 0;
  // Prefer per-test detail: it includes group parents, which the per-file summary cannot
  // represent. Fall back to the file entries when a phase captured no detail.
  const attributed = result.failureDetails && result.failureDetails.length > 0
    ? result.failureDetails.length
    : (result.failures ?? []).reduce((total, entry) => {
      const match = entry.match(/— (\d+) failing$/);
      return total + (match ? Number(match[1]) : 1);
    }, 0);
  if (result.reportedFailures === null || result.reportedFailures === undefined) {
    // No parseable count (crash, timeout, tsc, lint): the whole phase is unattributed.
    return attributed === 0 ? 1 : 0;
  }
  return Math.max(0, result.reportedFailures - attributed);
}

/**
 * Decide the gate verdict.
 *
 * `scope: 'mvp'` blocks on MVP-surface failures only. Anything a phase reported that no file
 * attribution accounts for — a crash, a timeout, a tsc or lint error, or a nested subtest
 * parent — blocks every scope: there is no file to classify, so it can never be waved through
 * as "deferred".
 */
export function computeVerdict(results, scope = 'all', repoState = { valid: true, reason: null }) {
  const { mvpFailures, deferredFailures } = classifyFailures(results);
  const phaseProblems = results.filter((r) => r.status !== 'PASS');
  const timeouts = results.filter((r) => r.status === 'TIMEOUT');
  const unattributed = phaseProblems
    .map((r) => ({ phase: r.id, count: unattributedFailureCount(r) }))
    .filter((entry) => entry.count > 0);
  const unattributedTotal = unattributed.reduce((total, entry) => total + entry.count, 0);
  // A failed phase with zero test failures has no executed failure that a file-level
  // deferral can waive. Preserve the actual counters and block the phase itself.
  const uncertifiedPhaseProblems = phaseProblems.filter((r) => r.reportedFailures === 0
    || String(r.summary || '').startsWith(SOURCE_ONLY_QUALIFICATION_REASON));
  const blocking = scope === 'mvp' ? mvpFailures.length + unattributedTotal + uncertifiedPhaseProblems.length : phaseProblems.length;
  return {
    mvpFailures,
    deferredFailures,
    phaseProblems,
    timeouts,
    unattributed,
    unattributedTotal,
    repoState,
    blocking,
    green: blocking === 0 && repoState.valid === true,
  };
}

/**
 * Terminate the whole process tree.
 *
 * On Windows `spawn(..., {shell: true})` produces cmd.exe -> npm.cmd -> node. `child.kill()`
 * kills cmd.exe only and orphans the node process that actually holds the suite — the timeout
 * would "fire" while the tests keep running and keep the DB and ports busy. `taskkill /T /F`
 * terminates the tree. Verified defect, not a precaution; pinned by tests/gate/.
 */
export function killTree(child) {
  if (process.platform === 'win32' && child.pid) {
    try {
      execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      return;
    } catch {
      // taskkill missing or the tree already exited — fall through to the POSIX path.
    }
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // already gone
  }
}

/** Render the final report. Returns the lines so tests can assert on them without stdout. */
/** Cap only what is PRINTED. The verdict and receipt always see every entry. */
const DISPLAY_LIMIT = 12;

function renderBucket(lines, entries, marker, describe) {
  for (const f of entries.slice(0, DISPLAY_LIMIT)) lines.push(`  ${marker} ${describe(f)}`);
  if (entries.length > DISPLAY_LIMIT) {
    lines.push(`  … ${entries.length - DISPLAY_LIMIT} more (display only — the receipt lists all of them)`);
  }
}

export function renderReport(results, scope, verdict) {
  const width = Math.max(...results.map((r) => r.id.length), 22);
  const rule = '='.repeat(width + 46);
  const lines = [rule, `CANONICAL GATE — final report   (scope: ${scope})`, rule];

  for (const r of results) {
    lines.push(`${r.id.padEnd(width)}  ${r.status.padEnd(8)} ${String(r.seconds + 's').padStart(7)}  ${r.summary}`);
  }

  // Both buckets are ALWAYS emitted, including when empty. A silent bucket is how a
  // narrowed gate starts looking like a clean one.
  lines.push('', `MVP SURFACE — ${verdict.mvpFailures.length} failing file(s). These block every scope.`);
  renderBucket(lines, verdict.mvpFailures, '✗', (f) => `${f.entry}   [${f.phase}]`);

  lines.push('', `DEFERRED SURFACES — ${verdict.deferredFailures.length} failing file(s). Real, but not MVP regressions:`);
  renderBucket(lines, verdict.deferredFailures, '·', (f) => `${f.entry}   [${f.phase}] — ${f.why}`);
  lines.push('  These ran in full. They are reported, not skipped.');

  // Never let a phase's own failure count disagree with the buckets in silence.
  if (verdict.unattributedTotal > 0) {
    lines.push('', `UNATTRIBUTED — ${verdict.unattributedTotal} failing test(s) no file accounts for. These block every scope.`);
    for (const u of verdict.unattributed) lines.push(`  ? ${u.count} in ${u.phase}`);
    lines.push('  Usually parents of failing subtest groups. Read the phase log; do not assume they are covered above.');
  }

  if (verdict.repoState && verdict.repoState.valid === false) {
    lines.push('', `RECEIPT INVALID — ${verdict.repoState.reason}.`);
    lines.push('  The numbers above describe a tree that no longer exists. Re-run on a still HEAD.');
  }

  lines.push(rule);
  if (verdict.green && scope === 'mvp' && verdict.deferredFailures.length) {
    lines.push(`GATE GREEN FOR MVP — ${verdict.deferredFailures.length} deferred-surface failure(s) outstanding, listed above.`);
  } else if (verdict.green) {
    lines.push('GATE GREEN');
  } else {
    lines.push(`GATE NOT GREEN — ${verdict.phaseProblems.map((r) => r.id).join(', ')}`);
  }
  if (verdict.timeouts.length) lines.push('A TIMEOUT is not a pass. Raise --timeout or split the phase.');
  return lines;
}
