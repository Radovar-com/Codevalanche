//! What the names in a command stand for, for [`crate::delete_blocks`]: a
//! variable written out in the same command, the items of a written list, the
//! files a pattern matches, and the files another program lists. Anything not
//! read with certainty stays unknown, and a delete of it is refused.
use crate::delete_blocks::{folder, holds_below, lists_the_project, Segment};
use crate::delete_scope::{holds, known_path, name, ProjectFolders};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
};

#[derive(Clone, PartialEq)]
pub(crate) enum Value {
    Texts(Vec<String>),
    /// Files a listing of the project returned.
    Listed,
}

struct Assignment {
    name: String,
    /// `None`: not read with certainty.
    value: Option<Value>,
    at: usize,
    /// The block it holds in, and the `&&` chain when it stands in one.
    path: Vec<usize>,
    chain: Option<usize>,
    made_of: Vec<String>,
}

/// The shape of a command: which block and `&&` chain each segment is in.
pub(crate) struct Shape {
    pub paths: Vec<Vec<usize>>,
    chains: Vec<usize>,
    /// The blocks do not close as they open (`case`): nothing is certain.
    pub broken: bool,
    /// How much of the path is needed to stand in the same block that does not
    /// see the names outside it (a job, another PowerShell), and whether `$_`
    /// is not seen there either.
    apart: Vec<(usize, bool)>,
    /// The bodies of loops: where each starts, and whether `( )` in it brings
    /// back the folder.
    pub loops: Vec<(usize, bool)>,
    /// What opened each block of a path.
    kinds: Vec<char>,
}

impl Shape {
    /// Whether `$_` of the pipeline around it is known in the segment.
    pub(crate) fn sees_the_item(&self, at: usize) -> bool {
        !self.apart[at].1
    }

    pub(crate) fn chain(&self, at: usize) -> usize {
        self.chains[at]
    }
}

/// The command a `(` or `{` at the end of `segment` belongs to. `closed` is
/// that of the block that ended right before it: `if (…) {`.
fn head(segment: &Segment, begun: char, closed: &str) -> String {
    let mut words = segment.words.as_slice();
    let mut last = "";
    while let Some(first) = words.first().filter(|first| matches!(first.as_str(), "then" | "do" | "else" | "!")) {
        last = first;
        words = &words[1..];
    }
    if last == "do" && words.is_empty() {
        return "do".into();
    }
    match words {
        [given, equals, rest @ ..] if given.starts_with('$') && equals == "=" => rest.first().map_or("=".into(), |first| name(first)),
        [given] if given.starts_with('$') && given.ends_with('=') => "=".into(),
        [first, ..] if !first.starts_with('-') => name(first),
        _ if matches!(begun, ')' | '}') => closed.to_owned(),
        _ if begun == '(' => "(".into(),
        _ => String::new(),
    }
}

/// Commands whose block runs in place and sees the names around it.
fn in_place(head: &str) -> bool {
    matches!(head, "" | "foreach-object" | "%" | "foreach" | "for" | "while" | "until" | "do" | "where-object" | "where" | "?" | "if" | "elseif" | "try" | "catch" | "finally" | "switch" | "measure-command")
}

pub(crate) fn shape(segments: &[Segment]) -> Shape {
    let (mut stack, mut ids, mut chain) = (Vec::<(usize, char)>::new(), 0, 0);
    let mut shape = Shape { paths: vec![], chains: vec![], broken: false, apart: vec![], loops: vec![], kinds: vec!['\0'] };
    // The command of each open block, the one last closed, and the blocks that
    // do not see the names around them.
    let (mut heads, mut closed, mut sealed) = (Vec::<String>::new(), String::new(), Vec::<(usize, bool)>::new());
    for (at, segment) in segments.iter().enumerate() {
        let begun = at.checked_sub(1).map_or('\0', |before| segments[before].ended);
        let mut open = |stack: &mut Vec<(usize, char)>, kind| {
            ids += 1;
            shape.kinds.push(kind);
            stack.push((ids, kind));
        };
        match begun {
            '(' | '{' => {
                open(&mut stack, begun);
                let head = heads.last().map_or("", String::as_str);
                if begun == '{' {
                    let parallel = segments[at - 1].words.iter().any(|word| word.to_ascii_lowercase().starts_with("-pa"));
                    if parallel || !in_place(head) {
                        sealed.push((stack.len(), !parallel || !in_place(head)));
                    }
                    if matches!(head, "foreach-object" | "%" | "foreach" | "for" | "while" | "until" | "do") {
                        shape.loops.push((at, false));
                    }
                }
            }
            ')' | '}' => {
                shape.broken |= stack.pop().is_none_or(|(_, kind)| kind != if begun == ')' { '(' } else { '{' });
                closed = heads.pop().unwrap_or_default();
            }
            _ => {}
        }
        if matches!(segment.ended, '(' | '{') {
            heads.push(head(segment, begun, &closed));
        }
        // PowerShell's `do {` and `else {` are blocks of their own.
        if segment.ended != '{' {
            for word in segment.words.iter().take_while(|word| matches!(word.as_str(), "then" | "do" | "else" | "elif" | "if" | "while" | "until" | "!" | "fi" | "done")) {
                match word.as_str() {
                    "then" | "do" => {
                        open(&mut stack, 'w');
                        if word == "do" {
                            shape.loops.push((at, true));
                        }
                    }
                    "else" | "elif" | "fi" | "done" => {
                        shape.broken |= stack.pop().is_none_or(|(_, kind)| kind != 'w');
                        if word == "else" {
                            open(&mut stack, 'w');
                        }
                    }
                    _ => {}
                }
            }
        }
        shape.broken |= segment.words.iter().any(|word| matches!(word.as_str(), "case" | "esac"));
        chain += usize::from(begun != 'A');
        sealed.retain(|(depth, _)| *depth <= stack.len());
        shape.apart.push((sealed.last().map_or(0, |(depth, _)| *depth), sealed.iter().any(|(_, job)| *job)));
        shape.paths.push(stack.iter().map(|(id, _)| *id).collect());
        shape.chains.push(chain);
    }
    shape
}

