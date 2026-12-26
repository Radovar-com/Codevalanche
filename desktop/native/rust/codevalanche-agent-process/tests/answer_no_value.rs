//! A finished answer keeps code that gives a password no value, and still hides one that has it.
use codevalanche_agent_process::redaction::{answer, AnswerStream};

#[test]
fn a_default_of_nothing_stays_and_a_value_does_not() {
    for code in ["def login(user, password=None):", "def login(password=None, user=None):", "f(password=null)", "let x = {password: undefined}"] {
        assert_eq!(answer(code), code);
    }
    for text in ["password=None7hunter", "password=nullable-9x2", "PASSWORD=hunter22"] {
        let shown = answer(text);
        assert!(shown.contains("[REDACTED]") && !shown.contains("hunter") && !shown.contains("9x2"), "{shown}");
    }
}

fn shown(parts: &[&str]) -> String {
    let mut stream = AnswerStream::default();
    let out: String = parts.iter().map(|part| stream.push(part)).collect();
    out + &stream.flush()
}

/// A count, a call named like its variable and empty quotes hold no key; the
/// same names with a value still hide it. The same wherever the text is cut.
#[test]
fn a_count_a_call_and_empty_quotes_stay_and_a_value_does_not() {
    for code in [
        "max_token=4096", "MAX_TOKEN=128000", "f(max_token=4096, x=1)", "CSRF_TOKEN=csrf_token(request)",
        "password=\"\"", "password = ''", "connect(user, password=\"\", port=1)", "PASSWORD=\"\"\nPORT=3000\n", "password=\"\";",
    ] {
        assert_eq!(answer(code), code);
        for cut in (1..code.len()).filter(|cut| code.is_char_boundary(*cut)) {
            assert_eq!(shown(&[&code[..cut], &code[cut..]]), code, "cut at {cut}");
        }
    }
    let key = "aB3xQ9mK2pL7vR4t";
    for text in [
        format!("API_KEY={key}"), format!("TOKEN={key}"), format!("SECRET={key}"), format!("PASSWORD={key}"),
        format!("max_token={key}"), format!("CSRF_TOKEN={key}"), format!("CSRF_TOKEN=csrf({key})"), format!("API_KEY=api_key(\"{key}\")"), format!("DB_PASSWORD=db_password('{key}')"), format!("password=\"{key}\""),
        format!("password=\"\"{key}"), format!("password=\"\"\"{key}\"\"\""), format!("PASSWORD=''{key}"), format!("PASSWORD=\"\"'{key}'"),
    ] {
        assert!(!answer(&text).contains(key), "{text} -> {}", answer(&text));
        for cut in 1..text.len() {
            assert!(!shown(&[&text[..cut], &text[cut..]]).contains(key), "{text}, cut at {cut}");
        }
    }
    // A number that may be a password or a one-time code is hidden.
    for text in ["password=48291357", "TOKEN=4829135", "otp_token=482913"] {
        assert!(answer(text).ends_with("=[REDACTED]"), "{text}");
    }
}
