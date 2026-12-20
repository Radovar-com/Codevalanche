use crate::{Browser, Cancellation, Error, Result, Utf16String};
use serde_json::{json, Value};
use std::time::{Duration, Instant};

impl Browser {
    fn validate_selector(selector: &str) -> Result<()> {
        let selector = Utf16String::from_unicode(selector).trimmed();
        if selector.is_empty() {
            return Err(Error::new("BrowserTargetUnavailable"));
        }
        if selector.len() > 1024
            || selector
                .as_units()
                .iter()
                .any(|u| matches!(*u,0..=8|11|12|14..=31|127))
        {
            return Err(Error::new("BrowserInvalidSelector"));
        }
        Ok(())
    }
    fn transient_target(error: &Error) -> bool {
        error.code == "BrowserNavigationChanged"
            || error.code.starts_with("browser_cdp_error:")
                && ["context", "node", "session", "target", "frame"]
                    .iter()
                    .any(|word| error.code.to_ascii_lowercase().contains(word))
    }
    fn target_point_from_json(
        &mut self,
        selector_json: &str,
        bounded: bool,
        scroll: bool,
        full_bounds: bool,
        cancel: &Cancellation,
    ) -> Result<(f64, f64)> {
        let deadline = Instant::now()
            + if full_bounds {
                Duration::from_secs(1)
            } else {
                self.action_timeout
            };
        let mut previous = Value::Null;
        loop {
            cancel.check()?;
            if Instant::now() >= deadline {
                return Err(Error::new("BrowserActionTimeout"));
            }
            match self.frame_selector_element(selector_json, bounded, scroll, cancel) {
                Ok(Some(element)) => {
                    let point = self.frame_element_point(&element, scroll, full_bounds, cancel);
                    let rect = if point.as_ref().is_ok_and(|p| p.is_some()) && !full_bounds {
                        self.frame_element_call(&element,"function(){const r=this.getBoundingClientRect();return [r.x,r.y,r.width,r.height]}",vec![],cancel)
                    } else {
                        Ok(Value::Null)
                    };
                    self.release_frame_element(&element, &Cancellation::default());
                    match (point, rect) {
                        (Ok(Some((x, y))), Ok(rect)) => {
                            if full_bounds {
                                return Ok((x, y));
                            }
                            let stable = json!([x, y, rect]);
                            if stable == previous {
                                return Ok((x, y));
                            }
                            previous = stable;
                        }
                        (Err(error), _) | (_, Err(error)) if !Self::transient_target(&error) => {
                            return Err(error)
                        }
                        _ => {}
                    }
                }
                Ok(None) => {}
                Err(error) if Self::transient_target(&error) => {}
                Err(error) => return Err(error),
            }
            self.cdp.pump(Duration::from_millis(20), cancel)?;
        }
    }
    pub(crate) fn target_point(
        &mut self,
        selector: &str,
        cancel: &Cancellation,
    ) -> Result<(f64, f64)> {
        Self::validate_selector(selector)?;
        self.target_point_from_json(&serde_json::to_string(selector)?, true, true, false, cancel)
    }
    pub fn wait_for_selector(
        &mut self,
        selector: &str,
        timeout: Duration,
        cancel: &Cancellation,
    ) -> Result<()> {
        self.wait_for_selector_text(&Utf16String::from_unicode(selector), timeout, cancel)
    }
    pub fn wait_for_selector_text(
        &mut self,
        selector: &Utf16String,
        timeout: Duration,
        cancel: &Cancellation,
    ) -> Result<()> {
        let json = selector.json_text();
        let deadline =
            Instant::now() + timeout.clamp(Duration::from_millis(100), Duration::from_secs(10));
        loop {
            cancel.check()?;
            if Instant::now() >= deadline {
                return Err(Error::new("BrowserActionTimeout"));
            }
            match self.frame_selector_element(&json, false, false, cancel) {
                Ok(Some(element)) => {
                    let visible=self.frame_element_frame_visible(&element,cancel).and_then(|frame_visible|self.frame_element_call(&element,"function(frameVisible){return this.isConnected&&frameVisible&&__codevalancheSelectors.utils.isElementVisible(this)}",vec![json!(frame_visible)],cancel));
                    self.release_frame_element(&element, &Cancellation::default());
                    match visible {
                        Ok(Value::Bool(true)) => return Ok(()),
                        Err(error) if !Self::transient_target(&error) => return Err(error),
                        _ => {}
                    }
                }
                Ok(None) => {}
                Err(error) if Self::transient_target(&error) => {}
                Err(error) => return Err(error),
            }
            self.cdp.pump(Duration::from_millis(20), cancel)?;
        }
    }
    pub fn wait_for_text(
        &mut self,
        text: &str,
        timeout: Duration,
        cancel: &Cancellation,
    ) -> Result<()> {
        self.wait_for_text_raw(&Utf16String::from_unicode(text), timeout, cancel)
    }
    pub fn wait_for_text_raw(
        &mut self,
        text: &Utf16String,
        timeout: Duration,
        cancel: &Cancellation,
    ) -> Result<()> {
        let selector = format!("internal:text={}i", text.json_text());
        self.wait_for_selector(&selector, timeout, cancel)
    }
    pub fn type_text(
        &mut self,
        selector: &str,
        text: &str,
        clear: bool,
        submit: bool,
        cancel: &Cancellation,
    ) -> Result<()> {
        Self::validate_selector(selector)?;
        self.type_json_selector(
            &serde_json::to_string(selector)?,
            text,
            clear,
            submit,
            cancel,
        )
    }
    /// Issued selector JSON: preserve its UTF16 units and let the same pinned
    /// locator parser handle syntax. Only the raw-model door applies bounds.
    pub fn type_json_selector(
        &mut self,
        selector_json: &str,
        text: &str,
        clear: bool,
        submit: bool,
        cancel: &Cancellation,
    ) -> Result<()> {
        self.type_json_selector_text(
            selector_json,
            &Utf16String::from_unicode(text),
            clear,
            submit,
            cancel,
        )
    }
    pub fn type_json_selector_text(
        &mut self,
        selector_json: &str,
        text: &Utf16String,
        clear: bool,
        submit: bool,
        cancel: &Cancellation,
    ) -> Result<()> {
        Self::selector_literal(selector_json, false)?;
        let fill_deadline = Instant::now() + self.action_timeout;
        if clear {
            let escaped = text
                .as_units()
                .iter()
                .map(|u| format!("\\u{u:04x}"))
                .collect::<String>();
            let fill = format!(
                r#"async function(frameVisible){{const state=await __codevalancheSelectors.checkElementStates(this,['visible','enabled','editable'],frameVisible);if(state)return null;return __codevalancheSelectors.fill(this,"{escaped}")}}"#
            );
            loop {
                cancel.check()?;
                if Instant::now() >= fill_deadline {
                    return Err(Error::new("BrowserActionTimeout"));
                }
                match self.frame_selector_element(selector_json, false, false, cancel) {
                    Ok(Some(element)) => {
                        let state = self.frame_element_frame_visible(&element, cancel).and_then(
                            |frame_visible| {
                                self.frame_element_call(
                                    &element,
                                    &fill,
                                    vec![json!(frame_visible)],
                                    cancel,
                                )
                            },
                        );
                        self.release_frame_element(&element, &Cancellation::default());
                        match state {
                            Ok(Value::String(kind)) if kind == "done" => break,
                            Ok(Value::String(kind)) if kind == "needsinput" => {
                                if text.is_empty() {
                                    self.press("Delete", cancel)?;
                                } else {
                                    self.insert_text_raw(text, cancel)?;
                                }
                                break;
                            }
                            Err(error) if !Self::transient_target(&error) => return Err(error),
                            _ => {}
                        }
                    }
                    Ok(None) => {}
                    Err(error) if Self::transient_target(&error) => {}
                    Err(error) => return Err(error),
                }
                self.cdp.pump(Duration::from_millis(20), cancel)?;
            }
        } else {
            self.click_json_selector(selector_json, cancel)?;
            let sequence_deadline = Instant::now() + self.action_timeout;
            loop {
                cancel.check()?;
                if Instant::now() >= sequence_deadline {
                    return Err(Error::new("BrowserActionTimeout"));
                }
                match self.frame_selector_element(selector_json, false, false, cancel) {
                    Ok(Some(element)) => {
                        let focused = self.frame_element_call(
                            &element,
                            "function(){return __codevalancheSelectors.focusNode(this,true)}",
                            vec![],
                            cancel,
                        );
                        self.release_frame_element(&element, &Cancellation::default());
                        match focused {
                            Ok(Value::String(status)) if status == "done" => break,
                            Err(error) if !Self::transient_target(&error) => return Err(error),
                            _ => {}
                        }
                    }
                    Ok(None) => {}
                    Err(error) if Self::transient_target(&error) => {}
                    Err(error) => return Err(error),
                }
                self.cdp.pump(Duration::from_millis(20), cancel)?;
            }
            self.press_sequential_raw(text, sequence_deadline, cancel)?;
        }
        if submit {
            let deadline = Instant::now() + self.action_timeout;
            self.press("Enter", cancel)?;
            self.wait_navigation_commit(
                deadline.saturating_duration_since(Instant::now()),
                cancel,
            )?;
        }
        Ok(())
    }
    fn keyboard_layout() -> &'static Value {
        static LAYOUT: std::sync::OnceLock<Value> = std::sync::OnceLock::new();
        LAYOUT.get_or_init(|| {
            serde_json::from_str(include_str!(
                "../vendor/playwright-injected/keyboard-layout.json"
            ))
            .expect("pinned keyboard descriptions")
        })
    }
    fn key_event(
        &mut self,
        description: &Value,
        down: bool,
        modifiers: u32,
        text: Option<&str>,
        cancel: &Cancellation,
    ) -> Result<Value> {
        let text = text.unwrap_or_else(|| description["text"].as_str().unwrap_or(""));
        let mut params = json!({"type":if down{if text.is_empty(){"rawKeyDown"}else{"keyDown"}}else{"keyUp"},"modifiers":modifiers,"key":description["key"],"code":description["code"],"windowsVirtualKeyCode":description["keyCodeWithoutLocation"],"location":description["location"],"isKeypad":description["location"]==3});
        if down {
            let mut commands = Vec::<String>::new();
            if cfg!(target_os = "macos") {
                static COMMANDS: std::sync::OnceLock<Value> = std::sync::OnceLock::new();
                let all = COMMANDS.get_or_init(|| {
                    serde_json::from_str(include_str!(
                        "../vendor/playwright-injected/mac-editing-commands.json"
                    ))
                    .expect("pinned editor commands")
                });
                let mut shortcut = String::new();
                for (flag, name) in [(8, "Shift"), (2, "Control"), (1, "Alt"), (4, "Meta")] {
                    if modifiers & flag != 0 {
                        shortcut.push_str(name);
                        shortcut.push('+');
                    }
                }
                shortcut.push_str(description["code"].as_str().unwrap_or(""));
                if let Some(value) = all.get(&shortcut) {
                    let values = if let Some(array) = value.as_array() {
                        array.iter().filter_map(Value::as_str).collect::<Vec<_>>()
                    } else {
                        value.as_str().into_iter().collect()
                    };
                    commands = values
                        .into_iter()
                        .filter(|s| !s.starts_with("insert"))
                        .map(|s| s.strip_suffix(':').unwrap_or(s).to_owned())
                        .collect();
                }
            }
            params["text"] = json!(text);
            params["unmodifiedText"] = json!(text);
            params["autoRepeat"] = json!(false);
            params["commands"] = json!(commands);
        }
        self.call("Input.dispatchKeyEvent", params, cancel)
    }
    fn key_pair(
        &mut self,
        description: &Value,
        modifiers: u32,
        text: Option<&str>,
        cancel: &Cancellation,
    ) -> Result<()> {
        cancel.check()?;
        let down = self.key_event(description, true, modifiers, text, cancel);
        let up = self.key_event(
            description,
            false,
            modifiers,
            None,
            &Cancellation::default(),
        );
        down?;
        up?;
        Ok(())
    }
    fn press_sequential_raw(
        &mut self,
        text: &Utf16String,
        deadline: Instant,
        cancel: &Cancellation,
    ) -> Result<()> {
        let units = text.as_units();
        let mut index = 0;
        while index < units.len() {
            cancel.check()?;
            if Instant::now() >= deadline {
                return Err(Error::new("BrowserActionTimeout"));
            }
            let count = if (0xd800..=0xdbff).contains(&units[index])
                && units
                    .get(index + 1)
                    .is_some_and(|u| (0xdc00..=0xdfff).contains(u))
            {
                2
            } else {
                1
            };
            let part = units[index..index + count]
                .iter()
                .map(|u| format!("\\u{u:04x}"))
                .collect::<String>();
            let part =
                Utf16String::from_json(&format!("\"{part}\"")).expect("UTF16 character JSON");
            if let Some(key) = part.to_unicode() {
                if let Some(description) = Self::keyboard_layout().get(&key) {
                    self.key_pair(description, 0, None, cancel)?;
                } else {
                    self.insert_text_raw(&part, cancel)?;
                }
            } else {
                self.insert_text_raw(&part, cancel)?;
            }
            index += count;
        }
        Ok(())
    }
    pub fn click(&mut self, selector: &str, cancel: &Cancellation) -> Result<()> {
        Self::validate_selector(selector)?;
        self.click_json_selector(&serde_json::to_string(selector)?, cancel)
    }
    pub fn click_json_selector(
        &mut self,
        selector_json: &str,
        cancel: &Cancellation,
    ) -> Result<()> {
        Self::selector_literal(selector_json, false)?;
        let deadline = Instant::now() + self.action_timeout;
        loop {
            cancel.check()?;
            if Instant::now() >= deadline {
                return Err(Error::new("BrowserActionTimeout"));
            }
            match self.frame_selector_element(selector_json, false, false, cancel) {
                Ok(Some(element)) => {
                    let enabled=self.frame_element_frame_visible(&element,cancel).and_then(|frame_visible|self.frame_element_call(&element,"async function(frameVisible){const state=await __codevalancheSelectors.checkElementStates(this,['visible','enabled'],frameVisible);return !state}",vec![json!(frame_visible)],cancel));
                    self.release_frame_element(&element, &Cancellation::default());
                    match enabled {
                        Ok(Value::Bool(true)) => break,
                        Err(error) if !Self::transient_target(&error) => return Err(error),
                        _ => {}
                    }
                }
                Ok(None) => {}
                Err(error) if Self::transient_target(&error) => {}
                Err(error) => return Err(error),
            }
            self.cdp.pump(Duration::from_millis(20), cancel)?;
        }
        let (x, y) = self.resolve_reference_json_point(selector_json, true, cancel)?;
        self.click_at(x, y, cancel)?;
        self.wait_navigation_commit(deadline.saturating_duration_since(Instant::now()), cancel)
    }
    pub fn click_at(&mut self, x: f64, y: f64, cancel: &Cancellation) -> Result<()> {
        if !x.is_finite()
            || !y.is_finite()
            || x < 0.0
            || y < 0.0
            || x > self.width as f64
            || y > self.height as f64
        {
            return Err(Error::new("browser_target_outside_viewport"));
        }
        self.call(
            "Input.dispatchMouseEvent",
            json!({"type":"mouseMoved","x":x,"y":y}),
            cancel,
        )?;
        self.call(
            "Input.dispatchMouseEvent",
            json!({"type":"mousePressed","x":x,"y":y,"button":"left","clickCount":1}),
            cancel,
        )?;
        self.call(
            "Input.dispatchMouseEvent",
            json!({"type":"mouseReleased","x":x,"y":y,"button":"left","clickCount":1}),
            cancel,
        )?;
        self.cdp.pump(Duration::from_millis(75), cancel)?;
        self.cdp.finish_dialog_budget()
    }
    pub fn hover(&mut self, selector: &str, cancel: &Cancellation) -> Result<()> {
        let (x, y) = self.target_point(selector, cancel)?;
        self.call(
            "Input.dispatchMouseEvent",
            json!({"type":"mouseMoved","x":x,"y":y}),
            cancel,
        )?;
        Ok(())
    }
    pub fn fill(&mut self, selector: &str, text: &str, cancel: &Cancellation) -> Result<()> {
        self.type_text(selector, text, true, false, cancel)
    }
    pub fn press(&mut self, key: &str, cancel: &Cancellation) -> Result<()> {
        let normalized = Utf16String::from_unicode(key)
            .trimmed()
            .to_unicode()
            .expect("scalar key stays scalar");
        if !matches!(
            normalized.as_str(),
            "Enter"
                | "Tab"
                | "Escape"
                | "ArrowUp"
                | "ArrowDown"
                | "ArrowLeft"
                | "ArrowRight"
                | "Backspace"
                | "Delete"
                | "Home"
                | "End"
                | "PageUp"
                | "PageDown"
                | "Space"
        ) {
            return Err(Error::new(format!("Unsupported browser key: {normalized}")));
        }
        let description = Self::keyboard_layout()
            .get(&normalized)
            .ok_or_else(|| Error::new("browser_keyboard_description_missing"))?;
        self.key_pair(description, 0, None, cancel)
    }
    pub fn scroll(
        &mut self,
        selector: Option<&str>,
        delta_x: f64,
        delta_y: f64,
        cancel: &Cancellation,
    ) -> Result<()> {
        if !delta_x.is_finite() || !delta_y.is_finite() {
            return Err(Error::new("browser_scroll_invalid"));
        }
        let (x, y) = if let Some(selector) = selector {
            self.target_point(selector, cancel)?
        } else {
            (self.width as f64 / 2.0, self.height as f64 / 2.0)
        };
        self.call(
            "Input.dispatchMouseEvent",
            json!({"type":"mouseWheel","x":x,"y":y,"deltaX":delta_x,"deltaY":delta_y}),
            cancel,
        )?;
        self.cdp.pump(Duration::from_millis(50), cancel)
    }
    pub fn drag(&mut self, source: &str, destination: &str, cancel: &Cancellation) -> Result<()> {
        let point = self.target_point(source, cancel)?;
        self.drag_resolved(point, |this| this.target_point(destination, cancel), cancel)
    }
    pub fn drag_points(
        &mut self,
        source: (f64, f64),
        destination: (f64, f64),
        cancel: &Cancellation,
    ) -> Result<()> {
        self.assert_point(source.0, source.1)?;
        self.assert_point(destination.0, destination.1)?;
        self.drag_resolved(source, |_| Ok(destination), cancel)
    }
    fn drag_resolved<F>(
        &mut self,
        source: (f64, f64),
        destination: F,
        cancel: &Cancellation,
    ) -> Result<()>
    where
        F: FnOnce(&mut Self) -> Result<(f64, f64)>,
    {
        self.cdp.drag_data = None;
        self.call("Input.setInterceptDrags", json!({"enabled":true}), cancel)?;
        let (x, y) = source;
        let mut end = source;
        let operation = (|| -> Result<()> {
            self.move_at(x, y, cancel)?;
            self.call("Input.dispatchMouseEvent",json!({"type":"mousePressed","x":x,"y":y,"button":"left","buttons":1,"clickCount":1}),cancel)?;
            end = destination(self)?;
            let (dx, dy) = end;
            let mut entered = false;
            for n in 1..=10 {
                let px = x + (dx - x) * n as f64 / 10.0;
                let py = y + (dy - y) * n as f64 / 10.0;
                if let Some(data) = self.cdp.drag_data.clone() {
                    self.call("Input.dispatchDragEvent",json!({"type":if entered{"dragOver"}else{"dragEnter"},"x":px,"y":py,"data":data}),cancel)?;
                    entered = true;
                } else {
                    self.call(
                        "Input.dispatchMouseEvent",
                        json!({"type":"mouseMoved","x":px,"y":py,"buttons":1}),
                        cancel,
                    )?;
                    if let Some(data) = self.cdp.drag_data.clone() {
                        self.call(
                            "Input.dispatchDragEvent",
                            json!({"type":"dragEnter","x":px,"y":py,"data":data}),
                            cancel,
                        )?;
                        entered = true;
                    }
                }
            }
            Ok(())
        })();
        let released = if let Some(data) = self.cdp.drag_data.take() {
            self.call("Input.dispatchDragEvent",json!({"type":if operation.is_ok(){"drop"}else{"dragCancel"},"x":end.0,"y":end.1,"data":data}),&Cancellation::default())
        } else {
            self.call(
                "Input.dispatchMouseEvent",
                json!({"type":"mouseReleased","x":end.0,"y":end.1,"button":"left","clickCount":1}),
                &Cancellation::default(),
            )
        };
        let reset = self.call(
            "Input.setInterceptDrags",
            json!({"enabled":false}),
            &Cancellation::default(),
        );
        operation?;
        released?;
        reset?;
        Ok(())
    }
    fn assert_point(&self, x: f64, y: f64) -> Result<()> {
        if !x.is_finite()
            || !y.is_finite()
            || x < 0.0
            || y < 0.0
            || x > self.width as f64
            || y > self.height as f64
        {
            return Err(Error::new("browser_target_outside_viewport"));
        }
        Ok(())
    }
    pub fn move_at(&mut self, x: f64, y: f64, cancel: &Cancellation) -> Result<()> {
        self.assert_point(x, y)?;
        self.call(
            "Input.dispatchMouseEvent",
            json!({"type":"mouseMoved","x":x,"y":y}),
            cancel,
        )?;
        Ok(())
    }
    pub fn scroll_at(
        &mut self,
        x: f64,
        y: f64,
        delta_x: f64,
        delta_y: f64,
        cancel: &Cancellation,
    ) -> Result<()> {
        self.assert_point(x, y)?;
        if !delta_x.is_finite() || !delta_y.is_finite() {
            return Err(Error::new("browser_scroll_invalid"));
        }
        self.call(
            "Input.dispatchMouseEvent",
            json!({"type":"mouseWheel","x":x,"y":y,"deltaX":delta_x,"deltaY":delta_y}),
            cancel,
        )?;
        self.cdp.pump(Duration::from_millis(50), cancel)
    }
    pub fn resolve_visible_target_point(
        &mut self,
        selector: &str,
        cancel: &Cancellation,
    ) -> Result<(f64, f64)> {
        self.resolve_target_json_point(&serde_json::to_string(selector)?, false, cancel)
    }
    /// Resolve only a validated JSON string literal. The literal is regenerated
    /// entirely as ASCII escapes; no model-selected JavaScript is evaluated.
    pub fn resolve_target_json_point(
        &mut self,
        selector_json: &str,
        scroll: bool,
        cancel: &Cancellation,
    ) -> Result<(f64, f64)> {
        self.resolve_json_point(selector_json, scroll, true, cancel)
    }
    pub fn resolve_reference_json_point(
        &mut self,
        selector_json: &str,
        scroll: bool,
        cancel: &Cancellation,
    ) -> Result<(f64, f64)> {
        self.resolve_json_point(selector_json, scroll, false, cancel)
    }
    pub(super) fn selector_literal(selector_json: &str, bounded: bool) -> Result<String> {
        let mut selector = Utf16String::from_json(selector_json)
            .ok_or_else(|| Error::new("BrowserInvalidSelector"))?;
        if bounded {
            selector = selector.trimmed();
            if selector.is_empty() {
                return Err(Error::new("BrowserTargetUnavailable"));
            }
            if selector.len() > 1024
                || selector
                    .as_units()
                    .iter()
                    .any(|u| matches!(*u,0..=8|11|12|14..=31|127))
            {
                return Err(Error::new("BrowserInvalidSelector"));
            }
        }
        let escaped = selector
            .as_units()
            .iter()
            .map(|u| format!("\\u{u:04x}"))
            .collect::<String>();
        Ok(format!("\"{escaped}\""))
    }
    pub fn drag_json_selectors(
        &mut self,
        source_json: &str,
        destination_json: &str,
        cancel: &Cancellation,
    ) -> Result<()> {
        let source = self.resolve_reference_json_point(source_json, true, cancel)?;
        self.drag_resolved(
            source,
            |this| this.resolve_reference_json_point(destination_json, true, cancel),
            cancel,
        )
    }
    fn resolve_json_point(
        &mut self,
        selector_json: &str,
        scroll: bool,
        bounded: bool,
        cancel: &Cancellation,
    ) -> Result<(f64, f64)> {
        Self::selector_literal(selector_json, bounded)?;
        self.target_point_from_json(selector_json, bounded, scroll, !scroll, cancel)
    }
    /// Trusted-visible source behavior: the browser decides whether the current
    /// focus accepts insertion. Readonly/button/password controls are not gated.
    pub fn type_focused(
        &mut self,
        text: &str,
        clear: bool,
        submit: bool,
        cancel: &Cancellation,
    ) -> Result<()> {
        self.type_focused_text(&Utf16String::from_unicode(text), clear, submit, cancel)
    }
    pub fn type_focused_text(
        &mut self,
        text: &Utf16String,
        clear: bool,
        submit: bool,
        cancel: &Cancellation,
    ) -> Result<()> {
        cancel.check()?;
        if clear {
            let modifiers = if cfg!(target_os = "macos") { 4 } else { 2 };
            let modifier = Self::keyboard_layout()
                .get(if cfg!(target_os = "macos") {
                    "Meta"
                } else {
                    "Control"
                })
                .expect("modifier description");
            let letter = Self::keyboard_layout().get("A").expect("A description");
            let pressed = self.key_event(modifier, true, modifiers, Some(""), cancel);
            let operation = (|| -> Result<()> {
                pressed?;
                self.key_pair(letter, modifiers, Some(""), cancel)
            })();
            let released = self.key_event(modifier, false, 0, None, &Cancellation::default());
            operation?;
            released?;
            self.press("Backspace", cancel)?;
        }
        self.insert_text_raw(text, cancel)?;
        if submit {
            self.press("Enter", cancel)?;
        }
        Ok(())
    }
    pub fn observation(&mut self, cancel: &Cancellation) -> Result<Value> {
        self.evaluate_internal(include_str!("observation.js"), cancel)
    }
}
