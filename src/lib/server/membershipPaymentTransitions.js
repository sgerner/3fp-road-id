import { randomUUID } from 'node:crypto';

const ACTIVE_MEMBERSHIP_STATUSES = ['active', 'past_due', 'paused'];

/** @type {Map<string, Promise<any>>} */
const inProcessReplacementChains = new Map();

/** @type {Map<string, Promise<{ refundId: string | null, alreadyRefunded: boolean }>>} */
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
 * @template T
 * @param {string} groupId
 * @param {string} userId
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withInProcessReplacementLock(groupId, userId, fn) {
	const key = `${groupId}:${userId}`;
	const prev = inProcessReplacementChains.get(key) || Promise.resolve();
	let release = () => {};
	const gate = new Promise((resolve) => {
		release = /** @type {() => void} */ (resolve);
	});
	const nextChain = prev.then(() => gate);
	inProcessReplacementChains.set(key, nextChain);

	await prev;
	try {
		return await fn();
	} finally {
		release();
		if (inProcessReplacementChains.get(key) === nextChain) {
			inProcessReplacementChains.delete(key);
		}
	}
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
 * @returns {Promise<boolean>}
 */
export async function hasAnyPendingWinnerTransition(serviceSupabase, groupId, userId) {
	if (!serviceSupabase || !groupId || !userId) return false;
	const { data: rows, error } = await serviceSupabase
		.from('group_membership_payment_transitions')
		.select('id')
		.eq('group_id', groupId)
		.eq('user_id', userId)
		.eq('resolution', 'winner_pending')
		.limit(1);
	if (error) throw new Error(error.message);
	return Boolean(rows?.length);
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
		.select('id,observed_predecessor_sub_id,stripe_subscription_id')
		.eq('group_id', groupId)
		.eq('user_id', userId)
		.eq('resolution', 'winner_pending');
	if (error) throw new Error(error.message);
	return (rows || []).some(
		(/** @type {any} */ row) =>
			row?.observed_predecessor_sub_id === subId || row?.stripe_subscription_id !== subId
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

	if (typeof serviceSupabase?.rpc === 'function') {
		const { data, error } = await serviceSupabase.rpc('claim_group_membership_payment_transition', {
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
			p_amount_cents:
				amountCents === null || amountCents === undefined ? null : Number(amountCents),
			p_force_loser: Boolean(forceLoser)
		});
		if (error) throw new Error(error.message);
		return data;
	}

	return withInProcessReplacementLock(groupId, userId, async () => {
		const nowIso = new Date().toISOString();
		const normalizedKey = cleanText(paymentKey, 255);
		const subId = cleanNullableText(stripeSubscriptionId, 255);
		const piId = cleanNullableText(stripePaymentIntentId, 255);
		const chId = cleanNullableText(stripeChargeId, 255);
		const inId = cleanNullableText(stripeInvoiceId, 255);
		const csId = cleanNullableText(stripeCheckoutSessionId, 255);
		const expectedSubRaw = cleanNullableText(expectedPredecessorSubId, 255);
		const expectedSeq =
			expectedPredecessorSeq === null || expectedPredecessorSeq === undefined
				? null
				: Number(expectedPredecessorSeq);

		const { data: membershipRows, error: membershipError } = await serviceSupabase
			.from('group_memberships')
			.select('*')
			.eq('group_id', groupId)
			.eq('user_id', userId)
			.in('status', ACTIVE_MEMBERSHIP_STATUSES)
			.order('created_at', { ascending: false })
			.limit(1);
		if (membershipError) throw new Error(membershipError.message);
		const currentMembership = membershipRows?.[0] || null;

		let currentSubId = null;
		if (currentMembership?.id) {
			const { data: billingRow, error: billingError } = await serviceSupabase
				.from('group_membership_billing')
				.select('*')
				.eq('membership_id', currentMembership.id)
				.maybeSingle();
			if (billingError) throw new Error(billingError.message);
			currentSubId = cleanNullableText(billingRow?.stripe_subscription_id, 255);
		}

		const { data: winnerRows, error: winnersError } = await serviceSupabase
			.from('group_membership_payment_transitions')
			.select('*')
			.eq('group_id', groupId)
			.eq('user_id', userId)
			.in('resolution', ['winner_pending', 'winner_completed']);
		if (winnersError) throw new Error(winnersError.message);

		let latestWinnerSeq = 0;
		let completedWinnerSeq = 0;
		/** @type {any | null} */
		let activeWinner = null;
		for (const row of winnerRows || []) {
			const seq = Number(row?.transition_seq) || 0;
			if (seq > latestWinnerSeq) latestWinnerSeq = seq;
			if (row?.resolution === 'winner_completed' && seq > completedWinnerSeq) {
				completedWinnerSeq = seq;
			}
			if (row?.resolution === 'winner_pending' && !activeWinner) {
				activeWinner = row;
			}
		}

		let { data: existing, error: existingError } = await serviceSupabase
			.from('group_membership_payment_transitions')
			.select('*')
			.eq('group_id', groupId)
			.eq('payment_key', normalizedKey)
			.maybeSingle();
		if (existingError) throw new Error(existingError.message);

		if (existing) {
			if (
				(subId && !existing.stripe_subscription_id) ||
				(piId && !existing.stripe_payment_intent_id) ||
				(chId && !existing.stripe_charge_id) ||
				(inId && !existing.stripe_invoice_id) ||
				(csId && !existing.stripe_checkout_session_id)
			) {
				const patch = {
					stripe_subscription_id: existing.stripe_subscription_id || subId,
					stripe_payment_intent_id: existing.stripe_payment_intent_id || piId,
					stripe_charge_id: existing.stripe_charge_id || chId,
					stripe_invoice_id: existing.stripe_invoice_id || inId,
					stripe_checkout_session_id: existing.stripe_checkout_session_id || csId,
					updated_at: nowIso
				};
				const { data: patched, error: patchError } = await serviceSupabase
					.from('group_membership_payment_transitions')
					.update(patch)
					.eq('id', existing.id)
					.select('*')
					.single();
				if (patchError) throw new Error(patchError.message);
				existing = patched;
			}

			const resolvedMembershipId = currentMembership?.id || existing.membership_id || null;
			if (existing.resolution === 'winner_completed') {
				if (
					Number(existing.transition_seq || 0) < latestWinnerSeq ||
					(subId && currentSubId !== subId)
				) {
					return {
						outcome: 'superseded_historical_winner',
						transition: existing,
						membership_id: resolvedMembershipId,
						current_subscription_id: currentSubId,
						completed_seq: completedWinnerSeq
					};
				}
				return {
					outcome: 'already_completed_winner',
					transition: existing,
					membership_id: resolvedMembershipId,
					current_subscription_id: currentSubId,
					completed_seq: completedWinnerSeq
				};
			}

			if (existing.resolution === 'winner_pending') {
				return {
					outcome: 'winner_pending',
					transition: existing,
					membership_id: resolvedMembershipId,
					current_subscription_id: currentSubId,
					completed_seq: completedWinnerSeq
				};
			}

			if (existing.resolution === 'loser_pending') {
				return {
					outcome: 'loser_pending',
					transition: existing,
					membership_id: resolvedMembershipId,
					current_subscription_id: currentSubId,
					completed_seq: completedWinnerSeq
				};
			}

			return {
				outcome: 'already_reconciled_loser',
				transition: existing,
				membership_id: resolvedMembershipId,
				current_subscription_id: currentSubId,
				completed_seq: completedWinnerSeq
			};
		}

		if (
			subId &&
			(winnerRows || []).some(
				(/** @type {any} */ row) =>
					row?.observed_predecessor_sub_id === subId || row?.expected_predecessor_sub_id === subId
			)
		) {
			return {
				outcome: 'superseded_historical_winner',
				transition: null,
				membership_id: currentMembership?.id || null,
				current_subscription_id: currentSubId,
				completed_seq: completedWinnerSeq
			};
		}

		const isSameCurrentSub = Boolean(subId && currentSubId === subId);
		let isLoser = false;
		/** @type {string | null} */
		let loserReason = null;

		if (forceLoser) {
			isLoser = true;
			loserReason = 'forced_stale_or_conflicting';
		} else if (activeWinner) {
			isLoser = true;
			loserReason = 'concurrent_winner_pending';
		} else if (!isSameCurrentSub && expectedSeq !== null && expectedSeq !== completedWinnerSeq) {
			isLoser = true;
			loserReason = 'predecessor_seq_mismatch';
		} else if (!isSameCurrentSub && expectedSubRaw !== null) {
			const expectedSub = expectedSubRaw.toLowerCase() === 'none' ? null : expectedSubRaw;
			if (expectedSub !== currentSubId) {
				isLoser = true;
				loserReason = 'predecessor_sub_mismatch';
			}
		}

		if (isLoser) {
			const { data: insertedLoser, error: insertLoserError } = await serviceSupabase
				.from('group_membership_payment_transitions')
				.insert({
					group_id: groupId,
					user_id: userId,
					membership_id: currentMembership?.id || null,
					payment_key: normalizedKey,
					transition_seq: completedWinnerSeq,
					billing_type: billingType,
					stripe_subscription_id: subId,
					stripe_payment_intent_id: piId,
					stripe_charge_id: chId,
					stripe_invoice_id: inId,
					stripe_checkout_session_id: csId,
					expected_predecessor_sub_id: expectedSubRaw,
					expected_predecessor_seq: expectedSeq,
					observed_predecessor_sub_id: currentSubId,
					observed_predecessor_seq: completedWinnerSeq,
					resolution: 'loser_pending',
					reconciliation_action: loserReason,
					tier_id: cleanNullableText(tierId, 64),
					interval_unit: cleanNullableText(intervalUnit, 16),
					amount_cents:
						amountCents === null || amountCents === undefined ? null : Number(amountCents),
					created_at: nowIso,
					updated_at: nowIso
				})
				.select('*')
				.single();
			if (insertLoserError) throw new Error(insertLoserError.message);

			return {
				outcome: 'loser_pending',
				reason: loserReason,
				transition: insertedLoser,
				membership_id: currentMembership?.id || null,
				current_subscription_id: currentSubId,
				completed_seq: completedWinnerSeq
			};
		}

		const observedSub = currentSubId !== subId ? currentSubId : null;
		const { data: insertedWinner, error: insertWinnerError } = await serviceSupabase
			.from('group_membership_payment_transitions')
			.insert({
				group_id: groupId,
				user_id: userId,
				membership_id: currentMembership?.id || null,
				payment_key: normalizedKey,
				transition_seq: completedWinnerSeq + 1,
				billing_type: billingType,
				stripe_subscription_id: subId,
				stripe_payment_intent_id: piId,
				stripe_charge_id: chId,
				stripe_invoice_id: inId,
				stripe_checkout_session_id: csId,
				expected_predecessor_sub_id: expectedSubRaw,
				expected_predecessor_seq: expectedSeq,
				observed_predecessor_sub_id: observedSub,
				observed_predecessor_seq: completedWinnerSeq,
				resolution: 'winner_pending',
				tier_id: cleanNullableText(tierId, 64),
				interval_unit: cleanNullableText(intervalUnit, 16),
				amount_cents:
					amountCents === null || amountCents === undefined ? null : Number(amountCents),
				created_at: nowIso,
				updated_at: nowIso
			})
			.select('*')
			.single();
		if (insertWinnerError) throw new Error(insertWinnerError.message);

		return {
			outcome: 'winner_pending',
			transition: insertedWinner,
			membership_id: currentMembership?.id || null,
			current_subscription_id: currentSubId,
			completed_seq: completedWinnerSeq
		};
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
	if (typeof serviceSupabase?.rpc === 'function') {
		const { data, error } = await serviceSupabase.rpc(
			'complete_group_membership_payment_transition',
			{
				p_group_id: groupId,
				p_user_id: userId,
				p_payment_key: paymentKey,
				p_membership_id: cleanNullableText(membershipId, 64)
			}
		);
		if (error) throw new Error(error.message);
		if (data?.ok === false) {
			throw new Error(
				`Unable to complete membership payment transition (${data.reason || 'unknown'}).`
			);
		}
		return data;
	}

	return withInProcessReplacementLock(groupId, userId, async () => {
		const nowIso = new Date().toISOString();
		const { data: existing, error: existingError } = await serviceSupabase
			.from('group_membership_payment_transitions')
			.select('*')
			.eq('group_id', groupId)
			.eq('user_id', userId)
			.eq('payment_key', paymentKey)
			.maybeSingle();
		if (existingError) throw new Error(existingError.message);
		if (!existing) {
			throw new Error('Unable to complete membership payment transition (not_found).');
		}
		if (existing.resolution === 'winner_completed') {
			return { ok: true, already_completed: true, transition: existing };
		}
		if (existing.resolution !== 'winner_pending') {
			throw new Error('Unable to complete membership payment transition (not_winner_pending).');
		}
		const { data: updated, error: updateError } = await serviceSupabase
			.from('group_membership_payment_transitions')
			.update({
				resolution: 'winner_completed',
				membership_id: cleanNullableText(membershipId, 64) || existing.membership_id || null,
				last_error: null,
				completed_at: nowIso,
				updated_at: nowIso
			})
			.eq('id', existing.id)
			.select('*')
			.single();
		if (updateError) throw new Error(updateError.message);
		return { ok: true, already_completed: false, transition: updated };
	});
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
	if (typeof serviceSupabase?.rpc === 'function') {
		const { data, error: rpcError } = await serviceSupabase.rpc(
			'mark_group_membership_loser_reconciled',
			{
				p_group_id: groupId,
				p_user_id: userId,
				p_payment_key: paymentKey,
				p_reconciliation_action: cleanText(reconciliationAction || 'reconciled', 80),
				p_stripe_refund_id: cleanNullableText(stripeRefundId, 255),
				p_error: cleanNullableText(error, 500)
			}
		);
		if (rpcError) throw new Error(rpcError.message);
		return data;
	}

	return withInProcessReplacementLock(groupId, userId, async () => {
		const nowIso = new Date().toISOString();
		const { data: existing, error: existingError } = await serviceSupabase
			.from('group_membership_payment_transitions')
			.select('*')
			.eq('group_id', groupId)
			.eq('user_id', userId)
			.eq('payment_key', paymentKey)
			.maybeSingle();
		if (existingError) throw new Error(existingError.message);
		if (!existing) return { ok: false, reason: 'not_found' };
		if (existing.resolution === 'loser_reconciled') {
			return {
				ok: true,
				reconciled: true,
				already_reconciled: true,
				transition: existing
			};
		}
		if (existing.resolution !== 'loser_pending') {
			return { ok: false, reason: 'not_loser_pending', transition: existing };
		}

		const normalizedError = cleanNullableText(error, 500);
		const normalizedRefundId = cleanNullableText(stripeRefundId, 255);
		if (normalizedError) {
			const { data: updatedErr, error: updateErr } = await serviceSupabase
				.from('group_membership_payment_transitions')
				.update({
					stripe_refund_id: normalizedRefundId || existing.stripe_refund_id || null,
					last_error: normalizedError,
					updated_at: nowIso
				})
				.eq('id', existing.id)
				.select('*')
				.single();
			if (updateErr) throw new Error(updateErr.message);
			return { ok: true, reconciled: false, transition: updatedErr };
		}

		const { data: updated, error: updateError } = await serviceSupabase
			.from('group_membership_payment_transitions')
			.update({
				resolution: 'loser_reconciled',
				reconciliation_action: cleanText(reconciliationAction || 'reconciled', 80),
				stripe_refund_id: normalizedRefundId || existing.stripe_refund_id || null,
				last_error: null,
				completed_at: nowIso,
				updated_at: nowIso
			})
			.eq('id', existing.id)
			.select('*')
			.single();
		if (updateError) throw new Error(updateError.message);
		return {
			ok: true,
			reconciled: true,
			already_reconciled: false,
			transition: updated
		};
	});
}

/**
 * @param {any} serviceSupabase
 * @param {{
 *   groupId: string,
 *   userId: string,
 *   membershipId?: string | null,
 *   observedPredecessorSubId?: string | null,
 *   tierId?: string | null,
 *   intervalUnit?: string | null
 * }} params
 */
export async function recordZeroMembershipTransition(
	serviceSupabase,
	{
		groupId,
		userId,
		membershipId = null,
		observedPredecessorSubId = null,
		tierId = null,
		intervalUnit = null
	}
) {
	if (typeof serviceSupabase?.rpc === 'function') {
		const { data, error } = await serviceSupabase.rpc('record_group_membership_zero_transition', {
			p_group_id: groupId,
			p_user_id: userId,
			p_membership_id: cleanNullableText(membershipId, 64),
			p_observed_predecessor_sub_id: cleanNullableText(observedPredecessorSubId, 255),
			p_tier_id: cleanNullableText(tierId, 64),
			p_interval_unit: cleanNullableText(intervalUnit, 16)
		});
		if (error) throw new Error(error.message);
		return data;
	}

	return withInProcessReplacementLock(groupId, userId, async () => {
		const nowIso = new Date().toISOString();
		const observedSub = cleanNullableText(observedPredecessorSubId, 255);

		const { data: membershipRows, error: membershipError } = await serviceSupabase
			.from('group_memberships')
			.select('*')
			.eq('group_id', groupId)
			.eq('user_id', userId)
			.in('status', ACTIVE_MEMBERSHIP_STATUSES)
			.order('created_at', { ascending: false })
			.limit(1);
		if (membershipError) throw new Error(membershipError.message);
		const currentMembership = membershipRows?.[0] || null;

		let currentSubId = null;
		if (currentMembership?.id) {
			const { data: billingRow, error: billingError } = await serviceSupabase
				.from('group_membership_billing')
				.select('*')
				.eq('membership_id', currentMembership.id)
				.maybeSingle();
			if (billingError) throw new Error(billingError.message);
			currentSubId = cleanNullableText(billingRow?.stripe_subscription_id, 255);
		}

		const { data: pendingRows, error: pendingError } = await serviceSupabase
			.from('group_membership_payment_transitions')
			.select('id')
			.eq('group_id', groupId)
			.eq('user_id', userId)
			.eq('resolution', 'winner_pending')
			.limit(1);
		if (pendingError) throw new Error(pendingError.message);
		if (pendingRows?.length) {
			return {
				ok: false,
				reason: 'winner_pending_conflict',
				current_subscription_id: currentSubId
			};
		}

		if (currentSubId && currentSubId !== observedSub) {
			return {
				ok: false,
				reason: 'predecessor_changed',
				current_subscription_id: currentSubId
			};
		}

		const { data: completedRows, error: completedError } = await serviceSupabase
			.from('group_membership_payment_transitions')
			.select('*')
			.eq('group_id', groupId)
			.eq('user_id', userId)
			.eq('resolution', 'winner_completed')
			.order('transition_seq', { ascending: false })
			.limit(1);
		if (completedError) throw new Error(completedError.message);

		const lastWinner = completedRows?.[0] || null;
		const completedSeq = Math.max(0, Number(lastWinner?.transition_seq) || 0);
		if (
			completedSeq > 0 &&
			(!currentSubId || currentSubId === observedSub) &&
			lastWinner?.billing_type === 'zero' &&
			(lastWinner?.tier_id || null) === (cleanNullableText(tierId, 64) || null) &&
			(lastWinner?.observed_predecessor_sub_id || null) === (observedSub || null)
		) {
			return {
				ok: true,
				already_recorded: true,
				transition: lastWinner
			};
		}

		const { data: inserted, error: insertError } = await serviceSupabase
			.from('group_membership_payment_transitions')
			.insert({
				group_id: groupId,
				user_id: userId,
				membership_id: cleanNullableText(membershipId, 64) || currentMembership?.id || null,
				payment_key: `zero:${randomUUID()}`,
				transition_seq: completedSeq + 1,
				billing_type: 'zero',
				observed_predecessor_sub_id: observedSub,
				observed_predecessor_seq: completedSeq,
				resolution: 'winner_completed',
				tier_id: cleanNullableText(tierId, 64),
				interval_unit: cleanNullableText(intervalUnit, 16),
				amount_cents: 0,
				created_at: nowIso,
				updated_at: nowIso,
				completed_at: nowIso
			})
			.select('*')
			.single();
		if (insertError) throw new Error(insertError.message);

		return {
			ok: true,
			already_recorded: false,
			transition: inserted
		};
	});
}

/**
 * @param {{
 *   stripe: any,
 *   stripeAccountId: string,
 *   paymentIntentId: string | null,
 *   chargeId: string | null,
 *   groupId: string,
 *   userId: string
 * }} options
 * @returns {Promise<{ refundId: string | null, alreadyRefunded: boolean }>}
 */
async function refundDuplicateStripePaymentSafely({
	stripe,
	stripeAccountId,
	paymentIntentId,
	chargeId,
	groupId,
	userId
}) {
	const targetKey = paymentIntentId ? `pi:${paymentIntentId}` : `ch:${chargeId}`;
	const inFlightKey = `${stripeAccountId}:${targetKey}`;
	const existingPromise = inFlightDuplicateRefunds.get(inFlightKey);
	if (existingPromise) return existingPromise;

	const runRefund = async () => {
		const stripeOptions = { stripeAccount: stripeAccountId };

		if (typeof stripe?.refunds?.list === 'function') {
			const listQuery = paymentIntentId
				? { payment_intent: paymentIntentId, limit: 5 }
				: { charge: chargeId, limit: 5 };
			const existingRefunds = await stripe.refunds.list(listQuery, stripeOptions);
			const validRefund = (existingRefunds?.data || []).find(
				(/** @type {any} */ entry) =>
					entry?.id && !['failed', 'canceled'].includes(cleanText(entry?.status, 40))
			);
			if (validRefund?.id) {
				return { refundId: String(validRefund.id), alreadyRefunded: true };
			}
		}

		if (typeof stripe?.refunds?.create !== 'function') {
			throw new Error('Stripe refunds API is unavailable to refund duplicate membership payment.');
		}

		try {
			const refund = await stripe.refunds.create(
				{
					...(paymentIntentId ? { payment_intent: paymentIntentId } : { charge: chargeId }),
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
			return {
				refundId: extractStripeId(refund) || null,
				alreadyRefunded: false
			};
		} catch (refundError) {
			const err = /** @type {any} */ (refundError);
			const errCode = err?.code || err?.raw?.code || '';
			if (
				errCode === 'charge_already_refunded' ||
				/already been refunded/i.test(String(err?.message || ''))
			) {
				return { refundId: null, alreadyRefunded: true };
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
 * Cancels any losing subscription and cancels or refunds its payment, then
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
		let invoiceObj = null;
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

		if (
			!effectiveSubId &&
			!resolvedPiId &&
			!resolvedChargeId &&
			resolvedSessionId &&
			typeof stripe?.checkout?.sessions?.retrieve === 'function'
		) {
			const sessionObj = await stripe.checkout.sessions.retrieve(
				resolvedSessionId,
				{},
				stripeOptions
			);
			resolvedPiId = extractStripeId(sessionObj?.payment_intent) || resolvedPiId;
		}

		const persistedRefundId = cleanNullableText(transition?.stripe_refund_id, 255);
		if (persistedRefundId) {
			const action = effectiveSubId ? 'canceled_and_refunded' : 'refunded_one_time';
			await markMembershipLoserReconciled(serviceSupabase, {
				groupId,
				userId,
				paymentKey,
				reconciliationAction: action,
				stripeRefundId: persistedRefundId
			});
			return {
				ok: true,
				reconciliation_action: action,
				stripe_refund_id: persistedRefundId
			};
		}

		const expectedAmount =
			amountCents !== null && amountCents !== undefined
				? Number(amountCents)
				: transition?.amount_cents !== null && transition?.amount_cents !== undefined
					? Number(transition.amount_cents)
					: null;
		const invoiceZeroPaid =
			invoiceObj &&
			invoiceObj.amount_paid !== undefined &&
			invoiceObj.amount_paid !== null &&
			Number(invoiceObj.amount_paid) === 0;

		if (!resolvedPiId && !resolvedChargeId) {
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

		if (resolvedPiId && typeof stripe?.paymentIntents?.retrieve === 'function') {
			const intentObj = await stripe.paymentIntents.retrieve(resolvedPiId, {}, stripeOptions);
			const intentStatus = cleanText(intentObj?.status, 40);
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
				].includes(intentStatus) &&
				typeof stripe?.paymentIntents?.cancel === 'function'
			) {
				await stripe.paymentIntents.cancel(resolvedPiId, {}, stripeOptions);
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
		}

		const refundOutcome = await refundDuplicateStripePaymentSafely({
			stripe,
			stripeAccountId,
			paymentIntentId: resolvedPiId,
			chargeId: resolvedChargeId,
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
		const message =
			cleanText(err?.message, 500) || 'Unable to cancel or refund superseded membership payment.';
		console.error('Unable to reconcile superseded losing membership payment', {
			groupId,
			userId,
			paymentKey,
			subscriptionId: effectiveSubId,
			paymentIntentId: resolvedPiId,
			message
		});
		await markMembershipLoserReconciled(serviceSupabase, {
			groupId,
			userId,
			paymentKey,
			reconciliationAction: 'reconcile_failed',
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
