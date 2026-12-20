//! A source member is read and validated once. Only the chosen representation
//! of that member is appended to the private generation. Older v1 indexes do
//! not contain marginal compressed sizes, so measure ambiguous choices in RAM.
use super::{archive, create_new_under, expiry_policy, ledger, sha256_hex, walk::Walked, write_durably, CResult};
use codevalanche_agent_durable_writer::persisted_json_line;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::{BTreeMap, HashSet}, io::Write, path::Path};

#[cfg(test)]
thread_local! { pub(super) static TRIAL_ENCODINGS: std::cell::Cell<u64> = const { std::cell::Cell::new(0) }; }

#[path = "expiry_order.rs"]
mod order;
pub(super) use order::Profiles;
#[path="expiry_single_pass.rs"]
pub(super) mod single_pass;

type Selection = Vec<(String, Vec<u64>)>;

struct Row {
    wire: String,
    line: u64,
    run: String,
    seq: u64,
    removable: bool,
}

struct Encoded {
    bytes: Vec<u8>,
    member: Option<Value>,
}

fn validate_index_member(member: &Value, rows: &[Row]) -> CResult<()> {
    let mut seen = HashSet::new();
    let ids: Vec<_> = rows.iter().filter(|r| seen.insert(r.run.as_str())).map(|r| &r.run).collect();
    if member["runIds"] != json!(ids) || member["firstLine"].as_u64() != rows.first().map(|r| r.line)
        || member["lastLine"].as_u64() != rows.last().map(|r| r.line) {
        return Err("archive_member_identity_mismatch".into());
    }
    Ok(())
}

fn encode(rows: &[Row], remove: &[(String, Vec<u64>)]) -> CResult<Encoded> {
    #[cfg(test)]
    TRIAL_ENCODINGS.with(|n| n.set(n.get()+1));
    let omit: HashSet<_> = remove.iter().flat_map(|(run, seqs)| seqs.iter().map(move |seq| (run.as_str(), *seq))).collect();
    let mut zip = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::new(6));
    let mut runs = Vec::new();
    let mut seen = HashSet::new();
    let mut first = None;
    let mut last = 0;
    let mut count = 0u64;
    for row in rows {
        if row.removable && omit.contains(&(row.run.as_str(), row.seq)) { continue; }
        if seen.insert(row.run.as_str()) { runs.push(&row.run); }
        first.get_or_insert(row.line);
        last = row.line;
        count += 1;
        zip.write_all(row.wire.as_bytes()).and_then(|_| zip.write_all(b"\n")).map_err(|e| e.to_string())?;
    }
    let Some(first) = first else { return Ok(Encoded { bytes: Vec::new(), member: None }) };
    let bytes = zip.finish().map_err(|e| e.to_string())?;
    let member = json!({"offset":0,"bytes":bytes.len(),"firstLine":first,"lastLine":last,"records":count,"runIds":runs});
    Ok(Encoded { bytes, member: Some(member) })
}

fn markers(previous: &Value, selection: &Selection) -> CResult<Value> {
    let mut value = previous.get("expiredDetails").cloned().unwrap_or_else(|| json!({}));
    let by_run = value.as_object_mut().ok_or("expiry_markers_invalid")?;
    for (run, seqs) in selection {
        let list = by_run.entry(run.as_str()).or_insert_with(|| json!([]));
        list.as_array_mut().ok_or("expiry_markers_invalid")?.extend(seqs.iter().map(|seq| json!(seq)));
    }
    Ok(value)
}

struct Generation<'a> {
    previous: &'a Value,
    members: Vec<Option<Value>>,
    id: &'a str,
    relative: &'a str,
    timestamp: String,
    original_bytes: u64,
}

