//! Limits of the existing attention projection, applied after redaction.
//! Strings are truncated on Unicode scalar boundaries. The number of
//! displayed questions is independent of the number allowed at submission.
pub const ITEM_LABEL_SCALARS: usize = 2_000;
pub const COMMAND_SCALARS: usize = 8_192;
pub const CWD_SCALARS: usize = 4_096;
pub const BENIGN_COMMAND_BYTES: usize = 48;
pub const QUESTIONS: usize = 8;
pub const PROMPT_SCALARS: usize = 2_000;
pub const HEADER_SCALARS: usize = 256;
pub const OPTION_LABEL_SCALARS: usize = 256;
pub const OPTION_DESCRIPTION_SCALARS: usize = 1_000;
pub const SERVER_NAME_SCALARS: usize = 200;
