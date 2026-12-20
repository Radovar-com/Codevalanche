use super::evidence::*;
use codevalanche_browser_data::Utf16String;
use serde_json::{json, Value};
use std::{fs, path::Path};
fn binding() -> Value {
    json!({"launchId":"launch-1234","runKey":"run-a","evidenceSequence":1,"capturedAt":"2026-10-28T12:00:00.000Z","allowedOrigin":"http://127.0.0.1:4310","url":"http://127.0.0.1:4310/page","receipt":{"unwanted":true}})
}
fn lines(values: &[&str]) -> Vec<Utf16String> {
    values
        .iter()
        .map(|s| Utf16String::from_unicode(s))
        .collect()
}
#[test]
fn exact_order_utf16_and_content_hash() {
    let title = "a".repeat(257) + "😀" + &"b".repeat(80);
    let c = bound_content_raw_title(
        &binding(),
        &Utf16String::from_unicode(&title),
        &lines(&["API_KEY=fixture-secret sk-abcdefgh ghp_abcdefgh AIza01234567890"]),
        &lines(&[" first \t\r\n\n\n second "]),
        None,
        0,
    );
    let compact = serde_json::to_string(&c).unwrap();
    assert!(compact.starts_with("{\"binding\":{\"launchId\":"));
    assert!(compact.contains("\\ud83d"));
    assert!(!compact.contains("unwanted"));
    assert!(compact.contains("API_KEY=[REDACTED] [REDACTED] [REDACTED] [REDACTED]"));
    let v1 = String::from_utf8(serialize_v1(&c)).unwrap();
    assert!(v1.starts_with("{\n  \"version\": 1,"));
    let v2 = String::from_utf8(
        serialize_v2(&c, &json!({"version":2,"receiptSha256":"fixture"})).unwrap(),
    )
    .unwrap();
    assert!(v2.starts_with("{\n  \"version\": 2,"));
    assert!(!v2.ends_with('\n'));
    assert!(v2.find("\"receipt\":").unwrap() > v2.find("\"screenshotSha256\":").unwrap());
    use sha2::{Digest, Sha256};
    assert_eq!(
        content_sha256(&c),
        format!("{:x}", Sha256::digest(compact.as_bytes()))
    );
}
#[test]
fn bounds_match_longer_list_drop_and_reserve() {
    let console: Vec<_> = (0..80)
        .map(|i| Utf16String::from_unicode(&format!("c{i} {}", "x".repeat(500))))
        .collect();
    let network: Vec<_> = (0..80)
        .map(|i| Utf16String::from_unicode(&format!("n{i} {}", "x".repeat(500))))
        .collect();
    let c = bound_content_raw_title(
        &binding(),
        &Utf16String::from_unicode("Fixture"),
        &console,
        &network,
        Some(&"a".repeat(64)),
        4096,
    );
    assert!(serialize_v1(&c).len() <= 28672);
    assert_eq!(
        c.console_errors.len() + c.network_failures.len() + c.dropped_message_count,
        160
    );
    assert!(serialize_v2(&c, &json!({"large":"x".repeat(4096)})).is_ok());
    assert!(serialize_v2(&c, &json!({"large":"x".repeat(32768)})).is_err());
}
#[test]
fn observation_overrides_arrays_without_losing_surrogate_or_fields() {
    let raw = Utf16String::from_json("\"raw\\ud800tail\"").unwrap();
    let observation = json!({"url":"http://127.0.0.1:4310","title":"Observation title","visibleText":"unchanged","consoleErrors":["replace"],"other":{"nested":1}});
    let parsed = parse_observation(&serde_json::to_string(&observation).unwrap()).unwrap();
    let bytes = serialize_parsed_observation_raw_fields(
        &parsed,
        &observation,
        std::slice::from_ref(&raw),
        std::slice::from_ref(&raw),
        None,
        &[],
    )
    .unwrap();
    let text = String::from_utf8(bytes).unwrap();
    assert!(text.contains("\"consoleErrors\":[\"raw\\ud800tail\"]"));
    assert!(text.contains("\"networkFailures\":[\"raw\\ud800tail\"]"));
    assert!(text.contains("\"other\":{\"nested\":1}"));
    assert!(!text.contains("replace"));
    assert!(!text.contains('\u{fffd}'));
}
#[test]
fn names_are_legacy_compatible() {
    assert_eq!(
        screenshot_name(
            Some("../../run secret"),
            Some("1234-5678-abcd"),
            1793188800000,
            "fixture"
        ),
        ".-.-run-secret-12345678-1793188800000-fixture.png"
    );
    assert_eq!(screenshot_name(None, None, 10, "id"), "preview-10-id.png");
    assert_eq!(
        artifact_name(Some("run-a"), "launch-1234", 1793188800000, 1),
        "run-a-1793188800000-launch12-0001.json"
    );
}
#[test]
fn actual_persisted_bytes_retention_and_other_run_isolation() {
    let dir = tempfile::tempdir().unwrap();
    let metadata = dir.path().join(".creator");
    fs::create_dir(&metadata).unwrap();
    let c = bound_content_raw_title(
        &binding(),
        &Utf16String::from_unicode("Fixture"),
        &lines(&["one"]),
        &lines(&["two"]),
        None,
        4096,
    );
    let receipt = json!({"version":2,"receiptSha256":"fixture"});
    let other = persist(
        &metadata,
        Some("other-run"),
        "launch-1234",
        1793188800000,
        1,
        &c,
        &receipt,
    )
    .unwrap();
    for i in 1..=45 {
        let p = persist(
            &metadata,
            Some("run-a"),
            "launch-1234",
            1793188800000 + i,
            i as u64,
            &c,
            &receipt,
        )
        .unwrap();
        assert_eq!(fs::read(&p).unwrap(), serialize_v2(&c, &receipt).unwrap());
    }
    let files = fs::read_dir(metadata.join("browser-evidence"))
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect::<Vec<_>>();
    assert_eq!(files.iter().filter(|n| n.starts_with("run-a-")).count(), 40);
    assert!(other.is_file());
    assert!(!metadata
        .join("browser-evidence/run-a-1793188800001-launch12-0001.json")
        .exists());
}
#[test]
fn hardlink_target_and_parent_traversal_are_refused() {
    let dir = tempfile::tempdir().unwrap();
    let metadata = dir.path().join(".creator");
    fs::create_dir_all(metadata.join("browser-evidence")).unwrap();
    let original = dir.path().join("outside.txt");
    fs::write(&original, "untouched").unwrap();
    let target =
        metadata
            .join("browser-evidence")
            .join(artifact_name(Some("run-a"), "launch-1234", 10, 1));
    fs::hard_link(&original, &target).unwrap();
    let c = bound_content_raw_title(
        &binding(),
        &Utf16String::from_unicode("Fixture"),
        &[],
        &[],
        None,
        4096,
    );
    assert!(persist(
        &metadata,
        Some("run-a"),
        "launch-1234",
        10,
        1,
        &c,
        &json!({})
    )
    .is_err());
    assert_eq!(fs::read_to_string(original).unwrap(), "untouched");
    assert!(persist(
        &metadata.join(".."),
        Some("run-a"),
        "launch-1234",
        10,
        1,
        &c,
        &json!({})
    )
    .is_err());
}
fn link_directory(link: &Path, target: &Path) {
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link).unwrap();
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let output = std::process::Command::new("cmd.exe")
            .arg("/c")
            .arg("mklink")
            .arg("/J")
            .arg(link)
            .arg(target)
            .creation_flags(0x08000000)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
}
#[test]
fn reparse_directory_and_metadata_root_are_refused() {
    let dir = tempfile::tempdir().unwrap();
    let metadata = dir.path().join(".creator");
    let outside = dir.path().join("outside");
    fs::create_dir(&metadata).unwrap();
    fs::create_dir(&outside).unwrap();
    link_directory(&metadata.join("browser-evidence"), &outside);
    let c = bound_content_raw_title(
        &binding(),
        &Utf16String::from_unicode("Fixture"),
        &[],
        &[],
        None,
        4096,
    );
    assert!(persist(&metadata, None, "launch", 10, 1, &c, &json!({})).is_err());
    let alias = dir.path().join("metadata-alias");
    link_directory(&alias, &outside);
    assert!(persist(&alias, None, "launch", 10, 1, &c, &json!({})).is_err());
    assert_eq!(fs::read_dir(&outside).unwrap().count(), 0);
}

