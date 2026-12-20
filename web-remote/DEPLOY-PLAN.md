# Web remote integration

The browser client, the relay and the identity adapter are separate components.
The account service is external. For local work, use test accounts and an
isolated relay. The browser build needs public origins and a publishable
client key. Keep server secrets, local profiles and session data out of the
static files.

The adapter in [edgeIdentityAction.mjs](server/edgeIdentityAction.mjs) accepts
a server-verified identity and session context. Run
`node --test tests/web-remote-edge.test.mjs` at the repository root to test
its decisions with a simulated account service. The tests make no deployments.

See the [threat model](THREAT-MODEL.md) for pairing, revocation and trust
boundaries. Review the built client, relay configuration, account integration
and device permissions before enabling a public deployment.
