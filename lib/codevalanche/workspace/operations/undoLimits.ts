/** Owner-approved complete operation Undo, including every path in its selection. */
export const CODEVALANCHE_WORKSPACE_OPERATION_UNDO_MAX_PATHS = 2_000

/**
 * The most files one Undo can restore today. The Rust project write takes a whole
 * Undo in one transaction and refuses more than 512 files
 * (`codevalanche-projects/src/files.rs`), so a larger Undo is not offered.
 */
export const CODEVALANCHE_WORKSPACE_UNDO_TRANSACTION_MAX_PATHS = 512
