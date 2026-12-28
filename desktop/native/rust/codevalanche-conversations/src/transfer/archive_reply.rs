//! HTTP writers for the five Studio archive operations. No conversion via
//! serde_json::Value: older transcripts can contain lone UTF-16 surrogates.
use super::{Archive, Preview, Transcript, TransferMessage, TOO_LARGE, TRANSFER_JSON_BYTES};
use crate::{
    http::Response,
    imports::raw::Json,
    projection::{self, Entry, HandoffEntry, HandoffSource, Origin, Report},
    routes::RouteId,
    Error, Result as HttpResult,
};
use codevalanche_conversation_import::JsString;
use serde::Serialize;
#[cfg(test)]
use serde_json::json;
use serde_json::Value;

mod wire;
use wire::{record, Field, Flag, Wire, Zero};

#[cfg(test)]
pub(crate) mod tests;

pub(crate) const ENTRY_QUERY: &str = "entries";
pub(crate) const ALL: &str = "all";

record!(Archive {
    format: String => "format",
    transcript: Transcript => "transcript",
    sha256: String => "sha256",
});
record!(Transcript {
    title: JsString => "title",
    messages: Vec<TransferMessage> => "messages",
});
record!(TransferMessage {
    role: String => "role",
    title: JsString => "title",
    body: JsString => "body",
    created_at: String => "createdAt",
});
record!(Preview<'a> {
    title: &'a JsString => "title",
    messages: Vec<&'a TransferMessage> => "messages",
    total: usize => "total",
    pending: usize => "pending",
    will_create_conversation: bool => "willCreateConversation",
});
record!(new Imported {
    conversation_id: String => "conversationId",
    total: usize => "total",
    pending: Zero => "pending",
    imported: usize => "imported",
    created_conversation: bool => "createdConversation",
});
record!(new Handoff {
    ok: Flag<true> => "ok",
    source: HandoffSource => "source",
});
record!(HandoffSource {
    entries: Vec<HandoffEntry> => "entries",
    execution_context: Option<Value> => "executionContext",
});
record!(HandoffEntry {
    kind: String => "kind",
    body: JsString => "body",
    changed_paths: Vec<JsString> => "changedPaths",
    status: String => "status",
});
record!(new History {
    ok: Flag<true> => "ok",
    report: Report => "report",
    agent_loop_history: Vec<Json> => "agentLoopHistory",
});
record!(Report {
    resume_origin: Value => "resumeOrigin" [omit],
    workspace_id: String => "workspaceId",
    workspace_name: String => "workspaceName",
    template_id: String => "templateId",
    readiness_status: String => "readinessStatus",
    entries: Vec<Entry> => "entries",
    entry_total: usize => "entryTotal",
    entry_limit: Option<usize> => "entryLimit",
    entries_truncated: bool => "entriesTruncated",
    prompt_presets: Vec<Value> => "promptPresets",
    generated_at: String => "generatedAt",
    model_id: Option<JsString> => "modelId",
    model_preference: Option<Value> => "modelPreference",
    reasoning_effort: Option<JsString> => "reasoningEffort",
    permission_mode: Option<JsString> => "permissionMode",
    projectless_task: bool => "projectlessTask",
});
record!(Entry {
    id: JsString => "id",
    kind: String => "kind",
    title: JsString => "title",
    body: JsString => "body",
    status: String => "status",
    changed_paths: Vec<JsString> => "changedPaths",
    changed_files: Vec<Json> => "changedFiles",
    changed_file_diffs: Vec<Json> => "changedFileDiffs",
    coordination_file_diffs: Vec<Json> => "coordinationFileDiffs",
    related_id: Option<JsString> => "relatedId",
    origin: Origin => "origin" [omit],
    created_at: String => "createdAt",
    steer_segment_lead: JsString => "steerSegmentLead" [omit],
} flatten extra);
record!(Origin {
    task_id: String => "taskId",
    provider_id: Option<String> => "providerId",
    task_title: JsString => "taskTitle" [omit],
});

