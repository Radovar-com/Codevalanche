use super::*;
use crate::{Context, HttpRequest, HttpResponse, HttpTransport, SecretCustody, TransportError};
use serde_json::json;
include!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/support/app_folder.rs"));
use std::{
    collections::BTreeMap,
    path::Path,
    sync::{Arc, Mutex},
};
mod oracle {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/adapters/fn2-gemini-oracle-data.rs"
    ));
}
fn oracle() -> Value {
    serde_json::from_str(oracle::ORIGINAL_GEMINI_JSON).unwrap()
}
struct NoCustody;
impl SecretCustody for NoCustody {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        Err("unused".into())
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        Err("unused".into())
    }
}
#[derive(Default)]
struct Transport {
    requests: Mutex<Vec<HttpRequest>>,
    replies: Mutex<Vec<HttpResponse>>,
}
struct Fragmented(std::io::Cursor<Vec<u8>>);
impl std::io::Read for Fragmented {
    fn read(&mut self, bytes: &mut [u8]) -> std::io::Result<usize> {
        let n = bytes.len().min(1);
        std::io::Read::read(&mut self.0, &mut bytes[..n])
    }
}
impl HttpTransport for Transport {
    fn execute(&self, r: HttpRequest) -> Result<HttpResponse, TransportError> {
        self.requests.lock().unwrap().push(r);
        let mut replies = self.replies.lock().unwrap();
        if replies.is_empty() {
            Err(TransportError::Upstream)
        } else {
            Ok(replies.remove(0))
        }
    }
    fn stream(&self, r: HttpRequest) -> Result<crate::HttpStreamResponse, TransportError> {
        let response = self.execute(r)?;
        Ok(crate::HttpStreamResponse {
            status: response.status,
            headers: response.headers,
            reader: Box::new(Fragmented(std::io::Cursor::new(response.body))),
        })
    }
}
fn cancelled() -> Cancellation {
    let token = Cancellation::new();
    token.cancel();
    token
}
fn context() -> (tempfile::TempDir, Context, Arc<Transport>) {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../test-results/fn2/tmp");
    std::fs::create_dir_all(&root).unwrap();
    let root = tempfile::tempdir_in(app_folder(root)).unwrap();
    let t = Arc::new(Transport::default());
    let c = Context::new(
        root.path().to_path_buf(),
        BTreeMap::from([("GEMINI_API_KEY".into(), "synthetic-gemini-key".into())]),
        1_800_000_000_000,
        t.clone(),
        Arc::new(NoCustody),
    )
    .unwrap();
    (root, c, t)
}
fn reply(t: &Transport, body: Vec<u8>) {
    t.replies.lock().unwrap().push(HttpResponse {
        status: 200,
        headers: BTreeMap::new(),
        body,
    });
}

#[test]
fn gemini_matches_original_text_requests_and_vendor_wire_schemas() {
    let o = oracle();
    for case in o["cases"].as_array().unwrap() {
        assert_eq!(
            build_text_request(&case["input"]).unwrap(),
            case["sdkRequest"]
        );
        let (_root, c, t) = context();
        reply(&t, o["response"].to_string().into_bytes());
        let client = GeminiClient::new(&c).unwrap();
        let result = client
            .invoke_text(
                &case["input"],
                &Cancellation::new(),
                GeminiObservers::default(),
            )
            .unwrap();
        assert_eq!(result, case["result"]);
        let requests = t.requests.lock().unwrap();
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0].url, case["wire"]["url"]);
        assert_eq!(
            serde_json::from_slice::<Value>(&requests[0].body).unwrap(),
            case["wire"]["body"]
        );
        assert_eq!(
            requests[0].headers["x-goog-api-key"],
            "synthetic-gemini-key"
        );
        assert!(!requests[0].url.contains("synthetic-gemini-key"));
        assert_eq!(requests[0].purpose, "gemini_native");
    }
}

#[test]
fn gemini_preserves_function_call_and_function_response_data() {
    let o = oracle();
    let (_root, c, t) = context();
    let payload = json!({"candidates":[{"content":{"role":"model","parts":[{"functionCall":{"id":"call-2","name":"lookup","args":{"name":"next"}},"thoughtSignature":"proof"}]}}]});
    reply(&t, payload.to_string().into_bytes());
    let result = GeminiClient::new(&c)
        .unwrap()
        .generate_content(&o["raw"], &Cancellation::new())
        .unwrap();
    assert_eq!(result, payload);
    assert_eq!(
        function_calls(&result),
        json!([{"id":"call-2","name":"lookup","args":{"name":"next"}}])
    );
    let requests = t.requests.lock().unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&requests[0].body).unwrap(),
        o["rawWire"]["body"]
    );
}

#[test]
fn gemini_schema_thinking_and_usage_match_original_owners() {
    let o = oracle();
    assert_eq!(
        normalize_response_schema(&o["schema"]),
        o["normalizedSchema"]
    );
    for row in o["thinking"].as_array().unwrap() {
        assert_eq!(
            thinking_config(row["model"].as_str().unwrap(), row["effort"].as_str()).unwrap(),
            row["result"]
        );
    }
    for row in o["usageCases"].as_array().unwrap() {
        assert_eq!(
            extract_usage(&row["payload"], "gemini:gemini-3.1-pro").unwrap(),
            row["result"]
        );
    }
    assert!(thinking_config("gemini-3.1-pro", Some("ultra")).is_err());
}

