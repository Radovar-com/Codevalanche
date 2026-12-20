/**
 * Seeds a project full of numbered conversations, one per persisted UI state,
 * so the whole transcript surface can be walked and annotated by hand.
 *
 * Everything is written through the SHIPPED store functions rather than by
 * hand-writing .creator/*.json. A hand-written ledger is a fixture that only
 * proves the fixture: buildWorkspaceConversationReport joins messages, runs,
 * activity and snapshots by id, and a join no real writer ever exercised is the
 * first thing to be wrong.
 *
 * Diffs are the sharpest case. The changed-files card is NOT derived from the
 * files on disk: buildSnapshotDiffs walks the snapshot index in order and treats
 * each snapshot's captured content as the AFTER, with the PREVIOUS snapshot of
 * that same path as the BEFORE (null for the first, which renders as an
 * addition). So a modification needs two snapshots of one path across two
 * turns. Files are also written to disk so the tree and file viewer agree.
 *
 * Usage (from Creator/):
 *   node --experimental-strip-types scripts/codevalanche-ui-annotation-seed.mts [--reset]
 */
process.env.NODE_ENV ||= "development"
process.env.CODEVALANCHE_ALLOW_LOCAL_DEV ||= "1"

import fs from "node:fs/promises"
import path from "node:path"

const PROJECT_NAME = "UI Annotation Bench"

const { createCodevalancheWorkspace, listCodevalancheWorkspaces } =
  await import("../lib/codevalanche/workspace/workspaceStore.ts")
const { createWorkspaceConversation, updateWorkspaceConversation } =
  await import("../lib/codevalanche/workspace/workspaceConversations.ts")
const { appendWorkspaceConversationMessages } =
  await import("../lib/codevalanche/workspace/workspaceConversationMessages.ts")
const { recordWorkspaceAgentLoopRun } =
  await import("../lib/codevalanche/workspace/workspaceAgentLoopHistory.ts")
const { recordWorkspaceActivity } =
  await import("../lib/codevalanche/workspace/workspaceActivity.ts")
const { recordWorkspaceSnapshot } =
  await import("../lib/codevalanche/workspace/workspaceSnapshots.ts")
const { createCodevalancheWorkspaceChatAttachment } =
  await import("../lib/codevalanche/workspace/workspaceChatAttachments.ts")
const zlib = await import("node:zlib")

type FileChange = {
  path: string
  changeType: "created" | "updated" | "deleted" | "noop"
  previousLineCount: number
  nextLineCount: number
  lineDelta: number
}

const reset = process.argv.includes("--reset")

const existing = (await listCodevalancheWorkspaces({}))
  .filter((workspace) => workspace.name === PROJECT_NAME)
if (existing.length > 0 && !reset) {
  console.log(JSON.stringify({
    ok: false,
    reason: "already_seeded",
    workspaceIds: existing.map((workspace) => workspace.id),
    hint: "re-run with --reset to replace it",
  }))
  process.exit(1)
}
for (const stale of existing) {
  await fs.rm(stale.rootDir, { recursive: true, force: true })
}

const workspace = await createCodevalancheWorkspace({
  name: PROJECT_NAME,
  templateId: "general_code_project",
  brief: "Every persisted transcript state, one numbered conversation each.",
})
const benchWorkspaceId = workspace.id
// Mutable, and pointed elsewhere for exactly one case: a projectless task lives
// in its own app-managed workspace, and every writer below — messages, runs,
// activity, snapshots — has to follow the conversation there rather than
// scatter its transcript across two workspaces. See `conversation()`.
let workspaceId = benchWorkspaceId
const benchWorkspaceRoot = workspace.rootDir
let workspaceRoot = benchWorkspaceRoot

// Time marches forward from 40 days ago, so sidebar ordering matches the
// numbering the reader sees and the relative-time formatting is exercised
// across "minutes ago" through "last month".
let clock = Date.now() - 1000 * 60 * 60 * 24 * 40
const at = (stepMinutes = 4) => new Date(clock += stepMinutes * 60 * 1000).toISOString()

let counter = 0
let runSeq = 0
let messageSeq = 0
const seeded: Array<{ n: string; title: string; covers: string }> = []

const nextRunId = () => `cwal_uiseed_${String(++runSeq).padStart(3, "0")}`
const nextMessageId = () => `cwcm_uiseed_${String(++messageSeq).padStart(4, "0")}`
const lineCount = (text: string) => text.split("\n").length

function baseRun(overrides: Record<string, unknown>) {
  const startedAt = at(1)
  const completedAt = at(1)
  return {
    workspaceId,
    prompt: "seeded prompt",
    summary: "seeded run",
    status: "completed",
    modelId: "claude-opus-5",
    fallbackUsed: false,
    changedPaths: [] as string[],
    steps: [],
    promptContext: {},
    readiness: {
      overallStatus: "pass",
      readyForDeveloperReview: true,
      readyForZipHandoff: true,
      blockingCount: 0,
      warningCount: 0,
    },
    startedAt,
    completedAt,
    durationMs: Math.max(1, Date.parse(completedAt) - Date.parse(startedAt)),
    ...overrides,
  }
}

