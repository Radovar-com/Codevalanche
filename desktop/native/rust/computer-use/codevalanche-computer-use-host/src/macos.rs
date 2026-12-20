use std::collections::{BTreeMap, HashMap};
use std::process::Command;
use std::ptr::NonNull;
use std::sync::mpsc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine;
use block2::RcBlock;
use codevalanche_computer_use_protocol::{
    AccessibilityState, Application, ApplicationIdentity, CapabilitySnapshot, ComputerUseAction,
    ComputerUseError, ComputerUseErrorCode, ComputerUsePlatform, ControlTier, MouseButton,
    PermissionStatus, Rect, Screenshot, Target,
};
use objc2::rc::Retained;
use objc2::AnyThread;
use objc2_app_kit::{
    NSAccessibilityChildrenAttribute, NSAccessibilityFocusedUIElementAttribute,
    NSAccessibilityPressAction, NSAccessibilityRoleAttribute, NSAccessibilitySelectedTextAttribute,
    NSAccessibilityTitleAttribute, NSAccessibilityValueAttribute, NSApplicationActivationOptions,
    NSRunningApplication, NSWorkspace,
};
use objc2_application_services::{AXIsProcessTrusted, AXUIElement};
use objc2_core_foundation::{CFArray, CFMutableData, CFRetained, CFString, CFType, CGPoint};
use objc2_core_graphics::{
    CGEvent, CGEventField, CGEventFlags, CGEventSource, CGEventSourceStateID, CGEventTapLocation,
    CGEventType, CGImage, CGMouseButton, CGPreflightPostEventAccess,
    CGPreflightScreenCaptureAccess, CGScrollEventUnit,
};
use objc2_foundation::NSError;
use objc2_image_io::CGImageDestination;
use objc2_screen_capture_kit::{
    SCContentFilter, SCScreenshotManager, SCShareableContent, SCStreamConfiguration, SCWindow,
};
use sha2::{Digest, Sha256};

use crate::{BackendObservation, ComputerUseBackend};

const CALLBACK_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_AX_ELEMENTS: usize = 240;
const MAX_AX_DEPTH: usize = 8;

#[derive(Clone, Debug, PartialEq)]
pub struct MacTargetIdentity {
    pub bundle_id: String,
    pub process_id: i32,
    pub window_id: u32,
}

