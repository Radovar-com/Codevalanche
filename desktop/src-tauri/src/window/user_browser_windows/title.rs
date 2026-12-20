//! The page in a tab names itself (owner, 12 Oct 2026): WebView2's
//! DocumentTitleChanged becomes one bounded `titleChanged` frame, so the
//! browsing history learns the title a visit was recorded without.

use super::UserBrowserEvent;
use crate::commands::user_browser::USER_BROWSER_MAX_TITLE_UTF16;

/// The `titleChanged` frame for a title WebView2 reported, or `None` when
/// there is nothing to say: the tab is not on an http(s) page (the bootstrap
/// `about:blank` is nobody's page), or the title is empty once control
/// characters are dropped. A longer title is cut between characters, to the
/// event validator's own bound in UTF-16 units (the unit the renderer counts).
pub(super) fn title_changed_event(tab_id: &str, page_url: &str, title: &str) -> Option<UserBrowserEvent> {
    if !(page_url.starts_with("http://") || page_url.starts_with("https://")) {
        return None;
    }
    let mut bounded = String::new();
    let mut units = 0;
    for character in title.trim().chars().filter(|character| !character.is_control()) {
        units += character.len_utf16();
        if units > USER_BROWSER_MAX_TITLE_UTF16 {
            break;
        }
        bounded.push(character);
    }
    let bounded = bounded.trim();
    (!bounded.is_empty()).then(|| UserBrowserEvent::TitleChanged {
        tab_id: tab_id.to_owned(),
        url: page_url.to_owned(),
        title: bounded.to_owned(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// A page's title reaches the renderer named with the page the tab is on,
    /// bounded, and only for a real http(s) page.
    #[test]
    fn a_page_title_is_reported_with_its_page_and_bounded_and_the_bootstrap_page_says_nothing() {
        let event = title_changed_event("tab-1", "https://docs.example.test/guide", "  Guide\n— Docs  ")
            .expect("an http(s) page with a title reports it");
        let wire = serde_json::to_value(&event).expect("serialize title event");
        assert_eq!(
            wire,
            json!({ "type": "titleChanged", "tabId": "tab-1", "url": "https://docs.example.test/guide", "title": "Guide— Docs" })
        );
        crate::commands::user_browser::validate_event(&wire).expect("validate emitted title event");

        // The bootstrap document, a page not yet loaded, and an empty title say nothing.
        assert_eq!(title_changed_event("tab-1", "about:blank", "about:blank"), None);
        assert_eq!(title_changed_event("tab-1", "", "Loading"), None);
        assert_eq!(title_changed_event("tab-1", "https://docs.example.test/", " \t\u{0}\n "), None);

        // A long title is cut to the renderer's bound between characters, never inside one.
        let long = "\u{1F600}".repeat(USER_BROWSER_MAX_TITLE_UTF16);
        let Some(UserBrowserEvent::TitleChanged { title, .. }) = title_changed_event("tab-1", "https://docs.example.test/", &long) else {
            panic!("a long title is still reported");
        };
        assert_eq!(title.encode_utf16().count(), USER_BROWSER_MAX_TITLE_UTF16);
        assert!(title.chars().all(|character| character == '\u{1F600}'));
        let wire = serde_json::to_value(UserBrowserEvent::TitleChanged {
            tab_id: "tab-1".to_owned(),
            url: "https://docs.example.test/".to_owned(),
            title,
        })
        .expect("serialize long title event");
        crate::commands::user_browser::validate_event(&wire).expect("the bounded title passes the event validator");
    }
}
