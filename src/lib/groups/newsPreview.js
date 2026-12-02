function safeTrim(value) {
	if (value === null || value === undefined) return '';
	return String(value).trim();
}

/**
 * Strip common Markdown syntax into plain preview text.
 * @param {any} markdown
 */
export function stripGroupNewsMarkdown(markdown) {
	return safeTrim(markdown)
		.replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
		.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
		.replace(/`([^`]+)`/g, '$1')
		.replace(/^#{1,6}\s+/gm, '')
		.replace(/^>\s?/gm, '')
		.replace(/^[-*+]\s+/gm, '')
		.replace(/^\d+\.\s+/gm, '')
		.replace(/(\*\*|__|\*|_|~~)/g, '')
		.replace(/\n{2,}/g, '\n')
		.trim();
}

/**
 * Derive a bounded preview blurb from an explicit summary or fallback markdown body.
 * @param {any} post
 * @param {number} [maxLength]
 */
export function buildGroupNewsPreviewText(post, maxLength = 180) {
	const summary = safeTrim(post?.summary);
	const source = summary || stripGroupNewsMarkdown(post?.body_markdown ?? post?.bodyMarkdown ?? '');
	if (!source) return '';
	return source.length > maxLength ? `${source.slice(0, maxLength - 1).trimEnd()}…` : source;
}
