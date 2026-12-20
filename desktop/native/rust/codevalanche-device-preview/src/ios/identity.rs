//! `workspaceIosPreviewIdentity.ts`.
use super::IosError;
use sha2::{Digest, Sha256};

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Read-only refreshes retain identity only while pixels and live state are identical.
pub fn observation_id(session: u64, document: u64, revision: u64, pixels: &[u8]) -> String {
    format!("{session}:{document}:{revision}:{}", &hex(&Sha256::digest(pixels))[..32])
}

pub fn preview_scope(tenant_id: &str, user_id: &str, workspace_id: &str) -> String {
    let identity = serde_json::to_string(&[tenant_id, user_id, workspace_id]).expect("strings");
    format!("ios-{}", &hex(&Sha256::digest(identity.as_bytes()))[..32])
}

#[derive(Clone, Copy, Debug)]
pub struct LayoutView {
    pub scale: f64,
    pub offset_x: f64,
    pub offset_y: f64,
}

/// Screenshot pixels use screen CSS points; mobile layout points can be scaled (e.g. missing meta viewport).
pub fn layout_point(x: f64, y: f64, view: LayoutView) -> Result<(f64, f64), IosError> {
    if ![view.scale, view.offset_x, view.offset_y].iter().all(|value| value.is_finite()) || view.scale <= 0.0 {
        return Err(IosError::new("ios_viewport_unavailable"));
    }
    Ok((view.offset_x + x / view.scale, view.offset_y + y / view.scale))
}
