//! Whether a person pressed in a tab, told by a script the page cannot speak for.
//!
//! Any script of a page can post an inspector frame. A pick counts only after a
//! real press, and annotate mode switches only after the real chord:
//! `person_press.js` reports each with its own key made for this tab.
use serde_json::Value;
use std::sync::Mutex;
use std::time::{Duration, Instant};

const SCRIPT: &str = include_str!("person_press.js");
/// How long the page has to answer a press with its pick, or the chord.
const PICK_ANSWER: Duration = Duration::from_secs(2);

pub(super) struct PersonPress {
    press: Gesture,
    chord: Gesture,
}

/// One thing a person does, the key it is told with, and when it last happened.
struct Gesture {
    frame: String,
    at: Mutex<Option<Instant>>,
}

impl Gesture {
    fn new(name: &str) -> Self {
        Self {
            frame: format!("{name}:{}", uuid::Uuid::new_v4()),
            at: Mutex::new(None),
        }
    }

    fn hears(&self, body: &str, now: Instant) -> bool {
        if body != self.frame {
            return false;
        }
        if let Ok(mut at) = self.at.lock() {
            *at = Some(now);
        }
        true
    }

    /// One gesture, one answer.
    fn answered(&self, now: Instant) -> bool {
        let done = self.at.lock().ok().and_then(|mut at| at.take());
        done.is_some_and(|at| now.saturating_duration_since(at) <= PICK_ANSWER)
    }
}

impl PersonPress {
    pub(super) fn new() -> Self {
        Self {
            press: Gesture::new("person-press"),
            chord: Gesture::new("person-chord"),
        }
    }

    pub(super) fn script(&self) -> String {
        SCRIPT
            .replace("__PERSON_PRESS_FRAME__", &self.press.frame)
            .replace("__PERSON_CHORD_FRAME__", &self.chord.frame)
    }

    /// Takes the frame when it is this tab's press or chord.
    pub(super) fn hears(&self, body: &str, now: Instant) -> bool {
        self.press.hears(body, now) || self.chord.hears(body, now)
    }

    /// Whether this frame is the answer to a person: a pick to a press, the
    /// annotate switch to the chord. Neither stands for the other.
    pub(super) fn led_to(&self, payload: &Value, now: Instant) -> bool {
        if super::inspector_frame_hands_focus_to_studio(payload) {
            return self.press.answered(now);
        }
        payload["type"] == "toggle_annotate" && self.chord.answered(now)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn pick() -> Value {
        json!({ "__codevalanchev2PreviewInspector": true, "type": "element_selected" })
    }

    #[test]
    fn a_pick_counts_once_and_only_right_after_a_press_of_this_tab() {
        let press = PersonPress::new();
        let now = Instant::now();
        assert!(!press.led_to(&pick(), now), "a script's own pick");
        assert!(!press.hears("person-press:", now));
        assert!(
            !press.hears(&PersonPress::new().press.frame, now),
            "another tab's key"
        );
        assert!(!press.led_to(&pick(), now));

        assert!(press.hears(&press.press.frame, now));
        assert!(
            !press.led_to(&json!({ "type": "ready" }), now),
            "no other frame uses the press up"
        );
        assert!(press.led_to(&pick(), now));
        assert!(!press.led_to(&pick(), now), "one press, one pick");

        assert!(press.hears(&press.press.frame, now));
        assert!(!press.led_to(&pick(), now + PICK_ANSWER + Duration::from_millis(1)));
    }

    #[test]
    fn annotate_mode_switches_for_the_chord_and_never_for_a_press() {
        let press = PersonPress::new();
        let now = Instant::now();
        let toggle = json!({ "__codevalanchev2PreviewInspector": true, "type": "toggle_annotate" });
        assert!(!press.led_to(&toggle, now), "a script's own switch");
        assert!(press.hears(&press.press.frame, now));
        assert!(!press.led_to(&toggle, now), "a press is not the chord");
        assert!(press.led_to(&pick(), now), "and the press is still there for its pick");
        assert!(press.hears(&press.chord.frame, now));
        assert!(!press.led_to(&pick(), now), "the chord is not a press");
        assert!(press.led_to(&toggle, now));
        assert!(!press.led_to(&toggle, now), "one chord, one switch");
    }

    #[test]
    fn the_script_carries_the_keys_and_no_placeholder() {
        let press = PersonPress::new();
        assert!(press.script().contains(&press.press.frame));
        assert!(press.script().contains(&press.chord.frame));
        assert!(!press.script().contains("_FRAME__"));
    }
}
