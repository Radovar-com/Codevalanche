use super::*;
use crate::commands::{self, app_shell as shell, authorities::platform as native, platform};
use crate::host_bridge::{AUTHORITY_UNAVAILABLE, UNAUTHORIZED};
use serde_json::json;
use std::{cell::Cell, sync::Arc};

pub(super) trait Field {
    fn shape() -> Value;
}
impl Field for bool {
    fn shape() -> Value {
        json!({"type":"boolean"})
    }
}
impl Field for &str {
    fn shape() -> Value {
        json!({"type":"string"})
    }
}
impl Field for String {
    fn shape() -> Value {
        <&str>::shape()
    }
}
impl Field for u64 {
    fn shape() -> Value {
        json!({"type":"integer","maximum":platform::MAX_BADGE})
    }
}
impl Field for &[&str] {
    fn shape() -> Value {
        json!({"type":"array","maxItems":platform::MAX_ICON_SURFACES,"items":platform::ICON_SURFACES})
    }
}
impl Field for Vec<&str> {
    fn shape() -> Value {
        <&[&str]>::shape()
    }
}
impl Field for Rollback {
    fn shape() -> Value {
        json!({"type":"object","fields":Self::schema()["Restored"]})
    }
}
impl<const MAX: usize> Field for Text<MAX> {
    fn shape() -> Value {
        json!({"type":"string","maxUtf16":MAX})
    }
}

fn operation<C, T: Reply<Command = C>>(request: Value, errors: Value) -> Value {
    json!({"request":request,"response":T::schema(),"errors":errors,"deadlineMs":null})
}

fn export() -> Value {
    let platform_errors = json!({
        "unauthorized":UNAUTHORIZED,"unavailable":AUTHORITY_UNAVAILABLE,
        "request":platform::REQUEST_INVALID,"result":platform::RESULT_INVALID
    });
    let notification = json!({
        "event":shell::EVENTS,
        "eventId":shell::MAX_EVENT_IDENTITY, "providerTaskId":shell::MAX_EVENT_IDENTITY,
        "workspaceId":shell::MAX_WORKSPACE_IDENTITY, "conversationId":shell::MAX_WORKSPACE_IDENTITY,
        "workspaceName":shell::MAX_WORKSPACE_NAME, "approvalId":shell::MAX_EVENT_IDENTITY
    });
    let boot = json!({
        "event":commands::RENDERER_BOOT_MILESTONES, "maxKeys":commands::BOOT_MILESTONE_MAX_DETAIL_KEYS,
        "reserved":commands::BOOT_MILESTONE_RESERVED_DETAIL_KEYS,
        "maxScalars":commands::BOOT_MILESTONE_MAX_DETAIL_STRING
    });
    json!({
        "app_icon_get": operation::<GetIcon, Current>(Value::Null, platform_errors.clone()),
        "app_icon_set": operation::<SetIcon, Change<'_>>(json!({"iconId":platform::APP_ICON_IDS}),platform_errors.clone()),
        "app_icon_set_badge": operation::<SetBadge, Badge>(json!({"count":platform::MAX_BADGE}),platform_errors.clone()),
        "get_build_info": operation::<GetBuild, Build>(Value::Null, platform_errors),
        "notifications_publish": operation::<Publish, Notification>(notification,json!({
            "unauthorized":UNAUTHORIZED, "unavailable":AUTHORITY_UNAVAILABLE,
            "request":shell::REQUEST_INVALID, "result":shell::RESULT_INVALID
        })),
        "boot_report_milestone": operation::<ReportBoot, Boot<'_>>(boot,json!({
            "unauthorized":UNAUTHORIZED, "unknown":UNKNOWN_EVENT, "invalid":INVALID_DETAIL
        })),
        "buildSourceMaxBytes":native::MAX_BUILD_INFO_BYTES,
        "notificationOptional":["approvalId"],"notificationLengthUnit":"utf16"
    })
}

#[test]
fn export_appearance_contract() {
    println!("\nCV_APPEARANCE {}", export());
}

