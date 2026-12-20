# Offline profile transfer

Close Codevalanche first. Use an archive you created yourself. The digest detects
accidental changes, it does not authenticate the author or encrypt the contents.
Treat the archive like your private project history. Keep it in a private folder.

Both the Desktop executable and `codevalanche-portable` accept the same commands.
Pass absolute local paths. For example, from PowerShell in a folder containing
the Desktop executable, with a fictional source folder and an existing parent folder

```powershell
$desktop = (Resolve-Path .\codevalanche-desktop-shell.exe).Path
& $desktop --profile-export 'E:\Sandbox\Source' 'E:\Sandbox\Transfer.cvprofile' | Out-Host
if ($LASTEXITCODE -ne 0) { throw 'Export failed' }
& $desktop --profile-import 'E:\Sandbox\Transfer.cvprofile' 'E:\Sandbox\Restored' | Out-Host
if ($LASTEXITCODE -ne 0) { throw 'Import failed' }
```

The first argument selects the operation. Exit code 0 means success. The command
never starts Studio, signs in, resolves the default user directory, or opens a browser.
Use a new archive name and a new or empty destination directory. The transfer never
switches your active profile. Keep the original until you have checked the copy.

## What travels

* Project registrations, conversation lists, message history and checkpoints,
  stored drafts, goals, turn ledgers, generated pictures and indexed upload bytes.
  Messages can also reference files produced by agents inside managed project
  folders. The exporter replays the messages and takes just the referenced files.
  Missing, protected or external files stop the transfer.
* Settings and Studio preferences. Connection identities and labels come from
  the native slot, managed and ACP records. Sign in again and reconfigure local
  launches on the destination. The command never opens the credential store.
* Mission history, project settings, agents, inbox, dependencies, checks, steps,
  budgets and deliveries. Active missions are stopped, live agent runs are detached.
  The application creates the destination database. Only selected records cross
  the boundary. The source must use the current schema.

## Boundaries

* The transfer creates local project folders. It never follows an external project
  pointer, copies a repository or grants access to the original folder. Projects
  whose only metadata lives outside the profile need to be migrated first.
* Account homes, API key stores, active approvals, tool authorizations, pending
  actions, shell commands from ACP configurations, browser history and caches
  are excluded. Recognized credential fields and vendor token patterns in
  history stop the transfer. Arbitrary text and binary attachments can contain
  private information that cannot be detected automatically.
* This format handles the standard profile layout. Files kept only in the
  browser or at custom paths outside the profile are outside the archive.
* Version 1 accepts up to 500,000 entries, 256 MiB per entry (including encoded
  attachments or the aggregate mission record) and 32 GiB in total. Invalid
  paths, links, duplicate entries, invalid data and integrity failures abort the
  command. Prefer a new directory for a single rename at publication. Existing
  empty directories receive entries only after validation.

## Local verification

From `desktop/native/rust`, run `cargo test --locked -p codevalanche-portable`.
Set `PORTABLE_TEST_SHELL` to the absolute path of a freshly built Desktop
executable to exercise the same cases through its command-line entry point.
The tests create disposable synthetic profiles under the system test temp root.
The combined test uses the optional trailing `--test-mode` argument and isolates
the application data directory. Set `PORTABLE_KEEP_SAMPLE=1` to retain that
test's synthetic source, archive and restored profile for inspection.
