use super::*;

#[path = "agents_tools_preview_start_tests.rs"]
mod start;

fn app(root: &Path) {
    fs::create_dir_all(root).unwrap();
    fs::write(
        root.join("package.json"),
        r#"{"private":true,"scripts":{"dev":"vite"},"devDependencies":{"vite":"^7.0.0"}}"#,
    )
    .unwrap();
    fs::write(root.join("index.html"), "<main>OTHER APP</main>").unwrap();
    assert_eq!(locate_project(root).unwrap(), (None, "workspace"));
}

fn with_markup(root: &Path, tags: &str) {
    fs::write(root.join("active.js"), "document.title = 'CURRENT ROOT'").unwrap();
    fs::write(root.join("copy.js"), "document.title = 'WRONG COPY'").unwrap();
    fs::write(
        root.join("index.html"),
        format!("<!doctype html><meta charset=utf-8><main>ROOT</main>{tags}"),
    )
    .unwrap();
}

#[test]
fn the_active_document_takes_precedence_over_a_nested_demo() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    app(&root.join("demo"));
    for prefix in [
        "",
        r#"<!-- <script src="retired.js"></script> -->"#,
        r#"<script>const text = '<link rel="icon" href="retired.ico">'</script>"#,
        r#"<template><script src="retired.js"></script></template>"#,
        r#"<textarea><script src="retired.js"></script></textarea>"#,
    ] {
        with_markup(
            root,
            &format!(r#"{prefix}<script src="active.js"></script>"#),
        );
        assert_eq!(locate_project(root).unwrap(), (None, "static"), "{prefix}");
    }
}

#[test]
fn only_actual_attributes_identify_assets() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    for tag in [
        r#"<script src="missing.js" data-src="copy.js"></script>"#,
        r#"<script data-src="copy.js" src="missing.js"></script>"#,
        r#"<script title=">" SRC="missing.js"></script>"#,
        r#"<link data-href="copy.js" href="missing.css" rel="stylesheet">"#,
        r#"<link href="missing.css" data-rel="ignore" rel="alternate stylesheet">"#,
    ] {
        with_markup(root, tag);
        assert!(!static_preview_ready(root).unwrap(), "{tag}");
    }
    for tag in [
        r#"<script data-src="missing.js" src="active.js"></script>"#,
        r#"<link data-rel="icon" href="missing.png">"#,
        r#"<script src="active&#46;js"></script>"#,
    ] {
        with_markup(root, tag);
        assert!(static_preview_ready(root).unwrap(), "{tag}");
    }
}

#[test]
fn relative_assets_use_the_first_base_href() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    with_markup(
        root,
        r#"<base href="app/"><script src="active.js"></script>"#,
    );
    assert!(!static_preview_ready(root).unwrap());
    fs::create_dir(root.join("app")).unwrap();
    fs::write(root.join("app/only.js"), "1").unwrap();
    with_markup(
        root,
        r#"<base target="_self"><base href="app/page"><base href="other/">
           <script src="only.js?v=1"></script><script src="/active.js"></script>"#,
    );
    assert!(static_preview_ready(root).unwrap());
}

fn container(root: &Path) {
    fs::write(
        root.join("products/package.json"),
        r#"{"private":true,"workspaces":["shop"]}"#,
    )
    .unwrap();
}

#[test]
fn a_package_without_a_launcher_does_not_hide_the_only_app() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    app(&root.join("products/shop"));
    for stage in ["without", "with"] {
        if stage == "with" {
            container(root);
        }
        let (nested, mode) = locate_project(root).unwrap();
        assert_eq!(mode, "workspace");
        assert_eq!(nested.unwrap().1, "products/shop");
    }
}

#[test]
fn a_package_without_a_launcher_cannot_resolve_ambiguity() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    app(&root.join("demo"));
    app(&root.join("products/shop"));
    for stage in ["without", "with"] {
        if stage == "with" {
            container(root);
        }
        let error = locate_project(root).unwrap_err();
        assert!(
            error.starts_with("preview_project_root_ambiguous:"),
            "{error}"
        );
        assert!(error.contains("demo, products/shop"), "{error}");
    }
}

#[test]
fn a_runnable_package_is_a_boundary_and_the_scan_stays_bounded() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    app(&root.join("outer"));
    for relative in [
        "outer/demo",
        "node_modules/demo",
        ".cache/site",
        "a/b/c/d/site",
    ] {
        app(&root.join(relative));
    }
    assert_eq!(locate_project(root).unwrap().0.unwrap().1, "outer");
    for i in 0..300 {
        fs::create_dir(root.join(format!("dir-{i}"))).unwrap();
    }
    assert!(locate_project(root)
        .unwrap_err()
        .starts_with("preview_project_scan_limit:"));
}
