#!/usr/bin/env node
/**
 * Codevalanche Desktop - hidden-window background-run soak harness.
 *
 * WHAT THIS PROVES, AND WHY IT HAD TO BE THREE PROCESSES
 * =====================================================
 *
 * The Tauri spike (`docs/superpowers/reports/2026-08-29-codevalanche-tauri-shell-spike-findings.md`,
 * finding #3) records that Tauri/Wry cannot control webview background
 * throttling on Windows, and can only do so from macOS 14. So the release
 * question is not "does the terminal work" - it is:
 *
 *     when the thing that RENDERS a long-running operation goes away for
 *     hours, does the operation keep making progress, and can a NEW renderer
 *     come back and account for every byte it missed?
 *
 * A single-process driver cannot answer that: a real renderer's death cannot
 * be modelled by a boolean because a boolean cannot take the host's timers,
 * retained log, or PTY stdin down with it. This harness therefore uses three OS
 * processes and kills one of them for real:
 *
 *   authority  - owns the production Rust `PtyAuthorityImpl`, which owns the
 *                shipped PTY host, retained replay log, redaction, and durable
 *                transcripts. Speaks loopback HTTP so a consumer can be a
 *                separate, killable process.
 *   consumer   - the renderer. Holds ONLY a cursor. Pulls by cursor, applies
 *                answers through the SHIPPED cursor leaf, and checkpoints its
 *                cursor to disk so its successor can resume from it.
 *   orchestrator - spawns both, kills the consumer (by tracked pid, never by
 *                image name), waits `--hidden-ms`, starts a NEW consumer from
 *                the dead one's checkpoint, and audits the accounting.
 *
 * THE ACCOUNTING THAT MAKES "NO LOSS" A FACT RATHER THAN AN OPINION
 * ================================================================
 *
 * Every replay answer must satisfy the invariant the cursor leaf pins:
 *
 *     requestedFromOffset + missingBytes + byteLength(data) === producedBytes
 *
 * No arrangement of eviction, cursor and stream length satisfies that while
 * losing or duplicating a byte. On top of it the harness counts MARKERS - the
 * workload emits `SOAK-<nonce>-<n>` on a fixed tick - so loss and duplication
 * are also checked in the units a human reads:
 *
 *   - every marker index produced while the consumer was dead appears exactly
 *     once on the resumed screen;
 *   - no marker index appears twice across the two consumers;
 *   - the union of the two screens covers a contiguous index range.
 *
 * WHEN THE HONEST ANSWER IS "SOME OUTPUT IS GONE"
 * ==============================================
 *
 * The retained log is bounded (`DEFAULT_MAX_SCROLLBACK_BYTES`, 1 MiB). A
 * workload that outruns it during the hidden window MUST lose its head, and the
 * only correct behaviour is to say so: status `gap` with a counted
 * `missingBytes`. This harness does not hide that case and does not "fix" it by
 * quietly enlarging the budget - it classifies the run:
 *
 *   - `retained`  - production fit inside the budget. Zero loss is asserted.
 *   - `overflowed`- production exceeded it. The counted gap is asserted
 *                   instead, and the receipt says how many bytes were lost.
 *
 * OWNER RULING, 2026-08-30 (Agent 0): the 1 MiB budget STAYS for v1, and the
 * counted-gap arm with exact accounting IS the honest pass criterion at
 * eight-hour scale - it is what the PTY contract's own semantics promise. So
 * `overflowed` is a first-class PASS here, not a tolerated degradation.
 *
 * What must never be tolerated is a run that does not say which of the two it
 * was. `--expect` makes the intended arm explicit and fails a run that silently
 * lands in the other one:
 *
 *   --expect either      (default) whichever arm occurs must hold
 *   --expect retained    demand zero loss; overflowing is a failure
 *   --expect overflowed  demand the gap arm actually be exercised; a run that
 *                        fits the budget did not test what it claimed to
 *
 * The eight-hour job runs with `--expect overflowed`, because at that scale a
 * fitting workload would mean the gap path went unexercised.
 *
 * USAGE
 * =====
 *
 *   # 10-minute proof (the scale proven on this machine)
 *   node scripts/soak-codevalanche-background-runs.mjs --hidden-ms 600000
 *
 *   # 8-hour scheduled job. At this scale production exceeds the 1 MiB budget,
 *   # so the counted-gap arm is what is being asserted — and `--expect
 *   # overflowed` fails the run if it did not actually get there.
 *   node scripts/soak-codevalanche-background-runs.mjs \
 *     --hidden-ms 28800000 --tick-ms 5000 --expect overflowed --out <dir>
 *
 * `--retention-bytes N` is retained as the explicit fast-overflow pressure
 * hint. It pads that run's marker output; it does NOT reconfigure the Rust
 * authority's production 1 MiB bound. Receipts name both values separately.
 * `--reuse-native-binaries` skips Cargo only when a preceding run already
 * built both binaries into the selected `CARGO_TARGET_DIR`.
 *
 * Roles `--role authority` / `--role consumer` are spawned by the orchestrator
 * and are not meant to be run by hand.
 *
 * Ports: 3950+ by default (`--port`). Loopback only, and every request must
 * carry the per-run token the authority writes next to its pid - a soak harness
 * that exposes an unauthenticated "run this in a shell" surface would be a
 * worse defect than the one it is testing.
 */

import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { rustEnvironment } from './rust-toolchain.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const require_ = createRequire(import.meta.url);

const PRODUCTION_RETENTION_BYTES = 1024 * 1024;
const OVERFLOW_MARKER_PADDING_BYTES = 16 * 1024;
const EXE = process.platform === 'win32' ? '.exe' : '';

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) continue;
    const name = token.slice(2);
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('--')) {
      args[name] = true;
    } else {
      args[name] = next;
      index += 1;
    }
  }
  return args;
}

