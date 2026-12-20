//! CDP transport calls and event dispatch for the owned browser connection.
use super::*;

impl Connection {
    pub(super) fn finish_dialog_budget(&mut self) -> Result<()> {
        if self.dialog_opened > 20 && !self.dialog_limit_raised {
            self.dialog_limit_raised = true;
            return Err(Error::new("BrowserDialogLimitExceeded"));
        }
        Ok(())
    }

    fn finish_reply_dialog_budget(&mut self, method: &str, result: &Value) -> Result<()> {
        // Navigation acknowledgements precede the document's scripts. Their
        // budget gate belongs after the requested lifecycle event instead.
        if !matches!(
            method,
            "Page.navigate"
                | "Page.reload"
                | "Page.navigateToHistoryEntry"
                | "Runtime.terminateExecution"
        ) && result.get("exceptionDetails").is_none()
        {
            self.finish_dialog_budget()?;
        }
        Ok(())
    }

    pub(super) fn send(
        &mut self,
        method: &str,
        params: Value,
        session: Option<&str>,
    ) -> Result<u64> {
        self.next = self
            .next
            .checked_add(1)
            .ok_or_else(|| Error::new("browser_sequence_exhausted"))?;
        let mut message = json!({"id":self.next,"method":method,"params":params});
        if let Some(session) = session {
            message["sessionId"] = json!(session);
        }
        self.socket.send(&serde_json::to_vec(&message)?)?;
        Ok(self.next)
    }
    pub(super) fn send_raw(
        &mut self,
        method: &str,
        params: &serde_json::value::RawValue,
        session: Option<&str>,
    ) -> Result<u64> {
        self.next = self
            .next
            .checked_add(1)
            .ok_or_else(|| Error::new("browser_sequence_exhausted"))?;
        let suffix = session
            .map(|s| format!(",\"sessionId\":{}", json!(s)))
            .unwrap_or_default();
        let message = format!(
            "{{\"id\":{},\"method\":{},\"params\":{}{suffix}}}",
            self.next,
            json!(method),
            params.get()
        );
        self.socket.send(message.as_bytes())?;
        Ok(self.next)
    }
    pub(super) fn call_raw(
        &mut self,
        method: &str,
        params: &serde_json::value::RawValue,
        session: Option<&str>,
        cancel: &Cancellation,
        timeout: Duration,
    ) -> Result<Value> {
        cancel.check()?;
        let id = self.send_raw(method, params, session)?;
        let deadline = Instant::now() + timeout;
        loop {
            let message = self.next_message(deadline, cancel)?;
            if message["id"] == id {
                if let Some(error) = message.get("error") {
                    return Err(Error::new(format!(
                        "browser_cdp_error: {}",
                        error["message"].as_str().unwrap_or("command failed")
                    )));
                }
                self.finish_reply_dialog_budget(method, &message["result"])?;
                return Ok(message["result"].clone());
            }
        }
    }
    pub(super) fn call(
        &mut self,
        method: &str,
        params: Value,
        session: Option<&str>,
        cancel: &Cancellation,
        timeout: Duration,
    ) -> Result<Value> {
        cancel.check()?;
        let id = self.send(method, params, session)?;
        let deadline = Instant::now() + timeout;
        loop {
            let message = self.next_message(deadline, cancel)?;
            if message["id"] == id {
                if let Some(error) = message.get("error") {
                    return Err(Error::new(format!(
                        "browser_cdp_error: {}",
                        error["message"].as_str().unwrap_or("command failed")
                    )));
                }
                self.finish_reply_dialog_budget(method, &message["result"])?;
                return Ok(message["result"].clone());
            }
        }
    }
    pub(super) fn record_policy(&mut self, decision: Box<serde_json::value::RawValue>) {
        if self.policy_decisions.len() < 32 {
            self.policy_decisions
                .push(policy::scalar_policy_json(&decision));
            self.raw_policy_decisions.push(decision);
        }
    }
    pub(super) fn next_message(
        &mut self,
        deadline: Instant,
        cancel: &Cancellation,
    ) -> Result<Value> {
        let decoded = protocol::decode(&self.socket.read(deadline, cancel)?)?;
        let raw_dialog = decoded.dialog;
        let raw_log = decoded.log;
        let message = decoded.value;
        if let Some(id) = message["id"].as_u64() {
            if let Some((session, stage)) = self.setup_requests.remove(&id) {
                if message.get("error").is_some() {
                    if let Some(child) = self.children.get(&session) {
                        let target = child.target.clone();
                        self.send("Target.closeTarget", json!({"targetId":target}), None)?;
                    }
                } else if stage < 5 {
                    let iframe = self.frame_sessions.values().any(|s| s == &session);
                    let (method, params, next_stage) = match stage {
                        0 => (
                            "Emulation.setEmulatedMedia",
                            default_media(),
                            if iframe { 3 } else { 1 },
                        ),
                        1 => (
                            "Emulation.setDeviceMetricsOverride",
                            json!({"width":self.context_viewport.0,"height":self.context_viewport.1,"screenWidth":self.context_viewport.0,"screenHeight":self.context_viewport.1,"deviceScaleFactor":1,"mobile":false}),
                            2,
                        ),
                        2 => (
                            "Emulation.setFocusEmulationEnabled",
                            json!({"enabled":true}),
                            3,
                        ),
                        3 => ("Page.setFontFamilies", default_fonts(), 4),
                        _ => ("Runtime.runIfWaitingForDebugger", json!({}), 5),
                    };
                    let next = self.send(method, params, Some(&session))?;
                    self.setup_requests.insert(next, (session, next_stage));
                } else if let Some(child) = self.children.get(&session) {
                    if child.decided && !child.approved {
                        let target = child.target.clone();
                        self.send("Target.closeTarget", json!({"targetId":target}), None)?;
                    }
                }
            }
        }
        if let Some(method) = message["method"].as_str() {
            let p = &message["params"];
            let session = message["sessionId"].as_str();
            let main = session == Some(self.main_session.as_str());
            let main_page = session.is_some_and(|session| {
                session_belongs_to_page(
                    &self.main_session,
                    session,
                    &self.frame_sessions,
                    &self.frame_session_parents,
                )
            });
            match method {
                "Page.frameStartedNavigating" if main => {
                    if p["frameId"].as_str() == Some(&self.main_frame) {
                        self.navigation_in_flight = true;
                    }
                }
                "Page.frameNavigated" if main => {
                    if p["frame"].get("parentId").is_none() {
                        self.main_frame = p["frame"]["id"].as_str().unwrap_or("").to_owned();
                        self.current_url = p["frame"]["url"]
                            .as_str()
                            .unwrap_or("about:blank")
                            .to_owned();
                        self.main_loader = p["frame"]["loaderId"].as_str().unwrap_or("").to_owned();
                        self.dom_loaded = self.current_url == "about:blank";
                        self.load_loaded = self.dom_loaded;
                        self.document_generation = self.document_generation.saturating_add(1);
                        self.navigation_in_flight = false;
                    }
                }
                "Page.frameStoppedLoading" if main => {
                    if p["frameId"].as_str() == Some(&self.main_frame) {
                        self.navigation_in_flight = false;
                    }
                }
                "Page.domContentEventFired" if main => {
                    self.dom_loaded = true;
                }
                "Page.loadEventFired" if main => {
                    self.dom_loaded = true;
                    self.load_loaded = true;
                }
                "Page.lifecycleEvent" if main => {
                    if p["frameId"].as_str() == Some(&self.main_frame)
                        && p["loaderId"].as_str() == Some(&self.main_loader)
                    {
                        if p["name"] == "DOMContentLoaded" {
                            self.dom_loaded = true;
                        }
                        if p["name"] == "load" {
                            self.dom_loaded = true;
                            self.load_loaded = true;
                        }
                    }
                }
                "Network.responseReceived" if main => {
                    if p["type"] == "Document" && p["frameId"].as_str() == Some(&self.main_frame) {
                        self.response_loader = p["loaderId"].as_str().map(str::to_owned);
                    }
                }
                "Page.navigatedWithinDocument" if main => {
                    if p["frameId"].as_str() == Some(&self.main_frame) {
                        self.current_url =
                            p["url"].as_str().unwrap_or(&self.current_url).to_owned();
                    }
                    if p["frameId"].as_str() == Some(&self.main_frame) {
                        self.document_generation = self.document_generation.saturating_add(1);
                        self.navigation_in_flight = false;
                    }
                }
                "Input.dragIntercepted" => {
                    self.drag_data = Some(p["data"].clone());
                }
                "Page.windowOpen" => {
                    self.pending_popups
                        .push_back(json!(bounded_redacted_url(&p["url"])));
                    if self.pending_popups.len() > 64 {
                        self.pending_popups.pop_front();
                    }
                }
                "Target.attachedToTarget" => {
                    let info = &p["targetInfo"];
                    let child_session = p["sessionId"].as_str().unwrap_or("").to_owned();
                    let target = info["targetId"].as_str().unwrap_or("").to_owned();
                    if target == self.main_target {
                        if self.main_session.is_empty() {
                            self.main_session = child_session.clone();
                        }
                        self.send(
                            "Runtime.runIfWaitingForDebugger",
                            json!({}),
                            Some(&child_session),
                        )?;
                        if child_session != self.main_session {
                            self.send(
                                "Target.detachFromTarget",
                                json!({"sessionId":child_session}),
                                None,
                            )?;
                        }
                    } else if info["type"] == "iframe" {
                        if let Some(parent_session) = session {
                            self.frame_session_parents
                                .insert(target.clone(), parent_session.to_owned());
                        }
                        self.frame_sessions.insert(target, child_session.clone());
                        for domain in [
                            "Page.enable",
                            "Runtime.enable",
                            "Network.enable",
                            "Log.enable",
                        ] {
                            self.send(domain, json!({}), Some(&child_session))?;
                        }
                        self.send(
                            "Network.setCacheDisabled",
                            json!({"cacheDisabled":true}),
                            Some(&child_session),
                        )?;
                        self.send(
                            "Target.setAutoAttach",
                            json!({"autoAttach":true,"waitForDebuggerOnStart":true,"flatten":true,"filter":[{"type":"iframe","exclude":false},{"exclude":true}]}),
                            Some(&child_session),
                        )?;
                        let id = self.send(
                            "Fetch.enable",
                            json!({"patterns":[{"urlPattern":"*","requestStage":"Request"}]}),
                            Some(&child_session),
                        )?;
                        self.setup_requests.insert(id, (child_session, 0));
                    } else if info["type"] == "page" {
                        let url = self
                            .pending_popups
                            .pop_front()
                            .unwrap_or_else(|| info["url"].clone());
                        let known = url
                            .as_str()
                            .is_some_and(|s| !s.is_empty() && s != "about:blank");
                        let decision = if known
                            || !policy::policy_mode_allows_same_origin(&self.popup_policy)
                        {
                            Some(popup_decision_json(
                                &self.popup_policy,
                                &url,
                                self.allowed_origin.as_deref().unwrap_or(""),
                                &now_iso(),
                            ))
                        } else {
                            None
                        };
                        let allowed = decision
                            .as_ref()
                            .is_some_and(|d| policy::raw_policy_allowed(d));
                        let decided = decision.is_some();
                        if let Some(d) = decision {
                            self.record_policy(d)
                        }
                        self.children.insert(
                            child_session.clone(),
                            ChildTarget {
                                target: target.clone(),
                                approved: allowed,
                                decided,
                            },
                        );
                        {
                            self.send("Page.enable", json!({}), Some(&child_session))?;
                            self.send("Network.enable", json!({}), Some(&child_session))?;
                            self.send("Target.setAutoAttach",json!({"autoAttach":true,"waitForDebuggerOnStart":true,"flatten":true,"filter":[{"type":"iframe","exclude":false},{"exclude":true}]}),Some(&child_session))?;
                            self.send(
                                "Network.setCacheDisabled",
                                json!({"cacheDisabled":true}),
                                Some(&child_session),
                            )?;
                            let id = self.send(
                                "Fetch.enable",
                                json!({"patterns":[{"urlPattern":"*","requestStage":"Request"}]}),
                                Some(&child_session),
                            )?;
                            self.setup_requests.insert(id, (child_session, 0));
                        }
                    } else {
                        self.send(
                            "Runtime.runIfWaitingForDebugger",
                            json!({}),
                            Some(&child_session),
                        )?;
                    }
                }
                "Target.detachedFromTarget" => {
                    if let Some(id) = p["sessionId"].as_str() {
                        self.children.remove(id);
                        self.frame_sessions.retain(|_, session| session != id);
                        let registry = &self.frame_sessions;
                        self.frame_session_parents
                            .retain(|frame, _| registry.contains_key(frame));
                    }
                }
                "Fetch.requestPaused" => {
                    let url = p["request"]["url"].as_str().unwrap_or("");
                    let mut allowed = request_allowed(self.allowed_origin.as_deref(), url);
                    if let Some(child) = session.and_then(|s| self.children.get(s)) {
                        let target = child.target.clone();
                        let need_verdict =
                            !child.decided || (p["resourceType"] == "Document" && !allowed);
                        let mut approved = child.approved;
                        if need_verdict {
                            let decision = popup_decision_json(
                                &self.popup_policy,
                                &json!(url),
                                self.allowed_origin.as_deref().unwrap_or(""),
                                &now_iso(),
                            );
                            approved = policy::raw_policy_allowed(&decision);
                            self.record_policy(decision);
                            if let Some(c) = session.and_then(|s| self.children.get_mut(s)) {
                                c.approved = approved;
                                c.decided = true;
                            }
                        }
                        allowed &= approved;
                        let _ = target;
                    }
                    self.send(
                        if allowed {
                            "Fetch.continueRequest"
                        } else {
                            "Fetch.failRequest"
                        },
                        if allowed {
                            json!({"requestId":p["requestId"]})
                        } else {
                            json!({"requestId":p["requestId"],"errorReason":"BlockedByClient"})
                        },
                        session,
                    )?;
                }
                "Page.javascriptDialogOpening" if !self.dialog_budget_active => {
                    // Source attaches its per-command listener only after the
                    // first navigation. Until then Playwright dismisses dialogs
                    // automatically, without a command ledger or budget.
                    self.send(
                        "Page.handleJavaScriptDialog",
                        json!({"accept":false}),
                        session,
                    )?;
                }
                "Page.javascriptDialogOpening" => {
                    self.dialog_opened += 1;
                    let kind = match p["type"].as_str() {
                        Some("confirm") => "confirm",
                        Some("prompt") => "prompt",
                        Some("beforeunload") => "beforeunload",
                        _ => "alert",
                    };
                    let accepted = self.dialog_opened <= 20 && kind == "alert";
                    if self.dialogs.len() < 20 {
                        let message =
                            bounded_redacted_text_raw(&raw_dialog.clone().unwrap_or_default(), 512);
                        let action = if accepted { "accepted" } else { "dismissed" };
                        let opened_at = now_iso();
                        // Scalar compatibility adapter is never used for the
                        // raw wire/artifact form or its derived disclosure.
                        let scalar = message
                            .to_unicode()
                            .unwrap_or_else(|| String::from_utf16_lossy(message.as_units()));
                        self.dialogs.push(json!({"kind":kind,"message":scalar,"action":action,"openedAt":opened_at}));
                        let raw = format!(
                            "{{\"kind\":{},\"message\":{},\"action\":{},\"openedAt\":{}}}",
                            json!(kind),
                            message.json_text(),
                            json!(action),
                            json!(opened_at)
                        );
                        self.raw_dialogs
                            .push(serde_json::value::RawValue::from_string(raw)?);
                    }
                    self.send(
                        "Page.handleJavaScriptDialog",
                        json!({"accept":accepted}),
                        session,
                    )?;
                    // Keep settling the action, including dialogs past the
                    // recorded limit. Source raises only after it completes;
                    // a caller timeout retains precedence if it never ends.
                }
                "Runtime.consoleAPICalled" if main_page && p["type"] == "error" => {
                    let text = p["args"]
                        .as_array()
                        .map(|a| a.iter().map(console_preview).collect::<Vec<_>>().join(" "))
                        .unwrap_or_default();
                    policy::push_diagnostic_raw(
                        &mut self.console_errors,
                        bounded_redacted_text_raw(&policy::decode_utf16(&text), 1024),
                    );
                }
                "Log.entryAdded" if main_page && p["entry"]["level"] == "error" => {
                    policy::push_diagnostic_raw(
                        &mut self.console_errors,
                        bounded_redacted_text_raw(&raw_log.unwrap_or_default(), 1024),
                    );
                }
                "Network.requestWillBeSent" if main_page => {
                    if let Some(id) = p["requestId"].as_str() {
                        self.network.insert(id.into(), Instant::now());
                        self.last_network = Instant::now();
                        self.request_diagnostics.insert(
                            id.into(),
                            (
                                p["request"]["method"].as_str().unwrap_or("GET").into(),
                                bounded_redacted_url(&p["request"]["url"]),
                            ),
                        );
                    }
                }
                "Network.loadingFinished" | "Network.loadingFailed" if main_page => {
                    if let Some(id) = p["requestId"].as_str() {
                        self.network.remove(id);
                        self.last_network = Instant::now();
                        if let Some((verb, url)) = self.request_diagnostics.remove(id) {
                            if method == "Network.loadingFailed" {
                                policy::push_diagnostic(
                                    &mut self.network_failures,
                                    bounded_request_failure(
                                        &json!({"method":verb,"url":url,"errorText":p["errorText"]}),
                                    ),
                                );
                            }
                        }
                    }
                }
                "Browser.downloadWillBegin" => {
                    let decision = download_decision_json(
                        self.download_authorization.as_deref(),
                        &p["url"],
                        p.get("suggestedFilename"),
                        &now_iso(),
                    );
                    let allowed = policy::raw_policy_allowed(&decision);
                    self.record_policy(decision);
                    let grantor =
                        policy::download_grantor_json(self.download_authorization.as_deref());
                    self.download_ledger.begin_raw(
                        p,
                        allowed,
                        policy::scalar_policy_json(&grantor),
                        grantor,
                    );
                    if !allowed {
                        self.send(
                            "Browser.cancelDownload",
                            json!({"guid":p["guid"],"browserContextId":self.browser_context_id}),
                            None,
                        )?;
                    }
                }
                "Browser.downloadProgress" => {
                    self.download = Some(p.clone());
                    self.download_ledger.progress(p);
                }
                _ => {}
            }
            // Only lifecycle state is queued. Diagnostics retain redacted strings,
            // never raw console text or request URLs from the protocol stream.
            if method == "Page.lifecycleEvent" && main {
                if self.events.len() == 256 {
                    self.events.pop_front();
                }
                self.events.push_back(message.clone());
            }
        }
        Ok(message)
    }
    pub(super) fn pump(&mut self, duration: Duration, cancel: &Cancellation) -> Result<()> {
        let deadline = Instant::now() + duration;
        while Instant::now() < deadline {
            match self.next_message(deadline, cancel) {
                Ok(_) => {}
                Err(e) if e.code == "browser_timeout" => break,
                Err(e) => return Err(e),
            }
        }
        Ok(())
    }
}
