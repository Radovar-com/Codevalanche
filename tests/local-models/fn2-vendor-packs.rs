// Explicit public-vendor proof; never part of the ordinary offline unit suite.
#[cfg(windows)]
#[test]
#[ignore = "downloads only the two signed, pinned public runtime archives into a disposable worktree profile"]
fn actual_pinned_vendor_archives_publish_and_pass_native_canary_without_a_key() {
    use crate::HttpStreamResponse;
    use std::{
        sync::atomic::{AtomicUsize, Ordering},
        time::Instant,
    };
    struct NativeObserved {
        inner: crate::transport::NativeTransport,
        streams: AtomicUsize,
        cache: std::path::PathBuf,
    }
    struct CacheReader {
        inner: Box<dyn std::io::Read + Send>,
        file: Option<std::fs::File>,
        partial: std::path::PathBuf,
        complete: std::path::PathBuf,
    }
    impl std::io::Read for CacheReader {
        fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
            use std::io::Write;
            let n = self.inner.read(buffer)?;
            if n > 0 {
                if let Some(file) = self.file.as_mut() {
                    file.write_all(&buffer[..n])?
                }
            } else if !buffer.is_empty() {
                if let Some(mut file) = self.file.take() {
                    file.flush()?;
                    file.sync_all()?;
                    drop(file);
                    std::fs::rename(&self.partial, &self.complete)?;
                }
            }
            Ok(n)
        }
    }
    impl HttpTransport for NativeObserved {
        fn execute(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
            self.inner.execute(request)
        }
        fn stream(&self, request: HttpRequest) -> Result<HttpStreamResponse, TransportError> {
            let host = url::Url::parse(&request.url)
                .unwrap()
                .host_str()
                .unwrap()
                .to_owned();
            assert_eq!(request.purpose, "artifact_download");
            self.streams.fetch_add(1, Ordering::SeqCst);
            let name = if host == "registry.npmjs.org" {
                Some("codex-0.156.1.tgz")
            } else if host == "release-assets.githubusercontent.com"
                || host == "objects.githubusercontent.com"
            {
                Some("llama-b12977.zip")
            } else {
                None
            };
            let cached = name.map(|n| self.cache.join(n));
            if let Some(path) = cached.as_ref().filter(|p| p.is_file()) {
                eprintln!(
                    "vendor-cache pinned_archive={}",
                    path.file_name().unwrap().to_string_lossy()
                );
                return Ok(HttpStreamResponse {
                    status: 200,
                    headers: BTreeMap::from([(
                        "content-length".into(),
                        std::fs::metadata(path).unwrap().len().to_string(),
                    )]),
                    reader: Box::new(std::fs::File::open(path).unwrap()),
                });
            }
            let result = self.inner.stream(request);
            match &result {
                Ok(response) => eprintln!("vendor-stream host={host} status={}", response.status),
                Err(error) => eprintln!("vendor-stream host={host} failure={error:?}"),
            }
            result.map(|mut response| {
                if response.status == 200 {
                    if let Some(complete) = cached {
                        let partial = complete.with_extension("partial");
                        response.reader = Box::new(CacheReader {
                            inner: response.reader,
                            file: Some(std::fs::File::create(&partial).unwrap()),
                            partial,
                            complete,
                        });
                    }
                }
                response
            })
        }
    }
    struct Idle;
    impl crate::qualification::CliActivity for Idle {
        fn in_use(&self, _: &Context, _: &str) -> Result<bool, String> {
            Ok(false)
        }
    }
    let repository = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../..")
        .canonicalize()
        .unwrap();
    let scratch = repository.join("test-results/fn2/tmp");
    std::fs::create_dir_all(&scratch).unwrap();
    let profile = tempfile::Builder::new()
        .prefix("fn2-vendor-")
        .tempdir_in(&scratch)
        .unwrap();
    assert!(profile.path().starts_with(&repository));
    let resources = profile.path().join("resources");
    let metadata = resources.join("runtime-packs");
    std::fs::create_dir_all(&metadata).unwrap();
    for name in [
        "codex-cli-0.156.1-win32-x64.codevalanche-runtime-pack.json",
        "llama-cpp-b12977.codevalanche-runtime-pack.json",
        "llama-cpp-b12977.codevalanche-runtime-pack.json.sig",
        "codevalanche-pack-signing-public.pem",
    ] {
        std::fs::copy(
            repository.join("desktop/runtime-packs").join(name),
            metadata.join(name),
        )
        .unwrap();
    }
    let mut env = BTreeMap::from([
        (
            "CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH".into(),
            resources.to_string_lossy().into_owned(),
        ),
        (
            "CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(),
            profile.path().to_string_lossy().into_owned(),
        ),
    ]);
    if let Ok(root) = std::env::var("SystemRoot") {
        env.insert("SystemRoot".into(), root);
    }
    let cache = scratch.join("fn2-vendor-cache");
    std::fs::create_dir_all(&cache).unwrap();
    let transport = Arc::new(NativeObserved {
        inner: crate::transport::NativeTransport::new().unwrap(),
        streams: AtomicUsize::new(0),
        cache,
    });
    let ctx = Context::new(
        profile.path().into(),
        env,
        chrono::Utc::now().timestamp_millis(),
        transport.clone(),
        Arc::new(NoSecrets),
    )
    .unwrap();
    let retirements = Arc::new(AtomicUsize::new(0));
    let retire = retirements.clone();
    let service = runtime_packs::RuntimePackService::with_authorities(
        Arc::new(runtime_packs::NativePackPreparer),
        Arc::new(Idle),
        Arc::new(crate::qualification::UpdateLeaseGate::new()),
        Arc::new(move || {
            retire.fetch_add(1, Ordering::SeqCst);
        }),
    );
    for id in ["codex-cli-win32-x64", "llama-cpp-vulkan-x64"] {
        let began = Instant::now();
        let response = service.handle(
            &ctx,
            &Request::new(
                "POST",
                "/api/codevalanche-desktop/runtime-packs",
                json!({"action":"install","packId":id,"from":"bundled"}),
            ),
        );
        let status = response.status;
        let output = body(response);
        eprintln!(
            "vendor-install pack={id} elapsed_ms={} status={status} output={output}",
            began.elapsed().as_millis()
        );
        if status != 200 {
            let kept = profile.keep();
            panic!(
                "vendor install failed; owned diagnostic/resume profile retained at {}: {output}",
                kept.display()
            );
        }
        let (descriptor, root) = crate::qualification::packs::resolve_active(&ctx, id).unwrap();
        assert_eq!(descriptor["packId"], id);
        assert!(root.starts_with(ctx.user_data.join("runtime-packs/payloads")));
        assert!(root
            .join(descriptor["entrypoint"].as_str().unwrap())
            .is_file());
        assert!(crate::storage::read_json(
            &ctx.user_data
                .join(format!("runtime-packs/active-{id}.json"))
        )
        .unwrap()
        .is_some());
    }
    assert_eq!(retirements.load(Ordering::SeqCst), 2);
    assert!(transport.streams.load(Ordering::SeqCst) >= 2);
    let trusted = crate::qualification::resolve_trusted_codex(&ctx).unwrap();
    assert_eq!(trusted.source, "active-pack");
    assert_eq!(
        trusted.sha256,
        "70bcb05f9bf1a4e7306edd0cd1b57d02af3267ad02a34b26f45c8c4bb20a3301"
    );
    drop(trusted);
    eprintln!("vendor-proof complete: both signed packs active; native Codex disposable-home canary passed; no credential provided");
}
