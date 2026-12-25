//! A key written straight after a letter that is not ASCII, as in Chinese or
//! Japanese text without spaces, is masked like a key after a space. The
//! interface reads word starts the same way.
//! Keys are assembled at run time so this file never trips a secret scan.
use codevalanche_agent_process::redaction::{self, AnswerStream};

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
