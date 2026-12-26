//! Shared Git failure status, availability and identity details.
use super::{ProjectsError, json};

pub(super) fn error(code: &str, detail: impl AsRef<str>) -> ProjectsError {
    ProjectsError::new(
        if [
            "repository_not_initialized",
            "inside_another_repository",
            "status_stale",
            "hunk_stale",
            "path_through_link",
            "path_check_failed",
        ]
        .contains(&code)
        {
            409
        } else {
            400
        },
        code,
        if code == "inside_another_repository" {
            detail.as_ref().to_owned()
        } else {
            format!("codevalanche_workspace_git_{code}: {}", detail.as_ref())
        },
    )
}
pub(super) fn availability_error(code: &str, detail: impl AsRef<str>) -> ProjectsError {
    let mut error = error(code, detail);
    error.status = if code == "git_not_installed" {
        400
    } else {
        409
    };
    error
}
pub(super) fn identity_refusal(missing: Vec<String>) -> ProjectsError {
    ProjectsError::new(
        409,
        "git_identity_missing",
        format!(
            "Configure {} in Git before committing. No commit was created.",
            missing.join(" and ")
        ),
    )
    .with_details(json!({"missingIdentityFields":missing}))
}

pub(super) fn version_refusal(stdout: &str, re: &regex::Regex) -> ProjectsError {
    let installed = re
        .captures(stdout)
        .map(|c| {
            format!(
                "{}.{}.{}",
                &c[1],
                &c[2],
                c.get(3).map(|v| v.as_str()).unwrap_or("0")
            )
        })
        .unwrap_or_else(|| "unknown".into());
    ProjectsError::new(409,"git_version_unsupported",format!("Git 2.25.0 or later is required. Installed version: {installed}. Update Git and try again.")).with_details(json!({"installedVersion":installed,"minimumVersion":"2.25.0"}))
}

pub(super) fn filter_refusal(names: &[String], re: &regex::Regex) -> ProjectsError {
    let mut drivers = vec![];
    for name in names {
        let driver = re
            .captures(name)
            .map(|c| c[1].to_owned())
            .unwrap_or_else(|| name.clone());
        if !drivers.contains(&driver) {
            drivers.push(driver);
        }
    }
    let message=format!("This repository requires Git filters ({}). Codevalanche cannot run these filters safely. Use your Git client for this operation.",drivers.join(", "));
    ProjectsError::new(409,"external_filter_blocked",&message).with_details(json!({"detail":format!("codevalanche_git_external_filter_blocked:{}\n{message}",names.join(","))}))
}
