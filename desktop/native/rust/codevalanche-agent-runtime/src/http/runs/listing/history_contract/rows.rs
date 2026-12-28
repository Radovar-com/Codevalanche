//! An old cache may contain incomplete rows, extensions and escaped UTF-16.
//! Re-emit members in their original order, including damaged values: only
//! Studio can mark the page incomplete while retaining its valid neighbours.
use crate::http::runs::action_reply::{member, Field};
use serde::{ser::SerializeMap, Serialize, Serializer};
use serde_json::{json, Value};

trait BorrowField<'a>: Field + Sized {
    fn read(value: &'a Value) -> Option<Self>;
}

impl<'a> BorrowField<'a> for &'a str {
    fn read(value: &'a Value) -> Option<Self> {
        value.as_str()
    }
}

impl BorrowField<'_> for bool {
    fn read(value: &Value) -> Option<Self> {
        value.as_bool()
    }
}

#[derive(Serialize)]
struct NonBlank<'a>(&'a str);

impl<'a> BorrowField<'a> for NonBlank<'a> {
    fn read(value: &'a Value) -> Option<Self> {
        value.as_str().filter(|s| !s.trim().is_empty()).map(Self)
    }
}

impl Field for NonBlank<'_> {
    fn schema() -> Value {
        json!({"type": "string", "minLength": 1})
    }
}

#[derive(Serialize)]
struct NullableText<'a>(Option<&'a str>);

impl<'a> BorrowField<'a> for NullableText<'a> {
    fn read(value: &'a Value) -> Option<Self> {
        if value.is_null() { Some(Self(None)) } else { value.as_str().map(|s| Self(Some(s))) }
    }
}

impl Field for NullableText<'_> {
    fn schema() -> Value {
        json!({"type": ["string", "null"]})
    }
}

#[derive(Serialize)]
struct Count(u64);

impl BorrowField<'_> for Count {
    fn read(value: &Value) -> Option<Self> {
        value.as_u64().map(Self)
    }
}

impl Field for Count {
    fn schema() -> Value {
        json!({"type": "integer", "minimum": 0})
    }
}

impl<'a, T: BorrowField<'a>> BorrowField<'a> for Option<T> {
    fn read(value: &'a Value) -> Option<Self> {
        if value.is_null() { Some(None) } else { T::read(value).map(Some) }
    }
}

macro_rules! labels {
    ($name:ident, $($label:literal),+ $(,)?) => {
        #[derive(Serialize)]
        struct $name<'a>(&'a str);

        impl<'a> BorrowField<'a> for $name<'a> {
            fn read(value: &'a Value) -> Option<Self> {
                value.as_str().filter(|s| matches!(*s, $($label)|+)).map(Self)
            }
        }

        impl Field for $name<'_> {
            fn schema() -> Value {
                json!({"type": "string", "enum": [$($label),+]})
            }
        }
    };
}

labels!(Proof, "verified", "verified-with-waiver", "partial", "failed", "empty");
labels!(Decision, "applied", "rejected", "cancelled", "blocked", "failed");
labels!(TaskState, "pending", "in_progress", "done");

macro_rules! object {
    ($name:ident<$lt:lifetime>, [$($required:literal),*], { $($key:literal: $ty:ty),+ $(,)? }) => {
        struct $name<$lt>(&$lt Value);

        impl<$lt> BorrowField<$lt> for $name<$lt> {
            fn read(value: &$lt Value) -> Option<Self> {
                value.is_object().then_some(Self(value))
            }
        }

        impl<$lt> Serialize for $name<$lt> {
            fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                let Some(fields) = self.0.as_object() else {
                    return self.0.serialize(serializer);
                };
                let mut map = serializer.serialize_map(Some(fields.len()))?;
                for (key, value) in fields {
                    match key.as_str() {
                        $($key => if let Some(field) = <$ty as BorrowField<$lt>>::read(value) {
                            member(&mut map, $key, &field)?;
                            continue;
                        },)+
                        _ => {}
                    }
                    map.serialize_entry(key, value)?;
                }
                map.end()
            }
        }

        impl<$lt> Field for $name<$lt> {
            fn schema() -> Value {
                json!({"type": "object", "required": [$($required),*],
                       "properties": {$($key: <$ty>::schema()),+}, "additionalProperties": true})
            }
        }
    };
}

macro_rules! objects {
    ($name:ident, $item:ident) => {
        struct $name<'a>(&'a [Value]);

        impl<'a> BorrowField<'a> for $name<'a> {
            fn read(value: &'a Value) -> Option<Self> {
                value.as_array().map(|items| Self(items))
            }
        }

        impl Serialize for $name<'_> {
            fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                serializer.collect_seq(self.0.iter().map($item))
            }
        }

        impl Field for $name<'_> {
            fn schema() -> Value {
                json!({"type": "array", "items": $item::schema()})
            }
        }
    };
}

object!(Counts<'a>, ["verified", "unverified", "unknown", "failed", "waived"], {
    "verified": Count, "unverified": Count, "unknown": Count, "failed": Count, "waived": Count,
});
object!(Task<'a>, ["id", "title", "state"], {
    "id": &'a str, "title": &'a str, "state": TaskState<'a>,
});
object!(Attachment<'a>, ["id", "batchId"], {
    "id": NonBlank<'a>, "batchId": NonBlank<'a>,
});
objects!(Tasks, Task);
objects!(Attachments, Attachment);

object!(Row<'a>, ["runId"], {
    "runId": NonBlank<'a>,
    "status": NullableText<'a>,
    "workspaceId": NullableText<'a>,
    "conversationId": NullableText<'a>,
    "workspaceRoot": NullableText<'a>,
    "workspaceRootRef": NullableText<'a>,
    "summary": &'a str,
    "durationMs": Option<Count>,
    "engineLabel": NullableText<'a>,
    "proofCardStatus": Proof<'a>,
    "proofVerified": bool,
    "proofClaimCounts": Counts<'a>,
    "changedPathCount": Count,
    "diffDecisionResult": Option<Decision<'a>>,
    "eventCount": Count,
    "lastSeq": Count,
    "lastTs": &'a str,
    "tasks": Tasks<'a>,
    "nativeRunStatus": &'a str,
    "confirmedAttachments": Attachments<'a>,
});

pub(super) struct Rows<'a>(pub(super) &'a [Value]);

impl Serialize for Rows<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_seq(self.0.iter().map(Row))
    }
}

impl Field for Rows<'_> {
    fn schema() -> Value {
        json!({"type": "array", "items": Row::schema()})
    }
}
