import {
  parseCodevalancheDesktopReleaseNotes,
  type CodevalancheDesktopReleaseNoteSection,
} from "./codevalancheDesktopReleaseNotes.ts"

const MAX_CHANGELOG_LENGTH = 512_000
const MAX_RELEASES = 100

type ParsedCodevalancheDesktopVersion = {
  readonly normalized: string
  readonly major: number
  readonly minor: number
  readonly patch: number
  /** A test build's fourth number (1.1.71.3, declared as 1.1.71+3, is the 3rd test build after 1.1.71); 0 for a release. */
  readonly build: number
  readonly prerelease: readonly string[]
}

export type CodevalancheDesktopReleaseHistoryEntry = {
  readonly version: string
  readonly releaseDate: string
  readonly title: string
  readonly dateLabel: string
  readonly sections: readonly CodevalancheDesktopReleaseNoteSection[]
  readonly isEmpty: boolean
}

export type CodevalancheDesktopWhatsNewState =
  | {
      readonly kind: "show"
      readonly currentEntry: CodevalancheDesktopReleaseHistoryEntry
      readonly allEntries: readonly CodevalancheDesktopReleaseHistoryEntry[]
      readonly nextLastSeenVersion: string
    }
  | {
      readonly kind: "silent-bootstrap"
      readonly nextLastSeenVersion: string
    }
  | { readonly kind: "noop" }

function parseCodevalancheDesktopVersion(value: string): ParsedCodevalancheDesktopVersion | null {
  const match = String(value || "").trim().match(
    /^v?(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*))?(?:\+(\d+))?$/,
  )
  if (!match || (match[4] !== undefined && match[6] !== undefined)) return null
  const fourth = match[4] ?? match[6]
  const numbers = [match[1], match[2], match[3], fourth ?? "0"].map((segment) => Number(segment))
  if (numbers.some((segment) => !Number.isSafeInteger(segment) || segment < 0)) return null
  const [major = 0, minor = 0, patch = 0, build = 0] = numbers
  const prerelease = match[5] ? match[5].split(".") : []
  return {
    normalized: `${major}.${minor}.${patch}${fourth !== undefined ? `.${build}` : ""}${match[5] ? `-${match[5]}` : ""}`,
    major,
    minor,
    patch,
    build,
    prerelease,
  }
}

function comparePrerelease(left: readonly string[], right: readonly string[]): number {
  if (left.length === 0 || right.length === 0) {
    if (left.length === right.length) return 0
    return left.length === 0 ? 1 : -1
  }
  const length = Math.max(left.length, right.length)
  for (let index = 0; index < length; index += 1) {
    const a = left[index]
    const b = right[index]
    if (a === undefined || b === undefined) return a === b ? 0 : a === undefined ? -1 : 1
    if (a === b) continue
    const aNumber = /^\d+$/.test(a) ? Number(a) : null
    const bNumber = /^\d+$/.test(b) ? Number(b) : null
    if (aNumber !== null && bNumber !== null) return aNumber - bNumber
    if (aNumber !== null || bNumber !== null) return aNumber !== null ? -1 : 1
    return a.localeCompare(b)
  }
  return 0
}

export function compareCodevalancheDesktopReleaseVersions(left: string, right: string): number {
  const a = parseCodevalancheDesktopVersion(left)
  const b = parseCodevalancheDesktopVersion(right)
  if (!a || !b) {
    if (a || b) return a ? 1 : -1
    return String(left).localeCompare(String(right))
  }
  if (a.major !== b.major) return a.major - b.major
  if (a.minor !== b.minor) return a.minor - b.minor
  if (a.patch !== b.patch) return a.patch - b.patch
  if (a.build !== b.build) return a.build - b.build
  return comparePrerelease(a.prerelease, b.prerelease)
}

export function sortCodevalancheDesktopReleaseHistory(
  entries: readonly CodevalancheDesktopReleaseHistoryEntry[],
): readonly CodevalancheDesktopReleaseHistoryEntry[] {
  return [...entries].sort((left, right) =>
    compareCodevalancheDesktopReleaseVersions(right.version, left.version),
  )
}

type VersionHeading = {
  readonly lineIndex: number
  readonly version: string
  readonly releaseDate: string
}

function readVersionHeading(line: string, lineIndex: number): VersionHeading | null {
  const match = line.match(
    /^##\s+\[?v?(\d+\.\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?)\b\]?\s*(.*)$/,
  )
  if (!match) return null
  const parsed = parseCodevalancheDesktopVersion(match[1] ?? "")
  if (!parsed) return null
  const releaseDate = (match[2] ?? "").match(/\b(\d{4}-\d{2}-\d{2})\b/)?.[1] ?? ""
  return { lineIndex, version: parsed.normalized, releaseDate }
}

export function parseCodevalancheDesktopReleaseHistory(
  markdown: string,
): readonly CodevalancheDesktopReleaseHistoryEntry[] {
  const source = String(markdown || "")
  if (!source || source.length > MAX_CHANGELOG_LENGTH) return []
  const lines = source.replace(/\r\n?/g, "\n").split("\n")
  const headings = lines
    .map((line, lineIndex) => readVersionHeading(line, lineIndex))
    .filter((heading): heading is VersionHeading => heading !== null)
  const versions = headings.map((heading) => heading.version)
  if (new Set(versions).size !== versions.length) return []

  const entries = headings.map((heading) => {
    let endLine = lines.length
    for (let lineIndex = heading.lineIndex + 1; lineIndex < lines.length; lineIndex += 1) {
      if (/^##\s+/.test(lines[lineIndex] ?? "")) {
        endLine = lineIndex
        break
      }
    }
    const notes = parseCodevalancheDesktopReleaseNotes({
      version: heading.version,
      releaseDate: heading.releaseDate,
      notes: lines.slice(heading.lineIndex + 1, endLine).join("\n"),
    })
    return {
      version: heading.version,
      releaseDate: heading.releaseDate,
      title: notes.title,
      dateLabel: notes.dateLabel,
      sections: notes.sections,
      isEmpty: notes.isEmpty,
    } satisfies CodevalancheDesktopReleaseHistoryEntry
  })

  return sortCodevalancheDesktopReleaseHistory(entries).slice(0, MAX_RELEASES)
}

export function resolveCodevalancheDesktopWhatsNewState(input: {
  readonly entries: readonly CodevalancheDesktopReleaseHistoryEntry[]
  readonly currentVersion: string
  readonly lastSeenVersion: string | null
}): CodevalancheDesktopWhatsNewState {
  const current = parseCodevalancheDesktopVersion(input.currentVersion)
  if (!current) return { kind: "noop" }
  if (input.lastSeenVersion === null) {
    return { kind: "silent-bootstrap", nextLastSeenVersion: current.normalized }
  }
  const lastSeen = parseCodevalancheDesktopVersion(input.lastSeenVersion)
  if (!lastSeen || compareCodevalancheDesktopReleaseVersions(current.normalized, lastSeen.normalized) <= 0) {
    return { kind: "noop" }
  }
  const currentEntry = input.entries.find(
    (entry) => compareCodevalancheDesktopReleaseVersions(entry.version, current.normalized) === 0,
  )
  if (!currentEntry) {
    return { kind: "silent-bootstrap", nextLastSeenVersion: current.normalized }
  }
  return {
    kind: "show",
    currentEntry,
    allEntries: sortCodevalancheDesktopReleaseHistory(input.entries),
    nextLastSeenVersion: current.normalized,
  }
}
