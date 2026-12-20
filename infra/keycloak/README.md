# Codevalanche Accounts — local identity infrastructure

Codevalanche Desktop uses a generic OIDC contract. Keycloak is the local identity
provider and PostgreSQL is the local system of record for Codevalanche accounts.
This is not Supabase, nothing is uploaded, and no component is installed as a
Windows service.

The local topology deliberately has two PostgreSQL 16 clusters:

- `127.0.0.1:5432/creator_accounts` — Codevalanche users, identities, tenants,
  memberships, sessions, audit and maintenance outbox;
- `127.0.0.1:5433/keycloak` — Keycloak credentials, email-verification state
  and IdP sessions.

Keeping those stores separate prevents the Keycloak schema owner from receiving
rights over Codevalanche business data and makes a later managed deployment easier.

## Verified Windows path

Run from the repository root:

```powershell
npm run accounts:local:setup
npm run accounts:local:start
```

`accounts:local:setup` is a one-time operation. It:

1. downloads pinned PostgreSQL, Temurin, Keycloak, Mailpit and mkcert artifacts;
2. verifies every artifact against a repository-pinned SHA-256 digest;
3. installs them under `%LOCALAPPDATA%\Codevalanche\AccountsInfra`;
4. generates random local credentials and protects data, secrets and private
   keys with a current-user/SYSTEM/Administrators ACL;
5. initializes and provisions both fresh PostgreSQL clusters;
6. creates a localhost certificate and adds its dedicated local CA to the
   current user's Windows trust store and the portable Java trust store.

The setup does not print credentials, upload data or register services. Because
it adds a local development CA to the trust store, only run it on a trusted
development machine. Windows displays one `Security Warning` that the operator
must review and accept; the setup does not bypass that operating-system
confirmation.

`accounts:local:start` starts the following loopback-only services:

| Service | Address |
| --- | --- |
| Codevalanche Accounts PostgreSQL | `127.0.0.1:5432` |
| Keycloak PostgreSQL | `127.0.0.1:5433` |
| Keycloak OIDC issuer | `https://localhost:8443/realms/creator` |
| Mailpit SMTP | `127.0.0.1:1025` |
| Mailpit verification inbox | `http://127.0.0.1:8025` |

Stop the stack with:

```powershell
npm run accounts:local:stop
```

Start a built Codevalanche Desktop against this stack with:

```powershell
npm run accounts:local:desktop
```

The launcher sets `NODE_USE_SYSTEM_CA=1` before Electron starts and points
`CODEVALANCHE_DESKTOP_ENV_FILE` at the ACL-protected external environment file.
Those launcher variables must not be placed only inside that file because OIDC
discovery starts before the sidecar loads it.

## PostgreSQL contract

The Codevalanche account database has one supported fresh-bootstrap sequence:

1. privileged cluster SQL:
   `db/admin/001_roles_cluster.sql`;
2. privileged database creation:
   `db/admin/001_database_create.sql`;
3. privileged cluster ACL:
   `db/admin/001_database_acl.sql`;
4. connect to `creator_accounts` and run
   `db/admin/001_roles_database.sql`;
5. run the exact migration chain with the `creator_owner` role;
6. reconnect as a direct superuser and run
   `db/admin/003_roles_finalize.sql`;
7. use only `creator_app` at runtime.

`003_roles_finalize.sql` verifies the migration checksums, complete semantic
schema fingerprint, role attributes and privilege allowlists before enabling
runtime login. `db/admin/002_roles_upgrade.sql` intentionally refuses in-place
legacy upgrades; it is not part of a fresh installation.

The wrapper `db/admin/001_roles.sql` exists for interactive `psql` use and asks
for passwords without placing them in process arguments. Never pass plaintext
passwords through `psql -v`, command history or committed environment files.

## Realm import and email verification

The realm import file must remain named `codevalanche-realm.json`, matching its
`"realm": "creator"` value. Keycloak's `--import-realm` creates a missing realm
but does not overwrite an existing one. Realm edits therefore require an
explicit reviewed migration or, for disposable local-only data, a fresh
Keycloak cluster.

Self-registration, unique email addresses, mandatory email verification,
password reset, brute-force protection and a public PKCE S256 desktop client
are enabled. Development verification messages arrive in Mailpit.

A packaged EXE cannot use a plain-HTTP identity provider. The local issuer is
therefore HTTPS even for development; only the RFC 8252 callback receiver uses
dynamic-port loopback HTTP.

## Login theme and realm config versions

The hosted sign-in / registration / reset / verify pages render through the
`codevalanche` login theme in `infra/keycloak/themes/codevalanche`. The Keycloak
starter stages the theme into `KEYCLOAK_HOME\themes` on every start, and the
local-stack starter reconciles the realm to realm-config **version 2**
(login theme + broker reconciliation) through the Keycloak admin API the
next time `npm run accounts:local:start` runs. Within one version the realm
definition file stays frozen by hash; edits require a version bump plus a
matching migration in `scripts/start-codevalanche-accounts-local.ps1`.

The hosted pages also carry a "Skip for now" action. It returns the standard
OAuth `error=access_denied` with `error_description=codevalanche_skip` to the
desktop callback, and Codevalanche Desktop then continues with the same signed
local-owner session an accounts-off install uses. The button renders only
when the page can decode a valid app callback from `client_data`.

## Broker credentials file (recommended)

Instead of exporting environment variables before every start, place the
broker credentials once in an operator-created file next to the generated
secrets:

