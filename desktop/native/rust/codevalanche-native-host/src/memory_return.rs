//! Memory freed after a rare, large response goes back to the operating system.
//!
//! The About page's notices are one multi-MiB file read, base64-encoded and
//! serialized on whichever worker took the request. glibc keeps those freed
//! buffers in each worker's arena: one helper measured 72 MiB PSS after ten
//! notices reads and 136 MiB after eight concurrent ones, until its idle exit.
//! The helper now uses one arena, and after such a response is written that
//! arena gives its free pages back (72 MiB -> 3 MiB in the same probe).
//!
//! The Studio state responses (1-4 MiB, frequent) are deliberately excluded:
//! returning their pages costs CPU on every request, and they reuse the same
//! buffers. Windows and macOS allocators already return blocks of this size,
//! so the release itself applies to Linux with glibc only.

const LARGE_LINE_BYTES: usize = 1024 * 1024;

/// A notices success line of 1 MiB or more, recognised by its envelope prefix
/// (`{"id":N,"status":"ok","result":"desktopThirdPartyNotices"`); the body is
/// never scanned, so text inside another response cannot match.
pub fn is_rare_large_response(line: &str) -> bool {
    const AFTER_ID: &str = ",\"status\":\"ok\",\"result\":\"desktopThirdPartyNotices\"";
    if line.len() < LARGE_LINE_BYTES {
        return false;
    }
    let Some(rest) = line.strip_prefix("{\"id\":") else {
        return false;
    };
    let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
    digits > 0 && rest[digits..].starts_with(AFTER_ID)
}

/// One arena for the whole helper, so the release below also reaches the
/// space a worker freed at the top of its heap (glibc trims only the main
/// arena's top). Called first in main, before any other thread exists.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
pub fn use_one_arena() {
    // <malloc.h>: M_ARENA_MAX. Unlike the threshold settings, this keeps
    // glibc's dynamic mmap threshold, which the Studio state path relies on.
    const M_ARENA_MAX: i32 = -8;
    unsafe extern "C" {
        fn mallopt(param: i32, value: i32) -> i32;
    }
    // SAFETY: allocator tuning only, before any allocation from another thread.
    unsafe {
        mallopt(M_ARENA_MAX, 1);
    }
}

#[cfg(not(all(target_os = "linux", target_env = "gnu")))]
pub fn use_one_arena() {}

#[cfg(all(target_os = "linux", target_env = "gnu"))]
pub fn release_freed_memory() {
    unsafe extern "C" {
        fn malloc_trim(pad: usize) -> i32;
    }
    // SAFETY: malloc_trim only returns whole free pages of every arena to the
    // kernel; it never touches live allocations.
    unsafe {
        malloc_trim(0);
    }
}

#[cfg(not(all(target_os = "linux", target_env = "gnu")))]
pub fn release_freed_memory() {}

#[cfg(test)]
mod tests {
    use super::*;
    use codevalanche_host_api::{HostResponse, RequestId, ResponseEnvelope};
    use serde_json::json;

    fn line(response: HostResponse) -> String {
        crate::http_response_frame::serialize(&ResponseEnvelope::ok(RequestId(7), response))
            .unwrap()
    }

    #[test]
    fn only_large_notices_lines_release_memory() {
        let body = "A".repeat(LARGE_LINE_BYTES);
        let notices = line(HostResponse::DesktopThirdPartyNotices {
            response: json!({ "status": 200, "bodyBase64": body }),
        });
        assert!(is_rare_large_response(&notices), "{}", &notices[..80]);
        let missing = line(HostResponse::DesktopThirdPartyNotices {
            response: json!({ "status": 404, "error": "third_party_notices_unavailable" }),
        });
        assert!(!is_rare_large_response(&missing));
        // A Studio state body that itself names the notices result is not one.
        let studio_body =
            format!("{{\"ok\":true,\"result\":\"desktopThirdPartyNotices\",\"text\":\"{body}\"}}");
        let studio = line(HostResponse::StudioAppUiState {
            response: crate::http_response_frame::opt_in(
                json!({ "status": 200, "noStore": true, "bodyJson": studio_body }),
                true,
            ),
        });
        assert!(studio.len() >= LARGE_LINE_BYTES);
        assert!(!is_rare_large_response(&studio));
    }
}
