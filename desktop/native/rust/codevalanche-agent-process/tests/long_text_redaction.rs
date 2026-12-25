//! A long text that names a token but holds no key is kept as written, and a
//! key in one is still the only thing masked.
//! Keys are assembled at run time so this file never trips a secret scan.
use codevalanche_agent_process::redaction;

const LINE: &str = "The sync job reads each file and writes the merged result back to disk.\n";

fn long(first: &str) -> String {
    format!("{first}{}", LINE.repeat(8_000))
}

#[test]
fn a_long_text_that_names_a_token_is_not_hidden() {
    let text = long("Refresh the token first.\n");
    assert!(redaction::answer(&text) == text, "the kept answer is not the written one");
    assert!(redaction::diagnostic(&text) == text, "the diagnostic is not the written one");
    let line = text.replace('\n', " ");
    assert!(redaction::owner(&line, &[]) == line, "one long line is not the written one");
    assert!(redaction::provider(&line) == line, "one long line is not the written one");
    assert!(redaction::api_text(&line, &[]) == line, "one long line is not the written one");
}

#[test]
fn a_key_at_either_end_of_a_long_text_is_masked() {
    let key = "Ab1Cd2Ef3Gh4";
    let text = format!("{}MY_TOKEN={key}\n", long(&format!("API_KEY={key}\n")));
    let masked = text.replace(key, "[REDACTED]");
    assert!(redaction::answer(&text) == masked, "answer");
    assert!(redaction::owner(&text, &[]) == masked, "owner");
}
