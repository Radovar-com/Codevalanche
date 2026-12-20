use std::sync::Arc;
/// FN-6's GitHub read model over FN-2's governed outbound transport.
pub(super) struct RemoteApi(Arc<dyn codevalanche_ai_connections::HttpTransport>);
impl RemoteApi {
    fn one(
        transport: &dyn codevalanche_ai_connections::HttpTransport,
        request: &codevalanche_workspace_web::github_model::activity::HttpRequest,
    ) -> codevalanche_workspace_web::github_model::Result<
        codevalanche_workspace_web::github_model::activity::HttpResponse,
    > {
        let response = transport
            .execute(codevalanche_ai_connections::HttpRequest {
                method: "GET".into(),
                url: request.url.clone(),
                headers: request.headers.clone(),
                body: vec![],
                timeout_ms: request.policy.response_total_timeout_ms,
                max_bytes: request.policy.max_response_bytes,
                purpose: if request.url.starts_with("http://127.0.0.1:") {
                    "loopback_runtime"
                } else {
                    "remote_api"
                },
            })
            .map_err(
                |error| codevalanche_workspace_web::github_model::GithubError {
                    code: "remote_api_failed".into(),
                    detail: format!("{error:?}"),
                },
            )?;
        Ok(
            codevalanche_workspace_web::github_model::activity::HttpResponse {
                status: response.status,
                body: response.body,
            },
        )
    }
}
impl codevalanche_workspace_web::github_model::activity::HttpTransport for RemoteApi {
    fn get(
        &mut self,
        request: &codevalanche_workspace_web::github_model::activity::HttpRequest,
    ) -> codevalanche_workspace_web::github_model::Result<
        codevalanche_workspace_web::github_model::activity::HttpResponse,
    > {
        Self::one(self.0.as_ref(), request)
    }
    fn get_many(
        &mut self,
        requests: &[codevalanche_workspace_web::github_model::activity::HttpRequest],
    ) -> Vec<
        codevalanche_workspace_web::github_model::Result<
            codevalanche_workspace_web::github_model::activity::HttpResponse,
        >,
    > {
        let transport = self.0.as_ref();
        std::thread::scope(|scope| {
            let handles: Vec<_> = requests
                .iter()
                .map(|request| scope.spawn(move || Self::one(transport, request)))
                .collect();
            handles
                .into_iter()
                .map(|handle| {
                    handle.join().unwrap_or_else(|_| {
                        Err(codevalanche_workspace_web::github_model::GithubError {
                            code: "remote_api_failed".into(),
                            detail: "transport panicked".into(),
                        })
                    })
                })
                .collect()
        })
    }
}

impl RemoteApi {
    pub(super) fn new(
        inner: Arc<dyn codevalanche_ai_connections::HttpTransport>,
        gone: Arc<std::sync::atomic::AtomicBool>,
    ) -> Self {
        // The native Activity pane stops waiting at 9 s. Start once, before
        // repository resolution, and share the remaining 8 s across all GETs.
        let cancel = codevalanche_ai_connections::Cancellation::from_client_gone(gone);
        Self(Arc::new(
            codevalanche_ai_connections::transport::FiniteReads::new(
                inner,
                std::time::Duration::from_secs(8),
                cancel,
            ),
        ))
    }
}
#[cfg(test)]
#[path = "activity_http_tests.rs"]
mod tests;
