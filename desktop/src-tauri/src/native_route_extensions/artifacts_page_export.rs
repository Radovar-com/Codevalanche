//! Build the standalone document from a verified native source and the two palettes supplied by Studio.
use codevalanche_projects::{ProjectsError, ProjectsResult};
use serde_json::Value;
use std::sync::LazyLock;
const KEYS: &[&str] = &[
    "bg",
    "surface",
    "surface-2",
    "muted-bg",
    "text",
    "text-2",
    "text-muted",
    "border",
    "border-strong",
    "accent",
    "on-accent",
    "good",
    "warn",
    "bad",
    "info",
    "code-bg",
    "code-text",
    "radius",
    "radius-lg",
    "font",
    "font-mono",
];
static PREFIX: LazyLock<Result<regex::Regex, regex::Error>> = LazyLock::new(|| {
    regex::Regex::new(r#"(?is)^(?:\s|<!--.*?-->)*(?:<!doctype\s+html(?:[^>"']|"[^"]*"|'[^']*')*>\s*)?(?:<html(?:\s(?:[^>"']|"[^"]*"|'[^']*')*|)>\s*)?(?:<head(?:\s(?:[^>"']|"[^"]*"|'[^']*')*|)>|)"#)
});
fn refused() -> ProjectsError {
    ProjectsError::new(
        400,
        "page_theme_invalid",
        "The page theme could not be verified.",
    )
}
fn value_ok(name: &str, s: &str) -> bool {
    if s.len() > 512
        || s.contains([';', '<', '>', '{', '}', '\\', '!', '@'])
        || s.chars().any(char::is_control)
    {
        return false;
    }
    if s.is_empty() {
        return true;
    }
    if name.starts_with("font") {
        return s
            .chars()
            .all(|c| c.is_alphanumeric() || " ' \"-,._".contains(c));
    }
    if name.starts_with("radius") {
        return s.split_whitespace().all(|n| {
            n == "0"
                || ["px", "rem", "em", "%"].iter().any(|unit| {
                    n.strip_suffix(unit)
                        .and_then(|v| v.parse::<f64>().ok())
                        .is_some_and(|x| x.is_finite() && x >= 0.0 && x <= 1000.0)
                })
        });
    }
    s.chars()
        .all(|c| c.is_ascii_alphanumeric() || "#,.%()- /+".contains(c))
        && !s.to_ascii_lowercase().contains("url")
        && !s.contains("/*")
}
fn palette(theme: &Value, mode: &str) -> ProjectsResult<String> {
    let theme = theme
        .as_object()
        .filter(|m| m.len() == KEYS.len())
        .ok_or_else(refused)?;
    let mut css = format!(":root{{color-scheme:{mode}");
    for key in KEYS {
        let name = format!("--page-{key}");
        let value = theme
            .get(&name)
            .and_then(Value::as_str)
            .filter(|v| value_ok(key, v))
            .ok_or_else(refused)?;
        if !value.is_empty() {
            css.push_str(&format!(";{name}:{value}"));
        }
    }
    css.push('}');
    Ok(css)
}
pub(super) fn theme_style(themes: &Value) -> ProjectsResult<String> {
    if themes.as_object().is_none_or(|m| m.len() != 2) {
        return Err(refused());
    }
    let light = palette(&themes["light"], "light")?;
    let dark = palette(&themes["dark"], "dark")?;
    Ok(format!(
        "{light}@media (prefers-color-scheme:dark){{{dark}}}"
    ))
}
pub(super) fn standalone(source: &str, themes: &Value) -> ProjectsResult<String> {
    let css = theme_style(themes)?;
    let prefix = PREFIX.as_ref().map_err(|_| refused())?.find(source).map_or(0, |m| m.end());
    Ok(format!(
        "{}<style>{css}</style>{}",
        &source[..prefix],
        &source[prefix..]
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn standalone_keeps_scripts_and_uses_validated_palettes_for_both_modes() {
        let palette = serde_json::Value::Object(
            KEYS.iter()
                .map(|key| {
                    (
                        format!("--page-{key}"),
                        serde_json::json!(if key.starts_with("font") {
                            "'IBM Plex Sans', sans-serif"
                        } else if key.starts_with("radius") {
                            "8px"
                        } else {
                            "rgb(43, 51, 60)"
                        }),
                    )
                })
                .collect(),
        );
        let mut themes = serde_json::json!({"light":palette,"dark":palette});
        let source="<!DOCTYPE html><html><head><title>A</title></head><body><script>window.a=2</script></body></html>";
        let styled = standalone(source, &themes).unwrap();
        assert!(styled.starts_with("<!DOCTYPE html><html><head><style>"));
        assert!(styled.contains("prefers-color-scheme:dark"));
        let quoted = r#"<html lang="x>y"><head data-label='x>y'><title>A</title></head></html>"#;
        assert!(standalone(quoted, &themes)
            .unwrap()
            .starts_with(r#"<html lang="x>y"><head data-label='x>y'><style>"#));
        assert!(styled
            .ends_with("<title>A</title></head><body><script>window.a=2</script></body></html>"));
        themes["light"]["--page-text"] = serde_json::json!("red;</style><script>x()</script>");
        assert!(standalone(source, &themes).is_err());
        themes["light"]["--page-text"] = serde_json::json!("url(elsewhere)");
        assert!(standalone(source, &themes).is_err());
    }
}
