//! The answer that is kept: code reads as it was written, and no key is left in it.
//! Keys are assembled at run time so this file never trips a secret scan.
use codevalanche_agent_process::redaction::{answer, AnswerStream};

#[test]
fn code_is_kept_as_written() {
    for code in [
        "const api_key = process.env.API_KEY;",
        "const token = await getToken();",
        "token = get_token(user)",
        "API_KEY=os.getenv(\"API_KEY\")",
        "client(token=config.token, secret=secret)",
        "const next = { token };\nif (token == null) return",
        "export API_KEY=$OPENAI_KEY",
        "set TOKEN=%GITHUB_TOKEN%",
        "API_KEY=<your-key>",
        "<Provider token={session.token} />",
        "const secret = `${prefix}`;",
        "let token = first + second;",
        "const f = token => token.length;",
        "curl -H \"Authorization: Bearer $API_KEY\" x",
    ] {
        assert_eq!(answer(code), code);
        assert_eq!(answer(&format!("Here:\n```\n{code}\n```\n")), format!("Here:\n```\n{code}\n```\n"));
    }
}

const PARTS: [&str; 4] = ["Qx7", "vB2", "nLk9", "Wd4"];

fn texts_with(key: &str) -> Vec<String> {
    let pem = format!("-----BEGIN {0}-----\n{key}\n{key}\n-----END {0}-----", ["PRIVATE", "KEY"].join(" "));
    vec![
        format!("API_KEY={key}"),
        format!("API_KEY={key} && npm start"),
        format!("TOKEN={key} ./run.sh --flag"),
        format!("password = {key} + salt"),
        format!("PASSWORD={key}(x)"),
        format!("PASSWORD=({key})"),
        format!("password={key}(x"),
        format!("PASSWORD=={key}"),
        format!("const token = \"{key}\";"),
        format!("const token = '{key}';"),
        format!("const token = `{key}`;"),
        format!("PASSWORD=\"first\n{key}\""),
        format!("PASSWORD=\"\n{key}\n\""),
        format!("say \"yes\" and PASSWORD=\"\n{key}\n\""),
        format!("a 5\" one, don't: PASSWORD='\n{key}\nlast' TOKEN=\"\n{key}\""),
        format!("bash -c \"PASSWORD=\"{key}\"\""),
        format!("bash -c \"{{ PASSWORD=\"\n{key}\n\"; }}\""),
        format!("run `x API_KEY=`{key}``"),
        format!("add `PASSWORD=` first, then PASSWORD=`{key}` and API_KEY=\"{key}\""),
        format!("PASSWORD=\"\n{key}\n{key}"),
        format!("token = $1{key}"),
        format!("client(token={key}, x)"),
        format!("Authorization: Bearer {key}"),
        format!("Authorization: Basic {key}"),
        format!("{{\"password\": \"{key}\"}}"),
        format!("{{\n  \"api_key\": \"{key}\"\n}}"),
        format!("config = {{\"client_secret\": \"{key}\"}}"),
        format!("use {}{key}{key}", "ghp_"),
        format!("use {}{key}", "AIza"),
        format!("1//{key}{key}"),
        format!("see postgres://app:{key}@db.internal:5432/main now"),
        format!("the header is bearer {key}{key} here"),
        format!("DB_PASSWD={key}"),
        format!("{{\"pwd\": \"{key}\"}}"),
        format!("jwt eyJ{key}{key}.{key}{key}.{key} end"),
        pem,
    ]
}

#[test]
fn no_key_is_left_beside_code() {
    let key = PARTS.concat();
    for text in texts_with(&key) {
        let code = "const token = await getToken();";
        for whole in [text.clone(), format!("{code}\n{text}\n{code}"), format!("```sh\n{text}\n```")] {
            let kept = answer(&whole);
            assert!(!kept.contains(&key), "{whole:?} -> {kept:?}");
            assert!(kept.contains("[REDACTED]"), "{whole:?} -> {kept:?}");
        }
    }
}