#[test]
fn gemini_stream_uses_selected_observer_and_latest_usage() {
    let (_root, c, t) = context();
    let a = json!({"candidates":[{"content":{"parts":[{"text":"A"}]}}],"responseId":"r"});
    let b = json!({"candidates":[{"content":{"parts":[{"text":"hidden","thought":true},{"text":"B"}]}}],"usageMetadata":{"promptTokenCount":7,"candidatesTokenCount":3,"totalTokenCount":13,"thoughtsTokenCount":3}});
    reply(&t, format!("data: {a}\n\ndata: {b}\n\n").into_bytes());
    let mut text = Vec::new();
    let mut structured = Vec::new();
    let mut on_text = |s: &str| {
        text.push(s.to_owned());
        Ok(())
    };
    let mut on_structured = |s: &str| {
        structured.push(s.to_owned());
        Ok(())
    };
    let result = GeminiClient::new(&c)
        .unwrap()
        .invoke_text(
            &json!({"modelId":"gemini:gemini-3.1-pro","prompt":"hi","responseFormat":"json"}),
            &Cancellation::new(),
            GeminiObservers {
                on_text_delta: Some(&mut on_text),
                on_structured_text_delta: Some(&mut on_structured),
            },
        )
        .unwrap();
    assert_eq!(result["text"], "AB");
    assert!(text.is_empty());
    assert_eq!(structured, vec!["A", "B"]);
    assert_eq!(result["usage"]["providerRequestId"], "r");
    assert_eq!(result["usage"]["totalTokens"], 10);
    assert!(t.requests.lock().unwrap()[0]
        .url
        .ends_with(":streamGenerateContent?alt=sse"));
}

#[test]
fn gemini_partial_stream_failure_and_cancellation_do_not_retry() {
    for cancel in [false, true] {
        let (_root, c, t) = context();
        let chunk = json!({"candidates":[{"content":{"parts":[{"text":"partial"}]}}],"usageMetadata":{"promptTokenCount":2,"candidatesTokenCount":1}});
        reply(
            &t,
            format!("data: {chunk}\n\ndata: invalid-json\n\n").into_bytes(),
        );
        let flag = Cancellation::new();
        let mut observer = |_: &str| {
            if cancel {
                flag.cancel()
            }
            Ok(())
        };
        let error = GeminiClient::new(&c)
            .unwrap()
            .invoke_text(
                &json!({"modelId":"gemini-3.1-pro","prompt":"hi"}),
                &flag,
                GeminiObservers {
                    on_text_delta: Some(&mut observer),
                    ..Default::default()
                },
            )
            .unwrap_err();
        assert_eq!(
            error.code,
            if cancel {
                "ABORT_ERR"
            } else {
                "TEXT_MODEL_PARTIAL_OUTPUT"
            }
        );
        assert_eq!(error.partial_text.as_deref(), Some("partial"));
        assert_eq!(error.aborted, cancel);
        assert!(!error.retryable);
        assert_eq!(t.requests.lock().unwrap().len(), 1);
    }
}

#[test]
fn gemini_count_tokens_and_fallback_keep_original_semantics() {
    let o = oracle();
    let (_root, c, t) = context();
    reply(&t, br#"{"totalTokens":12}"#.to_vec());
    assert_eq!(count_gemini_tokens(&c, "count", "gemini-2.5-flash"), 12);
    let requests = t.requests.lock().unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&requests[0].body).unwrap(),
        o["countWire"]["body"]
    );
    assert_eq!(requests[0].url, o["countWire"]["url"]);
    drop(requests);
    assert_eq!(count_gemini_tokens(&c, "12345", "gemini-2.5-flash"), 2);
    assert_eq!(count_gemini_tokens(&c, "", "gemini-2.5-flash"), 1);
}

#[test]
fn gemini_refuses_assistant_flattening_and_checks_abort_before_network() {
    let (_root, c, t) = context();
    let client = GeminiClient::new(&c).unwrap();
    assert!(build_text_request(&json!({"modelId":"gemini-3.1-pro","prompt":[{"role":"assistant","content":"prior answer"}]})).is_err());
    let result = client.generate_content(
        &json!({"model":"gemini-3.1-pro","contents":"hi"}),
        &cancelled(),
    );
    assert!(result.is_err());
    assert!(t.requests.lock().unwrap().is_empty());
}

