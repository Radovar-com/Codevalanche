//! Voice owns a different HTTP response type from agent-runtime. Keep the
//! route marker, serialized members and Cargo projection together here.
use crate::http::Response;
use serde::{ser::SerializeMap, Deserialize, Serialize, Serializer};
use serde_json::{json, Value};

#[cfg(test)]
#[path = "replies/probe_tests.rs"]
mod probe;

trait Field: Serialize {
    #[cfg(test)]
    fn schema() -> Value;
}

macro_rules! scalar {
    ($($t:ty => $kind:literal),+ $(,)?) => {$(
        impl Field for $t {
            #[cfg(test)]
            fn schema() -> Value { json!({"type":$kind}) }
        }
    )+};
}
scalar!(String => "string", bool => "boolean", u64 => "integer", u32 => "integer",
        usize => "integer", f32 => "number", f64 => "number", serde_json::Number => "number",
        () => "null", serde_json::Map<String, Value> => "object");

impl<T: Field> Field for Vec<T> {
    #[cfg(test)]
    fn schema() -> Value {
        json!({"type":"array","items":T::schema()})
    }
}
impl<T: Field> Field for Option<T> {
    #[cfg(test)]
    fn schema() -> Value {
        json!({"anyOf":[T::schema(),{"type":"null"}]})
    }
}

pub struct Flag<const B: bool>;
impl<const B: bool> Serialize for Flag<B> {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_bool(B)
    }
}
impl<'de, const B: bool> Deserialize<'de> for Flag<B> {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        if bool::deserialize(d)? == B {
            Ok(Self)
        } else {
            Err(serde::de::Error::custom("unexpected voice flag"))
        }
    }
}
impl<const B: bool> Field for Flag<B> {
    #[cfg(test)]
    fn schema() -> Value {
        json!({"const":B})
    }
}

fn member<M: SerializeMap, T: Field>(
    map: &mut M,
    key: &'static str,
    value: &T,
) -> Result<(), M::Error> {
    #[cfg(test)]
    match probe::writing() {
        Some(probe::Fault::Rename) => return map.serialize_entry("_unexpected", value),
        Some(probe::Fault::Omit) => return Ok(()),
        Some(probe::Fault::Type) => {
            if probe::accepts(&T::schema(), &json!(17)) {
                return map.serialize_entry(key, &false);
            }
            return map.serialize_entry(key, &17_i32);
        }
        None => {}
    }
    map.serialize_entry(key, value)
}

// Required nullable fields must still be present on the engine/dialogue
// projections. Only the optional section permits omission.
fn required<'de, T: Deserialize<'de>, D: serde::Deserializer<'de>>(d: D) -> Result<T, D::Error> {
    T::deserialize(d)
}

