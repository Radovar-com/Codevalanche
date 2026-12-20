//! Test-only RPC sink. The production library never opens or writes Projects.
use codevalanche_conversation_import::{engine::{materialize, force_sync, resolve_provenance, run_source, import_file_source, ImportRun, ImportOutcome, ImportState, SyncResult, ImportProvenance}, read_export, ExternalConversation, sink::*};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::io::{self, BufRead, Write};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    op: String,
    #[serde(default)] state: ImportState,
    #[serde(default)] conversations: Vec<ExternalConversation>,
    file: Option<String>,
    now: String,
    #[serde(default)] workspace_id: String,
    #[serde(default)] conversation_id: String,
    #[serde(default)] source_available: bool,
    upstream: Option<ExternalConversation>,
    #[serde(default)] supports_force_sync: bool,
    #[serde(default)] run_id: String,
    #[serde(default = "default_source")] source_id: String,
    #[serde(default = "default_mode")] mode: String,
    source_error: Option<String>,
}
fn default_source() -> String { "chatgpt-export".into() }
fn default_mode() -> String { "manual".into() }
#[derive(Serialize)]
struct Call<'a, T> { method: &'a str, params: T }
#[derive(Deserialize)]
struct Reply<T> { ok: Option<T>, error: Option<String> }
struct Rpc<R, W> { input: R, output: W, calls: usize }
impl<R: BufRead, W: Write> Rpc<R, W> {
    fn call<T: DeserializeOwned, P: Serialize>(&mut self, method: &str, params: P) -> Result<T, String> {
        serde_json::to_writer(&mut self.output, &Call { method, params }).map_err(|e| e.to_string())?;
        self.output.write_all(b"\n").map_err(|e| e.to_string())?;
        self.output.flush().map_err(|e| e.to_string())?;
        self.calls += 1;
        let mut line = String::new();
        if self.input.read_line(&mut line).map_err(|e| e.to_string())? == 0 { return Err("RPC sink closed".into()); }
        let reply: Reply<T> = serde_json::from_str(&line).map_err(|e| e.to_string())?;
        if let Some(error) = reply.error { return Err(error); }
        reply.ok.ok_or_else(|| "RPC sink returned no result".into())
    }
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ConversationRef<'a> { workspace_id: &'a str, conversation_id: &'a str }
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MessageBatch<'a> { workspace_id: &'a str, conversation_id: &'a str, messages: &'a [ImportMessage], requires_pristine: bool }
impl<R: BufRead, W: Write> ImportSink for Rpc<R, W> {
    fn workspace_exists(&mut self, id: &str) -> Result<bool, String> { self.call("workspaceExists", serde_json::json!({"workspaceId":id})) }
    fn create_workspace(&mut self, input: &CreateWorkspace) -> Result<String, String> { self.call("createWorkspace", input) }
    fn conversation_live(&mut self, workspace_id: &str, conversation_id: &str) -> Result<bool, String> {
        self.call("conversationLive", ConversationRef { workspace_id, conversation_id })
    }
    fn create_conversation(&mut self, input: &CreateConversation) -> Result<CreatedConversation, String> { self.call("createConversation", input) }
    fn list_messages(&mut self, workspace_id: &str, conversation_id: &str) -> Result<Vec<StoredMessage>, String> {
        self.call("listMessages", ConversationRef { workspace_id, conversation_id })
    }
    fn append_messages(&mut self, workspace_id: &str, conversation_id: &str, messages: &[ImportMessage]) -> Result<ImportAppend, String> {
        let appended: bool = self.call("appendMessages", MessageBatch { workspace_id, conversation_id, messages, requires_pristine: true })?;
        Ok(if appended { ImportAppend::Appended } else { ImportAppend::MirrorClaimed })
    }
}

#[derive(Serialize)]
#[serde(untagged)]
enum Outcome { Materialize(ImportOutcome), Sync(SyncResult), Provenance(Option<ImportProvenance>), Run(ImportRun) }
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ResultBody<'a> { state: &'a ImportState, outcome: &'a Outcome, max_rss_kib: u64, sink_calls: usize, conversations: usize, parse_ms: f64, total_ms: f64 }
#[derive(Serialize)]
struct Finished<'a> { result: ResultBody<'a> }

