# Mix · Editing and export boundaries

**The project owns the edit.** React components display snapshots and submit typed operations.
Local analysis and Codex produce proposals. The project validates them against the source
and the state on which each proposal was made. One accepted group is one history entry.
The native exporter receives a snapshot and cannot change that history. A new exporter
must not introduce a second undo stack.

| Responsibility | Owning code | Keep outside |
| --- | --- | --- |
| Operations, source coordinates, history | `timeline.ts`, `captions.ts` | Browser and provider dependencies |
| Suggestions and stale-edit checks | `plan.ts` | Paths, media bytes, account state |
| Persistent version 1 | `session.ts` | File payloads, requests, secrets |
| Time mapping, aspect ratio, fitted fades and native request | `renderPlan.ts` | React, Tauri, FilmCraft API names |
| Browser UI and media APIs | `app/studio/_components/video` | Persistent copies of the user's media |
| Authorization, byte limits, isolation, private paths | `desktop/src-tauri/src/commands/video*` | Agent-selected executables or paths |
| FilmCraft translation and encoding | `desktop/video-engine` | Shell state, conversation state, provider tools |

## Coordinate and compatibility rules

- Store source times as half-open integer millisecond ranges. A source range occurs at
  most once. Seeking maps the reordered timeline to the source. Captions follow source
  intervals until they are projected into output time. A variant changes framing only.
- Fit audio ramps proportionally to the current duration without destroying the original
  settings. The editor, agent context, WAV mixer, browser export and native request use
  the same rule. Browser audio adds a short ramp at discontinuities and a peak ceiling.
  Do not assume identical samples from other engines.
- Snap cumulative video boundaries at 30 fps. A tie goes to the lower frame for
  FilmCraft. Report a piece that would occupy zero frames before export. Audio-only
  edits do not inherit a video frame limit.
- `desktop/video-engine/fixtures/render-v1.json` is shared between TypeScript,
  the shell parser and the Rust worker. The v1 header has a closed field set.
  The shell provides paths. Version the contract explicitly before adding fields
  that an older binary cannot read. Test the previous fixture and reject mismatches.
- Project serialization and renderer protocol are separate. A future project version
  needs a reader or migration test for old saves. An unknown version disables saving
  to that key. Do not mix changes to file storage with an engine upgrade.

## Where to extend

An additional chat provider should only implement the planning interface. An additional
exporter consumes an approved snapshot and never parses chat. A second source or an
independent audio layer needs persistent source IDs, project-time offsets, grouping and
a migration from the current single-source format. Do not overload the current segment
ID to mean a path. Test edits crossing layer boundaries, Undo, save and reopen first.

The browser path uses WebCodecs with an in-memory AVC/AAC MP4 writer. A real-time
recording is a separate proof path. The native worker uses a pinned FilmCraft revision
and lockfile. Keep the two small format adapters separate. Test identical cuts, impulse
timing, subtitles, orientation and output limits on both. Never store engine-private
project files as the only editable copy.
