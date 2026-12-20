//! The part of protobufjs the emulator control channel uses: read the SDK's
//! `emulator_controller.proto` at run time, check a request against it, encode
//! it, and decode a reply to a plain object. The field numbers come from the
//! file the installed emulator ships, as they did for Node; nothing here
//! hard-codes them.
use serde_json::{Map, Number, Value};
use std::collections::HashMap;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Kind {
    Double,
    Float,
    Int32,
    Int64,
    Uint32,
    Uint64,
    Sint32,
    Sint64,
    Fixed32,
    Fixed64,
    Sfixed32,
    Sfixed64,
    Bool,
    String,
    Bytes,
    /// A message or an enum, resolved by name when it is used.
    Named(String),
    Map,
}

#[derive(Clone, Debug)]
pub struct Field {
    pub name: String,
    pub id: u32,
    pub kind: Kind,
    pub repeated: bool,
}

#[derive(Clone, Debug, Default)]
pub struct Message {
    pub fields: Vec<Field>,
    /// Field names of each `oneof`: protobufjs refuses a message that sets two of one group.
    pub oneofs: Vec<Vec<String>>,
}

#[derive(Clone, Debug)]
pub struct Method {
    pub request: String,
    pub response: String,
}

#[derive(Debug, Default)]
pub struct Schema {
    /// Full names (`pkg.Outer.Inner`) without a leading dot.
    pub messages: HashMap<String, Message>,
    /// Enum full name to its values.
    pub enums: HashMap<String, Vec<i64>>,
    pub methods: HashMap<String, Method>,
    proto3: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Invalid;

fn tokens(text: &str) -> Vec<String> {
    let chars: Vec<char> = text.chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c.is_whitespace() {
            i += 1;
        } else if c == '/' && chars.get(i + 1) == Some(&'/') {
            while i < chars.len() && chars[i] != '\n' {
                i += 1;
            }
        } else if c == '/' && chars.get(i + 1) == Some(&'*') {
            i += 2;
            while i + 1 < chars.len() && !(chars[i] == '*' && chars[i + 1] == '/') {
                i += 1;
            }
            i += 2;
        } else if c == '"' || c == '\'' {
            let quote = c;
            let mut s = String::from("\"");
            i += 1;
            while i < chars.len() && chars[i] != quote {
                if chars[i] == '\\' {
                    i += 1;
                }
                if let Some(ch) = chars.get(i) {
                    s.push(*ch);
                }
                i += 1;
            }
            i += 1;
            out.push(s);
        } else if c.is_alphanumeric() || c == '_' || c == '.' || c == '-' || c == '+' {
            let start = i;
            while i < chars.len() && (chars[i].is_alphanumeric() || matches!(chars[i], '_' | '.' | '-' | '+')) {
                i += 1;
            }
            out.push(chars[start..i].iter().collect());
        } else {
            out.push(c.to_string());
            i += 1;
        }
    }
    out
}

struct Parser {
    tokens: Vec<String>,
    at: usize,
}

impl Parser {
    fn peek(&self) -> Option<&str> {
        self.tokens.get(self.at).map(String::as_str)
    }
    fn next(&mut self) -> Result<String, Invalid> {
        let token = self.tokens.get(self.at).cloned().ok_or(Invalid)?;
        self.at += 1;
        Ok(token)
    }
    fn expect(&mut self, want: &str) -> Result<(), Invalid> {
        if self.next()? == want { Ok(()) } else { Err(Invalid) }
    }
    fn skip_statement(&mut self) -> Result<(), Invalid> {
        let mut depth = 0;
        loop {
            match self.next()?.as_str() {
                "{" => depth += 1,
                "}" => depth -= 1,
                ";" if depth == 0 => return Ok(()),
                _ => {}
            }
            if depth < 0 {
                return Err(Invalid);
            }
        }
    }
    fn skip_options(&mut self) -> Result<(), Invalid> {
        if self.peek() == Some("[") {
            let mut depth = 0;
            loop {
                match self.next()?.as_str() {
                    "[" => depth += 1,
                    "]" => {
                        depth -= 1;
                        if depth == 0 {
                            return Ok(());
                        }
                    }
                    _ => {}
                }
            }
        }
        Ok(())
    }
}

