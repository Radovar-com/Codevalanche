//! Fake tokens are assembled at run time (prefix + body) so this file never
//! contains a string a secret scanner would stop at commit time.
use super::*;

fn fake(prefix: &str, body_len: usize) -> String {
    let alphabet = "AB12CD34EF56GH78IJ90KLMNOPQRSTUVWXYZ";
    let body: String = alphabet.chars().cycle().take(body_len).collect();
    format!("{prefix}{body}")
}

#[test]
fn every_shape_is_masked_in_plain_text() {
    for shape in SHAPES {
        let len = match shape.prefix {
            "AKIA" | "ASIA" => 16,
            "npm_" => 36,
            _ => 40,
        };
        let token = fake(shape.prefix, len);
        let line = format!("pushing with {token} now");
        assert_eq!(mask(&line), "pushing with [REDACTED] now", "{}", shape.name);
        assert!(has_trigger(&line), "{}", shape.name);
    }
}

#[test]
fn the_fine_grained_github_token_that_leaked_is_masked_whole() {
    // github_pat_ + 22 chars + _ + 59 chars, the real layout.
    let token = format!("{}{}_{}", "github_pat_", "11AE34XHI0abcdefghijkl", "x".repeat(59));
    for line in [
        format!("GH_TOKEN={token}"),
        format!("\"CREATOR_DESKTOP_UPDATE_TOKEN\": \"{token}\""),
        format!("remote: https://{token}@github.com/o/r.git"),
        format!("{token}\n"),
    ] {
        let out = mask(&line);
        assert!(!out.contains("11AE34XHI0"), "{out}");
        assert!(!out.contains(&"x".repeat(20)), "{out}");
        assert!(out.contains(REDACTED), "{out}");
    }
}

#[test]
fn a_prefix_inside_a_longer_identifier_is_left_alone() {
    let inside = format!("my{}", fake("ghp_", 30));
    assert_eq!(mask(&inside), inside);
    let inside = format!("x_{}", fake("github_pat_", 30));
    assert_eq!(mask(&inside), inside);
}

#[test]
fn short_or_ordinary_words_are_not_secrets() {
    for text in [
        "ghp_ is the classic prefix",
        "xoxb- tokens start like this",
        "AKIA is followed by 16 characters",
        "the hf_ prefix",
        "sk_live_ keys are for production",
        "npm_ tokens",
        "nothing here",
        "",
    ] {
        assert_eq!(mask(text), text);
    }
}

#[test]
fn several_tokens_and_unicode_around_them_keep_the_rest_of_the_text() {
    let a = fake("ghs_", 36);
    let b = fake("xoxp-", 24);
    let text = format!("ă {a} și {b} — gata");
    assert_eq!(mask(&text), "ă [REDACTED] și [REDACTED] — gata");
}

#[test]
fn find_reports_the_prefix_length_for_stream_boundaries() {
    let token = fake("github_pat_", 30);
    let text = format!("ab {token}");
    let found = find(&text);
    assert_eq!(found, vec![Found { start: 3, end: 3 + token.len(), prefix_len: 11 }]);
}

#[test]
fn masking_twice_changes_nothing_more() {
    let text = format!("t={} {}", fake("glpat-", 24), fake("ASIA", 16));
    let once = mask(&text);
    assert_eq!(mask(&once), once);
}

#[test]
fn no_prefix_is_a_prefix_of_another() {
    for a in SHAPES {
        for b in SHAPES {
            if a.name != b.name {
                assert!(!b.prefix.starts_with(a.prefix), "{} / {}", a.name, b.name);
            }
        }
    }
}

#[test]
fn an_aws_key_id_masks_exactly_sixteen_characters() {
    let text = format!("{}Z tail", fake("AKIA", 16));
    assert_eq!(mask(&text), "[REDACTED]Z tail");
    let short = fake("AKIA", 15);
    assert_eq!(mask(&short), short);
}

#[test]
fn body_classes_match_their_regex() {
    for shape in SHAPES {
        for c in ['a', 'Z', '0', '_', '-', '.', ' ', 'ă'] {
            let token = format!("{}{}", shape.prefix, c.to_string().repeat(shape.min));
            let masked = mask(&token) == REDACTED;
            assert_eq!(masked, shape.body.accepts(c), "{} {c:?}", shape.name);
        }
    }
}

#[test]
fn mask_with_uses_the_surface_marker_and_contains_token_agrees_with_mask() {
    let token = fake("hf_", 34);
    let text = format!("key {token} end");
    assert_eq!(mask_with(&text, "[redacted]"), "key [redacted] end");
    assert!(contains_token(&text));
    for plain in ["hf_ alone", "nothing", "", "AKIA short"] {
        assert!(!contains_token(plain), "{plain}");
        assert_eq!(mask_with(plain, "[x]"), plain);
    }
    // A prefix inside an identifier is not a token for either.
    let inside = format!("my{}", fake("ghp_", 30));
    assert!(!contains_token(&inside));
}

#[test]
fn stream_overrides_keep_the_legacy_boundary_without_widening_native_refusals() {
    assert_eq!(STREAM_OVERRIDES.len(), 2);
    for stream in STREAM_OVERRIDES {
        assert_eq!((stream.body, stream.min, stream.max), (Body::WordDash, 6, None));
        assert!(!contains_token(&fake(stream.prefix, stream.min)));
    }
}

#[test]
fn keys_of_the_supported_xai_and_groq_providers_are_masked() {
    // The real layouts: 80 and 52 letters and digits after the prefix.
    for token in [fake("xai-", 80), fake("gsk_", 52)] {
        assert_eq!(mask(&format!("the key is {token}\n")), "the key is [REDACTED]\n");
        assert!(contains_token(&token));
    }
    // Real file names of the public provider package stay readable.
    let package = "xai";
    for (module, extension) in [
        ("responses-language-model", "ts"),
        ("chat-completions-streaming-options", "d.ts"),
    ] {
        let text = format!("{package}-{module}.{extension}");
        assert_eq!(mask(&text), text);
    }
}
