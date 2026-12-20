//! When archived run ages overlap in physical order, the v1 index cannot
//! decide the cutoff. Measure each distinct member choice in memory, then emit
//! only the chronological winner. A bounded cache spills compressed input once.
use super::*;
use std::{collections::HashMap, io::{Read, Seek, SeekFrom}, path::PathBuf};

type Age = (i64, String);
type Span = (usize, usize);

pub(super) fn overlaps(index:&Value, walked:&Walked, eligible:&HashSet<String>) -> bool {
    let mut latest = None;
    for m in index["members"].as_array().into_iter().flatten() {
        let ages:Vec<_> = m["runIds"].as_array().into_iter().flatten().filter_map(Value::as_str)
            .filter(|id|eligible.contains(*id)).filter_map(|id|Some((super::super::parse_iso(&walked.runs.get(id)?.last_ts)?,id))).collect();
        if let (Some(first),Some(last))=(ages.iter().min(),ages.iter().max()) {
            if latest.is_some_and(|previous| *first < previous) { return true; }
            latest=Some(*last);
        }
    }
    false
}

#[derive(serde::Serialize, serde::Deserialize)]
enum Stored { Ram(Vec<u8>), Disk(u64,u64,String), None }
struct Cache { path:PathBuf, writer:Option<codevalanche_fs_journal::io_scope::File>, ram:usize, size:u64, durable:bool, keep:bool }
impl Cache {
    fn store(&mut self, root:&Path, bytes:&[u8], writable:bool) -> CResult<Stored> {
        if !writable { return Ok(Stored::None); }
        if !self.durable && self.ram+bytes.len() <= 4*1024*1024 {
            self.ram+=bytes.len();
            return Ok(Stored::Ram(bytes.to_vec()));
        }
        if self.writer.is_none() { self.writer=Some(create_new_under(root,&self.path)?); }
        self.writer.as_mut().unwrap().write_all(bytes).map_err(|e|e.to_string())?;
        let pos=self.size; self.size+=bytes.len() as u64;
        Ok(Stored::Disk(pos,bytes.len() as u64,sha256_hex(bytes)))
    }
    fn load(&self, stored: Stored) -> CResult<Vec<u8>> {
        match stored {
            Stored::Ram(b)=>Ok(b),
            Stored::Disk(offset,len,hash)=>{
                let mut file=codevalanche_fs_journal::io_scope::File::open(&self.path).map_err(|e|e.to_string())?;
                file.seek(SeekFrom::Start(offset)).map_err(|e|e.to_string())?;
                let mut bytes=vec![0;usize::try_from(len).map_err(|_|"archive_member_size_invalid")?];
                file.read_exact(&mut bytes).map_err(|e|e.to_string())?;
                if sha256_hex(&bytes)!=hash { return Err("archive_scratch_digest_mismatch".into()); }
                Ok(bytes)
            },
            Stored::None=>Err("archive_member_unavailable".into()),
        }
    }
}
impl Drop for Cache {
    fn drop(&mut self) {
        if self.writer.take().is_some() && !self.keep { let _=codevalanche_fs_journal::io_scope::remove_file(&self.path); }
    }
}

#[derive(serde::Serialize, serde::Deserialize)]
struct Menu {
    ages: Vec<Age>,
    groups: Selection,
    #[serde(with="choice_table")]
    choices: HashMap<Span,Option<Value>>,
    original: Stored,
}

mod choice_table {
    use super::{HashMap, Span, Value};
    use serde::{Deserialize, Deserializer, Serialize, Serializer};
    pub fn serialize<S:Serializer>(table:&HashMap<Span,Option<Value>>, s:S)->Result<S::Ok,S::Error> {
        table.iter().collect::<Vec<_>>().serialize(s)
    }
    pub fn deserialize<'de,D:Deserializer<'de>>(d:D)->Result<HashMap<Span,Option<Value>>,D::Error> {
        Ok(Vec::<(Span,Option<Value>)>::deserialize(d)?.into_iter().collect())
    }
}

#[derive(Default,serde::Serialize,serde::Deserialize)]
struct Progress {
    cursor:archive::MemberCursor,
    scratch_bytes:u64,
    menus:Vec<Menu>,
}

