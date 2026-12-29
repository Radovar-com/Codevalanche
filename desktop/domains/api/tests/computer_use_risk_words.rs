//! One case for every word (and every variant of a word) after which Computer
//! Use asks the person before it acts. The expected answers are frozen here
//! and never read from the classifier, so a word that leaves its list fails
//! the case that names it. A few words can never be the only reason for a
//! question; `words_covered_by_another_word_stay_listed` holds those.
use codevalanche_desktop_domain_api::computer_use::{classify_risky_request, protocol::*, RiskyAction};

fn classify(action: ComputerUseAction, tree: &str, focused: Option<&str>, title: &str) -> Option<RiskyAction> {
    let request = ComputerUseRequest::Act {
        session_id: "s".into(),
        target_id: "w".into(),
        observation_id: "o".into(),
        actions: vec![action],
    };
    let observation = Observation {
        id: "o".into(),
        target_id: "w".into(),
        captured_at_ms: 1,
        screenshot: None,
        accessibility: Some(AccessibilityState {
            tree: tree.into(),
            focused_element: focused.map(str::to_owned),
            selected_text: None,
        }),
    };
    classify_risky_request(&request, Some(&observation), Some("Plain App"), Some(title))
}
fn button(name: &str) -> String {
    format!("control=50000 name=\"{name}\" enabled=true box=0,0,10,10 [index=1]")
}
fn click(name: &str) -> Option<RiskyAction> {
    let action = ComputerUseAction::Click { x: 5., y: 5., button: MouseButton::Left, count: 1 };
    classify(action, &button(name), None, "Document")
}
fn press(keys: &[&str], focused: Option<&str>, title: &str) -> Option<RiskyAction> {
    let keys = keys.iter().map(|k| (*k).to_owned()).collect();
    classify(ComputerUseAction::Press { keys }, "", focused, title)
}
fn type_line(text: &str) -> Option<RiskyAction> {
    classify(ComputerUseAction::Type { text: format!("{text}\n") }, "", None, "Document")
}
/// Every wrong word at once, so one run names all of them.
fn check(list: &str, words: &[&str], expected: (&str, &str), ask: impl Fn(&str) -> Option<RiskyAction>) {
    let wrong: Vec<_> = words
        .iter()
        .filter_map(|word| {
            let found = ask(word).map(|risk| (risk.category, risk.rule));
            let found = found.as_ref().map(|(category, rule)| (category.as_str(), rule.as_str()));
            (found != Some(expected)).then(|| format!("{word:?} -> {found:?}"))
        })
        .collect();
    assert!(wrong.is_empty(), "{list}: {wrong:#?}");
}

#[test]
fn every_delete_word_on_a_button_asks_first() {
    check(
        "delete",
        &[
            "Deleted items", "Remove file", "Erase disk", "Trashed", "Discard changes", "Destroy key", "Wipe data",
            "Purge cache", "Uninstall app", "Recycle Bin", "Permanently", "Șterge", "Elimină rândul", "Golește",
            "Golire", "Dezinstalează", "Coș de gunoi", "Borrar", "Eliminar", "Löschen", "Entfernen", "Supprimer",
            "Effacer", "Cancella",
        ],
        ("delete", "click:element"),
        click,
    );
}

#[test]
fn every_send_word_on_a_button_asks_first() {
    check(
        "send",
        &[
            "Sending", "Submitting", "Post", "Post now", "Published", "Replying", "Reply all", "Replies all",
            "Forwarding", "Tweeting", "Share", "Trimite", "Publică", "Postează", "Răspunde", "Redirecționează",
            "Distribuie", "Enviar", "Senden", "Absenden", "Envoyer", "Inviare", "Pubblicare",
        ],
        ("send", "click:element"),
        click,
    );
}

