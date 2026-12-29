use super::*;
use codevalanche_projects::studio::history::parse_schema;
use std::cell::RefCell;

#[derive(Clone, Copy, Debug)]
pub(super) enum Fault { Rename, Omit, Type, Status }

#[derive(Default)]
struct Probe {
    change: Option<(usize, Fault)>,
    keys: Vec<&'static str>,
    name: &'static str,
    declaration: Value,
}

thread_local! {
    static ACTIVE: RefCell<Option<Probe>> = const { RefCell::new(None) };
}

pub(super) fn begin<T: Reply>(status: u16, _: &T) -> u16 {
    ACTIVE.with_borrow_mut(|probe| {
        let Some(p) = probe else { return status };
        assert!(p.name.is_empty());
        assert!(T::STATUSES.contains(&status));
        p.name = T::NAME;
        p.declaration = json!({"statuses":T::STATUSES,"response":T::schema()});
        if matches!(p.change, Some((_, Fault::Status))) { 599 } else { status }
    })
}

pub(super) fn writing(key: &'static str) -> Option<Fault> {
    ACTIVE.with_borrow_mut(|probe| {
        let p = probe.as_mut()?;
        let index = p.keys.len();
        p.keys.push(key);
        p.change.filter(|(i, _)| *i == index).map(|(_, f)| f)
    })
}

fn probe_plain(writer: &dyn Fn() -> Response, change: Option<(usize, Fault)>) -> (Response, Probe) {
    struct Clear;
    impl Drop for Clear {
        fn drop(&mut self) { ACTIVE.take(); }
    }
    let _clear = Clear;
    ACTIVE.set(Some(Probe { change, ..Probe::default() }));
    let row = writer();
    (row, ACTIVE.take().unwrap())
}

fn samples(mut check: impl FnMut(u16, &dyn Fn() -> Response)) {
    let absent = Value::Null;
    let template = json!({"kind":"single","relativePath":"pull_request_template.md","name":null,"directory":"root"});
    let receipt = json!({"pullRequest":{"url":"https://example.test/pull/1"}});
    let settings = json!({"watchAndFixPullRequests":true,"autoMergeWhenReady":false,"pullRequestMergeMethod":"merge"});
    let active = json!({"active":true,"number":1});
    check(200, &|| page("open", &json!([])).unwrap());
    check(200, &|| page("all", &json!([{"number":1}])).unwrap());
    check(200, &|| preview(&absent, &json!({"body":""}), "auto").unwrap());
    check(200, &|| preview(&template, &json!({"body":"text"}), "model").unwrap());
    check(200, &|| item(&json!({"number":1,"reviewComments":[],"reviewCommentsIncomplete":true})).unwrap());
    check(200, &|| statistics(FileReport {
        repository: "repo".into(), base: "a".repeat(40), head: "b".repeat(40),
        totals: FileCounts { added: 2, deleted: 1 }, expected: 2,
        files: vec![FileChanges { path: "a".into(), origin: None, added: 1, deleted: 0 }],
        completeness: "partial", reason: Some("incomplete_files"),
    }));
    check(200, &acknowledged);
    check(200, &|| merged(&json!({"defaultBranch":null,"synced":false})).unwrap());
    check(201, &|| created("https://example.test/pull/1", &absent));
    check(201, &|| published(&receipt, &template).unwrap());
    check(200, &|| suggestion("title","body",&absent,"model",true,&json!("app")).unwrap());
    for status in [400,409,502,503] {
        check(status, &|| failed(status,"refused","message",&receipt,&[]).unwrap());
    }
    check(409, &|| failed(409,"blocked","message",&receipt,&["a".into()]).unwrap());
    for watch in [&absent, &active] {
        check(200, &|| status(watch, &settings).unwrap());
        check(200, &|| watched(watch));
        check(500, &|| stop_not_saved(watch));
    }
    for (status, key) in [
        (409,"provider_unauthenticated"), (409,"repository_not_on_forge"),
        (503,"provider_unavailable"), (502,"provider_failed"), (502,"payload_invalid"),
        (404,"pull_request_not_found"), (409,"pull_request_template_unreadable"),
        (400,"request_invalid"), (409,"snapshot_changed"), (500,"unknown"),
    ] {
        if key == "request_invalid" {
            check(status, &|| crate::pull_request_files(
                Some("0"), "", None, &mut || 0.0, &mut || panic!("invalid number reached open"),
            ));
        } else {
            let detail = if status == 500 { "" } else { "detail" };
            check(status, &|| crate::boundary::refusal(&GithubError::new(key, detail)));
        }
    }
    check(400, &|| problem(400,"request_invalid","invalid"));
    check(404, &|| problem(404,"watch_not_found","missing"));
    check(409, &|| problem(409,"watch_disabled","disabled"));
    check(409, &|| code(409,"watch_fix_changed"));
    check(500, &|| code(500,"watch_not_saved"));
}

