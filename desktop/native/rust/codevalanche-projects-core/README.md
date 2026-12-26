# codevalanche-projects-core

This crate provides project filesystem checks and writes, native file identity,
project errors and answer timing. Its public entry is `src/lib.rs`. Use
`fs::checked_path` for contained paths and `fs::verified_file_revision` for
a revision of an existing file.

`codevalanche-projects` reexports the shared types and modules for consumers of
the original API. The project registry, request handlers and Git remain in
that crate. The core does not link them.

`tests/files.rs` exercises paths, revisions and Unix permissions. On Windows,
the native directory witness runs in this crate and the registry junction
scenario runs in `codevalanche-projects`.