impl MacTargetIdentity {
    pub fn verify(&self, actual: &Self) -> Result<(), ComputerUseError> {
        if self == actual {
            return Ok(());
        }
        Err(ComputerUseError::new(
            ComputerUseErrorCode::TargetChanged,
            "Computer Use refused a stale or substituted macOS window.",
            true,
        ))
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct MacCoordinateSpace {
    origin_x: f64,
    origin_y: f64,
    logical_width: f64,
    logical_height: f64,
    capture_scale: f64,
}

impl MacCoordinateSpace {
    pub fn new(
        origin_x: f64,
        origin_y: f64,
        logical_width: f64,
        logical_height: f64,
        capture_scale: f64,
    ) -> Result<Self, ComputerUseError> {
        if !origin_x.is_finite()
            || !origin_y.is_finite()
            || !logical_width.is_finite()
            || !logical_height.is_finite()
            || !capture_scale.is_finite()
            || logical_width <= 0.0
            || logical_height <= 0.0
            || capture_scale <= 0.0
        {
            return Err(invalid_input("Invalid macOS capture coordinate space."));
        }
        Ok(Self {
            origin_x,
            origin_y,
            logical_width,
            logical_height,
            capture_scale,
        })
    }

    pub fn model_to_screen(&self, x: f64, y: f64) -> Result<(f64, f64), ComputerUseError> {
        let pixel_width = self.logical_width * self.capture_scale;
        let pixel_height = self.logical_height * self.capture_scale;
        if !x.is_finite()
            || !y.is_finite()
            || x < 0.0
            || y < 0.0
            || x > pixel_width
            || y > pixel_height
        {
            return Err(invalid_input(
                "Computer Use coordinates are outside the observed macOS window.",
            ));
        }
        Ok((
            self.origin_x + x / self.capture_scale,
            self.origin_y + y / self.capture_scale,
        ))
    }
}

pub fn validate_macos_key_chord(chord: &str) -> Result<(), ComputerUseError> {
    let normalized = chord
        .to_ascii_lowercase()
        .replace([' ', '-'], "")
        .replace("command", "cmd")
        .replace("control", "ctrl")
        .replace("option", "alt");
    let tokens = normalized
        .split('+')
        .filter(|token| !token.is_empty())
        .collect::<Vec<_>>();
    let has_cmd = tokens.contains(&"cmd");
    let denied = (has_cmd
        && tokens
            .iter()
            .any(|key| matches!(*key, "space" | "tab" | "q")))
        || (has_cmd && tokens.contains(&"ctrl") && tokens.contains(&"q"));
    if tokens.is_empty() || tokens.len() > 16 || denied {
        return Err(ComputerUseError::new(
            ComputerUseErrorCode::TargetDenied,
            "Computer Use refuses system-wide macOS shortcuts.",
            false,
        ));
    }
    Ok(())
}

#[derive(Clone)]
struct NativeWindow {
    window: Retained<SCWindow>,
    identity: MacTargetIdentity,
    target: Target,
}

#[derive(Clone)]
struct NativeApplication {
    bundle_id: String,
}

pub struct MacosBackend {
    next_id: u64,
    windows: HashMap<String, NativeWindow>,
    applications: HashMap<String, NativeApplication>,
    coordinate_spaces: HashMap<String, MacCoordinateSpace>,
    ax_elements: HashMap<(String, u32), CFRetained<AXUIElement>>,
}

impl MacosBackend {
    pub fn new() -> Result<Self, ComputerUseError> {
        Ok(Self {
            next_id: 1,
            windows: HashMap::new(),
            applications: HashMap::new(),
            coordinate_spaces: HashMap::new(),
            ax_elements: HashMap::new(),
        })
    }

    fn refresh(&mut self) -> Result<Vec<Application>, ComputerUseError> {
        let content = shareable_content()?;
        // SAFETY: The retained SCShareableContent is alive and ScreenCaptureKit returns a retained array of SCWindow objects through the typed binding.
        let windows = unsafe { content.windows() };
        // SAFETY: AXIsProcessTrusted takes no pointers and only queries the current process accessibility permission.
        let accessibility = unsafe { AXIsProcessTrusted() };
        let mut grouped: BTreeMap<String, Application> = BTreeMap::new();
        let mut native_windows = HashMap::new();
        let mut native_apps = HashMap::new();

        for window in windows.iter() {
            // SAFETY: Each SCWindow is retained by the live enumeration array; these are synchronous scalar property queries.
            let on_screen = unsafe { window.isOnScreen() || window.isActive() };
            // SAFETY: The retained SCWindow remains alive for this synchronous scalar property query.
            if !on_screen || unsafe { window.windowLayer() } != 0 {
                continue;
            }
            // SAFETY: The retained SCWindow remains alive; the binding returns an owned reference to the optional application.
            let Some(owner) = (unsafe { window.owningApplication() }) else {
                continue;
            };
            // SAFETY: The application is retained locally and processID is a synchronous scalar property query.
            let process_id = unsafe { owner.processID() };
            if process_id <= 0 {
                continue;
            }
            // SAFETY: The retained application remains alive; the typed NSString result is copied into a Rust String before release.
            let bundle_id = unsafe { owner.bundleIdentifier() }.to_string();
            if bundle_id.trim().is_empty() {
                continue;
            }
            // SAFETY: The retained SCWindow is alive and frame returns the CGRect value without retaining caller memory.
            let frame = unsafe { window.frame() };
            if frame.size.width <= 1.0 || frame.size.height <= 1.0 {
                continue;
            }
            let running = NSRunningApplication::runningApplicationWithProcessIdentifier(process_id);
            let executable = running
                .as_ref()
                .and_then(|app| app.executableURL())
                .and_then(|url| url.path())
                .map(|path| path.to_string())
                .unwrap_or_else(|| bundle_id.clone());
            let digest = hex_digest(executable.as_bytes());
            let app_id = format!("mac-app-{}", &hex_digest(bundle_id.as_bytes())[..24]);
            // SAFETY: The retained SCWindow is alive and windowID is a synchronous scalar property query.
            let window_id = unsafe { window.windowID() };
            let target_id = format!("mac-window-{process_id}-{window_id}");
            // SAFETY: The retained SCWindow is alive and the optional NSString title is copied before its retained reference is released.
            let title = unsafe { window.title() }.map(|title| title.to_string());
            let tier = if accessibility {
                ControlTier::Full
            } else {
                ControlTier::ViewOnly
            };
            let target = Target {
                id: target_id.clone(),
                app_id: app_id.clone(),
                title,
                bounds: Rect {
                    x: frame.origin.x,
                    y: frame.origin.y,
                    width: frame.size.width,
                    height: frame.size.height,
                },
                scale_factor: 1.0,
                control_tier: tier,
            };
            let identity = MacTargetIdentity {
                bundle_id: bundle_id.clone(),
                process_id,
                window_id,
            };
            native_windows.insert(
                target_id.clone(),
                NativeWindow {
                    window,
                    identity,
                    target: target.clone(),
                },
            );
            native_apps.insert(
                app_id.clone(),
                NativeApplication {
                    bundle_id: bundle_id.clone(),
                },
            );
            grouped
                .entry(app_id.clone())
                .or_insert_with(|| Application {
                    id: app_id,
                    identity: ApplicationIdentity {
                        canonical_id: bundle_id,
                        digest,
                    },
                    // SAFETY: The retained application is alive and its typed NSString result is copied into owned Rust storage.
                    display_name: unsafe { owner.applicationName() }.to_string(),
                    is_running: true,
                    windows: Vec::new(),
                })
                .windows
                .push(target);
        }
        self.windows = native_windows;
        self.applications = native_apps;
        Ok(grouped.into_values().collect())
    }

    fn native_window(&self, target: &Target) -> Result<NativeWindow, ComputerUseError> {
        let native = self
            .windows
            .get(&target.id)
            .cloned()
            .ok_or_else(target_not_found)?;
        if native.target.app_id != target.app_id || native.target.bounds != target.bounds {
            return Err(target_changed());
        }
        verify_live_identity(&native.identity)?;
        Ok(native)
    }

    fn foreground(&self, native: &NativeWindow) -> Result<(), ComputerUseError> {
        let application = NSRunningApplication::runningApplicationWithProcessIdentifier(
            native.identity.process_id,
        )
        .ok_or_else(target_not_found)?;
        let _ = application.activateWithOptions(NSApplicationActivationOptions::ActivateAllWindows);
        std::thread::sleep(Duration::from_millis(35));
        let frontmost = NSWorkspace::sharedWorkspace()
            .frontmostApplication()
            .map(|app| app.processIdentifier());
        if frontmost != Some(native.identity.process_id) {
            return Err(ComputerUseError::new(
                ComputerUseErrorCode::ForegroundMismatch,
                "Computer Use refused input because another macOS app owns the foreground.",
                true,
            ));
        }
        Ok(())
    }

    fn accessibility(&mut self, native: &NativeWindow) -> AccessibilityState {
        self.ax_elements
            .retain(|(target, _), _| target != &native.target.id);
        // SAFETY: The process ID was returned by ScreenCaptureKit; AXUIElementCreateApplication returns an owned AX object, with later AX failures handled.
        let root = unsafe { AXUIElement::new_application(native.identity.process_id) };
        let mut lines = Vec::new();
        let mut index = 0_u32;
        walk_ax_tree(
            &root,
            &native.target.id,
            0,
            &mut index,
            &mut lines,
            &mut self.ax_elements,
        );
        // SAFETY: This is an immutable AppKit CFString constant, used only as the attribute name during the synchronous AX query.
        let focused = copy_ax_element(&root, unsafe {
            NSAccessibilityFocusedUIElementAttribute.as_ref()
        });
        let focused_element = focused.as_ref().map(|element| ax_summary(element));
        let selected_text = focused.as_ref().and_then(|element| {
            // SAFETY: This is an immutable AppKit CFString constant, used only as the attribute name during the synchronous AX query.
            copy_ax_string(element, unsafe {
                NSAccessibilitySelectedTextAttribute.as_ref()
            })
        });
        AccessibilityState {
            tree: lines.join("\n"),
            focused_element,
            selected_text,
        }
    }

    fn coordinate_space(&self, target: &Target) -> Result<MacCoordinateSpace, ComputerUseError> {
        self.coordinate_spaces
            .get(&target.id)
            .copied()
            .ok_or_else(|| {
                ComputerUseError::new(
                    ComputerUseErrorCode::ObservationStale,
                    "Observe the macOS window before sending coordinates.",
                    true,
                )
            })
    }
}

impl ComputerUseBackend for MacosBackend {
    fn capabilities(&self) -> Result<CapabilitySnapshot, ComputerUseError> {
        let capture = CGPreflightScreenCaptureAccess();
        // SAFETY: AXIsProcessTrusted takes no pointers and only queries the current process accessibility permission.
        let accessibility = unsafe { AXIsProcessTrusted() };
        let input = CGPreflightPostEventAccess() && accessibility;
        Ok(CapabilitySnapshot {
            platform: ComputerUsePlatform::Macos,
            capture,
            accessibility,
            input,
            global_escape: true,
            screen_recording_permission: if capture {
                PermissionStatus::Granted
            } else {
                PermissionStatus::Denied
            },
            accessibility_permission: if accessibility {
                PermissionStatus::Granted
            } else {
                PermissionStatus::Denied
            },
        })
    }

    fn list_apps(&mut self) -> Result<Vec<Application>, ComputerUseError> {
        self.refresh()
    }

    fn list_windows(&mut self, app_id: Option<&str>) -> Result<Vec<Target>, ComputerUseError> {
        let applications = self.refresh()?;
        Ok(applications
            .into_iter()
            .filter(|app| app_id.is_none_or(|expected| app.id == expected))
            .flat_map(|app| app.windows)
            .collect())
    }

    fn launch_app(&mut self, app_id: &str) -> Result<(), ComputerUseError> {
        if self.applications.is_empty() {
            let _ = self.refresh()?;
        }
        let bundle_id = self
            .applications
            .get(app_id)
            .map(|app| app.bundle_id.clone())
            .ok_or_else(target_not_found)?;
        let status = Command::new("/usr/bin/open")
            .args(["-b", bundle_id.as_str()])
            .status()
            .map_err(|_| input_failed("macOS could not launch the approved application."))?;
        if !status.success() {
            return Err(input_failed(
                "macOS refused to launch the approved application.",
            ));
        }
        Ok(())
    }

    fn observe(&mut self, target: &Target) -> Result<BackendObservation, ComputerUseError> {
        if !CGPreflightScreenCaptureAccess() {
            return Err(permission_required(
                "Screen Recording permission is required.",
            ));
        }
        let native = self.native_window(target)?;
        let captured = capture_window(&native.window)?;
        let scale = f64::from(captured.width) / target.bounds.width;
        let space = MacCoordinateSpace::new(
            target.bounds.x,
            target.bounds.y,
            target.bounds.width,
            target.bounds.height,
            scale,
        )?;
        self.coordinate_spaces.insert(target.id.clone(), space);
        let accessibility = self.accessibility(&native);
        let screenshot_id = self.next_id;
        self.next_id = self.next_id.saturating_add(1);
        Ok(BackendObservation {
            captured_at_ms: now_ms(),
            screenshot: Some(Screenshot {
                id: format!("mac-shot-{screenshot_id}"),
                mime_type: "image/png".into(),
                data_base64: base64::engine::general_purpose::STANDARD.encode(captured.png),
                width: captured.width,
                height: captured.height,
                origin_x: target.bounds.x,
                origin_y: target.bounds.y,
                scale_factor: scale,
            }),
            accessibility: Some(accessibility),
        })
    }

    fn preflight_keys(&self, _target: &Target, keys: &[String]) -> Result<(), ComputerUseError> {
        validate_macos_key_chord(&keys.join("+"))
    }

    fn act(&mut self, target: &Target, action: &ComputerUseAction) -> Result<(), ComputerUseError> {
        enforce_control_tier(target.control_tier, action)?;
        let native = self.native_window(target)?;
        match action {
            ComputerUseAction::Invoke { element_index } => {
                let element = self
                    .ax_elements
                    .get(&(target.id.clone(), *element_index))
                    .ok_or_else(target_not_found)?;
                // SAFETY: The stored AX element is retained and NSAccessibilityPressAction is an immutable CFString action constant; AX reports any stale-element error.
                let error = unsafe { element.perform_action(NSAccessibilityPressAction.as_ref()) };
                if error.0 != 0 {
                    return Err(input_failed("The macOS accessibility action failed."));
                }
                Ok(())
            }
            ComputerUseAction::SetValue {
                element_index,
                value,
            } => {
                let element = self
                    .ax_elements
                    .get(&(target.id.clone(), *element_index))
                    .ok_or_else(target_not_found)?;
                let value = CFString::from_str(value);
                // SAFETY: The AX element and CFString value remain alive for the synchronous call, and the attribute name is the immutable AppKit CFString constant.
                let error = unsafe {
                    element
                        .set_attribute_value(NSAccessibilityValueAttribute.as_ref(), value.as_ref())
                };
                if error.0 != 0 {
                    return Err(input_failed("The macOS accessibility value action failed."));
                }
                Ok(())
            }
            ComputerUseAction::Click {
                x,
                y,
                button,
                count,
            } => {
                self.foreground(&native)?;
                let point = self.coordinate_space(target)?.model_to_screen(*x, *y)?;
                send_click(point, *button, *count)
            }
            ComputerUseAction::Type { text } => {
                self.foreground(&native)?;
                send_unicode(text)
            }
            ComputerUseAction::Press { keys } => {
                self.foreground(&native)?;
                validate_macos_key_chord(&keys.join("+"))?;
                send_key_chord(keys)
            }
            ComputerUseAction::Scroll {
                x,
                y,
                delta_x,
                delta_y,
            } => {
                self.foreground(&native)?;
                let point = self.coordinate_space(target)?.model_to_screen(*x, *y)?;
                move_pointer(point)?;
                send_scroll(*delta_x, *delta_y)
            }
            ComputerUseAction::Drag {
                from_x,
                from_y,
                to_x,
                to_y,
            } => {
                self.foreground(&native)?;
                let space = self.coordinate_space(target)?;
                send_drag(
                    space.model_to_screen(*from_x, *from_y)?,
                    space.model_to_screen(*to_x, *to_y)?,
                )
            }
        }
    }

    fn release_inputs(&mut self) {
        let source = CGEventSource::new(CGEventSourceStateID::HIDSystemState);
        for (event_type, button) in [
            (CGEventType::LeftMouseUp, CGMouseButton::Left),
            (CGEventType::RightMouseUp, CGMouseButton::Right),
            (CGEventType::OtherMouseUp, CGMouseButton::Center),
        ] {
            if let Some(event) = CGEvent::new_mouse_event(
                source.as_deref(),
                event_type,
                CGPoint { x: 0.0, y: 0.0 },
                button,
            ) {
                CGEvent::post(CGEventTapLocation::HIDEventTap, Some(&event));
            }
        }
    }

    fn emergency_stop_requested(&self) -> bool {
        CGEventSource::key_state(CGEventSourceStateID::HIDSystemState, 53)
    }
}

struct CapturedWindow {
    png: Vec<u8>,
    width: u32,
    height: u32,
}

fn shareable_content() -> Result<Retained<SCShareableContent>, ComputerUseError> {
    let (sender, receiver) = mpsc::sync_channel::<usize>(1);
    let block = RcBlock::new(
        move |content: *mut SCShareableContent, _error: *mut NSError| {
            // SAFETY: The ScreenCaptureKit completion callback supplies a live optional SCShareableContent; retain acquires an owned reference before the callback returns.
            let retained = unsafe { Retained::retain(content) };
            let raw = retained
                .map(Retained::into_raw)
                .map(|ptr| ptr as usize)
                .unwrap_or(0);
            let _ = sender.send(raw);
        },
    );
    // SAFETY: The completion block has the exact ScreenCaptureKit callback signature and is copied by the asynchronous framework for its callback lifetime.
    unsafe {
        SCShareableContent::getShareableContentExcludingDesktopWindows_onScreenWindowsOnly_completionHandler(
            true,
            false,
            &block,
        );
    }
    let raw = receiver
        .recv_timeout(CALLBACK_TIMEOUT)
        .map_err(|_| capture_failed("ScreenCaptureKit content enumeration timed out."))?;
    let pointer = raw as *mut SCShareableContent;
    // SAFETY: The pointer is either null or the single +1 retained reference transferred by the completion callback; from_raw adopts that ownership exactly once.
    unsafe { Retained::from_raw(pointer) }
        .ok_or_else(|| capture_failed("ScreenCaptureKit content enumeration failed."))
}

#[expect(
    clippy::cast_possible_truncation,
    reason = "ScreenCaptureKit pixel dimensions are deliberately rounded from its CGRect and scale properties."
)]
fn capture_window(window: &SCWindow) -> Result<CapturedWindow, ComputerUseError> {
    // SAFETY: The borrowed SCWindow remains alive throughout this synchronous property query.
    let frame = unsafe { window.frame() };
    // SAFETY: The allocated filter is initialized with a live SCWindow; the initializer returns an owned filter retained through capture.
    let filter = unsafe {
        SCContentFilter::initWithDesktopIndependentWindow(SCContentFilter::alloc(), window)
    };
    // SAFETY: The owned content filter remains alive for the scalar pointPixelScale query.
    let scale = f64::from(unsafe { filter.pointPixelScale() }).max(1.0);
    // SAFETY: SCStreamConfiguration has a valid default initializer returning a retained object.
    let configuration = unsafe { SCStreamConfiguration::new() };
    // SAFETY: The retained configuration is alive, dimensions are scalar values, and the setters retain no borrowed Rust memory.
    unsafe {
        configuration.setWidth((frame.size.width * scale).round().max(1.0) as usize);
        configuration.setHeight((frame.size.height * scale).round().max(1.0) as usize);
        configuration.setShowsCursor(true);
    }
    let (sender, receiver) = mpsc::sync_channel::<usize>(1);
    let block = RcBlock::new(move |image: *mut CGImage, _error: *mut NSError| {
        // SAFETY: ScreenCaptureKit supplies a live optional CGImage for the callback; retain takes a +1 reference before that callback returns.
        let retained = NonNull::new(image).map(|pointer| unsafe { CFRetained::retain(pointer) });
        let raw = retained
            .map(CFRetained::into_raw)
            .map(NonNull::as_ptr)
            .map(|ptr| ptr as usize)
            .unwrap_or(0);
        let _ = sender.send(raw);
    });
    // SAFETY: Filter and configuration are retained for invocation; ScreenCaptureKit copies the correctly typed completion block for asynchronous execution.
    unsafe {
        SCScreenshotManager::captureImageWithFilter_configuration_completionHandler(
            &filter,
            &configuration,
            Some(&block),
        );
    }
    let raw = receiver
        .recv_timeout(CALLBACK_TIMEOUT)
        .map_err(|_| capture_failed("ScreenCaptureKit window capture timed out."))?;
    let pointer = NonNull::new(raw as *mut CGImage)
        .ok_or_else(|| capture_failed("ScreenCaptureKit returned no window image."))?;
    // SAFETY: The non-null pointer is the unique +1 CGImage reference transferred by the callback; from_raw adopts it once.
    let image = unsafe { CFRetained::from_raw(pointer) };
    let width = u32::try_from(CGImage::width(Some(&image)))
        .map_err(|_| capture_failed("macOS screenshot width exceeds protocol capacity."))?;
    let height = u32::try_from(CGImage::height(Some(&image)))
        .map_err(|_| capture_failed("macOS screenshot height exceeds protocol capacity."))?;
    let png = encode_png(&image)?;
    Ok(CapturedWindow { png, width, height })
}

