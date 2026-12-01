import { sendServerEmail as sendEmail } from '#lib/server/email';
import {
	ANONYMITY_NOTICE,
	GROUP_TAX_NOTICE,
	MAIN_ORG_DONATION_ACCOUNT_ID,
	MAIN_ORG_TAX_NOTICE
} from '#lib/donations/constants';
import {
	createRequestSupabaseClient,
	createServiceSupabaseClient
} from '#lib/server/supabaseClient';
import { resolveVerifiedSession } from '#lib/server/session';
import {
	createSignedConnectState,
	getStripeClient,
	resolvePublicBaseUrl,
	verifySignedConnectState
} from '#lib/server/stripe';
import { postDonationToGroupAccounting } from '#lib/server/groupAccounting';
import {
	appendConnectStatusParams,
	buildConnectReturnPath,
	getGroupStripeBillingGuard,
	sanitizeGroupConnectReturnPath
} from '#lib/server/groupStripeConnection.js';
import { invalidateGroupSnapshotCache } from '#lib/server/groupSnapshots';
import { timingSafeStringEqual } from '#lib/server/security';

function normalizeEmail(value) {
	if (!value || typeof value !== 'string') return '';
	const trimmed = value.trim().toLowerCase();
	return /^\S+@\S+\.\S+$/.test(trimmed) ? trimmed : '';
}

function cleanText(value, maxLength = 0) {
	if (value === null || value === undefined) return '';
	const trimmed = String(value).trim();
	if (!maxLength) return trimmed;
	return trimmed.slice(0, maxLength);
}

function normalizeAmountToCents(value) {
	const amount = Number(value);
	if (!Number.isFinite(amount)) return null;
	const cents = Math.round(amount * 100);
	if (cents < 100 || cents > 2500000) return null;
	return cents;
}

function formatCents(cents, currency = 'usd') {
	const amount = Number(cents || 0) / 100;
	try {
		return new Intl.NumberFormat('en-US', {
			style: 'currency',
			currency: currency.toUpperCase()
		}).format(amount);
	} catch {
		return `$${amount.toFixed(2)}`;
	}
}

function buildDonatePathForRecipient(recipient, search = '') {
	const query = String(search || '').trim();
	if (recipient?.type === 'group' && recipient?.group?.slug) {
		return `/groups/${encodeURIComponent(recipient.group.slug)}/donate${query ? `?${query}` : ''}`;
	}
	return `/donate${query ? `?${query}` : ''}`;
}

function buildDonateSuccessPathForRecipient(recipient) {
	if (recipient?.type === 'group' && recipient?.group?.slug) {
		return `/donate/success?group=${encodeURIComponent(recipient.group.slug)}`;
	}
	return '/donate/success';
}

export function buildGroupDonationAccountId(groupId) {
	return `group:${groupId}`;
}

async function getAuthContext(cookies) {
	const { accessToken, user } = await resolveVerifiedSession(cookies);
	const userId = user?.id ?? null;
	if (!accessToken || !userId) return null;

	const supabase = createRequestSupabaseClient(accessToken);
	let isAdmin = false;
	try {
		const { data: profile } = await supabase
			.from('profiles')
			.select('admin')
			.eq('user_id', userId)
			.maybeSingle();
		isAdmin = profile?.admin === true;
	} catch {
		isAdmin = false;
	}

	return { accessToken, userId, supabase, isAdmin };
}

export async function requireMainDonationManager(cookies) {
	const auth = await getAuthContext(cookies);
	if (!auth)
		return { ok: /** @type {const} */ (false), status: 401, error: 'Authentication required.' };
	if (!auth.isAdmin)
		return { ok: /** @type {const} */ (false), status: 403, error: 'Admin access required.' };
	return { ok: /** @type {const} */ (true), ...auth };
}

export async function requireGroupDonationManager(cookies, groupSlug) {
	const auth = await getAuthContext(cookies);
	if (!auth)
		return { ok: /** @type {const} */ (false), status: 401, error: 'Authentication required.' };
	const slug = cleanText(groupSlug);
	if (!slug)
		return { ok: /** @type {const} */ (false), status: 400, error: 'Group slug is required.' };

	const { data: group, error: groupError } = await auth.supabase
		.from('groups')
		.select('id,slug,name')
		.eq('slug', slug)
		.maybeSingle();
	if (groupError)
		return { ok: /** @type {const} */ (false), status: 500, error: groupError.message };
	if (!group) return { ok: /** @type {const} */ (false), status: 404, error: 'Group not found.' };

	if (!auth.isAdmin) {
		const { data: ownerRows, error: ownerError } = await auth.supabase
			.from('group_members')
			.select('user_id')
			.eq('group_id', group.id)
			.eq('role', 'owner')
			.eq('user_id', auth.userId)
			.limit(1);
		if (ownerError)
			return { ok: /** @type {const} */ (false), status: 500, error: ownerError.message };
		if (!ownerRows || ownerRows.length === 0) {
			return {
				ok: /** @type {const} */ (false),
				status: 403,
				error: 'You do not have permission to manage this group.'
			};
		}
	}

	return { ok: /** @type {const} */ (true), ...auth, group };
}

export { appendConnectStatusParams, sanitizeGroupConnectReturnPath };

export function createConnectStateToken(target, userId) {
	const isGroup = target?.type === 'group';
	const slug = isGroup ? target?.slug || null : null;
	const returnTo = isGroup ? sanitizeGroupConnectReturnPath(slug, target?.returnTo) || null : null;
	return createSignedConnectState({
		type: isGroup ? 'group' : 'main',
		slug,
		returnTo,
		userId
	});
}