/// Whether a loop leaves the folder it started in: a folder in it is not
/// there, a round ends elsewhere, or that is not certain. The next round would
/// then delete somewhere else.
pub(crate) fn wanders(segments: &[Segment], shape: &Shape, body: (usize, bool), folders: &[Option<PathBuf>], means: &dyn Fn(usize, &[String]) -> Vec<String>, workspace: &ProjectFolders) -> bool {
    let (start, subshells) = body;
    let path = &shape.paths[start];
    let mut moves = vec![];
    for at in (start..segments.len()).take_while(|&at| shape.paths[at].starts_with(path)) {
        let words = segments[at].words.as_slice();
        let words = &words[words.iter().take_while(|word| matches!(word.as_str(), "then" | "do" | "else" | "!" | "builtin" | "command")).count()..];
        let changes = |word: &String| { let word = name(word); crate::delete_scope::moves(&word) || matches!(word.as_str(), "sl" | "push-location" | "pop-location") };
        let Some((first, args)) = words.split_first() else { continue };
        if !changes(first) && !(matches!(first.as_str(), "if" | "elif" | "while" | "until") && args.iter().any(changes)) {
            continue;
        }
        let within = &shape.paths[at][path.len()..];
        if subshells && within.iter().any(|id| shape.kinds[*id] == '(') {
            continue;
        }
        if !changes(first) || !within.is_empty() || matches!(segments[at - 1].ended, '|' | 'O' | '&') || matches!(segments[at].ended, '|' | '&') {
            return true;
        }
        moves.push((at, name(first), args));
    }
    let Some((first, ..)) = moves.first() else { return false };
    // `cd x && … && cd ..`: where the first one fails, the round does nothing.
    let chained = (*first..segments.len()).take_while(|&at| shape.paths[at].starts_with(path)).all(|at| shape.chains[at] == shape.chains[*first]);
    folders.iter().any(|from| {
        let Some(from) = from else { return true };
        let (mut here, mut left) = (vec![from.clone()], vec![]);
        for (at, program, args) in &moves {
            if matches!(program.as_str(), "popd" | "pop-location") {
                let Some(before) = left.pop() else { return true };
                here = before;
                continue;
            }
            if program.starts_with("push") {
                left.push(here.clone());
            }
            let target: Vec<String> = crate::delete_scope::targets(args).first().map(|target| (*target).to_owned()).into_iter().collect();
            if target.is_empty() {
                return true;
            }
            let mut next = vec![];
            for folder in &here {
                for target in means(*at, &target) {
                    match matched(&target, workspace, Some(folder)) {
                        Some(found) => next.extend(found.into_iter().filter(|path| path.is_dir())),
                        None => match known_path(workspace, folder, &target).filter(|path| path.is_dir()) { Some(path) => next.push(path), None if chained && at == first && known_path(workspace, folder, &target).is_some() => {} None => return true },
                    }
                }
            }
            if next.len() > 256 {
                return true;
            }
            here = next;
        }
        let from = from.canonicalize().ok();
        from.is_none() || here.is_empty() && !chained || here.iter().any(|end| end.canonicalize().ok() != from)
    })
}

/// Names a shell gives a value itself, or does not let anyone change.
fn of_the_shell(name: &str) -> bool {
    matches!(name.to_ascii_lowercase().as_str(), "home" | "pwd" | "oldpwd" | "ifs" | "args" | "input" | "this" | "matches" | "error" | "host" | "pid" | "ppid" | "uid" | "euid" | "true" | "false" | "null" | "_" | "psitem" | "pshome"
        | "profile" | "psscriptroot" | "pscommandpath" | "psversiontable" | "psboundparameters" | "pscmdlet" | "myinvocation" | "executioncontext" | "shellid" | "nestedpromptlevel" | "stacktrace" | "lastexitcode" | "ofs"
        | "foreach" | "switch" | "event" | "sender" | "random" | "seconds" | "lineno" | "reply" | "bashpid" | "groups" | "funcname" | "dirstack" | "shlvl")
}

