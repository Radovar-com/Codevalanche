# Chat replay bank

The committed bank contains **330 semi-synthetic conversations and one for each source added later**, not real model recordings. It combines statically extracted CLI frames, deterministically reconstructed dynamic fixture expressions, facade-request message structures, and generated cases using the native event shapes already read by the application. `bank/sources.json` distinguishes original frame hashes, reconstructed frame hashes, and excluded schema/helper metadata. Executable fixture expressions are never evaluated.

Each conversation preserves its native input frames and durable journal. Every journal prefix has independent SHA-256 references for the canonical state, Studio projection, tool steps and Run-OS projection. The public snapshot establishes independent references for the exported examples. Capture checks every library blob against the first commit in the full public history. `verify` only reads references and fails on any changed prefix or digest. The bank is not an execution of the real providers and does not prove every runtime branch in an arbitrary test program.

```sh
npm run chat:replay:verify
npm run verifica:schimbarea -- --suita test:astra-123:replay
```

A new test that contains CLI frames is a new source. The bank test names it until it is recorded:

```sh
node scripts/astra123/replay-bank.mts add
```

It gets a conversation of its own, after the others, with references from the code at that moment. The conversations and references already in the bank are not touched.

The generator refuses an existing bank. To create a separate baseline bank, export the first public commit’s `lib` tree into a temporary directory, make the repository's installed dependencies available to that tree, and run:

```sh
ASTRA123_ORACLE_ROOT="$oracle_directory" node scripts/astra123/replay-bank.mts generate "$new_bank_directory"
```

The canonical references must not be refreshed to make a regression pass. A change to intended behavior needs an individually documented difference and review.

The separate render benchmark needs an independently reviewed comparison commit in ASTRA123_PERFORMANCE_BASE. Its speed threshold is unchanged.

## Record on a person’s computer

Log in normally using the installed, unmodified official CLI first. The recorder uses that CLI and inherits its login; it does not configure credentials or change application/provider policy. These commands execute a real turn and can run tools according to the official CLI's existing permissions:

```sh
npm run chat:replay:record -- --provider claude --prompt "Describe this workspace."
npm run chat:replay:record -- --provider codex --prompt "Describe this workspace."
npm run chat:replay:record -- --provider local --prompt "Describe this workspace."
```

`local` launches the official Codex CLI with its `--oss` option. It requires the person's existing local engine setup. `claude` launches the official CLI's print/stream-json mode; `codex` launches exec/json mode. The recorder does not patch or replace either CLI. No real provider login or conversation was available in the development environment; the command is tested with false data and a fake CLI process.

An existing native JSONL capture can be imported with an explicit provenance attestation:

```sh
npm run chat:replay:record -- --provider claude --input capture.jsonl --cli-version 2.1.296 --attest-human-login
```

Use `--bank DIRECTORY` for a separate bank. The recorder keeps stdout only in memory until anonymization; stderr is discarded. It retains known structural fields and typed telemetry, hashes identifiers consistently, removes unknown keys, and replaces prose, tool inputs, commands, file contents, paths, emails and credentials. Tool-result content is removed as a whole, including structured or numeric values. Diagnostics do not echo malformed input. This deliberately removes textual meaning; an anonymized capture tests structural/event behavior, not the model's original answer. Real captures are marked `recorded-anonymized`; provenance is a person's attestation, not cryptographic proof of provider execution. Failures, cancellation and incomplete turns remain those outcomes. During an active CLI turn, terminal Ctrl+C keeps the recorder alive until the unchanged foreground CLI exits and the anonymized stopped entry is written. Complete JSON frames are retained; an unterminated final fragment cut by the interrupt is omitted. Earlier complete malformed lines still fail without echoing raw data. A terminal already delivers SIGINT to the foreground CLI, so the recorder does not forward a duplicate, including when its standard streams are redirected. Without a controlling terminal, a parent-only SIGINT is forwarded once. The CLI remains in its normal process group and inherits the same stdin.

Node does not expose the sender of a SIGINT. Consequently, sending SIGINT only to the recorder's PID while it is attached to a controlling terminal does not forward another signal to the CLI; use terminal Ctrl+C for that interactive case. The recorder waits for the official CLI to close and does not force-kill it or its descendants. These signal cases were verified with a fake CLI on Linux, including a real PTY; native Windows and macOS signal handling is NERULAT.

Each new recording explicitly labels its reference origin as the current product at recording time; the initial semi-synthetic corpus keeps the fixed baseline receipt.

Linux command and fake-process checks were run. Real Windows and macOS runs remain **NERULAT**; use the same verification and recording commands after installing Node 24.24.0, dependencies and the official CLI on that machine.
