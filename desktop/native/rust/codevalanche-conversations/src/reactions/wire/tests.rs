use super::Method;
use crate::{
    http::Response,
    reactions::{valid_target, By, Change, Reaction, EMOJI, MAX, TARGET_KINDS, TARGET_LIMIT},
    routes::{RouteId, DEFINITIONS},
};
use serde_json::{json, Value};
use std::cell::RefCell;

#[derive(Clone, Copy, Debug)]
pub(super) enum Fault { Rename, Omit, Type }

type Fields = Vec<(&'static str, Value)>;
#[derive(Default)]
struct Probe { fields: Fields, fault: Option<(usize, Fault)> }

thread_local! {
    static ACTIVE: RefCell<Option<Probe>> = const { RefCell::new(None) };
}

pub(super) fn writing(key: &'static str, field: Value) -> Option<Fault> {
    ACTIVE.with_borrow_mut(|current| {
        let p = current.as_mut()?;
        let index = p.fields.len();
        p.fields.push((key, field));
        p.fault.filter(|(target, _)| *target == index).map(|(_, mode)| mode)
    })
}

fn emit(method: &Method, row: &Reaction, fault: Option<(usize, Fault)>) -> (Response, Fields) {
    struct Clear;
    impl Drop for Clear { fn drop(&mut self) { ACTIVE.take(); } }
    assert!(ACTIVE.replace(Some(Probe { fault, ..Default::default() })).is_none());
    let _reset = Clear;
    let response = method.reply(std::slice::from_ref(row)).unwrap();
    (response, ACTIVE.take().unwrap().fields)
}

fn row() -> Reaction {
    Reaction {
        target: "answer:r".into(), emoji: "like".into(), by: By::User, at: "today".into(),
        excerpt: "quoted \"text\" 😀".into(), told_run_id: Some("r".into()),
    }
}

// This is the original HTTP format, independently encoded by the unchanged
// document serializer. Compare bytes as well as status and all headers.
fn original(method: &Method, rows: &[Reaction]) -> Response {
    let list = serde_json::to_string(rows).unwrap();
    let raw = format!(r#"{{"ok":true,"reactions":{list}}}"#);
    let response = Response::raw_json(200, raw).unwrap();
    match method { Method::Get => response.no_store(), Method::Patch => response }
}

fn same(a: &Response, b: &Response) -> bool {
    a.status == b.status && a.headers == b.headers && a.body == b.body
}

fn fields(trace: &[(&str, Value)]) -> Value {
    Value::Object(trace.iter().map(|(key, ty)| (key.to_string(), ty.clone())).collect())
}

fn check(method: Method) -> Value {
    let full = row();
    let short = Reaction {
        by: By::Agent, target: "prompt:r".into(), excerpt: String::new(), told_run_id: None, ..row()
    };
    let (response, trace) = emit(&method, &full, None);
    let (small, required) = emit(&method, &short, None);
    assert_eq!(trace.len(), 8);
    assert_eq!(required.len(), 6);
    assert!(same(&response, &original(&method, std::slice::from_ref(&full))));
    assert!(same(&small, &original(&method, std::slice::from_ref(&short))));
    assert!(same(&method.reply(&[]).unwrap(), &original(&method, &[])));
    let both = [full.clone(), short];
    assert!(same(&method.reply(&both).unwrap(), &original(&method, &both)));
    let baseline: Value = serde_json::from_slice(&response.body).unwrap();
    for (index, (key, _)) in trace.iter().enumerate() {
        for mode in [Fault::Rename, Fault::Omit, Fault::Type] {
            let (changed, _) = emit(&method, &full, Some((index, mode)));
            assert_eq!(response.status, changed.status);
            assert_eq!(response.headers, changed.headers);
            let actual: Value = serde_json::from_slice(&changed.body).unwrap();
            assert_ne!(baseline, actual, "inactive {key} {mode:?}");
            let object = if index < 2 { &actual } else { &actual["reactions"][0] };
            match mode {
                Fault::Rename => assert!(object.get(*key).is_none() && object.get("_unexpected").is_some()),
                Fault::Omit => assert!(object.get(*key).is_none() && object.get("_unexpected").is_none()),
                Fault::Type => assert_eq!(object[*key], 17),
            }
        }
    }
    json!({
        "status":response.status, "cache":response.headers.get("cache-control"),
        "fields":fields(&trace[..2]), "row":fields(&trace[2..]),
        "required":required[2..].iter().map(|x| x.0).collect::<Vec<_>>(),
        "example":baseline
    })
}

fn request() -> Value {
    let change = Change {
        target: "answer:r".into(), emoji: "like".into(), on: true, excerpt: "ok".into(),
    };
    let value = serde_json::to_value(change).unwrap();
    let mut fields = serde_json::Map::new();
    let mut required = vec![];
    for (key, field) in value.as_object().unwrap() {
        let mut candidate = value.clone();
        candidate.as_object_mut().unwrap().remove(key);
        if serde_json::from_value::<Change>(candidate.clone()).is_err() { required.push(key); }
        candidate[key] = json!(17);
        assert!(serde_json::from_value::<Change>(candidate).is_err());
        let kind = match field {
            Value::String(_) => "string",
            Value::Bool(_) => "boolean",
            _ => panic!("unknown change field"),
        };
        fields.insert(key.clone(), json!(kind));
    }
    let mut extra = value.clone();
    extra["unexpected"] = json!(true);
    assert!(serde_json::from_value::<Change>(extra).is_err());
    json!({"fields":fields,"required":required,"example":value})
}

#[test]
fn export_message_reactions() {
    let definitions: Vec<_> = DEFINITIONS.iter().filter(|d| d.id == RouteId::Reactions).collect();
    assert_eq!(definitions.len(), 1);
    let route = definitions[0];
    assert_eq!(route.methods, &["GET", "PATCH"]);
    for kind in TARGET_KINDS {
        let target = format!("{kind}:{}", "😀".repeat(TARGET_LIMIT));
        assert!(valid_target(&target));
        assert!(!valid_target(&(target + "x")));
        assert!(valid_target(&format!("{kind}:\u{feff}")));
        assert!(!valid_target(&format!("{kind}:\u{2003}")));
    }
    let data = json!({
        "path":route.path, "methods":route.methods, "GET":check(Method::Get),
        "PATCH":check(Method::Patch), "change":request(), "emoji":EMOJI,
        "max":MAX, "kinds":TARGET_KINDS, "limit":TARGET_LIMIT
    });
    println!("\nCV_MESSAGE_REACTIONS {data}");
}
