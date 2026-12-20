//! Retained tool-history reader. Mutation stays in the durable execution channel.
use codevalanche_projects::{files::tree, fs, studio, ProjectsContext, ProjectsResult};
use serde_json::{json, Value};

fn protected_path(value: &Value, key: &str) -> bool {
    match value {
        Value::String(path) => {
            let key=key.to_ascii_lowercase();
            (key.ends_with("path") || key.ends_with("paths")) && tree::readable(path).is_err()
        }
        Value::Array(values) => values.iter().any(|value| protected_path(value,key)),
        Value::Object(values) => values.iter().any(|(key,value)| protected_path(value,key)),
        _ => false,
    }
}

pub fn read(ctx: &ProjectsContext, manifest: &Value) -> ProjectsResult<Value> {
    ctx.authorize_workspace(manifest,"workspace.read")?;
    let metadata=ctx.metadata_root(manifest)?;
    let path=fs::checked_path(&metadata,".creator/agent-tools.json",false)?;
    let source=match std::fs::read_to_string(path) {
        Ok(source)=>source,
        Err(error) if error.kind()==std::io::ErrorKind::NotFound=>String::new(),
        Err(error)=>return Err(error.into()),
    };
    let raw=if source.trim().is_empty(){json!({"workspaceId":manifest["id"],"entries":[]})}else{serde_json::from_str(&source)?};
    let mut history=studio::history::normalize("tools",&raw)?;
    if let Some(entries)=history["entries"].as_array_mut(){
        entries.retain(|entry| !protected_path(&entry["input"],""));
        for entry in entries {
            if let Some(paths)=entry["changedPaths"].as_array_mut(){
                paths.retain(|path| path.as_str().is_some_and(|path|tree::readable(path).is_ok()));
            }
        }
    }
    Ok(history)
}

/// Append the trusted actor projection, preserving duplicate-id payload truth.
pub fn record(ctx: &ProjectsContext, manifest: &Value, invocation: &Value, actor_metadata: &Value) -> ProjectsResult<Value> {
    let mut entry=invocation.clone();
    if let Some(o)=entry.as_object_mut(){o.remove("data");for key in ["actorUserId","actorTenantId","requestId","authProvider","entitlementSource"] {o.insert(key.into(),actor_metadata.get(key).cloned().unwrap_or_else(||json!("legacy:unknown")));}}
    let normalized=studio::history::normalize("tools",&json!({"workspaceId":manifest["id"],"entries":[entry]}))?;
    let entry=normalized["entries"][0].clone();
    super::ledger::update(ctx,manifest,".creator/agent-tools.json","tool.invoke",|source|{
        let doc=source.unwrap_or_else(||json!({"workspaceId":manifest["id"],"entries":[]}));
        let normalized=studio::history::normalize("tools",&doc)?;
        let mut entries=normalized["entries"].as_array().unwrap().clone();
        let persisted=if let Some(existing)=entries.iter().find(|e|e["id"]==entry["id"]){
            let mut a=existing.clone();let mut b=entry.clone();a.as_object_mut().unwrap().remove("requestId");b.as_object_mut().unwrap().remove("requestId");
            if a!=b{return Err(codevalanche_projects::ProjectsError::new(500,"",format!("workspace_agent_tool_history_id_conflict:{}",entry["id"].as_str().unwrap_or(""))))}
            existing.clone()
        }else{entries.push(entry.clone());entry.clone()};
        if entries.len()>120{entries.drain(..entries.len()-120);}
        Ok((json!({"workspaceId":manifest["id"],"entries":entries}),persisted))
    })
}
