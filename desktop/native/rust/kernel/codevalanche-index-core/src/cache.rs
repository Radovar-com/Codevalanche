//! The memo cache: a derived answer survives only while its inputs still have
//! the identity they had when it was computed.
//!
//! This module is where the crate's staleness rule is actually implemented.
//! Every entry records the [`FileIdentity`] of every file it was derived from,
//! and every lookup re-checks all of them against a live [`Catalog`]. There is
//! no TTL, no generation number a caller could forget to bump, and no "assume
//! fresh for the rest of this turn". The only thing that makes an answer
//! servable is that its inputs still look the way they did — a timer-based
//! cache in a coding agent produces an edit applied to a file the agent
//! believes has different content, and that bug cannot be tuned away, only
//! made unrepresentable.
//!
//! Two consequences to know before using this:
//!
//! * A lookup that finds a changed input **drops** the entry instead of
//!   returning it with a warning attached. A stale answer that stays reachable
//!   is a stale answer that eventually gets served.
//! * A hit does not prove digests matched. When either side lacks a digest the
//!   check falls back to size and mtime; [`MemoCache::get`] says exactly when.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::catalog::{Catalog, CatalogDelta, FileIdentity};
use crate::error::{IndexError, IndexResult};
use crate::limits::IndexLimits;

/// Bytes charged for one recorded input on top of its path length: the
/// identity struct plus room for a 64-character digest.
///
/// Without it a memo holding ten thousand inputs and a two-byte value would be
/// accounted as two bytes, and `max_cache_bytes` would bound nothing that
/// actually consumes memory.
const INPUT_OVERHEAD_BYTES: u64 = 96;

/// The identifier a memo is stored under.
///
/// Built from a namespace and a discriminator rather than a single string
/// because the two come from different places — the namespace from the code
/// doing the memoizing, the discriminator from the request — and a naive
/// `format!("{namespace}:{discriminator}")` lets `("grep:rs", "foo")` and
/// `("grep", "rs:foo")` collide. A collision here does not lose an answer, it
/// serves one question's answer to a different question.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct CacheKey {
    raw: String,
}

impl CacheKey {
    /// Builds a key whose two halves cannot be confused for one another: the
    /// namespace is length-prefixed, so no choice of separator inside either
    /// half can make two different pairs produce the same key.
    pub fn new(namespace: &str, discriminator: &str) -> Self {
        Self { raw: format!("{}:{namespace}:{discriminator}", namespace.len()) }
    }

    /// The flat form, for map lookups, logs, and persistence. Opaque on
    /// purpose: callers that parse it back apart will be broken by any future
    /// change to the encoding.
    pub fn as_str(&self) -> &str {
        &self.raw
    }
}

/// One memoized answer together with the exact inputs it was derived from.
///
/// `inputs` is a `BTreeMap` so the re-check runs in path order: when several
/// inputs changed at once, the reported reason names the same one on every
/// run instead of whichever the hasher happened to yield first.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheEntry {
    pub key: String,
    pub value: Value,
    pub inputs: BTreeMap<String, FileIdentity>,
    /// Accounted size of this entry, the unit `max_cache_bytes` is spent in.
    pub bytes: u64,
    /// Access counter at the last store or hit. Monotonic and clock-free, so
    /// eviction order is reproducible in a test instead of depending on how
    /// fast the machine ran.
    pub stored_seq: u64,
}

/// What a lookup found.
///
/// `Stale` is distinct from `Miss` because the two mean different things to a
/// caller measuring cache health: a miss says the answer was never computed, a
/// stale says the world moved. Collapsing them hides an input churning far
/// faster than the memo it feeds.
///
/// Adjacently tagged rather than internally tagged: an internally tagged enum
/// refuses a newtype variant that is not a map, which would turn a perfectly
/// good cached number or string into a serialization failure at the boundary.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "lookup", content = "value", rename_all = "camelCase")]
pub enum CacheLookup {
    /// Every recorded input still matches. The value is cloned out; the entry
    /// stays cached.
    Hit(Value),
    /// An input moved. `reason` names the path so a human reading a log can
    /// see which file keeps invalidating the work.
    Stale { reason: String },
    /// Nothing was ever stored under this key.
    Miss,
}

