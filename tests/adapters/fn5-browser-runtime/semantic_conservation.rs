use super::native_test_fixture::Fixture;
use super::*;
use std::{
    cell::{Cell, RefCell},
    rc::Rc,
};

#[test]
fn page_driven_navigation_invalidates_refs_without_another_command() {
    let fixture = Fixture::with_script(
        false,
        r#"const isB=location.pathname==='/second.html';document.title=isB?'Page B':'Page A';document.body.innerHTML=isB?'<button id="send">Send B</button>':'<button id="send">Send A</button>';if(!isB)setTimeout(()=>location.assign('/second.html'),2000)"#,
    );
    let run = "page-driven-navigation";
    let first = fixture.call("observe", json!({"runKey":run})).unwrap();
    assert_eq!(first["title"], "Page A");
    let slot = fixture
        .authority
        .sessions
        .lock()
        .unwrap()
        .values()
        .next()
        .unwrap()
        .clone();
    let before = first["snapshot"]["documentGeneration"].as_u64().unwrap();
    let reference = first["interactiveElements"]
        .as_array()
        .unwrap()
        .iter()
        .find(|element| element["selector"] == "#send")
        .expect("Page A button must have an issued reference")["ref"]
        .clone();
    let deadline = Instant::now() + Duration::from_secs(8);
    // Read only cached state under the session lock. No evaluate, observation,
    // manual pump or other browser command may deliver the page's events here.
    loop {
        let settled = {
            let session = slot.lock().unwrap();
            assert_eq!(session.snapshot.as_ref(), Some(&first["snapshot"]));
            session.browser.document_generation() > before
                && session.browser.current_url() == format!("{}/second.html", fixture.origin)
                && !session.browser.navigation_in_flight()
        };
        if settled {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "idle event pump must observe the page-driven document change without another command"
        );
        std::thread::sleep(Duration::from_millis(10));
    }
    let answer = fixture.raw_call(
        "click",
        json!({"runKey":run,"ref":reference,"snapshotId":first["snapshot"]["snapshotId"]}),
    );
    let refused: Value = serde_json::from_slice(&answer.body).unwrap();
    assert_eq!(answer.status, 500, "{refused}");
    assert_eq!(refused["code"], "BrowserNavigationChanged", "{refused}");
    assert_eq!(
        slot.lock().unwrap().snapshot.as_ref(),
        Some(&first["snapshot"])
    );
}

