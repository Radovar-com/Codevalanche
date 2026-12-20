//! Numbers said as words, in the reply's language, before the natural voice.
//!
//! Measured 27 Nov 2026 (40 sentences, Romanian and English, voice → Whisper):
//! the voice read 21 of 40 numbers correctly. It reads digits poorly as soon as
//! there is more than a small integer: "256" came back as "20-56",
//! "1.250.000" as "25.000", "1.250,50 lei" as "1,50-50 lei", "$1,099" as
//! "1 limon 9 și 9", "7,8%" as "70%", "1.1.76" as "Undro 1.76".
//!
//! Every language, not one (owner rule): the words come from the operating
//! system's own ICU (Windows `icu.dll`, macOS `libicucore`), which spells
//! numbers, names currencies and knows the plural forms and separators of every
//! language the voice speaks. Nothing here is written for one language. Where
//! ICU is not there, or does not know the language, the text is left as it was.
use std::sync::OnceLock;

type UChar = u16;
type Status = i32;

struct Icu {
    _library: libloading::Library,
    open: unsafe extern "C" fn(i32, *const UChar, i32, *const i8, *mut u8, *mut Status) -> *mut u8,
    close: unsafe extern "C" fn(*mut u8),
    format_decimal: unsafe extern "C" fn(*const u8, *const i8, i32, *mut UChar, i32, *mut u8, *mut Status) -> i32,
    get_symbol: unsafe extern "C" fn(*const u8, i32, *mut UChar, i32, *mut Status) -> i32,
    currency_plural_name: unsafe extern "C" fn(*const UChar, *const i8, *mut i8, *const i8, *mut i32, *mut Status) -> *const UChar,
    plural_open: unsafe extern "C" fn(*const i8, *mut Status) -> *mut u8,
    plural_close: unsafe extern "C" fn(*mut u8),
    plural_select_decimal: unsafe extern "C" fn(*const u8, f64, *mut UChar, i32, *mut Status) -> i32,
    date_open: unsafe extern "C" fn(i32, i32, *const i8, *const UChar, i32, *const UChar, i32, *mut Status) -> *mut u8,
    date_close: unsafe extern "C" fn(*mut u8),
    date_set_lenient: unsafe extern "C" fn(*mut u8, i8),
    date_parse: unsafe extern "C" fn(*const u8, *const UChar, i32, *mut i32, *mut Status) -> f64,
    date_format: unsafe extern "C" fn(*const u8, f64, *mut UChar, i32, *mut u8, *mut Status) -> i32,
    unit_open: unsafe extern "C" fn(*const UChar, i32, *const i8, *mut Status) -> *mut u8,
    unit_close: unsafe extern "C" fn(*mut u8),
    unit_open_result: unsafe extern "C" fn(*mut Status) -> *mut u8,
    unit_close_result: unsafe extern "C" fn(*mut u8),
    unit_format_decimal: unsafe extern "C" fn(*const u8, *const i8, i32, *mut u8, *mut Status),
    unit_result_to_string: unsafe extern "C" fn(*const u8, *mut UChar, i32, *mut Status) -> i32,
}

const SPELLOUT: i32 = 5;
const DECIMAL: i32 = 1;
const DECIMAL_SEPARATOR: i32 = 0;
const GROUPING_SEPARATOR: i32 = 1;

