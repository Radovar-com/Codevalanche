// FIRST, and it must stay first: these cases drive the real workspace path, which
// resolves a tenant through the identity adapter. `node --test` sets no NODE_ENV,
// and an unset NODE_ENV is no longer a fence (PLB-2), so without this the adapter
// refuses with "tenant context is missing outside the request boundary".
import "./_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import { test } from "node:test"
import { readFile, readdir } from "node:fs/promises"
import path from "node:path"

// Single-door census — resurrected from the retired guardian suite (W8 lineage).
//
// The mutation kernel's only door into a user's workspace project files is
// applyCodevalancheWorkspaceMutation -> applyCodevalancheWorkspaceMutationLocked in
// workspaceStore.ts. This suite pins two claims that used to be guardian-pinned:
//
// 1. COMPLETENESS: no module outside the reviewed set below both writes files
//    and derives paths from a workspace root. A new module joining the census
//    means either (a) route it through the door, or (b) consciously classify it
//    here with a one-line justification. Fail-closed on unknowns; stale entries
//    are tolerated so refactors that DELETE writers never flap this test.
// 2. UNFORGEABLE LABELS (F-W8-3b): the mutation executor hardcodes its source
//    label; callers cannot supply one. A label override upstream is a bypass
//    with the gate fully intact.
//
// Residual (accepted, documented — same as the original guardian pin): the
// census is regex-based over source text, not type-graph-based.
//
// Residual, KNOWN AND UNCLOSED (2026-08-07): CONTAINED_RESOLVER below matches a
// resolver NAME anywhere in the file, including an unused import. The re-check
// pin further down was written the same way, and its delete-the-line drill
// proved that shape is decorative: removing the CALL from a writer left the
// suite green because the leftover import line still matched. The re-check pin
// was fixed to require a call outside the import block (see callsRecheckDoor);
// CONTAINED_RESOLVER was NOT changed in the same pass, because tightening it
// re-classifies writers and that belongs with its own measurement. So: a writer
// that imports a contained resolver and never calls it still reads as contained
// here. Closing this means giving CONTAINED_RESOLVER the callsRecheckDoor
// treatment and re-measuring the containment floor.

