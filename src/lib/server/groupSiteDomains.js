import * as env from '$app/env/private';
import { parseDomainReturnParams } from '#lib/groups/domainOrderStatus';
import { sendServerEmail as sendEmail } from '#lib/server/email';
import { autoProvisionEmailSenderForRegisteredDomain } from '#lib/server/groupEmailDomains';
import { getStripeClient, resolvePublicBaseUrl } from '#lib/server/stripe';
import {
	addDomainToMicrositeProject,
	buyDomainWithVercel,
	getDomainConfigForProject,
	getMicrositeProjectDomain,
	getDomainPriceQuote,
	normalizeDomain,
	removeDomainFromMicrositeProject,
	searchBulkDomainAvailability,
	updateVercelDomainAutoRenew,
	verifyMicrositeProjectDomain
} from '#lib/server/vercelDomains';

const UPDATABLE_PAYMENT_INTENT_STATUSES = new Set(['requires_payment_method']);
const OPEN_RETRYABLE_PAYMENT_INTENT_STATUSES = new Set([
	'requires_payment_method',
	'requires_confirmation',
	'requires_action'
]);
const NON_MODIFIABLE_IN_FLIGHT_INTENT_STATUSES = new Set([
	'succeeded',
	'processing',
	'requires_capture'
]);

function cleanText(value) {
	if (value === null || value === undefined) return '';
	return String(value).trim();
}

function cleanLower(value) {
	return cleanText(value).toLowerCase();
}

/**
 * @param {number} [years]
 * @param {Date | string} [fromDate]
 */
function addUtcYearsIso(years = 1, fromDate = new Date()) {
	const base = fromDate instanceof Date ? new Date(fromDate.getTime()) : new Date(fromDate);
	const next = Number.isNaN(base.getTime()) ? new Date() : base;
	const safeYears = Math.max(
		1,
		Math.min(10, Number.isFinite(Number(years)) ? Math.round(Number(years)) : 1)
	);
	next.setUTCFullYear(next.getUTCFullYear() + safeYears);
	return next.toISOString();
}

function isStripeResourceMissingError(error) {
	const code = cleanLower(error?.code || error?.raw?.code);
	const statusCode = Number(error?.statusCode || error?.status || 0);
	return code === 'resource_missing' || statusCode === 404;
}

function resolveDomainStatus({ source, verified, config }) {
	const isActive = verified === true && config?.misconfigured === false;
	if (isActive) return 'active';
	return cleanLower(source) === 'registered' ? 'provisioning' : 'pending_dns';
}

function toCents(value) {
	const numeric = Number(value);
	if (!Number.isFinite(numeric)) return 0;
	return Math.max(0, Math.round(numeric));
}

function digitsOnly(value) {
	return cleanText(value).replace(/[^\d]/g, '');
}

function resolveDomainPaymentReturnPath(groupSlug, rawPath) {
	const cleanSlug = cleanText(groupSlug);
	const encodedSlug = encodeURIComponent(cleanSlug);
	const defaultPath = `/groups/${encodedSlug}/manage/presence?view=address&domain_payment=return`;
	const requestedPath = cleanText(rawPath);
	if (!requestedPath.startsWith('/') || requestedPath.startsWith('//')) return defaultPath;
	try {
		const parsed = new URL(requestedPath, 'https://3fp.local');
		if (parsed.origin !== 'https://3fp.local') return defaultPath;
		const allowedPrefixes = [`/groups/${encodedSlug}/manage/`, `/groups/${cleanSlug}/manage/`];
		if (!allowedPrefixes.some((prefix) => parsed.pathname.startsWith(prefix))) {
			return defaultPath;
		}
		return `${parsed.pathname}${parsed.search}`;
	} catch {
		return defaultPath;
	}
}

export function computeDomainFees({ basePurchasePriceCents, baseRenewalPriceCents }) {
	const purchaseBase = toCents(basePurchasePriceCents);
	const renewalBase = toCents(baseRenewalPriceCents);

	const appMarkupRate = Number(env.DOMAIN_MARKUP_BPS || 300) / 10_000;
	const appMarkupFixedCents = toCents(env.DOMAIN_MARKUP_FIXED_CENTS || 50);
	const stripeFeeRate = Number(env.DOMAIN_STRIPE_FEE_BPS || 290) / 10_000;
	const stripeFeeFixedCents = toCents(env.DOMAIN_STRIPE_FEE_FIXED_CENTS || 30);

	const purchaseMarkupCents = Math.max(
		0,
		Math.round(purchaseBase * appMarkupRate) + appMarkupFixedCents
	);
	const purchaseStripeFeeCents = Math.max(
		0,
		Math.round((purchaseBase + purchaseMarkupCents) * stripeFeeRate) + stripeFeeFixedCents
	);
	const purchaseTotalCents = purchaseBase + purchaseMarkupCents + purchaseStripeFeeCents;

	const renewalMarkupCents = Math.max(
		0,
		Math.round(renewalBase * appMarkupRate) + appMarkupFixedCents
	);
	const renewalStripeFeeCents = Math.max(
		0,
		Math.round((renewalBase + renewalMarkupCents) * stripeFeeRate) + stripeFeeFixedCents
	);
	const renewalTotalCents = renewalBase + renewalMarkupCents + renewalStripeFeeCents;

	return {
		purchase: {
			baseCents: purchaseBase,
			markupCents: purchaseMarkupCents,
			stripeFeeCents: purchaseStripeFeeCents,
			totalCents: purchaseTotalCents
		},
		renewal: {
			baseCents: renewalBase,
			markupCents: renewalMarkupCents,
			stripeFeeCents: renewalStripeFeeCents,
			totalCents: renewalTotalCents
		}
	};
}

const DEFAULT_TLDS = ['bike', 'org', 'com', 'cc', 'club', 'net', 'co', 'community'];

function slugifyLabel(value) {
	return cleanLower(value)
		.normalize('NFKD')
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.replace(/-{2,}/g, '-');
}

function toCompactLabel(value) {
	return slugifyLabel(value).replace(/-/g, '');
}

function normalizedLabel(value) {
	return cleanLower(value).replace(/[^a-z0-9]/g, '');
}

export function buildSuggestedDomains({ query, group }) {
	const labels = new Set();
	const queryValue = cleanText(query);
	const groupSlug = cleanText(group?.slug);
	const groupName = cleanText(group?.name);
	const groupCity = cleanText(group?.city);
	const groupState = cleanText(group?.state_region);

	const addLabelVariants = (value) => {
		const hyphen = slugifyLabel(value);
		const compact = toCompactLabel(value);
		if (hyphen.length >= 3) labels.add(hyphen);
		if (compact.length >= 3) labels.add(compact);
	};

	addLabelVariants(queryValue);
	addLabelVariants(groupSlug);
	addLabelVariants(groupName);
	if (groupCity) {
		addLabelVariants(groupCity);
		addLabelVariants(`${groupName} ${groupCity}`);
	}
	if (groupState) {
		addLabelVariants(`${groupSlug} ${groupState}`);
	}

	const filtered = Array.from(labels)
		.filter((label) => label.length >= 3 && label.length <= 63)
		.filter((label) => /^[a-z0-9-]+$/.test(label))
		.filter((label) => !label.startsWith('-') && !label.endsWith('-'))
		.slice(0, 10);

	const domains = new Set();
	for (const label of filtered) {
		for (const tld of DEFAULT_TLDS) {
			domains.add(`${label}.${tld}`);
		}
	}

	return Array.from(domains).slice(0, 50);
}

function normalizeContactInformation(raw = {}) {
	const normalized = {
		firstName: cleanText(raw.firstName || raw.first_name),
		lastName: cleanText(raw.lastName || raw.last_name),
		email: cleanLower(raw.email),
		phone: cleanText(raw.phone),
		address1: cleanText(raw.address1 || raw.address_1),
		address2: cleanText(raw.address2 || raw.address_2),
		city: cleanText(raw.city),
		state: cleanText(raw.state),
		zip: cleanText(raw.zip || raw.postalCode || raw.postal_code),
		country: cleanUpperCountry(raw.country),
		companyName: cleanText(raw.companyName || raw.company_name)
	};
	return normalized;
}

