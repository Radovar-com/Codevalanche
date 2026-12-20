import assert from "node:assert/strict"
import test from "node:test"

import { submitAgentChatPreviewEvidencePrompt } from "../../app/studio/_components/containers/agentChatPreviewEvidencePrompt.ts"
import { submitAgentChatAnnotatedTurn } from "../../app/studio/_components/containers/agentChatAnnotatedTurn.ts"
import { runAgentChatDesktopProtocolLifecycle } from "../../app/studio/_components/containers/agentChatDesktopProtocolRunLifecycle.ts"
import type { StudioAnnotationChip } from "../../app/studio/_components/containers/useStudioAnnotationChips.ts"
import { readStudioAnnotatedTurnForDisplay } from "../../app/studio/_components/previewAnnotationDisplay.ts"
import { startCodevalancheAgentStudioExternalRun } from "../../lib/agent/codevalancheAgentStudioClient.ts"
import { formatAgentLoopPromptBody } from "../../lib/codevalanche/workspace/workspaceConversationAgentLoopFormatting.ts"
import {
  CODEVALANCHE_PREVIEW_ANNOTATION_CHIP_LIMIT,
  addCodevalanchePreviewAnnotationChip,
  buildCodevalanchePreviewAnnotationChip,
  buildCodevalanchePreviewAnnotationChipImageName,
  buildCodevalanchePreviewAnnotationChipMarkers,
  buildCodevalanchePreviewAnnotationTurnDisplay,
  buildCodevalanchePreviewAnnotationTurnPrompt,
  parseCodevalanchePreviewAnnotationTurnDisplay,
  readCodevalanchePreviewAnnotationChipImageNumber,
  readCodevalanchePreviewAnnotationTurnPromptDisplay,
  resolveCodevalanchePreviewAnnotationPageUrl,
} from "../../lib/codevalanche/workspace/workspacePreviewAnnotationChips.ts"
import {
  applyCodevalanchePreviewAnnotationImageOmission,
  resolveCodevalancheAnnotationPageScope,
  type CodevalanchePreviewInspectorElementEvidence,
} from "../../lib/codevalanche/workspace/workspacePreviewInspectorProtocol.ts"
import {
  listCodevalancheNextRouteFileCandidates,
  resolveCodevalancheVerifiedPreviewSource,
  serializeCodevalanchePreviewSourceBinding,
} from "../../lib/codevalanche/workspace/visual/sourceBinding.ts"

/**
 * Annotate works like Claude (owner decision 2026-09-25): a click in annotate
 * mode is a chip in the chat composer, Send carries the message and every chip
 * as ONE turn, the agent receives each element's full context, the person's
 * transcript the short form, and a source file only when it is known to exist.
 */

const PREVIEW_KEY = "ws|launch-1|http://127.0.0.1:5173"
const EXTERNAL_URL = "https://example.com/pricing?plan=pro"
const EXTERNAL_KEY = `native|tab-1|${EXTERNAL_URL}`

function evidence(overrides: Partial<CodevalanchePreviewInspectorElementEvidence> = {}): CodevalanchePreviewInspectorElementEvidence {
  return {
    ariaLabel: null,
    className: "hero-title",
    componentId: null,
    id: null,
    pageRoute: "/",
    previewKey: PREVIEW_KEY,
    rect: { height: 72, left: 120, top: 200, width: 640 },
    role: null,
    selector: "main > h1",
    sourceBinding: null,
    style: { backgroundColor: null, color: "rgb(15, 23, 42)", fontFamily: "Inter", fontSize: "48px", fontWeight: "700", lineHeight: "56px" },
    tagName: "h1",
    text: "A little less on your mind.",
    viewport: { devicePixelRatio: 1, height: 800, scrollX: 0, scrollY: 0, width: 1280 },
    ...overrides,
  }
}

function chip(id: string, overrides: {
  evidence?: Partial<CodevalanchePreviewInspectorElementEvidence>
  previewKey?: string
  pageUrl?: string | null
  source?: StudioAnnotationChip["source"]
  image?: StudioAnnotationChip["image"]
} = {}): StudioAnnotationChip {
  const built = buildCodevalanchePreviewAnnotationChip({
    id,
    evidence: evidence(overrides.evidence),
    previewKey: overrides.previewKey ?? PREVIEW_KEY,
    pageUrl: overrides.pageUrl === undefined ? "http://127.0.0.1:5173/" : overrides.pageUrl,
    createdAt: "2026-09-25T10:00:00.000Z",
  })
  return { ...built, source: overrides.source ?? null, image: overrides.image ?? null }
}

test("a pick becomes a chip: a short label the person recognizes, and evidence without any image", () => {
  const built = buildCodevalanchePreviewAnnotationChip({
    id: "c1",
    evidence: evidence({ screenshotDataUrl: "data:image/png;base64,AAAA" }),
    previewKey: PREVIEW_KEY,
    pageUrl: "http://127.0.0.1:5173/",
    createdAt: "2026-09-25T10:00:00.000Z",
  })
  assert.equal(built.label, 'h1 "A little less on your mind."')
  assert.equal("screenshotDataUrl" in built.evidence, false, "a chip never carries a crop in its evidence")
  assert.equal(built.source, null, "no source file until one is known to exist")
})

