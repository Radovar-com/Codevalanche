use super::*;

#[test]
fn tool_pressure_stops_before_an_unterminated_frame_grows_forever() {
    let mut partial = FrameBuffer::default();
    let mut count = 0;
    let result = next_frame(&mut partial, Duration::from_secs(15), |_| {
        count += 1;
        if count <= 17 {
            Ok(ProcessEvent::Stdout(vec![b'x'; 1024 * 1024]))
        } else {
            Ok(ProcessEvent::Exit(1))
        }
    });
    eprintln!(
        "MCP reads={count} retained={} bytes",
        (partial.line.capacity() + partial.read.capacity())
    );
    assert!(result.is_err());
    assert!(count <= 17 && (partial.line.capacity() + partial.read.capacity()) <= 16 * 1024 * 1024);
}

#[test]
fn tool_pressure_preserves_split_unicode_and_coalesced_replies() {
    let mut partial = FrameBuffer::default();
    let wire = "{\"id\":1,\"text\":\"🌙\"}\n{\"id\":2}\n".as_bytes();
    let mut reads = [wire[..18].to_vec(), wire[18..].to_vec()].into_iter();
    for id in 1..=2 {
        let reply = next_frame(&mut partial, Duration::from_secs(1), |_| {
            Ok(ProcessEvent::Stdout(reads.next().unwrap()))
        })
        .unwrap()
        .unwrap();
        assert_eq!(reply["id"], id);
        if id == 1 {
            assert_eq!(reply["text"], "🌙");
        }
    }
}

#[test]
fn tool_pressure_frees_a_full_sized_reply_before_the_next_request() {
    let mut partial = FrameBuffer::default();
    let mut left = super::super::INPUT_BYTES;
    let first = br#"{"id":1}"#;
    let mut reads = 0;
    let frame = next_frame(&mut partial, Duration::from_secs(30), |_| {
        reads += 1;
        if left == 0 {
            return Ok(ProcessEvent::Stdout(b"\n{\"id\":2}\n".to_vec()));
        }
        let mut bytes = vec![b' '; (16 * 1024).min(left)];
        if reads == 1 {
            bytes[..first.len()].copy_from_slice(first);
        }
        left -= bytes.len();
        Ok(ProcessEvent::Stdout(bytes))
    })
    .unwrap()
    .unwrap();
    assert_eq!(frame["id"], 1);
    let retained = partial.line.capacity() + partial.read.capacity();
    let second = next_frame(&mut partial, Duration::ZERO, |_| panic!("unexpected read"))
        .unwrap()
        .unwrap();
    assert_eq!(second["id"], 2);
    eprintln!("reads={reads} retained_after_frame={retained}");
    assert!(
        retained <= 64 * 1024,
        "a completed reply pinned {retained} bytes"
    );
}

#[test]
fn tool_pressure_existing_output_ceiling_also_limits_retained_storage() {
    struct Reply(Option<Value>);
    impl Wire for Reply {
        fn send(&mut self, _: &Value) -> Result<(), String> {
            Ok(())
        }
        fn next(&mut self, _: Duration) -> Result<Option<Value>, String> {
            Ok(self.0.take())
        }
        fn close(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let prefix = "a".repeat(OUTPUT_LIMIT - 3);
    let frame = json!({"id":1, "result":{"content":[
        {"type":"text","text":prefix},
        {"type":"resource","resource":{"text": "🌙".repeat(2 * 1024 * 1024)}},
        {"type":"text","text":"tail"}
    ]}});
    let tools = McpTools {
        servers: vec![Server {
            wire: Mutex::new(Box::new(Reply(Some(frame)))),
            next_id: 1.into(),
        }],
        tools: BTreeMap::from([(
            "read".to_owned(),
            Offered {
                server: 0,
                definition: Value::Null,
            },
        )]),
    };
    let (ok, text) = tools.call("read", &Value::Null, &AtomicBool::new(false));
    assert!(ok);
    assert!(text == format!("{prefix}\n\n[output truncated]"));
    eprintln!("retained_tool_text={}", text.capacity());
    assert!(text.capacity() <= OUTPUT_LIMIT + 32);
}

#[test]
fn tool_pressure_output_keeps_exact_legacy_boundaries_and_newlines() {
    for size in [
        0,
        1,
        OUTPUT_LIMIT - 5,
        OUTPUT_LIMIT - 4,
        OUTPUT_LIMIT - 3,
        OUTPUT_LIMIT - 2,
        OUTPUT_LIMIT - 1,
        OUTPUT_LIMIT,
        OUTPUT_LIMIT + 1,
    ] {
        let start = "a".repeat(size);
        for tail in ["", "b", "€", "🌙"] {
            let frame = json!({"content":[
                {"type":"text","text":start}, {"type":"text","text":tail},
                {"type":"unknown"}, {"type":"image"}, {"type":"resource"}
            ]});
            let mut expected = start.clone();
            for entry in [tail, "[image]", "[resource]"] {
                if !expected.is_empty() {
                    expected.push('\n');
                }
                expected.push_str(entry);
            }
            if expected.len() > OUTPUT_LIMIT {
                let mut end = OUTPUT_LIMIT;
                while !expected.is_char_boundary(end) {
                    end -= 1;
                }
                expected.truncate(end);
                expected.push_str("\n[output truncated]");
            }
            let actual = tool_text(&frame);
            assert!(actual == expected, "size={size}, tail={tail}");
            assert!(actual.capacity() <= OUTPUT_LIMIT + 32);
        }
    }
}

#[test]
fn tool_pressure_coalesced_lines_and_invalid_input_survive_poll_boundaries() {
    let mut buffer = FrameBuffer::default();
    let mut bytes = b"invalid\n".to_vec();
    for id in 0..500 {
        bytes.extend_from_slice(format!("{{\"id\":{id}}}\r\n").as_bytes());
    }
    bytes.extend_from_slice(b"{\"id\":");
    buffer.read = bytes;
    for id in 0..500 {
        let frame = next_frame(&mut buffer, Duration::ZERO, |_| panic!())
            .unwrap()
            .unwrap();
        assert_eq!(frame["id"], id);
    }
    for _ in 0..100 {
        assert!(next_frame(&mut buffer, Duration::ZERO, |_| panic!())
            .unwrap()
            .is_none());
    }
    assert_eq!(buffer.line, b"{\"id\":");
    let reply = next_frame(&mut buffer, Duration::from_secs(3), |_| {
        Ok(ProcessEvent::Stdout(b"500}\n".to_vec()))
    })
    .unwrap()
    .unwrap();
    assert_eq!(reply["id"], 500);
}