const REPO_ROOT = path.resolve(import.meta.dirname, "..")
const WRITE_API = /\b(?:writeFile|writeFileSync|writeFileAtomic|writeJsonFileAtomic|createWriteStream|appendFile|appendFileSync)\(/
const WORKSPACE_ROOT = /\brootDir\b|resolveWorkspaceFilePath/

const REVIEWED_WRITERS = new Set<string>([
  // #200: keeps a model-generated image once, named by its sha256, under the
  // app's data folder (CODEVALANCHE_DESKTOP_USER_DATA_DIR/generated-images);
  // the workspace root only bounds the project-file chips it reads, never a write.
  "lib/codevalanche/workspace/workspaceProducedAttachments.ts",
  // UPF S4: the workspace token budget appends its spend tally under the app's
  // private agent event-log root (<eventLogRoot>/workspace-token-spend/<key>.jsonl);
  // the workspace only names the key, it never receives a write.
  "lib/agent/codevalancheWorkspaceTokenBudget.ts",
  // App-state annotation appends fixed rules only to the physical Git common
  // directory's info/exclude; it never writes project content.
  "lib/codevalanche/workspace/git/codevalancheAppStateGitExclude.ts",
  // Reserved managed checkout compensation verifies directory identity and the
  // reciprocal common-dir/worktrees receipt before deleting only its own add.
  // Execution checkout binding writes only conversation-execution JSON through
  // the contained metadata resolver, then delegates checkout creation to Git.
  // Guest -> account migration writes the moved app-managed .creator manifest,
  // tenant UI state and migration journal. rootDir is preserved as metadata,
  // never a project-file write target; external project sentinels are exercised
  // in codevalanche-accounts-guest-adoption.test.mts.
  "lib/codevalanche/accounts/guestAdoption.ts",
  // Project creation route persists only the add-project picker directory in
  // desktop settings; it never writes through the adopted project root.
  "app/api/codevalanche/workspaces/route.ts",
  // Desktop agent runtime: writes into the per-run sandbox; product changes land
  // only through the sandbox -> diff -> apply door.
  "app/api/codevalanche-desktop/agent/_runtimeSandboxDiff.ts",
  // Durable run-event log (append-only run telemetry, never project files).
  "lib/agent/codevalancheAgentDurableEventLogInitialization.ts",
  // Derived journal index: one fixed cache name under the same telemetry root;
  // workspace paths inside indexed events are data, never write destinations.
  "lib/agent/codevalancheAgentDurableEventLogCheckpoint.ts",
  // The same derived index, sealed (#93): fixed `events.index-segments/seg-<n>.json`
  // names under that telemetry root, through prepareContainedWriteUnderRootSync.
  "lib/agent/codevalancheAgentDurableEventLogSealedIndex.ts",
  // B3 (owner, 11 Oct 2026): the retired-runs record, one fixed file name under
  // the same telemetry root; never a project file.
  "lib/agent/codevalancheAgentDurableEventLogRetiredRuns.ts",
  "lib/agent/codevalancheAgentDurableEventLogTransaction.ts",
  // A (owner, 12 Oct 2026): the archive compaction's swap record, ledger, backup
  // label and pacing state -- fixed names under the same telemetry root.
  "lib/agent/codevalancheAgentDurableEventLogCompactionRecovery.ts",
  // Run lease files (infra coordination, not project content).
  "lib/agent/codevalancheAgentRunLease.ts",
  // Generation kernel: repair materialization writes into a candidate/staging
  // root and refuses protected paths; deep-read 2026-07-20.
  "lib/codevalanche/workspace/generationKernelCore/buildRepairMaterialization.ts",
  // Generation kernel: candidate files go to the run-artifact namespace; real
  // mutations route through applyCodevalancheWorkspaceMutation; deep-read 2026-07-20.
  "lib/codevalanche/workspace/generationKernelCore/candidateWriter.ts",
  // Studio loop internal state (one-time technical approvals, liveness, lifecycle).
  "lib/codevalanche/workspace/studioAgentLoopApprovalStorePersistence.ts",
  "lib/codevalanche/workspace/workspaceAgentLoopDriverLiveness.ts",
  // Chat attachment assets live under internal .creator metadata; deep-read
  // 2026-07-20 (writes via resolveCodevalancheWorkspaceInternalMetadataPath only).
  // Split attachment core retains the same internal .creator asset namespace
  // and resolves it again after mkdir immediately before write.
  "lib/codevalanche/workspace/workspaceChatAttachmentsCore.ts",
  // Checkpoint organ storage (bundles + git snapshots), not live project files.
  "lib/codevalanche/workspace/workspaceCheckpointBundle.ts",
  "lib/codevalanche/workspace/workspaceCheckpointGitSnapshot.ts",
  // Checkpoint restore intent ledger: writes one JSON record under the internal
  // .creator metadata root so an interrupted restore is resumable. It never
  // writes product content — the restore's product writes go through the door in
  // workspaceCheckpointRestoreApply.ts. Classified 2026-08-07.
  "lib/codevalanche/workspace/workspaceCheckpointRestoreIntent.ts",
  // Preview runtime/evidence artifacts.
  "lib/codevalanche/workspace/workspacePreview.ts",
  // Preview readiness marker: a short-lived probe file under public/ or
  // src/assets/, never product content. It joined this census when it stopped
  // deriving its path with bare path.join; it now resolves through
  // resolveWorkspaceFilePath and re-checks containment before the write.
  "lib/codevalanche/workspace/workspacePreviewReadinessMarker.ts",
  "lib/codevalanche/workspace/workspacePreviewBrowserEvidence.ts",
  "lib/codevalanche/workspace/workspacePreviewRuntimeSupport.ts",
  // Registry maintenance writes ONE app-managed marker
  // (`.creator/registry-missing.json`) per workspace id, through
  // prepareContainedCodevalancheMetadataWritePath. The project `rootDir` it
  // handles is only ever lstat'd for existence and compared for equality — it
  // is never a write target.
  "lib/codevalanche/workspace/workspaceRegistryMaintenance.ts",
  // External agent world: sandbox + MCP bridge state; product changes enter
  // only via diff/apply.
  "lib/desktop/codevalancheDesktopExternalAgentMcpBridge.ts",
  "lib/desktop/codevalancheDesktopExternalAgentSandbox.ts",
  // The per-run isolated CODEX_HOME for a local Codex turn: one config.toml in
  // a freshly mkdtemp'd directory, removed when the run ends.
  "lib/desktop/local-models/codexCliLocalEngineHome.ts",
  // The same answer for Claude: a per-run isolated CLAUDE_CONFIG_DIR holding one
  // .claude.json, in a freshly mkdtemp'd directory, removed when the run ends.
  "lib/desktop/local-models/claudeCliLocalEngineHome.ts",
  // Native attachment transport materializes verified bytes only under
  // workspace-local .creator state; it never mutates product files.
  "lib/desktop/chat/codevalancheDesktopNativeAttachments.ts",
  // Observability audit sinks.
  "lib/observability/auditSinks.ts",
  // THE DOOR: applyCodevalancheWorkspaceMutation(Locked) — the only sanctioned
  // project-file writer; everything above must justify NOT being this.
  //
  // Lot 7A.3 delimited workspaceStore.ts into four layers behind a facade, and
  // that made two of its writes visible to this census for the first time: the
  // registry's scaffolding/duplicate writes and the manifest layer's own write
  // used to sit in the same FILE as the door, so the file-granular re-check
  // claim passed on the door's behalf. Neither write changed; both are
  // classified below, under RECHECK_EXEMPT, on their own mechanism.
  "lib/codevalanche/workspace/workspaceStoreEditor.ts",
  // Creation and duplication scaffold into a directory this call just minted
  // under a fresh cws_<uuid>; it writes no project file after that.
  "lib/codevalanche/workspace/workspaceStoreRegistry.ts",
  // The one writer of a manifest file, into the resolved metadata storage root.
  "lib/codevalanche/workspace/workspaceStoreManifest.ts",
  // The door's own transaction machinery (journal is part of the write path).
  "lib/codevalanche/workspace/workspaceMutationJournal.ts",
  // Atomic-write callers that persist internal workspace state, not project
  // files: kernel diagnostics (deep-read 2026-07-20), checks reports,
  // sidecar metadata, run arbiter, spec page, stabilization,
  // studio preferences.
  "lib/codevalanche/workspace/generationKernelEngine.ts",

  "lib/codevalanche/workspace/workspaceChecks.ts",
  "lib/codevalanche/workspace/workspaceExternalMetadataSidecar.ts",
  "lib/codevalanche/workspace/workspaceOrchestrationGlobalRunArbiter.ts",
  "lib/codevalanche/workspace/workspaceStabilization.ts",
  "lib/codevalanche/workspace/workspaceStudioPreferences.ts",
])

// ---------------------------------------------------------------------------
// CONTAINMENT — the second claim, and the one REVIEWED_WRITERS never made
// ---------------------------------------------------------------------------
//
// REVIEWED_WRITERS above proves CLASSIFICATION: a human looked at each module
// once and wrote down why it is not the door. It does not prove CONTAINMENT:
// that the module still derives its write path through a resolver which
// resolves REAL paths and refuses an escape. Those are different claims and the
// list cannot tell them apart — a reviewed writer that quietly goes back to
// bare `path.join` stays on the list, so this file stayed GREEN.
//
// The history is written into the census itself. The preview readiness marker's
// entry records that it "joined this census when it stopped deriving its path
// with bare path.join". The classification survived that regression unchanged;
// only the comment moved. The retired spec page-state writer also once appeared
// here as safe while it was writing OUTSIDE the workspace root through a junction.
//
// The test below asks the mechanical question instead: does this module NAME a
// contained resolver? Every writer that does not must state the MECHANISM that
// makes it safe — and a date is not a mechanism.
//
// STATED LIMITATION, same as the rest of this file: this is source text, so it
// is a drift detector, not a security boundary. An author who spells things
// differently defeats it. The enforcement is behavioural — the junction and
// check-then-use pins in tests/codevalanche-workspace-realpath-containment.test.mts
// and the adversarial matrix in
// tests/codevalanche-workspace-containment-matrix.test.mts. What this buys is that a
// reviewed writer LOSING its containment shows up in review instead of shipping
// behind a classification that is no longer true.

// `prepareContainedCodevalancheMetadataWritePath` (and its sync twin) belong to
// this family and were missing from it: they call
// `ensureCodevalancheWorkspaceInternalMetadataDirectory`, resolve through
// `resolveCodevalancheWorkspaceInternalMetadataPath`, and hand the result to
// `prepareContainedWriteUnderRoot`, which re-checks under
// `assertPhysicalWorkspaceDirectory` AFTER the mkdir and immediately before the
// write. Their absence made a correctly contained module read as uncontained.
// Verified by the case below, so this is a name in a list, not a claim on trust.
const CONTAINED_RESOLVER =
  /\b(?:resolveWorkspaceFilePath|prepareContainedWorkspaceWritePath|prepareContainedCodevalancheMetadataWritePath|prepareContainedCodevalancheMetadataWritePathSync|resolveCodevalancheWorkspaceInternalMetadataPath|ensureCodevalancheWorkspaceInternalMetadataDirectory|ensureCodevalancheWorkspaceInternalMetadataDirectorySync|assertPhysicalWorkspaceDirectory|resolveCodevalancheDesktopExternalAgentSandboxRoot)\b/

/**
 * Reviewed writers that name no contained resolver, each with the mechanism
 * that makes that acceptable. Exactly two kinds are allowed, mirroring the
 * mutation-surface census in codevalanche-workspace-realpath-containment.test.mts:
 *
 *   DELEGATED — the path arrives already resolved by a contained resolver in
 *   another module. The named function is the one to re-check if this drifts.
 *
 *   NOT-A-WORKSPACE-ROOT — the root is Codevalanche's own app-data/telemetry/temp
 *   storage, deliberately outside any user workspace, so workspace containment
 *   is not the applicable boundary.
 */
const CONTAINMENT_MECHANISM = new Map<string, string>([
  [
    "app/api/codevalanche/workspaces/route.ts",
    "not-a-workspace-root: the settings writer writeCodevalancheDesktopSettingsText "
      + "(lib/desktop/settings/codevalancheDesktopSettingsFileWriter.ts) is injected only into recordCodevalancheDesktopAddProjectDirectory, "
      + "which derives the desktop settings file from userData and receives the project root only to remember its parent; "
      + "the writer stages its temp in the owner-only .tmp-private beside settings.json (or beside the file when that "
      + "folder is missing), so no byte is written under the project root",
  ],
  [
    "lib/agent/codevalancheAgentDurableEventLogInitialization.ts",
    "not-a-workspace-root: operator-configured telemetry root "
      + "(CODEVALANCHE_AGENT_EVENT_LOG_ROOT via resolveCodevalancheDesktopAgentEventLogRoot)",
  ],
  [
    "lib/agent/codevalancheWorkspaceTokenBudget.ts",
    "not-a-workspace-root: the spend tally lives under the same telemetry root "
      + "(<eventLogRoot>/workspace-token-spend, injected by app/api/codevalanche-desktop/agent/_runtime.ts); "
      + "the workspace only names the tally key",
  ],
  [
    "lib/agent/codevalancheAgentDurableEventLogTransaction.ts",
    "not-a-workspace-root: same telemetry root as the initialization module",
  ],
  [
    "lib/agent/codevalancheAgentDurableEventLogCheckpoint.ts",
    "not-a-workspace-root: fixed derived-cache filename under the operator-configured journal root; "
      + "prepareContainedWriteUnderRootSync checks temp and destination; event workspace paths never select a write target",
  ],
  [
    "lib/agent/codevalancheAgentDurableEventLogSealedIndex.ts",
    "not-a-workspace-root: fixed `events.index-segments/seg-<8-digit ordinal>.json` names under the same journal root "
      + "(#93); prepareContainedWriteUnderRootSync checks temp and destination against that root; the ordinal is a "
      + "number and event workspace paths never select a write target",
  ],
  [
    "lib/agent/codevalancheAgentDurableEventLogRetiredRuns.ts",
    "not-a-workspace-root: one fixed retired-runs file name under the same journal root (B3, 11 Oct 2026), "
      + "written temp-then-rename beside itself; run ids are data inside the record, never a write target",
  ],
  [
    "lib/agent/codevalancheAgentDurableEventLogCompactionRecovery.ts",
    "not-a-workspace-root: the archive compaction's files (swap record, ledger, backup folder, archive, rewritten "
      + "journal) are fixed names under the same journal root (A, 12 Oct 2026); containedUnderJournalRoot runs "
      + "prepareContainedWriteUnderRootSync on each temp and destination right before the write; run ids and "
      + "workspace paths inside events are data, never a write target",
  ],
  [
    "lib/codevalanche/workspace/studioAgentLoopApprovalStorePersistence.ts",
    "not-a-workspace-root: one-time approval store under the desktop user-data dir "
      + "(resolveCodevalancheStudioApprovalStoreRoot)",
  ],
  [
    "lib/codevalanche/workspace/workspaceOrchestrationGlobalRunArbiter.ts",
    "not-a-workspace-root: cross-workspace global run root "
      + "(resolveCodevalancheWorkspaceOrchestrationGlobalRunRoot)",
  ],
  [
    "lib/codevalanche/workspace/workspaceAgentLoopDriverLiveness.ts",
    "delegated: roots arrive from assertCodevalancheWorkspaceAgentLoopDriverRoot -> "
      + "resolveCodevalancheWorkspaceAgentLoopDriverRoot -> resolveCodevalancheWorkspaceInternalMetadataPath",
  ],
  [
    "lib/codevalanche/workspace/workspaceChecks.ts",
    "delegated: getCodevalancheWorkspaceChecksPath (workspaceChecksReport.ts) -> "
      + "resolveCodevalancheWorkspaceInternalMetadataPath",
  ],
  [
    "lib/desktop/local-models/claudeCliLocalEngineHome.ts",
    "not-a-workspace-root: the same shape as its Codex sibling below. The home is `mkdtemp` under "
      + "`os.tmpdir()` (or an absolute directory the caller names; the only caller, "
      + "claudeCliExternalAgentProvider.ts, passes none), and the single write is `.claude.json` joined "
      + "to the directory mkdtemp just created. The optional parameter is called `rootDir`, which is the "
      + "whole reason the census sees it — no workspace root reaches this module, and the directory is "
      + "removed on dispose",
  ],
  [
    "lib/desktop/local-models/codexCliLocalEngineHome.ts",
    "not-a-workspace-root: the home is `mkdtemp` under `os.tmpdir()` (or an absolute Codevalanche "
      + "user-data dir the caller names; the only caller passes none), and the single write is "
      + "`config.toml` joined to the directory mkdtemp just created. The parameter is called "
      + "`rootDir`, which is the whole reason the census sees it — no workspace root reaches this "
      + "module, and the directory is removed on dispose",
  ],
  [
    "lib/desktop/codevalancheDesktopExternalAgentMcpBridge.ts",
    "delegated: resolveCodevalancheDesktopExternalAgentMcpBridgeDir builds a sibling of the resolved "
      + "sandbox root from path.basename plus a sha256 hex suffix, so no caller string reaches a "
      + "path segment; both file names are module constants",
  ],
  [
    "lib/observability/auditSinks.ts",
    "not-a-workspace-root: the audit chain root is Codevalanche's own observability storage, never a "
      + "user workspace; the only caller-derived segment is the tenant id and it passes "
      + "assertSingleSafePathSegment (single segment, no separators, no dot segments, no drive "
      + "letters, no control characters) before it reaches path.join, and the append re-checks "
      + "physically through prepareContainedWriteUnderRoot",
  ],
])

/**
 * Reviewed writers that are NOT contained and have no mechanism that makes that
 * safe. These are recorded rather than hidden: the set is pinned EXACTLY, so a
 * new uncontained writer cannot join quietly, and closing one means deleting
 * its line here. Each entry names the patch that closes it.
 */
const KNOWN_CONTAINMENT_GAPS = new Map<string, string>([
  // R4.4 (2026-08-07) closed all recorded containment gaps: the audit sink's
  // tenant segment passes assertSingleSafePathSegment, and the engine-pack
  // store refuses a packId that is not a single safe path segment. The closed
  // entries were deleted per the exemptions-cannot-rot law; the audit sink and
  // engine-pack store carry CONTAINMENT_MECHANISM entries above because their
  // roots are deliberately not workspace roots.
])

// ---------------------------------------------------------------------------
// RE-CHECK — the third claim, and the one CONTAINED_RESOLVER never made
// ---------------------------------------------------------------------------
//
// CONTAINED_RESOLVER above proves a writer RESOLVES its path through something
// that refuses an escape. It does not prove the writer resolves it AT THE MOMENT
// IT WRITES. Those are different claims and, again, the pin above cannot tell
// them apart: it matches a module that resolves once at the top of a function
// and writes three awaits later exactly as happily as one that re-checks on the
// last line before the write.
//
// The difference is the check-then-use window, and on Windows it is not
// theoretical. tests/codevalanche-workspace-containment-matrix.test.mts contains a
// control that MEASURES it: resolve a path under a real directory, swap that
// directory for a junction, write the path resolved earlier, and the bytes land
// outside the root. Every writer below that resolves-but-does-not-re-check has
// that control's exact shape.
//
// So this section asks the sharper mechanical question: does this module name a
// RE-CHECK DOOR — a helper that re-derives containment immediately before the
// write and refuses if anything moved? Writers that cannot express one must
// either state why (RECHECK_EXEMPT) or be recorded as still-open, exactly
// pinned (KNOWN_RECHECK_GAPS), never silently pass.
//
// Same stated limitation as everything else in this file: source text, so a
// drift detector rather than a boundary. The behavioural enforcement is the
// junction-swap race in the containment matrix.

const RECHECK_DOOR_NAMES = [
  "prepareContainedWorkspaceWritePath",
  "prepareContainedWriteUnderRoot",
  "prepareContainedWriteUnderRootSync",
  "prepareContainedCodevalancheMetadataWritePath",
  "prepareContainedCodevalancheMetadataWritePathSync",
  "prepareContainedCodevalancheWorkspaceChecksWritePath",
] as const

/**
 * Matches a CALL to a re-check door, not a mention of one.
 *
 * The first version of this pin tested the raw file text for the door names.
 * The delete-the-line drill that was supposed to prove it caught a regression
 * instead proved the opposite: deleting the CALL from
 * workspaceStudioPreferences.ts left the suite GREEN, because the now-unused
 * `import { prepareContainedCodevalancheMetadataWritePath }` line still matched. A
 * writer could import a door, never call it, and be recorded as re-checking.
 *
 * So: strip import statements first, then require the trailing `(`. Both halves
 * are needed — the paren alone still matches an `import {` spanning lines, and
 * stripping alone still matches a bare identifier in a comment or a type.
 */
function callsRecheckDoor(content: string) {
  const withoutImports = content.replace(/^import\s[\s\S]*?from\s*["'][^"']+["']\s*;?\s*$/gm, "")
  return RECHECK_DOOR_NAMES.some((door) => new RegExp(`\\b${door}\\s*\\(`).test(withoutImports))
}

/**
 * Writers that do not name a re-check door and do not need one, each with the
 * reason. Exactly two kinds are allowed:
 *
 *   NO-WINDOW — the module resolves and writes with no await, no lock and no
 *   caller callback in between, so there is no window to close. The reason must
 *   say what makes the gap empty, not merely assert that it is.
 *
 *   RE-CHECKS-IN-PLACE — the module already re-derives its path immediately
 *   before the write using its own resolver rather than a shared door. The
 *   reason must name the lines, because this is the shape most likely to rot
 *   back into resolve-once when the function is next refactored.
 */
const RECHECK_EXEMPT = new Map<string, string>([
  [
    "lib/agent/codevalancheWorkspaceTokenBudget.ts",
    "not-a-workspace-root: its only writes are the spend tally <key>.jsonl (append, and an atomic compacting "
      + "rewrite via a sibling temp + rename) under the app-private telemetry root injected by the agent runtime; "
      + "no workspace-derived path is ever resolved for a write",
  ],
  [
    "lib/codevalanche/workspace/workspaceProducedAttachments.ts",
    "not-a-workspace-root: its only write is the generated-image store (#200) under the desktop user-data dir, "
      + "a sha256-named file created with exclusive-create wx then renamed; resolveWorkspaceFilePath is named only "
      + "in the module comment about the produced-asset route's READS, never resolved here for a write",
  ],
  [
    "lib/codevalanche/workspace/git/codevalancheAppStateGitExclude.ts",
    "re-checks-in-place: checks physical Git common/info directories and the fixed exclude file again after mkdir/read, immediately before append; no project content path is written",
  ],
  [
    "app/api/codevalanche/workspaces/route.ts",
    "no-window outside workspace containment: the injected writer targets the settings authority selected by the "
      + "desktop settings resolver, while rootDir is used only to compute the remembered parent directory",
  ],
  [
    "lib/codevalanche/workspace/workspaceChatAttachmentsCore.ts",
    "re-checks-in-place: writeAttachmentAsset resolves the internal metadata path, creates its parent, then resolves "
      + "the same closed relative asset path again immediately before fs.writeFile",
  ],
  [
    "lib/desktop/local-models/claudeCliLocalEngineHome.ts",
    "no-window outside workspace containment: identical to its Codex sibling below - the parent is not a "
      + "path this module was handed but one `mkdtemp` just created exclusively under os.tmpdir(), with a "
      + "name no other process has seen, and the single write is the constant `.claude.json` joined to it. "
      + "There is nothing to re-derive - the directory did not exist before this call and is removed on "
      + "dispose",
  ],
  [
    "lib/desktop/local-models/codexCliLocalEngineHome.ts",
    "no-window outside workspace containment: the parent is not a path this module was handed but one "
      + "`mkdtemp` just created exclusively under os.tmpdir(), with a name no other process has seen, and the "
      + "single write is the constant `config.toml` joined to it. There is nothing to re-derive — the "
      + "directory did not exist before this call and is removed on dispose",
  ],
  [
    "lib/codevalanche/workspace/workspaceStoreRegistry.ts",
    "no-window: both writers target a directory this same call just created under a freshly minted "
      + "cws_<randomUUID> below the tenant root — creation scaffolds template files ONLY when no external "
      + "rootDir was requested, and duplication always copies into its own new UUID directory. Every "
      + "relative path is closed by resolveWorkspaceFilePath, and creation additionally runs each one "
      + "through assertCodevalancheWorkspaceBootstrapWritablePath. There is no earlier plan step to "
      + "re-derive: the destination did not exist before this call and its name has not been observed",
  ],
  [
    "lib/codevalanche/workspace/workspaceStoreManifest.ts",
    "internal metadata, constant file name: every write is the manifest itself, at "
      + "getWorkspaceManifestPath(resolveCodevalancheWorkspaceMetadataStorageRoot(rootDir, { tenantId })). "
      + "No payload-supplied segment reaches the path, and the metadata storage root is the resolver that "
      + "owns containment for the sidecar; re-deriving the same two constants would restate the resolver "
      + "rather than re-check anything",
  ],
])

/**
 * Writers that still resolve once and write later. Recorded rather than hidden,
 * and pinned EXACTLY so a new one cannot join quietly. Each entry names the
 * patch that closes it.
 *
 * R4.4 (2026-08-07) applied the pinned patches and deleted all 28 entries
 * this map was born with; every reviewed writer now CALLS a re-check door
 * immediately before its write (the last one, the agent runtime, closed at
 * integration once its owning lane landed). The map stays because its shape
 * is the ratchet: a new resolve-once writer must add itself HERE, visibly.
 */
const KNOWN_RECHECK_GAPS = new Map<string, string>([])

async function collectCensus(): Promise<string[]> {
  const censused: string[] = []
  for (const scanRoot of ["lib", "app"]) {
    const entries = await readdir(path.join(REPO_ROOT, scanRoot), { recursive: true, withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".ts") || entry.name.endsWith(".d.ts")) continue
      const absolute = path.join(entry.parentPath, entry.name)
      const content = await readFile(absolute, "utf8")
      if (WRITE_API.test(content) && WORKSPACE_ROOT.test(content)) {
        censused.push(path.relative(REPO_ROOT, absolute).replace(/\\/g, "/"))
      }
    }
  }
  return censused.sort()
}

