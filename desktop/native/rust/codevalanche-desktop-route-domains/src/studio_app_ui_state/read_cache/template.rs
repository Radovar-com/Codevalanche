//! Canonical response templates may vary only the sidebar scalar and clock.

use super::*;

use std::ops::Range;

pub(super) struct Canonical {
    source: Spans,
}
impl Canonical {
    pub(super) fn new(source: &[u8], document: &J) -> Option<Self> {
        let fields = document.as_object()?;
        let names = [
            "schemaVersion",
            "tenantId",
            "userId",
            "lastModelPreference",
            "collapsedProjectIds",
            "sidebarCollapsed",
            "sidebarOrganizerState",
            "rendererPreferences",
            "updatedAt",
        ];
        // The descriptive model choice is optional and precedes both spans.
        let fields: Vec<_> = fields
            .iter()
            .filter(|(key, _)| *key != units("lastModelChoicePreference"))
            .collect();
        if source.len() > MAX_DOCUMENT_BYTES as usize
            || fields.len() != names.len()
            || fields
                .iter()
                .zip(names)
                .any(|((key, _), name)| *key != units(name))
        {
            return None;
        }
        let mut canonical = js_json::stringify(document, true);
        canonical.push('\n');
        // The document came from normalize(), whose root has this fixed field
        // order. Equality rejects unknown/duplicate fields and alternate JSON
        // spellings before any marker can be mistaken for a root field.
        if canonical.as_bytes() != source {
            return None;
        }
        Some(Self {
            source: Spans::find(
                source,
                b",\n  \"sidebarCollapsed\": ",
                b",\n  \"updatedAt\": ",
                b"\n}\n",
            )?,
        })
    }

    pub(super) fn bind(self, source: &[u8], body: &str) -> Option<Template> {
        if !body.starts_with("{\"ok\":true,\"studioUiState\":{") {
            return None;
        }
        let output = Spans::find(
            body.as_bytes(),
            b",\"sidebarCollapsed\":",
            b",\"updatedAt\":",
            b"}}",
        )?;
        if source.get(self.source.choice.clone())? != body.as_bytes().get(output.choice.clone())?
            || source.get(self.source.time.clone())? != body.as_bytes().get(output.time.clone())?
        {
            return None;
        }
        Some(Template {
            source: self.source,
            output,
        })
    }
}

pub(super) struct Template {
    source: Spans,
    output: Spans,
}
impl Template {
    pub(super) fn rewrite(&self, source: &[u8], candidate: &[u8], body: &str) -> Option<String> {
        if candidate.len() > MAX_DOCUMENT_BYTES as usize
            || !candidate.starts_with(source.get(..self.source.choice.start)?)
        {
            return None;
        }
        let choice_start = self.source.choice.start;
        let choice_end =
            choice_start.checked_add(choice_length(candidate.get(choice_start..)?)?)?;
        let middle = source.get(self.source.choice.end..self.source.time.start)?;
        let time_start = choice_end.checked_add(middle.len())?;
        let suffix = source.get(self.source.time.end..)?;
        let time_end = candidate.len().checked_sub(suffix.len())?;
        if candidate.get(choice_end..time_start)? != middle
            || candidate.get(time_end..)? != suffix
            || time_start > time_end
        {
            return None;
        }
        let time = date(candidate.get(time_start..time_end)?)?;
        // Re-serialize the scalar: a valid external edit may spell a datetime
        // digit as a JSON escape, while normalized HTTP output does not.
        let time = js_json::stringify(&J::String(time), false);
        let original = body.as_bytes();
        let mut output = Vec::with_capacity(body.len() + time.len() + 5);
        output.extend_from_slice(original.get(..self.output.choice.start)?);
        output.extend_from_slice(candidate.get(choice_start..choice_end)?);
        output.extend_from_slice(original.get(self.output.choice.end..self.output.time.start)?);
        output.extend_from_slice(time.as_bytes());
        output.extend_from_slice(original.get(self.output.time.end..)?);
        String::from_utf8(output).ok()
    }
}

struct Spans {
    choice: Range<usize>,
    time: Range<usize>,
}
impl Spans {
    fn find(bytes: &[u8], choice_marker: &[u8], time_marker: &[u8], suffix: &[u8]) -> Option<Self> {
        if !bytes.ends_with(suffix) {
            return None;
        }
        let choice_start = bytes
            .windows(choice_marker.len())
            .position(|part| part == choice_marker)?
            + choice_marker.len();
        let choice_end = choice_start.checked_add(choice_length(bytes.get(choice_start..)?)?)?;
        let time_start = bytes
            .windows(time_marker.len())
            .rposition(|part| part == time_marker)?
            + time_marker.len();
        let time_end = bytes.len().checked_sub(suffix.len())?;
        if choice_end > time_start || time_start > time_end {
            return None;
        }
        date(bytes.get(time_start..time_end)?)?;
        Some(Self {
            choice: choice_start..choice_end,
            time: time_start..time_end,
        })
    }
}

fn choice_length(bytes: &[u8]) -> Option<usize> {
    [b"true".as_slice(), b"false".as_slice(), b"null".as_slice()]
        .into_iter()
        .find(|choice| bytes.starts_with(choice))
        .map(<[u8]>::len)
}

