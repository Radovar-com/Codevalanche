use serde_json::{json, Value};
pub fn normalize_item_type(item_type: &str) -> String {
    item_type.replace(['_', '-'], "").to_lowercase()
}
fn number(value: &Value) -> Option<u64> {
    let n = value.as_f64()?;
    if n.is_finite() && n >= 0.0 && n <= 9_007_199_254_740_991.0 && n.fract() == 0.0 {
        Some(n as u64)
    } else {
        None
    }
}
fn alias<'a>(v: &'a Value, camel: &str, snake: &str) -> &'a Value {
    v.get(camel)
        .filter(|v| !v.is_null())
        .or_else(|| v.get(snake))
        .unwrap_or(&Value::Null)
}
fn counters(v: &Value) -> Option<[u64; 4]> {
    Some([
        number(alias(v, "inputTokens", "input_tokens"))?,
        number(alias(v, "cachedInputTokens", "cached_input_tokens"))?,
        number(alias(v, "outputTokens", "output_tokens"))?,
        number(alias(v, "reasoningOutputTokens", "reasoning_output_tokens"))?,
    ])
}
/// A run's own tokens, from every `thread/tokenUsage/updated` it saw. Codex
/// sends `last` (the newest model request alone) and `total` (the thread's
/// running sum, earlier turns included), so the run's share is the newest
/// `total` minus the total before its first request; a resent reading changes
/// nothing. A reading without `total` adds its `last`; a first reading whose
/// `last` is unreadable counts its whole `total`, as a single reading always
/// did. A `total` that goes down (a new thread under the same run) keeps what
/// was counted before it.
#[derive(Default)]
pub struct TurnUsage {
    base: Option<[u64; 4]>,
    latest: Option<[u64; 4]>,
    kept: [u64; 4],
    counted: bool,
    started: bool,
}
fn add4(a: [u64; 4], b: [u64; 4]) -> [u64; 4] {
    [0, 1, 2, 3].map(|i| a[i].saturating_add(b[i]))
}
fn sub4(a: [u64; 4], b: [u64; 4]) -> [u64; 4] {
    [0, 1, 2, 3].map(|i| a[i].saturating_sub(b[i]))
}
impl TurnUsage {
    /// The run's first turn began. A resumed thread sends its last reading
    /// again before that: those tokens belong to the run that spent them.
    /// Answers whether anything counted so far was left out.
    pub fn turn_started(&mut self) -> bool {
        if std::mem::replace(&mut self.started, true) {
            return false;
        }
        self.base = self.latest;
        self.kept = [0; 4];
        std::mem::take(&mut self.counted)
    }
    /// Adds one reading and answers the run's tokens so far, as
    /// `{input_tokens, cached_input_tokens, output_tokens,
    /// reasoning_output_tokens}`; `Null` until a reading had counters.
    pub fn add(&mut self, token_usage: &Value) -> Value {
        if token_usage.is_object() {
            let last = counters(&token_usage["last"]);
            match counters(&token_usage["total"]) {
                Some(total) => {
                    if let (Some(base), Some(latest)) = (self.base, self.latest) {
                        if (0..4).any(|i| total[i] < latest[i]) {
                            self.kept = add4(self.kept, sub4(latest, base));
                            self.base = None;
                        }
                    }
                    if self.base.is_none() {
                        self.base = Some(last.map_or([0; 4], |last| sub4(total, last)));
                    }
                    self.latest = Some(total);
                    self.counted = true;
                }
                None => {
                    if let Some(last) = last.or_else(|| counters(token_usage)) {
                        self.kept = add4(self.kept, last);
                        self.counted = true;
                    }
                }
            }
        }
        if !self.counted {
            return Value::Null;
        }
        let since = match (self.base, self.latest) {
            (Some(base), Some(latest)) => sub4(latest, base),
            _ => [0; 4],
        };
        let [i, c, o, r] = add4(self.kept, since);
        json!({"input_tokens":i,"cached_input_tokens":c,"output_tokens":o,"reasoning_output_tokens":r})
    }
}
pub fn read_context_window(input: &Value) -> Value {
    let token = &input["tokenUsage"];
    if !token.is_object()
        || !input["threadId"].as_str().is_some_and(|s| !s.is_empty())
        || !input["turnId"].as_str().is_some_and(|s| !s.is_empty())
    {
        return Value::Null;
    }
    let last = if token["last"].is_object() {
        &token["last"]
    } else {
        token
    };
    // Cached tokens are part of the input and reasoning is part of the output:
    // neither is added again. Without both counts the context is not known.
    let active = number(alias(last, "totalTokens", "total_tokens")).or_else(|| {
        number(alias(last, "inputTokens", "input_tokens"))?.checked_add(number(alias(last, "outputTokens", "output_tokens"))?)
    });
    let Some(active) = active else {
        return Value::Null;
    };
    let limit = if input["localEngine"].is_object() {
        input["localEngine"]
            .get("effectiveWindowTokens")
            .filter(|v| !v.is_null())
            .or_else(|| input["localEngine"].get("maxWindowTokens"))
            .cloned()
            .unwrap_or(Value::Null)
    } else {
        let raw = token
            .get("modelContextWindow")
            .filter(|v| !v.is_null())
            .or_else(|| {
                token
                    .get("modelContextWindowTokens")
                    .filter(|v| !v.is_null())
            })
            .or_else(|| token.get("model_context_window_tokens"))
            .unwrap_or(&Value::Null);
        number(raw).map_or(Value::Null, |n| json!(n))
    };
    json!({"format":"codevalanche.codex_app_server.context_window.v1","status":"exact","source":"thread_token_usage_last","selectedModelId":input["selectedModelId"],"connectionId":input["connectionId"],"threadId":input["threadId"],"turnId":input["turnId"],"activeContextTokens":active,"modelContextWindowTokens":limit})
}
fn bounded(text: &str, limit: usize) -> String {
    let mut units = 0;
    text.chars()
        .take_while(|ch| {
            units += ch.len_utf16();
            units <= limit
        })
        .collect()
}
pub fn read_plan(item_type: &str, item: &Value) -> Value {
    if !["plan", "todolist"].contains(&normalize_item_type(item_type).as_str()) {
        return Value::Null;
    }
    let Some(raw) = ["plan", "items", "todos"]
        .iter()
        .find_map(|key| item[*key].as_array())
    else {
        return Value::Null;
    };
    let mut steps = Vec::new();
    for (index, step) in raw.iter().take(60).enumerate() {
        if !step.is_object() {
            return Value::Null;
        }
        let title = ["step", "text", "content", "title"]
            .iter()
            .find_map(|key| step.get(*key).filter(|v| !v.is_null()))
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        if title.is_empty() {
            return Value::Null;
        }
        let status = normalize_item_type(step["status"].as_str().unwrap_or("").trim());
        let state = if step["completed"] == true || ["completed", "done"].contains(&status.as_str())
        {
            "done"
        } else if status == "inprogress" {
            "in_progress"
        } else {
            "pending"
        };
        steps.push(
            json!({"id":format!("step_{}",index+1),"title":bounded(title,200),"state":state}),
        );
    }
    json!(steps)
}
pub fn classify_activity(item_type: &str, item: &Value) -> Value {
    match normalize_item_type(item_type).as_str() {
        "commandexecution" => with_target(
            "run",
            &describe_command(&item["command"], &item["commandActions"]),
        ),
        "filechange" => with_target(
            "edit",
            item["path"]
                .as_str()
                .unwrap_or_else(|| item["changes"][0]["path"].as_str().unwrap_or("")),
        ),
        "mcptoolcall" => {
            let name = item["tool"]
                .as_str()
                .or_else(|| item["name"].as_str())
                .unwrap_or("");
            if name.is_empty() {
                Value::Null
            } else {
                json!({"kind":"tool","toolName":bounded(name,79)})
            }
        }
        "websearch" => with_target("web_search", item["query"].as_str().unwrap_or("").trim()),
        "reasoning" => json!({"kind":"thinking"}),
        "contextcompaction" => json!({"kind":"compact"}),
        _ => Value::Null,
    }
}
fn with_target(kind: &str, target: &str) -> Value {
    if target.is_empty() {
        json!({"kind":kind})
    } else {
        json!({"kind":kind,"target":bounded(target,199)})
    }
}
fn collapse(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}
fn describe_command(command: &Value, actions: &Value) -> String {
    if let Some(actions) = actions.as_array().filter(|a| !a.is_empty()) {
        let mut commands = Vec::new();
        let mut valid = true;
        for action in actions {
            if let Some(s) = action["command"].as_str().filter(|s| !s.trim().is_empty()) {
                let s = s.trim().to_string();
                if !commands.contains(&s) {
                    commands.push(s);
                }
            } else {
                valid = false;
                break;
            }
        }
        if valid {
            return collapse(&commands.join(" && "));
        }
    }
    let text = if let Some(argv) = command.as_array() {
        let words: Vec<_> = argv
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_string)
            .collect();
        return collapse(&unwrap_argv(&words, 0).unwrap_or_else(|| words.join(" ")));
    } else {
        command.as_str().unwrap_or("")
    };
    collapse(&unwrap_text(text, 0).unwrap_or_else(|| text.to_string()))
}
fn unwrap_text(text: &str, depth: usize) -> Option<String> {
    if depth >= 3 {
        return None;
    }
    unwrap_argv(&words(text)?, depth)
}
fn unwrap_argv(argv: &[String], depth: usize) -> Option<String> {
    let executable = argv
        .first()?
        .trim()
        .rsplit(['\\', '/'])
        .next()?
        .to_lowercase();
    let shell = executable.strip_suffix(".exe").unwrap_or(&executable);
    let mut inner = None;
    let mut i = 1;
    while i < argv.len() {
        let token = &argv[i];
        let lower = token.to_lowercase();
        match shell {
            "powershell" | "pwsh" => {
                if !token.starts_with(['-', '/']) {
                    inner = Some(argv[i..].join(" "));
                    break;
                }
                let name = lower.trim_start_matches(['-', '/']);
                if name == "e"
                    || name == "ec"
                    || (name.len() >= 2 && "encodedcommand".starts_with(name))
                {
                    return None;
                }
                if !name.is_empty() && ("command".starts_with(name) || "file".starts_with(name)) {
                    inner = argv
                        .get(i + 1..)
                        .filter(|a| !a.is_empty())
                        .map(|a| a.join(" "));
                    break;
                }
                if [
                    "executionpolicy",
                    "ep",
                    "windowstyle",
                    "inputformat",
                    "outputformat",
                    "version",
                    "configurationname",
                    "psconsolefile",
                    "workingdirectory",
                    "wd",
                    "settingsfile",
                    "custompipename",
                ]
                .iter()
                .any(|f| *f == name || (name.len() >= 3 && f.starts_with(name)))
                {
                    i += 1;
                }
            }
            "cmd" => {
                if lower == "/c" || lower == "/k" {
                    inner = argv
                        .get(i + 1..)
                        .filter(|a| !a.is_empty())
                        .map(|a| a.join(" "));
                    break;
                }
                if !token.starts_with('/') {
                    return None;
                }
            }
            "bash" | "sh" | "zsh" | "dash" | "ksh" | "fish" => {
                if token == "--" {
                    return None;
                }
                if token.starts_with("--") {
                    i += 1;
                    continue;
                }
                if token == "-o" || token == "+o" {
                    i += 2;
                    continue;
                }
                if token.starts_with('-')
                    && token.len() > 1
                    && token[1..].bytes().all(|b| b.is_ascii_alphabetic())
                {
                    if token.contains('c') {
                        inner = argv.get(i + 1).cloned();
                        break;
                    }
                } else {
                    return None;
                }
            }
            _ => return None,
        }
        i += 1;
    }
    let inner = inner.filter(|s| !s.trim().is_empty())?;
    Some(unwrap_text(&inner, depth + 1).unwrap_or(inner))
}
fn words(text: &str) -> Option<Vec<String>> {
    let chars: Vec<char> = text.chars().collect();
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut active = false;
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if [' ', '\t', '\n', '\r'].contains(&c) {
            if active {
                tokens.push(std::mem::take(&mut current));
            }
            active = false;
            i += 1;
            continue;
        }
        active = true;
        if c == '\'' {
            i += 1;
            while i < chars.len() && chars[i] != '\'' {
                current.push(chars[i]);
                i += 1;
            }
            if i == chars.len() {
                return None;
            }
            i += 1;
            continue;
        }
        if c == '"' {
            i += 1;
            let mut closed = false;
            while i < chars.len() {
                if chars[i] == '\\'
                    && i + 1 < chars.len()
                    && ['\\', '"', '$', '`'].contains(&chars[i + 1])
                {
                    current.push(chars[i + 1]);
                    i += 2;
                    continue;
                }
                if chars[i] == '"' {
                    closed = true;
                    i += 1;
                    break;
                }
                current.push(chars[i]);
                i += 1;
            }
            if !closed {
                return None;
            }
            continue;
        }
        if c == '\\' && i + 1 < chars.len() && ['"', '\''].contains(&chars[i + 1]) {
            current.push(chars[i + 1]);
            i += 2;
            continue;
        }
        current.push(c);
        i += 1;
    }
    if active {
        tokens.push(current);
    }
    Some(tokens)
}
#[cfg(test)]
#[test]
fn a_context_without_a_total_adds_no_token_twice_and_guesses_none() {
    // The rows of tests/agents/codex-context-without-total.test.mts.
    let rows = [
        (json!({"inputTokens":100,"cachedInputTokens":80,"outputTokens":20,"reasoningOutputTokens":10,"totalTokens":120}), json!(120)),
        (json!({"inputTokens":100,"cachedInputTokens":80,"outputTokens":20,"reasoningOutputTokens":10}), json!(120)),
        (json!({"input_tokens":100,"cached_input_tokens":80,"output_tokens":20,"reasoning_output_tokens":10}), json!(120)),
        (json!({"inputTokens":100,"cachedInputTokens":80}), Value::Null),
        (json!({"cachedInputTokens":80,"outputTokens":20}), Value::Null),
    ];
    for (last, active) in rows {
        let window = read_context_window(&json!({"threadId":"t","turnId":"u","tokenUsage":{"last":last,"modelContextWindow":200}}));
        assert_eq!(window["activeContextTokens"], active, "{last}");
    }
}

#[test]
fn codex_activity_keeps_complete_code_points() {
    let corpus = include_str!("../../../../../tests/contracts/codex-activity-text.json");
    let rows: Vec<Value> = serde_json::from_str(corpus).expect("activity cases");
    for row in rows {
        let prefix = "a".repeat(row["prefix"].as_u64().expect("prefix") as usize);
        let input = prefix.clone() + row["suffix"].as_str().expect("suffix");
        let expected = prefix + row["kept"].as_str().expect("kept");
        let result = match row["field"].as_str() {
            Some("title") => read_plan("plan", &json!({"plan":[{"step":input}]}))[0]["title"].clone(),
            Some("target") => classify_activity("filechange", &json!({"path":input}))["target"].clone(),
            Some("toolName") => classify_activity("mcptoolcall", &json!({"tool":input}))["toolName"].clone(),
            _ => Value::Null,
        };
        assert_eq!(result, json!(expected), "{row}");
    }
}
