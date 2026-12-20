//! JSON values with JavaScript string semantics, including unpaired UTF-16 units.

pub type JsString = Vec<u16>;

#[derive(Debug, Clone, PartialEq)]
pub enum JsValue {
    Null,
    Bool(bool),
    Number(f64),
    String(JsString),
    Array(Vec<JsValue>),
    Object(Vec<(JsString, JsValue)>),
}

pub fn utf16(value: &str) -> JsString {
    value.encode_utf16().collect()
}

impl JsValue {
    pub fn get(&self, key: &str) -> Option<&Self> {
        let key = utf16(key);
        self.as_object()?
            .iter()
            .find(|(name, _)| name == &key)
            .map(|(_, value)| value)
    }

    pub fn as_object(&self) -> Option<&[(JsString, JsValue)]> {
        match self {
            Self::Object(entries) => Some(entries),
            _ => None,
        }
    }
}

/// Owns untrusted JSON without recursive destruction of deeply nested values.
pub struct JsValueGuard(Option<JsValue>);

impl JsValueGuard {
    pub fn new(value: JsValue) -> Self {
        Self(Some(value))
    }
}

impl JsValueGuard {
    /// Releases the value to a caller that takes over its iterative disposal.
    pub fn into_inner(mut self) -> JsValue {
        self.0.take().expect("live JSON guard")
    }
}

impl std::ops::DerefMut for JsValueGuard {
    fn deref_mut(&mut self) -> &mut JsValue {
        self.0.as_mut().expect("live JSON guard")
    }
}

/// Clones an untrusted value without recursion, so opaque nested payloads
/// (model choice options) cannot exhaust the call stack.
pub fn deep_clone(value: &JsValue) -> JsValue {
    enum Frame<'a> {
        Array(std::slice::Iter<'a, JsValue>, Vec<JsValue>),
        Object(
            std::slice::Iter<'a, (JsString, JsValue)>,
            Vec<(JsString, JsValue)>,
            Option<JsString>,
        ),
    }
    fn open(value: &JsValue) -> Result<JsValue, Frame<'_>> {
        match value {
            JsValue::Array(values) => Err(Frame::Array(
                values.iter(),
                Vec::with_capacity(values.len()),
            )),
            JsValue::Object(entries) => Err(Frame::Object(
                entries.iter(),
                Vec::with_capacity(entries.len()),
                None,
            )),
            scalar => Ok(scalar.clone()),
        }
    }
    let mut stack = match open(value) {
        Ok(scalar) => return scalar,
        Err(frame) => vec![frame],
    };
    loop {
        let next = match stack.last_mut().expect("clone frame") {
            Frame::Array(values, _) => values.next(),
            Frame::Object(entries, _, key) => entries.next().map(|(name, value)| {
                *key = Some(name.clone());
                value
            }),
        };
        let finished = match next {
            Some(value) => match open(value) {
                Ok(scalar) => scalar,
                Err(frame) => {
                    stack.push(frame);
                    continue;
                }
            },
            None => match stack.pop().expect("clone frame") {
                Frame::Array(_, values) => JsValue::Array(values),
                Frame::Object(_, entries, _) => JsValue::Object(entries),
            },
        };
        match stack.last_mut() {
            None => return finished,
            Some(Frame::Array(_, values)) => values.push(finished),
            Some(Frame::Object(_, entries, key)) => {
                entries.push((key.take().expect("object clone key"), finished))
            }
        }
    }
}

impl std::ops::Deref for JsValueGuard {
    type Target = JsValue;
    fn deref(&self) -> &JsValue {
        self.0.as_ref().expect("live JSON guard")
    }
}

impl Drop for JsValueGuard {
    fn drop(&mut self) {
        if let Some(value) = self.0.take() {
            discard(value);
        }
    }
}

pub fn discard(value: JsValue) {
    let mut pending = vec![value];
    while let Some(value) = pending.pop() {
        match value {
            JsValue::Array(mut values) => pending.append(&mut values),
            JsValue::Object(values) => pending.extend(values.into_iter().map(|(_, value)| value)),
            _ => (),
        }
    }
}

