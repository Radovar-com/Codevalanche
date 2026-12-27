//! Value-returning Studio commands keep their structured refusals. Each
//! writer binds its receipt to a command before erasing the type for Tauri.
use crate::commands::authorities::power::StatusFrame;
use codevalanche_host_load::HostLoadSnapshot;
use serde::{ser::SerializeMap, Serialize, Serializer};
use serde_json::Value;

#[cfg(test)]
pub(super) mod tests;

pub(crate) struct Flag<const B: bool>;

impl<const B: bool> Serialize for Flag<B> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_bool(B)
    }
}

macro_rules! literal {
    ($name:ident, $value:expr) => {
        pub(crate) struct $name;
        impl Serialize for $name {
            fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                serializer.serialize_str($value)
            }
        }
        #[cfg(test)]
        impl tests::Field for $name {
            fn schema() -> Value {
                serde_json::json!({"const": $value})
            }
        }
    };
}

literal!(SettingsUri, crate::commands::authorities::power::WINDOWS_POWER_SETTINGS_URI);
literal!(SleepKind, "sleepInterruption");

pub(crate) trait Reply<R>: Serialize {}

fn member<M: SerializeMap, T: Serialize>(
    map: &mut M,
    key: &'static str,
    value: &T,
) -> Result<(), M::Error> {
    #[cfg(test)]
    if let Some(change) = tests::writing(key) {
        return change.write(map, key, value);
    }
    map.serialize_entry(key, value)
}

macro_rules! receipt {
    ($name:ident { $($field:ident: $ty:ty => $key:literal,)+ }) => {
        pub(crate) struct $name {
            $(pub(crate) $field: $ty,)+
        }
        impl Serialize for $name {
            fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                let mut map = serializer.serialize_map(None)?;
                $(member(&mut map, $key, &self.$field)?;)+
                map.end()
            }
        }
        #[cfg(test)]
        impl tests::Field for $name {
            fn schema() -> Value {
                serde_json::json!({
                    "type":"object", "additionalProperties":false,
                    "required":[$($key),+],
                    "properties":{ $($key: <$ty as tests::Field>::schema(),)+ }
                })
            }
        }
    };
}

receipt!(Ack {
    ok: Flag<true> => "ok",
});
receipt!(Maximized {
    ok: Flag<true> => "ok",
    maximized: bool => "maximized",
});
receipt!(Refused {
    ok: Flag<false> => "ok",
    error: String => "error",
});
receipt!(Health {
    ok: Flag<true> => "ok",
    health: &'static str => "health",
});
receipt!(Watching {
    ok: Flag<true> => "ok",
    watcher_id: String => "watcherId",
    snapshot: Option<HostLoadSnapshot> => "snapshot",
});
receipt!(Sample {
    ok: Flag<true> => "ok",
    snapshot: Option<HostLoadSnapshot> => "snapshot",
});
receipt!(Published {
    ok: Flag<true> => "ok",
    active_task_count: usize => "activeTaskCount",
    held: bool => "held",
    hold_reason: HoldReason => "holdReason",
});
receipt!(Status {
    ok: Flag<true> => "ok",
    status: StatusFrame => "status",
    authority_available: bool => "authorityAvailable",
    active_task_count: usize => "activeTaskCount",
    hold_reason: HoldReason => "holdReason",
    activity_state: ActivityState => "activityState",
});
receipt!(Unavailable {
    ok: Flag<false> => "ok",
    error: String => "error",
    authority_available: bool => "authorityAvailable",
    active_task_count: usize => "activeTaskCount",
});
receipt!(DialogSaved {
    ok: Flag<true> => "ok",
    cancelled: bool => "cancelled",
});
receipt!(DialogFailed {
    ok: Flag<false> => "ok",
    error: super::diagnostic_export::DiagnosticSaveError => "error",
});
receipt!(ExternalOpened {
    ok: Flag<true> => "ok",
    url: String => "url",
});
receipt!(Opened {
    ok: Flag<true> => "ok",
    uri: SettingsUri => "uri",
    mutated_power_plan: Flag<false> => "mutatedPowerPlan",
});
receipt!(Interruption {
    kind: SleepKind => "type",
    suspended_at_ms: u64 => "suspendedAtMs",
    resumed_at_ms: u64 => "resumedAtMs",
    active_task_count_at_suspend: usize => "activeTaskCountAtSuspend",
    executed_while_suspended: Flag<false> => "executedWhileSuspended",
    reconciled: bool => "reconciled",
});

#[derive(Serialize)]
#[serde(transparent)]
pub(crate) struct HoldReason(pub(crate) &'static str);
#[derive(Serialize)]
#[serde(transparent)]
pub(crate) struct ActivityState(pub(crate) &'static str);

macro_rules! routes {
    ($($route:ident => [$($shape:ident),+]),+ $(,)?) => {
        $(
            pub(crate) enum $route {}
            $(impl Reply<$route> for $shape {})+
            impl $route {
                pub(crate) fn send(body: impl Reply<Self>) -> Value {
                    serde_json::to_value(body).unwrap_or_default()
                }
            }
        )+
        #[cfg(test)]
        fn export() -> Value {
            let mut shapes = serde_json::Map::new();
            let mut routes = serde_json::Map::new();
            $(
                $(shapes.insert(stringify!($shape).into(), <$shape as tests::Field>::schema());)+
                routes.insert(stringify!($route).into(), serde_json::json!([$(stringify!($shape)),+]));
            )+
            serde_json::json!({
                "shapes": shapes,
                "routes": routes,
                "dom": {
                    "closeRequested": crate::window::close_gate::close_requested_script(),
                    "quickAskShown": crate::desktop_integration::quick_ask::shown_script(),
                },
            })
        }
    };
}

routes! {
    DiagnosticDialog => [DialogSaved, DialogFailed],
    External => [ExternalOpened, Refused],
    WindowMaterial => [Refused],
    CaptionMinimize => [Ack, Refused],
    CaptionToggle => [Maximized, Refused],
    CaptionClose => [Ack, Refused],
    CloseGate => [Ack, Refused],
    ShellMenu => [Ack, Refused],
    KeymapSet => [Refused],
    Heartbeat => [Ack, Health, Refused],
    Watch => [Watching, Refused],
    Unwatch => [Ack, Refused],
    Snapshot => [Sample, Refused],
    PowerStatus => [Status, Unavailable],
    PowerSettings => [Opened, Refused],
    PowerActivity => [Published],
    PowerEvent => [Interruption],
}

impl Refused {
    pub(crate) fn new(error: impl Into<String>) -> Self {
        Self { ok: Flag, error: error.into() }
    }
}

impl Heartbeat {
    pub(crate) fn ack() -> impl Reply<Self> {
        Ack { ok: Flag }
    }
}
