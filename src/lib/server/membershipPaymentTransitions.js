const ACTIVE_MEMBERSHIP_STATUSES = ['active', 'past_due', 'paused'];

/** @type {Map<string, Promise<{ refundId: string, refundIds: string[], refundedAmountCents: number, alreadyRefunded: boolean }>>} */
const inFlightDuplicateRefunds = new Map();

/**
 * @param {any} value
 * @param {number} [maxLength]
 * @returns {string}
 */
function cleanText(value, maxLength = 0) {
	if (value === null || value === undefined) return '';
	const trimmed = String(value).trim();
	if (!maxLength) return trimmed;
	return trimmed.slice(0, maxLength);
}

/**
 * @param {any} value
 * @param {number} [maxLength]
 * @returns {string | null}
 */
function cleanNullableText(value, maxLength = 0) {
	const cleaned = cleanText(value, maxLength);
	return cleaned || null;
}

/**
 * @param {any} value
 * @returns {string | null}
 */
function extractStripeId(value) {
	if (!value) return null;
	if (typeof value === 'string') return cleanNullableText(value, 255);
	if (typeof value === 'object') return cleanNullableText(value.id, 255);
	return null;
}

/**
 * @param {any} value
 * @returns {number | null}
 */
export function parseOptionalSequence(value) {
	if (value === null || value === undefined || value === '') return null;
	const parsed = Number.parseInt(String(value).trim(), 10);
	if (!Number.isFinite(parsed) || parsed < 0) return null;
	return parsed;
}

/**
 * @param {any} serviceSupabase
 * @param {string} rpcName
 * @param {Record<string, any>} args
 * @returns {Promise<any>}
 */
async function invokeTransitionRpc(serviceSupabase, rpcName, args) {
	if (typeof serviceSupabase?.rpc !== 'function') {
		throw new Error(`Service Supabase client with .rpc() is required to invoke ${rpcName}.`);
	}
	const { data, error } = await serviceSupabase.rpc(rpcName, args);
	if (error) {
		throw new Error(error.message || `RPC ${rpcName} failed.`);
	}
	return data;
}

/**
 * @param {{
 *   isOneTime: boolean,
 *   subscriptionId?: string | null,
 *   paymentIntentId?: string | null,
 *   checkoutSessionId?: string | null,
 *   fallbackSeed?: string | null
 * }} options
 * @returns {string}
 */
export function deriveMembershipPaymentKey({
	isOneTime,
	subscriptionId = null,
	paymentIntentId = null,
	checkoutSessionId = null,
	fallbackSeed = null
}) {
	const subId = cleanNullableText(subscriptionId, 255);
	const piId = cleanNullableText(paymentIntentId, 255);
	const csId = cleanNullableText(checkoutSessionId, 255);
	if (!isOneTime && subId) return `sub:${subId}`;
	if (piId) return `pi:${piId}`;
	if (csId) return `cs:${csId}`;
	if (subId) return `sub:${subId}`;
	const seed = cleanNullableText(fallbackSeed, 255) || 'unknown';
	return `meta:${seed}`;
}

/**
 * @param {any} serviceSupabase
 * @param {string} groupId
 * @param {string} userId
 * @returns {Promise<{ membershipId: string | null, subscriptionId: string | null, completedSeq: number }>}
 */
export async function loadMembershipPredecessorSnapshot(serviceSupabase, groupId, userId) {
	if (!serviceSupabase || !groupId || !userId) {
		return { membershipId: null, subscriptionId: null, completedSeq: 0 };
	}

	const { data: membershipRows, error: membershipError } = await serviceSupabase
		.from('group_memberships')
		.select('id')
		.eq('group_id', groupId)
		.eq('user_id', userId)
		.in('status', ACTIVE_MEMBERSHIP_STATUSES)
		.order('created_at', { ascending: false })
		.limit(1);
	if (membershipError) throw new Error(membershipError.message);

	const membershipId = membershipRows?.[0]?.id || null;
	let subscriptionId = null;
	if (membershipId) {
		const { data: billing, error: billingError } = await serviceSupabase
			.from('group_membership_billing')
			.select('stripe_subscription_id')
			.eq('membership_id', membershipId)
			.maybeSingle();
		if (billingError) throw new Error(billingError.message);
		subscriptionId = cleanNullableText(billing?.stripe_subscription_id, 255);
	}

	let completedSeq = 0;
	const { data: transitionRows, error: transitionError } = await serviceSupabase
		.from('group_membership_payment_transitions')
		.select('transition_seq')
		.eq('group_id', groupId)
		.eq('user_id', userId)
		.eq('resolution', 'winner_completed')
		.order('transition_seq', { ascending: false })
		.limit(1);
	if (!transitionError && transitionRows?.length) {
		completedSeq = Math.max(0, Number(transitionRows[0]?.transition_seq) || 0);
	}

	return {
		membershipId,
		subscriptionId,
		completedSeq
	};
}

/**
 * @param {any} serviceSupabase
 * @param {string} groupId
 * @param {string} paymentKey
 * @returns {Promise<any | null>}
 */
export async function loadExistingMembershipPaymentTransition(
	serviceSupabase,
	groupId,
	paymentKey
) {
	if (!serviceSupabase || !groupId || !paymentKey) return null;
	const { data, error } = await serviceSupabase
		.from('group_membership_payment_transitions')
		.select('*')
		.eq('group_id', groupId)
		.eq('payment_key', paymentKey)
		.maybeSingle();
	if (error) throw new Error(error.message);
	return data || null;
}

/**
 * @param {any} serviceSupabase
 * @param {string} groupId
 * @param {string} userId
 * @returns {Promise<any | null>}
 */
