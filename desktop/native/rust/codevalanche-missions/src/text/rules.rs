//! `rules.md` as the owner writes it by hand: which parts of it are rules.

/// The heading `memory::create_for_project` starts the file with.
const APP_TITLE: &str = "Owner's rules";

#[derive(PartialEq)]
enum Kind {
    Heading(usize),
    /// Starts with a list mark of so many bytes, at this indent.
    Item { mark: usize, indent: usize },
    /// A rule the app added at the end of the file (`remember`).
    App,
    Text,
    Fence,
}

struct Block {
    kind: Kind,
    text: String,
}

/// Every rule of `rules.md`, in the file's order: a list item with what
/// belongs to it, a paragraph, a fenced block. A heading, or a paragraph that
/// ends in a colon before a list, may turn the meaning of what follows
/// ("Never:"), and the rules are sent newest first, so each rule under it
/// carries it in brackets. One with nothing under it is a rule itself. Not
/// rules: blank and separator lines, comments, the file's title.
/// The app's own rules land at the end of the file, under whatever is there:
/// they never take on a heading.
pub(super) fn rules_of(text: &str) -> Vec<String> {
    let blocks = blocks_of(text);
    let mut rules = vec![];
    let mut headings: Vec<(usize, String)> = vec![];
    let mut lead: Option<String> = None;
    for (i, block) in blocks.iter().enumerate() {
        let rest = &blocks[i + 1..];
        match block.kind {
            Kind::App => {
                rules.push(block.text.clone());
                continue;
            }
            Kind::Item { .. } => {}
            _ => lead = None,
        }
        if let Kind::Heading(level) = block.kind {
            headings.retain(|(above, _)| *above < level);
            if level == 1 && block.text == APP_TITLE { continue; }
            let title = i == 0 && level == 1 && rest.iter().all(|b| b.kind != Kind::Heading(1));
            let mut under = rest.iter().take_while(|b| !matches!(b.kind, Kind::Heading(next) if next <= level));
            if !title && under.all(|b| b.kind == Kind::App) {
                rules.push(labelled(block, &headings, None));
            }
            headings.push((level, label_of(&block.text)));
        } else if block.kind == Kind::Text && introduces(&block.text) && matches!(rest.first(), Some(Block { kind: Kind::Item { .. }, .. })) {
            lead = Some(label_of(&block.text));
        } else {
            rules.push(labelled(block, &headings, lead.as_deref()));
        }
    }
    rules
}

fn introduces(text: &str) -> bool {
    text.trim_end_matches(['*', '_']).ends_with([':', '：'])
}

fn label_of(text: &str) -> String {
    text.trim_matches(['*', '_', ':', '：', ' ']).split_whitespace().collect::<Vec<_>>().join(" ")
}

/// The rule in the owner's words, after the headings it stands under.
fn labelled(block: &Block, headings: &[(usize, String)], lead: Option<&str>) -> String {
    let labels: Vec<&str> = headings.iter().map(|(_, text)| text.as_str()).chain(lead).filter(|text| !text.is_empty()).collect();
    if labels.is_empty() { return block.text.clone(); }
    let label = labels.join(" > ");
    match block.kind {
        Kind::Item { mark, .. } => format!("{}[{label}] {}", &block.text[..mark], block.text[mark..].trim_start()),
        Kind::Fence => format!("[{label}]\n{}", block.text),
        _ => format!("[{label}] {}", block.text),
    }
}

