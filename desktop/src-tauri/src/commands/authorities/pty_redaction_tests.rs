use super::*;
use serde_json::Value;

#[test]
fn a_long_known_secret_is_withheld_until_it_can_be_redacted() {
    let secret = format!("a{}", "b".repeat(699));
    let mut redactor = SecretRedactor::new(vec![Secret::new("PRIVATE_KEY", &secret)]);

    let first = redactor.redact_chunk(&secret[..600]);
    assert!(first.text.is_empty(), "a credential prefix was published");
    assert_eq!(first.held_characters, 600);

    let second = redactor.redact_chunk(&format!("{}\n", &secret[600..]));
    let published = format!("{}{}", second.text, redactor.drain_held().text);
    assert_eq!(published, format!("{PLACEHOLDER}\n"));

    let ordinary = redactor.redact_chunk("ready> ");
    assert_eq!(ordinary.text, "ready> ");
    assert_eq!(ordinary.held_characters, 0);
}

#[test]
fn control_string_payloads_redact_secrets_at_every_chunk_boundary() {
    let secret = "audit-only-opaque-secret";
    for (prefix, suffix) in [
        ("\u{1b}]0;", "\u{7}"),
        ("\u{1b}]8;;https://example.invalid/?token=", "\u{1b}\\"),
        ("\u{1b}P", "\u{1b}\\"),
        ("\u{1b}_", "\u{1b}\\"),
    ] {
        let input = format!("{prefix}{secret}{suffix}ready\n");
        let expected = format!("{prefix}{PLACEHOLDER}{suffix}ready\n");
        for split in 0..=input.len() {
            let mut redactor = SecretRedactor::new(vec![Secret::new("API_KEY", secret)]);
            let first = redactor.redact_chunk(&input[..split]);
            let second = redactor.redact_chunk(&input[split..]);
            let drained = redactor.drain_held();
            let published = format!("{}{}{}", first.text, second.text, drained.text);
            assert_eq!(published, expected, "control string split at {split}");
            assert_eq!(redactor.redacted_spans, 1);
        }
    }
}

#[test]
fn long_known_secret_with_sgr_is_held_until_it_can_be_masked() {
    let secret = format!("{}{}{}", "a".repeat(300), "b".repeat(300), "c".repeat(100));
    let decorated = format!(
        "{}\u{1b}[31m{}\u{1b}[0m{}",
        &secret[..300],
        &secret[300..600],
        &secret[600..]
    );
    let mut redactor = SecretRedactor::new(vec![Secret::new("TEST_SECRET", &secret)]);
    let first = redactor.redact_chunk(&format!(
        "head {}\u{1b}[31m{}",
        &secret[..300],
        &secret[300..600]
    ));
    assert_eq!(
        first.text, "head ",
        "a 600-character prefix must not be published"
    );
    let last = redactor.redact_chunk(&format!("\u{1b}[0m{} tail", &secret[600..]));
    assert_eq!(
        format!("{}{}{}", first.text, last.text, redactor.drain_held().text),
        format!("head {PLACEHOLDER}\u{1b}[31m\u{1b}[0m tail")
    );
    // Exercise every split, including inside SGR introducers and parameters.
    for split in 4..decorated.len() {
        let mut redactor = SecretRedactor::new(vec![Secret::new("TEST_SECRET", &secret)]);
        let first = redactor.redact_chunk(&decorated[..split]);
        let last = redactor.redact_chunk(&format!("{}!", &decorated[split..]));
        let output = format!("{}{}{}", first.text, last.text, redactor.drain_held().text);
        assert_eq!(
            output,
            format!("{PLACEHOLDER}\u{1b}[31m\u{1b}[0m!"),
            "split {split}"
        );
    }
}

#[test]
fn a_repeated_prefix_cannot_split_a_complete_known_secret() {
    for secret in ["abcdTOKENabcd".to_owned(), "q".repeat(700)] {
        for decorated in [
            secret.clone(),
            format!("{}\u{1b}[31m{}\u{1b}[0m", &secret[..4], &secret[4..]),
        ] {
            let mut redactor = SecretRedactor::new(vec![Secret::new("TEST_SECRET", &secret)]);
            let first = redactor.redact_chunk(&decorated);
            let next = redactor.redact_chunk("!");
            let output = format!("{}{}{}", first.text, next.text, redactor.drain_held().text);
            let expected = if decorated == secret {
                format!("{PLACEHOLDER}!")
            } else {
                format!("{PLACEHOLDER}\u{1b}[31m\u{1b}[0m!")
            };
            assert_eq!(output, expected, "complete match crossed the hold boundary");
        }
    }
}