export async function loadLatestCompletedWinnerTransition(serviceSupabase, groupId, userId) {
	if (!serviceSupabase || !groupId || !userId) return null;
	const { data: rows, error } = await serviceSupabase
		.from('group_membership_payment_transitions')
		.select('*')
		.eq('group_id', groupId)
		.eq('user_id', userId)
		.eq('resolution', 'winner_completed')
		.order('transition_seq', { ascending: false })
		.limit(1);
	if (error) throw new Error(error.message);
	return rows?.[0] || null;
}

/**
 * @param {any} serviceSupabase
 * @param {string} groupId
 * @param {string} userId
 * @param {string | null} subscriptionId
 * @returns {Promise<boolean>}
 */
export async function hasWinnerSupersedingSubscription(
	serviceSupabase,
	groupId,
	userId,
	subscriptionId
) {
	const subId = cleanNullableText(subscriptionId, 255);
	if (!serviceSupabase || !groupId || !userId || !subId) return false;
	const { data: rows, error } = await serviceSupabase
		.from('group_membership_payment_transitions')
		.select('id,observed_predecessor_sub_id,expected_predecessor_sub_id,resolution')
		.eq('group_id', groupId)
		.eq('user_id', userId)
		.in('resolution', ['winner_pending', 'winner_completed']);
	if (error) throw new Error(error.message);
	return (rows || []).some(
		(/** @type {any} */ row) =>
			row?.observed_predecessor_sub_id === subId || row?.expected_predecessor_sub_id === subId
	);
}

/**
 * @param {any} serviceSupabase
 * @param {string} groupId
 * @param {string} userId
 * @param {string | null} subscriptionId
 * @returns {Promise<boolean>}
 */
export async function hasActiveWinnerSupersedingSubscription(
	serviceSupabase,
	groupId,
	userId,
	subscriptionId
) {
	const subId = cleanNullableText(subscriptionId, 255);
	if (!serviceSupabase || !groupId || !userId || !subId) return false;
	const { data: rows, error } = await serviceSupabase
		.from('group_membership_payment_transitions')
		.select('id,billing_type,observed_predecessor_sub_id,stripe_subscription_id')
		.eq('group_id', groupId)
		.eq('user_id', userId)
		.eq('resolution', 'winner_pending');
	if (error) throw new Error(error.message);
	return (rows || []).some(
		(/** @type {any} */ row) =>
			row?.observed_predecessor_sub_id === subId ||
			(row?.billing_type !== 'zero' && row?.stripe_subscription_id !== subId)
	);
}

/**
 * @param {any} serviceSupabase
 * @param {{
 *   groupId: string,
 *   userId: string,
 *   paymentKey: string,
 *   billingType: 'recurring' | 'one_time',
 *   stripeSubscriptionId?: string | null,
 *   stripePaymentIntentId?: string | null,
 *   stripeChargeId?: string | null,
 *   stripeInvoiceId?: string | null,
 *   stripeCheckoutSessionId?: string | null,
 *   expectedPredecessorSubId?: string | null,
 *   expectedPredecessorSeq?: number | null,
 *   tierId?: string | null,
 *   intervalUnit?: string | null,
 *   amountCents?: number | null,
 *   forceLoser?: boolean
 * }} params
 * @returns {Promise<{
 *   outcome: 'winner_pending' | 'already_completed_winner' | 'superseded_historical_winner' | 'loser_pending' | 'already_reconciled_loser',
 *   reason?: string | null,
 *   transition: any,
 *   membership_id: string | null,
 *   current_subscription_id: string | null,
 *   completed_seq: number
 * }>}
 */
export async function claimMembershipPaymentTransition(serviceSupabase, params) {
	const {
		groupId,
		userId,
		paymentKey,
		billingType,
		stripeSubscriptionId = null,
		stripePaymentIntentId = null,
		stripeChargeId = null,
		stripeInvoiceId = null,
		stripeCheckoutSessionId = null,
		expectedPredecessorSubId = null,
		expectedPredecessorSeq = null,
		tierId = null,
		intervalUnit = null,
		amountCents = null,
		forceLoser = false
	} = params;

	return invokeTransitionRpc(serviceSupabase, 'claim_group_membership_payment_transition', {
		p_group_id: groupId,
		p_user_id: userId,
		p_payment_key: paymentKey,
		p_billing_type: billingType,
		p_stripe_subscription_id: cleanNullableText(stripeSubscriptionId, 255),
		p_stripe_payment_intent_id: cleanNullableText(stripePaymentIntentId, 255),
		p_stripe_charge_id: cleanNullableText(stripeChargeId, 255),
		p_stripe_invoice_id: cleanNullableText(stripeInvoiceId, 255),
		p_stripe_checkout_session_id: cleanNullableText(stripeCheckoutSessionId, 255),
		p_expected_predecessor_sub_id: cleanNullableText(expectedPredecessorSubId, 255),
		p_expected_predecessor_seq:
			expectedPredecessorSeq === null || expectedPredecessorSeq === undefined
				? null
				: Number(expectedPredecessorSeq),
		p_tier_id: cleanNullableText(tierId, 64),
		p_interval_unit: cleanNullableText(intervalUnit, 16),
		p_amount_cents: amountCents === null || amountCents === undefined ? null : Number(amountCents),
		p_force_loser: Boolean(forceLoser)
	});
}

/**
 * @param {any} serviceSupabase
 * @param {{
 *   groupId: string,
 *   userId: string,
 *   paymentKey: string,
 *   membershipId?: string | null
 * }} params
 */
export async function completeMembershipPaymentTransition(
	serviceSupabase,
	{ groupId, userId, paymentKey, membershipId = null }
) {
	const data = await invokeTransitionRpc(
		serviceSupabase,
		'complete_group_membership_payment_transition',
		{
			p_group_id: groupId,
			p_user_id: userId,
			p_payment_key: paymentKey,
			p_membership_id: cleanNullableText(membershipId, 64)
		}
	);
	if (data?.ok === false) {
		throw new Error(
			`Unable to complete membership payment transition (${data.reason || 'unknown'}).`
		);
	}
	return data;
}