// Like JSON.parse, a failure carries no detail; each caller maps it to its own refusal.
#[allow(clippy::result_unit_err)]
pub fn parse(source: &str) -> Result<JsValue, ()> {
    let mut parser = Parser { source, offset: 0 };
    let mut state = ParseState {
        frames: Vec::new(),
        value: None,
    };
    loop {
        if state.value.is_none() {
            parser.whitespace();
            match parser.byte() {
                Some(b'[') => {
                    parser.offset += 1;
                    parser.whitespace();
                    if parser.byte() == Some(b']') {
                        parser.offset += 1;
                        state.value = Some(JsValue::Array(Vec::new()));
                    } else {
                        state.frames.push(Frame::Array(Vec::new()));
                        continue;
                    }
                }
                Some(b'{') => {
                    parser.offset += 1;
                    parser.whitespace();
                    if parser.byte() == Some(b'}') {
                        parser.offset += 1;
                        state.value = Some(JsValue::Object(Vec::new()));
                    } else {
                        let key = parser.key()?;
                        state.frames.push(Frame::Object {
                            values: Vec::new(),
                            positions: std::collections::HashMap::new(),
                            key,
                        });
                        continue;
                    }
                }
                _ => state.value = Some(parser.scalar()?),
            }
        }
        if state.frames.is_empty() {
            parser.whitespace();
            if parser.offset != source.len() {
                return Err(());
            }
            return Ok(state.value.take().expect("parsed JSON value"));
        }
        let value = state.value.take().expect("parsed child value");
        let object = match state.frames.last_mut().expect("open JSON container") {
            Frame::Array(values) => {
                values.push(value);
                false
            }
            Frame::Object {
                values,
                positions,
                key,
            } => {
                if let Some(&index) = positions.get(key) {
                    discard(std::mem::replace(&mut values[index].1, value));
                } else {
                    positions.insert(key.clone(), values.len());
                    values.push((key.clone(), value));
                }
                true
            }
        };
        parser.whitespace();
        match parser.byte() {
            Some(b',') => {
                parser.offset += 1;
                if object {
                    let next = parser.key()?;
                    let Some(Frame::Object { key, .. }) = state.frames.last_mut() else {
                        unreachable!()
                    };
                    *key = next;
                }
            }
            Some(closer) if closer == if object { b'}' } else { b']' } => {
                parser.offset += 1;
                state.value = Some(match state.frames.pop().expect("closed JSON container") {
                    Frame::Array(values) => JsValue::Array(values),
                    Frame::Object { mut values, .. } => {
                        values.sort_by_key(|(key, _)| {
                            array_index(key).map_or((1, 0), |index| (0, index))
                        });
                        JsValue::Object(values)
                    }
                });
            }
            _ => return Err(()),
        }
    }
}

enum Frame {
    Array(Vec<JsValue>),
    Object {
        values: Vec<(JsString, JsValue)>,
        positions: std::collections::HashMap<JsString, usize>,
        key: JsString,
    },
}

struct ParseState {
    frames: Vec<Frame>,
    value: Option<JsValue>,
}

impl Drop for ParseState {
    fn drop(&mut self) {
        if let Some(value) = self.value.take() {
            discard(value);
        }
        while let Some(frame) = self.frames.pop() {
            match frame {
                Frame::Array(values) => {
                    for value in values {
                        discard(value);
                    }
                }
                Frame::Object { values, .. } => {
                    for (_, value) in values {
                        discard(value);
                    }
                }
            }
        }
    }
}

struct Parser<'a> {
    source: &'a str,
    offset: usize,
}

