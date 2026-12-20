//! `codevalancheAgentRunStepDescriptions.ts`: what each harness item is.
use super::js::{self, read_string, LT};
use super::output::{environment_file_path, environment_value_command};
use super::shell;
use super::text::{normalize_key, unique};
use regex::Regex;
use serde_json::{Map, Value};
use std::sync::LazyLock;

#[derive(Clone, Debug, Default)]
pub(crate) struct Seed {
    pub kind: &'static str,
    pub label: String,
    pub file_action: Option<&'static str>,
    pub tool_name: Option<String>,
    pub output_hidden: bool,
    pub description: Option<String>,
    pub background: bool,
}
fn seed(kind: &'static str, label: String) -> Seed {
    Seed {
        kind,
        label,
        ..Seed::default()
    }
}
fn records(v: &Value) -> Vec<&Map<String, Value>> {
    v.as_array()
        .map(|a| a.iter().filter_map(Value::as_object).collect())
        .unwrap_or_default()
}
fn get<'a>(m: &'a Map<String, Value>, key: &str) -> &'a Value {
    m.get(key).unwrap_or(&Value::Null)
}

fn describe_command(command: &Value, actions: Option<&Value>) -> Seed {
    let shown = shell::describe(command, actions);
    let hidden = environment_value_command(&shown);
    Seed {
        output_hidden: hidden,
        ..seed("command", shown)
    }
}

/// `describeCodexItem`.
pub(crate) fn codex_item(item: &Map<String, Value>, relative: &dyn Fn(&str) -> String) -> Option<Seed> {
    let kind = normalize_key(&read_string(get(item, "type")));
    match kind.as_str() {
        "commandexecution" => {
            let actions = records(get(item, "commandActions"));
            let s = describe_command(get(item, "command"), item.get("commandActions"));
            if !actions.is_empty() && actions.iter().all(|a| get(a, "type") == "read") {
                let paths = unique(
                    actions
                        .iter()
                        .map(|a| {
                            let p = read_string(get(a, "path"));
                            if p.is_empty() {
                                read_string(get(a, "name"))
                            } else {
                                p
                            }
                        })
                        .collect(),
                );
                if !paths.is_empty() {
                    return Some(Seed {
                        output_hidden: s.output_hidden || paths.iter().any(|p| environment_file_path(p)),
                        ..seed(
                            "file_read",
                            paths.iter().map(|p| relative(p)).collect::<Vec<_>>().join(", "),
                        )
                    });
                }
            }
            if !actions.is_empty()
                && actions.iter().all(|a| {
                    get(a, "type") == "search" || normalize_key(&read_string(get(a, "type"))) == "listfiles"
                })
            {
                return Some(Seed { kind: "search", ..s });
            }
            Some(s)
        }
        "filechange" => {
            let changes = records(get(item, "changes"));
            let paths = unique(changes.iter().map(|c| read_string(get(c, "path"))).collect());
            let kinds: Vec<String> = changes
                .iter()
                .map(|c| {
                    let k = get(c, "kind");
                    normalize_key(&if k.is_object() {
                        read_string(&k["type"])
                    } else {
                        read_string(k)
                    })
                })
                .collect();
            let action = if !kinds.is_empty() && kinds.iter().all(|k| k == "add") {
                "create"
            } else if !kinds.is_empty() && kinds.iter().all(|k| k == "delete") {
                "delete"
            } else {
                "edit"
            };
            Some(Seed {
                file_action: Some(action),
                output_hidden: paths.iter().any(|p| environment_file_path(p)),
                ..seed("file_edit", paths.iter().map(|p| relative(p)).collect::<Vec<_>>().join(", "))
            })
        }
        "mcptoolcall" => Some(named_tool(
            &read_string(get(item, "tool")),
            get(item, "arguments"),
            &read_string(get(item, "server")),
        )),
        "dynamictoolcall" => Some(named_tool(&read_string(get(item, "tool")), get(item, "arguments"), "")),
        "websearch" => {
            let action = get(item, "action");
            let first = action["queries"].as_array().and_then(|q| q.first()).cloned().unwrap_or(Value::Null);
            let label = [
                read_string(get(item, "query")),
                read_string(&action["query"]),
                read_string(&action["url"]),
                read_string(&first),
            ]
            .into_iter()
            .find(|s| !s.is_empty())
            .unwrap_or_default();
            Some(seed("web", label))
        }
        "imageview" => {
            let path = read_string(get(item, "path"));
            Some(seed("file_read", if path.is_empty() { String::new() } else { relative(&path) }))
        }
        "imagegeneration" => Some(Seed {
            tool_name: Some("image_generation".into()),
            ..seed("tool", js::uprefix(&read_string(get(item, "revisedPrompt")), 160))
        }),
        _ => None,
    }
}

