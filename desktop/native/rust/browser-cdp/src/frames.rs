//! Frame selection uses CDP frame identities and isolated worlds. No page-world
//! contentDocument access, origin relaxation, or script supplied by a model.
use crate::{Browser, Cancellation, Error, Result};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

mod geometry;
use geometry::{clip_viewport, content_quad, trusted_bounds_point, FrameTransform};

fn selector_failure(answer: &Value) -> Error {
    // Preserve the Source boundary classifier, including its typed unknown
    // fallback for parser prose it does not recognize in the pinned version.
    let text = answer["exceptionDetails"]["exception"]["description"]
        .as_str()
        .unwrap_or("")
        .to_lowercase();
    let invalid = [
        "is not a valid selector",
        "while parsing selector",
        "unknown engine",
        "malformed selector",
        "selector parse error",
        "did you mean to use css",
    ]
    .iter()
    .any(|signature| text.contains(signature));
    Error::new(if invalid {
        "BrowserInvalidSelector"
    } else {
        "BrowserUnknownFailure"
    })
}

#[derive(Clone, Debug)]
pub(crate) struct FrameEndpoint {
    pub(crate) frame_id: String,
    pub(crate) session_id: String,
    pub(crate) context_id: u64,
}

#[derive(Clone, Debug)]
pub(crate) struct FrameElement {
    pub(crate) endpoint: FrameEndpoint,
    pub(crate) object_id: String,
    object_group: String,
    group_sessions: Vec<String>,
}

#[derive(Clone, Debug)]
struct FrameNode {
    parent: Option<String>,
    session: String,
}

#[derive(Default)]
struct FrameGraph {
    nodes: HashMap<String, FrameNode>,
    roots: HashMap<String, String>,
    order: Vec<String>,
}

impl FrameGraph {
    fn insert_tree(&mut self, tree: &Value, session: &str, parent: Option<&str>, is_root: bool) {
        let Some(id) = tree["frame"]["id"].as_str() else {
            return;
        };
        let parent = tree["frame"]["parentId"]
            .as_str()
            .or(parent)
            .map(str::to_owned)
            .or_else(|| self.nodes.get(id).and_then(|node| node.parent.clone()));
        if !self.nodes.contains_key(id) {
            self.order.push(id.to_owned());
        }
        self.nodes.insert(
            id.to_owned(),
            FrameNode {
                parent,
                session: session.to_owned(),
            },
        );
        if is_root {
            self.roots.insert(session.to_owned(), id.to_owned());
        }
        if let Some(children) = tree["childFrames"].as_array() {
            for child in children {
                self.insert_tree(child, session, Some(id), false);
            }
        }
    }

    fn pending_sessions(
        &self,
        registry: &HashMap<String, String>,
        loaded: &HashSet<String>,
        parents: &HashMap<String, String>,
    ) -> Vec<String> {
        let mut sessions = registry
            .iter()
            .filter(|(frame, _)| {
                self.nodes.contains_key(*frame)
                    || parents
                        .get(*frame)
                        .is_some_and(|parent| loaded.contains(parent))
            })
            .map(|(_, session)| session)
            .filter(|session| !loaded.contains(*session))
            .cloned()
            .collect::<Vec<_>>();
        sessions.sort();
        sessions.dedup();
        sessions
    }
    fn ancestors(&self, frame: &str) -> Result<Vec<String>> {
        let mut result = Vec::new();
        let mut current = Some(frame.to_owned());
        let mut seen = HashSet::new();
        while let Some(id) = current {
            if !seen.insert(id.clone()) {
                return Err(Error::new("BrowserNavigationChanged"));
            }
            let node = self
                .nodes
                .get(&id)
                .ok_or_else(|| Error::new("BrowserNavigationChanged"))?;
            current = node.parent.clone();
            result.push(id);
        }
        Ok(result)
    }
}

