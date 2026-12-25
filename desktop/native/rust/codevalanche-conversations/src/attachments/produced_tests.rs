use super::*;

/// The sound and film endings the chat draws a player for, read from the chat itself: the
/// engine has to serve every one of them, or the player shows a file that cannot be played.
#[test]
fn every_sound_and_film_the_chat_plays_is_served() {
    let body = concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../app/studio/_components/CodevalancheStudioChatMessageBody.tsx");
    let source = std::fs::read_to_string(body).expect("the chat message body");
    let lists: Vec<_> = source
        .lines()
        .filter(|line| line.contains("mediaUrl && /") && line.contains(".test(workspacePath)"))
        .filter_map(|line| line.split_once("(?:")?.1.split_once(")$/"))
        .map(|(list, _)| list)
        .collect();
    assert_eq!(lists.len(), 2, "one list of films and one of sounds");
    for ending in lists.iter().flat_map(|list| list.split('|')) {
        assert!(mime(&format!("out/a.{ending}")).is_some_and(is_media), ".{ending} is played in the chat and refused by the engine");
    }
}

#[test]
fn a_file_the_chat_does_not_play_keeps_its_answer() {
    assert_eq!(mime("a.mp3"), Some("audio/mpeg"));
    assert_eq!(mime("a.exe"), None);
    assert!(!is_media(mime("a.png").unwrap_or_default()));
}
