//! 1.1.37 (Maintainer, 8 Nov 2026: "no agent may have a limit on sending files and
//! images; it must work everywhere"): nothing is refused for carrying files.
//!
//! - An agent whose protocol has no file or image part (ZCode, Pi, Muse,
//!   OpenCode, an ACP connection, the managed DeepSeek harness, an ACP agent
//!   for pictures) gets each file's absolute path in its prompt and reads it
//!   with its own tools.
//! - A model that cannot see pictures gets the picture as a file (its path), and
//!   is told so, so that its reply says it could not look at it
//!   ([`as_files`], [`with_picture_note`]).
//!
//! These lines are for the model, not the person's screen.
use super::NativeAttachment;

/// The kind a picture gets when the model cannot see pictures: delivered as a file.
pub const IMAGE_AS_FILE: &str = "image-as-file";
/// A verified earlier image retained by path after a request-size refusal.
pub const HISTORICAL_IMAGE_PATH: &str = "historical-image-path";

/// The prompt followed by the attached files' absolute paths; the prompt itself without any.
pub fn with_file_paths(prompt: &str, attachments: &[NativeAttachment]) -> String {
    if attachments.is_empty() {
        return prompt.to_owned();
    }
    let mut text = prompt.trim_end().to_owned();
    if !text.is_empty() {
        text.push_str("\n\n");
    }
    text.push_str("Attached files (read them from these paths):");
    for attachment in attachments {
        text.push_str(&format!("\n- {} ({}, {})", attachment.absolute_path.display(), attachment.file_name, attachment.mime_type));
    }
    text
}

/// Pictures as plain files, for a model that cannot see them.
pub fn as_files(attachments: Vec<NativeAttachment>) -> Vec<NativeAttachment> {
    attachments
        .into_iter()
        .map(|mut attachment| {
            if attachment.kind == "image" {
                attachment.kind = IMAGE_AS_FILE.into();
                attachment.bytes = None;
            }
            attachment
        })
        .collect()
}

/// The prompt, and when a picture went as a file, the note that says so.
pub fn with_picture_note(prompt: String, attachments: &[NativeAttachment]) -> String {
    if !attachments.iter().any(|attachment| attachment.kind == IMAGE_AS_FILE) {
        return prompt;
    }
    let note = "Note: this model cannot see pictures, so the attached pictures are given only as files (their paths). \
                Tell the person in your reply that you could not look at the pictures themselves.";
    if prompt.trim().is_empty() {
        note.to_owned()
    } else {
        format!("{prompt}\n\n{note}")
    }
}
