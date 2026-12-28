bind!(ImportRun {
    id: String => "id",
    source_id: String => "sourceId",
    mode: String => "mode",
    started_at: String => "startedAt",
    finished_at: String => "finishedAt",
    conversations_imported: usize => "conversationsImported",
    conversations_updated: usize => "conversationsUpdated",
    messages_imported: usize => "messagesImported",
    ;
    conversations_forked: usize => "conversationsForked",
    conversations_skipped: usize => "conversationsSkipped",
    |
    error: Option<JsString> => "error",
});
bind!(ImportProvenance {
    source_id: String => "sourceId",
    source_label: String => "sourceLabel",
    external_id: JsString => "externalId",
    workspace_id: String => "workspaceId",
    conversation_id: String => "conversationId",
    tracking: bool => "tracking",
    generation: u32 => "generation",
    has_local_messages: bool => "hasLocalMessages",
    pending_upstream_message_count: usize => "pendingUpstreamMessageCount",
    last_sync_at: Option<String> => "lastSyncAt",
    tracking_conversation_id: String => "trackingConversationId",
    supports_force_sync: bool => "supportsForceSync",
});
bind!(AutosyncState {
    enabled: bool => "enabled",
    updated_at: Option<String> => "updatedAt",
});
bind!(SourceState {
    last_sync_at: Option<String> => "lastSyncAt",
});
bind!(Detection {
    source_id: String => "sourceId",
    label: String => "label",
    installed: bool => "installed",
    available: bool => "available",
    unavailable_reason: Option<String> => "unavailableReason",
    conversation_count: usize => "conversationCount",
    storage_path: Option<JsString> => "storagePath",
});
bind!(Health {
    running: bool => "running",
    healthy: bool => "healthy",
    watched_path_count: usize => "watchedPathCount",
    failed_path_count: usize => "failedPathCount",
    retry_scheduled: bool => "retryScheduled",
});
bind!(Reference {
    workspace_id: String => "workspaceId",
    conversation_id: String => "conversationId",
});
bind!(ArchiveSettings {
    auto_archive_inactive_conversations: bool => "autoArchiveInactiveConversations",
    archive_after_days: u32 => "archiveAfterDays",
});
bind!(Eligible {
    workspace_id: String => "workspaceId",
    workspace_name: String => "workspaceName",
    workspace_root_dir: String => "workspaceRootDir",
    conversation_id: String => "conversationId",
    title: JsString => "title",
    projectless: bool => "projectless",
    last_activity_at: String => "lastActivityAt",
    inactive_days: i64 => "inactiveDays",
    expected_updated_at: String => "expectedUpdatedAt",
});
bind!(Skipped {
    workspace_id: String => "workspaceId",
    conversation_id: String => "conversationId",
    title: JsString => "title",
    reason: String => "reason",
});
bind!(Plan {
    evaluated_at: String => "evaluatedAt",
    threshold_days: u32 => "thresholdDays",
    eligible: Vec<Eligible> => "eligible",
    skipped: Vec<Skipped> => "skipped",
    eligible_count: usize => "eligibleCount",
});

record!(SourceList {
    ok: Success => "ok",
    sources: Vec<Detection> => "sources",
    ;
    manual_t3: bool => "manualT3",
});

record!(PreviewSource {
    source_id: String => "sourceId",
    label: String => "label",
    installed: bool => "installed",
    available: bool => "available",
    conversation_count: usize => "conversationCount",
    unavailable_reason: Option<String> => "unavailableReason",
    storage_path: Option<JsString> => "storagePath",
});

record!(Preview {
    ok: Success => "ok",
    manual_t3: bool => "manualT3",
    t3_preview: Option<String> => "t3Preview",
    sources: Vec<PreviewSource> => "sources",
});

record!(ImportCandidate {
    source_id: String => "sourceId",
    external_id: String => "externalId",
    title: String => "title",
    source_path: Option<String> => "sourcePath",
    updated_at: Option<String> => "updatedAt",
    preview: String => "preview",
});

// One conversation at a time, picked in Settings. Never a message list.
record!(Candidates {
    ok: Success => "ok",
    conversations: Vec<ImportCandidate> => "conversations",
    incomplete: bool => "incomplete",
});

record!(Status {
    ok: Success => "ok",
    autosync: AutosyncState => "autosync",
    sync: Health => "sync",
    sources: SourceMap => "sources",
    mapped_conversation_count: usize => "mappedConversationCount",
    released_conversation_count: usize => "releasedConversationCount",
    history: Vec<ImportRun> => "history",
});

record!(Autosync {
    ok: Success => "ok",
    autosync: AutosyncState => "autosync",
});

record!(Runs {
    ok: Success => "ok",
    runs: Vec<ImportRun> => "runs",
});

record!(FileRun {
    ok: Success => "ok",
    run: ImportRun => "run",
});

record!(Provenance {
    ok: Success => "ok",
    provenance: Option<ImportProvenance> => "provenance",
});

record!(SyncRow {
    outcome: String => "outcome",
    messages_imported: usize => "messagesImported",
    tracking_conversation_id: JsString => "trackingConversationId",
    forked_conversation_id: Option<String> => "forkedConversationId",
    forked_title: Option<JsString> => "forkedTitle",
    error: Option<JsString> => "error",
});

record!(Sync {
    ok: Success => "ok",
    result: SyncRow => "result",
});

record!(RemovedProject {
    workspace_id: String => "workspaceId",
    name: String => "name",
    kind: String => "kind",
    code_folder: String => "codeFolder",
    removed_at: String => "removedAt",
    ;
    cleanup_incomplete: bool => "cleanupIncomplete",
});

record!(UnlistedProject {
    workspace_id: String => "workspaceId",
    kind: String => "kind",
    path: String => "path",
    reason: Option<String> => "reason",
    since: String => "since",
    name: String => "name",
});

record!(Projects {
    ok: Success => "ok",
    projects: Vec<RemovedProject> => "projects",
    unlisted: Vec<UnlistedProject> => "unlisted",
});

record!(ProjectFailure {
    workspace_id: String => "workspaceId",
    reason: String => "reason",
});

record!(DeletedProjects {
    ok: Success => "ok",
    deleted: Vec<String> => "deleted",
    failed: Vec<ProjectFailure> => "failed",
});

record!(Failed {
    workspace_id: String => "workspaceId",
    conversation_id: JsString => "conversationId",
    reason: String => "reason",
});

record!(DeletedChats {
    ok: Success => "ok",
    deleted: Vec<Reference> => "deleted",
    failed: Vec<Failed> => "failed",
});

record!(Confirmation<'a> {
    requires_confirmation: bool => "requiresConfirmation",
    eligible_count: usize => "eligibleCount",
    threshold_days: u32 => "thresholdDays",
    project_count: usize => "projectCount",
    plan: &'a Plan => "plan",
});

record!(Sweep<'a> {
    ok: Success => "ok",
    plan: &'a Plan => "plan",
    unevaluated_workspace_ids: Vec<String> => "unevaluatedWorkspaceIds",
    confirmation: Confirmation<'a> => "confirmation",
    settings: ArchiveSettings => "settings",
});

record!(MessageError {
    ok: Failure => "ok",
    error: String => "error",
    ;
    issues: Issues => "issues",
});
record!(CodeError {
    ok: Failure => "ok",
    error_code: String => "errorCode",
});
