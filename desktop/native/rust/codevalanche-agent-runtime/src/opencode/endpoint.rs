//! `waitForCodevalancheOpenCodeEndpoint`: reads the child's startup line and
//! nothing else. It does not spawn, reserve, attach to or own a server.
use std::sync::LazyLock;

pub const TIMEOUT_MS: u64 = 15_000;
const BYTE_LIMIT: usize = 65_536;
const LINE_LIMIT: usize = 4096;
const PREFIX: &str = "opencode server listening on ";

static LINE: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(r"^opencode server listening on (http://127\.0\.0\.1:([0-9]{1,5}))$").unwrap());

#[derive(Clone, Debug, PartialEq)]
pub enum Outcome {
    Endpoint(String),
    Failed(&'static str),
}

#[derive(Default)]
pub struct Watcher {
    carry: Vec<u8>,
    pending: String,
    bytes: usize,
    settled: Option<Outcome>,
}

fn units(value: &str) -> usize {
    value.encode_utf16().count()
}

impl Watcher {
    pub fn new() -> Self {
        Self::default()
    }
    /// `StringDecoder("utf8").write`: an incomplete tail waits for the next chunk.
    fn decode(&mut self, chunk: &[u8]) -> String {
        let mut bytes = std::mem::take(&mut self.carry);
        bytes.extend_from_slice(chunk);
        let mut text = String::new();
        let mut at = 0;
        loop {
            match std::str::from_utf8(&bytes[at..]) {
                Ok(valid) => {
                    text.push_str(valid);
                    break;
                }
                Err(error) => {
                    let good = error.valid_up_to();
                    text.push_str(std::str::from_utf8(&bytes[at..at + good]).unwrap());
                    at += good;
                    match error.error_len() {
                        Some(skip) => {
                            text.push('\u{fffd}');
                            at += skip;
                        }
                        None => {
                            self.carry = bytes[at..].to_vec();
                            break;
                        }
                    }
                }
            }
        }
        text
    }
    fn finish(&mut self, outcome: Outcome) -> Option<Outcome> {
        if self.settled.is_some() {
            return None;
        }
        self.settled = Some(outcome.clone());
        Some(outcome)
    }
    /// A chunk of the child's output. `Some` once the watcher settles.
    pub fn data(&mut self, chunk: &[u8]) -> Option<Outcome> {
        if self.settled.is_some() {
            return None;
        }
        self.bytes += chunk.len();
        if self.bytes > BYTE_LIMIT {
            return self.finish(Outcome::Failed("opencode_endpoint_invalid"));
        }
        let text = self.decode(chunk);
        self.pending.push_str(&text);
        while let Some(index) = self.pending.find('\n') {
            let mut line = self.pending[..index].to_owned();
            self.pending = self.pending[index + 1..].to_owned();
            if line.ends_with('\r') {
                line.pop();
            }
            if units(&line) > LINE_LIMIT {
                return self.finish(Outcome::Failed("opencode_endpoint_invalid"));
            }
            if !line.starts_with(PREFIX) {
                continue;
            }
            let outcome = match LINE.captures(&line) {
                Some(found) if found[2].parse::<u32>().is_ok_and(|port| (1..=65_535).contains(&port)) => Outcome::Endpoint(found[1].to_owned()),
                _ => Outcome::Failed("opencode_endpoint_invalid"),
            };
            return self.finish(outcome);
        }
        if units(&self.pending) > LINE_LIMIT {
            return self.finish(Outcome::Failed("opencode_endpoint_invalid"));
        }
        None
    }
    pub fn error(&mut self) -> Option<Outcome> {
        self.finish(Outcome::Failed("opencode_process_failed"))
    }
    pub fn close(&mut self) -> Option<Outcome> {
        self.finish(Outcome::Failed("opencode_process_closed"))
    }
    pub fn abort(&mut self) -> Option<Outcome> {
        self.finish(Outcome::Failed("opencode_cancelled"))
    }
    pub fn timeout(&mut self) -> Option<Outcome> {
        self.finish(Outcome::Failed("opencode_endpoint_timeout"))
    }
}
