//! The field rules of an event stream, and the corpus the engine's own reader is held to.
use super::*;
use serde_json::Value;

const CORPUS: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/fixtures/codevalanche-sse-parity-fixtures.json"));

fn data(items: Vec<Item>) -> Vec<String> {
    items.into_iter().map(|item| match item {
        Item::Event(data) | Item::Named { data, .. } => data,
        Item::Done => "[DONE]".into(),
    }).collect()
}
/// Everything the pieces and then the end of the stream give.
fn run(pieces: &[&[u8]]) -> Result<Vec<String>, Error> {
    let mut parser = Parser::new();
    let mut read = Vec::new();
    for piece in pieces {
        read.extend(data(parser.push(piece)?));
    }
    read.extend(data(parser.finish()?));
    Ok(read)
}
fn whole(text: &str) -> Vec<String> {
    run(&[text.as_bytes()]).unwrap()
}

#[test]
fn the_shared_corpus_is_read_the_same_whole_and_at_every_cut() {
    let corpus: Value = serde_json::from_str(CORPUS).unwrap();
    let mut read = 0;
    for case in corpus["cases"].as_array().unwrap() {
        // The bound of this parser is fixed: the next test holds it.
        if case.get("maxEventBytes").is_some() {
            continue;
        }
        let name = case["name"].as_str().unwrap();
        let bytes: Vec<u8> = match case["inputHex"].as_str() {
            Some(hex) => (0..hex.len()).step_by(2).map(|at| u8::from_str_radix(&hex[at..at + 2], 16).unwrap()).collect(),
            None => case["input"].as_str().unwrap().as_bytes().to_vec(),
        };
        let expected = if case["error"].is_null() {
            // This reader also gives the last event when the stream ends without its blank line.
            let rest = case["trailingText"].as_str().and_then(|text| text.strip_prefix("data: "));
            Ok(case["frames"].as_array().unwrap().iter().map(|frame| frame.as_str().unwrap()).chain(rest).map(str::to_owned).collect())
        } else {
            assert_eq!(case["error"], "invalid_utf8", "{name}");
            Err(Error::InvalidUtf8)
        };
        assert_eq!(run(&[&bytes]), expected, "{name}");
        assert_eq!(run(&bytes.chunks(1).collect::<Vec<_>>()), expected, "{name}, byte by byte");
        for cut in 1..bytes.len() {
            assert_eq!(run(&[&bytes[..cut], &bytes[cut..]]), expected, "{name}, cut at {cut}");
        }
        read += 1;
    }
    assert!(read >= 11, "{read}");
}

#[test]
fn an_event_over_the_limit_is_refused_in_one_line_and_in_many() {
    let line = "x".repeat(EVENT_CHARACTER_LIMIT);
    assert_eq!(run(&[b"data: ", line.as_bytes()]), Err(Error::EventTooLarge));
    let half = format!("data: {}\n", "x".repeat(EVENT_CHARACTER_LIMIT / 2));
    assert_eq!(run(&[half.as_bytes(), half.as_bytes()]), Err(Error::EventTooLarge));
    // The limit is for one event: the blank line starts the count again.
    assert_eq!(whole(&format!("{half}\n{half}\n")).len(), 2);
}

#[test]
fn one_space_is_dropped_other_fields_are_passed_over_and_a_bare_data_is_an_empty_event() {
    assert_eq!(whole("id: evt-1\nretry: 250\nunknown: ignored\ndata:  two spaces\n\ndata\n\nid: bad\0id\nretry: 1.5\ndata: final\n\n"), [" two spaces", "", "final"]);
    assert!(whole("").is_empty());
    assert!(whole(": still alive").is_empty());
}

#[test]
fn only_the_exact_done_mark_ends_the_stream_and_nothing_after_it_is_read() {
    let mut parser = Parser::new();
    let items = parser.push(b"data:  [DONE]\n\ndata: [DONE]\r\n\r\ndata: must-not-appear\n\n").unwrap();
    assert_eq!(items, [Item::Event(" [DONE]".into()), Item::Done]);
    assert!(parser.is_done());
    assert_eq!(parser.push(b"data: ignored\n\n"), Ok(Vec::new()));
    assert_eq!(parser.finish(), Ok(Vec::new()));
}

#[test]
fn a_named_event_keeps_its_name_when_the_stream_ends_without_a_blank_line() {
    let mut parser = Parser::with_names();
    let named = |event: &str, data: &str| Item::Named { event: event.into(), data: data.into() };
    assert_eq!(parser.push(b": ping\n\nevent: ping\ndata: {}\n\ndata: plain\n\nevent: delta\ndata: last"), Ok(vec![named("ping", "{}"), named("", "plain")]));
    assert_eq!(parser.finish(), Ok(vec![named("delta", "last")]));
}