fn blocks_of(text: &str) -> Vec<Block> {
    let lines: Vec<&str> = text.lines().map(str::trim_end).collect();
    let mut blocks: Vec<Block> = vec![];
    let mut blank = true;
    let mut at = 0;
    while at < lines.len() {
        let line = lines[at].trim_start();
        if line.is_empty() {
            blank = true;
            at += 1;
            continue;
        }
        if let Some(end) = comment_end(&lines[at..]) {
            at += end;
            continue;
        }
        let indent = lines[at].len() - line.len();
        let fence = fence_end(&lines[at..]);
        let end = at + fence.unwrap_or(1);
        let body = lines[at..end].join("\n");
        at = end;
        let after_blank = std::mem::replace(&mut blank, false);
        let (heading, mark) = (heading_of(line), list_mark(line));
        let plain = fence.is_none() && heading.is_none() && mark.is_none() && !separates(line);
        if let Some(last) = blocks.last_mut() {
            // A line of "===" or "---" right under a paragraph makes it a heading.
            if last.kind == Kind::Text && !after_blank && fence.is_none() && line.len() > 2 {
                if let Some(level) = ["=", "-"].iter().position(|c| line.trim_start_matches(c).is_empty()) {
                    last.kind = Kind::Heading(level + 1);
                    continue;
                }
            }
            let joined = !after_blank && plain;
            let shown = fence.is_some() && (!after_blank || introduces(&last.text));
            let belongs = match last.kind {
                Kind::Item { indent: own, .. } => indent > own || joined || shown,
                Kind::App => indent > 0,
                Kind::Text => joined || shown,
                Kind::Heading(_) | Kind::Fence => false,
            };
            if belongs {
                last.text.push('\n');
                last.text.push_str(&body);
                continue;
            }
        }
        let (kind, text) = if fence.is_some() {
            (Kind::Fence, body)
        } else if separates(line) {
            blank = true;
            continue;
        } else if let Some((level, text)) = heading {
            (Kind::Heading(level), text.to_owned())
        } else if line.starts_with("- ") && line.get(12..).is_some_and(|rest| rest.starts_with(" [owner_decision")) {
            (Kind::App, line.to_owned())
        } else if let Some(mark) = mark {
            (Kind::Item { mark, indent }, line.to_owned())
        } else {
            (Kind::Text, line.to_owned())
        };
        blocks.push(Block { kind, text });
    }
    blocks
}

/// `## Never` and `## Never ##`.
fn heading_of(line: &str) -> Option<(usize, &str)> {
    let text = line.trim_start_matches('#');
    let level = line.len() - text.len();
    ((1..=6).contains(&level) && text.starts_with(char::is_whitespace)).then(|| (level, text.trim_end_matches('#').trim()))
}

/// The bytes of `- `, `* `, `+ `, `• `, `1. ` or `1) ` at the start of the line.
fn list_mark(line: &str) -> Option<usize> {
    let rest = line.strip_prefix(['-', '*', '+', '•'])
        .or_else(|| line.trim_start_matches(|c: char| c.is_ascii_digit()).strip_prefix(['.', ')']).filter(|_| line.starts_with(|c: char| c.is_ascii_digit())))?;
    (rest.starts_with([' ', '\t']) && !separates(line)).then_some(line.len() - rest.len() + 1)
}

/// `---`, `* * *`, or a list mark with nothing after it.
fn separates(line: &str) -> bool {
    line.chars().all(|c| matches!(c, '-' | '*' | '_' | '=' | '+' | '•' | ' ' | '\t'))
}

/// How many of `lines` the comment they start with takes. One that never
/// ends, or has the owner's words after it, is text: nothing is lost.
fn comment_end(lines: &[&str]) -> Option<usize> {
    if !lines[0].trim_start().starts_with("<!--") { return None; }
    let last = lines.iter().position(|line| line.contains("-->"))?;
    lines[last].ends_with("-->").then_some(last + 1)
}

/// How many of `lines` the fenced block they start with takes; one that is
/// never closed is text, so it cannot take the rest of the file with it.
fn fence_end(lines: &[&str]) -> Option<usize> {
    let line = lines[0].trim_start();
    let mark = line.chars().next().filter(|c| matches!(c, '`' | '~'))?;
    let info = line.trim_start_matches(mark);
    let length = line.len() - info.len();
    if length < 3 || info.contains('`') { return None; }
    lines[1..].iter().position(|line| {
        let line = line.trim_start();
        line.len() >= length && line.trim_start_matches(mark).is_empty()
    }).map(|closing| closing + 2)
}

#[cfg(test)]
mod tests {
    use super::rules_of;
    use crate::text::{agent_memory_block, coordinator_memory, entries_of};