test("single-door census: no unreviewed module writes files derived from a workspace root", async () => {
  const censused = await collectCensus()
  const unknown = censused.filter((file) => !REVIEWED_WRITERS.has(file))
  assert.deepEqual(
    unknown,
    [],
    "New workspace-adjacent file writers detected. Route them through " +
      "applyCodevalancheWorkspaceMutation (workspaceStore.ts) or consciously add them to " +
      "REVIEWED_WRITERS with a one-line classification:\n" +
      unknown.map((file) => `  - ${file}`).join("\n"),
  )
})

async function readReviewedWriterSources() {
  const sources = new Map<string, string>()
  const deleted: string[] = []
  for (const writer of REVIEWED_WRITERS) {
    try {
      sources.set(writer, await readFile(path.join(REPO_ROOT, writer), "utf8"))
    } catch {
      // Stale entries are tolerated on purpose (see the header): a refactor that
      // DELETES a writer must not flap this suite. They are excluded from the
      // containment claim rather than counted as contained, and the floor below
      // is what stops attrition from emptying this test out.
      deleted.push(writer)
    }
  }
  return { sources, deleted }
}

test("single-door census pins CONTAINMENT, not only classification", async () => {
  const { sources, deleted } = await readReviewedWriterSources()

  const uncontained: string[] = []
  let contained = 0
  for (const [writer, content] of sources) {
    if (CONTAINED_RESOLVER.test(content)) {
      contained += 1
      continue
    }
    if (CONTAINMENT_MECHANISM.has(writer) || KNOWN_CONTAINMENT_GAPS.has(writer)) continue
    uncontained.push(writer)
  }

  // Anti-vacuity. If the resolver regex stops matching, or REVIEWED_WRITERS is
  // emptied, every writer silently becomes "not uncontained" and this test would
  // pass while proving nothing. The floor is measured, not guessed: 30 of the 40
  // reviewed writers named a contained resolver when this pin was written.
  // L9b (Nov 2026): 18 reviewed writers left with the Node API routes; re-measured at 18.
  // Retiring Node checkout creation and its launch context removed two resolver users.
  // Pin both the 13 remaining matches and all 25 readable writers, including exemptions.
  assert.ok(
    contained >= 13 && sources.size >= 25,
    `containment discovery collapsed (${contained} contained, ${sources.size} readable, `
      + `${deleted.length} deleted); this test would pass vacuously`,
  )

  assert.deepEqual(
    uncontained.sort(),
    [],
    "A REVIEWED writer stopped resolving its write path through a contained resolver. Being on "
      + "REVIEWED_WRITERS records that someone classified this module once; it does NOT mean the "
      + "module is still contained. Route the write through resolveWorkspaceFilePath (and re-check "
      + "with prepareContainedWorkspaceWritePath immediately before the write), or state the "
      + "MECHANISM in CONTAINMENT_MECHANISM — a date is not a mechanism. Uncontained:\n"
      + uncontained.map((file) => `  - ${file}`).join("\n"),
  )
})

