import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { readCodevalancheStudioChatPanelSource } from "../helpers/readCodevalancheStudioChatPanelSource.mts"

const source = readCodevalancheStudioChatPanelSource()
const bannerSource = readFileSync("app/studio/_components/CodevalancheStudioComposerBannerStack.tsx", "utf8")
const railSource = readFileSync("app/studio/_components/CodevalancheStudioChatCoordinationPanels.tsx", "utf8")
const composerSurfaceSource = readFileSync("app/studio/_components/CodevalancheStudioComposerSurface.tsx", "utf8")

/**
 * One content column, two constants.
 *
 * `c8da2f957` ("un-fuse the composer rail") deliberately moved the goal banner
 * off CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS and onto
 * COMPOSER_RAIL_COLUMN_CLASS, because that banner attaches to the composer rail
 * rather than to the transcript. This case used to count occurrences of the
 * first constant alone and read that move as a surface falling out of the
 * column.
 *
 * The defect the count stood for is a render site drifting off the 680px
 * column and rendering at a different width from everything above it. That is
 * now pinned directly: BOTH constants must cap at the same width, every
 * column-bound site must reach the column through one of them, and no site may
 * open-code the cap. A dropped site is still red — see the site census below.
 */

const COLUMN_CAP = "max-w-[680px]"

test("both column constants cap at the same width", () => {
  const chatColumn = /const CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS =\s*\n\s*"([^"]+)"/.exec(source)?.[1]
  assert.ok(chatColumn, "the chat content column constant is gone; the column has no single definition left")
  assert.ok(
    chatColumn.includes(COLUMN_CAP),
    `the transcript column must cap at ${COLUMN_CAP}, got: ${chatColumn}`,
  )

  // #158 (owner, 12 Oct 2026): the rail is the composer's own column plus an
  // inner inset, so it caps at the same width BY CONSTRUCTION -- a second
  // literal cap is exactly the second width formula that drew the queue frame
  // wider than the composer whenever the chat column was narrower than the window.
  const railColumn = /export const COMPOSER_RAIL_COLUMN_CLASS = `\$\{CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS\}([^`$]*)`/.exec(railSource)?.[1]
  assert.ok(railColumn !== undefined, "the composer rail column constant is gone, or no longer derives from the composer's column")
  assert.ok(
    !railColumn.includes("max-w-") && !/\bw-/.test(railColumn),
    `the composer rail may add an inset to the composer's column, never a width or cap of its own, got: ${railColumn}`,
  )
  assert.match(railSource, /import \{[^}]*\bCODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS\b[^}]*\} from "\.\/codevalancheStudioChatPanelShared"/,
    "the rail must derive from the very constant the transcript and the composer use")
})

test("every column-bound surface reaches the column through a constant", () => {
  // The four surfaces that must line up: the transcript, the usage-limit
  // banner, the goal banner, and the composer footer. Each is identified by
  // something that is not the class expression itself, so renaming a constant
  // cannot make this census pass by accident.
  const sites: readonly { readonly label: string; readonly anchor: RegExp; readonly source?: string }[] = [
    {
      label: "transcript",
      anchor: /<div className=\{`\$\{CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS\} flex min-h-full flex-col/,
    },
    {
      label: "usage-limit banner",
      source: bannerSource,
      anchor: /data-composer-banner-kind="usage-warning"[\s\S]{0,160}?CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS/,
    },
    {
      label: "goal banner",
      source: bannerSource,
      anchor: /data-composer-banner-kind="goal"[\s\S]{0,160}?COMPOSER_RAIL_COLUMN_CLASS/,
    },
    {
      // The composer form is its own component (Nov 2026); its class list opens with the shared column.
      label: "composer footer",
      source: composerSurfaceSource,
      anchor: /<form \{\.\.\.props\} className=\{\[[\s\S]{0,200}?\$\{CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS\}/,
    },
  ]

  const adrift = sites.filter((site) => !site.anchor.test(site.source ?? source)).map((site) => site.label)
  assert.deepEqual(
    adrift,
    [],
    "these surfaces no longer reach the shared content column through a constant, so they can render at a " +
      `different width from the transcript above them:\n  ${adrift.join("\n  ")}`,
  )
})

test("no render site open-codes the column cap or fuses the gutter into it", () => {
  // Only the two constants may name the cap. A literal at a render site is how
  // the column silently forks in two.
  const literalSites = `${source}\n${bannerSource}`
    .split("\n")
    .map((line, index) => ({ line, number: index + 1 }))
    .filter(({ line }) => line.includes(COLUMN_CAP))
    .filter(({ line }) => !line.includes("const CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS"))
    // The declaration's value lives on its own continuation line.
    .filter(({ line }) => !/^\s*"mx-auto w-\[calc/.test(line))
    .map(({ number, line }) => `${number}: ${line.trim()}`)
  assert.deepEqual(
    literalSites,
    [],
    `these lines open-code ${COLUMN_CAP} instead of using a column constant:\n  ${literalSites.join("\n  ")}`,
  )

  assert.doesNotMatch(source, /max-w-\[680px\] px-\[var\(--codevalanche-density-chat-gutter-x\)\]/)
})