/// Cache counters, for deciding whether a memo is earning its memory.
///
/// `entries` and `bytes` are the current contents; `hits`, `misses`, `stale`,
/// and `evicted` are cumulative since construction or the last
/// [`MemoCache::clear`]. Cumulative on purpose: a hit rate sampled over a
/// window that resets itself is a number nobody can compare across runs.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheStats {
    pub entries: usize,
    pub bytes: u64,
    pub hits: u64,
    pub misses: u64,
    pub stale: u64,
    pub evicted: u64,
}

/// A bounded, identity-invalidated store of derived answers.
///
/// Entries live in a `BTreeMap` and eviction picks the lowest `stored_seq`
/// found while iterating it. Both halves of that sentence matter: a `HashMap`
/// would make "which entry got evicted" depend on hash seeding, and a
/// wall-clock timestamp would make it depend on timer resolution. With a
/// counter over an ordered map, the same sequence of calls evicts the same
/// entry on every machine and every run.
#[derive(Debug, Clone)]
pub struct MemoCache {
    limits: IndexLimits,
    entries: BTreeMap<String, CacheEntry>,
    seq: u64,
    bytes: u64,
    hits: u64,
    misses: u64,
    stale: u64,
    evicted: u64,
}

impl MemoCache {
    /// Creates an empty cache bounded by `limits.max_cache_entries` and
    /// `limits.max_cache_bytes`.
    pub fn new(limits: IndexLimits) -> Self {
        Self {
            limits,
            entries: BTreeMap::new(),
            seq: 0,
            bytes: 0,
            hits: 0,
            misses: 0,
            stale: 0,
            evicted: 0,
        }
    }

    /// Looks the key up and re-verifies **every** recorded input against
    /// `catalog` before serving anything.
    ///
    /// An input missing from the catalog, or present with a different
    /// identity, makes the entry stale: it is removed and the reason names the
    /// path. Nothing is served on the way out — a stale entry is dropped, not
    /// returned with a caveat.
    ///
    /// What a `Hit` does and does not prove: when both the recorded identity
    /// and the catalog's carry a digest, the comparison is exact. When either
    /// side has no digest — a file too large to hash, or a metadata-only
    /// catalog — the check falls back to size and mtime, which a filesystem
    /// with coarse mtime resolution can defeat with a same-size edit. So a hit
    /// means "the strongest evidence available says unchanged", not "the
    /// digests matched". Callers that need certainty must build the catalog
    /// with digests; there is no flag here that can conjure one.
    ///
    /// This is deliberately laxer than [`Catalog::delta_to`], which counts a
    /// lost digest as a change. Applying that rule here would miss on every
    /// entry of a metadata-only catalog and turn the cache off silently.
    pub fn get(&mut self, key: &CacheKey, catalog: &Catalog) -> CacheLookup {
        let Some(entry) = self.entries.get(key.as_str()) else {
            self.misses += 1;
            return CacheLookup::Miss;
        };
        let staleness = first_stale_input(&entry.inputs, catalog);

        if let Some(reason) = staleness {
            self.remove_key(key.as_str());
            self.stale += 1;
            return CacheLookup::Stale { reason };
        }

        self.seq += 1;
        let seq = self.seq;
        let entry = self.entries.get_mut(key.as_str()).expect("entry was present a moment ago");
        entry.stored_seq = seq;
        let value = entry.value.clone();
        self.hits += 1;
        CacheLookup::Hit(value)
    }

    /// Stores an answer against the inputs it was derived from, evicting
    /// least-recently-used entries until it fits.
    ///
    /// An entry larger on its own than `max_cache_bytes` is refused with
    /// [`IndexErrorCode::LimitExceeded`] instead of emptying the cache to make
    /// room: evicting everything for a payload that still will not fit trades
    /// a whole working set for nothing. A cache configured to hold zero
    /// entries refuses for the same reason — there is no eviction that makes
    /// room in it.
    ///
    /// Storing over an existing key replaces it rather than evicting it, so
    /// the eviction counter keeps meaning "work thrown away under pressure".
    /// A refusal still drops any entry already held under this key: the caller
    /// has just said that answer is superseded, and serving a superseded
    /// answer is the failure this crate exists to prevent.
    ///
    /// [`IndexErrorCode::LimitExceeded`]: crate::error::IndexErrorCode::LimitExceeded
    pub fn put(
        &mut self,
        key: CacheKey,
        value: Value,
        inputs: BTreeMap<String, FileIdentity>,
    ) -> IndexResult<()> {
        let bytes = measure(key.as_str(), &value, &inputs);

        if self.limits.max_cache_entries == 0 {
            self.remove_key(key.as_str());
            return Err(IndexError::limit_exceeded(
                "memo cache is configured to hold zero entries",
            ));
        }
        if bytes > self.limits.max_cache_bytes {
            self.remove_key(key.as_str());
            return Err(IndexError::limit_exceeded(format!(
                "memo entry for '{}' is {bytes} bytes, cache byte limit is {}",
                key.as_str(),
                self.limits.max_cache_bytes
            )));
        }

        self.remove_key(key.as_str());
        while self.entries.len() + 1 > self.limits.max_cache_entries
            || self.bytes.saturating_add(bytes) > self.limits.max_cache_bytes
        {
            if !self.evict_least_recently_used() {
                break;
            }
        }

        self.seq += 1;
        let entry =
            CacheEntry { key: key.as_str().to_owned(), value, inputs, bytes, stored_seq: self.seq };
        self.bytes = self.bytes.saturating_add(bytes);
        self.entries.insert(entry.key.clone(), entry);
        Ok(())
    }

