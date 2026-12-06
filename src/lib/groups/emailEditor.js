import { DEFAULT_BRAND_ORIGIN } from '../email/branding.js';

const escapeHtml = (value) =>
	String(value ?? '')
		.replaceAll('&', '&amp;')
		.replaceAll('<', '&lt;')
		.replaceAll('>', '&gt;')
		.replaceAll('"', '&quot;')
		.replaceAll("'", '&#39;');

const safeColor = (value, fallback) =>
	/^#[0-9a-f]{6}$/i.test(String(value ?? '')) ? value : fallback;

const safeWebUrl = (value) => {
	const candidate = String(value ?? '').trim();
	try {
		const parsed = new URL(candidate);
		return ['http:', 'https:'].includes(parsed.protocol) && parsed.hostname
			? parsed.toString()
			: '';
	} catch {
		return '';
	}
};

const blockId = (type) =>
	`email-${type}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

export const EMAIL_BLOCK_OPTIONS = [
	{ type: 'heading', label: 'Headline', description: 'A clear opening idea', icon: 'H' },
	{ type: 'eyebrow', label: 'Label', description: 'A short category line', icon: 'Aa' },
	{ type: 'text', label: 'Text', description: 'Details and body copy', icon: '¶' },
	{ type: 'image', label: 'Image', description: 'A responsive photo', icon: '▧' },
	{ type: 'button', label: 'Button', description: 'One next step', icon: '→' },
	{ type: 'divider', label: 'Divider', description: 'A visual break', icon: '—' }
];

export const MAX_EMAIL_BLOCKS = 30;
export const MAX_EMAIL_HTML_LENGTH = 50000;

export const EMAIL_PURPOSES = [
	{
		id: 'newsletter',
		label: 'Newsletter',
		description: 'A friendly roundup with one clear next step.'
	},
	{
		id: 'announcement',
		label: 'Announcement',
		description: 'A short, focused update people can scan quickly.'
	},
	{
		id: 'event',
		label: 'Event invite',
		description: 'The essential details plus a direct RSVP.'
	},
	{
		id: 'fundraiser',
		label: 'Fundraiser',
		description: 'Lead with impact and make donating effortless.'
	},
	{
		id: 'renewal',
		label: 'Membership renewal',
		description: 'A personal reminder focused on member value.'
	}
];

export const EMAIL_BRAND_PRESETS = [
	{
		id: 'group',
		label: 'Group brand',
		primaryColor: '#84CC16',
		backgroundColor: '#F4F4F5',
		inkColor: '#18181B'
	},
	{
		id: 'sunrise',
		label: 'Sunrise',
		primaryColor: '#EA580C',
		backgroundColor: '#FFF7ED',
		inkColor: '#1C1917'
	},
	{
		id: 'cobalt',
		label: 'Cobalt',
		primaryColor: '#2563EB',
		backgroundColor: '#EFF6FF',
		inkColor: '#172554'
	},
	{
		id: 'grove',
		label: 'Grove',
		primaryColor: '#15803D',
		backgroundColor: '#F0FDF4',
		inkColor: '#14532D'
	},
	{
		id: 'rose',
		label: 'Rose',
		primaryColor: '#E11D48',
		backgroundColor: '#FFF1F2',
		inkColor: '#4C0519'
	}
];

export function newEmailBlock(type, actionUrl = '') {
	return {
		id: blockId(type),
		type,
		...(type === 'heading' ? { text: 'A clear, compelling headline' } : {}),
		...(type === 'eyebrow' ? { text: 'Worth knowing' } : {}),
		...(type === 'text' ? { text: 'Click to write your message.' } : {}),
		...(type === 'image' ? { url: '', alt: '' } : {}),
		...(type === 'button'
			? { text: 'Take the next step', url: safeWebUrl(actionUrl) || DEFAULT_BRAND_ORIGIN }
			: {})
	};
}

export const cloneEmailBlocks = (blocks, { freshIds = false } = {}) =>
	(Array.isArray(blocks) ? blocks : []).map((block) => ({
		...block,
		id: freshIds || !block?.id ? blockId(block?.type ?? 'text') : block.id
	}));

export function moveEmailBlock(blocks, from, to) {
	const next = cloneEmailBlocks(blocks);
	if (from < 0 || from >= next.length || to < 0 || to >= next.length || from === to) return next;
	const [moved] = next.splice(from, 1);
	next.splice(to, 0, moved);
	return next;
}

export function duplicateEmailBlock(blocks, id) {
	const next = cloneEmailBlocks(blocks);
	const index = next.findIndex((block) => block.id === id);
	if (index < 0) return next;
	next.splice(index + 1, 0, { ...next[index], id: blockId(next[index].type ?? 'text') });
	return next;
}

export function createPurposeBlocks(purpose, group = {}) {
	const groupName = String(group?.name || 'Your group').trim();
	const siteUrl = safeWebUrl(group?.website_url) || DEFAULT_BRAND_ORIGIN;
	const block = (type, values = {}) => ({ ...newEmailBlock(type), ...values });

	if (purpose === 'announcement') {
		return [
			block('eyebrow', { text: 'Important update' }),
			block('heading', { text: 'Here’s what you need to know' }),
			block('text', {
				text: 'Share the change in one or two short paragraphs. Lead with what changed, who it affects, and what happens next.'
			}),
			block('button', { text: 'Read the full update', url: siteUrl })
		];
	}
	if (purpose === 'event') {
		return [
			block('eyebrow', { text: 'You’re invited' }),
			block('heading', { text: 'Join us for our next community event' }),
			block('text', {
				text: 'Saturday · 8:00 AM\nMeet at the usual rollout spot. Bring water, lights, and a friend who has been meaning to join.'
			}),
			block('button', { text: 'RSVP now', url: siteUrl })
		];
	}
	if (purpose === 'fundraiser') {
		return [
			block('eyebrow', { text: 'Make an impact' }),
			block('heading', { text: 'Help keep our community moving' }),
			block('text', {
				text: 'Explain the specific outcome this campaign supports. Show people what their contribution makes possible and why help matters now.'
			}),
			block('button', { text: 'Donate today', url: siteUrl })
		];
	}
	if (purpose === 'renewal') {
		return [
			block('eyebrow', { text: 'Membership reminder' }),
			block('heading', { text: '{{first_name}}, keep rolling with us' }),
			block('text', {
				text: `Your membership helps ${groupName} organize welcoming rides, support volunteers, and keep members connected. Renewing only takes a moment.`
			}),
			block('button', { text: 'Renew membership', url: siteUrl })
		];
	}

	return [
		block('eyebrow', { text: 'Community update' }),
		block('heading', { text: `${groupName}, in motion` }),
		block('text', {
			text: 'Hi {{first_name}},\n\nLead with the one story, opportunity, or deadline members should know this month.'
		}),
		block('divider'),
		block('heading', { text: 'What’s coming up' }),
		block('text', {
			text: 'Add two or three short highlights. Keep each one useful, specific, and easy to scan.'
		}),
		block('button', { text: 'See what’s happening', url: siteUrl })
	];
}

/**
 * @param {Record<string, any>} [group]
 * @param {any[]} [senderDomains]
 */
export function createDefaultEmailDraft(group = {}, senderDomains = []) {
	const sender = Array.isArray(senderDomains)
		? senderDomains.find((row) => row.is_default && row.ses_verified_for_sending) ||
			senderDomains.find((row) => row.ses_verified_for_sending) ||
			senderDomains.find((row) => row.is_default) ||
			senderDomains[0]
		: null;
	const purpose = 'newsletter';
	return {
		campaignName: `${String(group?.name || 'Group').trim()} newsletter`,
		subject: `News from ${String(group?.name || 'your group').trim()}`,
		preheader: 'A quick update from your cycling community.',
		purpose,
		brandPresetId: 'group',
		brand: { ...EMAIL_BRAND_PRESETS[0] },
		senderDomainId: sender?.id || '',
		replyToEmail: sender?.reply_to_email || sender?.from_email_address || '',
		audienceStatuses: ['active'],
		includeNewsletterSubscribers: false,
		blocks: createPurposeBlocks(purpose, group)
	};
}

/**
 * @param {{
 *   draft?: any,
 *   senderDomains?: any[],
 *   audienceCount?: number,
 *   renderedHtmlLength?: number
 * }} [options]
 */
export function getCampaignReadiness({
	draft,
	senderDomains = [],
	audienceCount = 0,
	renderedHtmlLength = 0
} = {}) {
	const content = Array.isArray(draft?.blocks) ? draft.blocks : [];
	const images = content.filter((block) => block.type === 'image');
	const buttons = content.filter((block) => block.type === 'button');
	const unsafeLinks = [...images, ...buttons].filter((block) => !safeWebUrl(block.url));
	const sender = senderDomains.find((row) => row.id === draft?.senderDomainId);
	return [
		{
			key: 'subject',
			label: draft?.subject?.trim() ? 'Subject line is ready' : 'Add a subject line',
			ready: Boolean(draft?.subject?.trim()),
			blocking: true
		},
		{
			key: 'content',
			label:
				renderedHtmlLength > MAX_EMAIL_HTML_LENGTH
					? 'Shorten the message before saving'
					: content.length > MAX_EMAIL_BLOCKS
						? `Reduce the message to ${MAX_EMAIL_BLOCKS} content blocks`
						: content.length
							? `${content.length} content blocks`
							: 'Add message content',
			ready:
				content.length > 0 &&
				content.length <= MAX_EMAIL_BLOCKS &&
				renderedHtmlLength <= MAX_EMAIL_HTML_LENGTH,
			blocking: true
		},
		{
			key: 'audience',
			label:
				audienceCount > 2000
					? 'Audience exceeds the 2,000-recipient limit'
					: audienceCount > 0
						? `${audienceCount} recipients selected`
						: 'Choose a non-empty audience',
			ready: audienceCount > 0 && audienceCount <= 2000,
			blocking: true
		},
		{
			key: 'sender',
			label: sender?.ses_verified_for_sending
				? 'Verified sender selected'
				: 'Choose a verified sender',
			ready: Boolean(sender?.ses_verified_for_sending),
			blocking: true
		},
		{
			key: 'links',
			label: unsafeLinks.length
				? 'Fix missing, incomplete, or unsafe links'
				: 'Links are safe to send',
			ready: unsafeLinks.length === 0,
			blocking: unsafeLinks.length > 0
		},
		{
			key: 'alt',
			label: images.length
				? images.every((block) => block.alt?.trim())
					? 'Images have descriptions'
					: 'Add alt text to every image'
				: 'No images need descriptions',
			ready: images.every((block) => block.alt?.trim()),
			blocking: images.some((block) => !block.alt?.trim())
		},
		{
			key: 'cta',
			label:
				buttons.length === 1
					? 'One clear call to action'
					: buttons.length
						? `${buttons.length} calls to action — consider one`
						: 'Consider adding one call to action',
			ready: buttons.length === 1,
			blocking: false
		}
	];
}

function renderBlockHtml(block, brand) {
	const accent = safeColor(brand?.primaryColor, '#84CC16');
	if (block?.type === 'heading') {
		return `<h2 style="margin:0;padding:12px 0;font-family:Arial,sans-serif;font-size:34px;line-height:1.15;color:${escapeHtml(safeColor(brand?.inkColor, '#18181B'))};">${escapeHtml(block.text)}</h2>`;
	}
	if (block?.type === 'eyebrow') {
		return `<p style="margin:0;padding:10px 0;font-family:Arial,sans-serif;font-size:12px;font-weight:800;letter-spacing:.14em;text-transform:uppercase;color:${escapeHtml(accent)};">${escapeHtml(block.text)}</p>`;
	}
	if (block?.type === 'image') {
		const url = safeWebUrl(block.url);
		return url
			? `<img src="${escapeHtml(url)}" alt="${escapeHtml(block.alt)}" width="640" style="display:block;width:100%;height:auto;margin:12px 0;border-radius:16px;">`
			: '';
	}
	if (block?.type === 'button') {
		const url = safeWebUrl(block.url);
		return url
			? `<p style="margin:12px 0 4px;"><a href="${escapeHtml(url)}" style="display:inline-block;padding:13px 20px;border-radius:999px;background:${escapeHtml(accent)};color:#fff;font-family:Arial,sans-serif;font-weight:700;text-decoration:none;">${escapeHtml(block.text || 'Learn more')}</a></p>`
			: '';
	}
	if (block?.type === 'divider') {
		return '<hr style="margin:20px 0;border:0;border-top:1px solid #D4D4D8;">';
	}
	return `<p style="margin:0;padding:10px 0;font-family:Arial,sans-serif;font-size:17px;line-height:1.7;white-space:pre-line;color:${escapeHtml(safeColor(brand?.inkColor, '#18181B'))};">${escapeHtml(block?.text)}</p>`;
}

function buildCampaignFooterBlockHtml({ groupName, recipientReason = '', unsubscribeUrl = '' }) {
	const safeGroup = escapeHtml(groupName || 'this group');
	const reasonText =
		String(recipientReason || '').trim() ||
		`You are receiving this email because you are a member of ${groupName || 'this group'}.`;
	const safeUnsubscribe = safeWebUrl(unsubscribeUrl) || String(unsubscribeUrl || '').trim();
	const allowRelativeUnsubscribe = safeUnsubscribe.startsWith('/api/groups/');
	const resolvedUnsubscribe =
		safeWebUrl(unsubscribeUrl) || (allowRelativeUnsubscribe ? safeUnsubscribe : '');
	const unsubscribeHtml = resolvedUnsubscribe
		? `<p style="margin:8px 0 0;"><a href="${escapeHtml(resolvedUnsubscribe)}" style="color:#52525B;text-decoration:underline;">Unsubscribe from ${safeGroup} emails</a></p>`
		: '';
	return `<div data-campaign-footer="true" style="margin:30px 0 0;padding-top:20px;border-top:1px solid #E4E4E7;font-family:Arial,sans-serif;font-size:12px;line-height:1.5;color:#71717A;"><p style="margin:0;">${escapeHtml(reasonText)}</p>${unsubscribeHtml}</div>`;
}

function defaultPreviewRecipientReason(draft, groupName) {
	const statuses = Array.isArray(draft?.audienceStatuses) ? draft.audienceStatuses : [];
	const includeSubs = draft?.includeNewsletterSubscribers === true;
	if (includeSubs && statuses.length === 0) {
		return `You are receiving this email because you subscribed to email updates from ${groupName}.`;
	}
	if (includeSubs && statuses.length > 0) {
		return `You are receiving this email because you are a member of or subscribed to updates from ${groupName}.`;
	}
	return `You are receiving this email because you are a member of ${groupName}.`;
}

/**
 * @param {{
 *   draft?: any,
 *   group?: any,
 *   recipientReason?: string,
 *   unsubscribeUrl?: string
 * }} options
 */
export function renderCampaignHtml({ draft, group, recipientReason = '', unsubscribeUrl = '' }) {
	const brand = draft?.brand || EMAIL_BRAND_PRESETS[0];
	const background = safeColor(brand.backgroundColor, '#F4F4F5');
	const ink = safeColor(brand.inkColor, '#18181B');
	const blocks = Array.isArray(draft?.blocks) ? draft.blocks : [];
	const groupName = String(group?.name || 'Your group').trim() || 'Your group';
	const footerHtml = buildCampaignFooterBlockHtml({
		groupName,
		recipientReason: recipientReason || defaultPreviewRecipientReason(draft, groupName),
		unsubscribeUrl
	});
	return `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(draft?.subject || '')}</title></head>
