import { error, json } from '@sveltejs/kit';
import {
	ANONYMITY_NOTICE,
	GROUP_TAX_NOTICE,
	MAIN_ORG_TAX_NOTICE,
	resolveDonationPrefill
} from '../donations/constants.js';
import { enforceRateLimit, readJsonBody } from './security.js';

const DEFAULT_RATE_LIMIT = 12;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const DEFAULT_MAX_BODY_BYTES = 16 * 1024;
const DEFAULT_ERROR_LABEL = 'Donation payment intent error';

let donationsModulePromise = null;
let stripeModulePromise = null;

function loadDonationsModule() {
	if (!donationsModulePromise) {
		donationsModulePromise = import('#lib/server/donations').catch((err) => {
			donationsModulePromise = null;
			throw err;
		});
	}
	return donationsModulePromise;
}

function loadStripeModule() {
	if (!stripeModulePromise) {
		stripeModulePromise = import('#lib/server/stripe').catch((err) => {
			stripeModulePromise = null;
			throw err;
		});
	}
	return stripeModulePromise;
}

function assertNonEmptyString(value, name) {
	if (typeof value !== 'string' || !value.trim()) {
		throw new TypeError(`${name} must be a non-empty string.`);
	}
}

function assertPositiveNumber(value, name) {
	if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
		throw new TypeError(`${name} must be a positive finite number.`);
	}
}

/**
 * Load recipient state, Stripe readiness, and query flags shared by
 * `/donate` and `/groups/[slug]/donate`.
 *
 * @param {{
 *   url: URL,
 *   recipientType: 'main' | 'group',
 *   groupSlug?: string,
 *   isAdmin?: boolean,
 *   showManageMain?: boolean,
 *   notFoundOnMissingGroup?: boolean,
 *   taxNotice?: string
 * }} options
 * @param {{
 *   getDonationRecipient?: (args: { recipientType: string, groupSlug: string }) => Promise<any>,
 *   resolveStripePublishableKey?: () => string
 * }} [dependencies]
 */
export async function loadDonationPageData(options, dependencies = {}) {
	const {
		url,
		recipientType,
		groupSlug = '',
		isAdmin = false,
		showManageMain = false,
		notFoundOnMissingGroup = false,
		taxNotice
	} = options;

	const prefill = resolveDonationPrefill(url.searchParams);
	const getDonationRecipient =
		dependencies.getDonationRecipient ?? (await loadDonationsModule()).getDonationRecipient;

	let recipient = null;
	let loadError = '';
	try {
		recipient = await getDonationRecipient({ recipientType, groupSlug });
	} catch (err) {
		if (notFoundOnMissingGroup && err?.message === 'Group not found.') {
			throw error(404, 'Group not found.');
		}
		loadError = err?.message || 'Unable to load donation recipient.';
	}

	if (!recipient && !loadError) {
		loadError = 'Unable to load donation recipient.';
	}

	const donationAccount = recipient?.donationAccount || null;
	const claimed = recipient?.type === 'group' ? Boolean(recipient?.claimed) : true;
	const donationEnabled = Boolean(
		claimed && donationAccount?.stripe_account_id && donationAccount?.charges_enabled === true
	);
	const resolveStripePublishableKey = donationEnabled
		? (dependencies.resolveStripePublishableKey ??
			(await loadStripeModule()).resolveStripePublishableKey)
		: null;
	const publishableKey =
		donationEnabled && resolveStripePublishableKey ? resolveStripePublishableKey() : '';
	const connectedAccountId = donationEnabled
		? String(donationAccount?.stripe_account_id || '').trim()
		: '';

	return {
		loadError,
		groupSlug,
		requestedRecipientType: recipientType,
		prefill,
		publishableKey,
		connectedAccountId,
		recipient: recipient
			? {
					type: recipient.type,
					label: recipient.label,
					group: recipient.group
						? {
								id: recipient.group.id,
								slug: recipient.group.slug,
								name: recipient.group.name,
								is_published: recipient.group.is_published !== false
							}
						: null,
					donationEnabled,
					claimed,
					accountConnected: Boolean(donationAccount?.stripe_account_id),
					accountReady: donationAccount?.charges_enabled === true,
					accountEmail: donationAccount?.stripe_account_email || '',
					connectedAt: donationAccount?.connected_at || null
				}
			: null,
		taxNotice:
			taxNotice ??
			((recipient?.type ?? recipientType) === 'group' ? GROUP_TAX_NOTICE : MAIN_ORG_TAX_NOTICE),
		anonymityNotice: ANONYMITY_NOTICE,
		canceled: url.searchParams.get('canceled') === '1',
		stripeStatus: url.searchParams.get('stripe') || '',
		stripeReason: url.searchParams.get('reason') || '',
		showManageMain: Boolean(showManageMain),
		isAdmin: Boolean(isAdmin)
	};
}

