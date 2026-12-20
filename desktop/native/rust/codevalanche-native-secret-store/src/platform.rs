//! Platform selection for credential custody.
pub mod secrets;
pub enum DesktopPlatform {Windows,MacOs,Linux,Other}
impl DesktopPlatform {
    pub fn current()->Self {
        if cfg!(windows){Self::Windows} else if cfg!(target_os="macos"){Self::MacOs} else if cfg!(target_os="linux"){Self::Linux} else {Self::Other}
    }
}
pub struct PlatformAdapter;
impl PlatformAdapter {
    /// The same answer the shell gave when it compiled custody itself: every desktop OS has custody.
    pub fn require_secret_custody(platform:DesktopPlatform)->Result<(),()> {
        match platform {DesktopPlatform::Windows|DesktopPlatform::MacOs|DesktopPlatform::Linux=>Ok(()),DesktopPlatform::Other=>Err(())}
    }
}
