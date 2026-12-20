//! Direct publication for v1 input. No compressed source is staged on disk.
//! A changed member has one candidate. If it would grow, copy the source
//! member verbatim and leave its records and expiry markers untouched.
use super::*;
use std::collections::HashMap;

/// A signed v1 index bounds the saving before a run is examined. Once all
/// older members have passed, the actual net saving decides the next rank.
#[derive(Default)]
pub(in crate::journal_compaction) struct Order {
    pub(in crate::journal_compaction) allowed: HashSet<String>,
    pub(in crate::journal_compaction) indexed: HashSet<String>,
    pub(in crate::journal_compaction) may_revisit: bool,
    rank: HashMap<String, usize>,
    oldest_after: Vec<Vec<usize>>,
    repeated_in_source: Vec<HashSet<usize>>,
}

impl Order {
    pub(in crate::journal_compaction) fn new(
        walked: &Walked,
        scope: &HashSet<String>,
        sources: &[(i64, usize, (std::path::PathBuf, Value, u64), String)],
        passes: &[Value],
        requested: u64,
        direct: bool,
    ) -> CResult<Self> {
        let mut order = Self::default();
        if !direct {
            return Ok(order);
        }
        let mut ages: Vec<_> = scope
            .iter()
            .filter_map(|id| Some((super::super::parse_iso(&walked.runs.get(id)?.last_ts)?, id)))
            .collect();
        ages.sort();
        order.rank = ages
            .iter()
            .enumerate()
            .map(|(rank, (_, id))| ((*id).clone(), rank))
            .collect();
        let mut upper = vec![0u64; ages.len()];
        let mut later = usize::MAX;
        for (_, slot, (_, index, index_len), _) in sources.iter().rev() {
            let members = index["members"]
                .as_array()
                .ok_or("archive_members_invalid")?;
            let mut tail = Vec::with_capacity(members.len());
            let mut first = usize::MAX;
            let mut encountered = HashSet::new();
            let mut repeated = HashSet::new();
            for member in members.iter().rev() {
                tail.push(later);
                let ids = member["runIds"]
                    .as_array()
                    .ok_or("archive_member_identity_mismatch")?;
                let mut oldest = usize::MAX;
                let mut youngest = None;
                for id in ids.iter().filter_map(Value::as_str) {
                    if let Some(&rank) = order.rank.get(id) {
                        order.indexed.insert(id.to_owned());
                        if !encountered.insert(rank) {
                            repeated.insert(rank);
                        }
                        oldest = oldest.min(rank);
                        youngest = Some(youngest.map_or(rank, |v: usize| v.max(rank)));
                    }
                }
                if let Some(last) = youngest {
                    order.may_revisit |= last > later || last > oldest;
                }
                if oldest != usize::MAX {
                    upper[oldest] = upper[oldest].saturating_add(
                        member["bytes"]
                            .as_u64()
                            .ok_or("archive_member_size_invalid")?,
                    );
                    later = later.min(oldest);
                    first = first.min(oldest);
                }
            }
            if first != usize::MAX {
                upper[first] = upper[first]
                    .saturating_add(*index_len)
                    .saturating_add(persisted_json_line(&passes[*slot]).len() as u64);
            }
            tail.reverse();
            order.oldest_after.push(tail);
            order.may_revisit |= !repeated.is_empty();
            order.repeated_in_source.push(repeated);
        }
        order.oldest_after.reverse();
        order.repeated_in_source.reverse();
        let mut bound = 0u64;
        for ((_, id), bytes) in ages.into_iter().zip(upper) {
            if bound >= requested {
                break;
            }
            if order.indexed.contains(id) {
                order.allowed.insert(id.clone());
            }
            bound = bound.saturating_add(bytes);
        }
        Ok(order)
    }
}
use codevalanche_fs_journal::{
    io_scope,
    meta::{StreamingSha256, digest_hex},
};
use serde::{Deserialize, Serialize};
use std::{
    io::{Read, Seek, SeekFrom},
};

#[derive(Default, Deserialize, Serialize)]
#[serde(default)]
struct Progress {
    cursor: archive::MemberCursor,
    scratch_bytes: u64,
    output_hash: Option<([u32; 8], Vec<u8>, u64)>,
    changes: Vec<(usize, Option<Value>)>,
    selected: Selection,
    last: Option<(u64, u64, String)>,
    version: Option<String>,
    source_version: Option<String>,
    net_saving: u64,
}
#[cfg(test)]
thread_local! {
    pub(in crate::journal_compaction) static DECLINED:std::cell::RefCell<Option<Vec<(Vec<String>,usize,usize)>>> = const {std::cell::RefCell::new(None)};
}

fn version(path: &Path) -> Option<String> {
    super::super::source_version::read(path).map(|v| format!("{v:?}"))
}

