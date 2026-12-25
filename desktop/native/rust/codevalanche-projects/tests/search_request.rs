//! Public GET and the lower-level schema deliberately accept different number spellings.
use codevalanche_projects::{
    search, snapshots::sha256, ProjectsContext, ProjectsError, ProjectsResult,
};
use serde_json::{json, Value};
use std::collections::BTreeMap;

type Query = BTreeMap<String, String>;

fn query(fields: &[(&str, &str)]) -> Query {
    fields
        .iter()
        .map(|(key, value)| (key.to_string(), value.to_string()))
        .collect()
}

fn get(root: &std::path::Path, q: &Query) -> ProjectsResult<Value> {
    let ctx = ProjectsContext {
        storage_root: root.join("projects"),
        profile_dir: root.join("profile"),
        home_dir: root.join("home"),
        tenant_id: "fixture".into(),
        owner_id: "owner".into(),
        now: "2026-10-28T00:00:00.000Z".into(),
        authorization: None,
    };
    let manifest = json!({"rootDir":root, "id":"fixture"});
    let result = search::handle(&ctx, &manifest, "GET", "", q, &Value::Null);
    // Compare complete wire values across builds without logging the fixture contents.
    let wire = match &result {
        Ok(value) => value.to_string(),
        Err(e) => json!([e.status, e.code, e.message, e.details]).to_string(),
    };
    eprintln!(
        "GET {} {}",
        sha256(serde_json::to_vec(q).unwrap()),
        sha256(wire)
    );
    result.map(|mut response| response["report"].take())
}

fn generic(error: ProjectsError) {
    assert_eq!(error.status, 400);
    assert_eq!(error.code, "search_request_invalid");
    assert_eq!(error.message, "Invalid workspace search request");
    assert_eq!(error.details, None);
}

#[test]
fn search_request_number_syntax_and_detailed_refusals() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    std::fs::write(root.join("a.txt"), "a a a").unwrap();
    for (field, cap) in [("maxMatches", 500), ("maxMatchesPerFile", 50)] {
        let with = |s: &str| query(&[("query", "a"), (field, s)]);
        for (raw, count) in [("1", 1), ("+2", 2), ("0003", 3)] {
            assert_eq!(get(root, &with(raw)).unwrap()["matchCount"], count);
        }
        assert_eq!(get(root, &with(&cap.to_string())).unwrap()["matchCount"], 3);
        for raw in ["1.0", "1e1", "+1.0", "10.", "0.1e1", "1.00000000000000001"] {
            let q = with(raw);
            search::validation::get(&q, &[], &[]).unwrap();
            generic(get(root, &q).unwrap_err());
        }
        for (raw, code) in [
            ("0", "too_small"),
            ("-1", "too_small"),
            ("-0", "too_small"),
            ("", "too_small"),
            (" \t", "too_small"),
            ("\u{2003}", "too_small"),
            ("1e-999", "too_small"),
            ("1.5", "invalid_type"),
            ("-0.5", "invalid_type"),
            ("NaN", "invalid_type"),
            ("inf", "invalid_type"),
            ("1e999", "invalid_type"),
            (" 1", "invalid_type"),
            ("1 ", "invalid_type"),
            ("١", "invalid_type"),
            ("18446744073709551616", "too_big"),
            ("1e2#", "invalid_type"),
            (&(cap + 1).to_string(), "too_big"),
        ] {
            let q = with(raw);
            let error = get(root, &q).unwrap_err();
            assert_eq!(error.status, 400);
            assert_eq!(error.code, "");
            assert_eq!(error.message, "Invalid workspace search request");
            let schema = search::validation::get(&q, &[], &[]).unwrap_err();
            assert_eq!(error.details, schema.details, "{q:?}");
            let issues = error.details.unwrap();
            assert_eq!(issues["issues"][0]["path"], json!([field]));
            assert_eq!(issues["issues"][0]["code"], code, "{q:?}");
        }
    }
}

