//! Replays tests/fixtures/fn7-l7d/ios-preview-node.json (scripts/fn7/ios-preview-oracle.mjs):
//! Node's real route, runtime and controller answered every step below with a
//! scripted page; the native owner must answer the same status, headers and
//! bytes, and make the same calls on the page.
use base64::Engine as _;
use codevalanche_device_preview::ios::{
    route::{self, Answer, Post},
    simulator::{Exec, Probe},
    Host, IosError, LayoutView, Page, PageRequest, Previews,
};
use codevalanche_device_preview::ios::{
    profiles::{SafeArea, Theme},
    service::PageWork,
};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
};

#[derive(Default)]
struct Shared {
    script: Mutex<Value>,
    ghost: Mutex<bool>,
    clock: AtomicU64,
    calls: Mutex<Vec<Value>>,
    execs: Mutex<Value>,
}

impl Shared {
    fn log(&self, value: Value) {
        self.calls.lock().unwrap().push(value);
    }
}

struct FakeHost(Arc<Shared>);

struct FakePage {
    shared: Arc<Shared>,
    script: Value,
    session: u64,
    document: u64,
    shots: usize,
}

impl Page for FakePage {
    fn session_generation(&self) -> u64 {
        self.session
    }
    fn document_generation(&self) -> u64 {
        self.document
    }
    fn set_safe_area(&mut self, insets: SafeArea) -> Result<(), String> {
        self.shared.log(json!({"c":"cdp","method":"Emulation.setSafeAreaInsetsOverride","insets":{"top":insets.top,"bottom":insets.bottom,"left":insets.left,"right":insets.right}}));
        Ok(())
    }
    fn emulate_color_scheme(&mut self, theme: Theme) -> Result<(), String> {
        self.shared.log(json!({"c":"media","colorScheme":theme.name()}));
        if self.script["bumpOnEmulate"] == true {
            self.document += 1;
        }
        Ok(())
    }
    fn layout_view(&mut self) -> Result<LayoutView, String> {
        self.shared.log(json!({"c":"cdp","method":"Page.getLayoutMetrics"}));
        let layout = &self.script["layout"];
        let number = |key: &str| layout[key].as_f64().ok_or_else(|| "no layout".to_owned());
        Ok(LayoutView { scale: number("scale")?, offset_x: number("offsetX")?, offset_y: number("offsetY")? })
    }
    fn tap(&mut self, x: f64, y: f64) -> Result<(), String> {
        self.shared.log(json!({"c":"tap","x":x,"y":y}));
        Ok(())
    }
    fn insert_text(&mut self, text: &str) -> Result<(), String> {
        self.shared.log(json!({"c":"insert","text":text}));
        Ok(())
    }
    fn screenshot(&mut self) -> Result<Vec<u8>, String> {
        self.shared.log(json!({"c":"shot"}));
        let entry = self.script["screenshots"].get(self.shots).cloned().ok_or("script exhausted")?;
        self.shots += 1;
        if entry["bump"] == true {
            self.document += 1;
        }
        if let Some(message) = entry["fail"].as_str() {
            return Err(message.to_owned());
        }
        Ok(match entry["size"].as_u64() {
            Some(size) => vec![1; size as usize],
            None => entry["text"].as_str().unwrap().as_bytes().to_vec(),
        })
    }
}

