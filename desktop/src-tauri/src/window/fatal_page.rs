//! The shell's own documents, and the title a failed boot sets, in the
//! reader's language.
//!
//! Release readiness S1 (13 Oct 2026), the remainder after N4's
//! `proxy::stopped_page`. `studio-fatal.html` was English whatever language
//! the person reads, and so was the window title that carries its failure
//! code. `studio-skeleton.html` has no words at all — a breathing mark — but
//! declared itself English all the same.
//!
//! HOW THE WORDS GET IN. Neither document passes through the proxy: the
//! custom protocol answers both from the bundle. The Studio window's
//! `on_web_resource_request` hook sees that answer before the engine does, and
//! swaps the sentences of the document it is about to receive — the same
//! one-sentence swap `proxy::stopped_page` does. The documents on disk stay the
//! English pages, whole and readable, because those are what the shell's
//! document scans read (`window::tests`). Nothing else changes: no script, no
//! fetch, the same policy and the same structure.
//!
//! WHICH LANGUAGE. [`crate::desktop_integration::languages`], which also holds the words, from the request's
//! `Accept-Language` when the engine sends one. A custom-protocol request is
//! not promised that header, so without it the answer is the operating
//! system's preferred UI languages, which are what WebView2 fills the header
//! from in the first place. The window title has no request behind it, so it
//! reads the operating system directly. Anything else reads in English.

use std::borrow::Cow;

use crate::desktop_integration::languages::Language;

use super::{STUDIO_FATAL_DOCUMENT, STUDIO_SKELETON_DOCUMENT};

/// The window title a failed boot sets: the failure code, in `language`.
pub(crate) fn startup_failed_title(language: Language, code: &str) -> String {
    language.fatal().title.replacen("{code}", code, 1)
}

/// `template` (one of the English documents) in `language`: its `<html>` tag
/// and, where they are present, the fatal document's sentences.
pub(crate) fn render(template: &str, language: Language) -> String {
    let (english, reader) = (Language::English.fatal(), language.fatal());
    let mut page = template.replacen(Language::English.html_tag(), language.html_tag(), 1);
    for (written, said) in [
        (english.heading, reader.heading),
        (english.runtime, reader.runtime),
        (english.next, reader.next),
        (english.code, reader.code),
    ] {
        page = page.replacen(written, said, 1);
    }
    page
}

/// The operating system's languages, most preferred first.
pub(crate) fn system_language() -> Language {
    system_language_ranges().map_or(Language::English, |ranges| Language::negotiate(&ranges))
}

/// The language a request for one of the shell's documents is answered in.
fn request_language(headers: &http::HeaderMap) -> Language {
    if headers.contains_key(http::header::ACCEPT_LANGUAGE) {
        Language::of_window(headers)
    } else {
        system_language()
    }
}

/// The Studio window's `on_web_resource_request`: the skeleton and the fatal
/// document leave in the reader's language; every other answer is untouched.
pub(crate) fn in_reader_language(
    request: http::Request<Vec<u8>>,
    response: &mut http::Response<Cow<'static, [u8]>>,
) {
    let document = request.uri().path().strip_prefix('/');
    if !matches!(document, Some(STUDIO_FATAL_DOCUMENT | STUDIO_SKELETON_DOCUMENT))
        || !response.status().is_success()
    {
        return;
    }
    let Ok(served) = std::str::from_utf8(response.body()) else {
        return;
    };
    let page = render(served, request_language(request.headers()));
    *response.body_mut() = Cow::Owned(page.into_bytes());
}