#[test]
fn parsed_observation_preserves_raw_text_and_added_refs_and_rejects_lossy_selector() {
    let raw=format!("{{\"url\":\"http://127.0.0.1:4310\",\"title\":\"Title\\ud800\",\"visibleText\":\"{}😀{}\",\"interactiveElements\":[{{\"index\":0,\"text\":\"{}\\ud83d\",\"selector\":\"#go\",\"ariaLabel\":\"raw\\udfff\",\"placeholder\":null}},{{\"index\":1,\"text\":\"Other\",\"selector\":\"#bad\\ud800\"}}]}}","x".repeat(1557),"y".repeat(100),"a".repeat(119));
    let parsed = parse_observation(&raw).unwrap();
    assert!(parsed.value["title"].as_str().unwrap().contains('\u{fffd}'));
    assert_eq!(
        parsed
            .selector_json(0)
            .and_then(|literal| Utf16String::from_json(&literal))
            .and_then(|selector| selector.to_unicode())
            .as_deref(),
        Some("#go")
    );
    assert!(parsed
        .selector_json(1)
        .and_then(|literal| Utf16String::from_json(&literal))
        .and_then(|selector| selector.to_unicode())
        .is_none());
    assert_eq!(
        Utf16String::from_json(&parsed.selector_json(1).unwrap())
            .unwrap()
            .as_units()
            .last(),
        Some(&0xd800)
    );
    assert!(parsed.selector_json(1).unwrap().is_ascii());
    let mut patched = parsed.value.clone();
    patched["interactiveElements"][0]["ref"] = json!("e1");
    patched["snapshot"] = json!({"snapshotId":"fixture"});
    let visible = truncate_text(&parsed.visible_text, 1600);
    let bytes =
        serialize_parsed_observation_raw_fields(&parsed, &patched, &[], &[], Some(&visible), &[])
            .unwrap();
    let text = String::from_utf8(bytes).unwrap();
    assert!(text.contains("Title\\ud800"));
    assert!(text.contains("\\ud83d"));
    assert!(text.contains("raw\\udfff"));
    assert!(text.contains("#bad\\ud800"));
    assert!(text.contains("\"ref\":\"e1\""));
    assert!(text.contains("\"snapshotId\":\"fixture\""));
    assert!(!text.contains('\u{fffd}'));
    let content = bound_content_raw_title(&binding(), &parsed.title, &[], &[], None, 4096);
    assert!(String::from_utf8(serialize_v1(&content))
        .unwrap()
        .contains("Title\\ud800"));
}
