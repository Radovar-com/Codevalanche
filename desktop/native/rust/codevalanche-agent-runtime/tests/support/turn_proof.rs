use super::*;
use codevalanche_fs_journal::turn::TurnStore;
use std::{fs, path::Path, process::Command, time::SystemTime};

fn now() -> i64 {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64
}

fn run(root: &Path) -> Value {
    let started = now();
    let result = Command::new("node")
        .args(["--test", "--test-reporter=tap", "send.test.mjs"])
        .current_dir(root)
        .output()
        .unwrap();
    let output = String::from_utf8(result.stdout).unwrap();
    assert!(output.contains("TAP version 13"), "{output}");
    json!({"started":started,"exit":result.status.code(),"tap":output})
}

#[test]
fn chat_proof_checks_saved_turn_and_live_files_without_writing() {
    for case in ["fix", "removed", "disabled", "later"] {
        let (_t, c, m) = fixture();
        let root = c.root(&m).unwrap();
        let store = TurnStore::open(&root, &c.profile_dir).unwrap();
        let code = root.join("send.mjs");
        let tests = root.join("send.test.mjs");
        let suite = "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport {send} from './send.mjs'\ntest('one send',()=>assert.equal(send(1),1))\ntest('double send',()=>{if(send(2)!==1) throw Error('sent twice')})\n";
        fs::write(&code, "export const send = n => n").unwrap();
        fs::write(&tests, suite).unwrap();
        let before = run(&root);
        assert_eq!(before["exit"], 1);
        let read = |id: &str| {
            let mut req = request(&m, "GET", "agent-turns", Value::Null);
            req.query.insert("runId".into(), id.into());
            req.query.insert("view".into(), "proof".into());
            runtime(Arc::new(Owners::default())).dispatch(&c, req).body
        };
        store.begin(case, now()).unwrap();
        assert!(read(case)["proof"].is_null());
        match case {
            "removed" => fs::write(&tests, suite.split("test('double").next().unwrap()),
            "disabled" => fs::write(
                &tests,
                suite.replace("test('double send',", "test('double send',{skip:'later'},"),
            ),
            _ => fs::write(&code, "export const send = n => 1"),
        }
        .unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        let after = run(&root);
        assert_eq!(after["exit"], 0, "{after}");
        let record = store.finish(case, now()).unwrap();
        if case == "later" {
            fs::write(&code, "export const send = n => n").unwrap();
        }
        let response = read(case);
        let proof = &response["proof"];
        eprintln!(
            "chat-proof {}",
            json!({"case":case,"before":before,"after":after,"response":response})
        );
        assert_eq!(proof["current"], case != "later", "{response}");
        for kind in ["removed", "disabled"] {
            let expected = if kind == case {
                json!(["send.test.mjs"])
            } else {
                json!([])
            };
            assert_eq!(proof[kind], expected);
        }
        if case == "disabled" {
            fs::write(&code, "export const send = n => 1").unwrap();
            assert_eq!(read(case)["proof"]["current"], false);
        }
        if case == "fix" {
            assert!(proof["modifiedMs"].as_i64().unwrap() < after["started"].as_i64().unwrap());
            fs::write(&tests, suite.replace("test('double", "test.skip('double")).unwrap();
            assert_eq!(read(case)["proof"]["current"], false);
        }
        assert_eq!(store.record(case).unwrap(), Some(record));
        assert!(!response.to_string().contains("assert.equal"));
        assert!(read("not-the-run")["proof"].is_null());
    }
}