test("the same element twice is one chip; the composer holds at most the limit", () => {
  const first = addCodevalanchePreviewAnnotationChip([], chip("a"))
  assert.equal(first.added, true)
  const twice = addCodevalanchePreviewAnnotationChip(first.chips, chip("b"))
  assert.deepEqual([twice.added, twice.added ? null : twice.reason], [false, "duplicate"])
  // The same element on another tab of the same page is still the same element.
  const nativeA = chip("n1", { previewKey: `native|tab-a|${EXTERNAL_URL}`, pageUrl: EXTERNAL_URL })
  const nativeB = chip("n2", { previewKey: `native|tab-b|${EXTERNAL_URL}`, pageUrl: EXTERNAL_URL })
  const withA = addCodevalanchePreviewAnnotationChip([], nativeA)
  assert.equal(addCodevalanchePreviewAnnotationChip(withA.chips, nativeB).added, false)

  let chips: StudioAnnotationChip[] = []
  for (let index = 0; index < CODEVALANCHE_PREVIEW_ANNOTATION_CHIP_LIMIT; index += 1) {
    const result = addCodevalanchePreviewAnnotationChip(chips, chip(`c${index}`, { evidence: { selector: `li:nth-of-type(${index + 1})` } }))
    assert.equal(result.added, true)
    chips = result.added ? result.chips : chips
  }
  const full = addCodevalanchePreviewAnnotationChip(chips, chip("over", { evidence: { selector: "footer" } }))
  assert.deepEqual([full.added, full.added ? null : full.reason], [false, "full"])
})

test("markers: one number per chip on THIS page, numbered by the chip's place in the composer", () => {
  const chips = [
    chip("a", { evidence: { selector: "#a", pageRoute: "/" } }),
    chip("b", { previewKey: EXTERNAL_KEY, pageUrl: EXTERNAL_URL, evidence: { selector: "#b", pageRoute: "/pricing?plan=pro" } }),
    chip("c", { evidence: { selector: "#c", pageRoute: "/about" } }),
  ]
  assert.deepEqual(buildCodevalanchePreviewAnnotationChipMarkers(chips, PREVIEW_KEY), [
    { id: "a", number: 1, selector: "#a", route: "/" },
    { id: "c", number: 3, selector: "#c", route: "/about" },
  ])
  // Another tab on the same address is the same page.
  assert.deepEqual(buildCodevalanchePreviewAnnotationChipMarkers(chips, `native|tab-9|${EXTERNAL_URL}`).map((marker) => marker.id), ["b"])
  // A chip removed leaves no marker, and the numbers follow the composer.
  assert.deepEqual(buildCodevalanchePreviewAnnotationChipMarkers(chips.slice(1), PREVIEW_KEY), [
    { id: "c", number: 2, selector: "#c", route: "/about" },
  ])
  assert.deepEqual(buildCodevalanchePreviewAnnotationChipMarkers([], PREVIEW_KEY), [], "sent or removed: nothing stays drawn")
})

test("owner 14 Oct (0.2.9416): a boxed pick keeps its pick and its box - on the marker, in the dedupe and in what the agent reads", () => {
  const box = { left: 30, top: 520, width: 292, height: 132 }
  const boxed = chip("a", { evidence: { selector: "section", tagName: "section", text: "Free To Spend 15.469,07 RSD SHOW CARD DETAILS", pickId: "pick-1", box } })
  // The page draws the number on the pick itself, at its box, not on whatever
  // the selector names once the page rendered something before it.
  assert.deepEqual(buildCodevalanchePreviewAnnotationChipMarkers([boxed], PREVIEW_KEY), [
    { id: "a", number: 1, selector: "section", route: "/", pickId: "pick-1" },
  ])
  // Two boxes on one element are two places on it; the same box twice is one chip.
  const elsewhere = chip("b", { evidence: { selector: "section", pickId: "pick-2", box: { ...box, top: 600 } } })
  const again = chip("c", { evidence: { selector: "section", pickId: "pick-3", box } })
  const first = addCodevalanchePreviewAnnotationChip([], boxed)
  assert.ok(first.added)
  assert.equal(addCodevalanchePreviewAnnotationChip(first.chips, elsewhere).added, true)
  assert.deepEqual(addCodevalanchePreviewAnnotationChip(first.chips, again).added, false)
  // The agent reads the element and the box the person drew on it, as data.
  const prompt = buildCodevalanchePreviewAnnotationTurnPrompt({ message: "Bigger.", chips: [boxed] })
  assert.match(prompt, /^- rect: x=120, y=200, width=640, height=72\n- box: x=30, y=520, width=292, height=132$/m)
  assert.doesNotMatch(prompt, /pick-1/, "the pick's name is the page's, not the agent's")
  assert.equal(readCodevalanchePreviewAnnotationTurnPromptDisplay(prompt), 'Bigger.\n\n[1] section "Free To Spend 15.469,07 RSD SHOW CARD DETAILS"')
  // A click carries neither, and reads as it always did.
  assert.doesNotMatch(buildCodevalanchePreviewAnnotationTurnPrompt({ message: "Bigger.", chips: [chip("d")] }), /^- box:/m)
})

test("the person's transcript form: their words, then one short line per chip, read back exactly", () => {
  const chips = [chip("a"), chip("b", { evidence: { tagName: "button", text: "Get started", selector: "#cta" } })]
  const display = buildCodevalanchePreviewAnnotationTurnDisplay({ message: "  Make the heading smaller\nand the button bolder  ", chips })
  assert.equal(display, [
    "Make the heading smaller",
    "and the button bolder",
    "",
    '[1] h1 "A little less on your mind."',
    '[2] button "Get started"',
  ].join("\n"))
  assert.deepEqual(parseCodevalanchePreviewAnnotationTurnDisplay(display), {
    message: "Make the heading smaller\nand the button bolder",
    chips: [
      { number: 1, label: 'h1 "A little less on your mind."' },
      { number: 2, label: 'button "Get started"' },
    ],
  })
  // The persisted transcript keeps the display prompt as it is.
  assert.equal(formatAgentLoopPromptBody({ prompt: "the whole evidence", displayPrompt: display }), display)
})

test("ordinary messages are never read as chips", () => {
  for (const body of [
    "Rename the project header.",
    "See the notes:\n[1] see the docs",
    "Two refs\n\n[2] button \"x\"",
    "[1] h1 \"x\"\ntext after the block",
    "[1] h1 \"x\"\n[3] p \"y\"",
    "no blank line\n[1] h1 \"x\"",
  ]) {
    assert.equal(parseCodevalanchePreviewAnnotationTurnDisplay(body), null, body)
  }
})

