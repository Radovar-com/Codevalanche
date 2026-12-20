import { expect } from '../../fixtures/installed'
import { api, freshConversation, openConversation, selectHarness, selectPermission, send, finish, ids, readRun, commandPrompt, type JourneyApp, type BaselineProject } from '../../lib/user-journeys'
import type { CodevalancheWorkspaceConversationEntry } from '../../../lib/codevalanche/workspace/schemas/delivery'
import type { CodevalancheWorkspaceConversationSummary } from '../../../lib/codevalanche/workspace/workspaceConversationTypes'
import type { QueueAuthoritySnapshot } from '../../../app/studio/_components/containers/agentChatQueueClientModel'
import { getCodevalancheAgentRunHistory } from '../../../lib/agent/codevalancheAgentProtocolClient'
import { deflateSync } from 'node:zlib'

export type Conversation = CodevalancheWorkspaceConversationSummary
export const side = (app: JourneyApp) => app.page.getByTestId('codevalanche-studio-side-chat')
export const mainInput = (app: JourneyApp) => app.page.locator('[data-testid="codevalanche-composer-editor-row"]:not([data-testid="codevalanche-studio-side-chat"] [data-testid="codevalanche-composer-editor-row"]) textarea')
export const sideInput = (app: JourneyApp) => side(app).getByTestId(ids.composer).locator('textarea')
export const tabs = (app: JourneyApp) => app.page.getByTestId('codevalanche-pane-chat-tabs').getByRole('tab')
export const workspaceRoute = (w: BaselineProject) => `/api/codevalanche/workspaces/${encodeURIComponent(w.id)}`
export async function conversations(app: JourneyApp, w: BaselineProject): Promise<Conversation[]> {
  return (await api(app, `${workspaceRoute(w)}/conversations`)).conversations
}
export async function report(app: JourneyApp, w: BaselineProject): Promise<CodevalancheWorkspaceConversationEntry[]> {
  const result = await api(app, `${workspaceRoute(w)}/conversations/${encodeURIComponent(w.conversationId)}/report`)
  expect(result.report.workspaceId).toBe(w.id)
  expect(result.report.entriesTruncated).not.toBe(true)
  return result.report.entries
}
export const messages = (entries: CodevalancheWorkspaceConversationEntry[]) => entries.filter(row => row.kind === 'user' || row.kind === 'agent')
export const content = (entries: CodevalancheWorkspaceConversationEntry[]) => messages(entries).map(row => ({ kind: row.kind, body: row.body }))
export async function setup(app: JourneyApp, code: string) {
  const w = await freshConversation(app, 'codex', code)
  await openConversation(app, w)
  const close = app.page.getByTestId('codevalanche-pane-close-chat')
  if (await close.isVisible()) await close.click()
  await selectHarness(app, 'codex')
  await selectPermission(app, 'codex', 'full')
  return w
}
export async function completed(app: JourneyApp, w: BaselineProject, prompt: string) {
  await finish(app, await send(app, w, prompt), 'codex')
  await expect.poll(async () => messages(await report(app, w)).filter(row => row.kind === 'user' && row.body === prompt).length).toBe(1)
  return report(app, w)
}
export async function source(app: JourneyApp, code: string) {
  const w = await setup(app, code)
  const marker = `PLAYLIST_${code}_SOURCE`
  const entries = await completed(app, w, `Reply exactly ${marker}. Do not use tools or modify files.`)
  expect(messages(entries).some(row => row.kind === 'agent' && row.body.includes(marker))).toBe(true)
  return { w, entries, marker }
}
export async function openSide(app: JourneyApp, w: BaselineProject, add = false) {
  const before = new Set((await conversations(app, w)).map(row => row.id))
  if (add) await app.page.getByTestId('codevalanche-pane-chat-tabs-add').click()
  else await app.page.getByTestId('codevalanche-pane-bar-chat').click()
  await expect(sideInput(app)).toBeVisible({ timeout: 30_000 })
  let copied: Conversation | undefined
  await expect.poll(async () => {
    const fresh = (await conversations(app, w)).filter(row => !before.has(row.id) && row.sideChat && row.forkedFromConversationId === w.conversationId)
    expect(fresh.length, 'Un click trebuie să creeze cel mult un side chat.').toBeLessThanOrEqual(1)
    copied = fresh[0]
    return copied?.id ?? ''
  }, { timeout: 30_000 }).not.toBe('')
  expect(copied!.workspaceId).toBe(w.id)
  expect(copied!.forkedAt).toMatch(/^\d{4}-/u)
  await expect(side(app).getByTestId('codevalanche-studio-side-chat-copy')).toBeVisible()
  return { ...w, conversationId: copied!.id, conversationTitle: copied!.title }
}
export async function sideReply(app: JourneyApp, w: BaselineProject, prompt: string, marker: string) {
  const history = async () => {
    const answer = await getCodevalancheAgentRunHistory({ workspaceRoot: w.rootDir, fetchImpl: async route => {
      const response = await app.page.evaluate(async route => {
        if (!route.startsWith('/api/codevalanche-desktop/agent/runs')) throw Error('Istoricul trebuie citit prin protocolul aplicației.')
        const result = await fetch(route, { credentials: 'same-origin', cache: 'no-store' })
        return { ok: result.ok, data: await result.json() }
      }, route)
      return { ok: response.ok, json: async () => response.data }
    } })
    expect(answer.ok).toBe(true)
    return answer.runs.filter(row => row.workspaceId === w.id && row.conversationId === w.conversationId)
  }
  const before = new Set((await history()).map(row => row.runId))
  await sideInput(app).fill(prompt)
  await side(app).getByTestId(ids.send).click()
  let runId = ''
  await expect.poll(async () => {
    const fresh = (await history()).filter(row => !before.has(row.runId))
    expect(fresh.length).toBeLessThanOrEqual(1)
    runId = fresh[0]?.runId ?? ''
    return runId
  }, { timeout: 45_000 }).not.toBe('')
  await expect.poll(async () => {
    const state = (await readRun(app, runId)).state!
    expect(['failed', 'cancelled', 'interrupted']).not.toContain(state.status)
    expect(state.engine?.modelChoice?.harnessId).toBe('codex')
    return state.status
  }, { timeout: 150_000 }).toBe('finished')
  await expect(side(app).getByTestId(ids.assistantMessage).last().getByTestId(ids.assistantBody)).toHaveText(marker)
  const saved = messages(await report(app, w))
  expect(saved.filter(row => row.kind === 'user' && row.body === prompt)).toHaveLength(1)
  expect(saved.filter(row => row.kind === 'agent' && row.body.trim() === marker)).toHaveLength(1)
}
export async function fork(app: JourneyApp, w: BaselineProject) {
  const before = new Set((await conversations(app, w)).map(row => row.id))
  // The actual row supports ContextMenu; the visible translated action is the production command.
  const link = app.page.locator(`[data-codevalanche-sidebar-row="${w.conversationId}"]`)
  await expect(link).toBeVisible()
  await link.click({ button: 'right' })
  await app.page.getByRole('menuitem', { name: /^(Fork chat|Ramifică conversația)$/u }).click()
  let child: Conversation | undefined
  await expect.poll(async () => {
    const fresh = (await conversations(app, w)).filter(item => !before.has(item.id) && item.forkedFromConversationId === w.conversationId && !item.sideChat)
    expect(fresh.length).toBeLessThanOrEqual(1)
    child = fresh[0]
    return child?.id ?? ''
  }, { timeout: 30_000 }).not.toBe('')
  await expect(mainInput(app)).toBeVisible()
  expect(child!.workspaceId).toBe(w.id)
  return { ...w, conversationId: child!.id, conversationTitle: child!.title }
}

