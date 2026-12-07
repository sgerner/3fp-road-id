import { marked } from 'marked';
import sanitizeHtml from 'sanitize-html';
import { decodeHtmlAttributeEntities, rewriteLearnWikiArchiveUrl } from './wikiArchive.js';
import { optimizedImageUrl } from '#lib/media/optimized.js';

marked.setOptions({
	gfm: true,
	breaks: false
});

const ALLOWED_CALLOUT_KINDS = ['info', 'warning', 'success', 'danger'];
const ALLOWED_CALLOUT_SET = new Set(ALLOWED_CALLOUT_KINDS);

function safeTrim(value) {
	if (value === null || value === undefined) return '';
	return String(value).trim();
}

function slugifyHeading(value) {
	return safeTrim(value)
		.toLowerCase()
		.normalize('NFKD')
		.replace(/[^\w\s-]/g, '')
		.replace(/[\s_-]+/g, '-')
		.replace(/^-+|-+$/g, '');
}

/**
 * @param {string} rawHref
 * @returns {string}
 */
function normalizeLearnHref(rawHref) {
	const href = safeTrim(rawHref);
	if (!href) return href;

	const wikiArchiveHref = rewriteLearnWikiArchiveUrl(href);
	if (wikiArchiveHref) {
		return wikiArchiveHref;
	}

	if (
		/^https?:\/\/learn\.3feetplease\.org\/(?:e(?:\/|[?#]|$)|(?:[a-z]{2}\/)?new-page(?:\/|[?#]|$))/i.test(
			href
		)
	) {
		return '/learn/new';
	}

	const numberedMdMatch = href.match(/^(?:\.\/)?\d+-([a-z0-9][a-z0-9-_]*)\.md([?#].*)?$/i);
	if (numberedMdMatch) {
		const slug = slugifyHeading(numberedMdMatch[1]);
		const suffix = numberedMdMatch[2] || '';
		if (slug) return `/learn/${slug}${suffix}`;
	}

	const plainMdMatch = href.match(/^(?:\.\/)?([a-z0-9][a-z0-9-_]*)\.md([?#].*)?$/i);
	if (plainMdMatch) {
		const slug = slugifyHeading(plainMdMatch[1]);
		const suffix = plainMdMatch[2] || '';
		if (slug) return `/learn/${slug}${suffix}`;
	}

	if (
		!/^[a-z][a-z0-9+.-]*:/i.test(href) &&
		!/^[/#.?]/.test(href) &&
		/^[^\s/:@]+@[^\s/:@]+\.[^\s/:@]+(?:\?.*)?$/.test(href)
	) {
		return `mailto:${href}`;
	}

	return href;
}

/**
 * @param {string} rawSrc
 * @returns {string}
 */
function normalizeLearnImageSrc(rawSrc) {
	const src = safeTrim(rawSrc);
	if (!src) return src;
	return rewriteLearnWikiArchiveUrl(src) || src;
}

const sanitizeOptions = {
	allowedTags: [
		'h1',
		'h2',
		'h3',
		'h4',
		'h5',
		'h6',
		'p',
		'br',
		'hr',
		'blockquote',
		'pre',
		'code',
		'strong',
		'em',
		'ul',
		'ol',
		'li',
		'table',
		'thead',
		'tbody',
		'tr',
		'th',
		'td',
		'a',
		'img'
	],
	allowedAttributes: {
		a: ['href', 'name', 'target', 'rel'],
		blockquote: [
			{
				name: 'data-callout',
				values: ALLOWED_CALLOUT_KINDS
			}
		],
		img: ['src', 'alt', 'title'],
		th: [
			{
				name: 'scope',
				values: ['col', 'row']
			}
		]
	},
	allowedSchemes: ['http', 'https', 'mailto'],
	transformTags: {
		a: (tagName, attribs) => {
			/** @type {Record<string, string>} */
			const nextAttribs = {
				...attribs,
				rel: 'noopener noreferrer'
			};
			if (typeof nextAttribs.href === 'string') {
				nextAttribs.href = normalizeLearnHref(nextAttribs.href);
			}
			return { tagName, attribs: nextAttribs };
		},
		img: (tagName, attribs) => {
			/** @type {Record<string, string>} */
			const nextAttribs = { ...attribs };
			if (typeof nextAttribs.src === 'string') {
				nextAttribs.src = optimizedImageUrl(normalizeLearnImageSrc(nextAttribs.src), {
					width: 1200,
					quality: 70
				});
			}
			return { tagName, attribs: nextAttribs };
		},
		blockquote: (tagName, attribs) => {
			const callout = safeTrim(attribs['data-callout']).toLowerCase();
			if (ALLOWED_CALLOUT_SET.has(callout)) {
				return { tagName, attribs: { 'data-callout': callout } };
			}
			return { tagName, attribs: {} };
		}
	},
	exclusiveFilter: (frame) => frame.tag === 'img' && !safeTrim(frame.attribs.src)
};

function stripMarkdown(text) {
	return safeTrim(text)
		.replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
		.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
		.replace(/`([^`]+)`/g, '$1')
		.replace(/(\*\*|__|\*|_|~~)/g, '')
		.trim();
}

export function extractMarkdownHeadings(markdown) {
	const seen = new Map();
	const headings = [];

	marked.walkTokens(marked.lexer(safeTrim(markdown)), (token) => {
		if (token.type !== 'heading') return;
		const depth = token.depth;
		const text = stripMarkdown(token.text);
		if (!text) return;
		const baseId = slugifyHeading(text) || `section-${headings.length + 1}`;
		const count = seen.get(baseId) ?? 0;
		seen.set(baseId, count + 1);
		headings.push({
			depth,
			text,
			id: count ? `${baseId}-${count + 1}` : baseId
		});
	});

	return headings;
}

function escapeHtmlAttribute(value) {
	return safeTrim(value)
		.replace(/&/g, '&amp;')
		.replace(/"/g, '&quot;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;');
}

function extractTableHeaderText(cellHtml) {
	const withLineBreaksSpaced = String(cellHtml || '').replace(/<br\s*\/?>/gi, ' ');
	const stripped = sanitizeHtml(withLineBreaksSpaced, {
		allowedTags: [],
		allowedAttributes: {}
	});
	return stripped
		.replace(/&#(\d+);/g, (_, dec) => {
			const code = Number(dec);
			return Number.isFinite(code) ? String.fromCodePoint(code) : '';
		})
		.replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
			const code = Number.parseInt(hex, 16);
			return Number.isFinite(code) ? String.fromCodePoint(code) : '';
		})
		.replace(/&quot;/g, '"')
		.replace(/&#39;|&apos;/g, "'")
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&amp;/g, '&')
		.replace(/\s+/g, ' ')
		.trim();
}

function replaceTopLevelTables(html, transformTable) {
	const tagPattern = /<\/?table\b[^>]*>/gi;
	let result = '';
	let cursor = 0;
	let depth = 0;
	let tableStart = -1;
	let openTagEnd = -1;
	let openAttrs = '';
	let match;

	while ((match = tagPattern.exec(html)) !== null) {
		const token = match[0];
		const isClosing = token.startsWith('</');
		if (!isClosing) {
			if (depth === 0) {
				result += html.slice(cursor, match.index);
				tableStart = match.index;
				openTagEnd = tagPattern.lastIndex;
				openAttrs = token.slice('<table'.length, -1);
			}
			depth += 1;
		} else if (depth > 0) {
			depth -= 1;
			if (depth === 0 && tableStart !== -1) {
				const innerHtml = html.slice(openTagEnd, match.index);
				result += transformTable(openAttrs, innerHtml);
				cursor = tagPattern.lastIndex;
				tableStart = -1;
				openTagEnd = -1;
				openAttrs = '';
			}
		}
	}

	if (depth > 0 && tableStart !== -1) {
		result += html.slice(tableStart);
	} else {
		result += html.slice(cursor);
	}

	return result;
}

function stampHeaderCells(segmentHtml, scopeValue) {
	return segmentHtml.replace(/<th\b([^>]*)>([\s\S]*?)<\/th>/gi, (_cellMatch, attrs, inner) => {
		const cleanAttrs = String(attrs || '').replace(/\s*scope=(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
		return `<th${cleanAttrs} scope="${scopeValue}">${inner}</th>`;
	});
}

function stampStackableTables(html) {
	return replaceTopLevelTables(html, (openAttrs, innerHtml) => {
		/** @type {string[]} */
		const nestedTables = [];
		const maskedInner = replaceTopLevelTables(innerHtml, (childAttrs, childInner) => {
			const stampedChild = stampStackableTables(`<table${childAttrs}>${childInner}</table>`);
			const token = `__LEARN_NESTED_TABLE_${nestedTables.length}__`;
			nestedTables.push(stampedChild);
			return token;
		});

		/** @type {string[]} */
		let headers = [];
		let hasLeadingHeaderRow = false;
		const theadMatch = maskedInner.match(/<thead\b[^>]*>([\s\S]*?)<\/thead>/i);

		if (theadMatch) {
			const firstHeaderRow = theadMatch[1].match(/<tr\b[^>]*>([\s\S]*?)<\/tr>/i);
			if (firstHeaderRow) {
				const cells = Array.from(firstHeaderRow[1].matchAll(/<(th|td)\b[^>]*>([\s\S]*?)<\/\1>/gi));
				if (cells.some((cell) => cell[1].toLowerCase() === 'th')) {
					headers = cells.map((cell) => extractTableHeaderText(cell[2]));
				}
			}
		} else {
			const firstRow = maskedInner.match(/<tr\b[^>]*>([\s\S]*?)<\/tr>/i);
			if (firstRow) {
				const cells = Array.from(firstRow[1].matchAll(/<(th|td)\b[^>]*>([\s\S]*?)<\/\1>/gi));
				if (cells.length > 0 && cells.every((cell) => cell[1].toLowerCase() === 'th')) {
					headers = cells.map((cell) => extractTableHeaderText(cell[2]));
					hasLeadingHeaderRow = true;
				}
			}
		}

		const restoreNested = (content) =>
			content.replace(/__LEARN_NESTED_TABLE_(\d+)__/g, (_, idx) => nestedTables[Number(idx)] ?? '');

		if (!headers.some(Boolean)) {
			return `<table${openAttrs}>${restoreNested(maskedInner)}</table>`;
		}

		let stampedBody;
		if (theadMatch) {
			let theadStamped = false;
			stampedBody = maskedInner.replace(
				/<thead\b([^>]*)>([\s\S]*?)<\/thead>|<tr\b([^>]*)>([\s\S]*?)<\/tr>/gi,
				(segment, theadAttrs, theadInner, trAttrs, trInner) => {
					if (!theadStamped && /^<thead\b/i.test(segment)) {
						theadStamped = true;
						return `<thead${theadAttrs}>${stampHeaderCells(theadInner, 'col')}</thead>`;
					}
					return `<tr${trAttrs}>${stampHeaderCells(trInner, 'row')}</tr>`;
				}
			);
		} else {
			let rowIndex = 0;
			stampedBody = maskedInner.replace(
				/<tr\b([^>]*)>([\s\S]*?)<\/tr>/gi,
				(_rowMatch, trAttrs, trInner) => {
					const currentRow = rowIndex;
					rowIndex += 1;
					if (hasLeadingHeaderRow && currentRow === 0) {
						return `<tr${trAttrs}>${stampHeaderCells(trInner, 'col')}</tr>`;
					}
					return `<tr${trAttrs}>${stampHeaderCells(trInner, 'row')}</tr>`;
				}
			);
		}

		return `<table${openAttrs}>${restoreNested(stampedBody)}</table>`;
	});
}

const WIKI_CALLOUT_DIRECTIVE_GLOBAL = /\{\s*\.is-(info|warning|success|danger)\s*\}/gi;
const WIKI_DIRECTIVE_TOKEN_GLOBAL =
	/\{\s*\.(?:is-(?:info|warning|success|danger)|links-list)(?:\s+\.(?:is-(?:info|warning|success|danger)|links-list))*\s*\}/gi;

/**
 * Strips Wiki.js callout/list directives outside <pre>/<code> blocks, stamps
 * blockquote[data-callout], and normalizes legacy anchor hrefs before sanitization.
 * @param {string} html
 * @returns {string}
 */
function normalizeWikiDirectivesAndLinks(html) {
	/** @type {string[]} */
	const maskedBlocks = [];
	const masked = String(html || '').replace(
		/<pre\b[^>]*>[\s\S]*?<\/pre>|<code\b[^>]*>[\s\S]*?<\/code>/gi,
		(block) => {
			const token = `__LEARN_MASKED_CODE_${maskedBlocks.length}__`;
			maskedBlocks.push(block);
			return token;
		}
	);

	// Stamp blockquote[data-callout] from trailing <p>{.is-*}</p> right after </blockquote>
	let updated = masked.replace(
		/<blockquote\b([^>]*)>([\s\S]*?)<\/blockquote>\s*<p>\s*\{\s*\.is-(info|warning|success|danger)\s*\}\s*<\/p>/gi,
		(_match, attrs, inner, kind) => {
			const normalizedKind = String(kind).toLowerCase();
			const cleanAttrs = String(attrs || '').replace(
				/\s*data-callout=(?:"[^"]*"|'[^']*'|[^\s>]+)/gi,
				''
			);
			return `<blockquote${cleanAttrs} data-callout="${normalizedKind}">${inner}</blockquote>`;
		}
	);

	// Stamp blockquote[data-callout] from {.is-*} directives inside <blockquote>...</blockquote>
	let prev;
	do {
		prev = updated;
		updated = updated.replace(
			/<blockquote\b([^>]*)>((?:(?!<blockquote\b)[\s\S])*?)<\/blockquote>/gi,
			(fullMatch, attrs, inner) => {
				const matches = Array.from(inner.matchAll(WIKI_CALLOUT_DIRECTIVE_GLOBAL));
				if (!matches.length) return fullMatch;
				const kind = String(matches[matches.length - 1][1] || '').toLowerCase();
				if (!ALLOWED_CALLOUT_SET.has(kind)) return fullMatch;
				const cleanedInner = inner
					.replace(WIKI_DIRECTIVE_TOKEN_GLOBAL, '')
					.replace(/(?:<br\s*\/?>|\s)+(?=<\/p>)/gi, '')
					.replace(/<p>\s*<\/p>/gi, '')
					.trim();
				const cleanAttrs = String(attrs || '').replace(
					/\s*data-callout=(?:"[^"]*"|'[^']*'|[^\s>]+)/gi,
					''
				);
				return `<blockquote${cleanAttrs} data-callout="${kind}">\n${cleanedInner}\n</blockquote>`;
			}
		);
	} while (updated !== prev);

	// Strip any remaining {.is-*} or {.links-list} tokens in non-code HTML
	updated = updated
		.replace(WIKI_DIRECTIVE_TOKEN_GLOBAL, '')
		.replace(/(?:<br\s*\/?>|[ \t]*\n[ \t]*)+(?=<\/(?:p|li)>)/gi, '')
		.replace(/<p>\s*<\/p>/gi, '');

	// Normalize anchor hrefs and image sources before sanitize-html runs scheme checks
	updated = updated.replace(
		/(<a\b[^>]*?\bhref=)(["'])([\s\S]*?)\2/gi,
		(_match, prefix, quote, rawHref) => {
			const decoded = decodeHtmlAttributeEntities(rawHref);
			const normalizedHref = normalizeLearnHref(decoded);
			return `${prefix}${quote}${escapeHtmlAttribute(normalizedHref)}${quote}`;
		}
	);
	updated = updated.replace(
		/(<img\b[^>]*?\bsrc=)(["'])([\s\S]*?)\2/gi,
		(_match, prefix, quote, rawSrc) => {
			const decoded = decodeHtmlAttributeEntities(rawSrc);
			const normalizedSrc = normalizeLearnImageSrc(decoded);
			return `${prefix}${quote}${escapeHtmlAttribute(normalizedSrc)}${quote}`;
		}
	);

	return updated.replace(
		/__LEARN_MASKED_CODE_(\d+)__/g,
		(_, idx) => maskedBlocks[Number(idx)] ?? ''
	);
}

function stripWikiImageDimensions(markdown) {
	/** @type {string[]} */
	const maskedCode = [];
	const masked = String(markdown || '').replace(
		/```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`/g,
		(code) => {
			const token = `__LEARN_MD_CODE_${maskedCode.length}__`;
			maskedCode.push(code);
			return token;
		}
	);
	const cleaned = masked.replace(/(!\[[^\]]*\]\(\s*<?[^\s)>]+)\s+=\d*x\d*(>?\s*\))/gi, '$1$2');
	return cleaned.replace(/__LEARN_MD_CODE_(\d+)__/g, (_, idx) => maskedCode[Number(idx)] ?? '');
}

/**
 * @param {string} markdown
 * @param {{ headings?: Array<{ id: string, [key: string]: any }> | null }} [options]
 */
export async function renderLearnMarkdown(markdown, { headings = null } = {}) {
	const preparedMarkdown = stripWikiImageDimensions(markdown || '');
	const rawHtml = await marked.parse(preparedMarkdown);
	const headingList = headings ?? extractMarkdownHeadings(markdown);
	let headingIndex = 0;
	const htmlWithIds = rawHtml.replace(/<h([1-6])>([\s\S]*?)<\/h\1>/g, (match, level, inner) => {
		const heading = headingList[headingIndex];
		headingIndex += 1;
		if (!heading) return match;
		return `<h${level} id="${heading.id}">${inner}</h${level}>`;
	});

	const directiveNormalizedHtml = normalizeWikiDirectivesAndLinks(htmlWithIds);

	const headingAttributes = {
		h1: ['id'],
		h2: ['id'],
		h3: ['id'],
		h4: ['id'],
		h5: ['id'],
		h6: ['id']
	};

	const normalizedHtml = sanitizeHtml(directiveNormalizedHtml, {
		...sanitizeOptions,
		allowedAttributes: {
			a: sanitizeOptions.allowedAttributes.a,
			blockquote: sanitizeOptions.allowedAttributes.blockquote,
			img: sanitizeOptions.allowedAttributes.img,
			...headingAttributes
		}
	});

	const stampedHtml = stampStackableTables(normalizedHtml);

	return sanitizeHtml(stampedHtml, {
		...sanitizeOptions,
		allowedAttributes: {
			...sanitizeOptions.allowedAttributes,
			...headingAttributes
		}
	});
}
