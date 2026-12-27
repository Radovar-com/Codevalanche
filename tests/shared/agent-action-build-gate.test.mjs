import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import ts from 'typescript'
import { pasi, rezultatPas, verdict } from '../../scripts/disciplina/poarta.mjs'
import { disciplineReceiptProblem } from '../../scripts/release/discipline-receipt-gate.mjs'

const read = file => readFileSync(new URL('../../' + file, import.meta.url), 'utf8')
const check = 'scripts/contracts/check-agent-actions.mjs'
const windows = 'scripts/build-codevalanche-desktop-tauri-windows.mjs'
const linux = 'scripts/build-codevalanche-desktop-tauri-linux.mjs'

function statements(file, name) {
  const tree = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  assert.equal(tree.parseDiagnostics.length, 0, file)
  if (!name) return tree.statements
  const declarations = tree.statements.filter(node => ts.isFunctionDeclaration(node) && node.name?.text === name)
  assert.equal(declarations.length, 1, name)
  return declarations[0].body.statements
}

// Inspect direct statements so a comment, flag or conditional block cannot satisfy a gate.
function position(nodes, matches, label) {
  const found = nodes.filter(matches)
  assert.equal(found.length, 1, label)
  return nodes.indexOf(found[0])
}

function direct(nodes, source) {
  return position(nodes, node => ts.isExpressionStatement(node) && node.expression.getText() === source, source)
}

function starts(nodes, prefix) {
  return position(nodes, node => node.getText().startsWith(prefix), prefix)
}

test('the agent action check is required locally and in CI, including with no optional lists', () => {
  for (const local of [false, true]) {
    for (const listed of [false, true]) {
      const plan = pasi(() => listed, 'abc123', !local)
      const actions = plan.filter(step => step.id === 'agent-actions')
      assert.deepEqual(actions.map(step => step.argv), [['../contracts/check-agent-actions.mjs']])
      assert.ok(!actions[0].faraLista)
      assert.ok(plan.some(step => step.id === 'contracte-export-rust'))
      assert.ok(plan.some(step => step.id === 'status-rulare'))
      assert.ok(plan.some(step => step.id === 'clippy-agent-control'))
    }
  }
})

test('a green receipt predating agent action checks is insufficient', () => {
  const commit = 'a'.repeat(40)
  const steps = pasi(() => true).map(step => step.id)
  const receipt = {
    schema: 'codevalanche.disciplina-chitanta@1', commit, arboreCurat: true, ok: true,
    comparatCu: 'b'.repeat(40), pasi: steps.map(id => ({ id, iesire: 0 })),
  }
  assert.equal(disciplineReceiptProblem({ receipt, commit, steps }), null)
  receipt.pasi = receipt.pasi.filter(row => row.id !== 'agent-actions')
  assert.equal(disciplineReceiptProblem({ receipt, commit, steps }), 'discipline_steps_missing: agent-actions')
})

test('the discipline receipt keeps the reported mismatch or the failing exit code', () => {
  const step = pasi(() => true).find(row => row.id === 'agent-actions')
  const reason = 'OPRIT runs.question expected=3 actual=2'
  const mismatch = rezultatPas(step, 1, [reason, 'summary'])
  assert.deepEqual(mismatch.opriri, [reason])
  const missing = rezultatPas(step, 9, [])
  assert.deepEqual(missing.opriri, ['OPRIT agent-actions exit=9 diagnostics=0'])
  for (const row of [mismatch, missing]) {
    const outcome = verdict([row])
    assert.equal(outcome.ok, false)
    assert.deepEqual(outcome.rosii, ['agent-actions'])
  }
  assert.deepEqual(rezultatPas(step, 0, ['ok']).opriri, [])
})

test('every Windows profile checks contracts before preparing payloads and runs full checks before NSIS', () => {
  const nodes = statements(windows)
  const quick = direct(nodes, `runNode(["${check}"], bootstrapBaseBuildEnv)`)
  const full = direct(nodes, `runNode(["${check}", "--full"], bootstrapBaseBuildEnv)`)
  assert.ok(quick < starts(nodes, 'const tauriCli ='))
  assert.ok(quick < starts(nodes, 'await buildObservations.measureAsync("build:shell"'))
  assert.ok(starts(nodes, 'if (stopAfterUnpackedVerify)') < full)
  assert.ok(starts(nodes, 'if (previousApp)') < full)
  assert.ok(full < starts(nodes, 'await buildObservations.measureAsync("build:nsis"'))
  assert.ok(nodes.some(node => node.getText().includes('runTauri(["bundle", "--bundles", "nsis"')))
})

