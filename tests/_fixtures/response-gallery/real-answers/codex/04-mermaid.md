OAuth 2.0’s **authorization code flow** lets an application access an API on a user’s behalf without receiving the user’s password. OAuth provides authorization; OpenID Connect adds authentication.

The flow uses four participants: the user’s browser, the client application, an authorization server, and a resource server (API).

```mermaid
sequenceDiagram
    actor User
    participant Browser
    participant Client as Client application
    participant Auth as Authorization server
    participant API as Resource server

    User->>Browser: Choose to connect an account
    Browser->>Client: Start authorization
    Client->>Client: Generate state and PKCE verifier/challenge
    Client-->>Browser: Redirect to authorization endpoint
    Browser->>Auth: client_id, redirect_uri, scope, state,<br/>response_type=code, code_challenge, method=S256
    Auth->>User: Authenticate and request consent if needed
    User->>Auth: Authenticate and approve
    Auth-->>Browser: Redirect to registered callback with code and state
    Browser->>Client: Deliver code and state
    Client->>Client: Validate state against initiating session
    Client->>Auth: Exchange code with code_verifier,<br/>redirect_uri, and client authentication if required
    Auth->>Auth: Validate code, client, redirect URI, and PKCE
    Auth-->>Client: Access token and optional refresh token
    Client->>API: Request with access token
    API->>API: Validate token and required permissions
    API-->>Client: Protected resource
    Client-->>Browser: Show result
```

The **authorization code** is short lived and single use. It travels through the browser, but the client exchanges it for tokens directly at the token endpoint.

**PKCE** binds that exchange to the client that initiated authorization: the initial request includes a challenge derived from a secret verifier, and the token request supplies the verifier. Use the `S256` challenge method. The `state` value binds the callback to the initiating browser session and helps prevent CSRF.

Confidential clients also authenticate at the token endpoint. Public clients, such as browser and mobile applications, cannot safely keep a client secret. Access tokens authorize API requests; refresh tokens, when issued, let the client obtain new access tokens without repeating the browser flow.

Error handling should stop invalid flows, avoid automatic authorization loops, and distinguish expired credentials from insufficient permissions:

```mermaid
flowchart TD
    A[Authorization request] --> B{Request and redirect URI valid?}
    B -->|No| C[Show authorization-server error;<br/>never redirect to an untrusted URI]
    B -->|Yes| D{User approves authorization?}
    D -->|No| E[Return error and supplied state<br/>to validated callback]
    D -->|Yes| F[Return code and state to callback]

    E --> G{State matches initiating session?}
    F --> G
    G -->|No| H[Reject callback and stop]
    G -->|Yes| I{Callback contains an error?}
    I -->|Yes| J[Explain cancellation or failure;<br/>allow user-initiated retry]
    I -->|No| K[Exchange code using PKCE]

    K --> L{Token exchange succeeds?}
    L -->|No: invalid or expired code| M[Discard code;<br/>start fresh authorization if requested]
    L -->|No: client configuration error| N[Stop and fix client configuration]
    L -->|Yes| O[Call protected API]

    O --> P{API response?}
    P -->|Success| Q[Use returned resource]
    P -->|401: token invalid or expired| R{Refresh token available?}
    P -->|403: insufficient permission| S[Explain missing permission;<br/>request additional consent if appropriate]

    R -->|No| M
    R -->|Yes| T[Attempt token refresh once]
    T --> U{Refresh succeeds?}
    U -->|Yes| V[Store new tokens and retry API once]
    U -->|No: refresh token invalid| M
    V --> W{Retry succeeds?}
    W -->|Yes| Q
    W -->|No| X[Stop and surface error;<br/>avoid retry loops]
```