#[derive(Default)]
pub(crate) struct Names {
    all: Vec<Assignment>,
    /// Another shell read the text first and put its own values in it.
    pub blind: bool,
    /// The names the value being read was made of.
    used: std::cell::RefCell<Vec<String>>,
}

fn identifier(text: &str) -> &str {
    &text[..text.find(|c: char| !c.is_ascii_alphanumeric() && c != '_').unwrap_or(text.len())]
}

/// Whether a command that gives a value to a name written as a plain word
/// stands somewhere in `text`: `read name`, `-OutVariable name`.
fn sets_by_word(text: &str) -> bool {
    text.split(|c: char| !c.is_ascii_alphanumeric() && c != '-' && c != '_').any(|word| {
        let word = word.to_ascii_lowercase();
        matches!(word.as_str(), "read" | "export" | "printf" | "declare" | "typeset" | "local" | "readonly" | "mapfile" | "readarray" | "unset" | "let" | "getopts" | "select" | "sv" | "nv" | "clv" | "rv" | "set")
            || word.contains("variable") || word.starts_with("-") && word.contains('v')
    })
}

/// A text and where each of its words stands, so that it is gone through once
/// and not again for every name.
pub(crate) struct Text {
    chars: Vec<char>,
    by_word: bool,
    words: HashMap<String, Vec<usize>>,
}

impl Text {
    pub(crate) fn new(text: &str) -> Self {
        let chars: Vec<char> = text.chars().collect();
        let mut words = HashMap::<String, Vec<usize>>::new();
        let mut at = 0;
        while at < chars.len() {
            let len = chars[at..].iter().take_while(|c| c.is_alphanumeric() || **c == '_').count();
            if len > 0 {
                words.entry(chars[at..at + len].iter().collect::<String>().to_ascii_lowercase()).or_default().push(at);
            }
            at += len.max(1);
        }
        Self { chars, by_word: sets_by_word(text), words }
    }
}

/// Every place where `name` is given a value must be one that was read.
fn only_read(text: &Text, name: &str, read: usize) -> bool {
    let (chars, by_word) = (&text.chars, text.by_word);
    let wanted: Vec<char> = name.chars().collect();
    let mut given = 0;
    for &at in text.words.get(&name.to_ascii_lowercase()).into_iter().flatten() {
        let before = |back: usize| at.checked_sub(back).map(|at| chars[at]);
        // The drive of a written path, `D:\work`, is not the name `d`.
        if wanted.len() == 1 && matches!(chars[at + 1..], [':', '\\' | '/', ..]) && !matches!(before(1), Some('$' | '{')) {
            continue;
        }
        if chars[at..at + wanted.len()] != wanted[..] {
            return false;
        }
        let braced = before(1) == Some('{') && before(2) == Some('$');
        let rest = &chars[at + wanted.len()..];
        let listed = rest.first().is_some_and(|c| c.is_whitespace()) && rest.iter().skip_while(|c| c.is_whitespace()).take(3).map(|c| if c.is_whitespace() { ' ' } else { c.to_ascii_lowercase() }).eq(['i', 'n', ' ']);
        let next = rest.iter().position(|c| *c != ' ').map_or(&rest[..0], |at| &rest[at..]);
        let changed = matches!(next, ['+' | '-' | '*' | '/' | '%', '=' | '+' | '-', ..]) || matches!((before(1), before(2)), (Some('+'), Some('+')) | (Some('-'), Some('-')));
        if before(1) == Some(':') || rest.first() == Some(&'[') && before(1) == Some('$') {
            // `$global:d`, `$d[0] = …`.
            return false;
        }
        if braced {
            let after = rest.iter().skip(1).find(|c| **c != ' ');
            if rest.first() != Some(&'}') || matches!(after, Some('=' | '+')) {
                return false;
            }
        } else if before(1) == Some('$') {
            if before(2) == Some(']') {
                return false;
            }
            given += usize::from(changed || listed || matches!(next, [',', ..]) || matches!(next, ['=', second, ..] if *second != '='));
        } else if before(1) == Some('-') && before(2).is_none_or(char::is_whitespace) {
            // An option, as in `[ -d "$d" ]`.
        } else {
            given += usize::from(by_word || changed || listed || matches!(rest, ['=' | '[', ..]));
        }
    }
    given == read
}

