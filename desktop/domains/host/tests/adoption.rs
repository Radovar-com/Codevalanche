use codevalanche_desktop_host_domain::adoption::*;
use serde_json::{json, Value};
use std::sync::Mutex;
struct Projects(Mutex<Vec<String>>);
impl AdoptionAuthority for Projects {
    fn describe(&self, identity: &AdoptionIdentity) -> Result<Value, ()> {
        self.0.lock().unwrap().push(identity.tenant_id.clone());
        Ok(json!({"workspaceCount":2,"conversationCount":3,"offered":true}))
    }
    fn inventory(&self, _: &AdoptionIdentity) -> Result<AdoptionInventory, ()> {
        Ok(AdoptionInventory {
            claimable_count: 1,
            unclaimable: vec![],
        })
    }
    fn adopt(&self, identity: &AdoptionIdentity) -> Result<Value, ()> {
        self.0.lock().unwrap().push(identity.tenant_id.clone());
        Ok(json!({"adopted":2}))
    }
    fn resume(&self, _: &AdoptionIdentity) -> Result<Value, ()> {
        Ok(json!({"resumed":1}))
    }
}
#[test]
fn adoption_never_uses_a_tenant_named_by_the_request() {
    let projects = Projects(Mutex::new(vec![]));
    let identity = AdoptionIdentity {
        source: "supabase-account".into(),
        tenant_id: "acct-0123456789abcdef".into(),
        user_id: "user".into(),
    };
    let reply = handle(
        &projects,
        Some(&identity),
        "POST",
        r#"{"action":"adopt","tenantId":"someone-else"}"#,
    )
    .unwrap();
    assert_eq!(reply.body, json!({"ok":true,"adopted":2}));
    assert_eq!(
        *projects.0.lock().unwrap(),
        vec![identity.tenant_id.clone()]
    );
    let reply = handle(&projects, Some(&identity), "GET", "").unwrap();
    assert_eq!(
        reply.body,
        json!({"ok":true,"workspaceCount":2,"conversationCount":3,"offered":true,"pendingLedgerRecoveryCount":1})
    );
}
#[test]
fn guest_offer_is_empty_and_post_is_refused_before_project_access() {
    let projects = Projects(Mutex::new(vec![]));
    let identity = AdoptionIdentity {
        source: "local-owner".into(),
        tenant_id: "local-dev".into(),
        user_id: "guest".into(),
    };
    assert_eq!(
        handle(&projects, Some(&identity), "GET", "").unwrap().body,
        json!({"ok":true,"workspaceCount":0,"conversationCount":0,"offered":false})
    );
    assert_eq!(
        handle(&projects, Some(&identity), "POST", r#"{"action":"adopt"}"#)
            .unwrap()
            .status,
        403
    );
    assert!(projects.0.lock().unwrap().is_empty());
}
