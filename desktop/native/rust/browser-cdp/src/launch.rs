//! Browser process, context and primary target initialization.
use super::*;

impl Browser {
    pub fn launch(options: LaunchOptions) -> Result<Self> {
        Self::launch_with_cancel(options, &Cancellation::default())
    }
    /// Page checks execute project HTML. Keep the browser's OS sandbox and normal web protections.
    pub fn launch_page_check(options: LaunchOptions, cancel: &Cancellation) -> Result<Self> {
        Self::launch_with_cancel(LaunchRequest { options, page_check: true }, cancel)
    }
    pub fn launch_with_cancel<R: Into<LaunchRequest>>(
        request: R,
        cancel: &Cancellation,
    ) -> Result<Self> {
        cancel.check()?;
        let LaunchRequest { options, page_check } = request.into();
        if !options.executable.is_file() || !options.profile_dir.is_absolute() {
            return Err(Error::new("browser_launch_configuration_invalid"));
        }
        if options.profile_dir.exists() {
            return Err(Error::new("browser_profile_already_exists"));
        }
        std::fs::create_dir_all(&options.profile_dir)?;
        let mut command = Command::new(&options.executable);
        // The pinned browser defaults are data-only, extracted from the source
        // driver. Only its private pipe transport changes to loopback CDP here.
        if page_check {
            command.args([
                "--headless",
                "--no-first-run",
                "--no-default-browser-check",
                "--disable-extensions",
                "--disable-background-networking",
                "--disable-background-timer-throttling",
                "--disable-renderer-backgrounding",
                "--disable-sync",
                "--mute-audio",
            ]);
        } else {
            command.args(launch_switches(options.headless));
        }
        command
            .args([
                "--remote-debugging-port=0",
                "--remote-debugging-address=127.0.0.1",
                "--no-startup-window",
            ])
            .arg(format!("--user-data-dir={}", options.profile_dir.display()))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut process = process::OwnedProcess::spawn(&mut command)?;
        let deadline = Instant::now() + Duration::from_millis(startup_timeout_ms());

        let (port, path) = loop {
            cancel.check()?;
            if let Ok(contents) =
                std::fs::read_to_string(options.profile_dir.join("DevToolsActivePort"))
            {
                let mut lines = contents.lines();
                if let (Some(port), Some(path)) = (
                    lines.next().and_then(|p| p.parse::<u16>().ok()),
                    lines.next(),
                ) {
                    break (port, path.to_owned());
                }
            }
            if process.leader_exited()? {
                return Err(Error::new("browser_launch_failed"));
            }
            if Instant::now() >= deadline {
                return Err(Error::new("browser_launch_timeout"));
            }
            thread::sleep(Duration::from_millis(20));
        };
        let socket = websocket::WebSocket::connect_with_cancel(port, &path, deadline, cancel)?;
        let mut cdp = Connection {
            main_session: String::new(),
            browser_context_id: String::new(),
            current_url: "about:blank".into(),
            main_loader: String::new(),
            response_loader: None,
            dom_loaded: true,
            load_loaded: true,
            context_viewport: (
                options.width.clamp(320, 2400),
                options.height.clamp(320, 2400),
            ),
            children: HashMap::new(),
            frame_sessions: HashMap::new(),
            frame_session_parents: HashMap::new(),
            setup_requests: HashMap::new(),
            pending_popups: VecDeque::new(),
            popup_policy: serde_json::value::RawValue::from_string("null".into())
                .expect("JSON null"),
            download_authorization: None,
            policy_decisions: vec![],
            raw_policy_decisions: vec![],
            download_ledger: downloads::DownloadLedger::new(options.download_dir.clone()),
            console_errors: vec![],
            network_failures: vec![],
            request_diagnostics: HashMap::new(),
            drag_data: None,
            dialog_budget_active: false,
            dialog_opened: 0,
            dialog_limit_raised: false,
            socket,
            next: 0,
            events: VecDeque::new(),
            dialogs: Vec::new(),
            raw_dialogs: Vec::new(),
            allowed_origin: options.allowed_origin.clone(),
            main_target: String::new(),
            main_frame: String::new(),
            document_generation: 0,
            navigation_in_flight: false,
            network: HashMap::new(),
            last_network: Instant::now(),
            download: None,
        };
        let context = cdp.call(
            "Target.createBrowserContext",
            json!({"disposeOnDetach":true}),
            None,
            cancel,
            Duration::from_secs(5),
        )?;
        let context_id = context["browserContextId"]
            .as_str()
            .ok_or_else(|| Error::new("browser_context_missing"))?
            .to_owned();
        cdp.browser_context_id = context_id.clone();
        let created = cdp.call(
            "Target.createTarget",
            json!({"url":"about:blank","browserContextId":context_id}),
            None,
            cancel,
            Duration::from_secs(5),
        )?;
        let target = created["targetId"]
            .as_str()
            .ok_or_else(|| Error::new("browser_target_missing"))?
            .to_owned();
        cdp.main_target = target.clone();
        let attached = cdp.call(
            "Target.attachToTarget",
            json!({"targetId":target,"flatten":true}),
            None,
            cancel,
            Duration::from_secs(5),
        )?;
        let session = attached["sessionId"]
            .as_str()
            .ok_or_else(|| Error::new("browser_session_missing"))?
            .to_owned();
        cdp.main_session = session.clone();
        let mut browser = Self {
            process,
            cdp,
            session,
            target,
            width: options.width.clamp(320, 2400),
            height: options.height.clamp(320, 2400),
            window_insets: None,
            utility_context: None,
            action_timeout: Duration::from_secs(5),
            frame_deadline: None,
            context_id,
            allowed_origin: options.allowed_origin,
            download_dir: options.download_dir,
            closed: false,
        };
        for domain in [
            "Page.enable",
            "Runtime.enable",
            "Network.enable",
            "Log.enable",
            "Accessibility.enable",
        ] {
            browser.call(domain, json!({}), cancel)?;
        }
        let tree = browser.call("Page.getFrameTree", json!({}), cancel)?;
        browser.cdp.main_frame = tree["frameTree"]["frame"]["id"]
            .as_str()
            .unwrap_or("")
            .to_owned();
        browser.cdp.main_loader = tree["frameTree"]["frame"]["loaderId"]
            .as_str()
            .unwrap_or("")
            .to_owned();
        browser.cdp.dom_loaded = true;
        browser.cdp.load_loaded = true;
        browser.cdp.document_generation = 0;
        browser.call(
            "Page.setLifecycleEventsEnabled",
            json!({"enabled":true}),
            cancel,
        )?;
        if page_check {
            // No workspace browser tools, network interception or inspector injection are needed.
            browser.set_viewport(browser.width, browser.height, cancel)?;
            browser.cdp.call(
                "Browser.setDownloadBehavior",
                json!({"behavior":"deny","browserContextId":browser.context_id}),
                None,
                cancel,
                Duration::from_secs(5),
            )?;
            return Ok(browser);
        }
        if !options.headless {
            let insets=browser.evaluate("({width:Math.max(0,outerWidth-innerWidth),height:Math.max(0,outerHeight-innerHeight)})",cancel)?;
            browser.window_insets = Some((
                insets["width"].as_u64().unwrap_or(16).min(500) as u32,
                insets["height"].as_u64().unwrap_or(88).min(500) as u32,
            ));
        }
        browser.call("Emulation.setEmulatedMedia", default_media(), cancel)?;
        browser.call(
            "Emulation.setFocusEmulationEnabled",
            json!({"enabled":true}),
            cancel,
        )?;
        browser.call("Page.setFontFamilies", default_fonts(), cancel)?;
        browser.set_viewport(browser.width, browser.height, cancel)?;
        browser.call(
            "Network.setCacheDisabled",
            json!({"cacheDisabled":true}),
            cancel,
        )?;
        browser.call(
            "Fetch.enable",
            json!({"patterns":[{"urlPattern":"*","requestStage":"Request"}]}),
            cancel,
        )?;
        // Browser-level auto-attach owns pages/popups. Related OOP iframe
        // targets must also be attached from this page session, recursively.
        // Restrict this child relationship to iframes so unrelated worker
        // targets are not suspended without an owner to resume them.
        browser.call("Target.setAutoAttach",json!({"autoAttach":true,"waitForDebuggerOnStart":true,"flatten":true,"filter":[{"type":"iframe","exclude":false},{"exclude":true}]}),cancel)?;
        browser.cdp.call(
            "Target.setDiscoverTargets",
            json!({"discover":true}),
            None,
            cancel,
            Duration::from_secs(5),
        )?;
        browser.cdp.call("Target.setAutoAttach",json!({"autoAttach":true,"waitForDebuggerOnStart":true,"flatten":true,"filter":[{"type":"page","exclude":false},{"type":"iframe","exclude":false},{"exclude":true}]}),None,cancel,Duration::from_secs(5))?;
        let mut behavior = if let Some(path) = &browser.download_dir {
            std::fs::create_dir_all(path)?;
            json!({"behavior":"deny","downloadPath":path,"eventsEnabled":true})
        } else {
            json!({"behavior":"deny","eventsEnabled":true})
        };
        behavior["browserContextId"] = json!(browser.context_id);
        browser.cdp.call(
            "Browser.setDownloadBehavior",
            behavior,
            None,
            cancel,
            Duration::from_secs(5),
        )?;
        Ok(browser)
    }
}
