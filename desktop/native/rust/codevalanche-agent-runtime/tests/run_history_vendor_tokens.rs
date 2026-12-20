//! The run history's text policy (`projection_text`) masks every vendor token
//! of the shared list in `codevalanche-redaction`. Before it, only `sk-`,
//! `ghp_`, `AIza`, `ya29.`, `GOCSPX-` and `1//` were masked, so a bare
//! fine-grained GitHub token (`github_pat_...`) stayed in the history.
//! Tokens are assembled at run time so this file never trips a secret scan.
use codevalanche_agent_runtime::http::runs::redaction::projection_text;

fn tokens() -> Vec<String> {
    vec![
        format!("{}{}", "github_pat_", "11AE34XHI0abcdefghijkl_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdefghijklmnopq"),
        format!("{}{}", "ghs_", "A1b2C3d4E5f6G7h8I9j0K1l2"),
        format!("{}{}", "xoxp-", "1234567890-abcdefghij"),
        format!("{}{}", "ASIA", "IOSFODNN7EXAMPLE"),
        format!("{}{}", "hf_", "abcdefghijABCDEFGHIJ0123456789xyz"),
    ]
}

#[test]
fn plain_history_text_masks_vendor_tokens() {
    for token in tokens() {
        let out = projection_text(&format!("cloned with {token} done"));
        assert_eq!(out, "cloned with [REDACTED] done", "{}", &token[..4]);
    }
}

#[test]
fn json_history_lines_mask_vendor_tokens() {
    for token in tokens() {
        let out = projection_text(&format!("{{\"text\":\"use {token}\"}}"));
        assert!(!out.contains(&token[token.len() - 10..]), "{out}");
        assert!(out.contains("[REDACTED]"), "{out}");
    }
}

#[test]
fn lookalikes_and_ordinary_text_stay() {
    for text in ["github_pat_ prefix", "the ASIA region", "xoxp- prefix", "plain"] {
        assert_eq!(projection_text(text), text);
    }
}