fn kind_of(name: &str) -> Kind {
    match name {
        "double" => Kind::Double,
        "float" => Kind::Float,
        "int32" => Kind::Int32,
        "int64" => Kind::Int64,
        "uint32" => Kind::Uint32,
        "uint64" => Kind::Uint64,
        "sint32" => Kind::Sint32,
        "sint64" => Kind::Sint64,
        "fixed32" => Kind::Fixed32,
        "fixed64" => Kind::Fixed64,
        "sfixed32" => Kind::Sfixed32,
        "sfixed64" => Kind::Sfixed64,
        "bool" => Kind::Bool,
        "string" => Kind::String,
        "bytes" => Kind::Bytes,
        other => Kind::Named(other.to_owned()),
    }
}

impl Schema {
    pub fn parse(text: &str) -> Result<Schema, Invalid> {
        let mut parser = Parser { tokens: tokens(text), at: 0 };
        let mut schema = Schema::default();
        let mut package = String::new();
        // `google.protobuf.Empty` is what the emulator's file imports.
        schema.messages.insert("google.protobuf.Empty".into(), Message::default());
        while let Some(token) = parser.peek().map(str::to_owned) {
            match token.as_str() {
                "syntax" => {
                    parser.next()?;
                    parser.expect("=")?;
                    schema.proto3 = parser.next()? == "\"proto3";
                    parser.skip_statement_rest()?;
                }
                "package" => {
                    parser.next()?;
                    package = parser.next()?;
                    parser.expect(";")?;
                }
                "message" => {
                    parser.next()?;
                    schema.message(&mut parser, &package)?;
                }
                "enum" => {
                    parser.next()?;
                    schema.enumeration(&mut parser, &package)?;
                }
                "service" => {
                    parser.next()?;
                    schema.service(&mut parser, &package)?;
                }
                ";" => {
                    parser.next()?;
                }
                _ => parser.skip_statement()?,
            }
        }
        Ok(schema)
    }

    fn message(&mut self, parser: &mut Parser, scope: &str) -> Result<(), Invalid> {
        let name = parser.next()?;
        let full = if scope.is_empty() { name } else { format!("{scope}.{name}") };
        parser.expect("{")?;
        let mut message = Message::default();
        loop {
            let token = parser.next()?;
            match token.as_str() {
                "}" => break,
                ";" => {}
                "message" => self.message(parser, &full)?,
                "enum" => self.enumeration(parser, &full)?,
                "option" | "reserved" | "extensions" => {
                    parser.at -= 1;
                    parser.skip_statement()?;
                }
                "oneof" => {
                    parser.next()?;
                    parser.expect("{")?;
                    let mut group = Vec::new();
                    loop {
                        match parser.peek() {
                            Some("}") => {
                                parser.next()?;
                                break;
                            }
                            Some("option") => parser.skip_statement()?,
                            Some(_) => {
                                let field = Self::field(parser, None)?;
                                group.push(field.name.clone());
                                message.fields.push(field);
                            }
                            None => return Err(Invalid),
                        }
                    }
                    message.oneofs.push(group);
                }
                "map" if parser.peek() == Some("<") => {
                    while parser.next()? != ">" {}
                    let name = parser.next()?;
                    parser.expect("=")?;
                    let id = parser.next()?.parse().map_err(|_| Invalid)?;
                    parser.skip_options()?;
                    parser.expect(";")?;
                    message.fields.push(Field { name, id, kind: Kind::Map, repeated: true });
                }
                _ => {
                    parser.at -= 1;
                    message.fields.push(Self::field(parser, None)?);
                }
            }
        }
        self.messages.insert(full, message);
        Ok(())
    }

    fn field(parser: &mut Parser, _: Option<()>) -> Result<Field, Invalid> {
        let mut repeated = false;
        let mut word = parser.next()?;
        while matches!(word.as_str(), "repeated" | "optional" | "required") {
            repeated |= word == "repeated";
            word = parser.next()?;
        }
        let kind = kind_of(&word);
        let name = parser.next()?;
        parser.expect("=")?;
        let id: u32 = parser.next()?.parse().map_err(|_| Invalid)?;
        parser.skip_options()?;
        parser.expect(";")?;
        Ok(Field { name, id, kind, repeated })
    }

