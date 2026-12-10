import { isReservedMicrositeSlug, normalizeMicrositeSlug } from '#lib/microsites/host';
import {
	MEMBER_UNSUBSCRIBE_TOKEN_PREFIX,
	applyMemberGroupCampaignOptOut,
	isMemberOptedOutOfGroupCampaigns,
	verifyMemberCampaignUnsubscribeToken
} from '#lib/server/emailUnsubscribeTokens';
import { readFormData, readRawBody } from '#lib/server/security';

export const UUID_TOKEN_REGEX = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function cleanText(value, maxLength = 320) {
	if (value === null || value === undefined) return '';
	return String(value).trim().slice(0, maxLength);
}

/**
 * Validates an unsubscribe URL for safe inclusion in an RFC 2369 / RFC 8058
 * `List-Unsubscribe` email header (single-line http/https URL without angle
 * brackets or control characters).
 *
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeUnsubscribeHeaderUrl(value) {
	const candidate = cleanText(value, 2000);
	if (!candidate) return '';
	for (let index = 0; index < candidate.length; index += 1) {
		const code = candidate.charCodeAt(index);
		if (code <= 0x1f || code === 0x7f || code === 0x3c || code === 0x3e || code === 0x5c) {
			return '';
		}
	}
	try {
		const parsed = new URL(candidate);
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
		if (!parsed.hostname) return '';
		return parsed.toString();
	} catch {
		return '';
	}
}

/**
 * Builds RFC 2369 + RFC 8058 one-click unsubscribe headers for SESv2
 * `SendEmailCommand` (`Content.Simple.Headers`).
 *
 * @param {unknown} unsubscribeUrl
 * @returns {Array<{ Name: string, Value: string }>}
 */
export function buildListUnsubscribeHeaders(unsubscribeUrl) {
	const normalized = normalizeUnsubscribeHeaderUrl(unsubscribeUrl);
	if (!normalized) return [];
	return [
		{ Name: 'List-Unsubscribe', Value: `<${normalized}>` },
		{ Name: 'List-Unsubscribe-Post', Value: 'List-Unsubscribe=One-Click' }
	];
}

/**
 * Parses and validates an RFC 8058 `List-Unsubscribe=One-Click` POST request.
 *
 * @param {Request | null | undefined} request
 * @param {URL | null | undefined} [url]
 * @returns {Promise<{ ok: true } | { ok: false, status: number, error: string }>}
 */
export async function parseRfc8058OneClickRequest(request, url = null) {
	if (!request) {
		return {
			ok: false,
			status: 400,
			error: 'Expected List-Unsubscribe=One-Click POST payload.'
		};
	}

	const contentType = cleanText(request.headers?.get?.('content-type'), 200).toLowerCase();
	let headerParamValue = '';

	if (contentType.includes('multipart/form-data')) {
		const formResult = await readFormData(request, { maxBytes: 16 * 1024 });
		if (!formResult.ok) {
			return { ok: false, status: formResult.status, error: formResult.error };
		}
		headerParamValue = cleanText(formResult.value.get('List-Unsubscribe'), 120);
	} else {
		const rawResult = await readRawBody(request, { maxBytes: 16 * 1024 });
		if (!rawResult.ok) {
			return { ok: false, status: rawResult.status, error: rawResult.error };
		}
		const params = new URLSearchParams(rawResult.value);
		headerParamValue = cleanText(
			params.get('List-Unsubscribe') ?? url?.searchParams?.get?.('List-Unsubscribe'),
			120
		);
	}

	if (headerParamValue.toLowerCase() !== 'one-click') {
		return {
			ok: false,
			status: 400,
			error: 'Expected List-Unsubscribe=One-Click POST payload.'
		};
	}

	return { ok: true };
}