/// Every way to cut the text in two or in chunks of the same length.
fn cuts(text: &str) -> impl Iterator<Item = Vec<String>> + '_ {
    let chars: Vec<char> = text.chars().collect();
    let two = (0..chars.len()).map({
        let chars = chars.clone();
        move |at| vec![chars[..at].iter().collect(), chars[at..].iter().collect()]
    });
    let even = (1..=4).map(move |size| chars.chunks(size).map(|chunk| chunk.iter().collect()).collect());
    two.chain(even)
}

#[test]
fn a_key_cut_between_chunks_is_not_shown() {
    let key = PARTS.concat();
    for text in texts_with(&key) {
        let (before, after) = ("Set it so:\n", "\nconst token = await getToken();\nDone, tasks");
        let kept = answer(&format!("{before}{text}{after}"));
        for chunks in cuts(&text) {
            let mut stream = AnswerStream::default();
            let mut shown = stream.push(before);
            shown.extend(chunks.iter().map(|chunk| stream.push(chunk)));
            shown.push_str(&stream.push(after));
            shown.push_str(&stream.flush());
            assert_eq!(shown, kept, "{chunks:?}");
        }
    }
}

/// Names without a value, and the words after them.
const NOTHING_TO_HIDE: [&str; 33] = [
    "Add PASSWORD= to .env, then run npm start.\nIt reads the file.",
    "Add `PASSWORD=` to .env, then run it.\nDon't commit the file.\n\nThat is all.",
    "Add `export PASSWORD=` to .env, then `npm start`.\nDone.",
    "Add 'PASSWORD=' to .env, then run it.\nDon't commit it.",
    "Add \"API_KEY=\" and \"API_TOKEN=\" to it.\nThen \"run\" it.",
    "Add **PASSWORD=** to it.\nDone.",
    "Add <code>PASSWORD=</code> to it.\nDone.",
    "Add “PASSWORD=” to it.\nDone.",
    "Leave PASSWORD= empty.\nDone.",
    "Leave PASSWORD= empty\nDone.",
    "PASSWORD=\nTOKEN=\nAPI_KEY=\n\nFill them in.",
    "Fill in PASSWORD=, TOKEN= and API_KEY=.\nDone.",
    "PASSWORD= # the database's\nPORT=5432",
    "PASSWORD= && npm start\nDone.",
    "docker run -e PASSWORD= \\\n  -e PORT=5432 image\nDone.",
    "Adaugă PASSWORD= în .env, apoi pornește.\nGata.",
    "在 .env 中添加 PASSWORD=，然后运行。\n完成。",
    "Set PASSWORD=` in it, then go on.\nAll of this stays.",
    "Set PASSWORD=\" in it, then go on.\nAll of this stays.",
    "| PASSWORD= | the password |\n| PORT= | 5432 |",
    "The header is Authorization: Bearer\n\nThen the rest.",
    "`PASSWORD=`\n\n```sh\nnpm start\n```\nDone.",
    "Use `PASSWORD=` or `TOKEN=`; either works.\nDone.",
    "PASSWORD= (leave it empty for now)\nDone.",
    "Add `PASSWORD=` to your .env file, then restart the server.\n\n1. Open settings.\n2. Press Save.\n",
    "Set `API_KEY=`, `TOKEN=` and `X_SECRET=`.\n```sh\nnpm start\n```\nOpen `http://localhost:3000`.",
    "Leave `MY_TOKEN = ` empty.\nIt's fine, don't worry.",
    "- `API_KEY=`\n- `PASSWORD=`\n\nThen press \"Save\" in `Settings`.",
    "Look for `PASSWORD=`\nThen fix it.\nDone `now`.",
    "Run:\n```sh\ngrep -rn \"PASSWORD='\" .\n```\nIt's in the config. Don't edit the rest.\nDone.",
    "The line `SECRET=\"` has no closing quote.\nFix it, then \"restart\".\nDone.",
    "Search for \"TOKEN=\" in the \"src\" folder.",
    "在 `API_KEY=`后面填写 `值`。",
];

#[test]
fn a_name_without_a_value_hides_nothing() {
    for text in NOTHING_TO_HIDE {
        assert_eq!(answer(text), text);
        for chunks in cuts(text) {
            let mut stream = AnswerStream::default();
            let mut shown: String = chunks.iter().map(|chunk| stream.push(chunk)).collect();
            shown.push_str(&stream.flush());
            assert_eq!(shown, text, "{chunks:?}");
        }
    }
}

