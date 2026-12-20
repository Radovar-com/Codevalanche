import fs from 'node:fs/promises'
import { test, expect } from '../fixtures/installed.ts'
import { readCoordinatorMissionRows, startSimulatedMission } from '../lib/mission-journey.ts'
import { assertPlainPath } from '../lib/report-files.mjs'
import { api, history, journey, readRun, response } from '../lib/user-journeys.ts'
import { PLAYLIST_TEST_IDS as ids } from '../../components/ui/test-ids.ts'
import { ProjectsAttentionDiscoverySchema, type ProjectsAttentionView } from '../../lib/projects/codevalancheProjectsAttentionView.ts'

const code = 'T405'
const workerTitle = 'QA T405 approval worker'
const waitingMarker = '[codevalanche:missions.agentWaiting]'
const finalMarker = 'MISSION_FIXTURE_APPROVED'

test('T405 @P2 — Aprobarea agentului este vizibilă și permite continuarea', async ({ app }, info) => {
  await journey(info, 'Cererea de aprobare oprește workerul, apare în cele trei suprafețe și este acceptată din chatul workerului pentru evenimentul nativ exact.', async () => {
    const discoveryResponses: Promise<{ status: number; usable: boolean }>[] = []
    app.page.on('response', reply => {
      const url = new URL(reply.url())
      if (!url.pathname.endsWith('/projects') || url.searchParams.get('attentionDiscovery') !== '1') return
      discoveryResponses.push(reply.json().then(body => ({ status: reply.status(), usable: ProjectsAttentionDiscoverySchema.safeParse(body?.discovery).success }),
        () => ({ status: reply.status(), usable: false })))
    })
    const { workspace, worker, route, overview } = await startSimulatedMission(app, code, workerTitle)
    const workerScope = { ...workspace, conversationId: worker.conversationId }
    await expect.poll(async () => (await overview())?.tasks?.[0]?.state, { timeout: 30_000 }).toBe('waiting_on_you')
    const view = (await overview())!
    expect(view.tasks).toHaveLength(1)
    expect(view.tasks![0]).toMatchObject({ assignmentId: worker.assignmentId, conversationId: worker.conversationId, state: 'waiting_on_you' })
    expect(view.summary?.counts.waiting).toBe(1)

    const runs = await history(app, workerScope)
    expect(runs).toHaveLength(1)
    const runId = runs[0]!.runId
    const waiting = await readRun(app, runId)
    expect(waiting.state?.workspace?.id).toBe(workspace.id)
    expect(waiting.state?.workspace?.conversationId).toBe(worker.conversationId)
    expect(waiting.state?.status).toBe('waiting_approval')
    const requests = waiting.events?.filter(event => event.kind === 'approval.requested') ?? []
    expect(requests).toHaveLength(1)
    const request = requests[0]!
    const requestRef = 'native-request:' + runId + ':' + request.seq
    expect(waiting.state?.pendingApprovalIds).toHaveLength(1)
    const approvalId = waiting.state!.pendingApprovalIds[0]!
    expect(request.payload).toMatchObject({ approvalId, scope: 'terminal.exec',
      nativeRequest: { method: 'item/commandExecution/requestApproval', commandPreview: 'git status' } })

    const heading = 'From ' + workerTitle + ' (' + worker.conversationId + '), run ' + runId + ':\n\n'
    const report = () => readCoordinatorMissionRows(app, workspace)
    await expect.poll(async () => (await report()).map(row => row.body), { timeout: 20_000 })
      .toEqual([heading + waitingMarker])
    const waitingRow = (await report())[0]!
    const rendererDiscovery = await Promise.all(discoveryResponses)
    const discovery = await response(app, route + '?' + new URLSearchParams({ attentionDiscovery: '1', conversationId: workspace.conversationId }))
    const nativeDiscovery = ProjectsAttentionDiscoverySchema.safeParse(discovery.data?.discovery)
    await info.attach('Descoperirea Attention în renderer și la citirea nativă', {
      body: JSON.stringify({ renderer: rendererDiscovery, native: { status: discovery.status, usable: nativeDiscovery.success } }),
      contentType: 'application/json',
    })
    expect(discovery.ok).toBe(true)
    expect(nativeDiscovery.success).toBe(true)
    const coordinatorMessage = (id: string) => app.page.getByTestId(ids.assistantMessage)
      .and(app.page.locator('[data-message-id="' + id + '"]')).getByTestId(ids.assistantBody)
    await expect(coordinatorMessage(waitingRow.id)).toBeVisible()
    await expect(coordinatorMessage(waitingRow.id)).toHaveText(
      /^(Waiting on you: an approval or a question in its conversation\.|Te așteaptă: o aprobare sau o întrebare în conversația lui\.)$/u)

    const attention = (await api(app, route + '/attention?' + new URLSearchParams({ conversationId: workspace.conversationId }))) as ProjectsAttentionView & { ok: true }
    expect(attention.blocks).toHaveLength(1)
    const block = attention.blocks[0]!
    expect(block.messageId).toBe(waitingRow.id.replace(/^message:/u, ''))
    expect(block.conversationId).toBe(workspace.conversationId)
    expect(block.items).toHaveLength(1)
    const item = block.items[0]!
    expect(item).toMatchObject({ threadId: worker.assignmentId, conversationId: worker.conversationId,
      status: 'unresolved', requestRevision: request.seq, requestEventRef: requestRef })
    expect(item.request).toMatchObject({ kind: 'approval', runId, approvalId, scope: 'terminal.exec', command: 'git status' })

    const sidebar = app.page.getByTestId(ids.sidebar).getByTestId('project-coordinator-row')
      .and(app.page.locator('[data-workspace-id="' + workspace.id + '"]'))
    const signal = sidebar.getByTestId('sidebar-card-signal')
    await expect(signal).toBeVisible({ timeout: 20_000 })
    await expect(signal).toHaveAttribute('data-kind', 'permission')

    const panel = app.page.getByTestId('coordinator-overview-panel')
    if (!(await panel.isVisible())) await app.page.getByTestId('codevalanche-pane-bar-chat').click()
    await expect(panel).toBeVisible()
    const taskRow = panel.locator('[data-projects-task="' + worker.assignmentId + '"]')
    await taskRow.getByTestId('coordinator-attention').hover()
    await expect(taskRow.getByText('git status', { exact: true })).toBeVisible()
    await taskRow.getByRole('button', { name: workerTitle, exact: true }).click()

    const card = app.page.locator('[id="projects-native-request-' + requestRef + '"]')
    await expect(card).toBeVisible({ timeout: 20_000 })
    await expect(card.getByTestId(ids.approvalCard)).toContainText('git status')
    const decision = card.getByTestId(ids.approvalAllow)
    const path = '/api/codevalanche-desktop/agent/runs/' + encodeURIComponent(runId) + '/approve'
    const [posted] = await Promise.all([
      app.page.waitForResponse(reply => new URL(reply.url()).pathname === path && reply.request().method() === 'POST'),
      decision.click(),
    ])
    expect(posted.ok()).toBe(true)
    expect(await posted.json()).toMatchObject({ ok: true })
    expect(posted.request().postDataJSON()).toMatchObject({
      expectedRequestEventRef: requestRef, expectedRequestRevision: request.seq, approvalId, scope: 'terminal.exec', grant: 'auto',
    })

    await expect.poll(async () => (await readRun(app, runId)).state?.status, { timeout: 30_000 }).toBe('finished')
    const finished = await readRun(app, runId)
    const decisions = finished.events?.filter(event => event.kind === 'approval.granted') ?? []
    expect(decisions).toHaveLength(1)
    expect(decisions[0]!.seq).toBeGreaterThan(request.seq)
    expect(decisions[0]!.payload).toMatchObject({ approvalId, scope: 'terminal.exec' })
    const calls = finished.state?.toolCalls.filter(call => call.capabilityId === 'external_agent.run') ?? []
    expect(calls.map(call => call.status)).toEqual(['resolved'])
    expect(calls[0]!.output).toMatchObject({ assistantMessage: finalMarker })
    expect((await history(app, workerScope)).map(row => row.runId)).toEqual([runId])
    await expect.poll(async () => (await overview())?.tasks?.[0]?.state, { timeout: 20_000 }).toBe('done_not_verified')
    await expect.poll(async () => (await report()).map(row => row.body), { timeout: 20_000 })
      .toEqual([heading + waitingMarker, heading + finalMarker])
    const resultRow = (await report())[1]!
    await expect(coordinatorMessage(resultRow.id)).toHaveText(finalMarker)

    const file = await assertPlainPath(info.outputPath('mission-approval.json'))
    await fs.writeFile(file, JSON.stringify({ runId, assignmentId: worker.assignmentId, conversationId: worker.conversationId,
      requestRef, requestRevision: request.seq, decisionSeq: decisions[0]!.seq, approvalId,
      coordinatorRows: [waitingRow.id, resultRow.id], finalMarker }, null, 2) + '\n', { flag: 'wx' })
    await info.attach('Aprobarea nativă și rezultatul aceluiași agent', { path: file, contentType: 'application/json' })
    return 'Aprobarea a fost trimisă din cardul workerului, cu ID-ul și revizia cererii. Aceeași rulare s-a terminat cu rezultatul de aprobare.'
  })
})
