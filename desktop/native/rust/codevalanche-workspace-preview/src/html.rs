//! Byte-stream port of workspacePreviewClassicScripts.ts. It preserves source
//! bytes while adding anonymous CORS only to active relative classic scripts.
use std::collections::BTreeMap;
#[derive(Default, PartialEq)]
enum Mode {
    #[default]
    Data,
    Comment,
    Cdata,
    Raw,
    Plaintext,
}
#[derive(Default, PartialEq)]
enum Script {
    #[default]
    Normal,
    Escaped,
    DoubleEscaped,
}
#[derive(Default)]
pub struct ClassicScripts {
    pending: Vec<u8>,
    mode: Mode,
    raw: Vec<u8>,
    script: Script,
    templates: usize,
    offset: usize,
    quote: u8,
    inspector: Option<Vec<u8>>,
    installed: bool,
}
fn space(b: u8) -> bool {
    b"\t\n\x0c\r ".contains(&b)
}
fn boundary(b: u8) -> bool {
    space(b) || matches!(b, b'/' | b'>')
}
fn find(hay: &[u8], needle: &[u8], case: bool) -> Option<usize> {
    hay.windows(needle.len()).position(|s| {
        if case {
            s.eq_ignore_ascii_case(needle)
        } else {
            s == needle
        }
    })
}
impl ClassicScripts {
    pub fn with_inspector(tag: Vec<u8>) -> Self {
        Self {
            inspector: Some(tag),
            ..Self::default()
        }
    }
    fn emit_inspector(&mut self, out: &mut Vec<u8>) {
        if !self.installed {
            if let Some(tag) = &self.inspector {
                out.extend_from_slice(tag);
                self.installed = true;
            }
        }
    }
    fn take(&mut self, n: usize) -> Vec<u8> {
        self.offset = 0;
        self.quote = 0;
        self.pending.drain(..n).collect()
    }
    fn tag_end(&mut self) -> Option<usize> {
        while self.offset < self.pending.len() {
            let c = self.pending[self.offset];
            if self.quote != 0 {
                if c == self.quote {
                    self.quote = 0
                }
            } else if matches!(c, b'\'' | b'"') {
                self.quote = c
            } else if c == b'>' {
                return Some(self.offset + 1);
            }
            self.offset += 1
        }
        None
    }
    pub fn write(&mut self, chunk: &[u8], complete: bool) -> Vec<u8> {
        self.pending.extend_from_slice(chunk);
        let mut out = vec![];
        while !self.pending.is_empty() {
            if self.mode == Mode::Plaintext {
                let n = self.pending.len();
                out.extend(self.take(n));
                break;
            }
            if matches!(self.mode, Mode::Comment | Mode::Cdata) {
                let end = if self.mode == Mode::Cdata {
                    find(&self.pending, b"]]>", false).map(|n| (n, 3))
                } else {
                    let a = find(&self.pending, b"-->", false).map(|n| (n, 3));
                    let b = find(&self.pending, b"--!>", false).map(|n| (n, 4));
                    a.into_iter().chain(b).min_by_key(|v| v.0)
                };
                if let Some((n, len)) = end {
                    out.extend(self.take(n + len));
                    self.mode = Mode::Data;
                    continue;
                }
                let n = self.pending.len().saturating_sub(3);
                out.extend(self.take(n));
                break;
            }
            if self.mode == Mode::Raw {
                let mut found = None;
                for i in 0..self.pending.len() {
                    let tail = &self.pending[i..];
                    let marker = if self.raw == b"script" {
                        if tail.starts_with(b"<!--") {
                            Some(4)
                        } else if tail.starts_with(b"-->") {
                            Some(3)
                        } else if tail
                            .get(..7)
                            .is_some_and(|s| s.eq_ignore_ascii_case(b"<script"))
                            && tail.get(7).is_some_and(|b| boundary(*b))
                        {
                            Some(7)
                        } else if tail
                            .get(..8)
                            .is_some_and(|s| s.eq_ignore_ascii_case(b"</script"))
                            && tail.get(8).is_some_and(|b| boundary(*b))
                        {
                            Some(8)
                        } else {
                            None
                        }
                    } else {
                        let mut close = b"</".to_vec();
                        close.extend_from_slice(&self.raw);
                        if tail
                            .get(..close.len())
                            .is_some_and(|s| s.eq_ignore_ascii_case(&close))
                            && tail.get(close.len()).is_some_and(|b| boundary(*b))
                        {
                            Some(close.len())
                        } else {
                            None
                        }
                    };
                    if let Some(n) = marker {
                        found = Some((i, n));
                        break;
                    }
                }
                let Some((index, len)) = found else {
                    let n = self.pending.len().saturating_sub(self.raw.len() + 3);
                    out.extend(self.take(n));
                    break;
                };
                if index > 0 {
                    out.extend(self.take(index))
                }
                if self.raw == b"script" {
                    let marker = self.pending[..len].to_ascii_lowercase();
                    let closing = marker.starts_with(b"</");
                    if !closing || self.script == Script::DoubleEscaped {
                        if marker == b"<!--" && self.script == Script::Normal {
                            self.script = Script::Escaped
                        } else if marker == b"-->" {
                            self.script = Script::Normal
                        } else if closing {
                            self.script = Script::Escaped
                        } else if marker == b"<script" && self.script == Script::Escaped {
                            self.script = Script::DoubleEscaped
                        }
                        out.extend(self.take(len));
                        continue;
                    }
                }
                let Some(n) = self.tag_end() else { break };
                out.extend(self.take(n));
                self.mode = Mode::Data;
                continue;
            }
            let Some(open) = self.pending.iter().position(|b| *b == b'<') else {
                let n = self.pending.len();
                out.extend(self.take(n));
                break;
            };
            if open > 0 {
                out.extend(self.take(open))
            }
            if !complete
                && (b"<!--".starts_with(&self.pending)
                    || b"<![CDATA[".starts_with(&self.pending)
                    || self.pending == b"</")
            {
                break;
            }
            if self.pending.starts_with(b"<!--") {
                out.extend(self.take(4));
                self.mode = Mode::Comment;
                continue;
            }
            if self.pending.starts_with(b"<![CDATA[") {
                out.extend(self.take(9));
                self.mode = Mode::Cdata;
                continue;
            }
            let valid = self
                .pending
                .get(1)
                .is_some_and(|b| b.is_ascii_alphabetic() || matches!(b, b'!' | b'?'))
                || self.pending.get(1) == Some(&b'/')
                    && self.pending.get(2).is_some_and(u8::is_ascii_alphabetic);
            if !valid {
                out.extend(self.take(1));
                continue;
            }
            let Some(n) = self.tag_end() else { break };
            let tag = self.take(n);
            let closing = tag.get(1) == Some(&b'/');
            let start = if closing { 2 } else { 1 };
            let mut end = start;
            while tag
                .get(end)
                .is_some_and(|b| b.is_ascii_alphanumeric() || matches!(b, b':' | b'-'))
            {
                end += 1
            }
            if end == start || !tag.get(end).is_some_and(|b| boundary(*b)) {
                out.extend(tag);
                continue;
            }
            let name = tag[start..end].to_ascii_lowercase();
            if name == b"template" {
                if closing {
                    self.templates = self.templates.saturating_sub(1)
                } else {
                    self.templates += 1
                }
            }
            if self.templates == 0 {
                if !closing
                    && name == b"script"
                    && read_attrs(&tag, end).is_some_and(|a| {
                        a.contains_key(b"data-codevalanchev2-preview-inspector".as_slice())
                    })
                {
                    self.installed = true;
                }
                if !closing && name == b"script"
                    || closing && [b"head".as_slice(), b"body", b"html"].contains(&name.as_slice())
                {
                    self.emit_inspector(&mut out);
                }
            }
            if !closing && name == b"script" && self.templates == 0 {
                out.extend(rewrite_tag(&tag, end))
            } else {
                out.extend(tag)
            }
            if self.templates == 0 && !closing && name == b"body" {
                self.emit_inspector(&mut out);
            }
            if !closing
                && [
                    b"script".as_slice(),
                    b"style",
                    b"title",
                    b"textarea",
                    b"xmp",
                    b"iframe",
                    b"noembed",
                    b"noframes",
                    b"noscript",
                ]
                .contains(&name.as_slice())
            {
                self.raw = name;
                self.script = Script::Normal;
                self.mode = Mode::Raw
            } else if !closing && name == b"plaintext" {
                self.mode = Mode::Plaintext
            }
        }
        if complete {
            let n = self.pending.len();
            out.extend(self.take(n));
            self.emit_inspector(&mut out);
        }
        out
    }
}
fn read_attrs(tag: &[u8], name_end: usize) -> Option<BTreeMap<Vec<u8>, Vec<u8>>> {
    let mut attrs = BTreeMap::<Vec<u8>, Vec<u8>>::new();
    let mut at = name_end;
    while at < tag.len() - 1 {
        if space(tag[at]) || tag[at] == b'/' {
            at += 1;
            continue;
        }
        let start = at;
        while at < tag.len() - 1 && !space(tag[at]) && !b"\"'<> =/".contains(&tag[at]) {
            at += 1
        }
        if at == start {
            return None;
        }
        let name = tag[start..at].to_ascii_lowercase();
        while at < tag.len() - 1 && space(tag[at]) {
            at += 1
        }
        let mut value = vec![];
        if tag.get(at) == Some(&b'=') {
            at += 1;
            while at < tag.len() - 1 && space(tag[at]) {
                at += 1
            }
            if tag.get(at).is_some_and(|b| matches!(b, b'\'' | b'"')) {
                let quote = tag[at];
                at += 1;
                let start = at;
                while at < tag.len() && tag[at] != quote {
                    at += 1
                }
                if at == tag.len() {
                    return None;
                }
                value = tag[start..at].to_vec();
                at += 1;
            } else {
                let start = at;
                while at < tag.len() - 1 && !space(tag[at]) {
                    at += 1
                }
                if at == start {
                    return None;
                }
                value = tag[start..at].to_vec();
            }
        }
        attrs.entry(name).or_insert(value);
    }
    Some(attrs)
}
fn rewrite_tag(tag: &[u8], name_end: usize) -> Vec<u8> {
    let Some(attrs) = read_attrs(tag, name_end) else {
        return tag.to_vec();
    };
    if attrs.contains_key(b"crossorigin".as_slice()) || !attrs.contains_key(b"src".as_slice()) {
        return tag.to_vec();
    }
    let kind = attrs.get(b"type".as_slice()).cloned().unwrap_or_else(|| {
        attrs
            .get(b"language".as_slice())
            .filter(|v| !v.is_empty())
            .map(|v| {
                let mut s = b"text/".to_vec();
                s.extend(v);
                s
            })
            .unwrap_or_default()
    });
    let kind = String::from_utf8_lossy(&kind)
        .trim_matches(|c: char| space(c as u8))
        .to_ascii_lowercase();
    if !kind.is_empty()&&!regex::Regex::new(r"^(?:(?:text|application)/(?:x-)?(?:java|ecma)script|text/(?:javascript1\.[0-5]|jscript|livescript))$").unwrap().is_match(&kind){return tag.to_vec()}
    let source = String::from_utf8_lossy(&attrs[b"src".as_slice()])
        .trim()
        .to_string();
    if source.is_empty()
        || source.contains(['&', '\\'])
        || source.starts_with("//")
        || regex::Regex::new(r"(?i)^[a-z][a-z\d+.-]*:")
            .unwrap()
            .is_match(&source)
    {
        return tag.to_vec();
    }
    if !url::Url::parse("http://preview.invalid/")
        .unwrap()
        .join(&source)
        .is_ok_and(|u| u.origin().ascii_serialization() == "http://preview.invalid")
    {
        return tag.to_vec();
    }
    let mut out = tag[..name_end].to_vec();
    out.extend_from_slice(b" crossorigin=\"anonymous\"");
    out.extend_from_slice(&tag[name_end..]);
    out
}
