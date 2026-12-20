//! Other systems: process listing is unavailable.
use super::{EndRefusal, Entry, Identity, Measure};
use std::io;

pub(crate) fn entries() -> io::Result<Vec<Entry>> {
    Err(io::Error::from(io::ErrorKind::Unsupported))
}
pub(crate) fn birth(_pid: u32) -> Option<u64> {
    None
}
pub(crate) fn measure(_identity: Identity) -> Option<Measure> {
    None
}
pub(crate) fn terminate(_target: Identity) -> Result<(), EndRefusal> {
    Err(EndRefusal::Failed)
}
