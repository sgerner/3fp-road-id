<script>
	import { scopeMicrositeHref } from '#lib/microsites/capabilities.js';
	import { safeNavigationUrl } from '#lib/security/urls.js';

	/** @type {Record<string, any>} */
	let { text = '', className = '', linkClass = '', plainText = false, basePath = '' } = $props();

	const LINK_PATTERN =
		/(?:\[([^\]]+)\]\(((?:(?:https?:\/\/|mailto:|tel:)[^)]+|\/[^)]*))\))|((?:https?:\/\/|www\.)[^\s<]+)/gi;

	/**
	 * @param {string} href
	 * @param {string} base
	 */
	function safeHref(href, base) {
		if (!href.startsWith('/')) return safeNavigationUrl(href) ? href : '';
		// Internal paths must be ASCII. Keep existing escapes and encode Unicode text.
		const path = href.replace(/[^\p{ASCII}\p{Surrogate}]+/gu, encodeURIComponent);
		if (!safeNavigationUrl(path)) return '';
		return base ? safeNavigationUrl(scopeMicrositeHref(path, base)) : path;
	}

	/**
	 * @param {any} value
	 * @param {any} rawBasePath
	 */
	function parseSegments(value, rawBasePath) {
		const source = typeof value === 'string' ? value : String(value ?? '');
		if (!source) return [];

		/** @type {any} */
		const segments = [];
		let lastIndex = 0;
		for (const match of source.matchAll(LINK_PATTERN)) {
			const matched = match[3] ?? '';
			const start = match.index ?? 0;
			const end = start + (match[0]?.length || 0);

			if (start > lastIndex) {
				segments.push({ type: 'text', text: source.slice(lastIndex, start) });
			}

			if (match[1] !== undefined) {
				const markdownHref = safeHref(match[2].trim(), rawBasePath);
				segments.push(
					markdownHref
						? { type: 'link', text: match[1], href: markdownHref }
						: { type: 'text', text: match[0] ?? '' }
				);
				lastIndex = end;
				continue;
			}

			let linkText = matched;
			let trailing = '';
			while (/[),.;!?]$/.test(linkText)) {
				trailing = linkText.slice(-1) + trailing;
				linkText = linkText.slice(0, -1);
			}

			if (linkText) {
				const href = safeHref(
					/^www\./i.test(linkText) ? `https://${linkText}` : linkText,
					rawBasePath
				);
				segments.push(
					href ? { type: 'link', text: linkText, href } : { type: 'text', text: linkText }
				);
			}
			if (trailing) {
				segments.push({ type: 'text', text: trailing });
			}

			lastIndex = end;
		}

		if (lastIndex < source.length) {
			segments.push({ type: 'text', text: source.slice(lastIndex) });
		}

		return segments;
	}

	/** @type {any} */
	const segments = $derived(parseSegments(text, basePath));
</script>

<span class={className}>
	{#each segments as segment, idx (idx)}
		{#if segment.type === 'link' && !plainText}
			<a
				href={segment.href}
				target={/^https?:\/\//i.test(segment.href) ? '_blank' : undefined}
				rel={/^https?:\/\//i.test(segment.href) ? 'noopener noreferrer' : undefined}
				class={linkClass ||
					'text-primary-600-300 decoration-primary-500/60 wrap-anywhere underline underline-offset-2'}
			>
				{segment.text}
			</a>
		{:else if segment.type === 'link'}
			<span class="wrap-anywhere">{segment.text}</span>
		{:else}
			{segment.text}
		{/if}
	{/each}
</span>
