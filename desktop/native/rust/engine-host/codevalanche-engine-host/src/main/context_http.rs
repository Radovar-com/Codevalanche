use super::*;

pub(super) struct EngineHostEmbeddings<'a> {
    pub(super) config: &'a HostConfig,
}

impl EmbeddingProvider for EngineHostEmbeddings<'_> {
    fn embed(
        &mut self,
        model: &str,
        inputs: &[String],
    ) -> Result<Vec<Vec<f64>>, ContextIndexError> {
        let (chat_url, upstream_auth, _lease) = match &self.config.backing {
            Backing::Proxy { chat_url } => (chat_url.clone(), None, None),
            Backing::Managed(pool) => {
                let slot = pool.scheduler.acquire(SLOT_WAIT_TIMEOUT).map_err(|_| {
                    ContextIndexError::new(
                        "context_index_embedding_slot_unavailable",
                        "EngineHost has no embedding slot available",
                    )
                })?;
                let lease = SlotLease::maintenance(pool, slot);
                let (url, auth) = managed_slot_transport(self.config, slot).map_err(|failure| {
                    ContextIndexError::new(
                        "context_index_embedding_engine_unavailable",
                        failure.envelope().to_string(),
                    )
                })?;
                (url, auth, Some(lease))
            }
        };
        let embedding_url = chat_url
            .strip_suffix("/v1/chat/completions")
            .map(|base| format!("{base}/v1/embeddings"))
            .ok_or_else(|| {
                ContextIndexError::new(
                    "context_index_embeddings_unsupported",
                    "the active EngineHost dialect has no embeddings route",
                )
            })?;
        let mut request = ureq::post(&embedding_url);
        if let Some(header) = upstream_auth.as_deref() {
            request = request.set("Authorization", header);
        }
        let response = request
            .send_json(json!({ "model": model, "input": inputs }))
            .map_err(|error| {
                ContextIndexError::new("context_index_embedding_request_failed", error.to_string())
            })?;
        let document: Value = response.into_json().map_err(|error| {
            ContextIndexError::new(
                "context_index_embedding_response_unreadable",
                error.to_string(),
            )
        })?;
        document
            .get("data")
            .and_then(Value::as_array)
            .ok_or_else(|| {
                ContextIndexError::new(
                    "context_index_embedding_response_invalid",
                    "embedding response omitted data",
                )
            })?
            .iter()
            .map(|entry| {
                entry
                    .get("embedding")
                    .and_then(Value::as_array)
                    .ok_or_else(|| {
                        ContextIndexError::new(
                            "context_index_embedding_response_invalid",
                            "embedding response omitted a vector",
                        )
                    })?
                    .iter()
                    .map(|number| {
                        number.as_f64().ok_or_else(|| {
                            ContextIndexError::new(
                                "context_index_embedding_response_invalid",
                                "embedding vector contained a non-number",
                            )
                        })
                    })
                    .collect()
            })
            .collect()
    }
}

pub(super) fn read_context_index_request(
    value: &Value,
) -> Result<ContextIndexRequest, ContextIndexError> {
    let object = value.as_object().ok_or_else(|| {
        ContextIndexError::new(
            "context_index_request_not_object",
            "request body must be an object",
        )
    })?;
    const FIELDS: [&str; 7] = [
        "codevalancheProtocolVersion",
        "accountId",
        "workspaceId",
        "workspaceRoot",
        "stateRoot",
        "requestId",
        "embeddingModel",
    ];
    if let Some(field) = object
        .keys()
        .find(|field| !FIELDS.contains(&field.as_str()))
    {
        return Err(ContextIndexError::new(
            "context_index_request_field_unknown",
            field,
        ));
    }
    if object
        .get("codevalancheProtocolVersion")
        .and_then(Value::as_u64)
        != Some(ENGINE_HOST_PROTOCOL_VERSION as u64)
    {
        return Err(ContextIndexError::new(
            "context_index_protocol_version_unsupported",
            "codevalancheProtocolVersion must equal the EngineHost protocol version",
        ));
    }
    let text = |field: &'static str| -> Result<String, ContextIndexError> {
        object
            .get(field)
            .and_then(Value::as_str)
            .filter(|value| !value.trim().is_empty())
            .map(str::to_string)
            .ok_or_else(|| ContextIndexError::new("context_index_request_field_invalid", field))
    };
    let embedding_model = match object.get("embeddingModel") {
        None | Some(Value::Null) => None,
        Some(Value::String(value)) if !value.trim().is_empty() => Some(value.trim().to_string()),
        _ => {
            return Err(ContextIndexError::new(
                "context_index_request_field_invalid",
                "embeddingModel",
            ))
        }
    };
    Ok(ContextIndexRequest {
        account_id: text("accountId")?,
        workspace_id: text("workspaceId")?,
        workspace_root: std::path::PathBuf::from(text("workspaceRoot")?),
        state_root: std::path::PathBuf::from(text("stateRoot")?),
        request_id: text("requestId")?,
        embedding_model,
    })
}

pub(super) fn context_index_error_document(error: &ContextIndexError) -> Value {
    json!({
        "ok": false,
        "contextIndexError": { "code": error.code, "detail": error.detail },
    })
}

pub(super) fn handle_context_index(mut request: tiny_http::Request, config: &HostConfig) {
    let mut raw = String::new();
    if request.as_reader().read_to_string(&mut raw).is_err() {
        respond_json(
            request,
            400,
            &context_index_error_document(&ContextIndexError::new(
                "context_index_request_body_unreadable",
                "request body could not be read",
            )),
        );
        return;
    }
    let parsed = match serde_json::from_str::<Value>(&raw) {
        Ok(value) => value,
        Err(error) => {
            respond_json(
                request,
                400,
                &context_index_error_document(&ContextIndexError::new(
                    "context_index_request_unparseable",
                    error.to_string(),
                )),
            );
            return;
        }
    };
    let input = match read_context_index_request(&parsed) {
        Ok(input) => input,
        Err(error) => {
            respond_json(request, 400, &context_index_error_document(&error));
            return;
        }
    };
    let registration = match config.cancellations.register(&input.request_id) {
        Ok(generation) => RequestRegistration {
            registry: &config.cancellations,
            id: input.request_id.clone(),
            generation,
        },
        Err(RegisterRefusal::DuplicateId) => {
            respond_json(
                request,
                409,
                &context_index_error_document(&ContextIndexError::new(
                    "context_index_request_id_duplicate",
                    input.request_id,
                )),
            );
            return;
        }
    };
    let request_id = input.request_id.clone();
    let mut provider = EngineHostEmbeddings { config };
    let wants_embeddings = input.embedding_model.is_some();
    let result = context_indexer::index_workspace(
        input,
        || config.cancellations.is_cancelled(&request_id),
        wants_embeddings.then_some(&mut provider as &mut dyn EmbeddingProvider),
    );
    drop(registration);
    match result {
        Ok(snapshot) => respond_json(request, 200, &snapshot.to_document()),
        Err(error) => {
            let status = if error.code == "context_index_cancelled" {
                409
            } else {
                422
            };
            respond_json(request, status, &context_index_error_document(&error));
        }
    }
}