test("the agent receives the words as written and each element's full context", () => {
  const prompt = buildCodevalanchePreviewAnnotationTurnPrompt({
    message: "Make the heading smaller and the button bolder.",
    chips: [chip("a"), chip("b", { evidence: { tagName: "button", text: "Get started", selector: "#cta", rect: { height: 44, left: 40, top: 320, width: 180 } } })],
    attachedImageNumbers: [1, 2],
  })
  const lines = prompt.split("\n")
  assert.equal(lines[0], "Make the heading smaller and the button bolder.")
  assert.match(prompt, /^\[1\] h1 "A little less on your mind\."$/m)
  assert.match(prompt, /^- url: http:\/\/127\.0\.0\.1:5173\/$/m)
  assert.match(prompt, /^- route: \/$/m)
  assert.match(prompt, /^- selector: main > h1$/m)
  assert.match(prompt, /^- rect: x=120, y=200, width=640, height=72$/m)
  assert.match(prompt, /^- viewport: 1280x800$/m)
  assert.match(prompt, /^- style: color rgb\(15, 23, 42\); font 48px\/56px Inter 700$/m)
  assert.match(prompt, /^\[2\] button "Get started"$/m)
  assert.match(prompt, /^- selector: #cta$/m)
  assert.match(prompt, /^- image: annotation-1$/m)
  assert.match(prompt, /^- image: annotation-2$/m)
  assert.doesNotMatch(prompt, /^- source:|app\/page\.tsx|route_inferred/m, "no source file was verified, so none is named")
})

/**
 * #160 (owner, 12 Oct 2026, law "100% natural"): the model narrated in English
 * while the person wrote Romanian. The annotation block carried English
 * instructions of Codevalanche's ("make it in the project's source files; do
 * not only describe it", "Follow the message") and English framing ("The
 * person marked this element ...", "Visual context: ..."). The turn is now the
 * person's words and the element data only, as they would paste it: no
 * sentence, no instruction, the same bytes in every interface language.
 */
test("#160: an annotated turn is the person's words and element data only - no sentence of Codevalanche's", () => {
  const outside = chip("x", {
    previewKey: EXTERNAL_KEY,
    pageUrl: EXTERNAL_URL,
    evidence: { tagName: "button", text: "Buy", selector: "main > button", pageRoute: "/pricing?plan=pro" },
  })
  const message = "Fă titlul mai mic și butonul ca al lor."
  const prompt = buildCodevalanchePreviewAnnotationTurnPrompt({
    message,
    chips: [chip("a", { source: { path: "components/Hero.tsx", line: 12, column: 3, component: "Hero", confidence: "explicit" } }), outside],
    attachedImageNumbers: [1, 2],
  })
  const [words, ...blocks] = prompt.split("\n\n")
  assert.equal(words, message, "the person's words come first, unchanged")
  assert.equal(blocks.length, 2, "one block per element, nothing after them")
  for (const block of blocks) {
    const [head, ...data] = block.split("\n")
    assert.match(head!, /^\[\d\] [a-z][a-z0-9-]*(?: "[^"]*")?$/, head)
    for (const line of data) assert.match(line, /^- [a-z]+: \S/, `a data line, never prose: ${line}`)
  }
  for (const retired of [
    /The person marked/, /Visual context/, /do not only describe/, /make it in the project's source files/,
    /Follow the message/, /outside this project/, /own pages/, /Work from/, /each a crop of the page/,
  ]) assert.doesNotMatch(prompt, retired)
  // The picture lines go with the pictures, and nothing is said in their place.
  const withoutPictures = applyCodevalanchePreviewAnnotationImageOmission(prompt)
  assert.equal(withoutPictures, prompt.replace(/\n- image: annotation-\d/g, ""))
  assert.equal(readCodevalanchePreviewAnnotationTurnPromptDisplay(withoutPictures), readCodevalanchePreviewAnnotationTurnPromptDisplay(prompt))
  assert.equal(readCodevalanchePreviewAnnotationTurnPromptDisplay(prompt), `${message}\n\n[1] h1 "A little less on your mind."\n[2] button "Buy"`)
})

test("a Vite project's prompt names no invented source file: route files mean something only in Next.js", async () => {
  const probed: string[] = []
  const fileExists = async (path: string) => { probed.push(path); return true }
  assert.equal(await resolveCodevalancheVerifiedPreviewSource({
    pageRoute: "/",
    preview: { runtimeKind: "vite", sourceEntrypoint: null },
    fileExists,
  }), null)
  assert.deepEqual(probed, [], "a Vite preview is not even asked about app/page.tsx")
  const source = await resolveCodevalancheVerifiedPreviewSource({ pageRoute: "/", preview: null, fileExists })
  assert.equal(source, null, "a page whose framework is unknown gets no route file")
  const prompt = buildCodevalanchePreviewAnnotationTurnPrompt({ message: "Smaller, please.", chips: [chip("a", { source })] })
  assert.doesNotMatch(prompt, /app\/page\.tsx|^- source:|Source binding/m)
})

test("a Next.js route file is named only when the workspace has it", async () => {
  assert.deepEqual(listCodevalancheNextRouteFileCandidates("/pricing?plan=pro"), [
    "app/pricing/page.tsx", "app/pricing/page.jsx", "app/pricing/page.js",
    "src/app/pricing/page.tsx", "src/app/pricing/page.jsx", "src/app/pricing/page.js",
  ])
  const present = new Set(["src/app/page.jsx"])
  const found = await resolveCodevalancheVerifiedPreviewSource({
    pageRoute: "/",
    preview: { runtimeKind: "next" },
    fileExists: async (path) => present.has(path),
  })
  assert.deepEqual(found, { path: "src/app/page.jsx", line: null, column: null, component: null, confidence: "route_file" })
  const prompt = buildCodevalanchePreviewAnnotationTurnPrompt({ message: "Smaller.", chips: [chip("a", { source: found })] })
  assert.match(prompt, /^- source: src\/app\/page\.jsx$/m)

  assert.equal(await resolveCodevalancheVerifiedPreviewSource({
    pageRoute: "/",
    preview: { runtimeKind: "next" },
    fileExists: async () => false,
  }), null, "a route file the workspace does not have is never sent")
  assert.equal(await resolveCodevalancheVerifiedPreviewSource({
    pageRoute: "/",
    preview: { runtimeKind: "next" },
    fileExists: async () => { throw new Error("probe down") },
  }), null, "a probe that fails is 'not known to exist'")
})

test("an explicit binding is sent when its file exists; the static preview's own entry file always", async () => {
  const binding = serializeCodevalanchePreviewSourceBinding({ path: "components/Hero.tsx", line: 12, column: 3, component: "Hero" })
  const explicit = await resolveCodevalancheVerifiedPreviewSource({
    pageRoute: "/",
    sourceBinding: binding,
    preview: { runtimeKind: "vite" },
    fileExists: async (path) => path === "components/Hero.tsx",
  })
  assert.deepEqual(explicit, { path: "components/Hero.tsx", line: 12, column: 3, component: "Hero", confidence: "explicit" })
  assert.match(buildCodevalanchePreviewAnnotationTurnPrompt({ message: "x", chips: [chip("a", { source: explicit })] }), /^- source: components\/Hero\.tsx:12:3 \(Hero\)$/m)
  assert.equal(await resolveCodevalancheVerifiedPreviewSource({
    pageRoute: "/",
    sourceBinding: binding,
    preview: null,
    fileExists: async () => false,
  }), null, "a binding to a file this workspace does not have is not sent")
  assert.deepEqual(await resolveCodevalancheVerifiedPreviewSource({
    pageRoute: "/about",
    preview: { runtimeKind: "static", sourceEntrypoint: "index.html" },
    fileExists: async () => false,
  }), { path: "index.html", line: null, column: null, component: null, confidence: "preview_entrypoint" })
})

test("D5: whose page it is - the preview and this computer are the project, anything else is not", () => {
  assert.equal(resolveCodevalancheAnnotationPageScope(null), "workspace", "the preview has no page URL")
  for (const local of ["http://localhost:3000/", "http://127.0.0.1:5173/x", "http://app.localhost/", "http://[::1]:8080/", "http://0.0.0.0:4000/", "https://localhost/"]) {
    assert.equal(resolveCodevalancheAnnotationPageScope(local), "workspace", local)
  }
  for (const external of ["https://example.com/", "http://192.168.1.10:3000/", "https://localhost.example.com/", "not a url"]) {
    assert.equal(resolveCodevalancheAnnotationPageScope(external), "external", external)
  }
})

test("an element on another site: its address travels, and no project file is named", () => {
  const external = chip("x", {
    previewKey: EXTERNAL_KEY,
    pageUrl: EXTERNAL_URL,
    evidence: { tagName: "button", text: "Buy", selector: "main > button", pageRoute: "/pricing?plan=pro" },
    // Even a verified-looking source never travels for a page outside the project.
    source: { path: "app/page.tsx", line: null, column: null, component: null, confidence: "route_file" },
  })
  const only = buildCodevalanchePreviewAnnotationTurnPrompt({ message: "Which font is this?", chips: [external] })
  assert.match(only, /^- url: https:\/\/example\.com\/pricing\?plan=pro$/m)
  assert.doesNotMatch(only, /^- source:|app\/page\.tsx/m)
  const mixed = buildCodevalanchePreviewAnnotationTurnPrompt({ message: "Match the button to theirs.", chips: [chip("a", { source: { path: "app/page.tsx", line: null, column: null, component: null, confidence: "route_file" } }), external] })
  assert.match(mixed, /^\[1\] h1 "A little less on your mind\."\n- url: http:\/\/127\.0\.0\.1:5173\/$/m)
  assert.match(mixed, /^- source: app\/page\.tsx$/m, "the project's element keeps its file")
  assert.equal(mixed.match(/^- source:/gm)?.length, 1, "the other site's element has none")
  assert.match(mixed, /^\[2\] button "Buy"\n- url: https:\/\/example\.com\/pricing\?plan=pro$/m)
})

test("a page's address is the route it reported, on the origin the host knows", () => {
  assert.equal(resolveCodevalanchePreviewAnnotationPageUrl("http://127.0.0.1:5173", "/pricing?x=1#top"), "http://127.0.0.1:5173/pricing?x=1#top")
  assert.equal(resolveCodevalanchePreviewAnnotationPageUrl("https://example.com/a", "/b"), "https://example.com/b")
  assert.equal(resolveCodevalanchePreviewAnnotationPageUrl(null, "/b"), null)
  assert.equal(resolveCodevalanchePreviewAnnotationPageUrl("javascript:alert(1)", "/b"), null)
})

test("a chip's picture travels as annotation-<n>, and only those names pair with chips", () => {
  assert.equal(buildCodevalanchePreviewAnnotationChipImageName(2, "image/png"), "annotation-2.png")
  assert.equal(buildCodevalanchePreviewAnnotationChipImageName(3, "image/jpeg"), "annotation-3.jpg")
  assert.equal(readCodevalanchePreviewAnnotationChipImageNumber("annotation-2.png"), 2)
  assert.equal(readCodevalanchePreviewAnnotationChipImageNumber("annotation-pin-2-abc.png"), null)
  assert.equal(readCodevalanchePreviewAnnotationChipImageNumber("screenshot.png"), null)
})

function image(name: string, askBeforeSending = false): StudioAnnotationChip["image"] {
  return { file: new File([new Uint8Array([1, 2, 3])], name, { type: "image/png" }), previewUrl: `blob:${name}`, askBeforeSending }
}

test("Send: one turn with the message and every chip, pictures named for their chips", async () => {
  const turns: Array<{ prompt: string; keys: string[]; files: string[] }> = []
  const outcome = await submitAgentChatAnnotatedTurn({
    message: "Make these two match.",
    chips: [chip("a", { image: image("crop-a.png") }), chip("b", { evidence: { selector: "#b", text: "Other" } }), chip("c", { evidence: { selector: "#c", text: "Third" }, image: image("crop-c.png") })],
    // Pictures taken under "always" travel whatever the ask switch says.
    includeAskedPictures: false,
    setError: () => undefined,
    submit: async (turn) => {
      turns.push({ prompt: turn.prompt, keys: Object.keys(turn).sort(), files: turn.files.map((file) => file.name) })
      return { accepted: true, admitted: "started", turnId: "draft-1" }
    },
  })
  assert.deepEqual(outcome, { kind: "sent", submission: { accepted: true, admitted: "started", turnId: "draft-1" }, chipIds: ["a", "b", "c"] })
  assert.equal(turns.length, 1, "one turn, not one per chip")
  assert.deepEqual(turns[0].files, ["annotation-1.png", "annotation-3.png"])
  assert.deepEqual(turns[0].prompt.match(/^- image: .*$/gm), ["- image: annotation-1", "- image: annotation-3"])
  // The turn is its prompt and nothing shorter: a native harness is given a
  // turn's display text as the turn, so a short display body is what the agent
  // would get (FX, 2026-09-25). The transcript reads the prompt back as chips.
  assert.deepEqual(turns[0].keys, ["files", "prompt"])
  assert.equal(formatAgentLoopPromptBody({ prompt: turns[0].prompt }), [
    "Make these two match.",
    "",
    '[1] h1 "A little less on your mind."',
    '[2] h1 "Other"',
    '[3] h1 "Third"',
  ].join("\n"))
})

test("Send without words is refused and keeps the chips; a refused turn keeps them too", async () => {
  const errors: Array<string | null> = []
  let submitted = 0
  const refused = await submitAgentChatAnnotatedTurn({
    message: "   ",
    chips: [chip("a")],
    includeAskedPictures: true,
    setError: (message) => errors.push(message),
    submit: async () => { submitted += 1; return false },
  })
  assert.equal(refused.kind, "refused")
  assert.equal(submitted, 0)
  assert.equal(errors.length, 1)
  const notStarted = await submitAgentChatAnnotatedTurn({
    message: "Go",
    chips: [chip("a")],
    includeAskedPictures: true,
    setError: () => undefined,
    submit: async () => ({ accepted: false, reason: "not_started" }),
  })
  assert.deepEqual(notStarted, { kind: "refused", submission: { accepted: false, reason: "not_started" } })
})

test("pictures taken under 'ask' travel only when 'Include pictures' is on - asked in the app, never by a native dialog", async () => {
  const files: string[][] = []
  const submit = async (turn: { files: File[]; prompt: string }) => {
    files.push(turn.files.map((file) => file.name))
    assert.equal(/^- image: /m.test(turn.prompt), turn.files.length > 0, "the prompt names only the pictures that travel")
    return { accepted: true as const, admitted: "started" as const }
  }
  await submitAgentChatAnnotatedTurn({ message: "x", chips: [chip("a", { image: image("a.png", true) })], includeAskedPictures: false, setError: () => undefined, submit })
  await submitAgentChatAnnotatedTurn({ message: "x", chips: [chip("a", { image: image("a.png", true) })], includeAskedPictures: true, setError: () => undefined, submit })
  assert.deepEqual(files, [[], ["annotation-1.png"]])
})

function helperBase(overrides: Record<string, unknown> = {}) {
  return {
    prompt: "Make it smaller.\n\n[1] h1\n- route: /\n- selector: h1\n- rect: x=0, y=0, width=10, height=10\n- viewport: 1280x800\n- image: annotation-1",
    attachmentFiles: [] as File[],
    hasBlockingActiveRun: false,
    conversationId: "c",
    isRunningAgent: false,
    selectedChatModelId: "anthropic:claude-sonnet-5",
    selectedChatModelIntelligence: "medium" as never,
    selectedModelChoice: { connectionId: "60b96aa1-0000-4000-8000-000000000000", driverId: "anthropic", modelId: "claude-sonnet-5", harnessId: "claude-code" } as never,
    nativePermission: { harnessId: "claude-code", profileId: "ask-every-time" } as never,
    requestedMode: "write" as never,
    workspaceRevision: "r",
    supportsAttachmentsModel: () => true,
    buildDraftId: () => "draft-77",
    now: () => "2026-09-25T10:00:00.000Z",
    uploadTransientChatAttachmentFile: async (file: File, batchId: string) => ({
      localId: `local-${file.name}`, id: `id-${file.name}`, batchId, fileName: file.name, mimeType: file.type,
      sizeBytes: file.size, kind: "image" as const, previewUrl: null, status: "ready" as const, error: null,
    }),
    getActiveRunContext: () => ({}) as never,
    setError: () => undefined,
    dispatch: () => undefined,
    readQueuedPrompts: () => [],
    runDraft: async () => ({ started: true }),
    ...overrides,
  }
}

test("the turn's display text is the prompt the agent receives, and it carries the composer's files in one batch", async () => {
  const drafts: Array<{ body: string; displayBody?: string; attachments: Array<{ fileName: string; batchId: string }>; attachmentBatchId?: string }> = []
  const carried = {
    localId: "local-notes", id: "id-notes", batchId: "batch-composer", fileName: "notes.txt", mimeType: "text/plain",
    sizeBytes: 5, kind: "document" as const, previewUrl: null, status: "ready" as const, error: null,
  }
  const result = await submitAgentChatPreviewEvidencePrompt(helperBase({
    attachmentFiles: [new File([new Uint8Array([1])], "annotation-1.png", { type: "image/png" })],
    carriedAttachments: [carried],
    attachmentBatchId: "batch-composer",
    runDraft: async (draft: never) => { drafts.push(draft); return { started: true } },
  }) as never)
  assert.deepEqual(result, { accepted: true, admitted: "started", turnId: "draft-77" })
  // The desktop run hands the display text to the harness as the turn
  // (`displayPrompt`), so it is the whole prompt, never a shorter form of it.
  assert.equal(drafts[0].displayBody, helperBase().prompt)
  assert.equal(drafts[0].body, helperBase().prompt)
  assert.equal(drafts[0].attachmentBatchId, "batch-composer")
  assert.deepEqual(drafts[0].attachments.map((attachment) => [attachment.fileName, attachment.batchId]), [
    ["notes.txt", "batch-composer"],
    ["annotation-1.png", "batch-composer"],
  ])
})

test("a model that cannot read files: the pictures and their lines are dropped, the person's files are refused aloud", async () => {
  const drafts: Array<{ body: string; attachments: unknown[] }> = []
  const dropped = await submitAgentChatPreviewEvidencePrompt(helperBase({
    attachmentFiles: [new File([new Uint8Array([1])], "annotation-1.png", { type: "image/png" })],
    supportsAttachmentsModel: () => false,
    runDraft: async (draft: never) => { drafts.push(draft); return { started: true } },
  }) as never)
  assert.equal(dropped.accepted, true)
  assert.equal(drafts[0].attachments.length, 0)
  // #160: no sentence takes the pictures' place; the element data stays.
  assert.equal(drafts[0].body, "Make it smaller.\n\n[1] h1\n- route: /\n- selector: h1\n- rect: x=0, y=0, width=10, height=10\n- viewport: 1280x800")

  const errors: Array<string | null> = []
  const refused = await submitAgentChatPreviewEvidencePrompt(helperBase({
    supportsAttachmentsModel: () => false,
    carriedAttachments: [{ localId: "l", id: "i", batchId: "b", fileName: "notes.txt", mimeType: "text/plain", sizeBytes: 1, kind: "document", previewUrl: null, status: "ready", error: null }],
    attachmentBatchId: "b",
    setError: (message: string | null) => errors.push(message),
  }) as never)
  assert.deepEqual(refused, { accepted: false, reason: "attachments_unsupported" })
  assert.equal(errors.length, 1)
})

test("D12: the accepted verdict names the chat draft the turn was built from, queued or started", async () => {
  assert.deepEqual(await submitAgentChatPreviewEvidencePrompt(helperBase({ prompt: "x" }) as never),
    { accepted: true, admitted: "started", turnId: "draft-77" })
  // Lot E — E2 (B2): a queued turn is the durable queue's, and says so once the
  // queue took it (was `durable: false`, a row only this page knew).
  assert.deepEqual(await submitAgentChatPreviewEvidencePrompt(helperBase({
    prompt: "x",
    isRunningAgent: true,
    enqueueQueuedPrompt: async () => true,
  }) as never),
    { accepted: true, admitted: "queued", durable: true, turnId: "draft-77" })
})

test("the pictures fit beside the composer's own files, and the prompt names only those that travel", async () => {
  const sent: Array<{ files: string[]; prompt: string }> = []
  await submitAgentChatAnnotatedTurn({
    message: "x",
    chips: [chip("a", { image: image("a.png") }), chip("b", { evidence: { selector: "#b" }, image: image("b.png") })],
    includeAskedPictures: false,
    maxPictures: 1,
    setError: () => undefined,
    submit: async (turn) => {
      sent.push({ files: turn.files.map((file) => file.name), prompt: turn.prompt })
      return { accepted: true, admitted: "started" }
    },
  })
  assert.deepEqual(sent[0].files, ["annotation-1.png"])
  assert.deepEqual(sent[0].prompt.match(/^- image: .*$/gm), ["- image: annotation-1"])
})

test("a chip turn stored as its prompt reads back as the words and one chip per element; nothing else does", () => {
  const one = buildCodevalanchePreviewAnnotationTurnPrompt({ message: "Make it smaller.", chips: [chip("a")], attachedImageNumbers: [1] })
  assert.equal(readCodevalanchePreviewAnnotationTurnPromptDisplay(one), 'Make it smaller.\n\n[1] h1 "A little less on your mind."')
  const outside = chip("b", { previewKey: EXTERNAL_KEY, pageUrl: EXTERNAL_URL, evidence: { tagName: "button", text: "Buy", selector: "#buy" } })
  const two = buildCodevalanchePreviewAnnotationTurnPrompt({
    message: "Line one\nline two",
    chips: [chip("a", { pageUrl: null }), outside],
  })
  const expected = 'Line one\nline two\n\n[1] h1 "A little less on your mind."\n[2] button "Buy"'
  assert.equal(readCodevalanchePreviewAnnotationTurnPromptDisplay(two), expected)
  // The one formatter every transcript surface uses: the live row, the
  // persisted transcript and the conversation report.
  assert.equal(formatAgentLoopPromptBody({ prompt: two }), expected)
  assert.equal(formatAgentLoopPromptBody({ prompt: "unused", displayPrompt: two }), expected)
  // A picture the model could not receive takes its line with it; the chips
  // read back the same.
  const omitted = applyCodevalanchePreviewAnnotationImageOmission(one)
  assert.notEqual(omitted, one)
  assert.equal(readCodevalanchePreviewAnnotationTurnPromptDisplay(omitted), 'Make it smaller.\n\n[1] h1 "A little less on your mind."')

  // A turn sent before #160 (English intro and instructions) still reads back as chips.
  const legacy = "Make it smaller.\n\nThe person marked this element on the page for this message:\n\n[1] h1 \"x\"\n- Page: http://127.0.0.1:5173/\n- Route: /\n- Selector: h1\n\nThis element is on this project's own pages. When the message asks for a change, make it in the project's source files; do not only describe it."
  assert.equal(readCodevalanchePreviewAnnotationTurnPromptDisplay(legacy), 'Make it smaller.\n\n[1] h1 "x"')

  for (const body of [
    "Rename the project header.",
    // The line quoted in a message, with no element after it.
    "Why does it say: The person marked this element on the page for this message:",
    "The person marked this element on the page for this message:\n\nnothing marked",
    // An element line without its context is not an element of this turn.
    "The person marked this element on the page for this message:\n\n[1] h1 \"x\"\nno context",
    // Fewer elements than the line announced.
    legacy
      .replace("The person marked this element", "The person marked these 2 elements")
      .replace(" for this message:", " for this message, numbered as they appear on their screen:"),
    // Numbering that does not start at 1.
    one.replace("[1] h1", "[2] h1"),
    // An element without its rect, or followed by words, is not an element of this turn.
    one.replace(/^- rect: .*\n/m, ""),
    `${one}\n\nand one more thing`,
    "Compare:\n\n[1] h1 \"x\"\n- note: the header",
  ]) {
    assert.equal(readCodevalanchePreviewAnnotationTurnPromptDisplay(body), null, body)
  }
})

/**
 * FX (2026-09-25), the composition lane AN had not run end to end: Send with
 * chips -> the evidence helper -> the desktop run lifecycle -> the native
 * run's single send request, with only the network played. A native harness (Codex,
 * Claude Code) is given the tool input's `displayPrompt` as the turn
 * (`codexCliExternalAgentProvider.ts`, `claudeCliExternalAgentProvider.ts`),
 * and the transcript records the run's `acceptedPrompt`. On cbaf15011 both
 * were the short form, so the agent received the words and `[1] h1 "..."` and
 * no page, route, selector, box, styles or source file.
 */
test("the native harness receives each element's context, and the transcript still reads the turn as chips", async () => {
  const wire: { acceptedPrompt?: string; toolInput?: { displayPrompt?: string; attachmentIds?: string[] } } = {}
  const fetchImpl = async (url: string, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body ?? "{}"))
    if (String(url).endsWith("/api/codevalanche-desktop/agent/runs")) {
      wire.acceptedPrompt = body.acceptedPrompt
      wire.toolInput = body.send.toolInput
      return { ok: true, json: async () => ({ requestId: "r", ok: true, runId: "run_fx", state: { runId: "run_fx", status: "running" } }) }
    }
    // Nothing past the harness's tool request is played.
    return { ok: false, json: async () => ({ requestId: "r", ok: false, error: "test_transport_boundary" }) }
  }
  const outcome = await submitAgentChatAnnotatedTurn({
    message: "Make the headline larger.",
    chips: [chip("a", { image: image("crop-a.png") })],
    includeAskedPictures: false,
    setError: () => undefined,
    // As the container hands a turn over (`submitAnnotatedComposerTurn` ->
    // `handleSubmitPreviewEvidencePrompt`): the prompt, the files, and
    // whatever else the turn carries.
    submit: ({ prompt, files, ...carried }) => submitAgentChatPreviewEvidencePrompt(helperBase({
      ...carried,
      prompt,
      attachmentFiles: files,
      runDraft: async (draft: never) => {
        await runAgentChatDesktopProtocolLifecycle({
          ...desktopLifecycleInput(),
          draft,
          startExternalRun: (runInput: Parameters<typeof startCodevalancheAgentStudioExternalRun>[0]) =>
            startCodevalancheAgentStudioExternalRun({ ...runInput, fetchImpl: fetchImpl as never }),
        } as unknown as Parameters<typeof runAgentChatDesktopProtocolLifecycle>[0])
        return { started: true }
      },
    }) as never),
  })
  assert.equal(outcome.kind, "sent")
  const harnessTurn = wire.toolInput?.displayPrompt ?? ""
  assert.match(harnessTurn, /^Make the headline larger\.$/m)
  assert.match(harnessTurn, /^\[1\] h1 "A little less on your mind\."$/m)
  assert.match(harnessTurn, /^- url: http:\/\/127\.0\.0\.1:5173\/$/m)
  assert.match(harnessTurn, /^- route: \/$/m)
  assert.match(harnessTurn, /^- selector: main > h1$/m)
  assert.match(harnessTurn, /^- rect: x=120, y=200, width=640, height=72$/m)
  assert.match(harnessTurn, /^- image: annotation-1$/m)
  assert.deepEqual(wire.toolInput?.attachmentIds, ["id-annotation-1.png"])
  // The transcript records the same text and shows it as the words and a chip.
  assert.equal(wire.acceptedPrompt, harnessTurn)
  assert.deepEqual(readStudioAnnotatedTurnForDisplay(wire.acceptedPrompt ?? ""), {
    message: "Make the headline larger.",
    chips: [{ number: 1, label: 'h1 "A little less on your mind."' }],
  })
})