export function parseConnectStateToken(stateToken) {
	return verifySignedConnectState(stateToken);
}

async function getServiceSupabase() {
	const supabase = createServiceSupabaseClient();
	if (!supabase) {
		throw new Error('SUPABASE_SERVICE_ROLE_KEY is not configured.');
	}
	return supabase;
}

export async function upsertDonationAccountForMain(stripeAccount) {
	const supabase = await getServiceSupabase();
	const accountId = cleanText(stripeAccount?.id);
	if (!accountId) throw new Error('Stripe account id is required.');

	const { error } = await supabase.from('donation_accounts').upsert(
		{
			id: MAIN_ORG_DONATION_ACCOUNT_ID,
			recipient_type: 'organization',
			group_id: null,
			display_name: '3 Feet Please',
			stripe_account_id: accountId,
			stripe_account_email: stripeAccount?.email || null,
			charges_enabled: stripeAccount?.charges_enabled === true,
			payouts_enabled: stripeAccount?.payouts_enabled === true,
			connected_at: new Date().toISOString(),
			updated_at: new Date().toISOString()
		},
		{ onConflict: 'id' }
	);
	if (error) throw new Error(error.message);
}

export async function upsertDonationAccountForGroup(group, stripeAccount) {
	const supabase = await getServiceSupabase();
	const accountId = cleanText(stripeAccount?.id);
	if (!accountId) throw new Error('Stripe account id is required.');
	if (!group?.id) throw new Error('Group is required.');

	const { error } = await supabase.from('donation_accounts').upsert(
		{
			id: buildGroupDonationAccountId(group.id),
			recipient_type: 'group',
			group_id: group.id,
			display_name: group.name,
			stripe_account_id: accountId,
			stripe_account_email: stripeAccount?.email || null,
			charges_enabled: stripeAccount?.charges_enabled === true,
			payouts_enabled: stripeAccount?.payouts_enabled === true,
			connected_at: new Date().toISOString(),
			updated_at: new Date().toISOString()
		},
		{ onConflict: 'id' }
	);
	if (error) throw new Error(error.message);
	invalidateGroupSnapshotCache({ groupId: group.id, slug: group.slug });
}

export async function checkGroupStripeDisconnectAllowed(group, supabaseOverride = null) {
	const supabase = supabaseOverride || (await getServiceSupabase());
	return getGroupStripeBillingGuard(supabase, group?.id, group?.slug || '');
}

export async function clearDonationAccountConnection(accountId) {
	const supabase = await getServiceSupabase();
	const cleaned = cleanText(accountId);
	if (!cleaned) throw new Error('Donation account id is required.');

	const { error } = await supabase
		.from('donation_accounts')
		.update({
			stripe_account_id: null,
			stripe_account_email: null,
			charges_enabled: false,
			payouts_enabled: false,
			connected_at: null,
			updated_at: new Date().toISOString()
		})
		.eq('id', cleaned);
	if (error) throw new Error(error.message);
	if (cleaned.startsWith('group:')) {
		invalidateGroupSnapshotCache({ groupId: cleaned.slice('group:'.length) });
	}
}

export async function getDonationRecipient({ recipientType, groupSlug }) {
	const supabase = await getServiceSupabase();
	const target = recipientType === 'group' ? 'group' : 'main';

	if (target === 'main') {
		const { data: donationAccount, error: accountError } = await supabase
			.from('donation_accounts')
			.select('*')
			.eq('id', MAIN_ORG_DONATION_ACCOUNT_ID)
			.maybeSingle();
		if (accountError) throw new Error(accountError.message);
		return {
			type: 'main',
			label: '3 Feet Please',
			group: null,
			donationAccount
		};
	}

	const slug = cleanText(groupSlug);
	if (!slug) throw new Error('Group slug is required.');

	const { data: group, error: groupError } = await supabase
		.from('groups')
		.select('id,slug,name,public_contact_email,is_published')
		.eq('slug', slug)
		.maybeSingle();
	if (groupError) throw new Error(groupError.message);
	if (!group) throw new Error('Group not found.');

	const { count: ownerCount, error: ownerError } = await supabase
		.from('group_members')
		.select('user_id', { count: 'exact', head: true })
		.eq('group_id', group.id)
		.eq('role', 'owner');
	if (ownerError) throw new Error(ownerError.message);

	const { data: donationAccount, error: accountError } = await supabase
		.from('donation_accounts')
		.select('*')
		.eq('group_id', group.id)
		.maybeSingle();
	if (accountError) throw new Error(accountError.message);

	return {
		type: 'group',
		label: group.name,
		group,
		claimed: (ownerCount ?? 0) > 0,
		donationAccount
	};
}