#[test]
fn gemini_stream_decodes_utf8_across_single_byte_reads() {
    let (_root, c, t) = context();
    let chunk = json!({"candidates":[{"content":{"parts":[{"text":"dé🦀"}]}}]});
    reply(
        &t,
        // The SDK drops an event that opens with a comment line (see gemini-text.rs), so the data starts the event.
        format!("data: {chunk}\r\n\r\n").into_bytes(),
    );
    let mut deltas = Vec::new();
    let mut observer = |s: &str| {
        deltas.push(s.to_owned());
        Ok(())
    };
    let result = GeminiClient::new(&c)
        .unwrap()
        .invoke_text(
            &json!({"modelId":"gemini-3.1-pro","prompt":"hi"}),
            &Cancellation::new(),
            GeminiObservers {
                on_text_delta: Some(&mut observer),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(result["text"], "dé🦀");
    assert_eq!(deltas, vec!["dé🦀"]);
}

#[test]
fn gemini_native_stream_emits_delta_before_server_releases_terminal_bytes() {
    use std::{
        io::{Read, Write},
        net::TcpListener,
        sync::mpsc,
        time::Duration,
    };
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}/v1beta", listener.local_addr().unwrap());
    let (done_tx, done_rx) = mpsc::channel();
    let server = std::thread::spawn(move || {
        let (mut socket, _) = listener.accept().unwrap();
        socket
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut input = Vec::new();
        let mut buf = [0; 1024];
        let mut expected = None;
        loop {
            let n = socket.read(&mut buf).unwrap();
            if n == 0 {
                break;
            }
            input.extend_from_slice(&buf[..n]);
            if let Some(head) = input.windows(4).position(|b| b == b"\r\n\r\n") {
                let headers = String::from_utf8_lossy(&input[..head]);
                let size = headers
                    .lines()
                    .filter_map(|s| s.split_once(':'))
                    .find(|(k, _)| k.eq_ignore_ascii_case("content-length"))
                    .map(|(_, v)| v.trim().parse::<usize>().unwrap())
                    .unwrap_or(0);
                expected = Some(head + 4 + size);
            }
            if expected.is_some_and(|n| input.len() >= n) {
                break;
            }
        }
        assert!(String::from_utf8_lossy(&input).contains("streamGenerateContent?alt=sse"));
        write!(socket,"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n").unwrap();
        let first = format!(
            "data: {}\n\n",
            json!({"candidates":[{"content":{"parts":[{"text":"first"}]}}]})
        );
        write!(socket, "{:x}\r\n{}\r\n", first.len(), first).unwrap();
        socket.flush().unwrap();
        done_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("first native delta must arrive before terminal bytes");
        let last = format!(
            "data: {}\n\n",
            json!({"candidates":[{"content":{"parts":[{"text":"last"}]},"finishReason":"STOP"}]})
        );
        write!(socket, "{:x}\r\n{}\r\n0\r\n\r\n", last.len(), last).unwrap();
    });
    let (_root, mut c, _) = context();
    c.transport = Arc::new(crate::transport::NativeTransport::new().unwrap());
    c.env.insert("NODE_ENV".into(), "test".into());
    let client = GeminiClient::new(&c).unwrap().with_base_url(&base).unwrap();
    let mut observer = |delta: &str| {
        if delta == "first" {
            done_tx.send(()).unwrap()
        }
        Ok(())
    };
    let result = client
        .invoke_text(
            &json!({"modelId":"gemini-3.1-pro","prompt":"hi"}),
            &Cancellation::new(),
            GeminiObservers {
                on_text_delta: Some(&mut observer),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(result["text"], "firstlast");
    server.join().unwrap();
}

#[test]
fn gemini_discards_response_after_secret_authority_rotation() {
    struct Rotate {
        path: std::path::PathBuf,
    }
    impl HttpTransport for Rotate {
        fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
            std::fs::write(&self.path, json!({"version":1,"epoch":"after"}).to_string()).unwrap();
            Ok(HttpResponse {
                status: 200,
                headers: BTreeMap::new(),
                body: json!({"candidates":[{"content":{"parts":[{"text":"stale"}]}}]})
                    .to_string()
                    .into_bytes(),
            })
        }
    }
    let (_root, mut c, _) = context();
    let path = c.user_data.join("authority.json");
    std::fs::write(&path, json!({"version":1,"epoch":"before"}).to_string()).unwrap();
    c.env.insert(
        "CODEVALANCHE_DESKTOP_SECRET_AUTHORITY_EPOCH".into(),
        "before".into(),
    );
    c.env.insert(
        "CODEVALANCHE_DESKTOP_SECRET_AUTHORITY_PATH".into(),
        path.to_string_lossy().into(),
    );
    c.transport = Arc::new(Rotate { path });
    let error = GeminiClient::new(&c)
        .unwrap()
        .generate_content(
            &json!({"model":"gemini-3.1-pro","contents":"hi"}),
            &Cancellation::new(),
        )
        .unwrap_err();
    assert_eq!(error.code, "secret_authority_changed");
    assert!(error.partial_text.is_none());
}

#[test]
fn gemini_http_errors_keep_provider_json_and_redact_the_native_key() {
    let (_root, c, t) = context();
    let body = json!({"error":{"code":400,"status":"INVALID_ARGUMENT","message":"Invalid synthetic-gemini-key request"}});
    t.replies.lock().unwrap().push(HttpResponse {
        status: 400,
        headers: BTreeMap::from([("content-type".into(), "application/json".into())]),
        body: body.to_string().into_bytes(),
    });
    let error = GeminiClient::new(&c)
        .unwrap()
        .generate_content(
            &json!({"model":"gemini-3.1-pro","contents":"hi"}),
            &Cancellation::new(),
        )
        .unwrap_err();
    assert_eq!(error.status, Some(400));
    let public: Value = serde_json::from_str(&error.message).unwrap();
    assert_eq!(public["error"]["status"], "INVALID_ARGUMENT");
    assert_eq!(public["error"]["message"], "Invalid [REDACTED] request");
    assert!(!format!("{error:?}").contains("synthetic-gemini-key"));
    assert_eq!(t.requests.lock().unwrap().len(), 1);
}

#[test]
fn gemini_preserves_legacy_sdk_unbounded_multimodal_request_and_default_deadline() {
    let (_root, c, t) = context();
    reply(
        &t,
        json!({"candidates":[{"content":{"parts":[{"text":"ok"}]}}]})
            .to_string()
            .into_bytes(),
    );
    let request = json!({"model":"gemini-3.1-pro","contents":[{"role":"user","parts":[{"inlineData":{"mimeType":"image/png","data":"x".repeat(5*1024*1024)}}]}]});
    GeminiClient::new(&c)
        .unwrap()
        .generate_content(&request, &Cancellation::new())
        .unwrap();
    let requests = t.requests.lock().unwrap();
    assert!(requests[0].body.len() > 4 * 1024 * 1024);
    assert_eq!(requests[0].purpose, "gemini_native");
    assert_eq!(requests[0].timeout_ms, 0);
    assert_eq!(requests[0].max_bytes, usize::MAX);
}

#[test]
fn gemini_preserves_sdk_environment_proxy_and_per_call_base_path_version_and_headers() {
    let (_root, mut c, t) = context();
    c.env.insert(
        "GOOGLE_GEMINI_BASE_URL".into(),
        " https://proxy.example.test/api/ ".into(),
    );
    let client = GeminiClient::new(&c).unwrap();
    for _ in 0..2 {
        reply(
            &t,
            json!({"candidates":[{"content":{"parts":[{"text":"ok"}]}}]})
                .to_string()
                .into_bytes(),
        );
    }
    client
        .generate_content(
            &json!({"model":"gemini-3.1-pro","contents":"hi"}),
            &Cancellation::new(),
        )
        .unwrap();
    client.generate_content(&json!({"model":"gemini-3.1-pro","contents":"hi","config":{"httpOptions":{"baseUrl":"https://override.example.test/other","apiVersion":"v1","timeout":17,"headers":{"authorization":"Bearer synthetic-authorization"}}}}),&Cancellation::new()).unwrap();
    let requests = t.requests.lock().unwrap();
    assert_eq!(
        requests[0].url,
        "https://proxy.example.test/api/v1beta/models/gemini-3.1-pro:generateContent"
    );
    assert_eq!(
        requests[1].url,
        "https://override.example.test/other/v1/models/gemini-3.1-pro:generateContent"
    );
    assert_eq!(requests[1].timeout_ms, 17);
    assert_eq!(
        requests[1].headers["authorization"],
        "Bearer synthetic-authorization"
    );
    assert_eq!(requests[1].headers["x-server-timeout"], "1");
}

#[test]
fn gemini_custom_proxy_and_extra_body_match_vendor_sdk_oracle() {
    let o = oracle();
    for case in o["legacyProxyCases"].as_array().unwrap() {
        let (_root, mut c, t) = context();
        c.env.insert(
            "GOOGLE_GEMINI_BASE_URL".into(),
            case["envBase"].as_str().unwrap().into(),
        );
        reply(&t, o["response"].to_string().into_bytes());
        GeminiClient::new(&c)
            .unwrap()
            .generate_content(&case["input"], &Cancellation::new())
            .unwrap();
        let requests = t.requests.lock().unwrap();
        assert_eq!(requests[0].url, case["wire"]["url"]);
        assert_eq!(
            serde_json::from_slice::<Value>(&requests[0].body).unwrap(),
            case["wire"]["body"]
        );
    }
}

#[test]
fn gemini_environment_vertex_express_and_enterprise_priority_match_app_reachable_sdk() {
    let o = oracle();
    for case in o["vertexCases"].as_array().unwrap() {
        let (_root, mut c, t) = context();
        for (key, value) in case["env"].as_object().unwrap() {
            c.env.insert(key.clone(), value.as_str().unwrap().into());
        }
        let client = GeminiClient::new(&c).unwrap();
        reply(&t, o["response"].to_string().into_bytes());
        client
            .generate_content(&case["input"], &Cancellation::new())
            .unwrap();
        reply(&t, format!("data: {}\n\n", o["response"]).into_bytes());
        client
            .generate_content_stream(&case["input"], &Cancellation::new(), &mut |_| Ok(()))
            .unwrap();
        reply(&t, br#"{"totalTokens":12}"#.to_vec());
        assert_eq!(
            client
                .count_tokens(
                    case["input"]["model"].as_str().unwrap(),
                    "count",
                    &Cancellation::new()
                )
                .unwrap(),
            12
        );
        let requests = t.requests.lock().unwrap();
        for (index, wire) in ["generateWire", "streamWire", "countWire"]
            .iter()
            .enumerate()
        {
            assert_eq!(
                requests[index].url, case[wire]["url"],
                "{} {wire}",
                case["env"]
            );
            assert_eq!(
                serde_json::from_slice::<Value>(&requests[index].body).unwrap(),
                case[wire]["body"],
                "{} {wire}",
                case["env"]
            );
        }
    }
}

#[test]
fn gemini_default_and_per_call_retry_options_preserve_real_factory_single_attempt() {
    let o = oracle();
    for row in o["retries"].as_array().unwrap() {
        assert_eq!(
            row["requests"], 1,
            "installed SDK must establish the source behavior"
        );
        let (_root, c, t) = context();
        t.replies.lock().unwrap().push(HttpResponse{status:503,headers:BTreeMap::from([("content-type".into(),"application/json".into())]),body:json!({"error":{"code":503,"status":"UNAVAILABLE","message":"synthetic transient failure"}}).to_string().into_bytes()});
        let client = GeminiClient::new(&c).unwrap();
        let input = json!({"model":"gemini-3.1-pro","contents":"hi","config":if row["perCallRetryConfigured"]==true{json!({"httpOptions":{"retryOptions":{"attempts":4}}})}else{json!({})}});
        let result = match row["operation"].as_str().unwrap() {
            "generateContent" => client
                .generate_content(&input, &Cancellation::new())
                .map(|_| ()),
            "generateContentStream" => {
                client.generate_content_stream(&input, &Cancellation::new(), &mut |_| Ok(()))
            }
            _ => client
                .count_tokens("gemini-3.1-pro", "hi", &Cancellation::new())
                .map(|_| ()),
        };
        assert_eq!(
            result.unwrap_err().status,
            row["failure"]["status"].as_u64().map(|n| n as u16)
        );
        assert_eq!(t.requests.lock().unwrap().len(), 1);
    }
}

#[test]
fn gemini_redirects_match_actual_sdk_node_fetch_method_body_and_auth_rules() {
    mod original {
        include!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../../tests/adapters/fn2-gemini-redirect-oracle-data.rs"
        ));
    }
    let rows: Value = serde_json::from_str(original::ORIGINAL_REDIRECT_JSON).unwrap();
    for row in rows.as_array().unwrap() {
        let (_root, c, t) = context();
        let cross = row["crossOrigin"] == true;
        let location = if cross {
            "https://other.example.test/target"
        } else {
            "/target"
        };
        t.replies.lock().unwrap().push(HttpResponse {
            status: row["status"].as_u64().unwrap() as u16,
            headers: BTreeMap::from([("location".into(), location.into())]),
            body: Vec::new(),
        });
        reply(
            &t,
            json!({"candidates":[{"content":{"parts":[{"text":"ok"}]}}]})
                .to_string()
                .into_bytes(),
        );
        let client = GeminiClient::new(&c)
            .unwrap()
            .with_base_url("https://source.example.test/base")
            .unwrap();
        let result=client.generate_content(&json!({"model":"gemini-3.1-pro","contents":"hello","config":{"httpOptions":{"headers":{"authorization":"Bearer synthetic-authorization","cookie":"synthetic=1"}}}}),&Cancellation::new()).unwrap();
        assert_eq!(read_text(&result), row["text"]);
        let requests = t.requests.lock().unwrap();
        assert_eq!(requests.len(), 2);
        for (index, expected) in row["requests"].as_array().unwrap().iter().enumerate() {
            let request = &requests[index];
            assert_eq!(request.method, expected["method"], "{row}");
            let url = url::Url::parse(&request.url).unwrap();
            assert_eq!(url.path(), expected["path"], "{row}");
            let body = if request.body.is_empty() {
                Value::Null
            } else {
                serde_json::from_slice(&request.body).unwrap()
            };
            assert_eq!(body, expected["body"], "{row}");
            for key in ["authorization", "cookie", "content-type", "x-goog-api-key"] {
                assert_eq!(
                    json!(request
                        .headers
                        .iter()
                        .find(|(k, _)| k.eq_ignore_ascii_case(key))
                        .map(|(_, v)| v)),
                    expected["headers"][key],
                    "{key}: {row}"
                );
            }
        }
    }
}

#[test]
fn gemini_retains_large_sse_event_support_and_twenty_redirect_limit() {
    struct Large(Vec<u8>);
    impl HttpTransport for Large {
        fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
            Ok(HttpResponse {
                status: 200,
                headers: BTreeMap::new(),
                body: self.0.clone(),
            })
        }
    }
    let (_root, mut c, t) = context();
    let text = "x".repeat(17 * 1024 * 1024);
    let chunk = json!({"candidates":[{"content":{"parts":[{"text":text}]}}]});
    c.transport = Arc::new(Large(format!("data: {chunk}\n\n").into_bytes()));
    let mut observed = 0;
    GeminiClient::new(&c)
        .unwrap()
        .generate_content_stream(
            &json!({"model":"gemini-3.1-pro","contents":"hi"}),
            &Cancellation::new(),
            &mut |value| {
                observed = value["candidates"][0]["content"]["parts"][0]["text"]
                    .as_str()
                    .unwrap()
                    .len();
                Ok(())
            },
        )
        .unwrap();
    assert_eq!(observed, 17 * 1024 * 1024);
    c.transport = t.clone();
    for _ in 0..21 {
        t.replies.lock().unwrap().push(HttpResponse {
            status: 302,
            headers: BTreeMap::from([("location".into(), "/again".into())]),
            body: Vec::new(),
        });
    }
    let error = GeminiClient::new(&c)
        .unwrap()
        .generate_content(
            &json!({"model":"gemini-3.1-pro","contents":"hi"}),
            &Cancellation::new(),
        )
        .unwrap_err();
    assert_eq!(error.message, "fetch failed");
    assert_eq!(t.requests.lock().unwrap().len(), 21);
}

