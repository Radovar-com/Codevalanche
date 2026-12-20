//! Verification is a state, never inferred from a cached head or a timestamp.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum VerificationStatus {
    Pending,
    Running,
    Verified,
    Failed(String),
    Cancelled,
}
impl VerificationStatus {
    pub(crate) fn require_verified(&self) -> Result<(), String> {
        match self {
            Self::Verified => Ok(()),
            Self::Pending | Self::Running => Err("journal_verification_pending".into()),
            Self::Failed(reason) => Err(reason.clone()),
            Self::Cancelled => Err("journal_verification_cancelled".into()),
        }
    }
}
