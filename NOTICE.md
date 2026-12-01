# Third-party notices

## Ported code (Apache-2.0)

`src/host/native-protocol.js`, `src/host/native-broker.js`,
`src/host/canvas-opener.js`, `src/host/native-remote.js` and the client-side
protocol subset (planned) are ports of:

> tiwe0/GeoChat · plugins/deepseek-harness · src/native-protocol.ts,
> src/native-broker.ts, src/canvas-opener.ts, src/native-remote.ts
> Copyright 2026 tiwe0 — Apache License 2.0
> https://github.com/tiwe0/GeoChat/tree/master/plugins/deepseek-harness

Ported 2026-12-01 for geogebra-dsh's native Remote transport. Wire shapes and
the protocol version are kept identical to the upstream implementation so both
clients speak one protocol; package identity and naming differ. The Apache-2.0
license text applies to those files; the rest of geogebra-dsh keeps its own
terms (see LICENSE).

## GeoGebra (vendored build)

`vendor/GeoGebra/` — GeoGebra HTML5 app, © GeoGebra GmbH. Non-commercial use
only, attribution required. See LICENSE (GeoGebra terms) and
vendor/README.md for what is bundled and why.
