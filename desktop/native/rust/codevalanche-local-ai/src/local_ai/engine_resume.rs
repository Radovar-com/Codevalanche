use super::*;

/// Jobs live only in memory, so after a restart a paused download had no card
/// and no Resume. The partial file on disk is the truth: catalog AND Discover
/// (`hf-*`) models with `.part` files and no job get a paused job back, while
/// empty or orphaned `.staging/*` directories and stale `.locks/` are cleaned.
pub(super) fn seed_paused_from_partials(ctx: &Context, jobs: &mut BTreeMap<(PathBuf, String), Job>) {
    let (Ok(store), Ok(catalog)) = (model_store(ctx), load_catalog()) else { return };
    let mut entries = catalog;
    let mut known_ids: std::collections::BTreeSet<String> =
        entries.iter().map(|e| e.id.clone()).collect();
    if let Ok(Some(register)) = storage::read_json(&ctx.user_data.join(browse_installs::FILE)) {
        if register["format"] == browse_installs::FORMAT {
            if let Some(installs) = register["installs"].as_array() {
                for spec in installs {
                    if let Ok(entry) = browse_entry(spec) {
                        known_ids.insert(entry.id.clone());
                        if !entries.iter().any(|e| e.model_id == entry.model_id) {
                            entries.push(entry);
                        }
                    }
                }
            }
        }
    }
    for entry in &entries {
        let key = (ctx.user_data.clone(), entry.model_id.clone());
        if jobs.contains_key(&key) || entry.sha256.len() != 64 {
            continue;
        }
        let receipt_path = transfer::final_model_dir(&store, entry).join("model.json");
        let first = transfer::staging_partial_path(&store, entry);
        let mut part_files: Vec<(PathBuf, u64)> = vec![(first.clone(), entry.size_bytes)];
        for extra in &entry.extra_parts {
            part_files.push((
                first.with_file_name(format!("{}.part", extra.sha256)),
                extra.size_bytes,
            ));
        }
        let action = if receipt_path.is_file() {
            if !part_files.iter().any(|(path, _)| path.is_file()) {
                continue;
            }
            let Ok(Some(receipt)) = storage::read_json(&receipt_path) else { continue };
            let Some(digest) = receipt["sha256"].as_str().filter(|s| s.len() == 64) else { continue };
            if digest.eq_ignore_ascii_case(&entry.sha256) {
                // A background adapter has no job. Only discard parts already in the receipt.
                for (partial, _) in &part_files {
                    let Some(sha) = partial.file_stem().and_then(|s| s.to_str()) else { continue };
                    if std::iter::once(&receipt).chain(receipt["splitParts"].as_array().into_iter().flatten())
                        .any(|part| part["sha256"].as_str().is_some_and(|s| s.eq_ignore_ascii_case(sha)))
                    {
                        let _ = fs::remove_file(partial);
                    }
                }
                if let Some(dir) = first.parent() {
                    let _ = fs::remove_dir(dir);
                }
                continue;
            }
            // An adapter by itself can belong to a backfill for the installed version.
            if !first.is_file() {
                continue;
            }
            "update"
        } else {
            "pull"
        };
        let mut done: u64 = 0;
        let mut any_partial = false;
        for (partial, expected_size) in &part_files {
            if let Ok(meta) = fs::metadata(partial) {
                if meta.is_file() && meta.len() > 0 && (*expected_size == 0 || meta.len() <= *expected_size) {
                    done = done.saturating_add(meta.len());
                    any_partial = true;
                }
            }
        }
        let total = entry.total_size_bytes();
        if !any_partial || done == 0 {
            continue;
        }
        // A complete staged file still needs verification and publication.
        let mut value = job_owner::queued(entry, action, None, ctx.now_ms);
        value["completedBytes"] = json!(done);
        if total > 0 {
            value["totalBytes"] = json!(total);
            value["percent"] = json!(((done as f64 / total as f64) * 100.).floor().clamp(0., 99.) as u64);
        }
        job_owner::mark_control(&mut value, false, ctx.now_ms);
        jobs.insert(
            key,
            Job {
                value: Arc::new(Mutex::new(value)),
                control: TransferControl::new(),
                order: next_job_order(),
                active: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            },
        );
    }
    let any_active_download = jobs.iter().any(|((ud, _), job)| {
        ud == &ctx.user_data
            && (job.active.load(Ordering::Acquire) > 0
                || job.value.lock().ok().is_some_and(|v| {
                    matches!(v["status"].as_str(), Some("queued" | "running"))
                }))
    });
    if !any_active_download {
        cleanup_orphaned_staging(&store, &known_ids);
        codevalanche_engine_control::artifact_lease::prune_unused_model_locks(&store);
    }
}
