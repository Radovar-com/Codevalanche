//! The GET and POST response keeps the ordered JavaScript encoder. Its catalog rows
//! are the original document, independent of the runtime capability flags.
use super::{answer, ExtensionResponse, J};

const OK: u16 = 200;
const UNAVAILABLE: u16 = 503;
const STATES: &[&str] = &["live", "cached", "unavailable"];

trait Field {
    fn write(self) -> J;
}

impl Field for String {
    fn write(self) -> J { J::Str(self) }
}
impl Field for f64 {
    fn write(self) -> J { J::Num(self) }
}
impl Field for bool {
    fn write(self) -> J { J::Bool(self) }
}
impl<T: Field> Field for Option<T> {
    fn write(self) -> J { self.map_or(J::Null, Field::write) }
}
impl Field for Vec<J> {
    fn write(self) -> J { J::Arr(self) }
}

macro_rules! record {
    ($name:ident { $($member:ident : $ty:ty => $key:literal,)+ }) => {
        struct $name { $($member: $ty,)+ }
        impl Field for $name {
            fn write(self) -> J {
                J::Obj(vec![$(($key.into(), self.$member.write())),+])
            }
        }
    };
}

record! { Registry {
    state: String => "state",
    entries: Vec<J> => "entries",
    source: String => "source",
    fetched_at: Option<f64> => "fetchedAt",
    age_ms: Option<f64> => "ageMs",
    revision: Option<String> => "revision",
} }

record! { Runtime {
    platform: String => "platform",
    arch: String => "arch",
    npx: bool => "npx",
    uvx: bool => "uvx",
} }

record! { Snapshot {
    ok: bool => "ok",
    registry: Registry => "registry",
    runtime: Runtime => "runtime",
} }

record! { Failure {
    ok: bool => "ok",
    error: String => "error",
} }

pub(super) fn unavailable() -> ExtensionResponse {
    answer(UNAVAILABLE, &Failure { ok: false, error: "acp_registry_unavailable".into() }.write())
}

// Only move a recognized six-field document. A later owner can extend it;
// the existing transport then forwards the entire object without truncation.
fn registry(value: &mut J) -> Option<Registry> {
    let J::Obj(fields) = value else { return None };
    let [(a, J::Str(state)), (b, J::Arr(entries)), (c, J::Str(source)),
        (d, fetched_at), (e, age_ms), (f, revision)] = fields.as_mut_slice() else { return None };
    if [a.as_str(), b.as_str(), c.as_str(), d.as_str(), e.as_str(), f.as_str()]
        != ["state", "entries", "source", "fetchedAt", "ageMs", "revision"]
        || !STATES.contains(&state.as_str())
    {
        return None;
    }
    let time = |v: &J| match v { J::Num(n) => Some(Some(*n)), J::Null => Some(None), _ => None };
    let fetched_at = time(fetched_at)?;
    let age_ms = time(age_ms)?;
    let revision = match revision {
        J::Str(s) => Some(std::mem::take(s)),
        J::Null => None,
        _ => return None,
    };
    Some(Registry {
        state: std::mem::take(state),
        entries: std::mem::take(entries),
        source: std::mem::take(source),
        fetched_at,
        age_ms,
        revision,
    })
}

pub(super) fn snapshot(
    value: &mut J, platform: &str, arch: &str, npx: bool, uvx: bool,
) -> Option<ExtensionResponse> {
    let registry = registry(value)?;
    let runtime = Runtime { platform: platform.into(), arch: arch.into(), npx, uvx };
    Some(answer(OK, &Snapshot { ok: true, registry, runtime }.write()))
}