fn icu() -> Option<&'static Icu> {
    static ICU: OnceLock<Option<Icu>> = OnceLock::new();
    // SAFETY: The platform ICU libraries provide the ABI declared in Icu.
    // Icu retains the loaded library for the lifetime of those function pointers.
    ICU.get_or_init(|| unsafe {
        // Typed, because on Linux both entries are compiled out and an empty
        // array literal has no element type (E0282 on the fn6-native Linux job).
        let names: &[&str] = &[
            #[cfg(windows)]
            "icu.dll",
            #[cfg(target_os = "macos")]
            "/usr/lib/libicucore.dylib",
        ];
        let library = names
            .iter()
            .find_map(|name| libloading::Library::new(*name).ok())?;
        macro_rules! symbol {
            ($name:literal) => {
                *library.get($name).ok()?
            };
        }
        Some(Icu {
            open: symbol!(b"unum_open\0"),
            close: symbol!(b"unum_close\0"),
            format_decimal: symbol!(b"unum_formatDecimal\0"),
            get_symbol: symbol!(b"unum_getSymbol\0"),
            currency_plural_name: symbol!(b"ucurr_getPluralName\0"),
            plural_open: symbol!(b"uplrules_open\0"),
            plural_close: symbol!(b"uplrules_close\0"),
            plural_select_decimal: symbol!(b"uplrules_select\0"),
            date_open: symbol!(b"udat_open\0"),
            date_close: symbol!(b"udat_close\0"),
            date_set_lenient: symbol!(b"udat_setLenient\0"),
            date_parse: symbol!(b"udat_parse\0"),
            date_format: symbol!(b"udat_format\0"),
            unit_open: symbol!(b"unumf_openForSkeletonAndLocale\0"),
            unit_close: symbol!(b"unumf_close\0"),
            unit_open_result: symbol!(b"unumf_openResult\0"),
            unit_close_result: symbol!(b"unumf_closeResult\0"),
            unit_format_decimal: symbol!(b"unumf_formatDecimal\0"),
            unit_result_to_string: symbol!(b"unumf_resultToString\0"),
            _library: library,
        })
    })
    .as_ref()
}

fn utf16_string(buffer: &[UChar], length: i32) -> Option<String> {
    String::from_utf16(buffer.get(..usize::try_from(length).ok()?)?).ok()
}

/// One language's ICU formatters, opened once per sentence.
struct Speller<'a> {
    icu: &'a Icu,
    locale: Vec<i8>,
    spell: *mut u8,
    plural: *mut u8,
    decimal: char,
    grouping: char,
}

impl<'a> Speller<'a> {
    fn open(icu: &'a Icu, language: &str) -> Option<Self> {
        let locale: Vec<i8> = language.bytes().map(|b| b as i8).chain([0]).collect();
        unsafe {
            let mut status = 0;
            let spell = (icu.open)(SPELLOUT, std::ptr::null(), 0, locale.as_ptr(), std::ptr::null_mut(), &mut status);
            if status > 0 || spell.is_null() {
                return None;
            }
            let mut status = 0;
            let decimal_format = (icu.open)(DECIMAL, std::ptr::null(), 0, locale.as_ptr(), std::ptr::null_mut(), &mut status);
            let symbol = |which| {
                let mut buffer = [0u16; 8];
                let mut status = 0;
                let length = (icu.get_symbol)(decimal_format, which, buffer.as_mut_ptr(), 8, &mut status);
                (status <= 0).then(|| utf16_string(&buffer, length)).flatten().and_then(|s| s.chars().next())
            };
            let (decimal, grouping) = if status > 0 || decimal_format.is_null() {
                (None, None)
            } else {
                let found = (symbol(DECIMAL_SEPARATOR), symbol(GROUPING_SEPARATOR));
                (icu.close)(decimal_format);
                found
            };
            let mut status = 0;
            let plural = (icu.plural_open)(locale.as_ptr(), &mut status);
            let plural = if status > 0 { std::ptr::null_mut() } else { plural };
            let speller = Speller {
                icu, locale, spell, plural,
                decimal: decimal.unwrap_or('.'),
                // A narrow or ordinary no-break space groups digits in many languages.
                grouping: grouping.map(|g| if g == '\u{202F}' || g == '\u{A0}' { ' ' } else { g }).unwrap_or(','),
            };
            Some(speller)
        }
    }

    /// `number` is plain ASCII: digits with at most one `.` before the fraction.
    fn spell(&self, number: &str) -> Option<String> {
        let mut buffer = [0u16; 512];
        let mut status = 0;
        let length = unsafe {
            (self.icu.format_decimal)(self.spell, number.as_ptr() as *const i8, number.len() as i32,
                buffer.as_mut_ptr(), buffer.len() as i32, std::ptr::null_mut(), &mut status)
        };
        if status > 0 {
            return None;
        }
        // Soft hyphens mark where a long word may break; the voice should not hear them.
        utf16_string(&buffer, length).map(|s| s.replace('\u{AD}', ""))
    }

