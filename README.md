<p align="center">
  <a href="https://codevalanche.com"><img src="docs/media/readme/banner.webp" alt="Codevalanche: your AI coding agents, in one calm place" width="100%"></a>
</p>

<p align="center">
  <a href="https://github.com/Radovar-com/codevalanche-desktop-releases/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/Radovar-com/codevalanche-desktop-releases?label=release&color=6cc0cb&labelColor=1a1a16&style=flat-square"></a>
  <a href="LICENSE"><img alt="License: Apache 2.0" src="https://img.shields.io/badge/license-Apache%202.0-6cc0cb?labelColor=1a1a16&style=flat-square"></a>
  <img alt="Platforms: Windows and Linux" src="https://img.shields.io/badge/platforms-Windows%20%C2%B7%20Linux-e08a5c?labelColor=1a1a16&style=flat-square">
  <img alt="18 languages" src="https://img.shields.io/badge/languages-18-7cc79a?labelColor=1a1a16&style=flat-square">
  <a href="https://github.com/Radovar-com/Codevalanche/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/Radovar-com/Codevalanche?color=f2f1ea&labelColor=1a1a16&style=flat-square"></a>
</p>

<p align="center">
  <a href="https://codevalanche.com"><b>Website</b></a> ·
  <a href="https://github.com/Radovar-com/codevalanche-desktop-releases/releases/latest"><b>Download</b></a> ·
  <a href="docs/BUILDING.md"><b>Build from source</b></a> ·
  <a href="CONTRIBUTING.md"><b>Contribute</b></a> ·
  <a href="https://github.com/Radovar-com/Codevalanche/discussions"><b>Discussions</b></a> ·
  <a href="https://x.com/Codevalanche"><b>Follow on X</b></a>
</p>

---

**Codevalanche** is a fast, faithful desktop front-end for the AI coding tools you already use: **Claude Code, Codex, Gemini CLI and local models** (llama.cpp). It does not replace your agents. It gives them one calm place to work, shows you what they do, and lets you review what changed.

Your projects stay where they are on your PC. Your conversations and code go straight from your computer to the AI provider you picked, or never leave it when you use a local model.

<p align="center">
  <img src="docs/media/readme/workspace.webp" alt="The Codevalanche workspace: a project with three tasks and an agent's finished turn" width="100%">
</p>

## Download