impl<'a> Generation<'a> {
    fn new(previous:&'a Value, id:&'a str, relative:&'a str, now:i64, index:&Value, index_bytes:u64) -> CResult<Self> {
        Ok(Self {
            previous, id, relative, timestamp: super::iso(now),
            members:index["members"].as_array().ok_or("archive_members_invalid")?.iter().cloned().map(Some).collect(),
            original_bytes:index["bytes"].as_u64().ok_or("archive_size_invalid")? + index_bytes + persisted_json_line(previous).len() as u64,
        })
    }
    fn layout(&self, change: Option<(usize, Option<&Value>)>, selection: &Selection, sha: &str) -> CResult<(Value, String, Value, u64)> {
        let mut members = Vec::new();
        let mut offset = 0u64;
        let mut records = 0u64;
        for (i, original) in self.members.iter().enumerate() {
            let member = change.filter(|(changed, _)| *changed == i).map_or(original.as_ref(), |(_, m)| m);
            if let Some(m) = member {
                let mut m = m.clone();
                m["offset"] = json!(offset);
                offset += m["bytes"].as_u64().ok_or("archive_member_size_invalid")?;
                records += m["records"].as_u64().ok_or("archive_record_count_invalid")?;
                members.push(m);
            }
        }
        let index = json!({"format":"codevalanche.journal-archive-index.v1","passId":self.id,"archive":self.relative,
            "members":members,"records":records,"sha256":sha,"bytes":offset});
        let index_raw = format!("{}\n",persisted_json_line(&index));
        if index_raw.len() as u64 > ledger::MAX_LEDGER_BYTES { return Err("archive_index_size_limit".into()); }
        let pass = json!({"id":self.id,"createdAt":self.timestamp,"archive":self.relative,"archiveSha256":sha,
            "archiveBytes":offset,"records":records,"indexSha256":sha256_hex(index_raw.as_bytes()),
            "expiredDetails": markers(self.previous, selection)?});
        let physical = offset + index_raw.len() as u64 + persisted_json_line(&pass).len() as u64;
        Ok((index, index_raw, pass, self.original_bytes.saturating_sub(physical)))
    }
}

// Price the old-only counterfactual from the actual stored member and complete
// serialized documents, outside the scheduler's measured I/O window.
#[cfg(test)]
pub(super) fn price_fixture_prefix(
    ledger:&Value, index:&Value, original:&[u8], run:&str, id:&str, relative:&str, now:i64
) -> ([usize;3],usize) {
    let pass=&ledger["passes"][0];
    let members=index["members"].as_array().unwrap();
    let n=members.iter().position(|m|m["runIds"].as_array().unwrap().iter().any(|v|v==run)).unwrap();
    let offset=members[n]["offset"].as_u64().unwrap() as usize;
    let size=members[n]["bytes"].as_u64().unwrap() as usize;
    let mut rows=Vec::new();
    let mut seqs=Vec::new();
    archive::verified_records(&original[offset..offset+size],|h,raw,wire|{
        let event:Value=serde_json::from_str(raw).unwrap();
        let seq=h["s"].as_u64().unwrap();
        let removable=h["r"]==run && event["kind"]=="tool.stderr" && event["payload"]["chunk"]=="x";
        if removable {seqs.push(seq);}
        rows.push(Row{wire:wire.into(),line:h["n"].as_u64().unwrap(),run:h["r"].as_str().unwrap().into(),seq,removable});
        Ok(())
    }).unwrap();
    let count=seqs.len();
    let selected=if count==0 {vec![]} else {vec![(run.to_owned(),seqs)]};
    let trial=(!selected.is_empty()).then(||encode(&rows,&selected).unwrap());
    let index_bytes=persisted_json_line(index).len() as u64+1;
    let generation=Generation::new(pass,id,relative,now,index,index_bytes).unwrap();
    // Hash contents affect authentication, but every SHA-256 encoding occupies
    // the same 64 bytes in these documents.
    let (ix,index_text,new_pass,_)=generation.layout(trial.as_ref().map(|t|(n,t.member.as_ref())),
        &selected,&"0".repeat(64)).unwrap();
    let mut next=ledger.clone();
    next["passes"][0]=new_pass;
    ([ix["bytes"].as_u64().unwrap() as usize,index_text.len(),persisted_json_line(&next).len()+1],count)
}

struct Choice {
    selection: Selection,
    member: Encoded,
    saving: u64,
}

fn choose(
    generation: &Generation<'_>, number: usize, rows: &[Row], groups: Selection,
    previous: &Selection, previous_saving: u64, deficit: u64,
) -> CResult<Option<Choice>> {
    if groups.is_empty() || previous_saving >= deficit { return Ok(None); }
    let estimate = |selection: Selection| -> CResult<Choice> {
        let member = encode(rows, &selection[previous.len()..])?;
        let (_, _, _, saving) = generation.layout(Some((number, member.member.as_ref())), &selection, &"0".repeat(64))?;
        Ok(Choice { selection, member, saving })
    };
    // If all contributions are needed even at the absolute upper bound, try them together.
    if deficit > generation.original_bytes {
        let all = estimate([previous.as_slice(), groups.as_slice()].concat())?;
        if all.saving > previous_saving { return Ok(Some(all)); }
    }
    let mut best: Option<Choice> = None;
    let mut pending = groups.as_slice();
    while !pending.is_empty() {
        let width = pending.len().min(32);
        let retained = best.as_ref().map_or(previous, |b| &b.selection);
        let baseline = best.as_ref().map_or(previous_saving, |b| b.saving);
        let mut winner: Option<(usize, usize, Choice)> = None;
        for end in 1..=width {
            for start in [Some(0), (end > 1).then_some(end - 1)].into_iter().flatten() {
                let trial = estimate([retained.as_slice(), &pending[start..end]].concat())?;
                if trial.saving >= deficit { return Ok(Some(trial)); }
                if trial.saving > winner.as_ref().map_or(baseline, |(_, _, choice)| choice.saving) {
                    winner = Some((start, end, trial));
                }
            }
        }
        if let Some((_, end, trial)) = winner {
            best = Some(trial);
            pending = &pending[end..];
        } else if pending.len() > width {
            let pair = estimate([retained.as_slice(), &pending[width - 1..=width]].concat())?;
            if pair.saving >= deficit { return Ok(Some(pair)); }
            if pair.saving > baseline {
                best = Some(pair);
                pending = &pending[width + 1..];
            } else {
                pending = &pending[width..];
            }
        } else {
            break;
        }
    }
    Ok(best)
}

