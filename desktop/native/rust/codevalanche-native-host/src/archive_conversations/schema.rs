//! Persisted archive schemas and projections, with JavaScript UTF-16 semantics.
use super::{field, js_json, object, s, Error, Result, J};

#[derive(Clone, Copy)]
pub(super) enum Kind {
    String(usize, usize),
    Trim(usize, usize),
    Date,
    Bool,
    True,
    One,
    PositiveInt,
    Enum(&'static [&'static str]),
    Strings,
    ArchiveRecord,
    Binding,
    Provenance,
    StartId,
    GitManagement,
}
pub(super) fn set(value: &mut J, name: &str, next: J) {
    let J::Object(fields) = value else { return };
    if let Some((_, value)) = fields
        .iter_mut()
        .find(|(key, _)| *key == js_json::utf16(name))
    {
        *value = next;
    } else {
        fields.push((js_json::utf16(name), next));
    }
}
fn whitespace(unit: &u16) -> bool {
    matches!(*unit,0x0009..=0x000d|0x0020|0x00a0|0x1680|0x2000..=0x200a|0x2028|0x2029|0x202f|0x205f|0x3000|0xfeff)
}
fn trim(value: &[u16]) -> Vec<u16> {
    let first = value
        .iter()
        .position(|u| !whitespace(u))
        .unwrap_or(value.len());
    let end = value
        .iter()
        .rposition(|u| !whitespace(u))
        .map(|i| i + 1)
        .unwrap_or(first);
    value[first..end].to_vec()
}
pub(super) fn date(value: &[u16]) -> bool {
    let value = String::from_utf16_lossy(value);
    let bytes = value.as_bytes();
    if bytes.len() < 20
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || bytes[10] != b'T'
        || bytes[13] != b':'
        || bytes[16] != b':'
        || *bytes.last().unwrap() != b'Z'
    {
        return false;
    }
    let n = |start: usize, end: usize| value.get(start..end).and_then(|s| s.parse::<u32>().ok());
    if [0..4, 5..7, 8..10, 11..13, 14..16, 17..19]
        .iter()
        .any(|range| !bytes[range.clone()].iter().all(u8::is_ascii_digit))
    {
        return false;
    }
    let (Some(year), Some(month), Some(day), Some(hour), Some(minute), Some(second)) =
        (n(0, 4), n(5, 7), n(8, 10), n(11, 13), n(14, 16), n(17, 19))
    else {
        return false;
    };
    if !(1..=12).contains(&month) || hour > 23 || minute > 59 || second > 59 {
        return false;
    }
    let days = match month {
        2 => {
            if year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) {
                29
            } else {
                28
            }
        }
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    };
    if day < 1 || day > days {
        return false;
    }
    bytes.len() == 20
        || (bytes[19] == b'.'
            && bytes.len() > 21
            && bytes[20..bytes.len() - 1].iter().all(u8::is_ascii_digit))
}
fn validate(value: &J, kind: Kind) -> Result<J> {
    let ok = match kind {
        Kind::String(min, max) | Kind::Trim(min, max) => {
            if let J::String(units) = value {
                let units = if matches!(kind, Kind::Trim(..)) {
                    trim(units)
                } else {
                    units.clone()
                };
                if units.len() >= min && units.len() <= max {
                    return Ok(J::String(units));
                }
                false
            } else {
                false
            }
        }
        Kind::Date => matches!(value,J::String(value)if date(value)),
        Kind::Bool => matches!(value, J::Bool(_)),
        Kind::True => *value == J::Bool(true),
        Kind::One => *value == J::Number(1.0),
        Kind::PositiveInt => {
            matches!(value,J::Number(value)if value.is_finite()&&*value>=1.0&&value.fract()==0.0&&*value<=9_007_199_254_740_991.0)
        }
        Kind::Enum(values) => values.iter().any(|option| *value == s(option)),
        Kind::Strings => {
            matches!(value,J::Array(values)if values.iter().all(|value|matches!(value,J::String(_))))
        }
        Kind::ArchiveRecord => {
            return project(
                value,
                &[
                    ("archivedAt", Kind::Date, None),
                    ("reason", Kind::Enum(&["manual", "auto_inactive"]), None),
                    ("inactiveDays", Kind::PositiveInt, Some(J::Null)),
                    ("originWorkspaceId", Kind::String(1, 128), None),
                    ("originWorkspaceName", Kind::String(0, 200), Some(s(""))),
                    ("originWorkspaceRootDir", Kind::String(0, 4096), Some(s(""))),
                    ("originProjectless", Kind::Bool, Some(J::Bool(false))),
                ],
            )
        }
        Kind::Binding => {
            return project(
                value,
                &[
                    ("conversationId", Kind::String(1, 96), None),
                    ("workspaceId", Kind::String(1, 128), None),
                    ("workspaceRootDir", Kind::String(0, 4096), Some(s(""))),
                    ("managed", Kind::True, None),
                ],
            )
        }
        Kind::Provenance => {
            return project(
                value,
                &[
                    ("version", Kind::One, None),
                    ("automationId", Kind::Trim(1, 256), None),
                    (
                        "kind",
                        Kind::Enum(&["standalone", "dedicated", "heartbeat"]),
                        None,
                    ),
                ],
            )
        }
        Kind::StartId => {
            if let J::String(value) = value {
                let value = trim(value);
                if value.len() >= 12
                    && value.len() <= 68
                    && value.starts_with(&js_json::utf16("csr_"))
                    && value[4..]
                        .iter()
                        .all(|unit| matches!(*unit,65..=90|97..=122|48..=57|95|45))
                {
                    return Ok(J::String(value));
                }
            }
            false
        }
        Kind::GitManagement => {
            if *value == s("creator") {
                return Ok(s("codevalanche"));
            }
            *value == s("codevalanche") || *value == s("external_read_only")
        }
    };
    if ok {
        Ok(value.clone())
    } else {
        Err(Error::Unavailable)
    }
}
// A Some(null) default denotes nullable-with-prefault; Some(other) is a
// non-nullable prefault. Optional fields are projected separately below.
pub(super) fn project(value: &J, rules: &[(&str, Kind, Option<J>)]) -> Result<J> {
    if value.as_object().is_none() {
        return Err(Error::Unavailable);
    }
    let mut output = object(Vec::new());
    for (name, kind, default) in rules {
        let next = match value.get(name) {
            Some(J::Null) if *default == Some(J::Null) => J::Null,
            Some(value) => validate(value, *kind)?,
            None => default.clone().ok_or(Error::Unavailable)?,
        };
        set(&mut output, name, next);
    }
    Ok(output)
}
fn optional(output: &mut J, input: &J, name: &str, kind: Kind, nullable: bool) -> Result<()> {
    if let Some(value) = input.get(name) {
        set(
            output,
            name,
            if nullable && *value == J::Null {
                J::Null
            } else {
                validate(value, kind)?
            },
        );
    }
    Ok(())
}
pub(super) fn manifest(raw: &J) -> Result<J> {
    let input = raw;
    if input.as_object().is_none() {
        return Err(Error::Unavailable);
    }
    let mut result = project(
        &input,
        &[
            ("id", Kind::String(1, usize::MAX), None),
            (
                "tenantId",
                Kind::String(1, usize::MAX),
                Some(s("local-dev")),
            ),
            (
                "ownerId",
                Kind::String(1, usize::MAX),
                Some(s("local-user")),
            ),
            ("name", Kind::Trim(1, 120), None),
            ("slug", Kind::String(1, usize::MAX), None),
            ("brief", Kind::String(0, usize::MAX), Some(J::Null)),
            (
                "fidelityMode",
                Kind::Enum(&["exact", "close", "inspired"]),
                Some(s("close")),
            ),
            ("intakeCreatedAt", Kind::Date, Some(J::Null)),
            ("createdAt", Kind::Date, None),
            ("updatedAt", Kind::Date, None),
            ("rootDir", Kind::String(1, usize::MAX), None),
            ("gitInitialized", Kind::Bool, None),
            (
                "latestCommitSha",
                Kind::String(7, usize::MAX),
                Some(J::Null),
            ),
            (
                "projectContextId",
                Kind::String(1, usize::MAX),
                Some(J::Null),
            ),
        ],
    )?;
    if let J::Object(fields) = &mut result {
        fields.insert(5, (js_json::utf16("templateId"), s("general_code_project")));
    }
    for (name, kind, nullable) in [
        ("gitManagement", Kind::GitManagement, false),
        (
            "primarySource",
            Kind::Enum(&[
                "src_prompt",
                "src_template",
                "src_demo",
                "src_image",
                "src_figma",
                "src_github",
            ]),
            true,
        ),
        ("selectedDemoReference", Kind::Trim(0, 1000), true),
        ("imageReference", Kind::Trim(0, 1000), true),
        ("figmaReference", Kind::Trim(0, 2000), true),
        ("specReference", Kind::Trim(0, 1000), true),
        ("startRequestId", Kind::StartId, true),
        ("lifecycle", Kind::Enum(&["creating", "ready"]), false),
        (
            "reservedRole",
            Kind::Enum(&["tasks_home", "projectless_task"]),
            true,
        ),
    ] {
        optional(&mut result, &input, name, kind, nullable)?;
    }
    Ok(result)
}
pub(super) fn summary(manifest: &J) -> J {
    let names = [
        "id",
        "tenantId",
        "ownerId",
        "name",
        "slug",
        "templateId",
        "fidelityMode",
        "createdAt",
        "updatedAt",
        "gitInitialized",
        "gitManagement",
        "latestCommitSha",
        "projectContextId",
        "rootDir",
        "reservedRole",
    ];
    object(
        names
            .into_iter()
            .filter_map(|name| manifest.get(name).map(|value| (name, value.clone())))
            .collect(),
    )
}
pub(super) fn conversation(raw: &J) -> Result<J> {
    let mut result = project(
        raw,
        &[
            ("id", Kind::String(1, 96), None),
            ("workspaceId", Kind::String(1, usize::MAX), None),
            ("title", Kind::String(1, 120), None),
            ("pinned", Kind::Bool, Some(J::Bool(false))),
            ("archived", Kind::Bool, Some(J::Bool(false))),
            ("createdAt", Kind::Date, None),
            ("updatedAt", Kind::Date, None),
            ("lastRunId", Kind::String(1, usize::MAX), Some(J::Null)),
            ("lastActivityId", Kind::String(1, 96), Some(J::Null)),
            ("lastActivityOrder", Kind::String(1, 160), Some(J::Null)),
            ("readAt", Kind::Date, Some(J::Null)),
            ("modelId", Kind::String(1, usize::MAX), Some(J::Null)),
            ("reasoningEffort", Kind::String(1, 64), Some(J::Null)),
            ("permissionMode", Kind::String(1, 256), Some(J::Null)),
            ("automationProvenance", Kind::Provenance, Some(J::Null)),
            (
                "internalVoiceParentConversationId",
                Kind::String(1, 96),
                Some(J::Null),
            ),
            ("archiveRecord", Kind::ArchiveRecord, Some(J::Null)),
            ("projectlessTaskBinding", Kind::Binding, Some(J::Null)),
            ("deletedAt", Kind::Date, Some(J::Null)),
            (
                "forkedFromConversationId",
                Kind::String(1, usize::MAX),
                Some(J::Null),
            ),
            (
                "forkedFromRunId",
                Kind::String(1, usize::MAX),
                Some(J::Null),
            ),
            (
                "forkedFromMessageId",
                Kind::String(1, usize::MAX),
                Some(J::Null),
            ),
            ("forkedAt", Kind::Date, Some(J::Null)),
        ],
    )?;
    if let Some(value) = raw.get("sideChat") {
        let value = validate(value, Kind::Bool)?;
        if let J::Object(fields) = &mut result {
            fields.insert(16, (js_json::utf16("sideChat"), value));
        }
    }
    let title = match raw.get("titleSource") {
        Some(value) => validate(
            value,
            Kind::Enum(&["default", "prompt", "generated", "user"]),
        )?,
        None => s(if field(&result, "title") == "New conversation" {
            "default"
        } else {
            "user"
        }),
    };
    // titleSource's schema slot precedes pinned even on legacy rows.
    if let J::Object(fields) = &mut result {
        if raw.get("titleSource").is_some() {
            fields.insert(3, (js_json::utf16("titleSource"), title));
        } else {
            fields.push((js_json::utf16("titleSource"), title));
        }
    }
    Ok(result)
}