#[test]
fn search_request_refusal_order_and_utf16_boundary() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let astral = "💡".repeat(200);
    for term in [&astral, &"a".repeat(400)] {
        assert_eq!(
            get(root, &query(&[("query", term)])).unwrap()["query"],
            *term
        );
    }
    let long = format!("{astral}a");
    search::validation::get(&query(&[("query", &long)]), &[], &[]).unwrap();
    generic(get(root, &Query::new()).unwrap_err());
    for term in ["", &long, &"a".repeat(401)] {
        let q = query(&[("query", term), ("include", "["), ("maxMatches", "0")]);
        generic(get(root, &q).unwrap_err());
    }
    let mismatch = query(&[
        ("expectedWorkspaceId", "other"),
        ("query", ""),
        ("exclude", "}"),
    ]);
    let error = get(root, &mismatch).unwrap_err();
    assert_eq!(
        (error.status, error.code.as_str()),
        (409, "workspace_authority_mismatch")
    );
    assert_eq!(error.details, Some(json!({"workspaceId":"fixture"})));
    for (field, pattern) in [("include", "{"), ("exclude", "["), ("exclude", "a},b")] {
        let q = query(&[("query", "a"), (field, pattern), ("maxMatches", "0")]);
        let error = get(root, &q).unwrap_err();
        assert_eq!(
            error.message,
            "Invalid glob pattern list: unbalanced braces or character class."
        );
        assert_eq!(error.details, None);
    }
    let q = query(&[
        ("query", "a"),
        ("maxMatches", "1.0"),
        ("maxMatchesPerFile", "51"),
    ]);
    let error = get(root, &q).unwrap_err();
    assert_eq!(
        error.details,
        Some(json!({"issues":[{
            "origin":"number", "code":"too_big", "maximum":50, "inclusive":true,
            "path":["maxMatchesPerFile"], "message":"Too big: expected number to be <=50"
        }]}))
    );
    let pattern = "💡".repeat(241);
    let q = query(&[
        ("query", "a"),
        ("include", &pattern),
        ("exclude", &pattern),
        ("maxMatches", "0"),
        ("maxMatchesPerFile", "abc"),
    ]);
    let issues = get(root, &q).unwrap_err().details.unwrap();
    let paths: Vec<_> = issues["issues"]
        .as_array()
        .unwrap()
        .iter()
        .map(|issue| &issue["path"])
        .collect();
    assert_eq!(
        json!(paths),
        json!([
            ["includePatterns", 0],
            ["excludePatterns", 0],
            ["maxMatches"],
            ["maxMatchesPerFile"]
        ])
    );
    assert_eq!(
        issues["issues"][3],
        json!({"expected":"number","code":"invalid_type","received":"NaN",
        "path":["maxMatchesPerFile"],"message":"Invalid input: expected number, received NaN"})
    );
    let many = (0..21)
        .map(|i| format!("p{i}"))
        .collect::<Vec<_>>()
        .join(",");
    let q = query(&[
        ("query", "a"),
        ("include", &many),
        ("maxMatchesPerFile", "1e1"),
    ]);
    let issues = get(root, &q).unwrap_err().details.unwrap();
    assert_eq!(issues["issues"][0]["maximum"], 20);
    assert_eq!(issues["issues"][0]["path"], json!(["includePatterns"]));
    let q = query(&[
        ("query", "a"),
        ("include", " ,*.{md,txt},[a,b]*, *.{md,txt},,"),
    ]);
    let report = get(root, &q).unwrap();
    assert_eq!(report["includePatterns"], json!(["*.{md,txt}", "[a,b]*"]));
}

