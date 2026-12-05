<script>
	import { loadStripe } from '@stripe/stripe-js';
	import { tick, untrack } from 'svelte';
	import { refreshPageData, replaceShallowState } from '#lib/client/navigation';
	import IconArrowLeft from '@lucide/svelte/icons/arrow-left';
	import IconArrowRight from '@lucide/svelte/icons/arrow-right';
	import IconFlag from '@lucide/svelte/icons/flag';
	import IconUsers from '@lucide/svelte/icons/users';
	import IconLoader from '@lucide/svelte/icons/loader-circle';
	import IconCheckCircle from '@lucide/svelte/icons/circle-check-big';
	import IconAlertCircle from '@lucide/svelte/icons/circle-alert';
	import IconCreditCard from '@lucide/svelte/icons/credit-card';
	import IconSend from '@lucide/svelte/icons/send';
	import IconCrown from '@lucide/svelte/icons/crown';
	import IconCalendar from '@lucide/svelte/icons/calendar';
	import IconSparkles from '@lucide/svelte/icons/sparkles';
	import IconLock from '@lucide/svelte/icons/lock';
	import IconShield from '@lucide/svelte/icons/shield';
	import IconZap from '@lucide/svelte/icons/zap';
	import IconHeart from '@lucide/svelte/icons/heart';
	import IconStar from '@lucide/svelte/icons/star';
	import IconInfo from '@lucide/svelte/icons/info';
	import IconClock from '@lucide/svelte/icons/clock';
	import IconUser from '@lucide/svelte/icons/user';
	import IconMail from '@lucide/svelte/icons/mail';
	import IconRefreshCw from '@lucide/svelte/icons/refresh-cw';
	import IconFileText from '@lucide/svelte/icons/file-text';
	import { page } from '$app/state';
	import { fade, fly } from 'svelte/transition';
	import TurnstileVerification from '#lib/components/security/TurnstileVerification.svelte';
	import AutoLinkText from '#lib/components/ui/AutoLinkText.svelte';
	import PageTitle from '#lib/components/ui/PageTitle.svelte';
	import {
		buildMembershipReturnPath,
		canAutoJoinFreeMembershipTier,
		clearMembershipAutoJoinHandoff,
		clearMembershipHandoff,
		consumeMembershipAutoJoinHandoff,
		consumeMembershipContactHandoff,
		hasMembershipAutoJoinParam,
		isFreeOrOneTimeMembershipTier,
		MEMBERSHIP_HANDOFF_QUERY_PARAM,
		parseMembershipHandoffParams,
		stashMembershipAutoJoinHandoff,
		stashMembershipContactHandoff,
		stripMembershipHandoffTokenFromPath,
		submitMembershipMagicLinkHandoff
	} from '#lib/groups/membershipHandoff';
	import { renderMarkdown } from '#lib/markdown';
	import { isSafeInternalPath, registerLoginReturnPathBuilder } from '#lib/security/navigation';

	/** @type {{ data: Record<string, any> }} */
	let { data } = $props();
	const initialData = (() => data)();
	const initialProgram = initialData?.program_data?.program || null;
	const initialTiers = Array.isArray(initialData?.program_data?.tiers)
		? initialData.program_data.tiers
		: [];
	const initialMemberships = Array.isArray(initialData?.my_memberships)
		? initialData.my_memberships
		: [];
	const initialCurrentMembership =
		initialMemberships.find((entry) => ['active', 'past_due', 'paused'].includes(entry?.status)) ||
		null;
	const OPEN_APPLICATION_STATUSES = ['submitted', 'under_review', 'approved', 'payment_pending'];
	const PENDING_APPLICATION_STATUSES = ['submitted', 'under_review'];
	const initialApplications = Array.isArray(initialData?.my_applications)
		? initialData.my_applications
		: [];
	const initialLatestApplication = initialApplications[0] || null;
	const initialOpenPrivateApplication =
		!initialCurrentMembership &&
		initialProgram?.access_mode === 'private_request' &&
		initialLatestApplication &&
		OPEN_APPLICATION_STATUSES.includes(initialLatestApplication.status)
			? initialLatestApplication
			: null;
	const initialApplicationTier =
		(initialOpenPrivateApplication?.selected_tier_id &&
			initialTiers.find((tier) => tier.id === initialOpenPrivateApplication.selected_tier_id)) ||
		null;
	const initialCurrentUserProfile = initialData?.current_user_profile || null;
	const initialPaymentRedirect = initialData?.payment_redirect || null;
	const initialHandoff = parseMembershipHandoffParams(page?.url?.searchParams);
	const initialHandoffTier =
		(initialHandoff.tier && initialTiers.find((tier) => tier.id === initialHandoff.tier)) || null;
	const initialMatchedTier =
		initialApplicationTier ||
		initialHandoffTier ||
		(initialCurrentMembership?.tier_id &&
			initialTiers.find((tier) => tier.id === initialCurrentMembership.tier_id)) ||
		initialTiers.find((tier) => tier.id === initialProgram?.default_tier_id) ||
		initialTiers?.[0] ||
		null;
	const initialBillingInterval = (() => {
		if (initialOpenPrivateApplication?.billing_interval === 'year') return 'year';
		if (initialOpenPrivateApplication?.billing_interval === 'month') return 'month';
		if (initialHandoff.interval === 'year') {
			if (
				!initialMatchedTier ||
				(initialMatchedTier.annual_amount_cents !== null &&
					initialMatchedTier.annual_amount_cents !== undefined) ||
				initialMatchedTier.allow_custom_amount === true
			) {
				return 'year';
			}
		}
		if (initialHandoff.interval === 'month') return 'month';
		if (initialCurrentMembership?.interval_unit === 'year') return 'year';
		if (
			initialMatchedTier &&
			initialMatchedTier.billing_type !== 'one_time' &&
			(initialMatchedTier.monthly_amount_cents === null ||
				initialMatchedTier.monthly_amount_cents === undefined) &&
			(initialMatchedTier.amount_cents === null || initialMatchedTier.amount_cents === undefined) &&
			initialMatchedTier.annual_amount_cents !== null &&
			initialMatchedTier.annual_amount_cents !== undefined
		) {
			return 'year';
		}
		return 'month';
	})();
	const initialApplicationCustomDollars = (() => {
		const rawCents = initialOpenPrivateApplication?.custom_amount_cents;
		if (rawCents === null || rawCents === undefined || rawCents === '') return '';
		const cents = Number(rawCents);
		if (!Number.isFinite(cents) || cents < 0) return '';
		return cents > 0 ? (cents / 100).toFixed(2) : '0.00';
	})();

	const group = $derived(data?.group || null);
	const isClaimed = $derived(Boolean(data?.is_claimed));
	const program = $derived(data?.program_data?.program || null);
	const stripeConnection = $derived(data?.program_data?.stripe_connection || null);
	const tiers = $derived(Array.isArray(data?.program_data?.tiers) ? data.program_data.tiers : []);
	const hasJoinableProgram = $derived(
		Boolean(isClaimed && program && program.enabled !== false && tiers.length > 0)
	);

	/**
	 * @param {any} value
	 */
	function safeHttpUrl(value) {
		const trimmed = String(value || '').trim();
		if (!trimmed) return '';
		const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
		try {
			const parsed = new URL(candidate);
			if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
			return parsed.toString();
		} catch {
			return '';
		}
	}

	const externalWebsiteUrl = $derived(safeHttpUrl(group?.website_url));
	const joinInstructions = $derived(
		String(group?.how_to_join_instructions || group?.membership_info || '').trim()
	);
	const groupProfileHref = $derived(
		group?.slug ? `/groups/${encodeURIComponent(group.slug)}` : '/groups'
	);
	const claimGroupHref = $derived(
		group?.slug ? `/groups/${encodeURIComponent(group.slug)}?claim=1#claim-heading` : '/groups'
	);
	const formFields = $derived(
		Array.isArray(data?.program_data?.form_fields) ? data.program_data.form_fields : []
	);
	const myApplications = $derived(Array.isArray(data?.my_applications) ? data.my_applications : []);
	const myMemberships = $derived(Array.isArray(data?.my_memberships) ? data.my_memberships : []);
	const myTierChangeRequests = $derived(
		Array.isArray(data?.my_tier_change_requests) ? data.my_tier_change_requests : []
	);
	const currentUserProfile = $derived(data?.current_user_profile || null);
	const currentUserEmail = $derived(
		String(data?.current_user_email || data?.current_user_profile?.email || '')
			.trim()
			.toLowerCase()
	);
	const handoffContact = $derived(data?.handoff_contact || null);
	const currentUserId = $derived(data?.current_user_id || null);
	const hasStripeSubscription = $derived(Boolean(data?.has_stripe_subscription));
	const policyHtml = $derived.by(() => {
		const markdown = String(program?.policy_markdown || '').trim();
		return markdown ? renderMarkdown(markdown) : '';
	});

	let selectedTierId = $state(
		initialApplicationTier?.id ||
			initialHandoffTier?.id ||
			initialCurrentMembership?.tier_id ||
			initialMatchedTier?.id ||
			initialProgram?.default_tier_id ||
			initialTiers?.[0]?.id ||
			''
	);
	let selectedBillingInterval = $state(initialBillingInterval);
	/** @type {Record<string, any>} */
	let answers = $state({});
	let memberProfile = $state({
		full_name:
			initialOpenPrivateApplication?.contact_full_name ||
			initialCurrentUserProfile?.full_name ||
			'',
		email:
			initialOpenPrivateApplication?.contact_email ||
			initialCurrentUserProfile?.email ||
			initialData?.current_user_email ||
			'',
		phone: initialOpenPrivateApplication?.contact_phone || initialCurrentUserProfile?.phone || ''
	});
	/** @type {any} */
	let submittedApplication = $state(null);
	/** @type {any} */
	let autoActivatedMembership = $state(null);
	let autoJoinAttempted = $state(false);
	let busy = $state(false);
	let guestMagicLinkBusy = $state(false);
	let guestHoneypot = $state('');
	/** @type {any} */
	let guestTurnstile = $state(null);
	let magicLinkSentEmail = $state('');
	let statusError = $state(
		initialPaymentRedirect?.status === 'failed'
			? initialPaymentRedirect.error ||
					'Your payment was not completed. Please check your payment details and try again.'
			: ''
	);
	let statusMessage = $state(
		initialPaymentRedirect?.completed === true
			? 'Membership activated.'
			: initialPaymentRedirect?.superseded === true
				? 'Another membership update already completed. Duplicate payment was canceled and refunded.'
				: initialPaymentRedirect?.status === 'processing'
					? 'Confirming your payment with Stripe…'
					: ''
	);
	let memberActionBusy = $state(false);
	let forceUpgradeCheckout = $state(false);
	let redirectState = $state(initialPaymentRedirect?.status || '');
	let redirectSuppressAutoPrepare = $state(Boolean(initialPaymentRedirect));
	let redirectHandled = $state(false);
	let customMonthlyInput = $state(
		initialApplicationCustomDollars
			? initialBillingInterval !== 'year'
				? initialApplicationCustomDollars
				: ''
			: initialHandoff.amount && initialBillingInterval !== 'year'
				? initialHandoff.amount
				: ''
	);
	let customAnnualInput = $state(
		initialApplicationCustomDollars
			? initialBillingInterval === 'year'
				? initialApplicationCustomDollars
				: ''
			: initialHandoff.amount && initialBillingInterval === 'year'
				? initialHandoff.amount
				: ''
	);
	let preparingPayment = $state(false);
	let paymentFormReady = $state(false);
	let paymentFormComplete = $state(false);
	let paymentIntentId = $state('');
	let paymentSubscriptionId = $state('');
	let paymentReturnUrl = $state('');
	let preparedPaymentSignature = $state('');
	/** @type {any} */
	let stripe = null;
	/** @type {any} */
	let elements = null;
	/** @type {any} */
	let paymentElement = null;
	/** @type {HTMLDivElement | null} */
	let paymentElementHost = $state(null);
	let lastAppliedHandoffSearch = $state(page?.url?.search || '');
	let restoredStashedContactKey = $state('');
	let appliedServerHandoffKey = $state(
		initialData?.handoff_contact && initialData?.current_user_id
			? `${initialData?.group?.slug || ''}:${initialData.current_user_id}`
			: ''
	);

	const handoffPrefill = $derived.by(() => parseMembershipHandoffParams(page?.url?.searchParams));

	const currentMembership = $derived(
		autoActivatedMembership ||
			myMemberships.find((/** @type {any} */ entry) =>
				['active', 'past_due', 'paused'].includes(entry.status)
			) ||
			null
	);
	const currentMembershipTier = $derived(
		currentMembership
			? tiers.find((/** @type {any} */ tier) => tier.id === currentMembership.tier_id) || null
			: null
	);
	const pendingTierChange = $derived(
		currentMembership
			? myTierChangeRequests.find(
					(/** @type {any} */ entry) => entry.membership_id === currentMembership.id
				) || null
			: null
	);
	const pendingTierChangeTier = $derived(
		pendingTierChange
			? tiers.find((/** @type {any} */ tier) => tier.id === pendingTierChange.requested_tier_id) ||
					null
			: null
	);
	const selectedTier = $derived(
		tiers.find((/** @type {any} */ tier) => tier.id === selectedTierId) || null
	);
	const selectedTierAllowsCustom = $derived(Boolean(selectedTier?.allow_custom_amount === true));
	const selectedTierIsFreeOrOneTime = $derived(
		Boolean(
			selectedTier &&
			(isFreeOrOneTimeMembershipTier(selectedTier) || selectedTier.billing_type === 'one_time')
		)
	);
	const selectedTierMinAmountCents = $derived(Number(selectedTier?.min_amount_cents || 0));
	const customAmountCents = $derived(
		(() => {
			const raw = String(
				selectedBillingInterval === 'year' ? customAnnualInput : customMonthlyInput
			).trim();
			if (!raw) return 0;
			const parsed = Number.parseFloat(raw);
			if (!Number.isFinite(parsed) || parsed < 0) return 0;
			return Math.round(parsed * 100);
		})()
	);
	const selectedTierOneTimeCents = $derived(
		selectedTier?.billing_type === 'one_time' ? Number(selectedTier?.amount_cents || 0) : 0
	);
	const selectedTierMonthlyCents = $derived(
		selectedTier?.monthly_amount_cents === null || selectedTier?.monthly_amount_cents === undefined
			? Number(selectedTier?.amount_cents || 0)
			: Number(selectedTier?.monthly_amount_cents || 0)
	);
	const selectedTierAnnualCents = $derived(
		selectedTier?.annual_amount_cents === null || selectedTier?.annual_amount_cents === undefined
			? null
			: Number(selectedTier.annual_amount_cents || 0)
	);
	const selectedTierHasMonthly = $derived(
		selectedTier
			? selectedTier?.monthly_amount_cents !== null &&
				selectedTier?.monthly_amount_cents !== undefined
				? true
				: selectedTier?.amount_cents !== null && selectedTier?.amount_cents !== undefined
					? true
					: selectedTier.allow_custom_amount === true
			: false
	);
	const selectedTierHasAnnual = $derived(
		selectedTier
			? selectedTierAnnualCents !== null || selectedTier.allow_custom_amount === true
			: false
	);
	const accessMode = $derived(program?.access_mode || 'public');
	const contributionMode = $derived(program?.contribution_mode || 'donation');
	const stripeReady = $derived(
		Boolean(stripeConnection?.connected === true && stripeConnection?.charges_enabled === true)
	);
	const requiresPayment = $derived(
		Boolean(
			selectedTier &&
			(contributionMode === 'paid'
				? true
				: selectedTierAllowsCustom
					? Number(customAmountCents || 0) > 0
					: selectedTier.billing_type === 'one_time'
						? Number(selectedTierOneTimeCents || 0) > 0
						: selectedBillingInterval === 'year'
							? Number(selectedTierAnnualCents || 0) > 0
							: Number(selectedTierMonthlyCents || 0) > 0)
		)
	);
	const selectedTierBlockedByStripe = $derived(Boolean(requiresPayment && !stripeReady));
	const latestApplication = $derived.by(() => {
		const serverLatest = myApplications[0] || null;
		if (!submittedApplication) return serverLatest;
		if (serverLatest && serverLatest.id === submittedApplication.id) return serverLatest;
		return submittedApplication;
	});
	const isPrivate = $derived(accessMode === 'private_request');
	const openPrivateApplication = $derived(
		!currentMembership &&
			isPrivate &&
			latestApplication &&
			OPEN_APPLICATION_STATUSES.includes(latestApplication.status)
			? latestApplication
			: null
	);
	const hasPendingPrivateApplication = $derived(
		Boolean(
			openPrivateApplication && PENDING_APPLICATION_STATUSES.includes(openPrivateApplication.status)
		)
	);
	const isApplicationTierLocked = $derived(Boolean(openPrivateApplication?.selected_tier_id));
	const isApplicationIntervalLocked = $derived(
		Boolean(
			openPrivateApplication &&
			(hasPendingPrivateApplication ||
				openPrivateApplication.billing_interval === 'month' ||
				openPrivateApplication.billing_interval === 'year' ||
				selectedTierIsFreeOrOneTime)
		)
	);
	const isApplicationCustomAmountLocked = $derived(
		Boolean(
			openPrivateApplication &&
			(hasPendingPrivateApplication ||
				(openPrivateApplication.custom_amount_cents !== null &&
					openPrivateApplication.custom_amount_cents !== undefined))
		)
	);
	const canCompletePrivatePayment = $derived(
		Boolean(
			openPrivateApplication &&
			['approved', 'payment_pending'].includes(openPrivateApplication.status) &&
			requiresPayment
		)
	);
	const customAmountInvalidForPaid = $derived(
		Boolean(
			selectedTierAllowsCustom &&
			contributionMode === 'paid' &&
			Number(customAmountCents || 0) < Math.max(1, selectedTierMinAmountCents)
		)
	);
	const hasRedirectParams = $derived.by(() => {
		const params = page?.url?.searchParams;
		return Boolean(
			params?.get('payment_intent') ||
			params?.get('payment_intent_client_secret') ||
			params?.get('subscription_id') ||
			params?.get('redirect_status')
		);
	});
	const currentMembershipInterval = $derived(
		currentMembership?.interval_unit === 'year' ? 'year' : 'month'
	);
	const isDifferentTier = $derived(
		Boolean(selectedTier && currentMembership && selectedTier.id !== currentMembership.tier_id)
	);
	const isIntervalUpgradeChange = $derived(
		Boolean(
			selectedTier &&
			currentMembership &&
			selectedTier.billing_type === 'recurring' &&
			Boolean(currentMembership.interval_unit) &&
			currentMembershipInterval !== selectedBillingInterval &&
			(selectedBillingInterval === 'year' ? selectedTierHasAnnual : selectedTierHasMonthly)
		)
	);
	const isCustomAmountUpgradeChange = $derived(
		Boolean(
			selectedTier &&
			currentMembership &&
			selectedTierAllowsCustom &&
			customAmountCents > 0 &&
			(customAmountCents !== Number(currentMembership.contribution_amount_cents || 0) ||
				currentMembershipInterval !== selectedBillingInterval)
		)
	);
	const hasSelectedMembershipChange = $derived(
		isDifferentTier || isIntervalUpgradeChange || isCustomAmountUpgradeChange
	);
	const canScheduleTierChangeAtRenewal = $derived.by(() => {
		if (!currentMembership || !selectedTier || !isDifferentTier) return false;
		if (forceUpgradeCheckout || selectedTierAllowsCustom) return false;
		if (!requiresPayment) return true;
		const targetIntervalAmount =
			selectedBillingInterval === 'year'
				? Number(selectedTierAnnualCents || 0)
				: Number(selectedTierMonthlyCents || 0);
		return Boolean(
			hasStripeSubscription &&
			selectedTier.billing_type === 'recurring' &&
			selectedBillingInterval === currentMembershipInterval &&
			targetIntervalAmount > 0
		);
	});
	const shouldShowUpgradeCheckout = $derived(
		Boolean(
			currentMembership &&
			hasSelectedMembershipChange &&
			!canScheduleTierChangeAtRenewal &&
			(requiresPayment || selectedTierAllowsCustom)
		)
	);
	const shouldShowInlinePayment = $derived(
		currentMembership
			? Boolean(currentUserId && shouldShowUpgradeCheckout && requiresPayment)
			: Boolean(currentUserId && requiresPayment && (!isPrivate || canCompletePrivatePayment))
	);

	const currentPrice = $derived(
		selectedTierAllowsCustom
			? Number(customAmountCents || 0)
			: selectedTier?.billing_type === 'one_time'
				? selectedTierOneTimeCents
				: selectedBillingInterval === 'year' && selectedTierAnnualCents !== null
					? selectedTierAnnualCents
					: selectedTierMonthlyCents
	);

	$effect(() => {
		const lockedApp = openPrivateApplication;
		if (!lockedApp) return;
		const lockedTierId = lockedApp.selected_tier_id || '';
		const lockedInterval =
			lockedApp.billing_interval === 'year'
				? 'year'
				: lockedApp.billing_interval === 'month'
					? 'month'
					: null;
		const rawCustomCents = lockedApp.custom_amount_cents;
		const hasLockedCustom =
			rawCustomCents !== null && rawCustomCents !== undefined && rawCustomCents !== '';
		untrack(() => {
			if (
				lockedTierId &&
				tiers.some((tier) => tier.id === lockedTierId) &&
				selectedTierId !== lockedTierId
			) {
				selectedTierId = lockedTierId;
			}
			const nextInterval = lockedInterval || selectedBillingInterval;
			if (lockedInterval && selectedBillingInterval !== lockedInterval) {
				selectedBillingInterval = lockedInterval;
			}
			if (hasLockedCustom) {
				const cents = Number(rawCustomCents);
				if (Number.isFinite(cents) && cents >= 0) {
					const formatted = cents > 0 ? (cents / 100).toFixed(2) : '0.00';
					if (nextInterval === 'year') {
						if (customAnnualInput !== formatted) customAnnualInput = formatted;
						if (customMonthlyInput !== '') customMonthlyInput = '';
					} else {
						if (customMonthlyInput !== formatted) customMonthlyInput = formatted;
						if (customAnnualInput !== '') customAnnualInput = '';
					}
				}
			}
		});
	});

	function applyHandoffState(prefill) {
		if (!tiers.length) return;
		const tierMatch = !isApplicationTierLocked
			? tiers.find((tier) => tier.id === prefill.tier) || null
			: null;
		const activeTier = tierMatch || tiers.find((tier) => tier.id === selectedTierId) || tiers[0];
		if (!isApplicationTierLocked) {
			if (tierMatch) {
				selectedTierId = tierMatch.id;
			} else if (!selectedTierId && activeTier?.id) {
				selectedTierId = activeTier.id;
			}
		}

		let nextInterval = selectedBillingInterval;
		if (!isApplicationIntervalLocked) {
			if (prefill.interval === 'year') {
				const supportsYear =
					!activeTier ||
					(activeTier.annual_amount_cents !== null &&
						activeTier.annual_amount_cents !== undefined) ||
					activeTier.allow_custom_amount === true;
				nextInterval = supportsYear ? 'year' : 'month';
				selectedBillingInterval = nextInterval;
			} else if (prefill.interval === 'month') {
				nextInterval = 'month';
				selectedBillingInterval = 'month';
			}
		}

		if (prefill.amount && !isApplicationCustomAmountLocked) {
			if (nextInterval === 'year') {
				customAnnualInput = prefill.amount;
				customMonthlyInput = '';
			} else {
				customMonthlyInput = prefill.amount;
				customAnnualInput = '';
			}
		}
	}

	function stripTransientHandoffQueryParams({ stripAutoJoin = false } = {}) {
		if (typeof window === 'undefined') return;
		const currentUrl = new URL(window.location.href);
		const hadHandoffToken = currentUrl.searchParams.has(MEMBERSHIP_HANDOFF_QUERY_PARAM);
		const hadAutoJoin = stripAutoJoin && currentUrl.searchParams.has('auto_join');
		if (!hadHandoffToken && !hadAutoJoin) return;
		if (hadAutoJoin) {
			currentUrl.searchParams.delete('auto_join');
		}
		const cleanedPath = stripMembershipHandoffTokenFromPath(
			`${currentUrl.pathname}${currentUrl.search}${currentUrl.hash}`
		);
		if (!cleanedPath) return;
		const cleanedUrl = new URL(cleanedPath, currentUrl.origin);
		lastAppliedHandoffSearch = cleanedUrl.search;
		try {
			Promise.resolve(replaceShallowState(cleanedUrl, page.state)).catch(() => {
				window.history.replaceState(window.history.state, '', cleanedPath);
			});
		} catch {
			window.history.replaceState(window.history.state, '', cleanedPath);
		}
	}

	$effect(() => {
		const slug = group?.slug || '';
		const serverRestored = handoffContact;
		if (!slug || !currentUserId || !serverRestored) return;
		const nextServerKey = `${slug}:${currentUserId}`;
		if (appliedServerHandoffKey === nextServerKey) return;
		appliedServerHandoffKey = nextServerKey;
		untrack(() => {
			memberProfile = {
				full_name: serverRestored.full_name || memberProfile.full_name,
				email: serverRestored.email || memberProfile.email,
				phone: serverRestored.phone || memberProfile.phone
			};
		});
	});

	$effect(() => {
		const slug = group?.slug || '';
		if (!slug || !currentUserId || !currentUserEmail) return;
		const nextKey = `${slug}:auth:${currentUserId}`;
		untrack(() => {
			const serverRestored = handoffContact;
			let mergedProfile = { ...memberProfile };
			if (serverRestored) {
				mergedProfile = {
					full_name: serverRestored.full_name || mergedProfile.full_name,
					email: serverRestored.email || mergedProfile.email,
					phone: serverRestored.phone || mergedProfile.phone
				};
			}
			if (restoredStashedContactKey !== nextKey) {
				restoredStashedContactKey = nextKey;
				const stashed = consumeMembershipContactHandoff(slug, {
					consume: true,
					verifiedEmail: currentUserEmail,
					clearOnMismatch: true
				});
				if (stashed) {
					mergedProfile = {
						full_name: serverRestored?.full_name || stashed.full_name || mergedProfile.full_name,
						email: serverRestored?.email || stashed.email || mergedProfile.email,
						phone: serverRestored?.phone || stashed.phone || mergedProfile.phone
					};
				}
			}
			if (
				mergedProfile.full_name !== memberProfile.full_name ||
				mergedProfile.email !== memberProfile.email ||
				mergedProfile.phone !== memberProfile.phone
			) {
				memberProfile = mergedProfile;
			}

			const currentSearch =
				page?.url?.search || (typeof window !== 'undefined' ? window.location.search : '') || '';
			if (currentMembership || autoJoinAttempted || !hasMembershipAutoJoinParam(currentSearch)) {
				return;
			}

			autoJoinAttempted = true;
			stripTransientHandoffQueryParams({ stripAutoJoin: true });

			const requestedTierId = handoffPrefill.tier || selectedTierId;
			const targetTier =
				tiers.find((/** @type {any} */ tier) => tier.id === requestedTierId) ||
				selectedTier ||
				tiers[0] ||
				null;
			const matchedAutoJoin = consumeMembershipAutoJoinHandoff(slug, {
				expectedTierId: targetTier?.id || '',
				expectedEmail: currentUserEmail,
				clearOnMismatch: true
			});
			if (!matchedAutoJoin || !targetTier || !canAutoJoinFreeMembershipTier(program, targetTier)) {
				return;
			}

			const resolvedProfile = {
				full_name: String(
					serverRestored?.full_name ||
						mergedProfile.full_name ||
						currentUserProfile?.full_name ||
						''
				).trim(),
				email: String(
					serverRestored?.email ||
						mergedProfile.email ||
						currentUserProfile?.email ||
						currentUserEmail ||
						''
				).trim(),
				phone: String(
					serverRestored?.phone || mergedProfile.phone || currentUserProfile?.phone || ''
				).trim()
			};
			selectedTierId = targetTier.id;
			memberProfile = resolvedProfile;
			const autoJoinValidationError = validateProfilePayload(resolvedProfile);
			if (!autoJoinValidationError) {
				void joinNow({ tierIdOverride: targetTier.id, profileOverride: resolvedProfile });
			} else {
				clearMembershipHandoff(slug);
				setFeedback('', autoJoinValidationError);
			}
		});
	});

	$effect(() => {
		if (typeof window === 'undefined') return;
		const currentSearch = page?.url?.search || window.location.search || '';
		if (!currentSearch.includes(MEMBERSHIP_HANDOFF_QUERY_PARAM)) return;
		stripTransientHandoffQueryParams({ stripAutoJoin: autoJoinAttempted });
	});

	$effect(() => {
		const currentSearch = page?.url?.search || '';
		if (!tiers.length) return;
		if (currentSearch !== lastAppliedHandoffSearch) {
			lastAppliedHandoffSearch = currentSearch;
			untrack(() => applyHandoffState(handoffPrefill));
		}
	});

	$effect(() => {
		const profile = currentUserProfile;
		if (!profile) return;
		untrack(() => {
			const next = { ...memberProfile };
			let changed = false;
			if (!next.full_name && profile.full_name) {
				next.full_name = profile.full_name;
				changed = true;
			}
			if (!next.email && profile.email) {
				next.email = profile.email;
				changed = true;
			}
			if (!next.phone && profile.phone) {
				next.phone = profile.phone;
				changed = true;
			}
			if (changed) {
				memberProfile = next;
			}
		});
	});

	function buildCurrentHandoffContact(fallbackEmail = '') {
		const fullName = String(memberProfile.full_name || '').trim();
		const typedEmail = String(memberProfile.email || '')
			.trim()
			.toLowerCase();
		const contextualEmail = String(fallbackEmail || '')
			.trim()
			.toLowerCase();
		const phone = String(memberProfile.phone || '').trim();
		if (typedEmail && contextualEmail && typedEmail !== contextualEmail) {
			return null;
		}
		if (!fullName && !typedEmail && !phone) {
			return null;
		}
		return {
			full_name: fullName,
			email: typedEmail || contextualEmail,
			phone
		};
	}

	function buildCurrentHandoffReturnPath({
		stashContact = false,
		fallbackEmail = '',
		autoJoin = false
	} = {}) {
		const slug = group?.slug || '';
		if (stashContact && slug) {
			const contactToStash = buildCurrentHandoffContact(fallbackEmail);
			if (contactToStash) {
				stashMembershipContactHandoff(slug, contactToStash);
			}
			if (autoJoin) {
				stashMembershipAutoJoinHandoff(slug, {
					tierId: selectedTierId,
					email: contactToStash?.email || memberProfile.email || fallbackEmail
				});
			} else {
				clearMembershipAutoJoinHandoff(slug);
			}
		}
		const activeCustomAmount = selectedTierAllowsCustom
			? String(selectedBillingInterval === 'year' ? customAnnualInput : customMonthlyInput).trim()
			: '';
		return buildMembershipReturnPath({
			slug,
			tierId: selectedTierId,
			billingInterval: isFreeOrOneTimeMembershipTier(selectedTier) ? '' : selectedBillingInterval,
			customAmount: activeCustomAmount,
			autoJoin
		});
	}

	$effect(() => {
		const pathname = page?.url?.pathname || '';
		if (!pathname) return;
		return registerLoginReturnPathBuilder(
			pathname,
			(loginContext) => {
				const contactForHeader = buildCurrentHandoffContact(loginContext?.email || '');
				const allowHeaderAutoJoin =
					Boolean(contactForHeader?.full_name) &&
					canAutoJoinFreeMembershipTier(program, selectedTier);
				return buildCurrentHandoffReturnPath({
					stashContact: false,
					fallbackEmail: loginContext?.email || '',
					autoJoin: allowHeaderAutoJoin
				});
			},
			{
				buildMembershipContact: (loginContext) =>
					buildCurrentHandoffContact(loginContext?.email || '')
			}
		);
	});

	function setFeedback(message = '', error = '') {
		statusMessage = message;
		statusError = error;
	}

	async function api(path, options = {}) {
		const response = await fetch(path, {
			headers: {
				'Content-Type': 'application/json',
				...(options.headers || {})
			},
			...options
		});
		const payload = await response.json().catch(() => ({}));
		if (!response.ok) {
			const requestError = /** @type {Error & { status?: number }} */ (
				new Error(payload?.error || 'Request failed')
			);
			requestError.status = response.status;
			throw requestError;
		}
		return payload?.data;
	}

	function stripRedirectQueryParams() {
		if (typeof window === 'undefined') return;
		const url = new URL(window.location.href);
		let changed = false;
		for (const key of [
			'payment_intent',
			'payment_intent_client_secret',
			'subscription_id',
			'redirect_status'
		]) {
			if (url.searchParams.has(key)) {
				url.searchParams.delete(key);
				changed = true;
			}
		}
		if (!changed) return;
		lastAppliedHandoffSearch = url.search;
		try {
			void replaceShallowState(url, page.state);
		} catch {
			window.history.replaceState(window.history.state, '', url);
		}
	}

	/**
	 * @param {any} [activatedMembership]
	 */
	function syncActivatedMembershipState(activatedMembership = null) {
		if (activatedMembership) {
			autoActivatedMembership = activatedMembership;
		}
		customMonthlyInput = '';
		customAnnualInput = '';
		forceUpgradeCheckout = false;
		teardownPaymentElement();
		preparedPaymentSignature = '';
		const target =
			activatedMembership ||
			(data?.my_memberships || []).find((entry) =>
				['active', 'past_due', 'paused'].includes(entry?.status)
			) ||
			currentMembership;
		if (target?.tier_id) {
			selectedTierId = target.tier_id;
		}
		if (target?.interval_unit === 'year' || target?.interval_unit === 'month') {
			selectedBillingInterval = target.interval_unit;
		}
	}

	function resetRedirectCheckoutBlock() {
		redirectSuppressAutoPrepare = false;
		if (redirectState === 'failed') {
			redirectState = '';
		}
		setFeedback();
	}

	function normalizeAnswerValue(field, value) {
		if (field.field_type === 'checkbox') return value === true;
		if (field.field_type === 'number') {
			const parsed = Number(value);
			return Number.isFinite(parsed) ? parsed : null;
		}
		if (field.field_type === 'multiselect') {
			return Array.isArray(value) ? value : [];
		}
		return value ?? '';
	}

	function collectAnswersPayload() {
		return formFields
			.filter((field) => field.active !== false)
			.map((field) => ({
				field_id: field.id,
				value_json: normalizeAnswerValue(field, answers[field.id])
			}));
	}

	/**
	 * @param {{ tierIdOverride?: string; profileOverride?: { full_name: string; email: string; phone: string } | null }} [options]
	 */
	async function joinNow(options = {}) {
		const slug = group?.slug || '';
		if (slug) clearMembershipHandoff(slug);
		const effectiveTierId = options?.tierIdOverride || selectedTierId;
		if (!effectiveTierId) {
			setFeedback('', 'Select a membership tier first.');
			return;
		}
		const targetTier =
			tiers.find((/** @type {any} */ tier) => tier.id === effectiveTierId) || selectedTier;
		const targetAllowsCustom = Boolean(targetTier?.allow_custom_amount === true);
		const targetMinCents = Number(targetTier?.min_amount_cents || 0);
		const profilePayload = options?.profileOverride || buildProfilePayload();
		const profileError = validateProfilePayload(profilePayload);
		if (profileError) {
			setFeedback('', profileError);
			return;
		}
		if (
			targetAllowsCustom &&
			contributionMode === 'paid' &&
			Number(customAmountCents || 0) < Math.max(1, targetMinCents)
		) {
			setFeedback(
				'',
				`Enter an amount of at least ${formatMembershipPrice(Math.max(1, targetMinCents))}.`
			);
			return;
		}
		if (!stripeReady && requiresPayment) {
			setFeedback('', 'Payments are temporarily unavailable. This group needs to connect Stripe.');
			return;
		}

		try {
			busy = true;
			setFeedback();
			const result = await api(`/api/groups/${group.slug}/membership/join`, {
				method: 'POST',
				body: JSON.stringify({
					tier_id: effectiveTierId,
					billing_interval: selectedBillingInterval,
					custom_amount_cents: targetAllowsCustom ? customAmountCents : null,
					profile: profilePayload
				})
			});
			if (result?.requires_checkout) {
				await submitInlinePayment();
				return;
			}
			syncActivatedMembershipState(result?.membership || null);
			setFeedback('Membership activated.');
			await refreshPageData();
			syncActivatedMembershipState(result?.membership || null);
		} catch (joinError) {
			setFeedback('', joinError?.message || 'Unable to join right now.');
		} finally {
			busy = false;
		}
	}

	function buildPaymentPayload() {
		const payableApplicationId =
			latestApplication && ['approved', 'payment_pending'].includes(latestApplication.status)
				? latestApplication.id
				: null;
		return {
			tier_id: selectedTierId,
			billing_interval: selectedTier?.billing_type === 'one_time' ? null : selectedBillingInterval,
			application_id: payableApplicationId,
			custom_amount_cents: selectedTierAllowsCustom ? customAmountCents : null,
			profile: buildProfilePayload()
		};
	}

	function buildPaymentSignature() {
		const payload = buildPaymentPayload();
		return JSON.stringify({
			tier_id: payload.tier_id || '',
			billing_interval: payload.billing_interval || '',
			application_id: payload.application_id || '',
			custom_amount_cents: payload.custom_amount_cents || 0,
			full_name: payload.profile?.full_name || '',
			email: payload.profile?.email || '',
			phone: payload.profile?.phone || ''
		});
	}

	function teardownPaymentElement() {
		try {
			paymentElement?.destroy?.();
		} catch {
			// Ignore teardown failures from stale Stripe elements.
		}
		paymentElement = null;
		elements = null;
		stripe = null;
		paymentFormReady = false;
		paymentFormComplete = false;
	}

	async function prepareInlinePaymentElement({ quiet = false } = {}) {
		if (!shouldShowInlinePayment || !paymentElementHost) return false;
		if (!selectedTierId) return false;
		if (selectedTierBlockedByStripe) return false;
		if (customAmountInvalidForPaid) return false;

		const profilePayload = buildProfilePayload();
		const profileError = validateProfilePayload(profilePayload);
		if (profileError) {
			if (!quiet) setFeedback('', profileError);
			return false;
		}

		const nextSignature = buildPaymentSignature();
		if (paymentFormReady && preparedPaymentSignature === nextSignature) return true;

		preparingPayment = true;
		if (!quiet) setFeedback();
		try {
			teardownPaymentElement();
			const result = await api(`/api/groups/${group.slug}/membership/create-payment-intent`, {
				method: 'POST',
				body: JSON.stringify(buildPaymentPayload())
			});

			if (result?.requires_payment === false && result?.membership) {
				syncActivatedMembershipState(result.membership);
				setFeedback('Membership activated.');
				await refreshPageData();
				syncActivatedMembershipState(result.membership);
				return false;
			}

			if (!result?.client_secret || !result?.publishable_key || !result?.connected_account_id) {
				throw new Error('Stripe payment form could not be initialized.');
			}

			const stripeClient = await loadStripe(result.publishable_key, {
				stripeAccount: result.connected_account_id
			});
			if (!stripeClient) throw new Error('Stripe.js failed to load.');

			stripe = stripeClient;
			paymentIntentId = result.payment_intent_id || '';
			paymentSubscriptionId = result.subscription_id || '';
			paymentReturnUrl = result.return_url || window.location.href;
			preparedPaymentSignature = nextSignature;

			await tick();
			elements = stripe.elements({
				clientSecret: result.client_secret,
				appearance: {
					theme: 'night',
					variables: {
						colorPrimary: '#f4ff00',
						colorBackground: 'rgba(10, 15, 20, 0.55)',
						colorText: '#f8f5dd',
						colorDanger: '#ff6b6b',
						fontFamily: 'inherit',
						borderRadius: '16px'
					}
				}
			});
			paymentElement = elements.create('payment', {
				layout: {
					type: 'tabs',
					defaultCollapsed: false
				}
			});
			paymentElement.on('change', (event) => {
				paymentFormComplete = Boolean(event?.complete);
				if (event?.error?.message) {
					setFeedback('', event.error.message);
				} else if (paymentFormComplete) {
					setFeedback();
				}
			});
			paymentElement.mount(paymentElementHost);
			paymentFormReady = true;
			if (!quiet) setFeedback('Secure Stripe payment form is ready.');
			return true;
		} catch (paymentError) {
			teardownPaymentElement();
			if (!quiet) setFeedback('', paymentError?.message || 'Unable to prepare payment form.');
			return false;
		} finally {
			preparingPayment = false;
		}
	}

	async function finalizeInlinePayment(paymentIntentIdToFinalize) {
		const result = await api(`/api/groups/${group.slug}/membership/finalize-payment-intent`, {
			method: 'POST',
			body: JSON.stringify({
				payment_intent_id: paymentIntentIdToFinalize,
				subscription_id: paymentSubscriptionId || null
			})
		});
		if (result?.completed) {
			syncActivatedMembershipState();
			setFeedback('Membership activated.');
			stripRedirectQueryParams();
			await refreshPageData();
			syncActivatedMembershipState();
			return;
		}
		if (result?.superseded === true) {
			syncActivatedMembershipState();
			setFeedback(
				'Another membership update already completed. Duplicate payment was canceled and refunded.'
			);
			stripRedirectQueryParams();
			await refreshPageData();
			syncActivatedMembershipState();
			return;
		}
		const pendingStatus = String(result?.payment_status || 'processing')
			.trim()
			.toLowerCase();
		if (['failed', 'requires_payment_method', 'canceled'].includes(pendingStatus)) {
			setFeedback('', 'Your payment could not be completed. Please try another payment method.');
			return;
		}
		redirectState = 'processing';
		redirectSuppressAutoPrepare = true;
		setFeedback('Confirming your payment with Stripe…');
		void pollRedirectPaymentStatus(paymentIntentIdToFinalize, paymentSubscriptionId || null);
	}

	async function submitInlinePayment() {
		if (group?.slug) clearMembershipHandoff(group.slug);
		if (!selectedTierId) {
			setFeedback('', 'Select a membership tier first.');
			return;
		}
		const profilePayload = buildProfilePayload();
		const profileError = validateProfilePayload(profilePayload);
		if (profileError) {
			setFeedback('', profileError);
			return;
		}
		if (
			selectedTierAllowsCustom &&
			contributionMode === 'paid' &&
			Number(customAmountCents || 0) < Math.max(1, selectedTierMinAmountCents)
		) {
			setFeedback(
				'',
				`Enter an amount of at least ${formatMembershipPrice(Math.max(1, selectedTierMinAmountCents))}.`
			);
			return;
		}
		if (!stripeReady && requiresPayment) {
			setFeedback('', 'Payments are temporarily unavailable. This group needs to connect Stripe.');
			return;
		}
		if (!paymentFormComplete) {
			setFeedback('', 'Complete the card details before continuing.');
			return;
		}

		try {
			busy = true;
			setFeedback();
			if (!paymentFormReady || preparedPaymentSignature !== buildPaymentSignature()) {
				const prepared = await prepareInlinePaymentElement({ quiet: false });
				if (!prepared) return;
			}
			if (!stripe || !elements) {
				throw new Error('Stripe payment form is not ready yet.');
			}
			const { error: submitError } = await elements.submit();
			if (submitError) {
				throw new Error(submitError.message || 'Unable to validate payment details.');
			}

			const { error: stripeError, paymentIntent } = await stripe.confirmPayment({
				elements,
				redirect: 'if_required',
				confirmParams: {
					return_url: paymentReturnUrl || window.location.href
				}
			});
			if (stripeError) {
				throw new Error(stripeError.message || 'Unable to confirm payment.');
			}

			const finalizedIntentId = paymentIntent?.id || paymentIntentId || null;
			if (!finalizedIntentId && !paymentSubscriptionId) {
				throw new Error('Stripe did not return a payment reference to finalize.');
			}

			await finalizeInlinePayment(finalizedIntentId);
		} catch (checkoutError) {
			setFeedback('', checkoutError?.message || 'Unable to complete payment.');
		} finally {
			busy = false;
		}
	}

	async function submitApplication() {
		if (group?.slug) clearMembershipHandoff(group.slug);
		if (!selectedTierId) {
			setFeedback('', 'Select a tier before submitting your application.');
			return;
		}
		const profilePayload = buildProfilePayload();
		const profileError = validateProfilePayload(profilePayload);
		if (profileError) {
			setFeedback('', profileError);
			return;
		}
		try {
			busy = true;
			setFeedback();
			const createdApplication = await api(`/api/groups/${group.slug}/membership/apply`, {
				method: 'POST',
				body: JSON.stringify({
					selected_tier_id: selectedTierId,
					billing_interval:
						selectedTier?.billing_type === 'one_time' ? null : selectedBillingInterval,
					custom_amount_cents: selectedTierAllowsCustom ? customAmountCents : null,
					profile: profilePayload,
					answers: collectAnswersPayload()
				})
			});
			if (createdApplication) {
				submittedApplication = createdApplication;
			}
			setFeedback('Application submitted. You will receive an update after review.');
			await refreshPageData();
		} catch (applyError) {
			setFeedback('', applyError?.message || 'Unable to submit application.');
		} finally {
			busy = false;
		}
	}

	function toggleMultiOption(fieldId, optionValue, checked) {
		const current = Array.isArray(answers[fieldId]) ? answers[fieldId] : [];
		if (checked) {
			answers = {
				...answers,
				[fieldId]: Array.from(new Set([...current, optionValue]))
			};
			return;
		}
		answers = {
			...answers,
			[fieldId]: current.filter((entry) => entry !== optionValue)
		};
	}

	function readOptions(field) {
		if (Array.isArray(field?.options_json)) return field.options_json;
		return [];
	}

	function buildProfilePayload() {
		return {
			full_name: String(memberProfile.full_name || '').trim(),
			email: String(memberProfile.email || '').trim(),
			phone: String(memberProfile.phone || '').trim()
		};
	}

	function validateProfilePayload(profilePayload) {
		if (!profilePayload.full_name) return 'Name is required.';
		if (!profilePayload.email) return 'Email is required.';
		if (!/^\S+@\S+\.\S+$/.test(profilePayload.email)) return 'Enter a valid email address.';
		return '';
	}

	function formatMembershipPrice(cents) {
		const value = Number(cents ?? 0);
		if (!Number.isFinite(value) || value <= 0) return 'Free';
		return `$${(value / 100).toFixed(2)}`;
	}

	function getTierPrice(tier, interval = 'month') {
		if (
			interval === 'year' &&
			tier.annual_amount_cents !== null &&
			tier.annual_amount_cents !== undefined
		) {
			return formatMembershipPrice(tier.annual_amount_cents);
		}
		if (tier.monthly_amount_cents !== null && tier.monthly_amount_cents !== undefined) {
			return formatMembershipPrice(tier.monthly_amount_cents);
		}
		if (tier.amount_cents !== null && tier.amount_cents !== undefined) {
			return formatMembershipPrice(tier.amount_cents);
		}
		return 'Free';
	}

	function calculateSavings(monthlyCents, annualCents) {
		if (!monthlyCents || !annualCents || monthlyCents <= 0 || annualCents <= 0) return 0;
		const monthlyTotal = monthlyCents * 12;
		const savings = Math.round((1 - annualCents / monthlyTotal) * 100);
		return savings > 0 ? savings : 0;
	}

	function selectBillingInterval(interval) {
		if (isApplicationIntervalLocked) return;
		selectedBillingInterval = interval;
		forceUpgradeCheckout = false;
		redirectSuppressAutoPrepare = false;
	}

	async function submitGuestMagicLink(event) {
		event?.preventDefault?.();
		if (guestMagicLinkBusy || !guestTurnstile) return;
		const slug = group?.slug || '';
		/** @type {{ full_name: string; email: string; phone: string } | null} */
		let profilePayload = null;
		let shouldAutoJoin = false;
		let magicLinkSucceeded = false;
		guestTurnstile.clearError();
		try {
			await guestTurnstile.submit({
				validate: () => {
					if (!selectedTierId) {
						setFeedback('', 'Select a membership tier first.');
						return false;
					}
					if (guestHoneypot.trim()) {
						setFeedback('', 'Invalid submission.');
						return false;
					}
					profilePayload = buildProfilePayload();
					const profileError = validateProfilePayload(profilePayload);
					if (profileError) {
						setFeedback('', profileError);
						return false;
					}
					if (
						selectedTierAllowsCustom &&
						contributionMode === 'paid' &&
						Number(customAmountCents || 0) < Math.max(1, selectedTierMinAmountCents)
					) {
						setFeedback(
							'',
							`Enter an amount of at least ${formatMembershipPrice(Math.max(1, selectedTierMinAmountCents))}.`
						);
						return false;
					}

					shouldAutoJoin = canAutoJoinFreeMembershipTier(program, selectedTier);
					const candidateReturnTo = buildCurrentHandoffReturnPath({
						stashContact: false,
						autoJoin: shouldAutoJoin
					});
					if (!isSafeInternalPath(candidateReturnTo)) {
						setFeedback('', 'Unable to prepare return link. Please reload and try again.');
						return false;
					}
					setFeedback();
					return true;
				},
				onSubmit: async (/** @type {string} */ turnstileToken) => {
					if (!profilePayload) return;
					const activeCustomAmount = selectedTierAllowsCustom
						? String(
								selectedBillingInterval === 'year' ? customAnnualInput : customMonthlyInput
							).trim()
						: '';
					const handoffResult = await submitMembershipMagicLinkHandoff({
						slug,
						tierId: selectedTierId,
						billingInterval: isFreeOrOneTimeMembershipTier(selectedTier)
							? ''
							: selectedBillingInterval,
						customAmount: activeCustomAmount,
						autoJoin: shouldAutoJoin,
						contact: profilePayload,
						honeypot: guestHoneypot,
						turnstileToken,
						fetchImpl: fetch
					});
					if (!handoffResult.ok) {
						setFeedback('', handoffResult.error || 'Unable to send magic link right now.');
						return;
					}

					magicLinkSucceeded = true;
					magicLinkSentEmail = handoffResult.email;
					guestHoneypot = '';
					setFeedback();
				}
			});
		} finally {
			if (!magicLinkSucceeded && slug) {
				clearMembershipHandoff(slug);
			}
		}
	}

	function switchBillingInterval(nextInterval) {
		if (isApplicationIntervalLocked) return;
		forceUpgradeCheckout = false;
		redirectSuppressAutoPrepare = false;
		if (nextInterval === 'year') {
			if (!customAnnualInput && customMonthlyInput) {
				customAnnualInput = customMonthlyInput;
			}
			selectedBillingInterval = 'year';
			return;
		}
		if (!customMonthlyInput && customAnnualInput) {
			customMonthlyInput = customAnnualInput;
		}
		selectedBillingInterval = 'month';
	}

	function selectTier(tier) {
		if (isApplicationTierLocked && tier?.id !== openPrivateApplication?.selected_tier_id) {
			return;
		}
		const isSameTier = selectedTierId === tier.id;
		selectedTierId = tier.id;
		if (!isSameTier && !isApplicationCustomAmountLocked) {
			customMonthlyInput = '';
			customAnnualInput = '';
		}
		forceUpgradeCheckout = false;
		redirectSuppressAutoPrepare = false;
		if (isApplicationIntervalLocked) {
			return;
		}
		// Preserve current interval when supported; otherwise auto-select an available interval
		const hasMonthly =
			tier.monthly_amount_cents !== null && tier.monthly_amount_cents !== undefined;
		const hasAnnual = tier.annual_amount_cents !== null && tier.annual_amount_cents !== undefined;
		const hasAmount = tier.amount_cents !== null && tier.amount_cents !== undefined;
		const canCustom = tier.allow_custom_amount === true;

		if (selectedBillingInterval === 'year' && (hasAnnual || canCustom)) {
			selectedBillingInterval = 'year';
		} else if (
			selectedBillingInterval === 'month' &&
			(hasMonthly || (hasAmount && !hasAnnual) || canCustom)
		) {
			selectedBillingInterval = 'month';
		} else if (hasMonthly || (hasAmount && !hasAnnual)) {
			selectedBillingInterval = 'month';
		} else if (hasAnnual) {
			selectedBillingInterval = 'year';
		} else if (canCustom) {
			selectedBillingInterval = 'month';
		}
	}

	function handleCustomAmountTyping(interval, event) {
		if (isApplicationCustomAmountLocked) return;
		const value = event?.currentTarget?.value ?? '';
		redirectSuppressAutoPrepare = false;
		if (interval === 'year') {
			customAnnualInput = value;
			if (String(value).trim()) customMonthlyInput = '';
			if (!isApplicationIntervalLocked) selectedBillingInterval = 'year';
			return;
		}
		customMonthlyInput = value;
		if (String(value).trim()) customAnnualInput = '';
		if (!isApplicationIntervalLocked) selectedBillingInterval = 'month';
	}

	function getMembershipTierSummary(tier, membership) {
		if (!tier) return 'Tier unavailable';
		const isOneTime = tier.billing_type === 'one_time';
		const interval = membership?.interval_unit || tier?.interval_unit || 'month';
		const persistedAmount = Number(membership?.contribution_amount_cents ?? NaN);
		if (Number.isFinite(persistedAmount) && persistedAmount > 0) {
			return isOneTime
				? `${formatMembershipPrice(persistedAmount)} one-time`
				: `${formatMembershipPrice(persistedAmount)}/${interval === 'year' ? 'year' : 'month'}`;
		}
		if (isFreeOrOneTimeMembershipTier(tier)) {
			return 'Free';
		}
		if (!isOneTime && interval === 'year' && tier.annual_amount_cents) {
			return `${formatMembershipPrice(tier.annual_amount_cents)}/year`;
		}
		if (!isOneTime && tier.monthly_amount_cents) {
			return `${formatMembershipPrice(tier.monthly_amount_cents)}/month`;
		}
		if (tier.amount_cents) {
			return isOneTime
				? `${formatMembershipPrice(tier.amount_cents)} one-time`
				: `${formatMembershipPrice(tier.amount_cents)}/${interval === 'year' ? 'year' : 'month'}`;
		}
		return tier.allow_custom_amount ? 'Custom contribution' : 'Free';
	}

	async function requestTierChangeToSelectedTier() {
		if (!currentMembership?.id) return;
		if (!selectedTierId) {
			setFeedback('', 'Select a tier first.');
			return;
		}
		if (selectedTierId === currentMembership.tier_id) {
			setFeedback('', 'You are already on this tier.');
			return;
		}
		try {
			memberActionBusy = true;
			setFeedback();
			await api(`/api/groups/${group.slug}/membership/tier-change-request`, {
				method: 'POST',
				body: JSON.stringify({
					membership_id: currentMembership.id,
					requested_tier_id: selectedTierId
				})
			});
			setFeedback('Tier change requested. It will apply at your next renewal.');
			setTimeout(() => window.location.reload(), 700);
		} catch (requestError) {
			if (requestError?.status === 409) {
				forceUpgradeCheckout = true;
				redirectSuppressAutoPrepare = false;
				setFeedback('Complete checkout below to activate this tier.');
				return;
			}
			setFeedback('', requestError?.message || 'Unable to request a tier change right now.');
		} finally {
			memberActionBusy = false;
		}
	}

	async function cancelCurrentMembership() {
		if (!currentMembership?.id) return;
		const confirmed = window.confirm(
			'Cancel this membership? Paid memberships remain active until the end of the current billing cycle.'
		);
		if (!confirmed) return;
		try {
			memberActionBusy = true;
			setFeedback();
			await api(`/api/groups/${group.slug}/membership/cancel`, {
				method: 'POST',
				body: JSON.stringify({
					membership_id: currentMembership.id
				})
			});
			setFeedback('Your membership cancellation has been scheduled.');
			setTimeout(() => window.location.reload(), 700);
		} catch (cancelError) {
			setFeedback('', cancelError?.message || 'Unable to cancel membership right now.');
		} finally {
			memberActionBusy = false;
		}
	}

	async function renewCurrentMembership() {
		if (!currentMembership?.id) return;
		try {
			memberActionBusy = true;
			setFeedback();
			await api(`/api/groups/${group.slug}/membership/cancel`, {
				method: 'POST',
				body: JSON.stringify({
					membership_id: currentMembership.id,
					resume: true
				})
			});
			setFeedback('Your membership will continue after this billing period.');
			setTimeout(() => window.location.reload(), 700);
		} catch (renewError) {
			setFeedback('', renewError?.message || 'Unable to renew membership right now.');
		} finally {
			memberActionBusy = false;
		}
	}

	let redirectPollCancelled = false;

	async function pollRedirectPaymentStatus(intentId, subId) {
		if (!group?.slug || (!intentId && !subId)) return;
		const maxAttempts = 15;
		for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
			await new Promise((resolve) => setTimeout(resolve, 2000));
			if (redirectPollCancelled) return;
			try {
				const result = await api(`/api/groups/${group.slug}/membership/finalize-payment-intent`, {
					method: 'POST',
					body: JSON.stringify({
						payment_intent_id: intentId || null,
						subscription_id: subId || null
					})
				});
				if (redirectPollCancelled) return;
				if (result?.completed === true) {
					redirectState = 'succeeded';
					redirectSuppressAutoPrepare = false;
					syncActivatedMembershipState();
					setFeedback('Membership activated.');
					await refreshPageData();
					syncActivatedMembershipState();
					return;
				}
				if (result?.superseded === true) {
					redirectState = 'reconciled';
					redirectSuppressAutoPrepare = false;
					syncActivatedMembershipState();
					setFeedback(
						'Another membership update already completed. Duplicate payment was canceled and refunded.'
					);
					await refreshPageData();
					syncActivatedMembershipState();
					return;
				}
				const nextStatus = String(result?.payment_status || 'processing')
					.trim()
					.toLowerCase();
				if (['failed', 'requires_payment_method', 'canceled'].includes(nextStatus)) {
					redirectState = 'failed';
					setFeedback(
						'',
						'Your payment could not be completed. Please try another payment method.'
					);
					return;
				}
			} catch (pollError) {
				if (redirectPollCancelled) return;
				if (pollError?.status && pollError.status >= 400 && pollError.status < 500) {
					redirectState = 'failed';
					setFeedback('', pollError.message || 'Unable to verify membership payment.');
					return;
				}
			}
		}
		if (!redirectPollCancelled) {
			setFeedback(
				'Your payment is still processing with Stripe. Your membership will update automatically once confirmed.'
			);
		}
	}

	$effect(() => {
		if (redirectHandled) return;
		const params = page?.url?.searchParams;
		const urlPaymentIntent = String(params?.get('payment_intent') || '').trim();
		const urlSubscriptionId = String(params?.get('subscription_id') || '').trim();
		const urlRedirectStatus = String(params?.get('redirect_status') || '')
			.trim()
			.toLowerCase();
		const redirectInfo = data?.payment_redirect || null;

		if (!redirectInfo && !urlPaymentIntent && !urlSubscriptionId && !urlRedirectStatus) {
			return;
		}

		redirectHandled = true;
		redirectSuppressAutoPrepare = true;

		void tick().then(() => {
			stripRedirectQueryParams();
		});

		if (redirectInfo?.completed === true) {
			redirectState = 'succeeded';
			syncActivatedMembershipState(currentMembership);
			setFeedback('Membership activated.');
			return;
		}

		if (redirectInfo?.superseded === true) {
			redirectState = 'reconciled';
			syncActivatedMembershipState(currentMembership);
			setFeedback(
				'Another membership update already completed. Duplicate payment was canceled and refunded.'
			);
			return;
		}

		if (redirectInfo?.status === 'failed' || urlRedirectStatus === 'failed') {
			redirectState = 'failed';
			setFeedback(
				'',
				redirectInfo?.error ||
					'Your payment was not completed. Please check your payment details and try again.'
			);
			return;
		}

		const intentToPoll = redirectInfo?.payment_intent_id || urlPaymentIntent;
		const subToPoll = redirectInfo?.subscription_id || urlSubscriptionId;
		if (intentToPoll || subToPoll) {
			redirectState = 'processing';
			setFeedback('Confirming your payment with Stripe…');
			void pollRedirectPaymentStatus(intentToPoll, subToPoll);
		}
	});

	$effect(() => {
		if (hasRedirectParams || redirectState === 'processing' || redirectSuppressAutoPrepare) {
			teardownPaymentElement();
			preparedPaymentSignature = '';
			return;
		}
		if (!shouldShowInlinePayment || !paymentElementHost) {
			teardownPaymentElement();
			preparedPaymentSignature = '';
			return;
		}
		if (selectedTierBlockedByStripe || customAmountInvalidForPaid) {
			teardownPaymentElement();
			preparedPaymentSignature = '';
			return;
		}
		const profileError = validateProfilePayload(buildProfilePayload());
		if (profileError) {
			teardownPaymentElement();
			preparedPaymentSignature = '';
			return;
		}
		const targetSignature = buildPaymentSignature();
		if (paymentFormReady && preparedPaymentSignature === targetSignature) {
			return;
		}
		const timeoutId = setTimeout(() => {
			void prepareInlinePaymentElement({ quiet: true });
		}, 150);
		return () => clearTimeout(timeoutId);
	});

	$effect(() => {
		return () => {
			redirectPollCancelled = true;
			teardownPaymentElement();
		};
	});

	function getTierIcon(index) {
		const icons = [IconHeart, IconStar, IconCrown, IconShield, IconZap];
		return icons[index % icons.length];
	}

	const heroStatusLabel = $derived.by(() => {
		if (!isClaimed) return 'Unclaimed directory listing';
		if (!hasJoinableProgram) {
			return currentMembership ? 'Active membership' : 'Membership not yet available';
		}
		return `${tiers.length} tier${tiers.length === 1 ? '' : 's'}`;
	});