fn rows_of(compressed:&[u8], mut classify:impl FnMut(&Value,&str)->CResult<bool>) -> CResult<Vec<Row>> {
    let mut rows=Vec::new();
    archive::verified_records(compressed,|h,raw,wire|{
        rows.push(Row { wire:wire.to_owned(), line:h["n"].as_u64().ok_or("archive_line_invalid")?,
            run:h["r"].as_str().ok_or("archive_run_invalid")?.to_owned(), seq:h["s"].as_u64().ok_or("archive_seq_invalid")?,
            removable:classify(h,raw)? });
        Ok(())
    })?;
    Ok(rows)
}

pub(super) fn prepare(
    root:&Path, source:&(PathBuf,Value,u64), generation:&mut Generation<'_>, walked:&Walked, eligible:&HashSet<String>,
    archived_runs:&mut HashSet<String>, seen:&mut HashSet<u64>, deficit:u64, writable:bool,
    slice:u64, resume:Option<Value>, paused:&mut Option<Value>, fault:&super::super::Fault,
    profiles:Option<&mut Profiles>,
) -> CResult<Option<Prepared>> {
    use std::collections::BTreeSet;
    let target=archive::paths(root,generation.id);
    let mut progress:Progress=resume.map(serde_json::from_value).transpose().map_err(|e|e.to_string())?.unwrap_or_default();
    let durable=writable && (profiles.as_ref().is_some_and(|p|p.durable) || progress.cursor.member>0 || source.1["bytes"].as_u64().unwrap_or(0)>slice);
    let mut cache=Cache {path:target.archive.with_extension("order.tmp"),writer:None,ram:profiles.as_ref().map_or(0,|p|p.ram),size:progress.scratch_bytes,durable,keep:progress.cursor.member>0};
    if progress.cursor.member>0 {
        let path=super::super::contained(root,&cache.path)?;
        let disk=codevalanche_fs_journal::atomic::open_existing_for_write(&path).map_err(|e|e.to_string())?;
        let mut file=codevalanche_fs_journal::io_scope::Tracked::new(disk,&path,0);
        let actual=file.metadata().map_err(|e|e.to_string())?.len();
        if actual<cache.size {return Err("archive_scratch_truncated".into());}
        if actual>cache.size {file.set_len(cache.size).map_err(|e|e.to_string())?;}
        file.seek(SeekFrom::Start(cache.size)).map_err(|e|e.to_string())?;
        cache.writer=Some(file);
    }
    let mut menus=progress.menus;
    let mut visit=|number:usize,compressed:&[u8]| -> CResult<u64> {
        let mut groups=BTreeMap::new();
        let rows=rows_of(compressed,|h,raw|{
            let candidate=expiry_policy::candidate(walked,eligible,archived_runs,seen,h,raw)?;
            if let Some(age)=candidate {
                let run=h["r"].as_str().unwrap().to_owned();
                groups.entry((age,run)).or_insert_with(Vec::new).push(h["s"].as_u64().unwrap());
            }
            Ok(candidate.is_some())
        })?;
        let original_member=&source.1["members"][number];
        validate_index_member(original_member,&rows)?;
        let ages:Vec<_>=groups.keys().cloned().collect();
        let groups: Selection=groups.into_iter().map(|((_,run),seqs)|(run,seqs)).collect();
        let mut choices=HashMap::new();
        for end in 1..=groups.len() {
            for start in [0,end-1,end.saturating_sub(2)] {
                if let std::collections::hash_map::Entry::Vacant(slot)=choices.entry((start,end)) {
                    slot.insert(encode(&rows,&groups[start..end])?.member);
                }
            }
        }
        menus.push(Menu {ages,groups,choices,original:cache.store(root,compressed,writable)?});
        Ok(rows.len() as u64)
    };
    let complete=if durable {
        archive::visit_slice(&source.0,&source.1,&mut progress.cursor,slice,fault,&mut visit)?
    } else { archive::visit_members(&source.0,&source.1,&mut visit)?; true };
    if !complete {
        cache.writer.as_ref().ok_or("archive_scratch_missing")?.sync_all().map_err(|e|e.to_string())?;
        progress.scratch_bytes=cache.size;
        progress.menus=menus;
        *paused=Some(serde_json::to_value(&progress).map_err(|e|e.to_string())?);
        cache.keep=true;
        return Ok(None);
    }
    #[cfg(test)]
    expiry_policy::COMPLETE_VISITS.with(|n|n.set(n.get()+1));
    fault.at("expiry-source-profiled")?;
    if let Some(profiles)=profiles {
        if let Some(file)=&cache.writer {file.sync_all().map_err(|e|e.to_string())?;}
        cache.keep=true;
        profiles.ram=cache.ram;
        profiles.sources.push(menus);
        return Ok(None);
    }
    let all:Vec<_>=menus.iter().flat_map(|m|m.ages.iter().cloned()).collect::<BTreeSet<_>>().into_iter().collect();
    let original=generation.members.clone();
    let mut best:Option<(Vec<Span>,Selection,u64)>=None;
    'search: for end in 1..=all.len() {
        let mut tried=HashSet::new();
        for start in [0,end-1,end.saturating_sub(2)] {
            if !tried.insert(start) {continue;}
            let mut selection=BTreeMap::new();
            let mut spans=Vec::new();
            for (number,menu) in menus.iter().enumerate() {
                let a=menu.ages.partition_point(|key|key<&all[start]);
                let b=menu.ages.partition_point(|key|key<=&all[end-1]);
                spans.push((a,b));
                generation.members[number]=if a==b {original[number].clone()} else {
                    for (run,seqs) in &menu.groups[a..b] { selection.entry(run.clone()).or_insert_with(Vec::new).extend(seqs); }
                    menu.choices.get(&(a,b)).ok_or("archive_age_choice_missing")?.clone()
                };
            }
            let selection:Selection=selection.into_iter().collect();
            let (_,_,_,saved)=generation.layout(None,&selection,&"0".repeat(64))?;
            if saved>best.as_ref().map_or(0,|(_,_,s)|*s) { best=Some((spans,selection,saved)); }
            if saved>=deficit {break 'search;}
        }
    }
    let Some((spans,selection,saved))=best else {return Ok(None)};
    emit(root,generation,menus,cache,original,spans,selection,saved,writable)
}

