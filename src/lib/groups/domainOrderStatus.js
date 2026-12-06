const DOMAIN_RETURN_QUERY_PARAMS = [
	'domain_payment',
	'domain_checkout',
	'session_id',
	'payment_intent',
	'payment_intent_client_secret',
	'redirect_status',
	'source_redirect_slug'
];

const VISIBLE_ORDER_STATUSES = new Set(['registering', 'registered', 'failed', 'refunded']);
const DEFAULT_STALE_REGISTERING_MS = 2 * 60 * 1000;

/**
 * @param {any} value
 * @returns {string}
 */
function cleanText(value) {
	if (value === null || value === undefined) return '';
	return String(value).trim();
}

/**
 * @param {any} value
 * @returns {string}
 */
function cleanLower(value) {
	return cleanText(value).toLowerCase();
}

/**
 * @param {any} value
 * @returns {string}
 */
function digitsOnly(value) {
	return cleanText(value).replace(/[^\d]/g, '');
}

/**
 * @param {Record<string, any> | null | undefined} [raw]
 */
export function normalizeDomainContactInformation(raw = {}) {
	const source = raw && typeof raw === 'object' ? raw : {};
	return {
		firstName: cleanText(source.firstName || source.first_name),
		lastName: cleanText(source.lastName || source.last_name),
		email: cleanLower(source.email),
		phone: cleanText(source.phone),
		address1: cleanText(source.address1 || source.address_1),
		address2: cleanText(source.address2 || source.address_2),
		city: cleanText(source.city),
		state: cleanText(source.state),
		zip: cleanText(source.zip || source.postalCode || source.postal_code),
		country: cleanText(source.country).toUpperCase().slice(0, 2),
		companyName: cleanText(source.companyName || source.company_name)
	};
}

/**
 * @param {Record<string, any> | null | undefined} [raw]
 * @returns {{ ok: true, value: ReturnType<typeof normalizeDomainContactInformation> } | { ok: false, error: string, value: ReturnType<typeof normalizeDomainContactInformation> }}
 */
export function validateDomainContactInformation(raw = {}) {
	const contactInfo = normalizeDomainContactInformation(raw);
	/** @type {Array<[keyof typeof contactInfo, string]>} */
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
			return {
				ok: false,
				error: `${label} is required to register a domain.`,
				value: contactInfo
			};
		}
	}
	if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(contactInfo.email)) {
		return {
			ok: false,
			error: 'Please provide a valid email for domain registration.',
			value: contactInfo
		};
	}
	if (digitsOnly(contactInfo.phone).length < 8) {
		return {
			ok: false,
			error: 'Please provide a valid phone number for domain registration.',
			value: contactInfo
		};
	}
	if (!/^[A-Z]{2}$/.test(contactInfo.country)) {
		return {
			ok: false,
			error: 'Country must be a 2-letter ISO country code (for example: US).',
			value: contactInfo
		};
	}
	return { ok: true, value: contactInfo };
}

/**
 * @param {string | URL | URLSearchParams | null | undefined} [input]
 * @returns {URLSearchParams}
 */
function toSearchParams(input) {
	if (!input) return new URLSearchParams();
	if (input instanceof URLSearchParams) return new URLSearchParams(input);
	if (input instanceof URL) return new URLSearchParams(input.searchParams);
	const raw = String(input);
	if (raw.startsWith('http://') || raw.startsWith('https://')) {
		return new URL(raw).searchParams;
	}
	return new URLSearchParams(raw.startsWith('?') ? raw.slice(1) : raw);
}

/**
 * @param {string | URL | URLSearchParams | null | undefined} [searchParamsOrUrl]
 */
export function parseDomainReturnParams(searchParamsOrUrl) {
	const params = toSearchParams(searchParamsOrUrl);
	const domainPayment = cleanLower(params.get('domain_payment'));
	const domainCheckout = cleanLower(params.get('domain_checkout'));
	const paymentIntentId = cleanText(params.get('payment_intent'));
	const sessionId = cleanText(params.get('session_id'));
	const redirectStatus = cleanLower(params.get('redirect_status'));
	const hasDomainReturn = Boolean(
		domainPayment || domainCheckout || paymentIntentId || sessionId || redirectStatus
	);
	return {
		hasDomainReturn,
		domainPayment,
		domainCheckout,
		paymentIntentId,
		sessionId,
		redirectStatus
	};
}

