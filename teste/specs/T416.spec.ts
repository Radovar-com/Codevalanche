import fs from 'node:fs/promises'
import { test, expect } from '../fixtures/installed.ts'
import { readCoordinatorMissionRows, startSimulatedMission } from '../lib/mission-journey.ts'
import { assertPlainPath } from '../lib/report-files.mjs'
import { api, history, journey, readRun, response } from '../lib/user-journeys.ts'
import type { InstalledApp } from '../lib/installed-app.ts'

const code = 'T416'
const workerTitle = 'QA T416 shared worker title'
const answer = 'MISSION_FIXTURE_OK'
type Mission = Awaited<ReturnType<typeof startSimulatedMission>>

async function setMarker(app: InstalledApp, mission: Mission, marker: string) {
  const { state } = await api(app, mission.route)
  const revision = state.project.settings.revision
  const updated = await api(app, mission.route, 'POST', { action: 'settings', expectedSettingsRevision: revision,
    patch: { goal: marker } })
  expect(updated.state.project.settings).toMatchObject({ goal: marker, revision: revision + 1 })
}

async function observeMission(app: InstalledApp, mission: Mission, marker: string) {
  const { workspace, worker, overview } = mission
  await expect.poll(async () => (await overview())?.tasks?.[0]?.state, { timeout: 45_000 })
    .toBe('done_not_verified')
  const view = (await overview())!
  expect(view.lifecycle).toBe('active')
  expect(view.tasks).toHaveLength(1)
  expect(view.threads).toHaveLength(1)
  const task = view.tasks![0]!
  expect(task).toMatchObject({ title: workerTitle, assignmentId: worker.assignmentId,
    conversationId: worker.conversationId, state: 'done_not_verified', nativeError: null, unread: true })
  expect(view.threads[0]).toMatchObject({ title: workerTitle, conversationId: worker.conversationId })
  if (task.taskRevision === null) throw new Error('Lipsește revizia sarcinii.')
  expect((await api(app, mission.route)).state.project.settings.goal).toBe(marker)

  const runs = await history(app, { ...workspace, conversationId: worker.conversationId })
  expect(runs).toHaveLength(1)
  const runId = runs[0]!.runId
  const native = await readRun(app, runId)
  expect(native.state?.status).toBe('finished')
  expect(native.state?.workspace?.id).toBe(workspace.id)
  expect(native.state?.workspace?.conversationId).toBe(worker.conversationId)

  const expected = 'From ' + workerTitle + ' (' + worker.conversationId + '), run ' + runId + ':\n\n' + answer
  await expect.poll(async () => (await readCoordinatorMissionRows(app, workspace)).map(row => row.body),
    { timeout: 20_000 }).toEqual([expected])
  const rows = await readCoordinatorMissionRows(app, workspace)
  expect(rows).toHaveLength(1)
  expect(rows[0]!.body).toBe(expected)
  return { workspaceId: workspace.id, coordinatorId: workspace.conversationId, marker, assignmentId: task.assignmentId,
    taskRevision: task.taskRevision, workerConversationId: task.conversationId, runId, row: rows[0]! }
}

test('T416 @P2 — Două misiuni păstrează separat agenții și rezultatele', async ({ app }, info) => {
  await journey(info, 'Două proiecte cu markeri diferiți au fiecare propriul agent, propria rulare și propriul rând de coordonare.', async () => {
    const firstMarker = 'QA_T416_PROIECT_A'
    const secondMarker = 'QA_T416_PROIECT_B'
    const first = await startSimulatedMission(app, code, workerTitle)
    await setMarker(app, first, firstMarker)
    const second = await startSimulatedMission(app, code, workerTitle)
    await setMarker(app, second, secondMarker)

    const left = await observeMission(app, first, firstMarker)
    const right = await observeMission(app, second, secondMarker)
    expect(left.workspaceId).not.toBe(right.workspaceId)
    expect(left.coordinatorId).not.toBe(right.coordinatorId)
    expect(left.assignmentId).not.toBe(right.assignmentId)
    expect(left.workerConversationId).not.toBe(right.workerConversationId)
    expect(left.runId).not.toBe(right.runId)
    expect(left.row.id).not.toBe(right.row.id)
    expect(left.row.body).not.toContain(right.workerConversationId)
    expect(right.row.body).not.toContain(left.workerConversationId)

    const foreign = await response(app, first.route, 'POST', { action: 'task', taskAction: 'mark_read',
      assignmentId: right.assignmentId, expectedTaskRevision: right.taskRevision })
    expect(foreign.status).toBe(409)
    expect(foreign.data).toMatchObject({ ok: false, error: 'projects_task_not_found' })
    const afterForeign = (await second.overview())!
    expect(afterForeign.tasks).toHaveLength(1)
    expect(afterForeign.tasks![0]).toMatchObject({ assignmentId: right.assignmentId, taskRevision: right.taskRevision, unread: true })
    expect(await readCoordinatorMissionRows(app, first.workspace)).toEqual([left.row])
    expect(await readCoordinatorMissionRows(app, second.workspace)).toEqual([right.row])

    const file = await assertPlainPath(info.outputPath('mission-isolation.json'))
    await fs.writeFile(file, JSON.stringify({ missions: [left, right], foreignAction: {
      status: foreign.status, error: foreign.data.error } }, null, 2) + '\n', { flag: 'wx' })
    await info.attach('Identitățile și rândurile separate ale celor două misiuni', { path: file, contentType: 'application/json' })
    return 'Proiectele au markeri distincți, iar agenții, rulările și rândurile sunt separate. Acțiunea asupra agentului celuilalt proiect este refuzată.'
  })
})