test('Linux checks even when reusing payloads, and the package function itself requires full checks', () => {
  const nodes = statements(linux)
  const quick = direct(nodes, `runNode(["${check}"])`)
  assert.ok(quick < starts(nodes, 'const tauriCli ='))
  assert.ok(quick < starts(nodes, 'if (!reuseStaged) {'))
  const deb = starts(nodes, 'const deb = buildCodevalancheDesktopDeb(')
  assert.ok(starts(nodes, 'if (argv.has("--stop-after-unpacked"))') < deb)
  assert.ok(starts(nodes, 'if (previousApp)') < deb)
  const pack = statements('scripts/codevalanche-desktop-deb.mjs', 'buildCodevalancheDesktopDeb')
  const full = direct(pack, 'runCodevalancheDebPackagingTool(process.execPath, [path.resolve(import.meta.dirname, "contracts/check-agent-actions.mjs"), "--full"])')
  assert.ok(full < starts(pack, 'const packageRoot ='))
  assert.ok(full < position(pack, node => ts.isTryStatement(node) && node.tryBlock.getText().includes('runCodevalancheDebPackagingTool("dpkg-deb"'), 'dpkg-deb'))
})

test('standalone Studio checks contracts before replacing any existing export', () => {
  const nodes = statements('scripts/astra129/build-static-studio.mjs', 'buildStaticStudio')
  const quick = direct(nodes, `await run(process.execPath, ['${check}'], { cwd: repositoryRoot })`)
  assert.ok(quick < direct(nodes, 'await preserveGenerated(staticExport)'))
  assert.ok(quick < starts(nodes, "await run(process.execPath, [path.join(repositoryRoot, 'node_modules/next/dist/bin/next')"))
})

test('the documented package commands use the gated scripts', () => {
  const { scripts } = JSON.parse(read('package.json'))
  assert.equal(scripts.disciplina, 'node scripts/disciplina/poarta.mjs')
  assert.equal(scripts['desktop:tauri:build:windows'], 'node ' + windows + ' --payload native')
  assert.ok(scripts['desktop:tauri:rehearsal:windows'].startsWith('node ' + windows + ' --rehearsal '))
  assert.equal(scripts['desktop:tauri:build:linux'], 'node ' + linux)
  assert.equal(scripts['build:desktop:windows'], 'npm run desktop:tauri:build:windows --')
})