test("single-door census: containment exemptions cannot rot", async () => {
  const { sources } = await readReviewedWriterSources()

  // An exemption that is no longer needed must be DELETED, not left to blanket a
  // future regression. If a module named here later acquires a real resolver,
  // this goes RED and the fix is to remove one line.
  const stale = [...CONTAINMENT_MECHANISM.keys()].filter((writer) => {
    const content = sources.get(writer)
    return content !== undefined && CONTAINED_RESOLVER.test(content)
  })
  assert.deepEqual(
    stale.sort(),
    [],
    "These writers now name a contained resolver, so their CONTAINMENT_MECHANISM exemption is "
      + "stale and must be deleted — a stale exemption silently covers the NEXT regression:\n"
      + stale.map((file) => `  - ${file}`).join("\n"),
  )

  // Every exemption and every gap must be a reviewed writer, and must justify
  // itself in prose rather than with a review date.
  for (const [writer, mechanism] of [...CONTAINMENT_MECHANISM, ...KNOWN_CONTAINMENT_GAPS]) {
    assert.ok(
      REVIEWED_WRITERS.has(writer),
      `${writer} is exempted from containment but is not a reviewed writer`,
    )
    assert.ok(
      mechanism.trim().length >= 40 && !/^\s*\d{4}-\d{2}-\d{2}\s*$/.test(mechanism),
      `${writer} must state the mechanism that makes it safe — a date is not a mechanism`,
    )
  }
})

