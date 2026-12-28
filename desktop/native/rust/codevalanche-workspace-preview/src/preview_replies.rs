use crate::preview_wire::{declare, emit, receipt, Field, Flag, Reply};
use codevalanche_workspace_web_core::Response;
use serde_json::Value;

pub(crate) type Body = Value;
pub(crate) fn object() -> Body {
    Value::Object(Default::default())
}
pub(crate) fn array(values: Vec<Body>) -> Body {
    Value::Array(values)
}
pub(crate) fn put(out: &mut Body, key: &str, value: Body) {
    out[key] = value;
}

// Already materialized by the lifecycle owner. Forward the complete snapshot,
// including extension fields and the distinct absent launchId of an idle session.
pub(crate) struct Session(pub Value);
impl Field for Session {
    fn write(self) -> Body {
        self.0
    }
    #[cfg(test)]
    fn schema() -> Value {
        serde_json::json!({
            "type":"object",
            "required":["workspaceId","status","url","port","pid","logPath","startedAt","updatedAt","error"],
            "properties":{
                "workspaceId":String::schema(), "status":String::schema(),
                "url":Option::<String>::schema(), "port":Option::<u64>::schema(),
                "pid":Option::<u64>::schema(), "logPath":String::schema(),
                "startedAt":Option::<String>::schema(), "updatedAt":String::schema(),
                "error":Option::<String>::schema(), "runtimeKind":Option::<String>::schema(),
                "sourceEntrypoint":Option::<String>::schema(), "launchId":String::schema()
            }
        })
    }
}

receipt!(Preview<'a> {
    ok: Flag<true> => "ok", workspace: &'a str => "workspaceId", session: Session => "session",
});
receipt!(Mismatch<'a> {
    ok: Flag<false> => "ok", code: &'a str => "code", error: &'a str => "error", workspace: &'a str => "workspaceId",
});
receipt!(Issue {
    code: &'static str => "code", path: Vec<&'static str> => "path", message: String => "message",
});
receipt!(Invalid {
    ok: Flag<false> => "ok", error: &'static str => "error", issues: Vec<Issue> => "issues",
});
receipt!(Launch {
    error: Option<String> => "error", id: Option<String> => "launchId",
    started: Option<String> => "startedAt", status: String => "status",
    url: Option<String> => "url", workspace: String => "workspaceId",
});
receipt!(Logs {
    ok: Flag<true> => "ok", log: String => "log", reason: Option<&'static str> => "unavailableReason",
    launch: Launch => "launch",
});
receipt!(NoWeb { ok: Flag<true> => "ok", web: Flag<false> => "web", });
receipt!(Detected {
    ok: Flag<true> => "ok", web: Flag<true> => "web", url: Option<String> => "url", session: Session => "session",
});
receipt!(Refused { ok: Flag<false> => "ok", });

macro_rules! literal {
    ($name:ident, $value:literal) => {
        pub(crate) struct $name;
        impl Field for $name {
            fn write(self) -> Body { Value::from($value) }
            #[cfg(test)]
            fn schema() -> Value { serde_json::json!({"const":$value}) }
        }
    };
}
literal!(Ready, "ready");
literal!(Off, "off");
literal!(Unavailable, "unavailable");
receipt!(Disabled { ok: Flag<true> => "ok", status: Off => "status", });
receipt!(Known {
    ok: Flag<true> => "ok", status: Ready => "status", launch: Option<String> => "launchId", url: String => "url",
});
// A newly prepared result historically appends ok last.
receipt!(Prepared {
    status: Ready => "status", url: String => "url", launch: Option<String> => "launchId", ok: Flag<true> => "ok",
});
receipt!(Missing { status: Unavailable => "status", ok: Flag<true> => "ok", });

declare!(PreviewRead { "session": Preview<'_>, "mismatch": Mismatch<'_> });
declare!(PreviewEdit { "session": Preview<'_>, "mismatch": Mismatch<'_>, "invalid": Invalid });
declare!(LogRead { "logs": Logs });
declare!(ProofRead { "notWeb": NoWeb, "web": Detected, "refused": Refused });
declare!(ProofEdit {
    "notWeb": NoWeb, "off": Disabled, "known": Known, "prepared": Prepared,
    "unavailable": Missing, "refused": Refused,
});

fn send<R>(status: u16, reply: impl Reply<R>) -> Response {
    let (status, data) = emit::<R>(status, reply);
    Response::json(status, data)
}

pub(crate) fn preview(post: bool, workspace: &str, session: Value) -> Response {
    let data = Preview {
        ok: Flag,
        workspace,
        session: Session(session),
    };
    if post {
        send::<PreviewEdit>(200, data)
    } else {
        send::<PreviewRead>(200, data)
    }
}

pub(crate) fn mismatch(post: bool, workspace: &str) -> Response {
    let data = Mismatch {
        ok: Flag,
        code: "workspace_authority_mismatch",
        error: crate::OTHER_WORKSPACE,
        workspace,
    };
    if post {
        send::<PreviewEdit>(409, data)
    } else {
        send::<PreviewRead>(409, data)
    }
}

pub(crate) fn invalid(code: &'static str, path: Vec<&'static str>, message: String) -> Response {
    send::<PreviewEdit>(
        400,
        Invalid {
            ok: Flag,
            error: crate::INVALID_ACTION,
            issues: vec![Issue { code, path, message }],
        },
    )
}

pub(crate) fn logs(workspace: &str, session: &Value, log: String, reason: Option<&'static str>) -> Logs {
    Logs {
        ok: Flag,
        log,
        reason,
        launch: Launch {
            error: session["error"].as_str().map(crate::policy::redact),
            id: session["launchId"].as_str().map(str::to_owned),
            started: session["startedAt"].as_str().map(str::to_owned),
            status: session["status"].as_str().unwrap_or_default().into(),
            url: session["url"].as_str().map(str::to_owned),
            workspace: workspace.into(),
        },
    }
}

pub(crate) fn logs_response(data: Logs) -> Response {
    send::<LogRead>(200, data)
}

pub(crate) fn refused(post: bool) -> Response {
    let data = Refused { ok: Flag };
    if post {
        send::<ProofEdit>(409, data)
    } else {
        send::<ProofRead>(409, data)
    }
}
pub(crate) fn no_web(post: bool) -> Response {
    let data = NoWeb { ok: Flag, web: Flag };
    if post {
        send::<ProofEdit>(200, data)
    } else {
        send::<ProofRead>(200, data)
    }
}
pub(crate) fn detected(url: Option<String>, session: Value) -> Response {
    send::<ProofRead>(
        200,
        Detected {
            ok: Flag,
            web: Flag,
            url,
            session: Session(session),
        },
    )
}
pub(crate) fn disabled() -> Response {
    send::<ProofEdit>(200, Disabled { ok: Flag, status: Off })
}
pub(crate) fn known(url: String, launch: Option<String>) -> Response {
    send::<ProofEdit>(
        200,
        Known {
            ok: Flag,
            status: Ready,
            launch,
            url,
        },
    )
}
pub(crate) fn prepared(result: Option<(String, Option<String>)>) -> Response {
    match result {
        Some((url, launch)) => send::<ProofEdit>(
            200,
            Prepared {
                status: Ready,
                url,
                launch,
                ok: Flag,
            },
        ),
        None => send::<ProofEdit>(
            200,
            Missing {
                status: Unavailable,
                ok: Flag,
            },
        ),
    }
}

#[cfg(test)]
#[path = "preview_reply_tests.rs"]
mod tests;
