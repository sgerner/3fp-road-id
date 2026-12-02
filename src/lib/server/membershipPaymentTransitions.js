import { randomUUID } from 'node:crypto';
import {
	insertWithScopedContactFallback,
	isMissingScopedContactColumnError,
	stripScopedContactColumns
} from './membershipProgramAndContacts.js';

const ACTIVE_MEMBERSHIP_STATUSES = ['active', 'past_due', 'paused'];
const STALE_ZERO_RESERVATION_MS = 5 * 60 * 1000;
const CONFLICTING_ZERO_TIER_WINDOW_MS = 2 * 60 * 1000;

/** @type {Map<string, Promise<any>>} */
const inProcessReplacementChains = new Map();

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
		const nowMs = Date.now();
		const nowIso = new Date(nowMs).toISOString();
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

		/** @type {string | null} */
		let reclaimedZeroPredecessorSub = null;
		if (activeWinner && activeWinner.billing_type === 'zero') {
			const updatedMs = Date.parse(activeWinner.updated_at || activeWinner.created_at || '');
			if (Number.isFinite(updatedMs) && updatedMs < nowMs - STALE_ZERO_RESERVATION_MS) {
				reclaimedZeroPredecessorSub = cleanNullableText(
					activeWinner.observed_predecessor_sub_id,
					255
				);
				const { error: deleteStaleError } = await serviceSupabase
					.from('group_membership_payment_transitions')
					.delete()
					.eq('id', activeWinner.id);
				if (deleteStaleError) throw new Error(deleteStaleError.message);
				activeWinner = null;
			}
		}

		if (
			subId &&
			(winnerRows || []).some(
				(/** @type {any} */ row) =>
					(activeWinner || row?.resolution === 'winner_completed') &&
					(row?.observed_predecessor_sub_id === subId || row?.expected_predecessor_sub_id === subId)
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

		const effectiveCurrentSubId = currentSubId || reclaimedZeroPredecessorSub;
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
			if (expectedSub !== currentSubId && expectedSub !== effectiveCurrentSubId) {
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
					observed_predecessor_sub_id: effectiveCurrentSubId,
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

		const observedSub = effectiveCurrentSubId !== subId ? effectiveCurrentSubId : null;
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

	if (typeof serviceSupabase?.rpc === 'function') {
		const { data, error } = await serviceSupabase.rpc('reserve_group_membership_zero_transition', {
			p_group_id: groupId,
			p_user_id: userId,
			p_tier_id: normalizedTierId,
			p_interval_unit: normalizedInterval
		});
		if (error) throw new Error(error.message);
		return data;
	}

	return withInProcessReplacementLock(groupId, userId, async () => {
		const nowMs = Date.now();
		const nowIso = new Date(nowMs).toISOString();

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
			.select('*')
			.eq('group_id', groupId)
			.eq('user_id', userId)
			.eq('resolution', 'winner_pending')
			.limit(1);
		if (pendingError) throw new Error(pendingError.message);

		const activeWinner = pendingRows?.[0] || null;
		if (activeWinner) {
			if (activeWinner.billing_type !== 'zero') {
				return {
					ok: false,
					reason: 'winner_pending_conflict',
					current_subscription_id: currentSubId
				};
			}

			const updatedMs = Date.parse(activeWinner.updated_at || activeWinner.created_at || '');
			const isRecentConflictingTier =
				(activeWinner.tier_id || null) !== normalizedTierId &&
				(!Number.isFinite(updatedMs) || updatedMs > nowMs - CONFLICTING_ZERO_TIER_WINDOW_MS);
			if (isRecentConflictingTier) {
				return {
					ok: false,
					reason: 'winner_pending_conflict',
					current_subscription_id: currentSubId
				};
			}

			const priorObservedSub = cleanNullableText(activeWinner.observed_predecessor_sub_id, 255);
			if (currentSubId && priorObservedSub && currentSubId !== priorObservedSub) {
				return {
					ok: false,
					reason: 'predecessor_changed',
					current_subscription_id: currentSubId
				};
			}

			const observedSub = priorObservedSub || currentSubId;
			const { data: reusedRow, error: reuseError } = await serviceSupabase
				.from('group_membership_payment_transitions')
				.update({
					membership_id: currentMembership?.id || activeWinner.membership_id || null,
					observed_predecessor_sub_id: observedSub,
					tier_id: normalizedTierId,
					interval_unit: normalizedInterval,
					updated_at: nowIso
				})
				.eq('id', activeWinner.id)
				.select('*')
				.single();
			if (reuseError) throw new Error(reuseError.message);

			return {
				ok: true,
				reused: true,
				transition: reusedRow,
				membership: currentMembership,
				observed_predecessor_sub_id: observedSub
			};
		}

		const { data: completedRows, error: completedError } = await serviceSupabase
			.from('group_membership_payment_transitions')
			.select('transition_seq')
			.eq('group_id', groupId)
			.eq('user_id', userId)
			.eq('resolution', 'winner_completed')
			.order('transition_seq', { ascending: false })
			.limit(1);
		if (completedError) throw new Error(completedError.message);
		const completedSeq = Math.max(0, Number(completedRows?.[0]?.transition_seq) || 0);

		const { data: inserted, error: insertError } = await serviceSupabase
			.from('group_membership_payment_transitions')
			.insert({
				group_id: groupId,
				user_id: userId,
				membership_id: currentMembership?.id || null,
				payment_key: `zero:${randomUUID()}`,
				transition_seq: completedSeq + 1,
				billing_type: 'zero',
				observed_predecessor_sub_id: currentSubId,
				observed_predecessor_seq: completedSeq,
				resolution: 'winner_pending',
				tier_id: normalizedTierId,
				interval_unit: normalizedInterval,
				amount_cents: 0,
				created_at: nowIso,
				updated_at: nowIso
			})
			.select('*')
			.single();
		if (insertError) throw new Error(insertError.message);

		return {
			ok: true,
			reused: false,
			transition: inserted,
			membership: currentMembership,
			observed_predecessor_sub_id: currentSubId
		};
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

	if (typeof serviceSupabase?.rpc === 'function') {
		const { data, error } = await serviceSupabase.rpc('release_group_membership_zero_transition', {
			p_group_id: groupId,
			p_user_id: userId,
			p_payment_key: normalizedKey
		});
		if (error) throw new Error(error.message);
		return data;
	}

	return withInProcessReplacementLock(groupId, userId, async () => {
		const { data: existing, error: existingError } = await serviceSupabase
			.from('group_membership_payment_transitions')
			.select('*')
			.eq('group_id', groupId)
			.eq('user_id', userId)
			.eq('payment_key', normalizedKey)
			.maybeSingle();
		if (existingError) throw new Error(existingError.message);
		if (!existing || existing.billing_type !== 'zero' || existing.resolution !== 'winner_pending') {
			return { ok: true, released: false };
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

		let currentSubId = null;
		const membershipId = membershipRows?.[0]?.id || null;
		if (membershipId) {
			const { data: billingRow, error: billingError } = await serviceSupabase
				.from('group_membership_billing')
				.select('stripe_subscription_id')
				.eq('membership_id', membershipId)
				.maybeSingle();
			if (billingError) throw new Error(billingError.message);
			currentSubId = cleanNullableText(billingRow?.stripe_subscription_id, 255);
		}

		if (cleanNullableText(existing.observed_predecessor_sub_id, 255) && !currentSubId) {
			return { ok: true, released: false, preserved_for_recovery: true };
		}

		const { error: deleteError } = await serviceSupabase
			.from('group_membership_payment_transitions')
			.delete()
			.eq('id', existing.id);
		if (deleteError) throw new Error(deleteError.message);

		return { ok: true, released: true };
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

	if (typeof serviceSupabase?.rpc === 'function') {
		const { data, error } = await serviceSupabase.rpc('finalize_group_membership_zero_transition', {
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
		if (error) throw new Error(error.message);
		return data;
	}

	return withInProcessReplacementLock(groupId, userId, async () => {
		const nowIso = new Date().toISOString();

		const { data: transitionRow, error: transitionError } = await serviceSupabase
			.from('group_membership_payment_transitions')
			.select('*')
			.eq('group_id', groupId)
			.eq('user_id', userId)
			.eq('payment_key', normalizedKey)
			.maybeSingle();
		if (transitionError) throw new Error(transitionError.message);
		if (!transitionRow) {
			return { ok: false, reason: 'reservation_not_found' };
		}

		const { data: membershipRows, error: membershipError } = await serviceSupabase
			.from('group_memberships')
			.select('*')
			.eq('group_id', groupId)
			.eq('user_id', userId)
			.in('status', ACTIVE_MEMBERSHIP_STATUSES)
			.order('created_at', { ascending: false })
			.limit(1);
		if (membershipError) throw new Error(membershipError.message);
		const existingMembership = membershipRows?.[0] || null;
		const observedSub = cleanNullableText(transitionRow.observed_predecessor_sub_id, 255);

		if (transitionRow.resolution === 'winner_completed') {
			return {
				ok: true,
				already_completed: true,
				action: cleanText(transitionRow.reconciliation_action, 40) || 'changed_immediately',
				membership: existingMembership,
				superseded_subscription_id: observedSub,
				transition: transitionRow
			};
		}

		if (transitionRow.resolution !== 'winner_pending' || transitionRow.billing_type !== 'zero') {
			return {
				ok: false,
				reason: 'not_zero_winner_pending',
				transition: transitionRow
			};
		}

		/** @type {any | null} */
		let existingBilling = null;
		if (existingMembership?.id) {
			const { data: billingRow, error: billingError } = await serviceSupabase
				.from('group_membership_billing')
				.select('*')
				.eq('membership_id', existingMembership.id)
				.maybeSingle();
			if (billingError) throw new Error(billingError.message);
			existingBilling = billingRow || null;
		}

		const currentSubId = cleanNullableText(existingBilling?.stripe_subscription_id, 255);
		if (currentSubId && currentSubId !== observedSub) {
			return {
				ok: false,
				reason: 'predecessor_changed',
				current_subscription_id: currentSubId
			};
		}

		const billingSnapshot = existingBilling ? structuredClone(existingBilling) : null;
		const membershipSnapshot = existingMembership ? structuredClone(existingMembership) : null;
		/** @type {any[]} */
		let pendingRequestsSnapshot = [];
		if (existingMembership?.id) {
			const { data: pendingReqRows } = await serviceSupabase
				.from('group_membership_tier_change_requests')
				.select('*')
				.eq('membership_id', existingMembership.id)
				.eq('status', 'pending');
			pendingRequestsSnapshot = Array.isArray(pendingReqRows)
				? structuredClone(pendingReqRows)
				: [];
		}
		/** @type {any | null} */
		let applicationSnapshot = null;
		if (normalizedAppId) {
			const { data: appRow } = await serviceSupabase
				.from('group_membership_applications')
				.select('*')
				.eq('id', normalizedAppId)
				.maybeSingle();
			applicationSnapshot = appRow ? structuredClone(appRow) : null;
		}

		let billingMutated = false;
		let billingCreatedForExisting = false;
		let requestsMutated = false;
		/** @type {string | null} */
		let insertedMembershipId = null;
		let membershipMutated = false;
		let applicationMutated = false;

		try {
			/** @type {any} */
			let finalMembership = null;
			let action = 'changed_immediately';

			if (!existingMembership) {
				action = 'joined';
				const { data: inserted, error: insertError } = await insertWithScopedContactFallback(
					serviceSupabase,
					'group_memberships',
					{
						group_id: groupId,
						user_id: userId,
						tier_id: normalizedTierId,
						status: normalizedTargetStatus,
						source: normalizedSource,
						started_at: nowIso,
						renews_at: normalizedRenewsAt,
						interval_unit: normalizedInterval,
						contribution_amount_cents: 0,
						contact_full_name: contactFullName,
						contact_email: contactEmail,
						contact_phone: contactPhone,
						created_by_owner_id: null,
						created_from_application_id: normalizedAppId,
						created_at: nowIso,
						updated_at: nowIso
					}
				);
				if (insertError) throw new Error(insertError.message);
				insertedMembershipId = inserted?.id || null;
				finalMembership = inserted;
			} else {
				if (observedSub) {
					const billingPayload = {
						membership_id: existingMembership.id,
						stripe_customer_id: existingBilling?.stripe_customer_id ?? null,
						stripe_subscription_id: null,
						stripe_price_id: null,
						last_payment_status: 'canceled',
						next_billing_at: null,
						created_at: existingBilling?.created_at || nowIso,
						updated_at: nowIso
					};
					const { error: upsertBillingError } = await serviceSupabase
						.from('group_membership_billing')
						.upsert(billingPayload, { onConflict: 'membership_id' })
						.select('*')
						.single();
					if (upsertBillingError) throw new Error(upsertBillingError.message);
					billingMutated = true;
					billingCreatedForExisting = !billingSnapshot;
				} else if (existingBilling) {
					const billingPayload = {
						membership_id: existingMembership.id,
						stripe_customer_id: existingBilling.stripe_customer_id ?? null,
						stripe_subscription_id: null,
						stripe_price_id: null,
						last_payment_status: existingBilling.last_payment_status ?? null,
						next_billing_at: null,
						created_at: existingBilling.created_at || nowIso,
						updated_at: nowIso
					};
					const { error: upsertBillingError } = await serviceSupabase
						.from('group_membership_billing')
						.upsert(billingPayload, { onConflict: 'membership_id' })
						.select('*')
						.single();
					if (upsertBillingError) throw new Error(upsertBillingError.message);
					billingMutated = true;
				}

				const { error: cancelRequestsError } = await serviceSupabase
					.from('group_membership_tier_change_requests')
					.update({ status: 'cancelled', updated_at: nowIso })
					.eq('membership_id', existingMembership.id)
					.eq('status', 'pending');
				if (cancelRequestsError) throw new Error(cancelRequestsError.message);
				requestsMutated = pendingRequestsSnapshot.length > 0;

				const nextRenewsAt = isOneTime
					? null
					: observedSub ||
						  existingMembership.tier_id !== normalizedTierId ||
						  existingMembership.interval_unit !== normalizedInterval ||
						  !existingMembership.renews_at
						? normalizedRenewsAt
						: existingMembership.renews_at;

				const nextStatus =
					existingMembership.status === 'active'
						? normalizedTargetStatus
						: existingMembership.status;

				/** @type {Record<string, any>} */
				const contactUpdates = {};
				if (contactFullName && contactFullName !== existingMembership.contact_full_name) {
					contactUpdates.contact_full_name = contactFullName;
				}
				if (contactEmail && contactEmail !== existingMembership.contact_email) {
					contactUpdates.contact_email = contactEmail;
				}
				if (contactPhone && contactPhone !== existingMembership.contact_phone) {
					contactUpdates.contact_phone = contactPhone;
				}

				const membershipUpdates = {
					...contactUpdates,
					tier_id: normalizedTierId,
					status: nextStatus,
					contribution_amount_cents: 0,
					renews_at: nextRenewsAt,
					interval_unit: normalizedInterval,
					cancel_at_period_end: false,
					ends_at: null,
					updated_at: nowIso
				};

				/** @type {Record<string, any>} */
				let appliedUpdates = membershipUpdates;
				let { data: updatedRows, error: updateError } = await serviceSupabase
					.from('group_memberships')
					.update(membershipUpdates)
					.eq('id', existingMembership.id)
					.select('*');
				if (updateError && isMissingScopedContactColumnError(updateError)) {
					appliedUpdates = stripScopedContactColumns(membershipUpdates) || {};
					({ data: updatedRows, error: updateError } = await serviceSupabase
						.from('group_memberships')
						.update(appliedUpdates)
						.eq('id', existingMembership.id)
						.select('*'));
				}
				if (updateError) throw new Error(updateError.message);
				membershipMutated = true;

				finalMembership = Array.isArray(updatedRows)
					? updatedRows[0] || { ...existingMembership, ...appliedUpdates }
					: updatedRows || { ...existingMembership, ...appliedUpdates };
			}

			if (normalizedAppId) {
				const { error: appUpdateError } = await serviceSupabase
					.from('group_membership_applications')
					.update({ status: 'completed', updated_at: nowIso })
					.eq('id', normalizedAppId)
					.eq('group_id', groupId)
					.eq('user_id', userId)
					.in('status', ['approved', 'payment_pending']);
				if (appUpdateError) throw new Error(appUpdateError.message);
				applicationMutated = Boolean(applicationSnapshot);
			}

			const { data: completedTransition, error: completeError } = await serviceSupabase
				.from('group_membership_payment_transitions')
				.update({
					resolution: 'winner_completed',
					reconciliation_action: action,
					membership_id: finalMembership?.id || existingMembership?.id || null,
					tier_id: normalizedTierId,
					interval_unit: normalizedInterval,
					last_error: null,
					completed_at: nowIso,
					updated_at: nowIso
				})
				.eq('id', transitionRow.id)
				.select('*')
				.single();
			if (completeError) throw new Error(completeError.message);

			return {
				ok: true,
				already_completed: false,
				action,
				membership: finalMembership,
				superseded_subscription_id: observedSub,
				transition: completedTransition
			};
		} catch (finalizeError) {
			if (applicationMutated && applicationSnapshot?.id) {
				await Promise.resolve(
					serviceSupabase
						.from('group_membership_applications')
						.update(applicationSnapshot)
						.eq('id', applicationSnapshot.id)
				).catch(() => {});
			}
			if (insertedMembershipId) {
				await Promise.resolve(
					serviceSupabase.from('group_memberships').delete().eq('id', insertedMembershipId)
				).catch(() => {});
			} else if (membershipMutated && membershipSnapshot?.id) {
				await Promise.resolve(
					serviceSupabase
						.from('group_memberships')
						.update(membershipSnapshot)
						.eq('id', membershipSnapshot.id)
				).catch(() => {});
			}
			if (requestsMutated) {
				for (const reqRow of pendingRequestsSnapshot) {
					if (!reqRow?.id) continue;
					await Promise.resolve(
						serviceSupabase
							.from('group_membership_tier_change_requests')
							.update(reqRow)
							.eq('id', reqRow.id)
					).catch(() => {});
				}
			}
			if (billingMutated && existingMembership?.id) {
				if (billingCreatedForExisting) {
					await Promise.resolve(
						serviceSupabase
							.from('group_membership_billing')
							.delete()
							.eq('membership_id', existingMembership.id)
					).catch(() => {});
				} else if (billingSnapshot) {
					await Promise.resolve(
						serviceSupabase
							.from('group_membership_billing')
							.update(billingSnapshot)
							.eq('membership_id', existingMembership.id)
					).catch(() => {});
				}
			}
			throw finalizeError;
		}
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
