//! Identity of the Windows binaries compiled into this application.
//! Keep installer pins, activation pointers and the local terminal in sync.
pub use codevalanche_platform::{WINDOWS_ARM64 as ARM64, WINDOWS_PACKS_SUPPORTED as SUPPORTED, WINDOWS_PACKAGE_ARCH as ARCH};
pub const CODEX: &str = if ARM64 { "codex-cli-win32-arm64" } else { "codex-cli-win32-x64" };
pub const LLAMA: &str = if ARM64 { "llama-cpp-cpu-arm64" } else { "llama-cpp-vulkan-x64" };
pub const CODEX_POINTER: &str = if ARM64 {
    "runtime-packs/active-codex-cli-win32-arm64.json"
} else {
    "runtime-packs/active-codex-cli-win32-x64.json"
};
pub const LLAMA_POINTER: &str = if ARM64 {
    "runtime-packs/active-llama-cpp-cpu-arm64.json"
} else {
    "runtime-packs/active-llama-cpp-vulkan-x64.json"
};
#[cfg(not(target_os = "linux"))]
pub const CODEX_SHA256: &str = if ARM64 {
    "91307bba889f5bf6238267f148651dfc4cc980fee966aafb48eb5f7f8a3ab61a"
} else {
    "70bcb05f9bf1a4e7306edd0cd1b57d02af3267ad02a34b26f45c8c4bb20a3301"
};
/// Linux x86_64: the SHA-256 of the bundled `bin/codex` the Linux build staged
/// from the lockfile-pinned `@openai/codex-linux-x64` package
/// (scripts/prepare-codevalanche-codex-cli-package-linux.mjs), compiled in by
/// scripts/build-codevalanche-desktop-tauri-linux.mjs. A shell built without
/// it has an empty pin, which no file matches: the bundled Codex is refused.
#[cfg(target_os = "linux")]
pub const CODEX_SHA256: &str = match option_env!("CODEVALANCHE_LINUX_CODEX_SHA256") {
    Some(pin) => pin,
    None => "",
};
/// Whether this build may run the Codex shipped in its own resources folder.
pub const BUNDLED_CODEX_SUPPORTED: bool = SUPPORTED || (LINUX_X64 && !CODEX_SHA256.is_empty());
const LINUX_X64: bool = cfg!(all(target_os = "linux", target_arch = "x86_64"));
/// The bundled Codex entrypoint, relative to the packaged `resources/` root.
pub const CODEX_BUNDLED_ENTRY: &str = if codevalanche_platform::WINDOWS {
    "runtime/codex-cli/bin/codex.exe"
} else {
    "runtime/codex-cli/bin/codex"
};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_bundled_codex_entry_and_pin_match_the_build_platform() {
        if codevalanche_platform::WINDOWS {
            assert_eq!(CODEX_BUNDLED_ENTRY, "runtime/codex-cli/bin/codex.exe");
            assert_eq!(BUNDLED_CODEX_SUPPORTED, SUPPORTED);
        } else {
            assert_eq!(CODEX_BUNDLED_ENTRY, "runtime/codex-cli/bin/codex");
        }
        // A Linux build without its pin bundles no Codex; with one, the pin is a SHA-256.
        if LINUX_X64 {
            assert_eq!(BUNDLED_CODEX_SUPPORTED, !CODEX_SHA256.is_empty());
        }
        if BUNDLED_CODEX_SUPPORTED {
            assert_eq!(CODEX_SHA256.len(), 64);
            assert!(CODEX_SHA256.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)));
        }
    }
}
