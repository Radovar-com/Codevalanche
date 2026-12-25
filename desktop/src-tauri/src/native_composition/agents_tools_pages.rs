//! Give each provider the same page operations, scoped to its admitted project, model and checkout.
use super::{AgentContext, ModelChoice, Path, RunScope, Value};
use crate::native_composition::{
    agents_tools_computer, agents_tools_preview::wrap_untrusted_data, page_checker,
};
use codevalanche_projects::{pages, ProjectsError};
use serde_json::json;

#[path = "agents_tools_pages_revision.rs"]
mod revision;

const SOURCE: &str = "project page content, titles, diagnostics and any attached page screenshots";
const GUIDE: &str = include_str!("page_design_guide.md");
const BOARD_GUIDE: &str = include_str!("board_design_guide.md");
const EXAMPLE: &str = include_str!("page_design_example.html");

pub(super) struct Answer {
    text: String,
    screenshots: Vec<String>,
}

fn wrapped(text: &str) -> Result<String, String> {
    // A new host-supplied id is always valid. Never emit unwrapped page data on failure.
    wrap_untrusted_data(SOURCE, text, None).map_err(str::to_owned)
}

fn wrap_projected_strings(value: &mut Value) -> Result<(), String> {
    match value {
        Value::String(text) => *text = wrapped(text)?,
        Value::Array(items) => items.iter_mut().try_for_each(wrap_projected_strings)?,
        Value::Object(fields) => fields.values_mut().try_for_each(wrap_projected_strings)?,
        _ => {}
    }
    Ok(())
}

fn check_answer(result: &Value, images: bool) -> Result<Answer, String> {
    let screenshots = result["screenshots"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|item| images && item["mimeType"] == "image/png")
        .filter_map(|item| {
            item["data"]
                .as_str()
                .filter(|data| !data.is_empty())
                .map(str::to_owned)
        })
        .take(2)
        .collect();
    Ok(Answer {
        text: wrapped(&result["checks"].to_string())?,
        screenshots,
    })
}

pub(super) fn accepts_images(choice: &ModelChoice, acp_probe: Option<bool>) -> bool {
    acp_probe.unwrap_or_else(|| agents_tools_computer::model_sees_images(Some(&choice.driver_id), Some(&choice.model_id)))
}

