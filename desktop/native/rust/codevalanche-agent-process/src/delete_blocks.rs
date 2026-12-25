//! The second reading of a command for [`crate::delete_scope`]: deletes inside
//! blocks, lists and computed arguments. It only ever adds refusals to the
//! plain reading. It reads text and runs nothing, so a program that deletes by
//! its own means (a script, `git clean`, an interpreter) is not seen here.
use crate::delete_scope::{another_drive, deletes, holds, inline_script, known_path, moves, name, outside, posix, refuses_robocopy_mirror, searches_below, targets, ProjectFolders};
use crate::delete_quotes::{arithmetic, line_end, quoted, runs_in_heredoc, runs_in_string, Tag};
use crate::delete_values::{begins_with_ls, feeds_the_project, lists, matched, passes_on, shape, takes_nothing, wanders, Names, Shape, Text};
use std::path::{Path, PathBuf};

#[derive(Default)]
pub(crate) struct Segment {
    pub words: Vec<String>,
    /// Which words are one quoted text and nothing else.
    pub quoted: Vec<bool>,
    /// A `$` stands in it outside single quotes: this shell replaces it before
    /// the one that is given the text.
    replaced: bool,
    /// A heredoc that a shell runs starts here, or a file is its input.
    script: bool,
    pub reads: bool,
    /// The first word is `name=` and one quoted text.
    pub glued: bool,
    /// The character that ended it: `A` for `&&`, `O` for `||`, `;` for a line.
    pub ended: char,
    /// Ended by `(` or `{`: what follows is computed, or a block.
    opened: bool,
    /// How many `(` and `{` are open where it starts.
    depth: usize,
    /// Its input is the output of the segment before it.
    piped: bool,
    /// The commands its strings and heredocs run.
    computed: Vec<String>,
}

impl Segment {
    pub(crate) fn depth(&self) -> usize {
        self.depth
    }
}

/// Words that only introduce the command after them.
fn introduces(word: &str) -> bool {
    matches!(word, "then" | "do" | "else" | "elif" | "while" | "until" | "!" | "." | "return" | "=")
        || word.split_once('=').is_some_and(|(name, _)| !name.is_empty() && name.chars().all(|c| c.is_alphanumeric() || c == '_'))
}

/// Programs that run the command named somewhere in their arguments. The `if`
/// of cmd and Bash does the same.
fn runs(word: &str) -> bool {
    matches!(word, "if" | "time" | "timeout" | "nice" | "sudo" | "nohup" | "command" | "builtin" | "exec" | "call" | "env" | "xargs" | "wsl" | "start" | "start-process" | "saps" | "doas" | "ionice" | "busybox" | "stdbuf" | "setsid")
}

/// Whether only options, their values and durations stand before the command:
/// `xargs git rm` runs git, and `command -v rm` runs nothing.
fn runs_the_next(before: &[String], xargs: bool) -> bool {
    let option = |word: &str| word.is_empty() || word.starts_with(['-', '/']);
    let takes = |word: &str| option(word) && !(xargs && takes_nothing(word));
    !before.iter().any(|word| word.eq_ignore_ascii_case("-v")) && before.iter().enumerate().all(|(at, word)| {
        option(word) || word.contains('=') || word.starts_with(|c: char| c.is_ascii_digit()) || (at > 0 && takes(&before[at - 1])) || runs(&name(word))
    })
}

fn shell(word: &str) -> bool {
    posix(word) || matches!(word, "powershell" | "pwsh" | "cmd")
}

/// Whether the command runs what it is given as input: `bash`, `wsl bash`.
fn reads_a_script(words: &[String]) -> bool {
    words.first().is_some_and(|first| shell(&name(first)) || name(first) == "wsl" || runs(&name(first)) && words.iter().any(|word| shell(&name(word))))
}

/// The names the command gives to other commands: `alias up='cd ..'`,
/// `Set-Alias x Remove-Item`.
fn aliases(segments: &[Segment]) -> Vec<(String, String)> {
    segments.iter().filter_map(|segment| Some((segment, segment.words.iter().position(|word| matches!(name(word).as_str(), "alias" | "set-alias" | "sal" | "new-alias" | "nal"))?))).flat_map(|(segment, at)| {
        let given: Vec<_> = segment.words[at + 1..].iter().filter(|word| !word.starts_with('-')).collect();
        let pair = (given.len() == 2 && !given[0].contains('=')).then(|| (given[0].clone(), given[1].clone()));
        given.into_iter().filter_map(|word| word.split_once('=')).map(|(name, value)| (name.to_owned(), value.to_owned())).chain(pair).collect::<Vec<_>>()
    }).collect()
}

/// Beyond it, what a name holds when a shell runs it is not followed.
const MOST_TEXTS: usize = 64;

/// The texts the command gives to the name in `word`, `$name` or `${name}`.
fn kept_texts<'a>(segments: &'a [Segment], word: &str) -> Vec<(&'a str, bool)> {
    let Some(wanted) = word.trim().strip_prefix('$').map(|name| name.trim_start_matches('{').trim_end_matches('}')).filter(|name| !name.is_empty()) else { return vec![] };
    segments.iter().flat_map(|segment| segment.words.iter().enumerate().filter_map(move |(at, word)| {
        let text = match word.split_once('=') {
            Some((name, text)) if name.eq_ignore_ascii_case(wanted) => text,
            _ if word.strip_prefix('$').is_some_and(|name| name.eq_ignore_ascii_case(wanted)) && segment.words.get(at + 1).is_some_and(|next| next == "=") => segment.words.get(at + 2)?,
            _ => return None,
        };
        Some((text, segment.replaced))
    })).collect()
}

