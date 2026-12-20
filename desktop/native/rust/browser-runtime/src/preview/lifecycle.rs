use super::*;

impl BrowserAuthority {
    pub fn cancel_preview_launch(&self, tenant: &str, workspace: &str, launch: &str) {
        let key = crate::launch_key(tenant, workspace);
        let mut launches = self.launches.lock().unwrap_or_else(|p| p.into_inner());
        if launches
            .get(&key)
            .is_none_or(|entry| entry.launch_id == launch)
        {
            launches.insert(
                key,
                PreviewLaunch {
                    tenant_id: tenant.into(),
                    workspace_id: workspace.into(),
                    launch_id: launch.into(),
                    url: String::new(),
                    status: "stopped".into(),
                },
            );
        }
        drop(launches);
        self.cancel_operations(|op| {
            op.scope.tenant == tenant && op.scope.workspace == workspace && op.launch_id == launch
        });
    }
    pub fn close_preview_launch(
        &self,
        tenant: &str,
        workspace: &str,
        launch: &str,
    ) -> Result<(), Error> {
        self.cancel_preview_launch(tenant, workspace, launch);
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            let active = self
                .active
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .values()
                .any(|op| {
                    op.scope.tenant == tenant
                        && op.scope.workspace == workspace
                        && op.launch_id == launch
                });
            if !active {
                break;
            }
            if Instant::now() >= deadline {
                return Err(Error::new("browser_close_unconfirmed"));
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        self.close_preview_slots(|slot| {
            slot.scope.tenant == tenant
                && slot.scope.workspace == workspace
                && slot.launch_id == launch
        })
    }
    pub(crate) fn close_preview_slots(
        &self,
        select: impl Fn(&SessionSlot) -> bool,
    ) -> Result<(), Error> {
        let slots = self
            .sessions
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .values()
            .filter(|slot| select(slot))
            .cloned()
            .collect::<Vec<_>>();
        let deadline = Instant::now() + Duration::from_secs(3);
        for slot in slots {
            loop {
                let locked = match slot.try_lock() {
                    Ok(session) => Some(session),
                    Err(std::sync::TryLockError::Poisoned(e)) => Some(e.into_inner()),
                    Err(std::sync::TryLockError::WouldBlock) => None,
                };
                if let Some(mut session) = locked {
                    session.browser.try_close()?;
                    break;
                }
                if Instant::now() >= deadline {
                    return Err(Error::new("browser_close_unconfirmed"));
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            let mut sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
            if sessions
                .get(&slot.registry_key)
                .is_some_and(|current| Arc::ptr_eq(current, &slot))
            {
                sessions.remove(&slot.registry_key);
            }
        }
        Ok(())
    }
    pub(crate) fn pump_idle_sessions(&self) {
        let slots = self
            .sessions
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .iter()
            .map(|(key, slot)| (key.clone(), slot.clone()))
            .collect::<Vec<_>>();
        for (key, slot) in slots {
            if self
                .active
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .values()
                .any(|operation| {
                    operation.browser_work
                        && operation.scope.same_session(&slot.scope)
                        && operation.producer == slot.producer
                })
            {
                continue;
            }
            let mut retire = false;
            if let Ok(mut session) = slot.try_lock() {
                let expired = session.updated.elapsed() >= Duration::from_secs(600)
                    && Arc::strong_count(&slot) <= 2;
                if expired
                    || session
                        .browser
                        .pump_events(Duration::from_millis(5), &Default::default())
                        .is_err()
                {
                    retire = session.browser.try_close().is_ok();
                } else {
                    self.flush_downloads(&mut session);
                }
            }
            if retire {
                let removed = {
                    let mut slots = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
                    if slots
                        .get(&key)
                        .is_some_and(|current| Arc::ptr_eq(current, &slot))
                    {
                        slots.remove(&key)
                    } else {
                        None
                    }
                };
                drop(removed);
            }
        }
    }
    pub(super) fn control_preview(
        &self,
        input: &Value,
        scope: &OperationScope,
        action: &str,
    ) -> BrowserAnswer {
        let lifecycle = self.producers.lock().unwrap_or_else(|p| p.into_inner());
        let all = input["allRuns"] == true;
        let human = action == "human_control";
        let selected = |candidate: &OperationScope| {
            candidate.tenant == scope.tenant
                && candidate.user == scope.user
                && if human {
                    candidate.artifact == scope.artifact
                } else {
                    candidate.workspace == scope.workspace
                        && (all
                            || candidate.artifact == scope.artifact && candidate.run == scope.run)
                }
        };
        let selected_slot = |slot: &SessionSlot| {
            slot.scope.tenant == scope.tenant
                && slot.scope.user == scope.user
                && if human {
                    slot.artifacts_seen
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .contains(&scope.artifact)
                } else {
                    slot.scope.workspace == scope.workspace
                        && (all
                            || slot.scope.run == scope.run
                                && slot
                                    .artifacts_seen
                                    .lock()
                                    .unwrap_or_else(|p| p.into_inner())
                                    .contains(&scope.artifact))
                }
        };
        let selected_question = |question: &crate::policy::PendingOpen| {
            question.matches(
                &scope.tenant,
                Some(&scope.user),
                if human { None } else { Some(&scope.workspace) },
                if all && !human {
                    None
                } else {
                    Some(&scope.artifact)
                },
                if human || all { None } else { Some(&scope.run) },
            )
        };
        let pending = self
            .open_requests
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .values()
            .filter(|question| {
                selected_question(question)
                    && input["requestId"]
                        .as_str()
                        .is_none_or(|id| question.id() == id)
            })
            .cloned()
            .collect::<Vec<_>>();
        if human {
            let mut epochs = self.human_epochs.lock().unwrap_or_else(|p| p.into_inner());
            *epochs.entry(scope.human_key()).or_default() += 1;
        }
        self.cancel_operations(|operation| selected(&operation.scope));
        let run_tokens = {
            let runs = self
                .run_cancellations
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            runs.iter()
                .filter_map(|(key, token)| {
                    let candidate = crate::policy::parse_run_token_key(key)?;
                    let selected = lifecycle
                        .run_scopes
                        .get(&token.identity)
                        .map(|scopes| scopes.iter().any(&selected))
                        .unwrap_or(
                            candidate.tenant == scope.tenant
                                && candidate.user == scope.user
                                && candidate.workspace == scope.artifact
                                && (human || all || candidate.run == scope.run),
                        );
                    selected.then(|| token.clone())
                })
                .collect::<Vec<_>>()
        };
        for token in run_tokens {
            token.cancel();
        }
        self.open_requests
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .retain(|_, question| {
                let matched = selected_question(question);
                if matched {
                    question.cancel();
                }
                !matched
            });
        drop(lifecycle);
        if !human {
            if let Err(error) = self.close_preview_slots(selected_slot) {
                return failure(error, "action");
            }
        }
        for question in &pending {
            question.cancel();
        }
        let events = pending
            .iter()
            .flat_map(|question| {
                question
                    .cancelled_event()
                    .map(|refused| [question.waiting_event(), refused])
                    .into_iter()
                    .flatten()
            })
            .collect::<Vec<_>>();
        BrowserAnswer::json(200, json!({"ok":true,"result":{"consentEvents":events}}))
    }
    pub(super) fn lease_active(
        &self,
        scope: &OperationScope,
        launch: &PreviewLaunch,
        human: u64,
        retirement: u64,
        cancel: &BrowserCancellation,
        owned: Option<&OwnedPreviewProof>,
    ) -> Result<(), Error> {
        if self.human_epoch(scope) != human {
            return Err(Error::new("BrowserInterruptedByHuman"));
        }
        if self.retirement_epoch.load(Ordering::Acquire) != retirement {
            return Err(Error::new("BrowserActionCancelled"));
        }
        cancel.cdp.check()?;
        if let Some(proof) = owned {
            return if proof.is_current() {
                Ok(())
            } else {
                Err(Error::new("BrowserNavigationChanged"))
            };
        }
        let actor = crate::BrowserSubject {
            tenant_id: scope.tenant.clone(),
            user_id: scope.user.clone(),
            roles: vec![],
            disabled_actions: vec![],
        };
        if self
            .read_launch(&actor, &scope.workspace)
            .is_none_or(|current| {
                current.launch_id != launch.launch_id
                    || current.status != "running"
                    || current.url != launch.url
            })
        {
            return Err(Error::new("BrowserNavigationChanged"));
        }
        Ok(())
    }
    pub(super) fn session_for(
        &self,
        request: &BrowserRequest,
        configuration: SessionConfiguration<'_>,
    ) -> Result<Arc<SessionSlot>, Error> {
        let SessionConfiguration {
            scope,
            launch,
            origin,
            visible,
            input,
            raw_input,
            cancel,
            owned,
        } = configuration;
        let producer = Self::producer_generation(request)?;
        let key = scope.registry_key(&producer);
        let previous = self
            .sessions
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(&key)
            .cloned();
        if let Some(slot) = previous {
            if slot.launch_id == launch.launch_id
                && slot.origin == origin
                && slot.visible_authority == visible
                && slot.owned_preview == owned
            {
                slot.artifacts_seen
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .insert(scope.artifact.clone());
                return Ok(slot);
            }
            self.close_preview_slots(|candidate| std::ptr::eq(candidate, slot.as_ref()))?;
        }
        let headed = visible.is_some();
        let executable = self
            .executable(!headed)
            .ok_or_else(|| Error::new("browser_executable_unavailable"))?;
        let profile = self.temporary_profile();
        let mut cleanup = ProfileCleanup {
            path: profile.clone(),
            armed: true,
        };
        let settings = self.browser_settings();
        let mode = codevalanche_browser_consent::resolve_site_consent(
            &settings,
            "downloads",
            Some(origin),
        );
        let accepts = mode != "block"
            && codevalanche_browser_cdp::has_download_authorization_json(
                raw_input.get("downloadAuthorization").map(Box::as_ref),
            );
        let download_directory = accepts.then(|| profile.join("downloads"));
        let (width, height) = viewport(input.get("viewport"));
        cancel.cdp.check()?;
        let browser = Browser::launch_with_cancel(
            LaunchOptions {
                executable,
                profile_dir: profile.clone(),
                headless: !headed,
                width,
                height,
                allowed_origin: Some(origin.into()),
                download_dir: download_directory.clone(),
            },
            &cancel.cdp,
        )?;
        let generation = {
            let mut generations = self.generations.lock().unwrap_or_else(|p| p.into_inner());
            let next = generations.entry(scope.session_key()).or_default();
            *next += 1;
            *next
        };
        let slot = Arc::new(SessionSlot {
            scope: scope.clone(),
            launch_id: launch.launch_id.clone(),
            producer,
            owned_preview: owned,
            registry_key: key.clone(),
            origin: origin.into(),
            visible_authority: visible.clone(),
            artifacts_seen: Mutex::new(HashSet::from([scope.artifact.clone()])),
            inner: Mutex::new(Session {
                browser,
                profile_lease: Arc::new(ProfileLease { path: profile }),
                download_directory,
                download_contexts: HashMap::new(),
                queued_downloads: HashSet::new(),
                command_download: None,
                run_key: input["runKey"]
                    .as_str()
                    .filter(|v| !v.is_empty())
                    .map(str::to_owned),
                launch_id: launch.launch_id.clone(),
                origin: origin.into(),
                generation,
                navigation: 1,
                sequence: 0,
                previous: Value::Null,
                snapshot: None,
                references: HashMap::new(),
                updated: Instant::now(),
                width,
                height,
                headed,
                visible_authority: visible,
            }),
        });
        cleanup.armed = false;
        let (winner, fresh) = self.producer_commit(request, cancel, || {
            let mut slots = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(existing) = slots.get(&key) {
                if existing.launch_id != slot.launch_id
                    || existing.origin != slot.origin
                    || existing.visible_authority != slot.visible_authority
                    || existing.owned_preview != slot.owned_preview
                {
                    return Err(Error::new("BrowserNavigationChanged"));
                }
                existing
                    .artifacts_seen
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .insert(scope.artifact.clone());
                return Ok((existing.clone(), false));
            }
            slots.insert(key, slot.clone());
            Ok((slot, true))
        })??;
        // Register first: a failed or interrupted first navigation still owns a
        // browser that must be confirmed closed before this proxy can be reused.
        if fresh && !owned {
            let navigated = winner
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .browser
                .navigate(&launch.url, &cancel.cdp);
            if let Err(error) = navigated {
                // The slot was registered above so a browser can never be orphaned. Now that the
                // first load failed, close it and drop the registration before reporting: nothing
                // else will run for this slot. If the close cannot be confirmed the slot stays
                // registered and the idle pump retires it later.
                let _ = self.close_preview_slots(|candidate| std::ptr::eq(candidate, winner.as_ref()));
                return Err(error);
            }
        }
        Ok(winner)
    }
    pub(super) fn flush_downloads(&self, session: &mut Session) {
        // Lifecycle delivery is independent of the diagnostic retention ring.
        // Only WillBegin may attach a transaction to the current command.
        let rows = session.browser.drain_download_events_json();
        for raw_row in rows {
            let Some(fields) = crate::parse_fields(raw_row.get()) else {
                continue;
            };
            let row = project_fields(
                &fields,
                &[
                    "guid",
                    "url",
                    "suggestedFilename",
                    "allowed",
                    "receivedBytes",
                    "totalBytes",
                    "state",
                    "filePath",
                    "filePresent",
                ],
            );
            let Some(guid) = row["guid"].as_str().filter(|v| !v.is_empty()) else {
                continue;
            };
            if row["allowed"] != true || session.queued_downloads.contains(guid) {
                continue;
            }
            if row["state"] == "inProgress" && !session.download_contexts.contains_key(guid) {
                if let Some(context) = &session.command_download {
                    session
                        .download_contexts
                        .insert(guid.into(), context.clone());
                }
            }
            if row["state"] == "canceled" {
                let context = session.download_contexts.remove(guid);
                session.queued_downloads.insert(guid.into());
                // An attributable transfer may fail after authorization. It
                // still owns its original consent/history context, but has no
                // completed source file eligible for copying.
                if let Some(context) = context.filter(|context| !context.run.consent.is_cancelled())
                {
                    self.queue_download_save_with_lease(
                        &context.input,
                        &row,
                        context.run,
                        Some(context.profile_lease),
                    );
                }
                continue;
            }
            if row["state"] != "completed" {
                continue;
            }
            let Some(context) = session.download_contexts.remove(guid) else {
                continue;
            };
            session.queued_downloads.insert(guid.into());
            let Some(directory) = &session.download_directory else {
                continue;
            };
            let Some(path) = row["filePath"]
                .as_str()
                .map(PathBuf::from)
                .filter(|path| owned_download(directory, path))
            else {
                continue;
            };
            let mut trusted = row;
            trusted["filePath"] = json!(path);
            self.queue_download_save_with_lease(
                &context.input,
                &trusted,
                context.run,
                Some(context.profile_lease),
            );
        }
    }
}
