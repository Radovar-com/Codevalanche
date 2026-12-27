//! A key written straight after a letter that is not ASCII, as in Chinese or
//! Japanese text without spaces, is masked like a key after a space. The
//! interface reads word starts the same way.
//! Keys are assembled at run time so this file never trips a secret scan.
use codevalanche_agent_process::redaction::{self, AnswerStream, FormsStream};

const TAIL: &str = "Ab1Cd2Ef3Gh4";

fn keys() -> [String; 4] {
    [
        format!("{}{TAIL}", "sk-"),
        format!("{}{TAIL}", "ghp_"),
        format!("{}{}", "sk-ant-api03-", TAIL.repeat(3)),
        format!("MY_TOKEN={TAIL}"),
    ]
}

#[test]
fn a_key_is_masked_after_a_letter_of_any_script() {
    for before in ["密钥是", "キー", "clé", "ключ", "key "] {
        for key in keys() {
            let text = format!("{before}{key} ok");
            for (surface, out) in [
                ("owner", redaction::owner(&text, &[])),
                ("provider", redaction::provider(&text)),
                ("api", redaction::api_text(&text, &[])),
                ("diagnostic", redaction::diagnostic(&text)),
                ("answer", redaction::answer(&text)),
            ] {
                assert!(!out.contains(TAIL), "{surface}: {out}");
                assert!(out.starts_with(before) && out.ends_with(" ok"), "{surface}: {out}");
            }
        }
    }
}

#[test]
fn an_answer_cut_anywhere_shows_no_part_of_that_key() {
    for key in keys() {
        let text = format!("密钥是{key} ok\n");
        for (cut, _) in text.char_indices() {
            let mut stream = AnswerStream::default();
            let shown = [stream.push(&text[..cut]), stream.push(&text[cut..]), stream.flush()].concat();
            assert_eq!(shown, redaction::answer(&text), "cut at {cut}");
            assert!(!shown.contains(TAIL), "cut at {cut}: {shown}");
        }
    }
}

#[test]
fn text_without_a_key_reads_as_written() {
    for text in ["密钥是空的", "xsk-Ab1Cd2Ef3Gh4", "disk-Ab1Cd2Ef3Gh4", "请设置 token 然后重试", "clé: ask-me-anything"] {
        assert_eq!(redaction::owner(text, &[]), text);
        assert_eq!(redaction::answer(text), text);
    }
}

#[test]
fn an_authorization_header_is_masked_after_a_letter_of_any_script() {
    for before in ["密钥是", "キー", "clé", "ключ", "key "] {
        for scheme in ["Basic", "Bearer"] {
            let text = format!("{before}Authorization: {scheme} {TAIL} ok");
            for (surface, out) in [
                ("provider", redaction::provider(&text)),
                ("diagnostic", redaction::diagnostic(&text)),
                ("answer", redaction::answer(&text)),
            ] {
                assert_eq!(out, format!("{before}Authorization: [REDACTED] ok"), "{surface}");
            }
        }
    }
}

#[test]
fn a_whole_named_value_is_masked_after_a_letter_of_any_script() {
    for before in ["密钥是", "キー", "clé", "ключ", "key "] {
        for (value, shown) in [
            (format!("{{\"a\":\"two {TAIL}\"}}"), "[REDACTED]"),
            (format!("[\"one two\",\"{TAIL}\"]"), "[REDACTED]"),
            (format!("\"two\n{TAIL}\""), "\"[REDACTED]\""),
        ] {
            let text = format!("{before}MY_TOKEN={value} ok");
            for (surface, out) in [("diagnostic", redaction::diagnostic(&text)), ("answer", redaction::answer(&text))] {
                assert_eq!(out, format!("{before}MY_TOKEN={shown} ok"), "{surface}");
            }
        }
    }
}

/// A signed token, a bearer value and a password in an address: what the text
/// holds, and what may be shown of it.
fn forms() -> [(String, &'static str); 3] {
    let part = TAIL.repeat(2);
    [
        (format!("{}{part}.{part}.{part}", "eyJ"), "[REDACTED]"),
        (format!("Bearer {part}"), "Bearer [REDACTED]"),
        (format!("https://ana:{part}@host.example"), "https://ana:[REDACTED]@host.example"),
    ]
}

#[test]
fn a_known_form_is_masked_after_a_letter_of_any_script() {
    for before in ["密钥是", "キー", "clé", "ключ", "key "] {
        for (value, shown) in forms() {
            let (text, expected) = (format!("{before}{value} ok"), format!("{before}{shown} ok"));
            assert_eq!(redaction::known_forms(&text), expected);
            assert_eq!(redaction::answer(&text), expected);
        }
        let google = format!("{before}{}{TAIL} ok", "AIza");
        assert_eq!(redaction::diagnostic(&google), format!("{before}[REDACTED] ok"));
        let google = format!("{before}{}{} ok", "AIza", &TAIL.repeat(3)[..35]);
        assert_eq!(redaction::api_text(&google, &[]), format!("{before}[REDACTED] ok"));
    }
}

#[test]
fn a_known_form_cut_anywhere_shows_no_part_of_its_value() {
    for (value, _) in forms() {
        let text = format!("密钥是{value} ok\n");
        for (cut, _) in text.char_indices() {
            let mut answer = AnswerStream::default();
            let shown = [answer.push(&text[..cut]), answer.push(&text[cut..]), answer.flush()].concat();
            assert_eq!(shown, redaction::answer(&text), "answer cut at {cut}");
            let mut forms = FormsStream::default();
            let shown = [forms.push(&text[..cut]), forms.push(&text[cut..]), forms.flush()].concat();
            assert_eq!(shown, redaction::known_forms(&text), "journal cut at {cut}");
        }
    }
}