pub(super) fn execute(
    ctx: &AgentContext,
    scope: &RunScope,
    choice: &ModelChoice,
    images: bool,
    cwd: &Path,
    run_id: &str,
    call_id: &str,
    tool: &str,
    arguments: &Value,
) -> Result<Answer, String> {
    let args = arguments
        .as_object()
        .ok_or("Page arguments must be an object.")?;
    let keys: &[&str] = match tool {
        "codevalanche_page_guide" | "codevalanche_page_list" => &[],
        "codevalanche_page_check" => &["path"],
        "codevalanche_page_read" => &["page_id", "version"],
        "codevalanche_page_publish" => &["title", "path", "page_id", "base_version", "summary"],
        "codevalanche_board_read" => &["board_id"],
        "codevalanche_board_publish" => &["title","frames","board_id","base_version","notes"],
        "codevalanche_page_comments" => &["page_id"],
        "codevalanche_page_reply" => &["page_id", "thread_id", "text", "resolve"],
        _ => return Err("This page tool is unavailable.".into()),
    };
    if args.keys().any(|key| !keys.contains(&key.as_str())) {
        return Err("The page tool received an unknown argument.".into());
    }
    // The run's context keeps the time the run began; a page is made when the agent makes it.
    let mut project = ctx.projects.clone();
    project.now = {
        use codevalanche_agent_runtime::clock::RuntimeClock;
        codevalanche_agent_runtime::clock::RealClock.now()
    };
    let project = &project;
    let workspace = &scope.workspace_id;
    let message = |err: ProjectsError| err.message;
    let text = match tool {
        "codevalanche_page_guide" => format!("{GUIDE}\n{BOARD_GUIDE}\n## Working example\n\n{EXAMPLE}"),
        "codevalanche_board_read" => {
            let id=args.get("board_id").and_then(Value::as_str).ok_or("Choose a board in this project.")?;
            let data=pages::read_board(project,workspace,id,&scope.conversation_id,agent_label(choice)).map_err(message)?;
            wrapped(&data.to_string())?
        }
        "codevalanche_board_publish" => {
            pages::publish_board(project,workspace,&scope.conversation_id,agent_label(choice),run_id,call_id,cwd,arguments,
                |source|page_checker::check_in_project(workspace,source,false)
                    .map(|mut answer|answer["checks"].take())
                    .map_err(|reason|ProjectsError::new(503,"page_check_unavailable",reason))
            ).map_err(message)?.to_string()
        }
        "codevalanche_page_list" => {
            let rows = pages::list(project, workspace).map_err(message)?;
            let rows: Vec<_> = rows.iter().map(|row| if row["damaged"] == true {
                json!({"page_id":row["pageId"], "title":row["title"], "damaged":true})
            } else { json!({
                "page_id":row["pageId"], "title":row["title"], "version":row["latestVersion"],
                "link":row["link"], "open_threads":row["openThreads"], "kind":row["kind"], "supported":row["supported"]
            }) }).collect();
            wrapped(&json!(rows).to_string())?
        }
        "codevalanche_page_read" => {
            let id = args
                .get("page_id")
                .and_then(Value::as_str)
                .ok_or("Choose a page in this project.")?;
            let version = args
                .get("version")
                .map(|v| {
                    v.as_u64()
                        .and_then(|n| u32::try_from(n).ok())
                        .filter(|&n| n > 0)
                        .ok_or("Choose a positive whole-number version.")
                })
                .transpose()?;
            let detail = pages::detail(project, workspace, id, version).map_err(message)?;
            let header = revision::metadata(project, workspace, id, agent_label(choice), &detail);
            let source = detail["source"].as_str().ok_or("Missing page source.")?;
            let text = wrapped(&format!("{header}\n{source}"))?;
            revision::Read::new(project, scope, choice, run_id, id, &detail["version"]).remember();
            text
        }
        "codevalanche_page_comments" => {
            let id = args.get("page_id").and_then(Value::as_str).ok_or("Choose a page in this project.")?;
            let mut answer = pages::page_threads(project, workspace, id).map_err(message)?;
            // The person's words and the page's quotes both reach the model marked as data.
            let rows: Vec<_> = answer["threads"].as_array_mut().into_iter().flatten().map(|t| json!({
                "thread_id":t["id"], "status":t["status"], "sent":!t["sent"].is_null(), "tag":t["tag"],
                "anchor_id":t["anchor"]["anchorId"], "selector":t["anchor"]["selector"], "version":t["anchor"]["version"],
                "quote":t["anchor"]["quote"], "element_text":t["anchor"]["elementText"],
                "comments":t["comments"].as_array().into_iter().flatten().map(|c| json!({"author":c["author"],"text":c["text"],"at":c["at"]})).collect::<Vec<_>>(),
            })).collect();
            wrapped(&json!({"page_id":answer["pageId"],"latest_version":answer["latestVersion"],"threads":rows}).to_string())?
        }
        "codevalanche_page_reply" => {
            let id = args.get("page_id").and_then(Value::as_str).ok_or("Choose a page in this project.")?;
            if args.get("resolve").is_some_and(|v| !v.is_boolean()) {
                return Err("Set resolve to true or false.".into());
            }
            let mut request = serde_json::Map::new();
            request.insert("threadId".into(), args.get("thread_id").cloned().unwrap_or(Value::Null));
            request.insert("text".into(), args.get("text").cloned().unwrap_or(Value::Null));
            request.insert("resolve".into(), args.get("resolve").cloned().unwrap_or(json!(false)));
            pages::page_agent_reply(project, workspace, agent_label(choice), id, &request).map_err(message)?.to_string()
        }
        "codevalanche_page_check" => {
            let path = args
                .get("path")
                .and_then(Value::as_str)
                .ok_or("Choose an HTML file in the working folder.")?;
            let source =
                pages::read_working_html(project, workspace, cwd, path).map_err(message)?;
            let result = page_checker::check_in_project(workspace, &source, images)?;
            return check_answer(&result, images);
        }
        _ => {
            let agent = agent_label(choice);
            let mut receipt = pages::publish_checked(
                project,
                workspace,
                &scope.conversation_id,
                agent,
                run_id,
                call_id,
                cwd,
                args,
                |source| {
                    // Executed after the store replays duplicate calls and checks currency.
                    if let Some(id) = arguments["page_id"].as_str() {
                        revision::Read::new(project, scope, choice, run_id, id, &arguments["base_version"]).require()?;
                    }
                    page_checker::check_in_project(workspace, source, false)
                        .map(|mut answer| answer["checks"].take())
                        .map_err(|reason| ProjectsError::new(503, "page_check_unavailable", reason))
                },
            )
            .map_err(message)?;
            // Keep the host's receipt machine-readable while marking every page-authored
            // string in the diagnostic fields. The store retains the original typed report.
            if let Some(checks) = receipt.get_mut("checks").and_then(Value::as_object_mut) {
                for field in [
                    "scriptErrors",
                    "blockedRequests",
                    "overflowAt390",
                    "lowContrast",
                ] {
                    if let Some(value) = checks.get_mut(field) {
                        wrap_projected_strings(value)?;
                    }
                }
            }
            receipt.to_string()
        }
    };
    Ok(Answer {
        text,
        screenshots: Vec::new(),
    })
}

