# Application static pages

This native workspace member owns immutable HTML/Flight/assets from
`desktop/studio-static`. `StaticStudio` preserves the Astra 129 adapter name so
the existing authenticated proxy and evidence host can consume it directly.
No API routing, domain logic or application startup is owned here.

The manifest remains schema 1 with the original entrypoint. Only the seven
application routes and the exported 404 may become documents. Every file is
verified when loading and again on each request; missing Flight data returns
503 without waking a Next server. The shared CSP template is consumed directly
from its existing authority, with exact inline hashes replacing nonces.

`set_quick_ask_enabled` accepts the native signed-feature owner's current
decision. It can change while running, preserving the original page's live
kill-switch contract. Wiring that authority into a Node-free installed startup
belongs to the later integration, rather than reading another domain's data
from this crate.

The account surface is selected from the same public backend configuration at
export time. Changing that configuration requires regenerating the artifact.
Browser-remote and the OIDC callback are not static application pages.
