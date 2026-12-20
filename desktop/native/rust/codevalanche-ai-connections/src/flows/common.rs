//! What both flow services share: the session digest, the JSON the routes answer
//! with, and the cell a repeated request waits on.
use crate::configured::ojson::write_string;
use sha2::{Digest, Sha256};
use std::sync::{Arc, Condvar, Mutex};

pub fn digest(value: &str) -> String {
    format!("{:x}", Sha256::digest(value.as_bytes()))
}
/// `JSON.stringify([tenantId, userId])`: the server-side session key both routes hash.
pub fn session_key(tenant_id: &str, user_id: &str) -> String {
    let mut out = String::from("[");
    write_string(&mut out, tenant_id);
    out.push(',');
    write_string(&mut out, user_id);
    out.push(']');
    out
}
/// `JSON.stringify` of an array of strings and nulls.
pub fn json_list(items: &[Option<&str>]) -> String {
    let mut out = String::from("[");
    for (index, item) in items.iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        match item {
            Some(text) => write_string(&mut out, text),
            None => out.push_str("null"),
        }
    }
    out.push(']');
    out
}
pub fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// A promise: finished once, awaited by any number of threads.
pub struct Gate<T: Clone> {
    value: Mutex<Option<T>>,
    changed: Condvar,
}
impl<T: Clone> Gate<T> {
    pub fn new() -> Arc<Self> {
        Arc::new(Self { value: Mutex::new(None), changed: Condvar::new() })
    }
    pub fn finish(&self, value: T) {
        *lock(&self.value) = Some(value);
        self.changed.notify_all();
    }
    pub fn wait(&self) -> T {
        let mut value = lock(&self.value);
        loop {
            if let Some(done) = value.as_ref() {
                return done.clone();
            }
            value = self.changed.wait(value).unwrap_or_else(|e| e.into_inner());
        }
    }
}