#[test]
fn gemini_actual_native_sockets_preserve_large_payload_and_redirect_wire_rules() {
    use std::{
        io::{Read, Write},
        net::{TcpListener, TcpStream},
        time::{Duration, Instant},
    };
    fn accept(listener: TcpListener) -> TcpStream {
        listener.set_nonblocking(true).unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            match listener.accept() {
                Ok((socket, _)) => {
                    socket.set_nonblocking(false).unwrap();
                    return socket;
                }
                Err(error)
                    if error.kind() == std::io::ErrorKind::WouldBlock
                        && Instant::now() < deadline =>
                {
                    std::thread::sleep(Duration::from_millis(2))
                }
                Err(error) => panic!("fixture accept failed: {error}"),
            }
        }
    }
    fn read(socket: &mut TcpStream) -> (String, BTreeMap<String, String>, Vec<u8>) {
        socket
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut bytes = Vec::new();
        let mut buf = [0; 16384];
        let (mut head, mut total) = (None, usize::MAX);
        while bytes.len() < total {
            let n = socket.read(&mut buf).unwrap();
            assert!(n > 0);
            bytes.extend_from_slice(&buf[..n]);
            if head.is_none() {
                if let Some(end) = bytes.windows(4).position(|b| b == b"\r\n\r\n") {
                    let raw = String::from_utf8_lossy(&bytes[..end]);
                    let size = raw
                        .lines()
                        .filter_map(|s| s.split_once(':'))
                        .find(|(key, _)| key.eq_ignore_ascii_case("content-length"))
                        .map(|(_, value)| value.trim().parse::<usize>().unwrap())
                        .unwrap_or(0);
                    head = Some(end + 4);
                    total = end + 4 + size;
                }
            }
        }
        let head = head.unwrap();
        let headers = String::from_utf8_lossy(&bytes[..head]);
        let first = headers.lines().next().unwrap().to_owned();
        let headers = headers
            .lines()
            .skip(1)
            .filter_map(|s| s.split_once(':'))
            .map(|(k, v)| (k.to_ascii_lowercase(), v.trim().into()))
            .collect();
        (first, headers, bytes[head..].to_vec())
    }
    for status in [302, 307] {
        let a = TcpListener::bind("127.0.0.1:0").unwrap();
        let b = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}/base", a.local_addr().unwrap());
        let target = format!("http://{}/target", b.local_addr().unwrap());
        let first = std::thread::spawn(move || {
            let mut socket = accept(a);
            let captured = read(&mut socket);
            write!(socket,"HTTP/1.1 {status} Redirect\r\nLocation: {target}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
            captured
        });
        let second = std::thread::spawn(move || {
            let mut socket = accept(b);
            let captured = read(&mut socket);
            let body = json!({"candidates":[{"content":{"parts":[{"text":"ok"}]}}]}).to_string();
            write!(socket,"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len()).unwrap();
            captured
        });
        let (_root, mut c, _) = context();
        c.transport = Arc::new(crate::transport::NativeTransport::new().unwrap());
        c.env.insert("GOOGLE_GEMINI_BASE_URL".into(), base);
        let result=GeminiClient::new(&c).unwrap().generate_content(&json!({"model":"gemini-3.1-pro","contents":[{"role":"user","parts":[{"inlineData":{"mimeType":"image/png","data":"x".repeat(5*1024*1024)}}]}],"config":{"httpOptions":{"headers":{"authorization":"Bearer synthetic-authorization","cookie":"synthetic=1"}}}}),&Cancellation::new()).unwrap();
        assert_eq!(read_text(&result), "ok");
        let first = first.join().unwrap();
        let second = second.join().unwrap();
        assert!(first.0.starts_with("POST /base/v1beta/models/"));
        assert!(first.2.len() > 4 * 1024 * 1024);
        assert!(!second.1.contains_key("authorization"));
        assert!(!second.1.contains_key("cookie"));
        assert_eq!(second.1["x-goog-api-key"], "synthetic-gemini-key");
        if status == 302 {
            assert!(second.0.starts_with("GET /target "));
            assert!(second.2.is_empty());
            assert!(!second.1.contains_key("content-type"));
        } else {
            assert!(second.0.starts_with("POST /target "));
            assert_eq!(first.2, second.2);
            assert_eq!(second.1["content-type"], "application/json");
        }
    }
}