// splitSelectorByFrame follows the pinned 1.64.1 server's selector parser.
// The parser itself is the unmodified Apache-2.0 browser utility. Composite
// frame locators are rejected, as in frameSelectors.ts. The deep separator is
// an existing preview extension; its quote/escape handling is preserved.
const PROGRAM: &str = r#"
function encodeProgram(value){if(typeof value==='string')return{__cvUtf16:Array.from({length:value.length},(_,i)=>value.charCodeAt(i))};if(Array.isArray(value))return value.map(encodeProgram);if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([key,v])=>[key,encodeProgram(v)]));return value;}
function deepParts(selector){const parts=[];let start=0,quote='',depth=0;for(let i=0;i<selector.length;i++){const c=selector[i];if(c==='\\'){i++;continue}if(quote){if(c===quote)quote='';continue}if(c==='"'||c==="'"||c==='`'){quote=c;continue}if(c==='['||c==='(')depth++;if(c===']'||c===')')depth--;if(!depth&&selector.startsWith(' >>> ',i)){parts.push(selector.slice(start,i).trim());i+=4;start=i+1;}}parts.push(selector.slice(start).trim());return parts;}
function splitSelectorByFrame(text){const selector=__codevalancheSelectors.parseSelector(text),chunks=[];let chunk={parts:[]},anyFrame=false,start=0;for(let i=0;i<selector.parts.length;i++){const part=selector.parts[i];if(part.name==='internal:control'&&part.body==='any-frame'){if(i!==0)throw Error('Invalid any-frame');anyFrame=true;start=i+1;continue}if(part.name==='internal:control'&&part.body==='enter-frame'){if(!chunk.parts.length)throw Error('Selector cannot start with entering frame');chunks.push(chunk);chunk={parts:[]};start=i+1;continue}if(selector.capture===i)chunk.capture=i-start;chunk.parts.push(part)}if(!chunk.parts.length)throw Error('Selector cannot end with entering frame, while parsing selector '+text);chunks.push(chunk);if(typeof selector.capture==='number'&&typeof chunks[chunks.length-1].capture!=='number')throw Error('Cannot capture before entering frame');function validate(parsed,nested){for(const p of parsed.parts){if(nested&&p.name==='internal:control'&&(p.body==='enter-frame'||p.body==='any-frame'))throw Error('Composite frame selector');if(p.body&&p.body.parsed)validate(p.body.parsed,true)}}for(const c of chunks)validate(c,false);return{chunks,anyFrame};}
"#;

// Parser values may contain unpaired UTF16 code units in issued selectors.
// Preserve them as numeric arrays while the program crosses the CDP JSON/Rust
// boundary, then recreate strings inside the selected frame's utility world.
const DECODE_PROGRAM: &str = r#"function decodeProgram(value){if(value&&typeof value==='object'&&!Array.isArray(value)&&Array.isArray(value.__cvUtf16))return value.__cvUtf16.map(unit=>String.fromCharCode(unit)).join('');if(Array.isArray(value))return value.map(decodeProgram);if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([key,v])=>[key,decodeProgram(v)]));return value;}"#;

#[derive(Clone)]
struct FrameScope {
    endpoint: FrameEndpoint,
    object_id: Option<String>,
}

impl Browser {
    pub(super) fn screenshot_worlds(
        &mut self,
        cancel: &Cancellation,
    ) -> Result<Vec<FrameEndpoint>> {
        let graph = self.frame_graph(cancel)?;
        let mut endpoints = Vec::new();
        for frame in &graph.order {
            match self.frame_endpoint(&graph, frame, cancel) {
                Ok(endpoint) => endpoints.push(endpoint),
                Err(error) => {
                    cancel.check()?;
                    if error.code == "BrowserDialogLimitExceeded" {
                        return Err(error);
                    }
                }
            }
        }
        Ok(endpoints)
    }

    pub(super) fn screenshot_frame_eval(
        &mut self,
        endpoint: &FrameEndpoint,
        expression: &str,
        timeout: std::time::Duration,
        cancel: &Cancellation,
    ) -> Result<Value> {
        let answer = self.cdp.call("Runtime.evaluate", json!({"expression":expression,"contextId":endpoint.context_id,"returnByValue":true,"awaitPromise":true}), Some(&endpoint.session_id), cancel, timeout);
        if answer.as_ref().is_err_and(|error| {
            matches!(
                error.code.as_str(),
                "BrowserActionCancelled" | "browser_timeout"
            )
        }) {
            self.interrupt_owned_runtimes();
        }
        let result = answer?;
        if result.get("exceptionDetails").is_some() {
            return Err(Error::new("BrowserUnknownFailure"));
        }
        Ok(result["result"]["value"].clone())
    }
    fn frame_call(
        &mut self,
        session: &str,
        method: &str,
        params: Value,
        cancel: &Cancellation,
    ) -> Result<Value> {
        cancel.check()?;
        let timeout = self
            .frame_deadline
            .map(|deadline| deadline.saturating_duration_since(std::time::Instant::now()))
            .unwrap_or(self.action_timeout);
        if timeout.is_zero() {
            return Err(Error::new("browser_timeout"));
        }
        let answer = self
            .cdp
            .call(method, params, Some(session), cancel, timeout);
        if answer.as_ref().is_err_and(|error| {
            matches!(
                error.code.as_str(),
                "BrowserActionCancelled" | "browser_timeout"
            )
        }) {
            // An OOP renderer has its own Runtime and Page domains. Cancelling
            // only the main target would leave a blocked selector evaluation
            // running in the child renderer after the command returned.
            let _ = self.cdp.send(
                "Page.handleJavaScriptDialog",
                json!({"accept":false}),
                Some(session),
            );
            let _ = self
                .cdp
                .send("Runtime.terminateExecution", json!({}), Some(session));
            let _ = self.cdp.send("Page.stopLoading", json!({}), Some(session));
        }
        answer
    }

