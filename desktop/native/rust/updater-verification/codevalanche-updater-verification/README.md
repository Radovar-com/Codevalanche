# codevalanche-updater-verification
Verifică integritatea și încrederea în artefactele de actualizare.
Intrare publică: `desktop/native/rust/updater-verification/codevalanche-updater-verification/src/lib.rs`, `desktop/native/rust/updater-verification/codevalanche-updater-verification/src/main.rs`.
Manifest: `desktop/native/rust/updater-verification/codevalanche-updater-verification/Cargo.toml`.
Workspace: `desktop/native/rust/updater-verification/Cargo.toml`.
Folosit de: consumatori externi crate-urilor Rust.
Integrare: `scripts/codevalanche-desktop-satellite-pins.mjs`, `scripts/codevalanche-tauri-update-rehearsal.mjs`.
Dependențe locale: `codevalanche-sha256`.
Teste: 57 atribute Rust detectate; `cargo test --locked --manifest-path desktop/native/rust/updater-verification/Cargo.toml`.
Verificare structură și licențe: `npm run verifica:schimbarea -- --suita rust:policy` din rădăcina repository-ului.
