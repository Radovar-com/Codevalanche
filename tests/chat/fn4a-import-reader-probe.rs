use codevalanche_conversation_import::{
    conversation_key, idempotency_key, message_id, title_from_text, JsString,
};
use serde::Deserialize;
use std::io::{self, BufRead};
#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct Request {
    op: String,
    json: JsString,
    json_bytes: Option<Vec<u8>>,
    chunk_size: Option<usize>,
    mtime_ms: f64,
    path: String,
    source: String,
    conversation: JsString,
    message: JsString,
    generation: Option<u32>,
    version: Option<u8>,
    text: JsString,
}
struct Chunked<R> {
    reader: R,
    size: usize,
}
impl<R: io::Read> io::Read for Chunked<R> {
    fn read(&mut self, into: &mut [u8]) -> io::Result<usize> {
        let size = self.size.max(1).min(into.len());
        self.reader.read(&mut into[..size])
    }
}
fn main() {
    for line in io::stdin().lock().lines() {
        let line = line.expect("probe input");
        let input: Request = serde_json::from_str(&line).expect("probe request");
        if input.op == "identity" {
            let generation = input.generation.unwrap_or(1);
            println!(
                "{{\"conversationKey\":{},\"idempotencyKey\":{},\"messageId\":{}}}",
                serde_json::to_string(&conversation_key(&input.source, &input.conversation))
                    .unwrap(),
                serde_json::to_string(&idempotency_key(
                    &input.source,
                    &input.conversation,
                    generation,
                    input.version
                ))
                .unwrap(),
                serde_json::to_string(&message_id(
                    &input.source,
                    &input.conversation,
                    &input.message,
                    generation,
                    input.version
                ))
                .unwrap()
            );
            continue;
        }
        if input.op == "title" {
            println!(
                "{}",
                serde_json::to_string(&title_from_text(input.text)).unwrap()
            );
            continue;
        }
        let result = if input.op == "export" {
            codevalanche_conversation_import::read_export(input.path)
        } else {
            codevalanche_conversation_import::read_json(
                Chunked {
                    reader: io::Cursor::new(
                        input
                            .json_bytes
                            .unwrap_or_else(|| input.json.to_utf8_lossy().into_bytes()),
                    ),
                    size: input.chunk_size.unwrap_or(65_536),
                },
                input.mtime_ms,
            )
        };
        match result {
            Ok(rows) => println!(
                "{{\"ok\":true,\"rows\":{}}}",
                serde_json::to_string(&rows).unwrap()
            ),
            Err(error) => println!(
                "{{\"ok\":false,\"error\":{}}}",
                serde_json::to_string(&error.to_string()).unwrap()
            ),
        }
    }
}