/** The desktop run lifecycle's collaborators, inert (as in composer-reference-send-routes.test.mts). */
function desktopLifecycleInput() {
  return {
    runContext: { workspaceId: "ws", conversationId: "c", conversationKey: "ws:c", projectContext: null },
    conversationEntries: [],
    activeGoal: null,
    authoritySignal: new AbortController().signal,
    isModelAuthorityCurrent: () => true,
    workspaceRoot: "C:/projects/demo",
    workspaceName: "demo",
    permissionGrant: { kind: "granted" },
    fetchRunSettings: async () => ({ profile: {}, permissions: {} }),
    composePromptWithProfile: (prompt: string) => prompt,
    buildPermissionSnapshotForRun: () => [],
    activeRunKind: "desktop-agent",
    activeStudioRunRegistry: {
      hasBlocking: () => false,
      register: () => true,
      release: () => undefined,
      unregister: () => undefined,
      setServerRunId: () => undefined,
    },
    activeConversationKeyRef: { current: "ws:c" },
    getConversationChatState: () => ({ localEntries: [], queuedPrompts: [] }),
    dispatchChatActionForConversation: () => undefined,
    clearDesktopAgentProjectionForNewRun: () => undefined,
    patchActiveComposerDraft: () => undefined,
    patchStoredComposerDraft: () => undefined,
    clearSubmittedComposerDraft: () => undefined,
    setError: () => undefined,
    setStudioFeedbackToast: () => undefined,
    abortAgentRunIfContextStale: () => false,
    throwIfAgentRunContextStale: () => undefined,
    isAgentRunContextCurrent: () => true,
    isAbortError: () => false,
    removeTransientLocalChatEntries: () => undefined,
    clearSubmittedLocalChatAttachments: () => undefined,
    restoreSubmittedDraftToComposer: () => undefined,
    replaceRegeneratedTurnAfterSuccessfulRun: async () => undefined,
    persistLocalChatEntriesAndReplaceRegeneratedTurn: async () => true,
    checkpointLocalChatEntries: () => undefined,
    clearCheckpointLocalChatEntries: () => undefined,
    startPreviewSession: async () => ({ status: "ready", url: "http://localhost:3000" }),
    waitForPreviewReady: async () => ({ status: "ready", url: "http://localhost:3000" }),
    readPreviewLogTail: async () => "",
    formatPreviewProgress: () => "",
    openCodevalancheStudioBrowserPanel: () => undefined,
    pushPreviewRoute: () => undefined,
    routerRefresh: () => undefined,
    notifyRunCompleted: async () => undefined,
    notifyRunFailed: async () => undefined,
    reportRunOutcome: () => undefined,
    refreshDesktopAgentRunHistory: () => undefined,
    setDesktopAgentProjection: () => undefined,
    writeDesktopAgentRunId: () => undefined,
    canAutoApproveRemoteApproval: () => false,
    isCodexOrClaudeModel: () => false,
    buildProviderOptionsForRun: async () => ({}),
    handleStreamEvent: () => null,
    readAssistantDeltaFromEvent: () => null,
    createLocalEntryBodyFlush: () => ({ push: () => undefined, flush: () => undefined, cancel: () => undefined }),
  }
}

