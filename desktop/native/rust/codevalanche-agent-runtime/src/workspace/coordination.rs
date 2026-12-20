use codevalanche_projects::{files,ProjectsContext,ProjectsResult};
use serde_json::{json,Value};
use super::ledger;
pub fn revision(m:&Value)->String{format!("commit:{}|updated:{}",m["latestCommitSha"].as_str().map(str::trim).filter(|v|!v.is_empty()).unwrap_or("none"),m["updatedAt"].as_str().unwrap_or(""))}
fn normalize(path:&str)->Option<String>{let p=path.replace('\\',"/").trim_start_matches('/').to_string();(!p.trim().is_empty()&&files::tree::readable(&p).is_ok()).then_some(p)}
pub fn decision(m:&Value,expected:Option<&str>,selected:Option<&str>,paths:&[Value],diffs:&[Value])->Value{
    let current=revision(m);let expected=expected.map(str::trim).filter(|v|!v.is_empty());
    if expected.is_none()||expected==Some(&current){return json!({"status":"current","action":"continue","expectedRevision":expected,"currentRevision":current,"reason":if expected.is_none(){"no_baseline"}else{"revision_match"}})}
    let selected=selected.and_then(normalize);let mut changed:Vec<String>=vec![];
    for path in paths.iter().filter_map(Value::as_str).filter_map(normalize){if !changed.contains(&path){changed.push(path);}}
    let overlapping:Vec<_>=changed.iter().filter(|p|selected.as_ref().is_some_and(|s|*p==s||p.starts_with(&format!("{s}/"))||s.starts_with(&format!("{p}/")))).cloned().collect();
    let (action,reason,summary)=if !overlapping.is_empty(){("ask_user","selected_path_changed",format!("Project changed in {} tied to the active file. Refresh context and ask before another write run.",if overlapping.len()==1{overlapping[0].clone()}else{format!("{} files",overlapping.len())}))}else if !changed.is_empty(){("rebase_after_refresh","independent_paths_changed",format!("Project changed in {}. Refresh context and rebase the next write on the latest project state.",if changed.len()==1{changed[0].clone()}else{format!("{} files",changed.len())}))}else{("continue_after_refresh","metadata_changed_only","Project changed since this chat draft was loaded. Refresh context before another write run.".into())};
    json!({"status":"stale_workspace","action":"refresh_context","expectedRevision":expected,"currentRevision":current,"reason":"workspace_changed_since_request","message":summary,"selectedPath":selected,"changedPaths":changed,"overlappingPaths":overlapping,"changedFileDiffs":diffs,"recommendation":{"action":action,"reason":reason,"summary":summary}})
}
pub fn inspect(ctx:&ProjectsContext,m:&Value,expected:Option<&str>,selected:Option<&str>)->ProjectsResult<Value>{
    let mut paths=vec![];let mut diffs=vec![];
    if let Some(expected)=expected {
        if let Some((base,_))=expected.trim().strip_prefix("commit:").and_then(|v|v.split_once("|updated:")){
            let head=m["latestCommitSha"].as_str().unwrap_or("");
            if base!="none"&&base!=head&&!head.is_empty()&&regex::Regex::new("(?i)^[0-9a-f]{7,64}$").unwrap().is_match(base){
                let root=ctx.root(m)?;let range=format!("{base}..{head}");
                if let Ok(changed)=codevalanche_projects::git::run(&root,&["diff","--name-only","-z","--end-of-options",&range]){
                    paths=changed.split('\0').filter(|p|!p.is_empty()).filter_map(normalize).map(|p|json!(p)).collect();
                    if !paths.is_empty(){let patch=codevalanche_projects::git::run(&root,&["diff","--find-renames","--binary","--end-of-options",&range]).unwrap_or_default();diffs=parse_diff(&patch,&paths);return Ok(json!({"ok":true,"workspaceRevision":revision(m),"workspaceUpdatedAt":m["updatedAt"],"coordination":decision(m,Some(expected),selected,&paths,&diffs)}));}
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
    Ok(json!({"ok":true,"workspaceRevision":revision(m),"workspaceUpdatedAt":m["updatedAt"],"coordination":decision(m,expected,selected,&paths,&diffs)}))
}
fn unquote(path:&str)->Option<String>{
    if !path.starts_with('"'){return Some(path.into());}
    let mut bytes=vec![];let input=path.strip_prefix('"')?.strip_suffix('"')?.as_bytes();let mut at=0;
    while at<input.len(){let b=input[at];at+=1;if b!=b'\\'{bytes.push(b);continue;}let escaped=*input.get(at)?;at+=1;
        if (b'0'..=b'7').contains(&escaped){let mut value=escaped-b'0';for _ in 0..2{if let Some(next)=input.get(at).filter(|b|(b'0'..=b'7').contains(b)){value=value.wrapping_mul(8).wrapping_add(*next-b'0');at+=1;}else{break;}}bytes.push(value);}else{bytes.push(match escaped{b'n'=>b'\n',b'r'=>b'\r',b't'=>b'\t',b'b'=>8,b'f'=>12,b'v'=>11,v=>v});}}
    String::from_utf8(bytes).ok()
}
pub fn parse_diff(patch:&str,changed:&[Value])->Vec<Value>{
    let header=regex::Regex::new(r#"^diff --git (?:"(?:[^"\\]|\\.)*"|a/.*?) ("(?:[^"\\]|\\.)*"|b/.*)$"#).unwrap();let mut files:Vec<Value>=vec![];let mut current=None;let mut hunk=None;
    for line in patch.lines(){
        if line.starts_with("diff --git "){current=None;hunk=None;let path=header.captures(line).and_then(|m|unquote(&m[1])).and_then(|p|p.strip_prefix("b/").map(str::to_owned));if let Some(path)=path.filter(|p|changed.contains(&json!(p))){if files.len()<5{files.push(json!({"path":path,"hunks":[]}));current=Some(files.len()-1);}}continue;}
        let Some(file)=current else{continue;};if line.starts_with("@@ "){hunk=None;let hunks=files[file]["hunks"].as_array_mut().unwrap();if hunks.len()<2{hunks.push(json!({"header":line.trim(),"lines":[]}));hunk=Some(hunks.len()-1);}continue;}
        let Some(hunk)=hunk else{continue;};let lines=files[file]["hunks"][hunk]["lines"].as_array_mut().unwrap();if lines.len()>=10||["\\ No newline","+++","---"].iter().any(|p|line.starts_with(p)){continue;}
        let kind=match line.as_bytes().first(){Some(b'+')=>"add",Some(b'-')=>"remove",Some(b' ')=>"context",_=>continue};let content=&line[1..];let content=if content.encode_utf16().count()>180{format!("{}...",content.chars().take(177).collect::<String>())}else{content.into()};lines.push(json!({"type":kind,"content":content}));
    }
    for file in &mut files{file["hunks"].as_array_mut().unwrap().retain(|h|!h["lines"].as_array().unwrap().is_empty());}files.retain(|f|!f["hunks"].as_array().unwrap().is_empty());files
}
pub fn recovery_summary(recovery:&Value)->String{
    let action=match recovery["action"].as_str().unwrap_or(""){ "refresh_context"=>"User refreshed context after a stale workspace pause.","continue_on_latest"=>"User chose to continue the paused draft on the latest project state.","run_rebased"=>"User chose to retry the paused draft on the latest project state.","answer_in_draft"=>"User chose to revise the paused draft before another write run.",_=>"Workspace revision changed before execution; the agent continued with the latest context."};
    let paths=if recovery["overlappingPaths"].as_array().is_some_and(|a|!a.is_empty()){&recovery["overlappingPaths"]}else{&recovery["changedPaths"]};
    let paths:Vec<_>=paths.as_array().into_iter().flatten().filter_map(Value::as_str).filter(|p|files::tree::readable(p).is_ok()).collect();
    let suffix=if paths.is_empty(){String::new()}else{format!(" Relevant paths: {}{}.",paths.iter().take(5).cloned().collect::<Vec<_>>().join(", "),if paths.len()>5{format!(" and {} more",paths.len()-5)}else{String::new()})};
    format!("{action}{suffix}{}",recovery["promptPreview"].as_str().map(|p|format!(" Draft: {p}.")).unwrap_or_default())
}
pub fn record(ctx:&ProjectsContext,m:&Value,body:&Value)->ProjectsResult<Value>{
    let recovery=ledger::parse("recovery",&body["recovery"])?;
    let metadata=recovery["changedFileDiffs"].as_array().filter(|v|!v.is_empty()).map(|v|json!({"coordination":{"changedFileDiffs":v}}));
    let current=ledger::fresh(ctx,m,"agent.run")?;
    let entry=files::record_activity(ctx,&current,"agent_coordination","user",&recovery_summary(&recovery),&[],None,&ctx.timestamp()?,metadata)?;
    Ok(json!({"ok":true,"activityId":entry["id"],"entry":entry}))
}
