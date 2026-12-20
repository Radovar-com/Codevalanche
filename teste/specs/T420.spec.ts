import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { test, expect } from '../fixtures/installed.ts'
import { readMissionJournal } from '../lib/mission-scenario.mjs'
import { assertPlainPath, runEnvironment } from '../lib/report-files.mjs'
import { api, health, history, journey, seedBaseline } from '../lib/user-journeys.ts'
import {
  createJsonlCodevalancheAgentEventStore,
  readCodevalancheAgentDurableEventLogManifest,
  resolveCodevalancheAgentDurableEventLogPaths,
} from '../../lib/agent/codevalancheAgentDurableEventLog.ts'
import { createCodevalancheProjectsControlJournal } from '../../lib/projects/codevalancheProjectsControlJournal.ts'

const code = 'T420'
const goal = 'QA T420 — Obiectivul vechi rămâne exact.'
const workerTitle = 'QA T420 legacy worker'
const coordinatorText = 'QA T420 — Istoric coordonator.\nDouă  spații.'
const workerText = 'QA T420 — Istoric worker.\nPăstrează șirul exact.'
const memoryText = '# QA T420\r\n- Memorie sintetică, păstrată octet cu octet.\r\n'
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

test('T420 @P2 — Misiunea Node veche se deschide nativ, iar fișierele sursă păstrează octeții', async ({ app }, info) => {
  test.setTimeout(180_000)
  await journey(info, 'Migrarea nativă vede agentul, memoria și cele două conversații, fără ture de agent sau rescrierea surselor.', async () => {
    expect(app.missionScenario).toBe(code)
    // The fixture does not instantiate an account authority.
    const pulse = await health(app)
    expect(pulse).toMatchObject({ loggedIn: null, missionCliIdentity: 'CODEVALANCHE_PLAYLIST_MISSION_CLI_V1' })
    const run = runEnvironment()
    const profile = await assertPlainPath(app.profileRoot)
    expect(path.basename(profile)).toMatch(/^creator-desktop-test-[34]$/u)
    expect(await fs.realpath(profile)).toBe(await fs.realpath(run.profileRoot))
    const live = await assertPlainPath(path.join(profile, 'live'))
    const { projects } = await seedBaseline(app, false)
    const workspace = projects.find(row => row.key === 'alfa')
    if (!workspace) throw new Error('Proiectul sintetic alfa lipsește.')
    const root = await assertPlainPath(workspace.rootDir)
    const relative = path.relative(path.join(live, 'projects'), root)
    if (!relative || path.isAbsolute(relative) || relative.split(path.sep)[0] === '..') {
      throw new Error('Proiectul T420 trebuie să fie în directorul de proiecte al profilului QA.')
    }

    const workspaceRoute = '/api/codevalanche/workspaces/' + encodeURIComponent(workspace.id)
    const route = workspaceRoute + '/projects'
    expect((await api(app, route)).state.project).toBeUndefined()
    const { conversation } = await api(app, workspaceRoute + '/conversations', 'POST', { title: workerTitle })
    const workerConversationId = conversation.id as string
    expect(workerConversationId).not.toBe('')
    expect(workerConversationId).not.toBe(workspace.conversationId)
    expect(conversation.workspaceId).toBe(workspace.id)

    // The harness configuration refuses any unexpected turn. Only a stopped QA
    // instance permits the old Node writer to populate the signed control stream.
    await app.stop()
    await app.waitForExit(30_000)
    const timestamp = new Date().toISOString()
    const paths = resolveCodevalancheAgentDurableEventLogPaths(await assertPlainPath(path.join(live, 'agent-events-v2')))
    for (const file of [paths.manifestPath, paths.eventsPath, paths.auditPath, paths.headPath, paths.auditKeyPath, paths.anchorPath, paths.transactionPath]) {
      await assertPlainPath(file)
    }
    const manifest = readCodevalancheAgentDurableEventLogManifest(paths.rootDir)
    if (!manifest.audit || manifest.audit.keyStorage === 'external_file' || manifest.audit.keyPath) {
      throw new Error('T420 cere un jurnal QA semnat cu material local profilului.')
    }
    const store = createJsonlCodevalancheAgentEventStore({
      rootDir: paths.rootDir, createdAt: timestamp, leaseOwnerId: 'playlist-t420-legacy-node',
    })
    const scope = { tenantId: 'local-dev', principalId: 'local-user', projectId: workspace.id }
    const journal = createCodevalancheProjectsControlJournal({ store, scope, now: () => timestamp })
    expect(journal.read()).toHaveLength(0)
    journal.append({ operationId: 't420-create', expectedRevision: 0, expectedControllerTerm: 0, data: {
      kind: 'projects.transition', change: {
        project: { scope, mode: 'coordinator', lifecycle: 'active', coordinatorThreadId: 'thread:t420-coordinator', initialGoal: goal },
        threads: {
          'thread:t420-coordinator': { conversationId: workspace.conversationId, role: 'coordinator', status: 'working' },
          'thread:t420-worker': { conversationId: workerConversationId, role: 'worker', status: 'working',
            title: workerTitle, assignmentId: 'assignment:t420-worker', source: { runId: 'run_t420_legacy_worker' } },
        },
        assignments: { 'assignment:t420-worker': { instructions: 'T420 — instrucțiuni sintetice.' } },
      },
    } })
    journal.append({ operationId: 't420-finish', expectedRevision: 1, expectedControllerTerm: 1, data: {
      kind: 'projects.transition', change: {
        project: { lifecycle: 'paused' },
        threads: { 'thread:t420-worker': { status: 'resolved' } },
      },
    } })
    expect(journal.read().map(record => record.revision)).toEqual([1, 2])

    // Adopted projects keep conversation metadata in the tenant sidecar.
    const sidecar = await assertPlainPath(path.join(live, 'projects', scope.tenantId, workspace.id, '.creator'))
    const manifestPath = await assertPlainPath(path.join(sidecar, 'workspace.json'))
    const workspaceManifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'))
    expect(workspaceManifest).toMatchObject({ id: workspace.id, tenantId: scope.tenantId })
    expect(await fs.realpath(await assertPlainPath(workspaceManifest.rootDir))).toBe(await fs.realpath(root))
    const ledgerPath = await assertPlainPath(path.join(sidecar, 'conversation-messages.json'))
    const memoryPath = await assertPlainPath(path.join(root, 'docs', 'project-memory', 'MEMORY.md'))
    const messages = [
      { id: 't420-node-coordinator', conversationId: workspace.conversationId, role: 'user',
        title: 'Cerința veche', body: coordinatorText, createdAt: timestamp },
      { id: 't420-node-worker', conversationId: workerConversationId, role: 'assistant',
        title: 'Rezultatul vechi', body: workerText, createdAt: timestamp },
    ]
    for (const file of [ledgerPath, memoryPath]) await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(ledgerPath, JSON.stringify({ workspaceId: workspace.id, messages }, null, 2).replaceAll('\n', '\r\n') + '\r\n', { flag: 'wx' })
    await fs.writeFile(memoryPath, memoryText, { flag: 'wx' })
    const legacyFiles = { control: paths.eventsPath, audit: paths.auditPath, messages: ledgerPath, memory: memoryPath }
    const before = Object.fromEntries(await Promise.all(Object.entries(legacyFiles).map(async ([key, file]) =>
      [key, await fs.readFile(await assertPlainPath(file))] as const)))
    const exactHistory = async (conversationId: string, messageId: string, kind: string, body: string) => {
      const { report } = await api(app, workspaceRoute + '/conversations/' + encodeURIComponent(conversationId) + '/report')
      expect(report.workspaceId).toBe(workspace.id)
      expect(report.entriesTruncated).toBe(false)
      const rows = (report.entries as { id: string; kind: string; body: string }[]).filter(row => row.id === 'message:' + messageId)
      expect(rows).toEqual([expect.objectContaining({ id: 'message:' + messageId, kind, body })])
    }

    const observe = async () => {
      const { view } = await api(app, route + '?view=overview')
      expect(view).toMatchObject({ coordinatorConversationId: workspace.conversationId, lifecycle: 'stopped' })
      expect(view.tasks).toHaveLength(1)
      const task = view.tasks[0]
      expect(task).toMatchObject({ conversationId: workerConversationId, title: workerTitle, state: 'accepted_by_you' })
      expect(task.assignmentId).toMatch(/^agent_migrated_[a-f0-9]{24}$/u)
      expect((await api(app, route)).state.project.settings.goal).toBe(goal)
      const query = new URLSearchParams({ view: 'memory_file', name: 'MEMORY.md', conversationId: workspace.conversationId })
      const { view: memory } = await api(app, route + '?' + query)
      expect(memory).toMatchObject({ content: memoryText, sizeBytes: before.memory!.length, version: sha256(before.memory!) })
      await exactHistory(workspace.conversationId, messages[0]!.id, 'user', coordinatorText)
      await exactHistory(workerConversationId, messages[1]!.id, 'agent', workerText)
      for (const [name, file] of Object.entries(legacyFiles)) {
        expect((await fs.readFile(await assertPlainPath(file))).equals(before[name]!),
          'Fișierul Node trebuie păstrat octet cu octet: ' + name).toBe(true)
      }
      expect(await history(app, workspace)).toHaveLength(0)
      expect(await history(app, { ...workspace, conversationId: workerConversationId })).toHaveLength(0)
      return { assignmentId: task.assignmentId, taskRevision: task.taskRevision }
    }

    await app.restart()
    const first = await observe()
    await app.restart()
    expect(await observe()).toEqual(first)
    expect((await readMissionJournal(run, code)).filter(event => event.type === 'turn')).toHaveLength(0)

    await info.attach('Migrarea Node și octeții sursă', {
      body: Buffer.from(JSON.stringify({ streamId: journal.streamId, workerConversationId, ...first, agentTurns: 0,
        legacySha256: Object.fromEntries(Object.entries(before).map(([key, bytes]) => [key, sha256(bytes)])) })),
      contentType: 'application/json',
    })
    return 'Ruta nativă a deschis misiunea veche. Agentul, memoria și istoricul apar la ambele porniri, iar fișierele sursă sunt identice.'
  })
})
