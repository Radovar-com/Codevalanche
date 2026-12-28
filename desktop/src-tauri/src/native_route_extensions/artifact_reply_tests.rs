//! Mutate one SerializeMap call at a time in the actual extension writers.
use super::*;
use super::super::{failure, page_saved, read_reply, write_reply, ExtensionResponse};
use super::super::super::artifact_versions;
use std::cell::Cell;

thread_local! {
    static FAULT: Cell<Option<(usize, u8)>> = const { Cell::new(None) };
    static NEXT: Cell<usize> = const { Cell::new(0) };
}

pub(super) fn writing(_: &'static str) -> Option<u8> {
    let n = NEXT.get();
    NEXT.set(n + 1);
    FAULT.get().filter(|(index, mode)| *index == n && *mode < 3).map(|p| p.1)
}

pub(crate) fn status(original: u16) -> u16 {
    if FAULT.get() == Some((0, 3)) { 503 } else { original }
}

fn emit(writer: &dyn Fn() -> ExtensionResponse, fault: Option<(usize, u8)>) -> (u16, Value, usize) {
    struct Reset;
    impl Drop for Reset { fn drop(&mut self) { FAULT.set(None); } }
    let _reset = Reset;
    NEXT.set(0);
    FAULT.set(fault);
    let response = writer();
    (response.status, serde_json::from_slice(&response.body).unwrap(), NEXT.get())
}

fn exercise(name: &str, expected: u16, count: usize, writer: impl Fn() -> ExtensionResponse) -> usize {
    let (status, body, writes) = emit(&writer, None);
    assert_eq!((status, writes), (expected, count), "{name}");
    let mut changes = vec![];
    for index in 0..writes {
        for mode in 0..3 {
            let (after_status, after, _) = emit(&writer, Some((index, mode)));
            assert_eq!(after_status, status);
            assert_ne!(after, body, "{name} {index}/{mode} inactive");
            changes.push(json!([index, mode, after_status, after]));
        }
    }
    let (after_status, after, _) = emit(&writer, Some((0, 3)));
    assert_ne!(status, after_status);
    assert_eq!(body, after);
    changes.push(json!([0, 3, after_status, after]));
    let sample = json!({"name":name,"status":status,"body":body,"writes":writes,"changes":changes});
    println!("\nCV_ARTIFACT_SAMPLE {sample}");
    writes * 3 + 1
}

#[test]
fn export_workspace_artifact_replies() {
    println!("\nCV_ARTIFACT_CONTRACT {}", projection());
    let mut total = 0;
    total += exercise("ArtifactList", 200, 15, || read_reply(ArtifactList {
        ok: Flag, workspace_id: "ws".into(), can_open_externally: true,
        documents: vec![ArtifactRow {
            path:"a.html".into(), conversation_id:"c".into(), agent:"agent".into(),
            created_at:"then".into(), from_agent_copy:Omit(Some(true)),
            missing:false, modified_at:None, size:12,
        }],
        pages_at_limit:Omit(Some(false)), pages:Omit(Some(vec![])), boards:Omit(Some(vec![])),
    }));
    // Every field at once, so each writer is exercised: a real answer holds `unchanged` or `documents`.
    total += exercise("RecordedMedia", 200, 13, || read_reply(RecordedMedia {
        ok: Flag, workspace_id: "ws".into(), media_revision:Omit(Some("r".into())), unchanged:Omit(Some(Flag)),
        documents: Omit(Some(vec![ArtifactRow {
            path:"a.png".into(), conversation_id:"c".into(), agent:"agent".into(),
            created_at:"then".into(), from_agent_copy:Omit(Some(true)),
            missing:false, modified_at:None, size:12,
        }])),
    }));
    total += exercise("ArtifactDocument", 200, 12, || read_reply(ArtifactDocument {
        ok:Flag, workspace_id:"ws".into(), can_open_externally:true,
        document: ArtifactFile {
            path:"a.html".into(), kind:"html".into(), title:"a.html".into(), missing:false,
            modified_at:None, size:12, content:Some("source".into()), html:Omit(Some("preview".into())),
        },
    }));
    total += exercise("PageSource", 200, 4, || read_reply(PageSource {
        ok:Flag, workspace_id:"ws".into(), path:"a.html".into(), source:"HTML".into(),
    }));
    total += exercise("ArtifactOpened", 200, 1, || write_reply(ArtifactOpened { ok:Flag }));
    total += exercise("ArtifactFailure", 400, 2, || failure(400, "artifact_path_refused", true));
    total += exercise("PageAction", 200, 3, || write_reply(PageAction {
        ok:Flag, workspace_id:"ws".into(), page_id:"p".into(),
    }));
    total += exercise("PageSaved", 200, 4, || page_saved("ws", Echo::Current("p".into()), &json!({"version":3})));
    total += exercise("FileHistory", 200, 17, || artifact_versions::answer(FileHistory {
        ok:Flag, workspace_id:"ws".into(), path:"a.html".into(), conversation_id:Some("c".into()),
        from_agent_copy:true, missing:false, size:Some(12), modified_at_ms:Some(42),
        current:Some("a".repeat(64)), history_unread:false,
        versions:vec![FileRevision { digest:"a".repeat(64), at_ms:-1, turn:None }],
        asked:Some(FileQuestion { text:Some("show".into()), message_id:Echo::Current(Some("m".into())) }),
    }));
    total += exercise("FileRestored", 200, 2, || artifact_versions::answer(FileRestored {
        ok:Flag, current:"b".repeat(64),
    }));
    total += exercise("PageCapture", 200, 7, || super::super::answer(200, json!(PageCapture {
        ok:Flag, workspace_id:"ws".into(), page_id:"p".into(), version:3,
        width:640, height:480, png:"iVBORw0KGgo".into(),
    }), false));
    assert_eq!(total, 251);
}

#[test]
fn old_owner_values_and_absent_fields_keep_their_representation() {
    let old = page_saved("ws", Echo::from_owner(&Value::Null), &json!({"version":"2"}));
    assert_eq!(serde_json::from_slice::<Value>(&old.body).unwrap(),
        json!({"ok":true,"workspaceId":"ws","pageId":null,"version":"2"}));
    let row = ArtifactRow {
        path:"a.md".into(), conversation_id:"".into(), agent:"".into(), created_at:"".into(),
        from_agent_copy:Omit(None), missing:true, modified_at:None, size:0,
    };
    let body = json!(row);
    assert_eq!(body.get("modifiedAt"), Some(&Value::Null));
    assert!(body.get("fromAgentCopy").is_none());
}