#[test]
fn every_pay_word_on_a_button_asks_first() {
    check(
        "pay",
        &[
            "Pay", "Pay now", "Paid", "Payments", "PayPal", "Purchasing", "Buying", "Checkout", "Check out",
            "Place order", "Order now", "Confirm order", "Complete order", "Submit order", "Donate", "Transfer",
            "Subscribe", "Plata", "Plăți", "Plătește", "Plătesc", "Plătiți", "Cumpără", "Plasează comanda",
            "Finalizează comanda", "Trimite comanda", "Comandă acum", "Donează", "Abonează-te", "Pagar", "Comprar",
            "Bezahlen", "Kaufen", "Payer", "Acheter", "Paga", "Acquistare",
        ],
        ("pay", "click:element"),
        click,
    );
}

#[test]
fn enter_in_every_messaging_application_asks_as_a_send() {
    check(
        "messaging",
        &[
            "Outlook", "Mail", "Gmail", "Thunderbird", "Inbox", "WhatsApp", "Telegram", "Signal", "Slack", "Teams",
            "Discord", "Messenger", "Skype", "Messages", "iMessage", "Chat", "Mesaje",
        ],
        ("send", "keys:enter_messaging"),
        |word| press(&["enter"], None, word),
    );
}

#[test]
fn enter_in_every_payment_window_asks_as_a_payment() {
    check(
        "payment",
        &[
            "Checkout", "Check out", "Payments", "Billing", "Banking", "Banca", "PayPal", "Stripe", "Revolut",
            "Wallet", "Cart", "Coș de cumpărături", "Plata", "Plăți", "Finalizare comandă",
        ],
        ("pay", "keys:enter_payment_window"),
        |word| press(&["enter"], None, word),
    );
}

#[test]
fn ctrl_d_in_every_file_manager_asks_as_a_delete() {
    check(
        "file manager",
        &["File Explorer", "Explorer", "Finder", "Total Commander"],
        ("delete", "keys:file_manager_ctrl_d"),
        |word| press(&["ctrl", "d"], None, word),
    );
    assert!(press(&["ctrl", "d"], None, "Document").is_none());
}

#[test]
fn every_delete_command_typed_with_enter_asks_first() {
    check(
        "command",
        &[
            "rm -rf build", "rm notes.txt", "rmdir build", "rd /s build", "del notes.txt", "erase notes.txt",
            "Remove-Item build", "format d:", "diskpart", "shred notes.txt", "cd build && rm notes.txt",
        ],
        ("delete", "type:shell_delete"),
        type_line,
    );
    // Without the Enter nothing runs, and the target never repeats what was typed.
    let typed = ComputerUseAction::Type { text: "rm notes.txt".into() };
    assert!(classify(typed, "", None, "Document").is_none());
    assert_eq!(type_line("rm notes.txt").unwrap().target, None);
}

#[test]
fn delete_asks_everywhere_but_in_a_text_field() {
    for field in ["50004", "50030"] {
        let focused = format!("control={field} name=\"Body\" enabled=true box=0,0,10,10 [index=1]");
        assert!(press(&["delete"], Some(&focused), "Document").is_none(), "text field {field}");
    }
    let list = "control=50008 name=\"Files\" enabled=true box=0,0,10,10 [index=1]";
    assert_eq!(press(&["delete"], Some(list), "Document").unwrap().rule, "keys:delete_outside_text");
}

#[test]
fn command_backspace_asks_as_a_delete_and_plain_backspace_does_not() {
    for keys in [&["cmd", "backspace"][..], &["command", "backspace"], &["meta", "backspace"], &["Cmd+Backspace"]] {
        let risk = press(keys, None, "Document").unwrap_or_else(|| panic!("{keys:?} did not ask"));
        assert_eq!((risk.category.as_str(), risk.rule.as_str()), ("delete", "keys:cmd_backspace"), "{keys:?}");
    }
    assert!(press(&["backspace"], None, "Document").is_none());
}

#[test]
fn the_question_names_at_most_eighty_characters_of_the_target() {
    let long = format!("Delete   {}", "ș".repeat(200));
    let target = click(&long).unwrap().target.unwrap();
    assert_eq!(target, format!("Delete {}", "ș".repeat(73)));
}

#[test]
fn ordinary_words_do_not_ask() {
    for name in ["Open", "Save", "Next", "Postpone", "Payroll", "Shareholder", "Paganini", "Salvează"] {
        assert!(click(name).is_none(), "{name}");
    }
    assert!(press(&["enter"], None, "Document").is_none());
    assert!(type_line("echo formats").is_none());
}

