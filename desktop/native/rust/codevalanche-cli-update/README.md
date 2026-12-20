# codevalanche-cli-update
Rezolvă și verifică actualizările CLI cu integritate SHA-256 și semnături.
Intrare publică: `desktop/native/rust/codevalanche-cli-update/src/main.rs`.
Manifest: `desktop/native/rust/codevalanche-cli-update/Cargo.toml`.
Workspace: `desktop/native/rust/Cargo.toml`.
Folosit de: consumatori externi crate-urilor Rust.
Integrare: `scripts/build-codevalanche-desktop-tauri-windows.mjs`, `scripts/ci/local-ci-steps.mjs`.
Dependențe locale: `codevalanche-sha256`.
Teste: 92 atribute Rust detectate; `cargo test --locked --manifest-path desktop/native/rust/Cargo.toml`.
Verificare structură și licențe: `npm run verifica:schimbarea -- --suita rust:policy` din rădăcina repository-ului.
