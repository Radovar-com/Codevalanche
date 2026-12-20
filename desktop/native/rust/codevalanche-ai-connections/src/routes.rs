/// Native domain ownership, separate from the ingress's authentication decision.
pub struct Route {
    pub path: &'static str,
    pub owner: &'static str,
    pub methods: &'static [&'static str],
}
macro_rules! route { ($path:literal,$owner:literal,$($method:literal),+) => {
    Route { path: concat!("/api/codevalanche-desktop/",$path),owner:$owner,methods:&[$($method),+] }
}; }
pub const ROUTES: &[Route] = &[
    route!("claude/accounts", "accounts", "GET", "POST"),
    route!("claude/auth", "accounts", "GET", "POST"),
    route!("codex/accounts", "accounts", "GET", "POST"),
    route!("codex/auth", "accounts", "GET", "POST"),
    route!("codex/history-separation", "accounts", "GET"),
    route!("connected-services", "services", "GET"),
    route!("connectors", "services", "GET", "POST"),
    route!("image-proxy", "image_proxy", "GET"),
    route!("local-ai", "local_ai", "GET", "POST"),
    route!("local-ai/browse", "local_ai", "GET"),
    route!("local-ai/continue", "local_ai", "GET"),
    route!("models", "models", "GET"),
    route!("plugins", "services", "GET", "POST"),
    route!("providers/inventory", "models", "GET"),
    route!("providers/qualification", "qualification", "GET", "POST"),
    route!("providers/qualification/sign-in", "qualification", "POST"),
    route!(
        "providers/qualification/updates/active",
        "qualification",
        "GET",
        "POST",
        "DELETE"
    ),
    route!(
        "providers/qualification/updates/auto-update",
        "qualification",
        "POST"
    ),
    route!("providers/status", "models", "GET"),
    route!("runtime-packs", "local_ai", "POST"),
    route!("secrets/reload", "secrets", "POST"),
    route!("supabase", "services", "GET", "POST"),
    route!("usage", "usage", "GET"),
    route!("usage/reset-credits/consume", "usage", "POST"),
];
pub fn lookup(path: &str) -> Option<&'static Route> {
    if let Some(suffix) = path.strip_prefix("/api/creator-desktop/") {
        return ROUTES
            .iter()
            .find(|route| route.path.strip_prefix("/api/codevalanche-desktop/") == Some(suffix));
    }
    ROUTES.iter().find(|route| route.path == path)
}