#[test]
fn text_after_an_empty_name_is_shown_before_its_line_ends() {
    for text in ["Add PASSWORD= to .env, then do it.", "Add `PASSWORD=` to .env, then do it."] {
        let mut stream = AnswerStream::default();
        assert_eq!(text.chars().map(|c| stream.push(&c.to_string())).collect::<String>(), text);
    }
}

#[test]
fn a_mask_ends_with_its_line() {
    let key = PARTS.concat();
    let rest = "\nThe next line stays.\nIt's \"all\" `here`.";
    for line in [
        format!("Don't use PASSWORD='{key}'"), format!("The `PASSWORD=` is {}{key}{key}", "ghp_"), format!("`API_KEY={key}`"),
        format!("API_KEY= {key}"), format!("PASSWORD=\" {key} is open"), format!("Add PASSWORD= {key} to .env"), format!("\"password\": \"{key}"),
        format!("`PASSWORD=` or TOKEN={key} then"), format!("'PASSWORD=' or TOKEN={key} then 'x'"), "PASSWORD= hunter".into(),
    ] {
        let whole = format!("{line}{rest}");
        let kept = answer(&whole);
        assert!(!kept.contains(&key) && !kept.contains("hunter") && kept.contains("[REDACTED]") && kept.ends_with(rest), "{whole:?} -> {kept:?}");
        for chunks in cuts(&whole) {
            let mut stream = AnswerStream::default();
            let mut shown: String = chunks.iter().map(|chunk| stream.push(chunk)).collect();
            shown.push_str(&stream.flush());
            assert_eq!(shown, kept, "{chunks:?}");
        }
    }
}

#[test]
fn a_value_that_begins_like_a_sentence_is_hidden() {
    let key = PARTS.concat();
    for (secret, line) in [
        (key.as_str(), format!("PASSWORD=”{key}” is set.")), (key.as_str(), format!("PASSWORD=»{key}« is set.")), (key.as_str(), format!("PASSWORD=”_{key}” is set.")),
        (key.as_str(), format!("Use PASSWORD=…{key} now.")), (key.as_str(), format!("Use PASSWORD=，{key} now.")), (key.as_str(), format!("Use PASSWORD=</{key} now.")),
        ("abcdefghijklmnop", "PASSWORD= abcdefghijklmnop.".into()), ("abcdefghijklmnop", "Use PASSWORD= abcdefghijklmnop to sign in.".into()),
    ] {
        let whole = format!("{line}\nThe next line stays.");
        let kept = answer(&whole);
        assert!(!kept.contains(secret) && kept.contains("[REDACTED]") && kept.ends_with("\nThe next line stays."), "{whole:?} -> {kept:?}");
        for chunks in cuts(&whole) {
            let mut stream = AnswerStream::default();
            let mut shown: String = chunks.iter().map(|chunk| stream.push(chunk)).collect();
            shown.push_str(&stream.flush());
            assert_eq!(shown, kept, "{chunks:?}");
        }
    }
}

#[test]
fn an_open_quote_hides_the_next_line_and_no_more() {
    let key = PARTS.concat();
    let rest = "\nThis one stays.\nIt's \"all\" `here`.";
    for text in [
        format!("PASSWORD=\"{key} is not closed\nThe next one."), format!("PASSWORD='{key}\nThe next one."), format!("PASSWORD=`{key} and\n{key} more"),
        format!("PASSWORD=\"\n{key}\n{key}"), format!("PASSWORD=\"my words\n{key} and more\""), format!("PASSWORD=\"first\n{key}\nlast"),
    ] {
        let whole = format!("Use it:\n{text}{rest}");
        let kept = answer(&whole);
        assert!(!kept.contains(&key) && kept.contains("[REDACTED]") && kept.ends_with(rest), "{whole:?} -> {kept:?}");
        for chunks in cuts(&whole) {
            let mut stream = AnswerStream::default();
            let mut shown: String = chunks.iter().map(|chunk| stream.push(chunk)).collect();
            shown.push_str(&stream.flush());
            assert_eq!(shown, kept, "{chunks:?}");
        }
    }
}

