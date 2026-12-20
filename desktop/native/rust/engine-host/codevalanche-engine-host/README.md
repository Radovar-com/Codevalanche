# codevalanche-engine-host
Expune motorul local prin procesul host și protocolul său HTTP.
Intrare publică: `desktop/native/rust/engine-host/codevalanche-engine-host/src/main.rs`.
Manifest: `desktop/native/rust/engine-host/codevalanche-engine-host/Cargo.toml`.
Workspace: `desktop/native/rust/engine-host/Cargo.toml`.
Folosit de: consumatori externi crate-urilor Rust.
Integrare: `scripts/build-codevalanche-desktop-tauri-windows.mjs`, `scripts/contracts/wire-constants-profile.mjs`.
Dependențe locale: `codevalanche-engine-control`, `codevalanche-loopback-http`, `codevalanche-sha256`.
Teste: 123 atribute Rust detectate; `cargo test --locked --manifest-path desktop/native/rust/engine-host/Cargo.toml`.
Verificare structură și licențe: `npm run verifica:schimbarea -- --suita rust:policy` din rădăcina repository-ului.
