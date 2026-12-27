//! Native workspace tool vocabulary and observational file-list projection.
use codevalanche_projects::{files::tree, recovery::locale_compare, ProjectsError, ProjectsResult};
use serde_json::{json, Value};
use std::sync::OnceLock;
use codevalanche_projects::{ProjectsContext,fs,read_scope::unless_unreadable_in,search};

fn definitions() -> &'static [Value] {
    static DATA: OnceLock<Vec<Value>> = OnceLock::new();
    DATA.get_or_init(|| serde_json::from_str(include_str!("tool_catalog.json")).expect("captured tool vocabulary"))
}
fn advertised(tool: &Value) -> bool { tool["name"] != "run_command" }
fn public(tool: &Value) -> bool {
    ["list_files", "read_file", "search_codebase"].contains(&tool["name"].as_str().unwrap_or(""))
        && tool["writeAccess"] == false
        && tool["riskLevel"] == "read_only"
        && tool["requiresPreview"] == false
        && tool["requiresHumanReview"] == false
}
pub fn manifest(now: &str, public_channel: bool) -> Value {
    let tools: Vec<Value> = definitions().iter().filter(|tool| advertised(tool) && (!public_channel || public(tool))).cloned().collect();
    let mut value = json!({"generatedAt":now,"sourceOfTruth":if public_channel {"Tier 2 workspace filesystem (read-only public invocation channel)"}else{"Tier 2 workspace filesystem"},"tools":tools});
    if public_channel { value["mutatingExecutionChannel"] = json!("durable_agent_run"); }
    value
}
pub fn public_decision(name: &str) -> ProjectsResult<Value> {
    let tool=definitions().iter().find(|tool|tool["name"]==name).ok_or_else(||ProjectsError::new(400,"invalid_tool_name",format!("Unknown workspace agent tool: {name}")))?;
    if !advertised(tool) {
        return Ok(json!({"allowed":false,"definition":tool,"code":"agent_tool_quarantined","message":format!("Workspace tool {name} is quarantined and unavailable because Codevalanche does not currently expose a durable isolated command-execution path.")}));
    }
    if public(tool) { return Ok(json!({"allowed":true,"definition":tool})); }
    Ok(json!({"allowed":false,"definition":tool,"code":"mutating_agent_tool_requires_durable_run","message":format!("Side-effecting or privileged workspace tool {name} must run through a server-authorized durable agent run.")}))
}
fn priority(path: &str) -> u8 {
    match path { "package.json"=>0,"app/page.tsx"|"app/generated-flow/page.tsx"=>1,_=>2 }
}
fn line_count(content: &str) -> usize {
    if content.is_empty() { return 0; }
    let count=content.split('\n').count();
    count-usize::from(content.ends_with('\n'))
}
fn listing_options(input: &Value) -> ProjectsResult<(usize, bool)> {
    let fail=||ProjectsError::new(400,"invalid_tool_input","Invalid list_files input.");
    if !input.is_object() { return Err(fail()); }
    let limit=match input.get("maxFiles") {
        None=>80,
        Some(value)=>value.as_f64().filter(|n|n.is_finite()&&n.fract()==0.0&&(1.0..=200.0).contains(n)).ok_or_else(fail)? as usize,
    };
    let preview=match input.get("includeContentPreview") {None=>false,Some(v)=>v.as_bool().ok_or_else(fail)?};
    Ok((limit, preview))
}

fn list_workspace(root: &std::path::Path, input: &Value) -> ProjectsResult<Value> {
    let (limit, preview) = listing_options(input)?;
    list_files(root, search::tool_inventory(root)?, limit, preview)
}

fn list_files(root: &std::path::Path, mut inventory: Vec<search::ProjectTextFile>, limit: usize, preview: bool) -> ProjectsResult<Value> {
    let mut skipped = search::AnswerGaps::of(&inventory);
    // The inventory is already in locale order. Stable priority grouping
    // leaves ICU ties in that order. Only admitted rows need line counts.
    inventory.retain(|file| file.skip.is_none() && tree::readable(&file.path).is_ok());
    inventory.sort_by_key(|file| priority(&file.path));
    let mut rows = Vec::new();
    for mut file in inventory {
        if rows.len() == limit { break; }
        let content = match file.content.take() {
            Some(text) => text,
            None => match unless_unreadable_in(root, search::inventory_body(root, &file))? {
                Some(text) => text,
                None => {
                    skipped.add_unread(root, &file.path);
                    continue;
                }
            },
        };
        rows.push(list_row(&file.path, &content, preview));
    }
    Ok(with_skipped(listing_result(rows)?, skipped))
}

fn with_skipped(mut result: Value, skipped: search::AnswerGaps) -> Value {
    skipped.write_to(&mut result["payload"]);
    result
}

pub fn list_inventory(files: &[Value], input: &Value) -> ProjectsResult<Value> {
    let (limit, preview) = listing_options(input)?;
    let mut selected: Vec<(&str,&str)>=files.iter().filter_map(|file| {
        let path=file["path"].as_str()?;
        let content=file["content"].as_str()?;
        tree::readable(path).is_ok().then_some((path,content))
    }).collect();
    selected.sort_by(|(a,_),(b,_)|priority(a).cmp(&priority(b)).then_with(||locale_compare(a,b)));
    listing_result(selected.into_iter().take(limit).map(|(path, content)| list_row(path, content, preview)).collect())
}

