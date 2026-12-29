use super::*;
use codevalanche_projects::studio::history::parse_schema;
use serde_json::json;
use std::cell::RefCell;

pub(in crate::commands) trait Field {
    fn schema() -> Value;
}

macro_rules! field {
    ($ty:ty, $shape:tt) => {
        impl Field for $ty {
            fn schema() -> Value {
                json!($shape)
            }
        }
    };
}

field!(crate::commands::diagnostic_export::DiagnosticSaveError, {"type":"string","$type":"DiagnosticSaveError"});
field!(bool, {"type":"boolean"});
field!(usize, {"type":"integer","minimum":0});
field!(u64, {"type":"integer","minimum":0});
field!(String, {"type":"string"});
field!(&'static str, {"type":"string","$type":"typeof heartbeatHealth[number]"});
field!(HoldReason, {"enum":crate::commands::power::HOLD_REASONS,"$type":"typeof powerReasons[number]"});
field!(ActivityState, {"enum":crate::commands::power::ACTIVITY_STATES,"$type":"typeof powerStates[number]"});
field!(StatusFrame, {"type":"object","additionalProperties":true,"$type":"PowerStatusFrame"});
field!(Option<HostLoadSnapshot>, {"anyOf":[
    {"type":"object","additionalProperties":true,"$type":"HostLoadSnapshot"}, {"type":"null"}
]});

impl<const B: bool> Field for Flag<B> {
    fn schema() -> Value {
        json!({"const":B})
    }
}

#[test]
fn shell_reply_export_matches_writers() {
    use crate::menu::{application_menu_template, MenuAction, MENU_ACTION_EVENT};
    let mut contract = export();
    let actions: Vec<_> = application_menu_template(std::env::consts::OS)
        .into_iter()
        .flat_map(|section| section.items)
        .filter_map(|item| match item.action {
            MenuAction::Renderer(action) => Some(action),
            _ => None,
        })
        .collect();
    contract["events"][MENU_ACTION_EVENT] = json!({"enum": actions});
    if std::env::var_os("PRINT_SHELL_REPLIES").is_some() {
        println!("SHELL_REPLIES={contract}");
    }
    let saved: Value = serde_json::from_str(include_str!("shapes.json")).unwrap();
    assert_eq!(contract, saved, "regenerate the DesktopHost shell receipts");
}

#[derive(Clone, Copy, Debug)]
pub(super) enum Change {
    Rename,
    Omit,
    WrongType,
    InvalidLiteral,
}

impl Change {
    pub(super) fn write<M: SerializeMap, T: Serialize>(
        self,
        map: &mut M,
        key: &'static str,
        value: &T,
    ) -> Result<(), M::Error> {
        match self {
            Self::Rename => map.serialize_entry("_unexpected", value),
            Self::Omit => Ok(()),
            Self::WrongType => map.serialize_entry(key, &[] as &[u8]),
            Self::InvalidLiteral => match serde_json::to_value(value).unwrap() {
                Value::Bool(flag) => map.serialize_entry(key, &!flag),
                Value::String(_) => map.serialize_entry(key, "_other"),
                _ => panic!("unexpected literal"),
            },
        }
    }
}

thread_local! {
    static FAULT: RefCell<Option<(String, Change)>> = const { RefCell::new(None) };
}

pub(super) fn writing(key: &str) -> Option<Change> {
    FAULT.with_borrow_mut(|slot| {
        let (target, change) = slot.as_ref()?;
        if target != key {
            return None;
        }
        let change = *change;
        *slot = None;
        Some(change)
    })
}

pub(in crate::commands) fn probe<T: Field>(emit: impl Fn() -> Value) -> usize {
    struct Clear;
    impl Drop for Clear {
        fn drop(&mut self) {
            let _ = FAULT.take();
        }
    }
    let _reset = Clear;
    let schema = T::schema();
    let accepts = |body: &Value| parse_schema(&schema, body).is_ok_and(|validated| validated == *body);
    let valid = emit();
    assert!(accepts(&valid), "{valid} failed {schema}");
    let mut count = 0;
    for (key, shape) in schema["properties"].as_object().unwrap() {
        let mut changes = vec![Change::Rename, Change::Omit, Change::WrongType];
        if shape.get("const").is_some() || shape.get("enum").is_some() {
            changes.push(Change::InvalidLiteral);
        }
        for change in changes {
            assert!(FAULT.replace(Some((key.clone(), change))).is_none());
            let altered = emit();
            assert!(FAULT.take().is_none(), "writer skipped {key}");
            assert!(!accepts(&altered), "{key} {change:?} accepted in {altered}");
            count += 1;
        }
    }
    count
}

#[test]
fn shell_reply_mutations() {
    use crate::commands::authorities::power_events::sleep_interruption_frame;
    use crate::commands::host_load::answer;

    let mut n = probe::<Ack>(|| CloseGate::send(Ack { ok: Flag }));
    n += probe::<Ack>(|| ShellMenu::send(Ack { ok: Flag }));
    n += probe::<Ack>(|| json!(Heartbeat::ack()));
    n += probe::<Ack>(|| Unwatch::send(Ack { ok: Flag }));
    n += probe::<Refused>(|| CloseGate::send(Refused::new("close_gate_request_not_pending")));
    n += probe::<Refused>(|| ShellMenu::send(Refused::new("menu_action_not_available")));
    n += probe::<Refused>(|| KeymapSet::send(Refused::new("unauthorized_sender")));
    n += probe::<Refused>(|| Heartbeat::send(Refused::new("unauthorized_sender")));
    n += probe::<Refused>(|| PowerSettings::send(Refused::new("unsupported_platform")));
    for action in ["watch", "unwatch", "snapshot"] {
        n += probe::<Refused>(|| answer(action, &json!({"watcherId":""})));
    }
    n += probe::<Health>(|| Heartbeat::send(Health { ok: Flag, health: "pending" }));
    for present in [false, true] {
        let sample = || present.then(|| HostLoadSnapshot { v: 1, ..Default::default() });
        n += probe::<Watching>(|| Watch::send(Watching {
            ok: Flag, watcher_id: "id".into(), snapshot: sample(),
        }));
        n += probe::<Sample>(|| Snapshot::send(Sample { ok: Flag, snapshot: sample() }));
    }
    n += probe::<Published>(|| PowerActivity::send(Published {
        ok: Flag, active_task_count: 2, held: false, hold_reason: HoldReason("setting_off"),
    }));
    n += probe::<Unavailable>(|| PowerStatus::send(Unavailable {
        ok: Flag, error: "native_future_code".into(), active_task_count: 2, authority_available: false,
    }));
    n += probe::<Opened>(|| PowerSettings::send(Opened {
        ok: Flag, uri: SettingsUri, mutated_power_plan: Flag,
    }));
    for count in [0, 2] {
        n += probe::<Interruption>(|| sleep_interruption_frame(10, 20, count));
    }
    assert_eq!(n, 192);
}
