//! Own the page manifest and replay one interrupted publication under the workspace writer lock.
use super::{invalid, missing, MAX_BYTES, MAX_VERSIONS};
use crate::{files::tree, fs, ProjectsError, ProjectsResult};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::BTreeMap, path::Path};
use uuid::Uuid;

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Author {
    pub conversation_id: Option<String>,
    pub agent: String,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Version {
    pub version: u64,
    pub at: String,
    pub by: Value,
    pub summary: Option<String>,
    pub bytes: usize,
    pub sha256: String,
    pub checks: Option<Value>,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Page {
    pub page_id: Uuid,
    #[serde(default = "legacy_kind")]
    pub kind: String,
    pub project_id: String,
    pub title: String,
    pub created_at: String,
    pub created_by: Author,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_by_run_id: Option<String>,
    pub source: Value,
    pub latest_version: u64,
    pub versions: Vec<Version>,
}

pub(super) const HTML_KIND: &str = "html";
fn legacy_kind() -> String {
    HTML_KIND.to_owned()
}

/// The complete native registry today: only HTML has a reader, checker, publisher and exporter.
fn supported(kind: &str) -> bool {
    kind == HTML_KIND
}
fn require_supported(kind: &str) -> ProjectsResult<()> {
    if supported(kind) {
        Ok(())
    } else {
        Err(ProjectsError::new(
            409,
            "page_kind_unsupported",
            "This page opens in a newer version of the app.",
        ))
    }
}
fn kind(document: &Value) -> ProjectsResult<&str> {
    document
        .get("kind")
        .map_or(Ok(HTML_KIND), |value| value.as_str().ok_or_else(corrupt))
}

impl Page {
    pub fn link(&self) -> String {
        format!("codevalanche://page/{}", self.page_id)
    }

    pub fn latest(&self) -> ProjectsResult<&Version> {
        self.versions
            .last()
            .filter(|v| v.version == self.latest_version && v.version > 0)
            .ok_or_else(corrupt)
    }

    pub fn receipt(&self) -> Value {
        json!({"page_id":self.page_id, "version":self.latest_version,"link":self.link(),"checks":self.versions.last().and_then(|v| v.checks.as_ref())})
    }

    pub(super) fn append_version(
        &mut self,
        title: &str,
        at: String,
        summary: Option<&str>,
        by: Value,
        html: &str,
        checks: Option<Value>,
    ) -> ProjectsResult<(bool, Option<Version>)> {
        require_supported(&self.kind)?;
        let sha256 = tree::hash(html.as_bytes());
        if self.versions.last().is_some_and(|v| v.sha256 == sha256) {
            return Ok((false, None));
        }
        self.latest_version = self.latest_version.checked_add(1).ok_or_else(corrupt)?;
        self.title = title.to_owned();
        self.versions.push(Version {
            version: self.latest_version,
            at,
            summary: summary.map(str::to_owned),
            by,
            bytes: html.len(),
            sha256,
            checks,
        });
        let retired = (self.versions.len() > MAX_VERSIONS).then(|| self.versions.remove(1));
        Ok((true, retired))
    }
}

pub(super) fn corrupt() -> ProjectsError {
    ProjectsError::new(
        409,
        "page_data_invalid",
        "The saved page could not be verified.",
    )
}

fn load<T: serde::de::DeserializeOwned>(root: &Path, name: &str) -> ProjectsResult<Option<T>> {
    let path = fs::checked_path(root, name, false)?;
    match fs::read_json(&path) {
        Ok(value) => Ok(serde_json::from_value(value)?),
        Err(e) if e.status == 404 => Ok(None),
        Err(e) => Err(e),
    }
}

pub(super) fn save(root: &Path, name: &str, data: &impl Serialize) -> ProjectsResult<()> {
    fs::write_json(
        &fs::checked_path(root, name, true)?,
        &serde_json::to_value(data)?,
    )
}

pub(super) fn page(root: &Path, project: &str, id: Uuid) -> ProjectsResult<Page> {
    decode_page(manifest(root, project, id)?, project, id)
}
fn manifest(root: &Path, project: &str, id: Uuid) -> ProjectsResult<Value> {
    let doc: Value = load(root, &format!("{id}/pagina.json"))?.ok_or_else(missing)?;
    if doc["pageId"] != id.to_string() || doc["projectId"] != project {
        return Err(missing());
    }
    Ok(doc)
}
pub(super) fn decode_page(doc: Value, project: &str, id: Uuid) -> ProjectsResult<Page> {
    require_supported(kind(&doc)?)?;
    let page: Page = serde_json::from_value(doc)?;
    if page.page_id != id || page.project_id != project {
        return Err(missing());
    }
    page.latest()?;
    Ok(page)
}
pub(super) fn summary(root: &Path, project: &str, id: Uuid) -> ProjectsResult<Value> {
    let doc = manifest(root, project, id)?;
    let kind = kind(&doc)?;
    // The common envelope remains readable without interpreting a future kind's version payload.
    let known = supported(kind);
    let mut row = json!({"pageId":id,"projectId":project,"kind":kind,"supported":known,
        "title":doc["title"],"latestVersion":doc["latestVersion"],"link":format!("codevalanche://page/{id}"),
        "createdBy":doc["createdBy"],"createdByRunId":doc["createdByRunId"],"createdAt":doc["createdAt"],"updatedAt":doc["createdAt"],
        "source":doc["source"],"openThreads":super::threads::open_count(root, id)});
    if known {
        row["updatedAt"] = json!(decode_page(doc, project, id)?.latest()?.at);
    } else if !row["title"].is_string() || row["latestVersion"].as_u64().is_none_or(|version| version == 0) {
        return Err(corrupt());
    }
    Ok(row)
}

/// What the list says of a page it cannot read: the name its file still carries, if it is JSON at all.
/// None for a folder without a manifest: the page was removed, or its first publication never finished.
pub(super) fn damaged(root: &Path, id: Uuid) -> Option<Value> {
    let name = format!("{id}/pagina.json");
    let on_disk = fs::checked_path(root, &name, false).map_or(true, |file| file.try_exists().unwrap_or(true));
    let title = load::<Value>(root, &name).ok().flatten().and_then(|doc| {
        let title = doc["title"].as_str()?;
        super::boards::label(title, 160).then(|| title.to_owned())
    });
    on_disk.then(|| json!({"pageId":id,"title":title,"damaged":true}))
}

pub(super) fn page_ids(root: &Path) -> ProjectsResult<Vec<Uuid>> {
    fs::assert_physical_directory(root)?;
    let mut ids = Vec::new();
    for entry in std::fs::read_dir(root)? {
        let entry = entry?;
        if let Some(id) = entry
            .file_name()
            .to_str()
            .and_then(|s| Uuid::parse_str(s).ok().filter(|u| u.to_string() == s))
        {
            if entry.file_type()?.is_dir() {
                ids.push(id);
            }
        }
    }
    ids.sort_unstable();
    Ok(ids)
}

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Call {
    pub arguments_hash: String,
    pub receipt: Value,
}
pub(super) type Run = BTreeMap<String, Call>;

pub(super) fn run(root: &Path, run_key: &str) -> ProjectsResult<Run> {
    Ok(load(root, &format!("runs/{run_key}.json"))?.unwrap_or_default())
}

pub(super) fn save_run(root: &Path, key: &str, run: &Run) -> ProjectsResult<()> {
    save(root, &format!("runs/{key}.json"), run)
}

pub(super) fn version_path(id: Uuid, version: u64) -> String {
    format!("{id}/v{version:04}/index.html")
}

#[derive(Serialize, Deserialize)]
pub(super) struct Pending {
    pub page: Page,
    pub html: String,
    pub run_key: String,
    pub run: Run,
    pub retired: Option<Version>,
}

#[cfg(test)]
thread_local! { pub(super) static STOP_AFTER_HTML: std::cell::Cell<bool> = const { std::cell::Cell::new(false) }; }

pub(super) const JOURNAL: &str = "publication.json";

pub(super) fn commit(root: &Path, project: &str, pending: &Pending) -> ProjectsResult<()> {
    save(root, JOURNAL, pending)?;
    finish(root, project, pending)
}

/// A newer app's page is told from a damaged one before its fields are read.
pub(super) fn require_known(page: &Value) -> ProjectsResult<()> {
    require_supported(kind(page)?)
}

pub(super) fn repair(root: &Path, project: &str) -> ProjectsResult<()> {
    if let Some(pending) = load::<Value>(root, JOURNAL)? {
        require_known(&pending["page"])?;
        let pending: Pending = serde_json::from_value(pending)?;
        finish(root, project, &pending)?;
    }
    Ok(())
}

fn finish(root: &Path, project: &str, pending: &Pending) -> ProjectsResult<()> {
    let page = &pending.page;
    require_supported(&page.kind)?;
    let name = format!("{}/pagina.json", page.page_id);
    let mut saved_version = 0;
    if let Some(current) = load::<Value>(root, &name)? {
        require_supported(kind(&current)?)?;
        saved_version = current["latestVersion"].as_u64().ok_or_else(corrupt)?;
    }
    let version = page.latest()?;
    let valid_key =
        pending.run_key.len() == 64 && pending.run_key.bytes().all(|b| b.is_ascii_hexdigit());
    if page.project_id != project
        || !valid_key
        || version.bytes != pending.html.len()
        || version.bytes > MAX_BYTES
        || tree::hash(pending.html.as_bytes()) != version.sha256
        || page.versions.len() > MAX_VERSIONS
    {
        return Err(corrupt());
    }
    let relative = version_path(page.page_id, version.version);
    let path = fs::checked_path(root, &relative, true)?;
    match fs::open_verified(&path) {
        Ok(_) => {
            if fs::read_verified(&path)? != pending.html.as_bytes() {
                if saved_version >= version.version {
                    return Err(corrupt());
                }
                // Left by an interrupted save whose journal was set aside: no saved version names it.
                fs::write_atomic(&path, pending.html.as_bytes())?;
            }
        }
        Err(e) if e.status == 404 => fs::write_atomic(&path, pending.html.as_bytes())?,
        Err(e) => return Err(e),
    }
    #[cfg(test)]
    if STOP_AFTER_HTML.with(|fault| fault.replace(false)) {
        return Err(ProjectsError::new(
            500,
            "interrupted",
            "Simulated interruption after HTML.",
        ));
    }
    save(root, &format!("{}/pagina.json", page.page_id), page)?;
    save_run(root, &pending.run_key, &pending.run)?;
    if let Some(retired) = &pending.retired {
        let number = retired.version;
        if number < 2
            || number >= page.latest_version.saturating_sub(19)
            || page.versions.iter().any(|v| v.version == number)
        {
            return Err(invalid("The retained version list could not be verified."));
        }
        let path = fs::checked_path(root, &version_path(page.page_id, number), true)?;
        if path.try_exists()? {
            let saved = fs::read_verified(&path)?;
            if saved.len() != retired.bytes || tree::hash(&saved) != retired.sha256 {
                return Err(corrupt());
            }
        }
        match std::fs::remove_file(&path) {
            Ok(()) => {
                // Remove only the now-empty generated version folder.
                let dir = path.parent().ok_or_else(corrupt)?;
                super::export::clear(dir)?;
                let _ = std::fs::remove_dir(dir);
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            Err(e) => return Err(e.into()),
        }
    }
    save(root, JOURNAL, &Value::Null)
}