fn list_row(path: &str, content: &str, preview: bool) -> Value {
    json!({
        "path":path,"lineCount":line_count(content),"sizeBytes":content.len(),
        "preview":if preview {json!(content.replace("\r\n","\n").split('\n').take(12).collect::<Vec<_>>().join("\n"))}else{Value::Null}
    })
}

fn listing_result(result: Vec<Value>) -> ProjectsResult<Value> {
    Ok(json!({"summary":format!("Listed {} workspace files.",result.len()),"changedPaths":[],"payload":{"fileCount":result.len(),"files":result}}))
}
fn file_kind(path:&str)->(&'static str,&'static str){
    let path=path.to_lowercase();let name=path.rsplit('/').next().unwrap_or("");
    if path.starts_with("app/")&&regex::Regex::new(r"^(page|layout|loading|error|not-found|route)\.(tsx|ts|jsx|js)$").unwrap().is_match(name){("route","Route")}
    else if path.starts_with("components/"){("component","Component")}
    else if path.starts_with("lib/contracts/")||path.contains("/contracts/")||path.contains("schema")||path.contains("validation"){("contract","Contract")}
    else if path.ends_with(".css")||path.ends_with(".scss"){("style","Style")}
    else if path.ends_with(".md")||path.starts_with("docs/"){("docs","Docs")}
    else if path.starts_with("public/")||regex::Regex::new(r"\.(png|jpg|jpeg|gif|svg|webp|ico)$").unwrap().is_match(&path){("asset","Asset")}
    else if ["package.json","tsconfig.json","components.json"].contains(&name)||name.starts_with('.')||name.contains("config")||path.contains("/config/"){("config","Config")}
    else{("source","Source")}
}
pub fn search_inventory(files:&[search::ProjectTextFile],input:&Value)->ProjectsResult<Value>{
    search_files(files, input, None)
}