    /// The word this language says between the parts of a number ("point").
    fn point(&self) -> Option<String> {
        let (whole, zero, five) = (self.spell("0.5")?, self.spell("0")?, self.spell("5")?);
        let middle = whole.strip_prefix(&zero)?.strip_suffix(&five)?.trim();
        (!middle.is_empty()).then(|| middle.to_owned())
    }

    /// A date written the short way this language writes it ("27.11.2026",
    /// "11/27/2026") in the long way it is said ("27 noiembrie 2026",
    /// "November 27, 2026"). Strict: a day that is not a day refuses.
    fn long_date(&self, written: &str) -> Option<String> {
        const NONE: i32 = -1;
        const LONG: i32 = 1;
        const SHORT: i32 = 3;
        let text: Vec<u16> = written.encode_utf16().collect();
        unsafe {
            let mut status = 0;
            let short = (self.icu.date_open)(NONE, SHORT, self.locale.as_ptr(), std::ptr::null(), -1, std::ptr::null(), 0, &mut status);
            if status > 0 || short.is_null() {
                return None;
            }
            (self.icu.date_set_lenient)(short, 0);
            let mut position = 0;
            let mut status = 0;
            let date = (self.icu.date_parse)(short, text.as_ptr(), text.len() as i32, &mut position, &mut status);
            (self.icu.date_close)(short);
            if status > 0 || position != text.len() as i32 {
                return None;
            }
            let mut status = 0;
            let long = (self.icu.date_open)(NONE, LONG, self.locale.as_ptr(), std::ptr::null(), -1, std::ptr::null(), 0, &mut status);
            if status > 0 || long.is_null() {
                return None;
            }
            let mut buffer = [0u16; 128];
            let mut status = 0;
            let length = (self.icu.date_format)(long, date, buffer.as_mut_ptr(), 128, std::ptr::null_mut(), &mut status);
            (self.icu.date_close)(long);
            (status <= 0).then(|| utf16_string(&buffer, length)).flatten()
        }
    }

    /// The language's phrase for `number` percent, with the number in words.
    fn percent(&self, number: &str, spoken: &str) -> Option<String> {
        let skeleton: Vec<u16> = "measure-unit/concentr-percent unit-width-full-name".encode_utf16().collect();
        unsafe {
            let mut status = 0;
            let formatter = (self.icu.unit_open)(skeleton.as_ptr(), skeleton.len() as i32, self.locale.as_ptr(), &mut status);
            if status > 0 || formatter.is_null() {
                return None;
            }
            let result = (self.icu.unit_open_result)(&mut status);
            let mut buffer = [0u16; 256];
            let mut length = 0;
            if status <= 0 && !result.is_null() {
                (self.icu.unit_format_decimal)(formatter, number.as_ptr() as *const i8, number.len() as i32, result, &mut status);
                if status <= 0 {
                    length = (self.icu.unit_result_to_string)(result, buffer.as_mut_ptr(), 256, &mut status);
                }
                (self.icu.unit_close_result)(result);
            }
            (self.icu.unit_close)(formatter);
            let phrase = (status <= 0).then(|| utf16_string(&buffer, length)).flatten()?;
            // The number in the phrase is the span from its first digit to its last.
            let first = phrase.find(|c: char| c.is_ascii_digit())?;
            let last = phrase.rfind(|c: char| c.is_ascii_digit())? + 1;
            Some(format!("{}{spoken}{}", &phrase[..first], &phrase[last..]))
        }
    }