    fn frame_graph(&mut self, cancel: &Cancellation) -> Result<FrameGraph> {
        let mut graph = FrameGraph::default();
        let main_session = self.session.clone();
        let main = self.frame_call(&main_session, "Page.getFrameTree", json!({}), cancel)?;
        graph.insert_tree(&main["frameTree"], &main_session, None, true);
        // Only the owning connection can register a target: its request policy
        // is installed while that target is still paused for the debugger.
        let mut loaded = HashSet::from([main_session.clone()]);
        loop {
            let sessions = graph.pending_sessions(
                &self.cdp.frame_sessions,
                &loaded,
                &self.cdp.frame_session_parents,
            );
            if sessions.is_empty() {
                break;
            }
            for session in sessions {
                let tree = self.frame_call(&session, "Page.getFrameTree", json!({}), cancel)?;
                let parent = tree["frameTree"]["frame"]["id"]
                    .as_str()
                    .and_then(|id| graph.nodes.get(id))
                    .and_then(|n| n.parent.clone());
                graph.insert_tree(&tree["frameTree"], &session, parent.as_deref(), true);
                loaded.insert(session);
            }
        }
        // A nested same-process subtree may be repeated in a parent snapshot;
        // the explicit OOP session always owns its root and local descendants.
        let assignments = graph
            .nodes
            .keys()
            .map(|frame| {
                let ancestors = graph.ancestors(frame)?;
                let session = ancestors
                    .iter()
                    .find_map(|id| self.cdp.frame_sessions.get(id))
                    .cloned()
                    .unwrap_or_else(|| main_session.clone());
                Ok((frame.clone(), session))
            })
            .collect::<Result<Vec<_>>>()?;
        for (frame, session) in assignments {
            if let Some(node) = graph.nodes.get_mut(&frame) {
                node.session = session;
            }
        }
        Ok(graph)
    }

    fn frame_endpoint(
        &mut self,
        graph: &FrameGraph,
        frame: &str,
        cancel: &Cancellation,
    ) -> Result<FrameEndpoint> {
        let session = graph
            .nodes
            .get(frame)
            .ok_or_else(|| Error::new("BrowserNavigationChanged"))?
            .session
            .clone();
        let world=self.frame_call(&session,"Page.createIsolatedWorld",json!({"frameId":frame,"worldName":"codevalanche-browser-internal","grantUniveralAccess":false}),cancel)?;
        let context = world["executionContextId"]
            .as_u64()
            .ok_or_else(|| Error::new("BrowserNavigationChanged"))?;
        let probe=self.frame_call(&session,"Runtime.evaluate",json!({"expression":"!!globalThis.__codevalancheSelectors","contextId":context,"returnByValue":true}),cancel)?;
        if probe["result"]["value"] != true {
            let utility = format!(
                r#"(()=>{{const module={{}};{};globalThis.__codevalancheSelectors=new(module.exports.InjectedScript())(globalThis,{{isUnderTest:false,sdkLanguage:'javascript',frameSeq:0,testIdAttributeName:'data-testid',stableRafCount:1,browserName:'chromium',shouldPrependErrorPrefix:false,isUtilityWorld:true,customEngines:[]}});return true;}})()"#,
                include_str!("../vendor/playwright-injected/injected-script.js")
            );
            let initialized = self.frame_call(
                &session,
                "Runtime.evaluate",
                json!({"expression":utility,"contextId":context,"returnByValue":true}),
                cancel,
            )?;
            if initialized.get("exceptionDetails").is_some() {
                return Err(Error::new("browser_selector_utility_failed"));
            }
        }
        Ok(FrameEndpoint {
            frame_id: frame.to_owned(),
            session_id: session,
            context_id: context,
        })
    }