| Platform | Package | |
|---|---|---|
| **Windows 11** (x64) | `Codevalanche-Setup-1.1.91.exe` | [**Download**](https://github.com/Radovar-com/codevalanche-desktop-releases/releases/download/v1.1.91/Codevalanche-Setup-1.1.91.exe) |
| **Linux** (x64, Debian / Ubuntu) | `codevalanche_1.1.91-1_amd64.deb` | [**Download**](https://github.com/Radovar-com/codevalanche-desktop-releases/releases/download/v1.1.91/codevalanche_1.1.91-1_amd64.deb) |

Checksums are in [`SHA256SUMS.txt`](https://github.com/Radovar-com/codevalanche-desktop-releases/releases/download/v1.1.91/SHA256SUMS.txt). On Windows the app updates itself; on Linux you install each new package yourself. See [all releases](https://github.com/Radovar-com/codevalanche-desktop-releases/releases) and the [release history](https://codevalanche.com/changelog).

## What it does

<table>
<tr>
<td width="50%" valign="top">

### 🧭 Projects with a Coordinator
Describe the goal once. A Coordinator splits the work, starts one agent per task, runs them in parallel and reports back in plain words. Work that passes its check is merged into your local project by itself, without asking you first. You can write to any agent directly at any time.

</td>
<td width="50%" valign="top">

<img src="docs/media/readme/coordinator.webp" alt="A Coordinator starting two agents in parallel">

</td>
</tr>
<tr>
<td width="50%" valign="top">

<img src="docs/media/readme/review-changes.webp" alt="Reviewing an agent's changes as a diff beside the conversation">

</td>
<td width="50%" valign="top">

### 🔍 Every change, in view
Read each file an agent touched as a diff, right beside the conversation. Stage, discard or undo a whole turn. Branches, history and commits live in the same panel.

</td>
</tr>
<tr>
<td width="50%" valign="top">

### ✋ You choose what waits for you
In the modes that ask, commands and file edits wait for you, with a clear risk label. Allow once, allow for the session, or deny. A Coordinator and its agents run without asking by default, and this version has no setting that makes them ask first.

<img src="docs/media/readme/approval.webp" alt="A terminal command waiting for approval">

</td>
<td width="50%" valign="top">

### 🔑 Every AI account in one place
Sign in to your agents, add your own keys, keep several accounts per provider and see how much of each plan is left before it resets.

<img src="docs/media/readme/limits.webp" alt="Plan limits with reset times">

</td>
</tr>
</table>

**And more:**

- 🎙️ **Talk with your agent.** A natural voice that ships with the app, answers sooner and stops the moment you cut in. Offline dictation for writing.
- 🖥️ **Local models.** Run models on your own machine with llama.cpp, including models that read images. Nothing leaves your PC.
- 📄 **Pages.** Agents write living documents you can comment on, tweak and accept change by change, then export as Markdown.
- 🖱️ **Computer use.** Let an agent operate desktop apps for you, and step aside the moment you move the mouse.
- 🌐 **Built-in browser and terminal**, side by side with the conversation.
- 🌍 **18 languages** and four themes, light and dark.

<p align="center">
  <img src="docs/media/readme/projects.webp" alt="The projects overview" width="100%">
</p>

## Why open source

Codevalanche sits between you and the agents that work inside your projects. An app in that position should not ask for blind trust. With the code public, every claim we make (what leaves your computer, what the optional reports contain, how approvals work) can be checked against the code that makes it true. Read more in our [privacy notes](PRIVACY.md) and on [radovar.com](https://radovar.com/press/codevalanche-open-source/).

## Build from source

You need Node.js **24.24.0** (pinned in `.node-version`), npm 11.21 and Rust stable (MSVC on Windows; GNU toolchain plus the Tauri packages on Linux).

```bash
npm ci
npm run dev                          # development server
npm run desktop:tauri:build:windows  # Windows installer (unsigned)
npm run desktop:tauri:build:linux    # Linux packages
npm run verifica:schimbarea          # tests affected by your change
```

Full instructions, including the voice and dictation inputs and keeping personal paths out of a build, are in [**docs/BUILDING.md**](docs/BUILDING.md).

<details>
<summary><b>What is in this repository</b></summary>

This source distribution includes the desktop client, test suites, local
development infrastructure and selected service components. The hosted
account service is maintained separately. The client includes public service
addresses and a publishable client key. For isolated development, use your own
test services and credentials. See [network behavior](PRIVACY.md).

| Folder | What it holds |
|---|---|
| `app/`, `components/`, `hooks/` | The Next.js interface (Studio, Settings, account pages) |
| `compat/motor-node/` | Compatibility modules imported by the application and its regression tests |
| `lib/` | Shared TypeScript logic: agent runtime, accounts, update channel, localization (18 languages) |
| `desktop/src-tauri/` | The Tauri shell |
| `desktop/native/rust/` | Native Rust hosts: engine host, process control, projects, phone bridge, Computer Use |
| `desktop/harnesses/`, `desktop/runtime-packs/` | Harness adapters and signed runtime packs |
| `web-remote/`, `cloudflare/` | The phone remote and its relay |
| `db/`, `infra/`, `supabase/error-reports/` | Database schemas, local identity setup and optional reporting service |
| `scripts/` | Build, release and verification scripts |
| `tests/`, `teste/` | Test suites (Node test runner, Chromium and Rust lanes) |
| `docs/` | Documentation; start at [`docs/README.md`](docs/README.md) |

The internal route study and its private Rust prototype are omitted. The standalone study scripts require separately supplied benchmark inputs. Phone bridge tests use the current Rust workspace.

</details>

## Contributing

Bug reports, fixes, translations and documentation are all welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md). Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md).

- 🌱 New here? Pick a [good first issue](https://github.com/Radovar-com/Codevalanche/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22). Native speakers can help a lot by checking the app's text in their language ([translation issues](https://github.com/Radovar-com/Codevalanche/issues?q=is%3Aissue+is%3Aopen+label%3Atranslation)).
- 💬 Questions, ideas or something you built with it: [Discussions](https://github.com/Radovar-com/Codevalanche/discussions).
- ⭐ If Codevalanche is useful to you, a star helps other developers find it.
- 💛 Thank you to [@Srimaha02](https://github.com/Srimaha02), who started the Tamil translation, and to [@willowform-studio](https://github.com/willowform-studio), who corrected the Korean one.

🔒 Found a security problem? Please report it privately to **security@radovar.com** or through GitHub's [private vulnerability reporting](https://github.com/Radovar-com/Codevalanche/security/advisories/new), never in a public issue. See [SECURITY.md](SECURITY.md).

## Network access and releases

On Windows, a configured desktop checks for updates automatically, even if automatic downloads are off. Error reports and usage statistics stay off until you turn them on. See [privacy and optional reporting](PRIVACY.md). Local builds are for development; the [code signing policy](CODE_SIGNING_POLICY.md) and [maintainer responsibilities](MAINTAINERS.md) describe how official releases are made. Windows installers are being prepared for free signing through SignPath Foundation; no workflow publishes releases.

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). Third-party components keep their own licenses: [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md). The Codevalanche name and logo are trademarks: [TRADEMARKS.md](TRADEMARKS.md).

<p align="center"><sub>Made by <a href="https://radovar.com">Radovar</a>, makers of Codevalanche.</sub></p>
