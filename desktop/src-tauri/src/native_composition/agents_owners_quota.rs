//! FN-3's `quota` owner: the subscription-quota checkpoint's roots, the
//! turn's effect watermark and post-reset readiness
//! (`codevalanche_agent_runtime::runtime::quota_owner`), with readiness read
//! from FN-2's own provider inventory and Claude sign-in. Without FN-2's
//! native owner there is no readiness authority, so no `quota` owner.
use codevalanche_agent_runtime::runtime::{
    quota::QuotaService,
    quota_owner::{Fn2ReadinessFacts, NativeQuotaOwner},
};
use std::{collections::BTreeMap, path::PathBuf, sync::Arc};

/// The app's own state root (`CODEVALANCHE_DESKTOP_USER_DATA_DIR`), where
/// checkpoint authorities live; absent, every checkpoint fails closed.
pub fn user_data(values: &BTreeMap<String, String>) -> Option<PathBuf> {
    let value = values.get("CODEVALANCHE_DESKTOP_USER_DATA_DIR")?.trim();
    let path = PathBuf::from(value);
    (!value.is_empty() && path.is_absolute()).then_some(path)
}

pub fn quota_owner(values: &BTreeMap<String, String>) -> Option<Arc<QuotaService>> {
    let (owner, context) = super::agents_owners_ai::connections(values)?;
    Some(Arc::new(QuotaService::new(Arc::new(NativeQuotaOwner {
        user_data: user_data(values),
        facts: Arc::new(Fn2ReadinessFacts { owner, context }),
    }))))
}