/// The names a command gives to folders outside: `ln -s ../x name`,
/// `mklink /J name ..\x`, `New-Item -ItemType Junction -Path name -Target ..\x`.
fn links_outside(words: &[String], workspace: &ProjectFolders, cwd: Option<&Path>) -> Vec<String> {
    let last = |path: &str| path.trim_end_matches(['/', '\\']).rsplit(['/', '\\']).next().unwrap_or(path).to_owned();
    let Some(at) = words.iter().position(|word| matches!(name(word).as_str(), "ln" | "mklink" | "new-item" | "ni")) else { return vec![] };
    let (program, args) = (name(&words[at]), &words[at + 1..]);
    // Each link, the folder its target is read from, and the target.
    let mut made: Vec<(String, String, &str)> = vec![];
    let above = |link: &str| link.trim_end_matches(['/', '\\']).rfind(['/', '\\']).map_or(".".to_owned(), |slash| link[..=slash].to_owned());
    if program == "ln" {
        let paths: Vec<_> = args.iter().filter(|arg| !arg.starts_with('-')).map(String::as_str).collect();
        match paths.as_slice() {
            [] => {}
            [target] => made.push((last(target), ".".into(), target)),
            [targets @ .., link] => {
                let inside = link.ends_with('/') || targets.len() > 1 || cwd.and_then(|cwd| known_path(workspace, cwd, link)).is_none_or(|link| link.is_dir());
                for target in targets {
                    if inside {
                        made.push((last(target), (*link).to_owned(), target));
                    }
                    if targets.len() == 1 {
                        made.push((last(link), above(link), target));
                    }
                }
            }
        }
    } else if program == "mklink" {
        let paths: Vec<_> = args.iter().filter(|arg| !(arg.starts_with('/') && arg.len() == 2)).collect();
        if let [link, target, ..] = paths.as_slice() {
            made.push((last(link), if args.iter().any(|arg| arg.eq_ignore_ascii_case("/j")) { ".".into() } else { above(link) }, target));
        }
    } else {
        let given = |option: &[&str]| args.iter().position(|arg| option.iter().any(|option| arg.eq_ignore_ascii_case(option))).and_then(|at| args.get(at + 1));
        if let Some(target) = given(&["-target", "-value"]) {
            let link = given(&["-name"]).or_else(|| given(&["-path"])).or_else(|| (0..args.len()).find(|&at| !args[at].starts_with('-') && !at.checked_sub(1).is_some_and(|before| args[before].starts_with('-') && !args[before].eq_ignore_ascii_case("-force"))).map(|at| &args[at]));
            let junction = args.iter().any(|arg| arg.eq_ignore_ascii_case("junction"));
            made.extend(link.map(|link| (last(link), if junction { ".".into() } else { above(link) }, target.as_str())));
        }
    }
    made.into_iter().filter(|(_, from, target)| {
        let whole = Path::new(target).is_absolute() || target.starts_with(['/', '\\', '~', '$', '%']);
        let path = if whole || from == "." { (*target).to_owned() } else { format!("{}/{target}", from.trim_end_matches(['/', '\\'])) };
        // The project itself is not outside.
        cwd.and_then(|cwd| known_path(workspace, cwd, &path)).is_none_or(|path| !path.canonicalize().is_ok_and(|path| workspace.is_a_folder(&path))) && outside(&[&path], workspace, cwd)
    }).map(|(name, ..)| name).collect()
}

/// Whether `path` goes through one of `links`, and does not only name it.
fn through(links: &[String], path: &str) -> bool {
    path.rsplit_once(['/', '\\']).is_some_and(|(before, _)| before.split(['/', '\\']).any(|part| links.iter().any(|link| link.eq_ignore_ascii_case(part))))
}

/// `powershell`: the command is known to be read by PowerShell.
pub(crate) fn refuses(command: &str, workspace: &ProjectFolders, cwd: Option<PathBuf>, powershell: bool) -> bool {
    // `\"` closes a string in PowerShell and not in Bash. A folder change in
    // `( )` ends with it in Bash and stays in PowerShell.
    [false, true].into_iter().any(|bash| refuses_reading(command, bash, powershell, workspace, cwd.clone()))
}

/// The Bash `if` is followed by the command it asks; the one of cmd by a test
/// and then the command it runs.
fn asks_a_command(words: &[String]) -> bool {
    words.first().is_some_and(|word| word == "if") && words.get(1).is_some_and(|next| {
        matches!(next.as_str(), "[" | "[[" | "!")
            || !matches!(next.to_ascii_lowercase().as_str(), "exist" | "not" | "defined" | "errorlevel" | "cmdextversion")
                && !next.starts_with(['/', '"', '%'])
                && !words.iter().skip(1).take(3).any(|word| word.contains("==") || matches!(word.to_ascii_lowercase().as_str(), "equ" | "neq" | "lss" | "leq" | "gtr" | "geq"))
    })
}

/// `rm -f`, `rm -rf`: PowerShell refuses these options of its own `rm`. Outside
/// Windows it has none and runs the program.
fn only_bash(program: &str, args: &[String]) -> bool {
    program == "rm" && args.iter().any(|arg| arg.strip_prefix('-').is_some_and(|flags| flags.contains('f') && flags.chars().all(|c| "rfvRdI".contains(c))))
}

/// `find . \( -name a -o -name b \) | xargs …`, read as PowerShell up to the
/// `xargs` at `at`: there `-name` would be a command, which does not exist, and
/// nothing of the line runs.
fn groups_as_bash(segments: &[Segment], at: usize) -> bool {
    let Some(from) = segments[..at].iter().rposition(|segment| segment.words.first().is_some_and(|word| word == "find")) else { return false };
    segments[from].ended == '(' && segments[from].words.last().is_some_and(|word| word == "\\")
        && segments[from + 1].words.first().is_some_and(|word| word.starts_with('-'))
        && segments[at - 1].ended == '|' && segments[from..at - 1].iter().all(|segment| matches!(segment.ended, '(' | ')'))
}

/// PowerShell prints a listing as a table with the folder in it. A plain `rm`
/// deletes no folder, and a path without spaces is not taken for several.
fn survives_a_table(args: &[String], here: Option<&Path>) -> bool {
    args.iter().all(|arg| matches!(arg.as_str(), "-f" | "-v")) && here.is_some_and(|here| !here.to_string_lossy().contains(char::is_whitespace))
}

