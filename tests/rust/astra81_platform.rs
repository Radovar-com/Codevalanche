use codevalanche_platform_tests::{DesktopPlatform, PlatformAdapter};

#[test]
fn binary_names_and_secret_custody_are_selected_without_host_assumptions() {
    assert_eq!(DesktopPlatform::Windows.executable_name("node"), "node.exe");
    assert_eq!(DesktopPlatform::MacOs.executable_name("node"), "node");
    assert_eq!(DesktopPlatform::Other.executable_name("node"), "node");
    assert_eq!(DesktopPlatform::Windows.require_secret_custody(), Ok(()));
    assert_eq!(DesktopPlatform::MacOs.require_secret_custody(), Ok(()));
    assert_eq!(DesktopPlatform::Linux.require_secret_custody(), Ok(()));
    assert_eq!(
        DesktopPlatform::Other.require_secret_custody(),
        Err("encryption_unavailable")
    );
}

#[test]
fn current_platform_matches_the_compilation_target() {
    let expected = if cfg!(windows) {
        DesktopPlatform::Windows
    } else if cfg!(target_os = "macos") {
        DesktopPlatform::MacOs
    } else if cfg!(target_os = "linux") {
        DesktopPlatform::Linux
    } else {
        DesktopPlatform::Other
    };
    assert_eq!(DesktopPlatform::current(), expected);
}
