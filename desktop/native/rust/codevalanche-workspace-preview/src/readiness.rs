//! Check Vite's document, entry modules and direct imports, not the whole app.
use regex::Regex;
use std::{
    collections::{HashSet, VecDeque},
    io::Read,
    net::SocketAddr,
    sync::LazyLock,
    time::Duration,
};
use url::Url;

static SCRIPTS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?is)<script\b([^>]*)>(.*?)</script\s*>").unwrap());
static MODULE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?i)\btype\s*=\s*(?:["']module["']|module\b)"#).unwrap());
static SRC: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?i)\bsrc\s*=\s*["']([^"']+)["']"#).unwrap());
static FROM: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?m)(?:^|[;\r\n])\s*(?:import|export)\s+(?:[\w$]+\s*,?\s*)?(?:\*\s*(?:as\s+[\w$]+\s*)?|\{[^}]*\}\s*)?from\s*["']([^"']+)["']"#).unwrap()
});
static SIDE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?m)(?:^|[;\r\n])\s*import\s*["']([^"']+)["']"#).unwrap());
const MAX_BODY: u64 = 2 * 1024 * 1024;

fn local(base: &Url, specifier: &str) -> Option<Url> {
    if !specifier.starts_with('.') && !specifier.starts_with('/') {
        return None;
    }
    let url = base.join(&specifier.replace("&amp;", "&")).ok()?;
    (url.origin() == base.origin() && url.username().is_empty() && url.password().is_none())
        .then_some(url)
}
fn imports(base: &Url, source: &str, depth: u8, queue: &mut VecDeque<(Url, u8)>) {
    for pattern in [&*FROM, &*SIDE] {
        for capture in pattern.captures_iter(source) {
            if let Some(url) = local(base, &capture[1]) {
                queue.push_back((url, depth));
            }
        }
    }
}
fn body(client: &reqwest::blocking::Client, url: &Url, html: bool) -> Option<String> {
    let response = client
        .get(url.clone())
        .header("cache-control", "no-cache")
        .send()
        .ok()?;
    if !response.status().is_success() {
        return None;
    }
    let content = response
        .headers()
        .get("content-type")?
        .to_str()
        .ok()?
        .to_ascii_lowercase();
    if if html {
        !content.contains("text/html")
    } else {
        !content.contains("javascript") && !content.contains("ecmascript")
    } {
        return None;
    }
    let mut bytes = vec![];
    response.take(MAX_BODY).read_to_end(&mut bytes).ok()?;
    Some(String::from_utf8_lossy(&bytes).into_owned())
}
pub(super) fn vite_ready(target: SocketAddr, timeout: Duration) -> bool {
    let Ok(client) = reqwest::blocking::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(timeout)
        .build()
    else {
        return false;
    };
    let root = Url::parse(&format!("http://{target}/")).unwrap();
    let Some(html) = body(&client, &root, true) else {
        return false;
    };
    let mut queue = VecDeque::new();
    for script in SCRIPTS.captures_iter(&html) {
        if !MODULE.is_match(&script[1]) {
            continue;
        }
        if let Some(src) = SRC.captures(&script[1]) {
            if let Some(url) = local(&root, &src[1]) {
                queue.push_back((url, 0));
            }
        } else {
            imports(&root, &script[2], 0, &mut queue);
        }
    }
    if queue.is_empty() {
        return false;
    }
    let mut visited = HashSet::new();
    let mut total = 0;
    while let Some((url, depth)) = queue.pop_front() {
        if !visited.insert(url.to_string()) {
            continue;
        }
        if visited.len() > 256 {
            return true; // The inspection budget limits coverage, not app size.
        }
        let Some(source) = body(&client, &url, false) else {
            return false;
        };
        total += source.len();
        if total > 16 * 1024 * 1024 {
            return true;
        }
        if depth == 0 {
            imports(&url, &source, 1, &mut queue);
        }
    }
    true
}