#[test]
fn an_unterminated_control_string_redacts_its_payload_when_drained() {
    let secret = "audit-only-opaque-secret";
    let mut redactor = SecretRedactor::new(vec![Secret::new("API_KEY", secret)]);
    let chunk = redactor.redact_chunk(&format!("\u{1b}]0;{secret}"));
    let drained = redactor.drain_held();
    assert_eq!(
        format!("{}{}", chunk.text, drained.text),
        format!("\u{1b}]0;{PLACEHOLDER}")
    );
    assert_eq!(redactor.redacted_spans, 1);
}

#[test]
fn a_long_control_string_redacts_a_secret_crossing_the_context_window() {
    let secret = "audit-only-opaque-secret";
    let prefix = format!("\u{1b}]0;{}", "safe-".repeat(110));
    let mut redactor = SecretRedactor::new(vec![Secret::new("API_KEY", secret)]);
    let first = redactor.redact_chunk(&format!("{prefix}{}", &secret[..12]));
    assert!(!first.text.contains(&secret[..12]));
    let second = redactor.redact_chunk(&format!("{}\u{7}", &secret[12..]));
    let drained = redactor.drain_held();
    assert_eq!(
        format!("{}{}{}", first.text, second.text, drained.text),
        format!("{prefix}{PLACEHOLDER}\u{7}")
    );
}

#[test]
fn long_known_secret_without_escapes_is_held() {
    let secret = format!("{}z", "q".repeat(699));
    let mut redactor = SecretRedactor::new(vec![Secret::new("TEST_SECRET", &secret)]);
    assert_eq!(redactor.redact_chunk(&secret[..600]).text, "");
    let last = redactor.redact_chunk(&format!("{}!", &secret[600..]));
    assert_eq!(
        format!("{}{}", last.text, redactor.drain_held().text),
        format!("{PLACEHOLDER}!")
    );
}

#[test]
fn escape_padding_does_not_evict_a_short_published_prefix() {
    let secret = "abcdefgh12345678";
    let mut redactor = SecretRedactor::new(vec![Secret::new("TEST_SECRET", secret)]);
    let first = redactor.redact_chunk("abc");
    assert_eq!(first.text, "abc"); // Deliberate existing four-unit hold floor.
    let padding = "\u{1b}[31m".repeat(5000);
    assert_eq!(redactor.redact_chunk(&padding).text, padding);
    let last = redactor.redact_chunk("defgh12345678!");
    assert_eq!(format!("{}{}", last.text, redactor.drain_held().text), format!("{PLACEHOLDER}!"));
}

#[test]
fn excessive_escape_padding_fails_closed_with_bounded_retained_state() {
    let secret = "abcdefgh12345678";
    let mut redactor = SecretRedactor::new(vec![Secret::new("TEST_SECRET", secret)]);
    assert!(redactor.redact("abcdefgh").unwrap().text.is_empty());
    let mut refused = false;
    for _ in 0..4096 {
        match redactor.redact("\u{1b}[31m") {
            Ok(output) => assert!(output.text.is_empty(), "pending prefix escaped"),
            Err(RedactionUnavailable) => {
                refused = true;
                break;
            }
        }
        assert!(redactor.carry.len() <= MAX_HOLD_BACK_CHARS * 8);
    }
    assert!(
        refused,
        "escape padding must not grow carry without a bound"
    );
    assert!(redactor.drain().is_err());
    assert!(redactor.redact("12345678").is_err());
    assert!(redactor.carry.is_empty());
    assert!(redactor.lookbehind.is_empty());
}

fn parity_document() -> Value {
    serde_json::from_str(include_str!("fixtures/pty-redaction/parity.json"))
        .expect("parity fixtures are not valid JSON")
}

/// THE GATE. Every published byte AND every hold-back decision must equal
/// what the production `.cjs` redactor produced on the same chunk sequence.