fn date(bytes: &[u8]) -> Option<JsString> {
    // A quote-led full JSON parse can only produce a string, so rejecting an
    // injected nested object/array cannot recursively destroy an untrusted tree.
    if bytes.first() != Some(&b'"') {
        return None;
    }
    let J::String(value) = js_json::parse(std::str::from_utf8(bytes).ok()?).ok()? else {
        return None;
    };
    datetime(&value).then_some(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: &str = "2026-10-27T12:00:00.000Z";

    fn document() -> J {
        let mut doc = empty(&units("tenant"), &units("user"), NOW);
        set(&mut doc, "sidebarCollapsed", J::Bool(false));
        set(
            &mut doc,
            "rendererPreferences",
            object(vec![(
                "theme",
                string("nested marker ,\"sidebarCollapsed\":null and ,\"updatedAt\":\"fake\""),
            )]),
        );
        doc
    }
    fn disk(doc: &J) -> Vec<u8> {
        format!("{}\n", js_json::stringify(doc, true)).into_bytes()
    }
    fn body(doc: J) -> String {
        response(200, true, ok(doc))["bodyJson"]
            .as_str()
            .unwrap()
            .to_owned()
    }
    fn fixture() -> (Vec<u8>, String, Template) {
        let doc = document();
        let source = disk(&doc);
        let body = body(doc.clone());
        let template = Canonical::new(&source, &doc)
            .expect("canonical normalized source")
            .bind(&source, &body)
            .expect("matching successful body");
        (source, body, template)
    }

    #[test]
    fn canonical_template_reuses_scalar_and_clock_changes_with_exact_response_bytes() {
        let (source, original, template) = fixture();
        for choice in [J::Bool(true), J::Null, J::Bool(false)] {
            for when in ["2026-10-27T12:00:01Z", "2000-02-29T00:00:00.123456Z"] {
                let mut doc = document();
                set(&mut doc, "sidebarCollapsed", choice.clone());
                set(&mut doc, "updatedAt", string(when));
                assert_eq!(
                    template.rewrite(&source, &disk(&doc), &original),
                    Some(body(doc))
                );
            }
        }
    }

    #[test]
    fn canonical_template_normalizes_escaped_datetime_spelling() {
        let (source, original, template) = fixture();
        let candidate = String::from_utf8(source.clone())
            .unwrap()
            .replace("2026-10-27T12:00:00.000Z", "\\u0032026-10-27T12:00:00.000Z");
        assert_eq!(
            template.rewrite(&source, candidate.as_bytes(), &original),
            Some(original)
        );
    }

    #[test]
    fn canonical_template_rejects_changes_to_any_fixed_document_piece() {
        let (source, original, template) = fixture();
        for index in 0..source.len() {
            if template.source.choice.contains(&index) || template.source.time.contains(&index) {
                continue;
            }
            let mut candidate = source.clone();
            candidate[index] ^= 1;
            assert!(
                template.rewrite(&source, &candidate, &original).is_none(),
                "changed fixed byte {index}"
            );
        }
        let text = std::str::from_utf8(&source).unwrap();
        for candidate in [
            text.replacen("schemaVersion\": 1", "schemaVersion\": 2", 1),
            text.replacen("tenant\"", "other\"", 1),
            text.replacen("nested marker", "changed marker", 1),
            format!("{text} "),
            text.strip_suffix("}\n").unwrap().to_owned(),
            text.replace("  \"updatedAt\":", "  \"extra\": 0,\n  \"updatedAt\":"),
        ] {
            assert!(
                template
                    .rewrite(&source, candidate.as_bytes(), &original)
                    .is_none(),
                "{candidate}"
            );
        }
    }

    #[test]
    fn canonical_template_rejects_invalid_scalar_datetime_and_malformed_suffix() {
        let (source, original, template) = fixture();
        let text = std::str::from_utf8(&source).unwrap();
        for choice in ["0", "\"false\"", " true", "true,\"injected\":0"] {
            let candidate = text.replacen(
                "\"sidebarCollapsed\": false",
                &format!("\"sidebarCollapsed\": {choice}"),
                1,
            );
            assert!(
                template
                    .rewrite(&source, candidate.as_bytes(), &original)
                    .is_none()
            );
        }
        for date in [
            "null".to_owned(),
            "\"not a date\"".into(),
            "\"2025-02-29T00:00:00Z\"".into(),
            "\"2026-10-27T12:00:00Z\",\"injected\":0".into(),
            format!("{}0{}", "[".repeat(20000), "]".repeat(20000)),
        ] {
            let candidate = text.replace(&format!("\"{NOW}\""), &date);
            assert!(
                template
                    .rewrite(&source, candidate.as_bytes(), &original)
                    .is_none()
            );
        }
    }

    #[test]
    fn canonical_template_admission_rejects_noncanonical_duplicate_and_wrong_shape_sources() {
        let doc = document();
        let source = disk(&doc);
        let text = std::str::from_utf8(&source).unwrap();
        for candidate in [
            "[]".to_owned(),
            "null".to_owned(),
            text.replace(
                "\"sidebarCollapsed\": false,",
                "\"sidebarCollapsed\": true,\n  \"sidebarCollapsed\": false,",
            ),
            text.replace("  \"updatedAt\":", "  \"unknown\": true,\n  \"updatedAt\":"),
            js_json::stringify(&doc, false),
        ] {
            assert!(Canonical::new(candidate.as_bytes(), &doc).is_none());
        }
        assert!(Canonical::new(b"[]\n", &J::Array(vec![])).is_none());
    }

    #[test]
    fn canonical_template_rejects_sources_and_replacements_above_retention_ceiling() {
        let (source, original, template) = fixture();
        let mut candidate = source.clone();
        candidate.resize(MAX_DOCUMENT_BYTES as usize + 1, b' ');
        assert!(Canonical::new(&candidate, &document()).is_none());
        assert!(template.rewrite(&source, &candidate, &original).is_none());
    }
}
