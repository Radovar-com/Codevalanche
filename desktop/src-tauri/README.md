# codevalanche-desktop-shell
Implementează shell-ul Tauri: ferestre, pornire, proxy local autentificat și meniu.
Intrare publică: `desktop/src-tauri/src/lib.rs`, `desktop/src-tauri/src/main.rs`.
Manifest: `desktop/src-tauri/Cargo.toml`.
Workspace: `desktop/src-tauri/Cargo.toml`.
Folosit de: consumatori externi crate-urilor Rust.
Integrare: `scripts/ci/tests/rust-policy.test.mjs`, `scripts/codevalanche-desktop-source-identity.mjs`.
Dependențe locale: `codevalanche-process-supervisor`.
Teste: 1438 atribute Rust detectate; `cargo test --locked --manifest-path desktop/src-tauri/Cargo.toml`.
Verificare structură și licențe: `npm run verifica:schimbarea -- --suita rust:policy` din rădăcina repository-ului.
