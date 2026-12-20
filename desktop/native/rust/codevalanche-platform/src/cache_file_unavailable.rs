//! No cache maintenance without the exclusive, non-following handle protocol.
//! Nothing may be pinned, scheduled, opened for eviction or discarded here.
use std::{
    fs::{File, Metadata, OpenOptions},
    path::Path,
};

pub fn pin(_: &Path) -> Option<Vec<File>> {
    None
}
pub fn pin_one(_: &Path) -> Option<File> {
    None
}
pub fn local(_: &Metadata) -> bool {
    false
}
pub fn discard(_: &Path, _: impl FnOnce(&mut File, &Metadata) -> bool) -> bool {
    false
}
pub const SUPPORTED: bool = false;

pub fn modified(_: &Metadata) -> Option<u64> {
    None
}
pub fn claim_options() -> Option<fn(&mut OpenOptions)> {
    None
}