fn refuses_reading(command: &str, bash: bool, powershell: bool, workspace: &ProjectFolders, cwd: Option<PathBuf>) -> bool {
    let outer = command;
    // Every folder a command may run in: a folder change in a branch, in a
    // subshell or to a folder that is not there may not have happened.
    let text = Text::new(outer);
    // With each, the folder its shell started in: .NET stays there.
    let mut scopes = vec![(command.to_owned(), vec![cwd.clone()], false, vec![cwd])];
    let mut direct = !powershell || cfg!(windows);
    let mut budget = (outer.len() + 64) * 64;
    while let Some((command, mut folders, blind, start)) = scopes.pop() {
        // Commands inside commands without end.
        let Some(rest) = budget.checked_sub(command.len() + 16) else { return true };
        budget = rest;
        let segments = segments(&command, bash);
        // No command is written this deep, and it is long to follow.
        if segments.iter().any(|segment| segment.depth > 200) {
            return true;
        }
        let shape = shape(&segments);
        let still = folders.len() == 1;
        // The lines of a heredoc are read in place, but another shell runs them.
        let blind = blind || segments.iter().any(|segment| segment.script);
        let mut names = Names::read(&text, &command, &segments, &shape, workspace, folders.first().and_then(|here| here.as_deref()).filter(|_| still));
        // The folders at each open `(`, those a failed `cd` of this `&&` chain
        // would have left, and the folders the command makes.
        let (mut opened, mut otherwise, mut made) = (vec![], Vec::new(), Vec::<(PathBuf, Option<usize>)>::new());
        names.blind = blind;
        // A pattern through a link this command makes is not seen now.
        let makes_a_link = |segment: &&Segment| segment.words.iter().any(|word| matches!(name(word).as_str(), "ln" | "mklink" | "junction" | "symboliclink"));
        let links = segments.iter().any(|segment| makes_a_link(&segment));
        // The names this command gives to folders outside.
        let mut linked: Vec<String> = vec![];
        let aliases = aliases(&segments);
        let mut item: Option<Item> = None;
        let mut left = Vec::new();
        let mut branches = 0usize;
        // Whether every folder listed in this pipeline belongs to the project.
        let mut listed = None;
        for (at, segment) in segments.iter().enumerate() {
            let begun = at.checked_sub(1).map_or('\0', |before| segments[before].ended);
            if !matches!(begun, 'A' | '|') && !otherwise.is_empty() {
                folders.append(&mut otherwise);
                folders.sort();
                folders.dedup();
            }
            if bash && !shape.broken {
                match begun {
                    '(' => opened.push(Some((folders.clone(), left.clone()))),
                    '{' => opened.push(None),
                    ')' | '}' => if let Some(Some(before)) = opened.pop() {
                        (folders, left) = before;
                    },
                    _ => {}
                }
            }
            scopes.extend(segment.computed.iter().map(|script| (script.clone(), folders.clone(), blind, start.clone())));
            if matches!(begun, ';' | 'A' | 'O' | '&') && item.as_ref().is_some_and(|item: &Item| segments[at - 1].depth <= item.depth) {
                item = None;
            }
            for body in shape.loops.iter().filter(|(start, _)| *start == at) {
                let means = |at: usize, words: &[String]| means(words, &names, at, &shape, item.as_ref());
                if wanders(&segments, &shape, *body, &folders, &means, workspace) {
                    folders = vec![None];
                }
            }
            if links {
                let words = means(&segment.words, &names, at, &shape, None);
                linked.extend(folders.iter().flat_map(|here| links_outside(&words, workspace, here.as_deref())));
            }
            let mut own = segment.words.clone();
            if let Some((_, value)) = own.first().filter(|first| first.starts_with('$')).and_then(|first| first.split_once('=')) {
                own[0] = value.to_owned();
            }
            let mut words = own.as_slice();
            if words.is_empty() {
                continue;
            }
            if segment.depth == 0 && !segment.piped {
                listed = None;
            }
            // PowerShell: `$x = 'rm', 'y'`, `@('rm', 'y')` and `'rm' { }` hold
            // text; a quoted command needs `&` before it.
            let array = begun == '(' && segments[at - 1].words.last().is_some_and(|word| word.ends_with('@'));
            let texts = segment.quoted.iter().all(|quoted| *quoted);
            if array && texts || matches!(begun, '{' | '}') && segment.ended == '{' && texts && words.len() == 1 {
                item = array.then(|| written(&segment.words)).flatten().map(|texts| Item { texts, depth: segment.depth - 1, consumed: false });
                continue;
            }
            if words.len() > 2 && words[0].starts_with('$') && words[1] == "=" && segment.quoted[2] {
                continue;
            }
            if segment.ended == '|' && !segment.piped {
                let texts = if texts { written(&segment.words) } else { numbers(&segment.words) };
                item = texts.map(|texts| Item { texts, depth: segment.depth, consumed: false });
            } else {
                item = item.and_then(|item| item.after(segment));
            }
            if words.len() > 2 && words[0].starts_with('$') && matches!(words[1].as_str(), "=" | "+=") {
                words = &words[2..];
            }
            match words[0].as_str() {
                "fi" | "done" => branches = branches.saturating_sub(1),
                "then" | "do" => branches += 1,
                _ => {}
            }
            while words.first().is_some_and(|first| introduces(&first.to_ascii_lowercase())) {
                words = &words[1..];
            }
            let mut perhaps = branches > 0 || segment.depth > 0 || segment.piped;
            let mut fed = false;
            while asks_a_command(words) {
                perhaps = true;
                words = &words[1..];
                while words.first().is_some_and(|first| introduces(&first.to_ascii_lowercase())) {
                    words = &words[1..];
                }
            }
            if let Some(first) = words.first().map(|first| name(first)).filter(|first| runs(first)) {
                let known = |word: &String| {
                    let word = name(word.trim_start_matches('@'));
                    deletes(&word) || shell(&word) || moves(&word) || matches!(word.as_str(), "find" | "robocopy")
                };
                let Some(run) = words.iter().skip(1).position(known) else { continue };
                if first != "if" && !runs_the_next(&words[1..=run], first == "xargs") {
                    continue;
                }
                if !bash && direct && !powershell && first == "xargs" && groups_as_bash(&segments, at) {
                    // Only Bash runs it, in the next reading.
                    continue;
                }
                fed = first == "xargs" && !(passes_on(&words[1..=run]) && deletes(&name(&words[run + 1]))
                    && folders.iter().all(|here| feeds_the_project(&segments, at, workspace, here.as_deref())
                        && (bash || !begins_with_ls(&segments, at, workspace, here.as_deref()) || direct && !powershell && survives_a_table(&words[run + 2..], here.as_deref()))));
                let from_list = first == "xargs" && !fed;
                if from_list && targets(&words[run + 2..]).is_empty() {
                    continue;
                }
                perhaps = true;
                words = &words[run + 1..];
            }
            let Some((first, args)) = words.split_first() else { continue };
            let program = name(first.trim_start_matches('@'));
            for (_, value) in aliases.iter().filter(|(alias, _)| alias == first) {
                scopes.push((format!("{value} {}", args.join(" ")), folders.clone(), true, start.clone()));
                if value.split(|c: char| !c.is_alphanumeric() && c != '-').any(|word| moves(&name(word)) || matches!(word, "sl" | "Push-Location")) {
                    folders = vec![None];
                }
            }
            let any = |refused: &dyn Fn(Option<&Path>) -> bool| folders.iter().any(|folder| refused(folder.as_deref()));
            // What the pipeline prints may pass through more than one program.
            // `… | (cd x; bash)`: what is in the group reads what the group is given.
            let mut fed_at = at;
            while !segments[fed_at].piped {
                let group = segments[..fed_at].iter().rposition(|before| before.depth < segments[fed_at].depth);
                let Some(group) = group.filter(|&group| segments[group].words.is_empty()) else { break };
                fed_at = group;
            }
            let given = segments[fed_at].piped;
            let from = segments[..=fed_at].iter().rposition(|segment| !segment.piped).unwrap_or(0);
            let feeding = || segments[from..fed_at].iter().filter(|before| !before.words.is_empty() && given);
            let piped_text = || feeding().flat_map(|before| {
                // `echo rm x | sh` prints its words as one text.
                let printed = matches!(name(&before.words[0]).as_str(), "echo" | "printf" | "write-output").then(|| before.words[1..].join(" "));
                before.words.iter().filter(|word| word.contains(' ')).cloned().chain(printed)
            });
            let replaced = blind || segment.replaced || feeding().any(|before| before.replaced);
            let kept = |words: &[String]| -> Vec<(String, bool)> {
                let mut texts: Vec<_> = words.iter().flat_map(|word| kept_texts(&segments, word)).collect();
                texts.sort_unstable();
                texts.dedup();
                texts.into_iter().map(|(text, replaced)| (text.to_owned(), replaced)).collect()
            };
            let item = item.as_ref().filter(|_| shape.sees_the_item(at));
            if args.is_empty() && another_drive(first, folders.iter().flatten()) {
                folders = vec![None];
            } else if matches!(program.as_str(), "popd" | "pop-location") {
                folders = left.pop().unwrap_or_else(|| vec![None]);
            } else if moves(&program) || matches!(program.as_str(), "sl" | "push-location") {
                if program.starts_with("push") {
                    left.push(folders.clone());
                }
                let target: Vec<_> = targets(args).first().map(|target| (*target).to_owned()).into_iter().collect();
                // Empty for a bare `cd`, which leads home.
                let named = if target.is_empty() { vec![String::new()] } else { means(&target, &names, at, &shape, item) };
                let several = named.len() > 1 || named[0].contains(['*', '?']);
                let moved: Vec<_> = folders.iter().flat_map(|here| named.iter().flat_map(|target| {
                    match matched(target, workspace, here.as_deref()) {
                        Some(found) => found.into_iter().filter(|path| path.is_dir()).map(Some).collect(),
                        None => vec![here.as_deref().and_then(|here| known_path(workspace, here, target))],
                    }
                })).collect();
                let there = |folder: &PathBuf| folder.is_dir() || made.iter().any(|(made, chain)| made == folder && chain.is_none_or(|chain| chain == shape.chain(at)));
                if !perhaps && !several && segment.ended == 'A' && moved.iter().all(Option::is_some) {
                    // What follows `cd x &&` only runs in x.
                    if !moved.iter().flatten().all(there) {
                        otherwise.extend(folders.clone());
                    }
                    folders = moved;
                } else if perhaps || several || !moved.iter().flatten().all(there) {
                    folders.extend(moved);
                } else {
                    folders = moved;
                }
                folders.sort();
                folders.dedup();
                if folders.len() > 16 || named.iter().any(|target| through(&linked, &format!("{target}/"))) {
                    folders = vec![None];
                }
            } else if matches!(program.as_str(), "mkdir" | "md" | "new-item" | "ni") {
                let folder = matches!(program.as_str(), "mkdir" | "md") || args.iter().any(|arg| arg.eq_ignore_ascii_case("directory"));
                if let ([Some(here)], true, false) = (folders.as_slice(), folder, perhaps || begun == 'O') {
                    let parents = args.iter().any(|arg| arg == "-p");
                    for path in targets(args).into_iter().filter_map(|path| known_path(workspace, here, path)) {
                        if parents || path.parent().is_some_and(|parent| parent.is_dir() || made.iter().any(|(made, _)| made == parent)) {
                            made.push((path, (begun == 'A').then(|| shape.chain(at))));
                        }
                    }
                }
            } else if matches!(program.as_str(), "eval" | "iex" | "invoke-expression" | "trap") {
                scopes.extend(piped_text().chain([args.join(" ")]).chain(args.iter().filter(|_| program == "trap").cloned()).map(|script| (script, folders.clone(), replaced, start.clone())));
                let kept = kept(args);
                if kept.len() > MOST_TEXTS {
                    return true;
                }
                scopes.extend(kept.into_iter().map(|(script, replaced)| (script, folders.clone(), blind || replaced, start.clone())));
            } else if shell(&program) {
                // A login of another user starts in the folder of that user.
                let elsewhere = matches!(program.as_str(), "su" | "runuser") && args.iter().any(|arg| matches!(arg.as_str(), "-" | "-l" | "--login"));
                let folders = if elsewhere { vec![None] } else { folders.clone() };
                let kept: Vec<_> = kept(args).into_iter().chain(feeding().flat_map(|before| kept(&before.words))).collect();
                if kept.len() > MOST_TEXTS {
                    return true;
                }
                scopes.extend(kept.into_iter().map(|(script, _)| (script, folders.clone(), true, folders.clone())));
                let script = inline_script(&program, args).map_or_else(
                    || args.iter().filter(|arg| arg.contains(' ') && !runs_a_file(&program, args)).map(|arg| after_flag(arg)).chain(piped_text()).collect(),
                    |script| vec![script],
                );
                scopes.extend(script.into_iter().map(|script| (script, folders.clone(), replaced, folders.clone())));
            } else if lists(&program) {
                listed = Some(listed != Some(false) && !any(&|here| !lists_the_project(args, workspace, here)));
            } else if deletes(&program) {
                let powershell = matches!(program.as_str(), "remove-item" | "ri" | "del" | "rm" | "erase" | "rd" | "rmdir");
                if !bash && direct && own.first() == Some(first) && only_bash(&program, args) {
                    // Only Bash runs it, in the next reading.
                    continue;
                }
                let mut named = without_option_values(args);
                let mut computed = segment.opened;
                if let Some(paths) = segment.opened.then(|| argument(&segments, at, &names, &shape, targets(&named))).flatten() {
                    named = paths;
                    computed = false;
                }
                let mut named = means(&named, &names, at, &shape, item);
                let all = named.len();
                named.retain(|arg| !(powershell && of_the_session(arg)) && !names.is_listed(arg, at, &shape));
                let paths = targets(&named);
                if named.len() < all && paths.is_empty() && !computed && !fed {
                    continue;
                }
                let each = !paths.is_empty() && paths.iter().all(|path| matches!(path.to_ascii_lowercase().as_str(), "$_" | "$_.fullname"));
                // `@name` passes the arguments a variable holds.
                let held = paths.iter().any(|path| path.starts_with('@'));
                if fed || held || computed || searches_below(&program, args) || paths.iter().any(|path| through(&linked, path)) || links && paths.iter().any(|path| path.contains(['*', '?'])) || !(each && listed == Some(true)) && any(&|here| reaches_outside(&paths, workspace, here)) {
                    return true;
                }
            } else if program == "find" {
                let args = means(args, &names, at, &shape, item);
                if any(&|here| finds_and_deletes_outside(&args, segment.ended == '|', workspace, here)) {
                    return true;
                }
            } else if program == "robocopy" {
                if any(&|here| refuses_robocopy_mirror(args, workspace, here)) {
                    return true;
                }
            } else if matches!(program.as_str(), "foreach-object" | "%") && args.first().is_some_and(|arg| arg.eq_ignore_ascii_case("delete")) {
                return true;
            } else if segment.opened && ["]::delete", "]::deletefile", "]::deletedirectory"].iter().any(|end| first.to_ascii_lowercase().ends_with(end)) {
                // [IO.File]::Delete(path), [IO.Directory]::Delete(path, $true)
                let next = segments[at + 1..].iter().find(|next| !next.words.is_empty());
                let path = next.filter(|next| !next.words[0].eq_ignore_ascii_case("join-path")).and_then(|next| next.words.first()).cloned();
                let path = match (path, next) {
                    (Some(path), _) => means(&[path], &names, at, &shape, item),
                    (None, Some(next)) if next.ended == ')' => names.joined(&next.words[1..], at, &shape, true).unwrap_or_default(),
                    _ => vec![],
                };
                let path: Vec<_> = path.iter().map(String::as_str).collect();
                if any(&|here| outside(&path, workspace, here)) || start.iter().any(|here| outside(&path, workspace, here.as_deref())) {
                    return true;
                }
            } else if segment.opened && (program == ".delete" || (first.contains('$') && [".delete", ".deletefile", ".deletefolder"].iter().any(|end| program.ends_with(end)))) {
                // (Get-Item path).Delete(), $_.Delete(): which file is only known when it runs.
                let item = at.checked_sub(1).map(|before| &segments[before]).filter(|before| program == ".delete" && begun == ')' && before.words.len() == 2
                    && at > 1 && segments[at - 2].ended == '(' && matches!(name(&before.words[0]).as_str(), "get-item" | "gi"));
                // A file is deleted by itself; `$list.Delete('x')` takes a text.
                let text = segments.get(at + 1).is_some_and(|next| first.starts_with('$') && !first.starts_with("$_") && program.ends_with(".delete")
                    && next.ended == ')' && next.words.len() == 1 && next.quoted[0] && !next.words[0].contains(['/', '\\', '.', '$']));
                if !text && item.is_none_or(|item| any(&|here| outside(&[&item.words[1]], workspace, here))) {
                    return true;
                }
            }
        }
        direct = false;
    }
    false
}