    #[test]
    fn every_way_the_owner_writes_a_rule_reaches_the_agents_and_the_coordinator() {
        let file = "# Owner's rules\n\nNever push to main\nwithout asking me.\n\n* Star\n+ Plus\n1. First\n2) Second\n- [ ] Box\n\
            - Outer\n  - inner\n    1. deeper\n\n  its second paragraph\n- Long one\nthat wraps\n\nUse this command:\n\n```sh\n# not a heading\n\n- not an item\n```\n\nPlain last one\n";
        let rules = rules_of(file);
        assert_eq!(rules, ["Never push to main\nwithout asking me.", "* Star", "+ Plus", "1. First", "2) Second", "- [ ] Box",
            "- Outer\n  - inner\n    1. deeper\n  its second paragraph", "- Long one\nthat wraps",
            "Use this command:\n```sh\n# not a heading\n\n- not an item\n```", "Plain last one"]);
        let (agent, [part, _]) = agent_memory_block(Some(file), None);
        assert_eq!((part.included, part.total), (10, 10));
        let coordinator = coordinator_memory(Some(file), None, None, &[]);
        for rule in &rules {
            assert!(agent.contains(rule) && coordinator.contains(rule), "{rule}");
        }
        assert!(agent.starts_with("[Project memory, from the app]\nOwner's rules, newest first:\nPlain last one\n"));
    }

    #[test]
    fn a_rule_keeps_the_heading_that_gives_it_its_meaning() {
        assert_eq!(rules_of("# My rules\n## Code\n### Never\n- push\n- deploy\n### Always:\nTest it.\n## Never touch prod\n## Style\nTabs\n"),
            ["- [My rules > Code > Never] push", "- [My rules > Code > Never] deploy", "[My rules > Code > Always] Test it.",
             "[My rules] Never touch prod", "[My rules > Style] Tabs"]);
        assert_eq!(rules_of("**Never do these:**\n\n1. push\n2. deploy\n\nAsk first.\n\nNever\n---\n- spend\n```\nx\n```\n"),
            ["1. [Never do these] push", "2. [Never do these] deploy", "Ask first.", "- [Never] spend\n```\nx\n```"]);
        assert_eq!(rules_of("# Never push\n\n# Always test\n"), ["Never push", "Always test"], "headings used as the rules");
        assert_eq!(rules_of("Remember this:\n"), ["Remember this:"], "with nothing under it, it is all there is");
    }

    #[test]
    fn a_rule_the_app_added_never_takes_on_the_heading_it_landed_under() {
        let app = "- 2026-12-23 [owner_decision, message m1]: Run the tests.\n  Always.";
        assert_eq!(rules_of(&format!("## Never\n- push\n{app}\nAsk first\n")), ["- [Never] push", app, "[Never] Ask first"]);
        assert_eq!(rules_of(&format!("# Rules\n\nAlways ask before:\n{app}\n")), ["[Rules] Always ask before:", app]);
        assert_eq!(rules_of(&format!("Never:\n- push\n{app}")), ["- [Never] push", app]);
    }

    #[test]
    fn what_is_no_rule_is_not_sent_or_counted_and_nothing_else_is_lost() {
        for empty in ["", "# Owner's rules\n\n", "# My project\n", "<!-- one\n- old rule\n-->\n\n---\n* * *\n-\n"] {
            assert_eq!(rules_of(empty), [""; 0], "{empty:?}");
            assert_eq!(agent_memory_block(Some(empty), None).1[0].total, 0);
        }
        assert_eq!(rules_of("```\n- kept\n"), ["```", "- kept"], "a fence that never closes takes nothing with it");
        assert_eq!(rules_of("<!-- open\n\n- kept\n"), ["<!-- open", "- kept"]);
    }

    /// The version an agent has is of these entries: one written this way
    /// must not look changed after an update of the app.
    #[test]
    fn a_file_of_plain_items_reads_as_before() {
        let file = "# Owner's rules\n\n- 2026-12-01 [owner_decision, message m]: One\n  more\n- Two\n\t- nested\n\n- Three\n";
        assert_eq!(rules_of(file), entries_of(file, false));
    }
}