pub(super) struct Prepared {
    pub pass: Value,
    pub affected: Selection,
    pub saved: u64,
}

pub(super) fn prepare(
    root: &Path, previous: &Value, id: &str, now: i64, source: &(std::path::PathBuf, Value, u64),
    walked: &Walked, eligible: &HashSet<String>, archived_runs: &mut HashSet<String>, seen: &mut HashSet<u64>,
    deficit: u64, writable: bool, slice:u64, resume:Option<Value>, paused:&mut Option<Value>, fault:&super::Fault,
    profiles:Option<&mut Profiles>,
) -> CResult<Option<Prepared>> {
    let (path, index, index_bytes) = source;
    let target = archive::paths(root, id);
    let mut generation = Generation::new(previous,id,&target.relative,now,index,*index_bytes)?;
    if profiles.is_some() || deficit > 0 && (resume.is_some() || writable && index["bytes"].as_u64().unwrap_or(0)>slice || order::overlaps(index, walked, eligible)) {
        return order::prepare(root, source, &mut generation, walked, eligible, archived_runs, seen, deficit, writable, slice, resume, paused, fault, profiles);
    }
    let mut file = if writable && deficit > 0 { Some(create_new_under(root, &target.archive)?) } else { None };
    #[cfg(test)]
    if file.is_some() { super::expiry::REWRITES.with(|n| n.set(n.get() + 1)); }
    let mut selected = Vec::new();
    let mut saving = 0;
    let mut digest = Sha256::new();
    archive::visit_members(path, index, |number, compressed| {
        let mut rows = Vec::new();
        let mut groups = BTreeMap::new();
        let count = archive::verified_records(compressed, |h, raw, wire| {
            let run = h["r"].as_str().ok_or("archive_run_invalid")?;
            let seq = h["s"].as_u64().ok_or("archive_seq_invalid")?;
            let age = expiry_policy::candidate(walked, eligible, archived_runs, seen, h, raw)?;
            if let Some(age) = age {
                groups.entry((age, run.to_owned())).or_insert_with(Vec::new).push(seq);
            }
            {
                rows.push(Row { wire: if deficit > saving { wire.to_owned() } else { String::new() }, line:h["n"].as_u64().ok_or("archive_line_invalid")?,
                    run:run.to_owned(), seq, removable:age.is_some() });
            }
            Ok(())
        })?;
        validate_index_member(&index["members"][number], &rows)?;
        let groups = groups.into_iter().map(|((_, run), seqs)| (run, seqs)).collect();
        let choice = choose(&generation, number, &rows, groups, &selected, saving, deficit)?;
        let bytes = if let Some(choice) = &choice { &choice.member.bytes[..] } else { compressed };
        if let Some(f) = &mut file {
            f.write_all(bytes).map_err(|e| e.to_string())?;
            digest.update(bytes);
            #[cfg(test)]
            expiry_policy::metrics::record(id, 0, bytes.len() as u64, 0);
        }
        if let Some(choice) = choice {
            generation.members[number] = choice.member.member;
            selected = choice.selection;
            saving = choice.saving;
        }
        Ok(count)
    })?;
    #[cfg(test)]
    expiry_policy::COMPLETE_VISITS.with(|v| v.set(v.get() + 1));
    if selected.is_empty() {
        if let Some(unused) = file {
            drop(unused);
            codevalanche_fs_journal::io_scope::remove_file(&target.archive).map_err(|e| e.to_string())?;
        }
        return Ok(None);
    }
    let (_, raw, pass, actual) = generation.layout(None, &selected, &format!("{:x}", digest.finalize()))?;
    if let Some(file) = file {
        file.sync_all().map_err(|e| e.to_string())?;
        write_durably(root, &target.index, raw.as_bytes())?;
        #[cfg(test)]
        expiry_policy::metrics::record(id, 0, raw.len() as u64, 0);
    }
    Ok(Some(Prepared { pass, affected: selected, saved: actual }))
}
