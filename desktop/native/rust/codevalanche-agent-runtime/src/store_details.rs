//! Only the two large arrays of a normal terminal state can be dormant.
//! The header keeps the same key order. All wire, history, policy and
//! mutation boundaries still see complete state or a hard read failure.
use super::*;
use flate2::{write::ZlibEncoder, Compression, Decompress, FlushDecompress, Status};
use std::borrow::Cow;
use std::io::Write;

#[derive(Clone)]
pub(super) struct Details {
    pub(super) zipped: Arc<[u8]>,
    pub(super) raw: usize,
}

impl Details {
    pub(super) fn expand(&self) -> AgentResult<Vec<u8>> {
        if self.raw as u64 > snapshot::codec::MAX_RAW_BYTES {
            return Err(unknown());
        }
        let mut bytes = Vec::with_capacity(self.raw + 1);
        let mut decoder = Decompress::new(true);
        if decoder
            .decompress_vec(&self.zipped, &mut bytes, FlushDecompress::Finish)
            .map_err(|_| unknown())?
            != Status::StreamEnd
            || bytes.len() != self.raw
            || decoder.total_in() != self.zipped.len() as u64
        {
            return Err(unknown());
        }
        Ok(bytes)
    }
}

impl RunIndex {
    pub(super) fn can_defer(&self) -> bool {
        !self.control
            && !self.policy_opaque
            && self.summary["terminal"] == true
            && kernel::RunStatus::read(self.projection.logic_view())
                .is_some_and(kernel::RunStatus::is_terminal)
            && self.projection.outputs.is_empty()
            && self.projection.scalars.is_empty()
    }

    pub(super) fn defer_details(&mut self) -> AgentResult<()> {
        if self.details.is_some() || !self.can_defer() {
            return Ok(());
        }
        let state = self.projection.logic_view();
        let pair = [&state["evidence"], &state["toolCalls"]];
        if !pair.iter().all(|v| v.is_array())
            || pair.iter().all(|v| v.as_array().is_none_or(Vec::is_empty))
            || (!self.projection.shadows.is_empty()
                && pair.iter().any(|v| {
                    crate::projection_legacy_strings::contains_shadows(v, &self.projection.shadows)
                }))
            || self.projection.assert_policy_known().is_err()
        {
            return Ok(());
        }
        let bytes = serde_json::to_string(&pair).map_err(|_| unknown())?;
        // Never defer a literal resembling a legacy string-table handle.
        if bytes.len() < 1024 || bytes.contains("fn3-opaque-") {
            return Ok(());
        }
        let mut encoder = ZlibEncoder::new(Vec::new(), Compression::fast());
        encoder.write_all(bytes.as_bytes())?;
        let zipped = encoder.finish()?.into();
        self.details = Some(Details {
            zipped,
            raw: bytes.len(),
        });
        let state = Arc::make_mut(&mut self.projection.state);
        state["evidence"] = Value::Null;
        state["toolCalls"] = Value::Null;
        Ok(())
    }

    pub(super) fn complete(&self) -> AgentResult<Cow<'_, kernel::WireProjection>> {
        let Some(details) = &self.details else {
            return Ok(Cow::Borrowed(&self.projection));
        };
        let [evidence, tools]: [Value; 2] =
            serde_json::from_slice(&details.expand()?).map_err(|_| unknown())?;
        if !evidence.is_array() || !tools.is_array() {
            return Err(unknown());
        }
        let mut projection = self.projection.clone();
        let state = Arc::make_mut(&mut projection.state);
        state["evidence"] = evidence;
        state["toolCalls"] = tools;
        Ok(Cow::Owned(projection))
    }

    pub(super) fn make_resident(&mut self) -> AgentResult<()> {
        if self.details.is_some() {
            self.projection = self.complete()?.into_owned();
            self.details = None;
            self.snapshot_part = None;
        }
        Ok(())
    }
}