/// The security property itself, independent of parity: no fixture's secret
/// may appear in what the port publishes, however the chunks were split.
#[test]
fn no_secret_survives_any_chunking_in_the_corpus() {
    let document = parity_document();
    for fixture in document["fixtures"].as_array().expect("fixtures") {
        let name = fixture["name"].as_str().unwrap_or("<unnamed>");
        let secrets: Vec<Secret> = fixture["secrets"]
            .as_array()
            .expect("secrets")
            .iter()
            .map(|secret| {
                Secret::new(
                    secret["name"].as_str().unwrap_or_default(),
                    secret["value"].as_str().unwrap_or_default(),
                )
            })
            .collect();
        let raw_values: Vec<String> = fixture["secrets"]
            .as_array()
            .expect("secrets")
            .iter()
            .map(|secret| secret["value"].as_str().unwrap_or_default().to_owned())
            .collect();
        let mut redactor = SecretRedactor::new(secrets);
        let mut published = String::new();
        for chunk in fixture["chunks"].as_array().expect("chunks") {
            published.push_str(
                &redactor
                    .redact_chunk(chunk.as_str().unwrap_or_default())
                    .text,
            );
        }
        published.push_str(&redactor.drain_held().text);
        for value in raw_values {
            assert!(
                !published.contains(&value),
                "{name}: the secret reached the published stream"
            );
        }
    }
}

#[test]
fn the_environment_enumeration_matches_the_production_leaf() {
    let document = parity_document();
    for case in document["environment"].as_array().expect("environment") {
        let name = case["name"].as_str().unwrap_or("<unnamed>");
        let env: BTreeMap<String, String> = case["env"]
            .as_object()
            .expect("env")
            .iter()
            .map(|(key, value)| (key.clone(), value.as_str().unwrap_or_default().to_owned()))
            .collect();
        let observed = collect_secret_values(&env);
        let expected = case["secrets"].as_array().expect("secrets");
        assert_eq!(
            observed.len(),
            expected.len(),
            "{name}: secret count differs"
        );
        for (secret, expected_secret) in observed.iter().zip(expected.iter()) {
            assert_eq!(
                secret.name,
                expected_secret["name"].as_str().unwrap_or_default()
            );
            assert_eq!(
                text_of(&secret.value),
                expected_secret["value"].as_str().unwrap_or_default(),
                "{name}: value differs (trimming)"
            );
            assert_eq!(
                secret.fingerprint,
                expected_secret["fingerprint"].as_str().unwrap_or_default()
            );
        }
    }
}

#[test]
fn fingerprints_match_the_production_hash() {
    let document = parity_document();
    for case in document["fingerprints"].as_array().expect("fingerprints") {
        let value = units(case["value"].as_str().unwrap_or_default());
        assert_eq!(
            fingerprint(&value),
            case["fingerprint"].as_str().unwrap_or_default()
        );
    }
}

#[test]
fn a_redaction_event_carries_a_fingerprint_and_never_the_value() {
    let secret = "sk-ant-api03-QQfB7mZ2pLxNvR8sK1tYwE4dJ6hG9cA0uI3oP5nX7bV2mQ";
    let mut redactor = SecretRedactor::new(vec![Secret::new("ANTHROPIC_API_KEY", secret)]);
    let outcome = redactor.redact_chunk(&format!("value {secret} end\r\n"));
    let drained = redactor.drain_held();
    let events: Vec<&RedactionEvent> =
        outcome.events.iter().chain(drained.events.iter()).collect();
    assert!(!events.is_empty(), "the secret was not redacted at all");
    for event in events {
        assert!(event.fingerprint.starts_with("fp1:"));
        assert!(!event.fingerprint.contains(secret));
        // Law A4: an event is a shape, a size and a fingerprint.
        assert!(event.characters > 0);
        assert!(!secret.contains(&event.fingerprint));
    }
}

