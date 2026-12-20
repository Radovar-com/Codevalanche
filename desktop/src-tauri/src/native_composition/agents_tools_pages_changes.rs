//! Describe only editable HTML data. No script execution, browser or DOM serialization.
use dom_query::{Document, NodeRef};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

type Field = (String, &'static str, String);
type Snapshot = BTreeMap<Field, String>;

pub(super) struct Summary {
    pub(super) rows: Vec<Value>,
    pub(super) truncated: bool,
    bytes: usize,
}

fn short(s: &str, max: usize) -> String {
    let mut chars = s.chars();
    let mut out: String = chars.by_ref().take(max).collect();
    if chars.next().is_some() {
        out.push('…');
    }
    out
}

fn adjustment(node: &NodeRef<'_>, tag: &str) -> Option<String> {
    if !node.has_attr("data-cv-adjust") {
        return None;
    }
    match tag {
        "input"
            if node
                .attr("type")
                .is_some_and(|s| s.eq_ignore_ascii_case("checkbox")) =>
        {
            Some(node.has_attr("checked").to_string())
        }
        "input" => node.attr("value").map(|v| v.to_string()),
        "select" => {
            let mut options = node
                .descendants_it()
                .filter(|n| n.node_name().as_deref() == Some("option"));
            let first = options.next()?;
            let active = if first.has_attr("selected") {
                first
            } else {
                options.find(|n| n.has_attr("selected")).unwrap_or(first)
            };
            Some(
                active
                    .attr("value")
                    .unwrap_or_else(|| active.text())
                    .to_string(),
            )
        }
        _ => None,
    }
}

fn snapshot(source: &str, truncated: &mut bool) -> Snapshot {
    let doc = Document::from(source);
    let mut fields = Snapshot::new();
    let mut seen = BTreeMap::new();
    for (i, node) in doc.select("html, body, body *").nodes().iter().enumerate() {
        if i >= 8192 || fields.len() >= 16384 {
            *truncated = true;
            break;
        }
        let Some(tag) = node.node_name() else {
            continue;
        };
        if matches!(
            &*tag,
            "script" | "style" | "template" | "noscript" | "option"
        ) {
            continue;
        }
        let label = ["data-cv-anchor", "data-cv-frame", "data-cv-adjust", "id"]
            .iter()
            .find_map(|attr| {
                node.attr(attr)
                    .map(|name| format!("{attr}={}", short(&name, 64)))
            });
        let key = label.unwrap_or_else(|| short(&tag, 64));
        let count = seen.entry(key.clone()).or_insert(0_u32);
        *count += 1;
        let target = if *count > 1 {
            format!("{key} [{count}]")
        } else {
            key
        };
        let mut insert = |kind, field: &str, value: &str| {
            fields.insert((target.clone(), kind, field.to_owned()), value.to_owned());
        };
        let text = node.immediate_text();
        if !text.trim().is_empty() {
            insert("text", "text", text.trim());
        }
        if let Some(value) = adjustment(node, &tag) {
            insert("adjustment", "value", &value);
        }
        if let Some(style) = node.attr("style") {
            // Last declaration wins for legacy editor patches. Ignore unrelated rules.
            for declaration in style.split(';') {
                let Some((name, value)) = declaration.split_once(':') else {
                    continue;
                };
                let name = name.trim();
                let kind = match name {
                    "--cv-x" | "--cv-y" | "--cv-w" | "--cv-h" => "frame",
                    "--page-accent" | "--page-font" | "color" | "background-color"
                    | "font-family" | "font-weight" | "font-size" | "padding" => "style",
                    _ => continue,
                };
                insert(
                    kind,
                    name,
                    value.trim().trim_end_matches("!important").trim(),
                );
            }
        }
    }
    fields
}

impl Summary {
    pub(super) fn empty() -> Self {
        Self {
            rows: Vec::new(),
            truncated: false,
            bytes: 0,
        }
    }

    pub(super) fn compare(&mut self, before: &str, after: &str, version: u64) {
        if before == after {
            return;
        }
        let old = snapshot(before, &mut self.truncated);
        let new = snapshot(after, &mut self.truncated);
        let fields: BTreeSet<_> = old.keys().chain(new.keys()).collect();
        for field in fields {
            let (prior, current) = (old.get(field), new.get(field));
            if prior == current {
                continue;
            }
            let row = json!({
                "version": version, "target": field.0, "kind": field.1, "property": field.2,
                "before":prior.map(|s| short(s, 100)), "after":current.map(|s| short(s, 100)),
            });
            self.bytes += row.to_string().len();
            if self.rows.len() >= 24 || self.bytes > 6144 {
                self.truncated = true;
                break;
            }
            self.rows.push(row);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn page_summary_starts_with_an_independent_edit_budget() {
        let mut previous = Summary::empty();
        previous.compare("", &"<p>edit</p>".repeat(30), 1);
        assert!(previous.truncated);

        let mut next = Summary::empty();
        assert!(next.rows.is_empty());
        assert!(!next.truncated);
        assert_eq!(next.bytes, 0);
        next.compare("<p>old</p>", "<p>new</p>", 2);
        assert_eq!(next.rows.len(), 1);
        assert_eq!(next.rows[0]["version"], 2);
        assert_eq!(next.bytes, next.rows[0].to_string().len());
    }

    #[test]
    fn page_agent_changes_follow_controls_and_ignore_scripts_and_repeated_rules() {
        let html = |checked, selected, script| {
            format!(
                r#"<input type="checkbox" data-cv-adjust="On" {checked}>
            <select data-cv-adjust="Colour"><option>Red</option><option value="blue" {selected}>Blue</option></select>
            <script>{script}</script>
            <p style="color:green!important;color:blue!important;">A</p>"#
            )
        };
        let mut summary = Summary::empty();
        summary.compare(&html("", "", "one"), &html("checked", "selected", "two"), 3);
        assert_eq!(summary.rows.len(), 2);
        assert!(summary.rows.iter().all(|v| v["kind"] == "adjustment"));
        assert!(summary
            .rows
            .iter()
            .any(|v| v["before"] == "false" && v["after"] == "true"));
        assert!(summary
            .rows
            .iter()
            .any(|v| v["before"] == "Red" && v["after"] == "blue"));
    }

    #[test]
    fn page_agent_changes_bound_large_text_and_long_lists() {
        let mut summary = Summary::empty();
        summary.compare("", &format!("<p>{}</p>", "ș".repeat(200)).repeat(99), 2);
        assert!(summary.truncated);
        assert!(!summary.rows.is_empty() && summary.rows.len() <= 24);
        assert!(summary.bytes < 8192);
    }
}
