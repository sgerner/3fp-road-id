import { marked } from 'marked';
import sanitizeHtml from 'sanitize-html';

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
		table: ['data-stackable'],
		td: ['data-label']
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
		blockquote: (tagName, attribs) => {
			const callout = safeTrim(attribs['data-callout']).toLowerCase();
			if (ALLOWED_CALLOUT_SET.has(callout)) {
				return { tagName, attribs: { 'data-callout': callout } };
			}
			return { tagName, attribs: {} };
		}
	}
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

export function splitMarkdownIntoSections(markdown) {
	const lines = safeTrim(markdown).replace(/\r\n?/g, '\n').split('\n');
	const headingMatches = lines
		.map((line, index) => {
			const match = line.match(/^(#{1,6})\s+(.*)$/);
			return match
				? { index, depth: match[1].length, raw: line, text: stripMarkdown(match[2]) }
				: null;
		})
		.filter((heading) => heading !== null);

	const splitDepth = headingMatches.some((heading) => heading.depth === 2)
		? 2
		: headingMatches.some((heading) => heading.depth === 1)
			? 1
			: null;

	if (!splitDepth) {
		return {
			introMarkdown: safeTrim(markdown),
			sections: []
		};
	}

	const boundaryIndexes = headingMatches
		.filter((heading) => heading.depth === splitDepth)
		.map((heading) => heading.index);

	const introLines = lines.slice(0, boundaryIndexes[0]);
	const sections = boundaryIndexes.map((startIndex, index) => {
		const endIndex = boundaryIndexes[index + 1] ?? lines.length;
		const chunk = lines.slice(startIndex, endIndex).join('\n').trim();
		const heading = headingMatches.find((item) => item.index === startIndex);
		return {
			title: heading?.text || `Section ${index + 1}`,
			markdown: chunk
		};
	});

	return {
		introMarkdown: introLines.join('\n').trim(),
		sections
	};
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

function stampRowCells(rowHtml, headers) {
	let colIndex = 0;
	return rowHtml.replace(/<(th|td)\b([^>]*)>([\s\S]*?)<\/\1>/gi, (cellMatch, tag, attrs, inner) => {
		const label = headers[colIndex] || '';
		colIndex += 1;
		if (tag.toLowerCase() !== 'td' || !label) return cellMatch;
		return `<td${attrs} data-label="${escapeHtmlAttribute(label)}">${inner}</td>`;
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
		let skipLeadingBodyRow = false;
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
					skipLeadingBodyRow = true;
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
			let theadSkipped = false;
			stampedBody = maskedInner.replace(
				/<thead\b[^>]*>[\s\S]*?<\/thead>|<tr\b([^>]*)>([\s\S]*?)<\/tr>/gi,
				(segment, trAttrs, trInner) => {
					if (!theadSkipped && /^<thead\b/i.test(segment)) {
						theadSkipped = true;
						return segment;
					}
					return `<tr${trAttrs}>${stampRowCells(trInner, headers)}</tr>`;
				}
			);
		} else {
			let rowIndex = 0;
			stampedBody = maskedInner.replace(
				/<tr\b([^>]*)>([\s\S]*?)<\/tr>/gi,
				(rowMatch, trAttrs, trInner) => {
					const currentRow = rowIndex;
					rowIndex += 1;
					if (skipLeadingBodyRow && currentRow === 0) return rowMatch;
					return `<tr${trAttrs}>${stampRowCells(trInner, headers)}</tr>`;
				}
			);
		}

		return `<table${openAttrs} data-stackable="true">${restoreNested(stampedBody)}</table>`;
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

	// Normalize anchor hrefs before sanitize-html runs scheme checks
	updated = updated.replace(
		/(<a\b[^>]*?\bhref=)(["'])([\s\S]*?)\2/gi,
		(_match, prefix, quote, rawHref) => {
			const decoded = rawHref.replace(/&amp;/g, '&');
			const normalizedHref = normalizeLearnHref(decoded);
			return `${prefix}${quote}${escapeHtmlAttribute(normalizedHref)}${quote}`;
		}
	);

	return updated.replace(
		/__LEARN_MASKED_CODE_(\d+)__/g,
		(_, idx) => maskedBlocks[Number(idx)] ?? ''
	);
}

/**
 * @param {string} markdown
 * @param {{ headings?: Array<{ id: string, [key: string]: any }> | null }} [options]
 */
export async function renderLearnMarkdown(markdown, { headings = null } = {}) {
	const rawHtml = await marked.parse(markdown || '');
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
