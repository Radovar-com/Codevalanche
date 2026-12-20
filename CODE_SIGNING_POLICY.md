# Code signing policy

A source build does not carry an official Windows signature by default.
Verify the installer you received. The update feed and runtime packages use
their own signature checks, separate from Windows publisher identity.

## Proposed Windows signing process

The project plans to evaluate SignPath Foundation. This source distribution
makes no claim of acceptance, a signing certificate or a completed signed build.

1. Review the release commit and confirm the tag belongs to the reviewed branch.
2. Build on a clean GitHub-hosted runner with read-only access. Review the
   package content and provenance before sharing any build output.
3. Before enabling signing, confirm multi-factor authentication, restrict
   credentials to the approved environment and pin the signing action to a
   reviewed commit. Designate an approver for every request.
4. Sign the verified installer after manual approval. Verify the resulting
   publisher, version and file identity. Keep third-party signatures intact.
5. Check that the release is a draft and that no asset of the same name exists.
   Stop on a mismatch. A separate approval is required for publication.

Signing and publication automation are excluded from this source distribution.
See [maintainer responsibilities](MAINTAINERS.md), [local builds](docs/LOCAL-RELEASE-PUBLISH.md)
and [network behavior](PRIVACY.md).
