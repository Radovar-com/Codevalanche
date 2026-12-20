use crate::{
    archive, check,
    paths::{self, WORK},
    Result,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use codevalanche_conversations::{attachments, conversations, messages, Context};
use codevalanche_fs_journal::{
    atomic::{replace_writable_file, AtomicWriteOptions},
    FsLimits,
};
use codevalanche_projects::{studio, ProjectsContext};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::BTreeSet, path::Path};

fn private(key: &str) -> bool {
    let key = key.to_ascii_lowercase().replace(['-', '_', '.'], "");
    [
        "apikey",
        "password",
        "secret",
        "credential",
        "authorization",
        "cookie",
        "privatekey",
        "accesstoken",
        "refreshtoken",
        "authtoken",
        "bearer",
        "sessiontoken",
        "idtoken",
        "clientkey",
        "ciphertext",
    ]
    .iter()
    .any(|needle| key.contains(needle))
        || key.ends_with("token")
        || key.contains("nativepermission:")
        || matches!(
            key.as_str(),
            "token"
                | "auth"
                | "headers"
                | "env"
                | "environment"
                | "signature"
                | "proxy"
                | "permissions"
                | "environmentvariables"
                | "secrets"
                | "signingkey"
        )
}

pub fn sensitive(text: &str) -> bool {
    codevalanche_redaction::contains_token(text)
        || text.contains("-----BEGIN PRIVATE KEY-----")
        || text.contains("-----BEGIN OPENSSH PRIVATE KEY-----")
        || text.contains("-----BEGIN RSA PRIVATE KEY-----")
        || text.split("://").skip(1).any(|rest| {
            let url = rest
                .split([' ', '\n', '\r', '\t', '"'])
                .next()
                .unwrap_or_default();
            url.split('/')
                .next()
                .is_some_and(|authority| authority.contains('@'))
                || url.split_once('?').is_some_and(|(_, query)| {
                    query
                        .split('&')
                        .any(|kv| kv.split_once('=').is_some_and(|(key, _)| private(key)))
                })
        })
}

// Rewriting hashed journal rows would invalidate them. Refuse the export when
// a credential is present instead of silently dropping a message or attachment.
fn inspect_fields(value: &Value) -> Result<()> {
    match value {
        Value::Array(values) => {
            for v in values {
                inspect_fields(v)?;
            }
        }
        Value::Object(map) => {
            for (k, v) in map {
                if v.is_string() && !v.as_str().unwrap_or_default().is_empty() {
                    let key = k.to_ascii_lowercase().replace(['-', '_', '.'], "");
                    check(!matches!(
                        key.as_str(),
                        "apikey"
                            | "password"
                            | "privatekey"
                            | "bearertoken"
                            | "accesstoken"
                            | "refreshtoken"
                            | "secret"
                            | "clientsecret"
                            | "authorization"
                            | "proxyauthorization"
                            | "idtoken"
                            | "authtoken"
                            | "cookie"
                            | "setcookie"
                    ))?;
                }
                inspect_fields(v)?;
            }
        }
        Value::String(s) => check(!sensitive(s))?,
        _ => (),
    }
    Ok(())
}

pub fn inspect_content(bytes: &[u8]) -> Result<()> {
    if let Ok(text) = std::str::from_utf8(bytes) {
        check(!sensitive(text))?;
        if text.trim_start().starts_with(['{', '[']) {
            if let Ok(value) = serde_json::from_slice::<Value>(bytes) {
                inspect_fields(&value)?;
            }
        }
    }
    Ok(())
}

pub fn clean(v: &mut Value) {
    match v {
        Value::Object(o) => {
            o.retain(|key, value| !private(key) && !value.as_str().is_some_and(sensitive));
            for value in o.values_mut() {
                clean(value);
            }
        }
        Value::Array(a) => a.iter_mut().for_each(clean),
        Value::String(s) if sensitive(s) => *v = Value::Null,
        _ => (),
    }
}

pub fn record(name: &str, bytes: Vec<u8>, stage: Option<&Path>) -> Result<Vec<u8>> {
    if name.starts_with("generated-images/") {
        check(
            name.split('/').nth(1).and_then(|f| f.split('.').next())
                == Some(&format!("{:x}", Sha256::digest(&bytes))),
        )?;
    } else if name.ends_with(".json") {
        let mut doc: Value = serde_json::from_slice(&bytes)?;
        if crate::connections::allowed(name) {
            return crate::connections::record(name, doc);
        }
        if name == paths::SETTINGS
            || name == "harness-choices.json"
            || (name.ends_with("/studio-ui-state.json") && !name.contains("/.creator/"))
        {
            check(doc.is_object())?;
            if name == paths::SETTINGS && doc.get("schemaVersion").is_some() {
                doc = codevalanche_settings_domain::redact_settings(&doc);
                if let Some(rows) = doc["providers"].as_array_mut() {
                    for row in rows {
                        if row.get("secretRef").is_some() {
                            row["enabled"] = json!(false);
                            row["activation"] = json!("disabled");
                        }
                    }
                }
            }
            clean(&mut doc);
            if name == paths::SETTINGS && doc.get("schemaVersion").is_some() {
                codevalanche_settings_domain::parse_settings(&doc.to_string())
                    .map_err(|_| "settings")?;
            }
            return Ok(serde_json::to_vec(&doc)?);
        }
        inspect_fields(&doc)?;
        if name.ends_with("/workspace.json") {
            let (folder, _) = name.split_once("/.creator/").ok_or("manifest")?;
            check(doc["id"] == folder.rsplit('/').next().ok_or("id")?)?;
            doc["rootDir"] = json!(stage.map(|root| root.join(folder)).unwrap_or_default());
            if doc["gitManagement"] == "external_read_only" {
                doc["gitManagement"] = json!("codevalanche");
            }
            return Ok(serde_json::to_vec(&doc)?);
        }
    }
    if name.ends_with(".jsonl") {
        for line in bytes.split(|&b| b == b'\n') {
            inspect_content(line)?;
        }
    }
    Ok(bytes)
}

