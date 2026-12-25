//! Caption-strip and background colours: one place derives the ink from the background.
use super::{CHROME_BACKGROUND, DARK_TITLE_BAR, LIGHT_TITLE_BAR, SYMBOL_CONTRAST_THRESHOLD, TITLE_BAR_HEIGHT};

/// The caption-strip colours for one background.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TitleBarOverlay {
    pub color: String,
    pub symbol_color: String,
    pub height: u32,
}

/// `translucent` only means anything where there is a native material to back
/// it. Everywhere else CSS blur alone would be a fake material on fractional
/// DPI, so the answer is `opaque` — the same refusal Electron makes.
pub fn normalize_window_material(material: Option<&str>, platform: &str) -> &'static str {
    if platform != "macos" {
        return "opaque";
    }
    match material {
        Some("translucent") => "translucent",
        _ => "opaque",
    }
}

/// A `#rrggbb` colour, or Codevalanche's chrome colour when the renderer sent
/// something that is not one.
pub fn normalize_background_color(value: Option<&str>) -> String {
    let candidate = value.unwrap_or_default();
    let is_hex = candidate.len() == 7
        && candidate.starts_with('#')
        && candidate[1..].bytes().all(|byte| byte.is_ascii_hexdigit());
    if is_hex {
        candidate.to_ascii_lowercase()
    } else {
        CHROME_BACKGROUND.to_owned()
    }
}

/// The caption symbols need the same contrast guarantee after a theme change as
/// they have at window creation, so the ink is derived from the background
/// rather than stored beside it.
pub fn title_bar_overlay_for_color(color: Option<&str>) -> TitleBarOverlay {
    let normalized = normalize_background_color(color);
    let red = u32::from_str_radix(&normalized[1..3], 16).unwrap_or(0);
    let green = u32::from_str_radix(&normalized[3..5], 16).unwrap_or(0);
    let blue = u32::from_str_radix(&normalized[5..7], 16).unwrap_or(0);
    let luminance = (red * 299 + green * 587 + blue * 114) / 1000;
    TitleBarOverlay {
        color: normalized,
        symbol_color: if luminance >= SYMBOL_CONTRAST_THRESHOLD {
            LIGHT_TITLE_BAR.1.to_owned()
        } else {
            DARK_TITLE_BAR.1.to_owned()
        },
        height: TITLE_BAR_HEIGHT,
    }
}

/// The shipped light/dark caption pair.
pub fn title_bar_overlay_for_theme(theme: Option<&str>) -> TitleBarOverlay {
    let (color, symbol_color) = if theme == Some("light") {
        LIGHT_TITLE_BAR
    } else {
        DARK_TITLE_BAR
    };
    TitleBarOverlay {
        color: color.to_owned(),
        symbol_color: symbol_color.to_owned(),
        height: TITLE_BAR_HEIGHT,
    }
}

/// `#rrggbb` to the runtime's colour type. Opaque: the transparent case is the
/// vibrancy branch, which does not use this.
pub fn parse_color(value: &str) -> Option<tauri::window::Color> {
    let normalized = normalize_background_color(Some(value));
    Some(tauri::window::Color(
        u8::from_str_radix(&normalized[1..3], 16).ok()?,
        u8::from_str_radix(&normalized[3..5], 16).ok()?,
        u8::from_str_radix(&normalized[5..7], 16).ok()?,
        255,
    ))
}

/// The native background for a resolved theme, matching the skeleton
/// document's own `prefers-color-scheme` branches exactly (see
/// `the_skeletons_background_matches_the_native_chrome_in_both_themes`).
///
/// A pure function of an already-resolved theme, not of the window, so the
/// mapping is testable without a live webview. `Window::theme()` reads the
/// OS/webview signal directly — the same one the skeleton's media query
/// resolves against — and the caller passes its result straight through;
/// `None` here (theme unreadable, or a future variant this build does not
/// special-case) falls back to the dark chrome exactly as it always did,
/// which is also the skeleton's own `:root` default.
pub fn chrome_background_for_theme(theme: Option<tauri::Theme>) -> &'static str {
    match theme {
        Some(tauri::Theme::Light) => LIGHT_TITLE_BAR.0,
        _ => CHROME_BACKGROUND,
    }
}