impl Names {
    /// `outer` is the command as it was given; a script inside it may use a
    /// name that the outer shell replaces first.
    pub(crate) fn read(outer: &Text, script: &str, segments: &[Segment], shape: &Shape, workspace: &ProjectFolders, cwd: Option<&Path>) -> Self {
        let mut names = Self::default();
        // These may set any name.
        let anywhere = |word: &String| matches!(word.to_ascii_lowercase().as_str(), "source" | "eval" | "iex" | "invoke-expression" | "function" | "param" | "filter");
        let dot = |segment: &Segment| segment.words.iter().find(|word| !matches!(word.as_str(), "then" | "do" | "else" | "if")).is_some_and(|word| word == ".");
        // Where a value is split into several is then not known.
        let splits = |segment: &Segment| segment.words.iter().any(|word| word.starts_with("IFS=")) && !segment.words.iter().any(|word| word == "read");
        if shape.broken || segments.iter().any(|segment| segment.words.iter().any(anywhere) || dot(segment) || splits(segment)) {
            return names;
        }
        // `$PWD` and a listing are only certain where the folder never changes.
        let still = !segments.iter().any(|segment| segment.words.iter().any(|word| {
            let word = name(word);
            crate::delete_scope::moves(&word) || matches!(word.as_str(), "sl" | "push-location" | "pop-location")
        }));
        for at in 0..segments.len() {
            names.used.borrow_mut().clear();
            if let Some(mut found) = names.assignment(segments, shape, at, still, workspace, cwd) {
                for one in &mut found {
                    if of_the_shell(&one.name) {
                        one.value = None;
                    }
                    one.made_of = names.used.borrow().clone();
                }
                names.all.extend(found);
            }
        }
        if names.all.is_empty() {
            return names;
        }
        let script = Text::new(script);
        let mut read = HashMap::<&str, usize>::new();
        for one in &names.all {
            *read.entry(&one.name).or_default() += 1;
        }
        let unsure: Vec<bool> = {
            let sure: HashMap<&str, bool> = read.iter().map(|(name, read)| (*name, [&script, outer].into_iter().all(|text| only_read(text, name, *read)))).collect();
            names.all.iter().map(|one| !sure[one.name.as_str()]).collect()
        };
        for (one, unsure) in names.all.iter_mut().zip(unsure) {
            if unsure {
                one.value = None;
            }
        }
        // A value made of a name that changes, or is not certain, is not either.
        loop {
            let once = |name: &String| {
                let mut of = names.all.iter().filter(|one| one.name == *name);
                of.next().is_some_and(|one| one.value.is_some()) && of.next().is_none()
            };
            let Some(at) = names.all.iter().position(|one| one.value.is_some() && !one.made_of.iter().all(once)) else { return names };
            names.all[at].value = None;
        }
    }

