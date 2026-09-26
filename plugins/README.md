# Plugin development

This directory contains first-party plugin packages. A package is discovered only when it has a
`manifest.json`; loose modules are not loaded.

## Quick start

Create a directory with an entry module and a manifest:

```text
plugins/my-plugin/
  manifest.json
  mod.ts
```

Minimal `manifest.json`:

```json
{
	"id": "my-plugin",
	"name": "My plugin",
	"version": "0.1.0",
	"apiVersion": "1",
	"roles": ["account"],
	"config": { "fields": [] },
	"trust": "in-process",
	"entry": "./mod.ts"
}
```

The entry module must export exactly one `PluginRegistration<Plugin>`. Start from an existing
package in this directory and import shared types/helpers from `src/plugins/base.ts` and
`src/plugins/runtime/index.ts` rather than reaching into application services directly.

Run the package checks before starting the server:

```sh
deno task plugin:validate
deno check --frozen plugins/my-plugin/mod.ts
deno test --frozen --unstable-kv --unstable-worker-options -A plugins/my-plugin
```

`plugin:validate` checks the runtime manifest contract, detects duplicate plugin IDs, verifies that
`entry` and declared UI/assets exist, and rejects unsafe paths. It accepts one or more roots, so an
external package can be checked with `deno task plugin:validate -- /path/to/package`.

## Roles and capabilities

Declare every role used by the registration. A protocol adapter needs `protocol` metadata and a
matching `protocol` registration. A data-plane source needs the `source` role and must run
in-process. Business capabilities (`tool`, `operation`, or `ui`) must use a role declared by the
manifest; capability IDs should be namespaced with the plugin ID.

For an admin UI module, add the `ui` role, put the browser module under the package directory,
declare it in both `ui.entry` and `permissions.assets`, and keep the module's DOM work reversible by
returning a cleanup function from `init(...)`.

## Trust and permissions

Use `in-process` only for trusted code. Isolated plugins must declare a version and communicate
through the brokered runtime; they do not execute data-plane source adapters in the host process.
Network origins, credential names, storage, and static assets are explicit manifest permissions.
Keep the asset allowlist narrow: the host intentionally does not expose `manifest.json` or entry
modules through the asset endpoint.
