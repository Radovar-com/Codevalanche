//! Default Chromium screenshot preparation, from the pinned browser utility.
//! Animations remain enabled. Carets are hidden temporarily in every frame and
//! open shadow root, and restored even if cancellation interrupts fonts/capture.
use crate::{Browser, Cancellation, Error, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::json;
use std::time::{Duration, Instant};

impl Browser {
    /// The page checker has already settled its viewport. Capture the compositor without changing the document.
    pub fn capture_page_check_viewport(&mut self, cancel: &Cancellation) -> Result<Vec<u8>> {
        let reply = self.call(
            "Page.captureScreenshot",
            json!({"format":"png","fromSurface":true,"captureBeyondViewport":false}),
            cancel,
        )?;
        STANDARD
            .decode(
                reply["data"]
                    .as_str()
                    .ok_or_else(|| Error::new("browser_screenshot_empty"))?,
            )
            .map_err(|_| Error::new("browser_screenshot_invalid"))
    }
    pub(super) fn capture_screenshot(
        &mut self,
        full_page: bool,
        cancel: &Cancellation,
    ) -> Result<Vec<u8>> {
        cancel.check()?;
        // Source page.screenshot() has no explicit override; the pinned client
        // uses DEFAULT_PLAYWRIGHT_TIMEOUT=30000 for the complete screenshot.
        let deadline = Instant::now() + Duration::from_secs(30);
        let remaining = || -> Result<Duration> {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                Err(Error::new("browser_timeout"))
            } else {
                Ok(remaining)
            }
        };
        let previous_deadline = self.frame_deadline.replace(deadline);
        let worlds = self.screenshot_worlds(cancel);
        self.frame_deadline = previous_deadline;
        let worlds = worlds?;
        let main = worlds
            .iter()
            .find(|world| world.frame_id == self.cdp.main_frame)
            .cloned();
        let prepare = format!(
            "({})(undefined,true,false,false)",
            include_str!("../vendor/playwright-injected/screenshot-prepare.js")
        );
        let mut prepared = Vec::new();
        let operation = (|| -> Result<Vec<u8>> {
            for world in &worlds {
                // Register before awaiting, so cancellation after application
                // but before its response still restores this frame's styles.
                prepared.push(world.clone());
                if let Err(error) =
                    self.screenshot_frame_eval(world, &prepare, remaining()?, cancel)
                {
                    cancel.check()?;
                    if error.code == "BrowserDialogLimitExceeded" {
                        return Err(error);
                    }
                    // Source safeNonStallingEvaluateInAllFrames ignores frames
                    // detached/replaced during preparation.
                }
            }
            if let Some(main) = &main {
                if let Err(error) = self.screenshot_frame_eval(
                    main,
                    "document.fonts.ready.then(()=>true)",
                    remaining()?,
                    cancel,
                ) {
                    cancel.check()?;
                    if error.code == "BrowserDialogLimitExceeded" || error.code == "browser_timeout"
                    {
                        return Err(error);
                    }
                    // Source ignores ordinary font readiness evaluation errors.
                }
            }
            let (clip, fits) = if full_page {
                let size = loop {
                    let main = main
                        .as_ref()
                        .ok_or_else(|| Error::new("BrowserNavigationChanged"))?;
                    let size = self.screenshot_frame_eval(main,"(()=>{if(!document.body||!document.documentElement)return null;return {width:Math.max(document.body.scrollWidth,document.documentElement.scrollWidth,document.body.offsetWidth,document.documentElement.offsetWidth,document.body.clientWidth,document.documentElement.clientWidth),height:Math.max(document.body.scrollHeight,document.documentElement.scrollHeight,document.body.offsetHeight,document.documentElement.offsetHeight,document.body.clientHeight,document.documentElement.clientHeight)}})()",remaining()?,cancel)?;
                    if !size.is_null() {
                        break size;
                    }
                    cancel.check()?;
                    if Instant::now() >= deadline {
                        return Err(Error::new("browser_timeout"));
                    }
                    self.pump_events(Duration::from_millis(20), cancel)?;
                };
                let width = size["width"]
                    .as_f64()
                    .ok_or_else(|| Error::new("browser_screenshot_empty"))?;
                let height = size["height"]
                    .as_f64()
                    .ok_or_else(|| Error::new("browser_screenshot_empty"))?;
                (
                    json!({"x":0,"y":0,"width":width,"height":height,"scale":1}),
                    width <= self.width as f64 && height <= self.height as f64,
                )
            } else {
                let metrics =
                    self.screenshot_call("Page.getLayoutMetrics", json!({}), remaining()?, cancel)?;
                let viewport = &metrics["visualViewport"];
                let scale = viewport["scale"].as_f64().unwrap_or(1.);
                if !scale.is_finite() || scale <= 0. {
                    return Err(Error::new("browser_screenshot_invalid"));
                }
                // Source CRPage.takeScreenshot encloses the viewport rectangle
                // at its visual viewport offset, including page zoom.
                (
                    json!({"x":viewport["pageX"].as_f64().unwrap_or(0.),"y":viewport["pageY"].as_f64().unwrap_or(0.),"width":(self.width as f64/scale).ceil(),"height":(self.height as f64/scale).ceil(),"scale":scale}),
                    true,
                )
            };
            let response = self.screenshot_call(
                "Page.captureScreenshot",
                json!({"format":"png","clip":clip,"captureBeyondViewport":!fits}),
                remaining()?,
                cancel,
            )?;
            STANDARD
                .decode(
                    response["data"]
                        .as_str()
                        .ok_or_else(|| Error::new("browser_screenshot_empty"))?,
                )
                .map_err(|_| Error::new("browser_screenshot_invalid"))
        })();
        let cleanup = Cancellation::default();
        for world in prepared {
            let _ = self.screenshot_frame_eval(
                &world,
                "window.__pwCleanupScreenshot && window.__pwCleanupScreenshot()",
                Duration::from_secs(1),
                &cleanup,
            );
        }
        operation
    }
    fn screenshot_call(
        &mut self,
        method: &str,
        params: serde_json::Value,
        timeout: Duration,
        cancel: &Cancellation,
    ) -> Result<serde_json::Value> {
        let answer = self
            .cdp
            .call(method, params, Some(&self.session), cancel, timeout);
        if answer.as_ref().is_err_and(|error| {
            matches!(
                error.code.as_str(),
                "BrowserActionCancelled" | "browser_timeout"
            )
        }) {
            self.interrupt_owned_runtimes();
        }
        answer
    }
}