function cleanUpperCountry(value) {
	return cleanText(value).toUpperCase().slice(0, 2);
}

function validateContactInformation(contactInfo) {
	const requiredFields = [
		['firstName', 'First name'],
		['lastName', 'Last name'],
		['email', 'Email'],
		['phone', 'Phone'],
		['address1', 'Address line 1'],
		['city', 'City'],
		['state', 'State'],
		['zip', 'Postal code'],
		['country', 'Country']
	];
	for (const [field, label] of requiredFields) {
		if (!cleanText(contactInfo[field])) {
			throw new Error(`${label} is required to register a domain.`);
		}
	}
	if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(contactInfo.email)) {
		throw new Error('Please provide a valid email for domain registration.');
	}
	const phoneDigits = digitsOnly(contactInfo.phone);
	if (phoneDigits.length < 8) {
		throw new Error('Please provide a valid phone number for domain registration.');
	}
	if (!/^[A-Z]{2}$/.test(contactInfo.country)) {
		throw new Error('Country must be a 2-letter ISO country code (for example: US).');
	}
}

async function getMainStripeConnectedAccount(serviceSupabase) {
	const { data, error } = await serviceSupabase
		.from('donation_accounts')
		.select('id,stripe_account_id,charges_enabled')
		.eq('id', 'main')
		.maybeSingle();
	if (error) throw error;

	const connectedAccountId = cleanText(data?.stripe_account_id);
	if (!connectedAccountId) {
		throw new Error('Main Stripe account is not connected yet.');
	}
	if (data?.charges_enabled !== true) {
		throw new Error('Main Stripe account is connected but not ready for charges yet.');
	}
	return connectedAccountId;
}

export async function listGroupSiteDomains(serviceSupabase, groupId) {
	const { data, error } = await serviceSupabase
		.from('group_site_domains')
		.select('*')
		.eq('group_id', groupId)
		.order('created_at', { ascending: false });
	if (error) throw error;
	return Array.isArray(data) ? data : [];
}

export async function listGroupSiteDomainOrders(serviceSupabase, groupId, limit = 30) {
	const { data, error } = await serviceSupabase
		.from('group_site_domain_orders')
		.select('*')
		.eq('group_id', groupId)
		.order('created_at', { ascending: false })
		.limit(limit);
	if (error) throw error;
	return Array.isArray(data) ? data : [];
}

/**
 * @param {{
 *   serviceSupabase: any,
 *   group: any,
 *   userId?: string | null,
 *   domain: any,
 *   deps?: Record<string, any>
 * }} options
 */
export async function attachExistingDomainToGroup({
	serviceSupabase,
	group,
	userId,
	domain,
	deps = {}
}) {
	const normalizedDomain = normalizeDomain(domain);
	if (!normalizedDomain) throw new Error('Domain is required.');

	const { data: existingDomainRow, error: existingDomainError } = await serviceSupabase
		.from('group_site_domains')
		.select('id,group_id,source')
		.eq('domain', normalizedDomain)
		.maybeSingle();
	if (existingDomainError) throw existingDomainError;
	if (existingDomainRow?.id) {
		if (cleanText(existingDomainRow.group_id) !== cleanText(group?.id)) {
			throw new Error('This domain is already connected to another group.');
		}
		if (cleanLower(existingDomainRow.source) === 'registered') {
			throw new Error('This domain was already purchased for this group.');
		}
	}

	const addDomainFn = deps.addDomainToMicrositeProject || addDomainToMicrositeProject;
	const getProjectDomainFn = deps.getMicrositeProjectDomain || getMicrositeProjectDomain;
	const getDomainConfigFn = deps.getDomainConfigForProject || getDomainConfigForProject;

	const addedProjectDomain = await addDomainFn(normalizedDomain);
	const projectDomain = await getProjectDomainFn(normalizedDomain).catch(() => addedProjectDomain);
	const config = await getDomainConfigFn(normalizedDomain).catch(() => null);
	const status = resolveDomainStatus({
		source: 'existing',
		verified: projectDomain.verified === true,
		config
	});

	const rowPayload = {
		group_id: group.id,
		domain: normalizedDomain,
		source: 'existing',
		status,
		vercel_project_id: projectDomain.projectId || addedProjectDomain.projectId || null,
		vercel_project_domain: normalizedDomain,
		vercel_verified: status === 'active',
		verification: projectDomain.verification || [],
		dns_config: config || {},
		auto_renew: false,
		renewal_enabled: false,
		renewal_status: 'paused',
		created_by_user_id: userId || null,
		updated_at: new Date().toISOString()
	};

	const { data, error } = await serviceSupabase
		.from('group_site_domains')
		.upsert(rowPayload, { onConflict: 'domain' })
		.select('*')
		.single();
	if (error) throw error;

	return {
		domain: data,
		instructions: {
			title:
				status === 'active'
					? 'Domain added and verified'
					: 'Domain added. Complete DNS verification',
			steps:
				status === 'active'
					? ['Your domain is verified in Vercel and now attached to this microsite.']
					: [
							'Add the DNS verification record below in your DNS provider.',
							'After DNS propagates, click Verify in the domain manager.',
							'Once verified, SSL will provision automatically in Vercel.'
						],
			records: projectDomain.dnsRecords
		}
	};
}

/**
 * @param {{
 *   serviceSupabase: any,
 *   groupId?: string | null,
 *   domain: any,
 *   deps?: Record<string, any>
 * }} options
 */
export async function verifyAttachedDomainForGroup({
	serviceSupabase,
	groupId = null,
	domain,
	deps = {}
}) {
	const normalizedDomain = normalizeDomain(domain);
	if (!normalizedDomain) throw new Error('Domain is required.');
	let existingDomainQuery = serviceSupabase
		.from('group_site_domains')
		.select('id,group_id,source')
		.eq('domain', normalizedDomain);
	if (cleanText(groupId)) {
		existingDomainQuery = existingDomainQuery.eq('group_id', cleanText(groupId));
	}
	const { data: existingDomain, error: existingDomainError } =
		await existingDomainQuery.maybeSingle();
	if (existingDomainError) throw existingDomainError;
	if (!existingDomain?.id) throw new Error('Domain is not attached to this group yet.');

	const verifyDomainFn = deps.verifyMicrositeProjectDomain || verifyMicrositeProjectDomain;
	const getProjectDomainFn = deps.getMicrositeProjectDomain || getMicrositeProjectDomain;
	const getDomainConfigFn = deps.getDomainConfigForProject || getDomainConfigForProject;

	await verifyDomainFn(normalizedDomain);
	const projectDomain = await getProjectDomainFn(normalizedDomain);
	const config = await getDomainConfigFn(normalizedDomain).catch(() => null);
	const status = resolveDomainStatus({
		source: existingDomain.source,
		verified: projectDomain.verified === true,
		config
	});
	const { data, error } = await serviceSupabase
		.from('group_site_domains')
		.update({
			status,
			vercel_verified: status === 'active',
			verification: projectDomain.verification || [],
			dns_config: config || {},
			updated_at: new Date().toISOString()
		})
		.eq('id', existingDomain.id)
		.eq('group_id', existingDomain.group_id)
		.select('*')
		.single();
	if (error) throw error;
	return data;
}