fn encode_png(image: &CGImage) -> Result<Vec<u8>, ComputerUseError> {
    let data = CFMutableData::new(None, 0)
        .ok_or_else(|| capture_failed("Could not allocate macOS screenshot output."))?;
    let png_type = CFString::from_static_str("public.png");
    // SAFETY: The mutable CFData and PNG type remain alive while the encoder uses them; one image is declared and subsequently supplied.
    let destination = unsafe { CGImageDestination::with_data(&data, &png_type, 1, None) }
        .ok_or_else(|| capture_failed("Could not create the macOS PNG encoder."))?;
    // SAFETY: The retained destination and image remain alive during both calls; finalization completes encoding before the backing CFData is read.
    unsafe {
        destination.add_image(image, None);
        if !destination.finalize() {
            return Err(capture_failed(
                "Could not finalize the macOS PNG screenshot.",
            ));
        }
    }
    Ok(data.to_vec())
}

fn verify_live_identity(expected: &MacTargetIdentity) -> Result<(), ComputerUseError> {
    let content = shareable_content()?;
    // SAFETY: The retained shareable-content object is alive and the binding returns a retained array of typed SCWindow objects.
    for window in unsafe { content.windows() }.iter() {
        // SAFETY: The retained SCWindow stays alive throughout this synchronous scalar property query.
        if unsafe { window.windowID() } != expected.window_id {
            continue;
        }
        // SAFETY: The retained SCWindow stays alive; the binding returns an owned optional application reference.
        let Some(owner) = (unsafe { window.owningApplication() }) else {
            break;
        };
        let actual = MacTargetIdentity {
            // SAFETY: The retained application stays alive and its typed NSString is copied into Rust storage.
            bundle_id: unsafe { owner.bundleIdentifier() }.to_string(),
            // SAFETY: The retained application stays alive for this synchronous scalar property query.
            process_id: unsafe { owner.processID() },
            // SAFETY: The retained SCWindow stays alive for this synchronous scalar property query.
            window_id: unsafe { window.windowID() },
        };
        return expected.verify(&actual);
    }
    Err(target_changed())
}

