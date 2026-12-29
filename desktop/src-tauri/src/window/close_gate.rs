//! Lot E — E5 (Q87): Codevalanche asks before a close stops running tasks.
//!
//! WHAT WAS MEASURED (installed 0.2.7811, 25 Sep 2026, RAPORT-ZI-20260925 Q87):
//! File ▸ Exit with an agent running closed Codevalanche at once, and the run
//! came back "interrupted"; "Restart to update" asks first ("1 task is still
//! running…"), quitting did not. Every way to close the Studio window — File ▸
//! Exit and the ✕ (both `window_close` → `studio.close()`), Alt+F4 and the
//! taskbar's Close window (`WM_CLOSE`) — arrives at ONE event,
//! `CloseRequested` for `main-studio` (`src/lib.rs`, `on_window_event`), and
//! nothing asked there.
//!
//! THE GATE. While the Studio page says it listens, a close request is held
//! (`prevent_close`) and the page is told ([`CLOSE_REQUESTED_EVENT`]). The page
//! answers at once that it is asking, reads the Running truth the update gate
//! reads, and answers `quit` (nothing running, or the person chose Quit) or
//! `stay` (Cancel). `showing` brings the window forward just before the
//! question appears, so it is never asked in a minimized window.
//!
//! Close hides the live window before the census. `showing` and `stay` restore
//! it; `accepted` hides it again immediately after consent while the renderer
//! finishes preferences/update arm. Only the later `quit` releases teardown.
//! The hidden HWND and event loop survive until the shutdown worker's durable
//! barrier completes; this module never replaces an ACK with a hide operation.
//!
//! IT NEVER HOLDS THE APP:
//! - a page that does not say it is asking within [`ACK_DEADLINE`] (crashed,
//!   hung, reloading) → the close goes through, as it did before this gate;
//! - every close request needs its own answer, so a page that froze after
//!   answering one cannot hold the next;
//! - the page going away with a close pending (a new document, or its gate
//!   unmounted) → the close goes through;
//! - a poisoned lock → the close goes through.
//!
//! Log-off, shutdown and the update restart never reach `CloseRequested`: tao
//! answers `WM_ENDSESSION` by ending its loop, and `app.exit` raises
//! `RunEvent::ExitRequested`. So they are never held.
//!
//! A SHELL OPERATION, NOT A DesktopHost CONTRACT METHOD — the category of the
//! window controls. `window_close_gate` is published on the bridge's
//! `windowControls` key, enumerated in `build.rs` and
//! `permissions/desktop-host.toml`, and guarded by `authorize_studio_caller`.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use crate::commands::shell_reply::{Ack, CloseGate, Flag, Refused};
use serde_json::{json, Value};
use tauri::{Manager, Runtime, State, WebviewWindow};

use crate::commands::ShellState;
use crate::host_bridge::authorize_studio_caller;

/// The one command this module registers.
pub const CLOSE_GATE_COMMANDS: &[&str] = &["window_close_gate"];

/// The DOM event the shell dispatches in the Studio page when it holds a close.
pub const CLOSE_REQUESTED_EVENT: &str = "codevalanche-desktop-close-requested";

/// How long a held close waits for the page to say it is asking. The page
/// says so before it reads anything, so this bounds a page that cannot answer
/// at all — never the Running read or the person.
pub const ACK_DEADLINE: Duration = Duration::from_secs(3);

/// A word the Studio page sends through `windowControls.closeGate`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseGateSignal {
    /// The page's gate is mounted: hold closes and ask it.
    Listening,
    /// The page's gate is gone: closes go through.
    NotListening,
    /// The close was received and the question is being prepared.
    Asking,
    /// The question is about to appear: bring the window forward.
    Showing,
    /// The close is accepted; hide while the renderer finishes save/update arm.
    Accepted,
    /// Accepted close: renderer preferences/update arm finished their gates.
    Quit,
    /// The person chose Cancel.
    Stay,
    /// File Exit: close for real, through the ordinary question, never to the tray.
    Exit,
}

