# Export logs

Settings → Provide feedback has one **Export logs** button. It is the only way
Codevalanche packs diagnostics.

One click collects the recent logs, redacts them and opens the save dialog. The
person picks where the zip goes. **Codevalanche sends nothing anywhere**: there is
no upload, no telemetry and no background collection.

## What is in the zip

| File | What it holds |
| --- | --- |
| `versions.json` | App version, the CLI versions last observed, the operating system |
| `app-log.txt` | The app log (recent entries) |
| `sidecar-log.txt` | The background service log |
| `engine-host-log.txt` | The local engine control log |
| `local-engine-log.txt` | The local engine's own log |
| `local-models.json` | Which local models are installed (label, size, state) |
| `settings.json` | A fixed list of preference fields, never credentials |

A file whose source does not exist is left out. Logs are cut to their newest 128 KiB.
The zip is at most 2 MiB.

## What is never in it

Prompts, conversations, project files, keys, tokens, cookies, email addresses
and personal paths. Every text goes through the same redaction the app log
uses (`lib/desktop/diagnostics/codevalancheDiagnosticsRedaction.ts`, mirrored in
Rust by `desktop_diagnostic_redaction.rs`), and the zip is refused if a secret
is still found in it.

## Who answers

The desktop shell answers the `diagnostic-pack` route itself
(`desktop/src-tauri/src/native_route_diagnostic_export.rs`): `prepare` collects
one redacted snapshot, `download` zips exactly that snapshot (never a fresh
collection), `discard` drops it. Snapshots live five minutes, at most four at a time.