    fn enumeration(&mut self, parser: &mut Parser, scope: &str) -> Result<(), Invalid> {
        let name = parser.next()?;
        let full = if scope.is_empty() { name } else { format!("{scope}.{name}") };
        parser.expect("{")?;
        let mut values = Vec::new();
        loop {
            let token = parser.next()?;
            match token.as_str() {
                "}" => break,
                ";" => {}
                "option" | "reserved" => {
                    parser.at -= 1;
                    parser.skip_statement()?;
                }
                _ => {
                    parser.expect("=")?;
                    let number = parser.next()?;
                    values.push(if let Some(hex) = number.strip_prefix("0x") { i64::from_str_radix(hex, 16).map_err(|_| Invalid)? } else { number.parse().map_err(|_| Invalid)? });
                    parser.skip_options()?;
                    parser.expect(";")?;
                }
            }
        }
        self.enums.insert(full, values);
        Ok(())
    }

    fn service(&mut self, parser: &mut Parser, _: &str) -> Result<(), Invalid> {
        parser.next()?;
        parser.expect("{")?;
        loop {
            let token = parser.next()?;
            match token.as_str() {
                "}" => return Ok(()),
                ";" => {}
                "rpc" => {
                    let name = parser.next()?;
                    parser.expect("(")?;
                    let mut request = parser.next()?;
                    if request == "stream" {
                        request = parser.next()?;
                    }
                    parser.expect(")")?;
                    parser.expect("returns")?;
                    parser.expect("(")?;
                    let mut response = parser.next()?;
                    if response == "stream" {
                        response = parser.next()?;
                    }
                    parser.expect(")")?;
                    if parser.peek() == Some("{") {
                        parser.skip_statement_block()?;
                    } else {
                        parser.expect(";")?;
                    }
                    self.methods.insert(name, Method { request, response });
                }
                _ => {
                    parser.at -= 1;
                    parser.skip_statement()?;
                }
            }
        }
    }

    /// A type name as written inside `scope`, found by the same walk outward protobufjs does.
    fn resolve(&self, scope: &str, name: &str) -> Option<String> {
        if let Some(absolute) = name.strip_prefix('.') {
            return (self.messages.contains_key(absolute) || self.enums.contains_key(absolute)).then(|| absolute.to_owned());
        }
        let mut scope = scope.to_owned();
        loop {
            let candidate = if scope.is_empty() { name.to_owned() } else { format!("{scope}.{name}") };
            if self.messages.contains_key(&candidate) || self.enums.contains_key(&candidate) {
                return Some(candidate);
            }
            if scope.is_empty() {
                return None;
            }
            scope = scope.rsplit_once('.').map_or(String::new(), |(parent, _)| parent.to_owned());
        }
    }

    /// Where a request type named in `service` (written relative to the package) lives.
    pub fn method(&self, package_scope: &str, name: &str) -> Option<(String, String)> {
        let method = self.methods.get(name)?;
        Some((self.resolve(package_scope, &method.request)?, self.resolve(package_scope, &method.response)?))
    }
}

impl Parser {
    fn skip_statement_rest(&mut self) -> Result<(), Invalid> {
        while self.next()? != ";" {}
        Ok(())
    }
    fn skip_statement_block(&mut self) -> Result<(), Invalid> {
        let mut depth = 0;
        loop {
            match self.next()?.as_str() {
                "{" => depth += 1,
                "}" => {
                    depth -= 1;
                    if depth == 0 {
                        return Ok(());
                    }
                }
                _ => {}
            }
        }
    }
}

// --- check, encode, decode ---------------------------------------------------

fn is_integer(value: &Value) -> bool {
    match value {
        Value::Number(number) => number.is_i64() || number.is_u64() || number.as_f64().is_some_and(|f| f.fract() == 0.0 && f.is_finite()),
        _ => false,
    }
}
fn as_f64(value: &Value) -> Option<f64> {
    value.as_f64()
}

