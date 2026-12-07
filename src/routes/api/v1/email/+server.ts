import { json, type RequestHandler } from '@sveltejs/kit';
import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';
import * as env from '$app/env/private';
import {
	createRequestSupabaseClient,
	createServiceSupabaseClient
} from '#lib/server/supabaseClient';
import { resolveVerifiedSession } from '#lib/server/session';
import { enforceRateLimit, readJsonBody, timingSafeStringEqual } from '#lib/server/security';
import { sanitizeEmailHtml } from '#lib/server/emailHtml';
import { selectAwsSesCredentials } from '#lib/server/awsSesCredentials.js';
import { buildListUnsubscribeHeaders } from '#lib/server/groupEmailUnsubscribe';
import { describeSesSendFailure } from '#lib/server/sesSendError.js';
import { getConfiguredPublicOrigin } from '#lib/server/publicOrigin';
import {
	claimVolunteerEmailDelivery,
	finalizeAcceptedVolunteerEmailDelivery,
	recordFailedVolunteerEmailDelivery,
	type VolunteerAcceptedDeliveryRecord
} from '#lib/server/volunteerEmailDeliveries';
import {
	normalizeEmailBrand,
	wrapHtmlWithBranding,
	wrapTextWithBranding
} from '#lib/email/branding';

const MAX_RECIPIENTS = 10;
const MAX_BODY_LENGTH = 5000;
const MAX_URLS = 9;
const MIN_SUBJECT_LENGTH = 3;
const PUBLIC_MAX_JSON_BYTES = 64 * 1024;
const INTERNAL_GROUP_UPDATE_MAX_JSON_BYTES = 512 * 1024;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SES_TAG_TOKEN_PATTERN = /^[A-Za-z0-9_.:@+-]{1,256}$/;

const ALLOWED_HTML_TAGS = new Set([
	'a',
	'b',
	'body',
	'br',
	'div',
	'em',
	'head',
	'h1',
	'h2',
	'h3',
	'h4',
	'h5',
	'h6',
	'html',
	'i',
	'img',
	'li',
	'meta',
	'ol',
	'p',
	'section',
	'span',
	'strong',
	'table',
	'tbody',
	'td',
	'tfoot',
	'th',
	'thead',
	'title',
	'tr',
	'u',
	'ul'
]);
const SELF_CLOSING_TAGS = new Set(['br', 'img', 'meta']);

const ADDRESS_STREET_SUFFIXES = [
	'Street',
	'St',
	'Avenue',
	'Ave',
	'Road',
	'Rd',
	'Boulevard',
	'Blvd',
	'Lane',
	'Ln',
	'Drive',
	'Dr',
	'Court',
	'Ct',
	'Way',
	'Wy',
	'Terrace',
	'Ter',
	'Place',
	'Pl',
	'Trail',
	'Trl',
	'Parkway',
	'Pkwy',
	'Circle',
	'Cir',
	'Highway',
	'Hwy'
];

const ADDRESS_SUFFIX_PATTERN = ADDRESS_STREET_SUFFIXES.join('|');

const ADDRESS_REGEX = new RegExp(
	String.raw`\b\d{1,6}\s+(?:[A-Za-z0-9.'-]+\s+){0,6}(?:${ADDRESS_SUFFIX_PATTERN})\.?` +
		String.raw`(?:\s+(?:Suite|Ste\.?|Apt\.?|Unit|#)\s*[A-Za-z0-9-]+)?` +
		String.raw`(?:\s*,\s*[A-Za-z.'-]+){0,3}` +
		String.raw`(?:\s*,\s*[A-Z]{2})?` +
		String.raw`(?:\s+\d{5}(?:-\d{4})?)?`,
	'gi'
);

const GOOGLE_MAPS_SEARCH_URL = 'https://www.google.com/maps/search/?api=1&query=';

const GLOBAL_ALLOWED_ATTRIBUTES = new Set([
	'align',
	'aria-hidden',
	'aria-label',
	'border',
	'cellpadding',
	'cellspacing',
	'colspan',
	'height',
	'role',
	'rowspan',
	'style',
	'valign',
	'width'
]);

const TAG_SPECIFIC_ATTRIBUTES: Record<string, Set<string>> = {
	a: new Set(['href', 'rel', 'target', 'title']),
	body: new Set(['style']),
	div: new Set(['style']),
	h1: new Set(['style']),
	h2: new Set(['style']),
	h3: new Set(['style']),
	h4: new Set(['style']),
	h5: new Set(['style']),
	h6: new Set(['style']),
	html: new Set(['lang']),
	img: new Set(['src', 'alt', 'width', 'height', 'style']),
	li: new Set(['style']),
	meta: new Set(['charset', 'content', 'http-equiv', 'name']),
	ol: new Set(['style']),
	p: new Set(['style']),
	section: new Set(['style']),
	span: new Set(['style']),
	table: new Set(['role', 'cellpadding', 'cellspacing', 'border', 'width', 'style']),
	tbody: new Set(['style']),
	td: new Set(['align', 'valign', 'colspan', 'rowspan', 'width', 'height', 'style']),
	tfoot: new Set(['style']),
	th: new Set(['align', 'valign', 'colspan', 'rowspan', 'width', 'height', 'style']),
	thead: new Set(['style']),
	tr: new Set(['align', 'valign', 'style']),
	ul: new Set(['style'])
};

const ALLOWED_STYLE_PROPERTIES = new Set([
	'background',
	'background-color',
	'background-image',
	'border',
	'border-bottom',
	'border-color',
	'border-left',
	'border-radius',
	'border-right',
	'border-style',
	'border-top',
	'border-width',
	'box-shadow',
	'color',
	'display',
	'font-family',
	'font-size',
	'font-weight',
	'height',
	'letter-spacing',
	'line-height',
	'margin',
	'margin-bottom',
	'margin-left',
	'margin-right',
	'margin-top',
	'max-width',
	'min-width',
	'overflow',
	'padding',
	'padding-bottom',
	'padding-left',
	'padding-right',
	'padding-top',
	'text-align',
	'text-decoration',
	'text-transform',
	'vertical-align',
	'width'
]);