function intArg(args, name, fallback) {
  const raw = args[name];
  if (raw === undefined || raw === true) return fallback;
  const value = Number.parseInt(String(raw), 10);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function writeJsonAtomic(filePath, value) {
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(tmp, filePath);
      return;
    } catch (error) {
      const retryable = error?.code === 'EPERM' || error?.code === 'EACCES';
      if (!retryable || attempt >= 500) throw error;
      // Windows scanners can briefly hold the previous checkpoint open. Keep
      // the tmp-then-rename guarantee and retry the same replacement instead
      // of deleting the last complete checkpoint first.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
}

function readJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

/** UTF-8 byte length without pulling Buffer into the offset arithmetic. */
function byteLength(text) {
  return Buffer.byteLength(String(text ?? ''), 'utf8');
}

/**
 * The markers a screen contains, in the order they appear, as integers.
 * Written to tolerate ConPTY wrapping the line: the index is read off the
 * digits that follow the nonce, and a marker split across a wrap simply does
 * not match - which would show up as a HOLE, i.e. it fails loudly rather than
 * being silently forgiven.
 */
function extractMarkers(text, nonce) {
  const pattern = new RegExp(`SOAK-${nonce}-(\\d+)`, 'gu');
  const found = [];
  let match = pattern.exec(String(text ?? ''));
  while (match !== null) {
    found.push(Number.parseInt(match[1], 10));
    match = pattern.exec(String(text ?? ''));
  }
  return found;
}

function runLoggedProcess(command, commandArgs, cwd, logPath) {
  return new Promise((resolve, reject) => {
    const log = fs.createWriteStream(logPath, { flags: 'a' });
    log.write(`$ ${command} ${commandArgs.join(' ')}\n`);
    const child = spawn(command, commandArgs, {
      cwd,
      env: rustEnvironment(),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child.stdout.pipe(log, { end: false });
    child.stderr.pipe(log, { end: false });
    child.on('error', (error) => {
      log.end();
      reject(error);
    });
    child.on('exit', (code, signal) => {
      log.write(`\nexit=${code ?? 'null'} signal=${signal ?? 'null'}\n`);
      log.end();
      if (code === 0) resolve();
      else reject(new Error(`${command} failed with exit ${code ?? 'null'} signal ${signal ?? 'null'}`));
    });
  });
}

function cargoTargetDirectory(manifestDirectory) {
  const configured = process.env.CARGO_TARGET_DIR;
  return configured
    ? path.resolve(REPO_ROOT, configured)
    : path.join(manifestDirectory, 'target');
}

async function prepareNativeAuthority(outDir, reuseNativeBinaries) {
  const ptyWorkspace = path.join(REPO_ROOT, 'desktop', 'native', 'rust', 'pty-host');
  const tauriCrate = path.join(REPO_ROOT, 'desktop', 'src-tauri');
  const ptyManifest = path.join(ptyWorkspace, 'Cargo.toml');
  const tauriManifest = path.join(tauriCrate, 'Cargo.toml');
  const hostExe = path.join(cargoTargetDirectory(ptyWorkspace), 'debug', `codevalanche-pty-host${EXE}`);
  const bridgeExe = path.join(
    cargoTargetDirectory(tauriCrate),
    'debug',
    'examples',
    `codevalanche_pty_soak_bridge${EXE}`,
  );
  if (!reuseNativeBinaries) {
    await runLoggedProcess(
      'cargo',
      ['build', '--manifest-path', ptyManifest, '-p', 'codevalanche-pty-host'],
      REPO_ROOT,
      path.join(outDir, 'build-pty-host.log'),
    );
    await runLoggedProcess(
      'cargo',
      ['build', '--manifest-path', tauriManifest, '--example', 'codevalanche_pty_soak_bridge'],
      REPO_ROOT,
      path.join(outDir, 'build-native-authority.log'),
    );
  }
  for (const [label, executable] of [['PTY host', hostExe], ['authority bridge', bridgeExe]]) {
    if (!fs.statSync(executable, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`${label} build completed without ${executable}`);
    }
  }
  writeJsonAtomic(path.join(outDir, 'native-binaries.json'), {
    ptyHost: hostExe,
    authorityBridge: bridgeExe,
    resolution: reuseNativeBinaries ? 'reused_explicitly' : 'built',
    resolvedAt: new Date().toISOString(),
  });
  return { hostDir: path.dirname(hostExe), bridgeExe };
}

class NativePtyAuthorityClient {
  constructor(executable, hostDir, transcriptRoot) {
    this.nextId = 1;
    this.pending = new Map();
    this.faultWaiters = [];
    this.onEvent = () => {};
    this.closed = false;
    this.child = spawn(executable, [
      '--host-dir', hostDir,
      '--transcript-root', transcriptRoot,
    ], {
      cwd: REPO_ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child.stderr.on('data', (chunk) => { process.stderr.write(chunk); });
    createInterface({ input: this.child.stdout }).on('line', (line) => this.acceptLine(line));
    this.child.on('error', (error) => this.rejectAll(error));
    this.child.on('exit', (code, signal) => {
      this.closed = true;
      this.rejectAll(new Error(`native authority exited ${code ?? 'null'} (${signal ?? 'no signal'})`));
    });
  }

  acceptLine(line) {
    const frame = readJsonString(line);
    if (!frame) {
      this.rejectAll(new Error(`native authority emitted invalid JSON: ${line.slice(0, 200)}`));
      return;
    }
    if (frame.type === 'event') {
      this.onEvent(frame.value);
      return;
    }
    if (frame.type === 'fault') {
      const waiter = this.faultWaiters.shift();
      if (waiter) waiter(frame);
      return;
    }
    if (frame.type !== 'response') return;
    const pending = this.pending.get(String(frame.id));
    if (!pending) return;
    this.pending.delete(String(frame.id));
    pending.resolve(frame.value);
  }

  rejectAll(error) {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    for (const waiter of this.faultWaiters.splice(0)) waiter({ type: 'fault', error: error.message });
  }

  invoke(pathname, request = {}) {
    if (this.closed) return Promise.reject(new Error('native authority is closed'));
    const id = String(this.nextId++);
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin.write(`${JSON.stringify({ id, path: pathname, request })}\n`, (error) => {
        if (!error) return;
        this.pending.delete(id);
        reject(error);
      });
    });
  }

  invalidJsonProbe() {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('native fault probe timed out')), 5000);
      this.faultWaiters.push((frame) => {
        clearTimeout(timer);
        resolve(frame);
      });
      this.child.stdin.write('{not-json}\n');
    });
  }

  shutdown() {
    if (!this.closed) this.child.stdin.end();
    return new Promise((resolve) => {
      if (this.closed) { resolve(); return; }
      this.child.once('exit', resolve);
      setTimeout(resolve, 5000).unref();
    });
  }
}

// ---------------------------------------------------------------------------
// ROLE: authority
// ---------------------------------------------------------------------------

/**
 * The process that owns the background work.
 *
 * It deliberately does NOT push output anywhere. Live push is the channel that
 * dies with a renderer; a pull-by-cursor surface is the channel that survives
 * one, and it is the shape the cutover needs. Frames the host publishes are
 * counted and dropped here on purpose - that is exactly what a webview that is
 * throttled, hidden or dead does to them.
 */