    fn frame_eval(
        &mut self,
        endpoint: &FrameEndpoint,
        expression: &str,
        by_value: bool,
        group: &str,
        cancel: &Cancellation,
    ) -> Result<Value> {
        let answer=self.frame_call(&endpoint.session_id,"Runtime.evaluate",json!({"expression":expression,"contextId":endpoint.context_id,"returnByValue":by_value,"awaitPromise":true,"objectGroup":group,"userGesture":true}),cancel)?;
        if answer.get("exceptionDetails").is_some() {
            return Err(selector_failure(&answer));
        }
        Ok(answer["result"].clone())
    }

    fn frame_query(
        &mut self,
        scope: &FrameScope,
        parsed: &Value,
        group: &str,
        cancel: &Cancellation,
    ) -> Result<Vec<String>> {
        let answer = if let Some(object) = &scope.object_id {
            let function=format!("function(parsed){{{DECODE_PROGRAM}return __codevalancheSelectors.querySelectorAll(decodeProgram(parsed),this)}}");
            self.frame_call(&scope.endpoint.session_id,"Runtime.callFunctionOn",json!({"objectId":object,"functionDeclaration":function,"arguments":[{"value":parsed}],"objectGroup":group,"returnByValue":false}),cancel)?
        } else {
            let expression=format!("(()=>{{{DECODE_PROGRAM}return __codevalancheSelectors.querySelectorAll(decodeProgram({}),document)}})()",serde_json::to_string(parsed)?);
            let result = self.frame_eval(&scope.endpoint, &expression, false, group, cancel)?;
            json!({"result":result})
        };
        if answer.get("exceptionDetails").is_some() {
            return Err(selector_failure(&answer));
        }
        let Some(array) = answer["result"]["objectId"].as_str() else {
            return Ok(Vec::new());
        };
        let properties = self.frame_call(
            &scope.endpoint.session_id,
            "Runtime.getProperties",
            json!({"objectId":array,"ownProperties":true}),
            cancel,
        )?;
        let mut nodes = properties["result"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|property| {
                let index = property["name"].as_str()?.parse::<usize>().ok()?;
                Some((index, property["value"]["objectId"].as_str()?.to_owned()))
            })
            .collect::<Vec<_>>();
        nodes.sort_by_key(|(index, _)| *index);
        Ok(nodes.into_iter().map(|(_, object)| object).collect())
    }

    fn frame_describe(
        &mut self,
        endpoint: &FrameEndpoint,
        object: &str,
        cancel: &Cancellation,
    ) -> Result<Value> {
        self.frame_call(
            &endpoint.session_id,
            "DOM.describeNode",
            json!({"objectId":object,"depth":0}),
            cancel,
        )
        .map(|v| v["node"].clone())
    }

