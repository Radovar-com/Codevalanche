//! Item 22 (`globalQuickAsk`): the system-wide shortcut that opens Quick Ask.
//!
//! THE PERSON'S CHOICE. Settings ▸ Keyboard shortcuts writes
//! `quickAsk: { enabled, shortcut }` into the desktop settings file
//! (`lib/desktop/codevalancheDesktopQuickAsk.ts` mirrors every rule below,
//! with the same test vectors). Missing means on, `Ctrl+Alt+Space`.
//!
//! WHAT A SHORTCUT MAY BE. A global shortcut takes its keys away from every
//! other application, so the rules are about not breaking anybody's typing:
//!
//! * Windows-key chords are the system's and are never offered;
//! * a letter, digit or Space needs two modifiers — `Ctrl+C`, `Alt+Space`
//!   (the window menu) or `Shift+A` would take something everyone uses;
//! * `Ctrl+Alt+<letter or digit>` additionally needs Shift: on many European
//!   layouts Ctrl+Alt IS AltGr, and AltGr+Q is how a German keyboard types `@`;
//! * a function key needs one modifier, and `Alt+F4` is the system's.
//!
//! If another application already holds the chord, Windows refuses it; the
//! refusal is logged once, nothing is stolen, and the registration is retried
//! on the next settings change or tick (the other application may let go).
//!
//! THE THREAD. `RegisterHotKey` posts `WM_HOTKEY` to the thread that
//! registered, so the shortcut lives on one thread with its own message loop.
//! A two-second thread timer on that same loop re-reads two small file
//! timestamps (the settings file and the kill-switch state) and does nothing
//! else unless one moved — that is how a change in Settings, or a switch-off
//! from the signed feed, reaches a running app. The thread ends with the
//! process; the OS releases the hotkey with it.

use std::path::{Path, PathBuf};

use codevalanche_desktop_domain_api::settings::{SettingsEnvironment, SettingsStore};
use serde_json::Value;