fn verify_attachments(
    ctx: &Context,
    wid: &str,
    folder: &Path,
    rows: &[messages::Message],
    outputs: &mut crate::outputs::Files,
) -> Result<()> {
    let index = folder.join(".creator/chat-attachments/index.json");
    let mut attachments_by_id = std::collections::BTreeMap::new();
    if paths::exists(&index)? {
        let document: Value = serde_json::from_slice(&archive::bytes(&index)?)?;
        for entry in document["attachments"].as_array().ok_or("attachments")? {
            let id = entry["id"].as_str().ok_or("id")?;
            let relative = entry["assetRelativePath"].as_str().ok_or("asset")?;
            check(
                relative.starts_with(".creator/chat-attachments/")
                    && relative.ends_with(".b64")
                    && paths::allowed(&format!(
                        "{WORK}/{}/{wid}/{relative}",
                        ctx.projects.tenant_id
                    )),
            )?;
            let data = archive::bytes(&folder.join(relative))?;
            let bytes = STANDARD.decode(std::str::from_utf8(&data)?.trim())?;
            inspect_content(&bytes)?;
            attachments::integrity(
                entry["fileName"].as_str().ok_or("file")?,
                entry["mimeType"].as_str().ok_or("mime")?,
                &bytes,
            )
            .map_err(|_| "asset")?;
            check(
                entry["sizeBytes"] == bytes.len()
                    && attachments_by_id
                        .insert(id.to_owned(), bytes.len())
                        .is_none(),
            )?;
        }
    }
    for message in rows {
        if let Some(items) = message.extra.get("attachments").and_then(Value::as_array) {
            for item in items {
                let size = if let Some(id) = item["generatedImageId"].as_str() {
                    attachments::read_generated(
                        ctx,
                        wid,
                        id,
                        &ctx.projects.profile_dir.join("generated-images"),
                        None,
                    )
                    .map_err(|_| "generated")?
                    .bytes
                    .len()
                } else if item["origin"] == "agent" && item["sourcePath"].is_string() {
                    outputs.require(
                        ctx,
                        wid,
                        item["sourcePath"].as_str().ok_or("path")?,
                        item["sizeBytes"].as_u64().ok_or("size")?,
                    )?;
                    continue;
                } else {
                    *attachments_by_id
                        .get(item["id"].as_str().ok_or("id")?)
                        .ok_or("missing_attachment")?
                };
                check(item["sizeBytes"] == size)?;
            }
        }
    }
    Ok(())
}

pub(super) fn project<'a>(root: &Path, folder: &'a str) -> Result<(ProjectsContext, &'a str)> {
    let mut parts = folder.split('/');
    let tenant = parts.nth(1).ok_or("tenant")?;
    let wid = parts.next().ok_or("workspace")?;
    let ctx = ProjectsContext {
        storage_root: root.join(WORK),
        profile_dir: root.to_owned(),
        home_dir: root.join("unused"),
        tenant_id: tenant.into(),
        owner_id: "local-user".into(),
        now: "2026-01-01T00:00:00.000Z".into(),
        authorization: None,
    };
    Ok((ctx, wid))
}

pub fn verify(
    root: &Path,
    dest: &Path,
    deletion_profile: &Path,
    outputs: &mut crate::outputs::Files,
) -> Result<()> {
    crate::connections::verify(root)?;
    let names = paths::inventory(root)?;
    check(crate::deletions::excluded_turns(root, deletion_profile, &names)?.is_empty())?;
    let names: BTreeSet<_> = names.iter().map(String::as_str).collect();
    for name in &names {
        let Some((folder, _)) = name.split_once("/.creator/") else {
            continue;
        };
        let manifest = format!("{folder}/.creator/workspace.json");
        check(names.contains(manifest.as_str()))?;
        if *name != manifest {
            continue;
        }
        let (projects, wid) = project(root, folder)?;
        let ctx = Context::new(projects);
        let m = ctx.projects.manifest(wid).map_err(|_| "project")?;
        studio::ui::read(&ctx.projects, &m).map_err(|_| "draft")?;
        conversations::list(&ctx, wid, "all").map_err(|_| "conversations")?;
        let rows = messages::list_all(&ctx, wid).map_err(|_| "messages")?;
        verify_attachments(&ctx, wid, &root.join(folder), &rows, outputs)?;
        if root != dest {
            let path = root.join(manifest);
            let bytes = record(name, archive::bytes(&path)?, Some(dest))?;
            replace_writable_file(
                &path,
                &bytes,
                &AtomicWriteOptions::durable(),
                &FsLimits::DEFAULT,
            )?;
        }
    }
    Ok(())
}
