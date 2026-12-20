//! The application-owned session selected by a verified primary Codex reconnect.
use super::{
    codex_home,
    profiles::{self, Provider},
};
use crate::{
    configured::{authentication, fsx, identity},
    storage, Context,
};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use uuid::Uuid;

fn root(ctx: &Context) -> PathBuf {
    ctx.user_data.join("providers").join("codex-reconnect")
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum Home {
    Login(String),
    Profile(String),
}

impl Home {
    fn path(&self, ctx: &Context) -> Option<PathBuf> {
        match self {
            Self::Login(id) if Uuid::parse_str(id).is_ok_and(|uuid| uuid.to_string() == *id) => {
                Some(root(ctx).join(id))
            }
            Self::Profile(id) if profiles::valid_id(id) => Some(Provider::Codex.root(ctx).join(id)),
            _ => None,
        }
    }
}

#[derive(Deserialize, Serialize)]
struct Selection {
    connection_id: String,
    home: Home,
    verified_account: String,
    #[serde(default)]
    inventory_pending: bool,
}

fn read_selection(ctx: &Context) -> Option<(Selection, PathBuf)> {
    let directory = root(ctx);
    codex_home::validate_write_home(&ctx.user_data, &directory).ok()?;
    let bytes = storage::read_bytes(&directory.join("selected.json"), 2048).ok()??;
    let selection: Selection = serde_json::from_slice(&bytes).ok()?;
    let env = identity::Env::new(ctx.env("CODEVALANCHE_DESKTOP_USER_DATA_DIR"));
    if identity::read_slot(&env, "codex-primary").as_deref() != Some(&selection.connection_id) {
        return None;
    }
    let home = selection.home.path(ctx)?;
    codex_home::validate_write_home(&ctx.user_data, &home).ok()?;
    fsx::real_directory(&home).then_some((selection, home))
}

fn account_key(subject: &str) -> String {
    profiles::connection_id(Provider::Codex.driver(), subject)
}

fn verified_selection(ctx: &Context) -> Option<(Selection, PathBuf)> {
    let (selection, home) = read_selection(ctx)?;
    let (_, subject) = authentication::codex_auth(ctx, &home)??;
    (selection.verified_account == account_key(&subject)).then_some((selection, home))
}

#[cfg(feature = "local-ai")]
fn write_selection(ctx: &Context, selection: &Selection) -> bool {
    let directory = root(ctx);
    codex_home::validate_write_home(&ctx.user_data, &directory).is_ok()
        && serde_json::to_value(selection).is_ok_and(|value| {
            storage::write_json_atomic(&directory.join("selected.json"), &value).is_ok()
        })
}

pub(super) fn selected(ctx: &Context) -> Option<PathBuf> {
    verified_selection(ctx).map(|(_, home)| home)
}

/// Verify the subject from the authority's own read, including when a launch
/// explicitly names the recovered home or a profile changes during selection.
pub(crate) fn matches_primary_subject(ctx: &Context, home: &Path, subject: &str) -> bool {
    read_selection(ctx).is_none_or(|(selection, selected)| {
        codex_home::comparable_path(&codex_home::lexical(home))
            != codex_home::comparable_path(&codex_home::lexical(&selected))
            || selection.verified_account == account_key(subject)
    })
}

#[cfg(feature = "local-ai")]
pub(crate) struct Candidate {
    destination: Home,
    pub home: PathBuf,
    reconciling: bool,
}

#[cfg(feature = "local-ai")]
impl Candidate {
    pub fn select(ctx: &Context, original: &Path, subject: &str) -> Option<Self> {
        let saved_profiles = Provider::Codex.root(ctx);
        let saved = codex_home::write_home_for_account(ctx, original, |account| account == subject)
            .ok()
            .and_then(|path| {
                let id = path.strip_prefix(&saved_profiles).ok()?.to_str()?;
                profiles::valid_id(id).then(|| Home::Profile(id.to_owned()))
            });
        match saved {
            Some(destination) => Self::prepare(ctx, destination),
            None => Self::fresh(ctx),
        }
    }

    pub fn fresh(ctx: &Context) -> Option<Self> {
        Self::prepare(ctx, Home::Login(Uuid::new_v4().to_string()))
    }

    fn prepare(ctx: &Context, destination: Home) -> Option<Self> {
        let home = destination.path(ctx)?;
        super::process::validate_codex_auxiliary_home(&ctx.user_data, &home).ok()?;
        Some(Self {
            destination,
            home,
            reconciling: false,
        })
    }

    pub fn for_selected_reconnect(ctx: &Context, active: &Path) -> Result<Option<Self>, ()> {
        let Some((selection, home)) = verified_selection(ctx).filter(|(_, home)| home == active)
        else {
            return Ok(None);
        };
        if selection.inventory_pending {
            return Ok(Some(Self {
                destination: selection.home,
                home,
                reconciling: true,
            }));
        }
        // Reauthenticate through the native CLI without replacing the current
        // session's credentials before the new login proves the same account.
        Self::fresh(ctx).map(Some).ok_or(())
    }

    pub fn reuses_login(&self) -> bool {
        self.reconciling || matches!(self.destination, Home::Profile(_))
    }

    pub fn publish(&self, ctx: &Context, connection_id: &str, subject: &str) -> bool {
        if self.reconciling {
            return verified_selection(ctx)
                .is_some_and(|(selection, home)| selection.inventory_pending && home == self.home);
        }
        write_selection(
            ctx,
            &Selection {
                connection_id: connection_id.to_owned(),
                home: self.destination.clone(),
                verified_account: account_key(subject),
                inventory_pending: true,
            },
        )
    }

    pub fn confirm_inventory(&self, ctx: &Context) -> bool {
        let Some((mut selection, home)) = verified_selection(ctx) else {
            return false;
        };
        if !selection.inventory_pending || home != self.home {
            return false;
        }
        selection.inventory_pending = false;
        write_selection(ctx, &selection)
    }
}
