# Component catalog

A local viewer for the shared components in `components/ui`. It mounts every
component in light and dark themes so changes can be compared side by side.

```bash
node --experimental-strip-types tools/design-review/build.mjs --catalog
node --experimental-strip-types tools/design-review/server.mjs --catalog
```

The server binds to `127.0.0.1` only and picks a free port. Notes taken in the
viewer stay on your machine. See [components/ui/README.md](../../components/ui/README.md)
for how the catalog finds components.
