use super::*;
use std::collections::VecDeque;
#[derive(Clone)]
pub(super) struct Job {
    pub id: String,
    pub phase: String,
    pub received: u64,
    pub total: u64,
    pub error: Option<String>,
    pub resumable: bool,
    pub cancel: Arc<AtomicBool>,
    pub active: bool,
    pub samples: VecDeque<(i64, u64)>,
}
#[derive(Default)]
pub(super) struct Jobs {
    rows: indexmap::IndexMap<String, Job>,
}
impl Jobs {
    pub fn ids(&self) -> Vec<String> {
        self.rows.keys().cloned().collect()
    }
    pub fn active(&self, id: &str) -> bool {
        self.rows
            .get(id)
            .is_some_and(|j| matches!(j.phase.as_str(), "queued" | "downloading" | "verifying"))
    }
    pub fn project(&self) -> Vec<Value> {
        self.rows.values().map(|j|{let rate=j.samples.front().zip(j.samples.back()).filter(|_|j.samples.len()>=2).and_then(|((first,a),(last,b))|if last>first&&b>a{Some(((*b-*a)as f64*1000.0/(*last-*first)as f64).round())}else{None});json!({"modelId":j.id,"phase":j.phase,"receivedBytes":j.received,"totalBytes":j.total,"percent":number(models::percent(j.received,j.total)),"bytesPerSecond":rate.map(number),"etaSeconds":rate.filter(|r|*r>0.0).map(|r|number((j.total.saturating_sub(j.received)as f64/r).ceil())),"error":j.error,"resumable":j.resumable})}).collect()
    }
    pub fn cancel_or_dismiss(&mut self, id: &str) {
        if let Some(job) = self.rows.get(id) {
            if job.active {
                job.cancel.store(true, Ordering::Release);
                return;
            }
            if self.active(id) {
                return;
            }
        }
        self.rows.shift_remove(id);
    }
    fn progress(&mut self, id: &str, completed: u64, now: i64) {
        if let Some(j) = self.rows.get_mut(id) {
            j.received = completed;
            j.resumable = completed > 0;
            j.samples.push_back((now, completed));
            while j.samples.len() > 2 && j.samples.front().is_some_and(|(at, _)| *at < now - 5000) {
                j.samples.pop_front();
            }
        }
    }
}
pub(super) fn install(host: &EngineHost, id: &str) -> Result<()> {
    let operation = host.admit()?;
    let variant = host.inner.models.admit(id)?;
    let cancel = operation.cancel.clone();
    {
        let mut jobs = host.inner.jobs.lock().unwrap_or_else(|e| e.into_inner());
        if jobs.active(id) {
            return Err(refusal(
                "install-busy",
                "That speech engine is already downloading.",
            ));
        }
        jobs.rows.insert(
            id.into(),
            Job {
                id: id.into(),
                phase: "queued".into(),
                received: 0,
                total: variant.size_bytes,
                error: None,
                resumable: false,
                cancel: cancel.clone(),
                active: true,
                samples: VecDeque::new(),
            },
        );
    }
    let host = host.clone();
    std::thread::spawn(move || {
        let result = transfer(&host, &variant, &operation);
        if let Err(e) = &result {
            let canceled = cancel.load(Ordering::Acquire);
            let mut jobs = host.inner.jobs.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(j) = jobs.rows.get_mut(&variant.id) {
                j.phase = "failed".into();
                j.error = Some(if canceled {
                    format!("The {} download was canceled.", variant.label)
                } else if is_install_refusal(&e.code) {
                    e.message.clone()
                } else {
                    format!(
                        "{} did not finish downloading: {}",
                        variant.label, e.message
                    )
                });
                j.active = false;
                if canceled {
                    j.received = 0;
                    j.resumable = false;
                }
            }
        }
        if result.is_ok() {
            let activated = (|| {
                let _activation = host.admit_child(Some(&operation))?;
                if let Some(r) = host.inner.process.running() {
                    if r.model_id != variant.id {
                        let _ = host.stop(true);
                    }
                }
                host.ensure_running(Some(&variant.id), &cancel)
                    .and_then(|r| match r {
                        Residency::Refused { message, .. } => {
                            Err(refusal("engine-start-failed", message))
                        }
                        _ => host.select_live(&variant.id, &operation),
                    })
            })();
            if let Err(e) = activated {
                if !host.is_disposed() {
                    host.event(&json!({"event":"codevalanche_voice_downloaded_speech_model_activation_failed","error":{"message":e.message,"code":e.code}}));
                }
            }
        }
    });
    Ok(())
}
fn state(host: &EngineHost, id: &str, phase: &str) {
    if let Some(j) = host
        .inner
        .jobs
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .rows
        .get_mut(id)
    {
        j.phase = phase.into();
    }
}
fn clean_staging(host: &EngineHost, id: &str) -> Result<()> {
    if !host.inner.models.root.exists() {
        return Ok(());
    }
    let path = fs::path(&host.inner.models.root, &format!(".staging/{id}"), true)?;
    if path.exists() {
        codevalanche_projects::fs::assert_physical_directory(&path)?;
        std::fs::remove_dir_all(path)?;
    }
    Ok(())
}
fn transfer(host: &EngineHost, v: &catalog::Variant, operation: &Operation) -> Result<()> {
    let signal = &*operation.cancel;
    let paths = host.inner.models.paths(&v.id)?;
    let _lock = model_lock::ModelLock::acquire(&host.inner.models.root, &v.id)?;
    let work = (|| {
        if let Some(receipt) = host.inner.models.receipt(&v.id)? {
            let mut jobs = host.inner.jobs.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(j) = jobs.rows.get_mut(&v.id) {
                j.phase = "installed".into();
                j.received = receipt.size_bytes;
                j.active = false;
            }
            return Ok(());
        }
        fs::ensure(&paths.staging_dir)?;
        let digest = v.sha256.as_ref().expect("admitted digest");
        let partial = paths.staging_dir.join(format!("{digest}.part"));
        if paths.staging_artifact_path.exists() {
            let meta = std::fs::symlink_metadata(&paths.staging_artifact_path)?;
            if !meta.is_file() || meta.file_type().is_symlink() {
                return Err(refusal("staging-invalid",format!("Something that is not a regular file is occupying {}. Remove it and try again.",paths.staging_artifact_path.display())));
            }
            if meta.len() > v.size_bytes || partial.exists() {
                std::fs::remove_file(&paths.staging_artifact_path)?;
            } else {
                codevalanche_fs_journal::atomic::move_entry(&paths.staging_artifact_path, &partial)?;
            }
        }
        let received = if partial.exists() {
            let meta = std::fs::symlink_metadata(fs::path(
                &host.inner.models.root,
                &format!(".staging/{}/{}.part", v.id, digest),
                false,
            )?)?;
            if !meta.is_file() || meta.file_type().is_symlink() {
                return Err(refusal("staging-invalid",format!("Something that is not a regular file is occupying {}. Remove it and try again.",partial.display())));
            }
            if meta.len() > v.size_bytes {
                0
            } else {
                meta.len()
            }
        } else {
            0
        };
        {
            let mut jobs = host.inner.jobs.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(j) = jobs.rows.get_mut(&v.id) {
                j.received = received;
                j.resumable = received > 0;
            }
        }
        let available=if let Some(disk)=&host.inner.config.engine_options.disk_free{disk(&paths.staging_root)}else{disk_free(&paths.staging_root)}.map_err(|_|refusal("disk-space-unknown",format!("Codevalanche could not check the free space on the volume holding {}, so it did not start a {} download.",paths.store_root.display(),v.approximate_size_label)))?;
        let required = v.size_bytes - received;
        if available < required {
            return Err(refusal("insufficient-disk-space",format!("{} needs {required} more bytes and the volume holding {} has {available} free. Free some space and try again.",v.label,paths.store_root.display())));
        }
        state(host, &v.id, "downloading");
        let asset = catalog::Asset {
            relative_path: v.file.clone(),
            url: host
                .inner
                .config
                .engine_options
                .download_urls
                .get(&v.id)
                .cloned()
                .unwrap_or_else(|| {
                    format!("https://huggingface.co/{}/resolve/main/{}", v.repo, v.file)
                }),
            sha256: digest.clone(),
            bytes: v.size_bytes,
        };
        transport::download_verified(
            &asset,
            &paths.staging_dir,
            &paths.staging_artifact_path,
            signal,
            &|completed| {
                host.inner
                    .jobs
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .progress(&v.id, completed, (host.inner.config.clock)())
            },
        )
        .map_err(|e| download_error(e, v))?;
        if signal.load(Ordering::Acquire) {
            return Err(refusal(
                "canceled",
                format!("The {} download was canceled.", v.label),
            ));
        }
        state(host, &v.id, "verifying");
        if !fs::verified(&paths.staging_dir, &v.file, v.size_bytes, digest)? {
            return Err(refusal("digest-mismatch",format!("The downloaded {} does not match the checksum Codevalanche has for it, so it was deleted rather than installed.",v.file)));
        }
        let receipt = json!({"format":models::RECEIPT_FORMAT,"modelId":v.id,"repo":v.repo,"file":v.file,"sizeBytes":v.size_bytes,"sha256":digest,"installedAt":host.now()});
        let _publication = host.admit_child(Some(operation))?;
        host.inner
            .models
            .write_pretty(&format!(".staging/{}/model.json", v.id), &receipt)?;
        if paths.model_dir.exists() {
            return Err(refusal(
                "artifact-invalid",
                format!(
                    "{} already exists, so the freshly verified download was not promoted over it.",
                    paths.model_dir.display()
                ),
            ));
        }
        codevalanche_fs_journal::atomic::move_entry(&paths.staging_dir, &paths.model_dir)?;
        let mut jobs = host.inner.jobs.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(j) = jobs.rows.get_mut(&v.id) {
            j.phase = "installed".into();
            j.received = v.size_bytes;
            j.total = v.size_bytes;
            j.resumable = false;
            j.active = false;
        }
        Ok(())
    })();
    // Cleanup stays inside this model's generation lock. A retry in another
    // window cannot acquire the lock and create a new partial before it ends.
    if signal.load(Ordering::Acquire) {
        let _ = clean_staging(host, &v.id);
    }
    work
}
fn download_error(e: Error, v: &catalog::Variant) -> Error {
    match e.code.as_str(){"canceled"=>refusal("canceled",format!("The {} download was canceled.",v.label)),"digest_mismatch"=>refusal("digest-mismatch",format!("The downloaded {} does not match the checksum Codevalanche has for it, so it was not installed.",v.file)),"oversize_body"|"size_declaration_mismatch"|"truncated_transfer"|"content_range_invalid"=>refusal("size-mismatch",format!("The download of {} did not match the catalog's declared size: {}",v.file,e.message)),"staging_artifact_invalid"|"destination_occupied"=>refusal("staging-invalid",e.message),_=>refusal("transfer-failed",format!("{} did not finish downloading: {}: {}",v.label,e.code,e.message))}
}
#[cfg(windows)]
fn disk_free(path: &std::path::Path) -> Result<u64> {
    use std::os::windows::ffi::OsStrExt;
    let name = path
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect::<Vec<_>>();
    let mut bytes = 0u64;
    let ok = unsafe {
        windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW(
            name.as_ptr(),
            &mut bytes,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    if ok == 0 {
        Err(std::io::Error::last_os_error().into())
    } else {
        Ok(bytes)
    }
}
#[cfg(unix)]
fn disk_free(path: &std::path::Path) -> Result<u64> {
    use std::os::unix::ffi::OsStrExt;
    let name = std::ffi::CString::new(path.as_os_str().as_bytes())
        .map_err(|_| refusal("disk-space-unknown", "Invalid volume path."))?;
    let mut stat = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    let result = unsafe { libc::statvfs(name.as_ptr(), stat.as_mut_ptr()) };
    if result != 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    let stat = unsafe { stat.assume_init() };
    Ok((stat.f_bavail as u64).saturating_mul(stat.f_frsize as u64))
}