fn silent_native_fixture(
    body: bool,
) -> (
    String,
    std::sync::mpsc::Receiver<()>,
    std::thread::JoinHandle<bool>,
) {
    use std::{
        io::{Read, Write},
        net::TcpListener,
        time::{Duration, Instant},
    };
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let (tx, rx) = std::sync::mpsc::channel();
    let worker = std::thread::spawn(move || {
        listener.set_nonblocking(true).unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut socket = loop {
            match listener.accept() {
                Ok((s, _)) => {
                    s.set_nonblocking(false).unwrap();
                    break s;
                }
                Err(error)
                    if error.kind() == std::io::ErrorKind::WouldBlock
                        && Instant::now() < deadline =>
                {
                    std::thread::sleep(Duration::from_millis(2))
                }
                _ => return false,
            }
        };
        socket
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        let mut bytes = Vec::new();
        let mut buf = [0; 4096];
        let mut total = usize::MAX;
        while bytes.len() < total {
            let Ok(n) = socket.read(&mut buf) else {
                return false;
            };
            if n == 0 {
                return false;
            }
            bytes.extend_from_slice(&buf[..n]);
            if let Some(head) = bytes.windows(4).position(|b| b == b"\r\n\r\n") {
                let headers = String::from_utf8_lossy(&bytes[..head]);
                let count = headers
                    .lines()
                    .filter_map(|l| l.split_once(':'))
                    .find(|(k, _)| k.eq_ignore_ascii_case("content-length"))
                    .and_then(|(_, v)| v.trim().parse::<usize>().ok())
                    .unwrap_or(0);
                total = head + 4 + count;
            }
        }
        if body {
            let part = format!(
                "data: {}\n\n",
                json!({"candidates":[{"content":{"parts":[{"text":"first"}]}}]})
            );
            write!(socket,"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n{:x}\r\n{part}\r\n",part.len()).unwrap();
            socket.flush().unwrap();
        }
        let _ = tx.send(());
        matches!(socket.read(&mut buf), Ok(0))
    });
    (base, rx, worker)
}

