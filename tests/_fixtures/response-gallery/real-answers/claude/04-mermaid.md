# OAuth 2.0 Authorization Code Flow

The **authorization code flow** is the standard OAuth 2.0 grant for applications that act on a user's behalf. The user logs in at the **authorization server**, never at the client, and the client receives a short-lived **authorization code**. The client exchanges that code for tokens over a direct back-channel request. Access tokens therefore never pass through the browser's address bar.

Modern guidance (OAuth 2.1 and RFC 9700) requires **PKCE** (Proof Key for Code Exchange) for all clients, including confidential ones. PKCE prevents a stolen authorization code from being redeemed by an attacker.

## The actors

| Role | Description |
|---|---|
| **Resource Owner** | The user who owns the data |
| **User Agent** | The user's browser |
| **Client** | The application requesting access |
| **Authorization Server (AS)** | Authenticates the user and issues codes and tokens |
| **Resource Server (RS)** | The API that hosts protected data and validates access tokens |

## The happy path

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant Browser as User Agent
    participant Client as Client App
    participant AS as Authorization Server
    participant RS as Resource Server

    User->>Browser: Click "Sign in with Provider"
    Browser->>Client: GET /login
    Client->>Client: Generate state, code_verifier, code_challenge = SHA256(code_verifier)
    Client-->>Browser: 302 Redirect to AS /authorize
    Browser->>AS: GET /authorize?response_type=code&client_id&redirect_uri&scope&state&code_challenge&code_challenge_method=S256
    AS-->>Browser: Login and consent page
    User->>Browser: Enter credentials and approve scopes
    Browser->>AS: POST credentials and consent
    AS->>AS: Authenticate user, store code bound to client_id, redirect_uri, code_challenge
    AS-->>Browser: 302 Redirect to redirect_uri?code=XYZ&state=abc
    Browser->>Client: GET /callback?code=XYZ&state=abc
    Client->>Client: Verify state matches session
    Client->>AS: POST /token grant_type=authorization_code, code, redirect_uri, code_verifier, client credentials
    AS->>AS: Validate code, client, redirect_uri, and SHA256(code_verifier) == code_challenge
    AS-->>Client: 200 access_token, refresh_token, expires_in, id_token (if OIDC)
    Client->>RS: GET /api/resource with Authorization: Bearer access_token
    RS->>RS: Validate token signature, expiry, audience, scope
    RS-->>Client: 200 Protected data
    Client-->>Browser: Render page
```

### Step-by-step

1. **Preparation (steps 1–4).** The client generates three values:
   - `state`: a random value that binds the request to the user's session and protects against CSRF.
   - `code_verifier`: a high-entropy secret that stays on the client.
   - `code_challenge`: the SHA-256 hash of the verifier, which the client sends to the AS.

   The browser is then redirected to the `/authorize` endpoint.

2. **User authentication and consent (steps 5–8).** The user authenticates directly with the AS and approves the requested `scope`. The client never sees the user's password.

3. **Authorization response (steps 9–11).** The AS issues a one-time code. The code is short-lived, typically under 60 seconds, and bound to the `client_id`, `redirect_uri`, and `code_challenge`. The AS redirects the browser back to the client with the code and the original `state`.

4. **State check (step 12).** The client confirms that the returned `state` equals the value stored in its session. A mismatch means the response may have been forged or injected.

5. **Token exchange (steps 13–15).** This is the back-channel step. The client sends the code and the original `code_verifier` directly to the `/token` endpoint. Confidential clients also authenticate here, using a client secret, `private_key_jwt`, or mTLS. The AS hashes the verifier and compares it with the stored challenge. A thief who has only the code cannot produce the verifier.

6. **API access (steps 16–19).** The client calls the resource server with the access token as a Bearer credential. When the token expires, the client uses the refresh token at the `/token` endpoint with `grant_type=refresh_token`, and the user does not need to log in again.

## Error handling

Failures can happen at two points, and each one is reported differently:

- **Front-channel errors at the authorization endpoint.** The AS redirects to `redirect_uri?error=...&state=...`. Common codes are `access_denied`, `invalid_scope`, `invalid_request`, `unauthorized_client`, `server_error`, and `temporarily_unavailable`.
  - There is one important exception. If the `client_id` is unknown, or the `redirect_uri` doesn't exactly match a registered value, the AS **must not redirect**, because that would create an open redirector. It shows an error page to the user instead.
- **Back-channel errors at the token endpoint.** The AS returns an HTTP 400 or 401 with a JSON body such as `{"error":"invalid_grant"}`. Common causes are an expired or already-used code, a PKCE mismatch, a mismatched `redirect_uri`, or failed client authentication (`invalid_client`).
  - Reuse of an authorization code is a sign that the code was stolen. In that case the AS should also revoke any tokens already issued from that code.

At the API layer, the resource server answers `401` with `WWW-Authenticate: Bearer error="invalid_token"` when a token is expired or invalid. It answers `403 insufficient_scope` when the token lacks the required permissions. The client's response depends on the case: it can try a refresh, ask the user to re-consent, or start a fresh login.

```mermaid
flowchart TD
    A["Start: user initiates login"] --> B["Client redirects to /authorize"]
    B --> C{"client_id valid and redirect_uri exactly matches?"}
    C -- No --> C1["AS shows error page to user. Do NOT redirect"]
    C -- Yes --> D{"Request params valid? scope, response_type, PKCE"}
    D -- No --> D1["Redirect with error=invalid_request or invalid_scope plus state"]
    D -- Yes --> E{"User authenticates and consents?"}
    E -- Denies --> E1["Redirect with error=access_denied plus state"]
    E -- Approves --> F["Redirect to callback with code and state"]

    D1 --> G
    E1 --> G
    F --> G{"Callback: state matches session?"}
    G -- No --> G1["Reject: possible CSRF. Clear session, show error"]
    G -- Yes --> H{"error param present?"}
    H -- Yes --> H1["Show friendly message, log error, offer retry"]
    H -- No --> I["POST /token with code and code_verifier"]

    I --> J{"Token response status"}
    J -- "401 invalid_client" --> J1["Client misconfigured: alert ops, fail login"]
    J -- "400 invalid_grant" --> J2["Code expired, reused, PKCE mismatch, or redirect_uri mismatch. Restart login"]
    J -- "5xx or timeout" --> J3["Retry with backoff, then fail gracefully"]
    J -- "200 OK" --> K["Store tokens securely"]
    J3 --> I

    K --> L["Call Resource Server with Bearer token"]
    L --> M{"API response"}
    M -- "200" --> N["Success"]
    M -- "403 insufficient_scope" --> M1["Request additional consent via new /authorize with more scopes"]
    M -- "401 invalid_token" --> O{"Refresh token available?"}
    O -- No --> B
    O -- Yes --> P["POST /token grant_type=refresh_token"]
    P --> Q{"Refresh succeeded?"}
    Q -- "Yes" --> R["Replace tokens, rotate refresh token"] --> L
    Q -- "No: invalid_grant" --> S["Discard tokens, restart full login"] --> B
    M1 --> B
```

## Key security practices

- **Always use PKCE** with `S256`, even for confidential server-side clients.
- **Validate `state`** on every callback. For OpenID Connect, also validate `nonce` in the ID token.
- **Register exact redirect URIs** and never allow wildcards.
- **Keep authorization codes short-lived and single-use.**
- **Store tokens server-side** or in secure, HttpOnly cookies, not in `localStorage`.
- **Rotate refresh tokens** on each use and detect reuse.
- **Never use the implicit grant** or the resource owner password grant. Both are removed in OAuth 2.1.