/// `describeCodexReviewAction`.
pub(crate) fn codex_review_action(action: &Value) -> Seed {
    let empty = Map::new();
    let record = action.as_object().unwrap_or(&empty);
    let kind = read_string(get(record, "type"));
    if normalize_key(&kind) == "command" {
        return describe_command(get(record, "command"), None);
    }
    Seed {
        tool_name: (!kind.is_empty()).then_some(kind),
        ..seed("tool", String::new())
    }
}

/// `describeSubagentLabel`.
pub(crate) fn subagent_label(name: Option<&str>, task: Option<&str>) -> String {
    if let Some(name) = name.filter(|n| !n.is_empty()) {
        return name.to_string();
    }
    let task = task.unwrap_or("");
    let first = task.split('\n').next().unwrap_or("");
    let first = first.strip_suffix('\r').unwrap_or(first);
    js::trim(first).to_string()
}

/// `readCodexItemOutput`.
pub(crate) fn codex_item_output(item: &Map<String, Value>) -> Option<String> {
    let kind = normalize_key(&read_string(get(item, "type")));
    match kind.as_str() {
        "commandexecution" => get(item, "aggregatedOutput")
            .as_str()
            .or_else(|| get(item, "aggregated_output").as_str())
            .map(String::from),
        "filechange" => {
            let diffs: Vec<&str> = records(get(item, "changes"))
                .iter()
                .filter_map(|c| get(c, "diff").as_str())
                .filter(|d| !d.is_empty())
                .collect();
            (!diffs.is_empty()).then(|| diffs.join("\n"))
        }
        "mcptoolcall" => {
            let error = &get(item, "error");
            let error = if error.is_object() { read_string(&error["message"]) } else { String::new() };
            if !error.is_empty() {
                return Some(error);
            }
            let result = get(item, "result");
            content_blocks_text(if result.is_object() { &result["content"] } else { &Value::Null })
        }
        "dynamictoolcall" => {
            let text = get(item, "contentItems")
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|e| e.as_object().and_then(|o| o.get("text")).and_then(Value::as_str))
                        .filter(|t| !t.is_empty())
                        .collect::<Vec<_>>()
                        .join("\n")
                })
                .unwrap_or_default();
            (!text.is_empty()).then_some(text)
        }
        _ => None,
    }
}

static MCP_NAME: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(&format!(r"^mcp__([^{LT}]+?)__([^{LT}]+)$")).unwrap());

/// `describeClaudeTool`.
pub(crate) fn claude_tool(name: &str, input: &Value, relative: &dyn Fn(&str) -> String) -> Option<Seed> {
    let key = js::trim(name).to_lowercase();
    if matches!(key.as_str(), "todowrite" | "askuserquestion" | "exitplanmode" | "taskcreate" | "taskupdate" | "tasklist" | "taskget") {
        return None;
    }
    let empty = Map::new();
    let args = input.as_object().unwrap_or(&empty);
    let path = [
        read_string(get(args, "file_path")),
        read_string(get(args, "notebook_path")),
        read_string(get(args, "path")),
    ]
    .into_iter()
    .find(|s| !s.is_empty())
    .unwrap_or_default();
    let rel = |p: &str| if p.is_empty() { String::new() } else { relative(p) };
    match key.as_str() {
        "bash" | "powershell" => {
            return Some(Seed {
                description: Some(read_string(get(args, "description"))),
                background: get(args, "run_in_background") == true,
                ..describe_command(get(args, "command"), None)
            })
        }
        "read" | "notebookread" => {
            return Some(Seed {
                output_hidden: environment_file_path(&path),
                ..seed("file_read", rel(&path))
            })
        }
        "edit" | "multiedit" | "notebookedit" => {
            return Some(Seed {
                file_action: Some("edit"),
                output_hidden: environment_file_path(&path),
                ..seed("file_edit", rel(&path))
            })
        }
        "write" => {
            return Some(Seed {
                file_action: Some("write"),
                output_hidden: environment_file_path(&path),
                ..seed("file_edit", rel(&path))
            })
        }
        "grep" | "glob" => {
            let pattern = read_string(get(args, "pattern"));
            let label = [pattern, rel(&path)]
                .into_iter()
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(" · ");
            return Some(seed("search", label));
        }
        "ls" => return Some(seed("search", rel(&path))),
        "webfetch" => return Some(seed("web", read_string(get(args, "url")))),
        "websearch" => return Some(seed("web", read_string(get(args, "query")))),
        "task" | "agent" => {
            let d = read_string(get(args, "description"));
            return Some(Seed {
                tool_name: Some(name.to_string()),
                ..seed(
                    "subagent",
                    if d.is_empty() { read_string(get(args, "subagent_type")) } else { d },
                )
            });
        }
        _ => {}
    }
    if let Some(c) = MCP_NAME.captures(js::trim(name)) {
        if &c[2] == "approval_prompt" {
            return None;
        }
        return Some(named_tool(&c[2], input, &c[1]));
    }
    let command = read_string(get(args, "command"));
    let target = [
        command.clone(),
        path.clone(),
        read_string(get(args, "pattern")),
        read_string(get(args, "url")),
        read_string(get(args, "query")),
    ]
    .into_iter()
    .find(|s| !s.is_empty())
    .unwrap_or_default();
    let label = if !target.is_empty() && target == command {
        shell::describe(&Value::String(target), None)
    } else {
        target
    };
    Some(Seed {
        tool_name: Some(name.to_string()),
        ..seed("tool", label)
    })
}

