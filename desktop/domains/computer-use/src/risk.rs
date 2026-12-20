use crate::RiskyAction;
use codevalanche_computer_use_protocol::*;
use std::{borrow::Cow, collections::HashSet, ops::Index, sync::OnceLock};
use unicode_normalization::UnicodeNormalization;

/// The source patterns use ECMAScript /u, including its ASCII word classes.
/// Matching valid Rust strings keeps capture ranges on UTF-8 boundaries.
struct Regex(regress::Regex);
struct Captures<'a> {
    text: &'a str,
    matched: regress::Match,
}
impl Regex {
    fn new(source: &str) -> Result<Self, regress::Error> {
        regress::Regex::with_flags(source, "u").map(Self)
    }
    fn is_match(&self, text: &str) -> bool {
        self.0.find(text).is_some()
    }
    fn captures<'a>(&self, text: &'a str) -> Option<Captures<'a>> {
        self.0.find(text).map(|matched| Captures { text, matched })
    }
    fn remove_first<'a>(&self, text: &'a str) -> Cow<'a, str> {
        if let Some(matched) = self.0.find(text) {
            Cow::Owned(format!(
                "{}{}",
                &text[..matched.start()],
                &text[matched.end()..]
            ))
        } else {
            Cow::Borrowed(text)
        }
    }
}
impl Index<usize> for Captures<'_> {
    type Output = str;
    fn index(&self, index: usize) -> &str {
        &self.text[self.matched.group(index).expect("reviewed capture group")]
    }
}

