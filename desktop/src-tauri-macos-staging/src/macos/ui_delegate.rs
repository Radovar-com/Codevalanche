//! The reviewed `WKUIDelegate` that replaces wry's fail-open media grant.
//!
//! # Why a carried delegate rather than a wry upgrade
//!
//! `wry 0.55.1` — the exact version under `tauri 2.11.5`, pinned in the spike's
//! `Cargo.lock` — implements the media-capture callback as an unconditional
//! grant and discards the origin, the frame and the capture type
//! (`wry-0.55.1/src/wkwebview/class/wry_web_view_ui_delegate.rs:126-137`).
//! There is no configuration hook: the string "permission" does not appear
//! anywhere in wry's public `src/lib.rs`, so no builder option, no callback and
//! no feature flag can change that answer. Tauri exposes nothing for it either.
//! The only public-API route is the one Apple documents: own the
//! `WKUIDelegate` (<https://developer.apple.com/documentation/webkit/wkuidelegate>).
//!
//! # Shape: a proxy, not a replacement
//!
//! This delegate declares exactly ONE selector —
//! `webView:requestMediaCapturePermissionForOrigin:initiatedByFrame:type:decisionHandler:` —
//! and forwards every other `WKUIDelegate` message to the delegate wry
//! installed (`createWebViewWithConfiguration:` popups, the file-upload panel,
//! JavaScript dialogs). Two consequences, both deliberate:
//!
//!  - the blast radius is the media decision and nothing else, so window and
//!    popup behaviour stays where Agent A owns it;
//!  - forwarding requires overriding `respondsToSelector:` as well, because
//!    `NSObject`'s implementation does not consult a forwarding target and
//!    WebKit probes the delegate with it before sending anything optional.
//!
//! # Two traps this file is written around
//!
//! 1. **`WKWebView.UIDelegate` is a WEAK reference.** Setting a delegate and
//!    dropping the `Retained` leaves WebKit holding a dangling-then-nil
//!    delegate — and a nil UI delegate means WebKit falls back to its own
//!    default, which is exactly the fail-open behaviour being removed. The
//!    delegate is therefore kept in a main-thread registry keyed by webview
//!    label, and released only when the webview goes away.
//! 2. **A completion block does not outlive the callback.** The `AskUser` path
//!    answers later, so the block is `copy`-ed (`block2::RcBlock`) before it is
//!    stored. Calling the original borrowed block after the method returns is
//!    undefined behaviour.

use std::cell::RefCell;
use std::collections::HashMap;
use std::ffi::c_void;
use std::ptr::NonNull;
use std::sync::Arc;

use block2::{Block, RcBlock};
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, Bool, NSObject, ProtocolObject, Sel};
use objc2::{define_class, msg_send, DefinedClass, MainThreadOnly};
use objc2_foundation::{MainThreadMarker, NSObjectProtocol};
use objc2_web_kit::{
    WKFrameInfo, WKMediaCaptureType, WKPermissionDecision, WKSecurityOrigin, WKUIDelegate, WKWebView,
};

use crate::bridge::{decide_wk_media_capture, WkMediaCaptureRequest};
use crate::permission::{
    PermissionOutcome, PermissionPolicy, PersistedChoice, PersistedLookup, PromptSubject,
    WkMediaCaptureType as NeutralCaptureType,
};

/// Everything the delegate needs that is not on the WebKit objects: the bound
/// policy, the persisted answers, and the shell's own prompt.
///
/// The shell owns this; the delegate only borrows it. `prompt` is called on the
/// main thread and must invoke its responder on the main thread too.
pub trait PermissionHost {
    fn policy(&self) -> &PermissionPolicy;
    fn persisted(&self) -> &dyn PersistedLookup;
    /// Raise Codevalanche's own permission prompt. The implementation persists
    /// the answer (through `PermissionDecisionStore::record`) and then calls
    /// `responder`.
    ///
    /// A host with no prompt implementation must not implement this as a grant;
    /// the default below denies, which is the correct fail-closed behaviour for
    /// a build whose prompt is not wired yet.
    fn prompt(&self, subject: PromptSubject, responder: Box<dyn FnOnce(PersistedChoice)>) {
        let _ = subject;
        responder(PersistedChoice::Block);
    }
    /// Whether this webview runs on a nonpersistent (private) data store.
    fn is_incognito(&self, webview_label: &str) -> bool {
        let _ = webview_label;
        false
    }
    /// The shell's view of whether a user gesture is outstanding for this
    /// webview. `WKUIDelegate` does not pass one, and a host that cannot answer
    /// must return `false` — the request is then denied for want of a gesture
    /// rather than granted on an assumption.
    fn has_user_gesture(&self, webview_label: &str) -> bool {
        let _ = webview_label;
        false
    }
    /// Observability. Every answer, including every denial reason, is reported
    /// so a refusal in the field is diagnosable without a debugger.
    fn record_outcome(&self, webview_label: &str, outcome: &PermissionOutcome) {
        let _ = (webview_label, outcome);
    }
}

