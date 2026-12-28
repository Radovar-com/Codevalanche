//! How long Claude Code waits for an answer to an MCP tool: a day, unless the person chose.
use codevalanche_claude_adapter::wait_for_the_person as wait;
use std::{collections::BTreeMap, fs, path::Path};

const NAME: &str = "MCP_TOOL_TIMEOUT";

fn given(home: &Path, work: &Path, more: &[(&str, &str)]) -> BTreeMap<String, String> {
    let mut env: BTreeMap<_, _> = more.iter().map(|(name, value)| ((*name).to_owned(), (*value).to_owned())).collect();
    env.insert(if cfg!(windows) { "USERPROFILE" } else { "HOME" }.into(), home.to_str().unwrap().into());
    wait(&mut env, work);
    env
}

#[test]
fn an_unanswered_card_is_waited_for_a_day_unless_the_person_chose_a_limit() {
    let temp = tempfile::tempdir().unwrap();
    let [home, work, other] = ["home", "work", "other"].map(|name| temp.path().join(name));
    for dir in [home.join(".claude"), work.join(".claude"), other.clone()] {
        fs::create_dir_all(dir).unwrap();
    }
    assert_eq!(given(&home, &work, &[]).get(NAME).map(String::as_str), Some("86400000"));
    for name in [NAME, "mcp_tool_timeout"] {
        let env = given(&home, &work, &[(name, "5000")]);
        assert_eq!((env.len(), env[name].as_str()), (2, "5000"), "exported as {name}");
    }
    let files = [home.join(".claude/settings.json"), work.join(".claude/settings.json"), work.join(".claude/settings.local.json")];
    for file in &files {
        for value in [r#""5000""#, "5000"] {
            fs::write(file, format!(r#"{{"env":{{"{NAME}":{value}}}}}"#)).unwrap();
            assert!(!given(&home, &work, &[]).contains_key(NAME), "{}", file.display());
        }
        for text in ["{", "null", r#"{"env":[]}"#, r#"{"env":{"MCP_TOOL_TIMEOUT":" "}}"#, r#"{"env":{"MCP_TOOL_TIMEOUT":null}}"#] {
            fs::write(file, text).unwrap();
            assert!(given(&home, &work, &[]).contains_key(NAME), "{text}");
        }
        fs::remove_file(file).unwrap();
    }
    // Only the folder this child reads its settings from counts.
    fs::write(&files[0], r#"{"env":{"MCP_TOOL_TIMEOUT":"5000"}}"#).unwrap();
    assert!(given(&home, &work, &[("CLAUDE_CONFIG_DIR", other.to_str().unwrap())]).contains_key(NAME));
    fs::copy(&files[0], other.join("settings.json")).unwrap();
    fs::remove_file(&files[0]).unwrap();
    assert!(!given(&home, &work, &[("CLAUDE_CONFIG_DIR", other.to_str().unwrap())]).contains_key(NAME));
}