export async function createDonationCheckout({
	requestUrl,
	recipientType,
	groupSlug,
	amount,
	donorName,
	donorEmail,
	donorMessage,
	requestAnonymity
}) {
	const amountCents = normalizeAmountToCents(amount);
	if (!amountCents) {
		return { ok: false, status: 400, error: 'Donation amount must be between $1 and $25,000.' };
	}

	const normalizedDonorName = cleanText(donorName, 120);
	const normalizedDonorEmail = normalizeEmail(donorEmail);
	const normalizedMessage = cleanText(donorMessage, 1000);
	const wantsAnonymity = requestAnonymity === true;
	if (!normalizedDonorEmail) {
		return {
			ok: false,
			status: 400,
			error: 'A valid donor email is required so we can send your confirmation.'
		};
	}

	let recipient;
	try {
		recipient = await getDonationRecipient({ recipientType, groupSlug });
	} catch (error) {
		if (error?.message === 'Group not found.') {
			return { ok: false, status: 404, error: 'Group not found.' };
		}
		throw error;
	}
	if (recipient.type === 'group' && !recipient.claimed) {
		return { ok: false, status: 400, error: 'This group has not been claimed yet.' };
	}

	const donationAccount = recipient.donationAccount;
	if (!donationAccount?.stripe_account_id) {
		return { ok: false, status: 409, error: 'This recipient has not connected Stripe yet.' };
	}
	if (!donationAccount?.charges_enabled) {
		return {
			ok: false,
			status: 409,
			error: 'Stripe account is connected but not ready to accept charges yet.'
		};
	}

	const baseUrl = resolvePublicBaseUrl(requestUrl);
	if (!baseUrl) {
		return { ok: false, status: 500, error: 'PUBLIC_URL_BASE is not configured.' };
	}

	const stripe = getStripeClient();
	const cancelPath = buildDonatePathForRecipient(recipient, 'canceled=1');
	const successPath = buildDonateSuccessPathForRecipient(recipient);
	const successDelimiter = successPath.includes('?') ? '&' : '?';

	const session = await stripe.checkout.sessions.create(
		{
			mode: 'payment',
			submit_type: 'donate',
			customer_email: normalizedDonorEmail,
			success_url: `${baseUrl}${successPath}${successDelimiter}session_id={CHECKOUT_SESSION_ID}`,
			cancel_url: `${baseUrl}${cancelPath}`,
			line_items: [
				{
					quantity: 1,
					price_data: {
						currency: 'usd',
						unit_amount: amountCents,
						product_data: {
							name: `Donation to ${recipient.label}`,
							description:
								recipient.type === 'main'
									? '501(c)(3) charitable donation'
									: 'Community support donation'
						}
					}
				}
			],
			metadata: {
				recipient_type: recipient.type,
				recipient_slug: recipient.group?.slug || '',
				recipient_name: recipient.label,
				donor_name: normalizedDonorName,
				donor_email: normalizedDonorEmail,
				request_anonymity: wantsAnonymity ? '1' : '0'
			},
			payment_intent_data: {
				metadata: {
					recipient_type: recipient.type,
					recipient_slug: recipient.group?.slug || '',
					request_anonymity: wantsAnonymity ? '1' : '0'
				}
			}
		},
		{ stripeAccount: donationAccount.stripe_account_id }
	);

	const supabase = await getServiceSupabase();
	const { error: insertError } = await supabase.from('donations').insert({
		stripe_checkout_session_id: session.id,
		donation_account_id: donationAccount.id,
		recipient_type: recipient.type === 'group' ? 'group' : 'organization',
		recipient_group_id: recipient.group?.id || null,
		recipient_display_name: recipient.label,
		recipient_contact_email:
			recipient.type === 'group'
				? normalizeEmail(recipient.group?.public_contact_email) || null
				: null,
		connected_account_id: donationAccount.stripe_account_id,
		amount_total_cents: amountCents,
		currency: 'usd',
		donor_name: normalizedDonorName || null,
		donor_email: normalizedDonorEmail || null,
		donor_message: normalizedMessage || null,
		donor_requested_anonymity: wantsAnonymity,
		status: 'pending',
		updated_at: new Date().toISOString()
	});
	if (insertError) {
		return { ok: false, status: 500, error: insertError.message };
	}

	return { ok: true, checkoutUrl: session.url };
}

const PAYMENT_UPDATE_ABORTED = Symbol('PAYMENT_UPDATE_ABORTED');
const INTENT_REVISION_TTL_MS = 30 * 60 * 1000;
const MAX_TRACKED_INTENT_REVISIONS = 5_000;

/** @type {Map<string, Promise<unknown>>} */
const paymentIntentUpdateLocks = new Map();
/** @type {Map<string, { revision: number, expiresAt: number }>} */
const paymentIntentLatestRevisions = new Map();
let nextIntentRevisionSweepAt = 0;

function parsePaymentIntentRevision(value) {
	if (value === undefined || value === null) {
		return { ok: true, value: null };
	}
	if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1) {
		return { ok: true, value };
	}
	return { ok: false, value: null };
}

function getTrackedIntentRevision(paymentIntentId, now = Date.now()) {
	const entry = paymentIntentLatestRevisions.get(paymentIntentId);
	if (!entry) return 0;
	if (entry.expiresAt <= now) {
		paymentIntentLatestRevisions.delete(paymentIntentId);
		return 0;
	}
	return entry.revision;
}

function recordTrackedIntentRevision(paymentIntentId, revision, now = Date.now()) {
	if (!Number.isSafeInteger(revision) || revision < 0) return;
	const existing = getTrackedIntentRevision(paymentIntentId, now);
	const nextRevision = Math.max(existing, revision);
	paymentIntentLatestRevisions.delete(paymentIntentId);
	paymentIntentLatestRevisions.set(paymentIntentId, {
		revision: nextRevision,
		expiresAt: now + INTENT_REVISION_TTL_MS
	});
	if (now >= nextIntentRevisionSweepAt) {
		nextIntentRevisionSweepAt = now + 60_000;
		for (const [key, entry] of paymentIntentLatestRevisions) {
			if (entry.expiresAt <= now) {
				paymentIntentLatestRevisions.delete(key);
			}
		}
	}
	while (paymentIntentLatestRevisions.size > MAX_TRACKED_INTENT_REVISIONS) {
		const oldestKey = paymentIntentLatestRevisions.keys().next().value;
		if (oldestKey === undefined) break;
		paymentIntentLatestRevisions.delete(oldestKey);
	}
}