pub struct CodevalancheUIDelegateIvars {
    /// The shell-assigned label of the webview this delegate serves.
    label: String,
    host: Arc<dyn PermissionHost>,
    /// wry's own `WKUIDelegate`, kept alive and used as the forwarding target
    /// for every selector this class does not declare.
    inner: Option<Retained<NSObject>>,
}

define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[ivars = CodevalancheUIDelegateIvars]
    pub struct CodevalancheUIDelegate;

    unsafe impl NSObjectProtocol for CodevalancheUIDelegate {}

    impl CodevalancheUIDelegate {
        /// WebKit probes optional delegate methods with `respondsToSelector:`
        /// before sending them. `NSObject`'s implementation knows nothing about
        /// `forwardingTargetForSelector:`, so without this override every
        /// selector wry implements would look absent and WebKit would fall back
        /// to its own defaults.
        #[unsafe(method(respondsToSelector:))]
        fn responds_to_selector(&self, selector: Sel) -> Bool {
            let handled_here: bool = unsafe { msg_send![super(self), respondsToSelector: selector] };
            Bool::new(
                handled_here
                    || self
                        .ivars()
                        .inner
                        .as_ref()
                        .is_some_and(|inner| inner.respondsToSelector(selector)),
            )
        }

        /// Everything this class does not declare goes to wry's delegate
        /// unchanged: popups, the file-upload panel, JavaScript dialogs.
        #[unsafe(method_id(forwardingTargetForSelector:))]
        fn forwarding_target_for_selector(&self, selector: Sel) -> Option<Retained<AnyObject>> {
            // Written as one expression: `define_class!` rewrites the return
            // type of a `method_id` body, so `?` and early `return` do not
            // apply here.
            self.ivars()
                .inner
                .as_ref()
                .filter(|inner| inner.respondsToSelector(selector))
                // SAFETY: every Objective-C object is an AnyObject; the cast
                // only widens the static type and keeps the retain count.
                .map(|inner| unsafe { Retained::cast_unchecked::<AnyObject>(inner.clone()) })
        }
    }

    unsafe impl WKUIDelegate for CodevalancheUIDelegate {
        /// The one decision this delegate takes away from wry.
        ///
        /// Apple:
        /// <https://developer.apple.com/documentation/webkit/wkuidelegate/webview(_:requestmediacapturepermissionfor:initiatedbyframe:type:decisionhandler:)>
        #[unsafe(method(webView:requestMediaCapturePermissionForOrigin:initiatedByFrame:type:decisionHandler:))]
        fn request_media_capture_permission(
            &self,
            webview: &WKWebView,
            origin: &WKSecurityOrigin,
            frame: &WKFrameInfo,
            capture_type: WKMediaCaptureType,
            decision_handler: &Block<dyn Fn(WKPermissionDecision)>,
        ) {
            // The block is borrowed for the duration of the call only. Copy it
            // before anything can defer the answer.
            let handler: RcBlock<dyn Fn(WKPermissionDecision)> = decision_handler.copy();
            let ivars = self.ivars();

            // Map WebKit's enum BY NAME. No numeric value of Apple's is
            // assumed anywhere in the shipping path, and a case this build does
            // not know is denied rather than guessed.
            let neutral_capture = match capture_type {
                WKMediaCaptureType::Camera => Some(NeutralCaptureType::Camera),
                WKMediaCaptureType::Microphone => Some(NeutralCaptureType::Microphone),
                WKMediaCaptureType::CameraAndMicrophone => {
                    Some(NeutralCaptureType::CameraAndMicrophone)
                }
                _ => None,
            };
            let Some(neutral_capture) = neutral_capture else {
                handler.call((WKPermissionDecision::Deny,));
                return;
            };

            let origin_scheme = unsafe { origin.protocol() }.to_string();
            let origin_host = unsafe { origin.host() }.to_string();
            // WKSecurityOrigin reports 0 for "the scheme's default port"; a
            // value outside u16 is not a port this product decides on.
            let origin_port = u16::try_from(unsafe { origin.port() }).unwrap_or(u16::MAX);
            let is_main_frame = unsafe { frame.isMainFrame() };
            // The top-level document, read from the webview itself rather than
            // from the frame that is asking.
            let webview_url = unsafe { webview.URL() }
                .and_then(|url| url.absoluteString())
                .map(|url| url.to_string())
                .unwrap_or_default();

            let outcome = decide_wk_media_capture(
                ivars.host.policy(),
                &WkMediaCaptureRequest {
                    webview_label: &ivars.label,
                    origin_scheme: &origin_scheme,
                    origin_host: &origin_host,
                    origin_port,
                    is_main_frame,
                    capture_type: neutral_capture,
                    webview_url: &webview_url,
                    incognito: ivars.host.is_incognito(&ivars.label),
                    user_gesture: ivars.host.has_user_gesture(&ivars.label),
                },
                ivars.host.persisted(),
            );
            ivars.host.record_outcome(&ivars.label, &outcome);

            match outcome {
                PermissionOutcome::Grant(_) => handler.call((WKPermissionDecision::Grant,)),
                PermissionOutcome::Deny(_) => handler.call((WKPermissionDecision::Deny,)),
                PermissionOutcome::AskUser(subject) => {
                    // WKPermissionDecision::Prompt is NEVER returned: that hands
                    // the question to WebKit's own UI, which would grant on an
                    // origin this product never reviewed. Codevalanche raises
                    // its own prompt and answers the copied block afterwards.
                    let label = ivars.label.clone();
                    let host = ivars.host.clone();
                    let answer_handler = handler.clone();
                    host.prompt(
                        subject,
                        Box::new(move |choice| {
                            let _ = &label;
                            answer_handler.call((match choice {
                                PersistedChoice::Allow => WKPermissionDecision::Grant,
                                PersistedChoice::Block => WKPermissionDecision::Deny,
                            },));
                        }),
                    );
                }
            }
        }
    }
);

