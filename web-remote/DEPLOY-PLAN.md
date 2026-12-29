# Web remote integration

The browser client, the relay and the identity adapter are separate components.
The account service is external. For local work, use test accounts and an
isolated relay. The browser build needs public origins and a publishable
client key. Keep server secrets, local profiles and session data out of the
static files.

The desktop asks the account service again for every browser it admits. Run
`cargo test --locked -p codevalanche-phone-bridge --test web_remote_account` in
`desktop/native/rust` to test these decisions with a simulated account service.
The tests make no deployments.

See the [threat model](THREAT-MODEL.md) for pairing, revocation and trust
boundaries. Review the built client, relay configuration, account integration
and device permissions before enabling a public deployment.
