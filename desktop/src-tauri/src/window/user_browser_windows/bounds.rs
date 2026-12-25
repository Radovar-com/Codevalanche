//! Where a browser tab sits over the Studio page.

use wry::dpi::{LogicalPosition, LogicalSize};
use wry::Rect;

use super::{BrowserBounds, UserBrowserError, MAX_BOUND};

impl BrowserBounds {
    pub fn new(x: i32, y: i32, width: u32, height: u32) -> Result<Self, UserBrowserError> {
        let bounds = Self {
            x,
            y,
            width,
            height,
        };
        bounds.validate()?;
        Ok(bounds)
    }

    fn validate(self) -> Result<(), UserBrowserError> {
        if self.x < 0
            || self.y < 0
            || self.x as u32 > MAX_BOUND
            || self.y as u32 > MAX_BOUND
            || self.width == 0
            || self.height == 0
            || self.width > MAX_BOUND
            || self.height > MAX_BOUND
        {
            return Err(UserBrowserError::BoundsInvalid);
        }
        Ok(())
    }

    /// The Studio's zoom at the moment the page measured this rectangle.
    pub fn at_zoom(self, studio_zoom: f64) -> PageBounds {
        PageBounds { bounds: self, studio_zoom }
    }
}

/// The page measures in its own CSS pixels; with the Studio zoomed, each one
/// covers `studio_zoom` logical pixels of the window.
#[derive(Debug, Clone, Copy)]
pub struct PageBounds {
    pub(super) bounds: BrowserBounds,
    pub(super) studio_zoom: f64,
}

impl PageBounds {
    /// Every public native boundary calls this instead of trusting public fields.
    pub(super) fn native(self) -> Result<Rect, UserBrowserError> {
        self.bounds.validate()?;
        let scaled = |value: f64| value * self.studio_zoom;
        let BrowserBounds { x, y, width, height } = self.bounds;
        Ok(Rect {
            position: LogicalPosition::new(scaled(f64::from(x)), scaled(f64::from(y))).into(),
            size: LogicalSize::new(scaled(f64::from(width)), scaled(f64::from(height))).into(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browser_bounds_refuse_empty_or_unbounded_rectangles() {
        assert_eq!(
            BrowserBounds::new(12, 34, 900, 640).expect("bounds"),
            BrowserBounds {
                x: 12,
                y: 34,
                width: 900,
                height: 640,
            }
        );
        for hostile in [
            (0, 0, 0, 640),
            (0, 0, 900, 0),
            (-1, 0, 900, 640),
            (0, -1, 900, 640),
            (0, 0, 32_769, 640),
            (0, 0, 900, 32_769),
            (32_769, 0, 900, 640),
        ] {
            assert_eq!(
                BrowserBounds::new(hostile.0, hostile.1, hostile.2, hostile.3),
                Err(UserBrowserError::BoundsInvalid),
                "accepted {hostile:?}"
            );
        }
    }

    #[test]
    fn a_zoomed_studio_keeps_the_tab_over_its_place_in_the_page() {
        let bounds = BrowserBounds::new(100, 40, 800, 600).expect("bounds");
        for (zoom, x, y, width, height) in [
            (1.0, 100.0, 40.0, 800.0, 600.0),
            (1.5, 150.0, 60.0, 1200.0, 900.0),
            (0.5, 50.0, 20.0, 400.0, 300.0),
        ] {
            let rect = bounds.at_zoom(zoom).native().expect("rect");
            assert_eq!(rect.position, LogicalPosition::new(x, y).into(), "{zoom}");
            assert_eq!(rect.size, LogicalSize::new(width, height).into(), "{zoom}");
        }
    }

    #[test]
    fn native_boundaries_revalidate_even_directly_constructed_invalid_bounds() {
        for bypass in [
            BrowserBounds {
                x: -1,
                y: 0,
                width: 800,
                height: 600,
            },
            BrowserBounds {
                x: 0,
                y: 0,
                width: 0,
                height: 600,
            },
            BrowserBounds {
                x: 32_769,
                y: 0,
                width: 800,
                height: 600,
            },
        ] {
            assert_eq!(bypass.at_zoom(1.0).native(), Err(UserBrowserError::BoundsInvalid));
        }
    }
}