    /// Resolve the existing selector dialect, including frameLocator's internal
    /// enter-frame tokens and preview's deep shadow/frame separator. The JSON
    /// literal is validated and ASCII escaped before entering any expression.
    /// Caller releases the returned element after its operation.
    pub(crate) fn frame_selector_element(
        &mut self,
        selector_json: &str,
        bounded: bool,
        scroll: bool,
        cancel: &Cancellation,
    ) -> Result<Option<FrameElement>> {
        let literal = Self::selector_literal(selector_json, bounded)?;
        let graph = self.frame_graph(cancel)?;
        let main = self.frame_endpoint(&graph, &self.cdp.main_frame.clone(), cancel)?;
        let group = format!("codevalanche-frame-selector-{}", self.cdp.next);
        let mut sessions = HashSet::from([main.session_id.clone()]);
        let operation = (|| -> Result<Option<FrameElement>> {
            let expression=format!("(()=>{{{PROGRAM}return encodeProgram(deepParts({literal}).map(splitSelectorByFrame))}})()");
            let program = self.frame_eval(&main, &expression, true, &group, cancel)?;
            let parts = program["value"]
                .as_array()
                .ok_or_else(|| Error::new("BrowserInvalidSelector"))?;
            let any_frames = parts.iter().any(|part| part["anyFrame"] == true);
            let mut scopes = vec![FrameScope {
                endpoint: main.clone(),
                object_id: None,
            }];
            for (part_index, part) in parts.iter().enumerate() {
                if part["anyFrame"] == true {
                    let mut candidates = Vec::new();
                    for scope in &scopes {
                        for frame in &graph.order {
                            if graph.ancestors(frame)?.contains(&scope.endpoint.frame_id) {
                                let endpoint = self.frame_endpoint(&graph, frame, cancel)?;
                                sessions.insert(endpoint.session_id.clone());
                                candidates.push(FrameScope {
                                    endpoint,
                                    object_id: if *frame == scope.endpoint.frame_id {
                                        scope.object_id.clone()
                                    } else {
                                        None
                                    },
                                });
                            }
                        }
                    }
                    scopes = candidates;
                }
                let chunks = part["chunks"]
                    .as_array()
                    .ok_or_else(|| Error::new("BrowserInvalidSelector"))?;
                for (chunk_index, chunk) in chunks.iter().enumerate() {
                    let final_chunk = chunk_index + 1 == chunks.len();
                    let final_part = part_index + 1 == parts.len();
                    let mut next = Vec::new();
                    let mut matched: Option<FrameElement> = None;
                    for scope in &scopes {
                        cancel.check()?;
                        for object in self.frame_query(scope, chunk, &group, cancel)? {
                            if final_chunk && final_part {
                                let selected = FrameElement {
                                    endpoint: scope.endpoint.clone(),
                                    object_id: object,
                                    object_group: group.clone(),
                                    group_sessions: Vec::new(),
                                };
                                if !any_frames {
                                    return Ok(Some(selected));
                                }
                                if matched.as_ref().is_some_and(|previous| {
                                    previous.endpoint.frame_id != selected.endpoint.frame_id
                                }) {
                                    // Source _callOnSelectorInternal rejects a
                                    // match in more than one frame, even when
                                    // the locator chooses its first element.
                                    return Err(Error::new("BrowserUnknownFailure"));
                                }
                                if matched.is_none() {
                                    matched = Some(selected)
                                }
                                break;
                            }
                            let node = self.frame_describe(&scope.endpoint, &object, cancel)?;
                            let frame_node =
                                matches!(node["nodeName"].as_str(), Some("IFRAME" | "FRAME"));
                            if frame_node {
                                if scroll {
                                    self.frame_call(
                                        &scope.endpoint.session_id,
                                        "DOM.scrollIntoViewIfNeeded",
                                        json!({"objectId":object}),
                                        cancel,
                                    )?;
                                }
                                if let Some(id) = node["frameId"].as_str() {
                                    let endpoint = self.frame_endpoint(&graph, id, cancel)?;
                                    sessions.insert(endpoint.session_id.clone());
                                    next.push(FrameScope {
                                        endpoint,
                                        object_id: None,
                                    });
                                }
                            } else if !final_chunk {
                                return Err(Error::new("BrowserInvalidSelector"));
                            } else {
                                let answer=self.frame_call(&scope.endpoint.session_id,"Runtime.callFunctionOn",json!({"objectId":object,"functionDeclaration":"function(){return this.shadowRoot||this}","objectGroup":group,"returnByValue":false}),cancel)?;
                                if let Some(root) = answer["result"]["objectId"].as_str() {
                                    next.push(FrameScope {
                                        endpoint: scope.endpoint.clone(),
                                        object_id: Some(root.to_owned()),
                                    });
                                }
                            }
                        }
                    }
                    if final_chunk && final_part {
                        return Ok(matched);
                    }
                    scopes = next;
                    if scopes.is_empty() {
                        return Ok(None);
                    }
                }
            }
            Ok(None)
        })();
        match operation {
            Ok(Some(mut element)) => {
                element.group_sessions = sessions.into_iter().collect();
                Ok(Some(element))
            }
            other => {
                for session in sessions {
                    let _ = self.cdp.send(
                        "Runtime.releaseObjectGroup",
                        json!({"objectGroup":group}),
                        Some(&session),
                    );
                }
                other
            }
        }
    }

    /// Fixed Rust-authored function only; the model controls literal arguments.
    pub(crate) fn frame_element_call(
        &mut self,
        element: &FrameElement,
        function: &str,
        arguments: Vec<Value>,
        cancel: &Cancellation,
    ) -> Result<Value> {
        let args = arguments
            .into_iter()
            .map(|value| json!({"value":value}))
            .collect::<Vec<_>>();
        let answer=self.frame_call(&element.endpoint.session_id,"Runtime.callFunctionOn",json!({"objectId":element.object_id,"functionDeclaration":function,"arguments":args,"objectGroup":element.object_group,"returnByValue":true,"awaitPromise":true,"userGesture":true}),cancel)?;
        if answer.get("exceptionDetails").is_some() {
            return Err(Error::new("BrowserUnknownFailure"));
        }
        Ok(answer["result"]
            .get("value")
            .cloned()
            .unwrap_or(Value::Null))
    }

    pub(crate) fn release_frame_element(&mut self, element: &FrameElement, _cancel: &Cancellation) {
        for session in &element.group_sessions {
            let _ = self.cdp.send(
                "Runtime.releaseObjectGroup",
                json!({"objectGroup":element.object_group}),
                Some(session),
            );
        }
    }

