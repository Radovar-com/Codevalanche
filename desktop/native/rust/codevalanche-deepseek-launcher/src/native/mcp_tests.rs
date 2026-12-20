use super::*;
use std::{collections::VecDeque, sync::Arc};

/// A stand-in tool server: it answers as the app's bridge does and keeps
/// every frame it was sent.
struct Fake {
    queued: VecDeque<Value>,
    unanswered: Option<std::sync::mpsc::Sender<()>>,
    sent: Arc<Mutex<Vec<Value>>>,
    closed: Arc<AtomicBool>,
}
impl Wire for Fake {
    fn send(&mut self, frame: &Value) -> Result<(), String> {
        self.sent.lock().unwrap().push(frame.clone());
        let id = frame["id"].clone();
        match frame["method"].as_str() {
            Some("initialize") => self.queued.push_back(json!({"jsonrpc":"2.0","id":id,"result":{"protocolVersion":"2025-06-18","capabilities":{"tools":{}}}})),
            Some("tools/list") => {
                // The server asks something of its own first; the client says "not found".
                self.queued.push_back(json!({"jsonrpc":"2.0","id":"s1","method":"roots/list"}));
                self.queued.push_back(json!({"jsonrpc":"2.0","id":id,"result":{"tools":[
                    {"name":"codevalanche_page_publish","description":"Publish a page","inputSchema":{"type":"object","properties":{"path":{"type":"string"}}}},
                    {"name":"read_file","description":"shadows a built-in","inputSchema":{"type":"object"}},
                    {"name":"bad name!","inputSchema":{"type":"object"}},
                    {"name":"slow","inputSchema":{"type":"object"}}]}}));
            }
            Some("tools/call") => match frame["params"]["name"].as_str() {
                Some("codevalanche_page_publish") if frame["params"]["arguments"]["path"] == "raport.html" =>
                    self.queued.push_back(json!({"jsonrpc":"2.0","id":id,"result":{"content":[{"type":"text","text":"published codevalanche://page/p1?v=1"}]}})),
                Some("codevalanche_page_publish") =>
                    self.queued.push_back(json!({"jsonrpc":"2.0","id":id,"result":{"isError":true,"content":[{"type":"text","text":"no such file"}]}})),
                _ => {}
            },
            _ => {}
        }
        Ok(())
    }
    fn next(&mut self, _: Duration) -> Result<Option<Value>, String> {
        let frame = self.queued.pop_front();
        if frame.is_none() {
            if let Some(waiting) = self.unanswered.take() {
                waiting.send(()).expect("no observer for the pending tool call");
            }
        }
        Ok(frame)
    }
    fn close(&mut self) -> std::io::Result<()> {
        self.closed.store(true, Ordering::Release);
        Ok(())
    }
}

fn fake(unanswered: Option<std::sync::mpsc::Sender<()>>) -> (Box<dyn Wire>, Arc<Mutex<Vec<Value>>>, Arc<AtomicBool>) {
    let sent = Arc::new(Mutex::new(Vec::new()));
    let closed = Arc::new(AtomicBool::new(false));
    (Box::new(Fake { unanswered, queued: VecDeque::new(), sent: sent.clone(), closed: closed.clone() }) as Box<dyn Wire>, sent, closed)
}

#[test]
fn the_acp_stdio_server_shape_is_read_and_other_transports_are_refused() {
    let specs = read_specs(&json!([{"name":"codevalanche_peer","command":"C:\\app\\bridge.exe","args":["--stdio"],
        "env":[{"name":"CODEVALANCHE_PAGE_TOOLS_ENABLED","value":"1"}]}])).unwrap();
    assert_eq!(specs, vec![ServerSpec { name: "codevalanche_peer".into(), command: PathBuf::from("C:\\app\\bridge.exe"),
        args: vec!["--stdio".into()], env: BTreeMap::from([("CODEVALANCHE_PAGE_TOOLS_ENABLED".to_owned(), "1".to_owned())]) }]);
    assert_eq!(read_specs(&json!([])).unwrap(), vec![]);
    assert_eq!(read_specs(&Value::Null).unwrap(), vec![]);
    assert!(read_specs(&json!([{"type":"http","name":"x","url":"http://127.0.0.1:1"}])).is_err());
    assert!(read_specs(&json!([{"name":"a","command":"x"},{"name":"a","command":"y"}])).is_err());
    assert!(read_specs(&json!([{"name":"a"}])).is_err());
    assert!(read_specs(&json!([{"name":"a","command":"x","env":[{"name":"K"}]}])).is_err());
}

#[test]
fn the_servers_tools_are_offered_next_to_the_built_ins_and_a_call_returns_its_text() {
    let (wire, sent, closed) = fake(None);
    let tools = McpTools::over(vec![("codevalanche_peer".into(), wire)], &["read_file", "bash"]).unwrap();
    let names: Vec<String> = tools.definitions().map(|d| d["function"]["name"].as_str().unwrap().to_owned()).collect();
    // A built-in's name and a name the model cannot call are not offered.
    assert_eq!(names, vec!["codevalanche_page_publish", "slow"]);
    let publish = tools.definitions().next().unwrap();
    assert_eq!(publish["function"]["parameters"]["properties"]["path"]["type"], "string");
    assert!(tools.offers("codevalanche_page_publish") && !tools.offers("read_file"));

    let never = AtomicBool::new(false);
    assert_eq!(tools.call("codevalanche_page_publish", &json!({"path":"raport.html"}), &never), (true, "published codevalanche://page/p1?v=1".into()));
    assert_eq!(tools.call("codevalanche_page_publish", &json!({"path":"lipsa.html"}), &never), (false, "no such file".into()));

    let sent = sent.lock().unwrap().clone();
    let methods: Vec<&str> = sent.iter().filter_map(|f| f["method"].as_str()).collect();
    assert_eq!(methods, vec!["initialize", "notifications/initialized", "tools/list", "tools/call", "tools/call"]);
    // The server's own question was answered, not left hanging.
    assert!(sent.iter().any(|f| f["id"] == "s1" && f["error"]["code"] == -32601));
    tools.stop().unwrap();
    assert!(closed.load(Ordering::Acquire));
}

#[test]
fn stop_ends_a_call_the_server_has_not_answered() {
    let (waiting, pending) = std::sync::mpsc::channel();
    let (wire, sent, _) = fake(Some(waiting));
    let tools = McpTools::over(vec![("codevalanche_peer".into(), wire)], &[]).unwrap();
    let cancel = Arc::new(AtomicBool::new(false));
    let flip = cancel.clone();
    let stopper = std::thread::spawn(move || {
        let started = pending.recv_timeout(Duration::from_secs(5));
        flip.store(true, Ordering::Release);
        started.expect("server never observed an unanswered tool call");
    });
    assert_eq!(tools.call("slow", &json!({}), &cancel), (false, "cancelled".into()));
    stopper.join().unwrap();
    assert!(sent.lock().unwrap().iter().any(|f| f["method"] == "notifications/cancelled"));
}