test("H-A6: box identity follows its element through scroll and layout without rewriting evidence", () => {
  const before = chip("before", { evidence: { rect: { left: 120, top: 200, width: 640, height: 500 }, box: { left: 140, top: 220, width: 100, height: 30 } } })
  const differentAfterScroll = chip("different", { evidence: { rect: { left: 120, top: 100, width: 640, height: 500 }, box: { left: 140, top: 220, width: 100, height: 30 } } })
  assert.equal(addCodevalanchePreviewAnnotationChip([before], differentAfterScroll).added, true, "relative offsets 20 and 120 identify different places")
  const sameAfterScroll = chip("same", { evidence: { rect: { left: 120, top: 100, width: 640, height: 500 }, box: { left: 140, top: 120, width: 100, height: 30 } } })
  assert.equal(addCodevalanchePreviewAnnotationChip([before], sameAfterScroll).added, false, "relative offset 20 is the same place after vertical scroll")
  const sameAfterLayout = chip("layout", { evidence: { rect: { left: 20, top: 50, width: 640, height: 500 }, box: { left: 40, top: 70, width: 100, height: 30 } } })
  assert.equal(addCodevalanchePreviewAnnotationChip([before], sameAfterLayout).added, false, "layout and interior/horizontal movement obey the same coordinate contract")
  const differentWithoutScroll = chip("other", { evidence: { rect: { left: 120, top: 200, width: 640, height: 500 }, box: { left: 140, top: 320, width: 100, height: 30 } } })
  assert.equal(addCodevalanchePreviewAnnotationChip([before], differentWithoutScroll).added, true)
  assert.deepEqual(before.evidence.box, { left: 140, top: 220, width: 100, height: 30 }, "identity normalization must not rewrite viewport coordinates in evidence")
  assert.equal(addCodevalanchePreviewAnnotationChip([chip("plain")], chip("plain-again")).added, false, "ordinary click deduplication remains")
})