fn search_files(files: &[search::ProjectTextFile], input: &Value, root: Option<&std::path::Path>) -> ProjectsResult<Value> {
    let invalid=||ProjectsError::new(400,"","Invalid search_codebase input.");
    let query=input["query"].as_str().filter(|s|!s.is_empty()&&codevalanche_ai_connections::zod_len(s)<=160).ok_or_else(invalid)?;
    let max=match input.get("maxResults"){None=>40,Some(v)=>v.as_u64().filter(|v|(1..=80).contains(v)).ok_or_else(invalid)? as usize};
    let trimmed=query.trim();let needle=trimmed.to_lowercase();let mut found=vec![];
    let mut skipped = search::AnswerGaps::of(files);
    if !needle.is_empty() {
        // The public order is all path hits, then the first matching line of
        // each file, then the second, etc. A full first round is definitive.
        let mut ordered: Vec<_> = files.iter().filter(|f| tree::readable(&f.path).is_ok()).collect();
        ordered.sort_by(|a,b| a.path.cmp(&b.path));
        for file in &ordered {
            // An unread folder stands for what is below it. It is not a file.
            if !file.path.ends_with('/') && file.path.to_lowercase().contains(&needle) {
                let (kind, label) = file_kind(&file.path);
                found.push((0, 0, &file.path, 1, json!({"path":file.path,"lineNumber":1,"linePreview":format!("Path match: {}",file.path),"matchType":"path","kind":kind,"kindLabel":label})));
                if found.len() == max { break; }
            }
        }
        let mut first_round = found.len();
        for file in ordered {
            if first_round == max { break; }
            let body;
            let content = match (file.content.as_deref(), root) {
                (Some(text), _) => text,
                (None, Some(root)) if file.skip.is_none() => {
                    let Some(text) = unless_unreadable_in(root, search::inventory_body(root, file))? else {
                        skipped.add_unread(root, &file.path);
                        continue;
                    };
                    body = text;
                    &body
                }
                _ => continue,
            };
            let mut rank = 0;
            let mut classification = None;
            for (line_number, line) in content.split('\n').enumerate() {
                if !line.to_lowercase().contains(&needle) { continue; }
                if rank == 0 { first_round += 1; }
                let (kind, label) = *classification.get_or_insert_with(|| file_kind(&file.path));
                found.push((1, rank, &file.path, line_number+1, json!({"path":file.path,"lineNumber":line_number+1,"linePreview":line.trim().chars().take(240).collect::<String>(),"matchType":"content","kind":kind,"kindLabel":label})));
                rank += 1;
                if first_round == max || rank > max - first_round { break; }
            }
        }
    }
    found.sort_by(|a,b|a.0.cmp(&b.0).then(a.1.cmp(&b.1)).then(a.2.cmp(&b.2)).then(a.3.cmp(&b.3)));
    let results:Vec<Value>=found.into_iter().take(max).map(|r|r.4).collect();
    Ok(with_skipped(json!({"summary":format!("Found {} code matches for \"{query}\".",results.len()),"changedPaths":[],"payload":{"query":trimmed,"results":results}}), skipped))
}
pub fn invoke(ctx:&ProjectsContext,m:&Value,name:&str,input:&Value)->ProjectsResult<Value>{
    let started=std::time::Instant::now();let started_at=ctx.timestamp()?;
    let outcome=(||{
        let current=super::ledger::fresh(ctx,m,"tool.invoke")?;let root=ctx.root(&current)?;
        if !input.is_object(){return Err(ProjectsError::new(400,"","Invalid workspace agent tool input."));}
        match name{
            "list_files"=>list_workspace(&root,input),
            "read_file"=>{let path=input["path"].as_str().filter(|v|!v.is_empty()).ok_or_else(||ProjectsError::new(400,"","Invalid read_file input."))?;let path=tree::readable(path)?;let absolute=fs::checked_path(&root,&path,false)?;let read=tree::read_at(&absolute,false)?;let content=read["content"].as_str().ok_or_else(||ProjectsError::new(404,"",format!("Workspace file does not exist: {path}")))?;Ok(json!({"summary":format!("Read {path}."),"changedPaths":[],"payload":{"path":path,"content":content,"lineCount":line_count(content),"sizeBytes":content.len()}}))},
            "search_codebase"=>search_files(&search::tool_inventory(&root)?,input,Some(&root)),
            _=>Err(ProjectsError::new(409,"","Public tool invocation is unavailable.")),
        }
    })();
    let completed=(chrono::DateTime::parse_from_rfc3339(&started_at).unwrap()+chrono::Duration::milliseconds(started.elapsed().as_millis() as i64)).to_rfc3339_opts(chrono::SecondsFormat::Millis,true);
    let (status,summary,paths,data)=match outcome{Ok(result)=>("success",result["summary"].clone(),result["changedPaths"].clone(),result["payload"].clone()),Err(error)=>("error",json!(error.message),json!([]),Value::Null)};
    let invocation=json!({"id":format!("cwat_{}",super::ledger::uuid()),"workspaceId":m["id"],"toolName":name,"status":status,"summary":summary,"writeAccess":false,"changedPaths":paths,"input":super::ledger::redact(input),"data":data,"startedAt":started_at,"completedAt":completed,"durationMs":started.elapsed().as_millis() as u64});
    let _=super::history::record(ctx,m,&invocation,&codevalanche_projects::files::actor_metadata(ctx));
    Ok(invocation)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The same cases are run on the screen's own reading of a file name.
    #[test]
    fn the_kind_of_a_file_is_the_one_the_screen_shows() {
        let cases: Value =
            serde_json::from_str(include_str!("../../../../../../tests/fixtures/both-sides/projects.json")).unwrap();
        for case in cases["fileKinds"].as_array().unwrap() {
            let (kind, label) = file_kind(case[0].as_str().unwrap());
            assert_eq!(json!([case[0], kind, label]), *case);
        }
    }

    /// One file of a project, listed but not read yet, as a large one is.
    fn listed(root: &std::path::Path) -> Vec<search::ProjectTextFile> {
        std::fs::create_dir(root).unwrap();
        std::fs::write(root.join("large.txt"), "needle\n".repeat(200)).unwrap();
        let inventory = search::tool_inventory(root).unwrap();
        assert!(inventory[0].content.is_none() && inventory[0].skip.is_none());
        inventory
    }

    #[test]
    fn a_body_that_cannot_be_read_any_more_is_named() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project");
        let inventory = listed(&root);
        std::fs::hard_link(root.join("large.txt"), dir.path().join("second.txt")).unwrap();
        let searched = search_files(&inventory, &json!({"query":"needle"}), Some(&root)).unwrap();
        assert_eq!(searched["payload"]["results"], json!([]));
        let shown = list_files(&root, inventory, 80, false).unwrap();
        assert_eq!(shown["payload"]["files"], json!([]));
        for answer in [searched, shown] {
            let skipped = json!([{"path":"large.txt","reason":"unreadable"}]);
            assert_eq!(answer["payload"]["skippedFiles"], skipped);
            assert_eq!(answer["payload"]["skippedFileCount"], 1);
        }
    }

    #[test]
    fn a_project_folder_lost_between_the_list_and_the_read_is_an_error() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project");
        let inventory = listed(&root);
        std::fs::remove_dir_all(&root).unwrap();
        search_files(&inventory, &json!({"query":"needle"}), Some(&root)).unwrap_err();
        list_files(&root, inventory, 80, false).unwrap_err();
    }

    #[test]
    fn an_unread_folder_is_not_a_path_match() {
        let folder = search::ProjectTextFile {
            path: "closed/".into(),
            content: None,
            size: 0,
            skip: Some("unreadable"),
        };
        let answer = search_inventory(&[folder], &json!({"query":"closed"})).unwrap();
        assert_eq!(answer["payload"]["results"], json!([]));
        assert_eq!(answer["payload"]["skippedFiles"][0]["path"], "closed/");
    }
}
