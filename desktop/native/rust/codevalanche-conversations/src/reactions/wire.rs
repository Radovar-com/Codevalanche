//! HTTP-only projection. Keep the document's serde implementation independent.
use super::Reaction;
use crate::{http::Response, Result};
use serde::{ser::SerializeMap, Serialize, Serializer};

#[cfg(test)]
mod tests;

pub(crate) enum Method {
    Get,
    Patch,
}

impl Method {
    pub(crate) fn reply(&self, rows: &[Reaction]) -> Result<Response> {
        let response = Response::json(200, &Reply(rows))?;
        Ok(match self {
            Self::Get => response.no_store(),
            Self::Patch => response,
        })
    }
}

trait Field: Serialize {
    #[cfg(test)]
    fn schema() -> serde_json::Value;
}

macro_rules! field {
    ($ty:ty, $shape:expr) => {
        impl Field for $ty {
            #[cfg(test)]
            fn schema() -> serde_json::Value { $shape }
        }
    };
}

field!(bool, serde_json::json!("boolean"));
field!(String, serde_json::json!("string"));
field!(super::By, serde_json::json!([super::By::User, super::By::Agent]));
field!(Rows<'_>, serde_json::json!("array"));

fn member<M: SerializeMap, T: Field>(
    map: &mut M, key: &'static str, value: &T,
) -> std::result::Result<(), M::Error> {
    #[cfg(test)]
    match tests::writing(key, T::schema()) {
        Some(tests::Fault::Rename) => return map.serialize_entry("_unexpected", value),
        Some(tests::Fault::Omit) => return Ok(()),
        Some(tests::Fault::Type) => return map.serialize_entry(key, &17_u8),
        None => {}
    }
    map.serialize_entry(key, value)
}

struct Reply<'a>(&'a [Reaction]);
struct Rows<'a>(&'a [Reaction]);
struct Row<'a>(&'a Reaction);

impl Serialize for Reply<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(None)?;
        member(&mut map, "ok", &true)?;
        member(&mut map, "reactions", &Rows(self.0))?;
        map.end()
    }
}

impl Serialize for Rows<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        serializer.collect_seq(self.0.iter().map(Row))
    }
}

impl Serialize for Row<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        let Reaction { target, emoji, by, at, excerpt, told_run_id } = self.0;
        let mut map = serializer.serialize_map(None)?;
        member(&mut map, "target", target)?;
        member(&mut map, "emoji", emoji)?;
        member(&mut map, "by", by)?;
        member(&mut map, "at", at)?;
        if !excerpt.is_empty() { member(&mut map, "excerpt", excerpt)?; }
        if let Some(run) = told_run_id { member(&mut map, "toldRunId", run)?; }
        map.end()
    }
}
