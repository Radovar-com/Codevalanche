//! n10 F5 (#81, #82): what an OS notification says, in the app's language.
//!
//! The words are the Studio's own (`studio.phoneNotification.<event>.title`
//! and `.body`, in all eighteen bundles). `lib/desktop/
//! codevalancheDesktopNotificationCopy.json` carries exactly those values,
//! and `tests/localization/n10-f5-notification-copy.test.mts` keeps it equal
//! to the bundles, so this file translates nothing itself. No text from the
//! renderer is used: only the event, the language and, when the owner allowed
//! it, the project's name.
//!
//! F5.5: the title is the project's name when the owner lets names show
//! ("Hide sensitive details" off); the text is what happened, at most 120
//! characters, with no path and no file content.

use serde_json::Value;
use std::sync::OnceLock;

const COPY: &str = include_str!("../../../../../lib/desktop/codevalancheDesktopNotificationCopy.json");

/// The longest notification text, in characters (F5.5).
pub const BODY_MAX: usize = 120;
/// The longest project name in a title, in characters.
pub const NAME_MAX: usize = 80;

fn copy() -> &'static Value {
    static PARSED: OnceLock<Value> = OnceLock::new();
    PARSED.get_or_init(|| serde_json::from_str(COPY).unwrap_or(Value::Null))
}

/// The bundle a BCP 47 tag reads: the exact tag, else by its primary subtag
/// (Chinese by script or region, Portuguese as Brazil's). English otherwise.
pub fn bundle_of(tag: &str) -> &'static str {
    const TAGS: [&str; 18] = ["ar", "de", "en", "es", "fr", "hi", "id", "it", "ja", "ko", "pt-BR", "ro", "ru", "ta", "tr", "vi", "zh-Hans", "zh-Hant"];
    let lower = tag.trim().replace('_', "-").to_ascii_lowercase();
    if let Some(exact) = TAGS.iter().find(|t| t.to_ascii_lowercase() == lower) {
        return exact;
    }
    let mut subtags = lower.split('-');
    match subtags.next().unwrap_or_default() {
        "zh" if subtags.any(|s| matches!(s, "hant" | "tw" | "hk" | "mo")) => "zh-Hant",
        "zh" => "zh-Hans",
        "pt" => "pt-BR",
        "in" => "id",
        primary => TAGS.iter().find(|t| **t == primary).copied().unwrap_or("en"),
    }
}

/// `(title, body)` of `event` in the bundle of `tag`; `None` for an event the
/// app has no words for.
pub fn words(tag: &str, event: &str) -> Option<(String, String)> {
    let read = |bundle: &str| {
        let entry = &copy()[bundle][event];
        Some((entry["title"].as_str()?.to_owned(), entry["body"].as_str()?.to_owned()))
    };
    read(bundle_of(tag)).or_else(|| read("en"))
}

/// At most `max` characters, cut with "…".
fn bounded(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_owned();
    }
    let kept: String = text.chars().take(max.saturating_sub(1)).collect();
    format!("{}…", kept.trim_end())
}

/// The notification for `event`: with the project's name shown, it is the
/// title and the text says what happened; otherwise the app's own title.
pub fn payload(tag: &str, event: &str, hide_names: bool, project_name: &str) -> Option<(String, String)> {
    let (title, body) = words(tag, event)?;
    let collapsed = project_name.split_whitespace().collect::<Vec<_>>().join(" ");
    let name: String = collapsed.chars().take(NAME_MAX).collect();
    if hide_names || name.trim().is_empty() {
        return Some((title, bounded(&body, BODY_MAX)));
    }
    let said = format!("{}. {body}", title.trim_end_matches(['.', '。', '।']));
    Some((name.trim().to_owned(), bounded(&said, BODY_MAX)))
}

#[cfg(test)]
mod tests {
    use super::*;

    const LOCALES: [&str; 18] = ["ar", "de", "en", "es", "fr", "hi", "id", "it", "ja", "ko", "pt-BR", "ro", "ru", "ta", "tr", "vi", "zh-Hans", "zh-Hant"];

    /// n10 F5 (f5_04): the notification is in the app's language.
    #[test]
    fn n10_f5_04_notification_uses_ui_language() {
        assert_eq!(payload("ro", "finished", true, "Creator").unwrap(),
            ("Agentul a terminat".to_owned(), "Sarcina ta e gata. Deschide Codevalanche ca să vezi rezultatul.".to_owned()));
        assert_eq!(payload("ro-RO", "failure", true, "").unwrap().0, "Ceva n-a mers");
        assert_eq!(payload("en", "approval", true, "").unwrap().0, "Codevalanche needs approval");
        assert_eq!(bundle_of("zh-TW"), "zh-Hant");
        assert_eq!(bundle_of("zh-CN"), "zh-Hans");
        assert_eq!(bundle_of("pt-PT"), "pt-BR");
        assert_eq!(bundle_of("xx"), "en");
        for locale in LOCALES {
            for event in ["approval", "question", "finished", "failure"] {
                let (title, body) = words(locale, event).unwrap_or_else(|| panic!("{locale} {event}"));
                assert!(!title.trim().is_empty() && !body.trim().is_empty(), "{locale} {event}");
                if locale != "en" {
                    assert_ne!(words(locale, event), words("en", event), "{locale} {event} is translated");
                }
            }
        }
        assert_eq!(words("ro", "deploy"), None);
    }

    /// n10 F5 (f5_05): the project's name is the title; the text says what
    /// happened in at most 120 characters, with no path.
    #[test]
    fn n10_f5_05_notification_short_no_full_paths() {
        let (title, body) = payload("ro", "finished", false, "  Creator   app ").unwrap();
        assert_eq!(title, "Creator app");
        assert_eq!(body, "Agentul a terminat. Sarcina ta e gata. Deschide Codevalanche ca să vezi rezultatul.");
        let long = "w".repeat(200);
        assert_eq!(payload("en", "finished", false, &long).unwrap().0.chars().count(), NAME_MAX);
        for locale in LOCALES {
            for event in ["approval", "question", "finished", "failure"] {
                for hide in [true, false] {
                    let (title, body) = payload(locale, event, hide, "Project").unwrap();
                    assert!(body.chars().count() <= BODY_MAX, "{locale} {event}: {body}");
                    for text in [&title, &body] {
                        assert!(!text.contains(":\\") && !text.contains("/home/") && !text.contains("\\Users\\"), "{text}");
                    }
                }
            }
        }
        assert_eq!(bounded(&"a".repeat(130), BODY_MAX).chars().count(), BODY_MAX);
    }
}
