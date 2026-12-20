# codevalanche-host-api
Definește vocabularul versionat al cererilor și răspunsurilor hostului nativ.
Intrare publică: `desktop/native/rust/kernel/codevalanche-host-api/src/lib.rs`.
Manifest: `desktop/native/rust/kernel/codevalanche-host-api/Cargo.toml`.
Workspace: `desktop/native/rust/kernel/Cargo.toml`.
Folosit de: `codevalanche-host-runtime`, `codevalanche-native-host`, `codevalanche-share-lease-addon`.
Integrare: `scripts/contracts/generate-host-api-contracts.mjs`, `tests/helpers/rustSatelliteRegistry.mts`.
Dependențe locale: niciuna.
Teste: 47 atribute Rust detectate; `cargo test --locked --manifest-path desktop/native/rust/kernel/Cargo.toml`.
Verificare structură și licențe: `npm run verifica:schimbarea -- --suita rust:policy` din rădăcina repository-ului.