async function runAuthority(args) {
  const outDir = String(args.out);
  const port = intArg(args, 'port', 3950);
  const tickMs = intArg(args, 'tick-ms', 250);
  const nonce = String(args.nonce);
  const token = String(args.token);
  const overflowPressureHintBytes = intArg(args, 'retention-bytes', 0);
  const iterations = intArg(args, 'workload-iterations', 0);
  const markerPaddingBytes = overflowPressureHintBytes > 0 && iterations === 0
    ? OVERFLOW_MARKER_PADDING_BYTES
    : 0;
  const bridgeExe = String(args['bridge-exe']);
  const hostDir = String(args['host-dir']);

  /**
   * Frames published while nobody is pulling. Counted, never stored: the
   * retained log already holds these bytes, and a second copy here would be the
   * unbounded growth the ring exists to prevent.
   */
  const pushed = { frames: 0, bytes: 0 };

  const nativeRoot = path.join(outDir, 'native-authority');
  const workspaceRoot = path.join(nativeRoot, 'workspace');
  const transcriptRoot = path.join(nativeRoot, 'pty-transcripts');
  fs.mkdirSync(workspaceRoot, { recursive: true });
  fs.mkdirSync(transcriptRoot, { recursive: true });

  const authority = new NativePtyAuthorityClient(bridgeExe, hostDir, transcriptRoot);
  authority.onEvent = (payload) => {
    if (payload?.type !== 'data') return;
    pushed.frames += 1;
    pushed.bytes += byteLength(payload.data);
  };
  const bridgeFaultProbe = await authority.invalidJsonProbe();
  const controlRefusalProbe = await authority.invoke('pty.write', {
    sessionId: 'pty_soak_unknown',
    data: 'must not run',
  });
  const unknownPathProbe = await authority.invoke('pty.exec', {});

  const planned = await authority.invoke('pty.plan', {
    workspaceRoot,
    cwd: workspaceRoot,
    shell: 'powershell',
    cols: 200,
    rows: 50,
  });
  if (planned?.plan?.risk === 'blocked') {
    throw new Error(`authority could not plan a session: ${planned.plan.reason}`);
  }
  const sessionId = planned.sessionId;
  const started = await authority.invoke('pty.start', {
    sessionId, approved: true, cols: 200, rows: 50,
  });
  if (started?.ok !== true) throw new Error(`start failed: ${JSON.stringify(started)}`);
  const ptyPid = started.pid ?? 0;

  // The workload. A counter, on a fixed tick - so "how much did the session
  // produce while nobody watched" is a number a human can check by reading the
  // last marker index rather than a byte count they must trust.
  //
  // With `--workload-iterations` the shell FINISHES and exits, which is the
  // harder and more important case: the command a user was waiting for
  // completed while the window was gone. The session then leaves the live map
  // entirely, and the only place its ending still exists is the durable
  // transcript.
  // Keep pressure text split into tiny non-secret-shaped tokens. A single
  // 16 KiB identifier-like run is intentionally held by the streaming
  // redactor until its boundary arrives and measures redactor lookbehind, not
  // replay eviction throughput.
  const paddingSetup = markerPaddingBytes > 0
    ? `$pad='x.' * ${Math.floor(markerPaddingBytes / 2)}; `
    : '';
  const paddingSuffix = markerPaddingBytes > 0 ? ' + $pad' : '';
  const workload = iterations > 0
    ? `${paddingSetup}for($i=1; $i -le ${iterations}; $i++){ `
      + `[Console]::Out.WriteLine("SOAK-${nonce}-$i"${paddingSuffix}); `
      + `Start-Sleep -Milliseconds ${tickMs} }; exit 0\r\n`
    : `${paddingSetup}$i=0; while($true){ $i++; `
      + `[Console]::Out.WriteLine("SOAK-${nonce}-$i"${paddingSuffix}); `
      + `Start-Sleep -Milliseconds ${tickMs} }\r\n`;
  const wrote = await authority.invoke('pty.write', { sessionId, data: workload });
  if (wrote?.ok !== true) throw new Error(`workload write failed: ${JSON.stringify(wrote)}`);

  const authorized = (request) => request.headers['x-codevalanche-soak-token'] === token;

  const server = http.createServer((request, response) => {
    const send = (status, body) => {
      const payload = JSON.stringify(body);
      response.writeHead(status, {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
      });
      response.end(payload);
    };
    if (!authorized(request)) {
      send(403, { ok: false, error: 'soak_unauthorized' });
      return;
    }
    const url = new URL(request.url, `http://127.0.0.1:${port}`);
    const readBody = () => new Promise((resolve) => {
      let raw = '';
      let overflowed = false;
      request.on('data', (chunk) => {
        raw += chunk;
        // Bounded: a soak control surface has no business buffering megabytes.
        if (raw.length > 64 * 1024) overflowed = true;
      });
      request.on('end', () => resolve(overflowed ? null : (readJsonString(raw) ?? {})));
    });

    (async () => {
      if (url.pathname === '/health') {
        const listed = await authority.invoke('pty.list', {});
        send(200, {
          ok: true,
          pid: process.pid,
          ptyPid,
          sessionId,
          nonce,
          tickMs,
          iterations,
          // Sessions whose child exited on its own. A run that finished while
          // nobody was attached lives here and nowhere else.
          ended: listed.ended.map((item) => ({
            sessionId: item.sessionId,
            exitCode: item.exitCode,
            closedByUser: item.closedByUser,
            producedBytes: item.producedBytes,
            endedAt: item.endedAt,
          })),
          sessions: listed.sessions.map((item) => ({
            sessionId: item.sessionId,
            pid: item.pid,
            producedBytes: item.producedBytes,
            retainedFromOffset: item.retainedFromOffset,
            scrollbackBytes: item.scrollbackBytes,
            totalDrops: item.totalDrops,
          })),
          pushed,
          bridgeFaultProbe,
          controlRefusalProbe,
          unknownPathProbe,
          rssBytes: process.memoryUsage().rss,
        });
        return;
      }
      if (url.pathname === '/attach') {
        const body = await readBody();
        if (body === null) { send(413, { ok: false, error: 'soak_body_too_large' }); return; }
        const answer = await authority.invoke('pty.replay', {
          sessionId: body.sessionId ?? sessionId,
          fromOffset: typeof body.fromOffset === 'number' ? body.fromOffset : 0,
        });
        send(200, { ok: true, replay: answer.replay, observedAt: new Date().toISOString() });
        return;
      }
      if (url.pathname === '/close') {
        const closed = await authority.invoke('pty.close', { sessionId });
        send(200, { ok: true, closed });
        return;
      }
      if (url.pathname === '/stop') {
        send(200, { ok: true });
        setTimeout(() => {
          void authority.shutdown().then(() => {
            process.exit(0);
          });
        }, 50);
        return;
      }
      send(404, { ok: false, error: 'soak_unknown_route' });
    })().catch((error) => {
      send(500, { ok: false, error: String(error?.message ?? error) });
    });
  });

  await new Promise((resolve) => { server.listen(port, '127.0.0.1', resolve); });

  writeJsonAtomic(path.join(outDir, 'authority.json'), {
    pid: process.pid,
    ptyPid,
    port,
    token,
    nonce,
    sessionId,
    tickMs,
    productionRetentionBytes: PRODUCTION_RETENTION_BYTES,
    overflowPressureHintBytes: overflowPressureHintBytes || null,
    workloadMarkerPaddingBytes: markerPaddingBytes,
    bridgeExe,
    hostDir,
    startedAt: new Date().toISOString(),
    workspaceRoot,
    transcriptRoot,
  });
  process.stdout.write(`[authority] pid=${process.pid} ptyPid=${ptyPid} port=${port} session=${sessionId}\n`);
}

