//! V13: an invented key of every shape the native redactors know, cut at every
//! character, never reaches what is shown, and the text around it is complete.
use codevalanche_agent_process::redaction::{answer, known_forms, owner, AnswerStream, FormsStream};
use codevalanche_agent_process::secret_stream::{SecretStreamSource, SecretTextStream};
use codevalanche_redaction::{Body, SHAPES};
use std::rc::Rc;

fn keys() -> Vec<(&'static str, String, String)> {
    // Named here and not read from the list, so one that drops out of it fails.
    let body = |length: usize| "aB3xQ9mK2pL7vR4t".chars().cycle().take(length).collect::<String>();
    let named = [
        ("moonshot", "sk-", 48),
        ("openai", "sk-proj-", 100),
        ("anthropic", "sk-ant-api03-", 90),
        ("openrouter", "sk-or-v1-", 64),
        ("grok", "xai-", 80),
        ("gemini", "AIza", 35),
        ("google access", "ya29.", 60),
        ("google client", "GOCSPX-", 28),
        ("github", "ghp_", 36),
    ]
    .map(|(name, prefix, length)| (name, format!("{prefix}{}", body(length)), body(length)[length - 10..].to_owned()));
    SHAPES
        .iter()
        .map(|shape| {
            let alphabet = if shape.body == Body::UpperDigit { "AB3XQ9MK2PL7VR4T" } else { "aB3xQ9mK2pL7vR4t" };
            let length = shape.max.unwrap_or(shape.min.max(24)).max(shape.min);
            let body: String = alphabet.chars().cycle().take(length).collect();
            (shape.name, format!("{}{body}", shape.prefix), body[body.len() - 10..].to_owned())
        })
        .chain(named)
        .collect()
}
fn shown(parts: &[&str]) -> String {
    let mut stream = AnswerStream::default();
    let mut out: String = parts.iter().map(|part| stream.push(part)).collect();
    out.push_str(&stream.flush());
    out
}
fn codex_shown(parts: &[&str]) -> String {
    let source = SecretStreamSource::default();
    let mut stream = SecretTextStream::new(Rc::new(source.clone()), Vec::new());
    let mut forms = FormsStream::default();
    let mut out = String::new();
    for part in parts {
        let units: Vec<u16> = part.encode_utf16().collect();
        let at = source.append(&units);
        out.push_str(&forms.push(&String::from_utf16_lossy(&stream.push(at, &units))));
    }
    out.push_str(&forms.push(&String::from_utf16_lossy(&stream.finish())));
    out + &forms.flush()
}

#[test]
fn a_key_cut_at_every_character_is_never_shown() {
    let mut cuts = 0;
    for (name, key, tail) in keys() {
        for text in [
            format!("{key} is first, then the rest."),
            format!("Use this: {key} and then the rest."),
            format!("The rest stands before {key}"),
            format!("One {key} and two {key}\nand then the rest."),
        ] {
            let whole = answer(&text);
            assert!(!whole.contains(&tail), "{name}: whole answer");
            assert!(!owner(&text, &[]).contains(&tail), "{name}: whole owner text");
            for cut in 1..text.len() {
                let parts = [&text[..cut], &text[cut..]];
                assert_eq!(shown(&parts), whole, "{name}: cut at {cut}");
                let codex = codex_shown(&parts);
                assert!(!codex.contains(&tail), "{name}: codex, cut at {cut}");
                for words in ["and then the rest.", "is first, then the rest.", "The rest stands before "] {
                    assert_eq!(codex.contains(words), text.contains(words), "{name}: codex, cut at {cut}: {codex}");
                }
                cuts += 1;
            }
            let each: Vec<&str> = text.split_inclusive(|_: char| true).collect();
            assert_eq!(shown(&each), whole, "{name}: one character at a time");
            assert!(!codex_shown(&each).contains(&tail), "{name}: codex, one character at a time");
        }
    }
    assert!(cuts > 5_000, "only {cuts} cuts were tried");
    println!("{} shapes, {cuts} cuts", keys().len());
}

/// What only the name before it, or its own three parts, tells apart.
#[test]
fn a_token_a_bearer_and_a_urls_password_cut_anywhere_are_never_shown() {
    let (a, b) = ("aB3xQ9mK2pL7vR4t".repeat(2), "Zx8cV5bN1mQ6wE0r".repeat(2));
    let telling = "V5bN1mQ6";
    let mut cuts = 0;
    for (secret, name) in [
        (format!("eyJ{a}.eyJ{a}.{b}"), ""),
        (format!("Authorization: Bearer {b}"), ""),
        (format!("curl -H 'authorization: bearer {b}=='"), "curl -H "),
        (format!("postgres://app:{b}@db.example.test:5432/main"), "postgres://app:"),
        (format!("https://robot:{b}@git.example.test/x.git"), "@git.example.test/x.git"),
        (format!("{{\"db_password\": \"{b}\", \"port\": 5432}}"), "\"port\": 5432"),
        (format!("passphrase = {b}"), "passphrase = "),
    ] {
        for text in [format!("The rest stands before {secret} and then the rest."), format!("{secret}\nlast line\n"), format!("{secret} {secret}")] {
            let whole = known_forms(&owner(&text, &[]));
            assert!(!whole.contains(telling), "{whole}");
            for cut in 1..text.len() {
                for parts in [vec![&text[..cut], &text[cut..]], vec![&text[..cut], &text[cut..(cut + 3).min(text.len())], &text[(cut + 3).min(text.len())..]]] {
                    let codex = codex_shown(&parts);
                    assert_eq!(codex, whole, "cut at {cut}");
                    assert!(codex.contains(name));
                    assert!(!shown(&parts).contains(telling), "cut at {cut}");
                    cuts += 1;
                }
            }
            let each: Vec<&str> = text.split_inclusive(|_: char| true).collect();
            assert_eq!(codex_shown(&each), whole, "one character at a time");
        }
    }
    assert!(cuts > 3_000, "only {cuts} cuts were tried");
    println!("{cuts} cuts");
}

