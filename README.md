<p align="center">
  <a href="https://codevalanche.com"><img src="docs/media/readme/banner.webp" alt="Codevalanche: your AI coding agents, in one calm place" width="100%"></a>
</p>

<h1 align="center">Codevalanche</h1>

<p align="center">
  <b>Run several AI coding agents in one window, and see every change they make.</b><br>
  A free, open source desktop app for Claude Code, Codex, Gemini CLI and local models.<br>
  Play a game while they work. Then cut the launch video.
</p>

<p align="center">
  <a href="https://github.com/Radovar-com/Codevalanche/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/Radovar-com/Codevalanche?label=release&color=6cc0cb&labelColor=1a1a16&style=flat-square"></a>
  <a href="LICENSE"><img alt="License: Apache 2.0" src="https://img.shields.io/badge/license-Apache%202.0-6cc0cb?labelColor=1a1a16&style=flat-square"></a>
  <img alt="Platforms: Windows and Linux" src="https://img.shields.io/badge/platforms-Windows%20%C2%B7%20Linux-e08a5c?labelColor=1a1a16&style=flat-square">
  <img alt="66 languages" src="https://img.shields.io/badge/languages-66-7cc79a?labelColor=1a1a16&style=flat-square">
</p>

<p align="center">
  <a href="#download"><b>Download</b></a> ·
  <a href="#new-in-1193-your-agents-work-you-play"><b>What's new</b></a> ·
  <a href="#run-agents-on-local-models"><b>Local models</b></a> ·
  <a href="https://codevalanche.com/docs/"><b>Docs</b></a> ·
  <a href="#build-from-source"><b>Build from source</b></a> ·
  <a href="CONTRIBUTING.md"><b>Contribute</b></a> ·
  <a href="https://github.com/Radovar-com/Codevalanche/discussions"><b>Discussions</b></a> ·
  <a href="https://codevalanche.com"><b>Website</b></a> ·
  <a href="https://x.com/Codevalanche"><b>X</b></a>
</p>

<p align="center">
  <a href="#download"><img src="docs/media/readme/demo.webp" alt="One request becomes three agents working in parallel. Their tests pass, the change is shown line by line, then a click on a button in the page and the words Make this one orange turn it orange" width="100%"></a><br>
  <sub>Real agents in the real app, running on a local model (Gemma 4 26B). Filmed on a 1.1.90 build; the waiting is cut or sped up.</sub>
</p>

---

**Codevalanche** is a free desktop app for Windows and Linux that puts your AI coding agents in one window. It does not replace **Claude Code**, **Codex** or **Gemini CLI**: it runs them on your computer, with the accounts you already have. You can also run Claude Code and Codex on a **local model**, with no subscription.

- **Several agents at once.** Give a project one goal, and a Coordinator splits it between agents that work in parallel.
- **Changes you can check.** Read each edit as a diff next to the conversation, and undo a whole turn when its earlier state was saved.
- **Your code goes where you choose.** Straight to the AI provider you pick, or to a model on your own computer.

## New in 1.1.93: your agents work, you play

Start a long task, then play a round or cut the launch video. As far as we know, Codevalanche is the first coding app to put an arcade and a multi-track video editor next to your agents. Both are free.

<table>
<tr>
<td width="50%" valign="top">

### 🕹️ Arcade
<a href="https://codevalanche.com/docs/app/arcade/"><img src="docs/media/readme/arcade.webp" alt="Arcade: a picked game with a Play button, a daily challenge and the library of games below"></a>

- **12 games, all offline**, and a new challenge every day.
- **It calls you back.** Arcade tells you when an agent has finished or has a question for you.
- **Say an idea, play the game.** Your agent builds a small puzzle, and a solver checks that it can be won before you play it.

