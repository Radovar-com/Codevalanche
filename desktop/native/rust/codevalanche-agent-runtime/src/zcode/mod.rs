//! L5e: ZCode runs on the person's own install. Ported from
//! `zcodeCliExternalAgentProvider.ts`, `zcodeSubscriptionProtocolClient.ts`,
//! `zcodeSubscriptionContract.ts`, `zcodeSubscriptionRuntime.ts` and
//! `codevalancheDesktopZCodeSessionStore.ts`. The app-server is started on
//! ZCode's own Electron runtime (`ELECTRON_RUN_AS_NODE=1`), else the person's
//! `node`; the desktop never ships or downloads either.
pub mod admission;
pub mod contract;
pub mod install;
pub mod program;
pub mod protocol;
pub mod session;