/**
 * Writes the files to disk and records the snapshot + activity that make the
 * changed-files card and its diff appear against `runId`.
 */
async function applyFileChanges(input: {
  runId: string
  summary: string
  createdAt: string
  files: Array<{ path: string; content: string | null; previousLineCount: number }>
}) {
  const changes: FileChange[] = input.files.map((file) => ({
    path: file.path,
    changeType: file.content === null
      ? "deleted"
      : file.previousLineCount === 0 ? "created" : "updated",
    previousLineCount: file.previousLineCount,
    nextLineCount: file.content === null ? 0 : lineCount(file.content),
    lineDelta: (file.content === null ? 0 : lineCount(file.content)) - file.previousLineCount,
  }))

  for (const file of input.files) {
    const absolute = path.join(workspaceRoot, file.path)
    if (file.content === null) {
      await fs.rm(absolute, { force: true })
      continue
    }
    await fs.mkdir(path.dirname(absolute), { recursive: true })
    await fs.writeFile(absolute, file.content, "utf8")
  }

  await recordWorkspaceSnapshot({
    workspaceId,
    workspaceRoot,
    source: "assistant_turn",
    actor: "assistant",
    summary: input.summary,
    turnId: input.runId,
    createdAt: input.createdAt,
    files: input.files.map((file, index) => ({ ...changes[index]!, content: file.content })),
  })
  await recordWorkspaceActivity({
    workspaceId,
    workspaceRoot,
    source: "assistant_turn",
    actor: "assistant",
    summary: input.summary,
    turnId: input.runId,
    createdAt: input.createdAt,
    fileChanges: changes,
  })
  return changes.map((change) => change.path)
}


/**
 * Real attachment bytes, written through the shipped store.
 *
 * Summaries alone are not enough: the transcript renders an image chip as an
 * <img> pointed at the asset endpoint, so a summary with no bytes behind it
 * paints a broken image and the bench reports a defect the product does not
 * have. The store also verifies magic bytes against the declared MIME type, so
 * the PNG here is a genuine encoded PNG rather than a renamed blob.
 */