[How Arcade works](https://codevalanche.com/docs/app/arcade/)

</td>
<td width="50%" valign="top">

### 🎬 A video editor with a director
<a href="https://codevalanche.com/docs/app/video-editor/"><img src="docs/media/readme/video-editor.webp" alt="The video editor: the preview, and a title, a picture and a clip on their own tracks"></a>

- **The Coordinator directs.** Start a video project and ask for a story, a cut or a title. It knows the goal and the rules of your project.
- **You keep the final cut.** An agent's edits appear next to your version, and you take them one at a time.
- **A real timeline.** Layers for video, pictures, sound, titles and effects, with transitions and captions.
- **Ready for the feed.** On Windows, export an MP4 for TikTok, Reels, Shorts or YouTube.

[How the video editor works](https://codevalanche.com/docs/app/video-editor/) · [Meet the director](https://radovar.com/press/video-director/)

</td>
</tr>
</table>

**Five sections, your order.** Projects, Tasks, Pages, Arcade and Automations now share one calm layout. Drag an icon to put what you use first. Tasks that wait for your answer sit above the rest.

<p align="center">
  <img src="docs/media/readme/workspace.webp" alt="The Codevalanche workspace: a project with its tasks, a conversation with an agent and a page it wrote, with a comment on it" width="100%">
</p>

**Coming from another app?** See what stays the same, what you gain and where the other app is ahead: [Claude Desktop, the Codex app, Cursor, Conductor, T3 Code, Synara and Orca](https://codevalanche.com/compare/).

MP4 export, recording a window and turning speech into captions work on Windows only for now. On Linux, some effects may be missing too. [Everything new in 1.1.93](https://codevalanche.com/changelog#v1-1-93)

## Download

| Platform | Package | |
|---|---|---|
| **Windows 11** (x64) | `Codevalanche-Setup-1.1.93.exe` | [**Download**](https://github.com/Radovar-com/Codevalanche/releases/download/v1.1.93/Codevalanche-Setup-1.1.93.exe) |
| **Linux** (x64, Debian / Ubuntu) | `codevalanche_1.1.93-1_amd64.deb` | [**Download**](https://github.com/Radovar-com/Codevalanche/releases/download/v1.1.93/codevalanche_1.1.93-1_amd64.deb) |

- **Windows:** the installer is not signed with a certificate yet, so SmartScreen may warn you. Choose **More info**, then **Run anyway**. After that, the app updates itself.
- **Linux:** run `sudo apt install ./codevalanche_1.1.93-1_amd64.deb` in the folder with the file. Install each new version the same way.
- **Check your download** against [`SHA256SUMS.txt`](https://github.com/Radovar-com/Codevalanche/releases/download/v1.1.93/SHA256SUMS.txt). See also [all releases](https://github.com/Radovar-com/Codevalanche/releases) and the [release history](https://codevalanche.com/changelog).

You do not need a Codevalanche account: choose **Continue as guest**. There is no macOS version yet.

⭐ If Codevalanche is useful to you, a star on GitHub helps other people find it.

## Run agents on local models

A coding agent is two things: the app that reads files and runs commands, and the model that decides what to do. In Codevalanche, that model can run on your own computer.

<p align="center">
  <img src="docs/media/readme/local-models.webp" alt="Download models window: a list of open models and, for Qwen3.8 27B, how well each file fits this computer" width="100%">
</p>

1. Open **Settings › Your AIs › Local models**. The app recommends a model for your memory and graphics card.
2. Press **Download**. The same click sets up the local engine, built on [llama.cpp](https://github.com/ggml-org/llama.cpp).
3. Pick the model in a conversation, and choose **Claude Code** or **Codex** to run it.

| | Windows | Linux |
|---|---|---|
| Built-in engine: download and run GGUF models in the app | ✅ | Not yet |
| Models from [LM Studio](https://lmstudio.ai) or another OpenAI-compatible server on the same computer | ✅ | ✅ |

- **Private.** The model reads your code and answers on your computer. The agent around it can still use the network, for example when it runs a command or opens a web page.
- **Offline** once the model is downloaded, with no usage limits.
- **Honest about fit.** Before you download, each file shows whether it should run on the graphics card, only partly, or is likely too large.
- **Checked files.** A model is downloaded only if its publisher gives a SHA-256 checksum, and is pinned to an exact version. You can also import a `.gguf` file you already have.
- **Images too**, with models that support them.

Local models are smaller than the large cloud ones: they suit short, clear tasks best and can be slow. Read the guides: [run models on your PC](https://codevalanche.com/docs/local-models/), [connect LM Studio](https://codevalanche.com/docs/local-models/local-servers/), [use a local model in Claude Code or Codex](https://codevalanche.com/guides/local-model-in-claude-code/).

## Agents and models it works with

| | How you connect |
|---|---|
| **Codex** | Included in the app. Sign in with ChatGPT |
| **Claude Code** | Installed separately, or by the app. Sign in with your Claude plan |
| **Gemini CLI**, **ZCode** | Installed separately. Sign in with your own account |
| **Antigravity**, **OpenCode**, **Grok Build**, **Kimi Code**, **Pi** | Windows only for now |
| **Other agents** | Any agent that speaks the [Agent Client Protocol](https://agentclientprotocol.com) (ACP) |
| **API keys** | Anthropic, OpenAI, Google, DeepSeek, xAI, Moonshot, Z.ai and Meta |
| **Local models** | The built-in engine, LM Studio or another local server |

You keep paying your providers as you do today. Codevalanche adds no cost.

## What it does

<table>
<tr>
<td width="50%" valign="top">

### 🧭 Projects with a Coordinator
Describe the goal once. A Coordinator splits the work, starts one agent per task, runs them in parallel and reports back in plain words. Work that passes its check is merged into your local project by itself, unless you turn on **Ask me before merging**. You can write to any agent directly at any time.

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
Read each file an agent touched as a diff, right beside the conversation. Stage or discard single changes, or undo a whole turn when its earlier state was saved. Branches, history and commits live in the same panel.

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

- 🧩 **Your own browser.** Claude Code, Codex and Gemini CLI can work in your Chrome, Edge or Brave through [an extension you connect](docs/CONNECTED_BROWSER.md). You approve the sites.
- 🎙️ **Voice.** Talk with your agent hands-free, or dictate, with speech recognition and voices that run on your PC (Windows). On Linux, dictation works with your own Groq or OpenAI key.
- 📄 **Pages.** The pages and videos of every project in one place. Agents write living documents you can comment on, tweak and accept change by change, then export as Markdown.
- 🖱️ **Computer use** (beta, Windows). An agent can see and use the app windows you approve. It is off until you turn it on, and Esc stops it.
- 🌐 **Built-in browser and terminal**, side by side with the conversation.
- 🌍 **66 languages**, most of them machine translated, and a choice of themes, light and dark.

<p align="center">
  <img src="docs/media/readme/projects.webp" alt="The projects overview" width="100%">
</p>

## Questions

**Can I use Claude Code or Codex without a subscription?**
Yes, with a local model or with your own API key. A local model is slower and less capable than a large cloud one.

**Does my code go through your servers?**
No. It goes from your computer to the AI provider you pick, or stays on your computer with a local model. The one exception is remote access from a phone, if you turn it on: its messages pass through a relay, encrypted. See [what the app connects to](https://codevalanche.com/docs/privacy/network/).

**Does it work offline?**
Conversations with a downloaded local model do. Cloud agents, updates and downloads need the internet.

**What does not work on Linux yet?**
The built-in engine for local models, dictation on your computer, voice conversation, computer use, recording a window and automatic updates. In the video editor, MP4 export and some effects may be missing there. Agents, projects, approvals, changes and undo work. See the [Linux guide](https://codevalanche.com/guides/claude-code-linux-app/).

**How does it compare with other apps for coding agents?**
We keep [side by side comparisons](https://codevalanche.com/compare/), including where the others are the better choice.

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
| `lib/` | Shared TypeScript logic: agent runtime, accounts, update channel, localization (66 languages) |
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
- 💛 Thank you to [Srimaha02](https://github.com/Srimaha02), who started the Tamil translation, [willowform-studio](https://github.com/willowform-studio), who corrected the Korean one, and [mohmad-dev](https://github.com/mohmad-dev), who corrected the Arabic one.

🔒 Found a security problem? Please report it privately to **security@radovar.com** or through GitHub's [private vulnerability reporting](https://github.com/Radovar-com/Codevalanche/security/advisories/new), never in a public issue. See [SECURITY.md](SECURITY.md).

## Network access and releases

On Windows, a configured desktop checks for updates automatically, even if automatic downloads are off. Error reports and usage statistics stay off until you turn them on. See [privacy and optional reporting](PRIVACY.md). Local builds are for development; the [code signing policy](CODE_SIGNING_POLICY.md) and [maintainer responsibilities](MAINTAINERS.md) describe how official releases are made. Windows installers are being prepared for free signing through SignPath Foundation; no workflow publishes releases.

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). Third-party components keep their own licenses: [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md). The Codevalanche name and logo are trademarks: [TRADEMARKS.md](TRADEMARKS.md).

<p align="center"><sub>Made by <a href="https://radovar.com">Radovar</a>, makers of Codevalanche.</sub></p>
