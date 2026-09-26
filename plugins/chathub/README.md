# Microsoft ChatHub source plugin

This plugin exposes the private M365 Copilot ChatHub SignalR transport as an OpenAI-compatible
`POST /v1/chat/completions` source. The transport adapter vendors the protocol implementation under
`protocol/` for framing, URL construction, streaming, timeouts, cancellation, and session
identifiers.

## One-click login

The channel form's embedded config page drives a browser PKCE login (the Office web Copilot
first-party client, `nativeclient` redirect), so operators never have to hunt for an OID, tenant id,
or access token:

1. Click 「登录 Microsoft 账号」 — the page asks the dashboard to relay `{ action: "start" }` to the
   `chathub.auth` business capability, which returns an authorize URL (the PKCE verifier stays
   server-side, keyed by a single-use 15-minute state).
2. Sign in with the Microsoft account in the popup; the browser lands on
   `login.microsoftonline.com/common/oauth2/nativeclient?code=…`.
3. Paste that URL (or just the code) back and click 「完成登录」 — the page relays
   `{ action: "exchange" }`, the gateway exchanges the code for tokens (the browser cannot: AAD
   rejects cross-origin redemption from a non-SPA redirect), and the decoded claims fill `oid`,
   `tid`, `accessToken`, and `refreshToken` automatically.

`refreshToken` is stored in `pluginExtra` and powers two renewal paths:

- **Automatic** — the data plane (`src/plugins/source/chathub.ts`) checks the access token's expiry
  (recorded `expiresAt`, or the JWT `exp` claim as fallback) before every request and renews it from
  the refresh token when it is within 60 seconds of expiring. Refreshes are deduplicated per
  channel, and the rotated tokens are written back to the channel record with a versionstamp CAS so
  a concurrent operator edit is never clobbered.
- **Manual** — the 「续期令牌」 button on the config page (`{ action: "refresh" }`).

The config page shows a logged-in account card (email/OID, token expiry, with 续期 / 重新授权 /
退出登录 actions) once credentials exist; 退出 clears the stored credentials from the channel form.

The relaying works through the generic admin route
`POST /api/admin/plugins/<pluginId>/business/<capabilityId>`; capability ids must be namespaced
`<pluginId>.…`, so a config page can only invoke capabilities owned by the plugin that rendered it.

## Account import (admin UI extension)

The plugin contributes a browser extension — served unauthenticated from its `static/` directory at
`/plugin/chathub/…` like every plugin's static files — that the dashboard loads through its UI
extension host (`ui.chathub-import`, role `ui`). The entry module (`import-accounts.js`) is only a
shell: toolbar button + native `<dialog>`, filled by fetching the real markup
(`import-accounts.html`) and wiring it through `import-accounts-page.js`. Everything runs in the
console document with the dashboard's own `variables.css`/`components.css`:

1. 「导入账号」 button on the channels toolbar.
2. Paste JSON or pick the `accounts.json` file (toggle tabs; mutually exclusive).
3. The preview marks each account 可导入 / 有提醒 / 不可导入. Required plugin fields (`accessToken`,
   `oid`, `tid`) must exist; a missing or `enc:v1:`-encrypted `refreshToken` imports with a warning
   — the encrypted value is dropped because the data plane could never use it, so the account needs
   one re-authorization in its channel afterwards.
4. Confirm: one ChatHub channel is created per account (`pluginId: "chathub"`, credentials in
   `pluginExtra`, shared model list). Same-name channels are skipped unless explicitly allowed.

## Manual configuration

Configure a channel with:

- `pluginId`: `chathub`
- `pluginExtra.oid`: Microsoft account object id
- `pluginExtra.tid`: Microsoft tenant id
- `pluginExtra.accessToken`: ChatHub access token
- `pluginExtra.refreshToken`: optional; enables automatic and manual token renewal
- `pluginExtra.accountEmail` / `pluginExtra.expiresAt`: maintained by the login flow and the
  auto-refresh path; displayed on the config page
- `pluginExtra.models`: comma-separated model ids exposed to OpenAI clients
- `compat.openai.baseUrl`: any valid HTTPS placeholder (for example `https://substrate.office.com`)
  so the channel can participate in the gateway's existing routing/catalog machinery

The WebSocket endpoint defaults to `wss://substrate.office.com/m365Copilot/Chathub` and can be
overridden with `pluginExtra.endpoint`. ChatHub is private and undocumented; tenant, license, token,
and endpoint behavior may change without notice.
