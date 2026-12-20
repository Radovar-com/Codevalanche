# codevalanche-automation-delivery
Aplică programarea și livrarea automatizărilor, inclusiv calculele de fus orar.
Intrare publică: `desktop/native/rust/codevalanche-automation-delivery/src/lib.rs`, `desktop/native/rust/codevalanche-automation-delivery/src/main.rs`.
Manifest: `desktop/native/rust/codevalanche-automation-delivery/Cargo.toml`.
Workspace: `desktop/native/rust/Cargo.toml`.
Folosit de: consumatori externi crate-urilor Rust.
Integrare: `scripts/ci/local-ci-steps.mjs`, `scripts/contracts/wire-constants-profile.mjs`.
Dependențe locale: niciuna.
Teste: 50 atribute Rust detectate; `cargo test --locked --manifest-path desktop/native/rust/Cargo.toml`.
Verificare structură și licențe: `npm run verifica:schimbarea -- --suita rust:policy` din rădăcina repository-ului.