fn accepts(declaration: &Value, response: &Response) -> bool {
    let body: Value = serde_json::from_slice(&response.encoded_body()).unwrap();
    declaration["statuses"].as_array().unwrap().contains(&json!(response.status))
        && parse_schema(&declaration["response"], &body).is_ok()
}

#[test]
fn verify_pr_replies() {
    let (mut rows, mut fields, mut mutations) = (0, 0, 0);
    samples(|status, writer| {
        let (original, p) = probe_plain(writer, None);
        let name = p.name;
        assert!(!p.keys.is_empty());
        assert_eq!(original.status, status);
        assert_eq!(original.headers, Response::json(status, Value::Null).headers);
        assert!(!original.suppress_body);
        assert!(accepts(&p.declaration, &original), "{name}");
        rows += 1;
        fields += p.keys.len();
        let mut verify = |index, fault| {
            let (changed, probe) = probe_plain(writer, Some((index, fault)));
            assert_eq!(probe.declaration, p.declaration);
            assert_eq!(original.headers, changed.headers);
            if matches!(fault, Fault::Status) {
                assert_ne!(original.status, changed.status);
                assert_eq!(original.body, changed.body);
            } else {
                assert_eq!(original.status, changed.status);
                assert_ne!(original.body, changed.body);
            }
            assert!(!accepts(&p.declaration, &changed), "{name} {index} {fault:?}");
            mutations += 1;
        };
        for index in 0..p.keys.len() {
            for fault in [Fault::Rename, Fault::Omit, Fault::Type] {
                verify(index, fault);
            }
        }
        verify(p.keys.len(), Fault::Status);
    });
    assert_eq!((rows, fields, mutations), (37, 152, 493));
}

#[test]
fn pr_values_and_legacy_absence_are_distinct() {
    let draft = json!({"body":"text","title":"other"});
    for (model, expected) in [("",false),("auto",false),("model",true)] {
        assert_eq!(preview(&Value::Null,&draft,model).unwrap().body,
            json!({"ok":true,"template":null,"body":"text","canGenerate":expected}));
    }
    assert_eq!(page("closed", &json!([{"number":3}])).unwrap().body,
        json!({"ok":true,"state":"closed","count":1,"pullRequests":[{"number":3}]}));
    let suggestion = suggestion("title","body",&Value::Null,"m",false,&json!("app")).unwrap();
    assert_eq!(suggestion.body["suggestion"], json!({
        "title":"title","body":"body","template":null,"modelId":"m",
        "instructionsApplied":false,"instructionsSource":"app"
    }));
    assert_eq!(watched(&Value::Null).body, json!({"ok":true,"watch":null}));
    let failed_stop = stop_not_saved(&Value::Null);
    assert_eq!(failed_stop.body["code"], "watch_stop_not_saved");
    assert_eq!(failed_stop.body.get("watch"), Some(&Value::Null));
    let receipt = json!({"receiptVersion":1});
    assert!(failed(409,"blocked","message",&receipt,&[]).unwrap().body.get("files").is_none());
    assert_eq!(failed(409,"blocked","message",&receipt,&["f".into()]).unwrap().body["files"], json!(["f"]));
    let unknown = crate::boundary::refusal(&GithubError::new("unknown",""));
    assert_eq!(unknown.body["code"], "pull_request_unavailable");
    assert_eq!(unknown.body.get("detail"), Some(&Value::Null));
    assert!(problem(400,"request_invalid","invalid").body.get("detail").is_none());
}

#[test]
fn export_pr_replies() {
    let mut export = json!({});
    samples(|_, writer| {
        let (row, p) = probe_plain(writer, None);
        assert!(accepts(&p.declaration, &row));
        if let Some(previous) = export.get(p.name) {
            assert_eq!(previous, &p.declaration);
        }
        export[p.name] = p.declaration;
    });
    assert_eq!(export.as_object().unwrap().len(), 17);
    println!("\nCV_F30_PR {export}");
}
