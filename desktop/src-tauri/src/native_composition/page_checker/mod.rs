//! Render four viewports in one disposable, headless Chromium, independent of the user's browser and project.
mod report;
mod server;
mod capture;
pub use capture::capture_page;
use std::sync::Mutex;
static THEMES: Mutex<std::collections::VecDeque<(String, Value)>> =
    Mutex::new(std::collections::VecDeque::new());

/// The authenticated Studio route has already validated each CSS value. Limit the projection again at use.
pub fn set_themes(workspace: &str, themes: &Value) -> bool {
    if workspace.is_empty() || workspace.len() > 256 {
        return false;
    }
    let Ok(keys) =
        serde_json::from_str::<std::collections::BTreeMap<String, String>>(server::TOKEN_MAP)
    else {
        return false;
    };
    if themes.as_object().is_none_or(|obj| obj.len() != 2) {
        return false;
    }
    for mode in ["light", "dark"] {
        let Some(palette) = themes[mode].as_object() else {
            return false;
        };
        if palette.len() != keys.len()
            || keys.keys().any(|k| {
                palette.get(k).and_then(Value::as_str).is_none_or(|v| {
                    v.is_empty()
                        || v.len() > 512
                        || v.chars().any(|c| {
                            c.is_control() || matches!(c, '<' | '>' | ';' | '{' | '}' | '\\')
                        })
                })
            })
        {
            return false;
        }
    }
    THEMES.lock().is_ok_and(|mut current| {
        current.retain(|(id, _)| id != workspace);
        current.push_back((workspace.into(), themes.clone()));
        if current.len() > 64 {
            current.pop_front();
        }
        true
    })
}
#[cfg(test)]
mod tests;
use base64::{engine::general_purpose::STANDARD, Engine};
use codevalanche_browser_cdp::{Browser, Cancellation, LaunchOptions};
use serde_json::{json, Value};
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicUsize, Ordering},
        mpsc, Arc,
    },
    thread,
    time::{Duration, Instant},
};

const LIMIT: usize = 2 * 1024 * 1024;
/// The page itself has five seconds to draw and settle (mandate 7.3).
const DEADLINE: Duration = Duration::from_secs(5);
/// Waiting for a free checker and starting Chromium is not the page's time. On a busy PC a cold
/// browser start alone passed five seconds and left every version "incomplete"; that budget is separate.
const START_BUDGET: Duration = Duration::from_secs(20);
const MAX_ACTIVE: usize = 2;
static ACTIVE: AtomicUsize = AtomicUsize::new(0);
struct Slot(&'static AtomicUsize);
impl Drop for Slot {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Release);
    }
}

/// Waits for one of the checker places instead of reporting "unavailable" the moment both are busy.
fn admit(active: &'static AtomicUsize, until: Instant) -> Option<Slot> {
    loop {
        if active
            .try_update(Ordering::AcqRel, Ordering::Acquire, |n| {
                (n < MAX_ACTIVE).then_some(n + 1)
            })
            .is_ok()
        {
            return Some(Slot(active));
        }
        if Instant::now() >= until {
            return None;
        }
        thread::sleep(Duration::from_millis(25));
    }
}

fn browser_path() -> Option<PathBuf> {
    let mut paths: Vec<PathBuf> = Vec::new();
    if let Some(path) = std::env::var_os("CODEVALANCHE_DESKTOP_BROWSER_EXECUTABLE") {
        paths.push(path.into());
    }
    #[cfg(windows)]
    for base in ["ProgramFiles(x86)", "ProgramW6432", "ProgramFiles"]
        .iter()
        .filter_map(std::env::var_os)
    {
        paths.push(PathBuf::from(&base).join("Microsoft/Edge/Application/msedge.exe"));
        paths.push(PathBuf::from(&base).join("Google/Chrome/Application/chrome.exe"));
    }
    #[cfg(target_os = "macos")]
    paths.extend(
        [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        ]
        .map(PathBuf::from),
    );
    #[cfg(target_os = "linux")]
    paths.extend(
        [
            "/usr/bin/chromium",
            "/usr/bin/google-chrome",
            "/usr/bin/chromium-browser",
        ]
        .map(PathBuf::from),
    );
    paths.into_iter().find(|p| p.is_absolute() && p.is_file())
}

pub fn check_in_project(
    workspace: &str,
    source: &str,
    include_images: bool,
) -> Result<Value, String> {
    render(workspace, source, include_images, None)
}