/// `GetUserPreferredUILanguages`, as an `Accept-Language`-shaped list.
#[cfg(target_os = "windows")]
fn system_language_ranges() -> Option<String> {
    use windows::Win32::Globalization::{GetUserPreferredUILanguages, MUI_LANGUAGE_NAME};
    let mut count = 0u32;
    let mut length = 0u32;
    // SAFETY: a null buffer asks only for the length, written into `length`.
    unsafe { GetUserPreferredUILanguages(MUI_LANGUAGE_NAME, &mut count, None, &mut length) }.ok()?;
    let mut buffer = vec![0u16; usize::try_from(length).ok()?];
    // SAFETY: `buffer` holds the `length` UTF-16 units the call just asked for.
    unsafe {
        GetUserPreferredUILanguages(
            MUI_LANGUAGE_NAME,
            &mut count,
            Some(windows_core::PWSTR(buffer.as_mut_ptr())),
            &mut length,
        )
    }
    .ok()?;
    let names = String::from_utf16_lossy(&buffer);
    Some(names.split('\0').filter(|name| !name.is_empty()).collect::<Vec<_>>().join(","))
}

/// The POSIX locale variables, in the order `gettext` reads them.
#[cfg(not(target_os = "windows"))]
fn system_language_ranges() -> Option<String> {
    ["LANGUAGE", "LC_ALL", "LC_MESSAGES", "LANG"]
        .iter()
        .filter_map(|key| std::env::var(key).ok())
        .find(|value| !value.trim().is_empty())
        .map(|value| posix_locale_ranges(&value))
}