#[derive(Clone, Copy, Debug)]
pub(super) enum Fault {
    Rename,
    Omit,
    WrongType,
}

thread_local! {
    static PROBE: Cell<Option<(usize, usize, Fault)>> = const { Cell::new(None) };
}

pub(super) fn writing() -> Option<Fault> {
    let (index, target, fault) = PROBE.get()?;
    PROBE.set(Some((index + 1, target, fault)));
    (index == target).then_some(fault)
}

fn emit(writer: &impl Fn() -> Value, target: usize, fault: Fault) -> (Value, usize) {
    struct Reset;
    impl Drop for Reset {
        fn drop(&mut self) {
            PROBE.set(None);
        }
    }
    let _reset = Reset;
    assert!(PROBE.replace(Some((0, target, fault))).is_none());
    let result = writer();
    (result, PROBE.get().unwrap().0)
}

fn accepts(fields: &Value, value: &Value) -> bool {
    let (Some(fields), Some(record)) = (fields.as_object(), value.as_object()) else {
        return false;
    };
    fields.len() == record.len()
        && fields.iter().all(|(key, field)| {
            let Some(v) = record.get(key) else {
                return false;
            };
            if let Some(literal) = field.get("const") {
                return v == literal;
            }
            match field["type"].as_str() {
                Some("boolean") => v.is_boolean(),
                Some("string") => v.as_str().is_some_and(|s| {
                    field["maxUtf16"]
                        .as_u64()
                        .is_none_or(|limit| s.encode_utf16().count() as u64 <= limit)
                }),
                Some("integer") => v
                    .as_u64()
                    .is_some_and(|n| n <= field["maximum"].as_u64().unwrap()),
                Some("array") => v.as_array().is_some_and(|items| {
                    items.len() as u64 <= field["maxItems"].as_u64().unwrap()
                        && items
                            .iter()
                            .all(|i| field["items"].as_array().unwrap().contains(i))
                }),
                Some("object") => accepts(&field["fields"], v),
                _ => false,
            }
        })
}

// Select the branch independently. Changing a successful receipt into a
// different, otherwise valid, failure must not make a probe pass.
pub(in crate::commands) fn probe(
    command: &str,
    case: &str,
    writes: usize,
    writer: impl Fn() -> Value,
) -> Value {
    let declaration = export();
    let shape = &declaration[command]["response"][case];
    let (original, count) = emit(&writer, usize::MAX, Fault::Rename);
    assert_eq!(count, writes, "{command}.{case}");
    assert!(accepts(shape, &original), "{command}.{case}: {original}");
    let sample = |body: &Value, mutation: Option<usize>| {
        let row = json!({"command":command,"case":case,"mutation":mutation,"body":body});
        println!("\nCV_APPEARANCE_SAMPLE {row}");
    };
    sample(&original, None);
    for target in 0..writes {
        for (i, fault) in [Fault::Rename, Fault::Omit, Fault::WrongType]
            .into_iter()
            .enumerate()
        {
            let (changed, _) = emit(&writer, target, fault);
            sample(&changed, Some(3 * target + i));
            assert_ne!(original, changed, "{command}.{case} {target} {fault:?}");
            assert!(
                !accepts(shape, &changed),
                "{command}.{case} {target} {fault:?}"
            );
        }
    }
    original
}

