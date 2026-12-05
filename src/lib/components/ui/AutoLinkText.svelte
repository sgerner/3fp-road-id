<script>
	/** @type {Record<string, any>} */
	let { text = '', className = '', linkClass = '', plainText = false, basePath = '' } = $props();

	const RESERVED_MICROSITE_SLUGS = new Set([
		'admin',
		'api',
		'auth',
		'donate',
		'groups',
		'learn',
		'merch',
		'privacy',
		'profile',
		'ride',
		'roadid',
		'site',
		'terms',
		'volunteer'
	]);

	const LINK_PATTERN =
		/(?:\[([^\]]+)\]\(((?:(?:https?:\/\/|mailto:|tel:)[^)]+|\/[^)]*))\))|((?:https?:\/\/|www\.)[^\s<]+)/gi;

	/**
	 * @param {any} rawBasePath
	 */
	function normalizeBasePath(rawBasePath) {
		const raw = String(rawBasePath || '')
			.trim()
			.replace(/\/+$/, '');
		if (!raw || raw === '/') return '';
		return raw.startsWith('/') ? raw : `/${raw}`;
	}

	/**
	 * @param {string} href
	 * @param {any} rawBasePath
	 */
	function scopeRootRelativeHref(href, rawBasePath) {
		if (!href.startsWith('/') || href.startsWith('//')) return href;
		const cleanBase = normalizeBasePath(rawBasePath);
		if (!cleanBase) return href;

		const [pathAndQuery, rawHash = ''] = href.split('#', 2);
		const hash = rawHash ? `#${rawHash}` : '';
		const queryIndex = pathAndQuery.indexOf('?');
		const rawPathname = queryIndex === -1 ? pathAndQuery : pathAndQuery.slice(0, queryIndex);
		const query = queryIndex === -1 ? '' : pathAndQuery.slice(queryIndex);

		if (!rawPathname || rawPathname === '/') {
			return `${cleanBase}${query}${hash}`;
		}

		const firstSegment = rawPathname.split('/').filter(Boolean)[0]?.toLowerCase() || '';
		if (firstSegment && RESERVED_MICROSITE_SLUGS.has(firstSegment)) {
			return `${rawPathname}${query}${hash}`;
		}
		if (rawPathname === cleanBase || rawPathname.startsWith(`${cleanBase}/`)) {
			return `${rawPathname}${query}${hash}`;
		}
		return `${cleanBase}${rawPathname}${query}${hash}`;
	}

	/**
	 * @param {any} value
	 * @param {any} rawBasePath
	 */
	function safeHref(value, rawBasePath) {
		const href = String(value || '').trim();
		if (/^(?:https?:\/\/|mailto:|tel:)/i.test(href)) {
			return href;
		}
		if (href.startsWith('/') && !href.startsWith('//')) {
			return scopeRootRelativeHref(href, rawBasePath);
		}
		return '';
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
			const markdownLabel = match[1] ?? '';
			const markdownHref = safeHref(match[2], rawBasePath);
			const matched = match[3] ?? '';
			const start = match.index ?? 0;
			const end = start + (match[0]?.length || 0);

			if (start > lastIndex) {
				segments.push({ type: 'text', text: source.slice(lastIndex, start) });
			}

			if (match[1] !== undefined) {
				segments.push(
					markdownHref
						? { type: 'link', text: markdownLabel, href: markdownHref }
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
				segments.push({
					type: 'link',
					text: linkText,
					href: linkText.startsWith('www.') ? `https://${linkText}` : linkText
				});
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