record!(new Refusal {
    ok: Flag<false> => "ok",
    error: String => "error",
    error_code: String => "errorCode" [omit],
    details: Value => "details" [omit],
});
record!(new Deleted {
    ok: Flag<false> => "ok",
    code: String => "code",
    error: String => "error",
});

trait Operation: Field {
    const ROUTE: RouteId;
    const STATUS: u16 = 200;

    fn send(&self) -> HttpResult<Response>
    where
        Self: Sized,
    {
        emit(Self::ROUTE, Self::STATUS, self)
    }
}
impl Operation for Archive {
    const ROUTE: RouteId = RouteId::ConversationExport;
}
impl Operation for Preview<'_> {
    const ROUTE: RouteId = RouteId::ConversationImportPreview;
}
impl Operation for Imported {
    const ROUTE: RouteId = RouteId::ConversationImport;
}
impl Operation for History {
    const ROUTE: RouteId = RouteId::Report;
}
impl Operation for Handoff {
    const ROUTE: RouteId = RouteId::Handoff;
}

fn no_store(route: RouteId) -> bool {
    route != RouteId::Report
}

fn emit<T: Field>(route: RouteId, status: u16, body: &T) -> HttpResult<Response> {
    let file = route == RouteId::ConversationExport && status == Archive::STATUS;
    #[cfg(test)]
    let status = tests::begin::<T>(route, status);
    let response = if file {
        let bytes = serde_json::to_vec(&Wire(body))?;
        if bytes.len() > TRANSFER_JSON_BYTES {
            return Err(Error::new(
                413,
                "conversation_transfer_too_large",
                TOO_LARGE,
            ));
        }
        Response::bytes(status, bytes, "application/json")
    } else {
        Response::json(status, &Wire(body))?
    };
    Ok(if no_store(route) {
        response.no_store()
    } else {
        response
    })
}

pub(super) fn export(file: Archive) -> HttpResult<Response> {
    file.send()
}
pub(super) fn preview(page: Preview<'_>) -> HttpResult<Response> {
    page.send()
}

pub(super) fn imported(
    id: String,
    total: usize,
    imported: usize,
    created: bool,
) -> HttpResult<Response> {
    Imported {
        conversation_id: id,
        total,
        pending: Zero,
        imported,
        created_conversation: created,
    }
    .send()
}

pub(crate) fn report(report: Report, history: Vec<Json>) -> HttpResult<Response> {
    History {
        ok: Flag,
        report,
        agent_loop_history: history,
    }
    .send()
}

pub(crate) fn handoff(source: HandoffSource) -> HttpResult<Response> {
    Handoff { ok: Flag, source }.send()
}

pub(crate) fn native_error(route: RouteId, error: Error) -> HttpResult<Response> {
    let body = Refusal {
        ok: Flag,
        error: error.message,
        error_code: (!error.code.is_empty()).then_some(error.code),
        details: error.details,
    };
    emit(route, error.status, &body).or_else(|_| {
        // Preserve the native fallback even for unserializable diagnostics.
        let fallback = Response::from_error(Error {
            status: error.status,
            code: body.error_code.unwrap_or_default(),
            message: body.error,
            details: body.details,
        });
        Ok(if no_store(route) {
            fallback.no_store()
        } else {
            fallback
        })
    })
}

pub(crate) fn handoff_conflict(error: &Error) -> HttpResult<Response> {
    refused(
        Handoff::ROUTE,
        409,
        projection::handoff_route_code(error).into(),
    )
}

pub(crate) fn deleted(error: Error) -> HttpResult<Response> {
    emit(
        History::ROUTE,
        error.status,
        &Deleted {
            ok: Flag,
            code: error.code,
            error: error.message,
        },
    )
}

pub(crate) fn refused(route: RouteId, status: u16, error: String) -> HttpResult<Response> {
    emit(
        route,
        status,
        &Refusal {
            ok: Flag,
            error,
            error_code: None,
            details: None,
        },
    )
}
