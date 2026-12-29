use super::*;
use std::cell::Cell;

thread_local! {
    static FAULT: Cell<Option<(usize, u8)>> = const { Cell::new(None) };
    static NEXT: Cell<usize> = const { Cell::new(0) };
}

pub(super) fn writing() -> Option<u8> {
    let n = NEXT.get();
    NEXT.set(n + 1);
    FAULT.get().filter(|(index, _)| *index == n).map(|p| p.1)
}

fn emit(writer: &dyn Fn() -> Value, fault: Option<(usize, u8)>) -> (Value, usize) {
    struct Reset;
    impl Drop for Reset { fn drop(&mut self) { FAULT.set(None); } }
    let _reset = Reset;
    NEXT.set(0);
    FAULT.set(fault);
    (writer(), NEXT.get())
}

fn exercise<T: Wire>(count: usize, expected: Value, writer: impl Fn() -> Value) -> usize {
    let (body, writes) = emit(&writer, None);
    assert_eq!(body, expected);
    assert_eq!(writes, count);
    let mut changes = vec![];
    for index in 0..writes {
        for mode in 0..3 {
            let (changed, calls) = emit(&writer, Some((index, mode)));
            assert_eq!(calls, count);
            assert_ne!(changed, body, "{index}/{mode} inactive");
            changes.push(json!([index, mode, changed]));
        }
    }
    let sample = json!({"schema":T::schema(),"body":body,"writes":writes,"changes":changes});
    println!("\nCV_PAGE_OWNER {sample}");
    writes * 3
}

const ID: &str = "00000000-0000-4000-8000-000000000001";
const TIME: &str = "2026-01-01T10:00:00Z";

fn board() -> Board {
    serde_json::from_value(json!({
        "boardId":"board","title":"Board","version":2,
        "frames":[{"pageId":ID,"version":2,"x":1.0,"y":1.0,"width":200.0,"height":120.0,
            "name":"Page","locked":false,"previousVersion":1,"agentChanged":true}],
        "notes":[{"id":"note","x":2.0,"y":2.0,"text":"Text","kind":"note"}],
        "chosen":ID,"createdByRunId":"run","createdBy":{"agent":"a","conversationId":"c"},"link":"link"
    })).unwrap()
}

fn page() -> Page {
    serde_json::from_value(json!({
        "pageId":ID,"kind":"html","projectId":"ws","title":"Title","createdAt":TIME,
        "createdBy":{"conversationId":"c","agent":"a"},"createdByRunId":"run",
        "source":{"kind":"file"},"latestVersion":2,
        "versions":[{"version":2,"at":TIME,"by":{"kind":"person"},"summary":null,"bytes":8,
            "sha256":"a".repeat(64),"checks":{"ok":true}}]
    })).unwrap()
}

fn threads() -> Vec<Thread> {
    serde_json::from_value(json!([{
        "id":"th","pageId":ID,"tag":"p","status":"resolved","resolvedBy":"person",
        "sent":{"at":TIME,"conversationId":"c","turnId":"turn"},
        "anchor":{"version":2,"anchorId":"anchor","selector":"p","quote":null,"prefix":null,
            "suffix":null,"elementText":"A","htmlExcerpt":"<p>A</p>"},
        "additionalAnchors":[{"tag":"h1","anchor":{"version":2,"anchorId":"title","selector":"h1","quote":null,
            "prefix":null,"suffix":null,"elementText":"B","htmlExcerpt":"<h1>B</h1>"}}],
        "comments":[{"id":"cm","author":"agent","agentLabel":"A","text":"Reply","at":TIME}]
    }])).unwrap()
}

#[test]
fn export_page_owner_replies() {
    let id = Uuid::parse_str(ID).unwrap();
    // The oracle uses the original serde owners, independent of the HTTP projection.
    let mut total = exercise::<PageDetail>(25, json!({
        "ok":true,"workspaceId":"ws","pageId":id,"version":2,"source":"<p>A</p>","page":page()
    }), || PageDetail {
        ok:Yes, workspace_id:"ws".into(), page_id:id, version:2, source:"<p>A</p>".into(), page:page(),
    }.body());
    total += exercise::<BoardDetail>(30, json!({
        "ok":true,"workspaceId":"ws","board":board(),"versions":[1,2]
    }), || BoardDetail {
        ok:Yes, workspace_id:"ws".into(), board:board(), versions:vec![1,2],
    }.body());
    total += exercise::<BoardSaved>(29, json!({
        "ok":true,"workspaceId":"ws","board":board()
    }), || BoardSaved {
        ok:Yes, workspace_id:"ws".into(), board:board(),
    }.body());
    total += exercise::<ThreadList>(39, json!({
        "ok":true,"pageId":id,"latestVersion":2,"threads":threads()
    }), || ThreadList {
        ok:Yes, page_id:id, latest_version:2, threads:threads(),
    }.body());
    total += exercise::<ThreadAction>(38, json!({
        "ok":true,"pageId":id,"threads":threads()
    }), || ThreadAction {
        ok:Yes, page_id:id, threads:threads(),
    }.body());
    assert_eq!(total, 483);
}

#[test]
fn absent_and_nullable_fields_match_the_historical_owners() {
    let mut p = page();
    p.created_by_run_id = None;
    p.created_by.conversation_id = None;
    p.versions[0].checks = None;
    assert_eq!(p.wire(), json!(p));
    let mut t = threads();
    t[0].sent = None;
    t[0].resolved_by = None;
    t[0].comments[0].agent_label = None;
    t[0].additional_anchors.clear();
    assert_eq!(t.wire(), json!(t));
    let b: Board = serde_json::from_value(json!({
        "boardId":"board","title":"B","version":1,"notes":[],
        "frames":[{"pageId":ID,"x":0.0,"y":0.0,"width":640.0,"height":480.0,"name":"P","locked":true}]
    })).unwrap();
    assert_eq!(b.wire(), json!(b));
}
