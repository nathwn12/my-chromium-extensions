# Privacy Policy

Audio Suite processes audio locally in the browser.

## Data Collection

- No audio is uploaded or transmitted.
- No browsing history is collected.
- No personal data is sold or shared.

## Permissions

- `storage` is used to save per-site enable/disable state, output trim, loudness target and limiter ceiling locally.
- `scripting` registers the extension's own content script for hosts you switch on, and injects the extension's own page hook into those pages so their audio can be routed through the normalizer. A host you have merely visited may carry an idle script where host access was already granted, but nothing is activated there unless you switch it on; an excluded host has none registered, and nothing is injected into browser, extension or web store pages.
- `optional_host_permissions` declares `http://*/*` and `https://*/*` as optional, never required at install. Host access is requested only when you switch a site on (just that site's origins) or turn on the global default (both broad patterns). If you deny the request, the site stays off; switching it on again asks again. The extension registers and activates its scripts only on hosts you switch on, that are not excluded, and whose host permission is granted, and refuses browser, extension and web store pages. The audio worklet is web-accessible on all URLs because any granted site can load it; it is code only and loads only where the extension injects.

## Local per-site preferences

- One record per site key is kept in `chrome.storage.local`: whether the site is active, its output trim, loudness target and limiter ceiling, and whether it is excluded.
- That record stays on this device. It is never sent to a server, never synced to an account, and no analytics or telemetry reads it.
- Clearing the extension's data or uninstalling the extension removes it.

## Contact

If this policy needs a support contact or website URL, add it before Chrome Web Store submission.
