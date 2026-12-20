import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"

import "../helpers/codevalancheLocalizationTestBundles.mts"

import * as permissionModel from "../../app/studio/_components/codevalancheStudioNativePermissionModel.ts"
import { createCodevalancheTranslator } from "../../lib/localization/codevalancheLocaleMessages.ts"
import { CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID as HARNESS_DEFAULT } from "../../lib/ai/codevalancheNativePermission.ts"

// #54 (owner, 11 Oct 2026): THE HARNESS'S OWN SETTING WINS. Claude Code and
// Codex used to open on Auto / Approve for me, overriding the CLI's own
// configuration. Owner, 11 Oct 2026 (later the same day): the menu lists ONLY
// the harness's own modes, under their own names and in their own order; with
// nothing picked, the row of the mode the harness reports is the checked one.
// No row, chip or suffix of Codevalanche's.

const source = readFileSync(
  path.join(process.cwd(), "app/studio/_components/CodevalancheStudioNativePermissionPicker.tsx"),
  "utf8",
)

const english = createCodevalancheTranslator("en")

const CLAUDE_CATALOG = {
  harnessId: "claude-code",
  providerSupported: true,
  profiles: [
    // Deliberately NOT in the presented order, and including `dontAsk`, which
    // the runtime advertises and the picker must never list.
    { id: "manual", description: "manual", allowed: true },
    { id: "dontAsk", description: "dontAsk", allowed: true },
    { id: "bypassPermissions", description: "bypassPermissions", allowed: true },
    { id: "plan", description: "plan", allowed: true },
    { id: "acceptEdits", description: "acceptEdits", allowed: true },
    { id: "auto", description: "auto", allowed: true },
  ],
} as const

const CODEX_CATALOG = {
  harnessId: "codex",
  providerSupported: true,
  profiles: [
    { id: ":read-only", description: ":read-only", allowed: true },
    { id: ":workspace", description: ":workspace", allowed: true },
    { id: ":danger-full-access", description: ":danger-full-access", allowed: true },
  ],
} as const

function render(input: {
  harnessId: string
  catalog: unknown
  selectedProfileId: string | null
  discoveryStatus?: "loading" | "ready" | "error"
}) {
  const view = permissionModel.resolveCodevalancheStudioNativePermissionPickerView({
    harnessId: input.harnessId,
    catalog: input.catalog as never,
    selectedProfileId: input.selectedProfileId,
    policyReady: input.discoveryStatus === undefined || input.discoveryStatus === "ready",
    ...(input.discoveryStatus ? { discoveryStatus: input.discoveryStatus } : {}),
  })
  const label = (row: { labelKey: string | null; fallbackLabel: string | null }) =>
    row.labelKey ? english.t(row.labelKey as never) : row.fallbackLabel || ""
  return {
    view,
    rows: view.rows.map((row) => ({
      id: row.id,
      label: label(row),
      description: english.t(row.descriptionKey),
      icon: row.icon,
      tone: row.tone,
      hotkey: row.hotkey,
    })),
    trigger: {
      label: label(view.trigger),
      description: english.t(view.trigger.descriptionKey),
      icon: view.trigger.icon,
      tone: view.trigger.tone,
    },
  }
}

test("permission popover anchors to the trigger's left edge and fits narrow composers", () => {
  assert.match(source, /<DropdownMenuContent[\s\S]{0,240}side=\{input\.side \?\? "top"\}[\s\S]{0,160}align="start"/u)
  // Astra 111 moved both sizes into design tokens (252px and calc(100vw - 24px)); those tokens keep their audited
  // values (audit/ASTRA-111/migration.json is their authority).
  const tokens = readFileSync("app/design-tokens.css", "utf8")
  assert.match(tokens, /--cv-size-native-permission-picker-w: 252px;/u)
  assert.match(tokens, /--cv-size-native-permission-picker-max-w: calc\(100vw - 24px\);/u)
  assert.match(source, /w-\[calc\(var\(--cv-u\)\*224\)\] max-w-\[calc\(100vw-var\(--cv-space-8\)\)\]/u)
  assert.doesNotMatch(source, /--cv-size-native-permission-picker/u)
  assert.doesNotMatch(source, /bottom-full right-0/u)
})