```text
%LOCALAPPDATA%\Codevalanche\AccountsInfra\secrets\idp-brokers.json
```

```json
{
  "google": { "clientId": "...", "clientSecret": "..." },
  "github": { "clientId": "...", "clientSecret": "..." },
  "apple":  { "clientId": "...", "clientSecret": "..." }
}
```

`accounts:local:start` feeds complete pairs to the Keycloak process (fresh
realm import) and to the realm reconciliation (existing realm). Partial
entries stay inert, a broker without both values remains disabled, and
nothing from the file is printed. Environment variables still win when set.
After editing the file, restart the stack.

## Google brokering (optional)

Create a Google OAuth Web Application client with this redirect URI:

```text
https://localhost:8443/realms/creator/broker/google/endpoint
```

Put the client id/secret in `idp-brokers.json` (or set
`CODEVALANCHE_DEV_GOOGLE_IDP_CLIENT_ID` / `CODEVALANCHE_DEV_GOOGLE_IDP_CLIENT_SECRET`
before starting Keycloak).

Also set `CODEVALANCHE_OIDC_ENABLED_BROKERS=google` in the external Codevalanche Desktop
environment file. The Google secret stays on the Keycloak host and is never
needed by the public desktop client. Google brokering remains disabled unless
both credentials are present.

## GitHub brokering (optional, ~5 minutes)

1. GitHub → Settings → Developer settings → OAuth Apps → **New OAuth App**.
2. Application name: `Codevalanche (local dev)`; Homepage URL:
   `https://localhost:8443`; Authorization callback URL:

   ```text
   https://localhost:8443/realms/creator/broker/github/endpoint
   ```

3. Register, then **Generate a new client secret**.
4. Put both values under `"github"` in `idp-brokers.json` (above) and add
   `github` to `CODEVALANCHE_OIDC_ENABLED_BROKERS` (comma-separated) in the
   external Codevalanche Desktop environment file.
5. Restart the stack (`npm run accounts:local:stop` / `:start`). The GitHub
   button then appears on the hosted pages and, with the env declaration, in
   the desktop landing.

Like Google, the broker stays disabled unless both credentials are present.

## Apple brokering (optional, requires an SPI + Apple Developer account)

Keycloak ships no Sign in with Apple provider. The repo carries everything
except two things only the operator can supply: the Apple credentials and the
provider SPI jar.

1. Apple Developer → Certificates, Identifiers & Profiles:
   - create an **App ID** and a **Services ID** (the Services ID is the
     broker `clientId`, e.g. `com.radovar.codevalanche.web`);
   - enable *Sign in with Apple* on the Services ID with return URL
     `https://localhost:8443/realms/creator/broker/apple/endpoint`
     (Apple requires the domain registered there too);
   - create a **Sign in with Apple key**, download `AuthKey_<KEYID>.p8`.
2. Generate the client secret (an ES256 JWT, valid at most 6 months):

   ```powershell
   node scripts/generate-apple-client-secret.mjs --key AuthKey_KEYID.p8 --team-id <TEAM_ID> --key-id <KEY_ID> --client-id <SERVICES_ID>
   ```

3. Put the Services ID + generated secret under `"apple"` in
   `idp-brokers.json`, and add `apple` to `CODEVALANCHE_OIDC_ENABLED_BROKERS` in
   the desktop environment file.
4. Place an Apple identity-provider SPI jar (community extension
   `apple-identity-provider-keycloak`) in `infra/keycloak/providers/` —
   `start-keycloak-dev.ps1` stages every jar from that directory into
   `KEYCLOAK_HOME\providers` on start. The repository intentionally does not
   vendor the jar; record its source and SHA-256 when adding it.
5. Restart the stack.

The realm import intentionally carries no apple entry: importing an instance
whose SPI is absent could break the hosted login page. The local-stack
migration creates the instance only when both credentials are present, and
reports — without failing the stack — when the SPI is missing. The desktop
and hosted UIs keep the Apple button hidden until the operator declares the
broker enabled.

## Registration password placement

Realm config v3 (recorded owner decision, 2026-08-08) sets
`always_set_password_on_register_form=true` on the registration flow: the
password fields sit directly on the sign-up form, Z.ai-style. Email
verification is still mandatory and account admission still requires a
verified address — only the moment the password is typed moves.

## Manual Keycloak start

`scripts/start-keycloak-dev.ps1` starts an already-provisioned Keycloak over
HTTPS. It requires Java 21, `KEYCLOAK_HOME`, a persistent, separate PostgreSQL
database, bootstrap-admin credentials and trusted PEM certificate/key paths.
It never downloads or installs dependencies and refuses HTTP or Keycloak's
dev-file database.

## Production direction

The portable stack is a local development environment, not a public production
deployment. The production shape keeps the same OIDC and database contracts but
uses managed PostgreSQL with private networking, Keycloak in redundant
production-mode instances (or a compatible managed OIDC provider), a real
domain/certificate, managed email, encrypted secret storage, backups,
point-in-time recovery, monitoring and tested restore procedures.

Analytics should be built later from stable user/tenant IDs and append-only
activity events into a separate reporting store or warehouse. High-volume
dashboards must not run arbitrary analytical scans against the authentication
transaction database.

## Optional Docker topology

`infra/docker-compose.codevalanche-accounts-dev.yml` mirrors the separated local
topology for machines with Docker. It requires operator-supplied credentials
and trusted localhost certificate paths. Repository tooling does not start it
automatically.
