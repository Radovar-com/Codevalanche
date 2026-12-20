//! HTTP archive compatibility; native owners provide all admission/evidence.
use super::{deletion, ArchiveEvidence, ArchivePolicy};
use crate::{
    http::{Request, Response},
    imports::http::{bounded_size_issue, invalid, Body},
    Context, Result,
};
use codevalanche_conversation_import::JsString;
use codevalanche_projects::registry::{ProjectAutomationService, ProjectLifecycleService};
use serde::Serialize;
use serde_json::json;
use std::collections::BTreeSet;

pub struct ArchiveServices<'a> {
    pub evidence: &'a dyn ArchiveEvidence,
    pub policy: &'a dyn ArchivePolicy,
    pub automation: &'a dyn ProjectAutomationService,
    pub lifecycle: &'a dyn ProjectLifecycleService,
}
pub fn handle(
    ctx: &Context,
    request: &Request<'_>,
    services: &ArchiveServices<'_>,
) -> Result<Response> {
    if request.body.len() > 1024 * 1024 {
        return Response::json(
            413,
            &json!({"ok":false,"error":"Request body is too large."}),
        );
    }
    match (request.method, request.path) {
        ("GET", "/api/codevalanche-desktop/archive/workspaces") => {
            Response::json(200, &super::workspaces(ctx)?)
        }
        ("DELETE", "/api/codevalanche-desktop/archive/workspaces") => {
            let Some(body) = Body::parse(request.body) else {
                return malformed("Invalid removed-project deletion.");
            };
            let parsed = strict(&body, &["workspaceIds"])
                .then(|| {
                    body.field("workspaceIds")?
                        .array()?
                        .into_iter()
                        .map(|v| String::from_utf16(v.string()?.units()).ok())
                        .collect::<Option<Vec<String>>>()
                })
                .flatten()
                .filter(|ids| {
                    !ids.is_empty()
                        && ids.len() <= 500
                        && ids.iter().all(|s| {
                            let bytes = s.as_bytes();
                            !bytes.is_empty()
                                && bytes.len() <= 128
                                && bytes[0].is_ascii_alphanumeric()
                                && bytes
                                    .iter()
                                    .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(b))
                        })
                });
            let Some(parsed) = parsed else {
                return Response::json(
                    400,
                    &json!({"ok":false,"errorCode":"removed_projects_delete_invalid"}),
                );
            };
            Response::json(
                200,
                &super::delete_removed(ctx, &parsed, services.automation, services.lifecycle)?,
            )
        }
        ("DELETE", "/api/codevalanche-desktop/archive/conversations/delete") => {
            let Some(body) = Body::parse(request.body) else {
                return malformed("Invalid archive deletion.");
            };
            let parsed = parse_archive(&body);
            let Some((project_id, references)) = parsed else {
                return Response::json(
                    400,
                    &json!({"ok":false,"errorCode":"archive_delete_invalid"}),
                );
            };
            let mut native = Vec::new();
            let mut failed = Vec::<Failed>::new();
            for (workspace_id, conversation_id) in references {
                match String::from_utf16(conversation_id.units()) {
                    Ok(cid) => native.push(deletion::Reference {
                        workspace_id,
                        conversation_id: cid,
                    }),
                    Err(_) => {
                        // The body is schema-valid. Native identity services cannot
                        // represent this identifier, so retain it in a per-row error.
                        failed.push(Failed {
                            workspace_id,
                            conversation_id,
                            reason: "error".into(),
                        });
                    }
                }
            }
            let mut deleted = Vec::<deletion::Reference>::new();
            if !native.is_empty() {
                let result = deletion::delete(
                    ctx,
                    &deletion::Request {
                        project_id,
                        conversation_ids: native,
                    },
                    services.evidence,
                )?;
                for row in result["deleted"].as_array().expect("native deletion refs") {
                    deleted.push(deletion::Reference {
                        workspace_id: row["workspaceId"]
                            .as_str()
                            .expect("native workspace identity")
                            .into(),
                        conversation_id: row["conversationId"]
                            .as_str()
                            .expect("native conversation identity")
                            .into(),
                    });
                }
                for row in result["failed"].as_array().expect("native refusal refs") {
                    failed.push(Failed {
                        workspace_id: row["workspaceId"]
                            .as_str()
                            .expect("native workspace identity")
                            .into(),
                        conversation_id: row["conversationId"]
                            .as_str()
                            .expect("native conversation identity")
                            .into(),
                        reason: row["reason"]
                            .as_str()
                            .expect("native refusal reason")
                            .into(),
                    });
                }
            }
            failed.sort_by(|a, b| {
                a.workspace_id
                    .cmp(&b.workspace_id)
                    .then(a.conversation_id.cmp(&b.conversation_id))
            });
            #[derive(Serialize)]
            struct Envelope {
                ok: bool,
                deleted: Vec<deletion::Reference>,
                failed: Vec<Failed>,
            }
            Response::json(
                200,
                &Envelope {
                    ok: true,
                    deleted,
                    failed,
                },
            )
        }
        ("GET", "/api/codevalanche-desktop/archive/sweep-plan") => {
            let mut issues = Vec::new();
            if request
                .query
                .get("preview")
                .is_some_and(|s| s.chars().count() > 8)
            {
                issues.push(bounded_size_issue("preview", 8));
            }
            if let Some(days) = request.query.get("previewDays") {
                if days.is_empty() || days.len() > 6 || !days.bytes().all(|b| b.is_ascii_digit()) {
                    issues.push(json!({"code":"invalid_format","path":["previewDays"],"message":"Invalid string: must match pattern /^\\d{1,6}$/u"}));
                }
            }
            if !issues.is_empty() {
                return invalid("archive_sweep_plan_query_invalid", issues);
            }
            let result = super::sweep::response(
                ctx,
                request.query.get("preview").is_some_and(|s| s == "1"),
                request
                    .query
                    .get("previewDays")
                    .and_then(|s| s.parse::<u32>().ok()),
                services.evidence,
                services.policy,
            );
            match result {
                Ok(json) => Response::raw_json(200, json),
                Err(error) => Response::json(500, &json!({"ok":false,"error":error.message})),
            }
        }
        _ => Response::json(405, &json!({"ok":false,"error":"Method not allowed"})),
    }
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Failed {
    workspace_id: String,
    conversation_id: JsString,
    reason: String,
}
fn strict(body: &Body, fields: &[&str]) -> bool {
    body.keys().is_some_and(|keys| {
        keys.iter()
            .all(|k| fields.iter().any(|allowed| k == *allowed))
    })
}
fn parse_archive(body: &Body) -> Option<(String, BTreeSet<(String, JsString)>)> {
    if !strict(body, &["projectId", "conversationIds"]) {
        return None;
    }
    let project_id = String::from_utf16(body.field("projectId")?.string()?.units()).ok()?;
    let refs = body.field("conversationIds")?.array()?;
    if refs.is_empty() || refs.len() > 25_000 {
        return None;
    }
    let mut result = BTreeSet::new();
    for reference in refs {
        if !strict(&reference, &["workspaceId", "conversationId"]) {
            return None;
        }
        let wid = String::from_utf16(reference.field("workspaceId")?.string()?.units()).ok()?;
        let cid = reference.field("conversationId")?.string()?;
        if cid.is_empty() || cid.len() > 96 {
            return None;
        }
        let validation = deletion::Request {
            project_id: project_id.clone(),
            conversation_ids: vec![deletion::Reference {
                workspace_id: wid.clone(),
                conversation_id: "x".into(),
            }],
        };
        if !deletion::validate(&validation) {
            return None;
        }
        result.insert((wid, cid));
    }
    Some((project_id, result))
}
fn malformed(error: &str) -> Result<Response> {
    Response::json(
        400,
        &json!({"ok":false,"error":error,"issues":[{"code":"invalid_json","path":[],"message":"Request body is not valid JSON."}]}),
    )
}