    fn assignment(&self, segments: &[Segment], shape: &Shape, at: usize, still: bool, workspace: &ProjectFolders, cwd: Option<&Path>) -> Option<Vec<Assignment>> {
        let segment = &segments[at];
        let begun = at.checked_sub(1).map_or('\0', |before| segments[before].ended);
        let ends = |ended: char| matches!(ended, '\0' | ';' | 'A' | 'O' | ')' | '}');
        let certain = !matches!(begun, '|' | 'O' | '`' | '&') && !shape.broken;
        let mut lead = segment.words.iter().take_while(|word| matches!(word.as_str(), "then" | "do" | "else")).count();
        let words = |lead: usize| (&segment.words[lead..], &segment.quoted[lead..]);
        let one = |name: &str, value: Option<Value>, path: Vec<usize>, chain: Option<usize>| Assignment { name: name.to_owned(), value, at, path, chain, made_of: vec![] };
        let own_chain = (begun == 'A').then(|| shape.chains[at]);
        let following = |from: usize| segments.iter().enumerate().skip(from + 1).find(|(_, next)| !next.words.is_empty()).map(|(at, _)| at);
        let body = |from: usize| following(from).filter(|&next| segments[next].words[0] == "do" && segments[next].ended != '{').map(|next| shape.paths[next].clone());

        // for d in a b; do …; done
        let (rest, _) = words(lead);
        if let [first, name, within, items @ ..] = rest {
            if first == "for" && within == "in" && identifier(name) == name {
                let mut value = (segment.ended == ';' && !items.is_empty()).then(|| self.texts(items, shape, at, false, still)).flatten();
                let mut head = at;
                // for f in $(find … | grep …); do …; done
                if segment.ended == '(' && *items == ["$"] {
                    head = (at + 1..segments.len()).find(|&end| segments[end].ended == ')')? + 1;
                    let splits_lines = segments.iter().any(|segment| segment.words.iter().any(|word| word.contains("IFS")));
                    let alone = segments.get(head).is_some_and(|after| after.words.is_empty() && after.ended == ';');
                    value = (alone && still && !splits_lines && prints_the_project(segments, head, workspace, cwd).is_some_and(|(_, from)| from == at + 1)).then_some(Value::Listed);
                }
                let mut found = vec![one(name, value, body(head)?, None)];
                if certain && begun != 'A' {
                    // It keeps the last item after the loop.
                    found[0].path = shape.paths[at].clone();
                }
                return Some(found);
            }
        }
        // … | while read -r f; do …; done
        while segment.words.get(lead).is_some_and(|word| matches!(word.as_str(), "while" | "until" | "IFS=")) {
            lead += 1;
        }
        let (rest, _) = words(lead);
        if rest.first().is_some_and(|first| first == "read") && begun == '|' && segment.ended == ';' {
            let mut rest = rest[1..].iter().peekable();
            while let Some(option) = rest.next_if(|word| word.starts_with('-')) {
                match option.as_str() {
                    "-r" => {}
                    "-d" | "-rd" => { rest.next_if(|word| word.is_empty() || *word == "$" || *word == "\\0" || *word == "$\\0"); }
                    _ => return None,
                }
            }
            let name = rest.next().filter(|name| identifier(name) == *name)?;
            if rest.next().is_some() {
                return None;
            }
            let listed = feeds_the_project(segments, at, workspace, cwd).then_some(Value::Listed).filter(|_| still);
            return Some(vec![one(name, listed, body(at)?, None)]);
        }
        let (rest, quoted) = words(segment.words.iter().take_while(|word| matches!(word.as_str(), "then" | "do" | "else")).count());
        // foreach ($d in 'a','b') { … }
        if rest.len() == 1 && rest[0].eq_ignore_ascii_case("foreach") && segment.ended == '(' {
            let list = segments.get(at + 1)?;
            let [name, within, items @ ..] = list.words.as_slice() else { return None };
            let name = name.strip_prefix('$').filter(|name| identifier(name) == *name)?;
            if !within.eq_ignore_ascii_case("in") {
                return None;
            }
            let value = match items {
                [array] if array == "@" && list.ended == '(' => segments.get(at + 2)
                    .filter(|array| array.ended == ')' && segments.get(at + 3).is_some_and(|after| after.words.is_empty() && after.ended == ')'))
                    .and_then(|array| self.quoted_texts(&array.words, &array.quoted, shape, at, still)),
                // foreach ($f in (Get-ChildItem *.log)) { … }
                [] if list.ended == '(' => listing(segments, at + 2, 0, workspace, cwd)
                    .filter(|&end| still && segments[end].ended == ')' && segments.get(end + 1).is_some_and(|after| after.words.is_empty() && after.ended == ')'))
                    .map(|_| Value::Listed),
                [held] if list.ended == ')' && held.starts_with('$') => self.held(held, at, shape),
                [listing, args @ ..] if list.ended == ')' && lists(listing) => (still && lists_the_project(args, workspace, cwd)).then_some(Value::Listed),
                _ if list.ended == ')' => self.quoted_texts(items, &list.quoted[2..], shape, at, still),
                _ => None,
            };
            return Some(vec![one(name, value.filter(|_| certain && begun != 'A'), shape.paths[at].clone(), None)]);
        }
        // $d = 'dist', $d='dist'
        if let Some((name, first)) = rest.first().and_then(|first| {
            let first = first.strip_prefix('$')?;
            let name = identifier(first);
            (!name.is_empty()).then_some((name, &first[name.len()..]))
        }) {
            let glued = first.strip_prefix('=').filter(|value| !value.starts_with('='));
            let from = match (first, rest.get(1).map(String::as_str)) { ("", Some("=")) => 2, _ if glued.is_some() => 1, _ => return None };
            let mut items = rest[from..].to_vec();
            let mut quoted = quoted[from..].to_vec();
            if let Some(glued) = glued.filter(|glued| !glued.is_empty()) {
                // `$d='dist'` is one word; what is unquoted there is refused below.
                items.insert(0, glued.to_owned());
                quoted.insert(0, segment.glued);
            }
            let value = match items.as_slice() {
                [array] if array == "@" && segment.ended == '(' => segments.get(at + 1)
                    .filter(|array| array.ended == ')' && segments.get(at + 2).is_some_and(|after| after.words.is_empty() && ends(after.ended)))
                    .and_then(|array| self.quoted_texts(&array.words, &array.quoted, shape, at, still)),
                // $files = Get-ChildItem *.log | Where-Object { … }
                [first, ..] if segment.ended == '|' && lists(first) && glued.is_none_or(str::is_empty) => listing(segments, at, segment.words.len() - items.len(), workspace, cwd)
                    .filter(|&end| still && ends(segments[end].ended)).map(|_| Value::Listed),
                _ if !ends(segment.ended) => None,
                [join, args @ ..] if join.eq_ignore_ascii_case("join-path") => self.joined(args, at, shape, still).map(Value::Texts),
                [listing, args @ ..] if lists(listing) && !quoted[0] => (still && lists_the_project(args, workspace, cwd)).then_some(Value::Listed),
                _ => self.quoted_texts(&items, &quoted, shape, at, still),
            };
            return Some(vec![one(name, value.filter(|_| certain), shape.paths[at].clone(), own_chain)]);
        }
        // d=dist
        if !rest.is_empty() && rest.iter().all(|word| word.split_once('=').is_some_and(|(name, _)| !name.is_empty() && identifier(name) == name && !name.starts_with(|c: char| c.is_ascii_digit()))) {
            return Some(rest.iter().filter_map(|word| word.split_once('=')).map(|(name, value)| {
                let value = (certain && ends(segment.ended)).then(|| self.texts(&[value.to_owned()], shape, at, false, still)).flatten();
                one(name, value, shape.paths[at].clone(), own_chain)
            }).collect());
        }
        None
    }

    fn quoted_texts(&self, words: &[String], quoted: &[bool], shape: &Shape, at: usize, still: bool) -> Option<Value> {
        // PowerShell runs an unquoted word.
        (!words.is_empty() && quoted.iter().all(|quoted| *quoted)).then(|| self.texts(words, shape, at, true, still)).flatten()
    }