    fn currency(&self, code: &str, number: &str) -> Option<String> {
        let iso: Vec<u16> = code.encode_utf16().chain([0]).collect();
        let mut category = [0u16; 16];
        let category = if self.plural.is_null() {
            "other".to_owned()
        } else {
            let mut status = 0;
            let length = unsafe {
                (self.icu.plural_select_decimal)(self.plural, number.parse().ok()?, category.as_mut_ptr(), 16, &mut status)
            };
            if status > 0 { "other".to_owned() } else { utf16_string(&category, length)? }
        };
        let category: Vec<i8> = category.bytes().map(|b| b as i8).chain([0]).collect();
        let mut choice = 0i8;
        let mut length = 0;
        let mut status = 0;
        let name = unsafe {
            (self.icu.currency_plural_name)(iso.as_ptr(), self.locale.as_ptr(), &mut choice, category.as_ptr(), &mut length, &mut status)
        };
        if status > 0 || name.is_null() || length <= 0 {
            return None;
        }
        let name = String::from_utf16(unsafe { std::slice::from_raw_parts(name, length as usize) }).ok()?;
        // ICU answers with the code itself when it has no name in this language.
        (name != code).then_some(name)
    }
}

impl Drop for Speller<'_> {
    fn drop(&mut self) {
        unsafe {
            (self.icu.close)(self.spell);
            if !self.plural.is_null() {
                (self.icu.plural_close)(self.plural);
            }
        }
    }
}

/// Currency signs are the same in every language; their names are ICU's.
fn currency_code(sign: char) -> Option<&'static str> {
    Some(match sign {
        '$' => "USD",
        '€' => "EUR",
        '£' => "GBP",
        '¥' => "JPY",
        '₹' => "INR",
        '₺' => "TRY",
        '₽' => "RUB",
        '₴' => "UAH",
        '₫' => "VND",
        '₩' => "KRW",
        '₪' => "ILS",
        '₱' => "PHP",
        '₦' => "NGN",
        '₸' => "KZT",
        '₼' => "AZN",
        '₾' => "GEL",
        _ => return None,
    })
}

enum Read {
    /// A plain ASCII decimal for ICU: "1250", "1250.5".
    Number(String),
    /// Parts said one after another: a version or a date.
    Parts(Vec<String>, bool),
}

/// What the digits and separators mean in this language. `None` leaves them as written.
fn read(raw: &str, decimal: char, grouping: char) -> Option<Read> {
    let parts: Vec<&str> = raw.split(|c: char| !c.is_ascii_digit()).collect();
    let separators: Vec<char> = raw.chars().filter(|c| !c.is_ascii_digit()).collect();
    let digits_only = |s: &str| s.trim_start_matches('0').to_owned();
    if separators.is_empty() {
        // Long runs (ids, phone numbers) and numbers written with a leading zero stay digits.
        if raw.len() > 15 || (raw.len() > 1 && raw.starts_with('0')) {
            return None;
        }
        return Some(Read::Number(raw.to_owned()));
    }
    let grouped = |sep: char| {
        separators.iter().all(|&c| c == sep)
            && (1..=3).contains(&parts[0].len())
            && parts[1..].iter().all(|p| p.len() == 3)
    };
    // 12.450 / 12,450 / 1 250 000 as this language groups thousands.
    if grouped(grouping) && !(separators.len() == 1 && grouping == decimal) {
        let whole = parts.concat();
        return (whole.len() <= 15).then_some(Read::Number(whole));
    }
    // 1.250,50 / 1,250.50: grouping, then this language's decimal mark.
    if let Some(at) = raw.rfind(decimal) {
        let (whole, fraction) = (&raw[..at], &raw[at + decimal.len_utf8()..]);
        let whole_parts: Vec<&str> = whole.split(grouping).collect();
        let whole_ok = whole_parts.iter().all(|p| p.chars().all(|c| c.is_ascii_digit()))
            && (whole_parts.len() == 1 || ((1..=3).contains(&whole_parts[0].len()) && whole_parts[1..].iter().all(|p| p.len() == 3)));
        if whole_ok && !whole.is_empty() && !fraction.is_empty() && fraction.chars().all(|c| c.is_ascii_digit()) && fraction.len() <= 6 {
            let whole = whole_parts.concat();
            if whole.len() <= 15 {
                return Some(Read::Number(format!("{whole}.{fraction}")));
            }
        }
    }
    // 1.1.76, 27.11.2026, 11/27/2026: the parts one after another. A part with
    // four digits at the end is a year: no "point" before it.
    if parts.len() >= 2 && parts.iter().all(|p| !p.is_empty() && p.len() <= 4)
        && separators.iter().all(|&c| c == separators[0]) && matches!(separators[0], '.' | '/')
    {
        let date = parts.len() == 3 && parts[2].len() == 4;
        return Some(Read::Parts(parts.iter().map(|p| match digits_only(p) { p if p.is_empty() => "0".into(), p => p }).collect(), date));
    }
    None
}