#[test]
fn astra27_observe_refuses_document_navigation() {
    exercise("observe", Navigation::Document, Stage::RawCaptured)
}
#[test]
fn astra27_click_refuses_document_navigation() {
    exercise("click", Navigation::Document, Stage::RawCaptured)
}
#[test]
fn astra27_type_refuses_document_navigation() {
    exercise("type", Navigation::Document, Stage::RawCaptured)
}
#[test]
fn astra27_screenshot_refuses_document_navigation() {
    exercise("screenshot", Navigation::Document, Stage::PngCaptured)
}
#[test]
fn astra27_observe_screenshot_refuses_document_navigation() {
    exercise(
        "observe-screenshot",
        Navigation::Document,
        Stage::PngCaptured,
    )
}
#[test]
fn astra27_observe_refuses_same_document_navigation() {
    exercise("observe", Navigation::SameDocument, Stage::RawCaptured)
}
#[test]
fn astra27_click_refuses_same_document_navigation() {
    exercise("click", Navigation::SameDocument, Stage::RawCaptured)
}
#[test]
fn astra27_type_refuses_same_document_navigation() {
    exercise("type", Navigation::SameDocument, Stage::RawCaptured)
}
#[test]
fn astra27_screenshot_refuses_same_document_navigation() {
    exercise("screenshot", Navigation::SameDocument, Stage::PngCaptured)
}
#[test]
fn astra27_observe_screenshot_refuses_same_document_navigation() {
    exercise(
        "observe-screenshot",
        Navigation::SameDocument,
        Stage::PngCaptured,
    )
}
#[test]
fn astra27_observe_refuses_reload_navigation() {
    exercise("observe", Navigation::Reload, Stage::RawCaptured)
}
#[test]
fn astra27_click_refuses_reload_navigation() {
    exercise("click", Navigation::Reload, Stage::RawCaptured)
}
#[test]
fn astra27_type_refuses_reload_navigation() {
    exercise("type", Navigation::Reload, Stage::RawCaptured)
}
#[test]
fn astra27_screenshot_refuses_reload_navigation() {
    exercise("screenshot", Navigation::Reload, Stage::PngCaptured)
}
#[test]
fn astra27_observe_screenshot_refuses_reload_navigation() {
    exercise("observe-screenshot", Navigation::Reload, Stage::PngCaptured)
}
#[test]
fn astra27_artifact_publication_preserves_previous_semantic_snapshot() {
    exercise("observe", Navigation::Document, Stage::ArtifactWritten)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Stage {
    RawCaptured,
    PngCaptured,
    ArtifactWritten,
}
pub(super) struct Capture<'a> {
    pub document: u64,
    pub title: &'a Utf16String,
    pub visible: &'a Utf16String,
    pub png: Option<&'a [u8]>,
    pub artifact: Option<&'a Path>,
}
type Hook = Box<dyn for<'a> FnMut(Stage, &mut Browser, &Capture<'a>) -> Result<(), Error>>;
thread_local! {static CAPTURE_HOOK:RefCell<Option<Hook>>=const{RefCell::new(None)};}
struct Installed;
impl Drop for Installed {
    fn drop(&mut self) {
        CAPTURE_HOOK.with(|slot| {
            slot.borrow_mut().take();
        });
    }
}
fn install(hook: Hook) -> Installed {
    CAPTURE_HOOK.with(|slot| {
        assert!(slot.borrow().is_none());
        *slot.borrow_mut() = Some(hook);
    });
    Installed
}
pub(super) fn checkpoint(
    stage: Stage,
    browser: &mut Browser,
    capture: Capture<'_>,
) -> Result<(), Error> {
    CAPTURE_HOOK.with(|slot| {
        let mut hook = slot.borrow_mut().take();
        let result = if let Some(hook) = hook.as_mut() {
            hook(stage, browser, &capture)
        } else {
            Ok(())
        };
        *slot.borrow_mut() = hook;
        result
    })
}
#[derive(Clone, Copy, Debug)]
enum Navigation {
    Document,
    SameDocument,
    Reload,
}
fn exercise(action: &str, navigation: Navigation, stage: Stage) {
    let fixture = Fixture::with_script(
        false,
        r#"const isB=location.pathname==='/second.html';document.title=isB?'Page B':'Page A';document.body.innerHTML=isB?'<button id="send">Send B</button><input id="field"><p>Evidence B</p>':'<button id="send">Send A</button><input id="field"><p>Evidence A</p>'"#,
    );
    let run = format!("semantic-{action}");
    let first = fixture.call("observe", json!({"runKey":run})).unwrap();
    assert_eq!(first["title"], "Page A");
    assert!(first["visibleText"]
        .as_str()
        .unwrap()
        .contains("Evidence A"));
    let slot = fixture
        .authority
        .sessions
        .lock()
        .unwrap()
        .values()
        .next()
        .unwrap()
        .clone();
    let (old_snapshot, old_refs) = {
        let session = slot.lock().unwrap();
        (session.snapshot.clone(), session.references.clone())
    };
    let moved = Rc::new(Cell::new(false));
    let fired = moved.clone();
    let origin = fixture.origin.clone();
    let hook = install(Box::new(move |at, browser, capture| {
        if at != stage || fired.get() {
            return Ok(());
        }
        assert_eq!(capture.title.to_unicode().as_deref(), Some("Page A"));
        assert!(capture.visible.to_unicode().unwrap().contains("Evidence A"));
        assert_eq!(capture.document, browser.document_generation());
        if at == Stage::PngCaptured {
            assert!(capture
                .png
                .is_some_and(|bytes| bytes.starts_with(b"\x89PNG\r\n\x1a\n")));
        }
        if at == Stage::ArtifactWritten {
            let path = capture.artifact.expect("actual written artifact");
            let artifact: Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
            assert_eq!(artifact["title"], "Page A");
            assert_eq!(artifact["binding"]["url"], format!("{origin}/"));
        }
        let cancel = codevalanche_browser_cdp::Cancellation::default();
        match navigation {
            Navigation::Document => browser.navigate(&format!("{origin}/second.html"), &cancel)?,
            Navigation::SameDocument => {
                browser.evaluate("history.pushState({},'', '/second.html');document.title='Page B';document.body.innerHTML='<button id=\"send\">Send B</button><input id=\"field\"><p>Evidence B</p>';true",&cancel)?;
            }
            Navigation::Reload => {
                assert!(browser.history_with_wait("reload", "domcontentloaded", &cancel)?);
            }
        }
        let deadline = Instant::now() + Duration::from_secs(3);
        while browser.document_generation() == capture.document {
            assert!(Instant::now() < deadline, "navigation must actually commit");
            browser.pump_events(Duration::from_millis(20), &cancel)?;
        }
        assert!(browser.document_generation() > capture.document);
        fired.set(true);
        Ok(())
    }));
    let actual_action = if action == "observe-screenshot" {
        "observe"
    } else {
        action
    };
    let mut input = json!({"runKey":run});
    if action == "click" {
        input["selector"] = json!("#send");
    }
    if action == "type" {
        input["selector"] = json!("#field");
        input["text"] = json!("typed A");
    }
    if action == "observe-screenshot" {
        input["includeScreenshot"] = json!(true);
    }
    let answer = fixture.raw_call(actual_action, input);
    assert_eq!(
        answer.status,
        500,
        "{}",
        String::from_utf8_lossy(&answer.body)
    );
    let refused: Value = serde_json::from_slice(&answer.body).unwrap();
    assert_eq!(refused["code"], "BrowserNavigationChanged", "{refused}");
    assert!(moved.get(), "checkpoint must move the real browser");
    let current_url = {
        let session = slot.lock().unwrap();
        assert_eq!(
            session.snapshot, old_snapshot,
            "a refused capture cannot issue a new semantic snapshot"
        );
        assert_eq!(
            session.references, old_refs,
            "old references must not be rebound to the new document"
        );
        session.browser.current_url().to_owned()
    };
    drop(hook);
    let current = fixture
        .call("observe", json!({"runKey":run,"url":current_url}))
        .unwrap();
    let expected = if matches!(navigation, Navigation::Reload) {
        "A"
    } else {
        "B"
    };
    assert_eq!(current["title"], format!("Page {expected}"));
    assert!(current["visibleText"]
        .as_str()
        .unwrap()
        .contains(&format!("Evidence {expected}")));
    assert_ne!(
        current["snapshot"]["snapshotId"],
        first["snapshot"]["snapshotId"]
    );
}
