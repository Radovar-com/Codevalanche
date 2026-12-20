//! Validate the tool arguments and bind replay receipts to the authenticated run and call.
use super::{id, invalid, store, MAX_CALLS};
use crate::{files::tree, ProjectsResult};
use serde_json::{Map, Value};
use std::path::Path;
use uuid::Uuid;
pub(super) struct Request<'a> {
    pub(super) title: &'a str,
    pub(super) path: String,
    pub(super) page: Option<Uuid>,
    pub(super) base_version: Option<u64>,
    pub(super) summary: Option<&'a str>,
}

/// The three page entry points accept the same file type after path validation.
pub(super) fn require_html(path: Option<String>) -> ProjectsResult<String> {
    path.filter(|p| p.to_ascii_lowercase().ends_with(".html"))
        .ok_or_else(|| super::invalid_issue("page_html", "Choose an HTML file inside the working folder."))
}

fn string<'a>(args: &'a Map<String, Value>, key: &str) -> ProjectsResult<Option<&'a str>> {
    args.get(key)
        .map(|v| {
            v.as_str()
                .ok_or_else(|| invalid("Page arguments must be text."))
        })
        .transpose()
}

impl<'a> Request<'a> {
    pub(super) fn parse(args: &'a Map<String, Value>) -> ProjectsResult<Self> {
        if args.keys().any(|k| {
            !matches!(
                k.as_str(),
                "path" | "title" | "page_id" | "base_version" | "summary"
            )
        }) {
            return Err(invalid("The publication contains an unknown argument."));
        }
        let title = string(args, "title")?.unwrap_or_default().trim();
        if title.chars().count() > 60
            || !(2..=4).contains(&title.split_whitespace().count())
            || title.chars().any(char::is_control)
        {
            return Err(invalid(
                "Use a title of two to four words, up to 60 characters.",
            ));
        }
        let summary = string(args, "summary")?;
        if summary.is_some_and(|s| s.chars().count() > 200) {
            return Err(invalid("Keep the version summary within 200 characters."));
        }
        let path = require_html(string(args, "path")?.and_then(tree::safe_artifact_path))?;
        let path = tree::readable(&path)?;
        let page = string(args, "page_id")?.map(id).transpose()?;
        let base_version = args
            .get("base_version")
            .map(|v| {
                v.as_u64()
                    .filter(|n| (1..=u64::from(u32::MAX)).contains(n))
                    .ok_or_else(|| {
                        invalid("Use the positive base_version returned by codevalanche_page_read.")
                    })
            })
            .transpose()?;
        if page.is_none() && base_version.is_some() {
            return Err(invalid("Omit base_version when creating a page."));
        }
        Ok(Self {
            title,
            path,
            page,
            base_version,
            summary,
        })
    }
}

pub(super) struct CallIdentity {
    pub(super) run_key: String,
    pub(super) call_key: String,
    pub(super) args_hash: String,
}
impl CallIdentity {
    pub(super) fn from_request(
        request: &Request,
        conversation_id: &str,
        agent: &str,
        run_id: &str,
        call_id: &str,
    ) -> ProjectsResult<Self> {
        if [conversation_id, agent, run_id, call_id]
            .iter()
            .any(|s| s.trim().is_empty())
        {
            return Err(invalid(
                "Publication needs a conversation, agent, run and tool call.",
            ));
        }
        let run_key = tree::hash(&serde_json::to_vec(&(conversation_id, agent, run_id))?);
        let call_key = tree::hash(call_id.as_bytes());
        let args_hash = tree::hash(&serde_json::to_vec(&(
            &request.path,
            request.title,
            request.page,
            request.summary,
        ))?);
        // Keep existing creation and person receipts replayable across upgrades.
        let args_hash = match request.base_version {
            Some(base) => tree::hash(&serde_json::to_vec(&(args_hash, base))?),
            None => args_hash,
        };
        Ok(Self {
            run_key,
            call_key,
            args_hash,
        })
    }
    pub(super) fn replay(
        &self,
        root: &Path,
        project: &str,
        run: &store::Run,
    ) -> ProjectsResult<Option<Value>> {
        if let Some(prior) = run.get(&self.call_key) {
            if prior.arguments_hash != self.args_hash {
                return Err(invalid(
                    "This tool call was already used for another publication.",
                ));
            }
            let page_id = prior.receipt["page_id"]
                .as_str()
                .ok_or_else(store::corrupt)?;
            store::page(root, project, id(page_id)?)?;
            return Ok(Some(prior.receipt.clone()));
        }
        if run.len() >= MAX_CALLS {
            return Err(invalid(
                "This turn has reached its limit of six publications.",
            ));
        }
        Ok(None)
    }
}