/// The sentence with its numbers spelled in `language`, or the sentence as it
/// was when there is nothing to change or ICU cannot help.
pub fn say_numbers(text: &str, language: &str) -> String {
    if !text.chars().any(|c| c.is_ascii_digit()) {
        return text.to_owned();
    }
    let Some(speller) = icu().and_then(|icu| Speller::open(icu, language)) else {
        return text.to_owned();
    };
    let decimal = speller.decimal;
    let grouping = speller.grouping;
    // A number: digits joined by the separators people write between them.
    // Not part of a word ("v2", "x86_64", "H264") and not an ordinal or a
    // unit glued to it ("2nd", "2-lea", "5px"): those are left as written.
    let pattern = regex::Regex::new(
        r"(?P<pre>[$€£¥₹₺₽₴₫₩₪₱₦₸₼₾])?[\u{A0}\u{202F} ]?(?P<num>\d+(?:[.,'/\u{A0}\u{202F} ]\d+)*)[\u{A0}\u{202F} ]?(?P<post>[$€£¥₹₺₽₴₫₩₪₱₦₸₼₾])?",
    )
    .unwrap();
    let mut out = String::with_capacity(text.len() * 2);
    let mut last = 0;
    for found in pattern.captures_iter(text) {
        let whole = found.get(0).unwrap();
        let num = found.name("num").unwrap();
        let before = text[..num.start()].chars().next_back();
        let after = text[num.end()..].chars().next();
        let glued = |c: Option<char>| c.is_some_and(|c| c.is_alphanumeric() || c == '_');
        let ordinal = text[num.end()..].starts_with('-') && text[num.end() + 1..].chars().next().is_some_and(char::is_alphabetic);
        if glued(before) || glued(after) || ordinal || before == Some(':') || after == Some(':') {
            continue;
        }
        // A space-grouped number reads only when the language groups with spaces.
        let raw = num.as_str().trim();
        let raw_owned;
        let raw = if grouping != ' ' && raw.contains([' ', '\u{A0}', '\u{202F}']) {
            continue;
        } else if grouping == ' ' {
            raw_owned = raw.replace(['\u{A0}', '\u{202F}'], " ");
            raw_owned.as_str()
        } else {
            raw
        };
        let Some(reading) = read(raw, decimal, grouping) else { continue };
        let spoken = match &reading {
            Read::Number(n) => speller.spell(n),
            Read::Parts(_, true) if speller.long_date(raw).is_some() => {
                let long = speller.long_date(raw).unwrap();
                // The long date has plain numbers left (day, year): said as words, not as a date again.
                Some(if long.contains('/') || long.matches('.').count() > 1 { long } else { say_numbers(&long, language) })
            }
            Read::Parts(parts, date) => {
                let joint = if *date { Some(" ".to_owned()) } else { speller.point().map(|p| format!(" {p} ")) };
                joint.and_then(|joint| parts.iter().map(|p| speller.spell(p)).collect::<Option<Vec<_>>>().map(|w| w.join(&joint)))
            }
        };
        let Some(spoken) = spoken else { continue };
        // 95% → "95 de procente", "95 percent", "yüzde 95": the language's own phrase, its number in words.
        let rest = &text[num.end()..];
        let gap = rest.len() - rest.trim_start_matches([' ', '\u{A0}', '\u{202F}']).len();
        if let (Read::Number(n), true) = (&reading, rest[gap..].starts_with('%')) {
            if let Some(phrase) = speller.percent(n, &spoken) {
                if num.start() >= last {
                    out.push_str(&text[last..num.start()]);
                    out.push_str(&phrase);
                    last = num.end() + gap + 1;
                }
                continue;
            }
        }
        let sign =found.name("pre").or(found.name("post")).and_then(|m| m.as_str().chars().next());
        let money = match (&reading, sign.and_then(currency_code)) {
            (Read::Number(n), Some(code)) => speller.currency(code, n),
            _ => None,
        };
        let (start, end) = match (&money, found.name("pre"), found.name("post")) {
            (Some(_), _, _) => (whole.start(), whole.end()),
            (None, Some(_), _) | (None, _, Some(_)) => (num.start(), num.end()),
            _ => (num.start(), num.end()),
        };
        if start < last {
            continue;
        }
        out.push_str(&text[last..start]);
        if text[..start].ends_with(|c: char| !c.is_whitespace()) && start != num.start() {
            out.push(' ');
        }
        out.push_str(&spoken);
        if let Some(name) = money {
            out.push(' ');
            out.push_str(&name);
            if text[end..].starts_with(|c: char| c.is_alphanumeric()) {
                out.push(' ');
            }
        }
        last = end;
    }
    out.push_str(&text[last..]);
    out
}