/// The texts of a list written in PowerShell, `'a', 'b'`.
fn written(words: &[String]) -> Option<Vec<String>> {
    (!words.is_empty() && !words.iter().any(|word| word.is_empty() || word.contains(['$', '`', '%', '~', '*', '?', '{', '}', '\n']) || word.starts_with('-'))).then(|| words.to_vec())
}

/// `1..3`: a number never leads to another folder.
fn numbers(words: &[String]) -> Option<Vec<String>> {
    let [range] = words else { return None };
    let (from, to) = range.split_once("..")?;
    (!from.is_empty() && !to.is_empty() && (from.to_owned() + to).chars().all(|c| c.is_ascii_digit())).then(|| vec![from.to_owned()])
}

/// What `$_` holds in `'a', 'b' | ForEach-Object { }`.
struct Item {
    texts: Vec<String>,
    /// The depth of the list, and whether a block already took it.
    depth: usize,
    consumed: bool,
}

impl Item {
    /// Whether `$_` is still an item of the list in `segment`.
    fn after(mut self, segment: &Segment) -> Option<Self> {
        let first = segment.words[0].to_ascii_lowercase();
        if segment.depth > self.depth {
            return (!segment.piped && !matches!(first.as_str(), "catch" | "switch")).then_some(self);
        }
        let each = matches!(first.as_str(), "foreach-object" | "%" | "foreach");
        let keeps = segment.depth == self.depth && segment.piped && !self.consumed && (each || matches!(first.as_str(), "where-object" | "?" | "where"));
        self.consumed = each;
        keeps.then_some(self)
    }
}

