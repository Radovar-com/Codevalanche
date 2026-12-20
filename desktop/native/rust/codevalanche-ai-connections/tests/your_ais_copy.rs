//! The product renamed the AI Providers page to "Your AIs". The Node twin
//! (`codevalancheDesktopCodexCliProductErrors.ts`) was retired in be8a264df,
//! so the native Codex evidence is now the only owner of the sentence: it must
//! still name the page by its real name and never by the old one.
use std::path::Path;

#[test]
fn the_codex_sign_in_sentence_names_your_ais() {
    let native = std::fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("src/models/evidence.rs")).unwrap();
    let sentence = "Codex needs a new ChatGPT sign-in. Reconnect your account in Your AIs, then retry.";
    assert!(native.contains(sentence), "the native evidence must name the Your AIs page");
    assert!(!native.contains("in AI Providers"), "the old page name is gone");
}