#[cfg(all(test, windows))]
mod tests {
    use super::say_numbers;

    #[test]
    fn numbers_are_said_in_the_sentence_language_with_its_own_separators() {
        assert_eq!(say_numbers("Am procesat 12.450 de rânduri.", "ro"), "Am procesat douăsprezece mii patru sute cincizeci de rânduri.");
        assert_eq!(say_numbers("We processed 12,450 rows.", "en"), "We processed twelve thousand four hundred fifty rows.");
        assert_eq!(say_numbers("Răspunsul vine în 0,7 secunde.", "ro"), "Răspunsul vine în zero virgulă şapte secunde.");
        assert_eq!(say_numbers("The reply comes in 0.7 seconds.", "en"), "The reply comes in zero point seven seconds.");
        assert_eq!(say_numbers("Au trecut 95% din teste.", "ro"), "Au trecut nouăzeci şi cinci de procente din teste.");
        assert_eq!(say_numbers("Errors dropped by 7.8 %.", "en"), "Errors dropped by seven point eight percent.");
        assert_eq!(say_numbers("Testlerin 95% geçti.", "tr"), "Testlerin yüzde doksan beş geçti.");
    }

    #[test]
    fn money_is_said_with_the_currency_name_and_plural_of_the_language() {
        assert_eq!(say_numbers("Abonamentul costă 99 €.", "ro"), "Abonamentul costă nouăzeci şi nouă euro.");
        assert_eq!(say_numbers("The plan costs €99.", "en"), "The plan costs ninety-nine euros.");
        assert_eq!(say_numbers("The invoice is $1,250.50.", "en"), "The invoice is one thousand two hundred fifty point five US dollars.");
    }

    #[test]
    fn versions_and_dates_are_said_part_by_part() {
        assert_eq!(say_numbers("Version 1.1.76 is published.", "en"), "Version one point one point seventy-six is published.");
        assert_eq!(say_numbers("Lansarea a fost pe 27.11.2026.", "ro"), "Lansarea a fost pe douăzeci şi şapte noiembrie două mii douăzeci şi şase.");
        assert_eq!(say_numbers("The release was on 11/27/2026.", "en"), "The release was on November twenty-seven, two thousand twenty-six.");
        // Not a day in this language's order: said part by part, never as another date.
        assert_eq!(say_numbers("On 27/11/2026.", "en"), "On twenty-seven eleven two thousand twenty-six.");
    }

    #[test]
    fn what_is_not_a_plain_number_is_left_as_written() {
        for (text, language) in [("Run x86_64 on v2 with H264.", "en"), ("The 2nd test at 14:30.", "en"), ("Este al 2-lea test.", "ro"),
            ("Call 0040721123456 now.", "en"), ("No digits here.", "en")] {
            assert_eq!(say_numbers(text, language), text);
        }
        assert_eq!(say_numbers("Between 10-20 minutes.", "en"), "Between ten-twenty minutes.");
    }

    #[test]
    fn every_language_the_voice_speaks_gets_words_not_digits() {
        for language in crate::synthesis::NATURAL_VOICE_LANGUAGES {
            let said = say_numbers("256", language);
            assert!(!said.chars().any(|c| c.is_ascii_digit()), "{language}: {said}");
        }
    }
}
