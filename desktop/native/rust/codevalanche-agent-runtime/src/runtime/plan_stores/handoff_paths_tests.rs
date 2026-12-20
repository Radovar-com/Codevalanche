use super::*;
use serde_json::json;

fn stream(content: Value) -> Value {
    json!({"kind": "stream_json", "content": content.to_string()})
}

#[test]
fn unified_diff_paths_strip_one_component_and_keep_renames_whole() {
    let diff = [
        "diff --git a/src/a.ts b/src/a.ts",
        "--- a/src/a.ts",
        "+++ b/src/a.ts",
        "@@ -1 +1 @@",
        "-old",
        "+new",
        "diff --git \"a/src/sp\\303\\244ce.ts\" \"b/src/sp\\303\\244ce.ts\"",
        "--- /dev/null",
        "+++ \"b/src/sp\\303\\244ce.ts\"",
        "diff --git a/lib/old.ts b/lib/new.ts",
        "similarity index 90%",
        "rename from lib/old.ts",
        "rename to lib/new.ts",
    ]
    .join("\n");
    let state = json!({"toolCalls": [{"output": {"diffArtifact": {"content": diff}}}]});
    assert_eq!(
        changed_paths(&state, "/w"),
        ["src/a.ts", "src/späce.ts", "lib/old.ts", "lib/new.ts"]
    );
}

#[test]
fn every_source_in_node_order_deduped_then_filtered() {
    let state = json!({
        "toolCalls": [
            {"output": {
                "diffArtifact": {"content": "diff --git a/app/x.ts b/app/x.ts\n", "omittedCreatedPaths": ["app/new.ts", "app/x.ts"]},
                "workspaceWriteSafety": {
                    "createdPaths": ["c.ts"], "rewrittenPaths": ["r.ts", ".env"],
                    "deletedPaths": ["d.ts"], "deletedTrackedPaths": ["dt.ts", ".git/config"]
                }
            }},
            {"capabilityId": "fs.write_file", "status": "resolved", "input": {"path": "/w/native.ts"}},
            {"capabilityId": "fs.edit_file", "status": "rejected", "input": {"path": "/w/rejected.ts"}},
            {"output": {"workspaceWriteSafety": {"createdPaths": ["c.ts", "late.ts"]}}}
        ],
        "externalDiffDecisions": [{"changedPaths": ["ext.ts", "r.ts", "secrets/k.txt"]}],
        "evidence": []
    });
    assert_eq!(
        changed_paths(&state, "/w"),
        [
            "app/x.ts",
            "app/new.ts",
            "c.ts",
            "r.ts",
            "d.ts",
            "dt.ts",
            "late.ts",
            "ext.ts",
            "native.ts"
        ]
    );
}

#[test]
fn guarded_and_unsafe_paths_are_filtered_out() {
    let state = json!({"externalDiffDecisions": [{"changedPaths": [
        ".env", ".env.local", "pkg/.env.example", "pkg/.env.example/x", ".git/HEAD", "a/.creator/s.json",
        "id_rsa", "cert.pem", "/abs.ts", "../up.ts", "a:b.ts", "con.txt", "x%2e.ts", "", "  ", "ok.ts"
    ]}]});
    assert_eq!(changed_paths(&state, ""), ["pkg/.env.example", "ok.ts"]);
}