test('consumer regressions and wire constants are checked even without full packaging', () => {
  const block = statements(check, 'main').find(ts.isTryStatement).tryBlock.statements
  const full = starts(block, 'if (full) {')
  assert.ok(starts(block, 'const fold = run("cargo",') < full)
  assert.ok(direct(block, 'node("scripts/contracts/check-route-build.mjs")') < full)
  const compatibility = starts(block, 'summary.compatibility = verifyCompatibilityTests(node("--test"')
  const consumption = starts(block, 'summary.consumers = verifyConsumerTests(node("--test"')
  assert.ok(compatibility < full && consumption < full)
  const expected = [
    "tests/contracts/agent-actions-1190-decisions.test.mts",
    "tests/contracts/agent-actions-1190-elicitation.test.mts",
    "tests/contracts/agent-actions-1190-history.test.mts",
    "tests/contracts/agent-actions-1190-journal.test.mts",
    "tests/contracts/agent-actions-1190-lists.test.mts",
    "tests/contracts/agent-actions-1190-pending.test.mts",
    "tests/contracts/agent-actions-1190-wire.test.mts",
    "tests/contracts/agent-actions-pending-scope.test.mts",
    "tests/contracts/agent-actions-protocol.test.mts",
  ]
  for (const file of expected) assert.ok(block[compatibility].getText().includes('"' + file + '"'), file)
  assert.ok(block[consumption].getText().includes('"tests/contracts/agent-action-consumption.test.mjs"'))
  assert.ok(block[consumption].getText().includes('"tests/contracts/agent-actions-question-integration.test.mjs"'))
  assert.ok(starts(block, "need(renderSearchFold(fold) === recorded") < full)
  assert.ok(direct(block, 'node("scripts/contracts/generate-wire-constants.mjs", "--check")') < full)
  assert.ok(direct(block, 'node("scripts/contracts/generate-git-reads.mjs", "--check")') < full)
  const publication = starts(block, 'void verifyWireTests(node("--test"')
  assert.ok(publication < full && block[publication].getText().includes('"tests/contracts/pr-publication.test.mts"'))
  assert.ok(direct(block, 'node("scripts/contracts/generate-archive-reads.mjs", "--check")') < full)
  assert.ok(direct(block, 'node("scripts/contracts/generate-local-server-reads.mjs", "--check")') < full)
  assert.ok(direct(block, 'summary.desktopHost = verifyDesktopMutations(inventory.operations, json("desktop-host-mutations"), verifyCases)') < full)
  assert.ok(direct(block, 'node("scripts/contracts/generate-project-reads.mjs", "--check")') < full)
  assert.ok(direct(block, 'node("scripts/contracts/generate-harness-catalog.mjs", "--check")') < full)
  assert.ok(direct(block, 'node("scripts/contracts/generate-conversation-report.mjs", "--check")') < full)
  assert.ok(direct(block, 'node("scripts/contracts/generate-activity-replies.mjs", "--check")') < full)
  assert.ok(direct(block, 'node("scripts/contracts/generate-automation-reads.mjs", "--check")') < full)
  assert.ok(direct(block, 'node("scripts/contracts/generate-project-views.mjs", "--check")') < full)
  assert.ok(direct(block, 'node("scripts/contracts/generate-diagnostic-preview.mjs", "--check")') < full)
  assert.ok(direct(block, 'node("scripts/contracts/generate-neural-replies.mjs", "--check")') < full)
  assert.ok(direct(block, 'node("scripts/contracts/generate-transfer-replies.mjs", "--check")') < full)
  assert.ok(direct(block, 'node("scripts/contracts/generate-chat-replies.mjs", "--check")') < full)
  const feed = starts(block, 'void (verifyWireTests(node("--test"')
  assert.ok(feed < full && block[feed].getText().includes('"tests/contracts/pr-feed.test.mts"'))
  const summary = starts(block, 'const summary = verifyBoundary(')
  for (const step of block.slice(0, summary)) assert.doesNotMatch(step.getText(), /\bsummary\./u)
  const restart = starts(block, 'summary.restartTests = verifyWireTests(node("--test"')
  assert.ok(restart < full && block[restart].getText().includes('"tests/contracts/desktop-host-restart.test.mts"'))
  const reset = starts(block, 'summary.safeResetTests = verifyWireTests(node("--test"')
  assert.ok(reset < full && block[reset].getText().includes('"tests/contracts/desktop-safe-reset.test.mts"'))
  const android = starts(block, 'summary.androidStatusTests = verifyWireTests(node("--test"')
  assert.ok(android < full && block[android].getText().includes('"tests/contracts/android-status.test.mts"'))
  const subscriptions = starts(block, 'summary.subscriptionTests = verifyWireTests(node("--test"')
  assert.ok(subscriptions < full && block[subscriptions].getText().includes('"tests/contracts/desktop-subscriptions.test.mts"'))
  const routeTests = starts(block, 'summary.routeTests = verifyWireTests(node("--test"')
  assert.ok(routeTests < full && block[routeTests].getText().includes('"tests/contracts/composed-routes.test.mjs"'))
  assert.ok(direct(block, 'node("scripts/contracts/generate-project-commands.mjs", "--check")') < full)
  const projectCommandTests = starts(block, 'summary.projectCommandTests = verifyWireTests(node("--test"')
  assert.ok(projectCommandTests < full && block[projectCommandTests].getText().includes('"tests/contracts/project-commands.test.mts"'))
  const ownerCardTests = starts(block, 'summary.ownerCardTests = verifyWireTests(node("--test"')
  assert.ok(ownerCardTests < full && block[ownerCardTests].getText().includes('"tests/contracts/owner-cards.test.mts"'))
  const windows = starts(block, 'summary.windowTests = verifyWireTests(node("--test"')
  assert.ok(direct(block, 'node("scripts/contracts/generate-window-events.mjs", "--check")') < windows)
  assert.ok(windows < full && block[windows].getText().includes('"tests/contracts/window-events.test.mjs"'))
  const reads = starts(block, 'verifyWireTests(node("--test"')
  assert.ok(reads < full)
  const inventories = starts(block, 'summary.vitrinaTests = verifyWireTests(node("--test"')
  assert.ok(inventories < full && block[inventories].getText().includes('"tests/contracts/vitrina-inventories.test.mts"'))
  const projectTests = block[reads].expression.arguments[0].arguments.map(arg => arg.text)
  assert.ok(projectTests.includes("tests/contracts/project-reads.test.mts"))
  assert.ok(projectTests.includes("tests/contracts/project-actions.test.mts"))
  assert.ok(direct(block, 'node("scripts/contracts/generate-settings-reads.mjs", "--check")') < full)
  const settings = starts(block, 'summary.settingsTests = verifyWireTests(node("--test"')
  assert.ok(settings < full)
  assert.ok(block[settings].expression.right.arguments[0].arguments.some(arg => arg.text === "tests/contracts/settings-reads.test.mts"))
  const storage = starts(block, 'summary.storageTests = verifyWireTests(node("--test"')
  assert.ok(storage < full && block[storage].getText().includes('"tests/contracts/storage-reads.test.mts"'))
  assert.ok(direct(block, 'node("--test", "--test-reporter=tap", "tests/contracts/usage-limits.test.mts")') < full)
  const links = starts(block, 'const wireLog = node("--test"')
  const proof = starts(block, 'summary.wireTests = verifyWireTests(wireLog,')
  const ops = position(block, node => ts.isVariableStatement(node)
    && node.getText() === 'const operations = messageOperations(read).operations', 'native message declarations')
  const ledger = direct(block, 'summary.messageMutations = verifyMessageMutations(wireLog, operations)')
  const consumers = direct(block, 'summary.messageConsumers = linkMessageConsumers(inventory, operations, read)')
  assert.ok(links < proof && proof < ops && ops < ledger && ledger < consumers && consumers < full)
  const args = block[links].declarationList.declarations[0].initializer.arguments.map(arg => arg.text)
  for (const file of ["contracts/wire-links.test.mjs", "contracts/recovery-client.test.mjs",
    "contracts/queued-steer-client.test.mjs", "contracts/prompt-queue-client.test.mjs", "contracts/protocol-reads-client.test.mjs", "contracts/run-events-client.test.mjs", "contracts/conversation-report.test.mjs", "contracts/run-steps-client.test.mjs", "contracts/run-direct-client.test.mjs", "contracts/run-attachments-client.test.mjs", "contracts/run-passive-client.test.mjs", "contracts/run-steer-client.test.mjs", "contracts/run-commands-client.test.mjs", "contracts/run-streams-client.test.mjs", "chat/queue-reply-failures.test.mts", "n10/r10-steer-stale-reservation.test.mts",
    "contracts/codevalanche-run-recovery-state-route.test.mts", "automations/automation-ownership-many-projects.test.mts",
    "automations/automation-form-limits.test.mts", "localization/codevalanche-studio-snapshot-restore-authority.test.mts",
    "agents/projects-merge-answer-limit.test.mts", "contracts/desktop-host-contract.test.mts",
    "contracts/workspace-ignored-folder.test.mts", "contracts/workspace-preview-reply.test.mts",
    "contracts/workspace-text-limits.test.mts", "shared/new-file-title-limit.test.mts",
    "shared/codevalanche-page-comment-emoji.test.mts", "shared/codevalanche-page-comment-turn.test.mts",
    "git/pull-request-form-limits.test.mts", "shared/codevalanche-cut-emoji-requests.test.mts",
    "automations/automation-zone-rules.test.mts", "chat/codevalanche-diff-quoted-file-names.test.mts", "chat/codevalanche-jfif-attachment-name.test.mts", "chat/codevalanche-relative-file-link-names.test.mts", "limits/codevalanche-usage-limit-codes-match-engine.test.mts", "settings/codevalanche-project-folders-letter-case.test.mts", "contracts/wire-rules.test.mjs",
    "contracts/agent-text-limits.test.mts",
    "contracts/codex-activity-text.test.mts",
    "contracts/git-status.test.mjs",
    "contracts/archive-replies.test.mts",
    "contracts/archive-project-reads.test.mts",
    "contracts/local-server-reads.test.mts",
    "contracts/folder-listing-read.test.mts",
    "contracts/git-picker.test.mjs",
    "contracts/workspace-inspection.test.mts",
    "contracts/workspace-result-versions.test.mts",
    "contracts/workspace-close.test.mjs",
    "contracts/desktop-host-mutations.test.mjs",
    "contracts/workspace-search-read.test.mts",
    "contracts/git-activity.test.mjs",
    "contracts/terminal-shells-read.test.mts",
    "contracts/run-steps-store.test.mjs",
    "contracts/workspace-artifacts-read.test.mts",
    "contracts/git-sidebar-read.test.mts",
    "contracts/git-preferences.test.mjs",
    "git/search-replace-preview-outdated.test.mts", "git/search-replace-undo-review.test.mts",
    "contracts/sidebar-conversations-read.test.mts",
    "contracts/activity-snapshot-read.test.mts",
    "contracts/chat-replies.test.mjs",
    "contracts/git-actions.test.mts",
    "contracts/activity-inbox-replies.test.mjs",
    "contracts/git-branch-pr.test.mts",
    "contracts/durable-replies.test.mts",
    "contracts/activity-replies-generator.test.mjs",
    "contracts/automation-reads.test.mts",
    "contracts/project-views.test.mjs",
    "contracts/diagnostic-preview.test.mts",
    "contracts/run-diff-inspection.test.mts",
    "settings/codevalanche-feedback-submit.test.mts",
    "contracts/neural-replies.test.mts",
    "contracts/project-view-types.test.mts",
    "contracts/automation-writes.test.mts",
    "contracts/pr-drafts.test.mts",
    "contracts/transcription-replies.test.mts",
    "contracts/onboarding-projects.test.mts",
    "contracts/project-views4.test.mjs",
    "contracts/voice-transcription-reply.test.mjs",
    "contracts/workspace-file-actions.test.mts",
    "contracts/transfer-replies.test.mts",
    "contracts/desktop-attachment-pick.test.mts",
    "contracts/editor-file-replies.test.mjs",
    "contracts/agent-actions-gate.test.mjs",
    "contracts/overview-owner-questions.test.mts",
    "contracts/page-edit-replies.test.mjs",
    "contracts/run-permission-client.test.mjs",
    "contracts/workspace-resource-replies.test.mjs",
    "contracts/studio-file-reports.test.mjs",
    "contracts/workspace-panel-attachments.test.mjs",
    "contracts/desktop-power-settings.test.mts",
    "contracts/start-receipts.test.mjs",
    "contracts/action-dispatch-links.test.mjs",
    "contracts/action-screen-links.test.mjs",
    "contracts/studio-response-aliases.test.mts",
    "contracts/run-start-declaration.test.mjs",
    "contracts/typed-http-owners.test.mjs",
    "contracts/voice-status-and-activity.test.mjs",
    "contracts/dictation-http-replies.test.mjs",
    "contracts/journal-replies.test.mjs",
    "contracts/project-action-status.test.mjs",
    "contracts/conversation-slice-read.test.mjs",
    "contracts/partial-review-notice.test.mjs",
    "chat/codevalanche-ai-review-confirmations.test.mts",
    "contracts/harness-catalog-reply.test.mjs",
    "contracts/review-ledger.test.mjs",
    "contracts/prompt-queue-owners.test.mjs",
    "contracts/run-events-screen.test.mjs",
    "contracts/run-start-screen.test.mjs", "contracts/run-input-chain.test.mjs",
    "contracts/prompt-queue-screen.test.mjs",
    "contracts/run-read-screen-chain.test.mjs",
    "contracts/run-execute-resume-screen.test.mjs",
    "contracts/live-stream-client.test.mjs", "components/codevalanche-running-work-visibility-stream.test.mts", "contracts/run-event-detail-owner.test.mjs", "contracts/run-event-detail-screen.test.mjs",
    "contracts/recovery-screen-chain.test.mjs",
    "contracts/workspace-attachment-flow.test.mjs",
    "contracts/context-occupancy.test.mjs",
    "contracts/context-occupancy-percent.test.mjs",
    "contracts/session-recovery-screen.test.mjs", "agents/codevalanche-recovery-continue-shown-run.test.mts",
    "contracts/message-consumers.test.mjs"]) {
    assert.ok(args.includes("tests/" + file), file)
  }
  assert.ok(starts(block, 'summary.regressions = verifyCases(json("agent-action-regressions")') < full)
})