export async function deleteAttachedDomainForGroup({ serviceSupabase, groupId, domain }) {
	const normalizedDomain = normalizeDomain(domain);
	if (!normalizedDomain) throw new Error('Domain is required.');
	const { data: existingDomain, error: existingDomainError } = await serviceSupabase
		.from('group_site_domains')
		.select('id,group_id,domain')
		.eq('group_id', groupId)
		.eq('domain', normalizedDomain)
		.maybeSingle();
	if (existingDomainError) throw existingDomainError;
	if (!existingDomain?.id) throw new Error('Domain is not attached to this group.');

	await removeDomainFromMicrositeProject(normalizedDomain).catch(() => null);

	const { error: deleteError } = await serviceSupabase
		.from('group_site_domains')
		.delete()
		.eq('id', existingDomain.id);
	if (deleteError) throw deleteError;

	await serviceSupabase.from('group_site_domain_events').insert({
		group_id: existingDomain.group_id,
		domain_id: null,
		provider: 'system',
		event_type: 'domain_removed',
		payload: {
			domain: normalizedDomain
		}
	});

	return { ok: true, domain: normalizedDomain };
}

export async function searchDomainsForGroup({ query, group }) {
	const candidates = buildSuggestedDomains({ query, group });
	if (!candidates.length) return [];
	const availability = await searchBulkDomainAvailability(candidates);
	const availableDomains = availability.filter((item) => item.available).map((item) => item.domain);
	const rankedDomains = rankDomainResults(query, group, availableDomains).slice(0, 12);

	const results = [];
	for (const domain of rankedDomains) {
		try {
			const quote = await getDomainPriceQuote(domain, 1);
			const fees = computeDomainFees({
				basePurchasePriceCents: quote.purchasePriceCents,
				baseRenewalPriceCents: quote.renewalPriceCents
			});
			results.push({
				domain,
				years: quote.years,
				pricing: {
					purchase: fees.purchase,
					renewal: fees.renewal,
					basePurchaseCents: quote.purchasePriceCents,
					baseRenewalCents: quote.renewalPriceCents
				}
			});
		} catch {
			// Ignore quote failures for individual domains.
		}
	}
	return results;
}

function rankDomainResults(query, group, domains = []) {
	const queryLabel = normalizedLabel(query);
	const groupLabel = normalizedLabel(group?.slug || group?.name || '');
	const scored = domains.map((domain) => {
		const base = domain.split('.')[0] || '';
		const compact = normalizedLabel(base);
		let score = 0;
		if (queryLabel && compact === queryLabel) score += 8;
		if (queryLabel && compact.startsWith(queryLabel)) score += 4;
		if (groupLabel && compact === groupLabel) score += 6;
		if (groupLabel && compact.includes(groupLabel)) score += 2;
		if (domain.endsWith('.bike')) score += 3;
		if (domain.endsWith('.org')) score += 2;
		return { domain, score };
	});
	return scored.sort((a, b) => b.score - a.score).map((item) => item.domain);
}

export async function createDomainCheckoutForGroup({
	serviceSupabase,
	group,
	userId,
	payload,
	url
}) {
	const domain = normalizeDomain(payload?.domain);
	if (!domain) throw new Error('Domain is required.');
	const contactInformation = normalizeContactInformation(payload?.contactInformation || {});
	validateContactInformation(contactInformation);

	const { data: attachedCheckoutDomain, error: attachedCheckoutDomainError } = await serviceSupabase
		.from('group_site_domains')
		.select('id,group_id')
		.eq('domain', domain)
		.maybeSingle();
	if (attachedCheckoutDomainError) throw attachedCheckoutDomainError;
	if (attachedCheckoutDomain?.id) {
		throw new Error(
			cleanText(attachedCheckoutDomain.group_id) === cleanText(group?.id)
				? 'This domain is already connected to this group.'
				: 'This domain is already connected to another group.'
		);
	}

	const quote = await getDomainPriceQuote(domain, 1);
	const fees = computeDomainFees({
		basePurchasePriceCents: quote.purchasePriceCents,
		baseRenewalPriceCents: quote.renewalPriceCents
	});
	const stripeConnectedAccountId = await getMainStripeConnectedAccount(serviceSupabase);
	const stripe = getStripeClient();
	const successUrl = `${resolvePublicBaseUrl(url)}/groups/${group.slug}/manage/presence?view=address&domain_checkout=success&session_id={CHECKOUT_SESSION_ID}`;
	const cancelUrl = `${resolvePublicBaseUrl(url)}/groups/${group.slug}/manage/presence?view=address&domain_checkout=cancel`;

	const session = await stripe.checkout.sessions.create(
		{
			mode: 'payment',
			customer_creation: 'always',
			success_url: successUrl,
			cancel_url: cancelUrl,
			allow_promotion_codes: false,
			billing_address_collection: 'required',
			customer_email: contactInformation.email || undefined,
			line_items: [
				{
					price_data: {
						currency: 'usd',
						product_data: {
							name: `Domain registration: ${domain}`,
							description: 'Base annual registrar price from Vercel Domains'
						},
						unit_amount: fees.purchase.baseCents
					},
					quantity: 1
				},
				{
					price_data: {
						currency: 'usd',
						product_data: {
							name: 'Card processing fee',
							description: 'Estimated payment and service fee'
						},
						unit_amount: fees.purchase.markupCents + fees.purchase.stripeFeeCents
					},
					quantity: 1
				}
			],
			payment_intent_data: {
				setup_future_usage: 'off_session',
				metadata: {
					context: 'group_site_domain_order',
					group_id: group.id,
					domain
				}
			},
			metadata: {
				context: 'group_site_domain_order',
				group_id: group.id,
				group_slug: group.slug,
				domain
			}
		},
		{ stripeAccount: stripeConnectedAccountId }
	);

	const rowPayload = {
		group_id: group.id,
		requested_domain: domain,
		status: 'checkout_pending',
		years: 1,
		currency: 'USD',
		base_price_cents: fees.purchase.baseCents,
		markup_cents: fees.purchase.markupCents,
		stripe_fee_cents: fees.purchase.stripeFeeCents,
		total_cents: fees.purchase.totalCents,
		contact_information: contactInformation,
		price_snapshot: {
			quote,
			fees
		},
		stripe_connected_account_id: stripeConnectedAccountId,
		stripe_checkout_session_id: session.id,
		receipt_email: contactInformation.email || null,
		created_by_user_id: userId || null,
		updated_at: new Date().toISOString()
	};

	const { data, error } = await serviceSupabase
		.from('group_site_domain_orders')
		.insert(rowPayload)
		.select('*')
		.single();
	if (error) throw error;

	return {
		order: data,
		checkoutUrl: cleanText(session.url)
	};
}

/**
 * @param {{
 *   serviceSupabase: any,
 *   group: any,
 *   userId?: string | null,
 *   payload: any,
 *   url: any,
 *   deps?: Record<string, any>
 * }} options
 */
