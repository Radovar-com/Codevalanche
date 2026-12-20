//! Writes the synthetic test profile (execution 36, worker C) through the product routes:
//! `profil_sintetic <creator-desktop folder> [tenant] [owner]`. The folder takes the layout of
//! `%APPDATA%\creator-desktop`: `.creator-workspaces\<tenant>\<project>\.creator\...`. It refuses a
//! folder that already holds projects, so a real profile is never written over. It prints the ids
//! and what a person sees (project, project model, task, task model, draft) as JSON.

#[path = "../tests/support/profil.rs"]
mod profil;

use std::path::PathBuf;

fn main() {
    let mut args = std::env::args().skip(1);
    let Some(out) = args.next().map(PathBuf::from) else {
        eprintln!("usage: profil_sintetic <creator-desktop folder> [tenant] [owner]");
        std::process::exit(2);
    };
    let tenant = args.next().unwrap_or_else(|| profil::TENANT.into());
    let owner = args.next().unwrap_or_else(|| profil::OWNER.into());
    let projects = out.join(".creator-workspaces");
    if projects.exists() && std::fs::read_dir(&projects).map(|mut d| d.next().is_some()).unwrap_or(true) {
        eprintln!("{} already holds projects; pick an empty folder", projects.display());
        std::process::exit(3);
    }
    std::fs::create_dir_all(&out).expect("the profile folder is created");
    let c = profil::context(&std::path::absolute(&out).unwrap(), &tenant, &owner);
    let ids = profil::generate(&c);
    let seen = profil::snapshot(&c, &ids);
    let receipt = serde_json::json!({
        "profile": out, "tenant": tenant, "owner": owner,
        "workspaceId": ids.workspace, "conversationId": ids.conversation, "seen": seen,
    });
    let text = serde_json::to_string_pretty(&receipt).unwrap();
    codevalanche_projects::fs::write_atomic(&out.join("profil-sintetic.json"), format!("{text}\n").as_bytes())
        .expect("the receipt is written");
    println!("{text}");
}
