/**
 * Bounded integration hunk for I14. The canonical CLI remains the producer.
 * This does not execute or activate an inactive delivery snapshot.
 */
const edits = [
    ["import { GATE_PHASES } from './canonical-gate-phases.mjs';",
      "import { GATE_PHASES } from './canonical-gate-phases.mjs';\nimport { createCanonicalPhaseSession } from './gate/canonical-phase-checkpoints.mjs';"],
    ["const SCOPE = arg('scope', 'all');",
      "const SCOPE = arg('scope', 'all');\nconst CHECKPOINT_ROOT = arg('checkpoint-root', '');\nconst RESUME = argv.includes('--resume');\nconst NPM_CLI = arg('npm-cli', '');\nif ((RESUME && !CHECKPOINT_ROOT) || (CHECKPOINT_ROOT && (!NPM_CLI || !path.isAbsolute(NPM_CLI)))) {\n  console.error('checkpoint/resume requires an absolute --checkpoint-root and the actual --npm-cli path');\n  process.exit(2);\n}"],
    ["function runPhase(phase, ledgerRoot) {", "function runPhase(phase, ledgerRoot, receiptPort = null) {"],
    ["const child = spawn('npm', canonicalNpmArguments(phase), {",
      "const phaseArgs = canonicalNpmArguments(phase);\n    if (receiptPort?.producerReceipt) phaseArgs.push('--', '--observe-test-outcomes', '--receipt', receiptPort.producerReceipt);\n    const child = spawn(receiptPort ? process.execPath : 'npm', receiptPort ? [NPM_CLI, ...phaseArgs] : phaseArgs, {"],
    ["shell: true,", "shell: receiptPort === null,"],
    ["const collect = (buf) => {", "const collect = (buf) => {\n      receiptPort?.onOutput(buf);"],
    ["child.stdout.on('data', collect);", "child.once('spawn', () => receiptPort?.onStarted());\n    child.stdout.on('data', collect);"],
    ["const results = [];",
      "const results = [];\nconst phaseSession = CHECKPOINT_ROOT ? createCanonicalPhaseSession({\n  root: process.cwd(), outputRoot: CHECKPOINT_ROOT, phases: selected, scripts: packageScripts, resume: RESUME, scope: SCOPE,\n  executionPolicy: { timeoutMs: TIMEOUT_MS },\n  inputPaths: ['scripts/canonical-gate.mjs', 'scripts/canonical-gate-phases.mjs', 'scripts/canonical-gate-plan.mjs', 'scripts/release/production-readiness-internal.mjs', NPM_CLI],\n  commandForPhase: phase => ({ command: process.execPath, args: [NPM_CLI, ...canonicalNpmArguments(phase)] }),\n}) : null;"],
    ["const r = blockReason ? blockedPhase(phase, blockReason)\n      : await runPhase(phase, path.join(scratchRoot, phase.id.replace(/[:/]/g, '_'), 'ledger'));",
      "const r = phaseSession\n      ? await phaseSession.run(phase, port => blockReason ? blockedPhase(phase, blockReason) : runPhase(phase, path.join(scratchRoot, phase.id.replace(/[:/]/g, '_'), 'ledger'), port), { blockedReason: blockReason ?? null })\n      : blockReason ? blockedPhase(phase, blockReason) : await runPhase(phase, path.join(scratchRoot, phase.id.replace(/[:/]/g, '_'), 'ledger'));"],
    ["schema: 'codevalanche.canonical-gate@1',",
      "schema: 'codevalanche.canonical-gate@1',\n        ...(phaseSession ? { phaseSession: phaseSession.report() } : {}),"],
]
export function connectCanonicalCheckpointPort(source) {
  source = source.replaceAll("\r\n", "\n")
  for (const [before, after] of edits) {
    if (source.split(before).length !== 2) throw Error("canonical checkpoint port needs I14 reconciliation at: " + before)
    source = source.replace(before, after)
  }
  return source
}

/** Shadow only the added port, preserving the current canonical producer. */
export function disconnectCanonicalCheckpointPort(source) {
  source = source.replaceAll("\r\n", "\n")
  if (!source.includes("import { createCanonicalPhaseSession } from './gate/canonical-phase-checkpoints.mjs';")) return source
  for (const [before, after] of [...edits].reverse()) {
    if (source.split(after).length !== 2) throw Error("canonical checkpoint shadow needs I14 reconciliation at: " + after)
    source = source.replace(after, before)
  }
  return source
}