impl CloseGateSignal {
    /// Exactly the declared words; anything else is refused.
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "listening" => Some(Self::Listening),
            "not-listening" => Some(Self::NotListening),
            "asking" => Some(Self::Asking),
            "showing" => Some(Self::Showing),
            "accepted" => Some(Self::Accepted),
            "quit" => Some(Self::Quit),
            "stay" => Some(Self::Stay),
            "exit" => Some(Self::Exit),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Listening => "listening",
            Self::NotListening => "not-listening",
            Self::Asking => "asking",
            Self::Showing => "showing",
            Self::Accepted => "accepted",
            Self::Quit => "quit",
            Self::Stay => "stay",
            Self::Exit => "exit",
        }
    }
}

/// What `CloseRequested` does with one close.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseDecision {
    /// Close, exactly as before this gate existed.
    Proceed,
    /// Hold it and ask the Studio; `request` names this close.
    AskStudio { request: u64 },
}

/// What the shell does after the page said something.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GateAction {
    Nothing,
    /// Restore, show and focus the Studio window.
    BringToFront,
    /// Keep the renderer alive but remove the accepted window from the screen.
    HideWhileSaving,
    /// Issue the accepted close; its handler starts the durable cleanup worker.
    CloseNow,
}

/// One answer: what to do, and — when a held close ended here — how long it
/// was held (for `main.log`, where the close delay is measured).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GateStep {
    pub action: GateAction,
    pub held_for: Option<Duration>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Pending {
    Nothing,
    /// Held; the page has not said it is asking yet.
    AwaitingAck(u64),
    /// Held; the page is asking (or its question is open).
    Asking(u64),
}

#[derive(Debug)]
struct GateState {
    listening: bool,
    pending: Pending,
    held_since: Option<Instant>,
    requests: u64,
    /// The close this gate issued itself (after `quit`, or when the page did
    /// not answer): it goes through without asking again.
    pass_next_close: bool,
    explicit_exit: bool,
}

impl Default for GateState {
    fn default() -> Self {
        Self {
            listening: false,
            pending: Pending::Nothing,
            held_since: None,
            requests: 0,
            pass_next_close: false,
            explicit_exit: false,
        }
    }
}

impl GateState {
    /// The held close ends; the next close (the one about to be issued) goes through.
    fn release(&mut self) -> Duration {
        let held = self.forget();
        self.pass_next_close = true;
        held
    }

    /// The held close ends; nothing is issued.
    fn forget(&mut self) -> Duration {
        self.pending = Pending::Nothing;
        self.held_since
            .take()
            .map(|since| since.elapsed())
            .unwrap_or_default()
    }

    fn holding(&self) -> bool {
        self.pending != Pending::Nothing
    }
}

/// The state the shell keeps between a held close and the page's answer.
/// Managed by `src/lib.rs`; the page reaches it only through
/// [`window_close_gate`].
#[derive(Debug, Default)]
pub struct StudioCloseGate {
    state: Mutex<GateState>,
}

impl StudioCloseGate {
    pub(crate) fn mark_exit(&self, requested: bool) {
        if let Ok(mut state) = self.state.lock() {
            state.explicit_exit = requested;
        }
    }

    /// The question, its answer and the close it releases always stay together.
    pub(crate) fn close_to_tray(&self, active: usize, available: bool, exiting: bool) -> bool {
        let Ok(mut state) = self.state.lock() else { return false };
        !std::mem::take(&mut state.explicit_exit)
            && !state.pass_next_close && !state.holding()
            && !exiting && available && active > 0
    }

    /// Diagnostic provenance before on_close_requested consumes the one-shot
    /// release. Distinguishes the original click's event from the later quit
    /// continuation so its short handler time cannot hide the gate's wait.
    pub fn gate_issued_close(&self) -> Option<bool> {
        self.state.lock().ok().map(|state| state.pass_next_close)
    }

