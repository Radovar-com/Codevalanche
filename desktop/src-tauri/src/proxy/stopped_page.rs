//! The service-stopped page in the reader's language, naming only what is on
//! the reader's screen.
//!
//! N2 release readiness S1 (13 Oct 2026). The page a person is left on once
//! the background service has stopped for good had two faults:
//!
//! * it was English whatever language the person reads, and
//! * on Windows and Linux it told the reader to use `Help ▸ Restart Sidecar`,
//!   a row of the workspace's own titlebar, which the navigation that puts
//!   this page on screen has just replaced. Only the macOS menu bar outlives
//!   the page.
//!
//! The document on disk stays the English page, whole and readable, because
//! that is what the shell's document scans read (`tests/electron_parity.rs`,
//! `window::tests`). A window is answered with that document with its
//! sentences swapped for the reader's, which is the same one-sentence swap the
//! restarting answer has always been, and with the menu sentence dropped where
//! there is no menu on screen. The policy, the one control and the structure
//! do not change.
//!
//! WHICH LANGUAGE. The window engine's `Accept-PageLanguage`, read by
//! [`PageLanguage`], which also holds the words.
//!
//! The menu row keeps its English label in every language, because that is the
//! label the native menu shows.

use http::{HeaderMap, Method};

pub(crate) use crate::desktop_integration::languages::Language as PageLanguage;

/// Whether this request is a WINDOW asking for a page.
///
/// Only a top-level document navigation gets the human-readable page. Every
/// other request — `fetch`, a script, an image, a poll — keeps the typed
/// plain-text code it has always had, because that is what a renderer parses
/// and what the transport tests pin. A browser engine puts `text/html` FIRST in
/// `Accept` for a navigation and nowhere near first for a subresource (`*/*`
/// for script and fetch, `image/...` for images, `text/css` for stylesheets),
/// so the first media type is the whole test. The method is checked as well, so
/// a POST that happens to accept HTML is not answered with a page either.
pub(super) fn is_document_navigation(method: &Method, headers: &HeaderMap) -> bool {
    if method != Method::GET {
        return false;
    }
    headers
        .get(http::header::ACCEPT)
        .and_then(|value| value.to_str().ok())
        .and_then(|accept| accept.split(',').next())
        .is_some_and(|first| {
            first
                .split(';')
                .next()
                .unwrap_or(first)
                .trim()
                .eq_ignore_ascii_case("text/html")
        })
}

/// The page a window is answered with: `template` (the English document) in
/// `language`, as the stopped page or, once its control has been used, as the
/// restarting page.
pub(crate) fn render(template: &str, language: PageLanguage, restarting: bool) -> String {
    let (english, words) = (PageLanguage::English.stopped(), language.stopped());
    let mut page = template.to_owned();
    if !cfg!(target_os = "macos") {
        page = page.replacen(&format!("<p>{}</p>", english.menu), "", 1);
    }
    let lead = if restarting { words.restarting_lead } else { words.lead };
    page = page.replacen(PageLanguage::English.html_tag(), language.html_tag(), 1);
    for (written, said) in [
        (english.heading, words.heading),
        (english.lead, lead),
        (english.control, words.control),
        (english.menu, words.menu),
        (english.saved, words.saved),
        (english.logs, words.logs),
    ] {
        page = page.replacen(written, said, 1);
    }
    page
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn navigation_requires_a_readable_first_media_type_and_get() {
        let mut headers = HeaderMap::new();
        headers.insert(http::header::ACCEPT, http::HeaderValue::from_static("Text/HTML; charset=utf-8, */*"));
        assert!(is_document_navigation(&Method::GET, &headers));
        assert!(!is_document_navigation(&Method::HEAD, &headers));
        headers.insert(http::header::ACCEPT, http::HeaderValue::from_static("text/plain, text/html"));
        assert!(!is_document_navigation(&Method::GET, &headers));
        let opaque = http::HeaderValue::from_bytes(&[0x80]);
        assert!(opaque.is_ok());
        if let Ok(value) = opaque {
            headers.insert(http::header::ACCEPT, value);
            assert!(!is_document_navigation(&Method::GET, &headers));
        }
    }

    const TEMPLATE: &str = include_str!("../../shell-assets/studio-service-stopped.html");

    /// Each swap is a replacement of one exact sentence, so each sentence must
    /// be in the document, once, or the swap is a guess.
    #[test]
    fn every_english_sentence_is_in_the_document_exactly_once() {
        let english = PageLanguage::English.stopped();
        assert_eq!(english.lead, super::super::SERVICE_STOPPED_LEAD);
        assert_eq!(english.restarting_lead, super::super::SERVICE_RESTARTING_LEAD);
        for sentence in [
            PageLanguage::English.html_tag(),
            english.heading,
            english.lead,
            english.control,
            english.menu,
            english.saved,
            english.logs,
        ] {
            assert_eq!(TEMPLATE.matches(sentence).count(), 1, "{sentence:?}");
        }
        assert_eq!(
            TEMPLATE
                .matches(&format!("<p>{}</p>", english.menu))
                .count(),
            1
        );
    }

    /// Every language reads the same document: one control to the shell's own
    /// path, nothing fetched, the policy as it was, every sentence its own and
    /// nothing from inside the machine.
    #[test]
    fn every_language_is_the_same_document_with_only_its_words_swapped() {
        let english_words = PageLanguage::English.stopped();
        for language in PageLanguage::all() {
            let words = language.stopped();
            for restarting in [false, true] {
                let page = render(TEMPLATE, language, restarting);
                assert_eq!(page.matches(language.html_tag()).count(), 1, "{language:?}");
                assert!(page.contains("script-src 'none'") && page.contains("form-action 'none'"));
                assert_eq!(page.matches("href=").count(), 1);
                assert!(page.contains(&format!(
                    "href=\"{}\">{}</a>",
                    super::super::SERVICE_RESTART_PATH,
                    words.control
                )));
                assert!(!page.contains("src="));
                assert!(
                    page.contains("logs/main.log"),
                    "{language:?}: the file keeps its name"
                );
                let lead = if restarting { words.restarting_lead } else { words.lead };
                for sentence in [words.heading, lead, words.saved, words.logs] {
                    assert_eq!(
                        page.matches(sentence).count(),
                        1,
                        "{language:?}: {sentence:?}"
                    );
                }
                assert_eq!(
                    page.contains(words.menu),
                    cfg!(target_os = "macos"),
                    "{language:?}: the menu is named only where it is on screen"
                );
                if language != PageLanguage::English {
                    for english in [
                        english_words.heading,
                        english_words.lead,
                        english_words.restarting_lead,
                        english_words.saved,
                        english_words.logs,
                    ] {
                        assert!(
                            !page.contains(english),
                            "{language:?} still says {english:?}"
                        );
                    }
                }
                let remainder = page.replace("Restart Sidecar", "").to_ascii_lowercase();
                for forbidden in [
                    "sidecar",
                    "503",
                    "502",
                    "proxy",
                    "supervisor",
                    "restart_limit",
                    "node.exe",
                    "panic",
                    "exit code",
                    "at codevalanche",
                ] {
                    assert!(
                        !remainder.contains(forbidden),
                        "{language:?} shows {forbidden:?}"
                    );
                }
            }
        }
    }
}