function encodePng(width: number, height: number, rgb: [number, number, number]) {
  const raw = Buffer.alloc(height * (1 + width * 3))
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (1 + width * 3)
    raw[rowStart] = 0
    for (let x = 0; x < width; x += 1) {
      const pixel = rowStart + 1 + x * 3
      // A soft diagonal gradient, so a thumbnail reads as an image and not as
      // a flat swatch that could equally be a failed load.
      const shade = (x + y) / (width + height)
      raw[pixel] = Math.round(rgb[0] * (0.45 + shade * 0.55))
      raw[pixel + 1] = Math.round(rgb[1] * (0.45 + shade * 0.55))
      raw[pixel + 2] = Math.round(rgb[2] * (0.45 + shade * 0.55))
    }
  }
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4)
    length.writeUInt32BE(data.length)
    const body = Buffer.concat([Buffer.from(type, "ascii"), data])
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(body) >>> 0)
    return Buffer.concat([length, body, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ])
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
function crc32(buffer: Buffer) {
  let c = 0xffffffff
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function minimalPdf(title: string) {
  const body = [
    "%PDF-1.4",
    "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
    "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
    "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj",
    `4 0 obj << /Length ${40 + title.length} >> stream`,
    "BT /F1 24 Tf 72 760 Td (" + title.replace(/[()\\]/g, "") + ") Tj ET",
    "endstream endobj",
    "5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj",
    "trailer << /Root 1 0 R /Size 6 >>",
    "%%EOF",
  ].join("\n")
  return Buffer.from(body, "latin1")
}

let attachmentBatch = 0
async function attach(files: Array<{ fileName: string; content: Buffer; mimeType: string }>) {
  attachmentBatch += 1
  const batchId = `cwab_uiseed_${String(attachmentBatch).padStart(3, "0")}`
  const created = []
  for (const file of files) {
    const summary = await createCodevalancheWorkspaceChatAttachment({
      workspaceId,
      batchId,
      fileName: file.fileName,
      mimeType: file.mimeType,
      contentBase64: file.content.toString("base64"),
    })
    created.push({
      id: summary.id,
      batchId: summary.batchId,
      fileName: summary.fileName,
      mimeType: summary.mimeType,
      sizeBytes: summary.sizeBytes,
      kind: summary.kind as "image" | "document",
    })
  }
  return created
}

const png = (w: number, h: number, rgb: [number, number, number]) => encodePng(w, h, rgb)
/** One user prompt + one assistant reply, optionally bound to a recorded run. */
async function turn(conversationId: string, input: {
  prompt: string
  reply: string
  promptTitle?: string
  replyTitle?: string
  attachments?: Array<{
    id: string
    fileName: string
    mimeType: string
    sizeBytes: number
    kind: "image" | "document"
  }>
  run?: Record<string, unknown>
  runStatus?: "completed" | "completed_with_warnings" | "failed" | "cancelled" | null
  files?: Array<{ path: string; content: string | null; previousLineCount: number }>
  modelId?: string
}) {
  const promptAt = at(2)
  let runId: string | null = null
  if (input.run || input.files) {
    runId = nextRunId()
    const changedPaths = input.files
      ? await applyFileChanges({
          runId,
          summary: `Agent loop ${runId}: ${input.replyTitle || "assistant turn"}`,
          createdAt: promptAt,
          files: input.files,
        })
      : []
    await recordWorkspaceAgentLoopRun({
      workspaceId,
      workspaceRoot,
      run: baseRun({
        id: runId,
        conversationId,
        prompt: input.prompt,
        summary: input.replyTitle || "Assistant turn",
        changedPaths,
        modelId: input.modelId || "claude-opus-5",
        ...(input.run || {}),
      }) as never,
    })
  }
  const replyAt = at(1)
  await appendWorkspaceConversationMessages({
    workspaceId,
    conversationId,
    trustPersistedRunStatus: true,
    messages: [
      {
        id: nextMessageId(),
        conversationId,
        role: "user",
        title: input.promptTitle || "Prompt",
        body: input.prompt,
        createdAt: promptAt,
        modelId: input.modelId || "claude-opus-5",
        runId,
        ...(input.attachments?.length ? { attachments: input.attachments } : {}),
      },
      {
        id: nextMessageId(),
        conversationId,
        role: "assistant",
        title: input.replyTitle || "Assistant",
        body: input.reply,
        createdAt: replyAt,
        modelId: input.modelId || "claude-opus-5",
        runId,
        runStatus: input.runStatus ?? null,
      },
    ],
  })
  return runId
}

async function conversation(spec: {
  label: string
  covers: string
  pinned?: boolean
  archived?: boolean
  unread?: boolean
  modelId?: string | null
  automation?: { automationId: string; kind: "standalone" | "dedicated" | "heartbeat" }
  projectlessTask?: boolean
  seed: (conversationId: string) => Promise<void>
}) {
  const n = String(++counter).padStart(2, "0")
  const title = `${n}. ${spec.label}`
  // A projectless task lives in its OWN app-managed workspace, exactly as
  // `createCodevalancheStudioProjectlessTask` builds one in the product.
  // Seeding it into the bench project is what the shipped UI can never do, and
  // the ledger now refuses it: no conversation may declare that somebody's
  // project is Codevalanche's disposable storage (2026-09-03, D-2). Seeding it
  // the way the product does is also what makes the case worth walking.
  const home = spec.projectlessTask
    ? await createCodevalancheWorkspace({
        name: `Task: ${spec.label} (seed${n})`,
        templateId: "general_code_project",
        fidelityMode: "close",
        primarySource: "src_prompt",
        brief: "A standalone task that belongs to no project.",
        reservedRole: "projectless_task",
      })
    : null
  workspaceId = home?.id ?? benchWorkspaceId
  workspaceRoot = home?.rootDir ?? benchWorkspaceRoot
  try {
    const created = await createWorkspaceConversation({
      workspaceId,
      title,
      modelId: spec.modelId ?? null,
      ...(spec.automation ? { automationOwnership: spec.automation } : {}),
      ...(spec.projectlessTask ? { projectlessTask: true } : {}),
    })
    await spec.seed(created.id)
    if (spec.pinned) {
      await updateWorkspaceConversation({ workspaceId, conversationId: created.id, pinned: true })
    }
    if (spec.archived) {
      await updateWorkspaceConversation({
        workspaceId,
        conversationId: created.id,
        archived: true,
        archiveReason: "manual",
      })
    }
    if (!spec.unread) {
      await updateWorkspaceConversation({
        workspaceId,
        conversationId: created.id,
        readAt: new Date().toISOString(),
      })
    }
    seeded.push({ n, title, covers: spec.covers })
    return created
  } finally {
    workspaceId = benchWorkspaceId
    workspaceRoot = benchWorkspaceRoot
  }
}

// ---------------------------------------------------------------------------
// The cases. Each conversation isolates ONE family of UI so a defect found
// while reading it has exactly one plausible owner.
// ---------------------------------------------------------------------------

const LONG_WORD = "Supercalifragilisticexpialidocious".repeat(6)
const CODE_SAMPLE = [
  "export function resolveViewportBudget(input: ViewportBudgetInput): ViewportBudget {",
  "  const { width, height, density } = input",
  "  if (width <= 0 || height <= 0) throw new RangeError(\"viewport_budget_non_positive\")",
  "  const pixels = width * height * density * density",
  "  return { pixels, tier: pixels > 4_000_000 ? \"high\" : pixels > 1_000_000 ? \"mid\" : \"low\" }",
  "}",
].join("\n")

await conversation({
  label: "Markdown kitchen sink",
  covers: "headings, lists, tables, blockquote, links, inline code, hr, task list",
  seed: async (id) => {
    await turn(id, {
      prompt: "Show me every markdown construct the transcript can render.",
      reply: [
        "# H1 heading",
        "## H2 heading",
        "### H3 heading",
        "#### H4 heading",
        "",
        "Ordinary paragraph with **bold**, *italic*, ***both***, ~~strikethrough~~, `inline code`,",
        "and a [link to the docs](https://example.com/docs).",
        "",
        "> A blockquote that runs long enough to wrap onto a second line so the left rule and the",
        "> vertical rhythm can both be judged.",
        ">",
        "> Second paragraph inside the same quote.",
        "",
        "- Unordered item one",
        "- Unordered item two",
        "  - Nested item",
        "    - Doubly nested item",
        "- Unordered item three",
        "",
        "1. Ordered item one",
        "2. Ordered item two",
        "3. Ordered item three",
        "",
        "- [x] Completed task",
        "- [ ] Outstanding task",
        "",
        "| Column | Type | Nullable | Notes |",
        "| --- | --- | --- | --- |",
        "| `id` | uuid | no | primary key |",
        "| `created_at` | timestamptz | no | defaults to now() |",
        "| `deleted_at` | timestamptz | yes | soft delete marker |",
        "",
        "---",
        "",
        "Final paragraph after a horizontal rule.",
      ].join("\n"),
    })
  },
})

await conversation({
  label: "Code blocks across languages",
  covers: "fenced code, syntax highlighting, copy button, language label",
  seed: async (id) => {
    await turn(id, {
      prompt: "Give me one fenced block per language we highlight.",
      reply: [
        "TypeScript:",
        "```ts",
        CODE_SAMPLE,
        "```",
        "",
        "Python:",
        "```python",
        "def resolve_viewport_budget(width: int, height: int, density: float) -> dict:",
        "    if width <= 0 or height <= 0:",
        "        raise ValueError(\"viewport_budget_non_positive\")",
        "    pixels = width * height * density ** 2",
        "    return {\"pixels\": pixels, \"tier\": \"high\" if pixels > 4_000_000 else \"low\"}",
        "```",
        "",
        "Rust:",
        "```rust",
        "pub fn resolve_viewport_budget(width: u32, height: u32) -> Result<u64, BudgetError> {",
        "    if width == 0 || height == 0 { return Err(BudgetError::NonPositive); }",
        "    Ok(u64::from(width) * u64::from(height))",
        "}",
        "```",
        "",
        "Shell:",
        "```bash",
        "npm run build -- --profile && node scripts/report.mjs --out dist/report.json",
        "```",
        "",
        "JSON:",
        "```json",
        "{ \"tier\": \"high\", \"pixels\": 8294400, \"density\": 2 }",
        "```",
        "",
        "Diff:",
        "```diff",
        "-  const tier = pixels > 1_000_000 ? \"high\" : \"low\"",
        "+  const tier = pixels > 4_000_000 ? \"high\" : pixels > 1_000_000 ? \"mid\" : \"low\"",
        "```",
        "",
        "And a block with no language tag at all:",
        "```",
        "plain preformatted text",
        "  indentation preserved",
        "```",
      ].join("\n"),
    })
  },
})

await conversation({
  label: "Overflow stress: long words and wide code",
  covers: "horizontal scroll containment, word-break, table overflow",
  seed: async (id) => {
    await turn(id, {
      prompt: `A single unbreakable token: ${LONG_WORD}`,
      reply: [
        "Unbreakable token in a paragraph:",
        "",
        LONG_WORD,
        "",
        "A URL with no break opportunities:",
        "",
        "https://example.com/" + "segment/".repeat(40) + "end",
        "",
        "A code line 400 characters wide:",
        "```ts",
        "const wide = " + Array.from({ length: 40 }, (_, i) => `"value_${i}"`).join(" + ") + "",
        "```",
        "",
        "A table with many columns:",
        "",
        "| " + Array.from({ length: 14 }, (_, i) => `col_${i}`).join(" | ") + " |",
        "| " + Array.from({ length: 14 }, () => "---").join(" | ") + " |",
        "| " + Array.from({ length: 14 }, (_, i) => `value ${i}`).join(" | ") + " |",
      ].join("\n"),
    })
  },
})

await conversation({
  label: "Single file created",
  covers: "changed-files card, one addition, diff viewer, hunk review",
  seed: async (id) => {
    await turn(id, {
      prompt: "Add a viewport budget helper.",
      reply: "Added `src/viewport/budget.ts` with the tier calculation.",
      replyTitle: "Viewport budget helper",
      runStatus: "completed",
      files: [{ path: "src/viewport/budget.ts", content: CODE_SAMPLE, previousLineCount: 0 }],
    })
  },
})

await conversation({
  label: "Single file modified",
  covers: "changed-files card, modification diff with real before/after",
  seed: async (id) => {
    await turn(id, {
      prompt: "Create the config first.",
      reply: "Created `src/config/limits.ts`.",
      replyTitle: "Initial config",
      runStatus: "completed",
      files: [{
        path: "src/config/limits.ts",
        content: [
          "export const LIMITS = {",
          "  maxUploadBytes: 5_000_000,",
          "  maxConcurrency: 4,",
          "}",
        ].join("\n"),
        previousLineCount: 0,
      }],
    })
    await turn(id, {
      prompt: "Raise the upload limit and add a timeout.",
      reply: "Raised `maxUploadBytes` to 25 MB and added `requestTimeoutMs`.",
      replyTitle: "Raise limits",
      runStatus: "completed",
      files: [{
        path: "src/config/limits.ts",
        content: [
          "export const LIMITS = {",
          "  maxUploadBytes: 25_000_000,",
          "  maxConcurrency: 8,",
          "  requestTimeoutMs: 30_000,",
          "}",
        ].join("\n"),
        previousLineCount: 4,
      }],
    })
  },
})

await conversation({
  label: "Many files changed",
  covers: "changed-files tree, collapse/expand, created + updated + deleted together",
  seed: async (id) => {
    await turn(id, {
      prompt: "Scaffold the billing module.",
      reply: "Scaffolded eight files under `src/billing/`.",
      replyTitle: "Billing scaffold",
      runStatus: "completed",
      files: Array.from({ length: 8 }, (_, i) => ({
        path: `src/billing/${["invoice", "ledger", "tax", "refund", "plan", "seat", "usage", "webhook"][i]}.ts`,
        content: `export const ${["invoice", "ledger", "tax", "refund", "plan", "seat", "usage", "webhook"][i]} = {\n  id: "${i}",\n  enabled: true,\n}\n`,
        previousLineCount: 0,
      })),
    })
    await turn(id, {
      prompt: "Drop the tax module and rework the ledger.",
      reply: "Deleted `src/billing/tax.ts` and rewrote `src/billing/ledger.ts`.",
      replyTitle: "Ledger rework",
      runStatus: "completed_with_warnings",
      run: { status: "completed_with_warnings", fallbackUsed: true },
      files: [
        { path: "src/billing/tax.ts", content: null, previousLineCount: 4 },
        {
          path: "src/billing/ledger.ts",
          content: [
            "export type LedgerEntry = {",
            "  id: string",
            "  amountMinor: number",
            "  currency: string",
            "  postedAt: string",
            "}",
            "",
            "export const ledger = {",
            "  id: \"1\",",
            "  enabled: true,",
            "  entries: [] as LedgerEntry[],",
            "}",
          ].join("\n"),
          previousLineCount: 4,
        },
      ],
    })
  },
})

await conversation({
  label: "Run failed",
  covers: "blocked status badge, failure verdict line, error body",
  seed: async (id) => {
    await turn(id, {
      prompt: "Migrate the database to the new schema.",
      reply: [
        "The migration could not be applied.",
        "",
        "```",
        "error: relation \"billing_invoice\" already exists",
        "  at migrate (src/db/migrate.ts:88:11)",
        "  at runMigrations (src/db/runner.ts:34:5)",
        "```",
        "",
        "Nothing was written. The existing table has a different column order than the",
        "migration expects, so applying it would have dropped `posted_at`.",
      ].join("\n"),
      replyTitle: "Migration blocked",
      runStatus: "failed",
      run: {
        status: "failed",
        readiness: {
          overallStatus: "blocked",
          readyForDeveloperReview: false,
          readyForZipHandoff: false,
          blockingCount: 2,
          warningCount: 1,
        },
      },
    })
  },
})

await conversation({
  label: "Run completed with warnings",
  covers: "warning status badge, fallback marker",
  seed: async (id) => {
    await turn(id, {
      prompt: "Tidy the imports across the repo.",
      reply: [
        "Reordered imports in 12 files.",
        "",
        "Two files were skipped because they are generated:",
        "",
        "- `src/generated/schema.ts`",
        "- `src/generated/routes.ts`",
      ].join("\n"),
      replyTitle: "Import tidy",
      runStatus: "completed_with_warnings",
      run: {
        status: "completed_with_warnings",
        fallbackUsed: true,
        readiness: {
          overallStatus: "warn",
          readyForDeveloperReview: true,
          readyForZipHandoff: false,
          blockingCount: 0,
          warningCount: 2,
        },
      },
    })
  },
})

await conversation({
  label: "Run cancelled mid-flight",
  covers: "cancelled status badge, partial work message",
  seed: async (id) => {
    await turn(id, {
      prompt: "Rewrite the whole test suite.",
      reply: "Stopped at your request after rewriting 3 of 41 test files. Nothing was left in a broken state.",
      replyTitle: "Cancelled",
      runStatus: "cancelled",
      run: { status: "failed" },
    })
  },
})

await conversation({
  label: "Image attachments",
  covers: "image chips, attachment preview dialog, thumbnail sizing",
  seed: async (id) => {
    await turn(id, {
      prompt: "Here are the two mockups. Match the spacing on the second one.",
      attachments: await attach([
        { fileName: "dashboard-current.png", mimeType: "image/png", content: png(320, 200, [86, 122, 168]) },
        { fileName: "dashboard-target-2x.png", mimeType: "image/png", content: png(640, 400, [104, 168, 138]) },
      ]),
      reply: "Read both. The target uses an 8px base grid where the current build uses 6px.",
    })
  },
})

await conversation({
  label: "Document attachments",
  covers: "document chips, long filenames, size formatting",
  seed: async (id) => {
    await turn(id, {
      prompt: "The spec and the audit are attached.",
      attachments: await attach([
        { fileName: "product-spec.pdf", mimeType: "application/pdf", content: minimalPdf("Product spec") },
        { fileName: "accessibility-audit-2026-Q3-final-revision-signed.md", mimeType: "text/markdown", content: Buffer.from("# Accessibility audit\n\n14 contrast failures against the spec palette.\n", "utf8") },
        { fileName: "tokens.json", mimeType: "application/json", content: Buffer.from(JSON.stringify({ spacingBase: 8, radius: { sm: 6, lg: 16 } }, null, 2), "utf8") },
      ]),
      reply: "Read all three. The audit flags 14 contrast failures against the spec palette.",
    })
  },
})

await conversation({
  label: "Attachment limit: eight chips",
  covers: "chip wrapping and overflow at the schema maximum",
  seed: async (id) => {
    await turn(id, {
      prompt: "All eight screens, in order.",
      attachments: await attach(Array.from({ length: 8 }, (_, i) => ({
        fileName: `screen-${String(i + 1).padStart(2, "0")}-annotated.png`,
        mimeType: "image/png",
        content: png(240 + i * 8, 160, [70 + i * 20, 130, 190 - i * 12]),
      }))),
      reply: "Eight received. Screens 3 and 7 share a duplicate empty state.",
    })
  },
})

await conversation({
  label: "Unicode, emoji and diacritics",
  covers: "font fallback, line height with combining marks, emoji sizing",
  seed: async (id) => {
    await turn(id, {
      prompt: "Verifică diacriticele: ăâîșț ĂÂÎȘȚ. Și emoji: 🎬 🚀 🧪 ✅ ⚠️ 🇷🇴",
      reply: [
        "Romanian: ăâîșț ĂÂÎȘȚ — comma-below, not cedilla.",
        "",
        "German: äöüß. French: àéèêç. Polish: ąćęłńóśźż. Turkish: ğıİşç.",
        "",
        "Greek: αβγδεζηθ. Cyrillic: абвгдеёж. Japanese: 日本語のテキスト。",
        "Chinese: 中文文本内容。Korean: 한국어 텍스트.",
        "",
        "Emoji at paragraph scale: 🎬 🚀 🧪 ✅ ⚠️ 🔥 📦 🩹 🧲 ⛔",
        "",
        "Flags and ZWJ sequences: 🇷🇴 🇬🇧 🇯🇵 👩‍💻 👨‍👩‍👧‍👦 🏳️‍🌈",
        "",
        "Combining marks stacked: e\u0301\u0327\u0304 and a\u0300\u0308\u0323",
      ].join("\n"),
    })
  },
})

await conversation({
  label: "Right-to-left text",
  covers: "bidi isolation, mixed LTR/RTL in one paragraph, punctuation placement",
  seed: async (id) => {
    await turn(id, {
      prompt: "الرجاء التحقق من اتجاه النص العربي في هذه الواجهة.",
      reply: [
        "Arabic paragraph: هذا نص عربي طويل بما يكفي ليلتف على أكثر من سطر واحد في هذه الواجهة.",
        "",
        "Hebrew paragraph: זהו טקסט בעברית שאמור להיות ארוך מספיק כדי לעבור לשורה שנייה.",
        "",
        "Mixed in one line: the file `src/rtl/mirror.ts` هو الملف المسؤول عن الانعكاس, line 42.",
      ].join("\n"),
    })
  },
})

await conversation({
  label: "Empty conversation",
  covers: "empty transcript, composer at full height, empty-state copy",
  unread: true,
  seed: async () => {},
})

await conversation({
  label: "User message with no reply",
  covers: "dangling user turn, no assistant bubble",
  unread: true,
  seed: async (id) => {
    await appendWorkspaceConversationMessages({
      workspaceId,
      conversationId: id,
      messages: [{
        id: nextMessageId(),
        conversationId: id,
        role: "user",
        title: "Prompt",
        body: "Can you check whether the invoice totals round half-up or half-even?",
        createdAt: at(2),
        modelId: "claude-opus-5",
        runId: null,
      }],
    })
  },
})

await conversation({
  label: "Very long conversation (60 turns)",
  covers: "scroll performance, virtualization, sticky header, jump-to-latest",
  seed: async (id) => {
    for (let i = 1; i <= 60; i += 1) {
      await turn(id, {
        prompt: `Turn ${i}: explain step ${i} of the release checklist.`,
        reply: [
          `Step ${i} of the release checklist.`,
          "",
          `1. Verify the ${i % 2 === 0 ? "installer" : "updater"} signature.`,
          `2. Run the smoke suite (${20 + i} cases).`,
          "3. Record the receipt.",
        ].join("\n"),
      })
    }
  },
})

await conversation({
  label: "Very long single message",
  covers: "message truncation, expand control, reading measure",
  seed: async (id) => {
    await turn(id, {
      prompt: "Give me the full architecture write-up in one message.",
      reply: Array.from({ length: 40 }, (_, i) => [
        `## Section ${i + 1}`,
        "",
        `Paragraph ${i + 1} of the write-up. It restates the boundary, the owner of the`,
        "boundary, and the receipt that proves the boundary held. Long enough to force",
        "the transcript to make a decision about how much of a single message to show.",
      ].join("\n")).join("\n\n"),
    })
  },
})

await conversation({
  label: "Pinned conversation",
  covers: "pin badge, pinned section ordering in the sidebar",
  pinned: true,
  seed: async (id) => {
    await turn(id, {
      prompt: "Keep this one at the top.",
      reply: "Pinned. It will stay above the unpinned rows.",
    })
  },
})

await conversation({
  label: "Archived conversation",
  covers: "archive badge, App Archive listing, archive record",
  archived: true,
  seed: async (id) => {
    await turn(id, {
      prompt: "Archive this after the handoff.",
      reply: "Archived with a manual reason recorded.",
    })
  },
})

await conversation({
  label: "Unread conversation",
  covers: "unread dot, bold row treatment, unread counter",
  unread: true,
  seed: async (id) => {
    await turn(id, {
      prompt: "Did the nightly build pass?",
      reply: "It passed at 03:14, with one flaky retry in the preview suite.",
    })
  },
})

await conversation({
  label: "Automation-owned (heartbeat)",
  covers: "automation provenance badge, non-user-owned row treatment",
  automation: { automationId: "auto_nightly_smoke", kind: "heartbeat" },
  seed: async (id) => {
    await turn(id, {
      prompt: "Nightly smoke run.",
      reply: "41 cases, 41 passed, 0 skipped. Duration 6m 12s.",
      replyTitle: "Nightly smoke",
      runStatus: "completed",
    })
  },
})

await conversation({
  label: "Automation-owned (dedicated)",
  covers: "automation provenance badge, dedicated kind",
  automation: { automationId: "auto_release_watch", kind: "dedicated" },
  seed: async (id) => {
    await turn(id, {
      prompt: "Watch the release feed.",
      reply: "0.1.39 published. sha512 matches the build receipt.",
      replyTitle: "Release watch",
      runStatus: "completed",
    })
  },
})

await conversation({
  label: "Projectless task",
  covers: "task binding badge, app-managed workspace label",
  projectlessTask: true,
  seed: async (id) => {
    await turn(id, {
      prompt: "Quick scratch task, no project.",
      reply: "Working in an app-managed workspace bound to this task.",
    })
  },
})

await conversation({
  label: "Title stress: a conversation title long enough to be truncated in the sidebar, in the breadcrumb, in the tab strip and in the conversation options menu, all at once",
  covers: "sidebar row truncation, tooltip, breadcrumb overflow, header ellipsis",
  seed: async (id) => {
    await turn(id, {
      prompt: "Rename this to something absurd.",
      reply: "Done.",
    })
  },
})

await conversation({
  label: "Model identity variants",
  covers: "model chip per message, provider glyphs, mixed models in one thread",
  seed: async (id) => {
    for (const modelId of [
      "claude-opus-5",
      "claude-sonnet-5",
      "claude-haiku-4-5-20251001",
      "gpt-5-codex",
      "qwen3-8b-local",
    ]) {
      await turn(id, {
        prompt: `Answer as ${modelId}.`,
        reply: `This turn was produced by \`${modelId}\`.`,
        modelId,
      })
    }
  },
})

await conversation({
  label: "System activity events",
  covers: "system entry kind, neutral status, non-message rows in the transcript",
  seed: async (id) => {
    await turn(id, {
      prompt: "Start the preview server.",
      reply: "Preview is up on port 4173.",
      replyTitle: "Preview started",
      runStatus: "completed",
    })
    await recordWorkspaceActivity({
      workspaceId,
      workspaceRoot,
      source: "file_operation",
      actor: "system",
      summary: "Preview server restarted after a configuration change.",
      turnId: null,
      createdAt: at(2),
      fileChanges: [],
    })
    await recordWorkspaceActivity({
      workspaceId,
      workspaceRoot,
      source: "snapshot_restore",
      actor: "system",
      summary: "Workspace revision advanced by an external editor.",
      turnId: null,
      createdAt: at(2),
      fileChanges: [],
    })
  },
})

await conversation({
  label: "Error and stack trace bodies",
  covers: "long preformatted errors, wrapping of stack frames",
  seed: async (id) => {
    await turn(id, {
      prompt: "Why did the build fail?",
      reply: [
        "The build failed while type-checking. Full output:",
        "",
        "```",
        "src/billing/ledger.ts:24:7 - error TS2322: Type 'string | undefined' is not assignable to type 'string'.",
        "  Type 'undefined' is not assignable to type 'string'.",
        "",
        "24       currency: entry.currency,",
        "         ~~~~~~~~",
        "",
        "  src/billing/types.ts:11:3",
        "    11   currency: string",
        "         ~~~~~~~~",
        "    The expected type comes from property 'currency' which is declared here on type 'LedgerEntry'",
        "",
        "Found 1 error in src/billing/ledger.ts:24",
        "```",
        "",
        "And the runtime trace from the failing test:",
        "",
        "```",
        "TypeError: Cannot read properties of undefined (reading 'currency')",
        "    at postEntry (C:\\Users\\dev\\Desktop\\SampleApp\\Creator\\src\\billing\\ledger.ts:24:7)",
        "    at Object.<anonymous> (C:\\Users\\dev\\Desktop\\SampleApp\\Creator\\tests\\billing.test.mts:88:3)",
        "    at Module._compile (node:internal/modules/cjs/loader:1529:14)",
        "    at Object..js (node:internal/modules/cjs/loader:1613:10)",
        "    at Module.load (node:internal/modules/cjs/loader:1275:32)",
        "```",
      ].join("\n"),
      replyTitle: "Build failure",
      runStatus: "failed",
      run: { status: "failed" },
    })
  },
})

await conversation({
  label: "Whitespace and empty-ish bodies",
  covers: "minimum body rendering, single character, single emoji",
  seed: async (id) => {
    await turn(id, { prompt: "ok", reply: "ok" })
    await turn(id, { prompt: ".", reply: "." })
    await turn(id, { prompt: "🎬", reply: "🎬" })
    await turn(id, { prompt: "?", reply: "Yes." })
  },
})

await conversation({
  label: "Nested and mixed content",
  covers: "code inside lists, tables inside quotes, deep nesting",
  seed: async (id) => {
    await turn(id, {
      prompt: "Nest everything inside everything.",
      reply: [
        "1. First step, with code inside the list item:",
        "",
        "   ```ts",
        "   const budget = resolveViewportBudget({ width: 1920, height: 1080, density: 2 })",
        "   ```",
        "",
        "2. Second step, with a nested list and a quote:",
        "",
        "   - Sub-item with `inline code`",
        "   - Sub-item with a [link](https://example.com)",
        "",
        "   > A quote nested inside an ordered list item, long enough to wrap.",
        "",
        "3. Third step, with a table:",
        "",
        "   | Key | Value |",
        "   | --- | --- |",
        "   | tier | high |",
        "   | pixels | 8294400 |",
        "",
        "> Outer quote containing a table:",
        ">",
        "> | Stage | Status |",
        "> | --- | --- |",
        "> | build | pass |",
        "> | sign | pending |",
      ].join("\n"),
    })
  },
})

await conversation({
  label: "Consecutive same-role messages",
  covers: "message grouping, avatar repetition, spacing between same-role bubbles",
  seed: async (id) => {
    for (let i = 1; i <= 3; i += 1) {
      await appendWorkspaceConversationMessages({
        workspaceId,
        conversationId: id,
        messages: [{
          id: nextMessageId(),
          conversationId: id,
          role: "user",
          title: "Prompt",
          body: `User message ${i} of 3, sent before any reply arrived.`,
          createdAt: at(1),
          modelId: "claude-opus-5",
          runId: null,
        }],
      })
    }
    for (let i = 1; i <= 3; i += 1) {
      await appendWorkspaceConversationMessages({
        workspaceId,
        conversationId: id,
        trustPersistedRunStatus: true,
        messages: [{
          id: nextMessageId(),
          conversationId: id,
          role: "assistant",
          title: "Assistant",
          body: `Assistant message ${i} of 3, answering them in order.`,
          createdAt: at(1),
          modelId: "claude-opus-5",
          runId: null,
          runStatus: null,
        }],
      })
    }
  },
})

await conversation({
  label: "Timestamps across ranges",
  covers: "relative time formatting: minutes, hours, days, weeks, months",
  seed: async (id) => {
    const now = Date.now()
    const offsets = [
      ["2 minutes ago", 1000 * 60 * 2],
      ["3 hours ago", 1000 * 60 * 60 * 3],
      ["yesterday", 1000 * 60 * 60 * 26],
      ["last week", 1000 * 60 * 60 * 24 * 8],
      ["last month", 1000 * 60 * 60 * 24 * 38],
      ["last year", 1000 * 60 * 60 * 24 * 400],
    ] as const
    for (const [label, offset] of offsets) {
      const stamp = new Date(now - offset).toISOString()
      await appendWorkspaceConversationMessages({
        workspaceId,
        conversationId: id,
        messages: [{
          id: nextMessageId(),
          conversationId: id,
          role: "user",
          title: "Prompt",
          body: `This message should read as ${label}.`,
          createdAt: stamp,
          modelId: "claude-opus-5",
          runId: null,
        }],
      })
    }
  },
})

console.log(JSON.stringify({
  ok: true,
  project: PROJECT_NAME,
  workspaceId,
  workspaceRoot,
  conversationCount: seeded.length,
  conversations: seeded,
}, null, 2))
