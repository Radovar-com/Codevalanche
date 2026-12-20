# Release verification

### Credential source matrix

The table describes interfaces in the source code. It makes no claim about
account access, deployment status or a particular service configuration.

| Operation | Credential boundary | Access proof |
|---|---|---|
| Source checkout | Workflows discard persisted checkout credentials | per executed run |
| CI tests | Read-only access and synthetic provider data | per executed run |
| Harness verification | Public keys bundled with the client | none recorded |
| Runtime verification | Pinned public key | none recorded |
| Desktop update verification | Public feed keys | none recorded |
| `scripts/publish-codevalanche-desktop-public-release.mjs` | Separate local authorization. `GH_TOKEN` is cleared for child commands | none recorded |

## Signing authority registry

Compare the SHA-256 digest of the DER SubjectPublicKeyInfo of each public key.
The harness manifest verifier reads `desktop/runtime-packs/codevalanche-harness-manifest-trusted-keys.json`.

| Purpose | Key ID or file | SHA-256 | Scope |
|---|---|---|---|
| Harness manifest | `owner-20261009` | `35d419ad1b526b3ff8b4733c44350bcf5f8797395ebb4daf2b8099a5bf0fbe3d` | owner |
| Harness manifest | `robot-20261010` | `bd09e7ad6e489c8e21b3583a50324ee624672641a6389216af402a8627507b06` | robot |
| Harness manifest | `robot-local-20261212` | `80edda9f38ef9352d9cea45954f2034bab1cd67bf6966d134dd8ad62a4eda676` | robot |
| Runtime packs | `desktop/runtime-packs/codevalanche-pack-signing-public.pem` | `80dbfedfc300100374955a3dfbc2acbc80e7054ffb14e7f4b5840d5ffa884977` | The pinned key does not inherit the harness multi-key procedure |

## Other signatures

The desktop feed verifier uses its own trusted list in
`lib/desktop/updates/codevalancheDesktopUpdateFeedSignature.ts`.
Verify installer identity separately. Keep every private key outside the source
tree, build logs, test reports and client installation.
