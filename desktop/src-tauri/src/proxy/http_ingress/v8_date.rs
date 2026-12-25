//! `Date.parse` as V8 (Node 24) reads a string: the ES5 date-time format
//! first, then V8's legacy parser for whatever is left
//! (v8/src/date/dateparser-inl.h). A date-time without an offset is local
//! time in the zone the caller names; a date alone in the ES5 format is UTC.

const MS_PER_DAY: i64 = 86_400_000;
/// ECMAScript's TimeClip bound.
const MAX_TIME: i64 = 8_640_000_000_000_000;
/// V8 keeps at most this many digits of a number.
const MAX_SIGNIFICANT_DIGITS: usize = 9;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Keyword {
    Invalid,
    Month(i64),
    Zone(i64),
    TimeSeparator,
    AmPm(i64),
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Token {
    Number { value: i64, length: usize },
    Symbol(char),
    Word { keyword: Keyword, length: usize },
    WhiteSpace,
    Unknown,
    End,
    Invalid,
}

impl Token {
    fn is_number(self) -> bool {
        matches!(self, Token::Number { .. })
    }
    fn number(self) -> i64 {
        match self {
            Token::Number { value, .. } => value,
            _ => 0,
        }
    }
    fn is_fixed_number(self, digits: usize) -> bool {
        matches!(self, Token::Number { length, .. } if length == digits)
    }
    fn sign(self) -> Option<i64> {
        match self {
            Token::Symbol('+') => Some(1),
            Token::Symbol('-') => Some(-1),
            _ => None,
        }
    }
    fn is_z(self) -> bool {
        matches!(
            self,
            Token::Word {
                keyword: Keyword::Zone(0),
                length: 1
            }
        )
    }
}

/// The three-letter prefixes V8 knows; a longer word matches only a month.
fn keyword(prefix: &[char], length: usize) -> Keyword {
    const TABLE: [(&str, Keyword); 25] = [
        ("jan", Keyword::Month(1)),
        ("feb", Keyword::Month(2)),
        ("mar", Keyword::Month(3)),
        ("apr", Keyword::Month(4)),
        ("may", Keyword::Month(5)),
        ("jun", Keyword::Month(6)),
        ("jul", Keyword::Month(7)),
        ("aug", Keyword::Month(8)),
        ("sep", Keyword::Month(9)),
        ("oct", Keyword::Month(10)),
        ("nov", Keyword::Month(11)),
        ("dec", Keyword::Month(12)),
        ("am", Keyword::AmPm(0)),
        ("pm", Keyword::AmPm(12)),
        ("ut", Keyword::Zone(0)),
        ("utc", Keyword::Zone(0)),
        ("z", Keyword::Zone(0)),
        ("gmt", Keyword::Zone(0)),
        ("cdt", Keyword::Zone(-5)),
        ("cst", Keyword::Zone(-6)),
        ("edt", Keyword::Zone(-4)),
        ("est", Keyword::Zone(-5)),
        ("mdt", Keyword::Zone(-6)),
        ("mst", Keyword::Zone(-7)),
        ("pdt", Keyword::Zone(-7)),
    ];
    const EXTRA: [(&str, Keyword); 2] = [("pst", Keyword::Zone(-8)), ("t", Keyword::TimeSeparator)];
    for (name, found) in TABLE.iter().chain(EXTRA.iter()) {
        let mut padded = ['\0'; 3];
        for (slot, letter) in padded.iter_mut().zip(name.chars()) {
            *slot = letter;
        }
        if padded == prefix && (length <= 3 || matches!(found, Keyword::Month(_))) {
            return *found;
        }
    }
    Keyword::Invalid
}

struct Scanner {
    chars: Vec<char>,
    at: usize,
    next: Token,
}

impl Scanner {
    fn new(text: &str) -> Self {
        let mut scanner = Self {
            chars: text.chars().collect(),
            at: 0,
            next: Token::End,
        };
        scanner.next = scanner.scan();
        scanner
    }
    fn peek(&self) -> Token {
        self.next
    }
    fn next(&mut self) -> Token {
        let token = self.next;
        self.next = self.scan();
        token
    }
    fn skip_symbol(&mut self, symbol: char) -> bool {
        if self.next == Token::Symbol(symbol) {
            self.next();
            return true;
        }
        false
    }
    fn current(&self) -> Option<char> {
        self.chars.get(self.at).copied()
    }
    fn scan(&mut self) -> Token {
        let Some(c) = self.current() else {
            return Token::End;
        };
        if c.is_ascii_digit() {
            let (mut value, mut length) = (0, 0);
            while let Some(digit) = self
                .current()
                .and_then(|c| c.to_digit(10).filter(|_| c.is_ascii_digit()))
            {
                if length < MAX_SIGNIFICANT_DIGITS {
                    value = value * 10 + i64::from(digit);
                }
                length += 1;
                self.at += 1;
            }
            return Token::Number { value, length };
        }
        if matches!(c, ':' | '-' | '+' | '.' | ')') {
            self.at += 1;
            return Token::Symbol(c);
        }
        let word_char = |c: char| c >= 'A' && !is_white_space(c);
        if word_char(c) {
            let mut prefix = ['\0'; 3];
            let mut length = 0;
            while let Some(c) = self.current().filter(|c| word_char(*c)) {
                if length < 3 {
                    // V8's AsciiAlphaToLower: `c | 0x20`, on any code unit.
                    prefix[length] = char::from_u32(u32::from(c) | 0x20).unwrap_or(c);
                }
                length += 1;
                self.at += 1;
            }
            return Token::Word {
                keyword: keyword(&prefix, length),
                length,
            };
        }
        if is_white_space(c) {
            while self.current().is_some_and(is_white_space) {
                self.at += 1;
            }
            return Token::WhiteSpace;
        }
        if c == '(' {
            let mut balance = 0;
            loop {
                match self.current() {
                    Some(')') => balance -= 1,
                    Some('(') => balance += 1,
                    _ => {}
                }
                self.at += 1;
                if balance <= 0 || self.current().is_none() {
                    break;
                }
            }
            return Token::Unknown;
        }
        self.at += 1;
        Token::Unknown
    }
}

/// ECMAScript WhiteSpace and LineTerminator.
fn is_white_space(c: char) -> bool {
    matches!(
        c,
        '\u{9}'
            | '\u{b}'
            | '\u{c}'
            | ' '
            | '\u{a0}'
            | '\u{feff}'
            | '\n'
            | '\r'
            | '\u{2028}'
            | '\u{2029}'
    ) || (c != '\u{200b}' && c.is_whitespace() && c > '\u{ff}')
}

const NONE: i64 = i64::MIN;

#[derive(Default)]
struct Day {
    parts: Vec<i64>,
    named_month: Option<i64>,
    iso: bool,
}

impl Day {
    fn add(&mut self, n: i64) -> bool {
        if self.parts.len() < 3 {
            self.parts.push(n);
            return true;
        }
        false
    }
    fn write(&self) -> Option<(i64, i64, i64)> {
        if self.parts.is_empty() {
            return None;
        }
        let mut parts = self.parts.clone();
        parts.resize(3, 1);
        let is_day = |n: i64| (1..=31).contains(&n);
        let (mut year, month, day) = match self.named_month {
            None if self.iso || !is_day(parts[0]) => (parts[0], parts[1], parts[2]),
            None => (parts[2], parts[0], parts[1]),
            Some(month) if !is_day(parts[0]) => (parts[0], month, parts[1]),
            Some(month) => (parts[1], month, parts[0]),
        };
        if !self.iso {
            year += match year {
                0..=49 => 2000,
                50..=99 => 1900,
                _ => 0,
            };
        }
        ((1..=12).contains(&month) && is_day(day)).then_some((year, month, day))
    }
}

#[derive(Default)]
struct Time {
    parts: Vec<i64>,
    hour_offset: Option<i64>,
}

impl Time {
    fn is_empty(&self) -> bool {
        self.parts.is_empty()
    }
    fn add(&mut self, n: i64) -> bool {
        if self.parts.len() < 4 {
            self.parts.push(n);
            return true;
        }
        false
    }
    fn add_final(&mut self, n: i64) -> bool {
        if !self.add(n) {
            return false;
        }
        self.parts.resize(4, 0);
        true
    }
    fn is_expecting(&self, n: i64) -> bool {
        match self.parts.len() {
            1 | 2 => (0..=59).contains(&n),
            3 => (0..=999).contains(&n),
            _ => false,
        }
    }
    fn write(&self) -> Option<i64> {
        let mut parts = self.parts.clone();
        parts.resize(4, 0);
        let (mut hour, minute, second, milli) = (parts[0], parts[1], parts[2], parts[3]);
        if let Some(offset) = self.hour_offset {
            if !(0..=12).contains(&hour) {
                return None;
            }
            hour = hour % 12 + offset;
        }
        let valid = (0..=23).contains(&hour)
            && (0..=59).contains(&minute)
            && (0..=59).contains(&second)
            && (0..=999).contains(&milli);
        if !valid && (hour != 24 || minute != 0 || second != 0 || milli != 0) {
            return None;
        }
        Some(((hour * 60 + minute) * 60 + second) * 1000 + milli)
    }
}

struct Zone {
    sign: i64,
    hour: i64,
    minute: i64,
}

impl Default for Zone {
    fn default() -> Self {
        Self {
            sign: NONE,
            hour: NONE,
            minute: NONE,
        }
    }
}

impl Zone {
    fn set(&mut self, hours: i64) {
        self.sign = if hours < 0 { -1 } else { 1 };
        self.hour = hours.abs();
        self.minute = 0;
    }
    fn is_expecting(&self, n: i64) -> bool {
        self.hour != NONE && self.minute == NONE && (0..=59).contains(&n)
    }
    fn is_utc(&self) -> bool {
        self.hour == 0 && self.minute == 0
    }
    fn is_empty(&self) -> bool {
        self.hour == NONE
    }
    /// Seconds east of UTC, or `None` for local time.
    fn write(&self) -> Option<Option<i64>> {
        if self.sign == NONE {
            return Some(None);
        }
        let hour = if self.hour == NONE { 0 } else { self.hour };
        let minute = if self.minute == NONE { 0 } else { self.minute };
        let total = hour * 3600 + minute * 60;
        (total <= i64::from(i32::MAX)).then_some(Some(self.sign * total))
    }
}

/// `ReadMilliseconds`: the first three significant digits.
fn milliseconds(token: Token) -> i64 {
    let Token::Number { value, length } = token else {
        return 0;
    };
    match length {
        1 => value * 100,
        2 => value * 10,
        3 => value,
        _ => {
            let kept = length.min(MAX_SIGNIFICANT_DIGITS);
            value / 10_i64.pow(u32::try_from(kept - 3).unwrap_or(0))
        }
    }
}

/// `ParseES5DateTime`: the first token left for the legacy parser
/// (`Token::End` when the whole string was ES5, `Token::Invalid` when invalid).
fn es5(scanner: &mut Scanner, day: &mut Day, time: &mut Time, zone: &mut Zone) -> Token {
    if let Some(sign) = scanner.peek().sign() {
        let sign_token = scanner.next();
        if !scanner.peek().is_fixed_number(6) {
            return sign_token;
        }
        let year = scanner.next().number();
        if sign < 0 && year == 0 {
            return sign_token;
        }
        day.add(sign * year);
    } else if scanner.peek().is_fixed_number(4) {
        day.add(scanner.next().number());
    } else {
        return scanner.next();
    }
    if scanner.skip_symbol('-') {
        if !scanner.peek().is_fixed_number(2) || !(1..=12).contains(&scanner.peek().number()) {
            return scanner.next();
        }
        day.add(scanner.next().number());
        if scanner.skip_symbol('-') {
            if !scanner.peek().is_fixed_number(2) || !(1..=31).contains(&scanner.peek().number()) {
                return scanner.next();
            }
            day.add(scanner.next().number());
        }
    }
    if !matches!(
        scanner.peek(),
        Token::Word {
            keyword: Keyword::TimeSeparator,
            ..
        }
    ) {
        if scanner.peek() != Token::End {
            return scanner.next();
        }
    } else {
        scanner.next();
        let hour = scanner.peek();
        if !hour.is_fixed_number(2) || !(0..=24).contains(&hour.number()) {
            return Token::Invalid;
        }
        let hour_is_24 = hour.number() == 24;
        time.add(scanner.next().number());
        if !scanner.skip_symbol(':') {
            return Token::Invalid;
        }
        let minute = scanner.peek();
        if !minute.is_fixed_number(2)
            || !(0..=59).contains(&minute.number())
            || (hour_is_24 && minute.number() > 0)
        {
            return Token::Invalid;
        }
        time.add(scanner.next().number());
        if scanner.skip_symbol(':') {
            let second = scanner.peek();
            if !second.is_fixed_number(2)
                || !(0..=59).contains(&second.number())
                || (hour_is_24 && second.number() > 0)
            {
                return Token::Invalid;
            }
            time.add(scanner.next().number());
            if scanner.skip_symbol('.') {
                let fraction = scanner.peek();
                if !fraction.is_number() || (hour_is_24 && fraction.number() > 0) {
                    return Token::Invalid;
                }
                time.add(milliseconds(scanner.next()));
            }
        }
        if scanner.peek().is_z() {
            scanner.next();
            zone.set(0);
        } else if let Some(sign) = scanner.peek().sign() {
            scanner.next();
            zone.sign = sign;
            if scanner.peek().is_fixed_number(4) {
                let both = scanner.next().number();
                let (hour, minute) = (both / 100, both % 100);
                if !(0..=23).contains(&hour) || !(0..=59).contains(&minute) {
                    return Token::Invalid;
                }
                zone.hour = hour;
                zone.minute = minute;
            } else {
                let hour = scanner.peek();
                if !hour.is_fixed_number(2) || !(0..=23).contains(&hour.number()) {
                    return Token::Invalid;
                }
                zone.hour = scanner.next().number();
                if !scanner.skip_symbol(':') {
                    return Token::Invalid;
                }
                let minute = scanner.peek();
                if !minute.is_fixed_number(2) || !(0..=59).contains(&minute.number()) {
                    return Token::Invalid;
                }
                zone.minute = scanner.next().number();
            }
        }
        if scanner.peek() != Token::End {
            return Token::Invalid;
        }
    }
    // "When the time zone offset is absent, date-only forms are interpreted
    // as a UTC time and date-time forms are interpreted as a local time."
    if zone.is_empty() && time.is_empty() {
        zone.set(0);
    }
    day.iso = true;
    Token::End
}

/// `Date.parse(text)` with `local` turning a wall-clock time (counted as if
/// it were UTC) into an instant in the local zone.
pub fn parse(text: &str, local: impl Fn(i64) -> Option<i64>) -> Option<i64> {
    let mut scanner = Scanner::new(text);
    let (mut day, mut time, mut zone) = (Day::default(), Time::default(), Zone::default());
    let mut token = es5(&mut scanner, &mut day, &mut time, &mut zone);
    if token == Token::Invalid {
        return None;
    }
    let mut has_read_number = !day.parts.is_empty();
    while token != Token::End {
        match token {
            Token::Number { value: n, .. } => {
                has_read_number = true;
                if scanner.skip_symbol(':') {
                    if scanner.skip_symbol(':') {
                        if !time.is_empty() {
                            return None;
                        }
                        time.add(n);
                        time.add(0);
                    } else {
                        if !time.add(n) {
                            return None;
                        }
                        if scanner.peek() == Token::Symbol('.') {
                            scanner.next();
                        }
                    }
                } else if scanner.peek() == Token::Symbol('.') && time.is_expecting(n) {
                    scanner.next();
                    time.add(n);
                    if !scanner.peek().is_number() {
                        return None;
                    }
                    let milli = milliseconds(scanner.next());
                    if milli < 0 || !time.add_final(milli) {
                        return None;
                    }
                } else if scanner.peek() == Token::Symbol('.') {
                    // V8 consumed the '.' with SkipSymbol before testing.
                    scanner.next();
                    if zone.is_expecting(n) {
                        zone.minute = n;
                    } else if !day.add(n) {
                        return None;
                    } else {
                        scanner.skip_symbol('-');
                    }
                } else if zone.is_expecting(n) {
                    zone.minute = n;
                } else if time.is_expecting(n) {
                    time.add_final(n);
                    let peek = scanner.peek();
                    if !matches!(peek, Token::End | Token::WhiteSpace)
                        && !peek.is_z()
                        && peek.sign().is_none()
                    {
                        return None;
                    }
                } else {
                    if !day.add(n) {
                        return None;
                    }
                    scanner.skip_symbol('-');
                }
            }
            Token::Word { keyword, .. } => match keyword {
                Keyword::AmPm(offset) if !time.is_empty() => time.hour_offset = Some(offset),
                Keyword::Month(month) => {
                    day.named_month = Some(month);
                    scanner.skip_symbol('-');
                }
                Keyword::Zone(hours) if has_read_number => zone.set(hours),
                _ => {
                    // Garbage words are illegal once a number has been read,
                    // and must be separated from the first number.
                    if has_read_number || scanner.peek().is_number() {
                        return None;
                    }
                }
            },
            Token::Symbol(c) if token.sign().is_some() && (zone.is_utc() || !time.is_empty()) => {
                zone.sign = if c == '+' { 1 } else { -1 };
                let (mut n, mut length) = (0, 0);
                if let Token::Number {
                    value,
                    length: digits,
                } = scanner.peek()
                {
                    scanner.next();
                    n = value;
                    length = digits;
                }
                has_read_number = true;
                if scanner.peek() == Token::Symbol(':') {
                    zone.hour = n;
                    zone.minute = NONE;
                } else if length == 1 || length == 2 {
                    zone.hour = n;
                    zone.minute = 0;
                } else if length == 3 || length == 4 {
                    zone.hour = n / 100;
                    zone.minute = n % 100;
                } else {
                    return None;
                }
            }
            Token::Symbol(c) if (token.sign().is_some() || c == ')') && has_read_number => {
                return None
            }
            _ => {}
        }
        token = scanner.next();
    }
    let (year, month, date) = day.write()?;
    let time_ms = time.write()?;
    let offset = zone.write()?;
    let wall = days_from_civil(year, month)?
        .checked_add(date - 1)?
        .checked_mul(MS_PER_DAY)?
        .checked_add(time_ms)?;
    let instant = match offset {
        Some(seconds) => wall - seconds * 1000,
        None => local(wall)?,
    };
    (instant.abs() <= MAX_TIME).then_some(instant)
}

/// Days since 1970-01-01 of the first of `month` in `year` (proleptic Gregorian).
fn days_from_civil(year: i64, month: i64) -> Option<i64> {
    if year.abs() > 1_000_000 {
        return None;
    }
    let year = if month <= 2 { year - 1 } else { year };
    let era = year.div_euclid(400);
    let year_of_era = year - era * 400;
    let day_of_year = (153 * ((month + 9) % 12) + 2) / 5;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    Some(era * 146_097 + day_of_era - 719_468)
}