#[test]
fn the_redactor_trait_reports_spans_and_drains_what_it_held() {
    let secret = "sk-ant-api03-QQfB7mZ2pLxNvR8sK1tYwE4dJ6hG9cA0uI3oP5nX7bV2mQ";
    let mut redactor: Box<dyn Redactor> = Box::new(SecretRedactor::new(vec![Secret::new(
        "ANTHROPIC_API_KEY",
        secret,
    )]));
    let first = redactor
        .redact(&format!("head {}", &secret[..20]))
        .expect("redact");
    // The tail that could still become a secret is withheld, not published.
    assert!(!first.text.contains(&secret[..20]));
    let second = redactor
        .redact(&format!("{} tail", &secret[20..]))
        .expect("redact");
    let drained = redactor.drain().expect("drain");
    let published = format!("{}{}{}", first.text, second.text, drained.text);
    assert!(
        !published.contains(secret),
        "the split secret was published"
    );
    assert!(published.contains(PLACEHOLDER));
    assert!(published.starts_with("head "));
    assert!(published.ends_with(" tail"));
}

#[test]
fn this_module_contains_no_raw_control_bytes() {
    // The same byte-scan the shipped corpus runs against the `.cjs` leaf: a
    // control character typed into a matcher survives review invisibly.
    let source = include_str!("pty_redaction.rs");
    let offenders: Vec<u32> = source
        .chars()
        .map(u32::from)
        .filter(|code| {
            (*code < 0x20 && *code != 0x09 && *code != 0x0a && *code != 0x0d) || *code == 0x7f
        })
        .collect();
    assert!(
        offenders.is_empty(),
        "raw control bytes in the source: {offenders:?}"
    );
}

/// RV2b r9 N3: live terminal output masks the Basic, xAI and Slack shapes
/// too, also when the token arrives split across two frames.
#[test]
fn n10_r10_n3_live_output_masks_basic_xai_and_slack_shapes() {
    let tokens = [
        format!("Authorization: Basic {}", "dXNlcjpwYXNzd29yZDEyMzQ="),
        format!("key {}{}", "xai-", "AbCdEfGhIjKlMnOpQrStUvWx"),
        format!("slack {}{}", "xoxb-", "1234567890-abcdefghij"),
    ];
    for line in tokens {
        let secret = line.split(' ').last().unwrap().to_owned();
        let body = secret.split_once(['-', ' ']).map(|(_, b)| b.to_owned()).unwrap_or(secret.clone());
        for split in [5, line.len() / 2, line.len() - 3] {
            let mut redactor: Box<dyn Redactor> = Box::new(SecretRedactor::new(vec![]));
            let first = redactor.redact(&line[..split]).expect("redact");
            let second = redactor.redact(&format!("{} done", &line[split..])).expect("redact");
            let drained = redactor.drain().expect("drain");
            let published = format!("{}{}{}", first.text, second.text, drained.text);
            assert!(!published.contains(&body), "{line} split at {split}: {published}");
            assert!(published.contains(PLACEHOLDER), "{published}");
        }
    }
}

/// The terminal masks every vendor key the one shared list knows, whole or
/// split anywhere. It kept its own list, without GitLab, AWS, Hugging Face,
/// npm, Stripe, Google sign-in, Groq and DigitalOcean keys.
#[test]
fn live_output_masks_every_shape_of_the_shared_list() {
    for shape in codevalanche_redaction::SHAPES {
        let body = "AB2CD3EF".repeat(shape.max.unwrap_or(shape.min + 8).div_ceil(8));
        let body = &body[..shape.max.unwrap_or(shape.min + 8)];
        let line = format!("key {}{body} done", shape.prefix);
        for split in 0..=line.len() {
            let mut redactor = SecretRedactor::new(vec![]);
            let published = [redactor.redact_chunk(&line[..split]).text, redactor.redact_chunk(&line[split..]).text, redactor.drain_held().text].concat();
            assert_eq!(published, format!("key {}{PLACEHOLDER} done", shape.prefix), "{} split at {split}", shape.name);
        }
    }
}

/// A letter typed at the prompt shows at once, also when the word so far
/// begins like a key: `gh`, `npm`, `sudo`. The start of a key is public and
/// stays visible anyway, and the text already shown is still matched.
#[test]
fn a_word_that_begins_like_a_key_is_shown_as_it_is_typed() {
    for word in ["gh", "npm", "sudo", "sk", "hf", "xo", "glab", "Basic"] {
        let mut redactor = SecretRedactor::new(vec![]);
        for letter in word.chars() {
            assert_eq!(redactor.redact_chunk(&letter.to_string()).text, letter.to_string(), "{word}");
        }
    }
}
