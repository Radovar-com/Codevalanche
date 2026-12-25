//! Which of two saves of the same value is the newer one.
//!
//! A page that closes sends its last change without waiting for the save before
//! it, so the two can arrive in either order. Each save therefore says who
//! numbers the changes (`writer`, shared by the windows of one installation)
//! and the number of each value it carries. The last number applied is kept in
//! memory only: a save still on its way does not outlive this process.

use super::*;
use std::path::PathBuf;

pub(super) const FIELD: &str = "writeOrder";
/// Past this the oldest saves on their way are long gone.
const MAX_KEYS: usize = 4_000;
const MAX_NAME_UNITS: usize = 2_000;

pub(super) type Applied = HashMap<(PathBuf, JsString, JsString, JsString), (JsString, f64)>;

pub(super) struct Profile<'a> {
    pub root: &'a Path,
    pub tenant: &'a [u16],
    pub user: &'a [u16],
}

/// The numbers one save carries. A save without them, or with ones this build
/// cannot read, is applied in the order it arrives.
pub(super) struct WriteOrder {
    writer: JsString,
    revisions: Vec<(JsString, f64)>,
}

impl WriteOrder {
    pub(super) fn read(raw: &J) -> Self {
        let order = raw.get(FIELD);
        let writer = match order.and_then(|order| order.get("writer")) {
            Some(J::String(writer)) if writer.len() <= MAX_NAME_UNITS => writer.clone(),
            _ => JsString::new(),
        };
        let revisions = match order.and_then(|order| order.get("revisions")) {
            Some(J::Object(entries)) if !writer.is_empty() => entries
                .iter()
                .filter_map(|(name, value)| match value {
                    J::Number(value) if value.is_finite() && name.len() <= MAX_NAME_UNITS => {
                        Some((name.clone(), *value))
                    }
                    _ => None,
                })
                .collect(),
            _ => Vec::new(),
        };
        Self { writer, revisions }
    }

    /// The values a newer save of the same writer has already replaced.
    /// Called under the document's lease, like `applied`.
    pub(super) fn superseded(&self, profile: &Profile<'_>) -> HashSet<JsString> {
        let applied = lock();
        self.revisions
            .iter()
            .filter(|(name, revision)| {
                applied
                    .get(&profile.key(name))
                    .is_some_and(|(writer, last)| *writer == self.writer && last > revision)
            })
            .map(|(name, _)| name.clone())
            .collect()
    }

    pub(super) fn applied(&self, profile: &Profile<'_>, superseded: &HashSet<JsString>) {
        let mut applied = lock();
        if applied.len() + self.revisions.len() > MAX_KEYS {
            applied.clear();
        }
        for (name, revision) in &self.revisions {
            if !superseded.contains(name) {
                applied.insert(profile.key(name), (self.writer.clone(), *revision));
            }
        }
    }
}

impl Profile<'_> {
    fn key(&self, name: &JsString) -> (PathBuf, JsString, JsString, JsString) {
        (self.root.to_path_buf(), self.tenant.to_vec(), self.user.to_vec(), name.clone())
    }
}

fn lock() -> std::sync::MutexGuard<'static, Applied> {
    read_cache::applied()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// The save without the values in `superseded`. A field, or the preferences
/// themselves, left with nothing is taken out.
pub(super) fn without(patch: &J, superseded: &HashSet<JsString>) -> J {
    let J::Object(fields) = patch else {
        return patch.clone();
    };
    let kept = fields.iter().filter_map(|(name, value)| match value {
        J::Object(entries) if *name == units("rendererPreferences") => {
            let entries: Vec<_> = entries
                .iter()
                .filter(|(key, _)| !superseded.contains(key))
                .cloned()
                .collect();
            (!entries.is_empty()).then(|| (name.clone(), J::Object(entries)))
        }
        _ => (!superseded.contains(name)).then(|| (name.clone(), js_json::deep_clone(value))),
    });
    J::Object(kept.collect())
}