fn copy_ax_value(element: &AXUIElement, attribute: &CFString) -> Option<CFRetained<CFType>> {
    let mut raw: *const CFType = std::ptr::null();
    let output = NonNull::from(&mut raw);
    // SAFETY: The AX element and attribute are live, and output points to a writable local CFType pointer; the Copy API returns an owned +1 reference on success.
    let error = unsafe { element.copy_attribute_value(attribute, output) };
    if error.0 != 0 {
        return None;
    }
    // SAFETY: A successful AX Copy call returned this non-null +1 CF object reference; from_raw adopts it exactly once.
    NonNull::new(raw as *mut CFType).map(|pointer| unsafe { CFRetained::from_raw(pointer) })
}

fn copy_ax_string(element: &AXUIElement, attribute: &CFString) -> Option<String> {
    copy_ax_value(element, attribute)
        .and_then(|value| value.downcast::<CFString>().ok())
        .map(|value| value.to_string())
}

fn copy_ax_element(element: &AXUIElement, attribute: &CFString) -> Option<CFRetained<AXUIElement>> {
    copy_ax_value(element, attribute).and_then(|value| value.downcast::<AXUIElement>().ok())
}

fn ax_summary(element: &AXUIElement) -> String {
    // SAFETY: NSAccessibilityRoleAttribute is an immutable AppKit CFString constant used for the synchronous attribute query.
    let role = copy_ax_string(element, unsafe { NSAccessibilityRoleAttribute.as_ref() })
        .unwrap_or_else(|| "AXElement".into());
    // SAFETY: NSAccessibilityTitleAttribute is an immutable AppKit CFString constant used for the synchronous attribute query.
    let title = copy_ax_string(element, unsafe { NSAccessibilityTitleAttribute.as_ref() })
        // SAFETY: NSAccessibilityValueAttribute is an immutable AppKit CFString constant used for the synchronous attribute query.
        .or_else(|| copy_ax_string(element, unsafe { NSAccessibilityValueAttribute.as_ref() }))
        .unwrap_or_default();
    if title.is_empty() {
        role
    } else {
        format!("{role} {title}")
    }
}

