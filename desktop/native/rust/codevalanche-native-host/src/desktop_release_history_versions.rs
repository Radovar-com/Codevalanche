//! Release version numbers: how the history reads and orders them.
use super::{is_safe, rx, trim};
use std::cmp::Ordering;

#[derive(Clone)]
pub(super) struct Version {
    major: f64,
    minor: f64,
    patch: f64,
    /// A test build's fourth number (1.1.71.3); 0 for a release.
    build: f64,
    pre: Vec<String>,
    pub(super) normalized: String,
}
pub(super) fn parse_version(s: &str) -> Option<Version> {
    let c = rx(r"^v?([0-9]+)\.([0-9]+)\.([0-9]+)(?:\.([0-9]+))?(?:-([0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*))?$")
        .captures(trim(s))?;
    let major = c[1].parse::<f64>().ok()?;
    let minor = c[2].parse::<f64>().ok()?;
    let patch = c[3].parse::<f64>().ok()?;
    let build_text = c.get(4).map(|m| m.as_str());
    let build = build_text.map_or(Some(0.0), |b| b.parse::<f64>().ok())?;
    if [major, minor, patch, build].iter().any(|v| !is_safe(*v)) {
        return None;
    }
    let pre = c.get(5).map(|m| m.as_str()).unwrap_or("");
    Some(Version {
        major,
        minor,
        patch,
        build,
        pre: if pre.is_empty() {
            vec![]
        } else {
            pre.split('.').map(str::to_owned).collect()
        },
        normalized: format!(
            "{major:.0}.{minor:.0}.{patch:.0}{}{}",
            if build_text.is_some() {
                format!(".{build:.0}")
            } else {
                String::new()
            },
            if pre.is_empty() {
                String::new()
            } else {
                format!("-{pre}")
            }
        ),
    })
}
fn locale_cmp(a: &str, b: &str) -> Ordering {
    let lower = a.to_ascii_lowercase().cmp(&b.to_ascii_lowercase());
    if lower != Ordering::Equal {
        return lower;
    }
    // ICU's default case tertiary weight puts lowercase before uppercase.
    for (a, b) in a.bytes().zip(b.bytes()) {
        if a != b {
            return b.cmp(&a);
        }
    }
    Ordering::Equal
}
pub(super) fn version_cmp(a: &Version, b: &Version) -> Ordering {
    for (a, b) in [
        (a.major, b.major),
        (a.minor, b.minor),
        (a.patch, b.patch),
        (a.build, b.build),
    ] {
        let c = a.partial_cmp(&b).unwrap_or(Ordering::Equal);
        if c != Ordering::Equal {
            return c;
        }
    }
    if a.pre.is_empty() || b.pre.is_empty() {
        return if a.pre.is_empty() == b.pre.is_empty() {
            Ordering::Equal
        } else if a.pre.is_empty() {
            Ordering::Greater
        } else {
            Ordering::Less
        };
    }
    for i in 0..a.pre.len().max(b.pre.len()) {
        let (Some(x), Some(y)) = (a.pre.get(i), b.pre.get(i)) else {
            return a.pre.len().cmp(&b.pre.len());
        };
        if x == y {
            continue;
        }
        let digits = rx(r"^[0-9]+$");
        let c = match (digits.is_match(x), digits.is_match(y)) {
            (true, true) => x
                .parse::<f64>()
                .unwrap_or(f64::INFINITY)
                .partial_cmp(&y.parse::<f64>().unwrap_or(f64::INFINITY))
                .unwrap_or(Ordering::Equal),
            (true, false) => Ordering::Less,
            (false, true) => Ordering::Greater,
            _ => locale_cmp(x, y),
        };
        if c != Ordering::Equal {
            return c;
        }
    }
    Ordering::Equal
}
