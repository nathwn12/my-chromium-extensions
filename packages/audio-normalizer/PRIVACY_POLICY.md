# Privacy Policy

Audio Suite processes audio locally in the browser.

## Data Collection

- No audio is uploaded or transmitted.
- No browsing history is collected.
- No personal data is sold or shared.

## Permissions

- `storage` is used to save per-site enable/disable state, output trim, loudness target and limiter ceiling locally.
- `scripting` registers the extension's own content script for hosts you visit or switch on, and injects the extension's own page hook into those pages so their audio can be routed through the normalizer. On a host you have not switched on, the script and hook stay idle and nothing is activated; an excluded host has none registered, and nothing is injected into browser, extension or web store pages.
- `host_permissions` requests `http://*/*` and `https://*/*` at install time, because any site can be switched on. Chrome therefore grants host access broadly up front, wider than everyday use: the extension injects and activates its scripts only on hosts you switch on, never on excluded hosts, and refuses browser, extension and web store pages. The audio worklet is web-accessible on all URLs for the same reason; it is code only and loads only where the extension injects.

## Local per-site preferences

- One record per site key is kept in `chrome.storage.local`: whether the site is active, its output trim, loudness target and limiter ceiling, and whether it is excluded.
- That record stays on this device. It is never sent to a server, never synced to an account, and no analytics or telemetry reads it.
- Clearing the extension's data or uninstalling the extension removes it.

## Contact

If this policy needs a support contact or website URL, add it before Chrome Web Store submission.
