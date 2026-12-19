# Client link audit

Reviewed Svelte link builders, URL checks and text renderers against the shared security and microsite helpers.

- `AutoLinkText` copies the platform route list and microsite prefix logic from `microsites/host.js` and `microsites/capabilities.js`. Each new platform route requires two updates. Use `scopeMicrositeHref` for root-relative links.
- The same component accepts Markdown destinations by prefix and emits bare links separately. Both paths miss checks for credentials and backslashes. Validate both with `safeNavigationUrl`, keep rejected input as text and preserve original spelling for valid external links. Check the scoped path as well, since the base path changes the destination.
- The Learn hub and category page repeat the same result-link selection and internal path guard. Share that decision while keeping search state local to each page. Only active server results should link to matched sections.

The ride detail renderer shortens display labels and the assistant distinguishes same-page focus from external navigation. Those use cases have separate behavior and remain independent.

Coverage includes rendered links, plain text previews, microsite paths and reserved routes, malformed destinations and Learn search fallback.

The two URL validators also repeat the same control character and backslash checks. Run those once per value, keeping root-relative paths exclusive to navigation. Markdown allows document-relative references, so it retains its own resolution policy.
