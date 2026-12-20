# Qualified harness recommendations

The application executes only recommendations verified against one of the Ed25519 public keys in its bundled trusted-key list, `desktop/runtime-packs/codevalanche-harness-manifest-trusted-keys.json` (owner and robot entries). Provider integrity checks and canaries remain mandatory. Automatic installation stays off. Native Claude installations keep Claude Code's own update route.

Use the repository's pinned Node runtime. Build reproducibly with explicit UTC dates and a monotonic revision:

```
node scripts/harness-manifest/build.mjs --revision 1 --generated-at 2026-10-08T21:00:00Z --expires-at 2026-12-07T21:00:00Z --out scripts/harness-manifest/out/codevalanche-harness-manifest.v1.rev1.json
node scripts/harness-manifest/verify.mjs --schema-only scripts/harness-manifest/out/codevalanche-harness-manifest.v1.rev1.json
```

The schema check does not verify a signature. Use the packaged trusted
keys to verify a signed pair before relying on its contents. Tests generate
ephemeral keys. Keep signing credentials outside this repository.

The provider model catalog is a separate signed document. A change to the
trusted key list requires a new application build. The source distribution
does not run a signing or publication job.