/**
 * @template T
 * @param {PromiseLike<T>} promise
 * @param {AbortSignal | null | undefined} signal
 * @returns {Promise<T>}
 */
function raceUntilAborted(promise, signal) {
	if (!signal) {
		return Promise.resolve(promise);
	}
	if (signal.aborted) {
		return Promise.reject(PAYMENT_UPDATE_ABORTED);
	}
	return new Promise((resolvePromise, rejectPromise) => {
		const onAbort = () => {
			rejectPromise(PAYMENT_UPDATE_ABORTED);
		};
		signal.addEventListener('abort', onAbort, { once: true });
		Promise.resolve(promise).then(
			(value) => {
				signal.removeEventListener('abort', onAbort);
				resolvePromise(value);
			},
			(error) => {
				signal.removeEventListener('abort', onAbort);
				rejectPromise(error);
			}
		);
	});
}

/**
 * Serialize mutations per Stripe PaymentIntent ID so an in-flight or aborted
 * update can never race with or overwrite a newer retry. Waiting in the queue
 * aborts immediately if the caller's request disconnects before acquiring the
 * lock.
 *
 * @template T
 * @param {string} paymentIntentId
 * @param {AbortSignal | null | undefined} signal
 * @param {() => Promise<T>} task
 * @returns {Promise<T>}
 */
async function withPaymentIntentUpdateLock(paymentIntentId, signal, task) {
	if (signal?.aborted) {
		throw PAYMENT_UPDATE_ABORTED;
	}
	const previous = paymentIntentUpdateLocks.get(paymentIntentId) ?? Promise.resolve();
	/** @type {() => void} */
	let releaseLock = () => {};
	const currentGate = new Promise((resolveGate) => {
		releaseLock = () => resolveGate(undefined);
	});
	const tail = previous.catch(() => undefined).then(() => currentGate);
	paymentIntentUpdateLocks.set(paymentIntentId, tail);
	void tail.finally(() => {
		if (paymentIntentUpdateLocks.get(paymentIntentId) === tail) {
			paymentIntentUpdateLocks.delete(paymentIntentId);
		}
	});

	try {
		await raceUntilAborted(
			previous.catch(() => undefined),
			signal
		);
		if (signal?.aborted) {
			throw PAYMENT_UPDATE_ABORTED;
		}
		return await task();
	} finally {
		releaseLock();
	}
}

export async function createDonationPaymentIntent({
	requestUrl,
	recipientType,
	groupSlug,
	amount,
	donorName,
	donorEmail,
	donorMessage,
	requestAnonymity
}) {
	const amountCents = normalizeAmountToCents(amount);
	if (!amountCents) {
		return { ok: false, status: 400, error: 'Donation amount must be between $1 and $25,000.' };
	}

	const normalizedDonorName = cleanText(donorName, 120);
	const normalizedDonorEmail = normalizeEmail(donorEmail);
	const normalizedMessage = cleanText(donorMessage, 1000);
	const wantsAnonymity = requestAnonymity === true;
	if (!normalizedDonorEmail) {
		return {
			ok: false,
			status: 400,
			error: 'A valid donor email is required so we can send your confirmation.'
		};
	}

	let recipient;
	try {
		recipient = await getDonationRecipient({ recipientType, groupSlug });
	} catch (error) {
		if (error?.message === 'Group not found.') {
			return { ok: false, status: 404, error: 'Group not found.' };
		}
		throw error;
	}
	if (recipient.type === 'group' && !recipient.claimed) {
		return { ok: false, status: 400, error: 'This group has not been claimed yet.' };
	}

	const donationAccount = recipient.donationAccount;
	if (!donationAccount?.stripe_account_id) {
		return { ok: false, status: 409, error: 'This recipient has not connected Stripe yet.' };
	}
	if (!donationAccount?.charges_enabled) {
		return {
			ok: false,
			status: 409,
			error: 'Stripe account is connected but not ready to accept charges yet.'
		};
	}

	const baseUrl = resolvePublicBaseUrl(requestUrl);
	if (!baseUrl) {
		return { ok: false, status: 500, error: 'PUBLIC_URL_BASE is not configured.' };
	}

	const stripe = getStripeClient();
	const paymentIntent = await stripe.paymentIntents.create(
		{
			amount: amountCents,
			currency: 'usd',
			automatic_payment_methods: { enabled: true },
			description: `Donation to ${recipient.label}`,
			receipt_email: normalizedDonorEmail || undefined,
			metadata: {
				recipient_type: recipient.type,
				recipient_slug: recipient.group?.slug || '',
				recipient_name: recipient.label,
				donor_name: normalizedDonorName,
				donor_email: normalizedDonorEmail,
				donor_message: normalizedMessage,
				request_anonymity: wantsAnonymity ? '1' : '0',
				update_revision: '0'
			}
		},
		{ stripeAccount: donationAccount.stripe_account_id }
	);

	if (!paymentIntent?.id || !paymentIntent?.client_secret) {
		return { ok: false, status: 502, error: 'Stripe did not return a payment intent.' };
	}
	recordTrackedIntentRevision(paymentIntent.id, 0);

	const supabase = await getServiceSupabase();
	const { error: insertError } = await supabase.from('donations').insert({
		stripe_checkout_session_id: null,
		stripe_payment_intent_id: paymentIntent.id,
		donation_account_id: donationAccount.id,
		recipient_type: recipient.type === 'group' ? 'group' : 'organization',
		recipient_group_id: recipient.group?.id || null,
		recipient_display_name: recipient.label,
		recipient_contact_email:
			recipient.type === 'group'
				? normalizeEmail(recipient.group?.public_contact_email) || null
				: null,
		connected_account_id: donationAccount.stripe_account_id,
		amount_total_cents: amountCents,
		currency: 'usd',
		donor_name: normalizedDonorName || null,
		donor_email: normalizedDonorEmail || null,
		donor_message: normalizedMessage || null,
		donor_requested_anonymity: wantsAnonymity,
		status: 'pending',
		updated_at: new Date().toISOString()
	});
	if (insertError) {
		return { ok: false, status: 500, error: insertError.message };
	}

	return {
		ok: true,
		clientSecret: paymentIntent.client_secret,
		paymentIntentId: paymentIntent.id,
		connectedAccountId: donationAccount.stripe_account_id,
		returnUrl: `${baseUrl}${buildDonateSuccessPathForRecipient(recipient)}`
	};
}

