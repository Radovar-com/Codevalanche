use codevalanche_projects::{files,ProjectsContext,ProjectsResult};
use serde_json::{json,Value};
use super::ledger;
use serde::Serialize;

const MAX_FILES: usize = 5;
const MAX_HUNKS: usize = 2;
const MAX_LINES: usize = 10;
const LINE_LIMIT: usize = 180;

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PreflightEdit { Add, Remove, Context }

#[derive(Serialize)]
pub struct PreflightRow {
    pub r#type: PreflightEdit,
    pub content: String,
}

#[derive(Serialize)]
pub struct PreflightHunk {
    pub header: String,
    pub lines: Vec<PreflightRow>,
}

#[derive(Serialize)]
pub struct ComparedDocument {
    pub path: String,
    pub hunks: Vec<PreflightHunk>,
}

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
pub enum OverlapOutcome { Current, StaleWorkspace }

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PreflightAction { Continue, RefreshContext }

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PreflightReason { NoBaseline, RevisionMatch, WorkspaceChangedSinceRequest }

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Advice { AskUser, RebaseAfterRefresh, ContinueAfterRefresh }

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Cause { SelectedPathChanged, IndependentPathsChanged, MetadataChangedOnly }

#[derive(Serialize)]
pub struct Recommendation {
    pub action: Advice,
    pub reason: Cause,
    pub summary: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreflightCurrent {
    pub status: OverlapOutcome,
    pub action: PreflightAction,
    pub expected_revision: Option<String>,
    pub current_revision: String,
    pub reason: PreflightReason,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Stale {
    pub status: OverlapOutcome,
    pub action: PreflightAction,
    pub expected_revision: String,
    pub current_revision: String,
    pub reason: PreflightReason,
    pub message: String,
    pub selected_path: Option<String>,
    pub changed_paths: Vec<String>,
    pub overlapping_paths: Vec<String>,
    pub changed_file_diffs: Vec<ComparedDocument>,
    pub recommendation: Recommendation,
}

#[derive(Serialize)]
#[serde(untagged)]
pub enum PreflightDecision { Fresh(PreflightCurrent), Changed(Stale) }

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Inspection {
    pub ok: bool,
    pub workspace_revision: String,
    pub workspace_updated_at: Option<String>,
    pub coordination: PreflightDecision,
}

pub fn revision(m:&Value)->String{format!("commit:{}|updated:{}",m["latestCommitSha"].as_str().map(str::trim).filter(|v|!v.is_empty()).unwrap_or("none"),m["updatedAt"].as_str().unwrap_or(""))}
fn normalize(path:&str)->Option<String>{let p=path.replace('\\',"/").trim_start_matches('/').to_string();(!p.trim().is_empty()&&files::tree::readable(&p).is_ok()).then_some(p)}
pub fn decision(m:&Value,expected:Option<&str>,selected:Option<&str>,paths:&[Value],diffs:&[Value])->Value{
    // Existing callers supply an already serialized list of differences.
    let mut value = json!(decide(m, expected, selected, paths, Vec::new()));
    if let Some(rows) = value.get_mut("changedFileDiffs") { *rows = json!(diffs); }
    value
}

fn decide(m: &Value, expected: Option<&str>, selected: Option<&str>, paths: &[Value], diffs: Vec<ComparedDocument>) -> PreflightDecision {
    let current = revision(m);
    let expected = expected.map(str::trim).filter(|v| !v.is_empty());
    let Some(baseline) = expected.filter(|v| *v != current.as_str()) else {
        return PreflightDecision::Fresh(PreflightCurrent {
            status: OverlapOutcome::Current,
            action: PreflightAction::Continue,
            expected_revision: expected.map(str::to_owned),
            current_revision: current,
            reason: if expected.is_none() { PreflightReason::NoBaseline } else { PreflightReason::RevisionMatch },
        });
    };
    let selected=selected.and_then(normalize);let mut changed:Vec<String>=vec![];
    for path in paths.iter().filter_map(Value::as_str).filter_map(normalize){if !changed.contains(&path){changed.push(path);}}
    let overlapping:Vec<_>=changed.iter().filter(|p|selected.as_ref().is_some_and(|s|*p==s||p.starts_with(&format!("{s}/"))||s.starts_with(&format!("{p}/")))).cloned().collect();
    let (action,reason,summary)=if !overlapping.is_empty(){(Advice::AskUser,Cause::SelectedPathChanged,format!("Project changed in {} tied to the active file. Refresh context and ask before another write run.",if overlapping.len()==1{overlapping[0].clone()}else{format!("{} files",overlapping.len())}))}else if !changed.is_empty(){(Advice::RebaseAfterRefresh,Cause::IndependentPathsChanged,format!("Project changed in {}. Refresh context and rebase the next write on the latest project state.",if changed.len()==1{changed[0].clone()}else{format!("{} files",changed.len())}))}else{(Advice::ContinueAfterRefresh,Cause::MetadataChangedOnly,"Project changed since this chat draft was loaded. Refresh context before another write run.".into())};
    PreflightDecision::Changed(Stale {
        status: OverlapOutcome::StaleWorkspace,
        action: PreflightAction::RefreshContext,
        expected_revision: baseline.to_owned(),
        current_revision: current,
        reason: PreflightReason::WorkspaceChangedSinceRequest,
        message: summary.clone(),
        selected_path: selected,
        changed_paths: changed,
        overlapping_paths: overlapping,
        changed_file_diffs: diffs,
        recommendation: Recommendation { action, reason, summary },
    })
}

fn inspection(m: &Value, expected: Option<&str>, selected: Option<&str>, paths: &[Value], diffs: Vec<ComparedDocument>) -> Value {
    json!(Inspection {
        ok: true,
        workspace_revision: revision(m),
        workspace_updated_at: m["updatedAt"].as_str().map(str::to_owned),
        coordination: decide(m, expected, selected, paths, diffs),
    })
}
pub fn inspect(ctx:&ProjectsContext,m:&Value,expected:Option<&str>,selected:Option<&str>)->ProjectsResult<Value>{
    let mut paths=vec![];let mut diffs=vec![];
    if let Some(expected)=expected {
        if let Some((base,_))=expected.trim().strip_prefix("commit:").and_then(|v|v.split_once("|updated:")){
            let head=m["latestCommitSha"].as_str().unwrap_or("");
            if base!="none"&&base!=head&&!head.is_empty()&&(7..=64).contains(&base.len())&&base.bytes().all(|byte|byte.is_ascii_hexdigit()){
                let root=ctx.root(m)?;let range=format!("{base}..{head}");
                if let Ok(changed)=codevalanche_projects::git::run(&root,&["diff","--name-only","-z","--end-of-options",&range]){
                    paths=changed.split('\0').filter(|p|!p.is_empty()).filter_map(normalize).map(|p|json!(p)).collect();
                    if !paths.is_empty(){let patch=codevalanche_projects::git::run(&root,&["diff","--find-renames","--binary","--end-of-options",&range]).unwrap_or_default();diffs=diff_rows(&patch,&paths);return Ok(inspection(m,Some(expected),selected,&paths,diffs));}
                }
            }
        }
        if let Some((_,timestamp))=expected.trim().split_once("|updated:"){
            if let Ok(at)=chrono::DateTime::parse_from_rfc3339(timestamp){
                if let Some(raw)=ledger::read(ctx,m,".creator/activity.json")?{
                    let raw=codevalanche_projects::studio::history::normalize("activity",&raw)?;
                    for entry in raw["entries"].as_array().into_iter().flatten(){if entry["createdAt"].as_str().and_then(|s|chrono::DateTime::parse_from_rfc3339(s).ok()).is_some_and(|t|t>at){for change in entry["fileChanges"].as_array().into_iter().flatten(){paths.push(change["path"].clone());}}}
                }
            }
        }
    }
    Ok(inspection(m,expected,selected,&paths,diffs))
}
fn unquote(path:&str)->Option<String>{
    if !path.starts_with('"'){return Some(path.into());}
    let mut bytes=vec![];let input=path.strip_prefix('"')?.strip_suffix('"')?.as_bytes();let mut at=0;
    while at<input.len(){let b=input[at];at+=1;if b!=b'\\'{bytes.push(b);continue;}let escaped=*input.get(at)?;at+=1;
        if (b'0'..=b'7').contains(&escaped){let mut value=escaped-b'0';for _ in 0..2{if let Some(next)=input.get(at).filter(|b|(b'0'..=b'7').contains(b)){value=value.wrapping_mul(8).wrapping_add(*next-b'0');at+=1;}else{break;}}bytes.push(value);}else{bytes.push(match escaped{b'n'=>b'\n',b'r'=>b'\r',b't'=>b'\t',b'b'=>8,b'f'=>12,b'v'=>11,v=>v});}}
    String::from_utf8(bytes).ok()
}
pub fn parse_diff(patch:&str,changed:&[Value])->Vec<Value>{
    diff_rows(patch, changed).into_iter().map(|row| json!(row)).collect()
}
fn diff_rows(patch: &str, changed: &[Value]) -> Vec<ComparedDocument> {
    let header=regex::Regex::new(r#"^diff --git (?:"(?:[^"\\]|\\.)*"|a/.*?) ("(?:[^"\\]|\\.)*"|b/.*)$"#);let Ok(header)=header else{return vec![]};let mut files:Vec<ComparedDocument>=vec![];let mut current=None;let mut hunk=None;
    for line in patch.lines(){
        if line.starts_with("diff --git "){current=None;hunk=None;let path=header.captures(line).and_then(|m|unquote(&m[1])).and_then(|p|p.strip_prefix("b/").map(str::to_owned));if let Some(path)=path.filter(|p|changed.contains(&json!(p))){if files.len()<MAX_FILES{files.push(ComparedDocument { path, hunks: vec![] });current=Some(files.len()-1);}}continue;}
        let Some(file)=current else{continue;};if line.starts_with("@@ "){hunk=None;let hunks=&mut files[file].hunks;if hunks.len()<MAX_HUNKS{hunks.push(PreflightHunk { header: line.trim().into(), lines: vec![] });hunk=Some(hunks.len()-1);}continue;}
        let Some(hunk)=hunk else{continue;};let lines=&mut files[file].hunks[hunk].lines;if lines.len()>=MAX_LINES||["\\ No newline","+++","---"].iter().any(|p|line.starts_with(p)){continue;}
        let kind=match line.as_bytes().first(){Some(b'+')=>PreflightEdit::Add,Some(b'-')=>PreflightEdit::Remove,Some(b' ')=>PreflightEdit::Context,_=>continue};let content=&line[1..];let content=if content.encode_utf16().count()>LINE_LIMIT{format!("{}...",content.chars().take(LINE_LIMIT - 3).collect::<String>())}else{content.into()};lines.push(PreflightRow { r#type: kind, content });
    }
    for file in &mut files { file.hunks.retain(|h| !h.lines.is_empty()); }
    files.retain(|f| !f.hunks.is_empty());
    files
}
pub fn recovery_summary(recovery:&Value)->String{
    let action=match recovery["action"].as_str().unwrap_or(""){ "refresh_context"=>"User refreshed context after a stale workspace pause.","continue_on_latest"=>"User chose to continue the paused draft on the latest project state.","run_rebased"=>"User chose to retry the paused draft on the latest project state.","answer_in_draft"=>"User chose to revise the paused draft before another write run.",_=>"Workspace revision changed before execution; the agent continued with the latest context."};
    let paths=if recovery["overlappingPaths"].as_array().is_some_and(|a|!a.is_empty()){&recovery["overlappingPaths"]}else{&recovery["changedPaths"]};
    let paths:Vec<_>=paths.as_array().into_iter().flatten().filter_map(Value::as_str).filter(|p|files::tree::readable(p).is_ok()).collect();
    let suffix=if paths.is_empty(){String::new()}else{format!(" Relevant paths: {}{}.",paths.iter().take(5).cloned().collect::<Vec<_>>().join(", "),if paths.len()>5{format!(" and {} more",paths.len()-5)}else{String::new()})};
    format!("{action}{suffix}{}",recovery["promptPreview"].as_str().map(|p|format!(" Draft: {p}.")).unwrap_or_default())
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Recorded<'a> {
    ok: bool,
    activity_id: &'a Value,
    entry: &'a Value,
}

pub fn record(ctx:&ProjectsContext,m:&Value,body:&Value)->ProjectsResult<Value>{
    let recovery=ledger::parse("recovery",&body["recovery"])?;
    let metadata=recovery["changedFileDiffs"].as_array().filter(|v|!v.is_empty()).map(|v|json!({"coordination":{"changedFileDiffs":v}}));
    let current=ledger::fresh(ctx,m,"agent.run")?;
    let entry=files::record_activity(ctx,&current,"agent_coordination","user",&recovery_summary(&recovery),&[],None,&ctx.timestamp()?,metadata)?;
    Ok(json!(Recorded { ok: true, activity_id: &entry["id"], entry: &entry }))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The screen finds the paths and the draft in this sentence. The same
    /// cases are run on its reading and on the activity ledger's.
    #[test]
    fn the_sentence_about_a_changed_project_is_the_one_its_readers_know() {
        let cases: Value =
            serde_json::from_str(include_str!("../../../../../../tests/fixtures/both-sides/projects.json")).unwrap();
        for case in cases["coordinationSummaries"].as_array().unwrap() {
            assert_eq!(json!(recovery_summary(&case["recovery"])), case["summary"]);
        }
    }
}