fn emit(root:&Path,generation:&mut Generation<'_>,menus:Vec<Menu>,cache:Cache,original:Vec<Option<Value>>,
    spans:Vec<Span>,selection:Selection,saved:u64,writable:bool) -> CResult<Option<Prepared>> {
    let target=archive::paths(root,generation.id);
    let mut out=if writable {Some(create_new_under(root,&target.archive)?)} else {None};
    #[cfg(test)]
    if out.is_some() {super::super::expiry::REWRITES.with(|n|n.set(n.get()+1));}
    let mut digest=Sha256::new();
    for (number,(menu,(a,b))) in menus.into_iter().zip(spans).enumerate() {
        generation.members[number]=if a==b {original[number].clone()} else {menu.choices[&(a,b)].clone()};
        if let Some(file)=&mut out {
            let mut bytes=cache.load(menu.original)?;
            if a!=b {
                let remove=&menu.groups[a..b];
                let identities:HashSet<_>=remove.iter().flat_map(|(run,seqs)|seqs.iter().map(move |s|(run.as_str(),*s))).collect();
                let rows=rows_of(&bytes,|h,_|Ok(identities.contains(&(h["r"].as_str().unwrap(),h["s"].as_u64().unwrap()))))?;
                bytes=encode(&rows,remove)?.bytes;
            }
            file.write_all(&bytes).map_err(|e|e.to_string())?;
            digest.update(&bytes);
            #[cfg(test)]
            expiry_policy::metrics::record(generation.id,0,bytes.len() as u64,0);
        }
    }
    let (_,raw,pass,_)=generation.layout(None,&selection,&format!("{:x}",digest.finalize()))?;
    if let Some(file)=out {
        file.sync_all().map_err(|e|e.to_string())?;
        write_durably(root,&target.index,raw.as_bytes())?;
        #[cfg(test)]
        expiry_policy::metrics::record(generation.id,0,raw.len() as u64,0);
    }
    Ok(Some(Prepared{pass,affected:selection,saved}))
}