#[test]
fn gemini_native_cancellation_interrupts_headers_and_idle_body_without_deadline() {
    use std::time::{Duration, Instant};
    for body in [false, true] {
        let (base, ready, server) = silent_native_fixture(body);
        let (_root, mut c, _) = context();
        c.transport = Arc::new(crate::transport::NativeTransport::new().unwrap());
        c.env.insert("GOOGLE_GEMINI_BASE_URL".into(), base);
        let client = GeminiClient::new(&c).unwrap();
        let cancellation = Cancellation::new();
        let token = cancellation.clone();
        let (seen_tx, seen_rx) = std::sync::mpsc::channel();
        let worker = std::thread::spawn(move || {
            if body {
                let mut observer = |_: &str| {
                    let _ = seen_tx.send(());
                    Ok(())
                };
                client.invoke_text(
                    &json!({"modelId":"gemini-3.1-pro","prompt":"hi"}),
                    &token,
                    GeminiObservers {
                        on_text_delta: Some(&mut observer),
                        ..Default::default()
                    },
                )
            } else {
                client.generate_content(&json!({"model":"gemini-3.1-pro","contents":"hi"}), &token)
            }
        });
        let accepted = ready.recv_timeout(Duration::from_secs(5));
        if body && accepted.is_ok() {
            seen_rx
                .recv_timeout(Duration::from_secs(5))
                .expect("first delta before idle-body cancellation");
        }
        let start = Instant::now();
        cancellation.cancel();
        let result = worker.join().unwrap();
        let elapsed = start.elapsed();
        let closed = server.join().unwrap();
        assert!(
            accepted.is_ok(),
            "request must reach synthetic native endpoint"
        );
        let error = result.unwrap_err();
        assert_eq!(error.code, "ABORT_ERR");
        assert!(error.aborted);
        assert!(!error.retryable);
        assert_eq!(
            error.partial_text.as_deref(),
            if body { Some("first") } else { None }
        );
        assert!(
            elapsed < Duration::from_secs(2),
            "cancellation waited for remote fixture timeout: {elapsed:?}"
        );
        assert!(closed, "cancelled native request must release its socket");
    }
}

