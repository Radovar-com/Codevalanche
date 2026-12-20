/**
 * The demo projects of the new tab bar, in the demo profile only
 * (`scripts/bara-figma-demo.mjs` points every root at `_demo-bara/` first).
 *
 * Written through the SHIPPED stores, like `codevalanche-ui-annotation-seed.mts`:
 * a hand-written ledger proves only the fixture. Ordinary conversations, a few
 * of them with a reply nobody has read, so the tabs' yellow count has real data
 * behind it. Names follow the approved prototype.
 *
 * Refuses to run on anything but the demo root: this writes projects.
 */
process.env.NODE_ENV ||= "development"
process.env.CODEVALANCHE_ALLOW_LOCAL_DEV ||= "1"

import fs from "node:fs"
import path from "node:path"

if (!process.env.CODEVALANCHE_WORKSPACE_ROOT?.includes("_demo-bara")) {
  console.error("Refuz: rădăcina nu e profilul demo. Pornește prin scripts/bara-figma-demo.mjs seed.")
  process.exit(1)
}

const { createCodevalancheWorkspace, listCodevalancheWorkspaces } =
  await import("../lib/codevalanche/workspace/workspaceStore.ts")
const { createWorkspaceConversation, updateWorkspaceConversation } =
  await import("../lib/codevalanche/workspace/workspaceConversations.ts")
const { readWorkspaceManifest, writeWorkspaceManifest } =
  await import("../lib/codevalanche/workspace/workspaceStoreManifest.ts")
const { appendWorkspaceConversationMessages } =
  await import("../lib/codevalanche/workspace/workspaceConversationMessages.ts")

type DemoConversation = { title: string; prompt: string; reply: string; unread?: boolean }

const reply = (title: string) => `Am terminat: ${title.toLowerCase()}. Datele sunt demo.`
const conversation = (title: string, unread = false): DemoConversation => ({
  title, prompt: title, reply: reply(title), unread,
})

const PROJECTS: ReadonlyArray<{ name: string; conversations: DemoConversation[] }> = [
  { name: "Magazin online", conversations: [conversation("Configurează plățile", true), conversation("Scrie textele de lansare"), conversation("Construiește pagina coșului")] },
  { name: "Catalog Web", conversations: [conversation("Repară selectorul de dată", true), conversation("Explică autentificarea")] },
  { name: "Sample Travel - West", conversations: [conversation("Repară eroarea de login")] },
  { name: "garden-demo", conversations: [conversation("Editor de niveluri pentru eroi")] },
  { name: "Website", conversations: [conversation("Pagina de prețuri"), conversation("Formular de contact")] },
  { name: "Docs site", conversations: [conversation("Ghid de pornire")] },
  { name: "Landing page", conversations: [conversation("Secțiunea de sus")] },
  { name: "Release One", conversations: [conversation("Mută pe noul API")] },
  { name: "Release Two", conversations: [conversation("Traduceri pentru Bosnia")] },
  { name: "Investments", conversations: [conversation("Raport lunar", true)] },
  { name: "My Travel", conversations: [conversation("Ecran de sold")] },
  { name: "Welcome Flow", conversations: [conversation("Fluxul de onboarding")] },
  { name: "Rulebook", conversations: [conversation("Reguli de validare")] },
  { name: "Commerce", conversations: [conversation("Coș de cumpărături")] },
  { name: "Noutăți versiune", conversations: [conversation("Tradu noutățile versiunii")] },
  { name: "Portal parteneri", conversations: [conversation("Pagina de cont")] },
]

const existing = new Set((await listCodevalancheWorkspaces({})).map((workspace) => workspace.name))
let clock = Date.now() - 1000 * 60 * 60 * 24 * 3
const at = () => new Date(clock += 1000 * 60 * 7).toISOString()
let messages = 0

for (const project of PROJECTS) {
  if (existing.has(project.name)) continue
  const workspace = await createCodevalancheWorkspace({
    name: project.name,
    templateId: "general_code_project",
    brief: "Proiect demo pentru noua bară.",
  })
  for (const item of project.conversations) {
    const created = await createWorkspaceConversation({ workspaceId: workspace.id, title: item.title, modelId: null })
    const common = { conversationId: created.id, modelId: "claude-opus-5", title: item.title }
    await appendWorkspaceConversationMessages({
      workspaceId: workspace.id,
      conversationId: created.id,
      trustPersistedRunStatus: true,
      messages: [
        { ...common, id: `cwcm_bara_${String(++messages).padStart(4, "0")}`, role: "user", body: item.prompt, createdAt: at() },
        { ...common, id: `cwcm_bara_${String(++messages).padStart(4, "0")}`, role: "assistant", body: item.reply, createdAt: at() },
      ],
    })
    if (!item.unread) {
      await updateWorkspaceConversation({ workspaceId: workspace.id, conversationId: created.id, readAt: new Date().toISOString() })
    }
  }
}

