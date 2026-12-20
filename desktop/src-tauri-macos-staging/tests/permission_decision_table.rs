//! Exhaustive sweep of the webview permission decision table.
//!
//! Every combination of surface label, permission kind, requesting origin,
//! top-level origin, frame position, user gesture, persisted answer, engine and
//! private-mode flag is enumerated and checked against the security invariants
//! the product depends on. 96,768 cases.
//!
//! The sweep deliberately does NOT re-implement the decision as an oracle — a
//! mirrored oracle proves only that the same mistake was made twice. It asserts
//! the properties instead, plus exact outcome counts derived analytically from
//! the axes (see `expected counts` below), so a rule change that widens the
//! grant surface fails the count even if it satisfies every property.
//!
//! The persisted store used here is deliberately hostile: it answers EVERY
//! subject and EVERY kind with the same stored choice. Any grant that survives
//! that store had to come from the rule table, not from persistence.

use codevalanche_webview_security::origin::canonicalize_origin;
use codevalanche_webview_security::permission::{
    decide, DenyReason, GrantReason, PermissionKind, PermissionOutcome, PermissionPolicy,
    PermissionQuery, PersistedChoice, PersistedLookup, WebviewEngine, MAIN_STUDIO_SUBJECT_KEY,
};
use codevalanche_webview_security::surface::{classify_webview_label, WebviewSurface};

const STUDIO_ORIGIN: &str = "http://127.0.0.1:53412";

/// Answers every lookup with the same choice, whatever the subject or kind.
struct HostileStore(Option<PersistedChoice>);

impl PersistedLookup for HostileStore {
    fn lookup(&self, _subject_key: &str, _kind: PermissionKind) -> Option<PersistedChoice> {
        self.0
    }
}

const LABELS: [&str; 8] = [
    "main-studio",                   // the one Studio surface
    "MAIN-STUDIO",                   // case variant
    "main-studio ",                  // padded
    "",                              // absent
    "user-browser-0123456789abcdef", // a real child
    "user-browser-nothex",           // a malformed child label
    "splash",                        // the splash window
    "devtools",                      // something the shell did not create
];

const REQUESTING_ORIGINS: [&str; 6] = [
    "http://127.0.0.1:53412/studio",      // valid, matches
    "http://127.0.0.1:53412",             // valid, matches
    "http://127.0.0.1:53413",             // valid, different port
    "https://evil.example",               // valid, hostile
    "http://attacker:pw@127.0.0.1:53412", // credentialed -> refused, not stripped
    "",                                   // absent
];

const TOP_LEVEL_ORIGINS: [&str; 3] = [
    "http://127.0.0.1:53412/studio", // matches
    "https://evil.example/page",     // navigated away
    "file:///C:/x",                  // not an origin this product decides on
];

const ENGINES: [WebviewEngine; 2] = [WebviewEngine::WkWebView, WebviewEngine::WebView2];
const PERSISTED: [Option<PersistedChoice>; 3] = [
    None,
    Some(PersistedChoice::Allow),
    Some(PersistedChoice::Block),
];

#[derive(Default)]
struct Counts {
    total: usize,
    grant_persisted_allow: usize,
    grant_parity: usize,
    ask: usize,
    deny: usize,
    deny_by_reason: std::collections::BTreeMap<DenyReason, usize>,
}

fn origin_matches_studio(value: &str) -> bool {
    canonicalize_origin(value).is_some_and(|origin| origin == STUDIO_ORIGIN)
}

