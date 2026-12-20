#[derive(Clone, Copy, PartialEq)]
enum Token {
    None,
    String,
    Number,
    Literal,
}
#[derive(Clone, Copy, PartialEq)]
enum Number {
    Sign,
    Zero,
    Integer,
    Dot,
    Fraction,
    Exp,
    ExpSign,
    ExpDigits,
}
#[derive(Clone, Copy)]
struct Frame {
    object: bool,
    state: u8,
}
/// JSON syntax only: numeric bytes never pass through a floating-point parser.
pub(super) struct JsonPrefix {
    token: Token,
    string_key: bool,
    escape: bool,
    unicode: u8,
    number: Number,
    literal: &'static [u8],
    literal_at: usize,
    complete: bool,
    frames: Vec<Frame>,
}
impl JsonPrefix {
    pub fn new() -> Self {
        Self {
            token: Token::None,
            string_key: false,
            escape: false,
            unicode: 0,
            number: Number::Integer,
            literal: b"",
            literal_at: 0,
            complete: false,
            frames: vec![],
        }
    }
    fn done(&mut self) {
        if let Some(frame) = self.frames.last_mut() {
            frame.state = 4
        } else {
            self.complete = true
        }
    }
    pub fn push(&mut self, code: u16) -> bool {
        if self.token == Token::String {
            if self.unicode > 0 {
                if !char::from_u32(code as u32).is_some_and(|c| c.is_ascii_hexdigit()) {
                    return false;
                }
                self.unicode -= 1;
                return true;
            }
            if self.escape {
                self.escape = false;
                if code == 117 {
                    self.unicode = 4
                } else if !b"\"\\/bfnrt".contains(&(code as u8)) || code > 127 {
                    return false;
                }
                return true;
            }
            if code < 32 {
                return false;
            }
            if code == 92 {
                self.escape = true
            } else if code == 34 {
                self.token = Token::None;
                if self.string_key {
                    if let Some(frame) = self.frames.last_mut() {
                        frame.state = 2
                    }
                } else {
                    self.done()
                }
            }
            return true;
        }
        if self.token == Token::Literal {
            if self.literal.get(self.literal_at).copied() != Some(code as u8) || code > 127 {
                return false;
            }
            self.literal_at += 1;
            if self.literal_at == self.literal.len() {
                self.token = Token::None;
                self.done()
            }
            return true;
        }
        if self.token == Token::Number {
            let digit = (48..=57).contains(&code);
            if self.number == Number::Sign {
                if !digit {
                    return false;
                }
                self.number = if code == 48 {
                    Number::Zero
                } else {
                    Number::Integer
                };
                return true;
            }
            if self.number == Number::Zero && digit {
                return false;
            }
            if [Number::Integer, Number::Fraction, Number::ExpDigits].contains(&self.number)
                && digit
            {
                return true;
            }
            if [Number::Zero, Number::Integer].contains(&self.number) && code == 46 {
                self.number = Number::Dot;
                return true;
            }
            if [Number::Zero, Number::Integer, Number::Fraction].contains(&self.number)
                && (code == 101 || code == 69)
            {
                self.number = Number::Exp;
                return true;
            }
            if self.number == Number::Exp && (code == 43 || code == 45) {
                self.number = Number::ExpSign;
                return true;
            }
            if [Number::Dot, Number::Exp, Number::ExpSign].contains(&self.number) {
                if !digit {
                    return false;
                }
                self.number = if self.number == Number::Dot {
                    Number::Fraction
                } else {
                    Number::ExpDigits
                };
                return true;
            }
            self.token = Token::None;
            self.done();
            return self.push(code);
        }
        if [32, 9, 13, 10].contains(&code) {
            return true;
        }
        let frame = self.frames.last().copied();
        if let Some(frame) = frame.filter(|f| f.object && (f.state == 0 || f.state == 1)) {
            if code == 125 && frame.state == 0 {
                self.frames.pop();
                self.done();
                return true;
            }
            if code != 34 {
                return false;
            }
            self.string_key = true;
            self.token = Token::String;
            return true;
        }
        if frame.is_some_and(|f| f.object && f.state == 2) {
            if code != 58 {
                return false;
            }
            self.frames.last_mut().unwrap().state = 3;
            return true;
        }
        if let Some(frame) = frame.filter(|f| f.state == 4) {
            if code == 44 {
                self.frames.last_mut().unwrap().state = 1;
                return true;
            }
            if code != if frame.object { 125 } else { 93 } {
                return false;
            }
            self.frames.pop();
            self.done();
            return true;
        }
        if frame.is_some_and(|f| !f.object && f.state == 0) && code == 93 {
            self.frames.pop();
            self.done();
            return true;
        }
        if frame.is_none() && self.complete {
            return false;
        }
        if code == 123 || code == 91 {
            self.frames.push(Frame {
                object: code == 123,
                state: 0,
            });
            return true;
        }
        if code == 34 {
            self.string_key = false;
            self.token = Token::String;
            return true;
        }
        if code == 45 || (48..=57).contains(&code) {
            self.token = Token::Number;
            self.number = if code == 45 {
                Number::Sign
            } else if code == 48 {
                Number::Zero
            } else {
                Number::Integer
            };
            return true;
        }
        if code == 116 || code == 102 || code == 110 {
            self.token = Token::Literal;
            self.literal = if code == 116 {
                b"true"
            } else if code == 102 {
                b"false"
            } else {
                b"null"
            };
            self.literal_at = 1;
            return true;
        }
        false
    }
    pub fn complete(&self) -> bool {
        self.complete
    }
    pub fn boundary(&self) -> bool {
        self.token == Token::None
    }
}
