use super::*;

impl Conn {
    pub(super) async fn revoke_control(self: &Arc<Self>, device_id: &str, epoch: Value) -> Result<(), String> {
        self.control(json!({ "type": "device.revoke", "deviceId": device_id, "epoch": epoch })).await.map(|_| ())
    }

    pub(super) async fn sync_devices(self: &Arc<Self>, existing: &[Value]) -> Result<(), String> {
        let devices = self.options.devices.get_devices().await?;
        if devices.len() > 256 {
            return Err("relay_registry_invalid".into());
        }
        let ids: HashSet<String> = devices.iter().map(|d| d.device_id.clone()).collect();
        if ids.len() != devices.len() {
            return Err("relay_registry_invalid".into());
        }
        for old in existing {
            let id = old.get("deviceId").and_then(Value::as_str).unwrap_or("");
            if !ids.contains(id) {
                self.revoke_control(id, old.get("epoch").cloned().unwrap_or(Value::Null)).await?;
            }
        }
        for d in devices {
            let skip_or_same = {
                let s = self.state.lock().unwrap();
                s.pair_replies.contains_key(&d.device_id)
                    || s.consumed_pairs.get(&d.device_id).map(|k| k.epoch).unwrap_or(0) >= d.epoch
                    || s.keys.get(&d.device_id).is_some_and(|p| **p == d)
            };
            if !skip_or_same {
                self.enroll(d).await?;
            }
        }
        let stale: Vec<(String, Key)> = {
            let s = self.state.lock().unwrap();
            s.keys.iter().filter(|(id, _)| !ids.contains(*id)).map(|(id, k)| (id.clone(), k.clone())).collect()
        };
        for (device_id, d) in stale {
            let revoke = {
                let mut s = self.state.lock().unwrap();
                let pending: Vec<Arc<Accepted>> = if d.key_kind == KeyKind::Pair {
                    s.accepted_pairs.values().filter(|p| p.active.load(Ordering::SeqCst) && Arc::ptr_eq(&p.key, &d)).cloned().collect()
                } else {
                    vec![]
                };
                let sequence = s.sequences.get(&device_id).copied();
                for p in &pending {
                    *p.sequence.lock().unwrap() = sequence;
                }
                s.keys.remove(&device_id);
                s.sequences.remove(&device_id);
                if pending.is_empty() {
                    true
                } else {
                    s.consumed_pairs.insert(device_id.clone(), d.clone());
                    false
                }
            };
            if revoke {
                self.revoke_control(&device_id, d.epoch.into()).await?;
            }
        }
        Ok(())
    }
}