/**
 * @param {any} serviceSupabase
 * @param {{
 *   groupId: string,
 *   userId: string,
 *   paymentKey: string,
 *   reconciliationAction?: string | null,
 *   stripeRefundId?: string | null,
 *   error?: string | null
 * }} params
 */
export async function markMembershipLoserReconciled(
	serviceSupabase,
	{
		groupId,
		userId,
		paymentKey,
		reconciliationAction = 'reconciled',
		stripeRefundId = null,
		error = null
	}
) {
	return invokeTransitionRpc(serviceSupabase, 'mark_group_membership_loser_reconciled', {
		p_group_id: groupId,
		p_user_id: userId,
		p_payment_key: paymentKey,
		p_reconciliation_action: cleanText(reconciliationAction || 'reconciled', 80),
		p_stripe_refund_id: cleanNullableText(stripeRefundId, 255),
		p_error: cleanNullableText(error, 500)
	});
}

/**
 * Reserves (or idempotently reuses) a serialized `zero` `winner_pending` transition
 * before canceling any predecessor Stripe subscription or mutating membership state.
 *
 * @param {any} serviceSupabase
 * @param {{
 *   groupId: string,
 *   userId: string,
 *   tierId?: string | null,
 *   intervalUnit?: string | null
 * }} params
 */
export async function reserveZeroMembershipTransition(
	serviceSupabase,
	{ groupId, userId, tierId = null, intervalUnit = null }
) {
	const normalizedTierId = cleanNullableText(tierId, 64);
	const normalizedInterval = cleanNullableText(intervalUnit, 16);

	return invokeTransitionRpc(serviceSupabase, 'reserve_group_membership_zero_transition', {
		p_group_id: groupId,
		p_user_id: userId,
		p_tier_id: normalizedTierId,
		p_interval_unit: normalizedInterval
	});
}

/**
 * Releases an unfinalized `zero` `winner_pending` reservation when pre-DB Stripe
 * cancellation fails before canceling (preserving the reservation if the stored
 * subscription pointer was already cleared by webhook).
 *
 * @param {any} serviceSupabase
 * @param {{
 *   groupId: string,
 *   userId: string,
 *   paymentKey: string
 * }} params
 */
export async function releaseZeroMembershipTransition(
	serviceSupabase,
	{ groupId, userId, paymentKey }
) {
	const normalizedKey = cleanNullableText(paymentKey, 255);
	if (!normalizedKey) return { ok: true, released: false };

	return invokeTransitionRpc(serviceSupabase, 'release_group_membership_zero_transition', {
		p_group_id: groupId,
		p_user_id: userId,
		p_payment_key: normalizedKey
	});
}

/**
 * Atomically finalizes a reserved `zero` `winner_pending` transition (clearing
 * `stripe_subscription_id`, canceling pending tier-change requests, inserting or
 * updating `group_memberships`, completing any linked application, and marking
 * `winner_completed`).
 *
 * @param {any} serviceSupabase
 * @param {{
 *   groupId: string,
 *   userId: string,
 *   paymentKey: string,
 *   tierId: string,
 *   isOneTime?: boolean,
 *   intervalUnit?: string | null,
 *   renewsAt?: string | null,
 *   targetStatus?: string,
 *   source?: string,
 *   applicationId?: string | null,
 *   contactColumns?: {
 *     contact_full_name?: string | null,
 *     contact_email?: string | null,
 *     contact_phone?: string | null
 *   } | null
 * }} params
 */
export async function finalizeZeroMembershipTransition(
	serviceSupabase,
	{
		groupId,
		userId,
		paymentKey,
		tierId,
		isOneTime = false,
		intervalUnit = null,
		renewsAt = null,
		targetStatus = 'active',
		source = 'online',
		applicationId = null,
		contactColumns = null
	}
) {
	const normalizedKey = cleanText(paymentKey, 255);
	const normalizedTierId = cleanText(tierId, 64);
	const normalizedInterval = isOneTime ? null : cleanNullableText(intervalUnit, 16);
	const normalizedRenewsAt = isOneTime ? null : cleanNullableText(renewsAt, 64);
	const normalizedTargetStatus = cleanText(targetStatus || 'active', 40) || 'active';
	const normalizedSource = cleanText(source || 'online', 40) || 'online';
	const normalizedAppId = cleanNullableText(applicationId, 64);
	const contactFullName = cleanNullableText(contactColumns?.contact_full_name, 200);
	const contactEmail = cleanNullableText(contactColumns?.contact_email, 320);
	const contactPhone = cleanNullableText(contactColumns?.contact_phone, 80);

	return invokeTransitionRpc(serviceSupabase, 'finalize_group_membership_zero_transition', {
		p_group_id: groupId,
		p_user_id: userId,
		p_payment_key: normalizedKey,
		p_tier_id: normalizedTierId,
		p_is_one_time: Boolean(isOneTime),
		p_interval_unit: normalizedInterval,
		p_renews_at: normalizedRenewsAt,
		p_target_status: normalizedTargetStatus,
		p_source: normalizedSource,
		p_application_id: normalizedAppId,
		p_contact_full_name: contactFullName,
		p_contact_email: contactEmail,
		p_contact_phone: contactPhone
	});
}

/**
 * @param {string} message
 * @param {string | null} [stripeRefundId]
 * @returns {Error}
 */
function createRefundReconciliationError(message, stripeRefundId = null) {
	const err = /** @type {any} */ (new Error(message));
	if (stripeRefundId) {
		err.stripeRefundId = stripeRefundId;
	}
	return err;
}

/**
 * Lists all refunds for a PaymentIntent or Charge (paginating when `has_more` is true)
 * and computes aggregate `succeeded` vs `pending`/`requires_action` refund amounts.
 *
 * @param {{
 *   stripe: any,
 *   stripeOptions: { stripeAccount: string },
 *   paymentIntentId: string | null,
 *   chargeId: string | null
 * }} options
 * @returns {Promise<{
 *   succeededAmountCents: number,
 *   pendingAmountCents: number,
 *   succeededIds: string[],
 *   pendingIds: string[]
 * }>}
 */