function normalizeActiveDomain(value) {
	return cleanText(value, 255)
		.toLowerCase()
		.replace(/^https?:\/\//, '')
		.replace(/\/.*$/, '')
		.replace(/\.+$/, '');
}

/**
 * Resolves the canonical return link for a group after unsubscribing:
 * 1. Active custom domain (`https://<domain>`) if configured in `group_site_domains`
 * 2. Group microsite path (`/<microsite_slug>`) when `microsite_slug` is set and non-reserved
 * 3. Canonical group profile (`/groups/<slug>`)
 *
 * @param {{ serviceSupabase?: any, group: { id?: string, slug: string, name?: string | null, microsite_slug?: string | null } }} options
 * @returns {Promise<{ href: string, label: string, kind: 'custom_domain' | 'microsite' | 'group_profile' }>}
 */
export async function resolveCanonicalGroupReturnTarget({ serviceSupabase, group }) {
	const groupName = cleanText(group?.name, 160) || 'group';
	const groupSlug = cleanText(group?.slug, 200);

	if (serviceSupabase && group?.id) {
		try {
			const { data: domainRows, error: domainError } = await serviceSupabase
				.from('group_site_domains')
				.select('domain,status')
				.eq('group_id', group.id)
				.eq('status', 'active');
			if (!domainError && Array.isArray(domainRows) && domainRows.length > 0) {
				const candidates = domainRows
					.map((row) => normalizeActiveDomain(row?.domain))
					.filter((domain) => domain && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(domain))
					.sort((left, right) => {
						const leftWww = left.startsWith('www.') ? 1 : 0;
						const rightWww = right.startsWith('www.') ? 1 : 0;
						return leftWww - rightWww || left.localeCompare(right);
					});
				if (candidates[0]) {
					return {
						href: `https://${candidates[0]}`,
						label: `Visit ${groupName}`,
						kind: 'custom_domain'
					};
				}
			}
		} catch {
			// Fall back to microsite_slug or /groups/[slug] when domain table is unavailable.
		}
	}

	const micrositeSlug = normalizeMicrositeSlug(group?.microsite_slug);
	if (micrositeSlug && !isReservedMicrositeSlug(micrositeSlug)) {
		return {
			href: `/${encodeURIComponent(micrositeSlug)}`,
			label: `Visit ${groupName}`,
			kind: 'microsite'
		};
	}

	return {
		href: groupSlug ? `/groups/${encodeURIComponent(groupSlug)}` : '/groups',
		label: `Back to ${groupName}`,
		kind: 'group_profile'
	};
}

/**
 * @returns {{ ok: false, status: number, code: string, error: string }}
 */
function unavailableError() {
	return {
		ok: false,
		status: 503,
		code: 'unavailable',
		error: 'Unsubscribe is temporarily unavailable. Please try again shortly.'
	};
}

/**
 * @returns {{ ok: false, status: number, code: string, error: string }}
 */
function invalidTokenError() {
	return {
		ok: false,
		status: 404,
		code: 'invalid_token',
		error: 'This unsubscribe link is invalid or expired.'
	};
}

/**
 * @returns {{ ok: false, status: number, code: string, error: string }}
 */
function groupNotFoundError() {
	return {
		ok: false,
		status: 404,
		code: 'group_not_found',
		error: 'This unsubscribe link is invalid or expired.'
	};
}

/**
 * @param {{ serviceSupabase: any, slug: string, groupId?: string | null }} options
 * @returns {Promise<{ ok: true, group: any } | { ok: false, status: number, code: string, error: string }>}
 */
async function findUnsubscribeGroup({ serviceSupabase, slug, groupId = null }) {
	if (!serviceSupabase) {
		return unavailableError();
	}

	let query = serviceSupabase.from('groups').select('id,slug,name,microsite_slug').eq('slug', slug);

	if (groupId) {
		query = query.eq('id', groupId);
	}

	const { data: group, error: groupError } = await query.maybeSingle();

	if (groupError) {
		return unavailableError();
	}

	if (!group?.id) {
		return groupNotFoundError();
	}

	return { ok: true, group };
}

/**
 * @param {{
 *   serviceSupabase: any,
 *   group: any,
 *   kind: 'member' | 'subscriber',
 *   subscriber: { id: string, group_id: string, status: string, alreadyUnsubscribed: boolean },
 *   memberTarget?: { userId: string | null, email: string | null }
 * }} options
 * @returns {Promise<{
 *   ok: true,
 *   status: number,
 *   kind: 'subscriber' | 'member',
 *   group: { id: string, slug: string, name: string, microsite_slug: string | null },
 *   subscriber: { id: string, group_id: string, status: string, alreadyUnsubscribed: boolean },
 *   memberTarget?: { userId: string | null, email: string | null },
 *   returnHref: string,
 *   returnLabel: string
 * }>}
 */
async function buildValidatedUnsubscribeResult({
	serviceSupabase,
	group,
	kind,
	subscriber,
	memberTarget
}) {
	const returnTarget = await resolveCanonicalGroupReturnTarget({ serviceSupabase, group });

	return {
		ok: true,
		status: 200,
		kind,
		group: {
			id: group.id,
			slug: group.slug,
			name: cleanText(group.name, 160) || group.slug,
			microsite_slug: group.microsite_slug || null
		},
		subscriber,
		...(kind === 'member' && memberTarget ? { memberTarget } : {}),
		returnHref: returnTarget.href,
		returnLabel: returnTarget.label
	};
}

/**
 * Validates `slug` and `token` (`group_id` matches `slug`) without mutating
 * subscriber or member state so `GET` requests remain strictly read-only.
 *
 * @param {{ serviceSupabase: any, slug: string, token: string }} options
 * @returns {Promise<
 *   | { ok: false, status: number, code: string, error: string }
 *   | {
 *       ok: true,
 *       status: number,
 *       kind: 'subscriber' | 'member',
 *       group: { id: string, slug: string, name: string, microsite_slug: string | null },
 *       subscriber: { id: string, group_id: string, status: string, alreadyUnsubscribed: boolean },
 *       memberTarget?: { userId: string | null, email: string | null },
 *       returnHref: string,
 *       returnLabel: string
 *     }
 * >}
 */
export async function validateGroupNewsletterUnsubscribe({ serviceSupabase, slug, token }) {
	const normalizedSlug = cleanText(slug, 200);
	const normalizedToken = cleanText(token, 1200);

	if (normalizedToken.startsWith(MEMBER_UNSUBSCRIBE_TOKEN_PREFIX)) {
		const verified = verifyMemberCampaignUnsubscribeToken(normalizedToken, {
			expectedGroupSlug: normalizedSlug
		});
		if (!normalizedSlug || !verified.valid || !verified.groupId) {
			return invalidTokenError();
		}

		const groupLookup = await findUnsubscribeGroup({
			serviceSupabase,
			slug: normalizedSlug,
			groupId: verified.groupId
		});
		if (!groupLookup.ok) {
			return groupLookup;
		}
		const { group } = groupLookup;

		let alreadyUnsubscribed = false;
		if (verified.userId) {
			const { data: profile, error: profileError } = await serviceSupabase
				.from('profiles')
				.select('user_id,metadata')
				.eq('user_id', verified.userId)
				.maybeSingle();
			if (profileError) {
				return unavailableError();
			}
			alreadyUnsubscribed = isMemberOptedOutOfGroupCampaigns(profile, group.id);
		}

		return buildValidatedUnsubscribeResult({
			serviceSupabase,
			group,
			kind: 'member',
			subscriber: {
				id: verified.userId || verified.email || 'member',
				group_id: group.id,
				status: alreadyUnsubscribed ? 'unsubscribed' : 'subscribed',
				alreadyUnsubscribed
			},
			memberTarget: {
				userId: verified.userId || null,
				email: verified.email || null
			}
		});
	}

	if (!normalizedSlug || !UUID_TOKEN_REGEX.test(normalizedToken)) {
		return invalidTokenError();
	}

	const groupLookup = await findUnsubscribeGroup({
		serviceSupabase,
		slug: normalizedSlug
	});
	if (!groupLookup.ok) {
		return groupLookup;
	}
	const { group } = groupLookup;

	const { data: subscriber, error: subscriberError } = await serviceSupabase
		.from('group_email_subscribers')
		.select('id,group_id,status,unsubscribed_at')
		.eq('group_id', group.id)
		.eq('unsubscribe_token', normalizedToken)
		.maybeSingle();

	if (subscriberError) {
		return unavailableError();
	}

	if (!subscriber?.id || subscriber.group_id !== group.id) {
		return {
			ok: false,
			status: 404,
			code: 'token_mismatch',
			error: 'This unsubscribe link is invalid or belongs to a different group.'
		};
	}

	return buildValidatedUnsubscribeResult({
		serviceSupabase,
		group,
		kind: 'subscriber',
		subscriber: {
			id: subscriber.id,
			group_id: subscriber.group_id,
			status: subscriber.status,
			alreadyUnsubscribed: subscriber.status === 'unsubscribed'
		}
	});
}

/**
 * Validates `group_id` matches `slug` and marks the subscriber or member unsubscribed.
 *
 * @param {{ serviceSupabase: any, slug: string, token: string, now?: Date }} options
 * @returns {Promise<
 *   | { ok: false, status: number, code: string, error: string }
 *   | {
 *       ok: true,
 *       status: number,
 *       kind: 'subscriber' | 'member',
 *       group: { id: string, slug: string, name: string, microsite_slug: string | null },
 *       subscriber: Record<string, any>,
 *       returnHref: string,
 *       returnLabel: string
 *     }
 * >}
 */
export async function executeGroupNewsletterUnsubscribe({
	serviceSupabase,
	slug,
	token,
	now = new Date()
}) {
	const validation = await validateGroupNewsletterUnsubscribe({ serviceSupabase, slug, token });
	if (!validation.ok) {
		return validation;
	}

	const nowIso = now.toISOString();
	if (validation.kind === 'member') {
		if (validation.memberTarget?.userId) {
			const { data: profile, error: profileError } = await serviceSupabase
				.from('profiles')
				.select('user_id,metadata')
				.eq('user_id', validation.memberTarget.userId)
				.maybeSingle();
			if (profileError) {
				return unavailableError();
			}
			const metadata = applyMemberGroupCampaignOptOut(profile?.metadata, validation.group.id);
			const { error: upsertError } = await serviceSupabase.from('profiles').upsert(
				{
					user_id: validation.memberTarget.userId,
					metadata
				},
				{ onConflict: 'user_id' }
			);
			if (upsertError) {
				return unavailableError();
			}
		}

		if (validation.memberTarget?.email) {
			const { error: subscriberError } = await serviceSupabase
				.from('group_email_subscribers')
				.update({ status: 'unsubscribed', unsubscribed_at: nowIso, updated_at: nowIso })
				.eq('group_id', validation.group.id)
				.eq('email', validation.memberTarget.email);
			if (subscriberError) {
				return unavailableError();
			}
		}

		return {
			ok: true,
			status: 200,
			kind: 'member',
			group: validation.group,
			subscriber: {
				id: validation.subscriber.id,
				group_id: validation.group.id,
				status: 'unsubscribed',
				unsubscribed_at: nowIso
			},
			returnHref: validation.returnHref,
			returnLabel: validation.returnLabel
		};
	}

	const normalizedToken = cleanText(token, 120);
	const { data: updated, error: updateError } = await serviceSupabase
		.from('group_email_subscribers')
		.update({
			status: 'unsubscribed',
			unsubscribed_at: nowIso,
			updated_at: nowIso
		})
		.eq('id', validation.subscriber.id)
		.eq('group_id', validation.group.id)
		.eq('unsubscribe_token', normalizedToken)
		.select('id,group_id,status,unsubscribed_at')
		.maybeSingle();

	if (updateError) {
		return unavailableError();
	}

	if (!updated?.id) {
		return {
			ok: false,
			status: 404,
			code: 'token_mismatch',
			error: 'This unsubscribe link is invalid or expired.'
		};
	}

	return {
		ok: true,
		status: 200,
		kind: 'subscriber',
		group: validation.group,
		subscriber: updated,
		returnHref: validation.returnHref,
		returnLabel: validation.returnLabel
	};
}