impl CodevalancheUIDelegate {
    fn new(
        mtm: MainThreadMarker,
        label: String,
        host: Arc<dyn PermissionHost>,
        inner: Option<Retained<NSObject>>,
    ) -> Retained<Self> {
        let delegate = mtm
            .alloc::<CodevalancheUIDelegate>()
            .set_ivars(CodevalancheUIDelegateIvars { label, host, inner });
        unsafe { msg_send![super(delegate), init] }
    }
}

thread_local! {
    /// `WKWebView.UIDelegate` is weak, so somebody has to own the delegate for
    /// the webview's lifetime. Main-thread-local because `Retained` is not
    /// `Send` and every WebKit interaction here is main-thread-only anyway.
    static INSTALLED_DELEGATES: RefCell<HashMap<String, Retained<CodevalancheUIDelegate>>> =
        RefCell::new(HashMap::new());
}

#[derive(Debug, PartialEq, Eq)]
pub enum InstallError {
    /// The call did not happen on the main thread.
    NotMainThread,
    /// The pointer Tauri handed over was null.
    NullWebview,
    /// The delegate was set but reading it back did not return this object.
    /// The webview must not be shown: its media answers would be wry's.
    VerificationFailed,
}

/// Install the reviewed delegate on one webview.
///
/// Call from `tauri::WebviewWindow::with_webview`, whose `PlatformWebview` on
/// macOS exposes the `WKWebView` as `*mut c_void`
/// (`tauri-runtime-wry-2.11.4/src/webview.rs:16-27`).
///
/// FAIL-CLOSED: the installation is read back and verified. A shell that gets
/// an `Err` must refuse to present the webview rather than continue with wry's
/// unconditional grant in place.
///
/// # Safety
///
/// `webview_ptr` must be a valid `WKWebView` for the duration of the call.
pub unsafe fn install_permission_ui_delegate(
    webview_ptr: *mut c_void,
    label: &str,
    host: Arc<dyn PermissionHost>,
) -> Result<(), InstallError> {
    let Some(mtm) = MainThreadMarker::new() else {
        return Err(InstallError::NotMainThread);
    };
    let Some(webview) = NonNull::new(webview_ptr.cast::<WKWebView>()) else {
        return Err(InstallError::NullWebview);
    };
    let webview: &WKWebView = unsafe { webview.as_ref() };

    // wry's delegate, kept as the forwarding target so popups and the upload
    // panel keep working exactly as Agent A's window code expects.
    // SAFETY: whatever wry installed is an Objective-C object; the cast only
    // changes the static type so it can be stored and probed generically.
    let inner: Option<Retained<NSObject>> = unsafe { webview.UIDelegate() }
        .map(|delegate| unsafe { Retained::cast_unchecked::<NSObject>(delegate) });

    let delegate = CodevalancheUIDelegate::new(mtm, label.to_string(), host, inner);
    unsafe {
        webview.setUIDelegate(Some(ProtocolObject::from_ref(&*delegate)));
    }

    // Read it back. `setUIDelegate:` cannot fail loudly, so the only way to
    // know the reviewed delegate is live is to ask for it.
    let installed = unsafe { webview.UIDelegate() };
    let installed_ptr = installed
        .as_ref()
        .map(|delegate| Retained::as_ptr(delegate).cast::<AnyObject>())
        .unwrap_or(std::ptr::null());
    if installed_ptr != Retained::as_ptr(&delegate).cast::<AnyObject>() {
        return Err(InstallError::VerificationFailed);
    }

    INSTALLED_DELEGATES.with(|registry| {
        registry.borrow_mut().insert(label.to_string(), delegate);
    });
    Ok(())
}

/// Release the delegate for a webview that is going away. Removing one child's
/// delegate must never disturb another's, which is why the registry is keyed by
/// label rather than being a single slot.
pub fn release_permission_ui_delegate(label: &str) -> bool {
    INSTALLED_DELEGATES.with(|registry| registry.borrow_mut().remove(label).is_some())
}

/// How many delegates this thread currently owns. For the shell's own
/// consistency checks and for the Mac-side evidence run.
pub fn installed_delegate_count() -> usize {
    INSTALLED_DELEGATES.with(|registry| registry.borrow().len())
}
