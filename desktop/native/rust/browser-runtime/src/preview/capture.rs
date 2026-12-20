use super::*;

impl BrowserAuthority {
    #[allow(clippy::too_many_arguments)]
    pub(super) fn capture_preview(
        &self,
        request: &BrowserRequest,
        input: &Value,
        scope: &OperationScope,
        launch: &PreviewLaunch,
        context: &codevalanche_browser_bootstrap::Context,
        artifact: &Value,
        session: &mut Session,
        human: u64,
        retirement: u64,
        cancel: &BrowserCancellation,
        history: Option<Value>,
        slot: &Arc<SessionSlot>,
        owned: Option<&OwnedPreviewProof>,
        inline_png: &mut Option<Vec<u8>>,
    ) -> Result<Vec<u8>, Error> {
        self.lease_active(scope, launch, human, retirement, cancel, owned)?;
        assert_origin(session)?;
        let document = session.browser.document_generation();
        match session.browser.wait_for_load_state(
            "domcontentloaded",
            Duration::from_secs(5),
            &cancel.cdp,
        ) {
            Ok(()) => {}
            Err(error)
                if matches!(
                    error.code.as_str(),
                    "browser_timeout" | "BrowserNavigationTimeout" | "BrowserActionTimeout"
                ) => {}
            Err(error) => return Err(error),
        }
        self.assert_current_session(slot)?;
        let parsed = evidence::parse_observation(&session.browser.observation_raw(&cancel.cdp)?)?;
        let mut observation = parsed.value.clone();
        let (console_errors, network_failures) = session.browser.diagnostics_raw();
        let console_errors = console_errors
            .iter()
            .map(codevalanche_browser_cdp::redact_command_output_raw)
            .collect::<Vec<_>>();
        let network_failures = network_failures
            .iter()
            .map(codevalanche_browser_cdp::redact_command_output_raw)
            .collect::<Vec<_>>();
        #[cfg(test)]
        semantic_conservation::checkpoint(
            semantic_conservation::Stage::RawCaptured,
            &mut session.browser,
            semantic_conservation::Capture {
                document,
                title: &parsed.title,
                visible: &parsed.visible_text,
                png: None,
                artifact: None,
            },
        )?;
        let metadata = codevalanche_browser_bootstrap::metadata_root(context, artifact)
            .map_err(|_| Error::new("browser_artifact_unavailable"))?;
        let filesystem = ContainedFs::open(
            FsGrant::new(&metadata, GrantMode::ReadWrite)
                .map_err(|_| Error::new("browser_artifact_unavailable"))?,
        );
        let now = chrono::Utc::now();
        let captured_at = now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        session.sequence += 1;
        let run_key = session.run_key.as_deref();
        let binding = json!({"launchId":session.launch_id,"runKey":run_key,"evidenceSequence":session.sequence,"capturedAt":captured_at,"allowedOrigin":session.origin,"url":observation["url"]});
        let screenshot = input["action"] == "screenshot" || input["includeScreenshot"] == true;
        let mut screenshot_path = Value::Null;
        let mut screenshot_sha = Value::Null;
        let png = if screenshot {
            Some(session.browser.screenshot(
                if input["action"] == "screenshot" {
                    input["fullPage"] != false
                } else {
                    true
                },
                &cancel.cdp,
            )?)
        } else {
            None
        };
        #[cfg(test)]
        semantic_conservation::checkpoint(
            semantic_conservation::Stage::PngCaptured,
            &mut session.browser,
            semantic_conservation::Capture {
                document,
                title: &parsed.title,
                visible: &parsed.visible_text,
                png: png.as_deref(),
                artifact: None,
            },
        )?;
        session
            .browser
            .pump_events(Duration::from_millis(5), &cancel.cdp)?;
        self.lease_active(scope, launch, human, retirement, cancel, owned)?;
        if document != session.browser.document_generation()
            || session.browser.navigation_in_flight()
        {
            return Err(Error::new("BrowserNavigationChanged"));
        }
        codevalanche_browser_bootstrap::read_workspace(context, &scope.workspace)
            .map_err(|_| Error::new("browser_artifact_unavailable"))?;
        codevalanche_browser_bootstrap::read_workspace(context, &scope.artifact)
            .map_err(|_| Error::new("browser_artifact_unavailable"))?;
        if let Some(png) = png.as_deref() {
            let name = evidence::screenshot_name(
                input["runKey"].as_str(),
                Some(&session.launch_id),
                now.timestamp_millis(),
                &uuid::Uuid::new_v4().to_string()[..8],
            );
            filesystem
                .create_dir_all("browser-screenshots")
                .map_err(|_| Error::new("browser_artifact_unavailable"))?;
            filesystem
                .stage_write(&format!("browser-screenshots/{name}"), png)
                .and_then(|staged| staged.commit())
                .map_err(|_| Error::new("browser_artifact_unavailable"))?;
            screenshot_path = json!(metadata.join("browser-screenshots").join(name));
            screenshot_sha = json!(format!("{:x}", Sha256::digest(png)));
        }
        let bounded = evidence::bound_content_raw_title(
            &binding,
            &parsed.title,
            &console_errors,
            &network_failures,
            screenshot_sha.as_str(),
            evidence::RECEIPT_RESERVE_BYTES,
        );
        let action = input["action"].as_str().unwrap_or("observe");
        let content_sha = if action == "screenshot" {
            screenshot_sha.clone()
        } else {
            json!(evidence::content_sha256(&bounded))
        };
        let receipt = crate::screenshot::receipt(
            &json!({"previousReceiptSha256":session.previous,"tenantId":request.subject.tenant_id,"workspaceId":scope.artifact,"runKey":run_key,"launchId":session.launch_id,"sessionGeneration":session.generation,"navigationGeneration":session.navigation,"evidenceSequence":session.sequence,"kind":if action=="screenshot"{"screenshot"}else if matches!(action,"observe"|"navigate"|"history"){"observation"}else{"interaction"},"url":comparable_url(observation["url"].as_str().unwrap_or("")),"allowedOrigin":session.origin,"viewport":{"width":session.width,"height":session.height},"capturedAt":captured_at,"contentSha256":content_sha}),
        );
        let mut binding = binding;
        binding["receipt"] = receipt.clone();
        let evidence_path = if action != "screenshot" {
            Some(evidence::persist(
                &metadata,
                run_key,
                &session.launch_id,
                now.timestamp_millis(),
                session.sequence,
                &bounded,
                &receipt,
            )?)
        } else {
            None
        };
        #[cfg(test)]
        semantic_conservation::checkpoint(
            semantic_conservation::Stage::ArtifactWritten,
            &mut session.browser,
            semantic_conservation::Capture {
                document,
                title: &parsed.title,
                visible: &parsed.visible_text,
                png: None,
                artifact: evidence_path.as_deref(),
            },
        )?;
        session
            .browser
            .pump_events(Duration::from_millis(5), &cancel.cdp)?;
        self.lease_active(scope, launch, human, retirement, cancel, owned)?;
        if document != session.browser.document_generation()
            || session.browser.navigation_in_flight()
        {
            return Err(Error::new("BrowserNavigationChanged"));
        }
        codevalanche_browser_bootstrap::read_workspace(context, &scope.workspace)
            .map_err(|_| Error::new("browser_artifact_unavailable"))?;
        let current_artifact =
            codevalanche_browser_bootstrap::read_workspace(context, &scope.artifact)
                .map_err(|_| Error::new("browser_artifact_unavailable"))?;
        if codevalanche_browser_bootstrap::metadata_root(context, &current_artifact)
            .map_err(|_| Error::new("browser_artifact_unavailable"))?
            != metadata
        {
            return Err(Error::new("browser_artifact_unavailable"));
        }
        self.assert_current_session(slot)?;
        session.previous = receipt["receiptSha256"].clone();
        if action == "screenshot" {
            if owned.is_some() {
                *inline_png = png;
            }
            return Ok(serde_json::to_vec(
                &json!({"screenshotPath":screenshot_path,"evidence":binding}),
            )?);
        }
        let visible = evidence::truncate_text(
            &parsed.visible_text,
            if action == "observe" {
                input["maxTextLength"].as_u64().unwrap_or(2400) as usize
            } else if matches!(action, "navigate" | "history") {
                2000
            } else {
                1600
            },
        );
        observation["consoleErrors"] = json!([]);
        observation["networkFailures"] = json!([]);
        observation["screenshotPath"] = screenshot_path;
        observation["evidence"] = binding;
        if let Some(path) = evidence_path {
            observation["evidencePath"] = json!(path);
        }
        let snapshot = json!({"snapshotId":uuid::Uuid::new_v4().to_string(),"sessionKey":scope.wire_key(),"sessionGeneration":session.generation,"documentGeneration":document,"humanControlEpoch":human,"capturedAt":captured_at});
        session.references.clear();
        if let Some(elements) = observation["interactiveElements"].as_array_mut() {
            for (index, element) in elements.iter_mut().enumerate() {
                if let Some(selector) = parsed.selector_json(index) {
                    let reference = format!("e{}", index + 1);
                    session.references.insert(reference.clone(), selector);
                    element["ref"] = json!(reference);
                }
            }
        }
        session.snapshot = Some(snapshot.clone());
        observation["snapshot"] = snapshot;
        let dialogs = serde_json::value::RawValue::from_string(serde_json::to_string(
            session.browser.dialogs_raw(),
        )?)?;
        let decisions = serde_json::value::RawValue::from_string(serde_json::to_string(
            session.browser.policy_decisions_raw(),
        )?)?;
        let disclosure = codevalanche_browser_cdp::side_effect_disclosure_json(
            session.browser.policy_decisions_raw(),
            session.browser.dialogs_raw(),
        );
        let mut raw_fields = vec![];
        if !session.browser.dialogs_raw().is_empty() {
            observation["dialogs"] = Value::Null;
            raw_fields.push(("dialogs", dialogs.as_ref()));
        }
        if !session.browser.policy_decisions_raw().is_empty() {
            observation["policyDecisions"] = Value::Null;
            raw_fields.push(("policyDecisions", decisions.as_ref()));
        }
        if disclosure.get() != "null" {
            observation["sideEffects"] = Value::Null;
            raw_fields.push(("sideEffects", disclosure.as_ref()));
        }
        if let Some(history) = history {
            observation["history"] = history;
        }
        session.updated = Instant::now();
        evidence::serialize_parsed_observation_raw_fields(
            &parsed,
            &observation,
            &console_errors,
            &network_failures,
            Some(&visible),
            &raw_fields,
        )
    }
    pub(super) fn assert_current_session(&self, slot: &Arc<SessionSlot>) -> Result<(), Error> {
        if self
            .sessions
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(&slot.registry_key)
            .is_some_and(|current| Arc::ptr_eq(current, slot))
        {
            Ok(())
        } else {
            Err(Error::new("BrowserStaleReference"))
        }
    }
}