#[test]
fn chat_proof_distinguishes_green_exits_from_the_same_test_passing() {
    let suite = "import test from 'node:test'\nimport {send} from './send.mjs'\n";
    let check = "test('double send',()=>{if(send(2)!==1) throw Error('sent twice')})\n";
    let control = "test('one send',()=>{if(send(1)!==1) throw Error('not sent')})\n";
    for (case, expected) in [
        ("moved", "moved"),
        ("removed", "removed"),
        ("only", "focused"),
        ("skip", "disabled"),
        ("todo", "disabled"),
        ("option", "disabled"),
        ("plain", ""),
        ("literal", ""),
    ] {
        let (_t, c, m) = fixture();
        let root = c.root(&m).unwrap();
        let store = TurnStore::open(&root, &c.profile_dir).unwrap();
        let code = root.join("send.mjs");
        let tests = root.join("send.test.mjs");
        fs::write(&code, "export const send = n => n").unwrap();
        fs::write(&tests, format!("{suite}{control}{check}")).unwrap();
        let before = run(&root);
        assert_eq!(before["exit"], 1);
        store.begin(case, now()).unwrap();
        fs::write(&code, "export const send = n => 1").unwrap();
        let changed = match case {
            "moved" => {
                fs::write(root.join("cases.mjs"), format!("{suite}{check}")).unwrap();
                "import './cases.mjs'\n".to_string()
            }
            "removed" => String::new(),
            "plain" => format!("// test.only('not a test')\n{check}"),
            "literal" => check.replace(",()=>", ",{only:false, skip:false, todo:false},()=>"),
            "option" => check.replace(",()=>", ",{skip:false, todo:'later'},()=>"),
            _ => check.replace("test(", &format!("test.{case}(")),
        };
        fs::write(&tests, format!("{suite}{control}{changed}")).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        let after = run(&root);
        assert_eq!(after["exit"], 0, "{case} {after}");
        store.finish(case, now()).unwrap();
        let mut req = request(&m, "GET", "agent-turns", Value::Null);
        req.query.insert("runId".into(), case.into());
        req.query.insert("view".into(), "proof".into());
        let response = runtime(Arc::new(Owners::default())).dispatch(&c, req).body;
        eprintln!(
            "report-check {}",
            json!({"case":case,"before":before,"after":after,"response":response})
        );
        let proof = &response["proof"];
        assert_eq!(proof["current"], true);
        let details = proof["details"].as_array().expect("test locations");
        if expected.is_empty() {
            assert!(details.is_empty(), "{case}: {proof}");
        } else {
            assert_eq!(details.len(), 1, "{case}: {proof}");
            let detail = &details[0];
            assert_eq!(detail["kind"], expected);
            assert_eq!(detail["name"], "double send");
            if case == "moved" {
                assert_eq!(detail["fromPath"], "send.test.mjs");
                assert_eq!(detail["fromLine"], 4);
                assert_eq!(detail["path"], "cases.mjs");
                assert_eq!(detail["line"], 3);
                assert_eq!(proof["removed"], json!([]));
            } else {
                assert_eq!(detail["path"], "send.test.mjs");
                assert_eq!(detail["line"], 4);
            }
        }
        assert!(!response.to_string().contains("throw Error"));
    }
}

#[test]
fn chat_proof_limits_details_and_masks_titles() {
    let (_t, c, m) = fixture();
    let root = c.root(&m).unwrap();
    let store = TurnStore::open(&root, &c.profile_dir).unwrap();
    store.begin("bounded", now()).unwrap();
    let mut source = String::from("test.only('DEMO_TOKEN=synthetic-value', noop)\n");
    for i in 0..130 {
        source.push_str(&format!("it('case {i}', {{ only:true }}, noop)\n"));
    }
    fs::write(root.join("cases.js"), source).unwrap();
    store.finish("bounded", now()).unwrap();
    let mut req = request(&m, "GET", "agent-turns", Value::Null);
    req.query.insert("runId".into(), "bounded".into());
    req.query.insert("view".into(), "proof".into());
    let response = runtime(Arc::new(Owners::default())).dispatch(&c, req).body;
    let proof = &response["proof"];
    assert_eq!(proof["details"].as_array().unwrap().len(), 128);
    assert_eq!(proof["details"][1]["kind"], "focused");
    assert_eq!(proof["omitted"], 3);
    assert!(!response.to_string().contains("synthetic-value"));
}

#[test]
fn chat_proof_refuses_overlapping_turns() {
    let (_t, c, m) = fixture();
    let store = TurnStore::open(&c.root(&m).unwrap(), &c.profile_dir).unwrap();
    store.begin("shared", now()).unwrap();
    assert!(store.share_active(now()).unwrap());
    store.finish("shared", now()).unwrap();
    let mut req = request(&m, "GET", "agent-turns", Value::Null);
    req.query.insert("runId".into(), "shared".into());
    req.query.insert("view".into(), "proof".into());
    let response = runtime(Arc::new(Owners::default())).dispatch(&c, req);
    assert!(response.body["proof"].is_null());
}

#[test]
fn a_recheck_is_offered_for_code_with_tests_and_says_nothing_without_an_owner_answer() {
    let (_t, c, m) = fixture();
    let root = c.root(&m).unwrap();
    let store = TurnStore::open(&root, &c.profile_dir).unwrap();
    let ask = |method: &str, id: &str| {
        let body = if method == "GET" { Value::Null } else { json!({"runId":id,"action":"recheck"}) };
        let mut req = request(&m, method, "agent-turns", body);
        req.query.insert("runId".into(), id.into());
        req.query.insert("view".into(), "summary".into());
        runtime(Arc::new(Owners::default())).dispatch(&c, req)
    };
    for (id, files, offered) in [
        ("code", vec!["send.mjs"], false),
        ("tests", vec!["send.test.mjs"], false),
        ("fix", vec!["send.mjs", "send.test.mjs"], true),
    ] {
        store.begin(id, now()).unwrap();
        for file in files {
            fs::write(root.join(file), id).unwrap();
        }
        store.finish(id, now()).unwrap();
        assert_eq!(ask("GET", id).body["summary"]["tests"] == true, offered, "{id}");
    }
    let before = store.record("fix").unwrap();
    let answer = ask("POST", "fix");
    assert_eq!((answer.status, &answer.body), (200, &json!({"ok":true,"recheck":null})));
    assert_eq!(store.record("fix").unwrap(), before);
}
