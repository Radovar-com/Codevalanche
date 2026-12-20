use super::{unsigned_mutation, RuntimeStore};
use crate::{AgentError, AgentResult};
use codevalanche_agent_durable_writer::CommittedHead;
use std::{io, sync::mpsc::Receiver};

impl RuntimeStore {
    pub fn last_committed_head(&self) -> AgentResult<CommittedHead> {
        let _index = self.lock()?;
        self.writer
            .as_ref()
            .ok_or_else(unsigned_mutation)?
            .last_committed_head()
            .map_err(AgentError::from)
    }

    pub(crate) fn compaction_notifications(&self) -> io::Result<Option<Receiver<()>>> {
        self.writer
            .as_ref()
            .map(|writer| writer.compaction_notifications())
            .transpose()
    }

    pub(crate) fn committed_live_bytes(&self) -> Option<u64> {
        self.writer.as_ref()?.committed_live_bytes()
    }

    pub(crate) fn arm_compaction_at(&self, threshold: u64) {
        if let Some(writer) = &self.writer {
            writer.arm_compaction_at(threshold);
        }
    }
}
