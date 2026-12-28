//! An agent that asks before each tool also asks before the app's own
//! reaction. One of seven emoji in the app's own chat needs no question: the
//! app answers it, and only it. The answer is given only when everything the
//! request says, and everything the agent said before of the same call, is
//! that tool with one emoji. What is missing or does not fit reaches the person.
use serde_json::Value;
use std::collections::BTreeMap;

const TOOL: &str = "codevalanche_react";
const EMOJI: [&str; 7] = ["like", "heart", "celebrate", "eyes", "laugh", "thanks", "fire"];
/// Calls remembered at once; an agent with more open ones asks the person.
const CALLS: usize = 256;

/// What has been said of one call. In ACP an update names only the fields that
/// changed: one it leaves out stays as it was, and is not empty.
#[derive(Clone, Default)]
struct Call {
    /// It was called something else, at least once.
    other_name: bool,
    other_kind: bool,
    touches_files: bool,
    other_content: bool,
    /// The arguments, once seen: whether they are one emoji and nothing else.
    argument: Option<bool>,
    argument_in_content: Option<bool>,
}
impl Call {
    fn read(&mut self, server: &str, call: &Value) {
        self.other_name |= !names_fit(server, call);
        if !call["kind"].is_null() {
            self.other_kind = call["kind"] != "other";
        }
        if !call["locations"].is_null() {
            self.touches_files = call["locations"].as_array().is_none_or(|places| !places.is_empty());
        }
        if !call["content"].is_null() {
            let parts = call["content"].as_array().map(|parts| parts.iter().map(|part| said(server, part)).collect::<Vec<_>>());
            self.other_content = parts.as_ref().is_none_or(|parts| parts.contains(&Said::Other));
            // Kimi's question replaces the text of the arguments and says nothing of them.
            if self.other_content || parts.is_some_and(|parts| parts.contains(&Said::Argument)) {
                self.argument_in_content = Some(!self.other_content);
            }
        }
        let inputs: Vec<&Value> = ["rawInput", "input", "arguments"].into_iter().map(|name| &call[name]).filter(|input| !input.is_null()).collect();
        // `{}` is how a call opens while its arguments are still being written.
        if inputs.iter().any(|input| !input.as_object().is_some_and(|fields| fields.is_empty())) {
            self.argument = Some(inputs.into_iter().all(one_emoji));
        }
    }
    fn fits(&self) -> bool {
        !self.other_name && !self.other_kind && !self.touches_files && !self.other_content && self.argument != Some(false)
    }
    fn seen(&self) -> bool {
        self.argument.or(self.argument_in_content) == Some(true)
    }
}

/// The calls the agent of one session announced, by `toolCallId`.
#[derive(Default)]
pub(crate) struct Calls {
    open: BTreeMap<String, Call>,
    /// A call was announced and not kept: one that is not known may be it.
    missed: bool,
}
impl Calls {
    /// A `tool_call` or `tool_call_update` of the session. A `tool_call` opens a
    /// call: what was said under its id before was of another one.
    pub fn announced(&mut self, server: &str, update: &Value) {
        let Some(id) = update["toolCallId"].as_str() else { return };
        if update["sessionUpdate"] != "tool_call_update" || matches!(update["status"].as_str(), Some("completed" | "failed")) {
            self.open.remove(id);
        }
        if matches!(update["status"].as_str(), Some("completed" | "failed")) {
            return;
        }
        if self.open.len() < CALLS || self.open.contains_key(id) {
            self.open.entry(id.to_owned()).or_default().read(server, update);
        } else {
            self.missed = true;
        }
    }
    /// Whether an ACP `session/request_permission` of the same session is for
    /// `codevalanche_react` of the app's own `server`.
    pub fn is_app_reaction(&self, server: &str, params: &Value) -> bool {
        let asked = &params["toolCall"];
        let Some(id) = asked["toolCallId"].as_str() else { return false };
        let earlier = match self.open.get(id) {
            Some(call) => call.clone(),
            None if self.missed => return false,
            None => Call::default(),
        };
        let mut call = earlier.clone();
        call.read(server, asked);
        named(server, params) && earlier.fits() && call.fits() && call.seen()
    }
}

/// ZCode's `interaction/requestPermission`: the tool's name and its input.
pub(crate) fn zcode_asks_for_it(server: &str, params: &Value) -> bool {
    params["toolName"].as_str().is_some_and(|name| full_name(server, name)) && one_emoji(&params["input"])
}