test("single-door census: the set of accepted containment gaps is pinned exactly", async () => {
  // Recorded rather than hidden. A NEW uncontained reviewed writer cannot be
  // waved through by adding it here without this assertion changing, and closing
  // a gap means deleting its entry.
  assert.deepEqual(
    [...KNOWN_CONTAINMENT_GAPS.keys()].sort(),
    [],
    "The accepted-containment-gap set changed. Growing it needs a conscious decision; shrinking it "
      + "is the goal and means deleting the closed entry here.",
  )
  for (const [writer, note] of KNOWN_CONTAINMENT_GAPS) {
    assert.ok(
      note.startsWith("GAP: ") && /Patch:/.test(note),
      `${writer} is an accepted gap, so it must name the patch that closes it`,
    )
  }
})

test("single-door census pins RE-CHECK, not only containment", async () => {
  const { sources, deleted } = await readReviewedWriterSources()

  const skipsRecheck: string[] = []
  let rechecking = 0
  for (const [writer, content] of sources) {
    if (callsRecheckDoor(content)) {
      rechecking += 1
      continue
    }
    if (RECHECK_EXEMPT.has(writer) || KNOWN_RECHECK_GAPS.has(writer)) continue
    skipsRecheck.push(writer)
  }

  // Anti-vacuity, measured not guessed: 11 of the 41 reviewed writers CALLED a
  // re-check door when this pin was written — 3 before this lane (the mutation
  // door, the spec-page sidecar, the readiness marker) and 8 added by it.
  // R4.4 (2026-08-07) closed 27 of the 28 recorded gaps and raised the
  // measured count to 38, so the floor rises with it. If callsRecheckDoor
  // stops matching, or REVIEWED_WRITERS is emptied, every writer silently
  // becomes "not skipping" and this test proves nothing.
  // L9b (Nov 2026): 18 reviewed writers left with the Node API routes; re-measured at 22.
  assert.ok(
    rechecking >= 18,
    `re-check discovery collapsed (${rechecking} re-checking, ${sources.size} readable, `
      + `${deleted.length} deleted); this test would pass vacuously`,
  )

  assert.deepEqual(
    skipsRecheck.sort(),
    [],
    "A reviewed writer RESOLVES its write path through a contained resolver but never re-derives "
      + "it immediately before the write. Resolving is not writing: the gap between them is the "
      + "check-then-use window, and on Windows a junction swapped into that gap redirects the write "
      + "outside the root. That escape is MEASURED, not hypothesised — see the unchecked control in "
      + "tests/codevalanche-workspace-containment-matrix.test.mts. Route the write through a re-check "
      + "door (prepareContainedWriteUnderRoot / prepareContainedWorkspaceWritePath / "
      + "prepareContainedCodevalancheMetadataWritePath), or justify it in RECHECK_EXEMPT. A writer that "
      + "cannot express a re-check must REFUSE rather than write unchecked. Skipping the re-check:\n"
      + skipsRecheck.map((file) => `  - ${file}`).join("\n"),
  )
})

