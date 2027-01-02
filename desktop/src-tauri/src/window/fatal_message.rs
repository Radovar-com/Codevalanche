//! What a failed start says when it has no window of its own to say it in: a message of the
//! operating system, in the reader's language. The words are the fatal document's.
use super::fatal_page::{startup_failed_title, system_language};
use crate::desktop_integration::languages::Language;
use std::{
    sync::{
        mpsc::{channel, Receiver, RecvTimeoutError},
        Mutex,
    },
    time::{Duration, Instant},
};

/// A message nobody answers does not keep the app.
pub(crate) const ANSWERED_WITHIN: Duration = Duration::from_secs(60);
/// How soon a launch beside the message takes its place.
const LOOKED_AT_EVERY: Duration = Duration::from_millis(200);

/// The title and the text of the message.
fn words(language: Language, code: &str) -> (String, String) {
    let said = language.fatal();
    (startup_failed_title(language, code), format!("{}\n\n{}", said.heading, said.next))
}

/// The message on screen, on its own thread: the children are stopped meanwhile.
#[derive(Default)]
pub(crate) struct FatalMessage(Mutex<Option<Receiver<()>>>);

impl FatalMessage {
    pub(crate) fn show(&self, code: &str) {
        let (title, text) = words(system_language(), code);
        self.show_with(move || native(&title, &text));
    }

    fn show_with(&self, message: impl FnOnce() + Send + 'static) {
        let (answered, answer) = channel();
        let shown = std::thread::Builder::new().name("codevalanche-fatal-message".into()).spawn(move || {
            message();
            let _ = answered.send(());
        });
        if shown.is_ok() {
            *self.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = Some(answer);
        }
    }

    /// Until the person has answered or `opened_again`, at most `limit`. At once when nothing
    /// was shown.
    pub(crate) fn wait(&self, limit: Duration, opened_again: impl Fn() -> bool) {
        let shown = self.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner).take();
        let (Some(answer), until) = (shown, Instant::now() + limit) else { return };
        while !opened_again() && Instant::now() < until {
            if answer.recv_timeout(LOOKED_AT_EVERY.min(limit)) != Err(RecvTimeoutError::Timeout) {
                return;
            }
        }
    }
}

#[cfg(windows)]
fn native(title: &str, text: &str) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK, MB_SETFOREGROUND, MB_TOPMOST};
    let wide = |words: &str| words.encode_utf16().chain([0]).collect::<Vec<u16>>();
    let (title, text) = (wide(title), wide(text));
    // SAFETY: both strings end in a zero and outlive the call; a message without an owner.
    unsafe { MessageBoxW(std::ptr::null_mut(), text.as_ptr(), title.as_ptr(), MB_OK | MB_ICONERROR | MB_SETFOREGROUND | MB_TOPMOST) };
}

/// Elsewhere the log says it, as before.
#[cfg(not(windows))]
fn native(_title: &str, _text: &str) {}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::desktop_integration::languages::language;

    #[test]
    fn a_start_without_a_window_says_so_in_plain_words() {
        for tag in ["en", "ro", "de", "ar", "ja"] {
            let (title, text) = words(language(tag), "studio_window_failed");
            assert!(title.contains("studio_window_failed"), "{tag}: {title}");
            assert!(text.contains("Codevalanche") && !text.contains(['<', '&']), "{tag}: {text}");
        }
        assert!(words(Language::English, "x").1.starts_with("Codevalanche could not finish starting\n\nStarting Codevalanche again"));
    }

    #[test]
    fn the_app_stays_until_the_message_is_answered_and_never_longer_than_its_limit() {
        let long = Duration::from_secs(30);
        let began = Instant::now();
        FatalMessage::default().wait(long, || false);
        let answered = FatalMessage::default();
        answered.show_with(|| {});
        answered.wait(long, || false);
        assert!(began.elapsed() < long, "nothing shown, or answered: nothing to wait for");

        let (release, held) = channel::<()>();
        let ignored = FatalMessage::default();
        ignored.show_with(move || {
            let _ = held.recv();
        });
        ignored.wait(Duration::from_millis(50), || false);
        assert!(release.send(()).is_ok(), "the message was still up when the wait ended");

        let (release, held) = channel::<()>();
        let beside = FatalMessage::default();
        beside.show_with(move || {
            let _ = held.recv();
        });
        let began = Instant::now();
        beside.wait(long, || true);
        assert!(began.elapsed() < long && release.send(()).is_ok(), "opened again: the message gives way");
    }
}
