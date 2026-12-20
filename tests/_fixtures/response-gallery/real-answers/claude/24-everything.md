<div align="center">

# 🌊 drift

**Detect, diff, and reconcile configuration drift across your environments, all from the terminal.**

[![Build Status](https://img.shields.io/github/actions/workflow/status/drift-cli/drift/ci.yml?branch=main&style=flat-square)](https://github.com/drift-cli/drift/actions)
[![Latest Release](https://img.shields.io/github/v/release/drift-cli/drift?style=flat-square)](https://github.com/drift-cli/drift/releases)
[![Coverage](https://img.shields.io/codecov/c/github/drift-cli/drift?style=flat-square)](https://codecov.io/gh/drift-cli/drift)
[![Downloads](https://img.shields.io/github/downloads/drift-cli/drift/total?style=flat-square)](https://github.com/drift-cli/drift/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](#-licence)

</div>

---

## ✨ Features

- 🔍 **Drift detection**: compare live infrastructure against your declared state in seconds
- 🧮 **Semantic diffs**: ignores formatting noise and reports only meaningful changes
- 🔁 **Reconcile mode**: apply fixes interactively or in bulk with `--auto`
- 🧩 **Pluggable providers**: AWS, GCP, Azure, Kubernetes, and plain files out of the box
- ⚡ **Blazing fast**: parallel scanning with smart caching[^1]
- 📊 **Multiple output formats**: human-friendly tables, JSON, JUnit XML, or SARIF
- 🔐 **Secret-aware**: automatically redacts sensitive values in every report
- 🪝 **CI-ready**: non-zero exit codes and GitHub Actions annotations built in

---

## 📦 Installation

### 🍎 macOS (Homebrew)

```bash
brew install drift-cli/tap/drift
```

### 🐧 Linux (install script)

```bash
curl -fsSL https://get.drift.dev/install.sh | sh
```

### 🪟 Windows (winget)

```powershell
winget install DriftCLI.Drift
```

Verify the installation:

```bash
drift --version
```

---

## 🚀 Usage

```bash
drift <command> [flags]
```

| Command            | Description                                         | Example                                  |
| ------------------ | --------------------------------------------------- | ---------------------------------------- |
| `drift init`       | Create a `drift.json` config in the current folder  | `drift init --provider aws`              |
| `drift scan`       | Scan live resources and detect drift                | `drift scan --env production`            |
| `drift diff`       | Show a detailed diff for a specific resource        | `drift diff s3://my-bucket`              |
| `drift reconcile`  | Bring live state back in line with declared state   | `drift reconcile --auto --dry-run`       |
| `drift report`     | Export results in a chosen format                   | `drift report --format sarif > out.sarif`|
| `drift watch`      | Continuously monitor for drift on an interval       | `drift watch --interval 5m`              |

### Common flags

| Flag              | Short | Default      | Description                          |
| ----------------- | ----- | ------------ | ------------------------------------ |
| `--config`        | `-c`  | `drift.json` | Path to the config file              |
| `--env`           | `-e`  | `default`    | Target environment                   |
| `--format`        | `-f`  | `table`      | Output format                        |
| `--quiet`         | `-q`  | `false`      | Suppress everything except errors    |
| `--verbose`       | `-v`  | `false`      | Enable debug logging                 |

---

## ⚙️ Configuration

`drift` looks for a `drift.json` file in the current directory by default:

```json
{
  "$schema": "https://drift.dev/schema/v1.json",
  "version": 1,
  "providers": {
    "aws": {
      "region": "eu-west-1",
      "profile": "default"
    },
    "kubernetes": {
      "context": "prod-cluster",
      "namespaces": ["api", "workers"]
    }
  },
  "environments": {
    "staging": { "source": "./state/staging" },
    "production": { "source": "./state/production" }
  },
  "ignore": [
    "tags.LastModified",
    "metadata.annotations.kubectl.kubernetes.io/*"
  ],
  "output": {
    "format": "table",
    "redactSecrets": true
  },
  "cache": {
    "enabled": true,
    "ttl": "10m"
  }
}
```

> [!NOTE]
> `drift reconcile` never modifies resources without confirmation unless you pass `--auto`. Pair it with `--dry-run` first to preview every change it would make.

---

## 🗺️ How it works

```mermaid
flowchart LR
    A[drift.json] --> B[Load declared state]
    C[Cloud / Cluster APIs] --> D[Fetch live state]
    B --> E{Semantic diff}
    D --> E
    E -- No changes --> F[✅ Exit 0]
    E -- Drift found --> G[📊 Report]
    G --> H{Reconcile?}
    H -- Yes --> I[Apply fixes]
    H -- No --> J[❌ Exit 1]
    I --> D
```

---

## ❓ FAQ

<details>
<summary><strong>Does drift replace Terraform or Pulumi?</strong></summary>

No. `drift` complements IaC tools. It reads their state (or plain declarative files) and tells you when reality has diverged, so you can fix it with whichever tool you already use.

</details>

<details>
<summary><strong>Is it safe to run in production?</strong></summary>

Yes. `drift scan` and `drift diff` are strictly read-only and require only read permissions. Only `drift reconcile` performs writes, and it asks for confirmation by default.

</details>

<details>
<summary><strong>How do I use drift in CI?</strong></summary>

Run `drift scan --format sarif` and upload the result, or rely on the exit code: `0` means no drift, `1` means drift was detected, and `2` means an error occurred.

```yaml
- name: Check for drift
  run: drift scan --env production --quiet
```

</details>

<details>
<summary><strong>Can I write my own provider?</strong></summary>

Absolutely. Providers are standalone binaries that speak a simple JSON-over-stdio protocol. See `docs/providers.md` for the spec and a starter template.

</details>

---

## 📄 Licence

Distributed under the **MIT Licence**. See [`LICENSE`](LICENSE) for the full text.

Copyright © 2026 The drift Authors.

[^1]: Cached results are stored in `~/.cache/drift` and invalidated automatically after the configured `ttl` or whenever `drift.json` changes.
