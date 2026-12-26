//! What one name of the folder holds now.
use super::*;

impl TurnStore {
    pub(super) fn current_node(&self, path: &Path) -> FsResult<Option<Node>> {
        Self::present(turn_tree::inspect_node(&self.filesystem, path, &self.limits))
    }
    /// `current_node` with a kept copy of the content, for a snapshot that will name it.
    pub(super) fn kept_node(&self, path: &Path) -> FsResult<Option<Node>> {
        Self::present(turn_tree::read_node(&self.filesystem, path, &self.blobs, &self.limits))
    }
    fn present(node: FsResult<Option<Node>>) -> FsResult<Option<Node>> {
        match node {
            Err(error)
                if matches!(
                    error.code,
                    FsErrorCode::NotFound | FsErrorCode::WrongKind | FsErrorCode::UnexpectedLink
                ) =>
            {
                Ok(None)
            }
            value => value,
        }
    }
}