const HOUR = 1000 * 60 * 60
const CLAUDE = "anthropic:claude-opus-5-5"
const CHATGPT = "codex:gpt-5.6"
const STANDALONE: ReadonlyArray<{ title: string; hoursAgo: number; modelId: string; unread?: boolean }> = [
  { title: "Rezumă raportul trimestrial", hoursAgo: 1, modelId: CLAUDE, unread: true },
  { title: "Idei de nume pentru produs", hoursAgo: 2, modelId: CHATGPT },
  { title: "Traducere contract în engleză", hoursAgo: 4, modelId: CLAUDE },
  { title: "Plan de vacanță în Grecia", hoursAgo: 30, modelId: CHATGPT },
  { title: "Explică-mi dobânda compusă", hoursAgo: 54, modelId: CLAUDE },
  { title: "Rețetă pentru cină rapidă", hoursAgo: 96, modelId: CHATGPT, unread: true },
  { title: "Scrisoare către proprietar", hoursAgo: 24 * 12, modelId: CLAUDE },
  { title: "Recomandări de cărți", hoursAgo: 24 * 30, modelId: CHATGPT },
]

for (const item of STANDALONE) {
  if ([...existing].some((name) => name.startsWith(`Task: ${item.title}`))) continue
  const workspace = await createCodevalancheWorkspace({
    name: `Task: ${item.title} (demo)`,
    templateId: "general_code_project",
    brief: "Conversație demo fără proiect.",
    reservedRole: "projectless_task",
  })
  const created = await createWorkspaceConversation({ workspaceId: workspace.id, title: item.title, modelId: item.modelId })
  const common = { conversationId: created.id, modelId: item.modelId, title: item.title }
  const time = Date.now() - item.hoursAgo * HOUR
  await appendWorkspaceConversationMessages({
    workspaceId: workspace.id,
    conversationId: created.id,
    trustPersistedRunStatus: true,
    messages: [
      { ...common, id: `cwcm_bara_t${String(++messages).padStart(4, "0")}`, role: "user", body: item.title, createdAt: new Date(time - 60_000).toISOString() },
      { ...common, id: `cwcm_bara_t${String(++messages).padStart(4, "0")}`, role: "assistant", body: reply(item.title), createdAt: new Date(time).toISOString() },
    ],
  })
  if (!item.unread) await updateWorkspaceConversation({ workspaceId: workspace.id, conversationId: created.id, readAt: new Date().toISOString() })
}

// The stores stamp today on everything; the board's groups need the dates above.
for (const workspace of await listCodevalancheWorkspaces({})) {
  const item = STANDALONE.find((candidate) => workspace.name.startsWith(`Task: ${candidate.title}`))
  if (!item) continue
  const file = path.join(workspace.rootDir, ".creator", "conversations.json")
  const ledger = JSON.parse(fs.readFileSync(file, "utf8"))
  const when = new Date(Date.now() - item.hoursAgo * HOUR).toISOString()
  for (const entry of ledger.conversations) {
    Object.assign(entry, { createdAt: when, updatedAt: when })
    entry.modelId = item.modelId
    if (item.unread) entry.readAt = null
  }
  fs.writeFileSync(file, JSON.stringify(ledger, null, 2))
}

// One mission, so the project column has its "Misiuni" to show. The ledger's
// coordinator run does not exist here: this is only the card's summary.
const shop = (await listCodevalancheWorkspaces({})).find((workspace) => workspace.name === "Magazin online")
if (shop) {
  // Under the project's own conversations: a project opens on those, not on the mission.
  const file = path.join(shop.rootDir, ".creator", "conversations.json")
  const ledger = JSON.parse(fs.readFileSync(file, "utf8"))
  const leadId = shop.coordinatorSummary?.coordinatorConversationId
  for (const entry of ledger.conversations) {
    if (entry.id === leadId) Object.assign(entry, { updatedAt: new Date(Date.now() - 48 * HOUR).toISOString() })
  }
  fs.writeFileSync(file, JSON.stringify(ledger, null, 2))
}
if (shop && !shop.coordinatorSummary) {
  const goal = "Lansează magazinul online"
  const lead = await createWorkspaceConversation({ workspaceId: shop.id, title: goal, modelId: CLAUDE })
  const manifest = await readWorkspaceManifest(shop.id)
  await writeWorkspaceManifest({ ...manifest, coordinatorSummary: {
    sourceRevision: 1, coordinatorConversationId: lead.id, lifecycle: "active", goal, modelId: CLAUDE, modelLabel: "Opus 5.5", providerId: "anthropic",
    working: true, lastActivityAt: new Date().toISOString(),
    counts: { total: 4, verified: 1, working: 2, queued: 0, waiting: 1, accepted: null, notVerified: null, stopped: 0 },
    oldestAttention: null, waitingCount: 1,
  } })
}

console.log(JSON.stringify({ ok: true, projects: PROJECTS.length }))