</script>

<PageTitle
	title="Membership"
	context={group?.name || ''}
	separator=" · "
	suffix=" | 3 Feet Please"
/>

<div class="membership-page">
	<!-- Hero -->
	<section class="hero-section" in:fade={{ duration: 300 }}>
		<div class="hero-content">
			<div class="hero-left">
				{#if group?.logo_url}
					<img src={group.logo_url} alt="{group.name} logo" class="hero-logo" />
				{:else}
					<div class="hero-logo-placeholder" aria-hidden="true">
						<IconUsers class="h-8 w-8 text-white/60" />
					</div>
				{/if}
				<div class="min-w-0 space-y-1">
					<div class="flex flex-wrap items-center gap-2.5">
						<span
							class="chip preset-filled-secondary-500 text-[0.65rem] font-bold tracking-[0.2em] uppercase"
						>
							Membership
						</span>
						<span class="text-surface-300 text-[0.7rem] font-semibold tracking-[0.14em] uppercase"
							>{heroStatusLabel}</span
						>
					</div>
					<h1
						class="text-primary-500! text-2xl font-black tracking-wide uppercase italic lg:text-3xl"
					>
						{group?.name}
					</h1>
				</div>
			</div>
			<a href={groupProfileHref} class="btn preset-outlined-surface-500 hero-back">
				<IconArrowLeft class="h-4 w-4" />
				Back to group
			</a>
		</div>
	</section>

	<!-- Status Messages -->
	{#if statusMessage}
		<div class="status-banner success" in:fly={{ y: -20, duration: 300 }}>
			<IconCheckCircle class="h-5 w-5" />
			<span>{statusMessage}</span>
		</div>
	{/if}

	{#if statusError}
		<div class="status-banner error" in:fly={{ y: -20, duration: 300 }}>
			<IconAlertCircle class="h-5 w-5" />
			<span>{statusError}</span>
		</div>
	{/if}

	{#if currentMembership}
		<!-- Active Membership -->
		<section class="active-membership-card" in:fade={{ duration: 400, delay: 100 }}>
			<div class="card-accent-bar"></div>
			<div class="active-content">
				<div class="active-icon-ring">
					<IconCheckCircle class="h-8 w-8 text-white" />
				</div>
				<div class="active-details">
					<h2 class="active-title">You're a Member</h2>
					<div class="active-tier-line">
						<span class="active-tier-name">{currentMembershipTier?.name || 'Member'}</span>
						<span class="active-tier-price"
							>· {getMembershipTierSummary(currentMembershipTier, currentMembership)}</span
						>
					</div>
					<div class="active-meta">
						<span class="status-chip {currentMembership.status}">{currentMembership.status}</span>
						{#if currentMembership.renews_at}
							<span class="renewal-info">
								<IconCalendar class="h-3.5 w-3.5" />
								{currentMembership.cancel_at_period_end ? 'Ends' : 'Renews'}
								{new Date(currentMembership.renews_at).toLocaleDateString(undefined, {
									month: 'short',
									day: 'numeric',
									year: 'numeric'
								})}
							</span>
						{:else if currentMembership.cancel_at_period_end}
							<span class="renewal-info">Ends at period end</span>
						{/if}
					</div>
				</div>
			</div>

			{#if pendingTierChange}
				<div class="pending-change-notice" in:fly={{ y: 8, duration: 250 }}>
					<IconClock class="h-4 w-4" />
					<span
						>Changing to <strong>{pendingTierChangeTier?.name || 'new tier'}</strong> at next renewal</span
					>
				</div>
			{/if}

			<!-- Tier Selection for Change -->
			{#if hasJoinableProgram && tiers.length > 0}
				<div class="change-tiers-section">
					<h3 class="h3">Change Tier</h3>
					<p class="change-tiers-subtitle">
						{canScheduleTierChangeAtRenewal
							? 'Select a different tier for your next billing cycle'
							: 'Select a tier or billing interval to update your membership'}
					</p>

					{#if tiers.some((t) => (t.annual_amount_cents !== null && t.annual_amount_cents !== undefined) || t.allow_custom_amount === true)}
						<div class="billing-toggle">
							<button
								type="button"
								class="billing-option"
								class:active={selectedBillingInterval === 'month'}
								onclick={() => selectBillingInterval('month')}
								disabled={memberActionBusy || busy}
							>
								<span class="billing-label">Monthly</span>
								<span class="billing-description">Pay each month</span>
							</button>
							<button
								type="button"
								class="billing-option relative"
								class:active={selectedBillingInterval === 'year'}
								onclick={() => selectBillingInterval('year')}
								disabled={memberActionBusy || busy}
							>
								<span class="billing-label">Annual</span>
								<span class="billing-description">Pay once per year</span>
								{#if selectedTierMonthlyCents && selectedTierAnnualCents}
									{@const savings = calculateSavings(
										selectedTierMonthlyCents,
										selectedTierAnnualCents
									)}
									{#if savings > 0}
										<span class="chip preset-filled-success-500 absolute -top-2 right-2"
											>Save {savings}%</span
										>
									{/if}
								{/if}
							</button>
						</div>
					{/if}

					<div class="tiers-grid">
						{#each tiers as tier, i (tier.id)}
							{@const isCurrent = currentMembership.tier_id === tier.id}
							{@const isSelected = selectedTierId === tier.id}
							{@const TierIcon = getTierIcon(i)}
							{@const monthlyPrice = getTierPrice(tier, 'month')}
							{@const annualPrice = getTierPrice(tier, 'year')}
							{@const savings = calculateSavings(
								tier.monthly_amount_cents || tier.amount_cents,
								tier.annual_amount_cents
							)}
							<button
								type="button"
								class="tier-card"
								class:current={isCurrent}
								class:selected={isSelected && (!isCurrent || hasSelectedMembershipChange)}
								onclick={() => selectTier(tier)}
								disabled={memberActionBusy || busy}
							>
								<div class="tier-card-header">
									<div class="tier-icon bg-primary-500 text-surface-950">
										<TierIcon class="h-4 w-4 text-white" />
									</div>
									<div class="tier-info">
										<div class="tier-name">{tier.name}</div>
										{#if tier.description}
											<div class="tier-description">{tier.description}</div>
										{/if}
									</div>
								</div>

								<div class="tier-pricing">
									<div class="tier-price-row">
										{#if isSelected && tier.allow_custom_amount}
											{@const customValue =
												selectedBillingInterval === 'year' ? customAnnualInput : customMonthlyInput}
											{@const customCents = customValue
												? Math.round(parseFloat(customValue) * 100)
												: 0}
											{#if customCents > 0}
												<span class="tier-price">{formatMembershipPrice(customCents)}</span>
												<span class="tier-period"
													>/{selectedBillingInterval === 'year' ? 'year' : 'month'}</span
												>
											{:else}
												<span class="tier-price">Custom amount</span>
											{/if}
										{:else if isFreeOrOneTimeMembershipTier(tier)}
											<span class="tier-price">Free</span>
										{:else if tier.billing_type === 'one_time'}
											<span class="tier-price">{monthlyPrice}</span>
											{#if monthlyPrice !== 'Free'}
												<span class="tier-period">one-time</span>
											{/if}
										{:else}
											<span class="tier-price"
												>{selectedBillingInterval === 'year' && annualPrice !== 'Free'
													? annualPrice
													: monthlyPrice}</span
											>
											{#if (selectedBillingInterval === 'year' && annualPrice !== 'Free') || monthlyPrice !== 'Free'}
												<span class="tier-period"
													>/{selectedBillingInterval === 'year' && annualPrice !== 'Free'
														? 'year'
														: 'month'}</span
												>
											{/if}
										{/if}
									</div>
									{#if tier.billing_type !== 'one_time' && selectedBillingInterval === 'month' && annualPrice !== 'Free' && annualPrice !== monthlyPrice}
										<div class="tier-annual-option">
											or {annualPrice}/year
											{#if savings > 0}
												<span
													class="border-success-500 bg-surface-950 text-success-300 border px-1.5 py-0.5 text-[0.65rem] font-bold uppercase"
													>Save {savings}% annually</span
												>
											{/if}
										</div>
									{/if}
								</div>

								{#if isSelected && tier.allow_custom_amount}
									<div class="custom-amount-wrapper">
										<div class="custom-amount-input">
											<span class="custom-prefix">$</span>
											<input
												class="custom-input"
												type="number"
												aria-label={`Your ${selectedBillingInterval === 'year' ? 'annual' : 'monthly'} contribution`}
												min={(Math.max(0, selectedTierMinAmountCents) / 100).toFixed(2)}
												step="0.01"
												inputmode="decimal"
												placeholder="0.00"
												value={selectedBillingInterval === 'year'
													? customAnnualInput
													: customMonthlyInput}
												onclick={(event) => event.stopPropagation()}
												oninput={(event) =>
													handleCustomAmountTyping(selectedBillingInterval, event)}
											/>
											<span class="custom-suffix"
												>/{selectedBillingInterval === 'year' ? 'year' : 'month'}</span
											>
										</div>
										{#if selectedTierMinAmountCents > 0}
											<p class="custom-minimum">
												Minimum {formatMembershipPrice(
													selectedTierMinAmountCents
												)}/{selectedBillingInterval === 'year' ? 'year' : 'month'}
											</p>
										{/if}
									</div>
								{/if}

								{#if isCurrent}
									<span class="current-badge">Current</span>
								{/if}
							</button>
						{/each}
					</div>
				</div>
			{/if}

			{#if hasJoinableProgram && shouldShowUpgradeCheckout}
				<div class="upgrade-checkout-section">
					<div class="summary-box">
						<div class="summary-row">
							<span class="summary-label">Selected Upgrade</span>
							<span class="summary-value">{selectedTier?.name || '—'}</span>
						</div>
						<div class="summary-row">
							<span class="summary-label">Amount</span>
							<span class="summary-value price">
								{#if selectedTierAllowsCustom && currentPrice <= 0}
									Choose amount
								{:else if selectedTier?.billing_type === 'one_time'}
									{formatMembershipPrice(currentPrice)} one-time
								{:else}
									{formatMembershipPrice(currentPrice)}/{selectedBillingInterval === 'year'
										? 'year'
										: 'month'}
								{/if}
							</span>
						</div>
					</div>

					{#if selectedTierBlockedByStripe}
						<div class="notice warning">
							<IconAlertCircle class="h-5 w-5" />
							<div>
								<p class="notice-title">Payment Setup In Progress</p>
								<p class="notice-text">This group is still setting up their payment account.</p>
							</div>
						</div>
					{/if}

					<div class="form-section">
						<div class="form-section-header">
							<IconUser class="h-4 w-4" />
							<h3>Your Contact Details</h3>
						</div>
						<p class="form-hint">
							Name and email come from your profile. Changes here update your profile.
						</p>

						<div class="form-fields">
							<div class="form-field">
								<label for="upgrade-name">Full Name *</label>
								<input
									id="upgrade-name"
									type="text"
									placeholder="Your full name"
									bind:value={memberProfile.full_name}
								/>
							</div>
							<div class="form-field">
								<label for="upgrade-email">Email Address *</label>
								<input
									id="upgrade-email"
									type="email"
									placeholder="you@example.com"
									bind:value={memberProfile.email}
								/>
							</div>
							<div class="form-field">
								<label for="upgrade-phone">Phone Number</label>
								<input
									id="upgrade-phone"
									type="tel"
									placeholder="(555) 123-4567"
									bind:value={memberProfile.phone}
								/>
							</div>
						</div>
					</div>

					{#if requiresPayment}
						<div class="form-divider"></div>
						<div class="form-section">
							<div class="form-section-header">
								<IconCreditCard class="h-4 w-4" />
								<h3>Secure Payment</h3>
							</div>
							<p class="form-hint">
								Enter your card details below. Payment is securely processed by Stripe.
							</p>
							<div class="stripe-container">
								{#if preparingPayment}
									<p class="stripe-loading">Loading secure payment form…</p>
								{/if}
								<div class="stripe-element" bind:this={paymentElementHost}></div>
								{#if redirectSuppressAutoPrepare && redirectState !== 'processing' && !preparingPayment && !paymentFormReady}
									<div class="stripe-retry">
										<button
											type="button"
											class="btn preset-outlined-surface-500"
											onclick={resetRedirectCheckoutBlock}
										>
											Try Another Payment Method
										</button>
									</div>
								{:else if !preparingPayment && !paymentFormReady}
									<p class="stripe-loading">Payment form will appear once details are complete.</p>
								{/if}
							</div>
						</div>
					{:else if selectedTierAllowsCustom}
						<p class="form-hint">
							Enter a contribution amount above to load the secure payment form.
						</p>
					{/if}

					<button
						type="button"
						class="btn preset-filled-primary-500 w-full"
						onclick={submitInlinePayment}
						disabled={busy ||
							preparingPayment ||
							!requiresPayment ||
							selectedTierBlockedByStripe ||
							customAmountInvalidForPaid ||
							!paymentFormComplete}
					>
						{#if busy}
							<IconLoader class="h-5 w-5 motion-safe:animate-spin" />
						{:else}
							<IconCreditCard class="h-5 w-5" />
						{/if}
						Pay & Upgrade
					</button>
				</div>
			{/if}

			<!-- Actions -->
			<div class="active-actions">
				{#if hasJoinableProgram && canScheduleTierChangeAtRenewal}
					<button
						class="btn preset-filled-primary-500"
						onclick={requestTierChangeToSelectedTier}
						disabled={memberActionBusy || busy}
					>
						{#if memberActionBusy}
							<IconLoader class="h-5 w-5 motion-safe:animate-spin" />
						{:else}
							<IconRefreshCw class="h-5 w-5" />
						{/if}
						Change Tier at Renewal
					</button>
				{/if}
				{#if currentMembership.cancel_at_period_end}
					{#if hasJoinableProgram}
						<button
							class="btn preset-filled-primary-500"
							onclick={renewCurrentMembership}
							disabled={memberActionBusy || busy}
						>
							Renew Membership
						</button>
					{/if}
				{:else}
					<button
						class="btn preset-outlined-warning-500"
						onclick={cancelCurrentMembership}
						disabled={memberActionBusy || busy}
					>
						Cancel Membership
					</button>
				{/if}
			</div>
		</section>

		{#if policyHtml}
			<section
				class="policy-card"
				data-testid="membership-policy-section"
				aria-labelledby="membership-policy-heading"
			>
				<div class="card-accent-bar"></div>
				<div class="section-header">
					<div class="section-icon-ring small" aria-hidden="true">
						<IconFileText class="text-surface-950 h-4 w-4" />
					</div>
					<div class="section-header-text">
						<h2 class="section-title" id="membership-policy-heading">Membership Policy</h2>
						{#if program?.policy_version}
							<p class="section-subtitle">Version {program.policy_version}</p>
						{/if}
					</div>
				</div>
				<div class="policy-markdown-body">
					{@html policyHtml}
				</div>
			</section>
		{/if}

		<!-- Membership History -->
		{#if myMemberships.length > 0}
			<section class="history-section" in:fade={{ duration: 400, delay: 200 }}>
				<div class="card-accent-bar"></div>
				<div class="section-header">
					<div class="section-icon-ring small">
						<IconClock class="h-4 w-4 text-white" />
					</div>
					<h2 class="section-title">Membership History</h2>
				</div>
				<div class="history-list">
					{#each myMemberships as membership (membership.id)}
						{@const tier = tiers.find((t) => t.id === membership.tier_id)}
						<div class="history-item">
							<div class="history-icon">
								<IconUser class="h-4 w-4" />
							</div>
							<div class="history-content">
								<div class="history-title">
									<span class="history-tier">{tier?.name || 'Membership'}</span>
									<span class="status-chip {membership.status}">{membership.status}</span>
								</div>
								<div class="history-meta">
									<span>{getMembershipTierSummary(tier, membership)}</span>
									{#if membership.started_at}
										<span
											>Started {new Date(membership.started_at).toLocaleDateString(undefined, {
												month: 'short',
												day: 'numeric',
												year: 'numeric'
											})}</span
										>
									{/if}
								</div>
							</div>
						</div>
					{/each}
				</div>
			</section>
		{/if}
	{:else if !hasJoinableProgram}
		<!-- Handoff Panel for Unclaimed or Tierless Clubs -->
		<section
			class="membership-handoff-panel"
			data-testid="membership-handoff-panel"
			aria-labelledby="membership-handoff-heading"
			in:fade={{ duration: 300 }}
		>
			<div class="handoff-main">
				<p class="handoff-eyebrow">
					{externalWebsiteUrl || joinInstructions ? 'External club membership' : 'Club membership'}
				</p>
				<h2 class="handoff-heading text-surface-50!" id="membership-handoff-heading">
					How to join {group?.name || 'this group'}
				</h2>

				{#if joinInstructions}
					<AutoLinkText
						text={joinInstructions}
						className="handoff-instructions"
						linkClass="handoff-inline-link"
					/>
				{/if}

				<p class="handoff-copy">
					{#if !isClaimed}
						Online memberships aren't managed on 3 Feet Please because this club profile hasn't been
						claimed yet.
						{#if externalWebsiteUrl}
							Visit
							<a
								href={externalWebsiteUrl}
								target="_blank"
								rel="noopener noreferrer"
								class="handoff-inline-link">{externalWebsiteUrl}</a
							>
							for membership and participation details.
						{:else if !joinInstructions}
							View the group profile for verified club details.
						{/if}
					{:else}
						Online membership tiers haven't been published on 3 Feet Please yet.
						{#if externalWebsiteUrl}
							Visit
							<a
								href={externalWebsiteUrl}
								target="_blank"
								rel="noopener noreferrer"
								class="handoff-inline-link">{externalWebsiteUrl}</a
							>
							for membership and participation details.
						{/if}
					{/if}
				</p>

				<div class="handoff-actions">
					{#if externalWebsiteUrl}
						<a
							href={externalWebsiteUrl}
							target="_blank"
							rel="noopener noreferrer"
							class="btn preset-filled-primary-500 handoff-primary-cta"
						>
							<span>Visit Official Website</span>
							<span aria-hidden="true">→</span>
						</a>
						<a
							href={groupProfileHref}
							class="btn preset-outlined-surface-500 handoff-secondary-cta"
						>
							View Group Profile
						</a>
					{:else}
						<a href={groupProfileHref} class="btn preset-filled-primary-500 handoff-primary-cta">
							<span>View Group Profile</span>
							<IconArrowRight class="h-4 w-4" />
						</a>
					{/if}
				</div>
			</div>

			{#if !isClaimed}
				<div class="handoff-claim-bar">
					<div class="handoff-claim-info">
						<IconFlag class="handoff-claim-icon h-4 w-4 shrink-0" aria-hidden="true" />
						<div>
							<p class="handoff-claim-title">Represent {group?.name || 'this group'}?</p>
							<p class="handoff-claim-subtitle">
								Claim this group to publish membership tiers and receive member signups on 3 Feet
								Please.
							</p>
						</div>
					</div>
					<a href={claimGroupHref} class="btn preset-outlined-surface-500 handoff-claim-cta">
						Claim Group
					</a>
				</div>
			{/if}
		</section>

		{#if myMemberships.length > 0}
			<section class="history-section" in:fade={{ duration: 400, delay: 200 }}>
				<div class="card-accent-bar"></div>
				<div class="section-header">
					<div class="section-icon-ring small">
						<IconClock class="h-4 w-4 text-white" />
					</div>
					<h2 class="section-title">Membership History</h2>
				</div>
				<div class="history-list">
					{#each myMemberships as membership (membership.id)}
						{@const tier = tiers.find((t) => t.id === membership.tier_id)}
						<div class="history-item">
							<div class="history-icon">
								<IconUser class="h-4 w-4" />
							</div>
							<div class="history-content">
								<div class="history-title">
									<span class="history-tier">{tier?.name || 'Membership'}</span>
									<span class="status-chip {membership.status}">{membership.status}</span>
								</div>
								<div class="history-meta">
									<span>{getMembershipTierSummary(tier, membership)}</span>
									{#if membership.started_at}
										<span
											>Started {new Date(membership.started_at).toLocaleDateString(undefined, {
												month: 'short',
												day: 'numeric',
												year: 'numeric'
											})}</span
										>
									{/if}
								</div>
							</div>
						</div>
					{/each}
				</div>
			</section>
		{/if}

		{#if currentUserId && myApplications.length > 0}
			<section class="history-section" in:fade={{ duration: 400, delay: 300 }}>
				<div class="card-accent-bar"></div>
				<div class="section-header">
					<div class="section-icon-ring small">
						<IconClock class="h-4 w-4 text-white" />
					</div>
					<h2 class="section-title">Application History</h2>
				</div>
				<div class="history-list">
					{#each myApplications as app (app.id)}
						<div class="history-item">
							<div class="history-icon">
								<IconSend class="h-4 w-4" />
							</div>
							<div class="history-content">
								<div class="history-title">
									<span>Application Submitted</span>
									<span class="status-chip {app.status}">{app.status}</span>
								</div>
								<div class="history-meta">
									<span
										>{new Date(app.submitted_at).toLocaleDateString(undefined, {
											month: 'short',
											day: 'numeric',
											year: 'numeric'
										})}</span
									>
								</div>
							</div>
						</div>
					{/each}
				</div>
			</section>
		{/if}
	{:else}
		<!-- Join Flow -->
		<div class="membership-layout">
			<!-- Left: Tier Selection -->
			<div class="membership-column">
				<section class="tier-selection-card" in:fade={{ duration: 400, delay: 100 }}>
					<div class="card-accent-bar"></div>

					<div class="section-header">
						<div class="section-icon-ring">
							<IconSparkles class="h-5 w-5 text-white" />
						</div>
						<div class="section-header-text">
							<h2 class="section-title">
								{isApplicationTierLocked ? 'Your Membership Tier' : 'Choose Your Tier'}
							</h2>
							<p class="section-subtitle">
								{#if hasPendingPrivateApplication}
									Locked to your submitted application while under review
								{:else if isApplicationTierLocked}
									Locked to your approved application terms
								{:else}
									Select the membership level that's right for you
								{/if}
							</p>
						</div>
					</div>

					{#if tiers.length === 0}
						<div class="empty-mini">
							<IconInfo class="mb-2 h-8 w-8 opacity-50" />
							<p>No tiers have been published yet.</p>
						</div>
					{:else}
						<!-- Billing Toggle -->
						{#if tiers.some((/** @type {any} */ t) => !isFreeOrOneTimeMembershipTier(t) && (Number(t.annual_amount_cents || 0) > 0 || t.allow_custom_amount === true))}
							<div class="billing-toggle">
								<button
									type="button"
									class="billing-option"
									class:active={selectedBillingInterval === 'month'}
									disabled={isApplicationIntervalLocked && selectedBillingInterval !== 'month'}
									onclick={() => switchBillingInterval('month')}
								>
									<span class="billing-label">Monthly</span>
									<span class="billing-description">Pay each month</span>
								</button>
								<button
									type="button"
									class="billing-option relative"
									class:active={selectedBillingInterval === 'year'}
									disabled={isApplicationIntervalLocked && selectedBillingInterval !== 'year'}
									onclick={() => switchBillingInterval('year')}
								>
									<span class="billing-label">Annual</span>
									<span class="billing-description">Pay once per year</span>
									{#if selectedTierMonthlyCents && selectedTierAnnualCents}
										{@const savings = calculateSavings(
											selectedTierMonthlyCents,
											selectedTierAnnualCents
										)}
										{#if savings > 0}
											<span class="chip preset-filled-success-500 absolute -top-2 right-2"
												>Save {savings}%</span
											>
										{/if}
									{/if}
								</button>
							</div>
						{/if}

						<!-- Tiers Grid -->
						<div class="tiers-grid">
							{#each tiers as tier, i (tier.id)}
								{@const isSelected = selectedTierId === tier.id}
								{@const isLockedOut = isApplicationTierLocked && !isSelected}
								{@const TierIcon = getTierIcon(i)}
								{@const monthlyPrice = getTierPrice(tier, 'month')}
								{@const annualPrice = getTierPrice(tier, 'year')}
								{@const savings = calculateSavings(
									tier.monthly_amount_cents || tier.amount_cents,
									tier.annual_amount_cents
								)}
								<button
									type="button"
									class="tier-card"
									class:selected={isSelected}
									class:locked-out={isLockedOut}
									disabled={isLockedOut}
									aria-disabled={isLockedOut}
									onclick={() => selectTier(tier)}
								>
									{#if isSelected && isApplicationTierLocked}
										<span class="chip preset-filled-primary-500 absolute -top-2 right-3">
											{hasPendingPrivateApplication ? 'Requested' : 'Approved'}
										</span>
									{:else if i === 1 && tiers.length > 1}
										<span class="chip preset-filled-secondary-500 absolute -top-2 right-3"
											>Popular</span
										>
									{/if}
									<div class="tier-card-header">
										<div class="tier-icon bg-primary-500 text-surface-950">
											<TierIcon class="h-4 w-4 text-white" />
										</div>
										<div class="tier-info">
											<div class="tier-name">{tier.name}</div>
											{#if tier.description}
												<div class="tier-description">{tier.description}</div>
											{/if}
										</div>
									</div>

									<div class="tier-pricing">
										<div class="tier-price-row">
											{#if isSelected && selectedTierAllowsCustom}
												{@const customValue =
													selectedBillingInterval === 'year'
														? customAnnualInput
														: customMonthlyInput}
												{@const customCents = customValue
													? Math.round(parseFloat(customValue) * 100)
													: 0}
												{#if customCents > 0}
													<span class="tier-price">{formatMembershipPrice(customCents)}</span>
													<span class="tier-period"
														>{tier.billing_type === 'one_time'
															? ' one-time'
															: `/${selectedBillingInterval === 'year' ? 'year' : 'month'}`}</span
													>
												{:else}
													<span class="tier-price">Enter amount</span>
												{/if}
											{:else if tier.allow_custom_amount === true && annualPrice === 'Free' && monthlyPrice === 'Free'}
												<span class="tier-price">Custom</span>
												<span class="tier-period"
													>{tier.billing_type === 'one_time'
														? ' one-time'
														: `/${selectedBillingInterval === 'year' ? 'year' : 'month'}`}</span
												>
											{:else if isFreeOrOneTimeMembershipTier(tier)}
												<span class="tier-price">Free</span>
											{:else if tier.billing_type === 'one_time'}
												<span class="tier-price">{formatMembershipPrice(tier.amount_cents)}</span>
												<span class="tier-period"> one-time</span>
											{:else}
												<span class="tier-price"
													>{selectedBillingInterval === 'year' && annualPrice !== 'Free'
														? annualPrice
														: monthlyPrice}</span
												>
												<span class="tier-period"
													>/{selectedBillingInterval === 'year' && annualPrice !== 'Free'
														? 'year'
														: 'month'}</span
												>
											{/if}
										</div>
										{#if selectedBillingInterval === 'month' && tier.billing_type !== 'one_time' && annualPrice !== 'Free' && annualPrice !== monthlyPrice}
											<div class="tier-annual-option">
												or {annualPrice}/year
												{#if savings > 0}
													<span
														class="border-success-500 bg-surface-950 text-success-300 border px-1.5 py-0.5 text-[0.65rem] font-bold uppercase"
														>Save {savings}% annually</span
													>
												{/if}
											</div>
										{/if}
									</div>

									{#if isSelected && selectedTierAllowsCustom}
										<div class="custom-amount-wrapper">
											<div class="custom-amount-input">
												<span class="custom-prefix">$</span>
												<input
													class="custom-input"
													type="number"
													aria-label={`Your ${tier.billing_type === 'one_time' ? 'one-time' : selectedBillingInterval === 'year' ? 'annual' : 'monthly'} contribution`}
													min={(Math.max(0, selectedTierMinAmountCents) / 100).toFixed(2)}
													step="0.01"
													inputmode="decimal"
													placeholder="0.00"
													disabled={isApplicationCustomAmountLocked}
													readonly={isApplicationCustomAmountLocked}
													value={selectedBillingInterval === 'year'
														? customAnnualInput
														: customMonthlyInput}
													onclick={(event) => event.stopPropagation()}
													oninput={(event) =>
														handleCustomAmountTyping(selectedBillingInterval, event)}
												/>
												<span class="custom-suffix"
													>{tier.billing_type === 'one_time'
														? 'one-time'
														: `/${selectedBillingInterval === 'year' ? 'year' : 'month'}`}</span
												>
											</div>
											{#if selectedTierMinAmountCents > 0}
												<p class="custom-minimum">
													Minimum {formatMembershipPrice(
														selectedTierMinAmountCents
													)}{tier.billing_type === 'one_time'
														? ' one-time'
														: `/${selectedBillingInterval === 'year' ? 'year' : 'month'}`}
												</p>
											{/if}
										</div>
									{/if}
								</button>
							{/each}
						</div>
					{/if}
				</section>

				{#if policyHtml}
					<section
						class="policy-card"
						data-testid="membership-policy-section"
						aria-labelledby="membership-policy-heading"
					>
						<div class="card-accent-bar"></div>
						<div class="section-header">
							<div class="section-icon-ring small" aria-hidden="true">
								<IconFileText class="text-surface-950 h-4 w-4" />
							</div>
							<div class="section-header-text">
								<h2 class="section-title" id="membership-policy-heading">Membership Policy</h2>
								{#if program?.policy_version}
									<p class="section-subtitle">Version {program.policy_version}</p>
								{/if}
							</div>
						</div>
						<div class="policy-markdown-body">
							{@html policyHtml}
						</div>
					</section>
				{/if}
			</div>

			<!-- Right: Unified Checkout / Application / Guest Handoff Card -->
			<div class="membership-column">
				{#if tiers.length > 0}
					<section
						class="join-card"
						data-testid="membership-unified-card"
						in:fade={{ duration: 400, delay: 200 }}
					>
						<div
							class="card-accent-bar"
							class:private={Boolean(currentUserId && isPrivate && !canCompletePrivatePayment)}
						></div>

						<div class="section-header">
							<div
								class="section-icon-ring"
								class:private={Boolean(currentUserId && isPrivate && !canCompletePrivatePayment)}
							>
								{#if currentUserId && hasPendingPrivateApplication}
									<IconClock class="h-5 w-5 text-white" />
								{:else if currentUserId && isPrivate && !canCompletePrivatePayment}
									<IconLock class="h-5 w-5 text-white" />
								{:else if !currentUserId}
									<IconMail class="text-surface-950 h-5 w-5" />
								{:else}
									<IconUsers class="text-surface-950 h-5 w-5" />
								{/if}
							</div>
							<div class="section-header-text">
								<h2 class="section-title">
									{#if currentUserId && hasPendingPrivateApplication}
										Application Under Review
									{:else if currentUserId && isPrivate && !canCompletePrivatePayment}
										Membership Application
									{:else}
										Complete Your Membership
									{/if}
								</h2>
								<p class="section-subtitle">
									{#if !currentUserId}
										Enter your contact details and we'll email a magic link to finish joining.
									{:else if hasPendingPrivateApplication}
										Your membership request has been submitted to group organizers for review
									{:else if isPrivate && !canCompletePrivatePayment}
										Review your details and submit your request to join this group
									{:else if requiresPayment}
										Review your prefilled details and complete secure payment below
									{:else}
										Review your details to join this group for free
									{/if}
								</p>
							</div>
						</div>

						<div class="join-content">
							<!-- Selection Summary -->
							<div class="summary-box" data-testid="membership-selection-summary">
								<div class="summary-row">
									<span class="summary-label">Selected Tier</span>
									<span class="summary-value">{selectedTier?.name || '—'}</span>
								</div>
								{#if !selectedTierIsFreeOrOneTime}
									<div class="summary-row">
										<span class="summary-label">Billing Interval</span>
										<span class="summary-value">
											{selectedBillingInterval === 'year' ? 'Annual' : 'Monthly'}
										</span>
									</div>
								{:else if selectedTier?.billing_type === 'one_time' && currentPrice > 0}
									<div class="summary-row">
										<span class="summary-label">Billing Interval</span>
										<span class="summary-value">One-time</span>
									</div>
								{/if}
								<div class="summary-row">
									<span class="summary-label">Amount</span>
									<span class="summary-value price">
										{#if selectedTierIsFreeOrOneTime}
											{selectedTier?.billing_type === 'one_time' && currentPrice > 0
												? `${formatMembershipPrice(currentPrice)} one-time`
												: formatMembershipPrice(currentPrice)}
										{:else if selectedTierAllowsCustom && currentPrice <= 0}
											Choose amount
										{:else}
											{formatMembershipPrice(currentPrice)}/{selectedBillingInterval === 'year'
												? 'year'
												: 'month'}
										{/if}
									</span>
								</div>
							</div>

							{#if selectedTierBlockedByStripe && !hasPendingPrivateApplication}
								<div class="notice warning">
									<IconAlertCircle class="h-5 w-5" />
									<div>
										<p class="notice-title">Payment Setup In Progress</p>
										<p class="notice-text">
											This group needs an active Stripe account before paid memberships can be
											completed.
										</p>
									</div>
								</div>
							{/if}

							{#if currentUserId && canCompletePrivatePayment}
								<div class="notice">
									<IconCheckCircle class="h-5 w-5" />
									<div>
										<p class="notice-title">Application Approved!</p>
										<p class="notice-text">
											{contributionMode === 'paid'
												? 'Payment is required to activate your membership.'
												: 'Complete checkout to activate with a contribution.'}
										</p>
									</div>
								</div>
							{/if}

							{#if currentUserId && hasPendingPrivateApplication}
								<div
									class="pending-application-card"
									data-testid="membership-application-pending-card"
									role="status"
								>
									<div class="pending-application-header">
										<span class="status-chip pending">
											{openPrivateApplication?.status === 'under_review'
												? 'Under review'
												: 'Submitted'}
										</span>
										{#if openPrivateApplication?.submitted_at}
											<span class="pending-application-date">
												Submitted {new Date(openPrivateApplication.submitted_at).toLocaleDateString(
													undefined,
													{
														month: 'short',
														day: 'numeric',
														year: 'numeric'
													}
												)}
											</span>
										{/if}
									</div>
									<p class="pending-application-copy">
										Your application for <strong>{selectedTier?.name || 'this tier'}</strong> is being
										reviewed by group organizers. We'll email you when your request is approved so you
										can return here and finish activating your membership.
									</p>
									<div class="pending-application-details">
										<div class="summary-row">
											<span class="summary-label">Applicant</span>
											<span class="summary-value">
												{openPrivateApplication?.contact_full_name ||
													memberProfile.full_name ||
													'—'}
											</span>
										</div>
										<div class="summary-row">
											<span class="summary-label">Email</span>
											<span class="summary-value">
												{openPrivateApplication?.contact_email || memberProfile.email || '—'}
											</span>
										</div>
										{#if openPrivateApplication?.contact_phone || memberProfile.phone}
											<div class="summary-row">
												<span class="summary-label">Phone</span>
												<span class="summary-value">
													{openPrivateApplication?.contact_phone || memberProfile.phone}
												</span>
											</div>
										{/if}
									</div>
								</div>
							{:else}
								<!-- Scoped Contact Fields (shared across guest handoff, application, and checkout) -->
								<div class="form-section">
									<div class="form-section-header">
										<IconUser class="h-4 w-4" />
										<h3>Your Contact Details</h3>
									</div>
									<p class="form-hint">
										Saved for this group's membership only — using an alternate name or phone here
										will not overwrite an existing global profile.
									</p>

									<div class="form-fields">
										<div class="form-field">
											<label for="membership-contact-name">Full Name *</label>
											<input
												id="membership-contact-name"
												name="full_name"
												type="text"
												autocomplete="name"
												placeholder="Your full name"
												bind:value={memberProfile.full_name}
											/>
										</div>
										<div class="form-field">
											<label for="membership-contact-email">Email Address *</label>
											<input
												id="membership-contact-email"
												name="email"
												type="email"
												autocomplete="email"
												placeholder="you@example.com"
												bind:value={memberProfile.email}
											/>
										</div>
										<div class="form-field">
											<label for="membership-contact-phone">Phone Number (Optional)</label>
											<input
												id="membership-contact-phone"
												name="phone"
												type="tel"
												autocomplete="tel"
												placeholder="(555) 123-4567"
												bind:value={memberProfile.phone}
											/>
										</div>
									</div>
								</div>

								{#if !currentUserId}
									<form
										class="guest-magic-form"
										data-testid="guest-magic-link-form"
										onsubmit={submitGuestMagicLink}
										novalidate
									>
										<input
											type="text"
											name="website"
											bind:value={guestHoneypot}
											autocomplete="off"
											tabindex="-1"
											aria-hidden="true"
											class="honeypot-field"
										/>
										<TurnstileVerification
											bind:this={guestTurnstile}
											bind:busy={guestMagicLinkBusy}
											variant="modal"
											enabled={data?.turnstile_enabled !== false}
										/>

										{#if magicLinkSentEmail}
											<div class="notice" role="status" data-testid="guest-magic-link-sent">
												<IconCheckCircle class="h-5 w-5" />
												<div>
													<p class="notice-title">Check your email to finish</p>
													<p class="notice-text">
														We sent a magic link to <strong>{magicLinkSentEmail}</strong>.
														{canAutoJoinFreeMembershipTier(program, selectedTier)
															? 'Open it in this browser to activate your membership automatically.'
															: 'Open it in this browser to continue with your saved selection and contact details.'}
													</p>
												</div>
											</div>
										{/if}

										<button
											type="submit"
											data-testid="guest-magic-link-submit"
											class="btn preset-filled-primary-500 w-full px-7 py-4"
											disabled={guestMagicLinkBusy || !selectedTierId || customAmountInvalidForPaid}
										>
											{#if guestMagicLinkBusy}
												<IconLoader class="h-5 w-5 motion-safe:animate-spin" />
											{:else}
												<IconMail class="h-5 w-5" />
											{/if}
											{#if magicLinkSentEmail}
												Resend Magic Link
											{:else if requiresPayment}
												Email Magic Link to Continue to Checkout
											{:else}
												Email Magic Link to Join
											{/if}
										</button>
									</form>
								{:else if isPrivate && !canCompletePrivatePayment}
									{#if formFields.length > 0}
										<div class="form-divider"></div>
										<div class="form-section">
											<div class="form-section-header">
												<IconInfo class="h-4 w-4" />
												<h3>Additional Questions</h3>
											</div>
											<div class="custom-fields">
												{#each formFields as field (field.id)}
													<div class="custom-field">
														<div class="field-label" id={`custom-field-label-${field.id}`}>
															{field.label}
														</div>
														{#if field.help_text}
															<p class="field-help" id={`custom-field-help-${field.id}`}>
																{field.help_text}
															</p>
														{/if}
														{#if field.field_type === 'textarea'}
															<textarea
																id={`custom-field-${field.id}`}
																aria-labelledby={`custom-field-label-${field.id}`}
																aria-describedby={field.help_text
																	? `custom-field-help-${field.id}`
																	: undefined}
																placeholder="Enter your answer..."
																value={answers[field.id] || ''}
																oninput={(e) =>
																	(answers = { ...answers, [field.id]: e.currentTarget.value })}
															></textarea>
														{:else if field.field_type === 'select'}
															<select
																id={`custom-field-${field.id}`}
																aria-labelledby={`custom-field-label-${field.id}`}
																aria-describedby={field.help_text
																	? `custom-field-help-${field.id}`
																	: undefined}
																value={answers[field.id] || ''}
																onchange={(e) =>
																	(answers = { ...answers, [field.id]: e.currentTarget.value })}
															>
																<option value="">Select an option</option>
																{#each readOptions(field) as option}
																	<option value={option}>{option}</option>
																{/each}
															</select>
														{:else if field.field_type === 'multiselect'}
															<div
																class="checkbox-group"
																role="group"
																aria-labelledby={`custom-field-label-${field.id}`}
																aria-describedby={field.help_text
																	? `custom-field-help-${field.id}`
																	: undefined}
															>
																{#each readOptions(field) as option}
																	<label class="checkbox-item">
																		<input
																			type="checkbox"
																			checked={Array.isArray(answers[field.id]) &&
																				answers[field.id].includes(option)}
																			onchange={(e) =>
																				toggleMultiOption(
																					field.id,
																					option,
																					e.currentTarget.checked
																				)}
																		/>
																		<span class="checkbox-check"></span>
																		<span>{option}</span>
																	</label>
																{/each}
															</div>
														{:else if field.field_type === 'checkbox'}
															<label class="checkbox-item single">
																<input
																	id={`custom-field-${field.id}`}
																	type="checkbox"
																	aria-labelledby={`custom-field-label-${field.id} custom-field-checkbox-yes-${field.id}`}
																	aria-describedby={field.help_text
																		? `custom-field-help-${field.id}`
																		: undefined}
																	checked={answers[field.id] === true}
																	onchange={(e) =>
																		(answers = { ...answers, [field.id]: e.currentTarget.checked })}
																/>
																<span class="checkbox-check"></span>
																<span id={`custom-field-checkbox-yes-${field.id}`}>Yes</span>
															</label>
														{:else if field.field_type === 'number'}
															<input
																id={`custom-field-${field.id}`}
																type="number"
																aria-labelledby={`custom-field-label-${field.id}`}
																aria-describedby={field.help_text
																	? `custom-field-help-${field.id}`
																	: undefined}
																placeholder="0"
																value={answers[field.id] || ''}
																oninput={(e) =>
																	(answers = { ...answers, [field.id]: e.currentTarget.value })}
															/>
														{:else if field.field_type === 'date'}
															<input
																id={`custom-field-${field.id}`}
																type="date"
																aria-labelledby={`custom-field-label-${field.id}`}
																aria-describedby={field.help_text
																	? `custom-field-help-${field.id}`
																	: undefined}
																value={answers[field.id] || ''}
																onchange={(e) =>
																	(answers = { ...answers, [field.id]: e.currentTarget.value })}
															/>
														{:else if field.field_type === 'email'}
															<input
																id={`custom-field-${field.id}`}
																type="email"
																aria-labelledby={`custom-field-label-${field.id}`}
																aria-describedby={field.help_text
																	? `custom-field-help-${field.id}`
																	: undefined}
																placeholder="email@example.com"
																value={answers[field.id] || ''}
																oninput={(e) =>
																	(answers = { ...answers, [field.id]: e.currentTarget.value })}
															/>
														{:else}
															<input
																id={`custom-field-${field.id}`}
																type="text"
																aria-labelledby={`custom-field-label-${field.id}`}
																aria-describedby={field.help_text
																	? `custom-field-help-${field.id}`
																	: undefined}
																placeholder="Enter your answer..."
																value={answers[field.id] || ''}
																oninput={(e) =>
																	(answers = { ...answers, [field.id]: e.currentTarget.value })}
															/>
														{/if}
													</div>
												{/each}
											</div>
										</div>
									{/if}

									<button
										type="button"
										class="btn preset-filled-primary-500 w-full px-7 py-4"
										onclick={submitApplication}
										disabled={busy || customAmountInvalidForPaid}
									>
										{#if busy}
											<IconLoader class="h-5 w-5 motion-safe:animate-spin" />
										{:else}
											<IconSend class="h-5 w-5" />
										{/if}
										Submit Application
									</button>
								{:else}
									<!-- Active Stripe Payment Section -->
									{#if requiresPayment}
										<div class="form-divider"></div>
										<div class="form-section" data-testid="membership-stripe-payment-section">
											<div class="form-section-header">
												<IconCreditCard class="h-4 w-4" />
												<h3>Secure Payment</h3>
											</div>
											<p class="form-hint">
												Enter your card details below. Payment is securely processed by Stripe.
											</p>
											<div class="stripe-container">
												{#if preparingPayment}
													<p class="stripe-loading">Loading secure payment form…</p>
												{/if}
												<div class="stripe-element" bind:this={paymentElementHost}></div>
												{#if redirectSuppressAutoPrepare && redirectState !== 'processing' && !preparingPayment && !paymentFormReady}
													<div class="stripe-retry">
														<button
															type="button"
															class="btn preset-outlined-surface-500"
															onclick={resetRedirectCheckoutBlock}
														>
															Try Another Payment Method
														</button>
													</div>
												{:else if !preparingPayment && !paymentFormReady}
													<p class="stripe-loading">
														Payment form will appear once details are complete.
													</p>
												{/if}
											</div>
										</div>
									{/if}

									{#if canCompletePrivatePayment}
										<button
											type="button"
											class="btn preset-filled-primary-500 w-full px-7 py-4"
											onclick={submitInlinePayment}
											disabled={busy ||
												preparingPayment ||
												selectedTierBlockedByStripe ||
												customAmountInvalidForPaid ||
												!paymentFormComplete}
										>
											{#if busy}
												<IconLoader class="h-5 w-5 motion-safe:animate-spin" />
											{:else}
												<IconCreditCard class="h-5 w-5" />
											{/if}
											Complete Payment
										</button>
									{:else if requiresPayment}
										<button
											type="button"
											class="btn preset-filled-primary-500 w-full px-7 py-4"
											onclick={submitInlinePayment}
											disabled={busy ||
												preparingPayment ||
												selectedTierBlockedByStripe ||
												customAmountInvalidForPaid ||
												!paymentFormComplete}
										>
											{#if busy}
												<IconLoader class="h-5 w-5 motion-safe:animate-spin" />
											{:else}
												<IconCreditCard class="h-5 w-5" />
											{/if}
											Pay & Join
										</button>
									{:else}
										<button
											type="button"
											class="btn preset-filled-primary-500 w-full px-7 py-4"
											onclick={() => joinNow()}
											disabled={busy}
										>
											{#if busy}
												<IconLoader class="h-5 w-5 motion-safe:animate-spin" />
											{:else}
												<IconCheckCircle class="h-5 w-5" />
											{/if}
											{currentPrice <= 0 ? 'Join Free' : 'Join'}
										</button>
									{/if}
								{/if}
							{/if}
						</div>
					</section>
				{:else}
					<section class="join-card" in:fade={{ duration: 400, delay: 200 }}>
						<div class="card-accent-bar"></div>

						<div class="join-content">
							<div class="empty-mini">
								<IconInfo class="mb-2 h-8 w-8 opacity-50" />
								<h2 class="section-title">Membership not available yet</h2>
								<p>This group hasn't published a membership tier yet. Please check back later.</p>
							</div>
						</div>
					</section>
				{/if}
			</div>
		</div>

		<!-- Application History -->
		{#if currentUserId && myApplications.length > 0}
			<section class="history-section" in:fade={{ duration: 400, delay: 300 }}>
				<div class="card-accent-bar"></div>
				<div class="section-header">
					<div class="section-icon-ring small">
						<IconClock class="h-4 w-4 text-white" />
					</div>
					<h2 class="section-title">Application History</h2>
				</div>
				<div class="history-list">
					{#each myApplications as app (app.id)}
						<div class="history-item">
							<div class="history-icon">
								<IconSend class="h-4 w-4" />
							</div>
							<div class="history-content">
								<div class="history-title">
									<span>Application Submitted</span>
									<span class="status-chip {app.status}">{app.status}</span>
								</div>
								<div class="history-meta">
									<span
										>{new Date(app.submitted_at).toLocaleDateString(undefined, {
											month: 'short',
											day: 'numeric',
											year: 'numeric'
										})}</span
									>
								</div>
							</div>
						</div>
					{/each}
				</div>
			</section>
		{/if}
	{/if}
</div>

<style>
	/* ── Base ── */
	.membership-page {
		--color-error-contrast-500: var(--color-surface-950);
		max-width: 72rem;
		margin: 0 auto;
		padding: 1rem;
		display: flex;
		flex-direction: column;
		gap: 1.5rem;
	}

	.membership-page :global(.btn[class*='preset-outlined-']) {
		border-width: 2px;
		color: var(--color-surface-50);
	}

	@media (min-width: 768px) {
		.membership-page {
			padding: 1.5rem;
			gap: 2rem;
		}
	}

	/* ── Hero ── */
	.hero-section {
		position: relative;
		overflow: hidden;
		border-radius: 0;
		background: var(--color-surface-900);
		border: 2px solid var(--color-surface-800);
		border-left: 4px solid var(--color-primary-500);
	}

	.hero-content {
		position: relative;
		z-index: 10;
		display: flex;
		flex-direction: column;
		gap: 1rem;
		padding: 1.25rem;
	}

	@media (min-width: 640px) {
		.hero-content {
			flex-direction: row;
			align-items: center;
			justify-content: space-between;
			padding: 1.5rem;
		}
	}

	.hero-left {
		display: flex;
		align-items: center;
		gap: 1rem;
	}

	.hero-logo {
		width: 4rem;
		height: 4rem;
		border-radius: 0;
		object-fit: cover;
		border: 1px solid var(--color-surface-700);
	}

	@media (min-width: 768px) {
		.hero-logo {
			width: 4.5rem;
			height: 4.5rem;
		}
	}

	.hero-logo-placeholder {
		width: 4rem;
		height: 4rem;
		border-radius: 0;
		background: var(--color-surface-950);
		border: 1px solid var(--color-surface-700);
		display: flex;
		align-items: center;
		justify-content: center;
	}

	@media (min-width: 768px) {
		.hero-logo-placeholder {
			width: 4.5rem;
			height: 4.5rem;
		}
	}

	.hero-text {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
	}

	.hero-left .min-w-0 {
		min-width: 0;
	}

	.hero-left .space-y-1 {
		margin-top: 0.25rem;
	}

	.hero-back {
		display: inline-flex;
		align-items: center;
		gap: 0.5rem;
		align-self: flex-start;
		border-radius: 0;
		font-size: 0.75rem;
		font-weight: 700;
		letter-spacing: 0.08em;
		text-transform: uppercase;
	}

	@media (min-width: 640px) {
		.hero-back {
			align-self: center;
		}
	}

	/* ── Status Banners ── */
	.status-banner {
		display: flex;
		align-items: center;
		gap: 0.75rem;
		padding: 1rem 1.25rem;
		border-radius: 1rem;
		font-size: 0.9375rem;
		font-weight: 500;
		animation: card-in 300ms ease both;
	}

	.status-banner.success {
		background: color-mix(in oklab, var(--color-success-500) 10%, var(--color-surface-900));
		border: 1px solid color-mix(in oklab, var(--color-success-500) 30%, transparent);
		color: var(--color-success-400);
	}

	.status-banner.error {
		background: color-mix(in oklab, var(--color-error-500) 10%, var(--color-surface-900));
		border: 1px solid color-mix(in oklab, var(--color-error-500) 30%, transparent);
		color: var(--color-error-400);
	}

	/* ── Cards ── */
	.active-membership-card,
	.tier-selection-card,
	.policy-card,
	.join-card,
	.history-section {
		position: relative;
		overflow: hidden;
		border-radius: 0;
		background: var(--color-surface-900);
		border: 1px solid var(--color-surface-800);
		animation: card-in 400ms ease both;
	}

	.policy-markdown-body {
		padding: 1.25rem;
		font-size: 0.9375rem;
		line-height: 1.65;
		color: var(--color-surface-100);
	}

	.policy-markdown-body :global(p + p),
	.policy-markdown-body :global(ul),
	.policy-markdown-body :global(ol),
	.policy-markdown-body :global(h1),
	.policy-markdown-body :global(h2),
	.policy-markdown-body :global(h3) {
		margin-top: 0.75rem;
	}

	.policy-markdown-body :global(ul),
	.policy-markdown-body :global(ol) {
		padding-left: 1.25rem;
	}

	.policy-markdown-body :global(a) {
		color: var(--color-primary-400);
		font-weight: 600;
		text-decoration: underline;
		text-underline-offset: 3px;
	}

	.card-accent-bar {
		position: absolute;
		top: 0;
		left: 0;
		right: 0;
		height: 3px;
		background: var(--color-primary-500);

		opacity: 0.8;
	}

	.card-accent-bar.private {
		background: var(--color-tertiary-500);
	}

	/* ── Section Header ── */
	.section-header {
		display: flex;
		align-items: center;
		gap: 1rem;
		padding: 1.25rem;
		border-bottom: 1px solid color-mix(in oklab, var(--color-surface-500) 12%, transparent);
	}

	.section-header.compact {
		padding-bottom: 0.75rem;
	}

	.section-icon-ring {
		width: 2.75rem;
		height: 2.75rem;

		background: var(--color-primary-500);
		display: flex;
		align-items: center;
		justify-content: center;
		flex-shrink: 0;
	}

	.section-icon-ring.private {
		background: var(--color-tertiary-500);
	}

	.section-icon-ring.small {
		width: 2.25rem;
		height: 2.25rem;
		border-radius: 0.625rem;
	}

	.section-header-text {
		display: flex;
		flex-direction: column;
		gap: 0.125rem;
	}

	.section-title {
		font-size: 1.125rem;
		font-weight: 700;
		color: white;
		letter-spacing: -0.01em;
	}

	.section-subtitle {
		font-size: 0.8125rem;
		color: color-mix(in oklab, white 55%, transparent);
	}

	/* ── Layout ── */
	.membership-layout {
		display: grid;
		gap: 1.5rem;
		grid-template-columns: 1fr;
	}

	@media (min-width: 1024px) {
		.membership-layout {
			grid-template-columns: 1fr 24rem;
			gap: 2rem;
		}
	}

	@media (min-width: 1280px) {
		.membership-layout {
			grid-template-columns: 1fr 28rem;
		}
	}

	.membership-column {
		display: flex;
		flex-direction: column;
		gap: 1.5rem;
	}

	/* ── Billing Toggle ── */
	.billing-toggle {
		display: grid;
		grid-template-columns: repeat(2, 1fr);
		gap: 0.75rem;
		padding: 1.25rem;
		padding-bottom: 0;
	}

	.billing-option {
		position: relative;
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 0.25rem;
		padding: 0.875rem;

		border: 2px solid color-mix(in oklab, var(--color-surface-500) 20%, transparent);
		background: color-mix(in oklab, var(--color-surface-950) 70%, transparent);
		cursor: pointer;
		transition: all 200ms ease;
	}

	.billing-option:hover {
		border-color: color-mix(in oklab, var(--color-primary-500) 40%, transparent);
	}

	.billing-option.active {
		border-color: var(--color-primary-800);
		background: color-mix(in oklab, var(--color-secondary-500) 8%, var(--color-surface-950));
	}

	.billing-label {
		font-size: 0.875rem;
		font-weight: 700;
		color: white;
		text-transform: uppercase;
		letter-spacing: 0.05em;
	}

	.billing-description {
		font-size: 0.75rem;
		color: color-mix(in oklab, white 50%, transparent);
	}

	.savings-badge {
		position: absolute;
		top: -0.5rem;
		right: 0.5rem;
		padding: 0.125rem 0.5rem;
		border-radius: 9999px;
		background: var(--color-success-500);
		color: white;
		font-size: 0.625rem;
		font-weight: 700;
		text-transform: uppercase;
	}

	/* ── Tiers Grid ── */
	.tiers-grid {
		display: grid;
		gap: 0.75rem;
		padding: 1.25rem;
		grid-template-columns: 1fr;
	}

	@media (min-width: 640px) and (max-width: 1023px) {
		.tiers-grid {
			grid-template-columns: repeat(2, 1fr);
		}
	}

	.tier-card {
		position: relative;
		display: flex;
		flex-direction: column;
		gap: 0.75rem;
		padding: 1rem;
		border-radius: 0;
		border: 2px solid var(--color-surface-800);
		background: var(--color-surface-950);
		text-align: left;
		cursor: pointer;
		transition: all 200ms ease;
	}

	.tier-card:hover {
		border-color: var(--color-primary-500);
	}

	.tier-card.selected {
		border-color: var(--color-primary-500);
		background: var(--color-surface-900);
	}

	.tier-card.current {
		border-color: var(--color-success-500);
		background: color-mix(in oklab, var(--color-success-500) 10%, var(--color-surface-950));
	}

	.popular-badge {
		position: absolute;
		top: -0.5rem;
		right: 0.75rem;
		padding: 0.25rem 0.625rem;
		border-radius: 9999px;
		background: color-mix(in oklab, var(--color-secondary-500) 20%, var(--color-surface-800));
		border: 1px solid color-mix(in oklab, var(--color-secondary-500) 40%, transparent);
		color: var(--color-secondary-400);
		font-size: 0.625rem;
		font-weight: 700;
		text-transform: uppercase;
		letter-spacing: 0.05em;
	}

	.tier-card-header {
		display: flex;
		align-items: center;
		gap: 0.75rem;
	}

	.tier-icon {
		width: 2rem;
		height: 2rem;

		display: flex;
		align-items: center;
		justify-content: center;
		flex-shrink: 0;
	}

	.tier-info {
		flex: 1;
		min-width: 0;
	}

	.tier-name {
		font-size: 1rem;
		font-weight: 700;
		color: white;
	}

	.tier-description {
		font-size: 0.75rem;
		color: color-mix(in oklab, white 55%, transparent);
		line-height: 1.4;
	}

	.tier-pricing {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
	}

	.tier-price-row {
		display: flex;
		align-items: baseline;
		gap: 0.25rem;
	}

	.tier-price {
		font-size: 1.5rem;
		font-weight: 800;
		color: var(--color-primary-400);
	}

	.tier-period {
		font-size: 0.875rem;
		color: color-mix(in oklab, white 50%, transparent);
	}

	.tier-annual-option {
		font-size: 0.75rem;
		color: color-mix(in oklab, white 55%, transparent);
		display: flex;
		align-items: center;
		gap: 0.5rem;
	}

	.tier-savings {
		padding: 0.125rem 0.375rem;
		border-radius: 9999px;
		background: color-mix(in oklab, var(--color-success-500) 20%, transparent);
		color: var(--color-success-400);
		font-size: 0.625rem;
		font-weight: 700;
	}

	.current-badge {
		position: absolute;
		top: 0.5rem;
		right: 0.75rem;
		font-size: 0.625rem;
		font-weight: 700;
		text-transform: uppercase;
		letter-spacing: 0.05em;
		color: var(--color-success-400);
	}

	/* ── Custom Amount Input ── */
	.custom-amount-input {
		display: flex;
		align-items: center;
		gap: 0.375rem;
		padding: 0.5rem;
		background: color-mix(in oklab, var(--color-surface-950) 90%, transparent);
		border: 1px solid color-mix(in oklab, var(--color-surface-500) 25%, transparent);
		border-radius: 0.75rem;
	}

	.custom-prefix,
	.custom-suffix {
		font-size: 0.875rem;
		color: color-mix(in oklab, white 60%, transparent);
	}

	.custom-input {
		flex: 1;
		min-width: 0;
		background: transparent;
		border: none;
		font-size: 1rem;
		color: white;
		text-align: center;
	}

	.custom-input:focus {
		outline: none;
	}

	.custom-input::placeholder {
		color: color-mix(in oklab, white 30%, transparent);
	}

	/* ── Join Card ── */
	.join-content {
		padding: 1.25rem;
		display: flex;
		flex-direction: column;
		gap: 1.25rem;
	}

	.summary-box {
		padding: 1rem;
		background: var(--color-surface-950);
		border: 2px solid var(--color-surface-800);
		border-radius: 0;
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
	}

	.summary-row {
		display: flex;
		align-items: center;
		justify-content: space-between;
	}

	.summary-label {
		font-size: 0.8125rem;
		color: color-mix(in oklab, white 60%, transparent);
	}

	.summary-value {
		font-size: 0.875rem;
		font-weight: 600;
		color: white;
	}

	.summary-value.price {
		color: var(--color-primary-400);
		font-weight: 700;
	}

	/* ── Form Elements ── */
	.form-section {
		display: flex;
		flex-direction: column;
		gap: 0.75rem;
	}

	.form-section-header {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		color: var(--color-primary-400);
	}

	.form-section-header h3 {
		font-size: 0.9375rem;
		font-weight: 600;
		color: white;
	}

	.form-hint {
		font-size: 0.75rem;
		color: color-mix(in oklab, white 50%, transparent);
		line-height: 1.4;
	}

	.form-divider {
		height: 1px;
		background: color-mix(in oklab, var(--color-surface-500) 15%, transparent);
	}

	.form-fields {
		display: flex;
		flex-direction: column;
		gap: 1rem;
	}

	.form-field {
		display: flex;
		flex-direction: column;
		gap: 0.375rem;
	}

	.form-field label {
		font-size: 0.6875rem;
		font-weight: 600;
		color: color-mix(in oklab, white 70%, transparent);
		text-transform: uppercase;
		letter-spacing: 0.05em;
	}

	.form-field input {
		width: 100%;
		padding: 0.75rem 1rem;
		background: var(--color-surface-950);
		border: 2px solid var(--color-surface-500);
		border-radius: 0;
		font-size: 0.9375rem;
		color: white;
		transition: border-color 160ms ease;
	}

	@media (pointer: coarse) {
		.form-field input {
			font-size: max(16px, 1rem);
		}
	}

	.form-field input:focus {
		outline: none;
		border-color: var(--color-primary-500);
	}

	.form-field input::placeholder {
		color: color-mix(in oklab, white 35%, transparent);
	}

	/* ── Custom Fields ── */
	.custom-fields {
		display: flex;
		flex-direction: column;
		gap: 1rem;
	}

	.custom-field {
		display: flex;
		flex-direction: column;
		gap: 0.375rem;
	}

	.custom-field .field-label {
		font-size: 0.8125rem;
		font-weight: 600;
		color: white;
		margin: 0;
	}

	.field-help {
		font-size: 0.75rem;
		color: color-mix(in oklab, white 50%, transparent);
		line-height: 1.4;
	}

	.checkbox-group {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
	}

	.checkbox-item {
		display: flex;
		align-items: center;
		gap: 0.625rem;
		cursor: pointer;
		padding: 0.5rem;
		border-radius: 0.5rem;
		transition: background 150ms ease;
	}

	.checkbox-item:hover {
		background: color-mix(in oklab, var(--color-surface-800) 50%, transparent);
	}

	.checkbox-item input {
		position: absolute;
		opacity: 0;
		width: 0;
		height: 0;
	}

	.checkbox-check {
		width: 1.125rem;
		height: 1.125rem;
		border-radius: 0.25rem;
		border: 2px solid color-mix(in oklab, var(--color-surface-500) 40%, transparent);
		background: color-mix(in oklab, var(--color-surface-950) 80%, transparent);
		display: flex;
		align-items: center;
		justify-content: center;
		transition: all 150ms ease;
		flex-shrink: 0;
	}

	.checkbox-check::after {
		content: '';
		width: 0.375rem;
		height: 0.625rem;
		border: solid white;
		border-width: 0 2px 2px 0;
		transform: rotate(45deg) translate(-1px, -1px);
		opacity: 0;
		transition: opacity 150ms ease;
	}

	.checkbox-item input:checked + .checkbox-check {
		background: var(--color-secondary-500);
		border-color: var(--color-secondary-500);
	}

	.checkbox-item input:checked + .checkbox-check::after {
		opacity: 1;
	}

	.checkbox-item span:last-child {
		font-size: 0.875rem;
		color: white;
	}

	/* ── Notices ── */
	.notice {
		display: flex;
		align-items: flex-start;
		gap: 0.875rem;
		padding: 1rem;
		background: var(--color-surface-950);
		border: 2px solid var(--color-success-500);
		border-radius: 0;
		color: var(--color-success-400);
	}

	.notice.warning {
		background: var(--color-surface-950);
		border-color: var(--color-warning-500);
		color: var(--color-warning-400);
	}

	.notice-title {
		font-weight: 700;
		color: white;
		margin-bottom: 0.25rem;
	}

	.notice-text {
		font-size: 0.8125rem;
		color: color-mix(in oklab, white 65%, transparent);
		line-height: 1.4;
	}

	.tier-card.locked-out,
	.billing-option:disabled {
		opacity: 0.45;
		cursor: not-allowed;
	}

	.custom-input:disabled {
		opacity: 0.7;
		cursor: not-allowed;
	}

	.pending-application-card {
		display: flex;
		flex-direction: column;
		gap: 0.875rem;
		padding: 1.125rem;
		background: var(--color-surface-950);
		border: 2px solid var(--color-warning-500);
	}

	.pending-application-header {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 0.5rem;
	}

	.pending-application-date {
		font-size: 0.75rem;
		font-weight: 600;
		color: color-mix(in oklab, white 60%, transparent);
	}

	.pending-application-copy {
		margin: 0;
		font-size: 0.875rem;
		line-height: 1.5;
		color: color-mix(in oklab, white 82%, transparent);
	}

	.pending-application-copy strong {
		color: white;
	}

	.pending-application-details {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
		padding-top: 0.75rem;
		border-top: 1px solid color-mix(in oklab, var(--color-surface-500) 20%, transparent);
	}

	/* ── Stripe Payment ── */
	.stripe-container {
		padding: 0.75rem;
		background: color-mix(in oklab, var(--color-surface-950) 90%, transparent);
		border: 1px solid color-mix(in oklab, var(--color-surface-500) 20%, transparent);
		border-radius: 0.75rem;
	}

	.stripe-element {
		min-height: 180px;
	}

	.stripe-loading {
		font-size: 0.75rem;
		color: color-mix(in oklab, white 50%, transparent);
		text-align: center;
		padding: 1rem;
	}

	/* ── Active Membership Card ── */
	.active-membership-card {
		padding: 1.5rem;
		display: flex;
		flex-direction: column;
		gap: 1.25rem;
	}

	.active-content {
		display: flex;
		align-items: center;
		gap: 1.25rem;
	}

	.active-icon-ring {
		width: 4rem;
		height: 4rem;
		border-radius: 1rem;
		background: linear-gradient(135deg, var(--color-success-500), var(--color-primary-500));
		display: flex;
		align-items: center;
		justify-content: center;
		flex-shrink: 0;
		box-shadow: 0 4px 16px -4px color-mix(in oklab, var(--color-success-500) 50%, transparent);
	}

	.active-details {
		display: flex;
		flex-direction: column;
		gap: 0.375rem;
		min-width: 0;
	}

	.active-title {
		font-size: 1.375rem;
		font-weight: 800;
		color: white;
		line-height: 1.2;
	}

	.active-tier-line {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		flex-wrap: wrap;
	}

	.active-tier-name {
		font-size: 0.9375rem;
		font-weight: 600;
		color: white;
	}

	.active-tier-price {
		font-size: 0.9375rem;
		color: var(--color-primary-400);
	}

	.active-meta {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.625rem;
		margin-top: 0.25rem;
	}

	.status-chip {
		font-size: 0.625rem;
		font-weight: 700;
		padding: 0.25rem 0.625rem;
		border-radius: 9999px;
		text-transform: uppercase;
		letter-spacing: 0.05em;
	}

	.status-chip.active {
		background: color-mix(in oklab, var(--color-success-500) 20%, transparent);
		color: var(--color-success-400);
	}

	.status-chip.pending {
		background: color-mix(in oklab, var(--color-warning-500) 20%, transparent);
		color: var(--color-warning-400);
	}

	.status-chip.approved {
		background: color-mix(in oklab, var(--color-success-500) 20%, transparent);
		color: var(--color-success-400);
	}

	.status-chip.payment_pending {
		background: color-mix(in oklab, var(--color-info-500) 20%, transparent);
		color: var(--color-info-400);
	}

	.status-chip.rejected,
	.status-chip.cancelled {
		background: color-mix(in oklab, var(--color-error-500) 20%, transparent);
		color: var(--color-error-400);
	}

	.renewal-info {
		display: inline-flex;
		align-items: center;
		gap: 0.375rem;
		font-size: 0.8125rem;
		color: color-mix(in oklab, white 55%, transparent);
	}

	.pending-change-notice {
		display: flex;
		align-items: center;
		gap: 0.625rem;
		padding: 0.75rem 1rem;
		border-radius: 0.75rem;
		background: color-mix(in oklab, var(--color-warning-500) 10%, var(--color-surface-950));
		border: 1px solid color-mix(in oklab, var(--color-warning-500) 25%, transparent);
		color: color-mix(in oklab, white 75%, transparent);
		font-size: 0.8125rem;
	}

	.pending-change-notice strong {
		font-weight: 700;
		color: var(--color-warning-300);
	}

	/* ── Change Tiers Section ── */
	.change-tiers-section {
		padding-top: 0.5rem;
		border-top: 1px solid color-mix(in oklab, var(--color-surface-500) 12%, transparent);
	}

	.change-tiers-title {
		font-size: 0.9375rem;
		font-weight: 700;
		color: white;
		margin-bottom: 0.25rem;
	}

	.change-tiers-subtitle {
		font-size: 0.75rem;
		color: color-mix(in oklab, white 50%, transparent);
		margin-bottom: 0.75rem;
	}

	.upgrade-checkout-section {
		display: flex;
		flex-direction: column;
		gap: 1.25rem;
		padding-top: 1rem;
		border-top: 1px solid color-mix(in oklab, var(--color-surface-500) 12%, transparent);
	}

	.stripe-retry {
		display: flex;
		justify-content: center;
		padding: 0.75rem;
	}

	.active-actions {
		display: flex;
		flex-wrap: wrap;
		justify-content: flex-end;
		gap: 0.75rem;
		padding-top: 0.75rem;
		border-top: 1px solid color-mix(in oklab, var(--color-surface-500) 12%, transparent);
	}

	/* ── Guest Magic-Link Form ── */
	.guest-magic-form {
		display: flex;
		flex-direction: column;
		gap: 1rem;
	}

	.honeypot-field {
		position: absolute;
		left: -10000px;
		width: 1px;
		height: 1px;
		opacity: 0;
		pointer-events: none;
	}

	/* ── History Section ── */
	.history-section {
		padding: 1rem 1.25rem 1.25rem;
	}

	.history-list {
		display: flex;
		flex-direction: column;
		gap: 0.625rem;
	}

	.history-item {
		display: flex;
		align-items: center;
		gap: 0.875rem;
		padding: 0.875rem 1rem;
		background: color-mix(in oklab, var(--color-surface-950) 60%, transparent);
		border: 1px solid color-mix(in oklab, var(--color-surface-500) 15%, transparent);
		border-radius: 0.75rem;
		transition: all 150ms ease;
	}

	.history-item:hover {
		border-color: color-mix(in oklab, var(--color-surface-500) 30%, transparent);
		background: color-mix(in oklab, var(--color-surface-950) 75%, transparent);
	}

	.history-icon {
		width: 2.25rem;
		height: 2.25rem;
		border-radius: 0.625rem;
		background: color-mix(in oklab, var(--color-primary-500) 12%, transparent);
		color: var(--color-primary-400);
		display: flex;
		align-items: center;
		justify-content: center;
		flex-shrink: 0;
	}

	.history-content {
		flex: 1;
		min-width: 0;
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
	}

	.history-title {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		flex-wrap: wrap;
	}

	.history-tier {
		font-size: 0.875rem;
		font-weight: 600;
		color: white;
	}

	.history-meta {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		flex-wrap: wrap;
		font-size: 0.75rem;
		color: color-mix(in oklab, white 50%, transparent);
	}

	/* ── Handoff Panel (Unclaimed / Tierless) ── */
	.membership-handoff-panel {
		width: 100%;
		border-radius: 0;
		background: var(--color-surface-900);
		border: 1px solid var(--color-surface-800);
		border-top: 4px solid var(--color-primary-500);
		animation: card-in 300ms ease both;
	}

	.handoff-main {
		padding: 1.5rem;
	}

	@media (min-width: 640px) {
		.handoff-main {
			padding: 2rem;
		}
	}

	.handoff-eyebrow {
		font-size: 0.75rem;
		font-weight: 800;
		letter-spacing: 0.18em;
		text-transform: uppercase;
		color: var(--color-primary-500);
		margin-bottom: 0.5rem;
	}

	.handoff-heading {
		font-size: clamp(1.5rem, 3vw, 1.875rem);
		font-weight: 900;
		font-style: italic;
		text-transform: uppercase;
		letter-spacing: 0.025em;
		line-height: 1.15;
		margin-bottom: 0.75rem;
	}

	:global(.handoff-instructions) {
		font-size: 0.9375rem;
		line-height: 1.65;
		color: var(--color-surface-100);
		max-width: 48rem;
		margin-bottom: 0.75rem;
		white-space: pre-line;
	}

	.handoff-copy {
		font-size: 0.9375rem;
		line-height: 1.65;
		color: var(--color-surface-200);
		max-width: 48rem;
		margin-bottom: 1.5rem;
	}

	:global(.handoff-inline-link) {
		color: var(--color-primary-500);
		text-decoration: underline;
		text-underline-offset: 3px;
		word-break: break-word;
	}

	:global(.handoff-inline-link:hover) {
		opacity: 0.85;
	}

	.handoff-actions {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.75rem;
	}

	.handoff-primary-cta,
	.handoff-secondary-cta,
	.handoff-claim-cta {
		border-radius: 0;
		font-size: 0.75rem;
		font-weight: 800;
		letter-spacing: 0.08em;
		text-transform: uppercase;
		display: inline-flex;
		align-items: center;
		gap: 0.5rem;
	}

	.handoff-primary-cta {
		padding: 0.75rem 1.25rem;
		color: var(--color-surface-950);
	}

	.handoff-secondary-cta {
		padding: 0.75rem 1.25rem;
	}

	.handoff-claim-bar {
		display: flex;
		flex-direction: column;
		gap: 1rem;
		padding: 1rem 1.5rem;
		border-top: 1px solid var(--color-surface-800);
		background: var(--color-surface-950);
	}

	@media (min-width: 640px) {
		.handoff-claim-bar {
			flex-direction: row;
			align-items: center;
			justify-content: space-between;
			padding: 1rem 2rem;
		}
	}

	.handoff-claim-info {
		display: flex;
		align-items: flex-start;
		gap: 0.75rem;
	}

	@media (min-width: 640px) {
		.handoff-claim-info {
			align-items: center;
		}
	}

	:global(.handoff-claim-icon) {
		color: var(--color-primary-500);
		margin-top: 0.125rem;
	}

	@media (min-width: 640px) {
		:global(.handoff-claim-icon) {
			margin-top: 0;
		}
	}

	.handoff-claim-title {
		font-size: 0.75rem;
		font-weight: 800;
		letter-spacing: 0.08em;
		text-transform: uppercase;
		color: var(--color-surface-50);
	}

	.handoff-claim-subtitle {
		font-size: 0.75rem;
		color: var(--color-surface-300);
		margin-top: 0.125rem;
	}

	.handoff-claim-cta {
		padding: 0.5rem 1rem;
		align-self: flex-start;
		flex-shrink: 0;
	}

	@media (min-width: 640px) {
		.handoff-claim-cta {
			align-self: center;
		}
	}

	.empty-mini {
		text-align: center;
		padding: 2rem;
		color: color-mix(in oklab, white 50%, transparent);
		font-size: 0.875rem;
		display: flex;
		flex-direction: column;
		align-items: center;
	}

	/* ── Animations ── */
	@keyframes card-in {
		from {
			opacity: 0;
			transform: translateY(16px);
		}
		to {
			opacity: 1;
			transform: translateY(0);
		}
	}

	:global(.animate-spin) {
		animation: spin 1s linear infinite;
	}

	@keyframes spin {
		from {
			transform: rotate(0deg);
		}
		to {
			transform: rotate(360deg);
		}
	}

	/* ── Reduced Motion ── */
	@media (prefers-reduced-motion: reduce) {
		.hero-section,
		.active-membership-card,
		.tier-selection-card,
		.policy-card,
		.join-card,
		.history-section,
		.membership-handoff-panel,
		.status-banner {
			animation: none;
			transform: none;
		}
	}
</style>
