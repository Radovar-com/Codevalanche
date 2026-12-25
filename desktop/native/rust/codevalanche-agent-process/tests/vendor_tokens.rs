//! Every redaction entry point of the agent's own output masks the vendor
//! tokens of `codevalanche-redaction`, including the `github_pat_` shape that
//! leaked on 7 November 2026. Before the shared list, only `sk-` and `ghp_`
//! were masked here; a bare `github_pat_...` went through untouched.
//! Tokens are assembled at run time so this file never trips a secret scan.
use codevalanche_agent_process::redaction;
use codevalanche_agent_process::secret_stream::SecretTextStream;

fn tokens() -> Vec<String> {
    let body = "11AE34XHI0abcdefghijkl_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456";
    vec![
        format!("{}{}", "github_pat_", body),
        format!("{}{}", "gho_", "A1b2C3d4E5f6G7h8I9j0K1l2"),
        format!("{}{}", "xoxb-", "1234567890-abcdefghij"),
        format!("{}{}", "AKIA", "IOSFODNN7EXAMPLE"),
        format!("{}{}", "glpat-", "abcdefghij0123456789xy"),
        format!("{}{}", "xai-", "A1b2C3d4E5f6G7h8I9j0".repeat(4)),
        format!("{}{}", "gsk_", "A1b2C3d4E5f6G7h8I9j0K1l2M3".repeat(2)),
    ]
}

fn assert_masked(out: &str, token: &str, surface: &str) {
    assert!(!out.contains(&token[token.len() - 12..]), "{surface} leaked: {out}");
    assert!(out.contains("[REDACTED]"), "{surface}: {out}");
}

#[test]
fn plain_and_owner_surfaces_mask_vendor_tokens() {
    for token in tokens() {
        let line = format!("git push https://{token}@github.com/o/r.git");
        assert_masked(&redaction::provider(&line), &token, "provider");
        assert_masked(&redaction::provider_lines(&line, &[]), &token, "provider_lines");
        assert_masked(&redaction::provider_plain(&line, &[]), &token, "provider_plain");
        assert_masked(&redaction::owner(&line, &[]), &token, "owner");
        assert_masked(&redaction::owner_plain(&line, &[]), &token, "owner_plain");
        assert_masked(&redaction::api_text(&line, &[]), &token, "api_text");
        assert_masked(&redaction::diagnostic(&line), &token, "diagnostic");
    }
}

#[test]
fn json_lines_mask_vendor_tokens_inside_strings() {
    for token in tokens() {
        let line = format!("{{\"type\":\"text\",\"text\":\"use {token} here\"}}");
        assert_masked(&redaction::provider(&line), &token, "provider json");
        assert_masked(&redaction::owner(&line, &[]), &token, "owner json");
    }
}

#[test]
fn the_text_around_a_token_is_kept() {
    let token = &tokens()[0];
    let out = redaction::owner_plain(&format!("before {token} after"), &[]);
    assert_eq!(out, "before [REDACTED] after");
}

#[test]
fn frame_boundaries_cover_vendor_tokens() {
    let token = &tokens()[0];
    let text = format!("ab {token}");
    assert!(redaction::owner_frame_boundaries(&text).contains(&(3 + "github_pat_".len())));
}

#[test]
fn ordinary_text_is_untouched() {
    for text in ["github_pat_ tokens start like this", "AKIA is a prefix", "plain words"] {
        assert_eq!(redaction::owner_plain(text, &[]), text);
        assert_eq!(redaction::provider(text), text);
    }
}

fn stream(chunks: &[&str]) -> String {
    use codevalanche_agent_process::secret_stream::SecretStreamSource;
    use std::rc::Rc;
    let source = SecretStreamSource::default();
    let mut s = SecretTextStream::new(Rc::new(source.clone()), vec![]);
    let mut out = Vec::new();
    for chunk in chunks {
        let units: Vec<u16> = chunk.encode_utf16().collect();
        let start = source.append(&units);
        out.extend(s.push(start, &units));
    }
    out.extend(s.finish());
    String::from_utf16(&out).unwrap()
}

#[test]
fn the_live_stream_masks_vendor_tokens_even_when_split_across_chunks() {
    for token in tokens() {
        let text = format!("token is {token} ok");
        let whole = stream(&[&text]);
        assert_masked(&whole, &token, "stream whole");
        // Split inside the prefix and inside the body.
        let (a, rest) = text.split_at(11);
        let (b, c) = rest.split_at(9);
        let split = stream(&[a, b, c]);
        assert_eq!(split, whole, "split stream differs for {}", &token[..4]);
        // The stream and the batch redactor agree.
        assert_eq!(whole, redaction::owner_plain(&text, &[]), "stream vs batch");
    }
}

#[test]
fn the_live_stream_leaves_lookalikes_alone() {
    for text in ["github_pat_ short", "xAKIAIOSFODNN7EXAMPLE", "gh is fine", "AKIA123"] {
        assert_eq!(stream(&[text]), text);
    }
}
