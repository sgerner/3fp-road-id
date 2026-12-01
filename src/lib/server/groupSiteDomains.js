import { createHash, randomUUID } from 'node:crypto';
import * as env from '$app/env/private';
import { PUBLIC_URL_BASE } from '$app/env/public';
import { parseDomainReturnParams } from '#lib/groups/domainOrderStatus';
import { sendServerEmail as sendEmail } from '#lib/server/email';
import { autoProvisionEmailSenderForRegisteredDomain } from '#lib/server/groupEmailDomains';
import { getStripeClient } from '#lib/server/stripe';
import {
	addDomainToMicrositeProject,
	buyDomainWithVercel,
	getDomainConfigForProject,
	getMicrositeProjectDomain,
	getDomainPriceQuote,
	getVercelDomain,
	getVercelDomainAvailability,
	getVercelDomainOrder,
	normalizeDomain,
	removeDomainFromMicrositeProject,
	searchBulkDomainAvailability,
	updateVercelDomainAutoRenew,
	verifyMicrositeProjectDomain
} from '#lib/server/vercelDomains';

export const DOMAIN_REGISTRATION_CLAIM_LEASE_MS = 2 * 60 * 1000;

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

function isStripeAlreadyRefundedError(error) {
	const code = cleanLower(error?.code || error?.raw?.code);
	const message = cleanLower(error?.message);
	return code === 'charge_already_refunded' || message.includes('already been refunded');
}

function isStripeIdempotencyInUseError(error) {
	const code = cleanLower(error?.code || error?.raw?.code);
	const type = cleanLower(error?.type || error?.raw?.type);
	const statusCode = Number(error?.statusCode || error?.status || 0);
	const message = cleanLower(error?.message);
	return (
		code === 'idempotency_key_in_use' ||
		(type === 'stripeidempotencyerror' && statusCode === 409) ||
		message.includes('in-progress request using this idempotency key')
	);
}

function isMissingAdmitRpcError(error) {
	const code = cleanText(error?.code).toUpperCase();
	if (code === 'PGRST202' || code === '42883') return true;
	const message = cleanLower(error?.message);
	return (
		message.includes('admit_group_site_domain_checkout') &&
		(message.includes('could not find the function') || message.includes('does not exist'))
	);
}

/**
 * @param {string} message
 * @param {number} status
 */
function createHttpError(message, status) {
	const err = /** @type {Error & { status?: number }} */ (new Error(message));
	err.status = status;
	return err;
}

function isLocalCheckoutHostname(hostname) {
	const normalized = cleanLower(hostname).replace(/^\[|\]$/g, '');
	return (
		normalized === 'localhost' ||
		normalized.endsWith('.localhost') ||
		normalized === '127.0.0.1' ||
		normalized === '::1'
	);
}

/**
 * Resolves the canonical public base URL for Stripe return/redirect URLs.
 * Never trusts a non-local request `url.origin` when `PUBLIC_URL_BASE` is unset.
 *
 * @param {((url: any) => string) | undefined} overrideBaseUrlFn
 * @param {any} url
 */
function resolveCanonicalCheckoutBaseUrl(overrideBaseUrlFn, url) {
	let candidate = '';
	if (typeof overrideBaseUrlFn === 'function') {
		candidate = cleanText(overrideBaseUrlFn(url));
	} else {
		const configured = cleanText(PUBLIC_URL_BASE || process.env.PUBLIC_URL_BASE);
		if (configured) {
			candidate = configured;
		} else if (url?.origin && isLocalCheckoutHostname(url?.hostname)) {
			candidate = cleanText(url.origin);
		}
	}
	if (!candidate) return '';
	try {
		const parsed = new URL(candidate);
		if (
			!['http:', 'https:'].includes(parsed.protocol) ||
			parsed.username ||
			parsed.password ||
			parsed.search ||
			parsed.hash ||
			(parsed.protocol === 'http:' && !isLocalCheckoutHostname(parsed.hostname))
		) {
			return '';
		}
		return parsed.origin;
	} catch {
		return '';
	}
}

/**
 * @param {any} value
 */
function computeStableDigestHex(value) {
	return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24);
}

/**
 * @param {Date | string | number} [now]
 * @param {number} [leaseMs]
 */
export function staleDomainRegistrationCutoff(
	now = new Date(),
	leaseMs = DOMAIN_REGISTRATION_CLAIM_LEASE_MS
) {
	const timestamp = now instanceof Date ? now.getTime() : new Date(now).getTime();
	if (!Number.isFinite(timestamp)) throw new TypeError('A valid recovery time is required.');
	const safeLeaseMs = Number.isFinite(Number(leaseMs))
		? Math.max(1_000, Number(leaseMs))
		: DOMAIN_REGISTRATION_CLAIM_LEASE_MS;
	return new Date(timestamp - safeLeaseMs).toISOString();
}

/**
 * @param {any} order
 * @param {{ now?: Date | string | number, leaseMs?: number }} [options]
 */
export function isStaleDomainRegistrationClaim(
	order,
	{ now = new Date(), leaseMs = DOMAIN_REGISTRATION_CLAIM_LEASE_MS } = {}
) {
	if (cleanLower(order?.status) !== 'registering') return false;
	const stamp =
		cleanText(order?.updated_at) || cleanText(order?.paid_at) || cleanText(order?.created_at);
	if (!stamp) return true;
	const claimMs = Date.parse(stamp);
	if (!Number.isFinite(claimMs)) return true;
	const cutoffMs = Date.parse(staleDomainRegistrationCutoff(now, leaseMs));
	return claimMs <= cutoffMs;
}

/**
 * @param {any} error
 */
function isAmbiguousRegistrarError(error) {
	const status = Number(error?.status || error?.statusCode || error?.data$?.status || 0);
	if (status === 429 || status >= 500) return true;
	const code = cleanLower(error?.code || error?.cause?.code || error?.data$?.code);
	if (
		[
			'etimedout',
			'econnreset',
			'econnrefused',
			'epipe',
			'und_err_socket',
			'und_err_headers_timeout',
			'und_err_body_timeout',
			'abort_err'
		].includes(code)
	) {
		return true;
	}
	const message = cleanLower(error?.message);
	return /timed?\s*out|timeout|socket|hang\s*up|econnreset|etimedout|fetch failed|network|bad gateway|service unavailable|gateway|unexpected eof|aborted/.test(
		message
	);
}

/**
 * @param {any} domainInfo
 */
function isVercelDomainBoughtByAccount(domainInfo) {
	if (!domainInfo || typeof domainInfo !== 'object') return false;
	const boughtAt = domainInfo.boughtAt;
	const expiresAt = domainInfo.expiresAt;
	if (boughtAt !== null && boughtAt !== undefined && Number(boughtAt) > 0) return true;
	if (expiresAt !== null && expiresAt !== undefined && Number(expiresAt) > 0) return true;
	if (cleanText(domainInfo.orderId)) return true;
	return false;
}

/**
 * @param {any} registrarOrder
 * @param {any} domainEntry
 * @param {string} domain
 */
function formatRegistrarOrderFailure(registrarOrder, domainEntry, domain) {
	const entryCode = cleanText(domainEntry?.error?.code);
	const orderCode = cleanText(registrarOrder?.error?.code);
	const code = entryCode || orderCode;
	if (code) {
		return `Registrar order for ${domain} failed (${code}).`;
	}
	return `Registrar order for ${domain} failed at the registrar.`;
}

/**
 * Reconciles registrar-side state with Vercel before retrying a domain purchase or issuing a refund.
 *
 * @param {{
 *   domain: string,
 *   vercelOrderId?: string | null,
 *   orderCreatedAt?: Date | string | number | null,
 *   deps?: Record<string, any>
 * }} options
 * @returns {Promise<
 *   | {
 *       state: 'purchased_by_us',
 *       vercelOrderId: string | null,
 *       registrarOrder: any,
 *       accountDomain: any,
 *       expiresAtIso: string | null,
 *       autoRenew: boolean
 *     }
 *   | {
 *       state: 'registrar_pending',
 *       vercelOrderId: string | null,
 *       registrarOrder: any
 *     }
 *   | {
 *       state: 'not_purchased_available'
 *     }
 *   | {
 *       state: 'not_purchased_unavailable' | 'registrar_order_failed',
 *       vercelOrderId?: string | null,
 *       registrarOrder?: any,
 *       error: string
 *     }
 * >}
 */
