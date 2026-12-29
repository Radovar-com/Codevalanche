include!("../../codevalanche-workspace-web-core/src/public_receipt.rs");
use super::{Response, PublishError};

const SUCCESS: u16 = 200;
const FAILED: u16 = 400;
const MISMATCH: u16 = 409;
const VISIBILITY: [&str; 2] = ["public", "private"];

struct Visibility<'a>(&'a Value);
impl Serialize for Visibility<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self.0.as_str().filter(|v| VISIBILITY.contains(v)) {
            Some(value) => serializer.serialize_str(value),
            None => self.0.serialize(serializer),
        }
    }
}

documents! {
    Location { "file": Text, "line": Count },
    Failed { "ok": Flag => no, "code": Text, "findings": [Location] },
    Denied { "ok": Flag => no },
    Site {
        "kind": Text, "output": Text, "command": [Text] => nullable, "basePath": Text => optional,
    },
    Prepared {
        "ok": Flag => yes, "workspaceId": Text, "token": Text, "repo": Text,
        "visibility": Visibility, "build": Text => nullable,
        "site": Site, "expires": Count, "update": Flag,
    },
    Published {
        "ok": Flag => yes, "workspaceId": Text, "published": Flag, "repo": Text => optional,
        "visibility": Visibility => optional, "pending": Flag => optional,
        "url": Text => optional, "code": Text => optional,
    },
    Confirmation { "ok": Flag => no, "code": Text },
    Issue { "code": Text, "path": [Text], "message": Text },
    Invalid { "ok": Flag => no, "error": Text, "issues": [Issue] },
    Status {
        "ok": Flag => yes, "workspaceId": Text, "available": Flag, "kind": Text => optional,
        "published": Flag => optional, "repo": Text => optional, "visibility": Visibility => optional,
        "pending": Flag => optional, "url": Text => optional, "code": Text => optional,
    },
}

pub(super) fn status(body: Value) -> Response {
    Response::json(SUCCESS, json!(Status(&body)))
}

pub(super) fn mismatch() -> Response {
    Response::json(MISMATCH, json!(Denied(&json!({"ok":false}))))
}

pub(super) fn failed(error: PublishError) -> Response {
    let body = json!({"ok":false,"code":error.code,"findings":error.findings});
    Response::json(FAILED, json!(Failed(&body)))
}

const FORBIDDEN: u16 = 403;

pub(super) fn accepted(prepared: bool, body: Value) -> Response {
    let data = if prepared { json!(Prepared(&body)) } else { json!(Published(&body)) };
    Response::json(SUCCESS, data)
}

pub(super) fn forbidden() -> Response {
    Response::json(FORBIDDEN, json!(Denied(&json!({"ok":false}))))
}

pub(super) fn confirmation() -> Response {
    Response::json(FAILED, json!(Confirmation(&json!({"ok":false,"code":"confirmation"}))))
}

pub(super) fn invalid(body: Value) -> Response {
    Response::json(FAILED, json!(Invalid(&body)))
}

#[cfg(test)]
pub(super) fn export() -> Value {
    let route = &super::ROUTES[1];
    json!({"path":route.path,"method":route.methods[0].0,"edit":route.methods[1].0,"types":shapes(),"visibility":VISIBILITY,
        "status":{"ok":SUCCESS,"failed":FAILED,"mismatch":MISMATCH,"forbidden":FORBIDDEN}})
}
