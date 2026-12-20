//! Shipped first-run declarations, extracted from the original pure constructor.
//! This supplies defaults only; it is not a general settings authority.
pub fn desktop_settings() -> serde_json::Value {
    crate::json_compat::from_host(&codevalanche_settings_domain::default_settings())
}