    /// Drops every entry that lists `path` among its inputs and reports how
    /// many went.
    ///
    /// For the caller that already knows a file changed — a watcher event, a
    /// write it just performed — and should not have to build a catalog to say
    /// so. The count is the honest answer to "did that write matter?".
    pub fn invalidate(&mut self, path: &str) -> usize {
        let doomed: Vec<String> = self
            .entries
            .values()
            .filter(|entry| entry.inputs.contains_key(path))
            .map(|entry| entry.key.clone())
            .collect();
        for key in &doomed {
            self.remove_key(key);
        }
        doomed.len()
    }

    /// Drops every entry touched by any path in `delta` and reports how many
    /// entries went — not how many paths matched.
    ///
    /// An entry that reads three changed files is one wasted memo, not three;
    /// counting per path would inflate the number a caller uses to decide
    /// whether an incremental pass was worth it.
    pub fn invalidate_delta(&mut self, delta: &CatalogDelta) -> usize {
        let touched: BTreeSet<&str> = delta.touched_paths().into_iter().collect();
        if touched.is_empty() {
            return 0;
        }
        let doomed: Vec<String> = self
            .entries
            .values()
            .filter(|entry| entry.inputs.keys().any(|path| touched.contains(path.as_str())))
            .map(|entry| entry.key.clone())
            .collect();
        for key in &doomed {
            self.remove_key(key);
        }
        doomed.len()
    }

    /// Empties the cache and resets every counter, including the access
    /// sequence.
    ///
    /// The counter reset is what makes a cleared cache indistinguishable from
    /// a new one, so a test that clears between cases proves the same thing as
    /// a test that constructs a fresh cache.
    pub fn clear(&mut self) {
        self.entries.clear();
        self.seq = 0;
        self.bytes = 0;
        self.hits = 0;
        self.misses = 0;
        self.stale = 0;
        self.evicted = 0;
    }

    /// A snapshot of the counters. Cheap; safe to call on every request.
    pub fn stats(&self) -> CacheStats {
        CacheStats {
            entries: self.entries.len(),
            bytes: self.bytes,
            hits: self.hits,
            misses: self.misses,
            stale: self.stale,
            evicted: self.evicted,
        }
    }

    /// How many answers are currently held.
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    /// True when nothing is held — after construction, after [`Self::clear`],
    /// or after invalidation took everything.
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// Removes a key and returns its accounted bytes to the budget. Not an
    /// eviction: callers that are evicting bump the counter themselves.
    fn remove_key(&mut self, key: &str) -> bool {
        match self.entries.remove(key) {
            Some(entry) => {
                self.bytes = self.bytes.saturating_sub(entry.bytes);
                true
            }
            None => false,
        }
    }

    /// Evicts the entry with the lowest access sequence. `min_by_key` keeps
    /// the first minimum and the map iterates in key order, so a tie between
    /// two never-read entries resolves the same way every run.
    fn evict_least_recently_used(&mut self) -> bool {
        let victim = self
            .entries
            .values()
            .min_by_key(|entry| entry.stored_seq)
            .map(|entry| entry.key.clone());
        match victim {
            Some(key) => {
                self.remove_key(&key);
                self.evicted += 1;
                true
            }
            None => false,
        }
    }
}