macro_rules! record {
    ($name:ident { $($f:ident: $t:ty => $key:literal,)+ }
        $(optional { $($o:ident: $u:ty => $extra:literal,)+ })?) => {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        pub struct $name {
            $(#[serde(rename = $key, deserialize_with = "required")] pub $f: $t,)+
            $($(#[serde(rename = $extra)] pub $o: Option<$u>,)+)?
        }
        impl Serialize for $name {
            fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
                let mut map = s.serialize_map(None)?;
                $(member(&mut map, $key, &self.$f)?;)+
                $($(if let Some(value) = &self.$o { member(&mut map, $extra, value)?; })+)?
                map.end()
            }
        }
        impl Field for $name {
            #[cfg(test)]
            fn schema() -> Value {
                json!({"type":"object","additionalProperties":false,
                    "required":[$($key),+],
                    "properties":{ $($key: <$t as Field>::schema(),)+ $($($extra: <$u as Field>::schema(),)+)? }
                })
            }
        }
    };
}

macro_rules! choices {
    ($name:ident { $($case:ident => $wire:literal,)+ }) => {
        #[derive(Serialize, Deserialize)]
        pub enum $name { $(#[serde(rename = $wire)] $case,)+ }
        impl $name {
            pub const fn as_str(&self) -> &'static str { match self { $(Self::$case => $wire,)+ } }
        }
        impl Field for $name {
            #[cfg(test)]
            fn schema() -> Value { json!({"type":"string","enum":[$($wire),+]}) }
        }
    };
}

// A closed enum is both the local operation marker and the only input
// accepted by its writer. GET cannot accidentally send a POST-only receipt.
macro_rules! replies {
    ($name:ident { $($case:ident($body:ident),)+ }) => {
        #[derive(Serialize)]
        #[serde(untagged)]
        pub enum $name { $($case($body),)+ }
        impl Field for $name {
            #[cfg(test)]
            fn schema() -> Value { json!({"oneOf":[$($body::schema()),+]}) }
        }
    };
}

macro_rules! http {
    ($name:ident, $cache:literal, { $($case:ident($body:ident),)+ }) => {
        replies!($name { $($case($body),)+ });
        impl $name {
            pub(in crate::voice) const CACHE: &'static str = $cache;
            pub(in crate::voice) fn send(self, status: u16) -> crate::Result<Response> {
                #[cfg(test)]
                let status = probe::status(status);
                let mut reply = Response::json(status, &serde_json::to_value(self)?)?;
                reply.headers.insert("cache-control".into(), Self::CACHE.into());
                Ok(reply)
            }
        }
    };
}

record!(Failure { ok: Flag<false> => "ok", error: String => "error", });
impl Failure {
    pub(super) fn new(error: &str) -> Self {
        Self {
            ok: Flag,
            error: error.into(),
        }
    }
}
record!(Ack { ok: Flag<true> => "ok", });
record!(Focus { ok: Flag<true> => "ok", supported: bool => "supported", });
record!(Score {
    ok: Flag<true> => "ok", sequence: u64 => "sequence", probability: Option<f64> => "probability",
});
record!(Silent { ok: Flag<true> => "ok", speech_ms: u32 => "speechMs", embedding: () => "embedding", });
record!(Print {
    ok: Flag<true> => "ok", speech_ms: u32 => "speechMs", level: f32 => "level", embedding: Vec<f32> => "embedding",
});
http!(Activity, "no-store, max-age=0", {
    Close(Ack), Focus(Focus), Analyze(Score), Silent(Silent), Print(Print), Failed(Failure),
});

record!(NaturalVoice {
    id: String => "id", display_name: String => "displayName", language: String => "language",
});
record!(NaturalStatus {
    ok: Flag<true> => "ok", state: String => "state", downloaded_bytes: u64 => "downloadedBytes",
    total_bytes: u64 => "totalBytes", error: Option<String> => "error", voices: Vec<NaturalVoice> => "voices",
});
http!(SynthesisGet, "no-store", { Status(NaturalStatus), Failed(Failure), });
http!(SynthesisPost, "no-store", { Status(NaturalStatus), Warm(Ack), Failed(Failure), });
impl SynthesisPost {
    pub(super) const AUDIO: &'static str = "audio/wav";
    pub(super) fn wav(bytes: Vec<u8>) -> Response {
        let status = 200;
        #[cfg(test)]
        let status = probe::status(status);
        let mut result = Response::bytes(status, bytes, Self::AUDIO).no_store();
        result
            .headers
            .insert("content-length".into(), result.body.len().to_string());
        result
    }
}

record!(Available {
    ok: Flag<true> => "ok", available: Flag<true> => "available", engine: String => "engine",
    provider_id: Option<String> => "providerId", label: String => "label",
    destination: Option<String> => "destination", starts_on_demand: bool => "startsOnDemand",
} optional { raw_wav: bool => "rawWav", });
record!(Unavailable {
    ok: Flag<true> => "ok", available: Flag<false> => "available", engine: () => "engine",
    label: () => "label", destination: () => "destination", reason: String => "reason",
    reason_code: Option<String> => "reasonCode",
});
replies!(Availability { Yes(Available), No(Unavailable), });
record!(Warm { ok: Flag<true> => "ok", warm: Flag<true> => "warm", engine: String => "engine", });
record!(Cold {
    ok: Flag<false> => "ok", warm: Flag<false> => "warm", error: String => "error", reason: String => "reason",
});
record!(TimedText { start_ms: u32 => "startMs", end_ms: u32 => "endMs", text: String => "text", });
record!(Transcript {
    ok: Flag<true> => "ok", text: String => "text", detected_language: Option<String> => "detectedLanguage",
    engine: String => "engine",
} optional {
    confidence: f64 => "detectedLanguageConfidence", no_speech: f64 => "noSpeechProbability",
    avg_logprob: f64 => "avgLogprob", processing_ms: u64 => "processingMs",
    segments: Vec<TimedText> => "segments", words: Vec<TimedText> => "words",
});
record!(Refused { ok: Flag<false> => "ok", error: String => "error", } optional { reason: String => "reason", });
http!(TranscribeGet, "no-store, max-age=0", { Probe(Availability), });
http!(TranscribePost, "no-store, max-age=0", {
    Probe(Availability), Warm(Warm), Cold(Cold), Words(Transcript), Failed(Refused),
});

mod projections;
pub use projections::*;
mod synthesis;
pub use synthesis::*;