    fn texts(&self, words: &[String], shape: &Shape, at: usize, spaces: bool, still: bool) -> Option<Value> {
        let mut all = vec![];
        for word in words {
            for text in self.expand(word, at, shape, None, still)? {
                if text.is_empty() || text.starts_with(['-', '~']) || text.contains(['`', '%', '{', '}', '\0', '\n', '"', '\'']) || !spaces && text.contains(char::is_whitespace) {
                    return None;
                }
                all.push(text);
            }
        }
        (all.len() <= 64).then_some(Value::Texts(all))
    }

    /// `Join-Path a b`.
    pub(crate) fn joined(&self, args: &[String], at: usize, shape: &Shape, still: bool) -> Option<Vec<String>> {
        let [parent, child] = args else { return None };
        if parent.starts_with('-') || child.starts_with('-') {
            return None;
        }
        self.expand(&format!("{parent}/{child}"), at, shape, None, still)
    }

    fn held(&self, word: &str, at: usize, shape: &Shape) -> Option<Value> {
        let name = word.strip_prefix('$').filter(|_| !self.blind)?;
        self.used.borrow_mut().push(name.to_owned());
        let of: Vec<_> = self.all.iter().filter(|one| one.name == name).collect();
        of.iter().any(|one| covers(one, at, shape)).then_some(())?;
        let mut all = vec![];
        for one in &of {
            match one.value.as_ref()? {
                Value::Listed => return of.iter().all(|one| one.value == Some(Value::Listed)).then_some(Value::Listed),
                Value::Texts(texts) => all.extend(texts.iter().cloned()),
            }
        }
        Some(Value::Texts(all))
    }

    /// Whether `word` is `$f` or `$f.FullName` of a listing of the project.
    pub(crate) fn is_listed(&self, word: &str, at: usize, shape: &Shape) -> bool {
        let end = word.len().saturating_sub(".fullname".len());
        let plain = match word.get(end..) { Some(tail) if tail.eq_ignore_ascii_case(".fullname") => &word[..end], _ => word };
        let plain = plain.strip_prefix("${").and_then(|name| name.strip_suffix('}')).map_or(plain.to_owned(), |name| format!("${name}"));
        self.held(&plain, at, shape) == Some(Value::Listed)
    }

    /// Every text `word` may stand for. `item` is what `$_` holds.
    pub(crate) fn expand(&self, word: &str, at: usize, shape: &Shape, item: Option<&[String]>, still: bool) -> Option<Vec<String>> {
        if word.contains('$') && (self.blind || word.contains('`')) {
            return None;
        }
        let mut texts = vec![String::new()];
        let mut rest = word;
        while let Some(found) = rest.find('$') {
            let (before, after) = (&rest[..found], &rest[found + 1..]);
            let (name, left) = match after.strip_prefix('{') {
                Some(after) => after.split_once('}')?,
                None => { let name = identifier(after); (name, &after[name.len()..]) }
            };
            // An index, a drive or an array of the name; going up from it.
            if name.is_empty() || identifier(name) != name || left.starts_with([':', '[']) || left.split(['/', '\\']).any(|part| part == "..") {
                return None;
            }
            let values = if name == "_" {
                item?.to_vec()
            } else if name == "PWD" {
                // The folder the command runs in, which a relative path starts from.
                (still && !self.all.iter().any(|one| one.name == name) && before.is_empty() && left.starts_with(['/', '\\'])).then(|| vec![".".to_owned()])?
            } else {
                match self.held(&format!("${name}"), at, shape)? { Value::Texts(texts) => texts, Value::Listed => return None }
            };
            texts = texts.iter().flat_map(|text| values.iter().map(move |value| format!("{text}{before}{value}"))).collect();
            if texts.len() > 64 {
                return None;
            }
            rest = left;
        }
        Some(texts.into_iter().map(|text| text + rest).collect())
    }
}

fn covers(one: &Assignment, at: usize, shape: &Shape) -> bool {
    one.at < at && shape.paths[at].starts_with(&one.path) && one.path.len() >= shape.apart[at].0 && one.chain.is_none_or(|chain| shape.chains[at] == chain)
}

pub(crate) fn lists(word: &str) -> bool {
    matches!(name(word).as_str(), "get-childitem" | "gci" | "ls" | "dir" | "get-item" | "gi")
}

/// Whether the command itself gives `program` another meaning.
fn redefined(segments: &[Segment], program: &str) -> bool {
    segments.iter().enumerate().any(|(at, segment)| {
        segment.words.iter().any(|word| matches!(word.to_ascii_lowercase().as_str(), "alias" | "set-alias" | "sal" | "new-alias" | "nal"))
            || segment.words.iter().any(|word| word.eq_ignore_ascii_case("function")) && segment.words.iter().any(|word| word.eq_ignore_ascii_case(program))
            || segment.ended == '(' && segment.words.last().is_some_and(|word| word == program) && segments.get(at + 1).is_some_and(|next| next.words.is_empty() && next.ended == ')')
    })
}