const SUSPICIOUS_PATTERNS: Array<{ pattern: RegExp; message: string }> = [
	{
		pattern: /\b(?:viagra|cialis|levitra)\b/i,
		message: 'pharmaceutical solicitation terms are not permitted.'
	},
	{
		pattern: /\b(?:casino|gambling|betting)\b/i,
		message: 'gambling language is not permitted.'
	},
	{
		pattern: /\b(?:lottery|jackpot|sweepstakes)\b/i,
		message: 'lottery language is not permitted.'
	},
	{
		pattern: /\b(?:porn|xxx|adult content)\b/i,
		message: 'adult content references are not permitted.'
	},
	{
		pattern: /\b(?:weapon|gun|firearm|explosive)\b/i,
		message: 'weapons or explosives references are not permitted.'
	},
	{
		pattern: /\b(?:terror|extortion|ransom)\b/i,
		message: 'terrorism or extortion language is not permitted.'
	},
	{
		pattern: /\b(?:money laundering|counterfeit|fraud)\b/i,
		message: 'financial crime language is not permitted.'
	},
	{
		pattern: /\b(?:get rich quick|make money fast|double your income)\b/i,
		message: 'get rich quick solicitations are not permitted.'
	},
	{
		pattern: /\b(?:bitcoin|crypto(?:\s+(?:currency|investment))?)\b/i,
		message: 'cryptocurrency solicitations are not permitted.'
	},
	{
		pattern: /\b(?:free money|no obligation|act now)\b/i,
		message: 'spam trigger phrases are not permitted.'
	}
];

const DISALLOWED_HTML_SNIPPETS = [
	/<\s*script/gi,
	/<\s*iframe/gi,
	/<\s*object/gi,
	/<\s*embed/gi,
	/<\s*form/gi,
	/<\s*input/gi,
	/<\s*button/gi,
	/<\s*textarea/gi,
	/<\s*style/gi,
	/javascript:/gi
];

type SesTag = { Name: string; Value: string };

let cachedClient: SESv2Client | null = null;

function ensureSesClient(): SESv2Client {
	if (cachedClient) {
		return cachedClient;
	}

	const region = env.AWS_SES_REGION;
	const credentials = selectAwsSesCredentials(env);

	if (!region) {
		throw new Error('AWS_SES_REGION is not configured.');
	}
	if (!credentials) {
		throw new Error('AWS SES credentials are not configured.');
	}

	cachedClient = new SESv2Client({
		region,
		credentials
	});

	return cachedClient;
}

function deriveBrandingCategory(tags: SesTag[] | undefined, override?: string): string {
	if (override && override.trim()) return override.trim();
	if (!tags || tags.length === 0) return 'Message';

	for (const tag of tags) {
		if (!tag?.Name) continue;
		if (tag.Name.toLowerCase() !== 'context') continue;
		const value = tag.Value ?? '';
		if (/volunteer/i.test(value)) {
			return 'Volunteer update';
		}
	}

	return 'Message';
}

function sanitizeBrandingValue(value: unknown, maxLength = 240): string {
	if (typeof value !== 'string') return '';
	const cleaned = value.replace(/\s+/g, ' ').trim();
	return cleaned ? cleaned.slice(0, maxLength) : '';
}

function normalizeRecipients(recipientInput: unknown): string[] {
	if (typeof recipientInput === 'string') {
		return [recipientInput.trim()].filter(Boolean);
	}
	if (Array.isArray(recipientInput)) {
		const cleaned = recipientInput
			.filter((value): value is string => typeof value === 'string')
			.map((value) => value.trim())
			.filter(Boolean);
		return Array.from(new Set(cleaned));
	}
	return [];
}

function isValidEmail(address: string): boolean {
	const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
	return emailPattern.test(address);
}

function sanitizeSubject(subject: unknown): string {
	if (typeof subject !== 'string') return '';
	return subject.replace(/\s+/g, ' ').trim();
}

function sanitizePlainText(content: string): string {
	return content
		.replace(/\r\n/g, '\n')
		.split('\n')
		.map((line) => line.trim())
		.join('\n')
		.replace(/\n{3,}/g, '\n\n')
		.trim();
}