test("single-door census: re-check exemptions cannot rot", async () => {
  const { sources } = await readReviewedWriterSources()

  // An exemption that is no longer needed must be DELETED, not left to blanket a
  // future regression — same law as the containment exemptions above.
  const stale = [...RECHECK_EXEMPT.keys()].filter((writer) => {
    const content = sources.get(writer)
    return content !== undefined && callsRecheckDoor(content)
  })
  assert.deepEqual(
    stale.sort(),
    [],
    "These writers now name a re-check door, so their RECHECK_EXEMPT entry is stale and must be "
      + "deleted — a stale exemption silently covers the NEXT regression:\n"
      + stale.map((file) => `  - ${file}`).join("\n"),
  )

  // A gap that has been closed must also be deleted, or the gap list becomes a
  // permanent blanket over a writer that no longer needs one.
  const closed = [...KNOWN_RECHECK_GAPS.keys()].filter((writer) => {
    const content = sources.get(writer)
    return content !== undefined && callsRecheckDoor(content)
  })
  assert.deepEqual(
    closed.sort(),
    [],
    "These writers now name a re-check door, so their KNOWN_RECHECK_GAPS entry is closed and must "
      + "be deleted:\n" + closed.map((file) => `  - ${file}`).join("\n"),
  )

  for (const [writer, reason] of [...RECHECK_EXEMPT, ...KNOWN_RECHECK_GAPS]) {
    assert.ok(
      REVIEWED_WRITERS.has(writer),
      `${writer} is exempted from the re-check claim but is not a reviewed writer`,
    )
    assert.ok(
      reason.trim().length >= 40 && !/^\s*\d{4}-\d{2}-\d{2}\s*$/.test(reason),
      `${writer} must state why it needs no re-check — a date is not a mechanism`,
    )
  }
  for (const [writer, note] of KNOWN_RECHECK_GAPS) {
    assert.ok(
      note.startsWith("GAP: ") && /Patch:/.test(note),
      `${writer} is an accepted re-check gap, so it must name the patch that closes it`,
    )
  }
})

