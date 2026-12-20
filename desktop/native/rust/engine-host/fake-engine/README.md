# fake-engine
Simulează un motor pentru verificarea deterministă a hostului, fără model real.
Intrare publică: `desktop/native/rust/engine-host/fake-engine/src/main.rs`.
Manifest: `desktop/native/rust/engine-host/fake-engine/Cargo.toml`.
Workspace: `desktop/native/rust/engine-host/Cargo.toml`.
Folosit de: consumatori externi crate-urilor Rust.
Integrare: `scripts/r300-coverage-rebaseline.mjs`, `scripts/r300-sloc-census.mjs`.
Dependențe locale: niciuna.
Teste: 0 atribute Rust detectate; `cargo test --locked --manifest-path desktop/native/rust/engine-host/Cargo.toml`.
Verificare structură și licențe: `npm run verifica:schimbarea -- --suita rust:policy` din rădăcina repository-ului.
