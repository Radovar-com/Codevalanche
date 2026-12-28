//! Native text-model behavior regression tests.
use super::*;
use std::cell::RefCell;

#[test]
fn a_call_aborted_before_it_begins_never_runs() {
    let cancel = Cancellation::new();
    cancel.cancel();
    let ran = RefCell::new(0);
    let result = with_retry(&cancel, &|| true, &|_, _| false, || {
        *ran.borrow_mut() += 1;
        Ok(())
    });
    assert_eq!(*ran.borrow(), 0);
    assert!(matches!(result, Err(RouteError::Text(TextError::Aborted))));
}

#[test]
fn a_wait_ends_when_the_caller_cancels() {
    let cancel = Cancellation::new();
    let other = cancel.clone();
    let started = std::time::Instant::now();
    let thread = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(30));
        other.cancel();
    });
    assert!(wait(Duration::from_secs(5), &cancel));
    assert!(started.elapsed() < Duration::from_secs(2));
    thread.join().unwrap();
}

const FIXTURE: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/fixtures/fn3-agent-runtime/retry-policy-node.json"));

#[test]
fn every_frozen_failure_has_the_same_class_and_decision() {
    let fixture: serde_json::Value = serde_json::from_str(FIXTURE).unwrap();
    for row in fixture["classes"].as_array().unwrap() {
        let shape = &row["shape"];
        let class = classify(&Shape {
            aborted: shape["kind"] == "abort",
            quota: shape["kind"] == "quota",
            failure_class: shape["failureClass"].as_str(),
            syntax: shape["kind"] == "syntax",
            message: shape["message"].as_str().unwrap_or_default(),
        });
        assert_eq!(class.name(), row["failureClass"], "{row}");
    }
    for row in fixture["decisions"].as_array().unwrap() {
        let (retry, max, delay) = decision(FailureClass::named(row["failureClass"].as_str().unwrap()).unwrap());
        assert_eq!(serde_json::json!({"retry": retry, "maxRetries": max, "delayMs": delay}), row["decision"], "{row}");
    }
}

#[test]
fn every_frozen_run_makes_the_same_attempts_and_ends_the_same() {
    use crate::text_models::{ProviderFailure, SubscriptionQuota};
    let fixture: serde_json::Value = serde_json::from_str(FIXTURE).unwrap();
    let failure = |shape: &serde_json::Value| {
        let message = shape["message"].as_str().unwrap_or_default().to_owned();
        match shape["kind"].as_str().unwrap() {
            "abort" => RouteError::Text(TextError::Aborted),
            "quota" => RouteError::Quota(SubscriptionQuota { provider: "anthropic-cli", model_id: "m".into(), auth_route: "subscription", reset_at: None, rate_limit_type: None }),
            _ if shape["retryable"] == false => {
                let failure_class = classify(&Shape { aborted: false, quota: false, failure_class: None, syntax: false, message: &message }).name();
                RouteError::Provider(ProviderFailure { name: "Error", message, code: "", status: None, failure_class, retryable: false, provider_id: None, cause_code: None })
            }
            _ => RouteError::Text(TextError::Code(message)),
        }
    };
    for row in fixture["runs"].as_array().unwrap() {
        let (mut attempts, waited) = (0, RefCell::new(0));
        let outcome = with_retry(&Cancellation::new(), &|| row["committed"] == false, &|_, _| { *waited.borrow_mut() += 1; false }, || {
            attempts += 1;
            if attempts <= row["fails"].as_u64().unwrap() { Err(failure(&row["shape"])) } else { Ok("answer") }
        });
        assert_eq!(attempts, row["attempts"], "{row}");
        assert_eq!(*waited.borrow(), attempts - 1, "one wait before each new attempt: {row}");
        match outcome {
            Ok(text) => assert_eq!(row["outcome"]["ok"], text, "{row}"),
            Err(RouteError::Text(TextError::Aborted)) => assert_eq!(row["outcome"]["error"]["name"], "AbortError", "{row}"),
            Err(RouteError::Quota(_)) => assert_eq!(row["shape"]["kind"], "quota", "{row}"),
            Err(error) => assert_eq!(row["outcome"]["error"]["message"], error.message(), "{row}"),
        }
    }
}

#[test]
fn stop_during_a_failed_attempt_neither_waits_nor_retries() {
    for message in ["429 rate limit", "503 service unavailable"] {
        let cancel = Cancellation::new();
        let attempts = RefCell::new(0);
        let result: Result<(), _> = with_retry(&cancel, &|| true, &|_, _| panic!("no wait after Stop"), || {
            *attempts.borrow_mut() += 1;
            cancel.cancel();
            Err(RouteError::Text(TextError::Code(message.into())))
        });
        assert!(matches!(result, Err(RouteError::Text(TextError::Aborted))), "{message}");
        assert_eq!(*attempts.borrow(), 1, "{message}");
    }
}