pub const DEFAULT_SHORTCUT: &str = "Ctrl+Alt+Space";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Key {
    Letter(char),
    Digit(char),
    Space,
    Function(u8),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Chord {
    pub ctrl: bool,
    pub alt: bool,
    pub shift: bool,
    pub key: Key,
}

impl Chord {
    /// `Ctrl+Alt+Shift+Key`, the one spelling settings and logs use.
    pub fn display(&self) -> String {
        let mut parts: Vec<String> = Vec::new();
        if self.ctrl {
            parts.push("Ctrl".into());
        }
        if self.alt {
            parts.push("Alt".into());
        }
        if self.shift {
            parts.push("Shift".into());
        }
        parts.push(match self.key {
            Key::Letter(letter) => letter.to_string(),
            Key::Digit(digit) => digit.to_string(),
            Key::Space => "Space".into(),
            Key::Function(number) => format!("F{number}"),
        });
        parts.join("+")
    }

    fn modifier_count(&self) -> usize {
        [self.ctrl, self.alt, self.shift].iter().filter(|on| **on).count()
    }

    /// The Win32 virtual-key code.
    pub fn virtual_key(&self) -> u32 {
        match self.key {
            Key::Letter(letter) => letter as u32,
            Key::Digit(digit) => digit as u32,
            Key::Space => 0x20,
            Key::Function(number) => 0x6F + u32::from(number),
        }
    }

    /// `MOD_ALT | MOD_CONTROL | MOD_SHIFT`, Win32's values.
    pub fn modifier_flags(&self) -> u32 {
        (if self.alt { 0x0001 } else { 0 })
            | (if self.ctrl { 0x0002 } else { 0 })
            | (if self.shift { 0x0004 } else { 0 })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShortcutRefusal {
    Unreadable,
    NeedsTwoModifiers,
    AltGraphCollision,
    NeedsModifier,
    Reserved,
}

/// Read a shortcut string and apply the rules above.
pub fn parse_shortcut(value: &str) -> Result<Chord, ShortcutRefusal> {
    let mut ctrl = false;
    let mut alt = false;
    let mut shift = false;
    let mut key: Option<Key> = None;
    let value = value.trim();
    if value.is_empty() || value.len() > 32 {
        return Err(ShortcutRefusal::Unreadable);
    }
    for token in value.split('+').map(str::trim) {
        let lower = token.to_ascii_lowercase();
        let flag = match lower.as_str() {
            "ctrl" | "control" => &mut ctrl,
            "alt" => &mut alt,
            "shift" => &mut shift,
            _ => {
                if key.is_some() {
                    return Err(ShortcutRefusal::Unreadable);
                }
                key = Some(parse_key(token).ok_or(ShortcutRefusal::Unreadable)?);
                continue;
            }
        };
        if *flag {
            return Err(ShortcutRefusal::Unreadable);
        }
        *flag = true;
    }
    let chord = Chord { ctrl, alt, shift, key: key.ok_or(ShortcutRefusal::Unreadable)? };
    match chord.key {
        Key::Function(number) => {
            if chord.modifier_count() == 0 {
                return Err(ShortcutRefusal::NeedsModifier);
            }
            if number == 4 && chord.alt && !chord.ctrl && !chord.shift {
                return Err(ShortcutRefusal::Reserved);
            }
        }
        Key::Letter(_) | Key::Digit(_) | Key::Space => {
            if chord.modifier_count() < 2 {
                return Err(ShortcutRefusal::NeedsTwoModifiers);
            }
            if chord.ctrl && chord.alt && !chord.shift && !matches!(chord.key, Key::Space) {
                return Err(ShortcutRefusal::AltGraphCollision);
            }
        }
    }
    Ok(chord)
}

fn parse_key(token: &str) -> Option<Key> {
    if token.eq_ignore_ascii_case("space") {
        return Some(Key::Space);
    }
    let mut chars = token.chars();
    if let (Some(single), None) = (chars.next(), chars.next()) {
        if single.is_ascii_alphabetic() {
            return Some(Key::Letter(single.to_ascii_uppercase()));
        }
        if single.is_ascii_digit() {
            return Some(Key::Digit(single));
        }
        return None;
    }
    let number = token.strip_prefix(['F', 'f'])?.parse::<u8>().ok()?;
    (1..=24).contains(&number).then_some(Key::Function(number))
}

/// The person's Quick Ask preference as the settings file states it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QuickAskSettings {
    pub enabled: bool,
    pub shortcut: String,
}

impl Default for QuickAskSettings {
    fn default() -> Self {
        Self { enabled: true, shortcut: DEFAULT_SHORTCUT.to_owned() }
    }
}

/// A missing or malformed Quick Ask block uses the default. The native chord
/// validator applies the same rules as the renderer before registration.
fn quick_ask_settings_from(preferences: &Value) -> QuickAskSettings {
    let Some(block) = preferences.as_object() else {
        return QuickAskSettings::default();
    };
    let enabled = block.get("enabled").and_then(Value::as_bool).unwrap_or(true);
    let shortcut = block
        .get("shortcut")
        .and_then(Value::as_str)
        .and_then(|value| parse_shortcut(value).ok())
        .map(|chord| chord.display())
        .unwrap_or_else(|| DEFAULT_SHORTCUT.to_owned());
    QuickAskSettings { enabled, shortcut }
}

pub fn read_quick_ask_settings(settings_path: &Path) -> QuickAskSettings {
    SettingsStore::new(SettingsEnvironment::explicit(settings_path))
        .quick_ask_preferences_compat()
        .as_ref()
        .map(quick_ask_settings_from)
        .unwrap_or_default()
}

/// The chord that should be registered right now, if any.
pub fn desired_chord(settings: &QuickAskSettings, switched_off: bool) -> Option<Chord> {
    if switched_off || !settings.enabled {
        return None;
    }
    parse_shortcut(&settings.shortcut).ok()
}

/// The file beside the settings file that says another application holds the
/// chord. The Settings screen reads it (through the settings answer) to tell the
/// person plainly and let them choose another shortcut.
pub const HELD_MARKER_FILE: &str = "quick-ask-shortcut-held.json";

/// Record (`Some`) or clear (`None`) that another application holds the chord.
/// Best effort: a failure here never affects the shortcut itself.
pub fn record_held_by_other_app(settings_path: &std::path::Path, held: Option<&Chord>) {
    let marker = settings_path.with_file_name(HELD_MARKER_FILE);
    match held {
        Some(chord) => {
            let text = serde_json::json!({ "shortcut": chord.display() }).to_string();
            let _ = codevalanche_fs_journal::atomic::replace_file(&marker, text.as_bytes());
        }
        None => {
            let _ = std::fs::remove_file(&marker);
        }
    }
}

/// Start the shortcut thread. `on_press` runs on that thread; it should hand
/// off to the main thread.
pub fn start(
    settings_path: PathBuf,
    user_data_path: PathBuf,
    on_press: std::sync::Arc<dyn Fn() + Send + Sync>,
) {
    platform::start(settings_path, user_data_path, on_press);
}

#[cfg(windows)]
mod platform {
    use std::path::{Path, PathBuf};
    use std::time::SystemTime;

    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{RegisterHotKey, UnregisterHotKey, MOD_NOREPEAT};
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetMessageW, SetTimer, MSG, WM_HOTKEY, WM_TIMER};

    use super::{desired_chord, read_quick_ask_settings, Chord};
    use crate::desktop_integration::{feature_disabled, FEATURE_GLOBAL_QUICK_ASK};

    const HOTKEY_ID: i32 = 0x5141; // "QA"
    const TICK_MS: u32 = 2_000;

    fn modified(path: &Path) -> Option<SystemTime> {
        std::fs::metadata(path).and_then(|meta| meta.modified()).ok()
    }

    fn attempt(
        unchanged: bool,
        refused: Option<Chord>,
        read: impl FnOnce() -> Option<Chord>,
    ) -> Option<Chord> {
        if unchanged && refused.is_some() {
            return refused;
        }
        read()
    }

    #[test]
    fn occupied_shortcut_retries_without_reading_the_same_settings_on_every_tick() {
        let chord = super::parse_shortcut("Ctrl+Alt+Space").unwrap();
        let mut reads = 0;
        for _ in 0..30 {
            assert_eq!(attempt(true, Some(chord), || {
                reads += 1;
                Some(chord)
            }), Some(chord));
        }
        assert_eq!(reads, 0);
        assert_eq!(attempt(false, Some(chord), || None), None);
        assert_eq!(attempt(false, None, || Some(chord)), Some(chord));
    }

    pub fn start(
        settings_path: PathBuf,
        user_data_path: PathBuf,
        on_press: std::sync::Arc<dyn Fn() + Send + Sync>,
    ) {
        let spawned = std::thread::Builder::new()
            .name("codevalanche-quick-ask-shortcut".into())
            .spawn(move || {
                let kill_switch = crate::remote_features::remote_kill_switch_path(&user_data_path);
                let mut registered: Option<Chord> = None;
                let mut refused: Option<Chord> = None;
                let mut stamp: Option<(Option<SystemTime>, Option<SystemTime>)> = None;
                let mut reconcile = |registered: &mut Option<Chord>| {
                    let now = (modified(&settings_path), modified(&kill_switch));
                    let unchanged = stamp == Some(now);
                    if unchanged && refused.is_none() {
                        return;
                    }
                    stamp = Some(now);
                    let read = || desired_chord(
                        &read_quick_ask_settings(&settings_path),
                        feature_disabled(&user_data_path, FEATURE_GLOBAL_QUICK_ASK),
                    );
                    let desired = attempt(unchanged, refused, read);
                    if desired == *registered && refused.is_none() {
                        return;
                    }
                    if registered.take().is_some() {
                        // SAFETY: unregisters this thread's own hotkey id.
                        unsafe { UnregisterHotKey(std::ptr::null_mut(), HOTKEY_ID) };
                        crate::logging::info("quick ask shortcut released", None);
                    }
                    let Some(chord) = desired else {
                        refused = None;
                        super::record_held_by_other_app(&settings_path, None);
                        return;
                    };
                    // SAFETY: a thread-level registration (no window).
                    let ok = unsafe {
                        RegisterHotKey(
                            std::ptr::null_mut(),
                            HOTKEY_ID,
                            chord.modifier_flags() | MOD_NOREPEAT,
                            chord.virtual_key(),
                        )
                    } != 0;
                    if ok {
                        // The refused chord is only a registration probe. Read
                        // the current document and switch before accepting it,
                        // even if a replacement preserved both file stamps.
                        if unchanged && read() != Some(chord) {
                            // SAFETY: this thread just registered this id.
                            unsafe { UnregisterHotKey(std::ptr::null_mut(), HOTKEY_ID) };
                            stamp = None;
                            refused = None;
                            super::record_held_by_other_app(&settings_path, None);
                            return;
                        }
                        *registered = Some(chord);
                        refused = None;
                        super::record_held_by_other_app(&settings_path, None);
                        crate::logging::info(
                            "quick ask shortcut registered",
                            Some(serde_json::json!({ "shortcut": chord.display() })),
                        );
                    } else if refused != Some(chord) {
                        refused = Some(chord);
                        super::record_held_by_other_app(&settings_path, Some(&chord));
                        // Another application holds it. Nothing is taken from it.
                        crate::logging::warn(
                            "quick ask shortcut unavailable: another application holds it",
                            Some(serde_json::json!({ "shortcut": chord.display() })),
                        );
                    }
                };
                reconcile(&mut registered);
                // SAFETY: a thread timer (no window): WM_TIMER is posted to
                // this thread's queue, which GetMessageW below drains.
                unsafe { SetTimer(std::ptr::null_mut(), 0, TICK_MS, None) };
                let mut message: MSG = MSG::default();
                loop {
                    // SAFETY: `message` is a valid MSG for the call.
                    let status = unsafe { GetMessageW(&mut message, std::ptr::null_mut(), 0, 0) };
                    if status == 0 || status == -1 {
                        break;
                    }
                    match message.message {
                        WM_HOTKEY if message.wParam == HOTKEY_ID as usize && registered.is_some() => {
                            if !feature_disabled(&user_data_path, FEATURE_GLOBAL_QUICK_ASK) {
                                on_press();
                            }
                        }
                        WM_TIMER => reconcile(&mut registered),
                        _ => {}
                    }
                }
            });
        if let Err(error) = spawned {
            crate::shell_log!(Warn, "quick_ask_shortcut_thread_failed:{error}");
        }
    }
}

#[cfg(not(windows))]
mod platform {
    use std::path::PathBuf;

    // The macOS shell is out of this lane's scope; Quick Ask stays reachable
    // from the tray there once a tray exists.
    pub fn start(
        _settings_path: PathBuf,
        _user_data_path: PathBuf,
        _on_press: std::sync::Arc<dyn Fn() + Send + Sync>,
    ) {
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// THE SHARED VECTORS. `tests/codevalanche-desktop-quick-ask.test.mts`
    /// checks the renderer's validator against this same table.
    pub(crate) const VECTORS: &[(&str, Option<&str>)] = &[
        ("Ctrl+Alt+Space", Some("Ctrl+Alt+Space")),
        ("ctrl + alt + space", Some("Ctrl+Alt+Space")),
        ("Alt+Ctrl+Space", Some("Ctrl+Alt+Space")),
        ("Ctrl+Shift+Space", Some("Ctrl+Shift+Space")),
        ("Ctrl+Alt+Shift+K", Some("Ctrl+Alt+Shift+K")),
        ("Alt+Shift+q", Some("Alt+Shift+Q")),
        ("Ctrl+Shift+7", Some("Ctrl+Shift+7")),
        ("Ctrl+F12", Some("Ctrl+F12")),
        ("Shift+F9", Some("Shift+F9")),
        ("Ctrl+Alt+Q", None),
        ("Ctrl+Alt+1", None),
        ("Ctrl+C", None),
        ("Alt+Space", None),
        ("Shift+A", None),
        ("Space", None),
        ("F5", None),
        ("Alt+F4", None),
        ("Win+Space", None),
        ("Meta+K", None),
        ("Ctrl+Ctrl+K", None),
        ("Ctrl+Alt+K+L", None),
        ("Ctrl+Alt+F25", None),
        ("Ctrl+Alt+Tab", None),
        ("", None),
        ("Ctrl+Alt+", None),
    ];

    #[test]
    fn the_shared_vectors() {
        for (input, expected) in VECTORS {
            let actual = parse_shortcut(input).ok().map(|chord| chord.display());
            assert_eq!(actual.as_deref(), *expected, "{input:?}");
        }
    }

    #[test]
    fn the_default_is_valid_and_maps_to_win32_codes() {
        let chord = parse_shortcut(DEFAULT_SHORTCUT).unwrap();
        assert_eq!(chord.virtual_key(), 0x20);
        assert_eq!(chord.modifier_flags(), 0x0001 | 0x0002);
        assert_eq!(parse_shortcut("Ctrl+Shift+K").unwrap().virtual_key(), 0x4B);
        assert_eq!(parse_shortcut("Ctrl+Shift+0").unwrap().virtual_key(), 0x30);
        assert_eq!(parse_shortcut("Ctrl+F1").unwrap().virtual_key(), 0x70);
        assert_eq!(parse_shortcut("Ctrl+F24").unwrap().virtual_key(), 0x87);
        assert_eq!(parse_shortcut("Alt+Shift+F2").unwrap().modifier_flags(), 0x0001 | 0x0004);
    }

    #[test]
    fn settings_default_to_on_with_the_default_chord() {
        assert_eq!(quick_ask_settings_from(&json!({})), QuickAskSettings::default());
        assert_eq!(quick_ask_settings_from(&json!("yes")), QuickAskSettings::default());
        assert_eq!(
            quick_ask_settings_from(&json!({ "enabled": false, "shortcut": "Ctrl+Shift+K" })),
            QuickAskSettings { enabled: false, shortcut: "Ctrl+Shift+K".into() }
        );
        assert_eq!(
            quick_ask_settings_from(&json!({ "enabled": true, "shortcut": "Ctrl+C" })),
            QuickAskSettings { enabled: true, shortcut: DEFAULT_SHORTCUT.into() },
            "an unusable chord is the default, never registered as written"
        );
    }

    #[test]
    fn off_or_switched_off_registers_nothing() {
        let on = QuickAskSettings::default();
        assert!(desired_chord(&on, false).is_some());
        assert_eq!(desired_chord(&on, true), None, "the signed feed switched it off");
        let off = QuickAskSettings { enabled: false, ..QuickAskSettings::default() };
        assert_eq!(desired_chord(&off, false), None, "the person switched it off");
    }

    #[test]
    fn quick_ask_uses_selected_settings_without_validating_unrelated_preferences() {
        let directory = tempfile::tempdir().unwrap();
        let implicit = directory.path().join("settings.json");
        let selected = directory.path().join("selected-settings.json");
        let implicit_document = r#"{"quickAsk":{"enabled":true,"shortcut":"Ctrl+Shift+K"}}"#;
        std::fs::write(&implicit, implicit_document).unwrap();
        assert_eq!(read_quick_ask_settings(&selected), QuickAskSettings::default());

        let mut document = json!({
            "schemaVersion": "1.0.0",
            "providers": [],
            "defaultModelPreference": null,
            "quickAsk": { "enabled": true, "shortcut": "alt+shift+q" }
        });
        let save = |document: &Value| std::fs::write(&selected, document.to_string()).unwrap();
        save(&document);
        assert_eq!(
            desired_chord(&read_quick_ask_settings(&selected), false),
            parse_shortcut("Alt+Shift+Q").ok()
        );

        document["quickAsk"]["enabled"] = json!(false);
        document["defaultModelPreference"] = json!(true);
        save(&document);
        let preferred = read_quick_ask_settings(&selected);
        assert_eq!(preferred.shortcut, "Alt+Shift+Q");
        assert_eq!(desired_chord(&preferred, false), None);

        document["schemaVersion"] = json!("9.0.0");
        document["defaultModelPreference"] = Value::Null;
        save(&document);
        assert_eq!(
            read_quick_ask_settings(&selected),
            QuickAskSettings::default(),
            "an unsupported schema must never supply the stored shortcut or off switch"
        );
        assert_eq!(std::fs::read_to_string(&selected).unwrap(), document.to_string());
        assert_eq!(std::fs::read_to_string(&implicit).unwrap(), implicit_document);
    }

    #[test]
    fn the_settings_file_is_read_with_or_without_a_bom() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("settings.json");
        assert_eq!(read_quick_ask_settings(&path), QuickAskSettings::default(), "missing file");
        std::fs::write(&path, "\u{feff}{\"quickAsk\":{\"enabled\":true,\"shortcut\":\"Alt+Shift+Q\"}}").unwrap();
        assert_eq!(read_quick_ask_settings(&path).shortcut, "Alt+Shift+Q");
        std::fs::write(&path, "not json").unwrap();
        assert_eq!(read_quick_ask_settings(&path), QuickAskSettings::default());
    }
}