#[test]
fn recorded_codex_claude_and_cut_lines() {
    let codex = json!({
        "schema": "codevalanche.harness_semantic_event.v1", "harnessId": "codex", "eventType": "item/completed",
        "raw": {"item": {"type": "fileChange", "status": "completed", "changes": [
            {"path": "/W/src/edited.ts", "kind": {"type": "update"}},
            {"path": "/w/src/from.ts", "kind": {"type": "update", "move_path": "/w/src/to.ts"}},
            {"path": "/elsewhere/x.ts", "kind": "add"}
        ]}}
    });
    let codex_failed = json!({
        "schema": "codevalanche.harness_semantic_event.v1", "harnessId": "codex", "eventType": "item.completed",
        "raw": {"item": {"type": "file_change", "status": "failed", "changes": [{"path": "/w/failed.ts", "kind": "add"}]}}
    });
    let codex_cut = "{\"schema\":\"creator.harness_semantic_event.v1\",\"harnessId\":\"codex\",\"eventType\":\"item/completed\",\"raw\":{\"item\":{\"type\":\"fileChange\",\"changes\":[{\"path\":\"/w/cut\\u00e9.ts\",\"diff\":\"API_KEY=[RED";
    let claude_use = json!({"type": "assistant", "message": {"content": [
        {"type": "tool_use", "id": "t1", "name": "Write", "input": {"file_path": "/w/claude.ts"}},
        {"type": "tool_use", "id": "t2", "name": "Edit", "input": {"file_path": "/w/failed-edit.ts"}},
        {"type": "tool_use", "id": "t3", "name": "Read", "input": {"file_path": "/w/read.ts"}},
        {"type": "tool_use", "id": "t4", "name": "NotebookEdit", "input": {"notebook_path": "/w/nb.ipynb"}}
    ]}});
    let claude_cut_use = "{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"tool_use\",\"id\":\"t5\",\"name\":\"MultiEdit\",\"input\":{\"file_path\":\"/w/multi.ts\",\"edits\":[{\"old";
    let claude_results = json!({"type": "user", "message": {"content": [
        {"type": "tool_result", "tool_use_id": "t1"},
        {"type": "tool_result", "tool_use_id": "t2", "is_error": true},
        {"type": "tool_result", "tool_use_id": "t3"},
        {"type": "tool_result", "tool_use_id": "t5"},
        {"type": "tool_result", "tool_use_id": "t4", "is_error": false}
    ]}});
    let state = json!({
        "toolCalls": [{"capabilityId": "fs.edit_file", "status": "resolved", "input": {"path": " ./src/edited.ts "}}],
        "evidence": [
            stream(codex), stream(codex_failed),
            {"kind": "stream_json", "content": codex_cut},
            {"kind": "artifact", "content": claude_use.to_string()},
            stream(claude_use), {"kind": "stream_json", "content": claude_cut_use},
            stream(claude_results)
        ]
    });
    assert_eq!(
        changed_paths(&state, "/w/"),
        [
            "src/edited.ts",
            "src/from.ts",
            "src/to.ts",
            "cuté.ts",
            "claude.ts",
            "multi.ts",
            "nb.ipynb"
        ]
    );
}

#[test]
fn recorded_paths_outside_the_root_are_dropped() {
    let calls = [
        json!({"capabilityId": "fs.write_file", "status": "resolved", "input": {"path": "C:\\w\\in.ts"}}),
        json!({"capabilityId": "fs.write_file", "status": "resolved", "input": {"path": "C:\\other\\out.ts"}}),
        json!({"capabilityId": "fs.write_file", "status": "resolved", "input": {"path": "C:\\w"}}),
        json!({"capabilityId": "fs.write_file", "status": "resolved", "input": {"path": "rel/../x.ts"}}),
        json!({"capabilityId": "fs.write_file", "status": "resolved", "input": {"path": "./././rel/y.ts"}}),
    ];
    assert_eq!(
        recorded_file_change_paths(&[], &calls, "C:\\w\\"),
        ["in.ts", "rel/y.ts"]
    );
    assert_eq!(
        recorded_file_change_paths(&[], &calls[4..], ""),
        ["rel/y.ts"]
    );
}

#[test]
fn recorded_list_stops_at_its_limit() {
    let calls: Vec<Value> = (0..502)
        .map(|i| json!({"capabilityId": "fs.write_file", "status": "resolved", "input": {"path": format!("f{i}.ts")}}))
        .collect();
    let paths = recorded_file_change_paths(&[], &calls, "");
    assert_eq!(paths.len(), 500);
    assert_eq!(paths.last().map(String::as_str), Some("f499.ts"));
}

/// COR-F (execuție 36): the app's canonical root (`\\?\C:\…`) and the path a
/// Codex fileChange names (`C:\…`, another letter case) are the same folder;
/// a path outside the folder still never counts.
#[test]
fn a_verbatim_root_and_a_differently_cased_path_name_the_same_project_file() {
    let change = |path: &str| {
        stream(json!({
            "schema": "codevalanche.harness_semantic_event.v1", "harnessId": "codex", "eventType": "item/completed",
            "raw": {"type": "item/completed", "item": {"type": "fileChange", "status": "completed",
                "changes": [{"diff": "", "kind": {"type": "add"}, "path": path}]}}
        }))
    };
    let state = json!({"evidence": [
        change(r"C:\Users\Owner\Live\Projects\CORT-B\raport.pdf"),
        change(r"\\?\c:\users\owner\live\projects\cort-b\sub\note.md"),
        change(r"C:\Users\Owner\Live\Projects\CORT-B-other\secret.pdf"),
        change(r"C:\Users\Owner\Live\Projects\CORT-B\..\escape.pdf"),
    ]});
    for root in [r"\\?\C:\Users\owner\live\projects\CORT-B", r"c:\users\OWNER\Live\Projects\CORT-B\"] {
        assert_eq!(changed_paths(&state, root), ["raport.pdf", "sub/note.md"], "root {root}");
    }
    let unc = json!({"evidence": [change(r"\\server\share\proj\a.txt")]});
    assert_eq!(changed_paths(&unc, r"\\?\UNC\server\share\proj"), ["a.txt"]);
}