    /// `CloseRequested` for the Studio window.
    pub fn on_close_requested(&self) -> CloseDecision {
        let Ok(mut state) = self.state.lock() else {
            return CloseDecision::Proceed;
        };
        if std::mem::take(&mut state.pass_next_close) {
            state.forget();
            return CloseDecision::Proceed;
        }
        if !state.listening {
            return CloseDecision::Proceed;
        }
        state.requests += 1;
        let request = state.requests;
        if !state.holding() {
            state.held_since = Some(Instant::now());
        }
        state.pending = Pending::AwaitingAck(request);
        CloseDecision::AskStudio { request }
    }

    /// A word from the page.
    pub fn on_signal(&self, signal: CloseGateSignal) -> GateStep {
        let nothing = GateStep {
            action: GateAction::Nothing,
            held_for: None,
        };
        let Ok(mut state) = self.state.lock() else {
            return nothing;
        };
        match signal {
            CloseGateSignal::Listening => {
                state.listening = true;
                nothing
            }
            CloseGateSignal::NotListening => {
                state.listening = false;
                if state.holding() {
                    GateStep {
                        action: GateAction::CloseNow,
                        held_for: Some(state.release()),
                    }
                } else {
                    nothing
                }
            }
            CloseGateSignal::Asking => {
                if let Pending::AwaitingAck(request) | Pending::Asking(request) = state.pending {
                    state.pending = Pending::Asking(request);
                }
                nothing
            }
            CloseGateSignal::Showing => GateStep {
                action: if state.holding() {
                    GateAction::BringToFront
                } else {
                    GateAction::Nothing
                },
                held_for: None,
            },
            CloseGateSignal::Accepted => GateStep {
                action: if state.holding() {
                    GateAction::HideWhileSaving
                } else {
                    GateAction::Nothing
                },
                held_for: None,
            },
            CloseGateSignal::Quit => {
                if state.holding() {
                    GateStep {
                        action: GateAction::CloseNow,
                        held_for: Some(state.release()),
                    }
                } else {
                    nothing
                }
            }
            // The close it asks for arrives as its own CloseRequested.
            CloseGateSignal::Exit => nothing,
            CloseGateSignal::Stay => {
                if state.holding() {
                    GateStep {
                        // Close hides the window before the census/save waits.
                        // Cancel must restore it even when the page declines
                        // without first displaying the confirmation dialog.
                        action: GateAction::BringToFront,
                        held_for: Some(state.forget()),
                    }
                } else {
                    nothing
                }
            }
        }
    }

    /// [`ACK_DEADLINE`] after close `request` was held. `Some`: the page never
    /// said it was asking about it — close now (as today).
    pub fn on_ack_deadline(&self, request: u64) -> Option<Duration> {
        let Ok(mut state) = self.state.lock() else {
            return Some(Duration::ZERO);
        };
        (state.pending == Pending::AwaitingAck(request)).then(|| state.release())
    }

    /// The Studio window started loading another document: its gate is gone
    /// until the new page says it listens. `Some`: a close was held for the
    /// page that is going away — close now.
    pub fn on_document_replaced(&self) -> Option<Duration> {
        let Ok(mut state) = self.state.lock() else {
            return None;
        };
        state.listening = false;
        state.holding().then(|| state.release())
    }

    /// Close `request` could not be put to the page; it goes through by itself.
    fn forget(&self, request: u64) {
        if let Ok(mut state) = self.state.lock() {
            if matches!(state.pending, Pending::AwaitingAck(held) | Pending::Asking(held) if held == request) {
                state.forget();
            }
        }
    }
}

pub(crate) fn close_requested_script() -> String {
    format!("window.dispatchEvent(new Event('{CLOSE_REQUESTED_EVENT}'))")
}

