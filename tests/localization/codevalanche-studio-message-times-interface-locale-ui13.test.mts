/**
 * Audit UI-13 (26 Sep 2026): message times follow the interface language.
 *
 * The chat timeline formatted every message time with
 * `new Intl.DateTimeFormat(undefined, …)`, i.e. the OS/WebView locale: with
 * Romanian chosen on an English Windows, times read "Sep 25, 2026, 3:45 PM".
 * They now use the interface language's formatting locale.
 */
import assert from "node:assert/strict"
import test, { mock } from "node:test"

import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

const realLocalization = await import("../../lib/localization/codevalancheStudioLocalization.ts")
mock.module(new URL("../../lib/localization/codevalancheStudioLocalization.ts", import.meta.url).href, {
  namedExports: { ...realLocalization, readCodevalancheStudioFormattingLocale: () => "ro-RO" },
})

const { formatChatTimestamp, formatChatHoverTimestamp } = await import("../../app/studio/_components/codevalancheStudioChatTimelineFormat.ts")

test("a message time is written in the interface language", () => {
  const stamp = "2026-09-25T15:45:00.000Z"
  const expected = new Intl.DateTimeFormat("ro-RO", { month: "short", day: "numeric", year: "numeric" }).format(new Date(stamp))
  const formatted = formatChatTimestamp(stamp, "locale")
  assert.ok(formatted.startsWith(expected.split(",")[0]!.trim()) || formatted.includes("sept"), formatted)
  assert.doesNotMatch(formatted, /\bSep\b/, "not the English month")
})

test("the hover time of an older message too", () => {
  const formatted = formatChatHoverTimestamp("2025-09-25T15:45:00.000Z", "locale")
  assert.doesNotMatch(formatted, /\bSep\b/, formatted)
})