type Upload = { id: string; batchId: string; fileName: string; mimeType: string; sizeBytes: number; kind: 'image' | 'document' }
export async function attach(app: JourneyApp, w: BaselineProject, fileName: string, mimeType: string, bytes: Buffer): Promise<Upload> {
  const upload = app.page.waitForResponse(response => new URL(response.url()).pathname === `${workspaceRoute(w)}/chat-attachments` && response.request().method() === 'POST')
  // This is the real input and onChange handler; no attachment store or renderer state is injected.
  await app.page.locator('input[type="file"]:not([webkitdirectory]):not([directory])').setInputFiles({ name: fileName, mimeType, buffer: bytes })
  const response = await upload
  expect(response.ok()).toBe(true)
  const payload = await response.json()
  expect(payload.attachment).toMatchObject({ fileName, mimeType, sizeBytes: bytes.length })
  expect(typeof payload.attachment.id).toBe('string')
  await expectStoredBytes(app, w, payload.attachment.id, bytes)
  await expect(app.page.getByTestId('studio-pending-attachments')).toContainText(fileName)
  await expect.poll(() => app.page.evaluate(({ suffix, attachmentId }) => {
    const key = Object.keys(localStorage).find(key => key.startsWith('codevalanche-studio:composer-draft:v2:') && key.endsWith(suffix))
    const draft = key ? JSON.parse(localStorage.getItem(key) || 'null') : null
    return draft?.attachments?.some((item: { id?: string; status?: string }) => item.id === attachmentId && item.status === 'ready') ?? false
  }, { suffix: `:${encodeURIComponent(w.id)}:${encodeURIComponent(w.conversationId)}`, attachmentId: payload.attachment.id })).toBe(true)
  return payload.attachment
}
export async function storedBytes(app: JourneyApp, w: BaselineProject, attachmentId: string) {
  return app.page.evaluate(async route => {
    const response = await fetch(route, { credentials: 'same-origin', cache: 'no-store' })
    if (!response.ok) throw Error(`Fișierul atașat nu poate fi citit: ${response.status}`)
    return Array.from(new Uint8Array(await response.arrayBuffer()))
  }, `${workspaceRoute(w)}/chat-attachments?attachmentId=${encodeURIComponent(attachmentId)}`)
}
export async function expectStoredBytes(app: JourneyApp, w: BaselineProject, attachmentId: string, bytes: Buffer) {
  expect(Buffer.from(await storedBytes(app, w, attachmentId))).toEqual(bytes)
}
export const pasted = (code: string) => `${code} început cu diacritice șțâîă\n${Array.from({ length: 110 }, (_, i) => `${i}: context de probă complet, fără conturi sau secrete.`).join('\n')}\n${code} FINAL_EXACT`
export async function paste(app: JourneyApp, text: string) {
  await mainInput(app).focus()
  // Drive the textarea's real paste handler with clipboard text; never call an internal action.
  await mainInput(app).evaluate((element, value) => {
    const clipboardData = new DataTransfer()
    clipboardData.setData('text/plain', value)
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
  }, text)
  await expect(app.page.getByTestId('studio-composer-pasted-text-card')).toHaveAttribute('data-attachment-state', 'ready', { timeout: 30_000 })
}
function pngCrc32(bytes: Buffer) {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
  }
  return (crc ^ 0xffffffff) >>> 0
}
function pngChunk(kind: string, data: Buffer) {
  const chunk = Buffer.alloc(data.length + 12)
  chunk.writeUInt32BE(data.length, 0)
  chunk.write(kind, 4, 4, 'ascii')
  data.copy(chunk, 8)
  chunk.writeUInt32BE(pngCrc32(chunk.subarray(4, 8 + data.length)), 8 + data.length)
  return chunk
}
function buildPngFixture() {
  // An opaque 32×32 RGBA image, far above the real <=2×2 / <=512-byte placeholder gate.
  const width = 32, height = 32
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  const scanlines = Buffer.alloc(height * (1 + width * 4))
  let seed = 0x1082026
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = y * (1 + width * 4) + 1 + x * 4
      for (let channel = 0; channel < 3; channel++) {
        seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5
        scanlines[offset + channel] = seed & 255
      }
      scanlines[offset + 3] = 255
    }
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), pngChunk('IHDR', ihdr), pngChunk('IDAT', deflateSync(scanlines, { level: 0 })), pngChunk('IEND', Buffer.alloc(0))])
}
export const png = buildPngFixture()
export async function queued(app: JourneyApp, w: BaselineProject): Promise<QueueAuthoritySnapshot> {
  const answer = await api(app, `${workspaceRoute(w)}/prompt-queue?conversationId=${encodeURIComponent(w.conversationId)}`)
  expect(answer.snapshot).toMatchObject({ workspaceId: w.id, conversationId: w.conversationId })
  return answer.snapshot
}
export async function holdQueue(app: JourneyApp, code: string) {
  const w = await setup(app, code)
  await app.page.getByTestId(ids.sidebar).getByRole('button', { name: /^(Settings|Setări)$/u }).click()
  await app.page.locator('#codevalanche-settings-tab-general').click()
  await app.page.getByTestId('codevalanche-composer-follow-up-behavior').click()
  await app.page.getByRole('option', { name: /^(Queue|Pune la coadă)$/u }).click()
  await expect.poll(async () => (await api(app, '/api/codevalanche-desktop/settings')).settings.composer.followUpBehavior).toBe('queue')
  await openConversation(app, w)
  await selectPermission(app, 'codex', 'ask')
  const runId = await send(app, w, commandPrompt(`hold-${code}.txt`, `${code}_APPROVED\n`))
  await expect.poll(async () => (await readRun(app, runId)).state?.pendingApprovalIds.length, { timeout: 60_000 }).toBeGreaterThan(0)
  await expect(app.page.getByTestId(ids.approvalCard)).toBeVisible()
  return { w, runId }
}
export const queueBubbles = (app: JourneyApp) => app.page.getByTestId('codevalanche-queued-message-bubbles').getByTestId('codevalanche-queued-message')
export const queueBubble = (app: JourneyApp, body: string) => queueBubbles(app).filter({ hasText: body })
export async function expectQueueHeld(app: JourneyApp, w: BaselineProject, runId: string, code: string) {
  expect((await readRun(app, runId)).state?.status).toBe('cancelled')
  const snapshot = await queued(app, w)
  expect(snapshot.dispatchPaused).toBe(true)
  expect(snapshot.claims).toHaveLength(0)
  expect(snapshot.steering ?? []).toHaveLength(0)
  const history = await getCodevalancheAgentRunHistory({ workspaceRoot: w.rootDir, fetchImpl: async route => ({
    ok: true, json: async () => api(app, route),
  }) })
  expect(history.ok).toBe(true)
  expect(history.runs.filter(row => row.workspaceId === w.id && row.conversationId === w.conversationId).map(row => row.runId),
    'O coadă ținută pe loc nu trebuie să pornească o tură nouă prin editare sau reordonare.').toEqual([runId])
  const fileStatus = await app.page.evaluate(async route => (await fetch(route, { credentials: 'same-origin', cache: 'no-store' })).status,
    `${workspaceRoute(w)}/files?path=${encodeURIComponent(`hold-${code}.txt`)}`)
  expect(fileStatus, 'Comanda protejată nu trebuie executată prin oprirea sau editarea cozii.').toBe(404)
  return snapshot
}
/** Sent rows are immutable. Stop holds the same durable rows for explicit edits. */
export async function holdQueuedMessagesForEditing(app: JourneyApp, w: BaselineProject, runId: string, code: string) {
  const before = await queued(app, w)
  expect(before.rows.length).toBeGreaterThan(0)
  expect(before.dispatchPaused).toBe(false)
  expect(before.claims).toHaveLength(0)
  expect(before.steering ?? []).toHaveLength(0)
  expect((await readRun(app, runId)).state!.pendingApprovalIds.length).toBeGreaterThan(0)
  await expect(queueBubbles(app)).toHaveCount(before.rows.length)
  for (const row of before.rows) {
    const bubble = queueBubble(app, row.payload.body)
    await expect(bubble).toHaveAttribute('data-mid-run-phase', 'waiting')
    await expect(bubble.getByTestId('codevalanche-mid-run-message-edit')).toHaveCount(0)
    await expect(bubble.getByTestId('codevalanche-mid-run-message-menu-trigger')).toHaveCount(0)
  }
  await app.page.getByTestId(ids.stop).click()
  await expect.poll(async () => (await readRun(app, runId)).state?.status).toBe('cancelled')
  await expect.poll(async () => (await queued(app, w)).dispatchPaused).toBe(true)
  const held = await expectQueueHeld(app, w, runId, code)
  expect(held.rows, 'Stop trebuie să păstreze identitatea, revizia, conținutul și atașamentele fiecărui rând.').toEqual(before.rows)
  for (const row of held.rows) {
    const bubble = queueBubble(app, row.payload.body)
    await expect(bubble).toHaveAttribute('data-mid-run-phase', 'held')
    await expect(bubble.getByTestId('codevalanche-mid-run-message-edit')).toBeVisible()
    await expect(bubble.getByTestId('codevalanche-mid-run-message-menu-trigger')).toBeVisible()
  }
  return held
}
export async function enqueue(app: JourneyApp, w: BaselineProject, body: string) {
  await mainInput(app).fill(body)
  await app.page.getByTestId(ids.send).click()
  await expect.poll(async () => (await queued(app, w)).rows.filter(row => row.payload.body === body).length).toBe(1)
  await expect(queueBubble(app, body), 'Mesajul trebuie afișat în bulele reale ale conversației, nu în panelul de coadă retras.').toBeVisible()
}