/**
 * @param {string | URL} currentHref
 * @param {Record<string, string | null | undefined>} [preserveParams]
 * @returns {URL}
 */
export function stripDomainReturnQueryParams(currentHref, preserveParams = {}) {
	const url = new URL(currentHref);
	for (const key of DOMAIN_RETURN_QUERY_PARAMS) {
		url.searchParams.delete(key);
	}
	for (const [key, value] of Object.entries(preserveParams || {})) {
		if (value === null || value === undefined || value === '') {
			url.searchParams.delete(key);
		} else {
			url.searchParams.set(key, String(value));
		}
	}
	return url;
}

/**
 * @param {any} order
 * @param {{ now?: Date | string | number, staleLeaseMs?: number }} [options]
 */
export function describeDomainOrder(order, options = {}) {
	const status = cleanLower(order?.status);
	const domain = cleanText(order?.requested_domain).toLowerCase();
	const lastError = cleanText(order?.last_error);
	const isPaid = Boolean(cleanText(order?.paid_at));
	const rawNow = options?.now;
	const nowMs =
		rawNow === undefined
			? Date.now()
			: rawNow instanceof Date
				? rawNow.getTime()
				: typeof rawNow === 'number'
					? rawNow
					: Date.parse(String(rawNow));
	const staleLeaseMs = Number.isFinite(Number(options?.staleLeaseMs))
		? Math.max(1_000, Number(options?.staleLeaseMs))
		: DEFAULT_STALE_REGISTERING_MS;

	if (status === 'registered') {
		return {
			id: cleanText(order?.id) || domain,
			domain,
			status: 'registered',
			badgeLabel: 'Registered',
			tone: 'success',
			summary: 'Domain registered and connected. SSL and DNS provisioning run automatically.',
			lastError: '',
			canRetry: false,
			canRefund: false
		};
	}
	if (status === 'refunded') {
		return {
			id: cleanText(order?.id) || domain,
			domain,
			status: 'refunded',
			badgeLabel: 'Refunded',
			tone: 'warning',
			summary: lastError
				? `Payment refunded. ${lastError}`
				: 'Payment was refunded because domain registration could not be completed.',
			lastError,
			canRetry: false,
			canRefund: false
		};
	}
	if (status === 'registering') {
		const stamp =
			cleanText(order?.updated_at) || cleanText(order?.paid_at) || cleanText(order?.created_at);
		const claimMs = stamp ? Date.parse(stamp) : Number.NaN;
		const isStale = Boolean(
			stamp && Number.isFinite(claimMs) && Number.isFinite(nowMs) && claimMs <= nowMs - staleLeaseMs
		);
		return {
			id: cleanText(order?.id) || domain,
			domain,
			status: 'registering',
			badgeLabel: 'Registering',
			tone: 'warning',
			summary: isStale
				? 'Registration took longer than expected. Reconcile with the registrar to finish setup or refund.'
				: 'Payment confirmed. Completing domain registration and DNS setup now.',
			lastError: '',
			canRetry: isStale,
			canRefund: isStale
		};
	}
	if (order?.price_snapshot?.refund_pending === true) {
		return {
			id: cleanText(order?.id) || domain,
			domain,
			status: 'failed',
			badgeLabel: 'Refund pending',
			tone: 'warning',
			summary: lastError || 'Refund submitted to Stripe and awaiting settlement before completing.',
			lastError,
			canRetry: false,
			canRefund: isPaid
		};
	}
	return {
		id: cleanText(order?.id) || domain,
		domain,
		status: 'failed',
		badgeLabel: 'Failed',
		tone: 'error',
		summary: lastError || 'Domain registration could not be completed.',
		lastError,
		canRetry: isPaid,
		canRefund: isPaid
	};
}

/**
 * Returns visible order rows (`registering`, `registered`, `failed`, `refunded`) for studio display.
 * Deduplicates older attempts for the same domain when a newer status row exists, while
 * keeping any active `registering`, `failed`, or `refunded` rows visible.
 *
 * @param {any} orders
 * @param {{ now?: Date | string | number, staleLeaseMs?: number }} [options]
 */
export function filterVisibleDomainOrders(orders, options = {}) {
	if (!Array.isArray(orders)) return [];
	/** @type {Array<ReturnType<typeof describeDomainOrder>>} */
	const items = [];
	const seenDomainStatus = new Set();
	for (const order of orders) {
		const status = cleanLower(order?.status);
		if (!VISIBLE_ORDER_STATUSES.has(status)) continue;
		const described = describeDomainOrder(order, options);
		const dedupeKey = `${described.domain}|${described.status}|${described.lastError}`;
		if (seenDomainStatus.has(dedupeKey)) continue;
		seenDomainStatus.add(dedupeKey);
		items.push(described);
	}
	return items;
}