export async function createDomainPaymentIntentForGroup({
	serviceSupabase,
	group,
	userId,
	payload,
	url,
	deps = {}
}) {
	const domain = normalizeDomain(payload?.domain);
	if (!domain) return { ok: false, status: 400, error: 'Domain is required.' };
	const contactInformation = normalizeContactInformation(payload?.contactInformation || {});
	try {
		validateContactInformation(contactInformation);
	} catch (validationError) {
		return {
			ok: false,
			status: 400,
			error: validationError?.message || 'Invalid registrar contact information.'
		};
	}

	const { data: attachedDomain, error: attachedDomainError } = await serviceSupabase
		.from('group_site_domains')
		.select('id,group_id')
		.eq('domain', domain)
		.maybeSingle();
	if (attachedDomainError) {
		return {
			ok: false,
			status: 500,
			error: attachedDomainError.message || 'Unable to inspect connected domains.'
		};
	}
	if (attachedDomain?.id) {
		return {
			ok: false,
			status: 409,
			error:
				cleanText(attachedDomain.group_id) === cleanText(group?.id)
					? 'This domain is already connected to this group.'
					: 'This domain is already connected to another group.'
		};
	}

	const getQuoteFn = deps.getDomainPriceQuote || getDomainPriceQuote;
	const getStripeFn = deps.getStripeClient || getStripeClient;
	const resolveBaseUrlFn = deps.resolvePublicBaseUrl || resolvePublicBaseUrl;

	const quote = await getQuoteFn(domain, 1);
	const fees = computeDomainFees({
		basePurchasePriceCents: quote.purchasePriceCents,
		baseRenewalPriceCents: quote.renewalPriceCents
	});
	const stripeConnectedAccountId = await getMainStripeConnectedAccount(serviceSupabase);
	const stripe = getStripeFn();
	const returnPath = resolveDomainPaymentReturnPath(group.slug, payload?.returnPath);
	const returnUrl = `${resolveBaseUrlFn(url)}${returnPath}`;
	const stripeOptions = { stripeAccount: stripeConnectedAccountId };

	const metadata = {
		context: 'group_site_domain_order',
		group_id: group.id,
		group_slug: group.slug,
		domain
	};
	const customerParams = {
		email: contactInformation.email || undefined,
		name: [contactInformation.firstName, contactInformation.lastName].filter(Boolean).join(' '),
		phone: contactInformation.phone || undefined,
		address: {
			line1: contactInformation.address1 || undefined,
			line2: contactInformation.address2 || undefined,
			city: contactInformation.city || undefined,
			state: contactInformation.state || undefined,
			postal_code: contactInformation.zip || undefined,
			country: contactInformation.country || undefined
		},
		metadata
	};

	const { data: candidateOrders, error: existingOrderError } = await serviceSupabase
		.from('group_site_domain_orders')
		.select('*')
		.eq('group_id', group.id)
		.eq('requested_domain', domain)
		.in('status', ['checkout_pending', 'cancelled'])
		.order('created_at', { ascending: false })
		.limit(10);
	if (existingOrderError) {
		return {
			ok: false,
			status: 500,
			error: existingOrderError.message || 'Unable to inspect pending domain orders.'
		};
	}

	const reusableCandidates = (Array.isArray(candidateOrders) ? candidateOrders : []).filter(
		(row) => !cleanText(row?.stripe_checkout_session_id) && !cleanText(row?.paid_at)
	);
	const existingOrder =
		reusableCandidates.find((row) => cleanLower(row.status) === 'checkout_pending') ||
		reusableCandidates[0] ||
		null;

	const sameConnectedAccount =
		existingOrder &&
		(!cleanText(existingOrder.stripe_connected_account_id) ||
			cleanText(existingOrder.stripe_connected_account_id) === stripeConnectedAccountId);

	/** @type {any} */
	let existingIntent = null;
	let existingIntentStatus = '';
	if (sameConnectedAccount && cleanText(existingOrder.stripe_payment_intent_id)) {
		try {
			existingIntent = await stripe.paymentIntents.retrieve(
				cleanText(existingOrder.stripe_payment_intent_id),
				{},
				stripeOptions
			);
		} catch (retrieveError) {
			if (!isStripeResourceMissingError(retrieveError)) throw retrieveError;
			existingIntent = null;
		}
		existingIntentStatus = cleanLower(existingIntent?.status);
		if (NON_MODIFIABLE_IN_FLIGHT_INTENT_STATUSES.has(existingIntentStatus)) {
			return {
				ok: false,
				status: 409,
				error:
					'Payment for this domain is already processing. Refresh to check registration status.'
			};
		}
	}

	/** @type {any} */
	let customer = null;
	if (sameConnectedAccount && cleanText(existingOrder.stripe_customer_id)) {
		try {
			const updatedCustomer = await stripe.customers.update(
				cleanText(existingOrder.stripe_customer_id),
				customerParams,
				stripeOptions
			);
			if (updatedCustomer && updatedCustomer.deleted !== true) {
				customer = updatedCustomer;
			}
		} catch (customerUpdateError) {
			if (!isStripeResourceMissingError(customerUpdateError)) throw customerUpdateError;
		}
	}
	if (!customer) {
		customer = await stripe.customers.create(customerParams, stripeOptions);
	}

	const existingIntentCustomerId =
		typeof existingIntent?.customer === 'string'
			? cleanText(existingIntent.customer)
			: cleanText(existingIntent?.customer?.id);
	const canUpdateExistingIntentInPlace = Boolean(
		existingIntent &&
		UPDATABLE_PAYMENT_INTENT_STATUSES.has(existingIntentStatus) &&
		(!existingIntentCustomerId || existingIntentCustomerId === cleanText(customer.id))
	);

	/** @type {any} */
	let paymentIntent = null;
	let reusedExistingIntent = false;
	if (canUpdateExistingIntentInPlace) {
		paymentIntent = await stripe.paymentIntents.update(
			existingIntent.id,
			{
				amount: fees.purchase.totalCents,
				...(existingIntentCustomerId ? {} : { customer: customer.id }),
				receipt_email: contactInformation.email || undefined,
				setup_future_usage: 'off_session',
				metadata
			},
			stripeOptions
		);
		reusedExistingIntent = true;
	} else {
		if (existingIntent && OPEN_RETRYABLE_PAYMENT_INTENT_STATUSES.has(existingIntentStatus)) {
			if (typeof stripe.paymentIntents.cancel === 'function') {
				try {
					await stripe.paymentIntents.cancel(existingIntent.id, {}, stripeOptions);
				} catch (cancelError) {
					const refreshedIntent = await stripe.paymentIntents
						.retrieve(existingIntent.id, {}, stripeOptions)
						.catch(() => null);
					const refreshedStatus = cleanLower(refreshedIntent?.status);
					if (NON_MODIFIABLE_IN_FLIGHT_INTENT_STATUSES.has(refreshedStatus)) {
						return {
							ok: false,
							status: 409,
							error:
								'Payment for this domain is already processing. Refresh to check registration status.'
						};
					}
					if (refreshedStatus !== 'canceled' && !isStripeResourceMissingError(cancelError)) {
						throw cancelError;
					}
				}
			}
		}

		paymentIntent = await stripe.paymentIntents.create(
			{
				amount: fees.purchase.totalCents,
				currency: 'usd',
				customer: customer.id,
				receipt_email: contactInformation.email || undefined,
				automatic_payment_methods: {
					enabled: true
				},
				setup_future_usage: 'off_session',
				metadata
			},
			stripeOptions
		);
	}

	if (!paymentIntent?.id || !paymentIntent?.client_secret) {
		return { ok: false, status: 502, error: 'Stripe did not return a payment intent.' };
	}

	const cancelOrphanedNewIntent = async () => {
		if (
			!reusedExistingIntent &&
			cleanText(paymentIntent?.id) &&
			typeof stripe.paymentIntents.cancel === 'function'
		) {
			await stripe.paymentIntents.cancel(paymentIntent.id, {}, stripeOptions).catch(() => null);
		}
	};

	const rowPayload = {
		group_id: group.id,
		requested_domain: domain,
		status: 'checkout_pending',
		years: 1,
		currency: 'USD',
		base_price_cents: fees.purchase.baseCents,
		markup_cents: fees.purchase.markupCents,
		stripe_fee_cents: fees.purchase.stripeFeeCents,
		total_cents: fees.purchase.totalCents,
		contact_information: contactInformation,
		price_snapshot: {
			quote,
			fees
		},
		stripe_connected_account_id: stripeConnectedAccountId,
		stripe_payment_intent_id: paymentIntent.id,
		stripe_customer_id: customer.id,
		receipt_email: contactInformation.email || null,
		last_error: null,
		created_by_user_id: userId || existingOrder?.created_by_user_id || null,
		updated_at: new Date().toISOString()
	};

	if (existingOrder?.id) {
		const { data: updatedOrder, error: updateError } = await serviceSupabase
			.from('group_site_domain_orders')
			.update(rowPayload)
			.eq('id', existingOrder.id)
			.in('status', ['checkout_pending', 'cancelled'])
			.select('*')
			.maybeSingle();
		if (updateError) {
			await cancelOrphanedNewIntent();
			return {
				ok: false,
				status: 500,
				error: updateError.message || 'Unable to update domain order.'
			};
		}
		if (!updatedOrder) {
			await cancelOrphanedNewIntent();
			return {
				ok: false,
				status: 409,
				error:
					'Payment for this domain is already processing. Refresh to check registration status.'
			};
		}
		return {
			ok: true,
			reused: true,
			clientSecret: paymentIntent.client_secret,
			paymentIntentId: paymentIntent.id,
			connectedAccountId: stripeConnectedAccountId,
			returnUrl,
			order: updatedOrder
		};
	}

	const { data: order, error: orderError } = await serviceSupabase
		.from('group_site_domain_orders')
		.insert(rowPayload)
		.select('*')
		.single();
	if (orderError) {
		await cancelOrphanedNewIntent();
		return {
			ok: false,
			status: 500,
			error: orderError.message || 'Unable to create domain order.'
		};
	}

	return {
		ok: true,
		reused: false,
		clientSecret: paymentIntent.client_secret,
		paymentIntentId: paymentIntent.id,
		connectedAccountId: stripeConnectedAccountId,
		returnUrl,
		order
	};
}

