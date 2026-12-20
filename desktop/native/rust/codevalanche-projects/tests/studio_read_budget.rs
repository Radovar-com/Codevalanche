use codevalanche_projects::{studio, ProjectsContext};
use serde_json::json;
use std::time::Instant;

#[cfg(windows)]
#[path = "support/read_bytes.rs"]
mod io_cost;

#[test]
fn studio_stops_at_the_end_of_the_brief_and_keeps_route_order() {
    let dir = tempfile::tempdir().unwrap();
    let ctx = ProjectsContext {
        storage_root: dir.path().join("projects"),
        profile_dir: dir.path().join("profile"),
        home_dir: dir.path().join("home"),
        tenant_id: "fixture".into(),
        owner_id: "owner".into(),
        now: "2026-10-28T00:00:00.000Z".into(),
        authorization: None,
    };
    let root = ctx.workspace_dir("fixture").unwrap();
    for folder in ["app", "docs", ".creator"] {
        std::fs::create_dir_all(root.join(folder)).unwrap();
    }
    let manifest =
        json!({"rootDir":root, "id":"fixture", "name":"File test", "gitManagement":"codevalanche"});
    for i in 0..310 {
        std::fs::write(root.join(format!("app/example-{i}.ts")), "text").unwrap();
    }
    std::fs::write(root.join("app/route.ts"), "route").unwrap();
    std::fs::write(root.join("app/page.tsx"), "page").unwrap();
    let document = format!(
        "intro\r\n## Project Brief\r\nPlan α\r\nPart B\r\n## Notes\r\n{}",
        "x".repeat(8 * 1024 * 1024)
    );
    std::fs::write(root.join("docs/codevalanche-intake.md"), document).unwrap();
    #[cfg(windows)]
    let before = io_cost::read_bytes();
    let mut samples = vec![];
    for _ in 0..3 {
        let start = Instant::now();
        let details = studio::read_files(&ctx, &manifest, None).unwrap();
        samples.push(start.elapsed().as_millis());
        assert_eq!(details["selectedPath"], "app/page.tsx");
        assert_eq!(details["selectedFileContent"], "page");
        assert_eq!(
            details["intakeReport"]["brief"]["value"],
            "Plan α\r\nPart B"
        );
        assert_eq!(
            details["intakeReport"]["currentProjectShape"]["routeFiles"],
            json!(["app/page.tsx", "app/route.ts"])
        );
    }
    #[cfg(windows)]
    {
        let bytes = (io_cost::read_bytes() - before) / 3;
        eprintln!("Studio 312 app files: {samples:?} ms, {bytes} bytes/read");
        assert!(bytes < 128 * 1024);
    }
}