export async function reconcileRegistrarDomainState({
	domain,
	vercelOrderId = '',
	orderCreatedAt = '',
	deps = {}
}) {
	const normalizedDomain = normalizeDomain(domain);
	if (!normalizedDomain) {
		throw new Error('Domain is required for registrar reconciliation.');
	}
	const cleanedOrderId = cleanText(vercelOrderId);
	const orderCreatedMs = cleanText(orderCreatedAt)
		? Date.parse(cleanText(orderCreatedAt))
		: Number.NaN;
	const hasVercelToken = Boolean(cleanText(env.VERCEL_API_TOKEN || process.env.VERCEL_API_TOKEN));

	if (cleanedOrderId) {
		const hasOrderLookup = Boolean(deps.getVercelDomainOrder || hasVercelToken);
		if (!hasOrderLookup) {
			return {
				state: 'purchased_by_us',
				vercelOrderId: cleanedOrderId,
				registrarOrder: null,
				accountDomain: null,
				expiresAtIso: null,
				autoRenew: true
			};
		}

		const getOrderFn = deps.getVercelDomainOrder || getVercelDomainOrder;
		const registrarOrder = await getOrderFn(cleanedOrderId);
		if (registrarOrder && typeof registrarOrder === 'object') {
			const orderDomains = Array.isArray(registrarOrder.domains) ? registrarOrder.domains : [];
			const domainEntry =
				orderDomains.find(
					(entry) => normalizeDomain(entry?.domainName || entry?.domain) === normalizedDomain
				) || (orderDomains.length === 1 ? orderDomains[0] : null);
			const domainStatus = cleanLower(domainEntry?.status);
			const topStatus = cleanLower(registrarOrder.status);
			const resolvedOrderId = cleanText(registrarOrder.orderId) || cleanedOrderId;

			if (domainStatus === 'completed' || (!domainStatus && topStatus === 'completed')) {
				/** @type {any} */
				let accountDomain = null;
				if (deps.getVercelDomain || hasVercelToken) {
					const getDomainFn = deps.getVercelDomain || getVercelDomain;
					accountDomain = await Promise.resolve(getDomainFn(normalizedDomain)).catch(() => null);
				}
				const expiresAtIso =
					accountDomain?.expiresAt && Number.isFinite(Number(accountDomain.expiresAt))
						? new Date(Number(accountDomain.expiresAt)).toISOString()
						: null;
				const autoRenew =
					typeof accountDomain?.renew === 'boolean'
						? accountDomain.renew
						: typeof domainEntry?.autoRenew === 'boolean'
							? domainEntry.autoRenew
							: true;
				return {
					state: 'purchased_by_us',
					vercelOrderId: resolvedOrderId,
					registrarOrder,
					accountDomain,
					expiresAtIso,
					autoRenew
				};
			}

			if (domainStatus === 'pending' || topStatus === 'purchasing' || topStatus === 'draft') {
				return {
					state: 'registrar_pending',
					vercelOrderId: resolvedOrderId,
					registrarOrder
				};
			}

			if (
				['failed', 'refunded', 'refund-failed'].includes(domainStatus) ||
				topStatus === 'failed'
			) {
				if (deps.getVercelDomain || hasVercelToken) {
					const getDomainFn = deps.getVercelDomain || getVercelDomain;
					const fallbackDomain = await getDomainFn(normalizedDomain);
					if (isVercelDomainBoughtByAccount(fallbackDomain)) {
						return {
							state: 'purchased_by_us',
							vercelOrderId: cleanText(fallbackDomain?.orderId) || resolvedOrderId,
							registrarOrder,
							accountDomain: fallbackDomain,
							expiresAtIso:
								fallbackDomain?.expiresAt && Number.isFinite(Number(fallbackDomain.expiresAt))
									? new Date(Number(fallbackDomain.expiresAt)).toISOString()
									: null,
							autoRenew: typeof fallbackDomain?.renew === 'boolean' ? fallbackDomain.renew : true
						};
					}
				}
				return {
					state: 'registrar_order_failed',
					vercelOrderId: resolvedOrderId,
					registrarOrder,
					error: formatRegistrarOrderFailure(registrarOrder, domainEntry, normalizedDomain)
				};
			}
		}
	}

	const getDomainFn = deps.getVercelDomain || getVercelDomain;
	const accountDomain = await getDomainFn(normalizedDomain);
	if (isVercelDomainBoughtByAccount(accountDomain)) {
		const boughtAtMs = Number(accountDomain?.boughtAt);
		if (
			!cleanedOrderId &&
			Number.isFinite(orderCreatedMs) &&
			Number.isFinite(boughtAtMs) &&
			boughtAtMs > 0 &&
			boughtAtMs < orderCreatedMs - 24 * 60 * 60 * 1000
		) {
			return {
				state: 'not_purchased_unavailable',
				error: `Domain ${normalizedDomain} was already registered on the registrar account before this order was created.`
			};
		}
		return {
			state: 'purchased_by_us',
			vercelOrderId: cleanText(accountDomain?.orderId) || cleanedOrderId || null,
			registrarOrder: null,
			accountDomain,
			expiresAtIso:
				accountDomain?.expiresAt && Number.isFinite(Number(accountDomain.expiresAt))
					? new Date(Number(accountDomain.expiresAt)).toISOString()
					: null,
			autoRenew: typeof accountDomain?.renew === 'boolean' ? accountDomain.renew : true
		};
	}
	if (accountDomain) {
		return {
			state: 'not_purchased_unavailable',
			error: `Domain ${normalizedDomain} already exists on Vercel as an external domain and was not purchased through the registrar.`
		};
	}

	const getAvailabilityFn = deps.getVercelDomainAvailability || getVercelDomainAvailability;
	const availability = await getAvailabilityFn(normalizedDomain);
	if (availability?.available === true) {
		return {
			state: 'not_purchased_available'
		};
	}

	return {
		state: 'not_purchased_unavailable',
		error: `Domain ${normalizedDomain} was not acquired on the registrar account and is no longer available for purchase.`
	};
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

/**
 * @param {any} query
 * @param {{
 *   priorPaymentIntentId?: string | null,
 *   priorCheckoutSessionId?: string | null
 * }} pointers
 */
function applyPriorPointerFilters(query, { priorPaymentIntentId, priorCheckoutSessionId }) {
	let next = query.in('status', ['quoted', 'checkout_pending', 'cancelled']).is('paid_at', null);
	next = priorPaymentIntentId
		? next.eq('stripe_payment_intent_id', priorPaymentIntentId)
		: next.is('stripe_payment_intent_id', null);
	next = priorCheckoutSessionId
		? next.eq('stripe_checkout_session_id', priorCheckoutSessionId)
		: next.is('stripe_checkout_session_id', null);
	return next;
}

/**
 * Fallback admission path used when `public.admit_group_site_domain_checkout` is not yet
 * deployed (e.g., during Farin rollouts before `supabase db push` or in lightweight mocks).
 *
 * @param {{
 *   serviceSupabase: any,
 *   groupId: string,
 *   domain: string,
 *   checkoutMode: 'payment_intent' | 'checkout_session',
 *   paramsDigest: string,
 *   customerDigest: string,
 *   fees: ReturnType<typeof computeDomainFees>,
 *   quote: any,
 *   contactInformation: ReturnType<typeof normalizeContactInformation>,
 *   stripeConnectedAccountId: string,
 *   userId?: string | null
 * }} options
 */
async function admitDomainCheckoutOrderFallback({
	serviceSupabase,
	groupId,
	domain,
	checkoutMode,
	paramsDigest,
	customerDigest,
	fees,
	quote,
	contactInformation,
	stripeConnectedAccountId,
	userId
}) {
	const modeShort = checkoutMode === 'checkout_session' ? 'cs' : 'pi';
	const effectiveCusDigest = cleanText(customerDigest) || paramsDigest;
	const slotKey = `${checkoutMode}:${paramsDigest.slice(0, 32)}`;
	const cusSlotKey = `customer:${effectiveCusDigest.slice(0, 32)}`;

	for (let attempt = 0; attempt < 5; attempt += 1) {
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
					cleanText(attachedDomain.group_id) === cleanText(groupId)
						? 'This domain is already connected to this group.'
						: 'This domain is already connected to another group.'
			};
		}

		const { data: domainOrders, error: domainOrdersError } = await serviceSupabase
			.from('group_site_domain_orders')
			.select('*')
			.eq('requested_domain', domain)
			.order('created_at', { ascending: false })
			.limit(25);
		if (domainOrdersError) {
			return {
				ok: false,
				status: 500,
				error: domainOrdersError.message || 'Unable to inspect pending domain orders.'
			};
		}

		const allDomainOrders = Array.isArray(domainOrders) ? domainOrders : [];
		for (const row of allDomainOrders) {
			const otherStatus = cleanLower(row?.status);
			const isOtherAmbiguousPaidFailure =
				otherStatus === 'failed' &&
				Boolean(cleanText(row?.paid_at)) &&
				(Boolean(cleanText(row?.vercel_order_id)) ||
					row?.price_snapshot?.registrar_reconcile_required === true);
			if (
				cleanText(row?.group_id) !== cleanText(groupId) &&
				(['paid', 'registering', 'registered'].includes(otherStatus) || isOtherAmbiguousPaidFailure)
			) {
				return {
					ok: false,
					status: 409,
					error: 'This domain is already being registered by another group.'
				};
			}
		}

		const groupOrders = allDomainOrders.filter(
			(row) => cleanText(row?.group_id) === cleanText(groupId)
		);
		for (const row of groupOrders) {
			const rowStatus = cleanLower(row?.status);
			if (rowStatus === 'registered') {
				return {
					ok: false,
					status: 409,
					error: 'This domain was already purchased for this group.'
				};
			}
			if (rowStatus === 'registering' || rowStatus === 'paid') {
				return {
					ok: false,
					status: 409,
					error:
						'Payment for this domain is already processing. Refresh to check registration status.'
				};
			}
			if (rowStatus === 'failed' && cleanText(row?.paid_at)) {
				return {
					ok: false,
					status: 409,
					error:
						'A paid order for this domain requires reconciliation or refund before starting a new checkout.'
				};
			}
		}

		const reusableCandidates = groupOrders.filter(
			(row) =>
				['checkout_pending', 'quoted', 'cancelled'].includes(cleanLower(row?.status)) &&
				!cleanText(row?.paid_at)
		);
		const existing =
			reusableCandidates.find((row) =>
				['checkout_pending', 'quoted'].includes(cleanLower(row?.status))
			) ||
			reusableCandidates[0] ||
			null;

		const prevUpdatedMs = existing ? Date.parse(cleanText(existing.updated_at)) : Number.NaN;
		const nowIso = new Date(
			Number.isFinite(prevUpdatedMs) ? Math.max(Date.now(), prevUpdatedMs + 1) : Date.now()
		).toISOString();
		if (!existing) {
			const provisionalKeySeed = randomUUID();
			const initialStripeKey = `domain-order-${provisionalKeySeed}-e1-${modeShort}-${paramsDigest.slice(0, 24)}`;
			const initialCusKey = `domain-order-${provisionalKeySeed}-e1-cus-${effectiveCusDigest.slice(0, 24)}`;
			const initialAdmission = {
				epoch: 1,
				pointer_signature: 'none:none',
				prior_payment_intent_id: null,
				prior_checkout_session_id: null,
				in_flight: true,
				concurrent_in_flight: false,
				idempotency_keys: {
					[slotKey]: initialStripeKey,
					[cusSlotKey]: initialCusKey
				},
				admitted_at: nowIso
			};
			const insertPayload = {
				group_id: groupId,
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
					fees,
					checkout_admission: initialAdmission
				},
				stripe_connected_account_id: stripeConnectedAccountId,
				stripe_checkout_session_id: null,
				stripe_payment_intent_id: null,
				stripe_customer_id: null,
				receipt_email: contactInformation.email || null,
				last_error: null,
				created_by_user_id: userId || null,
				updated_at: nowIso
			};
			const { data: insertedOrder, error: insertError } = await serviceSupabase
				.from('group_site_domain_orders')
				.insert(insertPayload)
				.select('*')
				.single();
			if (insertError) {
				if (cleanText(insertError?.code) === '23505') continue;
				return {
					ok: false,
					status: 500,
					error: insertError.message || 'Unable to create domain order.'
				};
			}
			return {
				ok: true,
				reusedOrder: false,
				concurrentInFlight: false,
				priorStatus: null,
				priorPaymentIntentId: null,
				priorCheckoutSessionId: null,
				priorCustomerId: null,
				priorConnectedAccountId: null,
				epoch: 1,
				stripeIdempotencyKey: initialStripeKey,
				customerIdempotencyKey: initialCusKey,
				checkoutAdmission: initialAdmission,
				order: insertedOrder
			};
		}

		const priorPaymentIntentId = cleanText(existing.stripe_payment_intent_id) || null;
		const priorCheckoutSessionId = cleanText(existing.stripe_checkout_session_id) || null;
		const priorCustomerId = cleanText(existing.stripe_customer_id) || null;
		const priorConnectedAccountId = cleanText(existing.stripe_connected_account_id) || null;
		const priorStatus = cleanLower(existing.status) || null;
		const pointerSig = `${priorPaymentIntentId || 'none'}:${priorCheckoutSessionId || 'none'}`;
		const prevAdmission =
			existing.price_snapshot?.checkout_admission &&
			typeof existing.price_snapshot.checkout_admission === 'object'
				? existing.price_snapshot.checkout_admission
				: {};
		const prevEpoch = Math.max(0, Number(prevAdmission.epoch) || 0);
		const prevSig = cleanText(prevAdmission.pointer_signature);
		const prevAdmittedMs = Date.parse(cleanText(prevAdmission.admitted_at));
		const prevInFlightFresh =
			prevAdmission.in_flight === true &&
			(!Number.isFinite(prevAdmittedMs) || Date.parse(nowIso) - prevAdmittedMs < 5 * 60 * 1000);
		const keepEpoch =
			prevEpoch >= 1 &&
			prevSig === pointerSig &&
			['checkout_pending', 'quoted'].includes(priorStatus || '') &&
			prevInFlightFresh;
		const epoch = keepEpoch ? prevEpoch : prevEpoch + 1;
		const existingKeys =
			keepEpoch &&
			prevAdmission.idempotency_keys &&
			typeof prevAdmission.idempotency_keys === 'object'
				? { ...prevAdmission.idempotency_keys }
				: {};
		const concurrentInFlight = Boolean(
			keepEpoch &&
			(prevAdmission.concurrent_in_flight === true ||
				!Object.prototype.hasOwnProperty.call(existingKeys, slotKey))
		);
		const orderIdText = cleanText(existing.id);
		const stripeIdempotencyKey =
			cleanText(existingKeys[slotKey]) ||
			`domain-order-${orderIdText}-e${epoch}-${modeShort}-${paramsDigest.slice(0, 24)}`;
		existingKeys[slotKey] = stripeIdempotencyKey;
		const customerIdempotencyKey =
			cleanText(existingKeys[cusSlotKey]) ||
			`domain-order-${orderIdText}-e${epoch}-cus-${effectiveCusDigest.slice(0, 24)}`;
		existingKeys[cusSlotKey] = customerIdempotencyKey;

		const checkoutAdmission = {
			epoch,
			pointer_signature: pointerSig,
			prior_payment_intent_id: priorPaymentIntentId,
			prior_checkout_session_id: priorCheckoutSessionId,
			in_flight: true,
			concurrent_in_flight: concurrentInFlight,
			idempotency_keys: existingKeys,
			admitted_at: nowIso
		};
		const baseSnapshot =
			existing.price_snapshot && typeof existing.price_snapshot === 'object'
				? existing.price_snapshot
				: {};
		const hasPriorStripePointer = Boolean(priorPaymentIntentId || priorCheckoutSessionId);
		const nextSnapshot = hasPriorStripePointer
			? {
					...baseSnapshot,
					checkout_admission: checkoutAdmission
				}
			: {
					...baseSnapshot,
					quote,
					fees,
					checkout_admission: checkoutAdmission
				};

		let admitUpdate = serviceSupabase
			.from('group_site_domain_orders')
			.update({
				status: 'checkout_pending',
				price_snapshot: nextSnapshot,
				updated_at: nowIso
			})
			.eq('id', existing.id)
			.eq('status', existing.status)
			.is('paid_at', null);
		admitUpdate = cleanText(existing.updated_at)
			? admitUpdate.eq('updated_at', cleanText(existing.updated_at))
			: admitUpdate.is('updated_at', null);
		admitUpdate = priorPaymentIntentId
			? admitUpdate.eq('stripe_payment_intent_id', priorPaymentIntentId)
			: admitUpdate.is('stripe_payment_intent_id', null);
		admitUpdate = priorCheckoutSessionId
			? admitUpdate.eq('stripe_checkout_session_id', priorCheckoutSessionId)
			: admitUpdate.is('stripe_checkout_session_id', null);

		const { data: updatedExisting, error: admitUpdateError } = await admitUpdate
			.select('*')
			.maybeSingle();
		if (admitUpdateError) {
			if (cleanText(admitUpdateError?.code) === '23505') continue;
			return {
				ok: false,
				status: 500,
				error: admitUpdateError.message || 'Unable to admit domain order checkout.'
			};
		}
		if (!updatedExisting) {
			continue;
		}
		return {
			ok: true,
			reusedOrder: true,
			concurrentInFlight,
			priorStatus,
			priorPaymentIntentId,
			priorCheckoutSessionId,
			priorCustomerId,
			priorConnectedAccountId,
			epoch,
			stripeIdempotencyKey,
			customerIdempotencyKey,
			checkoutAdmission,
			order: updatedExisting
		};
	}

	return {
		ok: false,
		status: 409,
		error: 'Checkout for this domain is already being updated. Refresh and try again.'
	};
}

/**
 * Shared durable checkout admission across Elements PaymentIntent and Hosted Checkout Session
 * paths. Persists the single open `checkout_pending` row and epoch-scoped Stripe idempotency keys
 * BEFORE any Stripe write is executed.
 *
 * @param {{
 *   serviceSupabase: any,
 *   groupId: string,
 *   domain: string,
 *   checkoutMode: 'payment_intent' | 'checkout_session',
 *   paramsDigest: string,
 *   customerDigest: string,
 *   fees: ReturnType<typeof computeDomainFees>,
 *   quote: any,
 *   contactInformation: ReturnType<typeof normalizeContactInformation>,
 *   stripeConnectedAccountId: string,
 *   userId?: string | null
 * }} options
 */
async function admitDomainCheckoutOrder(options) {
	const {
		serviceSupabase,
		groupId,
		domain,
		checkoutMode,
		paramsDigest,
		customerDigest,
		fees,
		quote,
		contactInformation,
		stripeConnectedAccountId,
		userId
	} = options;

	if (typeof serviceSupabase?.rpc === 'function') {
		const rpcPayload = {
			group_id: groupId,
			domain,
			checkout_mode: checkoutMode,
			params_digest: paramsDigest,
			customer_digest: customerDigest,
			years: 1,
			currency: 'USD',
			base_price_cents: fees.purchase.baseCents,
			markup_cents: fees.purchase.markupCents,
			stripe_fee_cents: fees.purchase.stripeFeeCents,
			total_cents: fees.purchase.totalCents,
			contact_information: contactInformation,
			price_snapshot: { quote, fees },
			stripe_connected_account_id: stripeConnectedAccountId,
			receipt_email: contactInformation.email || null,
			created_by_user_id: userId || null
		};
		const { data: rpcData, error: rpcError } = await serviceSupabase.rpc(
			'admit_group_site_domain_checkout',
			{ p_payload: rpcPayload }
		);
		if (rpcError) {
			if (!isMissingAdmitRpcError(rpcError)) {
				return {
					ok: false,
					status: 500,
					error: rpcError.message || 'Unable to admit domain order checkout.'
				};
			}
		} else if (rpcData && typeof rpcData === 'object') {
			if (rpcData.ok !== true) {
				return {
					ok: false,
					status: Number(rpcData.status) || 409,
					error: cleanText(rpcData.error) || 'Unable to start domain checkout.'
				};
			}
			return {
				ok: true,
				reusedOrder: rpcData.reused_order === true,
				concurrentInFlight:
					rpcData.concurrent_in_flight === true ||
					rpcData.checkout_admission?.concurrent_in_flight === true,
				priorStatus: cleanLower(rpcData.prior_status) || null,
				priorPaymentIntentId: cleanText(rpcData.prior_payment_intent_id) || null,
				priorCheckoutSessionId: cleanText(rpcData.prior_checkout_session_id) || null,
				priorCustomerId: cleanText(rpcData.prior_customer_id) || null,
				priorConnectedAccountId: cleanText(rpcData.prior_connected_account_id) || null,
				epoch: Number(rpcData.epoch) || 1,
				stripeIdempotencyKey: cleanText(rpcData.stripe_idempotency_key),
				customerIdempotencyKey: cleanText(rpcData.customer_idempotency_key),
				checkoutAdmission:
					rpcData.checkout_admission && typeof rpcData.checkout_admission === 'object'
						? rpcData.checkout_admission
						: {},
				order: rpcData.order
			};
		}
	}

	return admitDomainCheckoutOrderFallback(options);
}

