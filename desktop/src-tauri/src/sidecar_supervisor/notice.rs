use super::*;

/// The once-only edge between "the supervisor gave up" and "the shell ends the
/// application", in either order.
///
/// The supervisor reaches its terminal state on a monitor thread that starts at
/// boot; the handler is wired later, when there is a window to show a message
/// in. Either can happen first, and the notice makes both orders deliver exactly
/// one teardown.
#[derive(Default)]
pub(super) struct TerminalNotice {
    pub(super) handler: Mutex<Option<SidecarTerminalHandler>>,
    /// The terminal state was reached, whether or not anyone was listening.
    pub(super) reached: AtomicBool,
    /// A handler has been CALLED. The swap on this is what makes it once-only.
    pub(super) fired: AtomicBool,
    pub(super) terminal: Mutex<Option<SidecarStatusSnapshot>>,
}

impl TerminalNotice {
    /// Record the terminal state and deliver it if a handler is already wired.
    pub(super) fn reach(&self, snapshot: SidecarStatusSnapshot) {
        {
            let mut guard = self
                .terminal
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            *guard = Some(snapshot);
        }
        self.reached.store(true, Ordering::Release);
        self.deliver(snapshot);
    }

    /// Wire the handler, firing immediately for a supervisor that is ALREADY
    /// terminal. Without this a crash during boot — before the window that
    /// shows the message exists — would leave exactly the zombie F-11 found.
    pub(super) fn arm(&self, handler: SidecarTerminalHandler) {
        {
            let mut guard = self
                .handler
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            *guard = Some(handler);
        }
        if !self.reached.load(Ordering::Acquire) {
            return;
        }
        let snapshot = *self
            .terminal
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(snapshot) = snapshot {
            self.deliver(snapshot);
        }
    }

    /// Give the supervisor another life, for a recovery the USER asked for.
    ///
    /// The once-only guarantee above is about one ending, and it is not
    /// weakened here: nothing re-arms on its own. But a user who explicitly
    /// asks for another sidecar has bought the right to a second honest ending
    /// — if the replacement dies in a loop too, the application must be able to
    /// say so rather than becoming the silent zombie F-11 measured.
    pub(super) fn rearm(&self) {
        *self
            .terminal
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = None;
        self.reached.store(false, Ordering::Release);
        self.fired.store(false, Ordering::Release);
    }

    pub(super) fn deliver(&self, snapshot: SidecarStatusSnapshot) {
        // CLONED OUT FROM UNDER THE LOCK, like every other subscriber call here:
        // the handler tears the application down and must never run while this
        // supervisor holds a mutex something in that teardown might want.
        let handler = self
            .handler
            .lock()
            .ok()
            .and_then(|guard| guard.as_ref().cloned());
        let Some(handler) = handler else {
            return;
        };
        if self.fired.swap(true, Ordering::AcqRel) {
            return;
        }
        // ON ITS OWN THREAD, AND THIS IS NOT OPTIONAL.
        //
        // The shell's handler is a fatal teardown that drops the runtime,
        // which drops this supervisor, whose `shutdown` JOINS the monitor
        // thread. One of the two callers of `deliver` IS the monitor thread,
        // so a direct call would have the monitor join itself -- a deadlock
        // or a panic depending on the platform. The other caller is the
        // thread wiring the handler up, which must not be parked for the
        // length of a fatal message hold either.
        let _ = thread::Builder::new()
            .name("codevalanche-sidecar-terminal".to_owned())
            .spawn(move || handler(snapshot));
    }
}