fn walk_ax_tree(
    element: &CFRetained<AXUIElement>,
    target_id: &str,
    depth: usize,
    next_index: &mut u32,
    lines: &mut Vec<String>,
    elements: &mut HashMap<(String, u32), CFRetained<AXUIElement>>,
) {
    if depth > MAX_AX_DEPTH || elements.len() >= MAX_AX_ELEMENTS {
        return;
    }
    let index = *next_index;
    *next_index = next_index.saturating_add(1);
    lines.push(format!(
        "{}{} [index={index}]",
        "  ".repeat(depth),
        ax_summary(element)
    ));
    elements.insert((target_id.to_owned(), index), element.clone());
    // SAFETY: NSAccessibilityChildrenAttribute is an immutable AppKit CFString constant used for the synchronous attribute query.
    let Some(children) = copy_ax_value(element, unsafe {
        NSAccessibilityChildrenAttribute.as_ref()
    })
    .and_then(|value| value.downcast::<CFArray>().ok()) else {
        return;
    };
    for offset in 0..children.count().max(0) as usize {
        if elements.len() >= MAX_AX_ELEMENTS {
            break;
        }
        // SAFETY: The index ranges from zero to the live CFArray count exclusively, so value_at_index receives an in-bounds CFIndex.
        let raw = unsafe { children.value_at_index(offset as isize) } as *mut CFType;
        let Some(pointer) = NonNull::new(raw) else {
            continue;
        };
        // SAFETY: AXChildren is an array of CF objects retained by the live CFArray; retain obtains a separate +1 reference before downcasting/traversing.
        let value = unsafe { CFRetained::<CFType>::retain(pointer) };
        let Ok(child) = value.downcast::<AXUIElement>() else {
            continue;
        };
        walk_ax_tree(&child, target_id, depth + 1, next_index, lines, elements);
    }
}

