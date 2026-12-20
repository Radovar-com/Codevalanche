# Rebuilding the common-control corpus

The committed replays are regenerated manually with:

```powershell
node tests/fixtures/fn3b-control/build-fixtures.mjs
```

This generator is not loaded by a test: running tests must not rewrite their
fixtures. The organization checker therefore reports it as statically unused.
The differential runner consumes replays.json and executes the actual TS oracle.
