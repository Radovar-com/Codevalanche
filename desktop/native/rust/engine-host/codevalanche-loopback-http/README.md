# codevalanche-loopback-http
Oferă primitive HTTP locale folosite de hostul motorului: poarta de acces, dovada de identitate a motorului (provocare HMAC pe un port local) și proprietarul unui port (PID).
Intrare publică: `desktop/native/rust/engine-host/codevalanche-loopback-http/src/lib.rs`.
Manifest: `desktop/native/rust/engine-host/codevalanche-loopback-http/Cargo.toml`.
Workspace: `desktop/native/rust/engine-host/Cargo.toml`.
Folosit de: `codevalanche-engine-control`, `codevalanche-engine-host`, `codevalanche-agent-runtime`, `codevalanche-deepseek-launcher`, `codevalanche-conversations`, `codevalanche-desktop-shell`.
Integrare: `tests/helpers/rustSatelliteRegistry.mts`.
Dependențe locale: `codevalanche-sha256`.
Teste: 7 atribute Rust detectate; `cargo test --locked --manifest-path desktop/native/rust/engine-host/Cargo.toml`.
Verificare structură și licențe: `npm run verifica:schimbarea -- --suita rust:policy` din rădăcina repository-ului.
