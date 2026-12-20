//! Startup ownership is advertised only after native services and live admission are ready.
use super::ingress::{self, ContextProvider, Mount};
use super::WebServices;
use codevalanche_workspace_web_core::{Context, NativeWebHost, WebResult};
use std::{collections::BTreeMap, sync::Arc};
pub const SIDECAR_READY_ENV: &str = "CODEVALANCHE_DESKTOP_NATIVE_WORKSPACE_WEB_READY";
fn ingress_enabled(context: &Context) -> bool {
    [
        "CODEVALANCHE_DESKTOP_RUST_HTTP_INGRESS",
        "CODEVALANCHE_DESKTOP_RUST_NATIVE_ROUTES",
    ]
    .iter()
    .all(|key| context.environment.get(*key).is_some_and(|v| v == "1"))
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BackendSelection {
    Node,
    Native,
}
pub struct NativeWebRuntime {
    services: Arc<WebServices>,
    context: Context,
    active: bool,
    mount: Option<Mount>,
    provider: Option<Arc<dyn ContextProvider>>,
}
impl NativeWebRuntime {
    pub fn start(
        mut context: Context,
        services: Arc<WebServices>,
        host: &dyn NativeWebHost,
        selection: BackendSelection,
    ) -> WebResult<Option<Self>> {
        if selection == BackendSelection::Node
            || context
                .environment
                .get("CODEVALANCHE_DESKTOP_API_BACKEND")
                .is_some_and(|value| value == "node")
        {
            return Ok(None);
        }
        host.admit_background(&context, "pull-request-watch", "workspace.edit")?;
        context.projects.authorization = Some(host.workspace_authorization());
        services.resume_watches(&context)?;
        Ok(Some(Self {
            services,
            context,
            active: true,
            mount: None,
            provider: None,
        }))
    }
    /// Starts one owner for both HTTP requests and background watches. The
    /// caller supplies the native live context authority and both ingress flags.
    pub fn start_with_ingress(
        context: Context,
        services: Arc<WebServices>,
        host: &dyn NativeWebHost,
        selection: BackendSelection,
        provider: Arc<dyn ContextProvider>,
    ) -> WebResult<Option<Self>> {
        if !ingress_enabled(&context) {
            return Ok(None);
        }
        let Some(mut runtime) = Self::start(context, services, host, selection)? else {
            return Ok(None);
        };
        runtime.mount = Some(
            ingress::mount(
                &runtime.context.projects.profile_dir,
                runtime.services.clone(),
                provider.clone(),
            )
            .map_err(|_| {
                codevalanche_workspace_web_core::ProjectsError::new(
                    503,
                    "native_ingress_unavailable",
                    "Native workspace routes are unavailable.",
                )
            })?,
        );
        runtime.provider = Some(provider);
        Ok(Some(runtime))
    }
    /// Pass this environment to the retained sidecar only while this runtime is held.
    /// It disables the duplicate Node timer; selecting Node preserves the incumbent timer.
    pub fn sidecar_environment(&self) -> BTreeMap<String, String> {
        if self.active
            && ingress_enabled(&self.context)
            && self.mount.as_ref().is_some_and(Mount::is_current)
        {
            BTreeMap::from([
                (SIDECAR_READY_ENV.into(), "1".into()),
                (ingress::ROUTES_FLAG.into(), "1".into()),
            ])
        } else {
            BTreeMap::new()
        }
    }
    pub fn refresh_authority(
        &mut self,
        mut context: Context,
        host: &dyn NativeWebHost,
    ) -> WebResult<()> {
        if !self.active {
            return Ok(());
        }
        if context
            .environment
            .get("CODEVALANCHE_DESKTOP_API_BACKEND")
            .is_some_and(|v| v == "node")
            || self.provider.is_some() && !ingress_enabled(&context)
        {
            self.shutdown()?;
            self.context = context;
            return Ok(());
        }
        let changed_profile = self.context.projects.profile_dir != context.projects.profile_dir;
        // Another account signing in: the previous account's Preview servers
        // and proxy ports are retired, as for a changed profile.
        let changed_account = self.context.projects.tenant_id != context.projects.tenant_id
            || self.context.projects.owner_id != context.projects.owner_id;
        if changed_profile {
            self.mount.take();
            self.services.github.suspend_watches(&self.context)?;
        }
        if changed_profile || changed_account {
            self.services
                .preview
                .dispose_tenant(&self.context.projects.tenant_id);
        }
        if let Err(error) = host.admit_background(&context, "pull-request-watch", "workspace.edit")
        {
            // Signed out or revoked: nobody can see or stop these previews
            // any more, so they must not keep running for the app's life.
            self.services
                .preview
                .dispose_tenant(&context.projects.tenant_id);
            self.services.github.suspend_watches(&self.context)?;
            self.context = context;
            return Err(error);
        }
        context.projects.authorization = Some(host.workspace_authorization());
        if let Some(provider) = &self.provider {
            if changed_profile || self.mount.is_none() {
                self.mount = Some(
                    ingress::mount(
                        &context.projects.profile_dir,
                        self.services.clone(),
                        provider.clone(),
                    )
                    .map_err(|_| {
                        codevalanche_workspace_web_core::ProjectsError::new(
                            503,
                            "native_ingress_unavailable",
                            "Native workspace routes are unavailable.",
                        )
                    })?,
                );
            }
        }
        self.services.resume_watches(&context)?;
        self.context = context;
        Ok(())
    }
    pub fn shutdown(&mut self) -> WebResult<()> {
        if !self.active {
            return Ok(());
        }
        self.active = false;
        self.mount.take();
        let watches = self.services.github.suspend_watches(&self.context);
        self.services
            .preview
            .dispose_tenant(&self.context.projects.tenant_id);
        watches
    }
}
impl Drop for NativeWebRuntime {
    fn drop(&mut self) {
        let _ = self.shutdown();
    }
}