fn enforce_control_tier(
    tier: ControlTier,
    action: &ComputerUseAction,
) -> Result<(), ComputerUseError> {
    let permitted = match tier {
        ControlTier::Full => true,
        ControlTier::ClickOnly => matches!(
            action,
            ComputerUseAction::Click { .. }
                | ComputerUseAction::Scroll { .. }
                | ComputerUseAction::Drag { .. }
                | ComputerUseAction::Invoke { .. }
        ),
        ControlTier::ViewOnly | ControlTier::Denied => false,
    };
    if permitted {
        Ok(())
    } else {
        Err(ComputerUseError::new(
            ComputerUseErrorCode::TargetDenied,
            "This application control tier does not permit the requested action.",
            false,
        ))
    }
}

fn event_source() -> Result<CFRetained<CGEventSource>, ComputerUseError> {
    CGEventSource::new(CGEventSourceStateID::HIDSystemState)
        .ok_or_else(|| input_failed("Could not create a macOS input source."))
}

fn move_pointer(point: (f64, f64)) -> Result<(), ComputerUseError> {
    let source = event_source()?;
    let event = CGEvent::new_mouse_event(
        Some(&source),
        CGEventType::MouseMoved,
        CGPoint {
            x: point.0,
            y: point.1,
        },
        CGMouseButton::Left,
    )
    .ok_or_else(|| input_failed("Could not create a macOS pointer event."))?;
    CGEvent::post(CGEventTapLocation::HIDEventTap, Some(&event));
    Ok(())
}