/// protobufjs `verify`: a request that does not fit the schema is refused before it is sent.
pub fn verify(schema: &Schema, message: &str, value: &Value) -> bool {
    let Some(definition) = schema.messages.get(message) else { return false };
    let Some(object) = value.as_object() else { return false };
    if definition.oneofs.iter().any(|group| group.iter().filter(|name| object.get(*name).is_some_and(|item| !item.is_null())).count() > 1) {
        return false;
    }
    for field in &definition.fields {
        let Some(item) = object.get(&field.name).filter(|item| !item.is_null()) else { continue };
        let ok = if field.repeated && field.kind != Kind::Map {
            item.as_array().is_some_and(|list| list.iter().all(|entry| verify_one(schema, message, field, entry)))
        } else if field.kind == Kind::Map {
            item.is_object()
        } else {
            verify_one(schema, message, field, item)
        };
        if !ok {
            return false;
        }
    }
    true
}

fn verify_one(schema: &Schema, owner: &str, field: &Field, item: &Value) -> bool {
    match &field.kind {
        Kind::Double | Kind::Float => item.is_number(),
        Kind::Int32 | Kind::Uint32 | Kind::Sint32 | Kind::Fixed32 | Kind::Sfixed32 | Kind::Int64 | Kind::Uint64 | Kind::Sint64 | Kind::Fixed64 | Kind::Sfixed64 => is_integer(item),
        Kind::Bool => item.is_boolean(),
        Kind::String => item.is_string(),
        Kind::Bytes => item.is_string() || item.as_array().is_some_and(|bytes| bytes.iter().all(|b| b.as_u64().is_some_and(|b| b < 256))),
        Kind::Named(name) => match schema.resolve(owner, name) {
            Some(full) if schema.enums.contains_key(&full) => item.as_i64().is_some_and(|number| schema.enums[&full].contains(&number)),
            Some(full) => verify(schema, &full, item),
            None => false,
        },
        Kind::Map => false,
    }
}

fn varint(out: &mut Vec<u8>, mut value: u64) {
    while value >= 0x80 {
        out.push((value & 0x7f) as u8 | 0x80);
        value >>= 7;
    }
    out.push(value as u8);
}

fn zigzag32(value: i64) -> u64 {
    u64::from(((value as i32) << 1 ^ (value as i32) >> 31) as u32)
}
fn zigzag64(value: i64) -> u64 {
    ((value << 1) ^ (value >> 63)) as u64
}

fn integer(value: &Value) -> i64 {
    value.as_i64().or_else(|| value.as_u64().map(|v| v as i64)).unwrap_or_else(|| value.as_f64().unwrap_or(0.0) as i64)
}

fn scalar_wire(kind: &Kind, is_enum: bool) -> u8 {
    match kind {
        Kind::Double | Kind::Fixed64 | Kind::Sfixed64 => 1,
        Kind::Float | Kind::Fixed32 | Kind::Sfixed32 => 5,
        Kind::String | Kind::Bytes | Kind::Map => 2,
        Kind::Named(_) if !is_enum => 2,
        _ => 0,
    }
}

fn write_scalar(out: &mut Vec<u8>, kind: &Kind, item: &Value) {
    match kind {
        Kind::Double => out.extend_from_slice(&as_f64(item).unwrap_or(0.0).to_le_bytes()),
        Kind::Float => out.extend_from_slice(&(as_f64(item).unwrap_or(0.0) as f32).to_le_bytes()),
        Kind::Int32 | Kind::Named(_) => varint(out, integer(item) as i32 as i64 as u64),
        Kind::Uint32 => varint(out, integer(item) as u32 as u64),
        Kind::Int64 | Kind::Uint64 => varint(out, integer(item) as u64),
        Kind::Sint32 => varint(out, zigzag32(integer(item))),
        Kind::Sint64 => varint(out, zigzag64(integer(item))),
        Kind::Fixed32 | Kind::Sfixed32 => out.extend_from_slice(&(integer(item) as u32).to_le_bytes()),
        Kind::Fixed64 | Kind::Sfixed64 => out.extend_from_slice(&(integer(item) as u64).to_le_bytes()),
        Kind::Bool => out.push(u8::from(item.as_bool().unwrap_or(false))),
        _ => {}
    }
}

