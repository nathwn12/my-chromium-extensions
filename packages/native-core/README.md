# Native core

Vendored fan-out source for the native layer of the three presence-family
extensions. It is not a package: there is no `package.json`, no build step and
no runtime consumer at this path.

`scripts/native-sync.mjs` copies these four files byte-for-byte into each
package's committed `native/` and `scripts/` paths. The copies are static,
committed files, exactly like `ui-kit`. `scripts/native-check.mjs` fails on
hash drift; `crunchy-presence` is allowlisted as overriding `ipc.mjs` and
`arrpc.mjs`, which carry fixes that are a separate merge decision.

- `extension-key.mjs` -> `scripts/extension-key.mjs`
- `native-framing.mjs` -> `native/native-framing.mjs`
- `ipc.mjs` -> `native/ipc.mjs`
- `arrpc.mjs` -> `native/arrpc.mjs`