/// `args` with the names in them replaced by what they stand for, if known.
fn means(args: &[String], names: &Names, at: usize, shape: &Shape, item: Option<&Item>) -> Vec<String> {
    args.iter().flat_map(|arg| {
        let known = arg.contains('$').then(|| names.expand(arg, at, shape, item.map(|item| item.texts.as_slice()), true)).flatten();
        known.unwrap_or_else(|| vec![arg.clone()])
    }).collect()
}

/// The paths of `Remove-Item (Join-Path a b)` and `Remove-Item @('a', 'b')`.
fn argument(segments: &[Segment], at: usize, names: &Names, shape: &Shape, before: Vec<&str>) -> Option<Vec<String>> {
    let (next, after) = (segments.get(at + 1)?, segments.get(at + 2)?);
    if next.ended != ')' || !without_option_values(&after.words).iter().all(|word| word.starts_with('-')) || after.opened {
        return None;
    }
    match before.as_slice() {
        [] if next.words.first()?.eq_ignore_ascii_case("join-path") => names.joined(&next.words[1..], at, shape, true),
        ["@"] if next.quoted.iter().all(|quoted| *quoted) => written(&next.words),
        _ => None,
    }
}

/// `Env:X`, `Function:x`: not a file.
fn of_the_session(path: &str) -> bool {
    path.split_once(':').is_some_and(|(drive, rest)| matches!(drive.to_ascii_lowercase().as_str(), "env" | "function" | "variable" | "alias") && !rest.contains(".."))
}

/// Whether the shell runs a file, to which the rest is only passed on.
fn runs_a_file(program: &str, args: &[String]) -> bool {
    match program {
        "su" | "runuser" => false,
        _ if posix(program) => !args.iter().any(|arg| arg == "-s" || arg == "-") && args.iter().find(|arg| !arg.starts_with('-')).is_some_and(|file| file.contains(['/', '.']) && !file.contains(' ')),
        "powershell" | "pwsh" => args.iter().any(|arg| arg.eq_ignore_ascii_case("-file")),
        _ => false,
    }
}

/// As [`outside`], with patterns judged by the files they match.
pub(crate) fn reaches_outside(paths: &[&str], workspace: &ProjectFolders, cwd: Option<&Path>) -> bool {
    paths.is_empty() || paths.iter().any(|path| match path.contains(['*', '?']) {
        true => matched(path, workspace, cwd).is_none_or(|found| !found.iter().all(|path| holds(workspace, path))),
        false => outside(&[path], workspace, cwd),
    })
}

pub(crate) fn holds_below(path: &str, workspace: &ProjectFolders, cwd: Option<&Path>) -> bool {
    !outside(&[path], workspace, cwd)
}

/// `/c del x` or `-NoProfile -Command del x` given as one argument.
fn after_flag(arg: &str) -> String {
    let lower = arg.to_ascii_lowercase();
    let start = ["-command ", "-c ", "/c ", "/k "].iter().find_map(|flag| lower.find(flag).map(|at| at + flag.len()));
    arg.get(start.unwrap_or(0)..).unwrap_or(arg).to_owned()
}

fn takes_a_value(option: &str) -> bool {
    matches!(option.to_ascii_lowercase().as_str(), "-filter" | "-include" | "-exclude" | "-depth" | "-erroraction" | "-ea" | "-errorvariable" | "-ev" | "-warningaction" | "-wa")
}