/// protobufjs `encode`: fields in id order, a present field written even when it holds the default.
pub fn encode(schema: &Schema, message: &str, value: &Value) -> Vec<u8> {
    let mut out = Vec::new();
    let (Some(definition), Some(object)) = (schema.messages.get(message), value.as_object()) else { return out };
    let mut fields: Vec<&Field> = definition.fields.iter().collect();
    fields.sort_by_key(|field| field.id);
    for field in fields {
        let Some(item) = object.get(&field.name).filter(|item| !item.is_null()) else { continue };
        let resolved = match &field.kind {
            Kind::Named(name) => schema.resolve(message, name),
            _ => None,
        };
        let is_enum = resolved.as_ref().is_some_and(|full| schema.enums.contains_key(full));
        let wire = scalar_wire(&field.kind, is_enum);
        let key = |out: &mut Vec<u8>, wire: u8| varint(out, u64::from(field.id) << 3 | u64::from(wire));
        let one = |out: &mut Vec<u8>, entry: &Value| match &field.kind {
            Kind::String => {
                let text = entry.as_str().unwrap_or("");
                varint(out, text.len() as u64);
                out.extend_from_slice(text.as_bytes());
            }
            Kind::Bytes => {
                let bytes = bytes_of(entry);
                varint(out, bytes.len() as u64);
                out.extend_from_slice(&bytes);
            }
            Kind::Named(_) if !is_enum => {
                let inner = encode(schema, resolved.as_deref().unwrap_or(""), entry);
                varint(out, inner.len() as u64);
                out.extend_from_slice(&inner);
            }
            kind => write_scalar(out, kind, entry),
        };
        if field.kind == Kind::Map {
            continue;
        }
        if field.repeated {
            let list = item.as_array().cloned().unwrap_or_default();
            if list.is_empty() {
                continue;
            }
            // proto3 packs repeated numbers; strings and messages stay one entry each.
            if wire != 2 && schema.proto3 {
                let mut packed = Vec::new();
                for entry in &list {
                    one(&mut packed, entry);
                }
                key(&mut out, 2);
                varint(&mut out, packed.len() as u64);
                out.extend_from_slice(&packed);
            } else {
                for entry in &list {
                    key(&mut out, wire);
                    one(&mut out, entry);
                }
            }
        } else {
            key(&mut out, wire);
            one(&mut out, item);
        }
    }
    out
}

fn bytes_of(value: &Value) -> Vec<u8> {
    match value {
        Value::String(text) => {
            use base64::Engine as _;
            base64::engine::general_purpose::STANDARD.decode(text).unwrap_or_default()
        }
        Value::Array(list) => list.iter().map(|b| b.as_u64().unwrap_or(0) as u8).collect(),
        _ => Vec::new(),
    }
}

struct Reader<'a> {
    bytes: &'a [u8],
    at: usize,
}
impl Reader<'_> {
    fn varint(&mut self) -> Result<u64, Invalid> {
        let mut value = 0u64;
        for shift in (0..64).step_by(7) {
            let byte = *self.bytes.get(self.at).ok_or(Invalid)?;
            self.at += 1;
            value |= u64::from(byte & 0x7f) << shift;
            if byte & 0x80 == 0 {
                return Ok(value);
            }
        }
        Err(Invalid)
    }
    fn take(&mut self, count: usize) -> Result<&[u8], Invalid> {
        let end = self.at.checked_add(count).filter(|end| *end <= self.bytes.len()).ok_or(Invalid)?;
        let slice = &self.bytes[self.at..end];
        self.at = end;
        Ok(slice)
    }
    fn skip(&mut self, wire: u8) -> Result<(), Invalid> {
        match wire {
            0 => {
                self.varint()?;
            }
            1 => {
                self.take(8)?;
            }
            2 => {
                let size = self.varint()? as usize;
                self.take(size)?;
            }
            5 => {
                self.take(4)?;
            }
            3 => loop {
                let key = self.varint()?;
                if key & 7 == 4 {
                    break;
                }
                self.skip((key & 7) as u8)?;
            },
            _ => return Err(Invalid),
        }
        Ok(())
    }
}

fn number(value: f64) -> Value {
    if value.fract() == 0.0 && value.abs() < 9e15 { Value::Number(Number::from(value as i64)) } else { Number::from_f64(value).map_or(Value::Null, Value::Number) }
}

