import type { ProjectsOverviewTask } from "../../../lib/projects/codevalancheProjectsView.ts"
import { codevalancheStudioSubmoduleNote, codevalancheStudioEvidenceKindKey, codevalancheStudioSkippedTests, isCodevalancheStudioCheckFailed } from "./codevalancheStudioEvidenceModel.ts"
import { isCodevalancheAppMadeBranch } from "./codevalancheStudioProjectSidebarGroupsModel.ts"

/**
 * n10 U1a (Maintainer's mandate "Coordonator nota 10", 14 Nov 2026): what the owner sees and can do about
 * the merge of an agent's verified work, read from the state the engine stores (`merge.rs`, K2).
 * One model for both places that show it: DECISIONS in the project's left bar and the line above
 * the agent's composer. Pure; every action is the engine's own task action. Until the app runs its
 * own checks (D1) nothing merges without the owner's "Merge".
 */

/** `keys`: values that are themselves words to translate first (by their key), e.g. the evidence's kind. */
export type MergeCardText = { key: string; values?: Record<string, string | number>; keys?: Record<string, string> }
export type MergeCardAction = { taskAction: string; label: string; primary?: boolean }
type MergeCardFile = { path: string; why: string | null }
export type MergeCardSpec = {
  /** The state it describes: a choice made on another state never applies here. */
  key: string
  /** `card` asks the owner something; `line` says what happened, with at most one action. */
  form: "card" | "line"
  tone: "warning" | "danger" | "neutral" | "merge" | "info"
  icon: "merge" | "held" | "wait" | "failed" | "undo"
  title: MergeCardText | null
  lines: MergeCardText[]
  /** Lines read before the file list (n10 U1b.3, RV5 N1: the count, then the files, then the rest). */
  lead?: MergeCardText[]
  files: MergeCardFile[]
  diffs?: { path: string; text: string; remaining: number; unavailable: boolean }[]
  actions: MergeCardAction[]
}

type Merge = NonNullable<ProjectsOverviewTask["merge"]>
const K = "studio.coordinator.mergeCard."

const MERGE: MergeCardAction = { taskAction: "merge_deliver", label: `${K}merge`, primary: true }
const DONT: MergeCardAction = { taskAction: "merge_decline", label: `${K}dontMerge` }
const RETRY: MergeCardAction = { taskAction: "merge_retry", label: `${K}retry`, primary: true }
const CANCEL: MergeCardAction = { taskAction: "merge_cancel", label: `${K}cancel` }
const AGAIN: MergeCardAction = { taskAction: "merge_again", label: `${K}again` }
const UNDO: MergeCardAction = { taskAction: "merge_undo", label: "studio.coordinator.band.mergeUndo" }

/** What the owner's choice is about, as the engine read it for this card: a list or a version made since is refused, never accepted by an old click. */
export function codevalancheStudioMergeNote(merge: Merge | null | undefined): string | undefined {
  return merge?.teamRevision ?? merge?.version
}

/** Why a file was held (K5.3), as the engine names it. */
const WHY: Record<string, string> = { name: `${K}why.name`, content: `${K}why.content`, size: `${K}why.size`, build: `${K}why.build`, hooks: `${K}why.hooks` }
const WAITING = new Set(["dirty", "base_moved", "untracked_collision", "ignored_collision", "target_advanced", "identity"])
const FAILED = new Set(["hook", "hook_timeout", "git"])
const UNDO_REASONS = new Set(["head_moved", "branch_changed", "staged_changes", "already_pushed", "programs_changed", "older_version", "journal_unreadable", "maybe_pushed"])

/** n10 U1b.3: at most this many files are listed on "Merge?"; the count says how many there are. */
const MERGE_CARD_LISTED_FILES = 10

/**
 * An agent's own copy sits on a branch the app named after its conversation ("projects/worker-" and 20 signs, after
 * the owner's prefix, if any). That name says nothing to a reader: the sentence speaks of the agent's work instead.
 */