export async function updateDonationPaymentIntent({
	paymentIntentId,
	clientSecret,
	revision = undefined,
	amount,
	donorName,
	donorEmail,
	donorMessage,
	requestAnonymity,
	signal = /** @type {AbortSignal | null} */ (null),
	supabaseClient = /** @type {any} */ (null),
	stripeClient = /** @type {any} */ (null)
}) {
	const cleanedPaymentIntentId = cleanText(paymentIntentId, 255);
	if (!cleanedPaymentIntentId) {
		return { ok: false, status: 400, error: 'Missing payment intent id.' };
	}

	const parsedRevision = parsePaymentIntentRevision(revision);
	if (!parsedRevision.ok) {
		return { ok: false, status: 400, error: 'Invalid payment update revision.' };
	}

	const amountCents = normalizeAmountToCents(amount);
	if (!amountCents) {
		return { ok: false, status: 400, error: 'Donation amount must be between $1 and $25,000.' };
	}

	const normalizedDonorName = cleanText(donorName, 120);
	const normalizedDonorEmail = normalizeEmail(donorEmail);
	const normalizedMessage = cleanText(donorMessage, 1000);
	const wantsAnonymity = requestAnonymity === true;
	if (!normalizedDonorEmail) {
		return {
			ok: false,
			status: 400,
			error: 'A valid donor email is required so we can send your confirmation.'
		};
	}

	const canceledResult = () => ({
		ok: /** @type {const} */ (false),
		status: 499,
		aborted: true,
		error: 'Payment update canceled.'
	});

	if (signal?.aborted) {
		return canceledResult();
	}

	try {
		return await withPaymentIntentUpdateLock(cleanedPaymentIntentId, signal, async () => {
			if (signal?.aborted) {
				return canceledResult();
			}

			const supabase = supabaseClient || (await raceUntilAborted(getServiceSupabase(), signal));
			const { data: donationRow, error: donationError } = await raceUntilAborted(
				supabase
					.from('donations')
					.select('*')
					.eq('stripe_payment_intent_id', cleanedPaymentIntentId)
					.maybeSingle(),
				signal
			);
			if (signal?.aborted) return canceledResult();
			if (donationError) return { ok: false, status: 500, error: donationError.message };
			if (!donationRow) return { ok: false, status: 404, error: 'Donation record not found.' };
			if (donationRow.status === 'paid') {
				return { ok: false, status: 409, error: 'This donation has already been completed.' };
			}

			const stripe = stripeClient || getStripeClient();
			let paymentIntent;
			try {
				paymentIntent = await raceUntilAborted(
					stripe.paymentIntents.retrieve(
						cleanedPaymentIntentId,
						{},
						{ stripeAccount: donationRow.connected_account_id }
					),
					signal
				);
			} catch (error) {
				if (error === PAYMENT_UPDATE_ABORTED || signal?.aborted) {
					return canceledResult();
				}
				return {
					ok: false,
					status: 502,
					error: error?.message || 'Unable to update Stripe payment.'
				};
			}

			if (signal?.aborted) {
				return canceledResult();
			}
			if (
				!paymentIntent?.client_secret ||
				!timingSafeStringEqual(clientSecret, paymentIntent.client_secret)
			) {
				return { ok: false, status: 403, error: 'Payment authorization failed.' };
			}
			if (paymentIntent.status === 'succeeded' || paymentIntent.status === 'processing') {
				return { ok: false, status: 409, error: 'This donation has already been completed.' };
			}
			if (paymentIntent.status === 'canceled') {
				return { ok: false, status: 409, error: 'This payment session has been canceled.' };
			}

			const rawStripeRevision = Number.parseInt(
				String(paymentIntent.metadata?.update_revision ?? '0'),
				10
			);
			const stripeRevision =
				Number.isSafeInteger(rawStripeRevision) && rawStripeRevision >= 0 ? rawStripeRevision : 0;
			const currentRevision = Math.max(
				stripeRevision,
				getTrackedIntentRevision(cleanedPaymentIntentId)
			);
			if (parsedRevision.value === null) {
				if (currentRevision > 0) {
					return {
						ok: false,
						status: 400,
						error: 'Missing payment update revision.'
					};
				}
			} else if (parsedRevision.value <= currentRevision) {
				return {
					ok: false,
					status: 409,
					error: 'Stale payment intent update superseded by a newer revision.'
				};
			}
			const nextRevision = parsedRevision.value !== null ? parsedRevision.value : 0;

			if (signal?.aborted) {
				return canceledResult();
			}

			// Once stripe.paymentIntents.update is dispatched, hold the per-intent lock
			// until both Stripe and the donations row settle so any queued retry runs
			// strictly afterward and can never be overwritten by an earlier request.
			try {
				await stripe.paymentIntents.update(
					cleanedPaymentIntentId,
					{
						amount: amountCents,
						receipt_email: normalizedDonorEmail || undefined,
						description: `Donation to ${donationRow.recipient_display_name}`,
						metadata: {
							...(paymentIntent.metadata || {}),
							recipient_type: donationRow.recipient_type === 'group' ? 'group' : 'organization',
							recipient_name: donationRow.recipient_display_name,
							donor_name: normalizedDonorName,
							donor_email: normalizedDonorEmail,
							donor_message: normalizedMessage,
							request_anonymity: wantsAnonymity ? '1' : '0',
							update_revision: String(nextRevision)
						}
					},
					{ stripeAccount: donationRow.connected_account_id }
				);
			} catch (error) {
				return {
					ok: false,
					status: 502,
					error: error?.message || 'Unable to update Stripe payment.'
				};
			}

			recordTrackedIntentRevision(cleanedPaymentIntentId, nextRevision);

			const { error: updateError } = await supabase
				.from('donations')
				.update({
					amount_total_cents: amountCents,
					donor_name: normalizedDonorName || null,
					donor_email: normalizedDonorEmail || null,
					donor_message: normalizedMessage || null,
					donor_requested_anonymity: wantsAnonymity,
					updated_at: new Date().toISOString()
				})
				.eq('id', donationRow.id);
			if (updateError) return { ok: false, status: 500, error: updateError.message };

			if (signal?.aborted) {
				return canceledResult();
			}

			return { ok: true, amountCents, revision: nextRevision };
		});
	} catch (error) {
		if (error === PAYMENT_UPDATE_ABORTED || signal?.aborted) {
			return canceledResult();
		}
		throw error;
	}
}