#[test]
fn gemini_explicit_sdk_timeout_stays_live_after_response_headers() {
    mod original {
        include!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../../tests/adapters/fn2-gemini-timeout-oracle-data.rs"
        ));
    }
    let original: Value = serde_json::from_str(original::ORIGINAL_TIMEOUT_JSON).unwrap();
    let (base, _ready, server) = silent_native_fixture(true);
    let (_root, mut c, _) = context();
    c.transport = Arc::new(crate::transport::NativeTransport::new().unwrap());
    c.env.insert("GOOGLE_GEMINI_BASE_URL".into(), base);
    let mut deltas = Vec::new();
    let error=GeminiClient::new(&c).unwrap().generate_content_stream(&json!({"model":"gemini-3.1-pro","contents":"hi","config":{"httpOptions":{"timeout":80}}}),&Cancellation::new(),&mut |value|{deltas.push(read_text(value));Ok(())}).unwrap_err();
    assert_eq!(json!(deltas), original["deltas"]);
    assert_eq!(error.aborted, original["timeoutError"]["aborted"]);
    assert_eq!(error.code, "ABORT_ERR");
    assert!(server.join().unwrap());
}

#[test]
fn gemini_raw_provider_error_after_partial_sse_matches_real_sdk_failure() {
    struct Pieces {
        pieces: Vec<Vec<u8>>,
    }
    struct Reader {
        pieces: std::collections::VecDeque<std::io::Cursor<Vec<u8>>>,
    }
    impl std::io::Read for Reader {
        fn read(&mut self, bytes: &mut [u8]) -> std::io::Result<usize> {
            loop {
                let Some(piece) = self.pieces.front_mut() else {
                    return Ok(0);
                };
                let n = std::io::Read::read(piece, bytes)?;
                if n > 0 {
                    return Ok(n);
                }
                self.pieces.pop_front();
            }
        }
    }
    impl HttpTransport for Pieces {
        fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
            unreachable!()
        }
        fn stream(&self, _: HttpRequest) -> Result<crate::HttpStreamResponse, TransportError> {
            Ok(crate::HttpStreamResponse {
                status: 200,
                headers: BTreeMap::new(),
                reader: Box::new(Reader {
                    pieces: self
                        .pieces
                        .iter()
                        .cloned()
                        .map(std::io::Cursor::new)
                        .collect(),
                }),
            })
        }
    }
    let o = oracle();
    let case = &o["rawStreamErrorCase"];
    let (_root, mut c, _) = context();
    c.transport = Arc::new(Pieces {
        pieces: vec![
            format!("data: {}\n\n", case["first"]).into_bytes(),
            case["failure"].to_string().into_bytes(),
        ],
    });
    let mut deltas = Vec::new();
    let mut observer = |value: &str| {
        deltas.push(value.to_owned());
        Ok(())
    };
    let error = GeminiClient::new(&c)
        .unwrap()
        .invoke_text(
            &json!({"modelId":"gemini-3.1-pro","prompt":"hi"}),
            &Cancellation::new(),
            GeminiObservers {
                on_text_delta: Some(&mut observer),
                ..Default::default()
            },
        )
        .unwrap_err();
    assert_eq!(json!(deltas), case["deltas"]);
    assert_eq!(error.code, case["expected"]["code"]);
    assert_eq!(json!(error.partial_text), case["expected"]["partialText"]);
    assert_eq!(json!(error.usage), case["expected"]["usage"]);
    assert_eq!(json!(error.status), case["expected"]["status"]);
    assert!(!error.retryable);
}