/**
 * Inspects and cancels/expires any prior open Checkout Session on an admitted order before
 * creating a replacement Checkout Session or switching to a PaymentIntent.
 *
 * @param {{
 *   stripe: any,
 *   priorCheckoutSessionId?: string | null,
 *   priorStripeOptions: Record<string, any>,
 *   allowInPlaceSessionReuse?: boolean,
 *   expectedTotalCents?: number,
 *   expectedEmail?: string
 * }} options
 * @returns {Promise<{ ok: true, reusableSession: any } | { ok: false, status: number, error: string }>}
 */
async function inspectOrExpirePriorCheckoutSession({
	stripe,
	priorCheckoutSessionId,
	priorStripeOptions,
	allowInPlaceSessionReuse = false,
	expectedTotalCents = 0,
	expectedEmail = ''
}) {
	if (!priorCheckoutSessionId || typeof stripe?.checkout?.sessions?.retrieve !== 'function') {
		return { ok: true, reusableSession: null };
	}

	/** @type {any} */
	let existingSession = null;
	try {
		existingSession = await stripe.checkout.sessions.retrieve(
			priorCheckoutSessionId,
			{ expand: ['payment_intent'] },
			priorStripeOptions
		);
	} catch (retrieveError) {
		if (!isStripeResourceMissingError(retrieveError)) throw retrieveError;
		existingSession = null;
	}
	if (!existingSession) return { ok: true, reusableSession: null };

	const sessionPaymentStatus = cleanLower(existingSession.payment_status);
	const expandedPiStatus =
		existingSession.payment_intent && typeof existingSession.payment_intent === 'object'
			? cleanLower(existingSession.payment_intent.status)
			: '';
	if (
		sessionPaymentStatus === 'paid' ||
		NON_MODIFIABLE_IN_FLIGHT_INTENT_STATUSES.has(expandedPiStatus)
	) {
		return {
			ok: false,
			status: 409,
			error: 'Payment for this domain is already processing. Refresh to check registration status.'
		};
	}

	const sessionStatus = cleanLower(existingSession.status);
	if (
		allowInPlaceSessionReuse &&
		sessionStatus === 'open' &&
		cleanText(existingSession.url) &&
		Number(existingSession.amount_total) === expectedTotalCents &&
		cleanLower(existingSession.currency || 'usd') === 'usd' &&
		cleanLower(existingSession.customer_email) === cleanLower(expectedEmail)
	) {
		return { ok: true, reusableSession: existingSession };
	}

	if (sessionStatus === 'open' && typeof stripe.checkout?.sessions?.expire === 'function') {
		try {
			await stripe.checkout.sessions.expire(existingSession.id, {}, priorStripeOptions);
		} catch (expireError) {
			const refreshedSession = await stripe.checkout.sessions
				.retrieve(existingSession.id, { expand: ['payment_intent'] }, priorStripeOptions)
				.catch(() => null);
			const refreshedPaymentStatus = cleanLower(refreshedSession?.payment_status);
			const refreshedPiStatus =
				refreshedSession?.payment_intent && typeof refreshedSession.payment_intent === 'object'
					? cleanLower(refreshedSession.payment_intent.status)
					: '';
			if (
				refreshedPaymentStatus === 'paid' ||
				NON_MODIFIABLE_IN_FLIGHT_INTENT_STATUSES.has(refreshedPiStatus)
			) {
				return {
					ok: false,
					status: 409,
					error:
						'Payment for this domain is already processing. Refresh to check registration status.'
				};
			}
			if (
				cleanLower(refreshedSession?.status) !== 'expired' &&
				!isStripeResourceMissingError(expireError)
			) {
				throw expireError;
			}
		}
	}

	return { ok: true, reusableSession: null };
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
export async function createDomainCheckoutForGroup({
	serviceSupabase,
	group,
	userId,
	payload,
	url,
	deps = {}
}) {
	const domain = normalizeDomain(payload?.domain);
	if (!domain) throw createHttpError('Domain is required.', 400);
	const contactInformation = normalizeContactInformation(payload?.contactInformation || {});
	validateContactInformation(contactInformation);

	const getQuoteFn = deps.getDomainPriceQuote || getDomainPriceQuote;
	const getStripeFn = deps.getStripeClient || getStripeClient;
	const baseUrl = resolveCanonicalCheckoutBaseUrl(deps.resolvePublicBaseUrl, url);
	if (!baseUrl) {
		throw createHttpError('PUBLIC_URL_BASE is not configured.', 500);
	}

	const quote = await getQuoteFn(domain, 1);
	const fees = computeDomainFees({
		basePurchasePriceCents: quote.purchasePriceCents,
		baseRenewalPriceCents: quote.renewalPriceCents
	});
	const stripeConnectedAccountId = await getMainStripeConnectedAccount(serviceSupabase);
	const stripe = getStripeFn();
	const stripeOptions = { stripeAccount: stripeConnectedAccountId };
	const successUrl = `${baseUrl}/groups/${group.slug}/manage/presence?view=address&domain_checkout=success&session_id={CHECKOUT_SESSION_ID}`;
	const cancelUrl = `${baseUrl}/groups/${group.slug}/manage/presence?view=address&domain_checkout=cancel`;

	const sessionParamsDigest = computeStableDigestHex({
		mode: 'checkout_session',
		stripeConnectedAccountId,
		domain,
		groupId: cleanText(group.id),
		groupSlug: cleanText(group.slug),
		baseCents: fees.purchase.baseCents,
		serviceFeeCents: fees.purchase.markupCents + fees.purchase.stripeFeeCents,
		totalCents: fees.purchase.totalCents,
		currency: 'usd',
		contactInformation,
		successUrl,
		cancelUrl
	});

	const admission = await admitDomainCheckoutOrder({
		serviceSupabase,
		groupId: group.id,
		domain,
		checkoutMode: 'checkout_session',
		paramsDigest: sessionParamsDigest,
		customerDigest: sessionParamsDigest,
		fees,
		quote,
		contactInformation,
		stripeConnectedAccountId,
		userId
	});
	if (!admission.ok) {
		throw createHttpError(
			admission.error || 'Unable to start domain checkout.',
			admission.status || 409
		);
	}

	const sameConnectedAccount =
		!admission.priorConnectedAccountId ||
		admission.priorConnectedAccountId === stripeConnectedAccountId;
	const priorStripeOptions = admission.priorConnectedAccountId
		? { stripeAccount: admission.priorConnectedAccountId }
		: stripeOptions;

	if (admission.priorPaymentIntentId && typeof stripe?.paymentIntents?.retrieve === 'function') {
		/** @type {any} */
		let priorIntent = null;
		try {
			priorIntent = await stripe.paymentIntents.retrieve(
				admission.priorPaymentIntentId,
				{},
				priorStripeOptions
			);
		} catch (retrieveError) {
			if (!isStripeResourceMissingError(retrieveError)) throw retrieveError;
			priorIntent = null;
		}
		const priorIntentStatus = cleanLower(priorIntent?.status);
		if (NON_MODIFIABLE_IN_FLIGHT_INTENT_STATUSES.has(priorIntentStatus)) {
			throw createHttpError(
				'Payment for this domain is already processing. Refresh to check registration status.',
				409
			);
		}
		if (
			priorIntent &&
			OPEN_RETRYABLE_PAYMENT_INTENT_STATUSES.has(priorIntentStatus) &&
			typeof stripe.paymentIntents.cancel === 'function'
		) {
			try {
				await stripe.paymentIntents.cancel(priorIntent.id, {}, priorStripeOptions);
			} catch (cancelError) {
				const refreshedIntent = await stripe.paymentIntents
					.retrieve(priorIntent.id, {}, priorStripeOptions)
					.catch(() => null);
				const refreshedStatus = cleanLower(refreshedIntent?.status);
				if (NON_MODIFIABLE_IN_FLIGHT_INTENT_STATUSES.has(refreshedStatus)) {
					throw createHttpError(
						'Payment for this domain is already processing. Refresh to check registration status.',
						409
					);
				}
				if (refreshedStatus !== 'canceled' && !isStripeResourceMissingError(cancelError)) {
					throw cancelError;
				}
			}
		}
	}

	const hasCrossModeSessionRace = Object.keys(
		admission.checkoutAdmission?.idempotency_keys || {}
	).some((key) => key.startsWith('payment_intent:'));
	const priorSessionCheck = await inspectOrExpirePriorCheckoutSession({
		stripe,
		priorCheckoutSessionId: admission.priorCheckoutSessionId,
		priorStripeOptions,
		allowInPlaceSessionReuse:
			sameConnectedAccount && !hasCrossModeSessionRace && !admission.concurrentInFlight,
		expectedTotalCents: fees.purchase.totalCents,
		expectedEmail: contactInformation.email || ''
	});
	if (!priorSessionCheck.ok) {
		throw createHttpError(
			priorSessionCheck.error || 'Payment for this domain is already processing.',
			priorSessionCheck.status || 409
		);
	}

	/** @type {any} */
	let session = priorSessionCheck.reusableSession;
	const reusedExistingSession = Boolean(session);
	if (!session) {
		const sessionCreateParams = {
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
		};
		try {
			session = await stripe.checkout.sessions.create(/** @type {any} */ (sessionCreateParams), {
				...stripeOptions,
				idempotencyKey: admission.stripeIdempotencyKey
			});
			if (cleanLower(session?.status) === 'expired') {
				session = await stripe.checkout.sessions.create(/** @type {any} */ (sessionCreateParams), {
					...stripeOptions,
					idempotencyKey: `${admission.stripeIdempotencyKey}-r1`
				});
			}
		} catch (createSessionError) {
			if (isStripeIdempotencyInUseError(createSessionError)) {
				throw createHttpError(
					'Checkout for this domain is already being prepared. Please wait a moment and try again.',
					409
				);
			}
			throw createSessionError;
		}
	}

	if (!cleanText(session?.id) || !cleanText(session?.url)) {
		throw createHttpError('Stripe did not return a checkout session.', 502);
	}

	const expireLoserSession = async () => {
		if (
			!reusedExistingSession &&
			cleanText(session?.id) &&
			typeof stripe?.checkout?.sessions?.expire === 'function'
		) {
			await stripe.checkout.sessions.expire(session.id, {}, stripeOptions).catch(() => null);
		}
	};

	const baseSnapshot =
		admission.order?.price_snapshot && typeof admission.order.price_snapshot === 'object'
			? admission.order.price_snapshot
			: {};
	const admittedSessionUpdatedMs = Date.parse(cleanText(admission.order?.updated_at));
	const settledSessionUpdatedAtIso = new Date(
		Number.isFinite(admittedSessionUpdatedMs)
			? Math.max(Date.now(), admittedSessionUpdatedMs + 1)
			: Date.now()
	).toISOString();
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
			...baseSnapshot,
			quote,
			fees,
			checkout_admission: {
				...admission.checkoutAdmission,
				in_flight: false,
				concurrent_in_flight: false,
				settled_at: settledSessionUpdatedAtIso
			}
		},
		stripe_connected_account_id: stripeConnectedAccountId,
		stripe_checkout_session_id: session.id,
		stripe_payment_intent_id: null,
		stripe_customer_id: sameConnectedAccount ? admission.priorCustomerId || null : null,
		receipt_email: contactInformation.email || null,
		last_error: null,
		created_by_user_id: userId || admission.order?.created_by_user_id || null,
		updated_at: settledSessionUpdatedAtIso
	};

	let updateQuery = applyPriorPointerFilters(
		serviceSupabase
			.from('group_site_domain_orders')
			.update(rowPayload)
			.eq('id', admission.order.id),
		{
			priorPaymentIntentId: admission.priorPaymentIntentId,
			priorCheckoutSessionId: admission.priorCheckoutSessionId
		}
	);
	if (reusedExistingSession && cleanText(admission.order?.updated_at)) {
		updateQuery = updateQuery.eq('updated_at', cleanText(admission.order.updated_at));
	}
	const { data: updatedOrder, error: updateError } = await updateQuery.select('*').maybeSingle();
	if (updateError) {
		const { data: latestAfterError } = await serviceSupabase
			.from('group_site_domain_orders')
			.select('stripe_checkout_session_id')
			.eq('id', admission.order.id)
			.maybeSingle();
		if (cleanText(latestAfterError?.stripe_checkout_session_id) !== cleanText(session.id)) {
			await expireLoserSession();
		}
		throw createHttpError(updateError.message || 'Unable to update domain order.', 500);
	}

	if (!updatedOrder) {
		const { data: latestOrder } = await serviceSupabase
			.from('group_site_domain_orders')
			.select('*')
			.eq('id', admission.order.id)
			.maybeSingle();
		if (
			!reusedExistingSession &&
			cleanText(latestOrder?.stripe_checkout_session_id) === cleanText(session.id) &&
			['quoted', 'checkout_pending'].includes(cleanLower(latestOrder?.status)) &&
			!cleanText(latestOrder?.paid_at)
		) {
			return {
				order: latestOrder,
				checkoutUrl: cleanText(session.url)
			};
		}
		await expireLoserSession();
		throw createHttpError(
			'Payment for this domain is already processing or was updated by another request. Refresh to check status.',
			409
		);
	}

	return {
		order: updatedOrder,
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

	const getQuoteFn = deps.getDomainPriceQuote || getDomainPriceQuote;
	const getStripeFn = deps.getStripeClient || getStripeClient;
	const baseUrl = resolveCanonicalCheckoutBaseUrl(deps.resolvePublicBaseUrl, url);
	if (!baseUrl) {
		return { ok: false, status: 500, error: 'PUBLIC_URL_BASE is not configured.' };
	}

	const quote = await getQuoteFn(domain, 1);
	const fees = computeDomainFees({
		basePurchasePriceCents: quote.purchasePriceCents,
		baseRenewalPriceCents: quote.renewalPriceCents
	});
	const stripeConnectedAccountId = await getMainStripeConnectedAccount(serviceSupabase);
	const stripe = getStripeFn();
	const returnPath = resolveDomainPaymentReturnPath(group.slug, payload?.returnPath);
	const returnUrl = `${baseUrl}${returnPath}`;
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

	const customerDigest = computeStableDigestHex({
		stripeConnectedAccountId,
		customerParams
	});
	const intentParamsDigest = computeStableDigestHex({
		mode: 'payment_intent',
		stripeConnectedAccountId,
		domain,
		groupId: cleanText(group.id),
		totalCents: fees.purchase.totalCents,
		currency: 'usd',
		receiptEmail: contactInformation.email || '',
		companyName: contactInformation.companyName || '',
		customerDigest
	});

	const admission = await admitDomainCheckoutOrder({
		serviceSupabase,
		groupId: group.id,
		domain,
		checkoutMode: 'payment_intent',
		paramsDigest: intentParamsDigest,
		customerDigest,
		fees,
		quote,
		contactInformation,
		stripeConnectedAccountId,
		userId
	});
	if (!admission.ok) {
		return {
			ok: false,
			status: admission.status || 409,
			error: admission.error || 'Unable to start domain checkout.'
		};
	}

	const sameConnectedAccount =
		!admission.priorConnectedAccountId ||
		admission.priorConnectedAccountId === stripeConnectedAccountId;
	const priorStripeOptions = admission.priorConnectedAccountId
		? { stripeAccount: admission.priorConnectedAccountId }
		: stripeOptions;

	const priorSessionCheck = await inspectOrExpirePriorCheckoutSession({
		stripe,
		priorCheckoutSessionId: admission.priorCheckoutSessionId,
		priorStripeOptions,
		allowInPlaceSessionReuse: false
	});
	if (!priorSessionCheck.ok) {
		return {
			ok: false,
			status: priorSessionCheck.status || 409,
			error: priorSessionCheck.error
		};
	}

	/** @type {any} */
	let existingIntent = null;
	let existingIntentStatus = '';
	if (admission.priorPaymentIntentId) {
		try {
			existingIntent = await stripe.paymentIntents.retrieve(
				admission.priorPaymentIntentId,
				{},
				priorStripeOptions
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
	if (sameConnectedAccount && admission.priorCustomerId && !admission.concurrentInFlight) {
		try {
			const updatedCustomer = await stripe.customers.update(
				admission.priorCustomerId,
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
		try {
			customer = await stripe.customers.create(customerParams, {
				...stripeOptions,
				idempotencyKey: admission.customerIdempotencyKey
			});
		} catch (customerCreateError) {
			if (isStripeIdempotencyInUseError(customerCreateError)) {
				return {
					ok: false,
					status: 409,
					error:
						'Checkout for this domain is already being prepared. Please wait a moment and try again.'
				};
			}
			throw customerCreateError;
		}
	}

	const existingIntentCustomerId =
		typeof existingIntent?.customer === 'string'
			? cleanText(existingIntent.customer)
			: cleanText(existingIntent?.customer?.id);
	const hasCrossModeIntentRace = Object.keys(
		admission.checkoutAdmission?.idempotency_keys || {}
	).some((key) => key.startsWith('checkout_session:'));
	const canUpdateExistingIntentInPlace = Boolean(
		sameConnectedAccount &&
		!hasCrossModeIntentRace &&
		!admission.concurrentInFlight &&
		existingIntent &&
		UPDATABLE_PAYMENT_INTENT_STATUSES.has(existingIntentStatus) &&
		(!existingIntentCustomerId || existingIntentCustomerId === cleanText(customer.id))
	);

	/** @type {any} */
	let paymentIntent = null;
	let reusedExistingIntent = false;
	if (canUpdateExistingIntentInPlace) {
		try {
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
		} catch (updateIntentError) {
			const refreshedIntent = await stripe.paymentIntents
				.retrieve(existingIntent.id, {}, priorStripeOptions)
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
			if (
				refreshedStatus === 'canceled' ||
				refreshedStatus === 'requires_action' ||
				refreshedStatus === 'requires_confirmation'
			) {
				return {
					ok: false,
					status: 409,
					error:
						'Payment for this domain is already processing or was updated by another request. Refresh to check status.'
				};
			}
			throw updateIntentError;
		}
	} else {
		if (existingIntent && OPEN_RETRYABLE_PAYMENT_INTENT_STATUSES.has(existingIntentStatus)) {
			if (typeof stripe.paymentIntents.cancel === 'function') {
				try {
					await stripe.paymentIntents.cancel(existingIntent.id, {}, priorStripeOptions);
				} catch (cancelError) {
					const refreshedIntent = await stripe.paymentIntents
						.retrieve(existingIntent.id, {}, priorStripeOptions)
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

		const intentCreateParams = {
			amount: fees.purchase.totalCents,
			currency: 'usd',
			customer: customer.id,
			receipt_email: contactInformation.email || undefined,
			automatic_payment_methods: {
				enabled: true
			},
			setup_future_usage: 'off_session',
			metadata
		};
		try {
			paymentIntent = await stripe.paymentIntents.create(intentCreateParams, {
				...stripeOptions,
				idempotencyKey: admission.stripeIdempotencyKey
			});
			if (cleanLower(paymentIntent?.status) === 'canceled') {
				paymentIntent = await stripe.paymentIntents.create(intentCreateParams, {
					...stripeOptions,
					idempotencyKey: `${admission.stripeIdempotencyKey}-r1`
				});
			}
		} catch (intentCreateError) {
			if (isStripeIdempotencyInUseError(intentCreateError)) {
				return {
					ok: false,
					status: 409,
					error:
						'Checkout for this domain is already being prepared. Please wait a moment and try again.'
				};
			}
			throw intentCreateError;
		}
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

	const baseSnapshot =
		admission.order?.price_snapshot && typeof admission.order.price_snapshot === 'object'
			? admission.order.price_snapshot
			: {};
	const admittedIntentUpdatedMs = Date.parse(cleanText(admission.order?.updated_at));
	const settledIntentUpdatedAtIso = new Date(
		Number.isFinite(admittedIntentUpdatedMs)
			? Math.max(Date.now(), admittedIntentUpdatedMs + 1)
			: Date.now()
	).toISOString();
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
			...baseSnapshot,
			quote,
			fees,
			checkout_admission: {
				...admission.checkoutAdmission,
				in_flight: false,
				concurrent_in_flight: false,
				settled_at: settledIntentUpdatedAtIso
			}
		},
		stripe_connected_account_id: stripeConnectedAccountId,
		stripe_payment_intent_id: paymentIntent.id,
		stripe_checkout_session_id: null,
		stripe_customer_id: customer.id,
		receipt_email: contactInformation.email || null,
		last_error: null,
		created_by_user_id: userId || admission.order?.created_by_user_id || null,
		updated_at: settledIntentUpdatedAtIso
	};

	let updateQuery = applyPriorPointerFilters(
		serviceSupabase
			.from('group_site_domain_orders')
			.update(rowPayload)
			.eq('id', admission.order.id),
		{
			priorPaymentIntentId: admission.priorPaymentIntentId,
			priorCheckoutSessionId: admission.priorCheckoutSessionId
		}
	);
	if (reusedExistingIntent && cleanText(admission.order?.updated_at)) {
		updateQuery = updateQuery.eq('updated_at', cleanText(admission.order.updated_at));
	}
	const { data: updatedOrder, error: updateError } = await updateQuery.select('*').maybeSingle();
	if (updateError) {
		const { data: latestAfterError } = await serviceSupabase
			.from('group_site_domain_orders')
			.select('stripe_payment_intent_id')
			.eq('id', admission.order.id)
			.maybeSingle();
		if (cleanText(latestAfterError?.stripe_payment_intent_id) !== cleanText(paymentIntent.id)) {
			await cancelOrphanedNewIntent();
		}
		return {
			ok: false,
			status: 500,
			error: updateError.message || 'Unable to update domain order.'
		};
	}

	if (!updatedOrder) {
		const { data: latestOrder } = await serviceSupabase
			.from('group_site_domain_orders')
			.select('*')
			.eq('id', admission.order.id)
			.maybeSingle();
		if (
			!reusedExistingIntent &&
			cleanText(latestOrder?.stripe_payment_intent_id) === cleanText(paymentIntent.id) &&
			['quoted', 'checkout_pending'].includes(cleanLower(latestOrder?.status)) &&
			!cleanText(latestOrder?.paid_at)
		) {
			return {
				ok: true,
				reused: true,
				clientSecret: paymentIntent.client_secret,
				paymentIntentId: paymentIntent.id,
				connectedAccountId: stripeConnectedAccountId,
				returnUrl,
				order: latestOrder
			};
		}
		await cancelOrphanedNewIntent();
		return {
			ok: false,
			status: 409,
			error:
				'Payment for this domain is already processing or was updated by another request. Refresh to check status.'
		};
	}

	const wasReusedCheckout = Boolean(
		admission.reusedOrder &&
		(admission.priorPaymentIntentId ||
			admission.priorCheckoutSessionId ||
			admission.priorStatus === 'cancelled')
	);

	return {
		ok: true,
		reused: wasReusedCheckout,
		clientSecret: paymentIntent.client_secret,
		paymentIntentId: paymentIntent.id,
		connectedAccountId: stripeConnectedAccountId,
		returnUrl,
		order: updatedOrder
	};
}

/**
 * Checks whether another group or another order already owns a domain or registrar order ID.
 *
 * @param {{
 *   serviceSupabase: any,
 *   domain: string,
 *   groupId: string,
 *   orderId: string,
 *   vercelOrderId?: string | null
 * }} options
 */
async function findConflictingDomainOwner({
	serviceSupabase,
	domain,
	groupId,
	orderId,
	vercelOrderId = null
}) {
	const { data: existingDomain, error: existingDomainError } = await serviceSupabase
		.from('group_site_domains')
		.select('id,group_id')
		.eq('domain', domain)
		.maybeSingle();
	if (existingDomainError) throw existingDomainError;
	if (existingDomain?.id && cleanText(existingDomain.group_id) !== cleanText(groupId)) {
		return 'Domain is already connected to another group.';
	}

	const { data: domainOrders, error: domainOrdersError } = await serviceSupabase
		.from('group_site_domain_orders')
		.select('id,group_id,status,vercel_order_id')
		.eq('requested_domain', domain)
		.order('created_at', { ascending: false })
		.limit(20);
	if (domainOrdersError) throw domainOrdersError;
	const cleanedVercelOrderId = cleanText(vercelOrderId);
	for (const candidate of Array.isArray(domainOrders) ? domainOrders : []) {
		if (cleanText(candidate?.id) === cleanText(orderId)) continue;
		if (cleanedVercelOrderId && cleanText(candidate?.vercel_order_id) === cleanedVercelOrderId) {
			return 'Registrar order already belongs to another domain order.';
		}
		if (
			cleanText(candidate?.group_id) !== cleanText(groupId) &&
			['registered', 'registering'].includes(cleanLower(candidate?.status))
		) {
			return 'Domain is already registered by another group.';
		}
	}
	return '';
}

/**
 * @param {{
 *   serviceSupabase: any,
 *   claimedOrder: any,
 *   domain: string,
 *   years: number,
 *   vercelOrderId?: string | null,
 *   expiresAtIso?: string | null,
 *   autoRenew?: boolean,
 *   stripeConnectedAccountId?: string | null,
 *   stripeCustomerId?: string | null,
 *   paymentIntentId?: string | null,
 *   paymentMethodId?: string | null,
 *   checkoutSessionId?: string | null,
 *   fetchImpl?: any,
 *   deps?: Record<string, any>
 * }} options
 */
async function completePurchasedDomainOrderAttachment({
	serviceSupabase,
	claimedOrder,
	domain,
	years,
	vercelOrderId = null,
	expiresAtIso = null,
	autoRenew = true,
	stripeConnectedAccountId = null,
	stripeCustomerId = null,
	paymentIntentId = null,
	paymentMethodId = null,
	checkoutSessionId = null,
	fetchImpl,
	deps = {}
}) {
	const addDomainFn = deps.addDomainToMicrositeProject || addDomainToMicrositeProject;
	const getDomainConfigFn = deps.getDomainConfigForProject || getDomainConfigForProject;
	const autoProvisionSenderFn =
		deps.autoProvisionEmailSenderForRegisteredDomain || autoProvisionEmailSenderForRegisteredDomain;
	const sendEmailFn = deps.sendEmail || sendEmail;
	const nowDate = deps.now
		? deps.now instanceof Date
			? deps.now
			: new Date(deps.now)
		: new Date();

	const { data: existingDomain, error: existingDomainError } = await serviceSupabase
		.from('group_site_domains')
		.select('id,group_id')
		.eq('domain', domain)
		.maybeSingle();
	if (existingDomainError) throw existingDomainError;
	if (
		existingDomain?.id &&
		cleanText(existingDomain.group_id) !== cleanText(claimedOrder.group_id)
	) {
		throw new Error('Domain is already connected to another group.');
	}

	const projectDomain = await addDomainFn(domain);
	const config = await getDomainConfigFn(domain).catch(() => null);
	const status = resolveDomainStatus({
		source: 'registered',
		verified: projectDomain.verified === true,
		config
	});

	const fulfilledAtIso = nowDate.toISOString();
	const renewsAtIso = cleanText(expiresAtIso) || addUtcYearsIso(years, nowDate);
	const renewalFees = claimedOrder.price_snapshot?.fees?.renewal || null;
	const resolvedAutoRenew = autoRenew !== false;
	const resolvedVercelOrderId =
		cleanText(vercelOrderId) || cleanText(claimedOrder.vercel_order_id) || null;

	const { data: domainRow, error: domainUpsertError } = await serviceSupabase
		.from('group_site_domains')
		.upsert(
			{
				group_id: claimedOrder.group_id,
				domain,
				source: 'registered',
				status,
				vercel_project_domain: domain,
				vercel_order_id: resolvedVercelOrderId,
				vercel_verified: status === 'active',
				verification: projectDomain.verification || [],
				dns_config: config || {},
				auto_renew: resolvedAutoRenew,
				renewal_enabled: resolvedAutoRenew,
				renewal_status: resolvedAutoRenew ? 'active' : 'paused',
				base_renewal_price_cents: renewalFees?.baseCents ?? claimedOrder.base_price_cents ?? null,
				renewal_markup_cents: renewalFees?.markupCents ?? claimedOrder.markup_cents ?? null,
				renewal_stripe_fee_cents:
					renewalFees?.stripeFeeCents ?? claimedOrder.stripe_fee_cents ?? null,
				next_renewal_charge_cents: renewalFees?.totalCents ?? claimedOrder.total_cents ?? null,
				renews_at: renewsAtIso,
				stripe_connected_account_id:
					stripeConnectedAccountId || cleanText(claimedOrder.stripe_connected_account_id) || null,
				stripe_customer_id: stripeCustomerId || cleanText(claimedOrder.stripe_customer_id) || null,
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

	const baseSnapshot =
		claimedOrder.price_snapshot && typeof claimedOrder.price_snapshot === 'object'
			? claimedOrder.price_snapshot
			: {};
	const { data: registeredOrder, error: orderUpdateError } = await serviceSupabase
		.from('group_site_domain_orders')
		.update({
			status: 'registered',
			domain_id: domainRow?.id || null,
			vercel_order_id: resolvedVercelOrderId,
			price_snapshot: {
				...baseSnapshot,
				registrar_reconcile_required: false
			},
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
			checkoutSessionId:
				checkoutSessionId || cleanText(claimedOrder.stripe_checkout_session_id) || null,
			paymentIntentId: paymentIntentId || cleanText(claimedOrder.stripe_payment_intent_id) || null,
			domain,
			vercelOrderId: resolvedVercelOrderId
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
		registeredOrder,
		domainRow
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
	const nowDate = deps.now
		? deps.now instanceof Date
			? deps.now
			: new Date(deps.now)
		: new Date();
	const nowIso = nowDate.toISOString();
	const leaseMs = Number.isFinite(Number(deps.claimLeaseMs))
		? Math.max(1_000, Number(deps.claimLeaseMs))
		: DOMAIN_REGISTRATION_CLAIM_LEASE_MS;
	const staleBeforeIso = staleDomainRegistrationCutoff(nowDate, leaseMs);
	const priorStatus = cleanLower(order.status);
	const priorUpdatedAt = cleanText(order.updated_at);
	const wasStaleRegistering =
		priorStatus === 'registering' &&
		isStaleDomainRegistrationClaim(order, { now: nowDate, leaseMs });
	const domain = normalizeDomain(order.requested_domain);

	if (priorStatus === 'registering' && !wasStaleRegistering) {
		return {
			ok: true,
			matched: true,
			reason: 'already_registering',
			domain,
			order
		};
	}

	const hasExistingVercelOrder = Boolean(cleanText(order.vercel_order_id));
	const hadPriorReconcileFlag = order?.price_snapshot?.registrar_reconcile_required === true;
	const canClaimFailedOrder =
		!cleanText(order.paid_at) ||
		hasExistingVercelOrder ||
		hadPriorReconcileFlag ||
		deps.allowFailedOrderRetry === true;

	const claimUpdatePayload = {
		status: 'registering',
		stripe_connected_account_id:
			stripeConnectedAccountId || order.stripe_connected_account_id || null,
		stripe_payment_intent_id: paymentIntentId || order.stripe_payment_intent_id || null,
		stripe_customer_id: stripeCustomerId || order.stripe_customer_id || null,
		stripe_payment_method_id: paymentMethodId || order.stripe_payment_method_id || null,
		last_error: null,
		paid_at: cleanText(order.paid_at) || nowIso,
		updated_at: nowIso
	};

	let claimQuery = serviceSupabase
		.from('group_site_domain_orders')
		.update(claimUpdatePayload)
		.eq('id', order.id);

	if (wasStaleRegistering) {
		claimQuery = claimQuery.eq('status', 'registering');
		claimQuery = priorUpdatedAt
			? claimQuery.lte('updated_at', staleBeforeIso)
			: claimQuery.is('updated_at', null);
	} else {
		const claimableStatuses = canClaimFailedOrder
			? ['quoted', 'checkout_pending', 'paid', 'cancelled', 'failed']
			: ['quoted', 'checkout_pending', 'paid'];
		claimQuery = claimQuery.in('status', claimableStatuses);
		if (
			checkoutSessionId &&
			cleanText(order.stripe_checkout_session_id) === cleanText(checkoutSessionId)
		) {
			claimQuery = claimQuery.eq('stripe_checkout_session_id', cleanText(checkoutSessionId));
		} else if (
			paymentIntentId &&
			!checkoutSessionId &&
			cleanText(order.stripe_payment_intent_id) === cleanText(paymentIntentId)
		) {
			claimQuery = claimQuery.eq('stripe_payment_intent_id', cleanText(paymentIntentId));
		}
	}

	const { data: claimedOrder, error: claimError } = await claimQuery.select('*').maybeSingle();
	if (claimError) throw claimError;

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

	const contactInformation = claimedOrder.contact_information || {};
	const buyDomainFn = deps.buyDomainWithVercel || buyDomainWithVercel;
	let vercelOrderId = cleanText(claimedOrder.vercel_order_id);
	const requiresRegistrarReconciliation =
		wasStaleRegistering ||
		Boolean(cleanText(order.paid_at)) ||
		Boolean(vercelOrderId) ||
		hadPriorReconcileFlag ||
		deps.requireRegistrarReconciliation === true ||
		deps.allowFailedOrderRetry === true;

	let domainAlreadyPurchased = false;
	/** @type {string | null} */
	let reconciledExpiresAtIso = null;
	let reconciledAutoRenew = true;
	let registrarPurchaseStarted = false;
	let registrarPurchaseSucceeded = false;

	try {
		const initialOwnerConflict = await findConflictingDomainOwner({
			serviceSupabase,
			domain,
			groupId: claimedOrder.group_id,
			orderId: claimedOrder.id,
			vercelOrderId
		});
		if (initialOwnerConflict) {
			const conflictError = /** @type {any} */ (new Error(initialOwnerConflict));
			conflictError.registrarConfirmedUnpurchased = true;
			throw conflictError;
		}

		if (requiresRegistrarReconciliation) {
			/** @type {Awaited<ReturnType<typeof reconcileRegistrarDomainState>>} */
			let reconciled;
			try {
				reconciled = await reconcileRegistrarDomainState({
					domain,
					vercelOrderId,
					orderCreatedAt: claimedOrder.created_at,
					deps
				});
			} catch (reconcileError) {
				const reconcileFailureMessage =
					reconcileError?.message || 'Unable to reconcile domain state with registrar.';
				const snapshot =
					claimedOrder.price_snapshot && typeof claimedOrder.price_snapshot === 'object'
						? claimedOrder.price_snapshot
						: {};
				await serviceSupabase
					.from('group_site_domain_orders')
					.update({
						status: 'registering',
						last_error: reconcileFailureMessage,
						price_snapshot: {
							...snapshot,
							registrar_reconcile_required: true
						},
						updated_at: priorUpdatedAt || staleBeforeIso
					})
					.eq('id', claimedOrder.id);
				if (reconcileError && typeof reconcileError === 'object') {
					/** @type {any} */ (reconcileError).registrarReconcileTransientError = true;
				}
				throw reconcileError;
			}

			if (reconciled.state === 'registrar_pending') {
				const pendingVercelOrderId = cleanText(reconciled.vercelOrderId) || vercelOrderId || null;
				const { data: pendingOrder, error: pendingOrderError } = await serviceSupabase
					.from('group_site_domain_orders')
					.update({
						status: 'registering',
						vercel_order_id: pendingVercelOrderId,
						last_error: null,
						updated_at: nowIso
					})
					.eq('id', claimedOrder.id)
					.select('*')
					.maybeSingle();
				if (pendingOrderError) throw pendingOrderError;
				return {
					ok: true,
					matched: true,
					reason: 'already_registering',
					domain,
					order: pendingOrder || claimedOrder
				};
			}

			if (reconciled.state === 'purchased_by_us') {
				const candidateOrderId = cleanText(reconciled.vercelOrderId) || vercelOrderId;
				const reconciledConflict = await findConflictingDomainOwner({
					serviceSupabase,
					domain,
					groupId: claimedOrder.group_id,
					orderId: claimedOrder.id,
					vercelOrderId: candidateOrderId
				});
				if (reconciledConflict) {
					const conflictError = /** @type {any} */ (new Error(reconciledConflict));
					conflictError.registrarConfirmedUnpurchased = true;
					throw conflictError;
				}
				domainAlreadyPurchased = true;
				reconciledExpiresAtIso = reconciled.expiresAtIso || null;
				reconciledAutoRenew = reconciled.autoRenew !== false;
				const nextOrderId = candidateOrderId;
				if (nextOrderId && nextOrderId !== vercelOrderId) {
					vercelOrderId = nextOrderId;
					const { error: syncOrderIdError } = await serviceSupabase
						.from('group_site_domain_orders')
						.update({
							vercel_order_id: vercelOrderId,
							updated_at: nowIso
						})
						.eq('id', claimedOrder.id);
					if (syncOrderIdError) throw syncOrderIdError;
				}
				await serviceSupabase.from('group_site_domain_events').insert({
					group_id: claimedOrder.group_id,
					order_id: claimedOrder.id,
					provider: 'vercel',
					event_type: 'domain_order_reconciled_from_registrar',
					payload: {
						domain,
						vercelOrderId: vercelOrderId || null
					}
				});
			} else if (
				reconciled.state === 'not_purchased_unavailable' ||
				reconciled.state === 'registrar_order_failed'
			) {
				const unrecoverableError = /** @type {any} */ (new Error(reconciled.error));
				unrecoverableError.registrarConfirmedUnpurchased = true;
				throw unrecoverableError;
			}
		}

		const years = Math.max(1, Number(claimedOrder.years || 1) || 1);
		if (!domainAlreadyPurchased && !vercelOrderId) {
			registrarPurchaseStarted = true;
			const registration = await buyDomainFn({
				domain,
				years,
				autoRenew: true,
				expectedPriceCents: claimedOrder.base_price_cents,
				contactInformation
			});
			registrarPurchaseSucceeded = true;
			vercelOrderId = cleanText(registration?.orderId);
			const snapshot =
				claimedOrder.price_snapshot && typeof claimedOrder.price_snapshot === 'object'
					? claimedOrder.price_snapshot
					: {};
			try {
				const { error: recordOrderIdError } = await serviceSupabase
					.from('group_site_domain_orders')
					.update({
						...(vercelOrderId ? { vercel_order_id: vercelOrderId } : {}),
						price_snapshot: {
							...snapshot,
							registrar_reconcile_required: !vercelOrderId
						},
						updated_at: new Date().toISOString()
					})
					.eq('id', claimedOrder.id);
				if (recordOrderIdError) throw recordOrderIdError;
			} catch (recordErr) {
				const saveError = /** @type {any} */ (
					new Error(
						recordErr?.message ||
							'Domain was purchased at registrar, but saving registrar order ID failed.'
					)
				);
				saveError.code = 'REGISTRAR_ORDER_ID_SAVE_FAILED';
				saveError.afterRegistrarPurchase = true;
				throw saveError;
			}
		}

		const { registeredOrder, domainRow } = await completePurchasedDomainOrderAttachment({
			serviceSupabase,
			claimedOrder,
			domain,
			years,
			vercelOrderId: vercelOrderId || null,
			expiresAtIso: reconciledExpiresAtIso,
			autoRenew: reconciledAutoRenew,
			stripeConnectedAccountId,
			stripeCustomerId,
			paymentIntentId,
			paymentMethodId,
			checkoutSessionId,
			fetchImpl,
			deps
		});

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
		if (error?.registrarReconcileTransientError === true) {
			throw error;
		}
		if (error?.afterRegistrarPurchase === true) {
			await Promise.resolve(
				serviceSupabase.from('group_site_domain_events').insert({
					group_id: claimedOrder.group_id,
					order_id: claimedOrder.id,
					provider: 'system',
					event_type: 'domain_order_save_id_interrupted',
					processing_status: 'failed',
					error_message: failureMessage,
					payload: {
						checkoutSessionId: checkoutSessionId || null,
						paymentIntentId: paymentIntentId || null,
						domain
					}
				})
			).catch(() => null);
			throw error;
		}

		const persistedVercelOrderId =
			(registrarPurchaseSucceeded ? vercelOrderId : '') ||
			(domainAlreadyPurchased ? vercelOrderId : '') ||
			cleanText(claimedOrder.vercel_order_id) ||
			null;
		const ambiguousWithoutOrderId =
			!persistedVercelOrderId &&
			!error?.registrarConfirmedUnpurchased &&
			(domainAlreadyPurchased ||
				(registrarPurchaseStarted &&
					!registrarPurchaseSucceeded &&
					isAmbiguousRegistrarError(error)) ||
				(registrarPurchaseSucceeded && !vercelOrderId));
		const baseSnapshot =
			claimedOrder.price_snapshot && typeof claimedOrder.price_snapshot === 'object'
				? claimedOrder.price_snapshot
				: {};
		const { data: failedOrder, error: failedOrderError } = await serviceSupabase
			.from('group_site_domain_orders')
			.update({
				status: 'failed',
				vercel_order_id: persistedVercelOrderId,
				price_snapshot: {
					...baseSnapshot,
					registrar_reconcile_required: ambiguousWithoutOrderId,
					...(error?.registrarConfirmedUnpurchased ? { registrar_confirmed_unpurchased: true } : {})
				},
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
				vercelOrderId: persistedVercelOrderId,
				registrarReconcileRequired: ambiguousWithoutOrderId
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
				vercel_order_id: persistedVercelOrderId,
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
	const nowDate = deps.now
		? deps.now instanceof Date
			? deps.now
			: new Date(deps.now)
		: new Date();
	const leaseMs = Number.isFinite(Number(deps.claimLeaseMs))
		? Math.max(1_000, Number(deps.claimLeaseMs))
		: DOMAIN_REGISTRATION_CLAIM_LEASE_MS;
	const orderStatus = cleanLower(order.status);
	const domain = normalizeDomain(order.requested_domain);
	if (
		orderStatus === 'registering' &&
		!isStaleDomainRegistrationClaim(order, { now: nowDate, leaseMs })
	) {
		return { ok: true, matched: true, reason: 'already_registering', domain, order };
	}
	const isUnrecoverableSessionFailure =
		orderStatus === 'failed' &&
		Boolean(cleanText(order.paid_at)) &&
		!cleanText(order.vercel_order_id) &&
		order?.price_snapshot?.registrar_reconcile_required !== true;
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
	let resolvedSessionIntent = expandedPaymentIntent;
	let paymentMethodId =
		typeof expandedPaymentIntent?.payment_method === 'string'
			? expandedPaymentIntent.payment_method
			: cleanText(expandedPaymentIntent?.payment_method?.id);
	if (paymentIntentId && !paymentMethodId) {
		resolvedSessionIntent = await stripe.paymentIntents.retrieve(
			paymentIntentId,
			{},
			stripeOptions
		);
		paymentMethodId =
			typeof resolvedSessionIntent?.payment_method === 'string'
				? resolvedSessionIntent.payment_method
				: cleanText(resolvedSessionIntent?.payment_method?.id);
	}
	if (
		order?.price_snapshot?.refund_pending === true ||
		toCents(resolvedSessionIntent?.amount_refunded) > 0
	) {
		return {
			ok: true,
			matched: true,
			reason: 'already_terminal',
			domain,
			order,
			...(cleanText(order.last_error) ? { error: cleanText(order.last_error) } : {})
		};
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

	const nowDate = deps.now
		? deps.now instanceof Date
			? deps.now
			: new Date(deps.now)
		: new Date();
	const leaseMs = Number.isFinite(Number(deps.claimLeaseMs))
		? Math.max(1_000, Number(deps.claimLeaseMs))
		: DOMAIN_REGISTRATION_CLAIM_LEASE_MS;
	const orderStatus = cleanLower(order.status);
	const domain = normalizeDomain(order.requested_domain);
	if (
		orderStatus === 'registering' &&
		!isStaleDomainRegistrationClaim(order, { now: nowDate, leaseMs })
	) {
		return { ok: true, matched: true, reason: 'already_registering', domain, order };
	}
	const isUnrecoverableFailure =
		orderStatus === 'failed' &&
		Boolean(cleanText(order.paid_at)) &&
		!cleanText(order.vercel_order_id) &&
		order?.price_snapshot?.registrar_reconcile_required !== true;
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

	if (
		order?.price_snapshot?.refund_pending === true ||
		toCents(paymentIntent?.amount_refunded) > 0
	) {
		return {
			ok: true,
			matched: true,
			reason: 'already_terminal',
			domain,
			order,
			...(cleanText(order.last_error) ? { error: cleanText(order.last_error) } : {})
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

function escapeHtml(value) {
	return cleanText(value)
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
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
	const safeDomain = cleanText(domain).replace(/[\r\n]+/g, ' ');

	const subject = `Your domain order receipt for ${safeDomain}`;
	const text = [
		`Thank you for your order.`,
		``,
		`Domain: ${safeDomain}`,
		`Total charged: ${amount}`,
		``,
		`We are provisioning the domain and SSL certificate now.`
	].join('\n');

	const html = [
		`<p>Thank you for your order.</p>`,
		`<p><strong>Domain:</strong> ${escapeHtml(safeDomain)}<br/><strong>Total charged:</strong> ${escapeHtml(amount)}</p>`,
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

async function sendDomainRefundEmail({
	to,
	domain,
	totalCents,
	reason,
	fetch: fetchImpl,
	sendEmailFn = sendEmail
}) {
	const amount = new Intl.NumberFormat('en-US', {
		style: 'currency',
		currency: 'USD'
	}).format(toCents(totalCents) / 100);
	const safeDomain = cleanText(domain).replace(/[\r\n]+/g, ' ');
	const note = cleanText(reason).slice(0, 500);

	const subject = `Refund processed for domain order ${safeDomain}`;
	const text = [
		`We issued a full refund for your domain order.`,
		``,
		`Domain: ${safeDomain}`,
		`Amount refunded: ${amount}`,
		...(note ? [``, `Details: ${note}`] : [])
	].join('\n');

	const html = [
		`<p>We issued a full refund for your domain order.</p>`,
		`<p><strong>Domain:</strong> ${escapeHtml(safeDomain)}<br/><strong>Amount refunded:</strong> ${escapeHtml(amount)}</p>`,
		...(note ? [`<p><strong>Details:</strong> ${escapeHtml(note)}</p>`] : [])
	].join('');

	return sendEmailFn(
		{
			to,
			subject,
			text,
			html,
			tags: [{ Name: 'context', Value: 'group-site-domain-refund' }]
		},
		{ fetch: fetchImpl }
	);
}

/**
 * Verifies Stripe payment status and references for a domain order prior to recovery or refund.
 *
 * @param {{
 *   serviceSupabase: any,
 *   order: any,
 *   domain: string,
 *   stripe: any
 * }} options
 */
async function resolveVerifiedStripePaymentForOrder({ serviceSupabase, order, domain, stripe }) {
	const fallbackConnectedAccountId = await getMainStripeConnectedAccount(serviceSupabase).catch(
		() => ''
	);
	const stripeConnectedAccountId =
		cleanText(order.stripe_connected_account_id) || fallbackConnectedAccountId;
	const stripeOptions = stripeConnectedAccountId
		? { stripeAccount: stripeConnectedAccountId }
		: undefined;

	let resolvedPaymentIntentId = cleanText(order.stripe_payment_intent_id);
	const checkoutSessionId = cleanText(order.stripe_checkout_session_id);
	/** @type {any} */
	let paymentIntent = null;
	/** @type {any} */
	let checkoutSession = null;

	if (resolvedPaymentIntentId) {
		paymentIntent = await stripe.paymentIntents.retrieve(
			resolvedPaymentIntentId,
			{},
			stripeOptions
		);
	} else if (checkoutSessionId) {
		checkoutSession = await stripe.checkout.sessions.retrieve(
			checkoutSessionId,
			{ expand: ['payment_intent'] },
			stripeOptions
		);
		const expandedIntent =
			checkoutSession?.payment_intent && typeof checkoutSession.payment_intent === 'object'
				? checkoutSession.payment_intent
				: null;
		resolvedPaymentIntentId =
			typeof checkoutSession?.payment_intent === 'string'
				? cleanText(checkoutSession.payment_intent)
				: cleanText(expandedIntent?.id);
		if (expandedIntent) {
			paymentIntent = expandedIntent;
		} else if (resolvedPaymentIntentId) {
			paymentIntent = await stripe.paymentIntents.retrieve(
				resolvedPaymentIntentId,
				{},
				stripeOptions
			);
		}
	}

	const metadataSource = paymentIntent?.metadata || checkoutSession?.metadata || null;
	const metadataContext = cleanLower(metadataSource?.context);
	if (metadataContext && metadataContext !== 'group_site_domain_order') {
		return {
			ok: false,
			status: 403,
			reason: 'forbidden_group',
			error: 'Stripe payment metadata context does not match a domain order.'
		};
	}
	const metadataGroupId = cleanText(metadataSource?.group_id);
	if (metadataGroupId && metadataGroupId !== cleanText(order.group_id)) {
		return {
			ok: false,
			status: 403,
			reason: 'forbidden_group',
			error: 'Stripe payment metadata does not match the domain order group.'
		};
	}
	const metadataDomain = normalizeDomain(metadataSource?.domain);
	if (metadataDomain && metadataDomain !== domain) {
		return {
			ok: false,
			status: 403,
			reason: 'forbidden_group',
			error: 'Stripe payment metadata does not match the requested domain.'
		};
	}

	const intentStatus = cleanLower(paymentIntent?.status);
	const sessionPaymentStatus = cleanLower(checkoutSession?.payment_status);
	const isPaid = intentStatus === 'succeeded' || sessionPaymentStatus === 'paid';
	if (!isPaid) {
		return {
			ok: false,
			status: 409,
			reason: 'order_not_paid',
			error: 'Only paid domain orders can be recovered or refunded.'
		};
	}

	const expectedTotalCents = toCents(order.total_cents);
	const intentCurrency = cleanLower(paymentIntent?.currency || checkoutSession?.currency);
	const intentAmount = Number(paymentIntent?.amount);
	const hasAmountReceived =
		paymentIntent?.amount_received !== undefined && paymentIntent?.amount_received !== null;
	const intentAmountReceived = Number(paymentIntent?.amount_received);
	const sessionAmountTotal = Number(checkoutSession?.amount_total);
	if (
		(intentCurrency && intentCurrency !== cleanLower(order.currency || 'usd')) ||
		(expectedTotalCents > 0 &&
			paymentIntent?.amount !== undefined &&
			paymentIntent?.amount !== null &&
			Number.isFinite(intentAmount) &&
			intentAmount < expectedTotalCents) ||
		(expectedTotalCents > 0 &&
			hasAmountReceived &&
			Number.isFinite(intentAmountReceived) &&
			intentAmountReceived < expectedTotalCents) ||
		(expectedTotalCents > 0 &&
			checkoutSession?.amount_total !== undefined &&
			checkoutSession?.amount_total !== null &&
			Number.isFinite(sessionAmountTotal) &&
			sessionAmountTotal < expectedTotalCents)
	) {
		return {
			ok: false,
			status: 400,
			reason: 'intent_amount_mismatch',
			error: 'Stripe payment amount or currency does not match the domain order.'
		};
	}

	const paymentMethodId =
		typeof paymentIntent?.payment_method === 'string'
			? cleanText(paymentIntent.payment_method)
			: cleanText(paymentIntent?.payment_method?.id);
	const stripeCustomerId =
		typeof paymentIntent?.customer === 'string'
			? cleanText(paymentIntent.customer)
			: cleanText(paymentIntent?.customer?.id) ||
				(typeof checkoutSession?.customer === 'string'
					? cleanText(checkoutSession.customer)
					: cleanText(checkoutSession?.customer?.id));

	return {
		ok: true,
		stripeConnectedAccountId,
		stripeOptions,
		paymentIntent,
		checkoutSession,
		paymentIntentId: resolvedPaymentIntentId,
		checkoutSessionId: checkoutSessionId || null,
		paymentMethodId: paymentMethodId || cleanText(order.stripe_payment_method_id) || null,
		stripeCustomerId: stripeCustomerId || cleanText(order.stripe_customer_id) || null
	};
}

/**
 * Issues a full Stripe refund on the connected account for an unpurchased paid domain order
 * before marking `group_site_domain_orders.status = 'refunded'`.
 *
 * @param {{
 *   serviceSupabase: any,
 *   claimedOrder: any,
 *   domain: string,
 *   stripe: any,
 *   stripeOptions: any,
 *   paymentIntent: any,
 *   paymentIntentId: string,
 *   checkoutSessionId?: string | null,
 *   refundReason?: string,
 *   failureNote?: string,
 *   initiatedByUserId?: string | null,
 *   fetchImpl?: any,
 *   deps?: Record<string, any>
 * }} options
 */
async function executeVerifiedDomainOrderRefund({
	serviceSupabase,
	claimedOrder,
	domain,
	stripe,
	stripeOptions,
	paymentIntent,
	paymentIntentId,
	checkoutSessionId = null,
	refundReason = '',
	failureNote = '',
	initiatedByUserId = null,
	fetchImpl,
	deps = {}
}) {
	if (!cleanText(paymentIntentId)) {
		throw new Error('Domain order is missing a Stripe PaymentIntent ID for refund.');
	}
	const expectedRefundCents = toCents(claimedOrder.total_cents);
	if (!(expectedRefundCents > 0)) {
		throw new Error('Domain order refund amount must be greater than zero.');
	}

	const sendEmailFn = deps.sendEmail || sendEmail;
	const nowDate = deps.now
		? deps.now instanceof Date
			? deps.now
			: new Date(deps.now)
		: new Date();
	const refundedAtIso = nowDate.toISOString();

	const hadPriorPendingRefund = claimedOrder?.price_snapshot?.refund_pending === true;
	const priorRecordedSucceededCents = toCents(claimedOrder?.price_snapshot?.refund?.refunded_cents);

	/**
	 * @param {any} intentObj
	 * @param {any[] | null} listedItems
	 */
	const summarizeRefundTotals = (intentObj, listedItems) => {
		const intentRefunded = toCents(intentObj?.amount_refunded);
		if (!Array.isArray(listedItems)) {
			if (hadPriorPendingRefund) {
				const safeSucceeded = Math.min(intentRefunded, priorRecordedSucceededCents);
				return {
					succeededCents: safeSucceeded,
					inFlightCents: Math.max(0, intentRefunded - safeSucceeded),
					latestRefund: null
				};
			}
			return {
				succeededCents: intentRefunded,
				inFlightCents: 0,
				latestRefund: null
			};
		}
		if (listedItems.length === 0) {
			return {
				succeededCents: hadPriorPendingRefund ? 0 : intentRefunded,
				inFlightCents: 0,
				latestRefund: null
			};
		}
		let succeededFromList = 0;
		let inFlightFromList = 0;
		/** @type {any} */
		let newestInFlight = null;
		/** @type {any} */
		let newestSucceeded = null;
		for (const entry of listedItems) {
			const entryStatus = cleanLower(entry?.status);
			const entryAmount = toCents(entry?.amount);
			if (entryStatus === 'succeeded') {
				succeededFromList += entryAmount;
				if (!newestSucceeded) newestSucceeded = entry;
			} else if (entryStatus === 'pending' || entryStatus === 'requires_action') {
				inFlightFromList += entryAmount;
				if (!newestInFlight) newestInFlight = entry;
			}
		}
		return {
			succeededCents: succeededFromList,
			inFlightCents: inFlightFromList,
			latestRefund: newestInFlight || newestSucceeded || null
		};
	};

	/** @type {any[] | null} */
	let listedRefundItems = null;
	if (typeof stripe?.refunds?.list === 'function') {
		const existingRefunds = await stripe.refunds.list(
			{ payment_intent: paymentIntentId, limit: 100 },
			stripeOptions
		);
		if (existingRefunds && Array.isArray(existingRefunds.data)) {
			listedRefundItems = existingRefunds.data;
		}
	}

	let {
		succeededCents,
		inFlightCents,
		latestRefund: refund
	} = summarizeRefundTotals(paymentIntent, listedRefundItems);

	if (succeededCents + inFlightCents < expectedRefundCents) {
		if (typeof stripe?.refunds?.create !== 'function') {
			throw new Error('Stripe refunds client is not available.');
		}
		const remainingRefundCents = expectedRefundCents - (succeededCents + inFlightCents);
		const stripeReason = ['duplicate', 'fraudulent', 'requested_by_customer'].includes(
			cleanLower(refundReason)
		)
			? cleanLower(refundReason)
			: 'requested_by_customer';
		const priorFailedOrCanceledCount = Array.isArray(listedRefundItems)
			? listedRefundItems.filter((entry) =>
					['failed', 'canceled'].includes(cleanLower(entry?.status))
				).length
			: 0;
		const refundIdempotencyKey = `domain-order-refund-${cleanText(claimedOrder.id)}-${succeededCents + inFlightCents}-${remainingRefundCents}-a${priorFailedOrCanceledCount + 1}`;
		try {
			const createdRefund = await stripe.refunds.create(
				{
					payment_intent: paymentIntentId,
					amount: remainingRefundCents,
					reason: stripeReason,
					metadata: {
						context: 'group_site_domain_order_refund',
						order_id: String(claimedOrder.id),
						group_id: String(claimedOrder.group_id),
						domain
					}
				},
				{
					...(stripeOptions || {}),
					idempotencyKey: refundIdempotencyKey
				}
			);
			const createdStatus = cleanLower(createdRefund?.status) || 'succeeded';
			if (createdStatus === 'failed' || createdStatus === 'canceled') {
				throw new Error(`Stripe refund did not succeed (status: ${createdStatus}).`);
			}
			const createdAmountCents = toCents(createdRefund?.amount ?? remainingRefundCents);
			if (!(createdAmountCents > 0)) {
				throw new Error('Stripe refund returned zero amount.');
			}
			refund = createdRefund;
			if (createdStatus === 'succeeded') {
				succeededCents += createdAmountCents;
			} else {
				inFlightCents += createdAmountCents;
			}
		} catch (refundError) {
			if (!isStripeAlreadyRefundedError(refundError)) throw refundError;
			const refreshedIntent = await stripe.paymentIntents.retrieve(
				paymentIntentId,
				{},
				stripeOptions
			);
			/** @type {any[] | null} */
			let refreshedListItems = null;
			if (typeof stripe?.refunds?.list === 'function') {
				const refreshedList = await stripe.refunds.list(
					{ payment_intent: paymentIntentId, limit: 100 },
					stripeOptions
				);
				if (refreshedList && Array.isArray(refreshedList.data)) {
					refreshedListItems = refreshedList.data;
				}
			}
			const refreshedTotals = summarizeRefundTotals(refreshedIntent, refreshedListItems);
			succeededCents = refreshedTotals.succeededCents;
			inFlightCents = refreshedTotals.inFlightCents;
			refund = refreshedTotals.latestRefund || refund;
			if (succeededCents + inFlightCents < expectedRefundCents) {
				throw refundError;
			}
		}
	}

	const baseSnapshot =
		claimedOrder.price_snapshot && typeof claimedOrder.price_snapshot === 'object'
			? claimedOrder.price_snapshot
			: {};
	const refundNote = (
		cleanText(baseSnapshot?.refund?.reason) ||
		cleanText(failureNote) ||
		cleanText(claimedOrder.last_error) ||
		cleanText(refundReason) ||
		`Domain registration could not be completed for ${domain}.`
	).slice(0, 500);

	if (succeededCents < expectedRefundCents) {
		const isFullyCoveredWithPending = succeededCents + inFlightCents >= expectedRefundCents;
		const pendingStatus = isFullyCoveredWithPending
			? cleanLower(refund?.status) || 'pending'
			: 'partial';
		const pendingErrorMessage = isFullyCoveredWithPending
			? `Stripe refund is pending settlement for ${domain}.`
			: `Partial Stripe refund recorded (${succeededCents}/${expectedRefundCents} cents); remaining balance still requires refund.`;
		const { data: pendingRefundOrder, error: pendingRefundUpdateError } = await serviceSupabase
			.from('group_site_domain_orders')
			.update({
				status: 'failed',
				stripe_payment_intent_id: paymentIntentId,
				last_error: pendingErrorMessage,
				price_snapshot: {
					...baseSnapshot,
					registrar_reconcile_required: false,
					registrar_confirmed_unpurchased: true,
					refund_pending: true,
					refund: {
						stripe_refund_id: cleanText(refund?.id) || null,
						amount_cents: succeededCents + inFlightCents,
						refunded_cents: succeededCents,
						pending_cents: inFlightCents,
						expected_cents: expectedRefundCents,
						status: pendingStatus,
						updated_at: refundedAtIso,
						initiated_by_user_id: initiatedByUserId || null,
						reason: refundNote
					}
				},
				updated_at: refundedAtIso
			})
			.eq('id', claimedOrder.id)
			.select('*')
			.single();
		if (pendingRefundUpdateError) throw pendingRefundUpdateError;

		if (!isFullyCoveredWithPending) {
			return {
				ok: false,
				matched: true,
				status: 502,
				action: 'refund_incomplete',
				reason: 'refund_incomplete',
				domain,
				error: pendingErrorMessage,
				order: pendingRefundOrder,
				refundId: cleanText(refund?.id) || null
			};
		}

		return {
			ok: true,
			matched: true,
			action: 'refund_pending',
			reason: 'refund_pending',
			domain,
			order: pendingRefundOrder,
			refundId: cleanText(refund?.id) || null
		};
	}

	const refundStatus = 'succeeded';

	const { data: refundedOrder, error: refundUpdateError } = await serviceSupabase
		.from('group_site_domain_orders')
		.update({
			status: 'refunded',
			stripe_payment_intent_id: paymentIntentId,
			last_error: refundNote,
			price_snapshot: {
				...baseSnapshot,
				registrar_reconcile_required: false,
				refund_pending: false,
				refund: {
					stripe_refund_id: cleanText(refund?.id) || null,
					amount_cents: succeededCents,
					status: refundStatus,
					refunded_at: refundedAtIso,
					initiated_by_user_id: initiatedByUserId || null,
					reason: refundNote
				}
			},
			updated_at: refundedAtIso
		})
		.eq('id', claimedOrder.id)
		.select('*')
		.single();
	if (refundUpdateError) throw refundUpdateError;

	await serviceSupabase.from('group_site_domain_events').insert({
		group_id: claimedOrder.group_id,
		order_id: claimedOrder.id,
		provider: 'stripe',
		event_type: 'domain_order_refunded',
		payload: {
			domain,
			paymentIntentId,
			checkoutSessionId: checkoutSessionId || null,
			stripeRefundId: cleanText(refund?.id) || null,
			amountCents: succeededCents,
			reason: refundNote
		}
	});

	if (cleanText(claimedOrder.receipt_email)) {
		await sendDomainRefundEmail({
			to: claimedOrder.receipt_email,
			domain,
			totalCents: expectedRefundCents,
			reason: refundNote,
			fetch: fetchImpl,
			sendEmailFn
		}).catch((error) => {
			console.error('Failed to send domain refund email', error);
		});
	}

	return {
		ok: true,
		matched: true,
		action: 'refunded',
		reason: 'order_refunded',
		domain,
		order: refundedOrder,
		refundId: cleanText(refund?.id) || null
	};
}

/**
 * Reconciles a paid domain order with Vercel Registrar before either completing attachment,
 * retrying domain registration, or refunding the connected-account Stripe payment.
 *
 * @param {{
 *   serviceSupabase: any,
 *   orderId: any,
 *   groupId?: string | null,
 *   mode?: 'auto' | 'retry' | 'refund',
 *   refundReason?: string,
 *   initiatedByUserId?: string | null,
 *   fetch?: any,
 *   deps?: Record<string, any>
 * }} options
 */
export async function recoverOrRefundDomainOrder({
	serviceSupabase,
	orderId,
	groupId = null,
	mode = 'auto',
	refundReason = '',
	initiatedByUserId = null,
	fetch: fetchImpl,
	deps = {}
}) {
	const normalizedOrderId = cleanText(orderId);
	if (!normalizedOrderId) {
		return {
			ok: false,
			matched: false,
			status: 400,
			reason: 'missing_order_id',
			error: 'orderId is required.'
		};
	}

	const { data: order, error: orderError } = await serviceSupabase
		.from('group_site_domain_orders')
		.select('*')
		.eq('id', normalizedOrderId)
		.maybeSingle();
	if (orderError) throw orderError;
	if (!order) {
		return {
			ok: false,
			matched: false,
			status: 404,
			reason: 'order_not_found',
			error: 'Domain order not found.'
		};
	}
	if (cleanText(groupId) && cleanText(order.group_id) !== cleanText(groupId)) {
		return {
			ok: false,
			matched: false,
			status: 403,
			reason: 'forbidden_group',
			error: 'This domain order belongs to a different group.'
		};
	}

	const nowDate = deps.now
		? deps.now instanceof Date
			? deps.now
			: new Date(deps.now)
		: new Date();
	const nowIso = nowDate.toISOString();
	const leaseMs = Number.isFinite(Number(deps.claimLeaseMs))
		? Math.max(1_000, Number(deps.claimLeaseMs))
		: DOMAIN_REGISTRATION_CLAIM_LEASE_MS;
	const staleBeforeIso = staleDomainRegistrationCutoff(nowDate, leaseMs);
	const orderStatus = cleanLower(order.status);
	const priorUpdatedAt = cleanText(order.updated_at);
	const domain = normalizeDomain(order.requested_domain);

	if (orderStatus === 'registered') {
		return {
			ok: true,
			matched: true,
			action: 'none',
			reason: 'already_registered',
			domain,
			order
		};
	}
	if (orderStatus === 'refunded') {
		return {
			ok: true,
			matched: true,
			action: 'none',
			reason: 'already_refunded',
			domain,
			order
		};
	}
	if (
		orderStatus === 'registering' &&
		!isStaleDomainRegistrationClaim(order, { now: nowDate, leaseMs })
	) {
		return {
			ok: false,
			matched: true,
			status: 409,
			action: 'none',
			reason: 'already_registering',
			domain,
			order,
			error:
				'Domain registration is currently in progress. Wait for the active claim lease to expire before retrying or refunding.'
		};
	}

	const getStripeFn = deps.getStripeClient || getStripeClient;
	const stripe = getStripeFn();
	const verifiedPayment = await resolveVerifiedStripePaymentForOrder({
		serviceSupabase,
		order,
		domain,
		stripe
	});
	if (!verifiedPayment.ok) {
		return {
			ok: false,
			matched: verifiedPayment.reason !== 'forbidden_group',
			status: verifiedPayment.status,
			action: 'none',
			reason: verifiedPayment.reason,
			domain,
			order,
			error: verifiedPayment.error
		};
	}

	let claimQuery = serviceSupabase
		.from('group_site_domain_orders')
		.update({
			status: 'registering',
			stripe_connected_account_id:
				verifiedPayment.stripeConnectedAccountId || order.stripe_connected_account_id || null,
			stripe_payment_intent_id:
				verifiedPayment.paymentIntentId || order.stripe_payment_intent_id || null,
			stripe_customer_id: verifiedPayment.stripeCustomerId || order.stripe_customer_id || null,
			stripe_payment_method_id:
				verifiedPayment.paymentMethodId || order.stripe_payment_method_id || null,
			paid_at: cleanText(order.paid_at) || nowIso,
			updated_at: nowIso
		})
		.eq('id', order.id);

	if (orderStatus === 'registering') {
		claimQuery = claimQuery.eq('status', 'registering');
		claimQuery = priorUpdatedAt
			? claimQuery.lte('updated_at', staleBeforeIso)
			: claimQuery.is('updated_at', null);
	} else {
		claimQuery = claimQuery.in('status', ['failed', 'paid', 'checkout_pending', 'cancelled']);
	}

	const { data: claimedOrder, error: claimError } = await claimQuery.select('*').maybeSingle();
	if (claimError) throw claimError;

	if (!claimedOrder) {
		const { data: latestOrder, error: latestOrderError } = await serviceSupabase
			.from('group_site_domain_orders')
			.select('*')
			.eq('id', order.id)
			.maybeSingle();
		if (latestOrderError) throw latestOrderError;
		const latestStatus = cleanLower(latestOrder?.status);
		if (latestStatus === 'registered') {
			return {
				ok: true,
				matched: true,
				action: 'none',
				reason: 'already_registered',
				domain,
				order: latestOrder
			};
		}
		if (latestStatus === 'refunded') {
			return {
				ok: true,
				matched: true,
				action: 'none',
				reason: 'already_refunded',
				domain,
				order: latestOrder
			};
		}
		return {
			ok: false,
			matched: true,
			status: 409,
			action: 'none',
			reason: 'already_registering',
			domain,
			order: latestOrder || order,
			error: 'Another recovery operation is already in progress for this domain order.'
		};
	}

	const restorePreClaimOrderState = async (/** @type {string} */ errorMessage) => {
		await Promise.resolve(
			serviceSupabase
				.from('group_site_domain_orders')
				.update({
					status: orderStatus === 'registering' ? 'registering' : 'failed',
					last_error: errorMessage || cleanText(order.last_error) || null,
					updated_at:
						orderStatus === 'registering'
							? priorUpdatedAt || staleBeforeIso
							: new Date().toISOString()
				})
				.eq('id', claimedOrder.id)
		).catch(() => null);
	};

	const years = Math.max(1, Number(claimedOrder.years || 1) || 1);
	const buyDomainFn = deps.buyDomainWithVercel || buyDomainWithVercel;

	/** @type {Awaited<ReturnType<typeof reconcileRegistrarDomainState>>} */
	let reconciled;
	try {
		reconciled = await reconcileRegistrarDomainState({
			domain,
			vercelOrderId: claimedOrder.vercel_order_id,
			orderCreatedAt: claimedOrder.created_at,
			deps
		});
		if (reconciled.state === 'purchased_by_us') {
			const candidateOrderId =
				cleanText(reconciled.vercelOrderId) || cleanText(claimedOrder.vercel_order_id) || null;
			const ownerConflict = await findConflictingDomainOwner({
				serviceSupabase,
				domain,
				groupId: claimedOrder.group_id,
				orderId: claimedOrder.id,
				vercelOrderId: candidateOrderId
			});
			if (ownerConflict) {
				reconciled = {
					state: 'not_purchased_unavailable',
					error: ownerConflict
				};
			}
		}
	} catch (reconcileError) {
		await restorePreClaimOrderState(
			reconcileError?.message || 'Unable to reconcile domain state with registrar.'
		);
		throw reconcileError;
	}

	if (reconciled.state === 'purchased_by_us') {
		try {
			const reconciledOrderId =
				cleanText(reconciled.vercelOrderId) || cleanText(claimedOrder.vercel_order_id) || null;
			if (reconciledOrderId && reconciledOrderId !== cleanText(claimedOrder.vercel_order_id)) {
				const { error: syncIdError } = await serviceSupabase
					.from('group_site_domain_orders')
					.update({
						vercel_order_id: reconciledOrderId,
						updated_at: new Date().toISOString()
					})
					.eq('id', claimedOrder.id);
				if (syncIdError) throw syncIdError;
			}
			await serviceSupabase.from('group_site_domain_events').insert({
				group_id: claimedOrder.group_id,
				order_id: claimedOrder.id,
				provider: 'vercel',
				event_type: 'domain_order_reconciled_from_registrar',
				payload: {
					domain,
					vercelOrderId: reconciledOrderId
				}
			});
			const { registeredOrder, domainRow } = await completePurchasedDomainOrderAttachment({
				serviceSupabase,
				claimedOrder,
				domain,
				years,
				vercelOrderId: reconciledOrderId,
				expiresAtIso: reconciled.expiresAtIso || null,
				autoRenew: reconciled.autoRenew !== false,
				stripeConnectedAccountId: verifiedPayment.stripeConnectedAccountId,
				stripeCustomerId: verifiedPayment.stripeCustomerId,
				paymentIntentId: verifiedPayment.paymentIntentId,
				paymentMethodId: verifiedPayment.paymentMethodId,
				checkoutSessionId: verifiedPayment.checkoutSessionId,
				fetchImpl,
				deps
			});
			return {
				ok: true,
				matched: true,
				action: 'recovered_registration',
				reason: 'registered',
				domain,
				order: registeredOrder,
				domainRow
			};
		} catch (attachError) {
			const attachFailureMessage =
				attachError?.message || 'Failed to finish attaching already-purchased domain.';
			const { data: attachFailedOrder } = await serviceSupabase
				.from('group_site_domain_orders')
				.update({
					status: 'failed',
					vercel_order_id:
						cleanText(reconciled.vercelOrderId) || cleanText(claimedOrder.vercel_order_id) || null,
					price_snapshot: {
						...(claimedOrder.price_snapshot && typeof claimedOrder.price_snapshot === 'object'
							? claimedOrder.price_snapshot
							: {}),
						registrar_reconcile_required: !cleanText(
							reconciled.vercelOrderId || claimedOrder.vercel_order_id
						)
					},
					last_error: attachFailureMessage,
					updated_at: new Date().toISOString()
				})
				.eq('id', claimedOrder.id)
				.select('*')
				.maybeSingle();
			return {
				ok: false,
				matched: true,
				status: 502,
				action: 'attach_failed',
				reason: 'registration_failed',
				domain,
				error: attachFailureMessage,
				order: attachFailedOrder || claimedOrder
			};
		}
	}

	if (reconciled.state === 'registrar_pending') {
		const pendingOrderId =
			cleanText(reconciled.vercelOrderId) || cleanText(claimedOrder.vercel_order_id) || null;
		const { data: pendingOrder, error: pendingError } = await serviceSupabase
			.from('group_site_domain_orders')
			.update({
				status: 'registering',
				vercel_order_id: pendingOrderId,
				last_error: null,
				updated_at: nowIso
			})
			.eq('id', claimedOrder.id)
			.select('*')
			.maybeSingle();
		if (pendingError) throw pendingError;
		if (mode === 'refund') {
			return {
				ok: false,
				matched: true,
				status: 409,
				action: 'awaiting_registrar',
				reason: 'already_registering',
				domain,
				order: pendingOrder || claimedOrder,
				error:
					'Domain purchase is still pending at the registrar and cannot be refunded until registrar status settles.'
			};
		}
		return {
			ok: true,
			matched: true,
			action: 'awaiting_registrar',
			reason: 'already_registering',
			domain,
			order: pendingOrder || claimedOrder
		};
	}

	const hasExistingOrPendingRefund =
		claimedOrder?.price_snapshot?.refund_pending === true ||
		toCents(verifiedPayment.paymentIntent?.amount_refunded) > 0;

	if (
		reconciled.state === 'not_purchased_available' &&
		mode !== 'refund' &&
		!hasExistingOrPendingRefund
	) {
		let retryPurchased = false;
		let retryOrderId = '';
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
				const conflictErr = /** @type {any} */ (
					new Error('Domain is already connected to another group.')
				);
				conflictErr.registrarConfirmedUnpurchased = true;
				throw conflictErr;
			}

			const registration = await buyDomainFn({
				domain,
				years,
				autoRenew: true,
				expectedPriceCents: claimedOrder.base_price_cents,
				contactInformation: claimedOrder.contact_information || {}
			});
			retryPurchased = true;
			retryOrderId = cleanText(registration?.orderId);
			const snapshot =
				claimedOrder.price_snapshot && typeof claimedOrder.price_snapshot === 'object'
					? claimedOrder.price_snapshot
					: {};
			try {
				const { error: saveRetryIdError } = await serviceSupabase
					.from('group_site_domain_orders')
					.update({
						...(retryOrderId ? { vercel_order_id: retryOrderId } : {}),
						price_snapshot: {
							...snapshot,
							registrar_reconcile_required: !retryOrderId
						},
						updated_at: new Date().toISOString()
					})
					.eq('id', claimedOrder.id);
				if (saveRetryIdError) throw saveRetryIdError;
			} catch (recordErr) {
				const saveError = /** @type {any} */ (
					new Error(
						recordErr?.message ||
							'Domain was purchased at registrar, but saving registrar order ID failed.'
					)
				);
				saveError.code = 'REGISTRAR_ORDER_ID_SAVE_FAILED';
				saveError.afterRegistrarPurchase = true;
				throw saveError;
			}

			const { registeredOrder, domainRow } = await completePurchasedDomainOrderAttachment({
				serviceSupabase,
				claimedOrder,
				domain,
				years,
				vercelOrderId: retryOrderId || null,
				stripeConnectedAccountId: verifiedPayment.stripeConnectedAccountId,
				stripeCustomerId: verifiedPayment.stripeCustomerId,
				paymentIntentId: verifiedPayment.paymentIntentId,
				paymentMethodId: verifiedPayment.paymentMethodId,
				checkoutSessionId: verifiedPayment.checkoutSessionId,
				fetchImpl,
				deps
			});

			return {
				ok: true,
				matched: true,
				action: 'retried_and_registered',
				reason: 'registered',
				domain,
				order: registeredOrder,
				domainRow
			};
		} catch (retryError) {
			if (retryError?.afterRegistrarPurchase === true) {
				throw retryError;
			}
			const retryFailureMessage =
				retryError?.message || 'Domain registration retry could not be completed.';
			if (
				retryPurchased ||
				(!retryError?.registrarConfirmedUnpurchased && isAmbiguousRegistrarError(retryError))
			) {
				const { data: ambiguousFailedOrder } = await serviceSupabase
					.from('group_site_domain_orders')
					.update({
						status: 'failed',
						vercel_order_id: retryOrderId || null,
						price_snapshot: {
							...(claimedOrder.price_snapshot && typeof claimedOrder.price_snapshot === 'object'
								? claimedOrder.price_snapshot
								: {}),
							registrar_reconcile_required: !retryOrderId
						},
						last_error: retryFailureMessage,
						updated_at: new Date().toISOString()
					})
					.eq('id', claimedOrder.id)
					.select('*')
					.maybeSingle();
				return {
					ok: false,
					matched: true,
					status: 502,
					action: 'retry_interrupted',
					reason: 'registration_failed',
					domain,
					error: retryFailureMessage,
					order: ambiguousFailedOrder || claimedOrder
				};
			}

			if (mode === 'retry') {
				const { data: retryFailedOrder, error: retryFailedOrderError } = await serviceSupabase
					.from('group_site_domain_orders')
					.update({
						status: 'failed',
						price_snapshot: {
							...(claimedOrder.price_snapshot && typeof claimedOrder.price_snapshot === 'object'
								? claimedOrder.price_snapshot
								: {}),
							registrar_reconcile_required: false,
							registrar_confirmed_unpurchased: true
						},
						last_error: retryFailureMessage,
						updated_at: new Date().toISOString()
					})
					.eq('id', claimedOrder.id)
					.select('*')
					.maybeSingle();
				if (retryFailedOrderError) throw retryFailedOrderError;
				return {
					ok: false,
					matched: true,
					status: 409,
					action: 'retry_failed',
					reason: 'registration_failed',
					domain,
					error: retryFailureMessage,
					order: retryFailedOrder || claimedOrder
				};
			}

			try {
				return await executeVerifiedDomainOrderRefund({
					serviceSupabase,
					claimedOrder,
					domain,
					stripe,
					stripeOptions: verifiedPayment.stripeOptions,
					paymentIntent: verifiedPayment.paymentIntent,
					paymentIntentId: verifiedPayment.paymentIntentId || '',
					checkoutSessionId: verifiedPayment.checkoutSessionId,
					refundReason,
					failureNote: retryFailureMessage,
					initiatedByUserId,
					fetchImpl,
					deps
				});
			} catch (refundError) {
				await restorePreClaimOrderState(refundError?.message || retryFailureMessage);
				throw refundError;
			}
		}
	}

	const unavailableMessage = hasExistingOrPendingRefund
		? cleanText(claimedOrder.last_error) ||
			'A refund is already in progress or partially completed for this domain order.'
		: reconciled.state === 'not_purchased_unavailable' ||
			  reconciled.state === 'registrar_order_failed'
			? reconciled.error
			: cleanText(claimedOrder.last_error) ||
				`Domain order for ${domain} was cancelled and refunded.`;

	if (mode === 'retry') {
		const { data: unavailableOrder, error: unavailableUpdateError } = await serviceSupabase
			.from('group_site_domain_orders')
			.update({
				status: 'failed',
				price_snapshot: {
					...(claimedOrder.price_snapshot && typeof claimedOrder.price_snapshot === 'object'
						? claimedOrder.price_snapshot
						: {}),
					registrar_reconcile_required: false,
					registrar_confirmed_unpurchased: true
				},
				last_error: unavailableMessage,
				updated_at: new Date().toISOString()
			})
			.eq('id', claimedOrder.id)
			.select('*')
			.maybeSingle();
		if (unavailableUpdateError) throw unavailableUpdateError;
		return {
			ok: false,
			matched: true,
			status: 409,
			action: 'retry_unavailable',
			reason: 'registration_failed',
			domain,
			error: unavailableMessage,
			order: unavailableOrder || claimedOrder
		};
	}

	try {
		return await executeVerifiedDomainOrderRefund({
			serviceSupabase,
			claimedOrder,
			domain,
			stripe,
			stripeOptions: verifiedPayment.stripeOptions,
			paymentIntent: verifiedPayment.paymentIntent,
			paymentIntentId: verifiedPayment.paymentIntentId || '',
			checkoutSessionId: verifiedPayment.checkoutSessionId,
			refundReason,
			failureNote: unavailableMessage,
			initiatedByUserId,
			fetchImpl,
			deps
		});
	} catch (refundError) {
		await restorePreClaimOrderState(refundError?.message || unavailableMessage);
		throw refundError;
	}
}

/**
 * Sweeps stale `registering` and ambiguous post-payment `failed` domain orders, reconciling
 * registrar state before finishing attachment, retrying registration, or refunding.
 *
 * @param {{
 *   serviceSupabase: any,
 *   limit?: number,
 *   fetch?: any,
 *   deps?: Record<string, any>
 * }} options
 */
export async function recoverStaleDomainOrders({
	serviceSupabase,
	limit = 20,
	fetch: fetchImpl,
	deps = {}
}) {
	const nowDate = deps.now
		? deps.now instanceof Date
			? deps.now
			: new Date(deps.now)
		: new Date();
	const leaseMs = Number.isFinite(Number(deps.claimLeaseMs))
		? Math.max(1_000, Number(deps.claimLeaseMs))
		: DOMAIN_REGISTRATION_CLAIM_LEASE_MS;
	const staleBeforeIso = staleDomainRegistrationCutoff(nowDate, leaseMs);

	const { data: registeringRows, error: staleError } = await serviceSupabase
		.from('group_site_domain_orders')
		.select('*')
		.eq('status', 'registering')
		.order('updated_at', { ascending: true })
		.limit(Math.max(limit * 4, 100));
	if (staleError) throw staleError;

	const staleRegisteringRows = (Array.isArray(registeringRows) ? registeringRows : []).filter(
		(row) => isStaleDomainRegistrationClaim(row, { now: nowDate, leaseMs })
	);

	const { data: recentFailedRows, error: failedFetchError } = await serviceSupabase
		.from('group_site_domain_orders')
		.select('*')
		.eq('status', 'failed')
		.not('paid_at', 'is', null)
		.order('updated_at', { ascending: true })
		.limit(Math.max(limit * 4, 100));
	if (failedFetchError) throw failedFetchError;

	const staleCutoffMs = Date.parse(staleBeforeIso);
	const recoverableFailedRows = (Array.isArray(recentFailedRows) ? recentFailedRows : []).filter(
		(row) => {
			if (!cleanText(row?.paid_at)) return false;
			if (
				cleanText(row?.vercel_order_id) ||
				row?.price_snapshot?.registrar_reconcile_required === true ||
				row?.price_snapshot?.refund_pending === true
			) {
				return true;
			}
			const stamp = cleanText(row?.updated_at) || cleanText(row?.paid_at);
			if (!stamp) return true;
			const rowMs = Date.parse(stamp);
			return !Number.isFinite(rowMs) || rowMs <= staleCutoffMs;
		}
	);

	const seenOrderIds = new Set();
	/** @type {any[]} */
	const candidates = [];
	for (const row of [
		...(Array.isArray(staleRegisteringRows) ? staleRegisteringRows : []),
		...recoverableFailedRows
	]) {
		const id = cleanText(row?.id);
		if (!id || seenOrderIds.has(id)) continue;
		seenOrderIds.add(id);
		candidates.push(row);
		if (candidates.length >= limit) break;
	}

	let recovered = 0;
	let refunded = 0;
	let pending = 0;
	let failed = 0;
	/** @type {any[]} */
	const results = [];

	for (const candidate of candidates) {
		try {
			const outcome = await recoverOrRefundDomainOrder({
				serviceSupabase,
				orderId: candidate.id,
				mode: 'auto',
				fetch: fetchImpl,
				deps
			});
			if (outcome.reason === 'registered' || outcome.reason === 'already_registered') {
				recovered += 1;
			} else if (outcome.reason === 'order_refunded' || outcome.reason === 'already_refunded') {
				refunded += 1;
			} else if (outcome.reason === 'already_registering' || outcome.reason === 'refund_pending') {
				pending += 1;
			} else {
				failed += 1;
			}
			results.push({
				orderId: candidate.id,
				domain: normalizeDomain(candidate.requested_domain),
				action: outcome.action || 'none',
				reason: outcome.reason
			});
		} catch (error) {
			failed += 1;
			results.push({
				orderId: candidate.id,
				domain: normalizeDomain(candidate.requested_domain),
				action: 'error',
				error: error?.message || 'Unable to recover stale domain order.'
			});
		}
	}

	return {
		processed: candidates.length,
		recovered,
		refunded,
		pending,
		failed,
		results
	};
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
	const baseUrl = resolveCanonicalCheckoutBaseUrl(deps.resolvePublicBaseUrl, url);
	if (!baseUrl) {
		throw createHttpError('PUBLIC_URL_BASE is not configured.', 500);
	}
	const stripe = getStripeFn();
	const returnUrl = `${baseUrl}/groups/${groupSlug}/manage/presence?view=address`;
	const session = await stripe.billingPortal.sessions.create(
		{
			customer: customerId,
			return_url: returnUrl
		},
		{ stripeAccount: stripeConnectedAccountId }
	);
	return cleanText(session.url);
}