test("permission choices keep radio semantics, keyboard behavior, and compact click targets", () => {
  assert.match(source, /<DropdownMenuRadioGroup/u)
  assert.match(source, /<DropdownMenuRadioItem/u)
  assert.doesNotMatch(source, /@radix-ui\/react-dropdown-menu/u)
  assert.match(source, /indicator="custom"/u)
  assert.match(source, /onValueChange=\{handlePermissionChange\}/u)
  assert.match(source, /min-h-10/u)
  // Digits select, Enter confirms and Escape closes: the first is handled on
  // the menu itself, the last two are Radix's own, and none of it is a global
  // window listener that would fire with the menu shut.
  assert.doesNotMatch(source, /window\.addEventListener\("keydown"/u)
  assert.match(source, /onKeyDown=\{handleContentKeyDown\}/u)
  assert.match(source, /\/\^\[1-9\]\$\/u\.test\(event\.key\)/u)
})

test("Claude Code lists exactly its five modes, in Claude Code's order, with its copy", () => {
  const { rows } = render({ harnessId: "claude-code", catalog: CLAUDE_CATALOG, selectedProfileId: null })
  assert.deepEqual(rows, [
    {
      id: "auto",
      label: "Auto",
      description: "Claude handles permission decisions",
      icon: "auto",
      tone: "neutral",
      hotkey: 1,
    },
    {
      id: "manual",
      label: "Manual",
      description: "Always ask before making changes",
      icon: "manual",
      tone: "neutral",
      hotkey: 2,
    },
    {
      id: "acceptEdits",
      label: "Accept edits",
      description: "Automatically accept all file edits",
      icon: "edits",
      tone: "neutral",
      hotkey: 3,
    },
    {
      id: "plan",
      label: "Plan",
      description: "Create a plan before making changes",
      icon: "plan",
      tone: "neutral",
      hotkey: 4,
    },
    {
      id: "bypassPermissions",
      label: "Bypass permissions",
      description: "Accepts all permissions",
      icon: "bypass",
      tone: "warning",
      hotkey: 5,
    },
  ])
})

test("the native dontAsk mode is never listed but is still accepted and named", () => {
  const listed = render({ harnessId: "claude-code", catalog: CLAUDE_CATALOG, selectedProfileId: null })
  assert.equal(listed.rows.some((row) => row.id === "dontAsk"), false)

  // A conversation stored while `dontAsk` was selectable still opens on it, and
  // the trigger says its name rather than echoing the raw id.
  const stored = render({ harnessId: "claude-code", catalog: CLAUDE_CATALOG, selectedProfileId: "dontAsk" })
  assert.equal(stored.rows.some((row) => row.id === "dontAsk"), false)
  assert.deepEqual(stored.trigger, {
    label: "Don’t ask",
    description: "Proceeds without asking for permission",
    icon: "dont-ask",
    tone: "warning",
  })
})

test("Codex keeps its own order and ChatGPT's names, says what Ask for approval really asks, with Full access in the warning tone", () => {
  const { rows, trigger } = render({
    harnessId: "codex",
    catalog: CODEX_CATALOG,
    selectedProfileId: ":danger-full-access",
  })
  assert.deepEqual(rows, [
    {
      id: ":read-only",
      label: "Ask for approval",
      // Q80 (lot D, D4): the read-only profile now runs with approvals on, so
      // it asks before ANY change — ChatGPT's "Always ask to edit external
      // files and use the internet" described its workspace variant.
      description: "Asks you before each action that changes files or uses the internet",
      icon: "ask",
      tone: "neutral",
      hotkey: 1,
    },
    {
      id: ":workspace",
      label: "Approve for me",
      description: "Only ask for actions detected as potentially unsafe",
      icon: "approve",
      tone: "neutral",
      hotkey: 2,
    },
    {
      id: ":danger-full-access",
      label: "Full access",
      description: "Unrestricted access to the internet and any file on your computer",
      icon: "full",
      tone: "warning",
      hotkey: 3,
    },
  ])
  // The trigger chip carries the warning treatment too, not just the row.
  assert.deepEqual(trigger, {
    label: "Full access",
    description: "Unrestricted access to the internet and any file on your computer",
    icon: "full",
    tone: "warning",
  })
  assert.match(source, /view\.trigger\.tone === "warning" \? "text-\[var\(--cv-warning\)\]"/u)
  assert.match(source, /row\.tone === "warning" \? "text-\[var\(--cv-warning\)\]"/u)
})

test("no row, chip or word of Codevalanche's: only the harness's own modes, with or without a catalogue", () => {
  for (const catalog of [CLAUDE_CATALOG, CODEX_CATALOG]) {
    const rendered = render({ harnessId: catalog.harnessId, catalog, selectedProfileId: null })
    assert.equal(rendered.rows.some((row) => row.id === HARNESS_DEFAULT), false, catalog.harnessId)
    assert.equal(rendered.view.defaultProfileId, HARNESS_DEFAULT, `${catalog.harnessId}: nothing picked runs on the harness's own setting`)
    assert.equal(rendered.view.unpicked, true)
  }
  for (const status of ["loading", "error"] as const) {
    for (const catalog of [null, CLAUDE_CATALOG, CODEX_CATALOG]) {
      const rendered = render({
        harnessId: catalog?.harnessId ?? "gemini",
        catalog,
        selectedProfileId: null,
        discoveryStatus: status,
      })
      const words = [rendered.trigger.label, rendered.trigger.description, ...rendered.rows.flatMap((row) => [row.label, row.description])]
      for (const word of words) {
        assert.doesNotMatch(word, /harness default|codevalanche:/iu, `"${word}" names a mode of Codevalanche's`)
      }
    }
  }
  const other = render({ harnessId: "gemini", catalog: null, selectedProfileId: null })
  assert.equal(other.rows.some((row) => row.id === HARNESS_DEFAULT), false)
  assert.doesNotMatch(source, /Harness default/u)
  assert.equal(english.t("studio.permission.harnessDefault.label" as never), "studio.permission.harnessDefault.label", "the words are gone from the bundles")
})

test("a raw runtime id is never presented as a subtitle", () => {
  const rendered = render({ harnessId: "codex", catalog: CODEX_CATALOG, selectedProfileId: null })
  for (const row of rendered.rows) {
    assert.doesNotMatch(row.description, /:danger-full-access|:workspace|:read-only/u)
  }
  const claude = render({ harnessId: "claude-code", catalog: CLAUDE_CATALOG, selectedProfileId: null })
  for (const row of claude.rows) {
    assert.doesNotMatch(row.description, /bypassPermissions|acceptEdits|dontAsk/u)
  }
  // The id survives only as the value and as the row's tooltip, for the people
  // who want to know exactly what is being sent.
  assert.match(source, /title=\{row\.id\}/u)
})

test("a harness-defined profile with no authored copy keeps its own name and a neutral sentence", () => {
  const rendered = render({
    harnessId: "codex",
    catalog: {
      harnessId: "codex",
      providerSupported: true,
      profiles: [
        { id: ":workspace", description: ":workspace", allowed: true },
        { id: "team-denied", description: "Denied", allowed: false },
        { id: "team-custom", description: "Team custom", allowed: true },
      ],
    },
    selectedProfileId: "team-custom",
  })
  assert.deepEqual(rendered.rows.map((row) => row.id), [":workspace", "team-custom"])
  assert.deepEqual(rendered.rows[1], {
    id: "team-custom",
    label: "team-custom",
    description: "This mode is set by the AI app itself",
    icon: "native",
    tone: "neutral",
    hotkey: 2,
  })
})

test("every listed Claude mode has its own icon, and no row carries a chip of Codevalanche's", () => {
  const { rows } = render({ harnessId: "claude-code", catalog: CLAUDE_CATALOG, selectedProfileId: "plan" })
  assert.equal(new Set(rows.map((row) => row.icon)).size, rows.length)
  assert.doesNotMatch(source, /codevalanche-native-permission-default-chip|studio\.permission\.defaultBadge/u)
  assert.doesNotMatch(source, /codevalanche-native-permission-hotkey/u)
})

test("with nothing picked the trigger names the mode the harness reports, as its row does, and nothing before it says", () => {
  const view = (harnessId: string, catalog: unknown, harnessMode: unknown) => {
    const resolved = permissionModel.resolveCodevalancheStudioNativePermissionPickerView({
      harnessId, catalog: catalog as never, selectedProfileId: null, policyReady: true, harnessMode: harnessMode as never,
    })
    return { label: resolved.trigger.labelKey ? english.t(resolved.trigger.labelKey) : resolved.trigger.fallbackLabel || "", checked: resolved.checkedProfileId }
  }
  assert.deepEqual(view("claude-code", CLAUDE_CATALOG, null), { label: "", checked: null }, "the icon alone: nothing is guessed")
  assert.deepEqual(view("claude-code", CLAUDE_CATALOG, { harnessId: "claude-code", modeId: "plan" }), { label: "Plan", checked: "plan" })
  assert.deepEqual(view("codex", CODEX_CATALOG, null), { label: "", checked: null })
  assert.deepEqual(view("codex", CODEX_CATALOG, { harnessId: "codex", modeId: ":workspace", approvalPolicy: "on-request", approvalsReviewer: "auto_review" }),
    { label: "Approve for me", checked: ":workspace" })
  assert.match(source, /aria-label=\{triggerLabel/u, "a trigger that names no mode is still named for assistive tech")
})

test("a harness with no permission modes of its own gets no control at all", () => {
  const rendered = render({
    harnessId: "deepseek-harness",
    catalog: { harnessId: "deepseek-harness", providerSupported: false, profiles: [] },
    selectedProfileId: null,
  })
  assert.deepEqual(rendered.rows, [])
  assert.equal(rendered.view.hidden, true)
  assert.match(source, /if \(idle \|\| view\.hidden\) return null/u)
})

test("a discovery failure is explicit and retryable instead of naming any mode", () => {
  const rendered = render({
    harnessId: "codex",
    catalog: null,
    selectedProfileId: null,
    discoveryStatus: "error",
  })
  assert.equal(rendered.trigger.label, "Permissions unavailable")
  assert.equal(rendered.view.canRetry, true)
  assert.match(source, /codevalanche-native-permission-retry/u)
})

test("permission transport failures retain an error state instead of collapsing to null", async () => {
  const result = await permissionModel.fetchCodevalancheStudioNativePermissionCatalog({
    workspaceRoot: "C:\\workspace",
    modelId: "codex:gpt-5.6-sol",
    harnessId: "codex",
    connectionId: "account-a",
    fetchImpl: async () => new Response(JSON.stringify({ ok: false, error: "probe_failed" }), { status: 503 }),
  })
  assert.deepEqual(result, { status: "error", error: "probe_failed" })
})

// Carbon (Maintainer, 25 Nov 2026): the check follows the mode's name on its line, before the description.
test("the selection indicator follows the mode name and the row omits shortcut digits", () => {
  const radioItem = source.slice(
    source.indexOf("<DropdownMenuRadioItem"),
    source.indexOf("</DropdownMenuRadioItem>"),
  )
  const iconIndex = radioItem.indexOf("<PermissionIcon")
  const copyIndex = radioItem.indexOf("{readRowLabel(row)}")
  const descriptionIndex = radioItem.indexOf("{studioT(row.descriptionKey)}")
  const indicatorIndex = radioItem.indexOf("<DropdownMenuItemIndicator")

  assert.ok(iconIndex >= 0 && copyIndex > iconIndex)
  assert.ok(indicatorIndex > copyIndex && descriptionIndex > indicatorIndex)
  assert.doesNotMatch(radioItem, /row\.hotkey/u)
  assert.match(radioItem, /data-\[state=checked\]:bg-/u)
  assert.match(radioItem, /aria-describedby=\{`\$\{descriptionPrefix\}-\$\{encodeURIComponent\(row\.id\)\}`\}/u)
  assert.match(radioItem, /id=\{`\$\{descriptionPrefix\}-\$\{encodeURIComponent\(row\.id\)\}`\}/u)
})
