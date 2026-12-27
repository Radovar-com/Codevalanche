//! What GET /api/codevalanche/accounts shows. The account service's overview is
//! read into these fields: one it no longer sends refuses the whole reply, one
//! it adds is left out. The native overview has no connected application entries
//! today.
use serde::{Deserialize, Serialize};

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountPerson {
    pub id: String,
    pub email: Option<String>,
    pub display_name: String,
    pub bio: String,
    pub email_verified: bool,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AccountStanding {
    Active,
    Suspended,
    DeletionPending,
    Deleted,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionAssurance {
    Aal1,
    Aal2,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SignedPrincipal {
    pub user_id: String,
    pub session_id: String,
    pub client_id: Option<String>,
    pub aal: SessionAssurance,
    pub mfa_verified_at: Option<String>,
    pub email_verified: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountAllowance {
    pub enabled: bool,
    pub max_hosts: u64,
    pub max_controllers: u64,
    pub max_concurrent_runs: u64,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountTerms {
    pub status: AccountStanding,
    pub suspended_until: Option<String>,
    pub policy_version: u64,
    pub limits: AccountAllowance,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkedMethod {
    pub id: String,
    pub provider: String,
    pub created_at: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SignedSession {
    pub id: String,
    pub created_at: Option<String>,
    pub last_seen_at: Option<String>,
    pub user_agent: Option<String>,
    pub current: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DeletionPhase {
    Pending,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlannedDeletion {
    pub scheduled_for: String,
    pub status: DeletionPhase,
}

/// The part of the service's overview that reaches the page as it was sent.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountFacts {
    pub principal: SignedPrincipal,
    pub policy: AccountTerms,
    pub sign_in_methods: Vec<LinkedMethod>,
    pub sessions: Vec<SignedSession>,
    pub deletion: Option<PlannedDeletion>,
    pub analytics_consent: bool,
    pub consent_generation: Option<u64>,
}

#[derive(Deserialize)]
pub struct ServiceOverview {
    pub user: AccountPerson,
    #[serde(flatten)]
    pub facts: AccountFacts,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountHolder {
    #[serde(flatten)]
    pub profile: AccountPerson,
    pub status: AccountStanding,
    pub created_at: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SignedDevice {
    pub id: String,
    pub display_name: String,
    pub started_at: Option<String>,
    pub last_seen_at: Option<String>,
    pub current: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplicationLabel {
    pub id: String,
    pub display_name: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountOverview {
    pub ok: bool,
    pub backend: &'static str,
    pub user: AccountHolder,
    #[serde(flatten)]
    pub facts: AccountFacts,
    pub devices: Vec<SignedDevice>,
    pub connected_applications: Vec<ApplicationLabel>,
    pub manage_url: Option<&'static str>,
}

/// The only account service the engine speaks to.
pub const BACKEND: &str = "supabase";

impl ServiceOverview {
    pub fn shown(self, manage_url: Option<&'static str>) -> AccountOverview {
        let devices = self.facts.sessions.iter().map(SignedSession::device).collect();
        AccountOverview {
            ok: true,
            backend: BACKEND,
            user: AccountHolder {
                profile: self.user,
                status: self.facts.policy.status,
                created_at: None,
            },
            facts: self.facts,
            devices,
            connected_applications: Vec::new(),
            manage_url,
        }
    }
}

impl SignedSession {
    fn device(&self) -> SignedDevice {
        SignedDevice {
            id: self.id.clone(),
            display_name: self
                .user_agent
                .clone()
                .filter(|name| !name.is_empty())
                .unwrap_or_else(|| "Unknown device".into()),
            started_at: self.created_at.clone(),
            last_seen_at: self.last_seen_at.clone(),
            current: self.current,
        }
    }
}
