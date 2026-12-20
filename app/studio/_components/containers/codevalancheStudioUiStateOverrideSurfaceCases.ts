import {
  NOW,
  inboxItem,
  inboxReport,
  ledgerEntry,
  ledgerReport,
  slashModel,
  queued,
  pending,
  type CodevalancheStudioUiStateOverride,
} from "./codevalancheStudioUiStateOverrideFixtures.ts"

export const CODEVALANCHE_STUDIO_UI_STATE_SURFACE_CASES: CodevalancheStudioUiStateOverride[] = [
  // ---------------------------------------------------------------------
  // The Activity overlay (top right). It is the only panel that fetches its
  // own report, so these cases hand it one and the component skips the
  // request entirely -- which is the only way `loading` and `error` are
  // reachable on demand.
  // ---------------------------------------------------------------------
  {
    caseId: "inbox-empty",
    label: "Activity inbox: empty",
    covers: "the overlay empty line, and that no header count is drawn when nothing is unread",
    projection: null,
    activityInbox: { state: "ready", report: inboxReport([]) },
  },
  {
    caseId: "inbox-loading",
    label: "Activity inbox: loading",
    covers: "the first paint, before any report has arrived",
    projection: null,
    activityInbox: { state: "loading" },
  },
  {
    caseId: "inbox-error",
    label: "Activity inbox: unavailable",
    covers: "the alert row when the request fails or the API refuses",
    projection: null,
    activityInbox: { state: "error", error: "Activity inbox is unavailable." },
  },
  {
    caseId: "inbox-mixed",
    label: "Activity inbox: all four states",
    covers: "working / needs attention / done / error side by side, with unread dots and the header count",
    projection: null,
    activityInbox: {
      state: "ready",
      report: inboxReport([
        inboxItem({ id: "in_1", status: "working", conversationTitle: "Round every invoice half-even", unread: true }),
        inboxItem({ id: "in_2", status: "needs_attention", conversationTitle: "Sign the Windows installer", detail: "Waiting on an approval.", unread: true }),
        inboxItem({ id: "in_3", status: "error", conversationTitle: "Publish the update feed", detail: "The run failed.", unread: true }),
        inboxItem({ id: "in_4", status: "done", conversationTitle: "Extract the rounding helper", detail: "Finished." }),
      ]),
    },
  },
  {
    caseId: "inbox-busy",
    label: "Activity inbox: busy and truncated",
    covers: "a long list against the 40-item cap, a two-digit unread count, several workspaces at once",
    projection: null,
    activityInbox: {
      state: "ready",
      report: inboxReport(
        Array.from({ length: 12 }, (_, index) => inboxItem({
          id: "in_busy_" + index,
          status: (["working", "needs_attention", "done", "error"] as const)[index % 4],
          conversationTitle: "Task " + (index + 1) + ": reconcile the ledger",
          workspaceName: index % 3 === 0 ? "Billing" : index % 3 === 1 ? "Installer" : "Website",
          unread: index % 2 === 0,
        })),
        { truncated: true },
      ),
    },
  },
  {
    caseId: "inbox-long-names",
    label: "Activity inbox: names that do not fit",
    covers: "truncation order -- the task name and the workspace yield, the status never does",
    projection: null,
    activityInbox: {
      state: "ready",
      report: inboxReport([
        inboxItem({
          id: "in_long_1",
          status: "needs_attention",
          conversationTitle: "Make every invoice total round half-even across the billing module, the export pipeline and the PDF renderer",
          workspaceName: "Codevalanche Desktop - billing and invoicing workspace",
          unread: true,
        }),
        inboxItem({
          id: "in_long_2",
          status: "working",
          conversationTitle: "Verylongsinglewordconversationtitlewithnobreakopportunityatallanywhere",
          workspaceName: "Averylongsinglewordworkspacename",
        }),
      ]),
    },
  },

  // ---------------------------------------------------------------------
  // Sidebar conversation rows. Every one of these states is transient by
  // construction: it holds for exactly as long as a real run sits in that
  // phase, which is not a moment a reader can stop and look at.
  // ---------------------------------------------------------------------
  {
    caseId: "sidebar-running",
    label: "Sidebar: a conversation is running",
    covers: "the row spinner in the first list entry, and that the right-hand status dot yields to it",
    projection: null,
    conversationRowStates: ["running"],
  },
  {
    caseId: "sidebar-completed",
    label: "Sidebar: a run just finished",
    covers: "the recently-completed dot -- grey, as against the teal unread dot",
    projection: null,
    conversationRowStates: ["completed"],
  },
  {
    caseId: "sidebar-awaiting-approval",
    label: "Sidebar: waiting for an approval",
    covers: "the awaiting-approval row, the one sidebar state that means the user is the blocker",
    projection: null,
    conversationRowStates: ["awaiting_approval"],
  },
  {
    caseId: "sidebar-mixed",
    label: "Sidebar: several states at once",
    covers: "running, awaiting approval and just-finished stacked in one list, so the three marks can be told apart",
    projection: null,
    conversationRowStates: ["running", "awaiting_approval", "completed", "running"],
  },

  // ---------------------------------------------------------------------
  // The composer text itself. The slash menu, the reference chips and the
  // send button are all functions of what is typed; these cases type it.
  // Click once in the composer to place the caret -- the textarea click
  // handler re-detects the trigger, so the menu opens through the shipped
  // path rather than from a flag.
  // ---------------------------------------------------------------------
  {
    caseId: "composer-slash-menu",
    label: "Composer: slash-command menu",
    covers: "the full command list. Click in the composer to place the caret",
    projection: null,
    agentPrompt: "/",
    selectedChatModel: slashModel(),
  },
  {
    caseId: "composer-slash-filtered",
    label: "Composer: slash command, filtered",
    covers: "the filtered list and the active-row highlight. Click in the composer to place the caret",
    projection: null,
    agentPrompt: "/re",
    selectedChatModel: slashModel(),
  },
  {
    caseId: "composer-slash-no-match",
    label: "Composer: slash command matches nothing",
    covers: "what the menu does when the query names no command. Click in the composer to place the caret",
    projection: null,
    agentPrompt: "/zzzznotacommand",
    selectedChatModel: slashModel(),
  },
  {
    caseId: "composer-references",
    label: "Composer: reference chips",
    covers: "file and folder references in the draft, including one that no longer resolves",
    projection: null,
    agentPrompt: "Compare @src/billing/round.ts with @docs/rounding.md and fix @src/missing/gone.ts",
    composerReferences: ["file://src/billing/round.ts", "file://docs/rounding.md", "src/missing/gone.ts"],
  },
  {
    caseId: "composer-long-draft",
    label: "Composer: a draft past the height cap",
    covers: "the editor at its 162px ceiling, where it scrolls -- and where send and dictation must stay on the last line",
    projection: null,
    agentPrompt: [
      "The exporter rounds twice: once in postEntry and once in the PDF renderer.",
      "Extract the rounding helper into src/billing/round.ts, switch it to",
      "half-even rounding, and make both call sites use it.",
      "",
      "Cover the .5 boundary in tests, then run the billing suite.",
      "Do not touch the tax tables.",
    ].join("\n"),
  },

  // ---------------------------------------------------------------------
  // The banners around the composer. Each has a real trigger in the app --
  // a provider limit, a workspace that moved under a run, a model that
  // cannot read an image -- and none of them can be summoned.
  // ---------------------------------------------------------------------
  {
    caseId: "notice-usage-approaching",
    label: "Notice: approaching a usage limit",
    covers: "the warning banner, its reset phrase and the provider usage link",
    projection: null,
    usageLimitWarning: {
      providerId: "anthropic",
      providerLabel: "Claude Code",
      severity: "approaching",
      title: "Approaching the Claude Code weekly usage limit",
      resetText: "Resets Sunday at 03:00",
      detail: null,
      usagePageUrl: "https://claude.ai/settings/usage",
      windowKey: "anthropic:weekly:2026-09-07",
    },
  },
  {
    caseId: "notice-usage-reached",
    label: "Notice: usage limit reached",
    covers: "the reached severity, which carries a consequence sentence the approaching one does not",
    projection: null,
    usageLimitWarning: {
      providerId: "anthropic",
      providerLabel: "Claude Code",
      severity: "reached",
      title: "Claude Code weekly usage limit reached",
      resetText: "Resets Sunday at 03:00",
      detail: "Codevalanche will resume this same run when the limit resets.",
      usagePageUrl: "https://claude.ai/settings/usage",
      windowKey: "anthropic:weekly:2026-09-07",
    },
  },
  {
    caseId: "notice-workspace-revision",
    label: "Notice: the workspace moved under the run",
    covers: "the stale-revision banner and its refresh and dismiss controls",
    projection: null,
    workspaceRevisionNotice: {
      detectedAt: NOW(),
      previousRevision: "commit:9f2c1ab|updated:2026-09-04T09:12:00.000Z",
      currentRevision: "commit:3d81f04|updated:2026-09-04T11:41:00.000Z",
      coordination: null,
    },
  },
  {
    caseId: "notice-attachment-capability",
    label: "Notice: this model cannot see images",
    covers: "the capability notice raised when an image is attached to a local model with no vision",
    projection: null,
    attachmentCapabilityNotice: "localModelCannotSeeImages",
    pendingAttachments: [
      pending("a_cap_1", "Dashboard-AFTER.png", "image", 200),
    ],
  },
  {
    caseId: "notice-attachment-error",
    label: "Notice: an attachment was refused",
    covers: "the attachment feedback line, and a failed chip next to a good one",
    projection: null,
    attachmentFeedback: "archive.zip was refused: that file type cannot be attached.",
    pendingAttachments: [
      pending("a_err_1", "spacing audit.png", "image", 120),
      { ...pending("a_err_2", "archive.zip", "document"), status: "error" as const, error: "Unsupported file type" },
    ],
  },
  {
    caseId: "notice-queue-migration-conflict",
    label: "Notice: queue migration conflict",
    covers: "the choice between the server queue and a legacy local one -- a fork the user must resolve",
    projection: null,
    queueMigrationConflict: true,
    queuedPrompts: [queued("q_mig_1", "Then re-run the billing suite.")],
  },
  {
    caseId: "models-loading",
    label: "Model picker: still discovering",
    covers: "the disabled trigger while provider discovery is in flight",
    projection: null,
    chatModelsStatus: "loading",
  },
  {
    caseId: "models-fallback",
    label: "Model picker: no live models",
    covers: "the fallback note under the trigger when discovery returned nothing",
    projection: null,
    chatModelsStatus: "fallback",
    chatModelFallbackNote: "No live models available - check Your AIs in Settings.",
  },

  // ---------------------------------------------------------------------
  // The in-thread activity ledger, which stands in for a transcript that
  // has no turns yet. It only appears when an agent actually did work, so
  // a brand-new project can never reach it.
  // ---------------------------------------------------------------------
  {
    caseId: "activity-ledger-blocked",
    label: "Activity ledger: blocked work",
    covers: "the ledger card standing in for an empty thread, its filter bar and the blocked pill",
    projection: null,
    activityLedger: ledgerReport([
      ledgerEntry({ id: "le_1", kind: "agent_run", title: "Agent loop", summary: "Build failure", status: "blocked" }),
      ledgerEntry({ id: "le_2", kind: "tool_call", title: "Terminal", summary: "npm test -- billing", status: "warn" }),
      ledgerEntry({ id: "le_3", kind: "agent_run", title: "Assistant turn", summary: "Extracted the rounding helper.", status: "pass" }),
    ]),
  },
  {
    caseId: "initial-brief",
    label: "First run: the intake brief",
    covers: "the brief card a brand-new conversation opens on",
    projection: null,
    showInitialBrief: true,
  },
  // ---------------------------------------------------------------------
  // Dictation. Every one of these is otherwise unreachable on demand: the
  // engine comes from a server probe, and the phases need a live microphone,
  // a live upload, and whatever the user happens to say into it.
  //
  // The phases are DRAWN, not run -- the recorder keeps its real state for
  // every effect -- so none of these opens a microphone.
  // ---------------------------------------------------------------------
  {
    caseId: "voice-not-installed",
    label: "Dictation: not set up",
    covers: "the install invitation -- the mic with the teal dot, and the dialog behind it",
    projection: null,
    voiceDictation: {
      engine: {
        kind: "none",
        reason: "local-not-installed",
        message: "No speech engine is installed on this computer.",
        offerLocalInstall: true,
      },
      engineLabel: null,
    },
  },
  {
    caseId: "voice-unavailable",
    label: "Dictation: unavailable here",
    covers: "no engine and nothing to install: the microphone remains visible but disabled, with the reason in its tooltip",
    projection: null,
    voiceDictation: {
      engine: {
        kind: "none",
        reason: "provider-cannot-transcribe",
        message: "Select a concrete model before using its provider for dictation.",
        offerLocalInstall: false,
      },
      engineLabel: null,
    },
  },
  {
    caseId: "voice-ready-local",
    label: "Dictation: ready, local engine",
    covers: "the idle microphone once a local engine resolved, and the destination it names",
    projection: null,
    voiceDictation: { engine: { kind: "local" }, engineLabel: "Whisper (local)" },
  },
  {
    caseId: "voice-opening",
    label: "Dictation: opening the microphone",
    covers: "the moment between the press and the first frame, where the permission prompt lives",
    projection: null,
    voiceDictation: {
      engine: { kind: "local" },
      engineLabel: "Whisper (local)",
      phase: { kind: "opening" },
    },
  },
  {
    caseId: "voice-recording",
    label: "Dictation: recording",
    covers: "the one microphone on (pressed, filled) while nothing else in the run bar moves",
    projection: null,
    voiceDictation: {
      engine: { kind: "local" },
      engineLabel: "Whisper (local)",
      phase: { kind: "recording", startedAtMs: 0, elapsedMs: 8_400 },
    },
  },
  {
    caseId: "voice-recording-long",
    label: "Dictation: recording, past a minute",
    covers: "a recording past a minute: nothing counts the seconds, so it looks exactly like a short one",
    projection: null,
    voiceDictation: {
      engine: { kind: "local" },
      engineLabel: "Whisper (local)",
      phase: { kind: "recording", startedAtMs: 0, elapsedMs: 96_000 },
    },
  },
  {
    caseId: "voice-transcribing",
    label: "Dictation: transcribing",
    covers: "the wait after the recording stops, before any text reaches the draft",
    projection: null,
    voiceDictation: {
      engine: { kind: "local" },
      engineLabel: "Whisper (local)",
      phase: { kind: "transcribing" },
    },
  },
  {
    caseId: "voice-refused-retryable",
    label: "Dictation: refused, can retry",
    covers: "a short failure beside the microphone; press the microphone to retry or dismiss the message",
    projection: null,
    voiceDictation: {
      engine: { kind: "local" },
      engineLabel: "Whisper (local)",
      phase: {
        kind: "refused",
        message: "Codevalanche could not reach the microphone.",
        retryable: true,
      },
    },
  },
  {
    caseId: "voice-refused-final",
    label: "Dictation: refused, no retry",
    covers: "a non-retryable refusal; the message can still be dismissed",
    projection: null,
    voiceDictation: {
      engine: { kind: "local" },
      engineLabel: "Whisper (local)",
      phase: {
        kind: "refused",
        message: "The recording could not be processed.",
        retryable: false,
      },
    },
  },
  {
    caseId: "voice-refused-long-message",
    label: "Dictation: a refusal that does not fit",
    covers: "a long engine error: the row must truncate and keep the full text on hover, not push send off the edge",
    projection: null,
    voiceDictation: {
      engine: { kind: "local" },
      engineLabel: "Whisper (local)",
      phase: {
        kind: "refused",
        message: "The local speech engine stopped answering after 30 seconds. It may still be loading the model into memory; try again in a moment, or pick a provider engine in Settings.",
        retryable: true,
      },
    },
  },
]
