//! Projective frame transforms and viewport clipping for trusted input.
use crate::{Error, Result};
use serde_json::Value;

/// A projective content-quad transform, with CSS viewport coordinates at both
/// ends. In particular, rotations and perspective must not become an offset
/// based on the iframe's axis-aligned bounding rectangle.
#[derive(Clone, Copy, Debug)]
pub(super) struct FrameTransform(pub(super) [f64; 9]);
impl FrameTransform {
    pub(super) fn identity() -> Self {
        Self([1., 0., 0., 0., 1., 0., 0., 0., 1.])
    }
    pub(super) fn from_quad(q: &[f64; 8], width: f64, height: f64) -> Option<Self> {
        if width <= 0.
            || height <= 0.
            || !width.is_finite()
            || !height.is_finite()
            || q.iter().any(|n| !n.is_finite())
        {
            return None;
        }
        let dx1 = q[2] - q[4];
        let dx2 = q[6] - q[4];
        let dx3 = q[0] - q[2] + q[4] - q[6];
        let dy1 = q[3] - q[5];
        let dy2 = q[7] - q[5];
        let dy3 = q[1] - q[3] + q[5] - q[7];
        let (g, h) = if dx3.abs() + dy3.abs() < 1e-9 {
            (0., 0.)
        } else {
            let denominator = dx1 * dy2 - dx2 * dy1;
            if denominator.abs() < 1e-12 {
                return None;
            }
            (
                (dx3 * dy2 - dx2 * dy3) / denominator,
                (dx1 * dy3 - dx3 * dy1) / denominator,
            )
        };
        let transform = Self([
            (q[2] - q[0] + g * q[2]) / width,
            (q[6] - q[0] + h * q[6]) / height,
            q[0],
            (q[3] - q[1] + g * q[3]) / width,
            (q[7] - q[1] + h * q[7]) / height,
            q[1],
            g / width,
            h / height,
            1.,
        ]);
        transform.inverse()?;
        Some(transform)
    }
    /// self after local: local coordinates -> self's destination.
    pub(super) fn then(self, local: Self) -> Self {
        let mut out = [0.; 9];
        for row in 0..3 {
            for col in 0..3 {
                for k in 0..3 {
                    out[row * 3 + col] += self.0[row * 3 + k] * local.0[k * 3 + col];
                }
            }
        }
        Self(out)
    }
    pub(super) fn point(self, point: (f64, f64)) -> Option<(f64, f64)> {
        let m = self.0;
        let d = m[6] * point.0 + m[7] * point.1 + m[8];
        if !d.is_finite() || d.abs() < 1e-12 {
            return None;
        }
        let result = (
            (m[0] * point.0 + m[1] * point.1 + m[2]) / d,
            (m[3] * point.0 + m[4] * point.1 + m[5]) / d,
        );
        (result.0.is_finite() && result.1.is_finite()).then_some(result)
    }
    pub(super) fn inverse(self) -> Option<Self> {
        let m = self.0;
        let a = [
            m[4] * m[8] - m[5] * m[7],
            m[2] * m[7] - m[1] * m[8],
            m[1] * m[5] - m[2] * m[4],
            m[5] * m[6] - m[3] * m[8],
            m[0] * m[8] - m[2] * m[6],
            m[2] * m[3] - m[0] * m[5],
            m[3] * m[7] - m[4] * m[6],
            m[1] * m[6] - m[0] * m[7],
            m[0] * m[4] - m[1] * m[3],
        ];
        let det = m[0] * a[0] + m[1] * a[3] + m[2] * a[6];
        if !det.is_finite() || det.abs() < 1e-12 {
            return None;
        }
        Some(Self(a.map(|v| v / det)))
    }
}

pub(super) fn clip_viewport(
    mut polygon: Vec<(f64, f64)>,
    width: f64,
    height: f64,
) -> Vec<(f64, f64)> {
    if width <= 0. || height <= 0. || !width.is_finite() || !height.is_finite() {
        return Vec::new();
    }
    for (axis, edge, minimum) in [
        (0, 0., true),
        (0, width, false),
        (1, 0., true),
        (1, height, false),
    ] {
        let coordinate = |p: (f64, f64)| if axis == 0 { p.0 } else { p.1 };
        let inside = |p: (f64, f64)| {
            if minimum {
                coordinate(p) >= edge
            } else {
                coordinate(p) <= edge
            }
        };
        let mut output = Vec::new();
        if let Some(mut previous) = polygon.last().copied() {
            for current in &polygon {
                if inside(*current) != inside(previous) {
                    let denominator = coordinate(*current) - coordinate(previous);
                    if denominator.abs() > 1e-12 {
                        let t = (edge - coordinate(previous)) / denominator;
                        output.push((
                            previous.0 + t * (current.0 - previous.0),
                            previous.1 + t * (current.1 - previous.1),
                        ));
                    }
                }
                if inside(*current) {
                    output.push(*current);
                }
                previous = *current;
            }
        }
        polygon = output;
    }
    polygon
}

pub(super) fn content_quad(value: &Value) -> Option<[f64; 8]> {
    let values = value
        .as_array()?
        .iter()
        .map(Value::as_f64)
        .collect::<Option<Vec<_>>>()?;
    values.try_into().ok()
}

pub(super) fn trusted_bounds_point(
    quad: &[(f64, f64)],
    width: f64,
    height: f64,
) -> Result<Option<(f64, f64)>> {
    if quad.len() != 4 || quad.iter().any(|(x, y)| !x.is_finite() || !y.is_finite()) {
        return Ok(None);
    }
    let left = quad.iter().map(|p| p.0).fold(f64::INFINITY, f64::min);
    let right = quad.iter().map(|p| p.0).fold(f64::NEG_INFINITY, f64::max);
    let top = quad.iter().map(|p| p.1).fold(f64::INFINITY, f64::min);
    let bottom = quad.iter().map(|p| p.1).fold(f64::NEG_INFINITY, f64::max);
    if right <= left || bottom <= top || left < 0. || top < 0. || right > width || bottom > height {
        return Err(Error::new("trusted_visible_browser_input_refused: target bounds must stay fully inside the visible page viewport"));
    }
    Ok(Some((
        ((left + right) / 2.).round(),
        ((top + bottom) / 2.).round(),
    )))
}