fn render(
    workspace: &str,
    source: &str,
    include_images: bool,
    capture: Option<capture::Viewport>,
) -> Result<Value, String> {
    if source.len() > LIMIT {
        return Err("The page exceeds the 2 MiB document limit.".into());
    }
    let deadline = Arc::new(Mutex::new(Instant::now() + START_BUDGET));
    let current_deadline = {
        let deadline = Arc::clone(&deadline);
        move || *deadline.lock().unwrap_or_else(|e| e.into_inner())
    };
    let baseline = Arc::new(Mutex::new(report::unmeasured(source)));
    let stage = Arc::new(AtomicUsize::new(0));
    let incomplete = |key: &str| {
        let mut checks = baseline.lock().unwrap_or_else(|e| e.into_inner()).clone();
        checks["ok"] = json!(false);
        checks[key] = json!(true);
        checks["incompleteAt"] = json!(
            [
                "admission",
                "browser",
                "host",
                "drawing",
                "layout",
                "report",
                "screenshots"
            ][stage.load(Ordering::Acquire)]
        );
        json!({"checks":checks,"screenshots":[]})
    };
    let Some(slot) = admit(&ACTIVE, current_deadline()) else {
        return Ok(incomplete("unavailable"));
    };
    let (tx, rx) = mpsc::sync_channel(1);
    let source = source.to_owned();
    let progress = Arc::clone(&baseline);
    let current_stage = Arc::clone(&stage);
    let palette = THEMES
        .lock()
        .ok()
        .and_then(|entries| {
            // The palette is the app's: a project that was not opened yet has the last one sent.
            entries
                .iter()
                .find(|(id, _)| id == workspace)
                .or_else(|| entries.back())
                .map(|(_, palette)| palette.clone())
        })
        .unwrap_or(Value::Null);
    let draw_deadline = Arc::clone(&deadline);
    let read_deadline = current_deadline.clone();
    thread::spawn(move || {
        let _slot = slot;
        let cancelled = Cancellation::with_check(Arc::new(move || Instant::now() >= read_deadline()));
        let browser_root = tempfile::Builder::new().prefix("cv-page-check-").tempdir();
        let result = (|| {
            let checks = report::initial(&source);
            *progress.lock().ok()? = checks.clone();
            current_stage.store(1, Ordering::Release);
            let exe = browser_path()?;
            let dir = browser_root.as_ref().ok()?;
            let server = server::Server::start().ok()?;
            let mut browser = Browser::launch_page_check(
                LaunchOptions {
                    executable: exe,
                    profile_dir: dir.path().join("chromium"),
                    headless: true,
                    width: capture.as_ref().map_or(1200,|v| v.width),
                    height: capture.as_ref().map_or(740,|v| v.height),
                    allowed_origin: None,
                    download_dir: None,
                },
                &cancelled,
            )
            .ok()?;
            current_stage.store(2, Ordering::Release);
            browser
                .navigate(&format!("{}/", server.origin), &cancelled)
                .inspect_err(|error| {
                    #[cfg(test)]
                    eprintln!("page check could not open its disposable host: {}", error.code);
                    #[cfg(not(test))]
                    let _=error;
                })
                .ok()?;
            let draw = format!(
                "window.drawPageChecks({},{},{},{},{});true",
                json!(source),
                server::TOKEN_MAP,
                palette,
                json!(capture),
                server::PAGE_DEFAULTS
            );
            // From here on the time is the page's own.
            *draw_deadline.lock().ok()? = Instant::now() + DEADLINE;
            current_stage.store(3, Ordering::Release);
            browser.evaluate(&draw, &cancelled).ok()?;
            current_stage.store(4, Ordering::Release);
            let completed = loop {
                let rows = browser
                    .evaluate("window.pageCheckResults()", &cancelled)
                    .ok()?;
                if rows.is_array() {
                    break rows;
                }
                thread::sleep(Duration::from_millis(12));
            };
            current_stage.store(5, Ordering::Release);
            if let Some(viewport)=capture {
                current_stage.store(6, Ordering::Release);
                browser.evaluate("window.showCapture(0)", &cancelled).ok()?;
                let image=browser.capture_page_check_viewport(&cancelled).ok()?;
                if !browser.evaluate("Array.isArray(window.pageCheckResults())", &cancelled).ok()?.as_bool()? {
                    return None;
                }
                let _ = tx.send(Some(viewport.exact_png(image)?));
                return Some(());
            }
            let checks = report::merge(checks, &completed)?;
            *progress.lock().ok()? = checks.clone();
            let mut screenshots = Vec::new();
            if include_images {
                current_stage.store(6, Ordering::Release);
                for (i, width) in [(0, 1200), (1, 390)] {
                    browser.set_viewport(width, 740, &cancelled).ok()?;
                    browser
                        .evaluate(&format!("window.showCapture({i})"), &cancelled)
                        .ok()?;
                    let image = browser.capture_page_check_viewport(&cancelled).ok()?;
                    let image = crate::window::user_browser_screenshot::bound_screenshot_png(
                        &image, 1200, 1_500_000,
                    )
                    .ok()?;
                    screenshots
                        .push(json!({"mimeType":"image/png","data":STANDARD.encode(image.png)}));
                }
            }
            if include_images
                && !browser
                    .evaluate("Array.isArray(window.pageCheckResults())", &cancelled)
                    .ok()?
                    .as_bool()?
            {
                return None;
            }
            // Return observations before waiting for Chromium and its disposable profile to close.
            let _ = tx.send(Some(json!({"checks":checks,"screenshots":screenshots})));
            Some(())
        })();
        if result.is_none() {
            let _ = tx.send(None);
        }
    });
    loop {
        let until = current_deadline();
        match rx.recv_timeout(until.saturating_duration_since(Instant::now())) {
            Ok(Some(v)) => return Ok(v),
            // The deadline moves once drawing starts; wait again for the page's own five seconds.
            Err(mpsc::RecvTimeoutError::Timeout) if Instant::now() < current_deadline() => continue,
            Err(mpsc::RecvTimeoutError::Timeout) => return Ok(incomplete("timedOut")),
            _ => {
                return Ok(incomplete(if Instant::now() >= current_deadline() {
                    "timedOut"
                } else {
                    "unavailable"
                }))
            }
        }
    }
}