async function resolveGroupOwnerEmails(supabase, groupId) {
	const { data: ownerRows, error: ownerError } = await supabase
		.from('group_members')
		.select('user_id')
		.eq('group_id', groupId)
		.eq('role', 'owner');
	if (ownerError || !ownerRows?.length) return [];

	const ownerIds = ownerRows.map((row) => row.user_id).filter(Boolean);
	if (!ownerIds.length) return [];

	const { data: profileRows, error: profileError } = await supabase
		.from('profiles')
		.select('email')
		.in('user_id', ownerIds);
	if (profileError || !profileRows?.length) return [];

	return Array.from(new Set(profileRows.map((row) => normalizeEmail(row.email)).filter(Boolean)));
}

async function resolveRecipientEmails(supabase, donationRow) {
	if (donationRow.recipient_type === 'organization') {
		const { data: adminRows, error: adminError } = await supabase
			.from('profiles')
			.select('email')
			.eq('admin', true);
		if (adminError || !adminRows?.length) return [];
		return Array.from(new Set(adminRows.map((row) => normalizeEmail(row.email)).filter(Boolean)));
	}

	const emails = [];
	const publicEmail = normalizeEmail(donationRow.recipient_contact_email);
	if (publicEmail) emails.push(publicEmail);
	if (emails.length) return emails;
	if (!donationRow.recipient_group_id) return [];
	return resolveGroupOwnerEmails(supabase, donationRow.recipient_group_id);
}

function buildDonorEmailContent(donationRow) {
	const amount = formatCents(donationRow.amount_total_cents, donationRow.currency);
	const taxNotice =
		donationRow.recipient_type === 'organization' ? MAIN_ORG_TAX_NOTICE : GROUP_TAX_NOTICE;
	const htmlParts = [
		`Thanks for your donation to <strong>${donationRow.recipient_display_name}</strong>.`,
		`<strong>Amount:</strong> ${amount}`,
		taxNotice
	];
	if (donationRow.donor_requested_anonymity)
		htmlParts.push(`<strong>Anonymity request:</strong> ${ANONYMITY_NOTICE}`);
	if (donationRow.donor_message)
		htmlParts.push(`<strong>Your message:</strong><br />${donationRow.donor_message}`);

	return {
		subject: `Donation confirmation: ${donationRow.recipient_display_name}`,
		html: htmlParts.map((section) => `<p>${section}</p>`).join(''),
		text: [
			`Thanks for your donation to ${donationRow.recipient_display_name}.`,
			`Amount: ${amount}`,
			'',
			taxNotice,
			donationRow.donor_requested_anonymity ? `\nAnonymity request: ${ANONYMITY_NOTICE}` : '',
			donationRow.donor_message ? `\nYour message: ${donationRow.donor_message}` : ''
		]
			.filter(Boolean)
			.join('\n')
	};
}

