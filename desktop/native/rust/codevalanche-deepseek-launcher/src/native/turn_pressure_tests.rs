use super::*;

#[derive(Default)]
struct Fixture {
    cancelled: AtomicBool,
    pieces: std::sync::Mutex<Vec<String>>,
}
impl TurnIo for Fixture {
    fn notify(&self, value: Value) {
        self.pieces
            .lock()
            .unwrap()
            .push(value["content"]["text"].as_str().unwrap().into());
    }
    fn ask(&self, _: Value, _: Value) -> Option<String> {
        None
    }
    fn cancelled(&self) -> &AtomicBool {
        &self.cancelled
    }
}

#[test]
fn tool_pressure_rejects_sparse_call_indices_before_allocation() {
    let data = "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":65535,\"function\":{\"name\":\"read\"}}]}}]}\n\ndata: [DONE]\n\n";
    let mut stream = Some(data.as_bytes().to_vec());
    let result = read_completion(|| Ok(stream.take()), &Fixture::default(), true);
    assert!(result.is_err());
}

#[test]
fn tool_pressure_bounds_unterminated_sse_and_whole_json() {
    for prefix in ["data: ", "{\n"] {
        let mut count = 0;
        let result = read_completion(
            || {
                count += 1;
                Ok(match count {
                    1 => Some(prefix.as_bytes().to_vec()),
                    2..=22 => Some(vec![b'x'; 1024 * 1024]),
                    _ => None,
                })
            },
            &Fixture::default(),
            true,
        );
        eprintln!("model reads={count}");
        assert!(result.is_err() && count <= 18);
    }
}

#[test]
fn tool_pressure_preserves_fragmented_messages_and_the_last_line_without_lf() {
    let data = "data: {\"choices\":[{\"delta\":{\"content\":\"🌙\"}}]}\n\ndata: {\"choices\":[{\"delta\":{\"content\":\"end\"}}]}";
    let mut stream = data.as_bytes().chunks(1);
    let io = Fixture::default();
    let Streamed::Done { text, .. } =
        read_completion(|| Ok(stream.next().map(|b| b.to_vec())), &io, true).unwrap();
    assert_eq!(text, "🌙end");
    assert_eq!(*io.pieces.lock().unwrap(), vec!["🌙", "end"]);
}

#[test]
fn tool_pressure_caps_accumulated_arguments_across_many_valid_deltas() {
    let line = format!(
        "data: {}\n",
        json!({"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"x","arguments":"a".repeat(1024*1024)}}]}}]})
    );
    let mut count = 0;
    let result = read_completion(
        || {
            count += 1;
            Ok((count <= 20).then(|| line.as_bytes().to_vec()))
        },
        &Fixture::default(),
        true,
    );
    eprintln!("argument reads={count}");
    assert!(result.is_err() && count <= 17);
}