/**
 * @param {{
 *   finalizeResult?: Record<string, any> | null,
 *   returnParams?: ReturnType<typeof parseDomainReturnParams> | null,
 *   orders?: any[]
 * }} [options]
 * @returns {{ tone: 'success' | 'warning' | 'error', message: string } | null}
 */
export function deriveDomainReturnBanner({
	finalizeResult = null,
	returnParams = null,
	orders = []
} = {}) {
	if (finalizeResult && typeof finalizeResult === 'object') {
		const rawOrder = finalizeResult.order || null;
		const matchingLatestOrder =
			rawOrder?.id && Array.isArray(orders)
				? orders.find(
						(candidate) =>
							cleanText(candidate?.id) === cleanText(rawOrder.id) &&
							['registered', 'failed', 'refunded'].includes(cleanLower(candidate?.status))
					)
				: null;
		const order = matchingLatestOrder || rawOrder;
		const orderStatus = cleanLower(order?.status);
		const reason = cleanLower(finalizeResult.reason);
		const domain = cleanText(finalizeResult.domain || order?.requested_domain).toLowerCase();
		const lastError = cleanText(order?.last_error || finalizeResult.error);

		if (orderStatus === 'registered' || reason === 'registered') {
			return {
				tone: 'success',
				message: domain
					? `${domain} is registered and provisioning now.`
					: 'Domain is registered and provisioning now.'
			};
		}
		if (
			orderStatus === 'refunded' ||
			reason === 'order_refunded' ||
			reason === 'already_refunded'
		) {
			return {
				tone: 'warning',
				message: domain
					? `Domain registration could not be completed for ${domain}. Your payment was refunded.`
					: 'Domain registration could not be completed. Your payment was refunded.'
			};
		}
		if (reason === 'refund_pending' || order?.price_snapshot?.refund_pending === true) {
			return {
				tone: 'warning',
				message: domain
					? `Refund submitted to Stripe for ${domain} and awaiting settlement.`
					: 'Refund submitted to Stripe and awaiting settlement.'
			};
		}
		if (orderStatus === 'failed') {
			return {
				tone: 'error',
				message: lastError || 'Domain payment or registration failed.'
			};
		}
		if (reason === 'intent_canceled') {
			return {
				tone: 'warning',
				message: 'Domain checkout was cancelled before payment completed.'
			};
		}
		if (
			orderStatus === 'registering' ||
			reason === 'already_registering' ||
			reason === 'intent_processing'
		) {
			return {
				tone: 'warning',
				message: domain
					? `Payment received for ${domain}. Domain registration is in progress.`
					: 'Payment received. Domain registration is in progress.'
			};
		}
		if (
			finalizeResult.ok === false ||
			reason === 'intent_not_succeeded' ||
			reason === 'session_not_paid'
		) {
			return {
				tone: 'error',
				message: lastError || 'Domain payment or registration failed.'
			};
		}
	}

	if (!returnParams?.hasDomainReturn) return null;

	if (returnParams.domainCheckout === 'cancel' || returnParams.redirectStatus === 'canceled') {
		return {
			tone: 'warning',
			message: 'Domain checkout was cancelled before payment completed.'
		};
	}

	const visibleOrders = filterVisibleDomainOrders(orders);
	const latestOrder = visibleOrders[0] || null;

	if (returnParams.redirectStatus === 'failed') {
		const failedOrder = visibleOrders.find((entry) => entry.status === 'failed') || null;
		return {
			tone: 'error',
			message:
				failedOrder?.lastError ||
				'Payment confirmation failed. Check your card details and try again.'
		};
	}

	if (returnParams.redirectStatus === 'processing') {
		return {
			tone: 'warning',
			message: 'Payment is processing with your bank. Domain status will update shortly.'
		};
	}

	if (latestOrder) {
		if (latestOrder.status === 'registered') {
			return {
				tone: 'success',
				message: `${latestOrder.domain} is registered and provisioning now.`
			};
		}
		if (latestOrder.status === 'refunded') {
			return {
				tone: 'warning',
				message: `Domain registration could not be completed for ${latestOrder.domain}. Your payment was refunded.`
			};
		}
		if (latestOrder.status === 'registering') {
			return {
				tone: 'warning',
				message: `Payment received for ${latestOrder.domain}. Domain registration is in progress.`
			};
		}
		if (latestOrder.status === 'failed') {
			return {
				tone: 'error',
				message: latestOrder.lastError || `Domain registration failed for ${latestOrder.domain}.`
			};
		}
	}

	return null;
}