function buildRecipientEmailContent(donationRow) {
	const amount = formatCents(donationRow.amount_total_cents, donationRow.currency);
	const donorLabel = donationRow.donor_requested_anonymity
		? 'Anonymous donor (privacy requested)'
		: donationRow.donor_name || donationRow.donor_email || 'Unnamed donor';
	const donorEmailLine =
		!donationRow.donor_requested_anonymity && donationRow.donor_email
			? `<p><strong>Donor email:</strong> ${donationRow.donor_email}</p>`
			: '';
	const donorMessageLine = donationRow.donor_message
		? `<p><strong>Donor message:</strong><br />${donationRow.donor_message}</p>`
		: '';
	const anonymityLine = donationRow.donor_requested_anonymity
		? `<p><strong>Anonymity request:</strong> ${ANONYMITY_NOTICE}</p>`
		: '';

	return {
		subject: `New donation received: ${donationRow.recipient_display_name}`,
		html: `<p>Your organization received a new donation.</p><p><strong>Amount:</strong> ${amount}</p><p><strong>Donor:</strong> ${donorLabel}</p>${donorEmailLine}${donorMessageLine}${anonymityLine}`,
		text: [
			`Your organization received a new donation.`,
			`Amount: ${amount}`,
			`Donor: ${donorLabel}`,
			!donationRow.donor_requested_anonymity && donationRow.donor_email
				? `Donor email: ${donationRow.donor_email}`
				: '',
			donationRow.donor_message ? `Donor message: ${donationRow.donor_message}` : '',
			donationRow.donor_requested_anonymity ? `Anonymity request: ${ANONYMITY_NOTICE}` : ''
		]
			.filter(Boolean)
			.join('\n')
	};
}

async function sendDonationNotifications(supabase, donationRow, fetchImpl) {
	if (!donationRow.donor_receipt_sent_at && donationRow.donor_email) {
		const donorEmailContent = buildDonorEmailContent(donationRow);
		try {
			await sendEmail(
				{
					to: donationRow.donor_email,
					subject: donorEmailContent.subject,
					html: donorEmailContent.html,
					text: donorEmailContent.text,
					tags: [{ Name: 'context', Value: 'donation-confirmation' }]
				},
				{ fetch: fetchImpl }
			);
			await supabase
				.from('donations')
				.update({
					donor_receipt_sent_at: new Date().toISOString(),
					updated_at: new Date().toISOString()
				})
				.eq('id', donationRow.id)
				.is('donor_receipt_sent_at', null);
		} catch (error) {
			console.error('Failed to send donor donation email', error);
		}
	}

	if (!donationRow.recipient_notice_sent_at) {
		const recipientEmails = await resolveRecipientEmails(supabase, donationRow);
		if (recipientEmails.length) {
			const recipientContent = buildRecipientEmailContent(donationRow);
			try {
				await sendEmail(
					{
						to: recipientEmails,
						subject: recipientContent.subject,
						html: recipientContent.html,
						text: recipientContent.text,
						tags: [{ Name: 'context', Value: 'donation-notification' }]
					},
					{ fetch: fetchImpl }
				);
				await supabase
					.from('donations')
					.update({
						recipient_notice_sent_at: new Date().toISOString(),
						updated_at: new Date().toISOString()
					})
					.eq('id', donationRow.id)
					.is('recipient_notice_sent_at', null);
			} catch (error) {
				console.error('Failed to send recipient donation email', error);
			}
		}
	}
}

export async function finalizeDonationBySessionId(sessionId, fetchImpl) {
	const cleanedSessionId = cleanText(sessionId, 255);
	if (!cleanedSessionId) {
		return { ok: false, status: 400, error: 'Missing session id.' };
	}

	const supabase = await getServiceSupabase();
	const { data: donationRow, error: donationError } = await supabase
		.from('donations')
		.select('*')
		.eq('stripe_checkout_session_id', cleanedSessionId)
		.maybeSingle();
	if (donationError) return { ok: false, status: 500, error: donationError.message };
	if (!donationRow) return { ok: false, status: 404, error: 'Donation record not found.' };

	const stripe = getStripeClient();
	let session = null;
	try {
		session = await stripe.checkout.sessions.retrieve(
			cleanedSessionId,
			{ expand: ['payment_intent'] },
			{ stripeAccount: donationRow.connected_account_id }
		);
	} catch (error) {
		return { ok: false, status: 502, error: 'Unable to verify Stripe session.' };
	}

	const paymentIntentId =
		typeof session.payment_intent === 'string'
			? session.payment_intent
			: session.payment_intent?.id || null;
	const paid = session.payment_status === 'paid';
	const nextStatus = paid ? 'paid' : session.status === 'expired' ? 'expired' : donationRow.status;
	const amountTotal = Number(session.amount_total ?? donationRow.amount_total_cents);
	const currency = cleanText(session.currency || donationRow.currency || 'usd', 10).toLowerCase();

	const donorEmail = normalizeEmail(session.customer_details?.email || donationRow.donor_email);
	const donorName = cleanText(session.customer_details?.name || donationRow.donor_name, 120);

	const updatePayload = {
		status: nextStatus,
		stripe_payment_intent_id: paymentIntentId,
		amount_total_cents:
			Number.isFinite(amountTotal) && amountTotal > 0
				? amountTotal
				: donationRow.amount_total_cents,
		currency: currency || 'usd',
		donor_email: donorEmail || donationRow.donor_email || null,
		donor_name: donorName || donationRow.donor_name || null,
		paid_at: paid ? new Date().toISOString() : donationRow.paid_at,
		updated_at: new Date().toISOString()
	};

	const { data: updatedRows, error: updateError } = await supabase
		.from('donations')
		.update(updatePayload)
		.eq('id', donationRow.id)
		.select('*')
		.maybeSingle();
	if (updateError) return { ok: false, status: 500, error: updateError.message };
	const current = updatedRows ?? { ...donationRow, ...updatePayload };

	if (!paid) {
		return { ok: true, paid: false, donation: current };
	}

	await sendDonationNotifications(supabase, current, fetchImpl);
	if (current.recipient_type === 'group' && current.recipient_group_id) {
		await postDonationToGroupAccounting({
			supabase,
			groupId: current.recipient_group_id,
			donation: current,
			source: 'donation'
		}).catch((error) => {
			console.warn('Failed to post donation to group accounting', error);
		});
	}

	const { data: reloadedDonation } = await supabase
		.from('donations')
		.select('*')
		.eq('id', current.id)
		.maybeSingle();

	return { ok: true, paid: true, donation: reloadedDonation ?? current };
}