/**
 * @param {{
 *   serviceSupabase: any,
 *   order: any,
 *   fetchImpl?: any,
 *   stripeConnectedAccountId?: string | null,
 *   stripeCustomerId?: string | null,
 *   paymentIntentId?: string | null,
 *   paymentMethodId?: string | null,
 *   checkoutSessionId?: string | null,
 *   deps?: Record<string, any>
 * }} options
 */
async function fulfillDomainOrderAfterPayment({
	serviceSupabase,
	order,
	fetchImpl,
	stripeConnectedAccountId,
	stripeCustomerId,
	paymentIntentId,
	paymentMethodId,
	checkoutSessionId,
	deps = {}
}) {
	const nowIso = new Date().toISOString();
	const hasExistingVercelOrder = Boolean(cleanText(order.vercel_order_id));
	const claimableStatuses =
		Boolean(cleanText(order.paid_at)) && !hasExistingVercelOrder
			? ['checkout_pending']
			: ['checkout_pending', 'cancelled', 'failed'];
	const { data: claimedOrder, error: claimError } = await serviceSupabase
		.from('group_site_domain_orders')
		.update({
			status: 'registering',
			stripe_connected_account_id:
				stripeConnectedAccountId || order.stripe_connected_account_id || null,
			stripe_payment_intent_id: paymentIntentId || order.stripe_payment_intent_id || null,
			stripe_customer_id: stripeCustomerId || order.stripe_customer_id || null,
			stripe_payment_method_id: paymentMethodId || order.stripe_payment_method_id || null,
			last_error: null,
			paid_at: cleanText(order.paid_at) || nowIso,
			updated_at: nowIso
		})
		.eq('id', order.id)
		.in('status', claimableStatuses)
		.select('*')
		.maybeSingle();
	if (claimError) throw claimError;

	const activeOrder = claimedOrder || order;
	const contactInformation = activeOrder.contact_information || {};
	const domain = normalizeDomain(activeOrder.requested_domain);

	if (!claimedOrder) {
		const { data: latestOrder, error: latestOrderError } = await serviceSupabase
			.from('group_site_domain_orders')
			.select('*')
			.eq('id', order.id)
			.maybeSingle();
		if (latestOrderError) throw latestOrderError;
		const resolvedOrder = latestOrder || order;
		const resolvedStatus = cleanLower(resolvedOrder?.status);
		return {
			ok: resolvedStatus !== 'failed',
			matched: true,
			reason: resolvedStatus === 'registering' ? 'already_registering' : 'already_terminal',
			domain,
			order: resolvedOrder,
			...(resolvedStatus === 'failed' && cleanText(resolvedOrder?.last_error)
				? { error: cleanText(resolvedOrder.last_error) }
				: {})
		};
	}

	const buyDomainFn = deps.buyDomainWithVercel || buyDomainWithVercel;
	const addDomainFn = deps.addDomainToMicrositeProject || addDomainToMicrositeProject;
	const getDomainConfigFn = deps.getDomainConfigForProject || getDomainConfigForProject;
	const autoProvisionSenderFn =
		deps.autoProvisionEmailSenderForRegisteredDomain || autoProvisionEmailSenderForRegisteredDomain;
	const sendEmailFn = deps.sendEmail || sendEmail;

	let vercelOrderId = cleanText(claimedOrder.vercel_order_id);

	try {
		const { data: conflictingDomain, error: conflictingDomainError } = await serviceSupabase
			.from('group_site_domains')
			.select('id,group_id')
			.eq('domain', domain)
			.maybeSingle();
		if (conflictingDomainError) throw conflictingDomainError;
		if (
			conflictingDomain?.id &&
			cleanText(conflictingDomain.group_id) !== cleanText(claimedOrder.group_id)
		) {
			throw new Error('Domain is already connected to another group.');
		}

		const years = Math.max(1, Number(claimedOrder.years || 1) || 1);
		if (!vercelOrderId) {
			const registration = await buyDomainFn({
				domain,
				years,
				autoRenew: true,
				expectedPriceCents: claimedOrder.base_price_cents,
				contactInformation
			});
			vercelOrderId = cleanText(registration?.orderId);
			if (vercelOrderId) {
				const { error: recordOrderIdError } = await serviceSupabase
					.from('group_site_domain_orders')
					.update({
						vercel_order_id: vercelOrderId,
						updated_at: new Date().toISOString()
					})
					.eq('id', claimedOrder.id);
				if (recordOrderIdError) throw recordOrderIdError;
			}
		}

		const projectDomain = await addDomainFn(domain);
		const config = await getDomainConfigFn(domain).catch(() => null);
		const status = resolveDomainStatus({
			source: 'registered',
			verified: projectDomain.verified === true,
			config
		});

		const fulfilledAtDate = new Date();
		const fulfilledAtIso = fulfilledAtDate.toISOString();
		const renewsAtIso = addUtcYearsIso(years, fulfilledAtDate);
		const renewalFees = claimedOrder.price_snapshot?.fees?.renewal || null;

		const { data: domainRow, error: domainUpsertError } = await serviceSupabase
			.from('group_site_domains')
			.upsert(
				{
					group_id: claimedOrder.group_id,
					domain,
					source: 'registered',
					status,
					vercel_project_domain: domain,
					vercel_order_id: vercelOrderId || null,
					vercel_verified: status === 'active',
					verification: projectDomain.verification || [],
					dns_config: config || {},
					auto_renew: true,
					renewal_enabled: true,
					renewal_status: 'active',
					base_renewal_price_cents: renewalFees?.baseCents ?? claimedOrder.base_price_cents ?? null,
					renewal_markup_cents: renewalFees?.markupCents ?? claimedOrder.markup_cents ?? null,
					renewal_stripe_fee_cents:
						renewalFees?.stripeFeeCents ?? claimedOrder.stripe_fee_cents ?? null,
					next_renewal_charge_cents: renewalFees?.totalCents ?? claimedOrder.total_cents ?? null,
					renews_at: renewsAtIso,
					stripe_connected_account_id:
						stripeConnectedAccountId || cleanText(claimedOrder.stripe_connected_account_id) || null,
					stripe_customer_id:
						stripeCustomerId || cleanText(claimedOrder.stripe_customer_id) || null,
					stripe_payment_method_id:
						paymentMethodId || cleanText(claimedOrder.stripe_payment_method_id) || null,
					last_payment_failed_at: null,
					last_error: null,
					created_by_user_id: claimedOrder.created_by_user_id || null,
					updated_at: fulfilledAtIso
				},
				{ onConflict: 'domain' }
			)
			.select('*')
			.single();
		if (domainUpsertError) throw domainUpsertError;

		const { data: registeredOrder, error: orderUpdateError } = await serviceSupabase
			.from('group_site_domain_orders')
			.update({
				status: 'registered',
				domain_id: domainRow?.id || null,
				vercel_order_id: vercelOrderId || null,
				last_error: null,
				fulfilled_at: fulfilledAtIso,
				updated_at: fulfilledAtIso
			})
			.eq('id', claimedOrder.id)
			.select('*')
			.single();
		if (orderUpdateError) throw orderUpdateError;

		await serviceSupabase.from('group_site_domain_events').insert({
			group_id: claimedOrder.group_id,
			domain_id: domainRow?.id || null,
			order_id: claimedOrder.id,
			provider: 'system',
			event_type: 'domain_order_registered',
			payload: {
				checkoutSessionId: checkoutSessionId || null,
				paymentIntentId: paymentIntentId || null,
				domain,
				vercelOrderId: vercelOrderId || null
			}
		});

		const senderProvisionResult = await autoProvisionSenderFn({
			serviceSupabase,
			groupId: claimedOrder.group_id,
			domain,
			createdByUserId: claimedOrder.created_by_user_id || null
		}).catch((error) => ({
			ok: false,
			error: error?.message || 'Unable to auto-provision sender domain.'
		}));

		if (senderProvisionResult?.ok !== true) {
			await serviceSupabase.from('group_site_domain_events').insert({
				group_id: claimedOrder.group_id,
				domain_id: domainRow?.id || null,
				order_id: claimedOrder.id,
				provider: 'system',
				event_type: 'domain_order_email_sender_provision_failed',
				processing_status: 'failed',
				error_message: senderProvisionResult?.error || 'Unable to auto-provision sender domain.',
				payload: {
					domain
				}
			});
		}

		if (cleanText(claimedOrder.receipt_email)) {
			await sendDomainReceiptEmail({
				to: claimedOrder.receipt_email,
				domain,
				totalCents: claimedOrder.total_cents,
				fetch: fetchImpl,
				sendEmailFn
			}).catch((error) => {
				console.error('Failed to send domain receipt email', error);
			});
		}

		return {
			ok: true,
			matched: true,
			reason: 'registered',
			domain,
			order: registeredOrder,
			domainRow
		};
	} catch (error) {
		const failureMessage = error?.message || 'Failed to register domain after payment.';
		const { data: failedOrder, error: failedOrderError } = await serviceSupabase
			.from('group_site_domain_orders')
			.update({
				status: 'failed',
				vercel_order_id: vercelOrderId || cleanText(claimedOrder.vercel_order_id) || null,
				last_error: failureMessage,
				updated_at: new Date().toISOString()
			})
			.eq('id', claimedOrder.id)
			.select('*')
			.maybeSingle();
		if (failedOrderError) throw failedOrderError;
		await serviceSupabase.from('group_site_domain_events').insert({
			group_id: claimedOrder.group_id,
			order_id: claimedOrder.id,
			provider: 'system',
			event_type: 'domain_order_failed',
			processing_status: 'failed',
			error_message: failureMessage,
			payload: {
				checkoutSessionId: checkoutSessionId || null,
				paymentIntentId: paymentIntentId || null,
				domain,
				vercelOrderId: vercelOrderId || cleanText(claimedOrder.vercel_order_id) || null
			}
		});
		return {
			ok: false,
			matched: true,
			reason: 'registration_failed',
			error: failureMessage,
			domain,
			order: failedOrder || {
				...claimedOrder,
				status: 'failed',
				vercel_order_id: vercelOrderId || cleanText(claimedOrder.vercel_order_id) || null,
				last_error: failureMessage
			}
		};
	}
}

