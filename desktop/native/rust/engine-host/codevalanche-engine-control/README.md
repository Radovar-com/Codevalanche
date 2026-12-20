# codevalanche-engine-control
Coordonează motorul local, planul de încărcare și ciclul său de viață.
Intrare publică: `desktop/native/rust/engine-host/codevalanche-engine-control/src/lib.rs`, `desktop/native/rust/engine-host/codevalanche-engine-control/src/main.rs`.
Manifest: `desktop/native/rust/engine-host/codevalanche-engine-control/Cargo.toml`.
Workspace: `desktop/native/rust/engine-host/Cargo.toml`.
Folosit de: `codevalanche-engine-host`.
Integrare: `scripts/build-codevalanche-desktop-tauri-windows.mjs`.
Dependențe locale: `codevalanche-loopback-http`, `codevalanche-sha256`.
Teste: 364 atribute Rust detectate; `cargo test --locked --manifest-path desktop/native/rust/engine-host/Cargo.toml`.
Verificare structură și licențe: `npm run verifica:schimbarea -- --suita rust:policy` din rădăcina repository-ului.
