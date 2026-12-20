
    //! Not a fallback implementation — a refusal.
    //!
    //! There is no second, portable way to keep a PC awake here. On a
    //! non-Windows build the authority reports that it has no capability, and
    //! the product renders the setting as unavailable rather than pretending.

    use super::{HostCapabilities, LidCloseAction, PowerHold, PowerSource};

    pub const NAME: &str = "unsupported";

    pub fn capabilities() -> HostCapabilities {
        HostCapabilities {
            system_required_request: false,
            lid_policy_read: false,
        }
    }

    pub fn acquire(_reason: &str) -> Result<PowerHold, String> {
        Err("power_request_unsupported_platform".to_string())
    }

    pub fn release(_hold: &mut PowerHold) {}

    pub fn read_power_source() -> PowerSource {
        PowerSource::Unknown
    }

    pub fn read_lid_close_action() -> LidCloseAction {
        LidCloseAction::Unreadable
    }
