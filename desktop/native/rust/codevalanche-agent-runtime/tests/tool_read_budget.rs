use codevalanche_agent_runtime::workspace::tools;
use codevalanche_projects::{registry, search, ProjectsContext};
use serde_json::{json, Value};
use std::collections::BTreeMap;

#[cfg(windows)]
#[path = "../../codevalanche-projects/tests/support/read_bytes.rs"]
mod io_cost;

#[test]
fn bounded_tool_reads_match_the_full_inventory() {
    let dir = tempfile::tempdir().unwrap();
    let ctx = ProjectsContext {
        storage_root: dir.path().join("projects"),
        profile_dir: dir.path().join("profile"),
        home_dir: dir.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: "2026-10-29T00:00:00.000Z".into(),
        authorization: None,
    };
    std::fs::create_dir_all(&ctx.home_dir).unwrap();
    let manifest = &registry::handle(
        &ctx,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name":"Fixture"}),
    )
    .unwrap()["workspace"];
    let root = ctx.root(manifest).unwrap();
    // At exactly the sniff limit, the entire file is already in memory.
    for i in 0..128 {
        std::fs::write(root.join(format!("tiny{i:03}.txt")), "x".repeat(1024)).unwrap();
    }
    std::fs::write(root.join("z.txt"), "€\r\ntiny-target").unwrap();
    #[cfg(windows)]
    let before = io_cost::read_bytes();
    let result = tools::invoke(
        &ctx, manifest, "search_codebase", &json!({"query":"tiny-target"}),
    ).unwrap();
    #[cfg(windows)]
    let small_bytes = io_cost::read_bytes() - before;
    assert_eq!(result["data"]["results"][0]["path"], "z.txt");
    assert_eq!(result["data"]["results"][0]["lineNumber"], 2);
    #[cfg(windows)]
    {
        eprintln!("small search {} ms {small_bytes} bytes", result["durationMs"]);
        assert!(small_bytes < 190 * 1024);
    }
    let text = "find-me\r\nαβγ\r\n".repeat(8192);
    for i in 0..64 {
        std::fs::write(root.join(format!("find-me-{i}.txt")), &text).unwrap();
    }
    let full = search::inventory_entries(&root, None).unwrap();
    let rows = full
        .iter()
        .filter_map(|f| {
            f.content
                .as_ref()
                .map(|s| json!({"path":f.path,"content":s}))
        })
        .collect::<Vec<Value>>();
    let mut bytes = vec![];
    for (name, input) in [
        (
            "list_files",
            json!({"maxFiles":3,"includeContentPreview":true}),
        ),
        ("search_codebase", json!({"query":"find-me","maxResults":5})),
    ] {
        let expected = if name == "list_files" {
            tools::list_inventory(&rows, &input).unwrap()
        } else {
            tools::search_inventory(&full, &input).unwrap()
        };
        #[cfg(windows)]
        let before = io_cost::read_bytes();
        let invocation = tools::invoke(&ctx, manifest, name, &input).unwrap();
        #[cfg(windows)]
        bytes.push(io_cost::read_bytes() - before);
        eprintln!("{name} {} ms {bytes:?}", invocation["durationMs"]);
        assert_eq!(invocation["status"], "success", "{invocation}");
        assert_eq!(invocation["data"], expected["payload"]);
    }
    assert!(
        bytes.iter().all(|n: &u64| *n < 1024 * 1024),
        "{bytes:?} bytes"
    );
    // Path hits precede content. Line hits are interleaved by rank, then
    // sorted by the original path, including UTF-8 and CRLF subjects.
    for (name, body) in [
        ("order-b.txt", "Ωmatch\nΩmatch"),
        ("order-a.txt", "alpha\r\nΩmatch 1\r\nΩmatch 2"),
        ("Ωmatch.bin", "not text"),
        (".env.Ωmatch", "protected"),
    ] {
        std::fs::write(root.join(name), body).unwrap();
    }
    let invocation = tools::invoke(
        &ctx, manifest, "search_codebase", &json!({"query":"ωmatch","maxResults":4}),
    ).unwrap();
    let hits: Vec<_> = invocation["data"]["results"].as_array().unwrap().iter()
        .map(|hit| (hit["path"].as_str().unwrap(), hit["lineNumber"].as_u64().unwrap()))
        .collect();
    assert_eq!(hits, [("Ωmatch.bin", 1), ("order-a.txt", 2), ("order-b.txt", 1), ("order-a.txt", 3)]);
}