async function summarizeExistingStripeRefunds({
	stripe,
	stripeOptions,
	paymentIntentId,
	chargeId
}) {
	if (typeof stripe?.refunds?.list !== 'function') {
		throw new Error(
			'Stripe refunds.list API is unavailable to verify duplicate membership refund state.'
		);
	}

	/** @type {any[]} */
	const allEntries = [];
	const seenIds = new Set();
	/** @type {string | null} */
	let startingAfter = null;
	const maxPages = 20;

	for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
		const listQuery = {
			...(paymentIntentId ? { payment_intent: paymentIntentId } : { charge: chargeId }),
			limit: 100,
			...(startingAfter ? { starting_after: startingAfter } : {})
		};
		const page = await stripe.refunds.list(listQuery, stripeOptions);
		const pageItems = Array.isArray(page?.data) ? page.data : [];
		let addedInPage = 0;
		for (const item of pageItems) {
			const id = extractStripeId(item);
			if (!id || seenIds.has(id)) continue;
			seenIds.add(id);
			allEntries.push(item);
			addedInPage += 1;
		}
		if (!page?.has_more) {
			break;
		}
		const nextCursor =
			pageItems.length > 0 ? extractStripeId(pageItems[pageItems.length - 1]) : null;
		if (!nextCursor || addedInPage === 0 || pageIndex === maxPages - 1) {
			throw createRefundReconciliationError(
				'Unable to paginate full Stripe refund history; preserving loser_pending.'
			);
		}
		startingAfter = nextCursor;
	}

	let succeededAmountCents = 0;
	let pendingAmountCents = 0;
	/** @type {string[]} */
	const succeededIds = [];
	/** @type {string[]} */
	const pendingIds = [];

	for (const entry of allEntries) {
		const id = extractStripeId(entry);
		if (!id) continue;
		const status = cleanText(entry?.status, 40).toLowerCase();
		if (status === 'failed' || status === 'canceled') {
			continue;
		}
		const amount = Number(entry?.amount);
		if (status === 'succeeded') {
			if (!Number.isInteger(amount) || amount <= 0) {
				throw createRefundReconciliationError(
					`Existing succeeded refund ${id} is missing a valid positive integer amount; cannot verify full refund.`,
					id
				);
			}
			succeededAmountCents += amount;
			succeededIds.push(id);
			continue;
		}
		if (status === 'pending' || status === 'requires_action') {
			if (!Number.isInteger(amount) || amount <= 0) {
				throw createRefundReconciliationError(
					`Existing pending refund ${id} is missing a valid positive integer amount.`,
					id
				);
			}
			pendingAmountCents += amount;
			pendingIds.push(id);
			continue;
		}
		throw createRefundReconciliationError(
			`Existing refund ${id} has unrecognized status '${status || 'empty'}'; preserving loser_pending.`,
			id
		);
	}

	return {
		succeededAmountCents,
		pendingAmountCents,
		succeededIds,
		pendingIds
	};
}

/**
 * Ensures 100% of `capturedAmountCents` is refunded with `status === 'succeeded'`
 * across existing + newly issued refunds before allowing loser reconciliation to complete.
 *
 * @param {{
 *   stripe: any,
 *   stripeAccountId: string,
 *   paymentIntentId: string | null,
 *   chargeId: string | null,
 *   capturedAmountCents: number,
 *   groupId: string,
 *   userId: string
 * }} options
 * @returns {Promise<{
 *   refundId: string,
 *   refundIds: string[],
 *   refundedAmountCents: number,
 *   alreadyRefunded: boolean
 * }>}
 */