fn stable_output(path: &Path, expected: Option<&str>) -> bool {
    expected.is_some() && expected == version(path).as_deref()
}

pub(in crate::journal_compaction) fn readback_bytes(root: &Path, id: &str, progress: &Value) -> CResult<u64> {
    let target = archive::paths(root, id);
    let path = super::super::contained(root, &target.archive)?;
    Ok(if stable_output(&path, progress["version"].as_str()) {
        0
    } else {
        progress["last"][1].as_u64().unwrap_or(0)
    })
}

pub(in crate::journal_compaction) fn prepare(
    root: &Path,
    previous: &Value,
    id: &str,
    now: i64,
    source: &(std::path::PathBuf, Value, u64),
    walked: &Walked,
    eligible: &HashSet<String>,
    allowed: &HashSet<String>,
    order: &Order,
    source_number: usize,
    remaining: u64,
    selective: bool,
    skipped: &mut HashSet<String>,
    archived_runs: &mut HashSet<String>,
    seen: &mut HashSet<u64>,
    writable: bool,
    slice: u64,
    original_prefix: &[u8],
    resume: Option<Value>,
    paused: &mut Option<Value>,
    fault: &super::super::Fault,
) -> CResult<Option<Prepared>> {
    let (path, index, index_bytes) = source;
    let target = archive::paths(root, id);
    let mut progress: Progress = resume
        .map(serde_json::from_value)
        .transpose()
        .map_err(|e| e.to_string())?
        .unwrap_or_default();
    let current_source = version(path);
    if progress.source_version.is_some() && progress.source_version != current_source {
        return Err("archive_source_changed".into());
    }
    progress.source_version = current_source;
    let mut generation = Generation::new(previous, id, &target.relative, now, index, *index_bytes)?;
    for (n, m) in &progress.changes {
        *generation
            .members
            .get_mut(*n)
            .ok_or("archive_checkpoint_invalid")? = m.clone();
    }
    let out_path = super::super::contained(root, &target.archive)?;
    let mut output = if writable {
        let stable = stable_output(&out_path, progress.version.as_deref());
        let disk = codevalanche_fs_journal::atomic::open_with_options(&out_path, |open| {
            open.read(true).write(true).create(true).truncate(false);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                open.mode(0o600);
            }
        })
        .map_err(|e| e.to_string())?;
        let mut file = io_scope::Tracked::new(disk, &out_path, 0);
        let size = file.metadata().map_err(|e| e.to_string())?.len();
        if size < progress.scratch_bytes {
            return Err("expiry_destination_digest_mismatch".into());
        }
        if size > progress.scratch_bytes {
            file.set_len(progress.scratch_bytes)
                .map_err(|e| e.to_string())?;
        }
        if !stable {
            if let Some((at, n, hash)) = &progress.last {
                file.seek(SeekFrom::Start(*at)).map_err(|e| e.to_string())?;
                let mut digest = Sha256::new();
                let len = std::io::copy(&mut (&mut file).take(*n), &mut digest)
                    .map_err(|e| e.to_string())?;
                if len != *n || format!("{:x}", digest.finalize()) != *hash {
                    return Err("expiry_destination_digest_mismatch".into());
                }
            }
        }
        file.seek(SeekFrom::Start(progress.scratch_bytes))
            .map_err(|e| e.to_string())?;
        #[cfg(test)]
        if progress.cursor.member == 0 {
            super::super::expiry::REWRITES.with(|n| n.set(n.get() + 1));
        }
        Some(file)
    } else {
        None
    };
    let mut digest = match progress.output_hash.take() {
        Some((state, tail, n)) if n == progress.scratch_bytes => {
            StreamingSha256::resume(state, &tail, n).ok_or("archive_checkpoint_invalid")?
        }
        None if progress.scratch_bytes == 0 => StreamingSha256::new(),
        _ => return Err("archive_checkpoint_invalid".into()),
    };
    let mut visit = |n: usize, compressed: &[u8]| {
        let mut groups = BTreeMap::new();
        let mut rows = Vec::new();
        let count = archive::verified_records(compressed, |h, raw, wire| {
            let run = h["r"].as_str().ok_or("archive_run_invalid")?;
            let seq = h["s"].as_u64().ok_or("archive_seq_invalid")?;
            let age = expiry_policy::candidate(walked, eligible, archived_runs, seen, h, raw)?;
            if age.is_some() {
                groups
                    .entry(run.to_owned())
                    .or_insert_with(Vec::new)
                    .push(seq);
            }
            rows.push(Row {
                wire: wire.into(),
                line: h["n"].as_u64().ok_or("archive_line_invalid")?,
                run: run.into(),
                seq,
                removable: age.is_some(),
            });
            Ok(())
        })?;
        validate_index_member(&index["members"][n], &rows)?;
        let local = groups
            .keys()
            .filter_map(|id| order.rank.get(id))
            .min()
            .copied()
            .unwrap_or(usize::MAX);
        let earlier = skipped
            .iter()
            .filter_map(|id| order.rank.get(id))
            .min()
            .copied()
            .unwrap_or(usize::MAX);
        let ready = local.min(earlier).min(order.oldest_after[source_number][n]);
        let repeated = &order.repeated_in_source[source_number];
        let mut selection = Vec::new();
        for (run, seqs) in groups {
            if remaining > 0
                && (!selective || progress.net_saving < remaining)
                && (allowed.contains(&run) || repeated.is_empty() && order.rank[&run] <= ready)
            {
                selection.push((run, seqs));
            } else {
                skipped.insert(run);
            }
        }
        let encoded = if selection.is_empty() {
            None
        } else {
            Some(encode(&rows, &selection)?)
        };
        // A rank split across several members must be measured as a group.
        // Carry its provisional layout to the generation boundary; only the
        // full net can reject it. Younger ranks can then take a signed turn.
        let grouped = selection
            .iter()
            .any(|(run, _)| repeated.contains(&order.rank[run]));
        #[cfg(test)]
        let attempted: Vec<_> = selection.iter().map(|(id, _)| id.clone()).collect();
        let selections_before = progress.selected.len();
        let mut bytes = compressed;
        if let Some(candidate) = encoded
            .as_ref()
            .filter(|e| e.bytes.len() <= compressed.len())
        {
            progress.selected.extend(selection);
            let net = if selective {
                generation
                    .layout(
                        Some((n, candidate.member.as_ref())),
                        &progress.selected,
                        &"0".repeat(64),
                    )?
                    .3
            } else {
                0
            };
            if !selective || grouped || net > progress.net_saving {
                progress.net_saving = net;
                progress.changes.push((n, candidate.member.clone()));
                generation.members[n] = candidate.member.clone();
                bytes = &candidate.bytes;
            } else {
                progress.selected.truncate(selections_before);
            }
        }
        #[cfg(test)]
        if let Some(candidate) = encoded
            .as_ref()
            .filter(|_| progress.selected.len() == selections_before)
        {
            DECLINED.with_borrow_mut(|trace| {
                if let Some(v) = trace {
                    v.push((attempted, compressed.len(), candidate.bytes.len()));
                }
            });
        }
        // The final unchanged member of an unprofitable candidate is never
        // consumed by a future cursor or publication.
        if n + 1 == generation.members.len() && progress.selected.is_empty() {
            fault.at("expiry-output-member-written")?;
            return Ok(count);
        }
        if let Some(file) = &mut output {
            file.write_all(bytes).map_err(|e| e.to_string())?;
            #[cfg(test)]
            expiry_policy::metrics::record(id, 0, bytes.len() as u64, 0);
        }
        digest.update(bytes);
        if !bytes.is_empty() {
            progress.last = Some((
                progress.scratch_bytes,
                bytes.len() as u64,
                sha256_hex(bytes),
            ));
            progress.scratch_bytes = progress
                .scratch_bytes
                .checked_add(bytes.len() as u64)
                .ok_or("archive_size_invalid")?;
        }
        fault.at("expiry-output-member-written")?;
        Ok(count)
    };
    let complete = archive::visit_slice_with_prefix(
        path,
        index,
        &mut progress.cursor,
        if writable { slice } else { u64::MAX },
        fault,
        original_prefix,
        &mut visit,
    )?;
    if progress.source_version.is_some() && progress.source_version != version(path) {
        return Err("archive_source_changed".into());
    }
    if let Some(file) = output.take() {
        file.sync_all().map_err(|e| e.to_string())?;
        drop(file);
    }
    if !complete {
        progress.version = version(&out_path);
        progress.output_hash = Some(digest.checkpoint());
        *paused = Some(serde_json::to_value(progress).map_err(|e| e.to_string())?);
        return Ok(None);
    }
    #[cfg(test)]
    expiry_policy::COMPLETE_VISITS.with(|v| v.set(v.get() + 1));
    if writable {
        fault.at("expiry-output-staged")?;
    }
    let (_, raw, pass, saved) =
        generation.layout(None, &progress.selected, &digest_hex(&digest.finalize()))?;
    if progress.selected.is_empty() || saved == 0 {
        if writable {
            io_scope::remove_file(out_path).map_err(|e| e.to_string())?;
        }
        return Ok(None);
    }
    if writable {
        write_durably(root, &target.index, raw.as_bytes())?;
        #[cfg(test)]
        expiry_policy::metrics::record(id, 0, raw.len() as u64, 0);
    }
    Ok(Some(Prepared {
        pass,
        affected: progress.selected,
        saved,
    }))
}