struct Patterns {
    delete: Regex,
    send: Regex,
    pay: Regex,
    messaging: Regex,
    payment: Regex,
    file_manager: Regex,
    shell_delete: Regex,
    name: Regex,
    index: Regex,
    bounds: Regex,
    editing: Regex,
}
fn patterns() -> &'static Patterns {
    static PATTERNS: OnceLock<Patterns> = OnceLock::new();
    PATTERNS.get_or_init(||Patterns{
    delete:Regex::new(r"\b(?:delet\w*|remov\w*|eras\w*|trash\w*|discard\w*|destroy\w*|wipe\w*|purge\w*|uninstall\w*|recycle bin|permanent\w*|sterg\w*|elimin\w*|golest\w*|goli\w*|dezinstal\w*|cos de gunoi|borrar|eliminar|losch\w*|entfern\w*|supprim\w*|effac\w*|cancell\w*)\b").unwrap(),
    send:Regex::new(r"\b(?:send\w*|submit\w*|post|post now|publish\w*|reply\w*|repl(?:y|ies) all|forward\w*|tweet\w*|share|trimit\w*|publica\w*|posteaz\w*|raspun\w*|redirection\w*|distribui\w*|enviar|senden|absenden|envoyer|invia\w*|pubblica\w*)\b").unwrap(),
    pay:Regex::new(r"\b(?:pay|pay now|paid|payment\w*|paypal|purchas\w*|buy\w*|checkout|check out|place order|order now|confirm order|complete order|submit order|donat\w*|transfer\w*|subscrib\w*|plat(?:a|i|este|esc|iti)|cumpar\w*|plaseaza comanda|finalizeaza comanda|trimite comanda|comanda acum|doneaz\w*|aboneaz\w*|pagar|comprar|bezahl\w*|kauf\w*|payer|acheter|paga|acquista\w*)\b").unwrap(),
    messaging:Regex::new(r"\b(?:outlook|mail|gmail|thunderbird|inbox|whatsapp|telegram|signal|slack|teams|discord|messenger|skype|messages|imessage|chat|mesaje)\b").unwrap(),
    payment:Regex::new(r"\b(?:checkout|check out|payment\w*|billing|bank\w*|banca|paypal|stripe|revolut|wallet|cart|cos de cumparaturi|plata|plati|finalizare comanda)\b").unwrap(),
    file_manager:Regex::new(r"\b(?:file explorer|explorer|finder|total commander)\b").unwrap(),
    shell_delete:Regex::new(r"(?:^|[\s;&|])(?:rm\s+-|rm\s+\S|rmdir\b|rd\s+/s|del\s+\S|erase\s+\S|remove-item\b|format\s+[a-z]:|diskpart\b|shred\b)").unwrap(),
    name:Regex::new(r#"\bname="((?:[^"\\]|\\.)*)""#).unwrap(),index:Regex::new(r"\[index=(\d+)\]\s*$").unwrap(),
    bounds:Regex::new(r"\bbox=(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)").unwrap(),
    editing:Regex::new(r"\bcontrol=(?:50004|50030)\b").unwrap(),
})
}
fn normalize(s: &str) -> String {
    s.nfd()
        .filter(|c| !('\u{0300}'..='\u{036f}').contains(c))
        .collect::<String>()
        .to_lowercase()
}
fn category(s: &str) -> Option<&'static str> {
    let n = normalize(s);
    let p = patterns();
    if p.pay.is_match(&n) {
        Some("pay")
    } else if p.send.is_match(&n) {
        Some("send")
    } else if p.delete.is_match(&n) {
        Some("delete")
    } else {
        None
    }
}
fn verdict(category: &str, target: Option<&str>, rule: &str) -> RiskyAction {
    RiskyAction {
        category: category.into(),
        target: target
            .map(|s| {
                s.split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ")
                    .chars()
                    .take(80)
                    .collect::<String>()
            })
            .filter(|s| !s.is_empty()),
        rule: rule.into(),
    }
}
struct Element {
    name: String,
    index: Option<u32>,
    bounds: Option<[f64; 4]>,
}
fn element(line: &str) -> Option<Element> {
    let line = line.trim();
    if line.is_empty() {
        return None;
    }
    let p = patterns();
    let index = p.index.captures(line).and_then(|m| m[1].parse().ok());
    let name = p
        .name
        .captures(line)
        .map(|m| {
            let mut output = String::new();
            let mut escape = false;
            for c in m[1].chars() {
                if escape {
                    output.push(c);
                    escape = false
                } else if c == '\\' {
                    escape = true
                } else {
                    output.push(c)
                }
            }
            output
        })
        .unwrap_or_else(|| p.index.remove_first(line).trim().into());
    let bounds = p.bounds.captures(line).and_then(|m| {
        Some([
            m[1].parse().ok()?,
            m[2].parse().ok()?,
            m[3].parse().ok()?,
            m[4].parse().ok()?,
        ])
    });
    Some(Element {
        name,
        index,
        bounds,
    })
}
fn at(tree: &str, x: f64, y: f64) -> Option<Element> {
    tree.lines()
        .filter_map(element)
        .filter(|e| {
            !e.name.trim().is_empty()
                && e.bounds
                    .is_some_and(|[l, t, r, b]| x >= l && x <= r && y >= t && y <= b)
        })
        .min_by(|a, b| {
            let [l, t, r, bottom] = a.bounds.unwrap();
            let aa = (r - l) * (bottom - t);
            let [l, t, r, bottom] = b.bounds.unwrap();
            aa.total_cmp(&((r - l) * (bottom - t)))
        })
}
fn target(
    element: Option<Element>,
    where_: &str,
    title: Option<&str>,
    rule: &str,
) -> Option<RiskyAction> {
    if let Some(e) = element {
        category(&e.name).map(|c| verdict(c, Some(&e.name), &format!("{rule}:element")))
    } else if patterns().payment.is_match(where_) {
        Some(verdict("pay", title, &format!("{rule}:payment_window")))
    } else {
        None
    }
}
pub fn classify_risky_request(
    request: &ComputerUseRequest,
    observation: Option<&Observation>,
    app_name: Option<&str>,
    title: Option<&str>,
) -> Option<RiskyAction> {
    let ComputerUseRequest::Act { actions, .. } = request else {
        return None;
    };
    let ax = observation.and_then(|o| o.accessibility.as_ref());
    let tree = ax.map(|a| a.tree.as_str()).unwrap_or("");
    let focused = ax.and_then(|a| a.focused_element.as_deref());
    let where_ = normalize(&format!(
        "{} {}",
        app_name.unwrap_or(""),
        title.unwrap_or("")
    ));
    let p = patterns();
    for action in actions {
        let found = match action {
            ComputerUseAction::Click {
                x,
                y,
                button: MouseButton::Left,
                ..
            } => target(at(tree, *x, *y), &where_, title, "click"),
            ComputerUseAction::Invoke { element_index } => target(
                tree.lines()
                    .filter_map(element)
                    .find(|e| e.index == Some(*element_index)),
                &where_,
                title,
                "invoke",
            ),
            ComputerUseAction::Drag { to_x, to_y, .. } => at(tree, *to_x, *to_y)
                .filter(|e| category(&e.name) == Some("delete"))
                .map(|e| verdict("delete", Some(&e.name), "drag:onto_delete")),
            ComputerUseAction::Press { keys } => {
                let pressed = keys
                    .iter()
                    .flat_map(|s| {
                        normalize(s)
                            .split('+')
                            .map(|s| {
                                match canonical_action_key(s.trim()) {
                                    "control_l" => "ctrl",
                                    "shift_l" => "shift",
                                    "alt_l" | "option" => "alt",
                                    "win" | "windows" | "os" => "meta",
                                    other => other,
                                }
                                .to_string()
                            })
                            .collect::<Vec<_>>()
                    })
                    .collect::<HashSet<_>>();
                let has = |names: &[&str]| names.iter().any(|s| pressed.contains(*s));
                let f = focused.and_then(element);
                let name = f.as_ref().map(|e| e.name.as_str());
                let modifier = has(&["ctrl", "control", "cmd", "command", "meta", "super"]);
                let editing = focused.is_some_and(|s| p.editing.is_match(s));
                let submits = has(&["enter", "return"]);
                if has(&["delete", "del"]) && has(&["shift"]) {
                    Some(verdict("delete", name, "keys:shift_delete"))
                } else if has(&["delete", "del"]) && !editing {
                    Some(verdict("delete", name, "keys:delete_outside_text"))
                } else if has(&["backspace"]) && has(&["cmd", "command", "meta"]) {
                    Some(verdict("delete", name, "keys:cmd_backspace"))
                } else if has(&["d"]) && modifier && p.file_manager.is_match(&where_) {
                    Some(verdict("delete", name, "keys:file_manager_ctrl_d"))
                } else if submits && modifier {
                    Some(verdict("send", name, "keys:modifier_enter"))
                } else if has(&["s"]) && has(&["alt"]) && p.messaging.is_match(&where_) {
                    Some(verdict("send", name, "keys:alt_s_mail"))
                } else if submits || has(&["space"]) {
                    if let Some(c) = name.and_then(category) {
                        Some(verdict(c, name, "keys:focused_element"))
                    } else if submits && !has(&["shift"]) && p.payment.is_match(&where_) {
                        Some(verdict("pay", title, "keys:enter_payment_window"))
                    } else if submits && !has(&["shift"]) && p.messaging.is_match(&where_) {
                        Some(verdict("send", title, "keys:enter_messaging"))
                    } else {
                        None
                    }
                } else {
                    None
                }
            }
            ComputerUseAction::Type { text } | ComputerUseAction::SetValue { value: text, .. } => {
                if !text.contains(['\r', '\n']) {
                    None
                } else if p.shell_delete.is_match(&normalize(text)) {
                    Some(verdict("delete", None, "type:shell_delete"))
                } else if p.payment.is_match(&where_) {
                    Some(verdict("pay", title, "type:submit_payment_window"))
                } else if p.messaging.is_match(&where_) {
                    Some(verdict("send", title, "type:submit_messaging"))
                } else {
                    None
                }
            }
            _ => None,
        };
        if found.is_some() {
            return found;
        }
    }
    None
}

#[test]
fn keypad_aliases_require_the_same_risk_approval() {
    for (name, rule) in [("Ctrl+NumpadEnter", "keys:modifier_enter"), ("Ctrl+KP_Enter", "keys:modifier_enter"),
        ("Shift+KP_Delete", "keys:shift_delete"), ("NumpadDelete", "keys:delete_outside_text")] {
        let request = ComputerUseRequest::Act {
            session_id: "s".into(), target_id: "w".into(), observation_id: "o".into(),
            actions: vec![ComputerUseAction::Press { keys: vec![name.into()] }],
        };
        assert_eq!(classify_risky_request(&request, None, None, None).unwrap().rule, rule);
    }
}
