# Isolated AI JSON values

The source, build script and licenses are copied unchanged from serde_json
1.0.154, crates.io checksum
`e7e9cc8b1b85264074fbcc02a88680c4096b1e47df8f739dceb03bf482f04bd6`.
Only the Cargo package identity and local library-test configuration differ.
The upstream library and build script are not patched.

The AI connections parser needs numeric overflow to retain its numeric type
until input validation, then serialize as JSON null like JSON.stringify. Its
arbitrary_precision feature must not unify into the host's session verifier or
other domain parsers. A distinct local package identity isolates those features.
Only AI connections depends on this package. Host values cross through explicit
serialization adapters; no implementation of session verification changes.

Upstream tests are not registered as local product tests. The AI JSON grammar,
number, deep-value, private-looking-key, wire, persistence and provider corpus
tests exercise the local dependency; the unchanged host session corpus is also
run with AI connections linked. Both upstream licenses are included.
