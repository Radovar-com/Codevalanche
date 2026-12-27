//! The local Tauri replies. Each variant owns both its SerializeMap calls
//! and its exact field projection. No schema construction in production.
use serde::{ser::SerializeMap, Serialize, Serializer};
use serde_json::Value;

#[cfg(test)]
pub(super) mod tests;

pub(super) enum GetIcon {}
pub(super) enum SetIcon {}
pub(super) enum SetBadge {}
pub(super) enum Publish {}
pub(super) enum GetBuild {}
pub(super) enum ReportBoot {}

pub(super) trait Reply: Serialize {
    type Command;
    #[cfg(test)]
    fn schema() -> Value;
}

pub(super) fn write<C>(reply: impl Reply<Command = C>) -> Value {
    // All fields are JSON primitives, slices or another typed record.
    serde_json::to_value(reply).unwrap_or_default()
}

fn member<M: SerializeMap, T: Serialize + ?Sized>(
    map: &mut M,
    key: &'static str,
    value: &T,
) -> Result<(), M::Error> {
    #[cfg(test)]
    match tests::writing() {
        Some(tests::Fault::Rename) => return map.serialize_entry("_renamed", value),
        Some(tests::Fault::Omit) => return Ok(()),
        Some(tests::Fault::WrongType) => return map.serialize_entry(key, &()),
        None => {}
    }
    map.serialize_entry(key, value)
}

macro_rules! replies {
    ($owner:ident, $name:ident $(<$lt:lifetime>)?, {
        $($case:ident { $($field:ident : $ty:ty => $key:literal),* }
            [$($fixed:literal => $value:expr),*]),+ $(,)?
    }) => {
        pub(super) enum $name $(<$lt>)? {
            $($case { $($field: $ty,)* },)+
        }
        impl $(<$lt>)? Serialize for $name $(<$lt>)? {
            fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                let mut map = serializer.serialize_map(None)?;
                match self {
                    $(Self::$case { $($field,)* } => {
                        $(member(&mut map, $fixed, &$value)?;)*
                        $(member(&mut map, $key, $field)?;)*
                    })+
                }
                map.end()
            }
        }
        impl $(<$lt>)? Reply for $name $(<$lt>)? {
            type Command = $owner;

            #[cfg(test)]
            fn schema() -> Value {
                use serde_json::json;
                json!({ $( (stringify!($case)): {
                    $($fixed: {"const": $value},)*
                    $($key: <$ty as tests::Field>::shape(),)*
                },)+ })
            }
        }
    };
}

replies!(GetIcon, Current, {
    Selected { id: &'static str => "iconId" } []
});

pub(super) enum Nested {}
replies!(Nested, Rollback, {
    Restored { applied: bool => "applied" } ["persisted" => true]
});

replies!(SetIcon, Change<'a>, {
    Saved { id: &'a str => "iconId", applied: Vec<&'static str> => "applied",
        skipped: Vec<&'static str> => "skipped" } ["ok" => true, "persisted" => true],
    Denied {} ["ok" => false, "iconId" => "default", "error" => crate::host_bridge::UNAUTHORIZED],
    NotSaved { id: &'a str => "iconId", applied: Vec<&'static str> => "applied",
        skipped: Vec<&'static str> => "skipped" }
        ["ok" => false, "persisted" => false, "error" => "app_icon_persistence_failed"],
    NotApplied { id: &'a str => "iconId", applied: &'static [&'static str] => "applied",
        skipped: &'static [&'static str] => "skipped", rollback: Rollback => "rollback" }
        ["ok" => false, "persisted" => false, "error" => "app_icon_apply_failed"]
});

replies!(SetBadge, Badge, {
    Applied { count: u64 => "count" } ["ok" => true, "applied" => true],
    Failed {} ["ok" => false, "error" => "badge_update_failed"],
    Invalid {} ["ok" => false, "error" => super::platform::REQUEST_INVALID]
});

replies!(Publish, Notification, {
    Delivered { sound: bool => "playSound", href: String => "href" }
        ["ok" => true, "delivered" => true, "deduplicated" => false, "muted" => false],
    Duplicate { sound: bool => "playSound", href: String => "href" }
        ["ok" => true, "delivered" => false, "deduplicated" => true, "muted" => false],
    Muted { sound: bool => "playSound", href: String => "href" }
        ["ok" => true, "delivered" => false, "deduplicated" => false, "muted" => true],
    Failed { href: String => "href" }
        ["ok" => false, "error" => "native_notification_delivery_failed", "playSound" => false],
    Invalid {} ["ok" => false, "error" => super::app_shell::REQUEST_INVALID]
});

#[derive(Serialize)]
#[serde(transparent)]
pub(super) struct Text<const MAX: usize>(String);

impl<const MAX: usize> Text<MAX> {
    pub(super) fn bounded(value: &str) -> Option<Self> {
        (value.encode_utf16().count() <= MAX).then(|| Self(value.to_owned()))
    }
}

replies!(GetBuild, Build, {
    Info {
        app_name: Text<512> => "appName", version: Text<256> => "version",
        commit: Text<128> => "commit", build_label: Text<256> => "buildLabel",
        channel: Text<64> => "channel", generated_at: Text<64> => "generatedAt"
    } [],
    Unavailable {} ["ok" => false, "error" => "build_info_unavailable"]
});

pub(super) const UNKNOWN_EVENT: &str = "boot_milestone_unknown";
pub(super) const INVALID_DETAIL: &str = "boot_milestone_detail_invalid";

replies!(ReportBoot, Boot<'a>, {
    Accepted { recorded: bool => "recorded" } ["ok" => true],
    Refused { error: &'a str => "error" } ["ok" => false, "recorded" => false]
});

impl Serialize for super::BootMilestoneReportResult {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let reply = match (self.ok, self.recorded, self.error.as_deref()) {
            (true, recorded, None) => Boot::Accepted { recorded },
            (false, false, Some(error)) => Boot::Refused { error },
            _ => return Err(serde::ser::Error::custom("inconsistent boot receipt")),
        };
        reply.serialize(serializer)
    }
}