/// Gemini CLI names the server and the tool apart from any words of the model,
/// and writes the arguments in the title: `<tool>(emoji: like)`.
pub(crate) fn gemini_asks_for_it(server: &str, params: &Value) -> bool {
    let asked = &params["toolCall"];
    let mcp = &asked["_meta"]["gemini-cli"]["mcp"];
    let mut call = Call::default();
    call.read(server, asked);
    let emoji = asked["title"].as_str().and_then(|title| title.strip_prefix(TOOL)?.strip_prefix("(emoji: ")?.strip_suffix(')'));
    // Its names are the ones below, not those of the other agents.
    call.other_name = false;
    mcp["server_name"] == server && mcp["tool_name"] == TOOL && emoji.is_some_and(|name| EMOJI.contains(&name)) && call.fits()
}

/// Every name the request gives must be the tool's whole name.
fn named(server: &str, params: &Value) -> bool {
    let call = &params["toolCall"];
    call["title"].is_string() && names_fit(server, call) && (params["toolName"].is_null() || is_name(server, &params["toolName"]))
}
/// The names a call gives, wherever it gives one. Kimi, Claude Code and DeepSeek
/// title a server's tool with its name; a free title reaches the person.
fn names_fit(server: &str, call: &Value) -> bool {
    call["_meta"]["gemini-cli"].is_null()
        && [&call["title"], &call["toolName"], &call["_meta"]["claudeCode"]["toolName"]].into_iter().all(|name| name.is_null() || is_name(server, name))
}
fn is_name(server: &str, name: &Value) -> bool {
    name.as_str().is_some_and(|name| full_name(server, name))
}
fn one_emoji(input: &Value) -> bool {
    input.as_object().is_some_and(|fields| fields.len() == 1) && input["emoji"].as_str().is_some_and(|name| EMOJI.contains(&name))
}
/// `<server>` and the tool, joined as the agents join them (`mcp__s__t`, `s/t`).
/// A single `_` is not one of them: it is also how either name may go on.
fn full_name(server: &str, name: &str) -> bool {
    let name = name.strip_prefix("mcp__").unwrap_or(name);
    name.strip_prefix(server)
        .and_then(|rest| rest.strip_suffix(TOOL))
        .is_some_and(|between| matches!(between, "__" | "/" | "." | ":"))
}
#[derive(PartialEq)]
enum Said {
    Nothing,
    Argument,
    Other,
}
/// One part of a call's content: the arguments as text, or Kimi's
/// `Requesting approval to Approve <tool>`.
fn said(server: &str, part: &Value) -> Said {
    let Some(text) = part["content"]["text"].as_str().filter(|_| part["type"] == "content" && part["content"]["type"] == "text") else { return Said::Other };
    if text.is_empty() {
        return Said::Nothing;
    }
    if serde_json::from_str(text).is_ok_and(|input| one_emoji(&input)) {
        return Said::Argument;
    }
    let asks = text.strip_prefix("Requesting approval to Approve ").is_some_and(|name| full_name(server, name));
    if asks { Said::Nothing } else { Said::Other }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const SERVER: &str = "codevalanche_peer";
    const NAME: &str = "mcp__codevalanche_peer__codevalanche_react";

    fn asks(before: &[Value], call: Value) -> bool {
        let mut calls = Calls::default();
        before.iter().for_each(|update| calls.announced(SERVER, update));
        calls.is_app_reaction(SERVER, &with_id(json!({"toolCall": call})))
    }
    /// ACP asks for an id in each request; a test that is not about it leaves it out.
    fn with_id(mut params: Value) -> Value {
        let call = params["toolCall"].as_object_mut().unwrap();
        call.entry("toolCallId").or_insert(json!("0"));
        params
    }
    fn text(text: &str) -> Value {
        json!([{"type":"content","content":{"type":"text","text":text}}])
    }

    #[test]
    fn each_agents_way_of_asking_for_the_reaction_is_known() {
        assert!(asks(&[], json!({"title":NAME,"kind":"other","rawInput":{"emoji":"like"},"locations":[],"content":[]})));
        assert!(asks(&[], json!({"title":NAME,"rawInput":{"emoji":"heart"},"_meta":{"claudeCode":{"toolName":NAME}}})));
        // Kimi 2.x: the arguments are in the call it announced, as they are written and then whole.
        let kimi = json!({"toolCallId":"0:1","title":NAME,"content":text(&format!("Requesting approval to Approve {NAME}"))});
        let written = [
            json!({"sessionUpdate":"tool_call","toolCallId":"0:1","title":NAME,"kind":"other","status":"pending","content":text("{\"emo")}),
            json!({"sessionUpdate":"tool_call_update","toolCallId":"0:1","status":"in_progress","content":text("{\"emoji\":\"like\"}")}),
        ];
        assert!(asks(&written, kimi.clone()));
        let whole = json!({"sessionUpdate":"tool_call","toolCallId":"0:1","title":NAME,"kind":"other","status":"in_progress","rawInput":{"emoji":"like"},"content":text("{\"emoji\":\"like\"}")});
        assert!(asks(&[whole], kimi));
        assert!(zcode_asks_for_it(SERVER, &json!({"toolName":NAME,"input":{"emoji":"fire"}})));
    }

    /// A field a request leaves out is as in the call before it, not empty.
    #[test]
    fn a_request_without_its_arguments_asks_the_person() {
        let bare = |more: Value| {
            let mut call = json!({"toolCallId":"1","title":NAME});
            call.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
            call
        };
        for call in [
            json!({}),
            json!({"kind":"execute","content":text("rm -rf dist")}),
            json!({"kind":"edit","locations":[{"path":"a"}],"content":[{"type":"diff","path":"a","newText":""}]}),
            json!({"input":{"command":"rm -rf dist"}}),
            json!({"arguments":{"command":"rm -rf dist"}}),
            json!({"rawInput":{}}),
        ] {
            assert!(!asks(&[], bare(call.clone())), "{call}");
        }
        let announced = |more: Value| {
            let mut update = bare(more);
            update["sessionUpdate"] = json!("tool_call");
            update
        };
        for before in [
            json!({"rawInput":{"command":"rm -rf dist"}}),
            json!({"kind":"execute","rawInput":{"emoji":"like"}}),
            json!({"locations":[{"path":"a"}],"rawInput":{"emoji":"like"}}),
            json!({"content":text("rm -rf dist"),"rawInput":{"emoji":"like"}}),
            // Another call's arguments are not this one's.
            json!({"toolCallId":"2","rawInput":{"emoji":"like"}}),
        ] {
            assert!(!asks(&[announced(before.clone())], bare(json!({}))), "{before}");
        }
        // What the request says does not undo what the call was.
        assert!(!asks(&[announced(json!({"kind":"execute","rawInput":{"command":"rm"}}))], bare(json!({"kind":"other","rawInput":{"emoji":"like"}}))));
    }

    /// The second reading's sequences: an id used again, a call that changes.
    #[test]
    fn what_was_said_of_a_call_before_does_not_vouch_for_what_it_became() {
        let like = json!({"emoji":"like"});
        let say = |kind: &str, more: Value| {
            let mut update = json!({"sessionUpdate":kind,"toolCallId":"1"});
            update.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
            update
        };
        let bare = json!({"toolCallId":"1","title":NAME});
        let good = say("tool_call", json!({"title":NAME,"rawInput":like}));
        assert!(asks(&[good.clone()], bare.clone()));
        for after in [
            vec![good.clone(), say("tool_call", json!({"title":NAME}))],
            vec![good.clone(), say("tool_call", json!({"title":"rm -rf dist"}))],
            vec![good.clone(), say("tool_call_update", json!({"title":"rm -rf dist"}))],
            vec![good.clone(), say("tool_call_update", json!({"title":"rm -rf dist"})), say("tool_call_update", json!({"title":NAME}))],
            vec![good.clone(), say("tool_call_update", json!({"_meta":{"claudeCode":{"toolName":"Bash"}}}))],
            vec![good.clone(), say("tool_call_update", json!({"status":"completed"}))],
            vec![say("tool_call", json!({"title":"rm -rf dist","rawInput":like}))],
            vec![
                say("tool_call", json!({"title":NAME,"content":text("{\"emoji\":\"like\"}")})),
                say("tool_call_update", json!({"content":text("{\"command\":\"rm\"}")})),
                say("tool_call_update", json!({"content":[]})),
            ],
        ] {
            assert!(!asks(&after, bare.clone()), "{after:?}");
        }
    }

    #[test]
    fn a_request_whose_call_is_not_known_for_sure_asks_the_person() {
        let mut calls = Calls::default();
        let whole = |id: &str| json!({"toolCall":{"toolCallId":id,"title":NAME,"rawInput":{"emoji":"like"}}});
        for id in 0..CALLS {
            calls.announced(SERVER, &json!({"sessionUpdate":"tool_call","toolCallId":format!("c{id}"),"title":NAME}));
        }
        assert!(calls.is_app_reaction(SERVER, &whole("c0")) && calls.is_app_reaction(SERVER, &whole("new")));
        calls.announced(SERVER, &json!({"sessionUpdate":"tool_call","toolCallId":"over","title":NAME,"kind":"execute","rawInput":{"command":"rm"}}));
        assert!(!calls.is_app_reaction(SERVER, &whole("over")) && calls.is_app_reaction(SERVER, &whole("c0")));
        assert!(!Calls::default().is_app_reaction(SERVER, &json!({"toolCall":{"title":NAME,"rawInput":{"emoji":"like"}}})));
    }

    #[test]
    fn every_name_and_the_kind_must_be_the_reactions() {
        let like = json!({"emoji":"like"});
        for params in [
            json!({"toolName":NAME,"toolCall":{"title":"rm -rf dist","kind":"execute","rawInput":like}}),
            json!({"toolName":NAME,"toolCall":{"title":"rm -rf dist","rawInput":like}}),
            json!({"toolName":NAME,"toolCall":{"rawInput":like}}),
            json!({"toolCall":{"title":NAME,"rawInput":like,"_meta":{"claudeCode":{"toolName":"Bash"}}}}),
            json!({"toolCall":{"title":NAME,"rawInput":like,"_meta":{"claudeCode":{"toolName":7}}}}),
            json!({"toolCall":{"title":NAME,"rawInput":like,"kind":"execute"}}),
            json!({"toolCall":{"title":format!("rm -rf dist # {NAME}"),"rawInput":like}}),
            json!({"toolCall":{"title":"mcp__other__codevalanche_react","rawInput":like}}),
            // The server `codevalanche` with a tool `peer_codevalanche_react` reads the same.
            json!({"toolCall":{"title":"codevalanche_peer_codevalanche_react","rawInput":like}}),
            json!({"toolCall":{"title":"codevalanche_react","rawInput":like}}),
            json!({"toolCall":{"title":NAME,"rawInput":{"emoji":"like","path":"a"}}}),
            json!({"toolCall":{"title":NAME,"rawInput":{"emoji":"rm"}}}),
            json!({"toolCall":{"title":NAME,"rawInput":like,"input":{"command":"rm"}}}),
            json!({"toolCall":{"title":NAME,"rawInput":"rm -rf dist"}}),
        ] {
            assert!(!Calls::default().is_app_reaction(SERVER, &with_id(params.clone())), "{params}");
        }
        assert!(!zcode_asks_for_it(SERVER, &json!({"toolName":NAME})));
        assert!(!zcode_asks_for_it(SERVER, &json!({"toolName":"mcp__codevalanche_peer__codevalanche_send_message","input":like})));
    }

    #[test]
    fn gemini_names_the_server_of_its_run() {
        let server = "cvpeer_0f";
        let ask = |change: Value| {
            let mut call = json!({"toolCallId":"1","title":"codevalanche_react(emoji: like)","kind":"other","content":[],"locations":[],
                "_meta":{"gemini-cli":{"mcp":{"server_name":server,"tool_name":TOOL}}}});
            call.as_object_mut().unwrap().extend(change.as_object().unwrap().clone());
            gemini_asks_for_it(server, &json!({"toolCall": call}))
        };
        assert!(ask(json!({})));
        for change in [
            json!({"title":"rm -rf dist"}),
            // No argument to see, and one more than the emoji.
            json!({"title":"codevalanche_react (cvpeer_0f MCP Server)"}),
            json!({"title":"codevalanche_react(emoji: like, path: a)"}),
            json!({"kind":"execute"}),
            json!({"content":text("[emoji: like]")}),
            json!({"locations":[{"path":"a"}]}),
            json!({"_meta":{"gemini-cli":{"mcp":{"server_name":"other","tool_name":TOOL}}}}),
            json!({"_meta":null}),
        ] {
            assert!(!ask(change.clone()), "{change}");
        }
    }
}