/**
 * @param {{
 *   serviceSupabase: any,
 *   groupId?: string | null,
 *   sessionId: any,
 *   fetch?: any,
 *   deps?: Record<string, any>
 * }} options
 */
export async function finalizeDomainOrderByCheckoutSessionId({
	serviceSupabase,
	groupId = null,
	sessionId,
	fetch: fetchImpl,
	deps = {}
}) {
	const checkoutSessionId = cleanText(sessionId);
	if (!checkoutSessionId) return { ok: false, matched: false, reason: 'missing_session_id' };

	const { data: order, error: orderError } = await serviceSupabase
		.from('group_site_domain_orders')
		.select('*')
		.eq('stripe_checkout_session_id', checkoutSessionId)
		.maybeSingle();
	if (orderError) throw orderError;
	if (!order) return { ok: true, matched: false, reason: 'order_not_found' };
	if (cleanText(groupId) && cleanText(order.group_id) !== cleanText(groupId)) {
		return {
			ok: false,
			matched: false,
			status: 403,
			reason: 'forbidden_group',
			error: 'This domain order belongs to a different group.'
		};
	}
	const orderStatus = cleanLower(order.status);
	const domain = normalizeDomain(order.requested_domain);
	if (orderStatus === 'registering') {
		return { ok: true, matched: true, reason: 'already_registering', domain, order };
	}
	const isUnrecoverableSessionFailure =
		orderStatus === 'failed' &&
		Boolean(cleanText(order.paid_at)) &&
		!cleanText(order.vercel_order_id);
	if (['registered', 'refunded'].includes(orderStatus) || isUnrecoverableSessionFailure) {
		return {
			ok: true,
			matched: true,
			reason: 'already_terminal',
			domain,
			order,
			...(orderStatus === 'failed' && cleanText(order.last_error)
				? { error: cleanText(order.last_error) }
				: {})
		};
	}

	const getStripeFn = deps.getStripeClient || getStripeClient;
	const stripe = getStripeFn();
	const fallbackConnectedAccountId = await getMainStripeConnectedAccount(serviceSupabase).catch(
		() => ''
	);
	const stripeConnectedAccountId =
		cleanText(order.stripe_connected_account_id) || fallbackConnectedAccountId;
	const stripeOptions = stripeConnectedAccountId
		? { stripeAccount: stripeConnectedAccountId }
		: undefined;
	const session = await stripe.checkout.sessions.retrieve(
		checkoutSessionId,
		{ expand: ['payment_intent'] },
		stripeOptions
	);
	const sessionContext = cleanLower(session?.metadata?.context);
	if (sessionContext && sessionContext !== 'group_site_domain_order') {
		return {
			ok: false,
			matched: false,
			status: 403,
			reason: 'forbidden_group',
			error: 'Checkout session metadata context does not match a domain order.'
		};
	}
	const sessionGroupId = cleanText(session?.metadata?.group_id);
	if (sessionGroupId && sessionGroupId !== cleanText(order.group_id)) {
		return {
			ok: false,
			matched: false,
			status: 403,
			reason: 'forbidden_group',
			error: 'Checkout session metadata does not match the domain order group.'
		};
	}
	const sessionDomain = normalizeDomain(session?.metadata?.domain);
	if (sessionDomain && sessionDomain !== domain) {
		return {
			ok: false,
			matched: false,
			status: 403,
			reason: 'forbidden_group',
			error: 'Checkout session metadata does not match the requested domain.'
		};
	}

	const paymentStatus = cleanLower(session?.payment_status);
	if (paymentStatus !== 'paid') {
		const lastError = `Checkout session is not paid (status: ${paymentStatus || 'unknown'}).`;
		const sessionStatus = cleanLower(session?.status);
		if (sessionStatus === 'open') {
			return {
				ok: true,
				matched: true,
				reason: 'session_not_paid',
				domain,
				order,
				error: lastError
			};
		}
		const nextUnpaidStatus = sessionStatus === 'expired' ? 'cancelled' : 'failed';
		const { data: unpaidOrder, error: unpaidUpdateError } = await serviceSupabase
			.from('group_site_domain_orders')
			.update({
				status: nextUnpaidStatus,
				last_error: nextUnpaidStatus === 'cancelled' ? null : lastError,
				updated_at: new Date().toISOString()
			})
			.eq('id', order.id)
			.eq('status', 'checkout_pending')
			.eq('stripe_checkout_session_id', checkoutSessionId)
			.select('*')
			.maybeSingle();
		if (unpaidUpdateError) throw unpaidUpdateError;
		return {
			ok: true,
			matched: true,
			reason: 'session_not_paid',
			domain,
			order: unpaidOrder || order,
			error: lastError
		};
	}

	const expectedSessionTotalCents = toCents(order.total_cents);
	const sessionAmountTotal = Number(session?.amount_total);
	const sessionCurrency = cleanLower(session?.currency);
	if (
		(sessionCurrency && sessionCurrency !== cleanLower(order.currency || 'usd')) ||
		(expectedSessionTotalCents > 0 &&
			session?.amount_total !== undefined &&
			session?.amount_total !== null &&
			Number.isFinite(sessionAmountTotal) &&
			sessionAmountTotal < expectedSessionTotalCents)
	) {
		return {
			ok: false,
			matched: true,
			status: 400,
			reason: 'intent_amount_mismatch',
			domain,
			order,
			error: 'Checkout session amount or currency does not match the domain order.'
		};
	}

	const expandedPaymentIntent =
		session?.payment_intent && typeof session.payment_intent === 'object'
			? session.payment_intent
			: null;
	const paymentIntentId =
		typeof session.payment_intent === 'string'
			? session.payment_intent
			: cleanText(expandedPaymentIntent?.id);
	let paymentMethodId =
		typeof expandedPaymentIntent?.payment_method === 'string'
			? expandedPaymentIntent.payment_method
			: cleanText(expandedPaymentIntent?.payment_method?.id);
	if (paymentIntentId && !paymentMethodId) {
		const paymentIntent = await stripe.paymentIntents.retrieve(paymentIntentId, {}, stripeOptions);
		paymentMethodId =
			typeof paymentIntent.payment_method === 'string'
				? paymentIntent.payment_method
				: cleanText(paymentIntent.payment_method?.id);
	}
	const stripeCustomerId =
		typeof session.customer === 'string'
			? cleanText(session.customer)
			: cleanText(session.customer?.id);

	return fulfillDomainOrderAfterPayment({
		serviceSupabase,
		order,
		fetchImpl,
		stripeConnectedAccountId,
		stripeCustomerId: stripeCustomerId || null,
		paymentIntentId: paymentIntentId || null,
		paymentMethodId,
		checkoutSessionId,
		deps
	});
}

