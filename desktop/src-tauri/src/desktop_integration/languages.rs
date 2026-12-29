//! The languages of the interface, and what the shell itself says in them.
//!
//! Nothing here names a language. `native_words.rs` is written from
//! `lib/localization/texts/` by `node scripts/texts/texts.mjs build`, so a
//! language added there is read here with no change to this code: the
//! service-stopped page, the failed start, the tray, the system dialogs, the
//! notifications and the message contract all pick by [`Language`].
//!
//! WHICH LANGUAGE. The shell keeps no UI locale of its own (the Studio's lives
//! in the renderer), and its pages run no script that could read one. What it
//! is told is the window engine's `Accept-Language`, which WebView2 and
//! WKWebView fill from the operating system's languages, or the operating
//! system's own list. Anything not offered reads in English.
//!
//! Latin names inside right-to-left text are isolated (U+2066 … U+2069), the
//! way the Studio's own texts do it.

use http::HeaderMap;

struct Entry {
    tag: &'static str,
    /// System-language prefixes that read this language, in lower case.
    answers_to: &'static [&'static str],
    /// The opening `<html>` tag: language, and direction where it is not LTR.
    html: &'static str,
    stopped: StoppedWords,
    fatal: FatalWords,
    tray: TrayWords,
}

/// Every sentence of the service-stopped page, already escaped for HTML.
pub(crate) struct StoppedWords {
    pub heading: &'static str,
    pub lead: &'static str,
    pub restarting_lead: &'static str,
    pub control: &'static str,
    pub menu: &'static str,
    pub saved: &'static str,
    pub logs: &'static str,
}

/// Every sentence of the failed-start document, already escaped for HTML, and
/// the window title with `{code}` where the failure code goes.
pub(crate) struct FatalWords {
    pub heading: &'static str,
    pub runtime: &'static str,
    pub next: &'static str,
    pub code: &'static str,
    pub title: &'static str,
}

#[derive(Debug, PartialEq, Eq)]
pub struct TrayWords {
    pub open: &'static str,
    pub new_conversation: &'static str,
    pub quick_ask: &'static str,
    pub quit: &'static str,
    /// The tooltip's second half while at least one run is active.
    pub working: &'static str,
    pub background: &'static str,
}

/// English first, then the others in the order of the language list.
const LANGUAGES: &[Entry] = include!("../../../../lib/localization/generated/native_words.rs");

/// One offered language. `Copy`, so it travels beside "a window asked"
/// through the connect path without that path knowing what a page is.
#[derive(Clone, Copy)]
pub(crate) struct Language(&'static Entry);

impl PartialEq for Language {
    fn eq(&self, other: &Self) -> bool {
        self.0.tag == other.0.tag
    }
}

impl std::fmt::Debug for Language {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0.tag)
    }
}

impl Language {
    #[cfg(test)]
    pub(crate) fn all() -> impl Iterator<Item = Self> {
        LANGUAGES.iter().map(Self)
    }

    #[allow(non_upper_case_globals)] // Read like the variant it replaced.
    pub(crate) const English: Self = Self(&LANGUAGES[0]);

    /// The language of the window that asked.
    pub(crate) fn of_window(headers: &HeaderMap) -> Self {
        headers
            .get(http::header::ACCEPT_LANGUAGE)
            .and_then(|value| value.to_str().ok())
            .map_or(Self::English, Self::negotiate)
    }

    /// The most preferred range in `Accept-Language` the shell has words for;
    /// ties keep the header's order, and `q=0` means "not this one".
    pub(crate) fn negotiate(accept_language: &str) -> Self {
        let mut ranges: Vec<(f32, usize, &str)> = accept_language
            .split(',')
            .enumerate()
            .filter_map(|(order, range)| {
                let mut parts = range.split(';');
                let tag = parts.next()?.trim();
                let quality = parts
                    .find_map(|part| part.trim().strip_prefix("q="))
                    .map_or(Some(1.0), |q| q.trim().parse::<f32>().ok())?;
                (!tag.is_empty() && quality > 0.0).then_some((quality, order, tag))
            })
            .collect();
        ranges.sort_by(|a, b| b.0.total_cmp(&a.0).then(a.1.cmp(&b.1)));
        ranges
            .into_iter()
            .find_map(|(_, _, tag)| Self::read(tag))
            .unwrap_or(Self::English)
    }