#[test]
fn platform_appearance_emission() {
    let dir = tempfile::tempdir().unwrap();
    let new = || native::PlatformAuthorityImpl::new(dir.path().to_owned(), None);
    let set =
        |host: native::PlatformAuthorityImpl| host.invoke("appIcon.set", &json!({"iconId":"blue"}));
    assert_eq!(
        probe("app_icon_get", "Selected", 1, || new()
            .invoke("appIcon.get", &Value::Null)),
        json!({"iconId":"default"})
    );
    let saved = probe("app_icon_set", "Saved", 5, || set(new()));
    assert_eq!(saved["iconId"], "blue");
    assert!(platform::validate_response("appIcon.set", &saved).is_ok());
    let mut at_limit = saved.clone();
    at_limit["applied"] = json!(vec!["window"; platform::MAX_ICON_SURFACES]);
    assert!(platform::validate_response("appIcon.set", &at_limit).is_ok());
    at_limit["applied"]
        .as_array_mut()
        .unwrap()
        .push(json!("window"));
    assert!(platform::validate_response("appIcon.set", &at_limit).is_err());
    let denied = probe("app_icon_set", "Denied", 3, || {
        new().invoke("appIcon.set", &json!({}))
    });
    assert!(platform::validate_response("appIcon.set", &denied).is_ok());
    let failed = probe("app_icon_set", "NotApplied", 9, || {
        set(new().with_icon_applier(Arc::new(|_| Err(()))))
    });
    assert_eq!(failed["rollback"]["applied"], false);
    assert!(platform::validate_response("appIcon.set", &failed).is_ok());
    let file = dir.path().join("file");
    std::fs::write(&file, r#"{"version":" 1 ","channel":"test"}"#).unwrap();
    let refused = probe("app_icon_set", "NotSaved", 6, || {
        set(native::PlatformAuthorityImpl::new(file.clone(), None))
    });
    assert!(platform::validate_response("appIcon.set", &refused).is_ok());
    let badge = |host: native::PlatformAuthorityImpl| {
        host.invoke("appIcon.setBadge", &json!({"count":platform::MAX_BADGE}))
    };
    let applied = probe("app_icon_set_badge", "Applied", 3, || {
        badge(new().with_badge_applier(Arc::new(|_| Ok(()))))
    });
    assert_eq!(applied["count"], platform::MAX_BADGE);
    probe("app_icon_set_badge", "Failed", 2, || {
        badge(new().with_badge_applier(Arc::new(|_| Err(()))))
    });
    probe("app_icon_set_badge", "Invalid", 2, || {
        new().invoke("appIcon.setBadge", &json!({"count":platform::MAX_BADGE+1}))
    });
    let info = probe("get_build_info", "Info", 6, || {
        native::PlatformAuthorityImpl::new(dir.path().to_owned(), Some(file.clone()))
            .invoke("getBuildInfo", &Value::Null)
    });
    assert_eq!(
        info,
        json!({"appName":"Codevalanche","version":"1","commit":"","channel":"test","buildLabel":"","generatedAt":""})
    );
    probe("get_build_info", "Unavailable", 2, || {
        new().invoke("getBuildInfo", &Value::Null)
    });
}

#[test]
fn boot_appearance_emission() {
    use commands::BootMilestoneReportResult as Result;
    let limit = commands::BOOT_MILESTONE_MAX_DETAIL_STRING;
    let detail = |length| Some(json!({"detail":"😀".repeat(length)}));
    assert!(commands::admit_boot_milestone_detail(detail(limit)).is_some());
    assert!(commands::admit_boot_milestone_detail(detail(limit + 1)).is_none());
    // Exercise duplicate and refusal decisions without recording a real boot.
    let claims = std::sync::atomic::AtomicU8::new(u8::MAX);
    let event = commands::RENDERER_BOOT_MILESTONES[0];
    let duplicate = commands::report_boot_milestone(Ok(()), event, None, &claims);
    assert_eq!(duplicate, Result::already_recorded());
    for reply in [Result::recorded(), duplicate] {
        let body = probe("boot_report_milestone", "Accepted", 2, || {
            serde_json::to_value(&reply).unwrap()
        });
        assert_eq!(body["recorded"], reply.recorded);
    }
    for (error, reply) in [
        (
            UNAUTHORIZED,
            commands::report_boot_milestone(Err(UNAUTHORIZED.to_owned()), event, None, &claims),
        ),
        (
            UNKNOWN_EVENT,
            commands::report_boot_milestone(Ok(()), "unknown", None, &claims),
        ),
        (
            INVALID_DETAIL,
            commands::report_boot_milestone(Ok(()), event, detail(limit + 1), &claims),
        ),
    ] {
        let body = probe("boot_report_milestone", "Refused", 3, || {
            serde_json::to_value(&reply).unwrap()
        });
        assert_eq!(body["error"], error);
    }
}
