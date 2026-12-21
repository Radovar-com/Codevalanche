# Code signing policy

Windows releases of Codevalanche are being prepared for free code signing
provided by [SignPath.io](https://about.signpath.io/), with a certificate by
[SignPath Foundation](https://signpath.org/). The application is pending; until
it is accepted, installers are unsigned and this page will say so.

## What is signed

Only the Windows installer `Codevalanche-Desktop-Setup-<version>-<label>.exe`
built from this repository by the workflow
[`codevalanche-windows-signpath.yml`](.github/workflows/codevalanche-windows-signpath.yml)
on a GitHub-hosted runner. Nothing built on a personal computer is sent for
signing, and no third-party binary is signed with this certificate.

The update feed and runtime packages keep their own signature checks, separate
from the Windows publisher identity.

## Team roles

| Role | Members |
|---|---|
| Committers and reviewers | [RadovarEU](https://github.com/RadovarEU) |
| Approvers | [RadovarEU](https://github.com/RadovarEU) |

- **Committers** may change the source code directly.
- **Reviewers** review every change from people outside the committers before
  it is merged.
- **Approvers** approve each signing request by hand in SignPath before the
  installer is signed.

Every team member uses multi-factor authentication on GitHub and SignPath.

## Signing process

1. A release commit is reviewed and tagged on the main branch.
2. The workflow builds the installer from that tag on a clean GitHub-hosted
   runner and uploads it as a build artifact.
3. The workflow sends the artifact to SignPath. An approver checks the commit,
   version and file name, then approves or rejects the request.
4. The signed installer is checked for publisher, version and file identity
   before it is published as a release asset.

## Privacy

Codevalanche keeps conversations, projects and preferences on your computer.
It connects to other systems only for features you use, such as the AI tools
you sign in to, model downloads and remote access, and to check its own
release feed for updates. Error reports and usage statistics are off until you
turn them on. The full list of connections and how to turn them off is in
[Privacy and network connections](PRIVACY.md).

See also [maintainers](MAINTAINERS.md) and [local builds](docs/LOCAL-RELEASE-PUBLISH.md).
