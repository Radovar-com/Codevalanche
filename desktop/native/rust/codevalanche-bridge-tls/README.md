# codevalanche-bridge-tls
Generează și gestionează materialul TLS al bridge-ului local.
Intrare publică: `desktop/native/rust/codevalanche-bridge-tls/src/lib.rs`, `desktop/native/rust/codevalanche-bridge-tls/src/main.rs`.
Manifest: `desktop/native/rust/codevalanche-bridge-tls/Cargo.toml`.
Workspace: `desktop/native/rust/Cargo.toml`.
Folosit de: consumatori externi crate-urilor Rust.
Integrare: `scripts/build-codevalanche-desktop-tauri-windows.mjs`, `scripts/ci/local-ci-steps.mjs`.
Dependențe locale: niciuna.
Teste: 14 atribute Rust detectate; `cargo test --locked --manifest-path desktop/native/rust/Cargo.toml`.
Verificare structură și licențe: `npm run verifica:schimbarea -- --suita rust:policy` din rădăcina repository-ului.