export function codevalancheStudioMergeSentence<Key extends string>(key: Key, branch: string | null | undefined): Key | `${Key}Copy` {
  return isCodevalancheAppMadeBranch(branch ?? "") ? `${key}Copy` : key
}

export function codevalancheStudioMergeCard(task: Pick<ProjectsOverviewTask, "title"> & { merge?: Merge | null; check?: ProjectsOverviewTask["check"] | null }): MergeCardSpec | null {
  const merge = task.merge as (Merge & Record<string, unknown>) | null | undefined
  if (!merge) return null
  const state = String(merge.state ?? ""), reason = typeof merge.reason === "string" ? merge.reason : null
  const branch = merge.branch ?? "", target = merge.target ?? ""
  const files = (merge.files ?? []).filter((file): file is string => typeof file === "string")
  const diffs = (merge.diffs ?? []).filter(diff => files.includes(diff.path) && typeof diff.text === "string").map(diff => {
    const lines = diff.text.split(/\r?\n/u)
    return { path: diff.path, text: lines.slice(0, 200).join("\n"), unavailable: diff.unavailable === true,
      remaining: (Number.isSafeInteger(diff.remaining) && diff.remaining > 0 ? diff.remaining : 0) + Math.max(0, lines.length - 200) }
  })
  const at = { branch, target }, named = (key: string) => codevalancheStudioMergeSentence(key, branch)
  const card = (spec: Omit<MergeCardSpec, "key" | "files"> & { files?: MergeCardFile[] }): MergeCardSpec =>
    ({ key: `${state}:${reason ?? ""}`, files: [], ...spec })

  if (merge.teamSize && merge.teamSize > 1) {
    if (state === "ready") {
      if (!merge.teamRevision || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(merge.teamRevision)) return null
      return { key: "team:" + merge.teamRevision, form: "card", tone: "merge", icon: "merge",
        title: { key: K + "teamTitle", values: { target, count: merge.teamSize } },
        lead: [{ key: K + "readyFiles", values: { count: files.length } }],
        files: files.map(path => ({ path, why: null })),
        lines: [{ key: "studio.coordinator.evidence.verified", keys: { how: codevalancheStudioEvidenceKindKey("command") } }],
        actions: [{ ...MERGE, label: K + "teamApply" }, { ...DONT, label: K + "teamDiscard" }] }
    }
    if (state === "declined" || state === "undone") return card({ form: "line", tone: "neutral", icon: "undo", title: null,
      lines: [{ key: named(state === "declined" ? K + "declined" : "studio.coordinator.band.mergeUndone"), values: at }], actions: [] })
  }
  const skipped = codevalancheStudioSkippedTests(task.check)
  switch (state) {
    // (j) "Merge?": the task, how many files, and what checked it.
    // n10 U1b.3: with the app's evidence, the count, the first ten files, how many more, how it was
    // checked and what it covers. No reason "it did not merge by itself": after Maintainer's T1 (15 Nov) a
    // passed check merges by itself, so this card never explains a gate (RV5-U2-p1 C1).
    case "ready": {
      // Round 4 (17 Nov 2026): after "Merge again" the app checks the new candidate again and merges
      // it by itself; until then a line says so, not a "Merge?" card that flashes for a few seconds.
      if (task.check?.rerunning === true) return card({ form: "line", tone: "neutral", icon: "wait",
        title: null, lines: [{ key: `${K}rechecking`, values: { title: task.title, target } }], actions: [] })
      const evidence = task.check?.evidence ?? null
      const covers = evidence && typeof evidence.covers === "string" && evidence.covers.trim() ? evidence.covers.trim() : null
      // Made again because the target moved on after the check (RV2, C6).
      const remade = merge.remade === true ? [{ key: `${K}readyRemade`, values: { target } }] : []
      const count = { key: `${K}readyFiles`, values: { count: files.length } }
      if (!evidence) return card({ form: "card", tone: "warning", icon: "merge", title: { key: `${K}readyTitle`, values: { title: task.title, target } },
        lines: [...remade, count, { key: `${K}noEvidence` }], actions: [MERGE, DONT] })
      return card({ form: "card", tone: "warning", icon: "merge", title: { key: `${K}readyTitle`, values: { title: task.title, target } },
        lead: [...remade, count], files: files.slice(0, MERGE_CARD_LISTED_FILES).map(path => ({ path, why: null })),
        lines: [
          ...files.length > MERGE_CARD_LISTED_FILES ? [{ key: `${K}readyMore`, values: { count: files.length - MERGE_CARD_LISTED_FILES } }] : [],
          { key: "studio.coordinator.evidence.verified", keys: { how: codevalancheStudioEvidenceKindKey(evidence.kind) } }, ...skipped ? [skipped] : [],
          ...covers ? [{ key: `${K}readyCovers`, values: { covers } }] : [],
        ], actions: [MERGE, DONT] })
    }
    // (b) Held files: each with its reason, the honest limit of the net, and the three choices.
    // n10 U1b.3 (Maintainer's table row 5, approved 08:10Z): after T1 this is the only "Merge?" left, so with the
    // app's evidence it also says how many files changed, how it was checked and what it covers.
    case "held": {
      const heldCard = (): MergeCardSpec => {
        const held = Array.isArray(merge.held) ? (merge.held as Array<{ path?: unknown; why?: unknown; programs?: unknown }>) : []
        const listed: MergeCardFile[] = held.length
          ? held.filter(item => typeof item.path === "string").map(item => ({ path: item.path as string, why: WHY[String(item.why)] ?? null }))
          : files.map(path => ({ path, why: reason === "hooks" ? WHY.hooks! : null }))
        const hooks = reason === "hooks" || listed.some(file => file.why === WHY.hooks)
        // What starts programs changed only outside the project, or nothing was kept to compare
        // against (RV2 round 3, H3/H4/H7): accepted only as the project's reference ("Merge with
        // them"), never left out; a "nobase" hold may list nothing and still asks.
        const programs = reason === "outside" || reason === "nobase"
        // An older version's hold (no list to choose on) keeps its own sentence and no choice.
        if ((!held.length && reason !== "nobase") || !merge.heldHash) return card({ form: "line", tone: "warning", icon: "held", title: null,
          lines: [{ key: legacyHeldKey(reason), values: { ...at, files: files.join(", ") } }], actions: [] })
        const onlyPrograms = programs || (held.length > 0 && held.every(item => item.programs === true))
        // A list of what starts programs that could not be shown whole is never accepted (RV2 round 4).
        // An older stored list (no `whole`) is not taken as whole either: fail closed.
        if (merge.whole !== true && (programs || held.some(item => item.programs === true))) return card({ form: "card", tone: "warning", icon: "held", title: { key: `${K}heldProgramsTitle`, values: { target } },
          lines: [{ key: `${K}heldUnshown` }], files: listed, actions: [DONT] })
        if (programs) return card({ form: "card", tone: "warning", icon: "held", title: { key: `${K}heldProgramsTitle`, values: { target } },
          lines: [{ key: reason === "outside" ? `${K}heldOutside` : `${K}heldNoBase` }], files: listed,
          actions: [{ taskAction: "merge_with", label: `${K}mergeWith`, primary: true }, DONT] })
        // What starts programs outside the agent's copy may be the owner's own: never left out, only
        // accepted or declined (RV2 round 6, V1). An older stored row (no `shared`) counts as outside.
        const shared = held.some(item => item.programs === true && (item as { shared?: unknown }).shared !== false)
        if (shared) return card({ form: "card", tone: "warning", icon: "held", title: onlyPrograms ? { key: `${K}heldProgramsTitle`, values: { target } } : { key: `${K}heldTitle`, values: { count: listed.length, target } },
          lines: [{ key: `${K}heldHooks` }, ...onlyPrograms ? [] : [{ key: `${K}heldNet` }]], files: listed,
          actions: [{ taskAction: "merge_with", label: `${K}mergeWith`, primary: true }, DONT] })
        return card({ form: "card", tone: "warning", icon: "held", title: onlyPrograms ? { key: `${K}heldProgramsTitle`, values: { target } } : { key: `${K}heldTitle`, values: { count: listed.length, target } },
          lines: [...hooks ? [{ key: `${K}heldHooks` }] : [], ...onlyPrograms ? [] : [{ key: `${K}heldNet` }]], files: listed,
          actions: [{ taskAction: "merge_without", label: `${K}mergeWithout`, primary: true }, { taskAction: "merge_with", label: `${K}mergeWith` }, DONT] })
      }
      const held = heldCard()
      const evidence = task.check?.evidence ?? null
      if (!evidence || held.form !== "card") return held
      const covers = typeof evidence.covers === "string" && evidence.covers.trim() ? evidence.covers.trim() : null
      // 1.1.69.7 live: the count is every file the agent changed (`changed`, merge.rs), never the held list
      // (`files` here), which said "Files changed: 1" for two. An older stored hold without it says no count.
      const changed = typeof merge.changed === "number" && Number.isSafeInteger(merge.changed) && merge.changed >= files.length ? merge.changed : null
      return { ...held, lines: [...held.lines, ...changed !== null ? [{ key: `${K}readyFiles`, values: { count: changed } }] : [],
        { key: "studio.coordinator.evidence.verified", keys: { how: codevalancheStudioEvidenceKindKey(evidence.kind) } }, ...skipped ? [skipped] : [],
        ...covers ? [{ key: `${K}readyCovers`, values: { covers } }] : []] }
    }
    // (c) Waiting: why, which files, and "Try again" / "Cancel the merge"; a conflict asks who resolves it.
    case "conflict":
    case "waiting":
      // Two agents of a team changed the same thing: the other one is named, and one of the two can be kept.
      if (reason === "conflict" && merge.conflictWith?.length) return card({ form: "card", tone: "warning", icon: "merge",
        title: { key: "studio.coordinator.merge.conflictTitleCopy", values: { target: merge.conflictWith.map(other => `“${other.title ?? ""}”`).join(", ") } },
        ...(diffs.length ? { diffs } : {}),
        lines: [files.length ? { key: "studio.coordinator.merge.conflictFiles", values: { files: files.join(", ") } } : { key: "studio.coordinator.merge.conflictPlain" }],
        actions: [{ taskAction: "merge_coordinator", label: "studio.coordinator.merge.coordinator", primary: true }, { taskAction: "merge_this", label: "studio.coordinator.merge.keepThis" },
          { taskAction: "merge_other", label: "studio.coordinator.merge.keepOther" }, { taskAction: "merge_mine", label: "studio.coordinator.merge.mine" }] })
      if (state === "conflict" || reason === "conflict") return card({ form: "card", tone: "warning", icon: "merge", title: { key: named("studio.coordinator.merge.conflictTitle"), values: at },
        ...(diffs.length ? { diffs } : {}),
        lines: [files.length ? { key: "studio.coordinator.merge.conflictFiles", values: { files: files.join(", ") } } : { key: "studio.coordinator.merge.conflictPlain" }],
        actions: [{ taskAction: "merge_coordinator", label: "studio.coordinator.merge.coordinator", primary: true }, { taskAction: "merge_mine", label: "studio.coordinator.merge.mine" }, ...state === "waiting" ? [CANCEL] : []] })
      // (e) No git identity: never invented, the owner sets it.
      return card({ form: "card", tone: reason === "identity" ? "warning" : "neutral", icon: "wait", title: { key: `${K}waitingTitle`, values: { target } },
        lines: [{ key: waitingKey(reason), values: at },
          ...files.length ? [{ key: `${K}files`, values: { files: files.join(", ") } }] : []],
        actions: [RETRY, CANCEL] })
    case "failed": {
      const note = typeof merge.note === "string" ? merge.note : ""
      const link = reason === "git" ? codevalancheStudioSubmoduleNote(note, reason) : null
      const line: MergeCardText = link ? { key: link.key, values: link.values }
        : reason === "git" && note === "files_unknown" ? { key: "studio.coordinator.band.unverifiedPlain" }
        : { key: `${K}failed.${reason && FAILED.has(reason) ? reason : "git"}`, values: { note } }
      return card({ form: "card", tone: "danger", icon: "failed", title: { key: `${K}failedTitle`, values: { target } },
        lines: [line],
        actions: [RETRY, DONT] })
    }
    // (d) "Undo merge" only while it is offered; otherwise the line says why not.
    case "delivered": {
      const undo = (merge.undo ?? {}) as { offered?: boolean; reason?: string }
      const offered = undo.offered !== false
      const why = !offered && undo.reason && UNDO_REASONS.has(undo.reason) ? undo.reason : null
      return card({ form: "line", tone: "merge", icon: "merge", title: null,
        lines: [{ key: named("studio.coordinator.band.merged"), values: at }, ...offered ? [] : [{ key: why ? `${K}undoReason.${why}` : "studio.coordinator.band.mergeUndoUnavailable", values: at }]],
        actions: offered ? [UNDO] : [] })
    }
    // After an undo or "Don't merge" (K5.14): it stays so, until "Merge again".
    case "undone":
      return card({ form: "line", tone: "neutral", icon: "undo", title: null, lines: [{ key: named("studio.coordinator.band.mergeUndone"), values: at }], actions: [AGAIN] })
    case "declined":
      return card({ form: "line", tone: "neutral", icon: "undo", title: null, lines: [{ key: named(`${K}declined`), values: at }], actions: [AGAIN] })
    case "none":
      // Dropped because its check failed: the check says it, and no file changed.
      if (isCodevalancheStudioCheckFailed(task.check)) return null
      return reason === "stale" || reason === "check_changed"
        ? card({ form: "line", tone: "neutral", icon: "wait", title: null, lines: [{ key: `${K}stale` }], actions: [] }) : null
    // An older version's states, still readable.
    case "merged":
      return card({ form: "line", tone: "merge", icon: "merge", title: null, lines: [{ key: named("studio.coordinator.band.merged"), values: at }], actions: [UNDO] })
    case "owner":
      return card({ form: "line", tone: "neutral", icon: "merge", title: null, lines: [{ key: "studio.coordinator.band.mergeYours" }], actions: [] })
    case "resolving":
      return card({ form: "line", tone: "neutral", icon: "merge", title: null, lines: [{ key: "studio.coordinator.band.mergeResolving" }], actions: [] })
    default:
      return null
  }
}

function waitingKey(reason: string | null): string {
  // An older version's waits: unsaved changes (no reason) and a folder off any branch.
  if (!reason) return "studio.coordinator.band.mergeWaiting"
  if (reason === "detached") return "studio.coordinator.band.mergeWaitingDetached"
  return `${K}waiting.${WAITING.has(reason) ? reason : "other"}`
}

function legacyHeldKey(reason: string | null): string {
  if (reason === "committed") return "studio.coordinator.band.mergeHeldCommitted"
  if (reason === "hooks") return "studio.coordinator.band.mergeHeldHooks"
  if (reason === "collision") return "studio.coordinator.band.mergeHeldCollision"
  return "studio.coordinator.band.mergeHeld"
}

/** The owner needs (`views::owner_status`) that DECISIONS shows as a merge card. */
export const CODEVALANCHE_STUDIO_MERGE_OWNER_NEEDS = ["merge_ready", "merge_held", "merge_conflict_choice", "git_identity", "merge_stuck", "merge_failed"] as const