function readJsonString(raw) {
  try { return JSON.parse(raw); } catch { return null; }
}

// ---------------------------------------------------------------------------
// ROLE: consumer
// ---------------------------------------------------------------------------

/**
 * The renderer stand-in.
 *
 * It holds a cursor and the text it has painted, and NOTHING else. Every byte
 * it writes is decided by `applyCodevalancheDesktopPtyReplayCursor` - the leaf
 * the product ships - so this is the shipped arithmetic under test, not a
 * re-implementation of it. It checkpoints after every poll because its whole
 * purpose is to be killed at an arbitrary moment and have a successor resume
 * from exactly where it stopped.
 */
async function runConsumer(args) {
  const outDir = String(args.out);
  const label = String(args.label);
  const pollMs = intArg(args, 'poll-ms', 100);
  const authority = readJson(path.join(outDir, 'authority.json'));
  if (!authority) throw new Error('authority.json not found');
  const startCursor = intArg(args, 'from-offset', 0);
  const checkpointPath = path.join(outDir, `consumer-${label}.json`);

  const cursorApi = require_(
    path.join(REPO_ROOT, 'lib', 'desktop', 'codevalancheDesktopPtyReplayCursor.cjs'),
  );

  /**
   * The painted stream AND the cursor, in ONE crash-safe record per poll.
   *
   * The first version of this harness kept the painted bytes in a stream and
   * the cursor in a checkpoint file, and that split cost a false failure: the
   * orchestrator read the cursor, the consumer painted a few more bytes, the
   * orchestrator killed it, and the successor - resuming from the STALE cursor -
   * legitimately re-served bytes the dead consumer's file already held. The
   * audit called that duplication. It was not: it was two facts about one
   * screen recorded at two different instants.
   *
   * So the record is a journal line per poll: the span, and the bytes of that
   * span, appended synchronously so a `/F` kill cannot lose it. A line without
   * its terminating newline was interrupted mid-write and is discarded whole -
   * which puts the successor's resume point at the last COMPLETE line, where
   * the reconstructed screen also ends. Cursor and screen can no longer
   * disagree, because they are now the same record.
   */
  let cursor = startCursor;
  let text = '';
  const journalPath = path.join(outDir, `consumer-${label}.jsonl`);
  fs.writeFileSync(journalPath, '');
  const answers = [];
  let firstAnswer = null;
  const appliedStatusCounts = {};
  const accountingViolations = [];
  let polls = 0;

  const post = (pathname, body) => new Promise((resolve, reject) => {
    const payload = JSON.stringify(body ?? {});
    const request = http.request({
      host: '127.0.0.1',
      port: authority.port,
      path: pathname,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
        'x-codevalanche-soak-token': authority.token,
      },
    }, (response) => {
      let raw = '';
      response.on('data', (chunk) => { raw += chunk; });
      response.on('end', () => {
        const parsed = readJsonString(raw);
        if (!parsed) reject(new Error(`bad response from ${pathname}: ${raw.slice(0, 200)}`));
        else resolve(parsed);
      });
    });
    request.on('error', reject);
    request.end(payload);
  });

  const checkpoint = () => {
    writeJsonAtomic(checkpointPath, {
      label,
      pid: process.pid,
      startCursor,
      cursor,
      polls,
      renderedBytes: byteLength(text),
      markers: extractMarkers(text, authority.nonce),
      /** The answer this consumer resumed on — never trimmed away by the tail window. */
      firstAnswer,
      appliedStatusCounts,
      answers: answers.slice(-8),
      accountingViolations,
      updatedAt: new Date().toISOString(),
    });
  };

  checkpoint();
  process.stdout.write(`[consumer:${label}] pid=${process.pid} resuming from offset ${startCursor}\n`);

  for (;;) {
    let response;
    try {
      response = await post('/attach', { sessionId: authority.sessionId, fromOffset: cursor });
    } catch {
      // The authority is gone or restarting. A consumer must not invent bytes,
      // so it simply waits: its checkpoint still records the truth.
      await sleep(pollMs);
      continue;
    }
    const replay = response?.replay;
    polls += 1;
    if (replay) {
      // THE INVARIANT. Checked on the raw answer, before any rendering
      // decision, so a violation is attributed to the host rather than to the
      // screen model.
      const serves = replay.status === 'exact' || replay.status === 'gap';
      if (serves) {
        const identity = replay.requestedFromOffset + replay.missingBytes + byteLength(replay.data);
        if (identity !== replay.producedBytes) {
          accountingViolations.push({
            at: new Date().toISOString(),
            status: replay.status,
            requestedFromOffset: replay.requestedFromOffset,
            missingBytes: replay.missingBytes,
            dataBytes: byteLength(replay.data),
            producedBytes: replay.producedBytes,
          });
        }
      }
      const applied = cursorApi.applyCodevalancheDesktopPtyReplayCursor(cursor, replay);
      appliedStatusCounts[applied.status] = (appliedStatusCounts[applied.status] ?? 0) + 1;
      const record = {
        at: new Date().toISOString(),
        status: replay.status,
        requestedFromOffset: replay.requestedFromOffset,
        fromOffset: replay.fromOffset,
        toOffset: replay.toOffset,
        producedBytes: replay.producedBytes,
        retainedFromOffset: replay.retainedFromOffset,
        missingBytes: replay.missingBytes,
        dataBytes: byteLength(replay.data),
        appliedStatus: applied.status,
        appliedWriteBytes: byteLength(applied.write),
        appliedMissingBytes: applied.missingBytes,
      };
      if (firstAnswer === null) firstAnswer = record;
      if (byteLength(applied.write) > 0 || applied.missingBytes > 0) answers.push(record);
      if (applied.nextCursor !== cursor || applied.missingBytes > 0) {
        // Synchronous, and BEFORE the in-memory cursor moves: a kill between
        // the append and the advance costs the successor one re-fetch of bytes
        // this consumer never claimed to have painted, which is exactly right.
        fs.appendFileSync(journalPath, `${JSON.stringify({
          from: cursor,
          to: applied.nextCursor,
          missingBytes: applied.missingBytes,
          status: applied.status,
          writeBase64: Buffer.from(applied.write, 'utf8').toString('base64'),
        })}\n`);
      }
      text += applied.write;
      cursor = applied.nextCursor;
    }
    checkpoint();
    await sleep(pollMs);
  }
}