<body style="margin:0;background:${escapeHtml(background)};color:${escapeHtml(ink)};">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${escapeHtml(draft?.preheader || '')}</div>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:${escapeHtml(background)};"><tr><td align="center" style="padding:28px 12px;">
<table role="presentation" width="640" cellspacing="0" cellpadding="0" style="width:100%;max-width:640px;background:#fff;border-radius:24px;"><tr><td style="padding:34px 36px 12px;font-family:Arial,sans-serif;font-weight:800;">${escapeHtml(groupName)}</td></tr><tr><td style="padding:8px 36px 32px;">
${blocks.map((block) => renderBlockHtml(block, brand)).join('')}
${footerHtml}
</td></tr></table></td></tr></table></body></html>`;
}

/**
 * Replaces or injects the recipient-specific attribution and unsubscribe link inside <body> before </body></html>.
 * @param {string} htmlBody
 * @param {{ groupName?: string, recipientReason?: string, unsubscribeUrl?: string }} [options]
 */
export function injectCampaignRecipientFooter(
	htmlBody,
	{ groupName = 'this group', recipientReason = '', unsubscribeUrl = '' } = {}
) {
	const footerHtml = buildCampaignFooterBlockHtml({
		groupName,
		recipientReason,
		unsubscribeUrl
	});
	let cleaned = String(htmlBody || '');
	const footerMarkerRegex = /<div\s+data-campaign-footer="true"[^>]*>[\s\S]*?<\/div>/i;
	const legacyMemberFooterRegex =
		/<p[^>]*>\s*You are receiving this(?: email)? because you (?:are a member of|have a membership with)[\s\S]*?<\/p>/i;

	if (footerMarkerRegex.test(cleaned)) {
		return cleaned.replace(footerMarkerRegex, footerHtml);
	}
	if (legacyMemberFooterRegex.test(cleaned)) {
		return cleaned.replace(legacyMemberFooterRegex, footerHtml);
	}
	const cardClosePattern =
		/(<\/td>\s*<\/tr>\s*<\/table>\s*<\/td>\s*<\/tr>\s*<\/table>\s*<\/body>)/i;
	if (cardClosePattern.test(cleaned)) {
		return cleaned.replace(cardClosePattern, `${footerHtml}$1`);
	}
	if (/<\/body>/i.test(cleaned)) {
		return cleaned.replace(/<\/body>/i, `${footerHtml}</body>`);
	}
	if (/<\/html>/i.test(cleaned)) {
		return cleaned.replace(/<\/html>/i, `<body>${footerHtml}</body></html>`);
	}
	return `<!doctype html><html><head><meta charset="utf-8"></head><body>${cleaned}${footerHtml}</body></html>`;
}

function decodeBasicHtmlEntities(value) {
	return String(value || '')
		.replace(/&nbsp;/gi, ' ')
		.replace(/&amp;/gi, '&')
		.replace(/&lt;/gi, '<')
		.replace(/&gt;/gi, '>')
		.replace(/&quot;/gi, '"')
		.replace(/&#39;/gi, "'");
}

/**
 * Converts a stored HTML or Markdown body_template into editable blocks when audience_filters.editor is absent.
 * @param {string | null | undefined} bodyTemplate
 * @param {string} [defaultActionUrl]
 */
export function blocksFromBodyTemplate(bodyTemplate, defaultActionUrl = 'https://3fp.org') {
	const raw = String(bodyTemplate || '').trim();
	if (!raw) return [];

	/** @type {any[]} */
	const parsedBlocks = [];
	const looksLikeHtml = /<(?:!doctype|html|body|table|p|h[1-6]|div|hr|img|a)\b/i.test(raw);

	if (looksLikeHtml) {
		const stripped = raw
			.replace(/<!doctype[^>]*>/gi, '')
			.replace(/<head[\s\S]*?<\/head>/gi, '')
			.replace(/<div[^>]*display\s*:\s*none[^>]*>[\s\S]*?<\/div>/gi, '')
			.replace(/<div\s+data-campaign-footer="true"[^>]*>[\s\S]*?<\/div>/gi, '')
			.replace(/<p[^>]*>\s*You are receiving this(?: email)? because you[\s\S]*?<\/p>/gi, '');

		const tokenRegex =
			/<(h[1-3])\b[^>]*>([\s\S]*?)<\/\1>|<hr\b[^>]*>|<img\b([^>]*)>|<p\b[^>]*>([\s\S]*?)<\/p>/gi;
		let match;
		while ((match = tokenRegex.exec(stripped)) !== null) {
			if (match[1]) {
				const text = decodeBasicHtmlEntities(match[2].replace(/<[^>]+>/g, '')).trim();
				if (text) parsedBlocks.push({ ...newEmailBlock('heading', defaultActionUrl), text });
				continue;
			}
			if (/^<hr\b/i.test(match[0])) {
				parsedBlocks.push(newEmailBlock('divider', defaultActionUrl));
				continue;
			}
			if (match[3] !== undefined) {
				const attrs = match[3];
				const src = decodeBasicHtmlEntities(attrs.match(/\bsrc=(['"])(.*?)\1/i)?.[2] || '').trim();
				const alt = decodeBasicHtmlEntities(attrs.match(/\balt=(['"])(.*?)\1/i)?.[2] || '').trim();
				if (safeWebUrl(src)) {
					parsedBlocks.push({
						...newEmailBlock('image', defaultActionUrl),
						url: safeWebUrl(src),
						alt: alt || 'Email image'
					});
				}
				continue;
			}
			if (match[4] !== undefined) {
				const inner = match[4].trim();
				const buttonMatch = inner.match(/^<a\b[^>]*href=(['"])(.*?)\1[^>]*>([\s\S]*?)<\/a>$/i);
				if (buttonMatch && safeWebUrl(decodeBasicHtmlEntities(buttonMatch[2]))) {
					const label = decodeBasicHtmlEntities(buttonMatch[3].replace(/<[^>]+>/g, '')).trim();
					parsedBlocks.push({
						...newEmailBlock('button', defaultActionUrl),
						text: label || 'Learn more',
						url: safeWebUrl(decodeBasicHtmlEntities(buttonMatch[2]))
					});
					continue;
				}
				const text = decodeBasicHtmlEntities(
					inner.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '')
				).trim();
				if (text) {
					parsedBlocks.push({ ...newEmailBlock('text', defaultActionUrl), text });
				}
			}
		}

		if (parsedBlocks.length) {
			return parsedBlocks.slice(0, MAX_EMAIL_BLOCKS);
		}
		const plainFallback = decodeBasicHtmlEntities(
			stripped.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ' ')
		)
			.replace(/[ \t]+/g, ' ')
			.trim();
		if (plainFallback) {
			return [{ ...newEmailBlock('text', defaultActionUrl), text: plainFallback }];
		}
		return [];
	}

	const paragraphs = raw
		.split(/\n{2,}/)
		.map((chunk) => chunk.trim())
		.filter(Boolean);

	for (const chunk of paragraphs) {
		if (/^---+$/.test(chunk)) {
			parsedBlocks.push(newEmailBlock('divider', defaultActionUrl));
			continue;
		}
		const headingMatch = chunk.match(/^#{1,3}\s+(.+)$/);
		if (headingMatch) {
			parsedBlocks.push({
				...newEmailBlock('heading', defaultActionUrl),
				text: headingMatch[1].replace(/\*\*(.*?)\*\*/g, '$1').trim()
			});
			continue;
		}
		const linkOnlyMatch = chunk.match(/^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/);
		if (linkOnlyMatch && safeWebUrl(linkOnlyMatch[2])) {
			parsedBlocks.push({
				...newEmailBlock('button', defaultActionUrl),
				text: linkOnlyMatch[1].trim() || 'Read more',
				url: safeWebUrl(linkOnlyMatch[2])
			});
			continue;
		}
		const cleanedParagraph = chunk
			.replace(/\*\*(.*?)\*\*/g, '$1')
			.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '$1 ($2)')
			.trim();
		if (cleanedParagraph) {
			parsedBlocks.push({
				...newEmailBlock('text', defaultActionUrl),
				text: cleanedParagraph
			});
		}
	}

	return parsedBlocks.slice(0, MAX_EMAIL_BLOCKS);
}

export function renderCampaignText({ draft }) {
	const blocks = Array.isArray(draft?.blocks) ? draft.blocks : [];
	return blocks
		.map((block) => {
			if (block.type === 'divider') return '---';
			if (block.type === 'image') return block.alt ? `[Image: ${block.alt}]` : '';
			if (block.type === 'button') return `${block.text || 'Learn more'}: ${safeWebUrl(block.url)}`;
			return String(block.text || '').trim();
		})
		.filter(Boolean)
		.join('\n\n');
}