test("single-door census: the set of accepted RE-CHECK gaps is pinned exactly", async () => {
  // The measured remainder of board node P2.2.2. Growing this set needs a
  // conscious decision; shrinking it is the goal and means deleting the closed
  // entry. Pinning it exactly is what stops a NEW resolve-once writer from being
  // waved through by appending a line.
  assert.deepEqual(
    [...KNOWN_RECHECK_GAPS.keys()].sort(),
    [],
    "The accepted re-check-gap set changed. Shrinking it is the goal (delete the closed entry); "
      + "growing it means a new writer resolves once and writes later, which needs a decision.",
  )
})

test("single-door: the re-check doors exist and re-derive containment themselves", async () => {
  // The census greps for door NAMES, so a door that stopped doing the work would
  // leave every caller green. Pin the doors' own bodies.
  const fileTree = await readFile(
    path.join(REPO_ROOT, "lib/codevalanche/workspace/workspaceStoreFileTree.ts"),
    "utf8",
  )
  for (const door of [
    "prepareContainedWorkspaceWritePath",
    "prepareContainedWriteUnderRoot",
    "prepareContainedWriteUnderRootSync",
  ]) {
    assert.ok(
      new RegExp(`export (?:async )?function ${door}\\(`).test(fileTree),
      `${door} must exist — the census greps callers for its name`,
    )
  }
  // The under-root door's proof is a physical walk, not a re-run of a
  // caller-supplied resolver, so it cannot be satisfied with a stale value.
  assert.ok(
    /function assertContainedWriteTargetUnderRoot\([\s\S]*?assertPhysicalWorkspaceDirectory\(/.test(fileTree),
    "the under-root re-check must prove its containment root is physical",
  )
  assert.ok(
    /function assertContainedWriteTargetUnderRoot\([\s\S]*?lstatSync\(/.test(fileTree),
    "the under-root re-check must lstat every segment between the root and the target",
  )
  assert.ok(
    /function assertContainedWriteTargetUnderRoot\([\s\S]*?isSymbolicLink\(\)[\s\S]*?throw new Error\(/.test(fileTree),
    "the under-root re-check must REFUSE on a symlink or junction, never warn or skip",
  )

  const metadata = await readFile(
    path.join(REPO_ROOT, "lib/codevalanche/workspace/workspaceInternalMetadataPath.ts"),
    "utf8",
  )
  assert.ok(
    /export async function prepareContainedCodevalancheMetadataWritePath\(/.test(metadata)
      && /export function prepareContainedCodevalancheMetadataWritePathSync\(/.test(metadata),
    "the .creator metadata re-check doors must exist",
  )
  // It must compose BOTH mechanisms: re-running the caller's own resolver AND
  // the independent physical walk. Either alone leaves a class of escape open.
  assert.ok(
    /prepareContainedCodevalancheMetadataWritePath\([\s\S]*?resolveCodevalancheWorkspaceInternalMetadataPath\([\s\S]*?\)/.test(metadata),
    "the metadata door must RE-RESOLVE through the metadata resolver",
  )
  assert.ok(
    /prepareContainedCodevalancheMetadataWritePath\([\s\S]*?prepareContainedWriteUnderRoot\(/.test(metadata),
    "the metadata door must ALSO run the independent physical walk",
  )
})

test("single-door: the door itself is present and asserts before locking (defense in depth)", async () => {
  const door = await readFile(path.join(REPO_ROOT, "lib/codevalanche/workspace/workspaceStoreEditor.ts"), "utf8")
  const grantAssertions = door.match(/assertProtectedWorkspaceMutationHasAuthorityGrant\(/g) ?? []
  const pathAssertions = door.match(/assertCodevalancheWorkspaceProjectMutationPath\(/g) ?? []
  assert.ok(
    grantAssertions.length >= 2,
    "authority-grant assertion must exist at the public entry AND inside the locked writer (defense in depth)",
  )
  assert.ok(
    pathAssertions.length >= 2,
    "path-policy assertion must exist at the public entry AND inside the locked writer (defense in depth)",
  )
  assert.ok(
    /withCodevalancheWorkspaceMutationLock\(/.test(door),
    "the locked writer must be reachable only behind the workspace mutation lock",
  )
})

/**
 * The resolver family above is a list of NAMES. A name earns its place only if
 * the function behind it really resolves a physical path and refuses an escape,
 * so the two names added for the registry-maintenance writer are checked here
 * rather than trusted.
 *
 * Without this, widening `CONTAINED_RESOLVER` is indistinguishable from
 * disabling it: every future module that calls a listed name is waved through,
 * and nothing notices if the name is later reimplemented as a `path.join`.
 */
test("single-door census: the metadata write resolver it trusts really is contained", async () => {
  const metadataPath = await readFile(
    path.join(REPO_ROOT, "lib/codevalanche/workspace/workspaceInternalMetadataPath.ts"),
    "utf8",
  )
  for (const entry of [
    "prepareContainedCodevalancheMetadataWritePath",
    "prepareContainedCodevalancheMetadataWritePathSync",
  ]) {
    const start = metadataPath.indexOf(`export ${entry.endsWith("Sync") ? "" : "async "}function ${entry}(`)
    assert.notEqual(start, -1, `${entry} must exist — CONTAINED_RESOLVER names it`)
    const body = metadataPath.slice(start, start + 900)
    assert.match(
      body,
      /ensureCodevalancheWorkspaceInternalMetadataDirectory(?:Sync)?\(/,
      `${entry} must resolve the .creator root through the physical-directory helper`,
    )
    assert.match(
      body,
      /resolveCodevalancheWorkspaceInternalMetadataPath\(/,
      `${entry} must build its target through the internal metadata resolver`,
    )
    assert.match(
      body,
      /prepareContainedWriteUnderRoot(?:Sync)?\(\{/,
      `${entry} must hand the target to the containment re-check`,
    )
    assert.match(body, /createParentDirectory: true/u, `${entry} must create the parent it then re-checks`)
  }

  const fileTree = await readFile(
    path.join(REPO_ROOT, "lib/codevalanche/workspace/workspaceStoreFileTree.ts"),
    "utf8",
  )
  const guard = fileTree.slice(fileTree.indexOf("function assertContainedWriteTargetUnderRoot("))
  assert.notEqual(guard, "", "assertContainedWriteTargetUnderRoot must exist")
  assert.match(
    guard.slice(0, 900),
    /assertPhysicalWorkspaceDirectory\(input\.containmentRoot, input\.refusalLabel\)/,
    "the containment root must be resolved to a PHYSICAL directory, not trusted as given",
  )
  assert.match(
    guard.slice(0, 900),
    /if \(relative === "" \|\| escapesResolvedRoot\(relative\)\) \{/,
    "the escape check must be the whole condition, not a decoration beside one",
  )
})

test("the retired Activity context writer has no entry in the product census", async () => {
  const product = "lib/codevalanche/workspace/workspaceActivityContext.ts"
  await assert.rejects(readFile(path.join(REPO_ROOT, product)), { code: "ENOENT" })
  assert.equal(REVIEWED_WRITERS.has(product), false, "retired writers must leave the reviewed set")
  const native = await readFile(path.join(REPO_ROOT,
    "desktop/native/rust/codevalanche-conversations/src/activity_context/mod.rs"), "utf8")
  assert.match(native, /disk::with_ledger_lock\(&root, FILE,/u)
  assert.match(native, /disk::write\(&root, FILE, &bytes\)\?/u)
})