async function refundDuplicateStripePaymentSafely({
	stripe,
	stripeAccountId,
	paymentIntentId,
	chargeId,
	capturedAmountCents,
	groupId,
	userId
}) {
	const targetAmountCents = Number(capturedAmountCents);
	if (!Number.isInteger(targetAmountCents) || targetAmountCents <= 0) {
		throw new Error(
			'Cannot verify duplicate membership refund without a positive integer captured amount.'
		);
	}
	if (!paymentIntentId && !chargeId) {
		throw new Error(
			'Cannot refund duplicate membership payment without a payment_intent or charge ID.'
		);
	}

	const targetKey = paymentIntentId ? `pi:${paymentIntentId}` : `ch:${chargeId}`;
	const inFlightKey = `${stripeAccountId}:${targetKey}`;
	const existingPromise = inFlightDuplicateRefunds.get(inFlightKey);
	if (existingPromise) return existingPromise;

	const runRefund = async () => {
		const stripeOptions = { stripeAccount: stripeAccountId };
		const summary = await summarizeExistingStripeRefunds({
			stripe,
			stripeOptions,
			paymentIntentId,
			chargeId
		});

		if (summary.succeededAmountCents >= targetAmountCents && summary.succeededIds.length > 0) {
			return {
				refundId: summary.succeededIds[0],
				refundIds: summary.succeededIds,
				refundedAmountCents: summary.succeededAmountCents,
				alreadyRefunded: true
			};
		}

		const remainingUninitiatedCents =
			targetAmountCents - (summary.succeededAmountCents + summary.pendingAmountCents);

		if (remainingUninitiatedCents <= 0) {
			throw createRefundReconciliationError(
				`Pending Stripe refund (${summary.pendingAmountCents} cents; ${summary.succeededAmountCents} of ${targetAmountCents} cents succeeded) has not settled yet; preserving loser_pending.`,
				summary.pendingIds[0] || summary.succeededIds[0] || null
			);
		}

		if (typeof stripe?.refunds?.create !== 'function') {
			throw new Error('Stripe refunds API is unavailable to refund duplicate membership payment.');
		}

		try {
			const refund = await stripe.refunds.create(
				{
					...(paymentIntentId ? { payment_intent: paymentIntentId } : { charge: chargeId }),
					amount: remainingUninitiatedCents,
					reason: 'duplicate',
					metadata: {
						membership_flow: 'group_membership',
						membership_reconciliation: 'superseded_duplicate',
						membership_group_id: groupId,
						membership_user_id: userId
					}
				},
				stripeOptions
			);
			const createdId = extractStripeId(refund);
			if (!createdId) {
				throw new Error('Stripe refund response did not include a refund ID.');
			}
			const createdStatus = cleanText(refund?.status, 40).toLowerCase();
			if (createdStatus === 'failed' || createdStatus === 'canceled') {
				throw new Error(
					`Stripe duplicate refund ${createdId} finished with status '${createdStatus}'.`
				);
			}
			if (createdStatus === 'pending' || createdStatus === 'requires_action') {
				throw createRefundReconciliationError(
					`Stripe duplicate refund ${createdId} is '${createdStatus}'; preserving loser_pending until settlement.`,
					createdId
				);
			}
			if (createdStatus !== 'succeeded') {
				throw createRefundReconciliationError(
					`Stripe duplicate refund ${createdId} returned unexpected status '${createdStatus || 'unknown'}'; preserving loser_pending.`,
					createdId
				);
			}

			const createdAmount = Number(refund?.amount);
			if (!Number.isInteger(createdAmount) || createdAmount <= 0) {
				throw createRefundReconciliationError(
					`Stripe duplicate refund ${createdId} did not return a valid positive integer amount.`,
					createdId
				);
			}

			const totalSucceededCents = summary.succeededAmountCents + createdAmount;
			if (totalSucceededCents < targetAmountCents) {
				throw createRefundReconciliationError(
					`Duplicate refund incomplete (${totalSucceededCents} of ${targetAmountCents} cents succeeded; ${summary.pendingAmountCents} cents pending); preserving loser_pending for remainder recovery.`,
					createdId
				);
			}

			return {
				refundId: createdId,
				refundIds: [...summary.succeededIds, createdId],
				refundedAmountCents: totalSucceededCents,
				alreadyRefunded: false
			};
		} catch (refundError) {
			const err = /** @type {any} */ (refundError);
			const errCode = err?.code || err?.raw?.code || '';
			if (
				errCode === 'charge_already_refunded' ||
				/already been refunded/i.test(String(err?.message || ''))
			) {
				if (typeof stripe?.refunds?.list !== 'function') {
					throw new Error(
						'Stripe reported charge_already_refunded, but refunds.list is unavailable to verify succeeded refund amount.'
					);
				}
				const recheck = await summarizeExistingStripeRefunds({
					stripe,
					stripeOptions,
					paymentIntentId,
					chargeId
				});
				if (recheck.succeededAmountCents >= targetAmountCents && recheck.succeededIds.length > 0) {
					return {
						refundId: recheck.succeededIds[0],
						refundIds: recheck.succeededIds,
						refundedAmountCents: recheck.succeededAmountCents,
						alreadyRefunded: true
					};
				}
				if (recheck.pendingAmountCents > 0) {
					throw createRefundReconciliationError(
						`Charge already has a pending refund in flight (${recheck.pendingAmountCents} cents; ${recheck.succeededAmountCents} of ${targetAmountCents} cents succeeded); preserving loser_pending until settlement.`,
						recheck.pendingIds[0] || recheck.succeededIds[0] || null
					);
				}
				throw new Error(
					`Stripe reported charge_already_refunded, but succeeded refunds (${recheck.succeededAmountCents} cents) are less than captured amount (${targetAmountCents} cents).`
				);
			}
			throw refundError;
		}
	};

	const promise = runRefund().finally(() => {
		inFlightDuplicateRefunds.delete(inFlightKey);
	});
	inFlightDuplicateRefunds.set(inFlightKey, promise);
	return promise;
}

/**
 * Cancels any losing subscription and cancels or fully refunds its payment, then
 * marks the durable transition row as `loser_reconciled`.
 *
 * @param {{
 *   stripe: any,
 *   stripeAccountId: string,
 *   serviceSupabase: any,
 *   cancelStripeSubscriptionSafely: (opts: { stripe: any, subscriptionId: string | null, stripeAccountId: string | null }) => Promise<any>,
 *   groupId: string,
 *   userId: string,
 *   paymentKey: string,
 *   transition: any,
 *   subscriptionId?: string | null,
 *   paymentIntentId?: string | null,
 *   chargeId?: string | null,
 *   invoiceId?: string | null,
 *   checkoutSessionId?: string | null,
 *   verifiedSubscription?: any,
 *   stripeSession?: any,
 *   amountCents?: number | null
 * }} options
 * @returns {Promise<
 *   | { ok: true, reconciliation_action: string, stripe_refund_id: string | null }
 *   | { ok: false, retryable: true, error: string }
 * >}
 */
