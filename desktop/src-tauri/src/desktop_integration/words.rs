//! The tray's words, in every language of the interface.
//!
//! The tray menu is native: it has no page and no `Accept-Language`, so it
//! reads the operating system's preferred UI languages, the same way the
//! failed-boot title does (`window::fatal_page::system_language`). "New
//! conversation" is the Studio's own `studio.core.newConversation` in each
//! bundle, so the tray and the window say the same thing.

pub use super::languages::TrayWords;

/// The words for whoever is at this machine.
pub fn system_tray_words() -> &'static TrayWords {
    crate::window::fatal_page::system_language().tray()
}

#[cfg(test)]
mod tests {
    use crate::desktop_integration::languages::Language;

    #[test]
    fn every_language_has_every_word_and_only_english_is_english() {
        for language in Language::all() {
            let words = language.tray();
            for word in [words.open, words.new_conversation, words.quick_ask, words.quit, words.working] {
                assert!(!word.trim().is_empty(), "{language:?}");
                assert!(!word.chars().any(char::is_control), "{language:?}");
            }
            let english = Language::English.tray();
            if language != Language::English {
                assert_ne!(words.new_conversation, english.new_conversation, "{language:?} untranslated");
                assert_ne!(words.quick_ask, english.quick_ask, "{language:?} untranslated");
                assert_ne!(words.working, english.working, "{language:?} untranslated");
            }
        }
    }

    #[test]
    fn the_product_name_survives_translation() {
        for language in Language::all() {
            assert!(language.tray().open.contains("Codevalanche"), "{language:?}");
            assert!(language.tray().quit.contains("Codevalanche"), "{language:?}");
        }
    }
}
