//! Bound diagnostics again in the host. Treat every browser-derived field as untrusted page content.
use serde_json::{json, Value};
fn text(value: &Value, limit: usize) -> Option<String> {
    value.as_str().map(|v| v.chars().take(limit).collect())
}
pub(super) fn unmeasured(source: &str) -> Value {
    json!({"ok":false,"bytes":source.len(),"title":{"present":false,"words":0},
      "scriptErrors":[],"blockedRequests":[],"lowContrast":[],"emptyBody":source.trim().is_empty(),
      "usesPageVariables":false,"anchors":0,"hardcodedColors":0,
      "overflowAt390":{"horizontal":false,"widestSelector":null}})
}
pub(super) fn initial(source: &str) -> Value {
    let doc = dom_query::Document::from(source);
    let title = doc.select("title").text();
    let words = title.split_whitespace().count();
    let anchor_count = doc.select("[data-cv-anchor]").length();
    // A script can populate the body. Without a renderer that case is inconclusive.
    let has_content = doc
        .select("body :is(img,svg,canvas,audio,video,button,input,textarea,select,table),script")
        .exists();
    for node in doc.select("script,style,template,noscript").nodes() {
        node.remove_from_parent();
    }
    let empty = !has_content && doc.select("body").text().trim().is_empty();
    let mut out = unmeasured(source);
    out["title"] = json!({"present":words>0,"words":words});
    out["emptyBody"] = json!(empty);
    out["usesPageVariables"] = json!(source.contains("var(--page-"));
    out["anchors"] = json!(anchor_count);
    out
}
fn merge_messages(output: &mut Value, report: &Value, field: &str, count: usize, length: usize) -> Option<()> {
    let values = output.get_mut(field)?.as_array_mut()?;
    for item in report[field].as_array()?.iter().take(count) {
        if let Some(s) = text(item, length) {
            let value = json!(s);
            if values.len() < count && !values.contains(&value) {
                values.push(value);
            }
        }
    }
    Some(())
}
pub(super) fn merge(mut out: Value, runs: &Value) -> Option<Value> {
    out.as_object()?;
    let rows = runs.as_array()?;
    if rows.len() != 4 {
        return None;
    }
    let mut empty = true;
    let mut contrast = vec![];
    for (i, row) in rows.iter().enumerate() {
        let mode = if i < 2 { "light" } else { "dark" };
        let width = if i % 2 == 0 { 1200 } else { 390 };
        if row["mode"] != mode || row["width"] != width {
            return None;
        }
        let r = &row["report"];
        let words = r["title"]["words"].as_u64()?.min(2_097_152);
        out["title"] = json!({"present":r["title"]["present"].as_bool()?,"words":words});
        empty &= r["emptyBody"].as_bool()?;
        out["anchors"] = json!(r["anchors"].as_u64()?.min(2_097_152));
        out["hardcodedColors"] = json!(r["hardcodedColors"].as_u64()?.min(2_097_152));
        out["usesPageVariables"] = json!(r["usesPageVariables"].as_bool()?);
        if width == 390 && r["overflowAt390"]["horizontal"].as_bool()? {
            out["overflowAt390"] = json!({"horizontal":true,"widestSelector":text(&r["overflowAt390"]["widestSelector"],200)});
        }
        merge_messages(&mut out, r, "scriptErrors", 5, 200)?;
        merge_messages(&mut out, r, "blockedRequests", 10, 500)?;
        for item in r["lowContrast"].as_array()?.iter().take(5) {
            let ratio = item["ratio"].as_f64()?;
            if !(1.0..4.5).contains(&ratio) {
                continue;
            }
            let entry = json!({"selector":text(&item["selector"],200)?,"ratio":ratio,"theme":mode});
            if contrast
                .iter()
                .filter(|v: &&Value| v["theme"] == mode)
                .count()
                < 5
                && !contrast.contains(&entry)
            {
                contrast.push(entry);
            }
        }
    }
    out["emptyBody"] = json!(empty);
    out["lowContrast"] = json!(contrast);
    let words = out["title"]["words"].as_u64()?;
    out["ok"] = json!(
        !empty
            && (2..=4).contains(&words)
            && out["usesPageVariables"] == true
            && out["hardcodedColors"] == 0
            && out["anchors"].as_u64().unwrap_or(0) > 0
            && out["overflowAt390"]["horizontal"] == false
            && ["scriptErrors", "blockedRequests", "lowContrast"]
                .iter()
                .all(|k| out[*k].as_array().is_some_and(Vec::is_empty))
    );
    Some(out)
}

#[cfg(test)]
#[test]
fn malformed_diagnostics_cannot_pass_a_page_check() {
    let mut report = unmeasured("fixture");
    report["title"] = json!({"present":true,"words":2});
    report["anchors"] = json!(1);
    report["usesPageVariables"] = json!(true);
    let mut rows = Value::Array(
        [("light", 1200), ("light", 390), ("dark", 1200), ("dark", 390)]
            .into_iter()
            .map(|(mode, width)| json!({"mode":mode,"width":width,"report":report}))
            .collect(),
    );
    assert_eq!(merge(report.clone(), &rows).unwrap()["ok"], true);
    for field in ["blockedRequests", "scriptErrors"] {
        let mut bad = report.clone();
        bad[field] = Value::Null;
        assert!(merge(bad, &rows).is_none());
        rows[0]["report"][field] = json!({"wrong":true});
        assert!(merge(report.clone(), &rows).is_none());
        rows[0]["report"][field] = json!([]);
    }
}