impl Host for FakeHost {
    fn workspace_exists(&self, _: &str) -> bool {
        !*self.0.ghost.lock().unwrap()
    }
    fn mark_human_control(&self, workspace_id: &str) {
        self.0.log(json!({"c":"human","workspaceId":workspace_id}));
    }
    fn with_page(&self, request: &PageRequest<'_>, work: &mut PageWork<'_>) -> Result<(), IosError> {
        self.0.log(json!({
            "c":"browser","workspaceId":request.workspace_id,"runKey":request.run_key,
            "viewport":{"width":request.viewport.0,"height":request.viewport.1},
            "iosDevice":{"model":request.selection.model,"orientation":request.selection.orientation.name(),"theme":request.selection.theme.name()},
        }));
        let script = self.0.script.lock().unwrap().clone();
        if script["launchFails"] == true {
            return Err(IosError("Preview must be running before the agent can control the browser.".into()));
        }
        let mut page = FakePage {
            shared: self.0.clone(),
            session: script["sessionGeneration"].as_u64().unwrap_or(1),
            document: script["documentGeneration"].as_u64().unwrap_or(1),
            script,
            shots: 0,
        };
        work(&mut page)
    }
    fn now_ms(&self) -> u64 {
        self.0.clock.load(Ordering::SeqCst)
    }
}

struct FakeExec(Arc<Shared>);
impl Exec for FakeExec {
    fn run(&self, file: &str, args: &[&str]) -> Result<String, ()> {
        self.0.log(json!({"c":"exec","file":file,"args":args}));
        let execs = self.0.execs.lock().unwrap();
        match execs.get(format!("{file} {}", args.join(" "))) {
            Some(answer) if answer["fail"] != true => Ok(answer["out"].as_str().unwrap().to_owned()),
            _ => Err(()),
        }
    }
}

/// Numbers compare as numbers (a JSON `10` and a float `10.0` are the same tap).
fn same(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(a), Value::Number(b)) => a.as_f64() == b.as_f64(),
        (Value::Array(a), Value::Array(b)) => a.len() == b.len() && a.iter().zip(b).all(|(a, b)| same(a, b)),
        (Value::Object(a), Value::Object(b)) => a.len() == b.len() && a.iter().all(|(key, a)| b.get(key).is_some_and(|b| same(a, b))),
        _ => a == b,
    }
}

fn headers(answer: &Answer) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    out.insert("content-type".to_owned(), "application/json".to_owned());
    if answer.no_store {
        out.insert("cache-control".to_owned(), "no-store".to_owned());
    }
    out
}

#[test]
fn a_full_set_of_busy_panes_refuses_a_new_one_and_a_free_slot_is_reused() {
    use std::sync::mpsc;
    struct BlockingHost {
        entered: mpsc::SyncSender<()>,
        release: Mutex<mpsc::Receiver<()>>,
    }
    impl Host for BlockingHost {
        fn workspace_exists(&self, _: &str) -> bool {
            true
        }
        fn mark_human_control(&self, _: &str) {}
        fn with_page(&self, _: &PageRequest<'_>, _: &mut PageWork<'_>) -> Result<(), IosError> {
            self.entered.send(()).unwrap();
            let _ = self.release.lock().unwrap().recv();
            Err(IosError("gone".into()))
        }
        fn now_ms(&self) -> u64 {
            1_800_000_000_000
        }
    }
    let (entered, entered_receiver) = mpsc::sync_channel(64);
    let (release_sender, release) = mpsc::channel();
    let previews = Arc::new(Previews::new(Arc::new(BlockingHost { entered, release: Mutex::new(release) })));
    let screenshot = codevalanche_device_preview::ios::request::parse(&json!({"action":"screenshot"})).unwrap();
    let mut running = Vec::new();
    for index in 0..32 {
        let previews = previews.clone();
        let screenshot = screenshot.clone();
        running.push(std::thread::spawn(move || previews.run(&format!("ws-{index}"), "t", "u", &screenshot, &|| true, codevalanche_device_preview::ios::Source::Human)));
    }
    for _ in 0..32 {
        entered_receiver.recv().unwrap();
    }
    let refused = previews.run("ws-extra", "t", "u", &screenshot, &|| true, codevalanche_device_preview::ios::Source::Human);
    assert_eq!(refused.unwrap_err().code(), "ios_preview_capacity");
    for _ in 0..32 {
        release_sender.send(()).unwrap();
    }
    for handle in running {
        assert_eq!(handle.join().unwrap().unwrap_err().code(), "gone");
    }
}