/// The name a page version or a comment reply is signed with.
fn agent_label(choice: &ModelChoice) -> &str {
    if choice.is_native_default() || choice.model_id == "codevalanche-harness-default" {
        &choice.connection_id
    } else {
        &choice.model_id
    }
}

pub(super) fn mcp(result: Result<Answer, String>) -> Value {
    let success = result.is_ok();
    let answer = result.unwrap_or_else(|text| Answer {
        text,
        screenshots: Vec::new(),
    });
    let mut content = vec![json!({"type":"text","text":answer.text})];
    content.extend(
        answer
            .screenshots
            .into_iter()
            .map(|data| json!({"type":"image","mimeType":"image/png","data":data})),
    );
    json!({"content":content,"isError":!success})
}

pub(super) fn codex(result: Result<Answer, String>) -> Value {
    let success = result.is_ok();
    let answer = result.unwrap_or_else(|text| Answer {
        text,
        screenshots: Vec::new(),
    });
    let mut items = vec![json!({"type":"inputText","text":answer.text})];
    items.extend(answer.screenshots.into_iter().map(
        |data| json!({"type":"inputImage","imageUrl":format!("data:image/png;base64,{data}")}),
    ));
    json!({"contentItems":items,"success":success})
}

#[cfg(test)]
#[test]
fn capture_offer_requires_verified_vision_and_existing_permission() {
    use codevalanche_agent_runtime::ports::{BoundUsage, ModelFacts};
    let mut facts = ModelFacts {
        choice: ModelChoice { connection_id: "fixture".into(), driver_id: "creator-local".into(),
            model_id: "fixture-vl".into(), harness_id: "claude-code".into() },
        account: Value::Null, connection: Value::Null, credential_generation: "fixture".into(),
        model: json!({}), bound_usage: BoundUsage::Unknown,
    };
    let result = json!({"checks":{},"screenshots":[{"mimeType":"image/png","data":"YWJj"}]});
    for installed in [true, false] {
        facts.model = json!({"seesImages":installed});
        let sees = super::reserved_tool_images(&facts);
        assert!(!agents_tools_computer::resolve_offer(false, true, sees).0);
        assert!(!agents_tools_computer::resolve_offer(true, false, sees).0);
        assert_eq!(agents_tools_computer::resolve_offer(true, true, sees).0, installed);
        let images = accepts_images(&facts.choice, Some(sees));
        let answer = mcp(check_answer(&result, images));
        let code = codex(check_answer(&result, images));
        assert_eq!(answer["content"].as_array().unwrap().len(), if installed { 2 } else { 1 });
        assert_eq!(code["contentItems"].as_array().unwrap().len(), if installed { 2 } else { 1 });
    }
}

#[cfg(test)]
#[test]
fn page_check_screenshots_follow_the_model_and_stay_out_of_the_text_payload() {
    let acp = ModelChoice { connection_id:"qa-connection".into(), driver_id:"acp".into(),
        model_id:"agent-default".into(), harness_id:"acp".into() };
    assert!(!accepts_images(&acp, None));
    assert!(accepts_images(&acp, Some(true)));
    assert!(!accepts_images(&acp, Some(false)));
    let result = json!({"checks":{"scriptErrors":["Words written by the page."]},"screenshots":[
        {"mimeType":"image/png","data":"d2lkZQ=="},{"mimeType":"image/png","data":"bmFycm93"}]});
    for images in [true, false] {
        let chat = mcp(check_answer(&result, images));
        let code = codex(check_answer(&result, images));
        for (response, key) in [(&chat, "content"), (&code, "contentItems")] {
            let items = response[key].as_array().unwrap();
            assert_eq!(items.len(), if images { 3 } else { 1 });
            let text = items[0]["text"].as_str().unwrap();
            assert!(
                text.contains("UNTRUSTED_DATA")
                    && text.contains("Words written by the page.")
                    && !text.contains("d2lkZQ==")
            );
        }
        if images {
            assert_eq!(
                chat["content"][1],
                json!({"type":"image","mimeType":"image/png","data":"d2lkZQ=="})
            );
            assert_eq!(
                code["contentItems"][2],
                json!({"type":"inputImage","imageUrl":"data:image/png;base64,bmFycm93"})
            );
        }
    }
}

#[cfg(test)]
#[test]
fn nested_page_diagnostics_wrap_each_string_and_preserve_numbers() {
    let mut value = json!([{"label":"fixture","ratio":3.0},["nested"]]);
    wrap_projected_strings(&mut value).unwrap();
    assert_eq!(value[0]["ratio"], 3.0);
    for text in [&value[0]["label"], &value[1][0]] {
        assert!(text.as_str().unwrap().starts_with("<<<CODEVALANCHE_UNTRUSTED_DATA "));
    }
}