/**
 * @param {{
 *   serviceSupabase: any,
 *   groupId?: string | null,
 *   paymentIntentId: any,
 *   fetch?: any,
 *   deps?: Record<string, any>
 * }} options
 */
export async function finalizeDomainOrderByPaymentIntentId({
	serviceSupabase,
	groupId = null,
	paymentIntentId,
	fetch: fetchImpl,
	deps = {}
}) {
	const normalizedPaymentIntentId = cleanText(paymentIntentId);
	if (!normalizedPaymentIntentId) {
		return { ok: false, matched: false, reason: 'missing_payment_intent_id' };
	}

	const { data: order, error: orderError } = await serviceSupabase
		.from('group_site_domain_orders')
		.select('*')
		.eq('stripe_payment_intent_id', normalizedPaymentIntentId)
		.maybeSingle();
	if (orderError) throw orderError;
	if (!order) return { ok: true, matched: false, reason: 'order_not_found' };
	if (cleanText(groupId) && cleanText(order.group_id) !== cleanText(groupId)) {
		return {
			ok: false,
			matched: false,
			status: 403,
			reason: 'forbidden_group',
			error: 'This domain order belongs to a different group.'
		};
	}

	const orderStatus = cleanLower(order.status);
	const domain = normalizeDomain(order.requested_domain);
	if (orderStatus === 'registering') {
		return { ok: true, matched: true, reason: 'already_registering', domain, order };
	}
	const isUnrecoverableFailure =
		orderStatus === 'failed' &&
		Boolean(cleanText(order.paid_at)) &&
		!cleanText(order.vercel_order_id);
	if (['registered', 'refunded'].includes(orderStatus) || isUnrecoverableFailure) {
		return {
			ok: true,
			matched: true,
			reason: 'already_terminal',
			domain,
			order,
			...(orderStatus === 'failed' && cleanText(order.last_error)
				? { error: cleanText(order.last_error) }
				: {})
		};
	}

	const getStripeFn = deps.getStripeClient || getStripeClient;
	const stripe = getStripeFn();
	const fallbackConnectedAccountId = await getMainStripeConnectedAccount(serviceSupabase).catch(
		() => ''
	);
	const stripeConnectedAccountId =
		cleanText(order.stripe_connected_account_id) || fallbackConnectedAccountId;
	const stripeOptions = stripeConnectedAccountId
		? { stripeAccount: stripeConnectedAccountId }
		: undefined;
	const paymentIntent = await stripe.paymentIntents.retrieve(
		normalizedPaymentIntentId,
		{},
		stripeOptions
	);
	const metadataContext = cleanLower(paymentIntent?.metadata?.context);
	if (metadataContext && metadataContext !== 'group_site_domain_order') {
		return {
			ok: false,
			matched: false,
			status: 403,
			reason: 'forbidden_group',
			error: 'Payment intent metadata context does not match a domain order.'
		};
	}
	const metadataGroupId = cleanText(paymentIntent?.metadata?.group_id);
	if (metadataGroupId && metadataGroupId !== cleanText(order.group_id)) {
		return {
			ok: false,
			matched: false,
			status: 403,
			reason: 'forbidden_group',
			error: 'Payment intent metadata does not match the domain order group.'
		};
	}
	const metadataDomain = normalizeDomain(paymentIntent?.metadata?.domain);
	if (metadataDomain && metadataDomain !== domain) {
		return {
			ok: false,
			matched: false,
			status: 403,
			reason: 'forbidden_group',
			error: 'Payment intent metadata does not match the requested domain.'
		};
	}

	const intentStatus = cleanLower(paymentIntent?.status);
	if (intentStatus === 'processing' || intentStatus === 'requires_capture') {
		return {
			ok: true,
			matched: true,
			reason: 'intent_processing',
			paymentStatus: intentStatus,
			domain,
			order
		};
	}

	if (intentStatus !== 'succeeded') {
		const stripeFailureMessage = cleanText(paymentIntent?.last_payment_error?.message);
		const lastError =
			stripeFailureMessage ||
			`Payment intent is not succeeded (status: ${intentStatus || 'unknown'}).`;
		if (OPEN_RETRYABLE_PAYMENT_INTENT_STATUSES.has(intentStatus)) {
			if (stripeFailureMessage) {
				const { data: pendingOrder, error: pendingUpdateError } = await serviceSupabase
					.from('group_site_domain_orders')
					.update({
						last_error: stripeFailureMessage,
						updated_at: new Date().toISOString()
					})
					.eq('id', order.id)
					.eq('status', 'checkout_pending')
					.eq('stripe_payment_intent_id', normalizedPaymentIntentId)
					.select('*')
					.maybeSingle();
				if (pendingUpdateError) throw pendingUpdateError;
				return {
					ok: true,
					matched: true,
					reason: 'intent_not_succeeded',
					paymentStatus: intentStatus,
					domain,
					order: pendingOrder || order,
					error: lastError
				};
			}
			return {
				ok: true,
				matched: true,
				reason: 'intent_not_succeeded',
				paymentStatus: intentStatus,
				domain,
				order,
				error: lastError
			};
		}
		if (intentStatus === 'canceled') {
			const { data: cancelledOrder, error: cancelUpdateError } = await serviceSupabase
				.from('group_site_domain_orders')
				.update({
					status: 'cancelled',
					last_error: stripeFailureMessage || null,
					updated_at: new Date().toISOString()
				})
				.eq('id', order.id)
				.eq('status', 'checkout_pending')
				.eq('stripe_payment_intent_id', normalizedPaymentIntentId)
				.select('*')
				.maybeSingle();
			if (cancelUpdateError) throw cancelUpdateError;
			return {
				ok: true,
				matched: true,
				reason: 'intent_canceled',
				paymentStatus: intentStatus,
				domain,
				order: cancelledOrder || order,
				error: lastError
			};
		}
		const { data: failedOrder, error: failedUpdateError } = await serviceSupabase
			.from('group_site_domain_orders')
			.update({
				status: 'failed',
				last_error: lastError,
				updated_at: new Date().toISOString()
			})
			.eq('id', order.id)
			.eq('status', 'checkout_pending')
			.eq('stripe_payment_intent_id', normalizedPaymentIntentId)
			.select('*')
			.maybeSingle();
		if (failedUpdateError) throw failedUpdateError;
		return {
			ok: true,
			matched: true,
			reason: 'intent_not_succeeded',
			paymentStatus: intentStatus,
			domain,
			order: failedOrder || order,
			error: lastError
		};
	}

	const expectedTotalCents = toCents(order.total_cents);
	const intentAmount = Number(paymentIntent?.amount);
	const hasAmountReceived =
		paymentIntent?.amount_received !== undefined && paymentIntent?.amount_received !== null;
	const intentAmountReceived = Number(paymentIntent?.amount_received);
	const intentCurrency = cleanLower(paymentIntent?.currency);
	if (
		(intentCurrency && intentCurrency !== cleanLower(order.currency || 'usd')) ||
		(expectedTotalCents > 0 &&
			Number.isFinite(intentAmount) &&
			intentAmount < expectedTotalCents) ||
		(expectedTotalCents > 0 &&
			hasAmountReceived &&
			Number.isFinite(intentAmountReceived) &&
			intentAmountReceived < expectedTotalCents)
	) {
		return {
			ok: false,
			matched: true,
			status: 400,
			reason: 'intent_amount_mismatch',
			domain,
			order,
			error: 'Payment intent amount or currency does not match the domain order.'
		};
	}

	const paymentMethodId =
		typeof paymentIntent?.payment_method === 'string'
			? paymentIntent.payment_method
			: cleanText(paymentIntent?.payment_method?.id);
	const stripeCustomerId =
		typeof paymentIntent?.customer === 'string'
			? paymentIntent.customer
			: cleanText(paymentIntent?.customer?.id);

	return fulfillDomainOrderAfterPayment({
		serviceSupabase,
		order,
		fetchImpl,
		stripeConnectedAccountId,
		stripeCustomerId,
		paymentIntentId: normalizedPaymentIntentId,
		paymentMethodId,
		checkoutSessionId: null,
		deps
	});
}