export async function finalizeDonationByPaymentIntentId(
	paymentIntentId,
	fetchImpl,
	{ supabaseClient = /** @type {any} */ (null), stripeClient = /** @type {any} */ (null) } = {}
) {
	const cleanedPaymentIntentId = cleanText(paymentIntentId, 255);
	if (!cleanedPaymentIntentId) {
		return { ok: false, status: 400, error: 'Missing payment intent id.' };
	}

	const lockedTransition = await withPaymentIntentUpdateLock(
		cleanedPaymentIntentId,
		null,
		async () => {
			const supabase = supabaseClient || (await getServiceSupabase());
			const { data: donationRow, error: donationError } = await supabase
				.from('donations')
				.select('*')
				.eq('stripe_payment_intent_id', cleanedPaymentIntentId)
				.maybeSingle();
			if (donationError)
				return { ok: /** @type {const} */ (false), status: 500, error: donationError.message };
			if (!donationRow)
				return {
					ok: /** @type {const} */ (false),
					status: 404,
					error: 'Donation record not found.'
				};

			const stripe = stripeClient || getStripeClient();
			let paymentIntent = null;
			try {
				paymentIntent = await stripe.paymentIntents.retrieve(
					cleanedPaymentIntentId,
					{ expand: ['latest_charge'] },
					{ stripeAccount: donationRow.connected_account_id }
				);
			} catch {
				return {
					ok: /** @type {const} */ (false),
					status: 502,
					error: 'Unable to verify Stripe payment intent.'
				};
			}

			const latestCharge =
				paymentIntent.latest_charge && typeof paymentIntent.latest_charge !== 'string'
					? paymentIntent.latest_charge
					: null;
			const paid = paymentIntent.status === 'succeeded';
			const failed =
				paymentIntent.status === 'canceled' || paymentIntent.status === 'requires_payment_method';
			const amountTotal = Number(
				paymentIntent.amount_received || paymentIntent.amount || donationRow.amount_total_cents
			);
			const currency = cleanText(
				paymentIntent.currency || donationRow.currency || 'usd',
				10
			).toLowerCase();
			const donorEmail = normalizeEmail(
				paymentIntent.receipt_email ||
					latestCharge?.billing_details?.email ||
					paymentIntent.metadata?.donor_email ||
					donationRow.donor_email
			);
			const donorName = cleanText(
				latestCharge?.billing_details?.name ||
					paymentIntent.metadata?.donor_name ||
					donationRow.donor_name,
				120
			);

			const updatePayload = {
				status: paid ? 'paid' : failed ? 'failed' : donationRow.status,
				amount_total_cents:
					Number.isFinite(amountTotal) && amountTotal > 0
						? amountTotal
						: donationRow.amount_total_cents,
				currency: currency || 'usd',
				donor_email: donorEmail || donationRow.donor_email || null,
				donor_name: donorName || donationRow.donor_name || null,
				paid_at: paid ? new Date().toISOString() : donationRow.paid_at,
				updated_at: new Date().toISOString()
			};

			const { data: updatedRows, error: updateError } = await supabase
				.from('donations')
				.update(updatePayload)
				.eq('id', donationRow.id)
				.select('*')
				.maybeSingle();
			if (updateError)
				return { ok: /** @type {const} */ (false), status: 500, error: updateError.message };
			const current = updatedRows ?? { ...donationRow, ...updatePayload };

			return { ok: /** @type {const} */ (true), paid, current, supabase };
		}
	);

	if (!lockedTransition.ok) {
		return lockedTransition;
	}
	const { paid, current, supabase } = lockedTransition;
	if (!paid) {
		return { ok: true, paid: false, donation: current };
	}

	await sendDonationNotifications(supabase, current, fetchImpl);
	if (current.recipient_type === 'group' && current.recipient_group_id) {
		await postDonationToGroupAccounting({
			supabase,
			groupId: current.recipient_group_id,
			donation: current,
			source: 'donation'
		}).catch((error) => {
			console.warn('Failed to post donation to group accounting', error);
		});
	}

	const { data: reloadedDonation } = await supabase
		.from('donations')
		.select('*')
		.eq('id', current.id)
		.maybeSingle();

	return { ok: true, paid: true, donation: reloadedDonation ?? current };
}

export { cleanText, normalizeAmountToCents, buildConnectReturnPath };
