//! `workspaceIosDeviceProfiles.ts`.
use super::IosError;

pub struct Profile {
    pub id: &'static str,
    pub name: &'static str,
    pub width: u32,
    pub height: u32,
    pub top: u32,
    pub cutout: &'static str,
}

/// Device sizes in points; models Apple has not published reuse the closest shipped size.
pub const PROFILES: &[Profile] = &[
    Profile { id: "iphone-18-pro", name: "iPhone 18 Pro", width: 402, height: 874, top: 62, cutout: "island" },
    Profile { id: "iphone-18-pro-max", name: "iPhone 18 Pro Max", width: 440, height: 956, top: 62, cutout: "island" },
    Profile { id: "iphone-17e", name: "iPhone 17e", width: 390, height: 844, top: 47, cutout: "notch" },
    Profile { id: "iphone-17", name: "iPhone 17", width: 402, height: 874, top: 62, cutout: "island" },
    Profile { id: "iphone-17-pro", name: "iPhone 17 Pro", width: 402, height: 874, top: 62, cutout: "island" },
    Profile { id: "iphone-17-pro-max", name: "iPhone 17 Pro Max", width: 440, height: 956, top: 62, cutout: "island" },
    Profile { id: "iphone-air", name: "iPhone Air", width: 420, height: 912, top: 62, cutout: "island" },
    Profile { id: "iphone-16", name: "iPhone 16", width: 393, height: 852, top: 62, cutout: "island" },
    Profile { id: "iphone-16e", name: "iPhone 16e", width: 390, height: 844, top: 47, cutout: "notch" },
];

pub const USER_AGENT: &str = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Mobile/15E148 Safari/604.1";
pub const DEVICE_SCALE_FACTOR: u32 = 3;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Orientation {
    Portrait,
    Landscape,
}
impl Orientation {
    pub fn name(self) -> &'static str {
        match self {
            Orientation::Portrait => "portrait",
            Orientation::Landscape => "landscape",
        }
    }
    pub fn turned(self) -> Self {
        match self {
            Orientation::Portrait => Orientation::Landscape,
            Orientation::Landscape => Orientation::Portrait,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Theme {
    Light,
    Dark,
}
impl Theme {
    pub fn name(self) -> &'static str {
        match self {
            Theme::Light => "light",
            Theme::Dark => "dark",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Selection {
    pub model: String,
    pub orientation: Orientation,
    pub theme: Theme,
}

impl Default for Selection {
    /// `DEFAULT_IOS_SELECTION`.
    fn default() -> Self {
        Self { model: "iphone-17".into(), orientation: Orientation::Portrait, theme: Theme::Light }
    }
}

pub fn profile(model: &str) -> Result<&'static Profile, IosError> {
    PROFILES.iter().find(|profile| profile.id == model).ok_or_else(|| IosError::new("ios_model_invalid"))
}

pub fn viewport(model: &str, orientation: Orientation) -> Result<(u32, u32), IosError> {
    let p = profile(model)?;
    Ok(match orientation {
        Orientation::Portrait => (p.width, p.height),
        Orientation::Landscape => (p.height, p.width),
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SafeArea {
    pub top: u32,
    pub bottom: u32,
    pub left: u32,
    pub right: u32,
}

pub fn safe_area(selection: &Selection) -> Result<SafeArea, IosError> {
    let p = profile(&selection.model)?;
    Ok(match selection.orientation {
        Orientation::Portrait => SafeArea { top: p.top, bottom: 34, left: 0, right: 0 },
        Orientation::Landscape => SafeArea { top: 0, bottom: 21, left: p.top, right: p.top },
    })
}