fn read_scalar(reader: &mut Reader<'_>, kind: &Kind) -> Result<Value, Invalid> {
    Ok(match kind {
        Kind::Double => number(f64::from_le_bytes(reader.take(8)?.try_into().unwrap())),
        Kind::Float => Number::from_f64(f64::from(f32::from_le_bytes(reader.take(4)?.try_into().unwrap()))).map_or(Value::Null, Value::Number),
        Kind::Int32 | Kind::Named(_) => Value::from(reader.varint()? as i32),
        Kind::Uint32 => Value::from(reader.varint()? as u32),
        Kind::Int64 => Value::from(reader.varint()? as i64),
        Kind::Uint64 => Value::from(reader.varint()?),
        Kind::Sint32 => {
            let raw = reader.varint()? as u32;
            Value::from((raw >> 1) as i32 ^ -((raw & 1) as i32))
        }
        Kind::Sint64 => {
            let raw = reader.varint()?;
            Value::from((raw >> 1) as i64 ^ -((raw & 1) as i64))
        }
        Kind::Fixed32 => Value::from(u32::from_le_bytes(reader.take(4)?.try_into().unwrap())),
        Kind::Sfixed32 => Value::from(i32::from_le_bytes(reader.take(4)?.try_into().unwrap())),
        Kind::Fixed64 => Value::from(u64::from_le_bytes(reader.take(8)?.try_into().unwrap())),
        Kind::Sfixed64 => Value::from(i64::from_le_bytes(reader.take(8)?.try_into().unwrap())),
        Kind::Bool => Value::Bool(reader.varint()? != 0),
        _ => return Err(Invalid),
    })
}

/// protobufjs `decode` then `toObject`: only fields that were on the wire; bytes are base64 text.
pub fn decode(schema: &Schema, message: &str, bytes: &[u8]) -> Result<Map<String, Value>, Invalid> {
    let definition = schema.messages.get(message).ok_or(Invalid)?;
    let mut reader = Reader { bytes, at: 0 };
    let mut object = Map::new();
    while reader.at < bytes.len() {
        let key = reader.varint()?;
        let (id, wire) = ((key >> 3) as u32, (key & 7) as u8);
        let Some(field) = definition.fields.iter().find(|field| field.id == id) else {
            reader.skip(wire)?;
            continue;
        };
        let resolved = match &field.kind {
            Kind::Named(name) => schema.resolve(message, name),
            _ => None,
        };
        let is_enum = resolved.as_ref().is_some_and(|full| schema.enums.contains_key(full));
        let one = |reader: &mut Reader<'_>| -> Result<Value, Invalid> {
            match &field.kind {
                Kind::String => Ok(Value::String(String::from_utf8_lossy(&{
                    let size = reader.varint()? as usize;
                    reader.take(size)?.to_vec()
                }).into_owned())),
                Kind::Bytes => {
                    use base64::Engine as _;
                    let size = reader.varint()? as usize;
                    Ok(Value::String(base64::engine::general_purpose::STANDARD.encode(reader.take(size)?)))
                }
                Kind::Named(_) if !is_enum => {
                    let size = reader.varint()? as usize;
                    let inner = reader.take(size)?.to_vec();
                    Ok(Value::Object(decode(schema, resolved.as_deref().ok_or(Invalid)?, &inner)?))
                }
                kind => read_scalar(reader, kind),
            }
        };
        if field.kind == Kind::Map {
            reader.skip(wire)?;
            continue;
        }
        let expected = scalar_wire(&field.kind, is_enum);
        if field.repeated {
            let list = object.entry(field.name.clone()).or_insert_with(|| Value::Array(Vec::new()));
            if wire == 2 && expected != 2 {
                let size = reader.varint()? as usize;
                let inner = reader.take(size)?.to_vec();
                let mut packed = Reader { bytes: &inner, at: 0 };
                while packed.at < inner.len() {
                    list.as_array_mut().unwrap().push(read_scalar(&mut packed, &field.kind)?);
                }
            } else {
                let value = one(&mut reader)?;
                list.as_array_mut().unwrap().push(value);
            }
        } else if wire == expected {
            let value = one(&mut reader)?;
            object.insert(field.name.clone(), value);
        } else {
            reader.skip(wire)?;
        }
    }
    Ok(object)
}
