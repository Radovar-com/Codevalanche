# codevalanche-process-birth
Identifică momentul nașterii proceselor pentru a distinge reutilizarea PID-urilor.
Intrare publică: `desktop/native/rust/codevalanche-process-birth/src/lib.rs`.
Manifest: `desktop/native/rust/codevalanche-process-birth/Cargo.toml`.
Workspace: `desktop/native/rust/Cargo.toml`.
Folosit de: `codevalanche-native-host`, `codevalanche-share-lease-addon`.
Integrare: `tests/helpers/rustSatelliteRegistry.mts`.
Dependențe locale: niciuna.
Teste: 4 atribute Rust detectate; `cargo test --locked --manifest-path desktop/native/rust/Cargo.toml`.
Verificare structură și licențe: `npm run verifica:schimbarea -- --suita rust:policy` din rădăcina repository-ului.