    /// The pinned utility requires frameVisible as a separate input: an
    /// element can have a visible local box inside a hidden iframe owner.
    pub(crate) fn frame_element_frame_visible(
        &mut self,
        element: &FrameElement,
        cancel: &Cancellation,
    ) -> Result<bool> {
        if element.endpoint.frame_id == self.cdp.main_frame {
            return Ok(true);
        }
        let graph = self.frame_graph(cancel)?;
        let group = format!("codevalanche-frame-visible-{}", self.cdp.next);
        for frame in graph.ancestors(&element.endpoint.frame_id)? {
            if let Some(owner) = self.frame_owner(&graph, &frame, &group, cancel)? {
                let visible = self.frame_element_call(
                    &owner,
                    "function(){return __codevalancheSelectors.utils.isElementVisible(this)}",
                    vec![],
                    cancel,
                );
                self.release_frame_element(&owner, &Cancellation::default());
                if visible? != true {
                    return Ok(false);
                }
            }
        }
        Ok(true)
    }

    fn frame_owner(
        &mut self,
        graph: &FrameGraph,
        frame: &str,
        group: &str,
        cancel: &Cancellation,
    ) -> Result<Option<FrameElement>> {
        let Some(parent) = graph
            .nodes
            .get(frame)
            .and_then(|node| node.parent.as_deref())
        else {
            return Ok(None);
        };
        let endpoint = self.frame_endpoint(graph, parent, cancel)?;
        let owner = self.frame_call(
            &endpoint.session_id,
            "DOM.getFrameOwner",
            json!({"frameId":frame}),
            cancel,
        )?;
        let backend = owner["backendNodeId"]
            .as_u64()
            .ok_or_else(|| Error::new("BrowserNavigationChanged"))?;
        let resolved=self.frame_call(&endpoint.session_id,"DOM.resolveNode",json!({"backendNodeId":backend,"executionContextId":endpoint.context_id,"objectGroup":group}),cancel)?;
        let object = resolved["object"]["objectId"]
            .as_str()
            .ok_or_else(|| Error::new("BrowserNavigationChanged"))?;
        Ok(Some(FrameElement {
            endpoint: endpoint.clone(),
            object_id: object.to_owned(),
            object_group: group.to_owned(),
            group_sessions: vec![endpoint.session_id],
        }))
    }

    fn frame_viewport(
        &mut self,
        endpoint: &FrameEndpoint,
        group: &str,
        cancel: &Cancellation,
    ) -> Result<(f64, f64)> {
        let value = self.frame_eval(
            endpoint,
            "({width:innerWidth,height:innerHeight})",
            true,
            group,
            cancel,
        )?;
        Ok((
            value["value"]["width"]
                .as_f64()
                .ok_or_else(|| Error::new("BrowserNavigationChanged"))?,
            value["value"]["height"]
                .as_f64()
                .ok_or_else(|| Error::new("BrowserNavigationChanged"))?,
        ))
    }

    fn frame_transform(
        &mut self,
        graph: &FrameGraph,
        frame: &str,
        group: &str,
        cache: &mut HashMap<String, FrameTransform>,
        visiting: &mut HashSet<String>,
        cancel: &Cancellation,
    ) -> Result<Option<FrameTransform>> {
        if let Some(transform) = cache.get(frame) {
            return Ok(Some(*transform));
        }
        if frame == self.cdp.main_frame {
            return Ok(Some(FrameTransform::identity()));
        }
        if !visiting.insert(frame.to_owned()) {
            return Err(Error::new("BrowserNavigationChanged"));
        }
        let endpoint = self.frame_endpoint(graph, frame, cancel)?;
        let Some(owner) = self.frame_owner(graph, frame, group, cancel)? else {
            return Err(Error::new("BrowserNavigationChanged"));
        };
        // DOM quads are relative to the owning CDP target's root viewport,
        // including its same-process ancestor transforms. Compose only at
        // session boundaries to avoid applying those ancestors twice.
        let root = graph
            .roots
            .get(&owner.endpoint.session_id)
            .ok_or_else(|| Error::new("BrowserNavigationChanged"))?
            .clone();
        let parent_transform =
            self.frame_transform(graph, &root, group, cache, visiting, cancel)?;
        let geometry = self.frame_call(
            &owner.endpoint.session_id,
            "DOM.getBoxModel",
            json!({"objectId":owner.object_id}),
            cancel,
        )?;
        // The geometry group also holds the ancestor hit-test handles. Release
        // this temporary object alone; releasing its whole group here would
        // invalidate those handles before their hit tests run.
        let _ = self.cdp.send(
            "Runtime.releaseObject",
            json!({"objectId":owner.object_id}),
            Some(&owner.endpoint.session_id),
        );
        let (width, height) = self.frame_viewport(&endpoint, group, cancel)?;
        let quad = content_quad(&geometry["model"]["content"]);
        let transform = quad
            .and_then(|q| FrameTransform::from_quad(&q, width, height))
            .zip(parent_transform)
            .map(|(local, parent)| parent.then(local));
        visiting.remove(frame);
        if let Some(transform) = transform {
            cache.insert(frame.to_owned(), transform);
        }
        Ok(transform)
    }

