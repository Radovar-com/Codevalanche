# codevalanche-share-lease-addon
Expune prin Node-API contractele native pentru lease-uri partajate.
Intrare publică: `desktop/native/rust/codevalanche-share-lease-addon/src/lib.rs`.
Manifest: `desktop/native/rust/codevalanche-share-lease-addon/Cargo.toml`.
Workspace: `desktop/native/rust/Cargo.toml`.
Folosit de: consumatori externi crate-urilor Rust.
Integrare: `scripts/prepare-codevalanche-kernel-host-package.mjs`, `tests/helpers/rustSatelliteRegistry.mts`.
Dependențe locale: `codevalanche-host-api`, `codevalanche-process-birth`, `codevalanche-sha256`.
Teste: 6 atribute Rust detectate; `cargo test --locked --manifest-path desktop/native/rust/Cargo.toml`.
Verificare structură și licențe: `npm run verifica:schimbarea -- --suita rust:policy` din rădăcina repository-ului.