/**
 * @param {any} value
 * @returns {string}
 */
function trimTrailingDot(value) {
	return cleanText(value).replace(/\.$/, '');
}

/**
 * @param {any} host
 * @param {string} domain
 * @returns {string}
 */
function formatRelativeDnsHost(host, domain) {
	const cleanHost = trimTrailingDot(host).toLowerCase();
	const cleanDomain = trimTrailingDot(domain).toLowerCase();
	if (cleanHost === cleanDomain) return '@';
	return cleanHost.endsWith(`.${cleanDomain}`)
		? cleanHost.slice(0, -(cleanDomain.length + 1))
		: trimTrailingDot(host);
}

/**
 * @param {any} groupSlug
 * @param {boolean} [encodeSlug]
 * @returns {string}
 */
function formatGroupSlugSegment(groupSlug, encodeSlug = true) {
	const slug = cleanText(groupSlug);
	return encodeSlug ? encodeURIComponent(slug) : slug;
}

/**
 * @param {any} row
 * @param {{ variant?: 'solid' | 'tonal' }} [options]
 * @returns {{ label: string, tone: 'success' | 'warning' | 'error', className: string }}
 */
export function describeSiteDomainStatus(row, options = {}) {
	const tonal = options?.variant === 'tonal';
	const status = cleanLower(row?.status);
	if (status === 'active') {
		return {
			label: 'Live',
			tone: 'success',
			className: tonal ? 'preset-tonal-success' : 'bg-success-500 text-surface-950'
		};
	}
	if (status === 'failed') {
		return {
			label: 'Failed',
			tone: 'error',
			className: tonal ? 'preset-tonal-error' : 'bg-error-500 text-surface-950'
		};
	}
	if (cleanLower(row?.source) === 'registered') {
		return {
			label: 'Provisioning',
			tone: 'warning',
			className: tonal ? 'preset-tonal-warning' : 'bg-warning-500 text-surface-950'
		};
	}
	return {
		label: 'DNS needed',
		tone: 'warning',
		className: tonal ? 'preset-tonal-warning' : 'bg-warning-500 text-surface-950'
	};
}

/**
 * @typedef {{
 *   type: string,
 *   host: string,
 *   name: string,
 *   value: string,
 *   reason: string
 * }} SiteDomainDnsRecord
 */

/**
 * @param {any} row
 * @param {{ includeRoutingRecords?: boolean }} [options]
 * @returns {SiteDomainDnsRecord[]}
 */
export function buildSiteDomainDnsRecords(row, options = {}) {
	const includeRoutingRecords = options?.includeRoutingRecords !== false;
	const domain = cleanLower(row?.domain);
	if (!domain || cleanLower(row?.status) === 'active') return [];

	/** @type {SiteDomainDnsRecord[]} */
	const records = [];
	const seen = new Set();

	/**
	 * @param {any} type
	 * @param {any} rawRecordName
	 * @param {any} rawValue
	 * @param {any} [rawReason]
	 */
	const add = (type, rawRecordName, rawValue, rawReason = '') => {
		const normalizedType = cleanText(type).toUpperCase() || 'TXT';
		const normalizedName = trimTrailingDot(rawRecordName || domain);
		const normalizedHost = formatRelativeDnsHost(normalizedName, domain);
		const normalizedValue = trimTrailingDot(rawValue);
		const normalizedReason = cleanText(rawReason);
		const dedupeTarget = includeRoutingRecords ? normalizedHost : normalizedName;
		const key = `${normalizedType}|${dedupeTarget}|${normalizedValue}`;
		if (!normalizedValue || seen.has(key)) return;
		seen.add(key);
		records.push({
			type: normalizedType,
			host: normalizedHost,
			name: normalizedName,
			value: normalizedValue,
			reason: normalizedReason
		});
	};

	const verificationItems = Array.isArray(row?.verification) ? row.verification : [];
	for (const record of verificationItems) {
		add(
			record?.type || 'TXT',
			record?.domain || record?.name || domain,
			record?.value,
			record?.reason
		);
	}

	if (includeRoutingRecords) {
		const config = row?.dns_config && typeof row.dns_config === 'object' ? row.dns_config : {};
		const recommendedIPv4 = Array.isArray(config.recommendedIPv4)
			? [...config.recommendedIPv4]
			: [];
		const recommendedCNAME = Array.isArray(config.recommendedCNAME)
			? [...config.recommendedCNAME]
			: [];
		const ipv4 = recommendedIPv4.sort(
			(left, right) => Number(left?.rank || 999) - Number(right?.rank || 999)
		)[0]?.value?.[0];
		const cname = recommendedCNAME.sort(
			(left, right) => Number(left?.rank || 999) - Number(right?.rank || 999)
		)[0]?.value;
		if (cleanText(config.configuredBy).toUpperCase() === 'CNAME' && cname) {
			add('CNAME', domain, cname, 'Routes this address to the website.');
		} else if (ipv4) {
			add('A', domain, ipv4, 'Routes this address to the website.');
		} else if (cname) {
			add('CNAME', domain, cname, 'Routes this address to the website.');
		}
	}

	return records;
}