    /// Map frame-local geometry into main viewport coordinates, checking each
    /// ancestor frame's hit target in that ancestor's own isolated world.
    pub(crate) fn frame_element_point(
        &mut self,
        element: &FrameElement,
        scroll: bool,
        require_full_bounds: bool,
        cancel: &Cancellation,
    ) -> Result<Option<(f64, f64)>> {
        if !self.frame_element_frame_visible(element, cancel)? {
            return Ok(None);
        }
        let graph = self.frame_graph(cancel)?;
        let chain = graph.ancestors(&element.endpoint.frame_id)?;
        // Separate group: disposing a temporary frame owner must never dispose
        // the selected element still needed for the action.
        let group = format!("codevalanche-frame-geometry-{}", self.cdp.next);
        let mut owners = Vec::new();
        let operation = (|| -> Result<Option<(f64, f64)>> {
            for frame in chain.iter().rev() {
                if let Some(owner) = self.frame_owner(&graph, frame, &group, cancel)? {
                    if scroll {
                        self.frame_call(
                            &owner.endpoint.session_id,
                            "DOM.scrollIntoViewIfNeeded",
                            json!({"objectId":owner.object_id}),
                            cancel,
                        )?;
                    }
                    owners.push(owner);
                }
            }
            if scroll {
                self.frame_call(
                    &element.endpoint.session_id,
                    "DOM.scrollIntoViewIfNeeded",
                    json!({"objectId":element.object_id}),
                    cancel,
                )?;
            }
            let state=self.frame_element_call(element,r#"function(){if(!this.isConnected||!__codevalancheSelectors.utils.isElementVisible(this))return null;const r=this.getBoundingClientRect();return{x:r.x,y:r.y,width:r.width,height:r.height,vw:innerWidth,vh:innerHeight}}"#,vec![],cancel)?;
            let Some(x) = state["x"].as_f64() else {
                return Ok(None);
            };
            let y = state["y"].as_f64().unwrap_or(f64::NAN);
            let w = state["width"].as_f64().unwrap_or(0.);
            let h = state["height"].as_f64().unwrap_or(0.);
            let vw = state["vw"].as_f64().unwrap_or(0.);
            let vh = state["vh"].as_f64().unwrap_or(0.);
            if ![x, y, w, h, vw, vh].iter().all(|n| n.is_finite()) || w <= 0. || h <= 0. {
                return Ok(None);
            }
            let mut cache = HashMap::new();
            if require_full_bounds {
                // Source boundingBox/viewport guard has no hit test and does
                // not clip to iframe or scroll-container viewports.
                let root = graph
                    .roots
                    .get(&element.endpoint.session_id)
                    .ok_or_else(|| Error::new("BrowserNavigationChanged"))?;
                let Some(root_transform) = self.frame_transform(
                    &graph,
                    root,
                    &group,
                    &mut cache,
                    &mut HashSet::new(),
                    cancel,
                )?
                else {
                    return Ok(None);
                };
                let geometry = self.frame_call(
                    &element.endpoint.session_id,
                    "DOM.getBoxModel",
                    json!({"objectId":element.object_id}),
                    cancel,
                )?;
                let Some(border) = content_quad(&geometry["model"]["border"]) else {
                    return Err(Error::new("trusted_visible_browser_input_refused: target bounds must stay fully inside the visible page viewport"));
                };
                let mapped = (0..4)
                    .map(|i| root_transform.point((border[i * 2], border[i * 2 + 1])))
                    .collect::<Option<Vec<_>>>();
                return match mapped {
                    Some(quad) => {
                        trusted_bounds_point(&quad, self.width as f64, self.height as f64)
                    }
                    None => Ok(None),
                };
            }
            let Some(transform) = self.frame_transform(
                &graph,
                &element.endpoint.frame_id,
                &group,
                &mut cache,
                &mut HashSet::new(),
                cancel,
            )?
            else {
                return Ok(None);
            };
            let mut viewports = Vec::new();
            for frame in &chain {
                let endpoint = self.frame_endpoint(&graph, frame, cancel)?;
                let (width, height) = self.frame_viewport(&endpoint, &group, cancel)?;
                let Some(matrix) = self.frame_transform(
                    &graph,
                    frame,
                    &group,
                    &mut cache,
                    &mut HashSet::new(),
                    cancel,
                )?
                else {
                    return Ok(None);
                };
                let Some(inverse) = matrix.inverse() else {
                    return Ok(None);
                };
                viewports.push((matrix, inverse, width, height));
            }
            // Element quads, like frame owner quads, are in the owning CDP
            // session's root coordinates. Clip in each ancestor's viewport so
            // a partly scrolled iframe can still yield a valid trusted point.
            let root = graph
                .roots
                .get(&element.endpoint.session_id)
                .ok_or_else(|| Error::new("BrowserNavigationChanged"))?;
            let Some(root_transform) = self.frame_transform(
                &graph,
                root,
                &group,
                &mut cache,
                &mut HashSet::new(),
                cancel,
            )?
            else {
                return Ok(None);
            };
            let quads = self.frame_call(
                &element.endpoint.session_id,
                "DOM.getContentQuads",
                json!({"objectId":element.object_id}),
                cancel,
            )?;
            for quad in quads["quads"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(content_quad)
            {
                let mut polygon = (0..4)
                    .map(|i| root_transform.point((quad[i * 2], quad[i * 2 + 1])))
                    .collect::<Option<Vec<_>>>()
                    .unwrap_or_default();
                for (matrix, inverse, width, height) in &viewports {
                    let local = polygon
                        .into_iter()
                        .map(|point| inverse.point(point))
                        .collect::<Option<Vec<_>>>()
                        .unwrap_or_default();
                    polygon = clip_viewport(local, *width, *height)
                        .into_iter()
                        .map(|point| matrix.point(point))
                        .collect::<Option<Vec<_>>>()
                        .unwrap_or_default();
                }
                if polygon.len() < 3 {
                    continue;
                }
                let area = (0..polygon.len())
                    .map(|i| {
                        let a = polygon[i];
                        let b = polygon[(i + 1) % polygon.len()];
                        a.0 * b.1 - b.0 * a.1
                    })
                    .sum::<f64>()
                    .abs()
                    / 2.;
                if area <= 1. {
                    continue;
                }
                let count = polygon.len() as f64;
                let point = (
                    polygon.iter().map(|p| p.0).sum::<f64>() / count,
                    polygon.iter().map(|p| p.1).sum::<f64>() / count,
                );
                if point.0 < 0.
                    || point.1 < 0.
                    || point.0 >= self.width as f64
                    || point.1 >= self.height as f64
                {
                    continue;
                }
                let Some(local) = transform.inverse().and_then(|inverse| inverse.point(point))
                else {
                    continue;
                };
                if self.frame_element_call(element,"function(point){return __codevalancheSelectors.expectHitTarget(point,this)==='done'}",vec![json!({"x":local.0,"y":local.1})],cancel)?!=true {continue}
                let mut hit = true;
                for owner in &owners {
                    let Some(parent) = self.frame_transform(
                        &graph,
                        &owner.endpoint.frame_id,
                        &group,
                        &mut cache,
                        &mut HashSet::new(),
                        cancel,
                    )?
                    else {
                        return Ok(None);
                    };
                    let Some(local) = parent.inverse().and_then(|inverse| inverse.point(point))
                    else {
                        return Ok(None);
                    };
                    if self.frame_element_call(owner,"function(point){return __codevalancheSelectors.expectHitTarget(point,this)==='done'}",vec![json!({"x":local.0,"y":local.1})],cancel)?!=true {hit=false;break}
                }
                if hit {
                    return Ok(Some(point));
                }
            }
            Ok(None)
        })();
        // Also release transient handles from recursive transform calculation.
        let mut sessions = graph
            .nodes
            .values()
            .map(|node| node.session.clone())
            .collect::<HashSet<_>>();
        sessions.insert(element.endpoint.session_id.clone());
        for session in sessions {
            let _ = self.cdp.send(
                "Runtime.releaseObjectGroup",
                json!({"objectGroup":group}),
                Some(&session),
            );
        }
        operation
    }
}

#[cfg(test)]
#[path = "../../../../../tests/adapters/fn5-browser-frames/geometry.rs"]
mod tests;

#[cfg(test)]
#[path = "../../../../../tests/adapters/fn5-browser-frames/browser.rs"]
mod browser_tests;

#[cfg(test)]
#[path = "../../../../../tests/adapters/fn5-browser-frames/diagnostics.rs"]
mod diagnostics_tests;