fn send_click(point: (f64, f64), button: MouseButton, count: u8) -> Result<(), ComputerUseError> {
    let source = event_source()?;
    let (down, up, native_button) = match button {
        MouseButton::Left => (
            CGEventType::LeftMouseDown,
            CGEventType::LeftMouseUp,
            CGMouseButton::Left,
        ),
        MouseButton::Right => (
            CGEventType::RightMouseDown,
            CGEventType::RightMouseUp,
            CGMouseButton::Right,
        ),
        MouseButton::Middle => (
            CGEventType::OtherMouseDown,
            CGEventType::OtherMouseUp,
            CGMouseButton::Center,
        ),
    };
    for click in 1..=count {
        for event_type in [down, up] {
            let event = CGEvent::new_mouse_event(
                Some(&source),
                event_type,
                CGPoint {
                    x: point.0,
                    y: point.1,
                },
                native_button,
            )
            .ok_or_else(|| input_failed("Could not create a macOS click event."))?;
            CGEvent::set_integer_value_field(
                Some(&event),
                CGEventField::MouseEventClickState,
                i64::from(click),
            );
            CGEvent::post(CGEventTapLocation::HIDEventTap, Some(&event));
        }
    }
    Ok(())
}

fn send_drag(start: (f64, f64), end: (f64, f64)) -> Result<(), ComputerUseError> {
    let source = event_source()?;
    for (event_type, point) in [
        (CGEventType::LeftMouseDown, start),
        (CGEventType::LeftMouseDragged, end),
        (CGEventType::LeftMouseUp, end),
    ] {
        let event = CGEvent::new_mouse_event(
            Some(&source),
            event_type,
            CGPoint {
                x: point.0,
                y: point.1,
            },
            CGMouseButton::Left,
        )
        .ok_or_else(|| input_failed("Could not create a macOS drag event."))?;
        CGEvent::post(CGEventTapLocation::HIDEventTap, Some(&event));
    }
    Ok(())
}