impl Parser<'_> {
    fn byte(&self) -> Option<u8> {
        self.source.as_bytes().get(self.offset).copied()
    }

    fn whitespace(&mut self) {
        while matches!(self.byte(), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.offset += 1;
        }
    }

    fn take(&mut self, expected: u8) -> Result<(), ()> {
        if self.byte() != Some(expected) {
            return Err(());
        }
        self.offset += 1;
        Ok(())
    }

    fn scalar(&mut self) -> Result<JsValue, ()> {
        self.whitespace();
        match self.byte() {
            Some(b'n') => self.literal("null", JsValue::Null),
            Some(b't') => self.literal("true", JsValue::Bool(true)),
            Some(b'f') => self.literal("false", JsValue::Bool(false)),
            Some(b'"') => Ok(JsValue::String(self.string()?)),
            Some(b'-' | b'0'..=b'9') => self.number(),
            _ => Err(()),
        }
    }

    fn key(&mut self) -> Result<JsString, ()> {
        self.whitespace();
        let key = self.string()?;
        self.whitespace();
        self.take(b':')?;
        Ok(key)
    }

    fn literal(&mut self, literal: &str, value: JsValue) -> Result<JsValue, ()> {
        if !self.source[self.offset..].starts_with(literal) {
            return Err(());
        }
        self.offset += literal.len();
        Ok(value)
    }

    fn string(&mut self) -> Result<JsString, ()> {
        self.take(b'"')?;
        let mut result = Vec::new();
        loop {
            // Copy a run of plain ASCII at once; documents are mostly ASCII.
            let plain = self.source.as_bytes()[self.offset..]
                .iter()
                .take_while(|byte| matches!(byte, 0x20..=0x7f) && !matches!(byte, b'"' | b'\\'))
                .count();
            if plain > 0 {
                let run = &self.source.as_bytes()[self.offset..self.offset + plain];
                result.extend(run.iter().map(|byte| u16::from(*byte)));
                self.offset += plain;
            }
            match self.byte().ok_or(())? {
                b'"' => {
                    self.offset += 1;
                    return Ok(result);
                }
                b'\\' => {
                    self.offset += 1;
                    let escaped = self.byte().ok_or(())?;
                    self.offset += 1;
                    result.push(match escaped {
                        b'"' => b'"' as u16,
                        b'\\' => b'\\' as u16,
                        b'/' => b'/' as u16,
                        b'b' => 8,
                        b'f' => 12,
                        b'n' => 10,
                        b'r' => 13,
                        b't' => 9,
                        b'u' => {
                            let mut unit = 0u16;
                            for _ in 0..4 {
                                let digit = match self.byte().ok_or(())? {
                                    byte @ b'0'..=b'9' => byte - b'0',
                                    byte @ b'a'..=b'f' => byte - b'a' + 10,
                                    byte @ b'A'..=b'F' => byte - b'A' + 10,
                                    _ => return Err(()),
                                };
                                self.offset += 1;
                                unit = (unit << 4) | digit as u16;
                            }
                            unit
                        }
                        _ => return Err(()),
                    });
                }
                0..=31 => return Err(()),
                _ => {
                    let ch = self.source[self.offset..].chars().next().ok_or(())?;
                    self.offset += ch.len_utf8();
                    let mut units = [0; 2];
                    result.extend_from_slice(ch.encode_utf16(&mut units));
                }
            }
        }
    }

    fn number(&mut self) -> Result<JsValue, ()> {
        let start = self.offset;
        if self.byte() == Some(b'-') {
            self.offset += 1;
        }
        match self.byte() {
            Some(b'0') => self.offset += 1,
            Some(b'1'..=b'9') => {
                self.offset += 1;
                while matches!(self.byte(), Some(b'0'..=b'9')) {
                    self.offset += 1;
                }
            }
            _ => return Err(()),
        }
        if self.byte() == Some(b'.') {
            self.offset += 1;
            let before = self.offset;
            while matches!(self.byte(), Some(b'0'..=b'9')) {
                self.offset += 1;
            }
            if before == self.offset {
                return Err(());
            }
        }
        if matches!(self.byte(), Some(b'e' | b'E')) {
            self.offset += 1;
            if matches!(self.byte(), Some(b'+' | b'-')) {
                self.offset += 1;
            }
            let before = self.offset;
            while matches!(self.byte(), Some(b'0'..=b'9')) {
                self.offset += 1;
            }
            if before == self.offset {
                return Err(());
            }
        }
        self.source[start..self.offset]
            .parse::<f64>()
            .map(JsValue::Number)
            .map_err(|_| ())
    }
}

fn array_index(key: &[u16]) -> Option<u32> {
    if key.is_empty() || (key.len() > 1 && key[0] == b'0' as u16) {
        return None;
    }
    let mut number = 0u32;
    for &unit in key {
        if !(b'0' as u16..=b'9' as u16).contains(&unit) {
            return None;
        }
        number = number
            .checked_mul(10)?
            .checked_add((unit - b'0' as u16) as u32)?;
    }
    (number != u32::MAX).then_some(number)
}

pub fn stringify(value: &JsValue, pretty: bool) -> String {
    let mut output = String::new();
    write_value(value, pretty, 0, &mut output);
    output
}