// ---------------------------------------------------------------------------
// ROLE: orchestrator
// ---------------------------------------------------------------------------

/**
 * Replays a consumer's journal into the screen it painted and the cursor it
 * reached.
 *
 * A trailing line without its newline was interrupted by the kill and is
 * discarded whole. What comes back is therefore the last state the consumer had
 * COMMITTED, which is the only state a successor may resume from - reading a
 * half-written line would resume from a position no screen ever occupied.
 */
function readConsumerJournal(filePath) {
  let raw = '';
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return { text: '', cursor: null, startCursor: null, lines: 0, discardedPartial: false, gaps: [] };
  }
  const terminated = raw.length === 0 || raw.endsWith('\n');
  const lines = raw.split('\n').filter((line) => line.length > 0);
  if (!terminated) lines.pop();
  let text = '';
  let cursor = null;
  let startCursor = null;
  const gaps = [];
  for (const line of lines) {
    const parsed = readJsonString(line);
    if (!parsed) continue;
    if (startCursor === null) startCursor = parsed.from;
    if (parsed.missingBytes > 0) gaps.push({ at: parsed.from, missingBytes: parsed.missingBytes });
    text += Buffer.from(parsed.writeBase64 ?? '', 'base64').toString('utf8');
    cursor = parsed.to;
  }
  return {
    text,
    cursor,
    startCursor,
    lines: lines.length,
    discardedPartial: !terminated,
    gaps,
  };
}

function claimSink() {
  const claims = [];
  const failures = [];
  return {
    claims,
    failures,
    claim(name, ok, detail) {
      claims.push({ name, ok: Boolean(ok), detail: detail ?? null });
      if (!ok) failures.push(name);
      process.stdout.write(`${ok ? '  ok  ' : ' FAIL '} ${name}${detail ? ` — ${detail}` : ''}\n`);
    },
  };
}

/**
 * Terminates exactly one process this harness spawned, by the pid it was
 * handed. Never by image name: `taskkill /IM node.exe` on a developer machine
 * is an outage, not a test step.
 */
function killTrackedPid(pid) {
  return new Promise((resolve) => {
    if (!Number.isInteger(pid) || pid <= 0) { resolve(false); return; }
    if (process.platform !== 'win32') {
      try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
      resolve(true);
      return;
    }
    const child = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true, stdio: 'ignore',
    });
    child.on('exit', () => resolve(true));
    child.on('error', () => resolve(false));
  });
}

function pidIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

async function httpGet(port, token, pathname) {
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: '127.0.0.1',
      port,
      path: pathname,
      method: 'GET',
      headers: { 'x-codevalanche-soak-token': token },
    }, (response) => {
      let raw = '';
      response.on('data', (chunk) => { raw += chunk; });
      response.on('end', () => {
        const parsed = readJsonString(raw);
        if (!parsed) reject(new Error(`bad response: ${raw.slice(0, 200)}`));
        else resolve(parsed);
      });
    });
    request.on('error', reject);
    request.end();
  });
}

async function httpPost(port, token, pathname, body) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body ?? {});
    const request = http.request({
      host: '127.0.0.1',
      port,
      path: pathname,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
        'x-codevalanche-soak-token': token,
      },
    }, (response) => {
      let raw = '';
      response.on('data', (chunk) => { raw += chunk; });
      response.on('end', () => {
        const parsed = readJsonString(raw);
        if (!parsed) reject(new Error(`bad response: ${raw.slice(0, 200)}`));
        else resolve(parsed);
      });
    });
    request.on('error', reject);
    request.end(payload);
  });
}

async function waitFor(label, predicate, budgetMs) {
  const deadline = Date.now() + budgetMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(250);
  }
}