#[expect(
    clippy::cast_possible_truncation,
    reason = "CoreGraphics accepts i32 scroll units; round deliberately quantizes the requested pixel deltas."
)]
fn send_scroll(delta_x: f64, delta_y: f64) -> Result<(), ComputerUseError> {
    let source = event_source()?;
    let event = CGEvent::new_scroll_wheel_event2(
        Some(&source),
        CGScrollEventUnit::Pixel,
        2,
        delta_y.round() as i32,
        delta_x.round() as i32,
        0,
    )
    .ok_or_else(|| input_failed("Could not create a macOS scroll event."))?;
    CGEvent::post(CGEventTapLocation::HIDEventTap, Some(&event));
    Ok(())
}

fn send_unicode(text: &str) -> Result<(), ComputerUseError> {
    let source = event_source()?;
    let utf16 = text.encode_utf16().collect::<Vec<_>>();
    for chunk in utf16.chunks(20) {
        for key_down in [true, false] {
            let event = CGEvent::new_keyboard_event(Some(&source), 0, key_down)
                .ok_or_else(|| input_failed("Could not create a macOS text event."))?;
            // SAFETY: chunk is a live slice of at most 20 UTF-16 units, the supplied length matches it, and CoreGraphics copies the units into the retained event.
            unsafe {
                CGEvent::keyboard_set_unicode_string(
                    Some(&event),
                    chunk.len() as u64,
                    chunk.as_ptr(),
                )
            };
            CGEvent::post(CGEventTapLocation::HIDEventTap, Some(&event));
        }
    }
    Ok(())
}

fn send_key_chord(keys: &[String]) -> Result<(), ComputerUseError> {
    let source = event_source()?;
    let mut flags = CGEventFlags::empty();
    let mut key_code = None;
    for key in keys {
        match key.to_ascii_lowercase().as_str() {
            "cmd" | "command" | "meta" => flags.insert(CGEventFlags::MaskCommand),
            "ctrl" | "control" => flags.insert(CGEventFlags::MaskControl),
            "alt" | "option" => flags.insert(CGEventFlags::MaskAlternate),
            "shift" => flags.insert(CGEventFlags::MaskShift),
            other => key_code = mac_key_code(other),
        }
    }
    let key_code = key_code.ok_or_else(|| invalid_input("Unsupported macOS key chord."))?;
    for key_down in [true, false] {
        let event = CGEvent::new_keyboard_event(Some(&source), key_code, key_down)
            .ok_or_else(|| input_failed("Could not create a macOS key event."))?;
        CGEvent::set_flags(Some(&event), flags);
        CGEvent::post(CGEventTapLocation::HIDEventTap, Some(&event));
    }
    Ok(())
}

#[path = "macos_keys.rs"]
mod macos_keys;
use macos_keys::mac_key_code;

fn hex_digest(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or_default()
}

fn invalid_input(message: &str) -> ComputerUseError {
    ComputerUseError::new(ComputerUseErrorCode::RequestInvalid, message, false)
}

fn target_not_found() -> ComputerUseError {
    ComputerUseError::new(
        ComputerUseErrorCode::TargetNotFound,
        "The approved macOS application window no longer exists.",
        true,
    )
}

fn target_changed() -> ComputerUseError {
    ComputerUseError::new(
        ComputerUseErrorCode::TargetChanged,
        "The approved macOS application window changed identity.",
        true,
    )
}

fn capture_failed(message: &str) -> ComputerUseError {
    ComputerUseError::new(ComputerUseErrorCode::CaptureFailed, message, true)
}

fn input_failed(message: &str) -> ComputerUseError {
    ComputerUseError::new(ComputerUseErrorCode::InputFailed, message, true)
}

fn permission_required(message: &str) -> ComputerUseError {
    ComputerUseError::new(ComputerUseErrorCode::PermissionRequired, message, false)
}