/// File Exit and tray Quit still go through the ordinary close question.
pub(crate) fn request_exit<R: Runtime>(studio: &WebviewWindow<R>) -> tauri::Result<()> {
    let gate = studio.state::<StudioCloseGate>();
    gate.mark_exit(true);
    studio.close().inspect_err(|_| gate.mark_exit(false))
}

fn millis(duration: Duration) -> u64 {
    u64::try_from(duration.as_millis()).unwrap_or(u64::MAX)
}

/// The `CloseRequested` half, called by `src/lib.rs` before any teardown.
/// `true`: the Studio is staying in the tray or was asked to confirm the close.
pub fn hold_for_the_studio<R: Runtime>(window: &tauri::Window<R>) -> bool {
    crate::desktop_integration::background::hold(window) || hold_within(window, ACK_DEADLINE)
}

fn hold_within<R: Runtime>(window: &tauri::Window<R>, deadline: Duration) -> bool {
    let app = window.app_handle().clone();
    let Some(gate) = app.try_state::<StudioCloseGate>() else {
        return false;
    };
    let CloseDecision::AskStudio { request } = gate.on_close_requested() else {
        return false;
    };
    let asked = match app.get_webview_window(crate::MAIN_STUDIO_LABEL) {
        Some(studio) => studio
            .eval(close_requested_script())
            .map_err(|error| error.to_string()),
        None => Err("studio_window_not_found".to_owned()),
    };
    if let Err(reason) = asked {
        // Nobody can be asked: this close goes through now, as it did before.
        gate.forget(request);
        crate::logging::warn(
            "close question could not be asked; closing",
            Some(json!({ "request": request, "reason": reason })),
        );
        return false;
    }
    crate::logging::info("close question asked", Some(json!({ "request": request })));
    let gate_app = app.clone();
    spawn_ack_deadline(
        deadline,
        request,
        move |request| {
            gate_app
                .try_state::<StudioCloseGate>()
                .and_then(|gate| gate.on_ack_deadline(request))
        },
        move |held| {
            crate::logging::warn(
                "close question not answered; closing",
                Some(json!({ "request": request, "heldMs": millis(held) })),
            );
            if let Some(studio) = app.get_webview_window(crate::MAIN_STUDIO_LABEL) {
                let _ = studio.close();
            }
        },
    );
    true
}

/// The cap on a held close: after `deadline`, `release(request)` says whether
/// the page never answered it, and if so `close` runs. A thread per held
/// close — closes are rare, and nothing else waits on it.
fn spawn_ack_deadline<Release, Close>(deadline: Duration, request: u64, release: Release, close: Close)
where
    Release: FnOnce(u64) -> Option<Duration> + Send + 'static,
    Close: FnOnce(Duration) + Send + 'static,
{
    std::thread::spawn(move || {
        std::thread::sleep(deadline);
        if let Some(held) = release(request) {
            close(held);
        }
    });
}

/// The Studio window started loading a new document (`on_page_load`,
/// `Started`). A close held for the page that is going away goes through.
pub fn on_studio_document_replaced<R: Runtime>(window: &WebviewWindow<R>) {
    let Some(gate) = window.try_state::<StudioCloseGate>() else {
        return;
    };
    if let Some(held) = gate.on_document_replaced() {
        crate::logging::info(
            "close question left with its page; closing",
            Some(json!({ "heldMs": millis(held) })),
        );
        // Deferred by the runtime (a close always goes through the event loop).
        let _ = window.close();
    }
}