#[test]
fn gemini_truncated_final_sse_event_is_not_published_as_complete_text() {
    let o = oracle();
    let case = &o["truncatedStreamCase"];
    let (_root, c, t) = context();
    reply(
        &t,
        format!("data: {}\n\ndata: {}", case["first"], case["last"]).into_bytes(),
    );
    let mut deltas = Vec::new();
    let mut observer = |value: &str| {
        deltas.push(value.to_owned());
        Ok(())
    };
    let error = GeminiClient::new(&c)
        .unwrap()
        .invoke_text(
            &json!({"modelId":"gemini-3.1-pro","prompt":"hi"}),
            &Cancellation::new(),
            GeminiObservers {
                on_text_delta: Some(&mut observer),
                ..Default::default()
            },
        )
        .unwrap_err();
    assert_eq!(json!(deltas), case["deltas"]);
    assert_eq!(error.code, case["expected"]["code"]);
    assert_eq!(json!(error.partial_text), case["expected"]["partialText"]);
    assert_eq!(json!(error.usage), case["expected"]["usage"]);
    assert!(!error.retryable);
}

#[test]
fn gemini_fragmented_events_keep_split_delimiters_and_do_not_rescan_the_whole_payload() {
    let mut decoder = SseDecoder::default();
    let mut seen = Vec::new();
    let mut collect = |value: &Value| {
        seen.push(value.as_str().unwrap().len());
        Ok(())
    };
    let began = std::time::Instant::now();
    for end in ["\n\n", "\r\r", "\r\n\r\n"] {
        decoder.feed(b"data: \"", &mut collect).unwrap();
        for _ in 0..1024 {
            decoder.feed(&[b'x'; 256], &mut collect).unwrap();
        }
        decoder.feed(b"\"", &mut collect).unwrap();
        for ch in end.bytes() {
            decoder.feed(&[ch], &mut collect).unwrap();
        }
    }
    decoder.finish(&mut collect).unwrap();
    assert_eq!(seen, vec![262144; 3]);
    assert!(began.elapsed().as_secs() < 3, "slow fragmented stream: {:?}", began.elapsed());
}
