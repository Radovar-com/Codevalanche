//! CONTRACT-rust (poarta finală, 15 Nov 2026, REGULI-MAINTAINER-ACOPERIRE rows 17
//! and 20): two of Maintainer's rules on the Rust line the app really runs.
//!
//! - Dictation language stays "Automat" (11 Nov: "voice/dictation language =
//!   Auto; no per-language hardcoding"; 9 Nov: "of course Auto"). Settings
//!   that name no language, or one that is not offered, read as `auto`; the
//!   local engine starts with `--language auto` and is asked `language=auto`;
//!   a language the person picked is the only one ever sent.
//! - Local servers listen on 127.0.0.1 only. The speech engine refuses any
//!   other bind address before it starts.
//!
//! Caught by `cargo test --lib n10_maintainer_rules` (module name) and by
//! `n10_reguli` (test names).

use std::path::PathBuf;

use codevalanche_conversations::voice::engine::process::build_argv;
use codevalanche_desktop_domain_api::settings::{default_settings, parse_settings, redact_settings};
use codevalanche_voice::transcription::{prepare, Request, Target};
use serde_json::json;

fn dictation_language(voice: serde_json::Value) -> String {
    let mut settings = default_settings();
    settings["voice"] = voice;
    let raw = settings.to_string();
    // What the settings store hands the app: read from disk, then normalized.
    let read = redact_settings(&parse_settings(&raw).expect("settings parse").settings);
    read["voice"]["dictationLanguage"].as_str().expect("a dictation language").to_owned()
}

fn model() -> PathBuf {
    if cfg!(windows) { PathBuf::from(r"C:\models\ggml.bin") } else { PathBuf::from("/models/ggml.bin") }
}

const KEY: &str = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ";

fn target(base_url: &str) -> Target {
    Target { base_url: base_url.into(), model: "whisper".into(), api_key: None, label: "dictation".into(), timeout_ms: None }
}

fn request(language_tag: Option<&str>) -> Request {
    Request { wav: vec![0; 44], language_tag: language_tag.map(String::from), vocabulary_hint: None, decoding: None }
}

#[test]
fn n10_reguli_dictarea_ramane_pe_automat_cand_nu_s_a_ales_nimic() {
    for (voice, why) in [
        (json!({}), "nothing stored"),
        (json!({"dictationLanguage": ""}), "an empty value"),
        (json!({"dictationLanguage": "xx"}), "a language that is not offered"),
        (json!({"dictationLanguage": "en-US"}), "a region, never stored by the app"),
        (json!({"dictationLanguage": 7}), "not text"),
        (json!({"route": "groq"}), "another engine, language untouched"),
    ] {
        assert_eq!(dictation_language(voice), "auto", "{why} reads as Automat");
    }
    // A language the person picked is kept, word for word: that is their choice, not a default.
    assert_eq!(dictation_language(json!({"dictationLanguage": "ro", "dictationLanguageChosen": true})), "ro");
}

#[test]
fn n10_reguli_motorul_local_de_dictare_detecteaza_singur_limba() {
    let argv = build_argv(&model(), "127.0.0.1", 41_000, KEY, 8, None, &[]).expect("argv");
    let at = argv.iter().position(|a| a == "--language").expect("the engine is told the language");
    assert_eq!(argv[at + 1], "auto", "the engine starts on detection, never on one language: {argv:?}");
    for pinned in ["--language=en", "-l"] {
        assert!(build_argv(&model(), "127.0.0.1", 41_000, KEY, 8, None, &[pinned.into()]).is_err(),
            "{pinned}: nobody can pin the engine to one language from outside");
    }
    // No language chosen: the local engine is asked to detect in so many words, a hosted
    // one detects on absence; neither is handed a language the person did not pick.
    assert_eq!(prepare(&target("http://127.0.0.1:41000/v1"), &request(None)).field("language"), Some("auto"));
    assert_eq!(prepare(&target("https://api.groq.com/openai/v1"), &request(None)).field("language"), None);
    assert_eq!(prepare(&target("http://127.0.0.1:41000/v1"), &request(Some("ro-RO"))).field("language"), Some("ro"));
}

#[test]
fn n10_reguli_motorul_de_dictare_asculta_doar_pe_127_0_0_1() {
    assert!(build_argv(&model(), "127.0.0.1", 41_000, KEY, 8, None, &[]).is_ok());
    for host in ["0.0.0.0", "::", "192.168.1.20", "10.0.0.5"] {
        assert!(build_argv(&model(), host, 41_000, KEY, 8, None, &[]).is_err(), "{host}: only loopback");
    }
    for extra in ["--host=0.0.0.0", "--port=80"] {
        assert!(build_argv(&model(), "127.0.0.1", 41_000, KEY, 8, None, &[extra.into()]).is_err(), "{extra}: the address is ours");
    }
}