#[test]
fn search_request_defaults_flags_filters_and_truncation() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    for i in 0..11 {
        std::fs::write(root.join(format!("p{i}.txt")), "a ".repeat(51)).unwrap();
    }
    let default = get(root, &query(&[("query", "a")])).unwrap();
    assert_eq!(default["matchCount"], 500);
    assert_eq!(default["fileCount"], 10);
    assert_eq!(default["files"][0]["matchCount"], 50);
    assert_eq!(default["truncationReason"], "file_match_cap");
    let explicit = query(&[
        ("query", "a"),
        ("maxMatches", "500"),
        ("maxMatchesPerFile", "50"),
        ("caseSensitive", "true"),
        ("wholeWord", "yes"),
    ]);
    assert_eq!(get(root, &explicit).unwrap(), default);
    std::fs::write(root.join("b.md"), "A xa a a").unwrap();
    let q = query(&[
        ("query", "a"),
        ("caseSensitive", "1"),
        ("wholeWord", "1"),
        ("include", " *.md,*.md, *.txt "),
        ("exclude", "p*.txt"),
        ("maxMatches", "1"),
    ]);
    let report = get(root, &q).unwrap();
    assert_eq!(report["includePatterns"], json!(["*.md", "*.txt"]));
    assert_eq!(report["excludePatterns"], json!(["p*.txt"]));
    assert_eq!(report["files"][0]["path"], "b.md");
    assert_eq!(report["files"][0]["matches"][0]["startOffset"], 5);
    assert_eq!(report["matchCount"], 1);
    assert_eq!(report["truncationReason"], "match_cap");
}

/// "Whole word" in Studio promises whole words, and Replace All acts on what it
/// finds: search, preview, apply and undo all follow the same matches.
#[test]
fn whole_word_replace_all_leaves_words_with_diacritics_alone() {
    const TEXT: &str = "pat pată patru pat_1 pat2 (pat), „pat” ăpat pata\u{306} pat\u{306} Pat îpat pat\n\
                        и пат патрон pat東 東pat\n";
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("project");
    for folder in [root.clone(), dir.path().join("projects"), dir.path().join("home")] {
        std::fs::create_dir_all(folder).unwrap();
    }
    std::fs::write(root.join("cuvinte.txt"), TEXT).unwrap();
    std::fs::write(root.join("doar-bucati.txt"), "pată spată\n").unwrap();
    let ctx = ProjectsContext {
        storage_root: dir.path().join("projects"),
        profile_dir: dir.path().join("profile"),
        home_dir: dir.path().join("home"),
        tenant_id: "fixture".into(),
        owner_id: "owner".into(),
        now: "2026-12-23T00:00:00.000Z".into(),
        authorization: None,
    };
    let manifest = codevalanche_projects::registry::handle(
        &ctx,
        "POST",
        None,
        &Query::new(),
        &json!({"name":"Cuvinte","rootDir":root}),
    )
    .unwrap()["workspace"]
        .clone();
    let find = |word: &str, case: &str| {
        search::search(&ctx, &manifest, &query(&[("query", word), ("wholeWord", "1"), ("caseSensitive", case)]))
            .unwrap()
    };
    assert_eq!(find("пат", "1")["matchCount"], 1);
    assert_eq!(find("pată", "1")["matchCount"], 2, "one in each file");
    assert_eq!(find("pat", "0")["matchCount"], 5, "Pat too, without case");

    let report = find("pat", "1");
    assert_eq!(report["matchCount"], 4, "{report}");
    let file = &report["files"][0];
    assert_eq!((report["files"].as_array().unwrap().len(), &file["path"]), (1, &json!("cuvinte.txt")));
    let selections = file["matches"].as_array().unwrap().iter().map(|hit| {
        json!({"path":file["path"],"preimageSha256":file["contentSha256"],"startOffset":hit["startOffset"],"endOffset":hit["endOffset"],"byteStart":hit["byteStart"],"byteEnd":hit["byteEnd"],"matchText":hit["matchText"]})
    }).collect::<Vec<_>>();
    let mut request = json!({"query":"pat","replacement":"birou","selections":selections,"dirtyPaths":[]});
    let plan = search::plan(&ctx, &manifest, &request).unwrap();
    assert_eq!(plan["matchCount"], 4);
    request["expectedPlanSha256"] = plan["planSha256"].clone();
    let applied = search::apply(&ctx, &manifest, &request).unwrap();
    let read = || std::fs::read_to_string(root.join("cuvinte.txt")).unwrap();
    assert_eq!(
        read(),
        "birou pată patru pat_1 pat2 (birou), „birou” ăpat pata\u{306} pat\u{306} Pat îpat birou\n\
         и пат патрон pat東 東pat\n"
    );
    search::undo(&ctx, &manifest, &json!({"undoSnapshotId":applied["undoSnapshotId"]})).unwrap();
    assert_eq!(read(), TEXT);
}
