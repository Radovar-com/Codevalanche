//! 1.1.37 (Maintainer, 8 Nov 2026: "no agent may have a limit on sending files and
//! images; it must work everywhere"): what the routes without a file part get,
//! and what a model that cannot see pictures gets. Nothing is refused.
use codevalanche_agent_runtime::runtime::native_plans::{
    claude_content, codex_input, gemini_path,
    paths::{as_files, with_file_paths, with_picture_note, IMAGE_AS_FILE},
    NativeAttachment,
};
use std::path::PathBuf;

fn attachment(kind: &str, name: &str, mime: &str) -> NativeAttachment {
    NativeAttachment {
        kind: kind.into(),
        file_name: name.into(),
        absolute_path: PathBuf::from(if cfg!(windows) { format!(r"C:\work\.creator\chat-attachments\native\run\{name}") } else { format!("/work/.creator/chat-attachments/native/run/{name}") }),
        workspace_relative_path: format!(".creator/chat-attachments/native/run/{name}"),
        mime_type: mime.into(),
        bytes: (kind == "image").then(|| vec![0x89, b'P', b'N', b'G']),
    }
}

#[test]
fn an_agent_without_a_file_part_reads_each_file_from_its_path_in_the_prompt() {
    // ZCode, Pi, Muse, OpenCode, an ACP connection, DeepSeek: the prompt they get.
    let files = [attachment("image", "annotation-1.png", "image/png"), attachment("document", "notes.md", "text/markdown")];
    let prompt = with_file_paths("Fix the header", &files);
    assert!(prompt.starts_with("Fix the header\n\nAttached files (read them from these paths):"), "{prompt}");
    for file in &files {
        assert!(prompt.contains(&format!("- {} ({}, {})", file.absolute_path.display(), file.file_name, file.mime_type)), "{prompt}");
    }
    // A turn of only files still has a prompt; without files the prompt is unchanged.
    assert!(with_file_paths("", &files).starts_with("Attached files"));
    assert_eq!(with_file_paths("Fix the header", &[]), "Fix the header");
}

#[test]
fn a_model_that_cannot_see_pictures_gets_them_as_files_and_is_told_to_say_so() {
    let files = as_files(vec![attachment("image", "annotation-1.png", "image/png"), attachment("document", "notes.md", "text/markdown")]);
    assert_eq!(files[0].kind, IMAGE_AS_FILE);
    assert!(files[0].bytes.is_none());
    assert_eq!(files[1].kind, "document");
    // Claude resolves an @ mention of a picture into an image. Only the document gets one.
    let claude = claude_content("What is wrong here?", &files).unwrap();
    let text = claude.as_str().expect("text only");
    assert!(!text.contains("@.creator/chat-attachments/native/run/annotation-1.png"), "{text}");
    assert_eq!(text, "What is wrong here?\n\n.creator/chat-attachments/native/run/annotation-1.png @.creator/chat-attachments/native/run/notes.md");
    let picture_only = claude_content("Look", &files[..1]).unwrap();
    assert_eq!(picture_only.as_str(), Some("Look\n\n.creator/chat-attachments/native/run/annotation-1.png"));
    // Codex: the file as a mention, never a localImage.
    let codex = codex_input("What is wrong here?", None, &files);
    assert!(codex.as_array().unwrap().iter().all(|item| item["type"] != "localImage"), "{codex}");
    assert!(codex.as_array().unwrap().iter().any(|item| item["type"] == "mention" && item["name"] == "annotation-1.png"), "{codex}");
    // The note, so the reply says the picture was not looked at.
    let prompt = with_picture_note("What is wrong here?".into(), &files);
    assert!(prompt.starts_with("What is wrong here?\n\nNote: this model cannot see pictures"), "{prompt}");
    assert!(prompt.contains("Tell the person"), "{prompt}");
    // A model that sees pictures gets no note.
    let seen = [attachment("image", "annotation-1.png", "image/png")];
    assert_eq!(with_picture_note("Look".into(), &seen), "Look");
}

#[test]
fn a_vision_model_gets_the_annotation_picture_itself() {
    // Bug 12's case: an annotation with its picture, on Claude and Codex.
    let files = [attachment("image", "annotation-1.png", "image/png")];
    let claude = claude_content("- element: <h3>", &files).unwrap();
    assert!(claude.as_array().unwrap().iter().any(|block| block["type"] == "image" && block["source"]["media_type"] == "image/png"), "{claude}");
    let codex = codex_input("- element: <h3>", None, &files);
    assert!(codex.as_array().unwrap().iter().any(|item| item["type"] == "localImage"), "{codex}");
}

#[test]
fn gemini_reads_a_mentioned_path_back_exactly() {
    // `escapePath` / `unescapePath` of the installed CLI: quoted on Windows, escaped elsewhere.
    if cfg!(windows) {
        assert_eq!(gemini_path(r"C:\Users\Ana Maria\x (1).png"), r#""C:\Users\Ana Maria\x (1).png""#);
    } else {
        assert_eq!(gemini_path("/home/ana maria/x (1).png"), r"/home/ana\ maria/x\ \(1\).png");
    }
}

/// One text item: the person's words, then the files by path in their order; then the native items.
#[test]
fn codex_reads_the_persons_words_then_each_files_path_once_and_nothing_of_the_app() {
    let mut spaced = attachment("document", "notes.md", "text/markdown");
    spaced.workspace_relative_path = "C:/My Docs/notes.md".into();
    let files = [attachment("image", "shot.png", "image/png"), attachment("document", "marker.txt", "text/plain"), spaced];
    let path = |index: usize| files[index].absolute_path.clone();
    let marker = ".creator/chat-attachments/native/run/marker.txt";
    assert_eq!(codex_input("Compare them", None, &files), serde_json::json!([
        {"type":"text","text":format!("Compare them\n\n{marker} \"C:/My Docs/notes.md\""),"text_elements":[]},
        {"type":"localImage","path":path(0)},
        {"type":"mention","name":"marker.txt","path":path(1)},
        {"type":"mention","name":"notes.md","path":path(2)},
    ]));
    assert_eq!(codex_input("", None, &files[..1]), serde_json::json!([{"type":"localImage","path":path(0)}]));
    assert_eq!(codex_input("", None, &files[1..2]), serde_json::json!([
        {"type":"text","text":marker,"text_elements":[]}, {"type":"mention","name":"marker.txt","path":path(1)},
    ]));
    assert_eq!(codex_input("", None, &[]), serde_json::json!([]));
}