#[test]
fn exhaustive_permission_sweep_holds_every_invariant() {
    let policy = PermissionPolicy::new(STUDIO_ORIGIN).expect("policy");
    let mut counts = Counts::default();

    for label in LABELS {
        for kind in PermissionKind::ALL {
            for requesting_origin in REQUESTING_ORIGINS {
                for top_level_origin in TOP_LEVEL_ORIGINS {
                    for is_main_frame in [true, false] {
                        for user_gesture in [true, false] {
                            for persisted in PERSISTED {
                                for engine in ENGINES {
                                    for incognito in [false, true] {
                                        let query = PermissionQuery {
                                            engine,
                                            webview_label: label,
                                            requesting_origin,
                                            top_level_origin,
                                            is_main_frame,
                                            kind,
                                            user_gesture,
                                            incognito,
                                        };
                                        let store = HostileStore(persisted);
                                        let outcome = decide(&policy, &query, &store);

                                        // Determinism: the same question always
                                        // gets the same answer.
                                        assert_eq!(
                                            outcome,
                                            decide(&policy, &query, &store),
                                            "non-deterministic for {query:?}"
                                        );

                                        let context = format!(
                                            "label={label:?} kind={kind:?} req={requesting_origin:?} \
                                             top={top_level_origin:?} main_frame={is_main_frame} \
                                             gesture={user_gesture} persisted={persisted:?} \
                                             engine={engine:?} incognito={incognito}"
                                        );

                                        counts.total += 1;

                                        // 1. A child webview is denied, always,
                                        //    with the reason that names it.
                                        if matches!(
                                            classify_webview_label(label),
                                            WebviewSurface::UserBrowser { .. }
                                        ) {
                                            assert_eq!(
                                                outcome,
                                                PermissionOutcome::Deny(DenyReason::ChildWebview),
                                                "child not denied: {context}"
                                            );
                                        }

                                        // 2. Camera never opens, on any surface,
                                        //    under any stored answer.
                                        if matches!(
                                            kind,
                                            PermissionKind::Camera
                                                | PermissionKind::CameraAndMicrophone
                                        ) {
                                            assert!(
                                                matches!(outcome, PermissionOutcome::Deny(_)),
                                                "camera reachable: {context}"
                                            );
                                        }

                                        match &outcome {
                                            PermissionOutcome::Deny(reason) => {
                                                counts.deny += 1;
                                                *counts
                                                    .deny_by_reason
                                                    .entry(*reason)
                                                    .or_insert(0) += 1;
                                            }
                                            PermissionOutcome::Grant(reason) => {
                                                // 3. Preconditions shared by every
                                                //    non-denial.
                                                assert_eligible(label, is_main_frame, incognito, requesting_origin, top_level_origin, &context);
                                                match reason {
                                                    GrantReason::PersistedUserAllow => {
                                                        assert_eq!(kind, PermissionKind::Microphone, "{context}");
                                                        assert_eq!(persisted, Some(PersistedChoice::Allow), "{context}");
                                                        assert!(user_gesture, "grant without gesture: {context}");
                                                        counts.grant_persisted_allow += 1;
                                                    }
                                                    GrantReason::ParityRule => {
                                                        assert!(
                                                            matches!(
                                                                kind,
                                                                PermissionKind::Notifications
                                                                    | PermissionKind::ClipboardRead
                                                            ),
                                                            "unexpected parity grant: {context}"
                                                        );
                                                        assert_eq!(
                                                            engine,
                                                            WebviewEngine::WebView2,
                                                            "parity grant on the wrong engine: {context}"
                                                        );
                                                        counts.grant_parity += 1;
                                                    }
                                                }
                                            }
                                            PermissionOutcome::AskUser(prompt) => {
                                                assert_eligible(label, is_main_frame, incognito, requesting_origin, top_level_origin, &context);
                                                // 4. Only the microphone ever
                                                //    prompts, only when nothing
                                                //    is stored, and only behind
                                                //    a gesture.
                                                assert_eq!(kind, PermissionKind::Microphone, "{context}");
                                                assert_eq!(persisted, None, "{context}");
                                                assert!(user_gesture, "{context}");
                                                assert_eq!(prompt.subject_key, MAIN_STUDIO_SUBJECT_KEY, "{context}");
                                                assert_eq!(prompt.kind, PermissionKind::Microphone, "{context}");
                                                assert_eq!(prompt.origin, STUDIO_ORIGIN, "{context}");
                                                counts.ask += 1;
                                            }
                                        }

                                        // 5. A blocked answer is honoured for the
                                        //    one kind that can be blocked.
                                        if persisted == Some(PersistedChoice::Block)
                                            && kind == PermissionKind::Microphone
                                            && user_gesture
                                            && label == "main-studio"
                                            && !incognito
                                            && is_main_frame
                                            && origin_matches_studio(requesting_origin)
                                            && origin_matches_studio(top_level_origin)
                                        {
                                            assert_eq!(
                                                outcome,
                                                PermissionOutcome::Deny(
                                                    DenyReason::UserBlockedPersisted
                                                ),
                                                "{context}"
                                            );
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // --- expected counts, derived from the axes, not from a run -------------
    //
    // Axis sizes: 8 labels x 14 kinds x 6 requesting x 3 top-level x 2 frame
    //             x 2 gesture x 3 persisted x 2 engines x 2 incognito = 96,768.
    //
    // A non-denial needs: the studio label (1 of 8), not incognito (1 of 2),
    // the main frame (1 of 2), a requesting origin that is valid AND equal to
    // the bound origin (2 of 6), and a top-level origin that is equal (1 of 3).
    // That leaves 2 surviving (requesting, top-level) positions per
    // (kind, engine, gesture, persisted).
    //
    //  - Microphone is prompt-gated on BOTH engines and needs a gesture:
    //      2 engines x 1 gesture x 1 persisted-value x 2 positions = 4 each for
    //      AskUser (persisted None), Grant/PersistedUserAllow (Allow) and
    //      Deny/UserBlockedPersisted (Block);
    //      without a gesture: 2 x 1 x 3 x 2 = 12 Deny/MissingUserGesture.
    //  - Notifications and ClipboardRead are parity rules routed on WebView2
    //    only: each contributes 1 engine x 2 gestures x 3 persisted x 2
    //    positions = 12 Grant/ParityRule, and the same 12 on WkWebView become
    //    Deny/EngineNotRouted. Two such kinds => 24 and 24.
    assert_eq!(counts.total, 96_768, "axis product changed");
    assert_eq!(counts.ask, 4, "prompt surface changed");
    assert_eq!(
        counts.grant_persisted_allow, 4,
        "microphone grant surface changed"
    );
    assert_eq!(counts.grant_parity, 24, "parity grant surface changed");
    assert_eq!(counts.deny, 96_768 - 4 - 4 - 24);
    assert_eq!(
        counts.deny_by_reason.get(&DenyReason::MissingUserGesture),
        Some(&12)
    );
    assert_eq!(
        counts.deny_by_reason.get(&DenyReason::UserBlockedPersisted),
        Some(&4)
    );
    assert_eq!(
        counts.deny_by_reason.get(&DenyReason::EngineNotRouted),
        Some(&24)
    );

    // Every declared refusal reason is actually reachable: a reason nobody can
    // produce is a rule nobody tested.
    for reason in DenyReason::ALL {
        assert!(
            counts.deny_by_reason.contains_key(&reason),
            "no case produced {reason:?} ({})",
            reason.as_str()
        );
    }
    assert_eq!(
        counts.deny_by_reason.len(),
        DenyReason::ALL.len(),
        "a reason outside DenyReason::ALL was produced"
    );
}

fn assert_eligible(
    label: &str,
    is_main_frame: bool,
    incognito: bool,
    requesting_origin: &str,
    top_level_origin: &str,
    context: &str,
) {
    assert_eq!(label, "main-studio", "non-studio surface reachable: {context}");
    assert!(is_main_frame, "subframe reachable: {context}");
    assert!(!incognito, "private surface reachable: {context}");
    assert!(
        origin_matches_studio(requesting_origin),
        "unbound requesting origin reachable: {context}"
    );
    assert!(
        origin_matches_studio(top_level_origin),
        "unbound top-level origin reachable: {context}"
    );
}

/// The wry 0.55.1 behaviour this table replaces, stated as a test so the
/// regression is named: an unconditional grant would fail every assertion
/// above, and specifically these three.
#[test]
fn the_wry_fail_open_cases_are_all_denied() {
    let policy = PermissionPolicy::new(STUDIO_ORIGIN).expect("policy");
    let permissive = HostileStore(Some(PersistedChoice::Allow));

    // 1. A hostile page inside a user-browser child asking for the microphone.
    assert_eq!(
        decide(
            &policy,
            &PermissionQuery {
                engine: WebviewEngine::WkWebView,
                webview_label: "user-browser-0123456789abcdef",
                requesting_origin: "https://evil.example",
                top_level_origin: "https://evil.example",
                is_main_frame: true,
                kind: PermissionKind::Microphone,
                user_gesture: true,
                incognito: false,
            },
            &permissive
        ),
        PermissionOutcome::Deny(DenyReason::ChildWebview)
    );

    // 2. A cross-origin iframe inside Studio.
    assert_eq!(
        decide(
            &policy,
            &PermissionQuery {
                engine: WebviewEngine::WkWebView,
                webview_label: "main-studio",
                requesting_origin: "https://evil.example",
                top_level_origin: STUDIO_ORIGIN,
                is_main_frame: false,
                kind: PermissionKind::Microphone,
                user_gesture: true,
                incognito: false,
            },
            &permissive
        ),
        PermissionOutcome::Deny(DenyReason::Subframe)
    );

    // 3. The camera, from Studio itself, with a stored allow.
    assert_eq!(
        decide(
            &policy,
            &PermissionQuery {
                engine: WebviewEngine::WkWebView,
                webview_label: "main-studio",
                requesting_origin: STUDIO_ORIGIN,
                top_level_origin: STUDIO_ORIGIN,
                is_main_frame: true,
                kind: PermissionKind::Camera,
                user_gesture: true,
                incognito: false,
            },
            &permissive
        ),
        PermissionOutcome::Deny(DenyReason::NoRule)
    );
}