async function runOrchestrator(args) {
  const hiddenMs = intArg(args, 'hidden-ms', 600000);
  const tickMs = intArg(args, 'tick-ms', 250);
  const port = intArg(args, 'port', 3950);
  const retentionBytes = intArg(args, 'retention-bytes', 0);
  // `--require-zero-loss true` is kept as an alias for `--expect retained`, so an
  // existing invocation that demanded zero loss keeps demanding it rather than
  // silently loosening under the new default.
  const expectArg = typeof args.expect === 'string' ? args.expect : null;
  const expect = expectArg === 'retained' || expectArg === 'overflowed' || expectArg === 'either'
    ? expectArg
    : (args['require-zero-loss'] === 'true' ? 'retained' : 'either');
  const warmupMarkers = intArg(args, 'warmup-markers', 5);
  /**
   * When set, the workload FINISHES during the hidden window. The session then
   * leaves the live map and the only surviving copy of its ending is the
   * durable transcript - which is the case the eight-hour gate is really about.
   */
  const iterations = intArg(args, 'workload-iterations', 0);
  const endingMode = iterations > 0;
  const outDir = typeof args.out === 'string'
    ? path.resolve(args.out)
    : path.join(REPO_ROOT, 'scratchpad', 'claude-fleet-20260830', 'agent-e', 'evidence',
      `soak-${new Date().toISOString().replace(/[:.]/gu, '-')}`);
  fs.mkdirSync(outDir, { recursive: true });
  const native = await prepareNativeAuthority(outDir, args['reuse-native-binaries'] === true);

  const nonce = crypto.randomBytes(4).toString('hex').toUpperCase();
  const token = crypto.randomBytes(24).toString('hex');
  const sink = claimSink();
  const spawned = [];
  const startedAt = new Date().toISOString();

  process.stdout.write(`\nCodevalanche background-run soak\n`);
  process.stdout.write(`  out           ${outDir}\n`);
  process.stdout.write(`  hidden window ${hiddenMs} ms\n`);
  process.stdout.write(`  workload tick ${tickMs} ms\n`);
  process.stdout.write(`  nonce         ${nonce}\n\n`);

  const spawnRole = (role, extra) => {
    const argv = [
      fileURLToPath(import.meta.url),
      '--role', role,
      '--out', outDir,
      '--port', String(port),
      '--nonce', nonce,
      '--token', token,
      '--tick-ms', String(tickMs),
      '--bridge-exe', native.bridgeExe,
      '--host-dir', native.hostDir,
      ...(retentionBytes > 0 ? ['--retention-bytes', String(retentionBytes)] : []),
      ...(endingMode ? ['--workload-iterations', String(iterations)] : []),
      ...extra,
    ];
    const child = spawn(process.execPath, argv, {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const logPath = path.join(outDir, `${role}-${extra[extra.indexOf('--label') + 1] ?? 'main'}.log`);
    const log = fs.createWriteStream(logPath, { flags: 'a' });
    child.stdout.pipe(log);
    child.stderr.pipe(log);
    spawned.push({ role, pid: child.pid, child });
    return child;
  };

  let receipt = null;
  try {
    // -------------------------------------------------------------------
    // Phase 1 — the authority starts and the workload really runs.
    // -------------------------------------------------------------------
    spawnRole('authority', []);
    const authority = await waitFor('the authority to publish authority.json', async () => {
      const record = readJson(path.join(outDir, 'authority.json'));
      return record && record.ptyPid > 0 ? record : null;
    }, 60000);
    sink.claim(
      'the authority process owns a real ConPTY with an OS pid',
      authority.ptyPid > 0 && pidIsAlive(authority.pid),
      `authority pid ${authority.pid}, ConPTY pid ${authority.ptyPid}`,
    );

    // A session that has finished is no longer in the live list, so every
    // reading below goes through these: a run's byte count must not become
    // unreadable the moment the run succeeds.
    const liveOf = (health) => health?.sessions?.find(
      (item) => item.sessionId === authority.sessionId,
    ) ?? null;
    const endedOf = (health) => health?.ended?.find(
      (item) => item.sessionId === authority.sessionId,
    ) ?? null;
    const producedOf = (health) => liveOf(health)?.producedBytes
      ?? endedOf(health)?.producedBytes
      ?? 0;

    const firstHealth = await waitFor('the workload to start producing', async () => {
      const health = await httpGet(port, token, '/health').catch(() => null);
      return health && producedOf(health) > 0 ? health : null;
    }, 60000);
    const unauthorized = await httpGet(port, `${token}-wrong`, '/health');
    sink.claim(
      'the loopback HTTP facade refuses a request without the run capability',
      unauthorized?.ok === false && unauthorized?.error === 'soak_unauthorized',
      `error ${unauthorized?.error ?? 'none'}`,
    );
    sink.claim(
      'the native bridge reports malformed NDJSON as a typed fault and remains usable',
      firstHealth.bridgeFaultProbe?.type === 'fault'
        && firstHealth.bridgeFaultProbe?.error === 'invalid_json',
      JSON.stringify(firstHealth.bridgeFaultProbe),
    );
    sink.claim(
      'the Rust authority refuses unknown-session control and unknown command paths',
      firstHealth.controlRefusalProbe?.ok === false
        && firstHealth.unknownPathProbe?.ok === false
        && firstHealth.unknownPathProbe?.error === 'codevalanche_pty_unauthorized_sender',
      `control ${JSON.stringify(firstHealth.controlRefusalProbe)}, `
        + `path ${JSON.stringify(firstHealth.unknownPathProbe)}`,
    );

    // -------------------------------------------------------------------
    // Phase 2 — a live consumer renders the stream by cursor.
    // -------------------------------------------------------------------
    const consumerA = spawnRole('consumer', ['--label', 'a', '--from-offset', '0']);
    const checkpointA = path.join(outDir, 'consumer-a.json');
    await waitFor(`consumer A to render ${warmupMarkers} markers`, async () => {
      const state = readJson(checkpointA);
      return state && state.markers.length >= warmupMarkers ? state : null;
    }, 120000);
    const beforeKill = readJson(checkpointA);
    const markersA = beforeKill.markers;
    const statusesA = Object.keys(beforeKill.appliedStatusCounts);
    sink.claim(
      'the live consumer rendered the stream through exact cursor answers only',
      markersA.length >= warmupMarkers
        && beforeKill.accountingViolations.length === 0
        && statusesA.length > 0
        && statusesA.every((status) => status === 'exact'),
      `${markersA.length} markers, cursor ${beforeKill.cursor}, applied statuses `
        + `${JSON.stringify(beforeKill.appliedStatusCounts)}, `
        + `${beforeKill.accountingViolations.length} accounting violations`,
    );

    // -------------------------------------------------------------------
    // Phase 3 — the renderer DIES. Only the consumer; the producers stay.
    // -------------------------------------------------------------------
    const consumerPid = consumerA.pid;
    await killTrackedPid(consumerPid);
    await waitFor('consumer A to be gone', async () => !pidIsAlive(consumerPid), 30000);
    // Read the journal only AFTER the death: the resume point must be the last
    // span the dead renderer committed, not the one it happened to have
    // committed when the orchestrator last looked.
    const journalA = readConsumerJournal(path.join(outDir, 'consumer-a.jsonl'));
    const healthAfterKill = await httpGet(port, token, '/health');
    sink.claim(
      'killing the consumer did not touch the authority or the ConPTY',
      !pidIsAlive(consumerPid)
        && pidIsAlive(authority.pid)
        && producedOf(healthAfterKill) >= producedOf(firstHealth),
      `consumer ${consumerPid} gone; authority ${authority.pid} alive; `
        + `produced ${producedOf(healthAfterKill)} bytes`,
    );

    // -------------------------------------------------------------------
    // Phase 4 — the hidden window. Nobody is pulling. The work continues.
    // -------------------------------------------------------------------
    const hiddenFrom = producedOf(healthAfterKill);
    const hiddenStartedAt = Date.now();
    const samples = [];
    while (Date.now() - hiddenStartedAt < hiddenMs) {
      const remaining = hiddenMs - (Date.now() - hiddenStartedAt);
      await sleep(Math.min(30000, Math.max(1000, remaining)));
      const health = await httpGet(port, token, '/health').catch(() => null);
      if (health) {
        const live = liveOf(health);
        samples.push({
          atMs: Date.now() - hiddenStartedAt,
          producedBytes: producedOf(health),
          alive: live !== null,
          retainedFromOffset: live?.retainedFromOffset ?? null,
          scrollbackBytes: live?.scrollbackBytes ?? null,
          pushedFrames: health.pushed.frames,
          rssBytes: health.rssBytes,
        });
        process.stdout.write(
          `    [hidden ${Math.round((Date.now() - hiddenStartedAt) / 1000)}s] produced=`
          + `${producedOf(health)} retained=${live?.scrollbackBytes ?? 'ended'} `
          + `rss=${Math.round(health.rssBytes / 1048576)}MiB\n`,
        );
      }
    }
    const healthAfterHidden = await httpGet(port, token, '/health');
    const hiddenTo = producedOf(healthAfterHidden);
    const endedRecord = endedOf(healthAfterHidden);
    if (endingMode) {
      sink.claim(
        'the operation RAN TO COMPLETION while no renderer was attached',
        endedRecord !== null
          && endedRecord.exitCode === 0
          && endedRecord.closedByUser === false
          && liveOf(healthAfterHidden) === null
          && hiddenTo > hiddenFrom
          && pidIsAlive(authority.pid),
        endedRecord
          ? `exit ${endedRecord.exitCode} at ${endedRecord.endedAt}, ${hiddenFrom} -> ${hiddenTo} `
            + 'bytes, session no longer live'
          : 'the session never ended',
      );
    } else {
      sink.claim(
        'the operation kept making progress for the whole hidden window',
        hiddenTo > hiddenFrom && pidIsAlive(authority.pid),
        `${hiddenFrom} -> ${hiddenTo} bytes over ${hiddenMs} ms with no consumer attached`,
      );
    }
    const peakRss = samples.reduce((max, s) => Math.max(max, s.rssBytes), 0);
    const firstRss = samples.length > 0 ? samples[0].rssBytes : 0;
    sink.claim(
      'the unwatched authority stayed bounded in memory',
      samples.length === 0 || peakRss < firstRss * 3 + 64 * 1024 * 1024,
      `rss ${Math.round(firstRss / 1048576)} -> ${Math.round(peakRss / 1048576)} MiB peak over `
        + `${samples.length} samples`,
    );

    // -------------------------------------------------------------------
    // Phase 5 — a NEW renderer reattaches from the dead one's cursor.
    // -------------------------------------------------------------------
    const resumeCursor = journalA.cursor ?? beforeKill.cursor;
    sink.claim(
      'the dead renderer left a self-consistent resume point on disk',
      Number.isInteger(resumeCursor)
        && resumeCursor > 0
        && byteLength(journalA.text) === resumeCursor - (journalA.startCursor ?? 0),
      `cursor ${resumeCursor} from ${journalA.lines} committed spans, `
        + `${byteLength(journalA.text)} painted bytes`
        + (journalA.discardedPartial ? ', one interrupted span discarded' : ''),
    );
    spawnRole('consumer', ['--label', 'b', '--from-offset', String(resumeCursor)]);
    const checkpointB = path.join(outDir, 'consumer-b.json');
    await waitFor('consumer B to serve its first answer', async () => {
      const state = readJson(checkpointB);
      return state && state.answers.length > 0 && state.markers.length > 0 ? state : null;
    }, 120000);
    // Let it settle so the receipt quotes a stable screen rather than a partial poll.
    await sleep(Math.max(1500, tickMs * 4));
    const finalB = readJson(checkpointB);
    const firstAnswerB = finalB.firstAnswer;

    // Read off the ANSWER, not off a separately-sampled health snapshot: it is
    // the answer that decides whether this reattach lost anything.
    const overflowed = firstAnswerB.retainedFromOffset > 0;
    const classification = overflowed ? 'overflowed' : 'retained';

    sink.claim(
      'the reattach answer closes the byte accounting exactly',
      firstAnswerB.requestedFromOffset + firstAnswerB.missingBytes + firstAnswerB.dataBytes
        === firstAnswerB.producedBytes
        && finalB.accountingViolations.length === 0,
      `${firstAnswerB.requestedFromOffset} + ${firstAnswerB.missingBytes} + ${firstAnswerB.dataBytes} `
        + `=== ${firstAnswerB.producedBytes}; ${finalB.accountingViolations.length} violations across `
        + `${finalB.polls} polls`,
    );
    sink.claim(
      'the reattach resumed at exactly the cursor the dead renderer had reached',
      firstAnswerB.requestedFromOffset === resumeCursor
        && (firstAnswerB.status === 'exact' ? firstAnswerB.fromOffset === resumeCursor : true),
      `resume cursor ${resumeCursor}, answer status ${firstAnswerB.status}, `
        + `fromOffset ${firstAnswerB.fromOffset}`,
    );

    // The audit runs on the CONCATENATED screens. B resumes at exactly the
    // offset A died on, so `A.txt + B.txt` is the stream a single uninterrupted
    // renderer would have painted - and a marker split by the moment of death
    // is reassembled instead of being counted as lost by both halves.
    const journalB = readConsumerJournal(path.join(outDir, 'consumer-b.jsonl'));
    const combined = journalA.text + journalB.text;
    // The joined screen, for a human reading the receipt.
    fs.writeFileSync(path.join(outDir, 'joined-screen.txt'), combined, 'utf8');
    const union = extractMarkers(combined, nonce);
    const markersB = extractMarkers(journalB.text, nonce);

    const counts = new Map();
    for (const index of union) counts.set(index, (counts.get(index) ?? 0) + 1);
    const duplicated = [...counts.entries()].filter(([, n]) => n > 1).map(([index]) => index);
    sink.claim(
      'no marker was delivered twice (no duplication across the reattach)',
      duplicated.length === 0,
      duplicated.length === 0
        ? `${union.length} markers on the joined screen, every index exactly once`
        : `duplicated indices: ${duplicated.slice(0, 20).join(', ')}`,
    );

    const sorted = [...new Set(union)].sort((left, right) => left - right);
    const holes = [];
    for (let index = 1; index < sorted.length; index += 1) {
      if (sorted[index] !== sorted[index - 1] + 1) {
        holes.push({
          after: sorted[index - 1],
          before: sorted[index],
          missing: sorted[index] - sorted[index - 1] - 1,
        });
      }
    }
    if (classification === 'retained') {
      sink.claim(
        'every marker produced while the renderer was dead was recovered exactly once',
        holes.length === 0
          && firstAnswerB.missingBytes === 0
          && firstAnswerB.status === 'exact'
          && markersB.length > 0,
        `contiguous #${sorted[0]}..#${sorted[sorted.length - 1]} (${sorted.length} markers), `
          + `${markersB.length} of them recovered by the resumed renderer, `
          + `missingBytes ${firstAnswerB.missingBytes}`,
      );
    } else {
      // The eviction mark is read off the ANSWER, not off a `/health` sample:
      // the stream keeps growing between the two reads, so comparing an answer
      // to a separately-sampled `retainedFromOffset` fails a correct host for
      // being fast. The invariant that actually holds is internal to the
      // answer - a `gap` starts exactly where retention starts.
      sink.claim(
        'the head the retention budget could not hold is reported as a COUNTED gap, not silence',
        firstAnswerB.status === 'gap'
          && firstAnswerB.missingBytes > 0
          && firstAnswerB.fromOffset === firstAnswerB.retainedFromOffset
          && firstAnswerB.requestedFromOffset + firstAnswerB.missingBytes === firstAnswerB.fromOffset,
        `${firstAnswerB.missingBytes} bytes evicted by the retention budget and reported as `
          + `such; ${holes.length} marker hole(s); gap starts at retention head `
          + `${firstAnswerB.retainedFromOffset}`,
      );
    }

    if (endingMode) {
      // The whole point of the ending arm: the run's LAST marker - produced
      // after the renderer died, and after the live ring stopped existing -
      // has to be on the resumed screen.
      const lastMarker = `SOAK-${nonce}-${iterations}`;
      sink.claim(
        'the ending no renderer was there to see was recovered from the durable transcript',
        combined.includes(lastMarker)
          && journalB.text.includes(lastMarker)
          && (firstAnswerB.status === 'exact' || firstAnswerB.status === 'gap'),
        `${lastMarker} present on the resumed screen; reattach answered `
          + `${firstAnswerB.status} with ${firstAnswerB.dataBytes} bytes`,
      );
    }

    // -------------------------------------------------------------------
    // Phase 6 — teardown, and the typed refusal a closed session must give.
    // -------------------------------------------------------------------
    await httpPost(port, token, '/close', {});
    const afterClose = await httpPost(port, token, '/attach', { fromOffset: resumeCursor });
    if (endingMode) {
      // A run that finished on its own is not a tab the user shut. A close call
      // aimed at a session that is already over must not retroactively make its
      // ending unreadable - the two events stay distinguishable.
      sink.claim(
        'a run that finished by itself stays readable after a close call it never needed',
        (afterClose.replay.status === 'exact' || afterClose.replay.status === 'gap')
          && byteLength(afterClose.replay.data) > 0,
        `status ${afterClose.replay.status}, ${byteLength(afterClose.replay.data)} bytes`,
      );
      const ahead = await httpPost(port, token, '/attach', {
        fromOffset: firstAnswerB.producedBytes + 4096,
      });
      sink.claim(
        'a cursor ahead of what the finished run produced is still refused, with no bytes',
        ahead.replay.status === 'ahead_of_production'
          && ahead.replay.fromOffset === null
          && byteLength(ahead.replay.data) === 0,
        `status ${ahead.replay.status}, ${byteLength(ahead.replay.data)} bytes`,
      );
    } else {
      sink.claim(
        'a session the user closed refuses a reattach with a typed notice and zero bytes',
        afterClose.replay.status === 'unknown_session'
          && byteLength(afterClose.replay.data) === 0
          && afterClose.replay.fromOffset === null,
        `status ${afterClose.replay.status}, ${byteLength(afterClose.replay.data)} bytes`,
      );
    }

    receipt = {
      format: 'codevalanche-background-run-soak.v1',
      ok: sink.failures.length === 0,
      classification,
      startedAt,
      finishedAt: new Date().toISOString(),
      parameters: {
        hiddenMs,
        tickMs,
        port,
        productionRetentionBytes: PRODUCTION_RETENTION_BYTES,
        overflowPressureHintBytes: retentionBytes || null,
        workloadMarkerPaddingBytes: retentionBytes > 0 && !endingMode
          ? OVERFLOW_MARKER_PADDING_BYTES
          : 0,
        expect,
      },
      nonce,
      authority: {
        pid: authority.pid,
        ptyPid: authority.ptyPid,
        sessionId: authority.sessionId,
        survivedConsumerDeath: pidIsAlive(authority.pid),
      },
      consumerA: {
        pid: consumerPid,
        killed: true,
        cursorAtDeath: resumeCursor,
        committedSpans: journalA.lines,
        interruptedSpanDiscarded: journalA.discardedPartial,
        paintedBytes: byteLength(journalA.text),
        markers: { first: markersA[0], last: markersA[markersA.length - 1], count: markersA.length },
        accountingViolations: beforeKill.accountingViolations,
      },
      consumerB: {
        resumedFrom: resumeCursor,
        firstAnswer: firstAnswerB,
        committedSpans: journalB.lines,
        paintedBytes: byteLength(journalB.text),
        markers: { first: markersB[0], last: markersB[markersB.length - 1], count: markersB.length },
        accountingViolations: finalB.accountingViolations,
      },
      hiddenWindow: {
        producedBytesAtStart: hiddenFrom,
        producedBytesAtEnd: hiddenTo,
        producedDuringHidden: hiddenTo - hiddenFrom,
        samples,
        pushedFramesDiscarded: healthAfterHidden.pushed.frames,
      },
      markerAudit: {
        duplicatedIndices: duplicated,
        holes,
        firstIndex: sorted[0] ?? null,
        lastIndex: sorted[sorted.length - 1] ?? null,
        distinctCount: sorted.length,
        totalOccurrences: union.length,
      },
      claims: sink.claims,
      failures: sink.failures,
    };

    // Both arms are honest passes (owner ruling, 2026-08-30). What `--expect`
    // catches is a run that landed in the OTHER arm than the one it set out to
    // test — an eight-hour job that quietly fit the budget proved nothing about
    // the gap path, and a short zero-loss run that overflowed proved nothing
    // about zero loss.
    if (expect !== 'either' && classification !== expect) {
      receipt.ok = false;
      receipt.failures = [
        ...receipt.failures,
        `expected_${expect}_arm_but_run_was_${classification}`,
      ];
    }
  } finally {
    // Only processes this run spawned, only by their tracked pids.
    try { await httpPost(port, token, '/stop', {}); } catch { /* already gone */ }
    await sleep(500);
    for (const entry of spawned) {
      if (pidIsAlive(entry.pid)) await killTrackedPid(entry.pid);
    }
  }

  const receiptPath = path.join(outDir, 'soak-receipt.json');
  writeJsonAtomic(receiptPath, receipt);
  process.stdout.write(`\n${receipt.ok ? 'SOAK PASS' : 'SOAK FAIL'} — ${receiptPath}\n`);
  if (!receipt.ok) process.stdout.write(`failures: ${receipt.failures.join(', ')}\n`);
  process.exit(receipt.ok ? 0 : 1);
}

// ---------------------------------------------------------------------------

const args = parseArgs(process.argv.slice(2));
const role = typeof args.role === 'string' ? args.role : 'orchestrator';

const entry = role === 'authority'
  ? runAuthority
  : role === 'consumer'
    ? runConsumer
    : runOrchestrator;

entry(args).catch((error) => {
  process.stderr.write(`[${role}] ${error?.stack ?? error?.message ?? String(error)}\n`);
  process.exit(1);
});
