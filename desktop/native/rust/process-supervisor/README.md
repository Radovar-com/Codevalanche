# codevalanche-process-supervisor
Supraveghează procesele Windows și limitele lor de viață prin Job Objects.
Intrare publică: `desktop/native/rust/process-supervisor/src/lib.rs`, `desktop/native/rust/process-supervisor/src/main.rs`.
Manifest: `desktop/native/rust/process-supervisor/Cargo.toml`.
Workspace: `desktop/native/rust/Cargo.toml`.
Folosit de: `codevalanche-cli-discovery`, `codevalanche-desktop-shell`.
Integrare: `scripts/build-codevalanche-desktop-tauri-windows.mjs`, `scripts/build-codevalanche-process-supervisor-rust.mjs`.
Dependențe locale: niciuna.
Teste: 6 atribute Rust detectate; `cargo test --locked --manifest-path desktop/native/rust/Cargo.toml`.
Verificare structură și licențe: `npm run verifica:schimbarea -- --suita rust:policy` din rădăcina repository-ului.
