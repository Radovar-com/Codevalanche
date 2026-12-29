// HTTP projections only. The persisted manifest and its extensions stay intact.
projection!(ProjectRow { "id": String, } optional {
    "tenantId": String, "ownerId": String, "name": Option<String>, "slug": String,
    "templateId": String, "fidelityMode": String, "createdAt": String, "updatedAt": String,
    "gitInitialized": bool, "gitManagement": String, "latestCommitSha": Option<String>,
    "projectContextId": Option<String>, "rootDir": String, "reservedRole": Option<String>,
    "coordinatorSummary": Object, "folderProblem": String, "projectsArchived": bool,
    "brief": Option<String>, "startRequestId": Option<String>, "lifecycle": String,
});
projection!(ModelChoice { "modelId": String, "reasoningEffort": Option<String>, });
record!(Directory {
    ok: Yes => "ok", workspaces: Vec<ProjectRow> => "workspaces",
} optional { unavailable: Vec<ProjectRow> => "unavailableWorkspaces", });
record!(StartStatus {
    ok: Yes => "ok", request: String => "startRequestId", status: String => "status",
    workspace: Option<ProjectRow> => "workspace",
});
record!(SelectedProject {
    workspace: ProjectRow => "workspace",
    preference: Existing<Option<ModelChoice>> => "studioModelPreference",
} optional { stamp: String => "conversationListStorageStamp", });

record!(CreatedProject {
    ok: Yes => "ok", workspace: ProjectRow => "workspace",
} optional { existing: bool => "existing", });

pub(crate) fn created_project(value: Value, existing: Option<bool>) -> Value {
    CreatedProject { ok: Yes, workspace: ProjectRow(value), existing }.emit()
}

record!(UpdatedProject {
    ok: Yes => "ok", workspace: ProjectRow => "workspace",
    preference: Existing<Option<ModelChoice>> => "studioModelPreference",
    result: SelectedProject => "result",
});

pub(crate) fn updated_project(manifest: Value, preference: Value) -> Value {
    UpdatedProject {
        ok: Yes, workspace: ProjectRow(manifest.clone()), preference: preference.clone().into(),
        result: SelectedProject {
            workspace: ProjectRow(manifest), preference: preference.into(), stamp: None,
        },
    }.emit()
}

record!(DeletionOutcome {
    ok: Yes => "ok", id: String => "workspaceId", kind: String => "kind",
    folder: Option<String> => "codeFolder", deleted: Existing<Vec<String>> => "deleted",
    kept: Existing<Vec<String>> => "kept", warnings: Existing<Vec<String>> => "warnings",
    already: bool => "alreadyDeleted",
});
record!(RemovedProject { ok: Yes => "ok", result: DeletionOutcome => "result", });
record!(PendingDeletion { ok: Yes => "ok", id: String => "workspaceId", pending: Yes => "pending", });
record!(RemovalRequested { ok: Yes => "ok", result: PendingDeletion => "result", });

pub(crate) fn removal_requested(id: &str) -> Value {
    RemovalRequested { ok: Yes, result: PendingDeletion { ok: Yes, id: id.into(), pending: Yes } }.emit()
}

pub(crate) fn removal_finished(
    id: &str, adopted: bool, folder: Option<String>, deleted: Vec<Value>,
    kept: Vec<Value>, warnings: Vec<Value>, already: bool,
) -> Value {
    RemovedProject { ok: Yes, result: DeletionOutcome {
        ok: Yes, id: id.into(), kind: if adopted { "adopted" } else { "in_app_data" }.into(),
        folder, deleted: Value::Array(deleted).into(), kept: Value::Array(kept).into(),
        warnings: Value::Array(warnings).into(), already,
    }}.emit()
}

record!(WorkspaceDetail {
    ok: Yes => "ok", workspace: ProjectRow => "workspace",
    tree: Existing<Vec<TreeEntry>> => "tree", truncated: Existing<bool> => "treeTruncated",
    preference: Existing<Option<ModelChoice>> => "studioModelPreference",
} optional { stamp: String => "conversationListStorageStamp", });

#[cfg(test)]
pub(crate) fn registry_schema() -> Value {
    json!({
        "CreatedProject": CreatedProject::schema(),
        "UpdatedProject": UpdatedProject::schema(),
        "RemovedProject": RemovedProject::schema(), "Pending": RemovalRequested::schema(),
        "WorkspaceDetail": WorkspaceDetail::schema(),
        "RecoveryRead": RecoveryRead::schema(),
        "SnapshotSaved": SnapshotSaved::schema(),
        "SnapshotHeld": SnapshotHeld::schema(),
        "SnapshotError": SnapshotError::schema(),
        "ResumeDone": ResumeDone::schema(),
        "ResumeUncertain": ResumeUncertain::schema(),
        "RecoveryEnded": RecoveryEnded::schema(),
        "directory": Directory::schema(), "selection": SelectedProject::schema(),
        "start": StartStatus::schema(),
    })
}