/**
 * @param {any[]} [orders]
 * @param {any} [nextOrder]
 * @returns {any[]}
 */
export function mergeDomainOrder(orders = [], nextOrder = null) {
	const current = Array.isArray(orders) ? orders : [];
	if (!nextOrder || typeof nextOrder !== 'object') return [...current];
	return [nextOrder, ...current.filter((item) => item?.id !== nextOrder.id)];
}

/**
 * @param {{
 *   result?: any,
 *   getOrders?: () => any[],
 *   setOrders?: (orders: any[]) => void,
 *   setBanner?: (banner: { tone: 'success' | 'warning' | 'error', message: string }) => void,
 *   refresh?: () => Promise<any>
 * }} [options]
 */
export async function applyDomainOrderUpdate({
	result = null,
	getOrders = () => [],
	setOrders = undefined,
	setBanner = undefined,
	refresh = undefined
} = {}) {
	if (result?.order) {
		const nextOrders = mergeDomainOrder(getOrders(), result.order);
		if (setOrders) {
			setOrders(nextOrders);
		}
		const nextBanner = deriveDomainReturnBanner({
			finalizeResult: result,
			orders: nextOrders
		});
		if (nextBanner && setBanner) {
			setBanner(nextBanner);
		}
	}
	if (refresh) {
		await refresh();
	}
}

/**
 * @param {{
 *   groupSlug?: string,
 *   encodeSlug?: boolean,
 *   domainReturn?: Record<string, any> | null,
 *   href?: string | null,
 *   alwaysRefresh?: boolean,
 *   preserveParams?: Record<string, string | null | undefined>,
 *   onReturnDetected?: () => void,
 *   refresh?: () => Promise<any>,
 *   getOrders?: () => any[],
 *   setBanner?: (banner: { tone: 'success' | 'warning' | 'error', message: string }) => void,
 *   replaceUrl?: (cleanUrl: URL) => any,
 *   fetchImpl?: typeof fetch
 * }} [options]
 */
export async function reconcileDomainOrderReturn({
	groupSlug = '',
	encodeSlug = true,
	domainReturn = null,
	href = undefined,
	alwaysRefresh = false,
	preserveParams = {},
	onReturnDetected = undefined,
	refresh = undefined,
	getOrders = () => [],
	setBanner = undefined,
	replaceUrl = undefined,
	fetchImpl = undefined
} = {}) {
	const resolvedHref =
		href !== undefined
			? cleanText(href)
			: typeof window !== 'undefined'
				? window.location.href
				: '';
	if (!resolvedHref) {
		if (alwaysRefresh && refresh) {
			await refresh();
		}
		return {
			handled: false,
			finalizeResult: null,
			banner: null,
			cleanUrl: null
		};
	}

	const returnParams = parseDomainReturnParams(resolvedHref);
	const shouldHandleReturn = returnParams.hasDomainReturn || Boolean(domainReturn?.openPurchase);
	if (!shouldHandleReturn) {
		if (alwaysRefresh && refresh) {
			await refresh();
		}
		return {
			handled: false,
			finalizeResult: null,
			banner: null,
			cleanUrl: null
		};
	}

	if (onReturnDetected) {
		onReturnDetected();
	}

	/** @type {Record<string, any> | null} */
	let finalizeResult = domainReturn?.finalizeResult || null;
	const runFetch = fetchImpl || fetch;
	if (returnParams.paymentIntentId && !domainReturn?.reconciled) {
		try {
			const slugSegment = formatGroupSlugSegment(groupSlug, encodeSlug);
			const response = await runFetch(
				`/api/groups/${slugSegment}/domains/finalize-payment-intent`,
				{
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ payment_intent_id: returnParams.paymentIntentId })
				}
			);
			const payload = await response.json().catch(() => ({}));
			if (!response.ok) {
				throw new Error(payload?.error || 'Request failed.');
			}
			finalizeResult = payload?.data || null;
		} catch (/** @type {any} */ cause) {
			finalizeResult = {
				ok: false,
				reason: 'reconcile_error',
				error: cause?.message || 'Unable to verify domain payment.'
			};
		}
	}

	if (refresh) {
		await refresh();
	}

	const nextBanner = deriveDomainReturnBanner({
		finalizeResult,
		returnParams: returnParams.hasDomainReturn ? returnParams : domainReturn?.returnParams || null,
		orders: getOrders()
	});
	if (nextBanner && setBanner) {
		setBanner(nextBanner);
	}

	/** @type {URL | null} */
	let cleanUrl = null;
	if (returnParams.hasDomainReturn) {
		cleanUrl = stripDomainReturnQueryParams(resolvedHref, preserveParams);
		if (replaceUrl) {
			await replaceUrl(cleanUrl);
		}
	}

	return {
		handled: true,
		finalizeResult,
		banner: nextBanner,
		cleanUrl
	};
}