/// The value of an option is not a path.
fn without_option_values(args: &[String]) -> Vec<String> {
    let mut args = args.iter();
    let mut kept = Vec::new();
    while let Some(arg) = args.next() {
        if takes_a_value(arg) {
            args.next();
        } else {
            kept.push(arg.clone());
        }
    }
    kept
}

/// A folder whose content may be deleted: the workspace root or one below it.
pub(crate) fn folder(path: &str, workspace: &ProjectFolders, cwd: Option<&Path>) -> bool {
    cwd.and_then(|cwd| known_path(workspace, cwd, path)).is_some_and(|path| {
        holds(workspace, &path) || path.canonicalize().is_ok_and(|path| workspace.is_a_folder(&path) && workspace.covers(&path))
    })
}

/// `Get-ChildItem` of a folder of the project; a pattern belongs to its folder.
pub(crate) fn lists_the_project(args: &[String], workspace: &ProjectFolders, cwd: Option<&Path>) -> bool {
    let args = without_option_values(args);
    let mut paths = Vec::new();
    for arg in &args {
        // `$dir*`, `D:*`, `*\..\..`: not in the folder the pattern shows.
        if let Some(at) = arg.find(['*', '?']) {
            let part = arg[..at].rfind(['\\', '/']).map_or(0, |slash| slash + 1);
            let part = if part == 0 && arg.starts_with('-') { arg.find(':').map_or(0, |colon| colon + 1) } else { part };
            if arg[part..].contains(['$', '%', '!', ':', '~']) || arg[at..].split(['\\', '/']).any(|part| part == "..") {
                return false;
            }
        }
        let arg = match arg.strip_prefix('-') {
            Some(option) => match option.split_once(':') { Some((_, value)) => value, None => continue },
            None => arg,
        };
        paths.push(match arg.find(['*', '?']).map(|at| arg[..at].rfind(['\\', '/'])) {
            None => arg,
            Some(None) => ".",
            Some(Some(at)) => &arg[..at.max(1)],
        });
    }
    if paths.is_empty() {
        paths.push(".");
    }
    paths.iter().all(|path| folder(path, workspace, cwd))
}

/// `find` with `-delete` or `-exec rm`. The whole project needs a test that
/// chooses files, as `rm` of the root itself is refused.
fn finds_and_deletes_outside(args: &[String], piped_on: bool, workspace: &ProjectFolders, cwd: Option<&Path>) -> bool {
    // What `-exec` runs, up to its `;` or `+`. These programs only read.
    let reads = |program: &str| matches!(name(program).as_str(), "grep" | "egrep" | "fgrep" | "rg" | "ls" | "cat" | "head" | "tail" | "wc" | "file" | "stat") || !piped_on && name(program) == "echo";
    let runs = args.iter().enumerate().filter(|(_, arg)| matches!(arg.as_str(), "-exec" | "-execdir" | "-ok" | "-okdir")).any(|(at, _)| {
        let mut run = args[at + 1..].iter().take_while(|arg| !matches!(arg.as_str(), ";" | "+")).peekable();
        !run.peek().is_some_and(|program| reads(program)) && run.any(|arg| arg.split_whitespace().any(|word| deletes(&name(word))))
    });
    if !runs && !args.iter().any(|arg| arg == "-delete") {
        return false;
    }
    let mut paths: Vec<&str> = args.iter().map(String::as_str)
        .skip_while(|arg| matches!(*arg, "-L" | "-H" | "-P")).take_while(|arg| !arg.starts_with('-') && !matches!(*arg, "!" | "(")).collect();
    if paths.is_empty() {
        paths.push(".");
    }
    let chooses = args.iter().any(|arg| {
        arg.starts_with('-') && !matches!(arg.as_str(), "-L" | "-H" | "-P" | "-delete" | "-type" | "-maxdepth" | "-mindepth" | "-depth" | "-print" | "-exec" | "-execdir" | "-ok" | "-rf" | "-r" | "-f")
    });
    if chooses { !paths.iter().all(|path| folder(path, workspace, cwd)) } else { outside(&paths, workspace, cwd) }
}