test("H-A7: custom dot and underscore tag labels roundtrip through both annotation readers", () => {
  for (const tagName of ["button", "my-widget", "my_widget-el", "ui.button-el"]) {
    const picked = chip(`tag-${tagName}`, { evidence: { tagName, text: "Pick" } })
    const prompt = buildCodevalanchePreviewAnnotationTurnPrompt({ message: "Make it smaller.", chips: [picked] })
    const compact = `Make it smaller.\n\n[1] ${tagName} "Pick"`
    assert.equal(readCodevalanchePreviewAnnotationTurnPromptDisplay(prompt), compact, tagName)
    assert.deepEqual(parseCodevalanchePreviewAnnotationTurnDisplay(compact), { message: "Make it smaller.", chips: [{ number: 1, label: `${tagName} "Pick"` }] }, tagName)
    assert.deepEqual(readStudioAnnotatedTurnForDisplay(prompt), { message: "Make it smaller.", chips: [{ number: 1, label: `${tagName} "Pick"` }] }, tagName)
  }
  assert.equal(readCodevalanchePreviewAnnotationTurnPromptDisplay('Ordinary\n\n[1] ui.button-el "Pick"\n- selector: #pick'), null, "a similar ordinary message missing the strict rect fingerprint stays ordinary")
  assert.equal(parseCodevalanchePreviewAnnotationTurnDisplay('Words\n\n[2] ui.button-el "Pick"'), null, "numbering still starts at one")
})