    /// One BCP 47 tag: the longest prefix it names, by script before region,
    /// as `codevalancheSystemLocaleMatch.ts` does for the interface.
    pub(crate) fn read(tag: &str) -> Option<Self> {
        let tag = tag.trim().replace('_', "-").to_ascii_lowercase();
        let mut subtags = tag.split('-');
        let language = subtags.next()?;
        // Extensions (`-u-…`) and private use (`-x-…`) name no script or region.
        let named: Vec<&str> = subtags.take_while(|subtag| subtag.len() > 1).collect();
        let asked = |prefix: &str| match prefix.split_once('-') {
            None => prefix == language,
            Some((primary, subtag)) => primary == language && named.contains(&subtag),
        };
        LANGUAGES
            .iter()
            .flat_map(|entry| entry.answers_to.iter().map(move |prefix| (prefix.len(), entry, prefix)))
            .filter(|(_, _, prefix)| asked(prefix))
            .max_by_key(|(length, _, _)| *length)
            .map(|(_, entry, _)| Self(entry))
    }

    /// The Studio's own tag for this language (`CODEVALANCHE_UI_LOCALE_TAGS`).
    pub(crate) fn tag(self) -> &'static str {
        self.0.tag
    }

    pub(crate) fn html_tag(self) -> &'static str {
        self.0.html
    }

    pub(crate) fn stopped(self) -> &'static StoppedWords {
        &self.0.stopped
    }

    pub(crate) fn fatal(self) -> &'static FatalWords {
        &self.0.fatal
    }

    pub(crate) fn tray(self) -> &'static TrayWords {
        &self.0.tray
    }
}

/// A language the tests name by its tag.
#[cfg(test)]
pub(crate) fn language(tag: &str) -> Language {
    Language::read(tag).unwrap_or_else(|| panic!("{tag} is not offered"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_window_language_is_negotiated_by_preference_and_falls_back_to_english() {
        for (header, expected) in [
            ("ro-RO,ro;q=0.9,en-US;q=0.8,en;q=0.7", "ro"),
            ("RO", "ro"),
            ("en-US,en;q=0.9,ro;q=0.8", "en"),
            ("tlh-KX,tlh;q=0.9,ro;q=0.5", "ro"),
            ("en;q=0.5, de;q=0.8", "de"),
            ("ro;q=0,en;q=0.1", "en"),
            ("pt-BR", "pt-BR"),
            ("zh-CN,zh;q=0.9", "zh-Hans"),
            ("zh-TW", "zh-Hant"),
            ("zh-Hant-HK", "zh-Hant"),
            ("in-ID", "id"),
            ("ar-EG", "ar"),
            ("tlh-KX,tlh;q=0.9", "en"),
            ("ro;q=bogus", "en"),
            ("", "en"),
        ] {
            assert_eq!(Language::negotiate(header).tag(), expected, "{header:?}");
        }
        assert_eq!(Language::of_window(&HeaderMap::new()), Language::English);
    }

    #[test]
    fn every_language_answers_to_its_own_tag_and_declares_its_direction() {
        assert_eq!(Language::English.tag(), "en");
        for language in Language::all() {
            assert_eq!(Language::read(language.tag()), Some(language));
            assert!(language.html_tag().starts_with(&format!("<html lang=\"{}\"", language.tag())));
        }
        assert_eq!(language("ar").html_tag(), "<html lang=\"ar\" dir=\"rtl\">");
        assert_eq!(language("en").html_tag(), "<html lang=\"en\">");
    }
}