/**
 * @param {any} orderItem
 * @param {'retry' | 'refund'} action
 * @param {{
 *   groupSlug?: string,
 *   encodeSlug?: boolean,
 *   confirmImpl?: (message: string) => boolean,
 *   clearFeedback?: () => void,
 *   setBusy?: (busyKey: string) => void,
 *   getOrders?: () => any[],
 *   setOrders?: (orders: any[]) => void,
 *   refresh?: () => Promise<any>,
 *   setBanner?: (banner: { tone: 'success' | 'warning' | 'error', message: string }) => void,
 *   onError?: (message: string) => void,
 *   fetchImpl?: typeof fetch
 * }} [options]
 */
export async function recoverDomainOrder(
	orderItem,
	action,
	{
		groupSlug = '',
		encodeSlug = true,
		confirmImpl = undefined,
		clearFeedback = undefined,
		setBusy = undefined,
		getOrders = () => [],
		setOrders = undefined,
		refresh = undefined,
		setBanner = undefined,
		onError = undefined,
		fetchImpl = undefined
	} = {}
) {
	if (!orderItem?.id) {
		return { ok: false, skipped: true, cancelled: false, result: null };
	}
	const runConfirm = confirmImpl || (typeof confirm === 'function' ? confirm : null);
	if (
		action === 'refund' &&
		runConfirm &&
		!runConfirm(
			`Check registrar status for ${orderItem.domain} and refund the payment if the domain was not purchased?`
		)
	) {
		return { ok: false, skipped: false, cancelled: true, result: null };
	}

	if (clearFeedback) {
		clearFeedback();
	}

	const runFetch = fetchImpl || fetch;
	try {
		if (setBusy) {
			setBusy(`${orderItem.id}:${action}`);
		}
		const slugSegment = formatGroupSlugSegment(groupSlug, encodeSlug);
		const response = await runFetch(
			`/api/groups/${slugSegment}/domains/orders/${encodeURIComponent(orderItem.id)}/recover`,
			{
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ action })
			}
		);
		const payload = await response.json().catch(() => ({}));
		const result = payload?.data || null;
		if (result?.order && setOrders) {
			setOrders(mergeDomainOrder(getOrders(), result.order));
		}
		if (refresh) {
			await refresh();
		}
		if (result) {
			const nextBanner = deriveDomainReturnBanner({
				finalizeResult: result,
				orders: getOrders()
			});
			if (nextBanner && setBanner) {
				setBanner(nextBanner);
			}
		}
		if (!response.ok) {
			throw new Error(payload?.error || result?.error || 'Unable to recover domain order.');
		}
		return { ok: true, skipped: false, cancelled: false, result };
	} catch (/** @type {any} */ cause) {
		const message = cause?.message || 'Unable to recover domain order.';
		if (onError) {
			onError(message);
		}
		return { ok: false, skipped: false, cancelled: false, result: null, error: message };
	} finally {
		if (setBusy) {
			setBusy('');
		}
	}
}

export { DOMAIN_RETURN_QUERY_PARAMS };