/**
 * Create a SvelteKit POST handler for donation payment intent endpoints.
 *
 * @param {{
 *   rateLimitName: string,
 *   limit?: number,
 *   windowMs?: number,
 *   maxBodyBytes?: number,
 *   errorLabel?: string,
 *   resolveRecipient?: (event: any, payload: Record<string, any>) => { recipientType?: any, groupSlug?: any }
 * }} options
 * @param {{
 *   enforceRateLimit?: typeof enforceRateLimit,
 *   readJsonBody?: typeof readJsonBody,
 *   createDonationPaymentIntent?: (args: Record<string, any>) => Promise<any>,
 *   getStripePublishableKey?: () => string,
 *   logger?: Pick<Console, 'error'>
 * }} [dependencies]
 */
export function createDonationPaymentIntentHandler(options, dependencies = {}) {
	if (!options || typeof options !== 'object' || Array.isArray(options)) {
		throw new TypeError('Donation payment intent handler options object is required.');
	}

	const {
		rateLimitName,
		limit = DEFAULT_RATE_LIMIT,
		windowMs = DEFAULT_RATE_LIMIT_WINDOW_MS,
		maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
		errorLabel = DEFAULT_ERROR_LABEL,
		resolveRecipient = (_event, payload) => ({
			recipientType: payload?.recipient,
			groupSlug: payload?.group
		})
	} = options;

	assertNonEmptyString(rateLimitName, 'rateLimitName');
	assertPositiveNumber(limit, 'limit');
	assertPositiveNumber(windowMs, 'windowMs');
	assertPositiveNumber(maxBodyBytes, 'maxBodyBytes');
	assertNonEmptyString(errorLabel, 'errorLabel');

	if (typeof resolveRecipient !== 'function') {
		throw new TypeError('resolveRecipient must be a function.');
	}

	const rateLimitFn = dependencies.enforceRateLimit ?? enforceRateLimit;
	const readJsonBodyFn = dependencies.readJsonBody ?? readJsonBody;
	const logger = dependencies.logger ?? console;

	return async (event) => {
		const limited = rateLimitFn(event, {
			name: rateLimitName,
			limit,
			windowMs
		});
		if (limited) return limited;

		const parsedBody = await readJsonBodyFn(event.request, { maxBytes: maxBodyBytes });
		if (!parsedBody.ok) {
			return json({ error: parsedBody.error }, { status: parsedBody.status });
		}

		const payload = parsedBody.value;
		if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
			return json({ error: 'Invalid JSON payload.' }, { status: 400 });
		}

		let groupSlug = null;
		try {
			const resolved = resolveRecipient(event, payload) || {};
			const recipientType = resolved.recipientType;
			groupSlug = resolved.groupSlug ?? null;

			const createDonationPaymentIntent =
				dependencies.createDonationPaymentIntent ??
				(await loadDonationsModule()).createDonationPaymentIntent;
			const getStripePublishableKey =
				dependencies.getStripePublishableKey ?? (await loadStripeModule()).getStripePublishableKey;

			const result = await createDonationPaymentIntent({
				requestUrl: event.url,
				recipientType,
				groupSlug,
				amount: payload?.amount,
				donorName: payload?.donorName,
				donorEmail: payload?.donorEmail,
				donorMessage: payload?.donorMessage,
				requestAnonymity: payload?.requestAnonymity === true
			});

			if (!result?.ok) {
				return json(
					{ error: result?.error || 'Failed to create payment intent.' },
					{ status: result?.status || 400 }
				);
			}

			return json({
				ok: true,
				clientSecret: result.clientSecret,
				paymentIntentId: result.paymentIntentId,
				connectedAccountId: result.connectedAccountId,
				returnUrl: result.returnUrl,
				publishableKey: getStripePublishableKey()
			});
		} catch (err) {
			logger.error(errorLabel, {
				groupSlug: groupSlug || null,
				message: err?.message || 'unknown_error'
			});
			return json({ error: 'Failed to create payment intent.' }, { status: 500 });
		}
	};
}