/// The page's answer. Sync on purpose, like the window controls: every
/// action is a call on the Studio window.
#[tauri::command]
pub fn window_close_gate(
    window: WebviewWindow,
    state: State<'_, ShellState>,
    gate: State<'_, StudioCloseGate>,
    signal: String,
) -> Value {
    let received = Instant::now();
    if let Err(error) = authorize_studio_caller(&window, &state) {
        return CloseGate::send(Refused::new(error));
    }
    let Some(signal) = CloseGateSignal::parse(&signal) else {
        return CloseGate::send(Refused::new("close_gate_signal_unknown"));
    };
    if signal == CloseGateSignal::Exit && request_exit(&window).is_err() {
        return CloseGate::send(Refused::new("window_close_failed"));
    }
    let step = gate.on_signal(signal);
    if let Some(held) = step.held_for {
        crate::logging::info(
            "close question answered",
            Some(json!({ "answer": signal.as_str(), "heldMs": millis(held) })),
        );
    }
    let studio = window
        .app_handle()
        .get_webview_window(crate::MAIN_STUDIO_LABEL);
    if signal == CloseGateSignal::Accepted
        && (step.action != GateAction::HideWhileSaving || studio.is_none())
    {
        // A generic command ACK without a live pending window is not proof
        // that this accepted close actually disappeared.
        return CloseGate::send(Refused::new("close_gate_request_not_pending"));
    }
    match (step.action, studio) {
        (GateAction::BringToFront, Some(studio)) => {
            let _ = studio.unminimize();
            let _ = studio.show();
            let _ = studio.set_focus();
        }
        (GateAction::HideWhileSaving, Some(studio)) => {
            if crate::window::hide_now::hide_and_confirm(&studio.as_ref().window()).is_err() {
                crate::logging::warn("accepted close could not hide window", None);
                let _ = studio.show();
                return CloseGate::send(Refused::new("window_close_hide_failed"));
            }
            crate::logging::info("accepted close window hidden", Some(json!({
                "signalToHideUs": received.elapsed().as_micros() as u64,
            })));
        }
        (GateAction::CloseNow, Some(studio)) => {
            let _ = studio.close();
        }
        _ => {}
    }
    CloseGate::send(Ack { ok: Flag })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn listening() -> StudioCloseGate {
        let gate = StudioCloseGate::default();
        gate.on_signal(CloseGateSignal::Listening);
        gate
    }

    fn asked(decision: CloseDecision) -> u64 {
        match decision {
            CloseDecision::AskStudio { request } => request,
            CloseDecision::Proceed => panic!("the close was not held"),
        }
    }

    #[test]
    fn nothing_is_held_while_the_studio_is_not_listening() {
        let gate = StudioCloseGate::default();
        assert_eq!(gate.on_close_requested(), CloseDecision::Proceed);
        assert_eq!(gate.on_close_requested(), CloseDecision::Proceed);
        let listening = listening();
        listening.on_signal(CloseGateSignal::NotListening);
        assert_eq!(listening.on_close_requested(), CloseDecision::Proceed);
    }

    #[test]
    fn a_listening_studio_is_asked_and_quit_lets_exactly_one_close_through() {
        let gate = listening();
        let request = asked(gate.on_close_requested());
        assert_eq!(gate.on_signal(CloseGateSignal::Asking).action, GateAction::Nothing);
        let quit = gate.on_signal(CloseGateSignal::Quit);
        assert_eq!(quit.action, GateAction::CloseNow);
        assert!(quit.held_for.is_some(), "the held time is logged");
        // The close the gate issued goes through ...
        assert_eq!(gate.on_close_requested(), CloseDecision::Proceed);
        // ... and only that one: the page still listens, so the next is asked.
        assert!(asked(gate.on_close_requested()) > request);
        // A late deadline for the answered close does nothing.
        assert_eq!(gate.on_ack_deadline(request), None);
    }

    #[test]
    fn cancel_keeps_the_window_and_the_next_close_asks_again() {
        let gate = listening();
        asked(gate.on_close_requested());
        gate.on_signal(CloseGateSignal::Asking);
        let stay = gate.on_signal(CloseGateSignal::Stay);
        assert_eq!(stay.action, GateAction::BringToFront);
        assert!(stay.held_for.is_some());
        asked(gate.on_close_requested());
        // Quit or Stay with nothing held changes nothing.
        let gate = listening();
        assert_eq!(gate.on_signal(CloseGateSignal::Quit).action, GateAction::Nothing);
        assert_eq!(gate.on_signal(CloseGateSignal::Stay).held_for, None);
        asked(gate.on_close_requested());
    }

    #[test]
    fn no_ack_within_the_window_closes_as_today() {
        let gate = listening();
        let request = asked(gate.on_close_requested());
        assert!(gate.on_ack_deadline(request).is_some(), "an unanswered close is released");
        assert_eq!(gate.on_close_requested(), CloseDecision::Proceed, "and goes through");
        // An answered one is not: the page is asking, the person decides.
        let request = asked(gate.on_close_requested());
        gate.on_signal(CloseGateSignal::Asking);
        assert_eq!(gate.on_ack_deadline(request), None);
        assert!(ACK_DEADLINE <= Duration::from_secs(3));
    }

    #[test]
    fn every_close_request_needs_its_own_ack_so_a_frozen_page_cannot_hold_the_app() {
        let gate = listening();
        let first = asked(gate.on_close_requested());
        gate.on_signal(CloseGateSignal::Asking);
        // The page froze with its question open; the person closes again.
        let second = asked(gate.on_close_requested());
        assert_ne!(first, second);
        assert_eq!(gate.on_ack_deadline(first), None, "the first deadline is stale");
        assert!(gate.on_ack_deadline(second).is_some(), "the second close is not answered: it goes through");
        assert_eq!(gate.on_close_requested(), CloseDecision::Proceed);
        // A live page re-acks the second close and keeps its question.
        let gate = listening();
        asked(gate.on_close_requested());
        gate.on_signal(CloseGateSignal::Asking);
        let second = asked(gate.on_close_requested());
        gate.on_signal(CloseGateSignal::Asking);
        assert_eq!(gate.on_ack_deadline(second), None);
    }

    #[test]
    fn showing_brings_the_window_forward_only_while_a_close_is_pending() {
        let gate = listening();
        assert_eq!(gate.on_signal(CloseGateSignal::Showing).action, GateAction::Nothing);
        asked(gate.on_close_requested());
        gate.on_signal(CloseGateSignal::Asking);
        assert_eq!(gate.on_signal(CloseGateSignal::Showing).action, GateAction::BringToFront);
        gate.on_signal(CloseGateSignal::Stay);
        assert_eq!(gate.on_signal(CloseGateSignal::Showing).action, GateAction::Nothing);
    }

    /// The integrator's case (DECISIONS-INTEGRATOR, Q87): a close while the
    /// Studio page has crashed or is reloading closes within the cap, never
    /// "not at all".
    #[test]
    fn a_crashed_or_reloading_studio_never_holds_a_close_past_the_cap() {
        // Reloading: the document is replaced before the new page listens.
        let gate = listening();
        assert_eq!(gate.on_document_replaced(), None);
        assert_eq!(gate.on_close_requested(), CloseDecision::Proceed, "a reloading page is not asked");

        // A reload while a question was open: the held close goes through.
        let gate = listening();
        asked(gate.on_close_requested());
        gate.on_signal(CloseGateSignal::Asking);
        assert!(gate.on_document_replaced().is_some());
        assert_eq!(gate.on_close_requested(), CloseDecision::Proceed);

        // Crashed or hung: it said it listens and then says nothing at all.
        let gate = listening();
        let request = asked(gate.on_close_requested());
        assert!(gate.on_ack_deadline(request).is_some(), "released at the deadline, whatever the page does");
        assert_eq!(gate.on_close_requested(), CloseDecision::Proceed);

        // Crashed after it opened its question: the next close needs a new
        // answer, and without one it goes through at that close's deadline.
        let gate = listening();
        asked(gate.on_close_requested());
        gate.on_signal(CloseGateSignal::Asking);
        let next = asked(gate.on_close_requested());
        assert!(gate.on_ack_deadline(next).is_some());
        assert_eq!(gate.on_close_requested(), CloseDecision::Proceed);

        // The page's gate went away with a close held: it goes through now.
        let gate = listening();
        asked(gate.on_close_requested());
        let gone = gate.on_signal(CloseGateSignal::NotListening);
        assert_eq!(gone.action, GateAction::CloseNow);
        assert_eq!(gate.on_close_requested(), CloseDecision::Proceed);
    }

    #[test]
    fn a_poisoned_gate_lets_every_close_through() {
        let gate = std::sync::Arc::new(listening());
        let poisoner = gate.clone();
        let _ = std::thread::spawn(move || {
            let _guard = poisoner.state.lock().unwrap();
            panic!("poison the gate");
        })
        .join();
        assert!(gate.state.is_poisoned());
        assert_eq!(gate.on_close_requested(), CloseDecision::Proceed);
        assert_eq!(gate.on_ack_deadline(1), Some(Duration::ZERO));
        assert_eq!(gate.on_signal(CloseGateSignal::Showing).action, GateAction::Nothing);
    }

    #[test]
    fn only_the_declared_signals_are_accepted() {
        for signal in [
            CloseGateSignal::Listening,
            CloseGateSignal::NotListening,
            CloseGateSignal::Asking,
            CloseGateSignal::Showing,
            CloseGateSignal::Accepted,
            CloseGateSignal::Quit,
            CloseGateSignal::Exit,
            CloseGateSignal::Stay,
        ] {
            assert_eq!(CloseGateSignal::parse(signal.as_str()), Some(signal));
        }
        for word in ["", "Quit", "quit ", "close", "Exit", "not_listening", "listening\0"] {
            assert_eq!(CloseGateSignal::parse(word), None, "{word:?}");
        }
        assert_eq!(CLOSE_GATE_COMMANDS, &["window_close_gate"]);
        assert!(close_requested_script().contains(&format!("'{CLOSE_REQUESTED_EVENT}'")));
    }

    /// The timer `hold_for_the_studio` arms, driven for real (a short
    /// deadline instead of 3 s). A MockRuntime app is deliberately not built
    /// here: it pulls in ComCtl32 v6 imports the lib's unit-test binary has no
    /// manifest for (see `build.rs`), and the binary would not start at all.
    #[test]
    fn the_armed_deadline_releases_an_unanswered_close_and_only_that_one() {
        use std::sync::{mpsc, Arc};

        // A page that never answers: the close goes through at the deadline.
        let gate = Arc::new(listening());
        let request = asked(gate.on_close_requested());
        let (closed, closes) = mpsc::channel();
        let armed = Instant::now();
        let releaser = gate.clone();
        spawn_ack_deadline(
            Duration::from_millis(30),
            request,
            move |request| releaser.on_ack_deadline(request),
            move |held| closed.send(held).unwrap(),
        );
        let held = closes
            .recv_timeout(Duration::from_secs(5))
            .expect("the cap closed the window");
        assert!(armed.elapsed() >= Duration::from_millis(30));
        assert!(held >= Duration::from_millis(30), "held for the whole cap: {held:?}");
        assert_eq!(gate.on_close_requested(), CloseDecision::Proceed, "and that close goes through");

        // A page that answered in time keeps its question: nothing is closed.
        let gate = Arc::new(listening());
        let request = asked(gate.on_close_requested());
        gate.on_signal(CloseGateSignal::Asking);
        let (closed, closes) = mpsc::channel::<Duration>();
        let releaser = gate.clone();
        spawn_ack_deadline(
            Duration::from_millis(10),
            request,
            move |request| releaser.on_ack_deadline(request),
            move |held| closed.send(held).unwrap(),
        );
        assert!(closes.recv_timeout(Duration::from_millis(300)).is_err(), "an answered close is not released");
        assert!(gate.state.lock().unwrap().holding());
    }
}
