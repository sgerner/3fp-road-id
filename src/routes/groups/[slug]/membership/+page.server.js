import * as privateEnv from '$app/env/private';
import { error, redirect } from '@sveltejs/kit';
import { deriveMembershipFlowModel } from '#lib/groups/membershipFlowModel';
import { MEMBERSHIP_HANDOFF_QUERY_PARAM } from '#lib/groups/membershipHandoff';
import { getGroupClaimStatus } from '#lib/server/groupClaimStatus';
import {
	buildMembershipHandoffEnvSource,
	resolveMembershipViewerContactState
} from '#lib/server/membershipHandoffCrypto';
import { finalizeMembershipPaymentIntent, joinMembership } from '#lib/server/memberships';
import { resolveVerifiedSession } from '#lib/server/session';
import {
	createRequestSupabaseClient,
	createServiceSupabaseClient
} from '#lib/server/supabaseClient';
import { isTurnstileEnabled } from '#lib/server/turnstile';

async function safeJson(fetchPromise, fallback = null) {
	try {
		const response = await fetchPromise;
		const payload = await response.json().catch(() => ({}));
		if (!response.ok) return fallback;
		return payload?.data ?? fallback;
	} catch {
		return fallback;
	}
}

export const load = async ({ params, url, fetch, cookies, setHeaders }) => {
	const slug = params.slug;
	const handoffToken = url.searchParams.get(MEMBERSHIP_HANDOFF_QUERY_PARAM) || '';
	setHeaders?.({
		'cache-control': 'private, no-store',
		...(handoffToken ? { 'referrer-policy': 'no-referrer' } : {})
	});
	const paymentIntentId = (url.searchParams.get('payment_intent') || '').trim();
	const subscriptionId = (url.searchParams.get('subscription_id') || '').trim();
	const redirectStatus = (url.searchParams.get('redirect_status') || '').trim().toLowerCase();

	let groupResponse;
	try {
		groupResponse = await fetch(`/api/v1/groups?slug=eq.${encodeURIComponent(slug)}&single=true`);
	} catch (err) {
		console.error('Unable to load membership group', err);
		throw error(
			503,
			'This membership page is temporarily unavailable. Please try again in a moment.'
		);
	}

	if (groupResponse.status === 404) {
		throw error(404, 'Group not found.');
	}
	if (!groupResponse.ok) {
		console.error('Unable to load membership group: upstream status', groupResponse.status);
		throw error(
			503,
			'This membership page is temporarily unavailable. Please try again in a moment.'
		);
	}

	let groupPayload;
	try {
		groupPayload = await groupResponse.json();
	} catch (err) {
		console.error('Unable to parse membership group response', err);
		throw error(
			503,
			'This membership page is temporarily unavailable. Please try again in a moment.'
		);
	}

	if (!groupPayload || typeof groupPayload !== 'object' || groupPayload.error) {
		console.error('Unable to load membership group: invalid payload', groupPayload?.error);
		throw error(
			503,
			'This membership page is temporarily unavailable. Please try again in a moment.'
		);
	}

	const group = groupPayload.data ?? null;
	if (!group) {
		throw error(404, 'Group not found.');
	}

	const serviceSupabase = createServiceSupabaseClient();
	const [programData, claimStatus] = await Promise.all([
		safeJson(
			fetch(`/api/groups/${encodeURIComponent(slug)}/membership/program?include_inactive=false`),
			null
		),
		serviceSupabase
			? getGroupClaimStatus(serviceSupabase, group.id).catch(() => false)
			: Promise.resolve(false)
	]);

	let paymentRedirect = null;
	if (redirectStatus === 'failed') {
		paymentRedirect = {
			status: 'failed',
			completed: false,
			payment_intent_id: paymentIntentId || null,
			subscription_id: subscriptionId || null,
			payment_status: 'failed',
			error: 'Your payment was not completed. Please check your payment details and try again.'
		};
	} else if (paymentIntentId || subscriptionId) {
		const finalizeResult = await finalizeMembershipPaymentIntent({
			cookies,
			groupSlug: slug,
			payload: {
				payment_intent_id: paymentIntentId || null,
				subscription_id: subscriptionId || null
			},
			fetchImpl: fetch
		});
		if (!finalizeResult?.ok) {
			paymentRedirect = {
				status: 'failed',
				completed: false,
				payment_intent_id: paymentIntentId || null,
				subscription_id: subscriptionId || null,
				payment_status: 'failed',
				error: finalizeResult?.error || 'Unable to verify membership payment.'
			};
		} else if (finalizeResult.data?.completed === true) {
			paymentRedirect = {
				status: 'succeeded',
				completed: true,
				membership_id: finalizeResult.data.membership_id || null,
				payment_intent_id: paymentIntentId || null,
				subscription_id: subscriptionId || null,
				payment_status: finalizeResult.data.payment_status || 'succeeded',
				error: null
			};
		} else if (finalizeResult.data?.superseded === true) {
			paymentRedirect = {
				status: 'reconciled',
				completed: false,
				superseded: true,
				reconciled: Boolean(finalizeResult.data.reconciled),
				membership_id: finalizeResult.data.membership_id || null,
				payment_intent_id: paymentIntentId || null,
				subscription_id: subscriptionId || null,
				payment_status: finalizeResult.data.payment_status || 'canceled',
				reconciliation_action: finalizeResult.data.reconciliation_action || null,
				stripe_refund_id: finalizeResult.data.stripe_refund_id || null,
				error: null
			};
		} else {
			const verifiedPaymentStatus = String(finalizeResult.data?.payment_status || 'processing')
				.trim()
				.toLowerCase();
			const isFailed = ['failed', 'requires_payment_method', 'canceled'].includes(
				verifiedPaymentStatus
			);
			paymentRedirect = {
				status: isFailed ? 'failed' : 'processing',
				completed: false,
				payment_intent_id: paymentIntentId || null,
				subscription_id: subscriptionId || null,
				payment_status: verifiedPaymentStatus,
				error: isFailed
					? 'Your payment could not be completed. Please try another payment method.'
					: null
			};
		}
	}

	const { accessToken, user } = await resolveVerifiedSession(cookies);

	const autoFollowRequested = (url.searchParams.get('auto_follow') || '').trim() === '1';
	const autoFollowTierId = (url.searchParams.get('auto_follow_tier') || '').trim();
	if (autoFollowRequested && accessToken && user?.id) {
		const programTiers = Array.isArray(programData?.tiers) ? programData.tiers : [];
		const flowModel = deriveMembershipFlowModel({
			program: programData?.program || null,
			tiers: programTiers,
			isClaimed: claimStatus === true
		});
		const selectedTier =
			programTiers.find((/** @type {any} */ tier) => tier?.id === autoFollowTierId) ||
			flowModel.singleTier;
		const canonicalSlug = group.slug || slug;
		const cleanPath = `/groups/${encodeURIComponent(canonicalSlug)}/membership`;
		if (flowModel.canAutoFollowSingleFreeTier && selectedTier?.id) {
			await joinMembership({
				cookies,
				groupSlug: canonicalSlug,
				payload: {
					tier_id: selectedTier.id,
					billing_interval: 'month'
				}
			});
		}
		throw redirect(303, cleanPath);
	}

	let myApplications = [];
	let myMemberships = [];
	let myTierChangeRequests = [];
	let currentUserProfile = null;
	let currentUserEmail = null;
	let handoffContact = null;
	let hasStripeSubscription = false;

	if (accessToken && user?.id) {
		const requestSupabase = createRequestSupabaseClient(accessToken);
		const [appsRes, membershipsRes, profileRes] = await Promise.all([
			requestSupabase
				.from('group_membership_applications')
				.select('*')
				.eq('group_id', group.id)
				.eq('user_id', user.id)
				.order('submitted_at', { ascending: false })
				.limit(20),
			requestSupabase
				.from('group_memberships')
				.select('*')
				.eq('group_id', group.id)
				.eq('user_id', user.id)
				.order('created_at', { ascending: false })
				.limit(20),
			requestSupabase
				.from('profiles')
				.select('full_name,email,phone')
				.eq('user_id', user.id)
				.maybeSingle()
		]);

		myApplications = appsRes.data || [];
		myMemberships = membershipsRes.data || [];

		const resolvedContacts = resolveMembershipViewerContactState({
			groupSlug: group.slug || slug,
			user,
			memberships: myMemberships,
			applications: myApplications,
			globalProfile: profileRes.data || null,
			handoffToken,
			env: buildMembershipHandoffEnvSource(privateEnv)
		});
		handoffContact = resolvedContacts.handoffContact;
		currentUserProfile = resolvedContacts.currentUserProfile;
		currentUserEmail = resolvedContacts.currentUserEmail;

		const membershipIds = myMemberships.map((row) => row?.id).filter(Boolean);
		if (membershipIds.length) {
			const { data: tierChangeRows } = await requestSupabase
				.from('group_membership_tier_change_requests')
				.select('*')
				.in('membership_id', membershipIds)
				.eq('status', 'pending')
				.order('updated_at', { ascending: false })
				.limit(20);
			myTierChangeRequests = tierChangeRows || [];
		}

		const activeMembership =
			myMemberships.find((row) => ['active', 'past_due', 'paused'].includes(row?.status)) || null;
		if (activeMembership?.id && serviceSupabase) {
			const { data: billingRow } = await serviceSupabase
				.from('group_membership_billing')
				.select('stripe_subscription_id')
				.eq('membership_id', activeMembership.id)
				.maybeSingle();
			hasStripeSubscription = Boolean(billingRow?.stripe_subscription_id);
		}
	}

	return {
		group,
		is_claimed: claimStatus === true,
		program_data: programData,
		my_applications: myApplications,
		my_memberships: myMemberships,
		my_tier_change_requests: myTierChangeRequests,
		current_user_profile: currentUserProfile,
		current_user_email: currentUserEmail,
		handoff_contact: handoffContact,
		current_user_id: user?.id || null,
		has_stripe_subscription: hasStripeSubscription,
		payment_redirect: paymentRedirect,
		turnstile_enabled: isTurnstileEnabled()
	};
};