/// Splits a Bash or PowerShell command. Quoted text never splits.
fn segments(command: &str, escapes: bool) -> Vec<Segment> {
    let chars: Vec<char> = command.chars().filter(|&c| c != '\r').collect();
    let mut out = vec![Segment::default()];
    let mut depth = 0usize;
    // `word` is None between words; `skip` drops the file of a redirection.
    let (mut word, mut skip): (Option<String>, bool) = (None, false);
    // Where the unquoted part of the word ends, and whether a quoted one follows.
    let mut plain = (0usize, false);
    let mut i = 0;
    // Where the string being read closes, so that none is read twice, where a
    // heredoc's text begins and ends, and up to where `<<` shifts a number.
    let (mut read, mut text, mut shifts) = (0usize, None::<(usize, usize)>, 0usize);
    fn end(out: &mut [Segment], word: &mut Option<String>, skip: &mut bool, plain: &mut (usize, bool)) {
        let (bare, quoted) = std::mem::take(plain);
        if let Some(word) = word.take() {
            if !std::mem::take(skip) {
                if let Some(last) = out.last_mut() {
                    if last.words.is_empty() {
                        last.glued = quoted && word.find('=').is_some_and(|at| at + 1 == bare);
                    }
                    last.words.push(word);
                    last.quoted.push(quoted && bare == 0);
                }
            }
        }
    }
    while i < chars.len() {
        let (c, next) = (chars[i], chars.get(i + 1).copied());
        if text.is_some_and(|(begins, _)| i + 1 >= begins) && c == '\n' {
            i = text.take().map_or(i, |(_, ends)| ends.max(i));
            if i >= chars.len() {
                break;
            }
        }
        i += 1;
        match c {
            '@' if word.is_none() && matches!(next, Some('\'' | '"')) && chars.get(i + 1) == Some(&'\n') => {
                // PowerShell here-string: one word up to the line that closes it.
                let close = ['\n', next.unwrap_or('\''), '@'];
                let from = i + 1;
                let len = chars[from..].windows(3).position(|w| w == close).unwrap_or(chars.len() - from);
                word = Some(chars[from..from + len].iter().collect());
                if let Some(segment) = out.last_mut().filter(|_| next == Some('"')) {
                    segment.replaced |= chars[from..from + len].contains(&'$');
                    let (found, _) = runs_in_string(&chars[..from + len], from, false);
                    segment.computed.extend(found);
                }
                plain = (0, true);
                i = (from + len + 3).min(chars.len());
            }
            '\'' | '"' => {
                if c == '"' && i > read {
                    let (found, closes) = runs_in_string(&chars, i, escapes);
                    if let Some(segment) = out.last_mut() {
                        segment.computed.extend(found);
                    }
                    read = closes;
                }
                // A quote inside `$( )` does not close the string around it.
                let len = if c == '"' && escapes && (i..chars.len()).contains(&read) { read - i } else { quoted(&chars[i..], c, escapes) };
                word.get_or_insert_default().extend(&chars[i..i + len]);
                if let Some(segment) = out.last_mut() {
                    segment.replaced |= c == '"' && chars[i..i + len].contains(&'$');
                }
                plain.1 = true;
                i = (i + len + 1).min(chars.len());
            }
            '`' | '\\' | '^' if next == Some('\n') => i += 1,
            '\\' if escapes && next.is_some_and(|next| matches!(next, '\'' | '"' | '(' | ')' | ';')) && !(next == Some(';') && word.is_some()) => {
                word.get_or_insert_default().extend(next);
                plain.0 = word.as_ref().map_or(0, String::len);
                i += 1;
            }
            '<' if next == Some('#') => i += chars[i..].windows(2).position(|pair| pair == ['#', '>']).map_or(chars.len() - i, |at| at + 2),
            '`' if word.is_some() && next.is_some_and(char::is_alphanumeric) => {}
            '#' if word.is_none() => i += chars[i..].iter().position(|&c| c == '\n').unwrap_or(chars.len() - i),
            '<' if next == Some('<') && chars.get(i + 1) != Some(&'<') => {
                end(&mut out, &mut word, &mut skip, &mut plain);
                if i < shifts {
                    i += 1;
                    continue;
                }
                let tag = Tag::read(&chars, i + 1);
                i = tag.after;
                let runs = out.last().is_some_and(|s| reads_a_script(&s.words));
                // The texts of one line follow each other.
                let line = text.map_or_else(|| line_end(&chars, i), |(_, ends)| ends);
                let runs = runs || feeds_a_shell(&chars[i..line_end(&chars, i)]);
                if let Some(segment) = out.last_mut() {
                    segment.script |= runs;
                    if let Some((begins, ends)) = tag.text(&chars, line).filter(|_| !runs) {
                        if !tag.quoted {
                            segment.computed.extend(runs_in_heredoc(&chars[begins..ends]));
                        }
                        text = Some((text.map_or(begins, |(first, _)| first), ends));
                    }
                }
            }
            '>' | '<' => {
                // `2>` and `*>` name a stream, not a file.
                if word.as_deref().is_some_and(|w| w == "*" || w.chars().all(|c| c.is_ascii_digit())) {
                    word = None;
                }
                end(&mut out, &mut word, &mut skip, &mut plain);
                let more = chars[i..].iter().take_while(|c| matches!(c, '>' | '<')).count();
                if let Some(segment) = out.last_mut() {
                    segment.reads |= c == '<';
                }
                i += more;
                if chars.get(i) == Some(&'&') {
                    i += 1 + chars[i + 1..].iter().take_while(|c| c.is_ascii_digit() || **c == '-').count();
                } else {
                    // `bash <<< "text"` runs the text.
                    skip = !(c == '<' && more == 2 && out.last().is_some_and(|s| reads_a_script(&s.words)));
                }
            }
            '{' if next == Some('}') && !chars.get(i + 1).is_some_and(|c| c.is_alphanumeric()) => {
                word.get_or_insert_default().push_str("{}");
                plain.0 = word.as_ref().map_or(0, String::len);
                i += 1;
            }
            '{' if word.as_deref().is_some_and(|w| w.ends_with('$')) => {
                let len = chars[i..].iter().position(|&c| c == '}').map_or(chars.len() - i, |at| at + 1);
                word.get_or_insert_default().push('{');
                word.get_or_insert_default().extend(&chars[i..i + len]);
                plain.0 = word.as_ref().map_or(0, String::len);
                i += len;
            }
            ';' | '|' | '&' | '\n' | '(' | '{' | ')' | '}' | '`' => {
                end(&mut out, &mut word, &mut skip, &mut plain);
                skip = false;
                let double = matches!(c, '&' | '|') && next == Some(c);
                let both = c == '|' && next == Some('&');
                i += usize::from(double || both);
                if let Some(last) = out.last_mut() {
                    last.opened = matches!(c, '(' | '{');
                    last.ended = match c { '&' if double => 'A', '|' if double => 'O', '\n' => ';', c => c };
                }
                if c == '(' {
                    shifts = shifts.max(arithmetic(&chars, i - 1));
                }
                match c {
                    '(' | '{' => depth += 1,
                    ')' | '}' => depth = depth.saturating_sub(1),
                    _ => {}
                }
                let piped = c == '|' && !double;
                out.push(Segment { depth, piped, ..Segment::default() });
            }
            ',' => end(&mut out, &mut word, &mut skip, &mut plain),
            c if c.is_whitespace() => end(&mut out, &mut word, &mut skip, &mut plain),
            c => {
                if let Some(segment) = out.last_mut() {
                    segment.replaced |= c == '$';
                }
                word.get_or_insert_default().push(c);
                plain.0 = word.as_ref().map_or(0, String::len);
            }
        }
    }
    end(&mut out, &mut word, &mut skip, &mut plain);
    out
}

/// Whether the rest of the line gives the heredoc to a shell: `cat <<E | bash`.
fn feeds_a_shell(rest: &[char]) -> bool {
    let rest: String = rest.iter().collect();
    rest.split('|').skip(1).any(|part| part.split_whitespace().next().is_some_and(|word| shell(&name(word))))
}

#[cfg(test)]
mod tests {
    use crate::delete_scope::refuses_delete_outside;