function escapeHtmlAttribute(value: string): string {
	return value
		.replace(/&/g, '&amp;')
		.replace(/"/g, '&quot;')
		.replace(/</g, '&lt;')
		.replace(/'/g, '&#39;');
}

function sanitizeStyleAttribute(value: string): string {
	const declarations = value
		.split(';')
		.map((declaration) => declaration.trim())
		.filter(Boolean);

	const safeDeclarations: string[] = [];

	for (const declaration of declarations) {
		const [propertyRaw, ...valueParts] = declaration.split(':');
		if (!propertyRaw || valueParts.length === 0) continue;

		const property = propertyRaw.trim().toLowerCase();
		if (!ALLOWED_STYLE_PROPERTIES.has(property)) continue;

		const propertyValue = valueParts.join(':').trim();
		if (!propertyValue) continue;

		if (/url\s*\(/i.test(propertyValue)) continue;
		if (/expression|javascript|@import/i.test(propertyValue)) continue;

		safeDeclarations.push(`${property}:${propertyValue}`);
	}

	return safeDeclarations.join('; ');
}

function sanitizeHtml(rawHtml: string): string {
	let sanitized = rawHtml;

	for (const snippet of DISALLOWED_HTML_SNIPPETS) {
		sanitized = sanitized.replace(snippet, '');
	}

	sanitized = sanitized.replace(/<\s*\/?\s*([a-z0-9]+)([^>]*)>/gi, (match, tag, attrs) => {
		const lowerTag = String(tag).toLowerCase();
		const isClosing = /^<\s*\//.test(match);

		if (!ALLOWED_HTML_TAGS.has(lowerTag)) {
			return '';
		}

		if (isClosing) {
			return `</${lowerTag}>`;
		}

		const attributeSource = attrs ?? '';
		const allowedAttributes = new Set<string>(GLOBAL_ALLOWED_ATTRIBUTES);
		const tagSpecific = TAG_SPECIFIC_ATTRIBUTES[lowerTag];
		if (tagSpecific) {
			for (const attribute of tagSpecific) {
				allowedAttributes.add(attribute);
			}
		}

		const renderedAttributes: string[] = [];
		const attributePattern = /([a-z0-9:-]+)(\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+)))?/gi;
		let attributeMatch: RegExpExecArray | null;

		while ((attributeMatch = attributePattern.exec(attributeSource))) {
			const attrNameRaw = attributeMatch[1];
			if (!attrNameRaw) continue;
			const attrName = attrNameRaw.toLowerCase();

			if (attrName.startsWith('on')) {
				continue;
			}

			if (!allowedAttributes.has(attrName)) {
				continue;
			}

			const value = attributeMatch[4] ?? attributeMatch[5] ?? attributeMatch[6] ?? '';
			const trimmedValue = value.trim();

			if (!trimmedValue) {
				continue;
			}

			if (attrName === 'style') {
				const safeStyle = sanitizeStyleAttribute(trimmedValue);
				if (safeStyle) {
					renderedAttributes.push(`style="${escapeHtmlAttribute(safeStyle)}"`);
				}
				continue;
			}

			if (attrName === 'href') {
				if (!/^https?:\/\//i.test(trimmedValue) && !/^mailto:/i.test(trimmedValue)) {
					continue;
				}
				renderedAttributes.push(`href="${escapeHtmlAttribute(trimmedValue)}"`);
				if (!attributeSource.toLowerCase().includes('rel=')) {
					renderedAttributes.push('rel="noopener noreferrer"');
				}
				continue;
			}

			if (attrName === 'src') {
				if (!/^https?:\/\//i.test(trimmedValue)) {
					continue;
				}
				renderedAttributes.push(`src="${escapeHtmlAttribute(trimmedValue)}"`);
				continue;
			}

			if (attrName === 'target') {
				const lowerValue = trimmedValue.toLowerCase();
				if (lowerValue !== '_blank' && lowerValue !== '_self') {
					continue;
				}
				renderedAttributes.push(`target="${escapeHtmlAttribute(lowerValue)}"`);
				continue;
			}

			if (
				attrName === 'width' ||
				attrName === 'height' ||
				attrName === 'cellpadding' ||
				attrName === 'cellspacing' ||
				attrName === 'border' ||
				attrName === 'colspan' ||
				attrName === 'rowspan'
			) {
				if (!/^\d{1,4}(%|px)?$/i.test(trimmedValue)) {
					continue;
				}
				renderedAttributes.push(`${attrName}="${escapeHtmlAttribute(trimmedValue)}"`);
				continue;
			}

			renderedAttributes.push(`${attrName}="${escapeHtmlAttribute(trimmedValue)}"`);
		}

		const attributeString = renderedAttributes.length ? ` ${renderedAttributes.join(' ')}` : '';

		if (SELF_CLOSING_TAGS.has(lowerTag)) {
			return `<${lowerTag}${attributeString} />`;
		}

		return `<${lowerTag}${attributeString}>`;
	});
	return sanitizeEmailHtml(sanitized);
}

const ANCHOR_PLACEHOLDER_PREFIX = '__ANCHOR_PLACEHOLDER__';

function wrapAddressesWithMapsLinks(html: string): string {
	if (!html) {
		return html;
	}

	ADDRESS_REGEX.lastIndex = 0;
	if (!ADDRESS_REGEX.test(html)) {
		return html;
	}
	ADDRESS_REGEX.lastIndex = 0;

	const preservedAnchors: string[] = [];
	let processed = html.replace(/<a\b[^>]*>[\s\S]*?<\/a>/gi, (anchor) => {
		preservedAnchors.push(anchor);
		return `${ANCHOR_PLACEHOLDER_PREFIX}${preservedAnchors.length - 1}__`;
	});

	const segments = processed.split(/(<[^>]+>)/g);
	for (let i = 0; i < segments.length; i += 1) {
		const segment = segments[i];
		if (!segment) continue;
		if (segment.startsWith('<')) continue;
		if (segment.includes(ANCHOR_PLACEHOLDER_PREFIX)) continue;

		const pattern = new RegExp(ADDRESS_REGEX.source, 'gi');
		segments[i] = segment.replace(pattern, (match) => {
			const leadingWhitespace = match.match(/^\s*/)?.[0] ?? '';
			const trailingWhitespace = match.match(/\s*$/)?.[0] ?? '';
			const address = match.trim();

			if (!address) {
				return match;
			}

			const encodedQuery = encodeURIComponent(address);
			return (
				`${leadingWhitespace}<a href="${GOOGLE_MAPS_SEARCH_URL}${encodedQuery}" target="_blank" rel="noopener noreferrer">${address}</a>` +
				`${trailingWhitespace}`
			);
		});
	}

	processed = segments.join('');

	const placeholderPattern = new RegExp(`${ANCHOR_PLACEHOLDER_PREFIX}(\\d+)__`, 'g');
	processed = processed.replace(placeholderPattern, (_match, index) => {
		const anchorIndex = Number.parseInt(index, 10);
		return Number.isNaN(anchorIndex) ? '' : (preservedAnchors[anchorIndex] ?? '');
	});

	return processed;
}

function htmlToPlainText(html: string): string {
	return html
		.replace(/<br\s*\/?>/gi, '\n')
		.replace(/<\/(p|div|li)>/gi, '\n')
		.replace(/<[^>]+>/g, '')
		.replace(/\n{3,}/g, '\n\n')
		.trim();
}

function normalizeHttpUrlForCount(rawUrl: string): string {
	const decoded = rawUrl
		.trim()
		.replace(/&amp;/gi, '&')
		.replace(/[.,;!?]+$/g, '');
	if (!decoded) return '';
	try {
		return new URL(decoded).toString();
	} catch {
		return decoded.toLowerCase();
	}
}

function extractNormalizedHttpUrls(text: string): Set<string> {
	const urls = new Set<string>();
	for (const match of text.match(/https?:\/\/[^\s<>")]+/gi) ?? []) {
		const normalized = normalizeHttpUrlForCount(match);
		if (normalized) urls.add(normalized);
	}
	return urls;
}

function countHttpUrlsInPlainText(text: string): number {
	return extractNormalizedHttpUrls(text).size;
}

function countHttpUrlsInHtml(subject: string, html: string): number {
	const uniqueUrls = new Set<string>();
	for (const match of html.matchAll(
		/\bhref\s*=\s*(?:(['"])(https?:\/\/[^'"]+)\1|(https?:\/\/[^\s>]+))/gi
	)) {
		const rawUrl = match[2] || match[3] || '';
		const normalized = normalizeHttpUrlForCount(rawUrl);
		if (normalized) uniqueUrls.add(normalized);
	}
	const withoutAnchors = html.replace(/<a\b[^>]*>[\s\S]*?<\/a>/gi, ' ');
	for (const url of extractNormalizedHttpUrls(`${subject}\n${htmlToPlainText(withoutAnchors)}`)) {
		uniqueUrls.add(url);
	}
	return uniqueUrls.size;
}

type ContentValidationOptions = {
	skipPublicCaps?: boolean;
	explicitTextBody?: string;
	sanitizedHtmlBeforeAutoLinks?: string;
};

function detectContentIssues(
	subject: string,
	textBody: string,
	htmlBody?: string,
	options: ContentValidationOptions = {}
): string[] {
	const issues: string[] = [];
	const explicitText = options.explicitTextBody ?? textBody;
	const htmlForChecks = options.sanitizedHtmlBeforeAutoLinks ?? htmlBody ?? '';
	const htmlPlainText = htmlForChecks ? htmlToPlainText(htmlForChecks) : '';
	const effectiveBodyLength = Math.max(explicitText.length, htmlPlainText.length);
	const effectiveCombinedLength =
		subject.length + (effectiveBodyLength > 0 ? 1 + effectiveBodyLength : 0);

	if (!options.skipPublicCaps) {
		if (effectiveCombinedLength > MAX_BODY_LENGTH) {
			issues.push(
				`Email content is too long. Limit combined subject and body to ${MAX_BODY_LENGTH} characters.`
			);
		}

		const textUrlCount = explicitText ? countHttpUrlsInPlainText(`${subject}\n${explicitText}`) : 0;
		const htmlUrlCount = htmlForChecks
			? countHttpUrlsInHtml(subject, htmlForChecks)
			: countHttpUrlsInPlainText(subject);
		const urlCount = Math.max(textUrlCount, htmlUrlCount);
		if (urlCount > MAX_URLS) {
			issues.push(
				`Email contains ${urlCount} links. Limit messages to ${MAX_URLS} or fewer links.`
			);
		}

		const primaryCheckText = `${subject}\n${explicitText || htmlPlainText}`;
		const lettersOnly = primaryCheckText.replace(/[^a-zA-Z]/g, '');
		const uppercaseLetters = lettersOnly.replace(/[^A-Z]/g, '');
		if (lettersOnly.length >= 20) {
			const uppercaseRatio = uppercaseLetters.length / lettersOnly.length;
			if (uppercaseRatio > 0.6) {
				issues.push('Email content is overly capitalized, which is characteristic of spam.');
			}
		}
	}

	const checkSurfaces = [
		`${subject}\n${explicitText || htmlPlainText}`,
		...(explicitText && htmlPlainText ? [`${subject}\n${htmlPlainText}`] : [])
	];
	for (const { pattern, message } of SUSPICIOUS_PATTERNS) {
		if (checkSurfaces.some((surface) => pattern.test(surface))) {
			issues.push(`Email failed policy check: ${message}`);
		}
	}

	return issues;
}

function validateRequestPayload(
	payload: Record<string, unknown>,
	options: { skipPublicCaps?: boolean } = {}
) {
	const errors: string[] = [];

	const to = normalizeRecipients(payload.to);
	if (to.length === 0) {
		errors.push('At least one recipient email address is required.');
	}
	if (to.length > MAX_RECIPIENTS) {
		errors.push(`No more than ${MAX_RECIPIENTS} recipients are allowed per message.`);
	}
	for (const email of to) {
		if (!isValidEmail(email)) {
			errors.push(`Invalid email address: ${email}`);
		}
	}

	const replyTo = typeof payload.replyTo === 'string' ? payload.replyTo.trim() : '';
	if (replyTo && !isValidEmail(replyTo)) {
		errors.push('replyTo must be a valid email address when provided.');
	}

	const subject = sanitizeSubject(payload.subject);
	if (!subject) {
		errors.push('An email subject is required.');
	} else if (subject.length < MIN_SUBJECT_LENGTH) {
		errors.push(`Subject must be at least ${MIN_SUBJECT_LENGTH} characters long.`);
	}

	const textBodyRaw = typeof payload.text === 'string' ? payload.text : '';
	const htmlBodyRaw = typeof payload.html === 'string' ? payload.html : '';

	const sanitizedText = textBodyRaw ? sanitizePlainText(textBodyRaw) : '';
	const sanitizedHtmlWithoutMaps = htmlBodyRaw ? sanitizeHtml(htmlBodyRaw) : '';
	const sanitizedHtml = sanitizedHtmlWithoutMaps
		? wrapAddressesWithMapsLinks(sanitizedHtmlWithoutMaps)
		: '';
	const normalizedText =
		sanitizedText || (sanitizedHtmlWithoutMaps ? htmlToPlainText(sanitizedHtmlWithoutMaps) : '');

	if (!normalizedText) {
		errors.push('Email body cannot be empty.');
	}

	const issueMessages = detectContentIssues(subject, normalizedText, sanitizedHtml, {
		skipPublicCaps: options.skipPublicCaps === true,
		explicitTextBody: sanitizedText,
		sanitizedHtmlBeforeAutoLinks: sanitizedHtmlWithoutMaps
	});
	if (issueMessages.length > 0) {
		errors.push(...issueMessages);
	}

	return {
		errors,
		to,
		replyTo,
		subject,
		sanitizedText,
		sanitizedHtml,
		normalizedText,
		rawText: textBodyRaw,
		rawHtml: htmlBodyRaw
	};
}

function getTagValue(payload: Record<string, unknown>, name: string): string {
	if (!Array.isArray(payload.tags)) return '';
	for (const candidate of payload.tags) {
		if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) continue;
		const tagName = (candidate as { Name?: unknown }).Name;
		const tagValue = (candidate as { Value?: unknown }).Value;
		if (typeof tagName === 'string' && tagName.toLowerCase() === name.toLowerCase()) {
			return typeof tagValue === 'string' ? tagValue.trim() : '';
		}
	}
	return '';
}

function getInternalEmailSecret(): string {
	return String(env.EMAIL_API_SECRET || env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
}

function hasInternalEmailCapability(request: Request): boolean {
	const configured = getInternalEmailSecret();
	const supplied = request.headers.get('x-internal-email-secret') || '';
	return Boolean(configured && supplied && timingSafeStringEqual(supplied, configured));
}

function normalizedEmails(values: unknown): string[] {
	return normalizeRecipients(values).map((value) => value.toLowerCase());
}

async function loadEventRecipientEmails(
	supabaseClient: ReturnType<typeof createServiceSupabaseClient>,
	eventId: string
) {
	if (!supabaseClient) return [];
	const { data: eventRecord, error: eventError } = await supabaseClient
		.from('volunteer_events')
		.select('id,status,contact_email,host_user_id,host_group_id')
		.eq('id', eventId)
		.maybeSingle();
	if (eventError || !eventRecord) return [];

	const userIds = new Set<string>();
	if (eventRecord.host_user_id) userIds.add(String(eventRecord.host_user_id));
	const [hostRows, ownerRows] = await Promise.all([
		supabaseClient.from('volunteer_event_hosts').select('user_id').eq('event_id', eventId),
		eventRecord.host_group_id
			? supabaseClient
					.from('group_members')
					.select('user_id')
					.eq('group_id', eventRecord.host_group_id)
					.eq('role', 'owner')
			: Promise.resolve({ data: [] as { user_id?: string }[] })
	]);
	for (const row of hostRows.data || []) {
		if (row?.user_id) userIds.add(String(row.user_id));
	}
	for (const row of ownerRows.data || []) {
		if (row?.user_id) userIds.add(String(row.user_id));
	}

	const profileEmails = userIds.size
		? await supabaseClient
				.from('profiles')
				.select('user_id,email')
				.in('user_id', [...userIds])
		: { data: [] as { user_id?: string; email?: string }[] };

	return [
		eventRecord.contact_email,
		...(profileEmails.data || []).map((profile: { email?: string }) => profile?.email)
	]
		.filter((value): value is string => typeof value === 'string' && isValidEmail(value))
		.map((value) => value.toLowerCase());
}

const SESSION_AUTHORIZED_SKIP_PUBLIC_CAPS_CONTEXTS = new Set([
	'volunteer-manager',
	'volunteer-signup-confirmation'
]);

const INTERNAL_AUTHORIZED_SKIP_PUBLIC_CAPS_CONTEXTS = new Set([
	'group-update',
	'volunteer-cron',
	'volunteer-manager',
	'volunteer-signup-confirmation'
]);

type ScheduledDeliveryContext = {
	templateId: string;
	signupId: string;
};

type EmailAuthorizationResult =
	| { ok: true; scheduledDelivery?: ScheduledDeliveryContext | null; skipPublicCaps?: boolean }
	| { ok: false; response: Response };

async function authorizePublicVolunteerQuestion(
	event: Parameters<RequestHandler>[0],
	payload: Record<string, unknown>
): Promise<EmailAuthorizationResult> {
	const context = getTagValue(payload, 'context').toLowerCase();
	const eventId = getTagValue(payload, 'volunteer_event_id');
	if (context !== 'volunteer-question' || !UUID_PATTERN.test(eventId)) {
		return { ok: false, response: json({ error: 'Email permission denied.' }, { status: 403 }) };
	}

	const limited = enforceRateLimit(event, {
		name: 'public-volunteer-question-email',
		limit: 3,
		windowMs: 60 * 60 * 1000
	});
	if (limited) return { ok: false, response: limited };

	const serviceSupabase = createServiceSupabaseClient();
	if (!serviceSupabase) {
		return {
			ok: false,
			response: json({ error: 'Email service is unavailable.' }, { status: 503 })
		};
	}
	const { data: eventRecord, error } = await serviceSupabase
		.from('volunteer_events')
		.select('id,status')
		.eq('id', eventId)
		.eq('status', 'published')
		.maybeSingle();
	if (error || !eventRecord) {
		return { ok: false, response: json({ error: 'Email permission denied.' }, { status: 403 }) };
	}

	const recipients = normalizedEmails(payload.to);
	const allowedRecipients = new Set(
		(await loadEventRecipientEmails(serviceSupabase, eventId)).map((value) => value.toLowerCase())
	);
	if (recipients.length !== 1 || !allowedRecipients.has(recipients[0])) {
		return { ok: false, response: json({ error: 'Email permission denied.' }, { status: 403 }) };
	}
	return { ok: true };
}

async function authorizeEmailRequest(
	event: Parameters<RequestHandler>[0],
	payload: Record<string, unknown>
): Promise<EmailAuthorizationResult> {
	const context = getTagValue(payload, 'context').toLowerCase();
	const rawTemplateId = getTagValue(payload, 'volunteer_email_template_id');
	const rawSignupId = getTagValue(payload, 'volunteer_signup_id');

	if (hasInternalEmailCapability(event.request)) {
		const skipPublicCaps = INTERNAL_AUTHORIZED_SKIP_PUBLIC_CAPS_CONTEXTS.has(context);
		if (context === 'volunteer-manager' || rawSignupId) {
			if (
				context !== 'volunteer-manager' ||
				!UUID_PATTERN.test(rawTemplateId) ||
				!UUID_PATTERN.test(rawSignupId)
			) {
				return {
					ok: false,
					response: json({ error: 'Invalid scheduled volunteer email metadata.' }, { status: 400 })
				};
			}
			return {
				ok: true,
				scheduledDelivery: { templateId: rawTemplateId, signupId: rawSignupId },
				skipPublicCaps
			};
		}
		return { ok: true, scheduledDelivery: null, skipPublicCaps };
	}

	const hasScheduledDeliveryTag = Boolean(rawTemplateId || rawSignupId);
	if (hasScheduledDeliveryTag) {
		if (
			context !== 'volunteer-manager' ||
			!UUID_PATTERN.test(rawTemplateId) ||
			!UUID_PATTERN.test(rawSignupId)
		) {
			return {
				ok: false,
				response: json({ error: 'Invalid scheduled volunteer email metadata.' }, { status: 400 })
			};
		}
	}

	const { accessToken, user } = await resolveVerifiedSession(event.cookies);
	if (!user?.id || !accessToken) {
		return authorizePublicVolunteerQuestion(event, payload);
	}

	if (context === 'volunteer-question') {
		return authorizePublicVolunteerQuestion(event, payload);
	}

	const eventId = getTagValue(payload, 'volunteer_event_id');
	if (!UUID_PATTERN.test(eventId)) {
		return { ok: false, response: json({ error: 'Email permission denied.' }, { status: 403 }) };
	}

	const requestSupabase = createRequestSupabaseClient(accessToken);
	const { data: eventRecord, error: eventError } = await requestSupabase
		.from('volunteer_events')
		.select('id')
		.eq('id', eventId)
		.maybeSingle();
	if (eventError || !eventRecord) {
		return { ok: false, response: json({ error: 'Email permission denied.' }, { status: 403 }) };
	}

	const { data: signupRows, error: signupError } = await requestSupabase
		.from('volunteer_signups')
		.select('id,volunteer_email')
		.eq('event_id', eventId)
		.limit(500);
	if (signupError) {
		console.error('Unable to authorize email recipients', signupError);
		return {
			ok: false,
			response: json({ error: 'Email service is unavailable.' }, { status: 503 })
		};
	}

	const allowedRecipients = new Set(
		normalizedEmails((signupRows || []).map((row) => row.volunteer_email))
	);
	const recipients = normalizedEmails(payload.to);
	if (!recipients.length || recipients.some((recipient) => !allowedRecipients.has(recipient))) {
		return { ok: false, response: json({ error: 'Email permission denied.' }, { status: 403 }) };
	}

	const sessionSkipPublicCaps = SESSION_AUTHORIZED_SKIP_PUBLIC_CAPS_CONTEXTS.has(context);

	if (hasScheduledDeliveryTag) {
		if (recipients.length !== 1) {
			return {
				ok: false,
				response: json(
					{ error: 'Scheduled volunteer delivery requires a single recipient.' },
					{ status: 400 }
				)
			};
		}
		const matchedSignup = (signupRows || []).find(
			(row) =>
				typeof row?.id === 'string' &&
				row.id.toLowerCase() === rawSignupId.toLowerCase() &&
				typeof row?.volunteer_email === 'string' &&
				row.volunteer_email.trim().toLowerCase() === recipients[0]
		);
		if (!matchedSignup) {
			return { ok: false, response: json({ error: 'Email permission denied.' }, { status: 403 }) };
		}
		const { data: templateRow, error: templateError } = await requestSupabase
			.from('volunteer_event_emails')
			.select('id')
			.eq('id', rawTemplateId)
			.eq('event_id', eventId)
			.maybeSingle();
		if (templateError) {
			console.error('Unable to authorize scheduled volunteer email template', templateError);
			return {
				ok: false,
				response: json({ error: 'Email service is unavailable.' }, { status: 503 })
			};
		}
		if (!templateRow) {
			return { ok: false, response: json({ error: 'Email permission denied.' }, { status: 403 }) };
		}
		return {
			ok: true,
			scheduledDelivery: { templateId: rawTemplateId, signupId: rawSignupId },
			skipPublicCaps: sessionSkipPublicCaps
		};
	}

	return { ok: true, scheduledDelivery: null, skipPublicCaps: sessionSkipPublicCaps };
}

export const _detectContentIssues = detectContentIssues;
export const _validateRequestPayload = validateRequestPayload;

export const POST: RequestHandler = async (event) => {
	const { request } = event;
	const isInternalRequest = hasInternalEmailCapability(request);
	if (!isInternalRequest) {
		const limited = enforceRateLimit(event, {
			name: 'email-api',
			limit: 60,
			windowMs: 60 * 1000
		});
		if (limited) return limited;
	}

	const parsedBody = await readJsonBody(request, {
		maxBytes: isInternalRequest ? INTERNAL_GROUP_UPDATE_MAX_JSON_BYTES : PUBLIC_MAX_JSON_BYTES
	});
	if (!parsedBody.ok) {
		return json({ error: parsedBody.error }, { status: parsedBody.status });
	}
	if (
		!parsedBody.value ||
		typeof parsedBody.value !== 'object' ||
		Array.isArray(parsedBody.value)
	) {
		return json({ error: 'Invalid JSON payload.' }, { status: 400 });
	}
	const payload = parsedBody.value as Record<string, unknown>;
	const requestContext = getTagValue(payload, 'context').toLowerCase();
	const isInternalGroupUpdate = isInternalRequest && requestContext === 'group-update';
	const allowExpandedInternalBody =
		isInternalRequest && (requestContext === 'group-update' || requestContext === 'volunteer-cron');
	if (
		!allowExpandedInternalBody &&
		Buffer.byteLength(JSON.stringify(payload), 'utf8') > PUBLIC_MAX_JSON_BYTES
	) {
		return json({ error: 'Request payload is too large.' }, { status: 413 });
	}

	const authorization = await authorizeEmailRequest(event, payload);
	if (!authorization.ok) {
		return authorization.response || json({ error: 'Email permission denied.' }, { status: 403 });
	}

	const validation = validateRequestPayload(payload, {
		skipPublicCaps: isInternalGroupUpdate || authorization.skipPublicCaps === true
	});
	if (validation.errors.length > 0) {
		return json(
			{ error: 'Email request failed validation.', details: validation.errors },
			{ status: 422 }
		);
	}

	const fromAddress = env.AWS_SES_FROM_ADDRESS ?? env.EMAIL_FROM_ADDRESS ?? env.DEFAULT_FROM_EMAIL;
	if (!fromAddress) {
		return json({ error: 'No SES from-address configured.' }, { status: 500 });
	}

	let client: SESv2Client;
	try {
		client = ensureSesClient();
	} catch (error) {
		console.error('SES configuration error', error);
		return json({ error: 'Email service is not configured correctly.' }, { status: 500 });
	}

	const normalizedTags: SesTag[] = Array.isArray(payload.tags)
		? payload.tags
				.filter(
					(tag): tag is SesTag =>
						!!tag &&
						typeof tag === 'object' &&
						typeof (tag as { Name?: unknown }).Name === 'string' &&
						typeof (tag as { Value?: unknown }).Value === 'string' &&
						SES_TAG_TOKEN_PATTERN.test((tag as { Name: string }).Name) &&
						SES_TAG_TOKEN_PATTERN.test((tag as { Value: string }).Value)
				)
				.slice(0, 10)
		: [];

	const brandingPayload =
		payload.branding && typeof payload.branding === 'object'
			? (payload.branding as Record<string, unknown>)
			: null;
	const brandingBrand =
		brandingPayload?.brand && typeof brandingPayload.brand === 'object'
			? brandingPayload.brand
			: {};
	const brandingCategory = deriveBrandingCategory(
		normalizedTags,
		sanitizeBrandingValue(brandingPayload?.category, 80)
	);
	const requestOrigin = getConfiguredPublicOrigin();
	const brandingOrigin = requestOrigin;

	const sanitizedHtmlBody = validation.sanitizedHtml?.trim?.()
		? validation.sanitizedHtml.trim()
		: '';
	const sanitizedTextBody = validation.normalizedText?.trim?.()
		? validation.normalizedText.trim()
		: '';

	const brandingOptions = {
		origin: brandingOrigin,
		brand: normalizeEmailBrand(brandingBrand),
		category: brandingCategory,
		subjectLine: validation.subject,
		recipientReason: sanitizeBrandingValue(brandingPayload?.recipientReason, 280),
		portalUrl: sanitizeBrandingValue(brandingPayload?.actionUrl, 2000),
		actionLabel: sanitizeBrandingValue(brandingPayload?.actionLabel, 80)
	};

	const brandedHtml = sanitizedHtmlBody
		? wrapHtmlWithBranding(sanitizedHtmlBody, brandingOptions)
		: '';
	const brandedText = sanitizedTextBody
		? wrapTextWithBranding(sanitizedTextBody, brandingOptions)
		: '';
	const listUnsubscribeHeaders = hasInternalEmailCapability(request)
		? buildListUnsubscribeHeaders(
				typeof payload.unsubscribeUrl === 'string' ? payload.unsubscribeUrl : ''
			)
		: [];

	const command = new SendEmailCommand({
		FromEmailAddress: fromAddress,
		Destination: {
			ToAddresses: validation.to
		},
		ReplyToAddresses: validation.replyTo ? [validation.replyTo] : undefined,
		Content: {
			Simple: {
				Subject: {
					Data: validation.subject,
					Charset: 'UTF-8'
				},
				Body: {
					Text: brandedText
						? {
								Data: brandedText,
								Charset: 'UTF-8'
							}
						: undefined,
					Html: brandedHtml
						? {
								Data: brandedHtml,
								Charset: 'UTF-8'
							}
						: undefined
				},
				Headers: listUnsubscribeHeaders.length ? listUnsubscribeHeaders : undefined
			}
		},
		EmailTags: normalizedTags.length ? normalizedTags : undefined
	});

	const idempotencyKey = hasInternalEmailCapability(request)
		? (request.headers.get('idempotency-key') || '').trim().slice(0, 200)
		: '';
	const idempotencyClient = idempotencyKey ? createServiceSupabaseClient() : null;
	if (idempotencyKey) {
		if (!idempotencyClient) {
			return json(
				{ error: 'Durable email idempotency ledger is temporarily unavailable.' },
				{ status: 503 }
			);
		}
		const { data: priorDelivery, error: priorError } = await idempotencyClient
			.from('email_delivery_idempotency')
			.select('message_id')
			.eq('idempotency_key', idempotencyKey)
			.maybeSingle();
		if (priorError) {
			return json(
				{ error: 'Durable email idempotency ledger is temporarily unavailable.' },
				{ status: 503 }
			);
		}
		if (priorDelivery) {
			return json(
				{
					message: 'Email accepted for delivery.',
					messageId: priorDelivery.message_id ?? undefined,
					replayed: true,
					sanitized: {
						textBodyChanged:
							typeof validation.rawText === 'string'
								? validation.sanitizedText !== validation.rawText
								: false,
						htmlBodyChanged:
							typeof validation.rawHtml === 'string'
								? validation.sanitizedHtml !== validation.rawHtml
								: false
					}
				},
				{ status: 202 }
			);
		}
	}

	const scheduledDelivery = authorization.scheduledDelivery ?? null;
	const serviceSupabase = scheduledDelivery ? createServiceSupabaseClient() : null;
	if (scheduledDelivery && !serviceSupabase) {
		return json({ error: 'Email service is unavailable.' }, { status: 503 });
	}

	type EmailRouteLocals = {
		now?: unknown;
		volunteerDeliveryJournal?: Map<string, VolunteerAcceptedDeliveryRecord>;
	};
	const routeLocals = (event.locals ?? {}) as EmailRouteLocals;
	const requestNow = routeLocals.now instanceof Date ? routeLocals.now : new Date();
	const deliveryOptions = {
		now: requestNow,
		...(routeLocals.volunteerDeliveryJournal instanceof Map
			? { reconciliationJournal: routeLocals.volunteerDeliveryJournal }
			: {})
	};

	let claimedDeliveryId: string | null = null;
	if (scheduledDelivery && serviceSupabase) {
		try {
			const delivery = await claimVolunteerEmailDelivery(
				serviceSupabase,
				scheduledDelivery.templateId,
				scheduledDelivery.signupId,
				validation.to[0],
				deliveryOptions
			);
			if (delivery.state === 'sent') {
				return json(
					{
						message: 'Email already delivered to recipient.',
						alreadyDelivered: true,
						...(delivery.reconciled ? { reconciledDelivery: true } : {})
					},
					{ status: 200 }
				);
			}
			if (delivery.state === 'ambiguous') {
				return json(
					{
						error:
							'Prior email delivery outcome for this recipient could not be confirmed; automatic resend is blocked to prevent duplicate email.',
						code: 'DELIVERY_OUTCOME_AMBIGUOUS'
					},
					{ status: 409 }
				);
			}
			if (delivery.state === 'pending' || !delivery.id) {
				return json(
					{
						error: 'Email delivery is already in progress for this recipient.',
						code: 'DELIVERY_IN_PROGRESS'
					},
					{ status: 409 }
				);
			}
			claimedDeliveryId = delivery.id;
		} catch (claimError) {
			console.error('Unable to reserve scheduled volunteer email delivery', claimError);
			return json({ error: 'Unable to reserve volunteer email delivery.' }, { status: 503 });
		}
	}

	try {
		const response = await client.send(command);

		if (idempotencyKey && idempotencyClient) {
			const sentAtIso = new Date().toISOString();
			const { error: recordError } = await idempotencyClient
				.from('email_delivery_idempotency')
				.upsert(
					{
						idempotency_key: idempotencyKey,
						context: getTagValue(payload, 'context') || null,
						message_id: response.MessageId ?? null,
						sent_at: sentAtIso
					},
					{ onConflict: 'idempotency_key' }
				);
			if (recordError) {
				console.warn('Unable to record email delivery idempotency ledger entry', recordError);
			}
		}

		let deliveryStatusRecorded = true;
		if (claimedDeliveryId && scheduledDelivery && serviceSupabase) {
			const finalized = await finalizeAcceptedVolunteerEmailDelivery(
				serviceSupabase,
				{
					id: claimedDeliveryId,
					templateId: scheduledDelivery.templateId,
					volunteerSignupId: scheduledDelivery.signupId,
					recipientEmail: validation.to[0]
				},
				deliveryOptions
			);
			deliveryStatusRecorded = finalized.ok;
			if (!finalized.ok) {
				console.error(
					'Email accepted via SES but volunteer delivery status could not be recorded',
					finalized.error
				);
			}
		}

		return json(
			{
				message: 'Email accepted for delivery.',
				messageId: response.MessageId,
				...(claimedDeliveryId ? { deliveryStatusRecorded } : {}),
				sanitized: {
					textBodyChanged:
						typeof validation.rawText === 'string'
							? validation.sanitizedText !== validation.rawText
							: false,
					htmlBodyChanged:
						typeof validation.rawHtml === 'string'
							? validation.sanitizedHtml !== validation.rawHtml
							: false
				}
			},
			{ status: 202 }
		);
	} catch (error) {
		const failure = describeSesSendFailure(error);
		if (claimedDeliveryId && serviceSupabase) {
			try {
				await recordFailedVolunteerEmailDelivery(
					serviceSupabase,
					claimedDeliveryId,
					failure.message,
					{ now: requestNow }
				);
			} catch (deliveryFailureError) {
				console.error(
					'Unable to record failed scheduled volunteer email delivery',
					deliveryFailureError
				);
			}
		}
		const httpStatusCode =
			typeof error === 'object' && error !== null
				? ((error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode ?? null)
				: null;
		console.error('Failed to send email via SES', {
			code: failure.code,
			requestId: failure.requestId,
			httpStatusCode
		});
		return json(
			{ error: failure.message, code: failure.code, requestId: failure.requestId },
			{ status: 502 }
		);
	}
};