fn named_tool(tool: &str, args: &Value, server: &str) -> Seed {
    let kind = if tool.starts_with("browser_") || tool.starts_with("preview_") {
        "browser"
    } else if tool.starts_with("computer_") {
        "computer_use"
    } else {
        "tool"
    };
    let tool_name = (!tool.is_empty()).then(|| tool.to_string());
    let label = if kind == "tool" {
        [server, tool].iter().filter(|s| !s.is_empty()).copied().collect::<Vec<_>>().join(" · ")
    } else {
        let summary = summarize_arguments(args);
        [tool, summary.as_str()].iter().filter(|s| !s.is_empty()).copied().collect::<Vec<_>>().join(" ")
    };
    Seed {
        tool_name,
        ..seed(kind, label)
    }
}

fn summarize_arguments(args: &Value) -> String {
    let Some(args) = args.as_object() else {
        return String::new();
    };
    for key in ["url", "name", "appId", "application", "title", "query", "path", "key", "tabId", "ref"] {
        if let Some(v) = args.get(key).and_then(Value::as_str) {
            if !js::trim(v).is_empty() {
                return js::uprefix(js::trim(v), 160);
            }
        }
    }
    String::new()
}

/// `describeNativeTool`.
pub(crate) fn native_tool(capability: &str, input: &Value, relative: &dyn Fn(&str) -> String) -> Seed {
    let empty = Map::new();
    let input = input.as_object().unwrap_or(&empty);
    let path = read_string(get(input, "path"));
    let rel = |p: &str| if p.is_empty() { String::new() } else { relative(p) };
    match capability {
        "terminal.exec" => describe_command(get(input, "command"), None),
        "fs.read_file" => Seed {
            output_hidden: environment_file_path(&path),
            ..seed("file_read", rel(&path))
        },
        "fs.write_file" => Seed {
            file_action: Some("write"),
            output_hidden: environment_file_path(&path),
            ..seed("file_edit", rel(&path))
        },
        "fs.edit_file" => Seed {
            file_action: Some("edit"),
            output_hidden: environment_file_path(&path),
            ..seed("file_edit", rel(&path))
        },
        "fs.list_dir" | "fs.search" => {
            let label = [read_string(get(input, "query")), read_string(get(input, "pattern")), rel(&path)]
                .into_iter()
                .find(|s| !s.is_empty())
                .unwrap_or_default();
            seed("search", label)
        }
        "web.fetch" => seed("web", read_string(get(input, "url"))),
        "web.search" => seed("web", read_string(get(input, "query"))),
        "browser" | "preview" => {
            let url = read_string(get(input, "url"));
            Seed {
                tool_name: Some(capability.to_string()),
                ..seed("browser", if url.is_empty() { read_string(get(input, "action")) } else { url })
            }
        }
        "mcp.call" => named_tool(
            &read_string(get(input, "toolName")),
            get(input, "arguments"),
            &read_string(get(input, "serverId")),
        ),
        _ if capability.starts_with("git.") => seed("command", capability.replacen('.', " ", 1)),
        _ => Seed {
            tool_name: (!capability.is_empty()).then(|| capability.to_string()),
            ..seed("tool", String::new())
        },
    }
}

/// `readClaudeToolResultText`.
pub(crate) fn claude_tool_result_text(content: &Value) -> Option<String> {
    if let Some(s) = content.as_str() {
        return Some(s.to_string());
    }
    content_blocks_text(content)
}
fn content_blocks_text(content: &Value) -> Option<String> {
    let blocks = content.as_array()?;
    let text = blocks
        .iter()
        .filter_map(|b| b.as_object().and_then(|o| o.get("text")).and_then(Value::as_str))
        .filter(|t| !t.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    (!text.is_empty()).then_some(text)
}