/// `ro_RO.UTF-8:en_US` -> `ro_RO,en_US`.
#[cfg(not(target_os = "windows"))]
fn posix_locale_ranges(value: &str) -> String {
    value
        .split(':')
        .map(|locale| locale.split(['.', '@']).next().unwrap_or_default())
        .filter(|locale| !locale.is_empty())
        .collect::<Vec<_>>()
        .join(",")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::desktop_integration::languages::{language, FatalWords};

    const FATAL: &str = include_str!("../../shell-assets/studio-fatal.html");
    const SKELETON: &str = include_str!("../../shell-assets/studio-skeleton.html");

    fn served(document: &str, accept_language: Option<&str>, body: &str) -> String {
        let mut request = http::Request::builder().uri(format!("http://tauri.localhost/{document}"));
        if let Some(value) = accept_language {
            request = request.header(http::header::ACCEPT_LANGUAGE, value);
        }
        let request = request.body(Vec::new()).expect("request");
        let mut response = http::Response::new(Cow::Owned(body.as_bytes().to_vec()));
        in_reader_language(request, &mut response);
        String::from_utf8(response.into_body().into_owned()).expect("utf-8")
    }

    /// Each swap is a replacement of one exact sentence, so each sentence must
    /// be in the document, once, or the swap is a guess.
    #[test]
    fn every_english_sentence_is_in_the_fatal_document_exactly_once() {
        let english = Language::English.fatal();
        for sentence in [
            Language::English.html_tag(),
            english.heading,
            english.runtime,
            english.next,
            english.code,
        ] {
            assert_eq!(FATAL.matches(sentence).count(), 1, "{sentence:?}");
        }
        assert_eq!(SKELETON.matches(Language::English.html_tag()).count(), 1);
        assert_eq!(render(FATAL, Language::English), FATAL);
        assert_eq!(render(SKELETON, Language::English), SKELETON);
    }

    /// Every language reads the same document: nothing fetched, nothing run,
    /// the policy as it was, every sentence its own.
    #[test]
    fn every_language_is_the_same_fatal_document_with_only_its_words_swapped() {
        for language in Language::all() {
            let words = language.fatal();
            let page = render(FATAL, language);
            assert_eq!(page.matches(language.html_tag()).count(), 1, "{language:?}");
            assert!(page.contains("script-src 'none'") && page.contains("form-action 'none'"));
            for offender in ["src=", "href=", "@import", "url(", "<script"] {
                assert!(!page.contains(offender), "{language:?} fetches or runs {offender}");
            }
            assert!(page.contains("logs/main.log"), "{language:?}: the file keeps its name");
            for sentence in [words.heading, words.runtime, words.next, words.code] {
                assert_eq!(page.matches(sentence).count(), 1, "{language:?}: {sentence:?}");
            }
            if language != Language::English {
                let english = Language::English.fatal();
                for english in [english.heading, english.runtime, english.next, english.code] {
                    assert!(!page.contains(english), "{language:?} still says {english:?}");
                }
            }
            // Only words move: the page minus its sentences is the template
            // minus its own.
            let strip = |mut page: String, words: &FatalWords, html: &str| {
                for sentence in [html, words.heading, words.runtime, words.next, words.code] {
                    page = page.replacen(sentence, "", 1);
                }
                page
            };
            assert_eq!(
                strip(page, words, language.html_tag()),
                strip(FATAL.to_owned(), Language::English.fatal(), Language::English.html_tag()),
                "{language:?}"
            );
        }
    }

    /// The first frame has no words; only its declared language follows the
    /// reader, and the mark it draws is untouched.
    #[test]
    fn the_first_frame_changes_only_its_declared_language() {
        for language in Language::all() {
            let page = render(SKELETON, language);
            assert_eq!(
                page.replacen(language.html_tag(), Language::English.html_tag(), 1),
                SKELETON,
                "{language:?}"
            );
        }
    }

    #[test]
    fn the_failed_boot_title_carries_the_code_in_every_language() {
        assert_eq!(
            startup_failed_title(Language::English, "proxy_bind_failed"),
            "Codevalanche — startup failed (proxy_bind_failed)"
        );
        for language in Language::all() {
            let title = startup_failed_title(language, "proxy_bind_failed");
            assert_eq!(title.matches("proxy_bind_failed").count(), 1, "{language:?}");
            assert!(title.contains("Codevalanche") && !title.contains("{code}"), "{language:?}");
            if language != Language::English {
                assert!(!title.contains("startup failed"), "{language:?}: {title}");
            }
        }
    }

    /// The hook answers the two documents in the window's language and leaves
    /// every other answer, and every failed one, exactly as it was.
    #[test]
    fn the_window_hook_translates_only_the_shell_documents() {
        assert_eq!(
            served(STUDIO_FATAL_DOCUMENT, Some("ro-RO,ro;q=0.9,en;q=0.8"), FATAL),
            render(FATAL, language("ro"))
        );
        assert_eq!(
            served(STUDIO_SKELETON_DOCUMENT, Some("ar-EG"), SKELETON),
            render(SKELETON, language("ar"))
        );
        assert_eq!(served(STUDIO_FATAL_DOCUMENT, Some("tlh"), FATAL), FATAL);
        // No header: the operating system's languages, as WebView2 would send.
        assert_eq!(
            served(STUDIO_FATAL_DOCUMENT, None, FATAL),
            render(FATAL, system_language())
        );
        assert_eq!(served("studio-service-stopped.html", Some("ro"), FATAL), FATAL);
        assert_eq!(served("index.html", Some("ro"), FATAL), FATAL);

        let request = http::Request::builder()
            .uri(format!("http://tauri.localhost/{STUDIO_FATAL_DOCUMENT}"))
            .header(http::header::ACCEPT_LANGUAGE, "ro")
            .body(Vec::new())
            .expect("request");
        let mut missing = http::Response::new(Cow::Borrowed(FATAL.as_bytes()));
        *missing.status_mut() = http::StatusCode::NOT_FOUND;
        in_reader_language(request, &mut missing);
        assert_eq!(missing.body().as_ref(), FATAL.as_bytes());
    }

    #[test]
    fn the_operating_system_language_is_one_of_the_offered() {
        assert!(Language::all().any(|language| language == system_language()));
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn posix_locales_become_a_preference_list() {
        assert_eq!(posix_locale_ranges("ro_RO.UTF-8"), "ro_RO");
        assert_eq!(posix_locale_ranges("de_DE@euro:en_US.UTF-8"), "de_DE,en_US");
        assert_eq!(Language::negotiate(&posix_locale_ranges("C.UTF-8")), Language::English);
        assert_eq!(Language::negotiate(&posix_locale_ranges("zh_TW.UTF-8")), language("zh-Hant"));
    }
}
