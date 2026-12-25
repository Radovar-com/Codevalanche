//! The names Claude may call without a question (`agents_tools::claude_pre_allowed`).

use super::{
    agents_tools::{catalog, text, GUIDE},
    agents_tools_computer as computer, agents_tools_reactions as reactions,
};

/// n10 S3 (K7.5, test 11): the only names Claude may call without asking.
/// The guide is read-only; a Computer Use tool's consent is the app's own
/// question per target app (K7.13: a terminal, a browser or a risky action
/// always reaches the person). The reaction tool only puts one of seven emoji
/// in the app's own chat: a question for each would cost more than it says.
/// Nothing else is ever pre-allowed.
pub(super) fn pre_allowed_names(computer: bool, guide: bool, reaction: bool) -> Vec<String> {
    let mut names = Vec::new();
    if computer {
        names = computer::claude_allowed(computer_names());
    }
    if guide {
        names.push(format!("mcp__codevalanche_permission__{GUIDE}"));
    }
    if reaction {
        names.push(format!("mcp__codevalanche_permission__{}", reactions::TOOL));
    }
    names
}
fn computer_names() -> impl Iterator<Item = String> {
    catalog()["computer"].as_array().into_iter().flatten().map(|tool| text(&tool["name"]).to_owned())
}
