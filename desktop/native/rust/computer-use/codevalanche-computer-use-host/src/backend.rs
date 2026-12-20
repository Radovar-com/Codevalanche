use codevalanche_computer_use_protocol::{
    AccessibilityState, Application, CapabilitySnapshot, ComputerUseAction, ComputerUseError,
    ComputerUseErrorCode, ComputerUsePlatform, PermissionStatus, Screenshot, Target,
};

#[derive(Clone, Debug, PartialEq)]
pub struct BackendObservation {
    pub captured_at_ms: u64,
    pub screenshot: Option<Screenshot>,
    pub accessibility: Option<AccessibilityState>,
}

pub trait ComputerUseBackend {
    fn capabilities(&self) -> Result<CapabilitySnapshot, ComputerUseError>;
    fn list_apps(&mut self) -> Result<Vec<Application>, ComputerUseError>;
    fn list_windows(&mut self, app_id: Option<&str>) -> Result<Vec<Target>, ComputerUseError>;
    fn launch_app(&mut self, app_id: &str) -> Result<(), ComputerUseError>;
    /// Open an installed application by its Start-menu name, whether or not it
    /// is running. Returns the name of the entry that was opened. A backend
    /// that cannot do this says so instead of pretending.
    fn open_app(&mut self, _name: &str) -> Result<String, ComputerUseError> {
        Err(ComputerUseError::new(
            ComputerUseErrorCode::Unavailable,
            "Opening an application by name is not available on this computer. Ask the user to \
             open it, then call computer_list_apps again.",
            false,
        ))
    }
    fn observe(&mut self, target: &Target) -> Result<BackendObservation, ComputerUseError>;
    /// Reject unsupported later chords before an earlier action can take
    /// effect. Real input still needs to recheck the target at dispatch.
    fn preflight_keys(&self, _target: &Target, _keys: &[String]) -> Result<(), ComputerUseError> {
        Ok(())
    }
    /// Validate a field replacement without focusing a window or changing it.
    fn preflight_set_value(
        &self,
        _target: &Target,
        _element_index: u32,
        _value: &str,
    ) -> Result<(), ComputerUseError> {
        Ok(())
    }
    /// Validate typed text without focusing a window or changing the selection.
    fn preflight_text(&self, _target: &Target, _text: &str) -> Result<(), ComputerUseError> {
        Ok(())
    }
    fn act(&mut self, target: &Target, action: &ComputerUseAction) -> Result<(), ComputerUseError>;
    fn release_inputs(&mut self);
    /// Withdrawal is confirmed only after the owned inputs were reconciled.
    fn try_release_inputs(&mut self) -> Result<(), ComputerUseError> {
        self.release_inputs();
        Ok(())
    }
    fn emergency_stop_requested(&self) -> bool {
        false
    }
    /// CU-W07 (M-CU::UX05): a counter of the person's own key and button
    /// presses (never the host's own tagged input). `None` means this backend
    /// cannot tell, and the host does not pretend it can.
    fn human_input_epoch(&self) -> Option<u64> {
        None
    }
}

pub struct UnavailableBackend;

impl UnavailableBackend {
    pub fn new() -> Self {
        Self
    }
}

impl Default for UnavailableBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl ComputerUseBackend for UnavailableBackend {
    fn capabilities(&self) -> Result<CapabilitySnapshot, ComputerUseError> {
        Ok(CapabilitySnapshot {
            platform: current_platform(),
            capture: false,
            accessibility: false,
            input: false,
            global_escape: false,
            screen_recording_permission: if cfg!(target_os = "macos") {
                PermissionStatus::Unknown
            } else {
                PermissionStatus::NotRequired
            },
            accessibility_permission: PermissionStatus::Unknown,
        })
    }

    fn list_apps(&mut self) -> Result<Vec<Application>, ComputerUseError> {
        Ok(Vec::new())
    }

    fn list_windows(&mut self, _app_id: Option<&str>) -> Result<Vec<Target>, ComputerUseError> {
        Ok(Vec::new())
    }

    fn launch_app(&mut self, _app_id: &str) -> Result<(), ComputerUseError> {
        Err(unavailable())
    }

    fn observe(&mut self, _target: &Target) -> Result<BackendObservation, ComputerUseError> {
        Err(unavailable())
    }

    fn act(
        &mut self,
        _target: &Target,
        _action: &ComputerUseAction,
    ) -> Result<(), ComputerUseError> {
        Err(unavailable())
    }

    fn release_inputs(&mut self) {}
}

fn current_platform() -> ComputerUsePlatform {
    if cfg!(windows) {
        ComputerUsePlatform::Windows
    } else if cfg!(target_os = "macos") {
        ComputerUsePlatform::Macos
    } else {
        ComputerUsePlatform::Unsupported
    }
}

fn unavailable() -> ComputerUseError {
    ComputerUseError::new(
        ComputerUseErrorCode::Unavailable,
        "The native Computer Use backend is not available on this build.",
        false,
    )
}