/**
 * @param {{
 *   serviceSupabase: any,
 *   group: any,
 *   searchParams: string | URL | URLSearchParams | null | undefined,
 *   fetch?: any,
 *   deps?: Record<string, any>
 * }} options
 */
export async function reconcileDomainPaymentReturn({
	serviceSupabase,
	group,
	searchParams,
	fetch: fetchImpl,
	deps = {}
}) {
	const returnParams = parseDomainReturnParams(searchParams);
	if (!returnParams.hasDomainReturn) return null;

	/** @type {any} */
	let finalizeResult = null;
	let reconciled = false;

	if (serviceSupabase && group?.id) {
		try {
			if (returnParams.paymentIntentId) {
				finalizeResult = await finalizeDomainOrderByPaymentIntentId({
					serviceSupabase,
					groupId: group.id,
					paymentIntentId: returnParams.paymentIntentId,
					fetch: fetchImpl,
					deps
				});
				reconciled = true;
			} else if (returnParams.domainCheckout === 'success' && returnParams.sessionId) {
				finalizeResult = await finalizeDomainOrderByCheckoutSessionId({
					serviceSupabase,
					groupId: group.id,
					sessionId: returnParams.sessionId,
					fetch: fetchImpl,
					deps
				});
				reconciled = true;
			}
		} catch (error) {
			finalizeResult = {
				ok: false,
				matched: false,
				reason: 'reconcile_error',
				error: error?.message || 'Unable to verify domain payment status.'
			};
		}
	}

	return {
		openPurchase: true,
		reconciled,
		returnParams,
		finalizeResult
	};
}

async function sendDomainReceiptEmail({
	to,
	domain,
	totalCents,
	fetch: fetchImpl,
	sendEmailFn = sendEmail
}) {
	const amount = new Intl.NumberFormat('en-US', {
		style: 'currency',
		currency: 'USD'
	}).format(toCents(totalCents) / 100);

	const subject = `Your domain order receipt for ${domain}`;
	const text = [
		`Thank you for your order.`,
		``,
		`Domain: ${domain}`,
		`Total charged: ${amount}`,
		``,
		`We are provisioning the domain and SSL certificate now.`
	].join('\n');

	const html = [
		`<p>Thank you for your order.</p>`,
		`<p><strong>Domain:</strong> ${domain}<br/><strong>Total charged:</strong> ${amount}</p>`,
		`<p>We are provisioning the domain and SSL certificate now.</p>`
	].join('');

	return sendEmailFn(
		{
			to,
			subject,
			text,
			html,
			tags: [{ Name: 'context', Value: 'group-site-domain-receipt' }]
		},
		{ fetch: fetchImpl }
	);
}

/**
 * @param {{
 *   serviceSupabase: any,
 *   groupId: string,
 *   domain: any,
 *   autoRenew: boolean,
 *   deps?: Record<string, any>
 * }} options
 */
export async function setDomainAutoRenewForGroup({
	serviceSupabase,
	groupId,
	domain,
	autoRenew,
	deps = {}
}) {
	const normalizedDomain = normalizeDomain(domain);
	if (!normalizedDomain) throw new Error('Domain is required.');

	const { data: existingDomain, error: existingError } = await serviceSupabase
		.from('group_site_domains')
		.select('id,group_id,domain,source')
		.eq('group_id', groupId)
		.eq('domain', normalizedDomain)
		.maybeSingle();
	if (existingError) throw existingError;
	if (!existingDomain?.id) {
		throw new Error('Domain is not attached to this group.');
	}
	if (cleanLower(existingDomain.source) !== 'registered') {
		throw new Error('Automatic renewal is only available for domains purchased here.');
	}

	const updateAutoRenewFn = deps.updateVercelDomainAutoRenew || updateVercelDomainAutoRenew;
	await updateAutoRenewFn({ domain: normalizedDomain, autoRenew: autoRenew === true });

	const { data, error } = await serviceSupabase
		.from('group_site_domains')
		.update({
			auto_renew: autoRenew === true,
			renewal_enabled: autoRenew === true,
			renewal_status: autoRenew === true ? 'active' : 'paused',
			updated_at: new Date().toISOString()
		})
		.eq('id', existingDomain.id)
		.eq('group_id', groupId)
		.select('*')
		.single();
	if (error) throw error;
	return data;
}

/**
 * @param {{
 *   serviceSupabase?: any,
 *   domainRow: any,
 *   groupSlug: string,
 *   url: any,
 *   deps?: Record<string, any>
 * }} options
 */
export async function createDomainBillingPortalSession({
	serviceSupabase,
	domainRow,
	groupSlug,
	url,
	deps = {}
}) {
	if (cleanLower(domainRow?.source) !== 'registered') {
		throw new Error('Billing portal is only available for domains purchased here.');
	}
	const customerId = cleanText(domainRow?.stripe_customer_id);
	if (!customerId) {
		throw new Error('No Stripe customer found for this domain yet.');
	}
	const fallbackConnectedAccountId = serviceSupabase
		? await getMainStripeConnectedAccount(serviceSupabase).catch(() => '')
		: '';
	const stripeConnectedAccountId =
		cleanText(domainRow?.stripe_connected_account_id) || fallbackConnectedAccountId;
	if (!stripeConnectedAccountId) {
		throw new Error('No Stripe connected account is configured for this domain.');
	}
	const getStripeFn = deps.getStripeClient || getStripeClient;
	const resolveBaseUrlFn = deps.resolvePublicBaseUrl || resolvePublicBaseUrl;
	const stripe = getStripeFn();
	const returnUrl = `${resolveBaseUrlFn(url)}/groups/${groupSlug}/manage/presence?view=address`;
	const session = await stripe.billingPortal.sessions.create(
		{
			customer: customerId,
			return_url: returnUrl
		},
		{ stripeAccount: stripeConnectedAccountId }
	);
	return cleanText(session.url);
}
