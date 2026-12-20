//! `POST /api/codevalanche-desktop/secrets/connections/reload`: the shell-private
//! door of the runtime authority. Both of the shell's existing factors (the launch
//! token and the admission secret) are required; it is never tenant-authenticated
//! and never leaves a body, a parser issue or an exception in an answer.
use super::ojson::Ob;
use crate::connections_runtime::RuntimeAuthority;
use subtle::ConstantTimeEq;

pub const PATH: &str = "/api/codevalanche-desktop/secrets/connections/reload";
/// What `NextResponse.json(..., { headers: { "cache-control": "no-store" } })` sends.
pub const HEADERS: &[(&str, &str)] = &[("content-type", "application/json"), ("cache-control", "no-store")];

pub struct Reply {
    pub status: u16,
    pub body: String,
}

fn trimmed(value: Option<&str>) -> &str {
    value.map_or("", crate::trim_ecma)
}
fn same(left: &str, right: &str) -> bool {
    !left.is_empty() && left.len() == right.len() && bool::from(left.as_bytes().ct_eq(right.as_bytes()))
}

/// `verifyCodevalancheDesktopPrivateControlAuth` and the route body. `presented_*`
/// is the header's value (several headers of one name joined with ", ", as
/// `Headers.get` does); `configured_*` is the sidecar environment's.
pub fn serve(
    authority: &RuntimeAuthority,
    configured_launch_token: Option<&str>,
    configured_admission_secret: Option<&str>,
    presented_launch_token: Option<&str>,
    presented_admission_secret: Option<&str>,
    body: &[u8],
) -> Reply {
    let expected_launch = trimmed(configured_launch_token);
    let expected_admission = trimmed(configured_admission_secret);
    let refuse = |status: u16, reason: &str| Reply {
        status,
        body: Ob::new().with("ok", super::ojson::W::Bool(false)).with("reason", reason.into()).to_json(),
    };
    if expected_launch.is_empty() || expected_admission.is_empty() {
        return refuse(503, "admission_unconfigured");
    }
    let launch_ok = same(trimmed(presented_launch_token), expected_launch);
    let admission_ok = same(trimmed(presented_admission_secret), expected_admission);
    if !(launch_ok && admission_ok) {
        return refuse(403, "admission_rejected");
    }
    let published = authority.publish_bytes(body);
    Reply { status: published.status, body: published.body }
}