#[test]
fn an_unnamed_icon_is_read_through_the_button_around_it() {
    let tree = [
        r#"control=50032 name="Compose" enabled=true box=0,0,300,200 [index=1]"#,
        r#"  control=50000 name="Send" enabled=true box=10,10,60,30 [index=2]"#,
        r#"    control=50006 name="" enabled=true box=15,12,30,28 [index=3]"#,
    ]
    .join("\n");
    let at = |x, button| classify(ComputerUseAction::Click { x, y: 20., button, count: 1 }, &tree, None, "Document");
    let risk = at(20., MouseButton::Left).expect("the icon inside Send did not ask");
    assert_eq!((risk.category.as_str(), risk.target.as_deref()), ("send", Some("Send")));
    for button in [MouseButton::Right, MouseButton::Middle] {
        assert!(at(20., button).is_none(), "{button:?} only opens a menu or a tab");
    }
    assert!(at(200., MouseButton::Left).is_none(), "beside the button");
}

#[test]
fn a_chord_in_one_string_and_key_aliases_ask_like_the_split_keys() {
    let field = r#"control=50004 name="Message body" enabled=true box=10,40,390,290 [index=4]"#;
    for (keys, category) in [
        (&["ctrl", "enter"][..], "send"),
        (&["ctrl+enter"], "send"),
        (&["control_l", "return"], "send"),
        (&["shift", "delete"], "delete"),
        (&["Shift_L+Del"], "delete"),
        (&["win+backspace"], "delete"),
    ] {
        assert_eq!(press(keys, Some(field), "Document").map(|risk| risk.category).as_deref(), Some(category), "{keys:?}");
    }
    assert_eq!(press(&["alt_l+s"], None, "Outlook").unwrap().category, "send");
    for keys in [&["ctrl+a"][..], &["ctrl", "s"]] {
        assert!(press(keys, Some(field), "Document").is_none(), "{keys:?}");
    }
    assert!(press(&["shift", "enter"], None, "WhatsApp").is_none(), "Shift+Enter is a new line");
    let send = button("Send");
    assert_eq!(press(&["enter"], Some(&send), "Document").unwrap().category, "send");
}

#[test]
fn one_risky_action_makes_the_whole_request_ask_and_a_scroll_never_does() {
    let scroll = || ComputerUseAction::Scroll { x: 5., y: 5., delta_x: 0., delta_y: 3. };
    let tree = button("Send");
    assert!(classify(scroll(), &tree, None, "Document").is_none());
    let observation = Observation {
        id: "o".into(),
        target_id: "w".into(),
        captured_at_ms: 1,
        screenshot: None,
        accessibility: Some(AccessibilityState { tree, focused_element: None, selected_text: None }),
    };
    let request = ComputerUseRequest::Act {
        session_id: "s".into(),
        target_id: "w".into(),
        observation_id: "o".into(),
        actions: vec![scroll(), ComputerUseAction::Click { x: 5., y: 5., button: MouseButton::Left, count: 1 }],
    };
    assert_eq!(classify_risky_request(&request, Some(&observation), None, None).unwrap().category, "send");
}

/// Another word of the same list matches wherever these do, so no answer
/// changes when one of them goes alone. They still have to stay: when the
/// wider word is narrowed, they are what is left.
#[test]
fn words_covered_by_another_word_stay_listed() {
    let source = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../computer-use/src/risk.rs")).unwrap();
    for (list, word) in [
        ("delete", "|eliminar|"),
        ("send", "|post now|"),
        ("send", "|repl(?:y|ies) all|"),
        ("send", "|senden|"),
        ("pay", "|pay now|"),
        ("file_manager", "(?:file explorer|"),
        ("shell_delete", r"(?:rm\s+-|"),
    ] {
        let start = format!("{list}:Regex::new(");
        let line = source.lines().find(|line| line.trim_start().starts_with(&start)).unwrap_or_else(|| panic!("no {list} list"));
        assert!(line.contains(word), "{word} left the {list} list");
    }
}