export async function reconcileLosingMembershipPayment({
	stripe,
	stripeAccountId,
	serviceSupabase,
	cancelStripeSubscriptionSafely,
	groupId,
	userId,
	paymentKey,
	transition,
	subscriptionId = null,
	paymentIntentId = null,
	chargeId = null,
	invoiceId = null,
	checkoutSessionId = null,
	verifiedSubscription = null,
	stripeSession = null,
	amountCents = null
}) {
	const stripeOptions = { stripeAccount: stripeAccountId };
	const effectiveSubId =
		cleanNullableText(subscriptionId, 255) ||
		cleanNullableText(transition?.stripe_subscription_id, 255) ||
		extractStripeId(stripeSession?.subscription);
	let resolvedPiId =
		cleanNullableText(paymentIntentId, 255) ||
		cleanNullableText(transition?.stripe_payment_intent_id, 255) ||
		extractStripeId(stripeSession?.payment_intent);
	let resolvedChargeId =
		cleanNullableText(chargeId, 255) ||
		cleanNullableText(transition?.stripe_charge_id, 255) ||
		extractStripeId(stripeSession?.latest_charge || stripeSession?.charge);
	let resolvedInvoiceId =
		cleanNullableText(invoiceId, 255) ||
		cleanNullableText(transition?.stripe_invoice_id, 255) ||
		extractStripeId(stripeSession?.invoice);
	const resolvedSessionId =
		cleanNullableText(checkoutSessionId, 255) ||
		cleanNullableText(transition?.stripe_checkout_session_id, 255);

	try {
		if (effectiveSubId) {
			await cancelStripeSubscriptionSafely({
				stripe,
				subscriptionId: effectiveSubId,
				stripeAccountId
			});
		}

		/** @type {any} */
		let invoiceObj =
			effectiveSubId &&
			verifiedSubscription?.id === effectiveSubId &&
			verifiedSubscription?.latest_invoice &&
			typeof verifiedSubscription.latest_invoice === 'object'
				? verifiedSubscription.latest_invoice
				: null;

		if (effectiveSubId && !resolvedPiId && !resolvedChargeId) {
			let subObj = verifiedSubscription?.id === effectiveSubId ? verifiedSubscription : null;
			if (!subObj?.latest_invoice && typeof stripe?.subscriptions?.retrieve === 'function') {
				try {
					subObj = await stripe.subscriptions.retrieve(
						effectiveSubId,
						{ expand: ['latest_invoice'] },
						stripeOptions
					);
				} catch (subErr) {
					const err = /** @type {any} */ (subErr);
					const code = err?.code || err?.raw?.code;
					if (code !== 'resource_missing' && err?.statusCode !== 404) {
						throw subErr;
					}
				}
			}

			const rawLatestInvoice = subObj?.latest_invoice ?? resolvedInvoiceId;
			if (typeof rawLatestInvoice === 'string') {
				resolvedInvoiceId = rawLatestInvoice;
				if (typeof stripe?.invoices?.retrieve === 'function') {
					invoiceObj = await stripe.invoices.retrieve(rawLatestInvoice, {}, stripeOptions);
				}
			} else if (rawLatestInvoice && typeof rawLatestInvoice === 'object') {
				invoiceObj = rawLatestInvoice;
				resolvedInvoiceId = extractStripeId(invoiceObj) || resolvedInvoiceId;
			}
		} else if (!invoiceObj && resolvedInvoiceId && !resolvedPiId && !resolvedChargeId) {
			if (typeof stripe?.invoices?.retrieve === 'function') {
				invoiceObj = await stripe.invoices.retrieve(resolvedInvoiceId, {}, stripeOptions);
			}
		}

		if (invoiceObj && typeof invoiceObj === 'object') {
			resolvedPiId = resolvedPiId || extractStripeId(invoiceObj.payment_intent);
			resolvedChargeId = resolvedChargeId || extractStripeId(invoiceObj.charge);
			if (
				!resolvedPiId &&
				!resolvedChargeId &&
				invoiceObj.id &&
				typeof stripe?.invoicePayments?.list === 'function'
			) {
				const payments = await stripe.invoicePayments.list(
					{ invoice: invoiceObj.id, limit: 5 },
					stripeOptions
				);
				const paidEntry =
					(payments?.data || []).find((/** @type {any} */ p) => p?.status === 'paid') ||
					payments?.data?.[0] ||
					null;
				resolvedPiId = extractStripeId(paidEntry?.payment?.payment_intent) || resolvedPiId;
				resolvedChargeId = extractStripeId(paidEntry?.payment?.charge) || resolvedChargeId;
			}
		}

		/** @type {any} */
		let retrievedSessionObj = null;
		if (
			!effectiveSubId &&
			!resolvedPiId &&
			!resolvedChargeId &&
			resolvedSessionId &&
			typeof stripe?.checkout?.sessions?.retrieve === 'function'
		) {
			retrievedSessionObj = await stripe.checkout.sessions.retrieve(
				resolvedSessionId,
				{},
				stripeOptions
			);
			resolvedPiId = extractStripeId(retrievedSessionObj?.payment_intent) || resolvedPiId;
		}

		const expectedAmount =
			amountCents !== null && amountCents !== undefined && Number.isFinite(Number(amountCents))
				? Math.trunc(Number(amountCents))
				: transition?.amount_cents !== null &&
					  transition?.amount_cents !== undefined &&
					  Number.isFinite(Number(transition.amount_cents))
					? Math.trunc(Number(transition.amount_cents))
					: null;
		const invoiceStatus = cleanText(invoiceObj?.status, 40).toLowerCase();
		const invoiceZeroPaid = Boolean(
			invoiceObj &&
			(!invoiceStatus || invoiceStatus === 'paid' || invoiceStatus === 'void') &&
			invoiceObj.amount_paid !== undefined &&
			invoiceObj.amount_paid !== null &&
			Number(invoiceObj.amount_paid) === 0
		);

		const sessionForStatus = retrievedSessionObj || stripeSession || null;
		const sessionPaymentStatus = cleanText(sessionForStatus?.payment_status, 40).toLowerCase();
		const sessionStatus = cleanText(sessionForStatus?.status, 40).toLowerCase();

		if (!resolvedPiId && !resolvedChargeId) {
			if (invoiceObj && invoiceStatus && !['paid', 'void'].includes(invoiceStatus)) {
				throw new Error(
					`Invoice ${extractStripeId(invoiceObj) || ''} has status '${invoiceStatus}'; preserving loser_pending until settlement.`
				);
			}
			if (sessionPaymentStatus && !['paid', 'no_payment_required'].includes(sessionPaymentStatus)) {
				throw new Error(
					`Checkout session payment_status is '${sessionPaymentStatus}'; preserving loser_pending.`
				);
			}
			if (sessionStatus && !['succeeded', 'paid', 'complete'].includes(sessionStatus)) {
				throw new Error(
					`Payment status is '${sessionStatus}'; preserving loser_pending until settlement.`
				);
			}
			if (invoiceZeroPaid || expectedAmount === 0) {
				const action = effectiveSubId ? 'canceled_subscription_no_charge' : 'no_charge';
				await markMembershipLoserReconciled(serviceSupabase, {
					groupId,
					userId,
					paymentKey,
					reconciliationAction: action,
					stripeRefundId: null
				});
				return {
					ok: true,
					reconciliation_action: action,
					stripe_refund_id: null
				};
			}
			throw new Error(
				'Unable to locate paid charge or payment intent to refund superseded membership payment.'
			);
		}

		/** @type {number | null} */
		let capturedAmountCents = null;
		/** @type {number | null} */
		let intentFallbackAmountCents = null;
		let verifiedPaidOutcome = false;

		/** @type {any} */
		let intentObj = null;
		if (resolvedPiId && typeof stripe?.paymentIntents?.retrieve === 'function') {
			intentObj = await stripe.paymentIntents.retrieve(resolvedPiId, {}, stripeOptions);
		} else if (invoiceObj?.payment_intent && typeof invoiceObj.payment_intent === 'object') {
			intentObj = invoiceObj.payment_intent;
		}

		if (intentObj) {
			const intentStatus = cleanText(intentObj?.status, 40).toLowerCase();
			resolvedChargeId =
				resolvedChargeId || extractStripeId(intentObj?.latest_charge || intentObj?.charge);
			if (intentStatus === 'canceled') {
				const action = effectiveSubId
					? 'canceled_subscription_and_payment_intent'
					: 'canceled_payment_intent';
				await markMembershipLoserReconciled(serviceSupabase, {
					groupId,
					userId,
					paymentKey,
					reconciliationAction: action,
					stripeRefundId: null
				});
				return {
					ok: true,
					reconciliation_action: action,
					stripe_refund_id: null
				};
			}
			if (
				[
					'requires_payment_method',
					'requires_capture',
					'requires_confirmation',
					'requires_action'
				].includes(intentStatus)
			) {
				if (!resolvedPiId || typeof stripe?.paymentIntents?.cancel !== 'function') {
					throw new Error(
						`Stripe paymentIntents.cancel is unavailable to cancel uncaptured PaymentIntent ${resolvedPiId || ''} (${intentStatus}).`
					);
				}
				const canceledIntent = await stripe.paymentIntents.cancel(resolvedPiId, {}, stripeOptions);
				const canceledStatus = cleanText(canceledIntent?.status, 40).toLowerCase();
				if (canceledStatus && canceledStatus !== 'canceled') {
					throw new Error(
						`PaymentIntent ${resolvedPiId} cancel returned status '${canceledStatus}'; preserving loser_pending.`
					);
				}
				const action = effectiveSubId
					? 'canceled_subscription_and_payment_intent'
					: 'canceled_payment_intent';
				await markMembershipLoserReconciled(serviceSupabase, {
					groupId,
					userId,
					paymentKey,
					reconciliationAction: action,
					stripeRefundId: null
				});
				return {
					ok: true,
					reconciliation_action: action,
					stripe_refund_id: null
				};
			}
			if (intentStatus === 'processing') {
				throw new Error(
					`PaymentIntent ${resolvedPiId || ''} is still processing; preserving loser_pending until payment settles.`
				);
			}
			if (intentStatus !== 'succeeded') {
				throw new Error(
					`PaymentIntent ${resolvedPiId || ''} has non-refundable status '${intentStatus || 'unknown'}'; preserving loser_pending.`
				);
			}
			verifiedPaidOutcome = true;

			if (intentObj.amount_received !== undefined && intentObj.amount_received !== null) {
				const received = Number(intentObj.amount_received);
				if (!Number.isInteger(received) || received < 0) {
					throw new Error(`PaymentIntent ${resolvedPiId || ''} has invalid amount_received.`);
				}
				if (received === 0) {
					if (expectedAmount === 0) {
						const action = effectiveSubId ? 'canceled_subscription_no_charge' : 'no_charge';
						await markMembershipLoserReconciled(serviceSupabase, {
							groupId,
							userId,
							paymentKey,
							reconciliationAction: action,
							stripeRefundId: null
						});
						return {
							ok: true,
							reconciliation_action: action,
							stripe_refund_id: null
						};
					}
					throw new Error(
						`PaymentIntent ${resolvedPiId || ''} reports 0 amount_received; preserving loser_pending.`
					);
				}
				capturedAmountCents = received;
			} else if (intentObj.amount !== undefined && intentObj.amount !== null) {
				const intentAmount = Number(intentObj.amount);
				if (!Number.isInteger(intentAmount) || intentAmount < 0) {
					throw new Error(`PaymentIntent ${resolvedPiId || ''} has invalid amount.`);
				}
				if (intentAmount === 0 && expectedAmount === 0) {
					const action = effectiveSubId ? 'canceled_subscription_no_charge' : 'no_charge';
					await markMembershipLoserReconciled(serviceSupabase, {
						groupId,
						userId,
						paymentKey,
						reconciliationAction: action,
						stripeRefundId: null
					});
					return {
						ok: true,
						reconciliation_action: action,
						stripe_refund_id: null
					};
				}
				if (intentAmount > 0) {
					intentFallbackAmountCents = intentAmount;
				}
			}
		}

		/** @type {any} */
		let chargeObj =
			intentObj?.latest_charge && typeof intentObj.latest_charge === 'object'
				? intentObj.latest_charge
				: intentObj?.charge && typeof intentObj.charge === 'object'
					? intentObj.charge
					: null;
		if (
			!chargeObj &&
			resolvedChargeId &&
			(!verifiedPaidOutcome || capturedAmountCents === null) &&
			typeof stripe?.charges?.retrieve === 'function'
		) {
			chargeObj = await stripe.charges.retrieve(resolvedChargeId, {}, stripeOptions);
		}

		/** @type {number | null} */
		let chargeFallbackAmountCents = null;
		if (chargeObj) {
			const chargeStatus = cleanText(chargeObj?.status, 40).toLowerCase();
			if (chargeObj.captured === false || chargeStatus === 'pending') {
				throw new Error(
					`Charge ${resolvedChargeId || extractStripeId(chargeObj) || ''} is pending or uncaptured; preserving loser_pending.`
				);
			}
			if (chargeObj.paid === false || (chargeStatus && chargeStatus !== 'succeeded')) {
				throw new Error(
					`Charge ${resolvedChargeId || extractStripeId(chargeObj) || ''} has status '${chargeStatus || 'unpaid'}'; preserving loser_pending.`
				);
			}
			verifiedPaidOutcome = true;
			if (capturedAmountCents === null) {
				if (chargeObj.amount_captured !== undefined && chargeObj.amount_captured !== null) {
					const captured = Number(chargeObj.amount_captured);
					if (!Number.isInteger(captured) || captured <= 0) {
						throw new Error(
							`Charge ${resolvedChargeId || ''} reports non-positive amount_captured.`
						);
					}
					capturedAmountCents = captured;
				} else if (chargeObj.amount !== undefined && chargeObj.amount !== null) {
					const chargeAmount = Number(chargeObj.amount);
					if (!Number.isInteger(chargeAmount) || chargeAmount <= 0) {
						throw new Error(`Charge ${resolvedChargeId || ''} reports non-positive amount.`);
					}
					chargeFallbackAmountCents = chargeAmount;
				}
			}
		}

		if (invoiceObj) {
			if (invoiceStatus && invoiceStatus !== 'paid' && !verifiedPaidOutcome) {
				throw new Error(
					`Invoice ${extractStripeId(invoiceObj) || ''} has status '${invoiceStatus}'; preserving loser_pending.`
				);
			}
			if (invoiceStatus === 'paid' || invoiceObj.paid === true) {
				verifiedPaidOutcome = true;
			}
			if (
				capturedAmountCents === null &&
				(invoiceStatus === 'paid' || invoiceObj.paid === true) &&
				invoiceObj.amount_paid !== undefined &&
				invoiceObj.amount_paid !== null
			) {
				const invoicePaidAmount = Number(invoiceObj.amount_paid);
				if (Number.isInteger(invoicePaidAmount) && invoicePaidAmount > 0) {
					capturedAmountCents = invoicePaidAmount;
				}
			}
		}

		if (capturedAmountCents === null && intentFallbackAmountCents !== null) {
			capturedAmountCents = intentFallbackAmountCents;
		}
		if (capturedAmountCents === null && chargeFallbackAmountCents !== null) {
			capturedAmountCents = chargeFallbackAmountCents;
		}

		if (!verifiedPaidOutcome) {
			if (sessionPaymentStatus && sessionPaymentStatus !== 'paid') {
				throw new Error(
					`Stripe session payment_status is '${sessionPaymentStatus}'; preserving loser_pending.`
				);
			}
			if (sessionStatus && !['succeeded', 'paid', 'complete'].includes(sessionStatus)) {
				throw new Error(`Stripe session status is '${sessionStatus}'; preserving loser_pending.`);
			}
			if (sessionPaymentStatus === 'paid' || ['succeeded', 'paid'].includes(sessionStatus)) {
				verifiedPaidOutcome = true;
			}
		}

		if (
			capturedAmountCents === null &&
			sessionForStatus?.amount_total !== undefined &&
			sessionForStatus?.amount_total !== null
		) {
			const sessionTotal = Number(sessionForStatus.amount_total);
			if (Number.isInteger(sessionTotal) && sessionTotal > 0) {
				capturedAmountCents = sessionTotal;
			}
		}

		if (!verifiedPaidOutcome) {
			throw new Error(
				'Unable to verify succeeded payment status before refunding superseded membership payment.'
			);
		}

		if (
			capturedAmountCents === null &&
			expectedAmount !== null &&
			Number.isInteger(expectedAmount) &&
			expectedAmount > 0
		) {
			capturedAmountCents = expectedAmount;
		}

		if (
			capturedAmountCents === null ||
			!Number.isInteger(capturedAmountCents) ||
			capturedAmountCents <= 0
		) {
			throw new Error(
				'Unable to determine captured payment amount to verify full duplicate refund.'
			);
		}

		const refundOutcome = await refundDuplicateStripePaymentSafely({
			stripe,
			stripeAccountId,
			paymentIntentId: resolvedPiId,
			chargeId: resolvedChargeId,
			capturedAmountCents,
			groupId,
			userId
		});

		const action = effectiveSubId ? 'canceled_and_refunded' : 'refunded_one_time';
		await markMembershipLoserReconciled(serviceSupabase, {
			groupId,
			userId,
			paymentKey,
			reconciliationAction: action,
			stripeRefundId: refundOutcome.refundId
		});

		return {
			ok: true,
			reconciliation_action: action,
			stripe_refund_id: refundOutcome.refundId
		};
	} catch (reconcileError) {
		const err = /** @type {any} */ (reconcileError);
		const partialOrPendingRefundId = cleanNullableText(err?.stripeRefundId, 255);
		const message =
			cleanText(err?.message, 500) || 'Unable to cancel or refund superseded membership payment.';
		console.error('Unable to reconcile superseded losing membership payment', {
			groupId,
			userId,
			paymentKey,
			subscriptionId: effectiveSubId,
			paymentIntentId: resolvedPiId,
			stripeRefundId: partialOrPendingRefundId,
			message
		});
		await markMembershipLoserReconciled(serviceSupabase, {
			groupId,
			userId,
			paymentKey,
			reconciliationAction: 'reconcile_failed',
			stripeRefundId: partialOrPendingRefundId,
			error: message
		}).catch((markErr) => {
			console.error('Unable to persist loser reconciliation error', markErr);
		});

		return {
			ok: false,
			retryable: true,
			error: message
		};
	}
}