/// In code a line break is written `\n`, and the name after it is glued to it.
#[test]
fn a_key_after_a_written_line_break_is_never_shown() {
    let key = "aB3xQ9mK2pL7vR4t";
    for line in [
        format!("\"A=1\\nSECRET={key}\\nB=2\","), format!("\"A=1\\nTOKEN={key}\""), format!("'A=1\\r\\nAPI_KEY={key}' > .env"),
        format!("printf 'A=1\\nexport TOKEN={key}\\n'"), format!("\"A=1\\nSECRET=\\\"{key}\\\"\\nB=2\""), format!("\"A=1\\ntoken = '{key}'\""),
        format!("\"A=1\\nPASSWORD={key}\\nB=2\""), format!("\"A=1\\nMY_SECRET={key}\\nB=2\""), format!("\"\\\\nSECRET={key}\\\\nB=2\""),
        format!("\"A=1\\nSECRET=abc({key})\\nB=2\""), format!("\"A=1\\nSECRET=x.{key}\\nB=2\""),
        // An address with a colon and no `@`: the value ends before the address could.
        format!("\"\\nSECRET=https://u:{key}\\n\""), format!("'A=1\\nexport TOKEN=redis://u:{key};B=2'"), format!("\"\\nSECRET=https://u:{key}, b\""),
        // The password after it is hidden first; the key before it still is one.
        format!("\"A=1\\nTOKEN={key}&password=abc123\\nB=2\""), format!("'\\nSECRET={key}&db.password=abc123'"),
    ] {
        for text in [line.clone(), format!("Write it:\n{line}\nand then the rest.\n")] {
            assert!(!answer(&text).contains(key), "{text} -> {}", answer(&text));
            assert!(!known_forms(&owner(&text, &[])).contains(key), "{text}");
            assert!(text.lines().count() == 1 || answer(&text).ends_with("\nand then the rest.\n"));
            for cut in 1..text.len() {
                assert!(!shown(&[&text[..cut], &text[cut..]]).contains(key), "{text} cut at {cut}");
                assert!(!codex_shown(&[&text[..cut], &text[cut..]]).contains(key), "{text}: codex, cut at {cut}");
            }
            let each: Vec<&str> = text.split_inclusive(|_: char| true).collect();
            assert!(!shown(&each).contains(key) && !codex_shown(&each).contains(key), "{text}");
        }
    }
    // Nothing to hide: the same wherever it is cut.
    for text in [
        "\"A=1\\nSECRET=\\nB=2\"", "\"A=1\\nTOKEN=${TOKEN}\\n\"", "f\"A=1\\nTOKEN={token}\\n\"", "\"\\nTOKEN=\" + token", "'\\nSECRET='+value+'\\n'",
        "\"\\nAPI_KEY=<your key>\"", "\"\\nTOKEN=...\"", "\"\\nTOKEN=%s\\n\"", "split(\"\\ntoken = next(it)\")", "\"\\nsecretary=yes\"",
        "'x\\nTOKEN=getToken(a,b); SECRET=settings.SECRET;'", "'x\\nSECRET=settings.SECRET;'", "\"x\\nTOKEN=***REDACTED***\\n\"",
    ] {
        assert_eq!(known_forms(text), text);
        assert_eq!(answer(text), text);
        for cut in 1..text.len() {
            assert_eq!(shown(&[&text[..cut], &text[cut..]]), text, "cut at {cut}");
            assert_eq!(codex_shown(&[&text[..cut], &text[cut..]]), text, "codex, cut at {cut}");
        }
    }
}

#[test]
fn ordinary_text_is_shown_with_its_first_chunk_and_unchanged() {
    let text = "Fișierul C:\\lucru\\main.rs, commit 3f786850e387550fdab836ed7e6dc881de23001b, /usr/lib/x86_64: gata. ";
    let mut stream = AnswerStream::default();
    let first = stream.push(text);
    assert!(first.starts_with("Fișierul C:\\lucru\\main.rs"), "{first}");
    assert_eq!(format!("{first}{}", stream.flush()), text);
    assert_eq!(codex_shown(&[text]), text);
    // Text that only looks like the start of one passes whole, and does not wait for the end.
    let mut forms = FormsStream::default();
    let text = "Bearer tokens, see http://localhost:3000/a and https://example.test: password = getPassword()\nevery eye sees the bearer of news. ";
    let first = forms.push(text);
    assert_eq!(first, text);
    assert_eq!(first + &forms.flush(), text);
}

/// Prints how much text waits, and what a chunk costs.
#[test]
fn the_first_fragment_does_not_wait_for_the_end() {
    let chunks: Vec<String> = (0..2_000).map(|n| format!("cuvântul {n}, ")).collect();
    let mut stream = AnswerStream::default();
    let started = std::time::Instant::now();
    let first = stream.push(&chunks[0]);
    let first_us = started.elapsed().as_micros();
    assert!(!first.is_empty(), "the first chunk is shown at once");
    let (mut given, mut out, mut behind) = (chunks[0].len(), first.len(), 0);
    for chunk in &chunks[1..] {
        given += chunk.len();
        out += stream.push(chunk).len();
        behind = behind.max(given - out);
    }
    let all_ms = started.elapsed().as_millis();
    assert!(behind <= 64, "{behind} bytes waited");
    assert_eq!(out + stream.flush().len(), given);
    println!("first fragment {first_us} us; {} chunks in {all_ms} ms; at most {behind} bytes waited", chunks.len());
}