fn write_value(value: &JsValue, pretty: bool, depth: usize, output: &mut String) {
    enum Task<'a> {
        Value(&'a JsValue, usize),
        Text(&'static str),
        Key(&'a [u16]),
        Indent(usize),
    }
    let mut pending = vec![Task::Value(value, depth)];
    while let Some(task) = pending.pop() {
        match task {
            Task::Text(text) => output.push_str(text),
            Task::Key(key) => write_string(key, output),
            Task::Indent(depth) => indentation(pretty, depth, output),
            Task::Value(value, depth) => match value {
                JsValue::Null => output.push_str("null"),
                JsValue::Bool(value) => output.push_str(if *value { "true" } else { "false" }),
                JsValue::Number(value) => write_number(*value, output),
                JsValue::String(value) => write_string(value, output),
                JsValue::Array(values) => {
                    output.push('[');
                    pending.push(Task::Text("]"));
                    if !values.is_empty() {
                        pending.push(Task::Indent(depth));
                    }
                    for (index, value) in values.iter().enumerate().rev() {
                        pending.push(Task::Value(value, depth + 1));
                        pending.push(Task::Indent(depth + 1));
                        if index != 0 {
                            pending.push(Task::Text(","));
                        }
                    }
                }
                JsValue::Object(entries) => {
                    output.push('{');
                    pending.push(Task::Text("}"));
                    if !entries.is_empty() {
                        pending.push(Task::Indent(depth));
                    }
                    let mut ordered: Vec<_> = entries.iter().collect();
                    ordered.sort_by_key(|(key, _)| {
                        array_index(key).map_or((1, 0), |index| (0, index))
                    });
                    for (index, (key, value)) in ordered.into_iter().enumerate().rev() {
                        pending.push(Task::Value(value, depth + 1));
                        pending.push(Task::Text(if pretty { ": " } else { ":" }));
                        pending.push(Task::Key(key));
                        pending.push(Task::Indent(depth + 1));
                        if index != 0 {
                            pending.push(Task::Text(","));
                        }
                    }
                }
            },
        }
    }
}

fn indentation(pretty: bool, depth: usize, output: &mut String) {
    if pretty {
        output.push('\n');
        for _ in 0..depth {
            output.push_str("  ");
        }
    }
}

fn write_string(value: &[u16], output: &mut String) {
    output.push('"');
    let mut rest = value;
    while !rest.is_empty() {
        // Plain ASCII needs no escaping or surrogate decoding.
        let plain = rest
            .iter()
            .take_while(|unit| matches!(unit, 0x20..=0x7f) && !matches!(unit, 0x22 | 0x5c))
            .count();
        let ascii: Vec<u8> = rest[..plain].iter().map(|unit| *unit as u8).collect();
        output.push_str(std::str::from_utf8(&ascii).expect("ASCII is UTF-8"));
        rest = &rest[plain..];
        let special = rest
            .iter()
            .position(|unit| matches!(unit, 0x20..=0x7f) && !matches!(unit, 0x22 | 0x5c))
            .unwrap_or(rest.len());
        write_escaped(&rest[..special], output);
        rest = &rest[special..];
    }
    output.push('"');
}

fn write_escaped(value: &[u16], output: &mut String) {
    for decoded in char::decode_utf16(value.iter().copied()) {
        match decoded {
            Ok('"') => output.push_str("\\\""),
            Ok('\\') => output.push_str("\\\\"),
            Ok('\u{8}') => output.push_str("\\b"),
            Ok('\t') => output.push_str("\\t"),
            Ok('\n') => output.push_str("\\n"),
            Ok('\u{c}') => output.push_str("\\f"),
            Ok('\r') => output.push_str("\\r"),
            Ok(ch) if ch < ' ' => write_unit(ch as u16, output),
            Ok(ch) => output.push(ch),
            Err(error) => write_unit(error.unpaired_surrogate(), output),
        }
    }
}

fn write_unit(unit: u16, output: &mut String) {
    use std::fmt::Write;
    let _ = write!(output, "\\u{unit:04x}");
}

fn write_number(number: f64, output: &mut String) {
    if !number.is_finite() {
        output.push_str("null");
        return;
    }
    if number == 0.0 {
        output.push('0');
        return;
    }
    write_shortest(number, output);
}

#[cfg(feature = "ryu-js")]
fn write_shortest(number: f64, output: &mut String) {
    output.push_str(ryu_js::Buffer::new().format_finite(number));
}

#[cfg(not(feature = "ryu-js"))]
fn write_shortest(number: f64, output: &mut String) {
    write_shortest_std(number, output);
}

/// Number::toString for a finite non-zero value, from the standard library's
/// shortest round-trip digits. The desktop shell's lockfile has no ryu-js, so
/// this is its writer; the tests pin it to ryu-js digit for digit.
#[cfg(any(not(feature = "ryu-js"), test))]
fn write_shortest_std(number: f64, output: &mut String) {
    let magnitude = number.abs();
    let (shortest, _) = scientific_digits(&format!("{magnitude:e}"));
    // The shortest length is unique, but on a tie std rounds half up while
    // ECMAScript takes the closest round-tripping candidate, then the even one.
    let exact = format!("{magnitude:.*e}", shortest.len() - 1);
    let chosen = if exact.parse::<f64>() == Ok(magnitude) {
        exact
    } else {
        format!("{magnitude:e}")
    };
    let (digits, exponent) = scientific_digits(&chosen);
    let k = digits.len() as i32;
    let n = exponent + 1;
    if number < 0.0 {
        output.push('-');
    }
    if k <= n && n <= 21 {
        output.push_str(&digits);
        output.extend(std::iter::repeat_n('0', (n - k) as usize));
    } else if 0 < n && n <= 21 {
        output.push_str(&digits[..n as usize]);
        output.push('.');
        output.push_str(&digits[n as usize..]);
    } else if -6 < n && n <= 0 {
        output.push_str("0.");
        output.extend(std::iter::repeat_n('0', (-n) as usize));
        output.push_str(&digits);
    } else {
        output.push_str(&digits[..1]);
        if k > 1 {
            output.push('.');
            output.push_str(&digits[1..]);
        }
        output.push('e');
        output.push(if n > 0 { '+' } else { '-' });
        output.push_str(&(n - 1).abs().to_string());
    }
}

#[cfg(any(not(feature = "ryu-js"), test))]
fn scientific_digits(scientific: &str) -> (String, i32) {
    let (mantissa, exponent) = scientific.split_once('e').unwrap_or((scientific, "0"));
    let digits = mantissa.chars().filter(|ch| *ch != '.').collect();
    (digits, exponent.parse().unwrap_or(0))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn number_serialization_uses_ecmascript_tie_rounding() {
        let raw = JsValueGuard::new(parse("-1317593726701446.2").unwrap());
        assert_eq!(stringify(&raw, false), "-1317593726701446.2");
    }

    #[test]
    fn standard_library_number_writer_matches_ryu_js_digit_for_digit() {
        let mut edges = vec![
            f64::MIN_POSITIVE,
            f64::MAX,
            f64::EPSILON,
            5e-324,
            1e21,
            1e21 - 65536.0,
            1e-6,
            1e-7,
            0.1,
            0.3,
            1.0 / 3.0,
            123456789012345680000.0,
            9007199254740993.0,
            -1317593726701446.2,
            2f64.powi(-1074) * 3.0,
        ];
        for exponent in -330..=310 {
            edges.push(10f64.powi(exponent));
            edges.push(1.5 * 10f64.powi(exponent));
        }
        // xorshift64: every bit pattern class, plus short decimals where ties live.
        let mut state = 0x9e37_79b9_7f4a_7c15u64;
        let mut next = || {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state
        };
        let mut checked = 0;
        let mut samples = edges;
        for _ in 0..400_000 {
            samples.push(f64::from_bits(next()));
            let digits = next() % 10_000_000;
            let scale = (next() % 60) as i32 - 30;
            samples.push(digits as f64 * 10f64.powi(scale));
            // Quarter steps just above 2^50 end in an exact decimal half.
            let quarter = (1u64 << 50) + next() % (1u64 << 50);
            samples.push(quarter as f64 + 0.25 + 0.5 * (next() % 2) as f64);
        }
        for number in samples {
            for value in [number, -number] {
                if !value.is_finite() || value == 0.0 {
                    continue;
                }
                let mut native = String::new();
                write_shortest_std(value, &mut native);
                assert_eq!(
                    native,
                    ryu_js::Buffer::new().format_finite(value),
                    "{value:e}"
                );
                checked += 1;
            }
        }
        assert!(
            checked > 2_000_000,
            "only {checked} finite samples compared"
        );
    }

    #[test]
    fn stringifies_deep_json_without_recursive_stack() {
        const MARKER: &str = "ASTRA124_JSON_DEPTH_PROBE";
        if std::env::var_os(MARKER).is_none() {
            let module = module_path!().split_once("::").unwrap().1;
            let result = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    &format!("{module}::stringifies_deep_json_without_recursive_stack"),
                ])
                .env(MARKER, "1")
                .output()
                .unwrap();
            assert!(
                result.status.success(),
                "deep JSON serializer child failed: {}",
                String::from_utf8_lossy(&result.stderr)
            );
            assert!(String::from_utf8_lossy(&result.stdout).contains("1 passed"));
            return;
        }
        std::thread::Builder::new()
            .stack_size(64 * 1024)
            .spawn(|| {
                let depth = 2_000;
                let raw = format!("{}\"keep\"{}", "[".repeat(depth), "]".repeat(depth));
                let value = JsValueGuard::new(parse(&raw).unwrap());
                let rendered = stringify(&value, true);
                assert!(rendered.contains("\"keep\""));
                let reparsed = JsValueGuard::new(parse(&rendered).unwrap());
                assert!(matches!(&*reparsed, JsValue::Array(_)));
            })
            .unwrap()
            .join()
            .unwrap();
    }

    #[test]
    fn parses_lone_surrogates_and_roundtrips_them_as_escaped_units() {
        let value = parse(r#"{"low":"\udfff","high":"\ud800","pair":"\ud83d\ude00"}"#).unwrap();
        assert_eq!(
            value,
            JsValue::Object(vec![
                (utf16("low"), JsValue::String(vec![0xdfff])),
                (utf16("high"), JsValue::String(vec![0xd800])),
                (utf16("pair"), JsValue::String(vec![0xd83d, 0xde00])),
            ])
        );
        assert_eq!(
            stringify(&value, false),
            r#"{"low":"\udfff","high":"\ud800","pair":"😀"}"#
        );
    }

    #[test]
    fn plain_ascii_runs_keep_their_neighbouring_escapes_and_characters() {
        let source = "\"ab\\\"cd\\\\e\\u0001f\x7f\u{e9}g\\ud83d\\ude00h\\udfffi \u{1f680}~\"";
        let JsValue::String(units) = parse(source).unwrap() else {
            unreachable!()
        };
        let mut expected = utf16("ab\"cd\\e\u{1}f\u{7f}\u{e9}g\u{1f600}h");
        expected.push(0xdfff);
        expected.extend(utf16("i \u{1f680}~"));
        assert_eq!(units, expected);
        assert_eq!(
            stringify(&JsValue::String(units), false),
            "\"ab\\\"cd\\\\e\\u0001f\x7f\u{e9}g\u{1f600}h\\udfffi \u{1f680}~\""
        );
    }

    #[test]
    fn keeps_last_duplicate_value_and_enumerates_integer_keys_first() {
        let value =
            parse(r#"{"z":1,"10":"ten","2":"two","z":2,"01":"first","4294967295":3,"0":0}"#)
                .unwrap();
        assert_eq!(
            stringify(&value, false),
            r#"{"0":0,"2":"two","10":"ten","z":2,"01":"first","4294967295":3}"#
        );
    }

    #[test]
    fn accepts_javascript_number_overflow_and_serializes_non_finite_as_null() {
        let value = parse("[1e400,-1e400,-0,1.25e-7,1e21,0.000001]").unwrap();
        assert_eq!(
            stringify(&value, false),
            "[null,null,0,1.25e-7,1e+21,0.000001]"
        );
    }

    #[test]
    fn rejects_invalid_json_grammar() {
        for source in [
            "",
            "01",
            "+1",
            "1.",
            "1e",
            "NaN",
            "[1,]",
            "{\"x\":1,}",
            "\"\n\"",
            "\"\\u0xx0\"",
            "true false",
            "[",
            "null\u{a0}",
        ] {
            assert_eq!(parse(source), Err(()), "{source:?}");
        }
    }

    #[test]
    fn pretty_prints_nested_values_with_two_spaces() {
        let value = parse(r#"{"x":[true,null,{"a":"line\nnext"}],"empty":{}}"#).unwrap();
        assert_eq!(stringify(&value, true), "{\n  \"x\": [\n    true,\n    null,\n    {\n      \"a\": \"line\\nnext\"\n    }\n  ],\n  \"empty\": {}\n}");
    }

    #[test]
    fn parses_nesting_beyond_the_previous_stack_limit() {
        let source = format!("{}null{}", "[".repeat(1000), "]".repeat(1000));
        let value = JsValueGuard::new(parse(&source).unwrap());
        assert!(matches!(&*value, JsValue::Array(_)));
    }

    #[test]
    fn deeply_nested_values_and_error_cleanup_do_not_use_the_call_stack() {
        let nested = format!("{}null{}", "[".repeat(50_000), "]".repeat(50_000));
        let value = JsValueGuard::new(parse(&nested).unwrap());
        assert!(matches!(&*value, JsValue::Array(_)));
        drop(value);
        assert!(parse(&format!("[{nested},")).is_err());
        let duplicate =
            JsValueGuard::new(parse(&format!("{{\"x\":{nested},\"x\":true}}")).unwrap());
        assert_eq!(duplicate.get("x"), Some(&JsValue::Bool(true)));
    }
}
