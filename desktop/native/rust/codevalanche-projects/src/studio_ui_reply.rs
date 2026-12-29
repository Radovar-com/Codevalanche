#[cfg(test)]
use serde_json::json;
use serde_json::Value as Node;
include!("../../codevalanche-desktop-route-domains/src/configuration_wire.rs");

fn object(fields: Vec<(&str, Node)>) -> Node {
    Node::Object(
        fields
            .into_iter()
            .map(|(key, value)| (key.to_owned(), value))
            .collect(),
    )
}
#[cfg(test)]
fn text(s: &str) -> Node {
    Node::String(s.to_owned())
}

pub(super) struct WorkspaceId(Node);
field!(
    WorkspaceId,
    |id: WorkspaceId| id.0,
    json!({"type":"string"})
);
pub(super) struct Document(Node);
field!(Document, |d: Document| d.0, json!({"type":"object"}));
field!(String, Node::String, json!({"type":"string"}));
field!(
    Vec<String>,
    |v: Vec<String>| Node::Array(v.into_iter().map(Node::String).collect()),
    json!({"type":"array","items":String::schema()})
);

record!(Drafts {
    ok: Flag<true> => "ok",
    workspace: WorkspaceId => "workspaceId",
    drafts: Document => "composerDrafts",
} optional {
    revision: Option<String> => "draftRevision",
    unresolved: Vec<String> => "unresolvedDraftChoices",
    waiting: Flag<true> => "waitingEditMove",
    moved: Flag<true> => "waitingEditMoved",
});

impl Drafts {
    pub(super) fn new(manifest: &Node, doc: &Node) -> Self {
        Self {
            ok: Flag,
            workspace: WorkspaceId(manifest["id"].clone()),
            drafts: Document(doc["composerDrafts"].clone()),
            revision: None,
            unresolved: None,
            waiting: None,
            moved: None,
        }
    }
}

pub(super) fn revision(value: Node) -> Option<String> {
    value.as_str().map(str::to_owned)
}

record!(Conflict {
    revision: Option<String> => "draftRevision",
    draft: Option<Document> => "currentDraft",
});

pub(super) fn conflict(current: Node, draft: &Node) -> Node {
    Conflict {
        revision: revision(current),
        draft: (!draft.is_null()).then(|| Document(draft.clone())),
    }
    .write()
}

#[test]
fn configuration_workspace_state() {
    let path = &probe::listed("/:param/studio-ui-state");
    let limits = json!({"readBytes":super::READ_LIMIT,"writeBudgetBytes":super::WRITE_BUDGET,
        "drafts":super::MAX_DRAFTS,"files":super::MAX_DRAFT_FILES,"unsentBytes":super::MAX_UNSENT_BYTES});
    probe::export(
        path,
        "GET",
        Node::Null,
        Drafts::schema(),
        json!([400, 409, 500]),
        limits.clone(),
    );
    probe::export(
        path,
        "PATCH",
        json!({
            "type":"object","required":["conversationId","composerDraft"],"properties":{
                "conversationId":String::schema(),"composerDraft":Option::<Document>::schema(),
                "expectedDraftRevision":Option::<String>::schema(),"moveWaitingEditFrom":Document::schema()
            }
        }),
        Drafts::schema(),
        json!([400,500,
            {"status":409,"code":super::full().code},
            {"status":409,"code":super::draft_changed().code,"optionalDetails":Conflict::schema()}
        ]),
        limits,
    );

    let manifest = json!({"id":"workspace"});
    let doc = json!({"composerDrafts":{"a":{"body":"draft"}}});
    let base = || Drafts::new(&manifest, &doc);
    let mut total = probe::verify_message("drafts", Drafts::schema, || base().write(), 3);
    total += probe::verify_message(
        "drafts.read",
        Drafts::schema,
        || {
            let mut value = base();
            value.revision = Some(None);
            value.unresolved = Some(vec!["a".into()]);
            value.waiting = Some(Flag);
            value.write()
        },
        6,
    );
    total += probe::verify_message(
        "drafts.write",
        Drafts::schema,
        || {
            let mut value = base();
            value.revision = Some(revision(super::draft_revision(&doc, &Node::Null, "a")));
            value.moved = Some(Flag);
            value.write()
        },
        5,
    );
    let route =
        crate::http::route_for("/api/codevalanche/workspaces/workspace/studio-ui-state").unwrap();
    for current in [Node::Null, doc["composerDrafts"]["a"].clone()] {
        let details = || conflict(Node::Null, &current);
        total += probe::verify_message("drafts.conflict", Conflict::schema, details, 2);
        let response = crate::http::route_error_response(
            &route,
            "PATCH",
            super::draft_changed().with_details(details()),
        );
        assert_eq!(response.status, 409);
        assert_eq!(response.body["code"], "studio_composer_draft_conflict");
        assert_eq!(response.body.get("currentDraft"), Some(&current));
        assert_eq!(response.body.get("draftRevision"), Some(&Node::Null));
    }
    for error in [
        super::draft_changed as fn() -> crate::ProjectsError,
        super::full,
    ] {
        total += probe::verify_status(
            || {
                let frame = crate::http::route_error_response(&route, "PATCH", error());
                json!({"status":frame.status,"body":frame.body})
            },
            409,
            "status",
        );
    }
    assert_eq!(total, 56);
}
