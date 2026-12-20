use std::{path::Path, time::Duration};

use codevalanche_fs_journal::{atomic::AtomicWrite, FsErrorCode};
use napi::{
    bindgen_prelude::{AsyncTask, Buffer},
    Env, Result, Task,
};
use napi_derive::napi;

#[napi(object)]
pub struct DurablePublication {
    pub code: Option<String>,
    pub message: Option<String>,
}

fn publish(
    target_path: &str,
    bytes: &[u8],
    budget_ms: u32,
    use_private_stage: bool,
    nonce: &str,
) -> DurablePublication {
    let result = AtomicWrite::publish_application_record(
        Path::new(target_path),
        bytes,
        Duration::from_millis(u64::from(budget_ms)),
        use_private_stage,
        nonce,
    );
    match result {
        Ok(()) => DurablePublication {
            code: None,
            message: None,
        },
        Err(error) => DurablePublication {
            code: Some(
                match error.code {
                    FsErrorCode::InvalidPath | FsErrorCode::PathEscape => "EINVAL",
                    FsErrorCode::NotFound => "ENOENT",
                    FsErrorCode::AlreadyExists => "EEXIST",
                    FsErrorCode::WrongKind => "EISDIR",
                    FsErrorCode::UnexpectedLink => "ELOOP",
                    FsErrorCode::PermissionDenied => "EACCES",
                    FsErrorCode::LockBusy => "EBUSY",
                    _ => "EIO",
                }
                .into(),
            ),
            message: Some(error.to_string()),
        },
    }
}

#[napi]
pub fn publish_durable_file(
    target_path: String,
    bytes: Buffer,
    budget_ms: u32,
    use_private_stage: bool,
    nonce: String,
) -> DurablePublication {
    publish(&target_path, &bytes, budget_ms, use_private_stage, &nonce)
}

pub struct DurablePublicationTask {
    target_path: String,
    bytes: Vec<u8>,
    budget_ms: u32,
    use_private_stage: bool,
    nonce: String,
}

impl Task for DurablePublicationTask {
    type Output = DurablePublication;
    type JsValue = DurablePublication;

    fn compute(&mut self) -> Result<Self::Output> {
        Ok(publish(
            &self.target_path,
            &self.bytes,
            self.budget_ms,
            self.use_private_stage,
            &self.nonce,
        ))
    }

    fn resolve(&mut self, _: Env, outcome: Self::Output) -> Result<Self::JsValue> {
        Ok(outcome)
    }
}

#[napi]
pub fn publish_durable_file_async(
    target_path: String,
    bytes: Buffer,
    budget_ms: u32,
    use_private_stage: bool,
    nonce: String,
) -> AsyncTask<DurablePublicationTask> {
    AsyncTask::new(DurablePublicationTask {
        target_path,
        bytes: bytes.to_vec(),
        budget_ms,
        use_private_stage,
        nonce,
    })
}