#[cfg(windows)]
fn peak_rss_kib() -> u64 {
    #[repr(C)] struct Counters { cb:u32, page_faults:u32, peak_working_set:usize, working_set:usize, peak_paged_pool:usize, paged_pool:usize, peak_nonpaged_pool:usize, nonpaged_pool:usize, pagefile:usize, peak_pagefile:usize }
    #[link(name="kernel32")] extern "system" { fn GetCurrentProcess() -> *mut std::ffi::c_void; }
    #[link(name="psapi")] extern "system" { fn GetProcessMemoryInfo(process:*mut std::ffi::c_void, counters:*mut Counters, size:u32) -> i32; }
    unsafe {
        let mut counters: Counters = std::mem::zeroed();
        counters.cb = std::mem::size_of::<Counters>() as u32;
        if GetProcessMemoryInfo(GetCurrentProcess(), &mut counters, std::mem::size_of::<Counters>() as u32) == 0 { return 0; }
        counters.peak_working_set as u64 / 1024
    }
}
#[cfg(target_os="linux")]
fn peak_rss_kib() -> u64 {
    std::fs::read_to_string("/proc/self/status").ok().and_then(|s| s.lines().find(|l|l.starts_with("VmHWM:")).and_then(|l|l.split_whitespace().nth(1)).and_then(|n|n.parse().ok())).unwrap_or(0)
}
#[cfg(not(any(windows, target_os="linux")))]
fn peak_rss_kib() -> u64 { 0 }

fn run() -> Result<(), String> {
    let stdin = io::stdin(); let stdout = io::stdout();
    let mut rpc = Rpc { input: stdin.lock(), output: stdout.lock(), calls: 0 };
    let mut line = String::new();
    rpc.input.read_line(&mut line).map_err(|e| e.to_string())?;
    let mut request: Request = serde_json::from_str(&line).map_err(|e| e.to_string())?;
    let started = std::time::Instant::now();
    let conversations = match request.op.as_str() {
        "materialize" | "runSource" | "importFileSource" => request.conversations,
        "importFile" => read_export(request.file.as_ref().ok_or("missing export path")?).map_err(|e|e.to_string())?,
        "forceSync" | "provenance" => Vec::new(),
        _ => return Err("unsupported test operation".into()),
    };
    let parse_ms = started.elapsed().as_secs_f64() * 1000.;
    let outcome = match request.op.as_str() {
        "runSource" => Outcome::Run(run_source(&mut request.state, &request.source_id, &request.mode,
            request.source_error.map_or_else(|| Ok(conversations.as_slice()), Err), &mut rpc, &request.now, &request.run_id)),
        "importFileSource" => Outcome::Run(import_file_source(&mut request.state, &request.source_id, &request.mode,
            &conversations, &mut rpc, &request.now, &request.run_id)?),
        "forceSync" => Outcome::Sync(force_sync(&mut request.state, &request.workspace_id, &request.conversation_id,
            request.source_available, request.upstream.as_ref(), &mut rpc, &request.now, &request.run_id)?),
        "provenance" => Outcome::Provenance(resolve_provenance(&request.state, &request.workspace_id, &request.conversation_id,
            &mut rpc, request.upstream.as_ref(), request.supports_force_sync)?),
        _ => Outcome::Materialize(materialize(&mut request.state, &conversations, &mut rpc, &request.now)?),
    };
    let result = Finished { result: ResultBody { state:&request.state, outcome:&outcome, max_rss_kib:peak_rss_kib(), sink_calls:rpc.calls, conversations:conversations.len(), parse_ms, total_ms:started.elapsed().as_secs_f64()*1000. } };
    serde_json::to_writer(&mut rpc.output, &result).map_err(|e| e.to_string())?;
    rpc.output.write_all(b"\n").map_err(|e| e.to_string())?;
    Ok(())
}
fn main() { if let Err(error) = run() { eprintln!("{error}"); std::process::exit(1); } }
