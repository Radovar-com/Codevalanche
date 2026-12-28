// Explicit list shared with the development zip packager. Only immutable
// runtime assets are allowed, never tests, local settings or signing files.
macro_rules! assets {
    ($($name:literal),+ $(,)?) => {
        &[$(($name, include_bytes!(concat!("../../../../browser-extension/", $name)) as &[u8])),+]
    };
}
pub(super) const EXTENSION: &[(&str, &[u8])] = assets!(
    "actions.js",
    "browser.js",
    "cdp.js",
    "consent.js",
    "icon-128.png",
    "icon-16.png",
    "icon-32.png",
    "icon-48.png",
    "manifest.json",
    "mark.js",
    "page.js",
    "policy.js",
    "popup.css",
    "popup.html",
    "popup.js",
    "service-worker.js",
    "wire.js",
    "_locales/en/messages.json",
    "_locales/ro/messages.json",
);
