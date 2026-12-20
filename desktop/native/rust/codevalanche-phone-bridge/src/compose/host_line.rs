//! host.mjs's pipe protocol over a [`BlockingBridgeRuntime`]: one JSON frame
//! per line in (`{"id":1,"method":"start","params":{...}}`), one per line out
//! (`{"id":1,"result":{...}}`). Frames are answered concurrently, as Node's
//! event loop answers them; a line that is not a frame with an integer id is
//! ignored; end of input stops the bridge.
//!
//! The shell does not use this (it calls the runtime in process). It lets a
//! test host, such as the phone probe's `--host-cmd`, drive the Rust bridge
//! exactly as it drove `node desktop/bridge/host.mjs`.
use std::io::{BufRead, Write};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};

use crate::listener::BlockingBridgeRuntime;

/// How long one frame may take before it is answered as a failed request.
const FRAME_DEADLINE: Duration = Duration::from_secs(60);

/// Serve frames from `input` until it ends, writing answers to `output`.
pub fn serve_lines<R, W>(runtime: BlockingBridgeRuntime, input: R, output: W)
where
    R: BufRead,
    W: Write + Send + 'static,
{
    let runtime = Arc::new(runtime);
    let output = Arc::new(Mutex::new(output));
    let mut workers = Vec::new();
    for line in input.lines() {
        let Ok(line) = line else { break };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(frame) = serde_json::from_str::<Value>(trimmed) else { continue };
        let Some(id) = frame.get("id").filter(|id| id.is_i64() || id.is_u64()).cloned() else { continue };
        let method = frame.get("method").and_then(Value::as_str).unwrap_or("").to_owned();
        let params = frame.get("params").cloned().unwrap_or(Value::Null);
        let runtime = Arc::clone(&runtime);
        let output = Arc::clone(&output);
        workers.push(std::thread::spawn(move || {
            let result = runtime.call(&method, params, FRAME_DEADLINE).unwrap_or_else(|_| {
                json!({ "ok": false, "error": "unknown", "errorDetail": "bridge_request_failed" })
            });
            let text = json!({ "id": id, "result": result }).to_string();
            let mut output = output.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            let _ = writeln!(output, "{text}");
            let _ = output.flush();
        }));
        workers.retain(|worker| !worker.is_finished());
    }
    for worker in workers {
        let _ = worker.join();
    }
    if let Ok(runtime) = Arc::try_unwrap(runtime) {
        runtime.shutdown();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::compose::{PhoneBridgeComponents, PhoneBridgeOptions};
    use crate::listener::FixedInterfaces;

    #[derive(Clone, Default)]
    struct Sink(Arc<Mutex<Vec<u8>>>);
    impl Write for Sink {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(bytes);
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn frames_are_answered_by_id_and_junk_is_ignored() {
        let components = Arc::new(PhoneBridgeComponents::new(PhoneBridgeOptions::new(Arc::new(crate::compose::LoopbackHttpEngineFactory))));
        let runtime = BlockingBridgeRuntime::new(components, Arc::new(FixedInterfaces(Vec::new()))).unwrap();
        let input = "not json\n{\"method\":\"getState\"}\n{\"id\":7,\"method\":\"getState\"}\n{\"id\":8,\"method\":\"nope\"}\n";
        let sink = Sink::default();
        serve_lines(runtime, input.as_bytes(), sink.clone());
        let text = String::from_utf8(sink.0.lock().unwrap().clone()).unwrap();
        let frames: Vec<Value> = text.lines().map(|line| serde_json::from_str(line).unwrap()).collect();
        assert_eq!(frames.len(), 2, "{text}");
        let by_id = |id: i64| frames.iter().find(|frame| frame["id"] == json!(id)).unwrap()["result"].clone();
        assert_eq!(by_id(7)["status"], json!("stopped"));
        assert_eq!(by_id(8), json!({ "ok": false, "error": "mobile_bridge_request_invalid" }));
    }
}