/// `Get-ChildItem` of the project from the word `lead` of the segment at `at`,
/// through `Where-Object`, which passes on what it was given or drops it.
/// The segment it ends with.
fn listing(segments: &[Segment], mut at: usize, lead: usize, workspace: &ProjectFolders, cwd: Option<&Path>) -> Option<usize> {
    let first = segments.get(at)?;
    let (program, args) = first.words.get(lead..)?.split_first()?;
    if !lists(program) || first.quoted[lead] || redefined(segments, program) || !lists_the_project(args, workspace, cwd) {
        return None;
    }
    while segments[at].ended == '|' {
        at += 1;
        let filter = segments.get(at)?;
        if !matches!(filter.words.first()?.to_ascii_lowercase().as_str(), "where-object" | "where" | "?") || redefined(segments, &filter.words[0]) {
            return None;
        }
        if filter.ended == '{' && filter.words.len() == 1 {
            at = (at + 2..segments.len()).find(|&next| segments[next - 1].ended == '}' && segments[next].depth() == filter.depth())?;
            if !segments[at].words.is_empty() {
                return None;
            }
        }
    }
    Some(at)
}

/// As [`prints_the_project`], for the programs piped into the segment at `at`.
pub(crate) fn feeds_the_project(segments: &[Segment], at: usize, workspace: &ProjectFolders, cwd: Option<&Path>) -> bool {
    at > 0 && segments[at - 1].ended == '|' && !segments.iter().any(|segment| segment.reads) && prints_the_project(segments, at, workspace, cwd).is_some()
}

/// Whether the pipeline that ends just before `at` begins with `ls`.
pub(crate) fn begins_with_ls(segments: &[Segment], at: usize, workspace: &ProjectFolders, cwd: Option<&Path>) -> bool {
    prints_the_project(segments, at, workspace, cwd).is_some_and(|(program, _)| program == "ls")
}

/// Whether the pipeline that ends just before `end` prints the names of project
/// files: `find`, `git ls-files` or `ls`, through filters that pass whole lines
/// on. The program, and the segment it stands in.
fn prints_the_project<'a>(segments: &'a [Segment], end: usize, workspace: &ProjectFolders, cwd: Option<&Path>) -> Option<(&'a str, usize)> {
    let mut at = end;
    while at > 0 && (at == end || segments[at - 1].ended == '|') {
        at -= 1;
        let (first, args) = segments[at].words.split_first()?;
        if redefined(segments, first) {
            return None;
        }
        let begins = at == 0 || !matches!(segments[at - 1].ended, '|' | '&');
        let prints = |inside: bool| (begins && inside).then_some((first.as_str(), at));
        match (first.as_str(), args) {
            ("find", args) => return prints(finds_in_the_project(args, workspace, cwd)),
            ("git", [command, args @ ..]) if command == "ls-files" => return prints(folder(".", workspace, cwd) && args.iter().all(|arg| {
                matches!(arg.as_str(), "--" | "-d" | "--deleted" | "-o" | "--others" | "-m" | "--modified" | "-c" | "--cached" | "-i" | "--ignored" | "-z" | "--exclude-standard")
                    || !arg.starts_with(['-', ':', '/', '\\', '~']) && !arg.contains(['$', ':']) && !arg.contains("..")
            })),
            // What a folder holds is printed without the folder, so a name may
            // also be one of the folder the command runs in. `-l` prints where a
            // link leads, `-a` the folder above.
            ("ls", args) => {
                let (options, paths): (Vec<_>, Vec<_>) = args.iter().partition(|arg| arg.starts_with('-'));
                return prints(folder(".", workspace, cwd) && !paths.is_empty() && options.iter().all(|option| option.len() > 1 && option[1..].chars().all(|c| "1trSd".contains(c)))
                    && paths.iter().all(|path| match path.contains(['*', '?']) {
                        true => matched(path, workspace, cwd).is_some_and(|found| found.iter().all(|path| holds(workspace, path))),
                        false => holds_below(path, workspace, cwd),
                    }));
            }
            ("grep", args) => {
                // `-o`, `-r` and a file to read print something else.
                if args.iter().any(|arg| arg.starts_with('-') && !(arg.len() > 1 && arg[1..].chars().all(|c| "vEiFPzwx".contains(c)))) || args.iter().filter(|arg| !arg.starts_with('-')).count() != 1 {
                    return None;
                }
            }
            ("sort", args) if args.iter().all(|arg| matches!(arg.as_str(), "-u" | "-r" | "-z")) => {}
            ("head" | "tail", args) if args.iter().all(|arg| arg == "-n" || arg.trim_start_matches(['-', 'n']).chars().all(|c| c.is_ascii_digit())) => {}
            _ => return None,
        }
    }
    None
}

