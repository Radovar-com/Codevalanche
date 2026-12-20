# drift

![Version](https://img.shields.io/badge/version-0.1.0-blue)
![Platforms](https://img.shields.io/badge/platforms-macOS%20%7C%20Linux%20%7C%20Windows-lightgrey)
![License](https://img.shields.io/badge/license-MIT-green)

**Spot configuration drift before it becomes a problem.**

`drift` is a fictional CLI tool that compares local configuration files against a saved baseline and explains what changed.

> [!NOTE]
> This README describes a fictional project. Package names and installation commands are illustrative.

## Features

- 🔍 **Readable diffs** — see added, removed, and modified settings.
- 📸 **Saved baselines** — capture a known-good configuration.
- 🙈 **Ignore rules** — exclude secrets, caches, and machine-specific files.
- 🤖 **CI support** — fail a pipeline when unexpected drift appears.
- 📦 **Structured output** — export findings as JSON for other tools.
- 📴 **Local operation** — compare files without uploading their contents.

## Installation

### macOS

```bash
brew install drift-cli
```

### Linux

```bash
sudo snap install drift-cli
```

### Windows

```powershell
winget install --id Drift.CLI --exact
```

Verify your installation:

```bash
drift --version
```

## Quick start

Run these commands from your project directory:

```bash
# Create drift.json
drift init

# Save the current configuration as your baseline
drift snapshot

# Compare files after making changes
drift check
```

Baselines live in `.drift/`. Creating another snapshot replaces the current baseline, so review changes before accepting them.[^baseline]

## Usage

| Command | Description |
| --- | --- |
| `drift init` | Create a starter configuration file. |
| `drift snapshot` | Save tracked files as the current baseline. |
| `drift check` | Report differences from the baseline. |
| `drift check --strict` | Report differences and exit with code `1` if drift exists. |
| `drift check --format json` | Print machine-readable results. |
| `drift check --config custom.json` | Load configuration from a specific file. |
| `drift --help` | Show commands and available options. |

Successful commands return `0`. Operational errors return `2`; `check --strict` reserves `1` for detected drift.

## Configuration

Create a `drift.json` file in your project root:

```json
{
  "version": 1,
  "include": [
    "config/**/*.json",
    "config/**/*.yaml",
    ".editorconfig"
  ],
  "exclude": [
    "config/secrets/**",
    "**/*.local.json"
  ],
  "baselineDir": ".drift",
  "output": {
    "format": "table",
    "color": true
  }
}
```

Patterns are relative to the configuration file. Exclusion rules take precedence over inclusion rules. Command-line options override configuration settings.

## How it works

```mermaid
flowchart TD
    A[Read drift.json] --> B[Select files using include and exclude rules]
    B --> C{Command}
    C -->|snapshot| D[Save baseline in .drift/]
    C -->|check| E[Load saved baseline]
    E --> F[Compare current files with baseline]
    F --> G[Report added, removed, and modified files]
    G --> H[Return exit code]
```

## FAQ

<details>
<summary><strong>Does drift change my configuration files?</strong></summary>

No. `drift check` reads files and reports differences. `drift init` creates the tool’s configuration, and `drift snapshot` writes baseline data.

</details>

<details>
<summary><strong>What happens if I have not created a baseline?</strong></summary>

`drift check` exits with code `2` and asks you to run `drift snapshot` first.

</details>

<details>
<summary><strong>Can I use drift in CI?</strong></summary>

Yes. Make a reviewed baseline available to your CI job, then run:

```bash
drift check --strict --format json
```

The job fails when tracked configuration differs from that baseline.

</details>

<details>
<summary><strong>How should I handle secrets?</strong></summary>

Exclude secret files before taking a snapshot. Baselines contain copies of tracked files, so review both your tracking rules and baseline contents before committing `.drift/`.

</details>

## Licence

This fictional project is described as licensed under the **MIT License**. A published implementation should include the full licence text and copyright notice in a `LICENSE` file.

[^baseline]: A baseline records the state you accept; it does not verify that your configuration is correct or secure.