    /// Each form with the project's file and with one outside it.
    #[test]
    fn a_delete_in_a_block_is_judged_by_its_target() {
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("project");
        std::fs::create_dir_all(project.join("sub")).unwrap();
        for file in [project.join("a.txt"), project.join("b.txt"), root.path().join("a.txt")] {
            std::fs::write(file, "probe").unwrap();
        }
        let refused = |command: &str| refuses_delete_outside(command, &project, &project);
        for form in [
            "Remove-Item @",
            "if (Test-Path @) { Remove-Item @ }",
            "if (Test-Path @) {Remove-Item @}",
            "if (Test-Path @) {\r\n  Remove-Item @ -Force\r\n}",
            "if ($x) { echo no } else { Remove-Item @ }",
            "try { Remove-Item @ } catch {}",
            "& { Remove-Item @ }",
            "1..3 | % { Remove-Item @ }",
            "foreach ($n in 1) { del @ }",
            "(rm @)",
            "if [ -e @ ]; then rm @; fi",
            "for n in 1; do rm -f @; done",
            "! rm @",
            "sudo rm @",
            "env A=1 rm @",
            "Remove-Item `\n @",
            "Remove-Item b.txt,@",
            "[IO.File]::Delete('@')",
            "[System.IO.Directory]::Delete(\"@\", $true)",
            "powershell -NoProfile -com \"if (1) { Remove-Item @ }\"",
            "bash -ec 'if true; then rm @; fi'",
            "cmd /c \"if exist @ (del @)\"",
            "# it's gone\nif (1) { rm @ }",
            "Get-Content b.txt 2>$null; if (1) { rm @ 2>&1 }",
            "bash <<'E'\nif true; then rm @; fi\nE",
            "$null = Remove-Item @",
            "return Remove-Item @",
            "A=1 rm @",
            "iex 'rm @'",
            "eval \"rm @\"",
            "powershell -NoProfile \"Remove-Item @\"",
            "cmd /c \"if exist @ del @\"",
            "sudo -u me rm @",
            "timeout 5 rm @",
            "Push-Location sub; Pop-Location; rm @",
            "Write-Output \"a`\"b\"; rm @",
            "echo \"a\\\"b\"; rm @",
            "echo \"`date`\"; if true; then rm @; fi",
        ] {
            assert!(!refused(&form.replace('@', "a.txt")), "inside: {form}");
            // The plain reading takes `b.txt,sub/../a.txt` as one path. Linux
            // cannot go up from a folder that is not there, so it refuses.
            if cfg!(windows) || !form.contains(",@") {
                assert!(!refused(&form.replace('@', "sub/../a.txt")), "inside by a detour: {form}");
            }
            assert!(refused(&form.replace('@', "../a.txt")), "outside: {form}");
        }
        let outside = [
            "'../a.txt' | ForEach-Object { Remove-Item $_ }",
            "Get-ChildItem .. | % { $_.Delete() }",
            "(Get-Item ../a.txt).Delete()",
            "Remove-Item (Get-Content list.txt)",
            "Remove-Item @('a.txt','../a.txt')",
            "if (1) { cd ..; rm a.txt }",
            "cat list | xargs rm -f",
            "rm \\\n ../a.txt",
            "if (1) { rm ${target} }",
            "if (1) { rm . }",
            "cmd /c \"@del ../a.txt\"",
            "Push-Location ..; rm a.txt",
            "sl ..; rm a.txt",
            "find .. -name a.txt -delete",
            "find .. -name a.txt -exec rm {} \\;",
            "find . -type f -delete",
            "xargs -n 1 rm < list.txt",
            "if (1) { robocopy sub ../copy /MIR }",
            "Get-ChildItem .. -Recurse -Filter *.log | Remove-Item -Force -ErrorAction SilentlyContinue",
            "find .. \\( -name '*.log' -o -name '*.txt' \\) -delete",
            "find -L .. -name '*.log' -delete",
            "find .. -exec sh -c 'rm \"$1\"' _ {} \\;",
            "timeout 60 find .. -name '*.log' -delete",
            "cmd //c \"del ..\\a.txt\"",
            "cd missing; rm ../a.txt",
            "(cd sub && ls); if true; then rm ../a.txt; fi",
            "if true; then cd sub; fi; rm ../a.txt",
            "if cd ..; then rm a.txt; fi",
            "$p = @{ Path = '../a.txt' }; Remove-Item @p",
            "trap 'rm ../a.txt' EXIT",
            "wsl rm ../a.txt",
            "sudo timeout -k 5 60 rm ../a.txt",
            "del ^\n ..\\a.txt",
            "Start-Process cmd -ArgumentList '/c del ..\\a.txt'",
            "start \"\" /wait cmd /c \"del ..\\a.txt\"",
            "<#\n it's old\n#>\nRemove-Item ../a.txt",
            "echo it\\'s old; rm ../a.txt",
            "Get-ChildItem .. | ForEach-Object Delete",
            "[void]$f.Delete()",
            "Get-ChildItem sub; Get-Content list.txt | % { Remove-Item $_ }",
            "Get-ChildItem -Path:.. | % { Remove-Item $_.FullName }",
            "Get-ChildItem \\*.log | % { Remove-Item $_.FullName }",
            "$null=Remove-Item ../a.txt",
            "'Remove-Item ../a.txt' | Invoke-Expression",
            "echo 'rm ../a.txt' | bash",
            "bash <<< 'rm ../a.txt'",
            "cat <<'E' | bash\nif true; then rm ../a.txt; fi\nE",
            "Get-ChildItem .. -Filter a.txt | ForEach-Object { Remove-Item $_.FullName }",
        ];
        let missed: Vec<_> = outside.into_iter().filter(|command| !refused(command)).collect();
        assert!(missed.is_empty(), "outside, not refused: {missed:#?}");
    }

    /// A command made to keep the guard busy is refused, or read in time.
    #[test]
    fn a_command_without_end_is_decided_soon() {
        let root = tempfile::tempdir().unwrap();
        let started = std::time::Instant::now();
        for command in ["\"$(".repeat(10_000), "(".repeat(10_000), "$(cat <<E\n".repeat(1_000), "echo \"$(date)\"\n".repeat(1_000), "for d in dist build; do echo $d; done\n".repeat(3_000), "s='ls'; bash -c \"$s\"\n".repeat(1_000), (0..1_000).map(|at| format!("s='ls {at}'; bash -c \"$s\"; alias a{at}=ls; a{at}\n")).collect()] {
            refuses_delete_outside(&command, root.path(), root.path());
        }
        assert!(started.elapsed().as_secs() < 30, "{:?}", started.elapsed());
    }

    #[test]
    fn text_about_a_delete_and_a_cleanup_of_the_project_still_run() {
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("project");
        std::fs::create_dir_all(project.join("sub")).unwrap();
        for command in [
            "git commit -m \"Fix (rm ../x) and { del ../y }\"",
            "echo 'if (1) { Remove-Item ../x }'",
            "python - <<'E'\nfor k in list(d):\n    del (d[k])\n    session.delete(k)\nE",
            "cat > a.js <<E\nif (x) { rm('../y') }\nE\necho done",
            "@'\nit's { rm ../x }\n'@ | Set-Content note.txt",
            "npm run build 2>&1 | Select-Object -Last 5",
            "Write-Output ok # don't { rm ../x }",
            "Get-ChildItem sub -Recurse -Filter *.tmp | ForEach-Object { Remove-Item $_.FullName }",
            "gci *.log | % { del $_ }",
            "gci sub | % { Remove-Item -LiteralPath $_.FullName -ErrorAction SilentlyContinue }",
            "(cd sub && ls); rm sub/a.txt",
            "mkdir new; cd new; rm old.txt",
            "find sub \\( -name '*.a' -o -name '*.b' \\) -delete",
            "find . -name '*.pyc' -delete",
            "find sub -type f -exec rm {} +",
            "git ls-files --deleted | xargs git rm",
            "timeout 60 docker rm -f \"$c\"",
            "command -v rm",
            "$map.Remove($key); foreach ($n in $list) { Write-Output \"${n}\" }",
        ] {
            assert!(!refuses_delete_outside(command, &project, &project), "{command}");
        }
    }
}