/// `find` in folders of the project that prints the paths it finds. The whole
/// project needs a test that chooses files.
fn finds_in_the_project(args: &[String], workspace: &ProjectFolders, cwd: Option<&Path>) -> bool {
    let (mut paths, mut chooses) = (vec![], false);
    let mut args = args.iter();
    let mut tests = false;
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "-name" | "-iname" | "-path" | "-ipath" | "-wholename" | "-regex" | "-iregex" | "-mtime" | "-mmin" | "-size" | "-newer" => {
                chooses = true;
                args.next();
            }
            "-type" | "-maxdepth" | "-mindepth" | "-regextype" => { args.next(); }
            "-empty" => chooses = true,
            "-not" | "!" | "-o" | "-or" | "-a" | "-and" | "-prune" | "-print" | "-print0" | "(" | ")" | "-xdev" | "-mount" | "-depth" => {}
            path if !path.starts_with('-') && !tests => { paths.push(path); continue }
            _ => return false,
        }
        tests = true;
    }
    if paths.is_empty() {
        paths.push(".");
    }
    paths.iter().all(|path| folder(path, workspace, cwd) && (chooses || holds_below(path, workspace, cwd)))
}

/// Whether `xargs` with these options passes on what it reads and nothing else.
pub(crate) fn passes_on(options: &[String]) -> bool {
    let mut options = options.iter();
    while let Some(option) = options.next() {
        let digits = |text: &str| !text.is_empty() && text.chars().all(|c| c.is_ascii_digit());
        match option.as_str() {
            "-0" | "-r" | "-t" | "--null" | "--no-run-if-empty" => {}
            "-n" | "-P" | "-L" => { if !options.next().is_some_and(|count| digits(count)) { return false; } }
            "-d" => { options.next(); }
            attached if attached.starts_with("-d") && !attached.starts_with("--") => {}
            attached if attached.strip_prefix(['-']).and_then(|text| text.strip_prefix(['n', 'P', 'L'])).is_some_and(digits) => {}
            _ => return false,
        }
    }
    true
}

/// The options of `xargs` that never take the word after them.
pub(crate) fn takes_nothing(option: &str) -> bool {
    matches!(option, "-0" | "-r" | "-t" | "-p" | "-x" | "-o" | "-0r" | "-r0" | "--null" | "--no-run-if-empty" | "--verbose" | "--interactive" | "--exit" | "--open-tty")
        || option.starts_with("--") && option.contains('=')
        || option.strip_prefix('-').and_then(|text| text.strip_prefix(['n', 'P', 'L'])).is_some_and(|count| !count.is_empty() && count.chars().all(|c| c.is_ascii_digit()))
}

/// The paths a pattern stands for now, or `None` when that is not certain.
/// `*` and `?` match names in one folder, never `.` or `..`.
pub(crate) fn matched(pattern: &str, workspace: &ProjectFolders, cwd: Option<&Path>) -> Option<Vec<PathBuf>> {
    if !cfg!(windows) && pattern.contains('\\') {
        return None;
    }
    let pattern = pattern.replace('\\', "/");
    let first = pattern.find(['*', '?'])?;
    let start = pattern[..first].rfind('/').map_or(0, |slash| slash + 1);
    let (before, chosen) = (&pattern[..start], &pattern[start..]);
    // `$dir*`, `%OUT%*`, `D:*`, `~*`: a name nobody replaced, or another folder.
    if chosen.contains(['$', '%', '!', ':', '{', '}', '`']) || pattern.starts_with('~') || before.contains(['[', '!', '`']) {
        return None;
    }
    let (part, after) = chosen.split_once('/').unwrap_or((chosen, ""));
    // `packages/*/` names the folders themselves, and `$d/dist` of it has `//`.
    let after = after.trim_start_matches('/');
    if before == "/" || part.starts_with('.') || part.contains('[') || part.matches('*').count() > 3 || after.contains(['*', '?', '[']) || after.split('/').any(|part| part == "..") {
        return None;
    }
    let before = if before.is_empty() { "." } else { before };
    if !folder(before, workspace, cwd) {
        return None;
    }
    // Everything in the project, as `rm` of the project itself.
    if after.is_empty() && !part.contains(char::is_alphanumeric) && !holds_below(before, workspace, cwd) {
        return None;
    }
    let parent = known_path(workspace, cwd?, before)?;
    let mut found = vec![];
    let entries = match std::fs::read_dir(&parent) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Some(found),
        Err(_) => return None,
    };
    let part: Vec<char> = part.to_lowercase().chars().collect();
    for entry in entries {
        let entry = entry.ok()?;
        let name: Vec<char> = entry.file_name().to_str()?.to_lowercase().chars().collect();
        if matches(&part, &name) {
            found.push(if after.is_empty() { entry.path() } else { entry.path().join(after) });
        }
        if found.len() > 4096 {
            return None;
        }
    }
    Some(found)
}

fn matches(pattern: &[char], name: &[char]) -> bool {
    match pattern.split_first() {
        None => name.is_empty(),
        Some(('*', rest)) => (0..=name.len()).any(|at| matches(rest, &name[at..])),
        Some((wanted, rest)) => name.split_first().is_some_and(|(first, left)| (*wanted == '?' || wanted == first) && matches(rest, left)),
    }
}