/// One authenticated profile per physical generation. When a slice can pause,
/// originals live in the intent-owned spill and the signed cursor carries their hashes.
#[derive(Default,serde::Serialize,serde::Deserialize)]
pub(in crate::journal_compaction) struct Profiles {
    sources:Vec<Vec<Menu>>,
    pub(in crate::journal_compaction) durable:bool,
    ram:usize,
}

struct Winner {spans:Vec<Span>, selection:Selection, saving:u64, oldest:Age}

impl Profiles {
    pub(in crate::journal_compaction) fn can_buffer(&self,bytes:u64)->bool {
        !self.durable && bytes<=4_194_304u64.saturating_sub(self.ram as u64)
    }

    pub(in crate::journal_compaction) fn publish_choices(
        self,root:&Path,passes:&[Value],sources:&[(i64,usize,(PathBuf,Value,u64),String)],now:i64,deficit:u64,
        mut space:impl FnMut(&Value)->CResult<bool>,
    ) -> CResult<(Vec<(usize,Prepared)>,bool)> {
        use std::collections::BTreeSet;
        if self.sources.len()!=sources.len() {return Err("archive_checkpoint_invalid".into());}
        let relatives:Vec<_>=sources.iter().map(|(_,_,_,id)|archive::paths(root,id).relative).collect();
        let mut generations:Vec<_>=sources.iter().zip(&relatives).map(|((_,slot,(_,index,len),id),relative)|
            Generation::new(&passes[*slot],id,relative,now,index,*len)).collect::<CResult<_>>()?;
        let originals:Vec<_>=generations.iter().map(|g|g.members.clone()).collect();
        let ages:Vec<_>=self.sources.iter().flatten().flat_map(|m|m.ages.iter().cloned()).collect::<BTreeSet<_>>().into_iter().collect();
        let mut winners:Vec<Option<Winner>>=std::iter::repeat_with(||None).take(sources.len()).collect();
        for end in 0..ages.len() {
            for start in [0,end,end.saturating_sub(1)].into_iter().collect::<BTreeSet<_>>() {
                for (i,menus) in self.sources.iter().enumerate() {
                    let mut spans=Vec::with_capacity(menus.len());
                    let mut selection=BTreeMap::<String,Vec<u64>>::new();
                    let mut oldest=None;
                    let generation=&mut generations[i];
                    for (number,menu) in menus.iter().enumerate() {
                        let a=menu.ages.partition_point(|key|key<&ages[start]);
                        let b=menu.ages.partition_point(|key|key<=&ages[end]);
                        spans.push((a,b));
                        generation.members[number]=if a==b {originals[i][number].clone()} else {
                            oldest=Some(oldest.map_or_else(||menu.ages[a].clone(),|old:Age|old.min(menu.ages[a].clone())));
                            for (run,seqs) in &menu.groups[a..b] {selection.entry(run.clone()).or_default().extend(seqs);}
                            menu.choices.get(&(a,b)).ok_or("archive_age_choice_missing")?.clone()
                        };
                    }
                    let Some(oldest)=oldest else {continue};
                    let selection=selection.into_iter().collect();
                    let (_,_,_,saving)=generation.layout(None,&selection,&"0".repeat(64))?;
                    if saving>winners[i].as_ref().map_or(0,|w|w.saving) {
                        winners[i]=Some(Winner{spans,selection,saving,oldest});
                    }
                }
            }
            if winners.iter().flatten().map(|w|w.saving).sum::<u64>()>=deficit {break;}
        }
        let mut chosen:Vec<_>=self.sources.into_iter().zip(winners).enumerate().filter_map(|(i,(menus,w))|
            w.map(|winner|(i,menus,winner))).collect();
        chosen.sort_by(|a,b|a.2.oldest.cmp(&b.2.oldest));
        let mut prepared=Vec::new();
        for (i,menus,winner) in chosen {
            let (_,slot,_,id)=&sources[i];
            if !space(&passes[*slot])? {return Ok((prepared,true));}
            let cache=Cache{path:archive::paths(root,id).archive.with_extension("order.tmp"),writer:None,ram:0,size:0,durable:false,keep:true};
            if let Some(candidate)=emit(root,&mut generations[i],menus,cache,originals[i].clone(),winner.spans,winner.selection,winner.saving,true)? {
                prepared.push((*slot,candidate));
            }
        }
        Ok((prepared,false))
    }
}