/// The first input, in path order, that no longer matches the catalog.
fn first_stale_input(inputs: &BTreeMap<String, FileIdentity>, catalog: &Catalog) -> Option<String> {
    for (path, recorded) in inputs {
        let Some(current) = catalog.get(path) else {
            return Some(format!("input '{path}' is no longer in the catalog"));
        };
        match recorded.certainly_matches(&current.identity) {
            Some(true) => {}
            Some(false) => {
                return Some(format!("input '{path}' changed: content digest differs"));
            }
            None => {
                if !recorded.probably_matches(&current.identity) {
                    return Some(format!(
                        "input '{path}' changed: size or mtime differs and no digest was \
                         available on both sides"
                    ));
                }
            }
        }
    }
    None
}

/// The accounted size of an entry: its payload, its key, and its inputs.
///
/// Walked with an explicit stack rather than recursion, and measured rather
/// than serialized. Recursion would let a deeply nested memo value blow the
/// stack while merely being weighed, and `serde_json::to_vec(..).len()` would
/// allocate a second full copy of the very payload the byte cap exists to
/// bound. The result is also independent of serde's formatting, which keeps
/// the eviction point identical across serde versions.
fn measure(key: &str, value: &Value, inputs: &BTreeMap<String, FileIdentity>) -> u64 {
    let mut total = key.len() as u64;
    for path in inputs.keys() {
        total = total.saturating_add(path.len() as u64).saturating_add(INPUT_OVERHEAD_BYTES);
    }

    let mut stack = vec![value];
    while let Some(node) = stack.pop() {
        let node_bytes = match node {
            Value::Null => 4,
            Value::Bool(_) => 5,
            Value::Number(number) => number.to_string().len() as u64,
            Value::String(text) => text.len() as u64 + 2,
            Value::Array(items) => {
                stack.extend(items.iter());
                items.len().saturating_sub(1) as u64 + 2
            }
            Value::Object(fields) => {
                let mut keys = 0u64;
                for (name, field) in fields {
                    keys = keys.saturating_add(name.len() as u64 + 3);
                    stack.push(field);
                }
                keys.saturating_add(fields.len().saturating_sub(1) as u64 + 2)
            }
        };
        total = total.saturating_add(node_bytes);
    }
    total
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::catalog::FileEntry;
    use crate::error::IndexErrorCode;

    fn digest(seed: char) -> String {
        seed.to_string().repeat(64)
    }

    fn identity(size: u64, mtime: i64, sha: Option<char>) -> FileIdentity {
        FileIdentity { size, modified_ms: Some(mtime), sha256: sha.map(digest) }
    }

    fn catalog_of(files: &[(&str, FileIdentity)]) -> Catalog {
        let mut catalog = Catalog::new("/w");
        for (path, id) in files {
            catalog.insert(FileEntry {
                path: (*path).to_owned(),
                identity: id.clone(),
                is_dir: false,
                is_link: false,
                content_skipped: false,
            });
        }
        catalog
    }

    fn inputs_of(pairs: &[(&str, FileIdentity)]) -> BTreeMap<String, FileIdentity> {
        pairs.iter().map(|(path, id)| ((*path).to_owned(), id.clone())).collect()
    }

    fn roomy() -> IndexLimits {
        IndexLimits { max_cache_entries: 64, max_cache_bytes: 1 << 20, ..IndexLimits::TINY }
    }

    #[test]
    fn a_hit_is_served_when_every_input_still_matches() {
        let a = identity(10, 100, Some('a'));
        let catalog = catalog_of(&[("src/a.rs", a.clone())]);
        let mut cache = MemoCache::new(roomy());
        let key = CacheKey::new("symbols", "src/a.rs");

        cache
            .put(key.clone(), json!({"symbols": ["main"]}), inputs_of(&[("src/a.rs", a)]))
            .unwrap();
        assert_eq!(cache.len(), 1);
        assert!(!cache.is_empty());

        match cache.get(&key, &catalog) {
            CacheLookup::Hit(value) => assert_eq!(value, json!({"symbols": ["main"]})),
            other => panic!("expected a hit, got {other:?}"),
        }
        assert_eq!(cache.stats().hits, 1);
        assert_eq!(cache.stats().misses, 0);
    }

    #[test]
    fn a_changed_digest_makes_the_entry_stale_names_the_path_and_drops_it() {
        let before = identity(10, 100, Some('a'));
        let after = identity(10, 100, Some('b'));
        let mut cache = MemoCache::new(roomy());
        let key = CacheKey::new("grep", "needle");
        cache
            .put(key.clone(), json!([1, 2]), inputs_of(&[("src/café/日本語.rs", before)]))
            .unwrap();

        let catalog = catalog_of(&[("src/café/日本語.rs", after)]);
        match cache.get(&key, &catalog) {
            CacheLookup::Stale { reason } => {
                assert!(reason.contains("src/café/日本語.rs"), "{reason}");
                assert!(reason.contains("digest"), "{reason}");
            }
            other => panic!("expected stale, got {other:?}"),
        }

        // Dropped, not merely reported: the second look finds nothing at all.
        assert!(cache.is_empty());
        assert_eq!(cache.stats().bytes, 0, "a dropped entry must return its bytes");
        assert!(matches!(cache.get(&key, &catalog), CacheLookup::Miss));
        assert_eq!(cache.stats().stale, 1);
        assert_eq!(cache.stats().misses, 1);
    }

    #[test]
    fn an_edit_that_preserved_size_and_mtime_is_still_caught_by_the_digest() {
        // The adversarial case the whole crate exists for: a filesystem with
        // coarse mtime resolution cannot hide the edit once digests are present.
        let before = identity(4096, 1_700_000_000_000, Some('c'));
        let after = identity(4096, 1_700_000_000_000, Some('d'));
        assert!(before.probably_matches(&after), "the cheap check is fooled, as designed");

        let mut cache = MemoCache::new(roomy());
        let key = CacheKey::new("deps", "src/lib.rs");
        cache.put(key.clone(), json!({"edges": 3}), inputs_of(&[("src/lib.rs", before)])).unwrap();

        let catalog = catalog_of(&[("src/lib.rs", after)]);
        assert!(matches!(cache.get(&key, &catalog), CacheLookup::Stale { .. }));
    }

    #[test]
    fn an_input_that_left_the_catalog_makes_the_entry_stale() {
        let a = identity(10, 100, Some('a'));
        let mut cache = MemoCache::new(roomy());
        let key = CacheKey::new("deps", "src/a.rs");
        cache
            .put(
                key.clone(),
                json!("edges"),
                inputs_of(&[("src/a.rs", a.clone()), ("src/gone.rs", a)]),
            )
            .unwrap();

        let catalog = catalog_of(&[("src/a.rs", identity(10, 100, Some('a')))]);
        match cache.get(&key, &catalog) {
            CacheLookup::Stale { reason } => {
                assert!(reason.contains("src/gone.rs"), "{reason}");
                assert!(reason.contains("no longer in the catalog"), "{reason}");
            }
            other => panic!("expected stale, got {other:?}"),
        }
        assert!(cache.is_empty());
    }

    #[test]
    fn a_missing_digest_falls_back_to_the_cheap_identity_in_both_directions() {
        let hashed = identity(10, 100, Some('a'));
        let bare = identity(10, 100, None);
        let moved = identity(11, 100, None);

        let mut cache = MemoCache::new(roomy());
        let key = CacheKey::new("grep", "q");
        cache.put(key.clone(), json!(1), inputs_of(&[("a.rs", hashed)])).unwrap();

        // Catalog lost its digest: size and mtime still agree, so this hits —
        // and the hit does NOT mean digests matched.
        let metadata_only = catalog_of(&[("a.rs", bare)]);
        assert!(matches!(cache.get(&key, &metadata_only), CacheLookup::Hit(_)));

        // Same missing digest, but the cheap identity disagrees: stale.
        let grown = catalog_of(&[("a.rs", moved)]);
        match cache.get(&key, &grown) {
            CacheLookup::Stale { reason } => {
                assert!(reason.contains("a.rs"), "{reason}");
                assert!(reason.contains("size or mtime"), "{reason}");
            }
            other => panic!("expected stale, got {other:?}"),
        }
    }

    #[test]
    fn an_unknown_key_is_a_miss() {
        let mut cache = MemoCache::new(roomy());
        let catalog = catalog_of(&[]);
        assert!(matches!(cache.get(&CacheKey::new("ns", "never"), &catalog), CacheLookup::Miss));
        assert_eq!(cache.stats(), CacheStats { misses: 1, ..CacheStats::default() });
    }

    #[test]
    fn eviction_drops_the_least_recently_used_entry() {
        let a = identity(1, 1, Some('a'));
        let catalog = catalog_of(&[
            ("a.rs", a.clone()),
            ("b.rs", a.clone()),
            ("c.rs", a.clone()),
            ("d.rs", a.clone()),
        ]);
        let limits = IndexLimits { max_cache_entries: 3, ..roomy() };
        let mut cache = MemoCache::new(limits);

        let keys: Vec<CacheKey> =
            ["a.rs", "b.rs", "c.rs", "d.rs"].iter().map(|p| CacheKey::new("memo", p)).collect();
        for (index, path) in ["a.rs", "b.rs", "c.rs"].iter().enumerate() {
            cache.put(keys[index].clone(), json!(index), inputs_of(&[(path, a.clone())])).unwrap();
        }

        // Touching the oldest entry makes it the newest, so the next eviction
        // must take b.rs rather than a.rs.
        assert!(matches!(cache.get(&keys[0], &catalog), CacheLookup::Hit(_)));
        cache.put(keys[3].clone(), json!(3), inputs_of(&[("d.rs", a)])).unwrap();

        assert_eq!(cache.len(), 3);
        assert_eq!(cache.stats().evicted, 1);
        assert!(matches!(cache.get(&keys[1], &catalog), CacheLookup::Miss), "b.rs should be gone");
        assert!(matches!(cache.get(&keys[0], &catalog), CacheLookup::Hit(_)));
        assert!(matches!(cache.get(&keys[2], &catalog), CacheLookup::Hit(_)));
        assert!(matches!(cache.get(&keys[3], &catalog), CacheLookup::Hit(_)));
    }

    #[test]
    fn the_byte_budget_evicts_until_the_new_entry_fits() {
        let a = identity(1, 1, Some('a'));
        let mut cache = MemoCache::new(IndexLimits::TINY); // 4 entries, 4096 bytes
        let payload = json!("x".repeat(1000));

        for index in 0..3 {
            let key = CacheKey::new("memo", &index.to_string());
            cache.put(key, payload.clone(), inputs_of(&[("a.rs", a.clone())])).unwrap();
        }
        assert_eq!(cache.len(), 3, "three payloads fit under 4096 bytes");
        assert_eq!(cache.stats().evicted, 0);
        assert!(cache.stats().bytes <= IndexLimits::TINY.max_cache_bytes);

        cache.put(CacheKey::new("memo", "3"), payload, inputs_of(&[("a.rs", a)])).unwrap();
        assert_eq!(cache.stats().evicted, 1, "the entry cap was not reached, the byte cap was");
        assert!(cache.stats().bytes <= IndexLimits::TINY.max_cache_bytes);
    }

    #[test]
    fn an_oversize_entry_is_refused_without_evicting_anything() {
        let a = identity(1, 1, Some('a'));
        let catalog = catalog_of(&[("a.rs", a.clone())]);
        let mut cache = MemoCache::new(IndexLimits::TINY);
        let keeper = CacheKey::new("memo", "keeper");
        cache.put(keeper.clone(), json!("small"), inputs_of(&[("a.rs", a.clone())])).unwrap();
        let before = cache.stats();

        let error = cache
            .put(
                CacheKey::new("memo", "whale"),
                json!("x".repeat(5000)),
                inputs_of(&[("a.rs", a.clone())]),
            )
            .expect_err("an entry larger than the whole cache must be refused");
        assert_eq!(error.code, IndexErrorCode::LimitExceeded);
        assert!(error.detail.contains("4096"), "{}", error.detail);
        assert_eq!(cache.stats(), before, "refusing must not disturb the working set");
        assert!(matches!(cache.get(&keeper, &catalog), CacheLookup::Hit(_)));

        // Refusing an oversize replacement still retires the superseded answer:
        // the caller has just declared the cached one wrong.
        cache
            .put(keeper.clone(), json!("x".repeat(5000)), inputs_of(&[("a.rs", a)]))
            .expect_err("still oversize");
        assert!(cache.is_empty());
        assert_eq!(cache.stats().evicted, 0, "a refusal is not an eviction");
    }

    #[test]
    fn a_cache_configured_to_hold_nothing_refuses_instead_of_spinning() {
        let limits = IndexLimits { max_cache_entries: 0, ..roomy() };
        let mut cache = MemoCache::new(limits);
        let error = cache
            .put(CacheKey::new("memo", "k"), json!(1), BTreeMap::new())
            .expect_err("zero entries means nothing can be stored");
        assert_eq!(error.code, IndexErrorCode::LimitExceeded);
        assert!(cache.is_empty());
    }

    #[test]
    fn replacing_a_key_replaces_its_bytes_rather_than_leaking_them() {
        let a = identity(1, 1, Some('a'));
        let mut cache = MemoCache::new(roomy());
        let key = CacheKey::new("memo", "k");
        cache.put(key.clone(), json!("x".repeat(500)), inputs_of(&[("a.rs", a.clone())])).unwrap();
        let big = cache.stats().bytes;

        cache.put(key, json!("x"), inputs_of(&[("a.rs", a)])).unwrap();
        assert_eq!(cache.len(), 1, "replacing is not appending");
        assert!(cache.stats().bytes < big, "the old payload's bytes were returned");
        assert_eq!(cache.stats().evicted, 0, "replacing is not evicting");
    }

    #[test]
    fn invalidate_drops_every_entry_that_names_the_path() {
        let a = identity(1, 1, Some('a'));
        let mut cache = MemoCache::new(roomy());
        cache.put(CacheKey::new("memo", "1"), json!(1), inputs_of(&[("a.rs", a.clone())])).unwrap();
        cache
            .put(
                CacheKey::new("memo", "2"),
                json!(2),
                inputs_of(&[("a.rs", a.clone()), ("b.rs", a.clone())]),
            )
            .unwrap();
        cache.put(CacheKey::new("memo", "3"), json!(3), inputs_of(&[("b.rs", a)])).unwrap();

        assert_eq!(cache.invalidate("a.rs"), 2);
        assert_eq!(cache.len(), 1);
        assert_eq!(cache.invalidate("a.rs"), 0, "a second pass has nothing left to drop");
        assert_eq!(cache.invalidate("nowhere.rs"), 0);
        assert_eq!(cache.stats().evicted, 0, "invalidation is not eviction");
    }

    #[test]
    fn invalidate_delta_counts_entries_once_however_many_of_their_inputs_moved() {
        let a = identity(1, 1, Some('a'));
        let mut cache = MemoCache::new(roomy());
        cache
            .put(
                CacheKey::new("memo", "both"),
                json!(1),
                inputs_of(&[("a.rs", a.clone()), ("b.rs", a.clone())]),
            )
            .unwrap();
        cache
            .put(CacheKey::new("memo", "other"), json!(2), inputs_of(&[("z.rs", a.clone())]))
            .unwrap();

        let changed = FileEntry {
            path: "a.rs".to_owned(),
            identity: a,
            is_dir: false,
            is_link: false,
            content_skipped: false,
        };
        let delta = CatalogDelta {
            changed: vec![changed],
            removed: vec!["b.rs".to_owned()],
            ..CatalogDelta::default()
        };

        assert_eq!(cache.invalidate_delta(&delta), 1, "one memo wasted, not two paths");
        assert_eq!(cache.len(), 1);
        assert_eq!(cache.invalidate_delta(&CatalogDelta::default()), 0, "an empty delta is free");
    }

    #[test]
    fn an_entry_with_no_recorded_inputs_never_goes_stale() {
        // Adversarial, and the reason `inputs` is a required argument rather
        // than an option: a memo that records nothing can only be removed by
        // hand. Callers must record what they read.
        let mut cache = MemoCache::new(roomy());
        let key = CacheKey::new("memo", "inputless");
        cache.put(key.clone(), json!("forever"), BTreeMap::new()).unwrap();

        let empty = catalog_of(&[]);
        assert!(matches!(cache.get(&key, &empty), CacheLookup::Hit(_)));
        let churned = catalog_of(&[("a.rs", identity(9, 9, Some('z')))]);
        assert!(matches!(cache.get(&key, &churned), CacheLookup::Hit(_)));

        cache.clear();
        assert!(matches!(cache.get(&key, &empty), CacheLookup::Miss));
    }

    #[test]
    fn a_key_cannot_collide_across_a_different_split_of_the_same_text() {
        assert_ne!(CacheKey::new("grep:rs", "foo"), CacheKey::new("grep", "rs:foo"));
        assert_eq!(CacheKey::new("grep", "foo"), CacheKey::new("grep", "foo"));
        assert_eq!(CacheKey::new("ns", "日本").as_str(), "2:ns:日本");
        assert_ne!(CacheKey::new("", "a:b"), CacheKey::new("a", "b"));
    }

    #[test]
    fn the_lookup_serializes_with_its_tag_even_for_a_scalar_hit() {
        let hit = CacheLookup::Hit(json!(42));
        assert_eq!(serde_json::to_value(&hit).unwrap(), json!({"lookup": "hit", "value": 42}));
        let stale = CacheLookup::Stale { reason: "input 'a.rs' moved".to_owned() };
        assert_eq!(
            serde_json::to_value(&stale).unwrap(),
            json!({"lookup": "stale", "value": {"reason": "input 'a.rs' moved"}})
        );
        assert_eq!(serde_json::to_value(CacheLookup::Miss).unwrap(), json!({"lookup": "miss"}));

        for original in [hit, stale, CacheLookup::Miss] {
            let text = serde_json::to_string(&original).unwrap();
            let back: CacheLookup = serde_json::from_str(&text).unwrap();
            assert_eq!(back, original);
        }
    }

    #[test]
    fn an_entry_round_trips_through_json_in_camel_case() {
        let a = identity(1, 1, Some('a'));
        let mut cache = MemoCache::new(roomy());
        cache.put(CacheKey::new("memo", "k"), json!({"n": 1}), inputs_of(&[("a.rs", a)])).unwrap();
        let entry = cache.entries.values().next().expect("one entry").clone();

        let text = serde_json::to_string(&entry).unwrap();
        assert!(text.contains("\"storedSeq\""), "{text}");
        let back: CacheEntry = serde_json::from_str(&text).unwrap();
        assert_eq!(back, entry);

        let stats = serde_json::to_value(cache.stats()).unwrap();
        assert_eq!(stats["entries"], json!(1));
    }

    /// The full lifecycle in one sequence, asserting the counters after each
    /// step so a regression names the step it broke.
    fn mixed_sequence(cache: &mut MemoCache) {
        let a = identity(10, 100, Some('a'));
        let b = identity(20, 200, Some('b'));
        let catalog = catalog_of(&[("a.rs", a.clone()), ("b.rs", b.clone())]);
        let moved = catalog_of(&[("a.rs", identity(10, 100, Some('z'))), ("b.rs", b.clone())]);

        let ka = CacheKey::new("memo", "a");
        let kb = CacheKey::new("memo", "b");

        assert!(matches!(cache.get(&ka, &catalog), CacheLookup::Miss)); // misses 1
        cache.put(ka.clone(), json!("A"), inputs_of(&[("a.rs", a)])).unwrap();
        cache.put(kb.clone(), json!("B"), inputs_of(&[("b.rs", b)])).unwrap();
        assert!(matches!(cache.get(&ka, &catalog), CacheLookup::Hit(_))); // hits 1
        assert!(matches!(cache.get(&kb, &catalog), CacheLookup::Hit(_))); // hits 2
        assert!(matches!(cache.get(&ka, &moved), CacheLookup::Stale { .. })); // stale 1
        assert!(matches!(cache.get(&ka, &moved), CacheLookup::Miss)); // misses 2
        assert_eq!(cache.invalidate("b.rs"), 1);
    }

    #[test]
    fn stats_are_cumulative_across_a_mixed_sequence_and_reset_only_by_clear() {
        let mut cache = MemoCache::new(roomy());
        mixed_sequence(&mut cache);

        let stats = cache.stats();
        assert_eq!(stats.hits, 2);
        assert_eq!(stats.misses, 2);
        assert_eq!(stats.stale, 1);
        assert_eq!(stats.evicted, 0);
        assert_eq!(stats.entries, 0);
        assert_eq!(stats.bytes, 0, "an emptied cache accounts for zero bytes");

        cache.clear();
        assert_eq!(cache.stats(), CacheStats::default());
    }

    #[test]
    fn two_identical_sequences_produce_identical_stats() {
        let limits = IndexLimits { max_cache_entries: 2, ..roomy() };
        let mut first = MemoCache::new(limits);
        let mut second = MemoCache::new(limits);
        for _ in 0..3 {
            mixed_sequence(&mut first);
            mixed_sequence(&mut second);
        }
        assert_eq!(first.stats(), second.stats());

        // And the same holds through a clear, which must leave no residue that
        // makes a reused cache behave differently from a fresh one.
        first.clear();
        let mut fresh = MemoCache::new(limits);
        mixed_sequence(&mut first);
        mixed_sequence(&mut fresh);
        assert_eq!(first.stats(), fresh.stats());
    }
}