#[test]
fn a_key_on_several_lines_is_hidden_whole() {
    let key = PARTS.concat();
    let block = format!("-----BEGIN {0}-----\n{key}\n{key}\n-----END {0}-----", ["RSA", "PRIVATE", "KEY"].join(" "));
    for text in [
        block.clone(), format!("PASSWORD=\"{block}\""), format!("API_SECRET={block}"), format!("TOKEN=\"\n{key}\n{key}\n\""),
        format!("API_KEY={key}\\\n{key}"), format!("API_KEY=\\\n{key}"),
    ] {
        let whole = format!("Use it:\n{text}\nThe next line stays.");
        let kept = answer(&whole);
        assert!(!kept.contains(&key) && kept.ends_with("\nThe next line stays."), "{whole:?} -> {kept:?}");
        for chunks in cuts(&whole) {
            let mut stream = AnswerStream::default();
            let mut shown: String = chunks.iter().map(|chunk| stream.push(chunk)).collect();
            shown.push_str(&stream.flush());
            assert_eq!(shown, kept, "{chunks:?}");
        }
    }
}

#[test]
fn a_key_that_goes_on_after_a_flush_is_not_shown() {
    let key = PARTS.concat();
    for text in [format!("API_KEY={key}"), format!("use {}{key}{key}", "ghp_"), format!("Authorization: Bearer {key}")] {
        for at in 1..text.len() {
            let mut stream = AnswerStream::default();
            let mut shown = stream.push(&text[..at]) + &stream.flush();
            shown.push_str(&stream.push(&text[at..]));
            shown.push_str(&stream.flush());
            assert!(!shown.contains(&key[at.saturating_sub(text.len() - key.len()).min(key.len() - 4)..]), "{at} {shown:?}");
        }
    }
}

#[test]
fn ordinary_text_is_shown_as_it_arrives() {
    let mut stream = AnswerStream::default();
    for word in ["The ", "token ", "budget ", "is ", "fine, ", "see ", "https://example.org/x ", "and ", "the ", "secret: ", "none.", "\n"] {
        assert_eq!(stream.push(word), word);
    }
    // One letter can begin a token; it waits for the next chunk only.
    assert_eq!(stream.push("Reading files"), "Reading file");
    assert_eq!(stream.push(" now"), "s now");
}

/// Measured against the machine itself, by the quickest try of each, so a busy
/// one fails nothing: a chunk late in a long line costs about as much as masking
/// the part of it that is still read, and a long text as much as its parts.
#[test]
fn a_long_answer_in_small_chunks_is_quick() {
    fn time(work: impl FnOnce()) -> std::time::Duration {
        let started = std::time::Instant::now();
        work();
        started.elapsed()
    }
    let line = "A sentence about the token budget of a task-runner, with some words more. ".repeat(200);
    let (part, longer) = (&line[..2048], &line[..4 * 2048]);
    let (start, end) = line.split_at(line.len() - 1200);
    let mut stream = AnswerStream::default();
    for chunk in start.as_bytes().chunks(60) {
        stream.push(std::str::from_utf8(chunk).unwrap());
    }
    let (mut push, mut one, mut four, mut long) = Default::default();
    let keep = |quickest: &mut Option<std::time::Duration>, took| *quickest = Some(quickest.map_or(took, |least| least.min(took)));
    for (at, chunk) in end.as_bytes().chunks(4).enumerate() {
        let chunk = std::str::from_utf8(chunk).unwrap();
        keep(&mut push, time(|| drop(stream.push(chunk))));
        keep(&mut one, time(|| drop(answer(part))));
        if at % 6 == 0 {
            keep(&mut four, time(|| (0..4).for_each(|_| drop(answer(part)))));
            keep(&mut long, time(|| drop(answer(longer))));
        }
    }
    let [push, one, four, long] = [push, one, four, long].map(Option::unwrap);
    assert!(push < one * 2, "a chunk took {push:?}, the part that is read {one:?}");
    assert!(long < four * 2, "a long text took {long:?}, its parts {four:?}");
}
