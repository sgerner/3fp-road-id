<script>
	import IconHeart from '@lucide/svelte/icons/heart';
	import IconSparkles from '@lucide/svelte/icons/sparkles';
	import IconArrowRight from '@lucide/svelte/icons/arrow-right';
	import IconShield from '@lucide/svelte/icons/shield';
	import IconLock from '@lucide/svelte/icons/lock';
	import IconCheck from '@lucide/svelte/icons/check';
	import IconEyeOff from '@lucide/svelte/icons/eye-off';
	import IconPlus from '@lucide/svelte/icons/plus';
	import {
		DEFAULT_DONATION_AMOUNT,
		MAIN_ORG_TAX_NOTICE,
		isFlagshipGroupSlug,
		resolveDonationPrefillAmount
	} from '#lib/donations/constants';
	import {
		createElementsAmountSync,
		normalizeElementsAmountUpdateError
	} from '#lib/donations/elementsAmountSync';
	import {
		STRIPE_PAYMENT_APPEARANCE,
		buildPaymentSignature as computePaymentSignature,
		buildRecipientKey,
		createDonationIntentCoordinator,
		formatDonationAmount,
		hasCompleteTypedEmail as checkCompleteTypedEmail,
		hasValidDonorEmail as checkValidDonorEmail,
		toDonationAmountCents,
		validateDonationAmountOnly,
		validateDonationFormState
	} from '#lib/donations/paymentPreparation';
	import ConfirmDialog from '#lib/components/ui/ConfirmDialog.svelte';
	import { loadStripe } from '@stripe/stripe-js';
	import { onDestroy, onMount, tick, untrack } from 'svelte';
	import { slide } from 'svelte/transition';

	/** @type {Record<string, any>} */
	let { data } = $props();

	const prefill = $derived(data?.prefill ?? {});
	const initialPrefill = untrack(() => ({
		amount: resolveDonationPrefillAmount(data?.prefill?.amount ?? DEFAULT_DONATION_AMOUNT),
		donorName: data?.prefill?.donorName ?? '',
		donorEmail: data?.prefill?.donorEmail ?? ''
	}));
	let amount = $state(initialPrefill.amount);
	let donorName = $state(initialPrefill.donorName);
	let donorEmail = $state(initialPrefill.donorEmail);
	let donorMessage = $state('');
	let requestAnonymity = $state(false);
	let showOptionalDetails = $state(Boolean(initialPrefill.donorName));
	let submitting = $state(false);
	let confirmingPayment = $state(false);
	let redirecting = $state(false);
	let disconnecting = $state(false);
	let disconnectConfirmOpen = $state(false);
	/** @type {HTMLButtonElement | null} */
	let disconnectBtnEl = $state(null);
	let preparingPayment = $state(false);
	let error = $state('');
	/** @type {'amount' | 'email' | null} */
	let invalidField = $state(null);
	let success = $state('');
	let paymentFormReady = $state(false);
	/** @type {any} */
	let paymentElementHost = $state(null);
	let preparedRecipientKey = $state('');
	let paymentIntentId = $state('');
	let paymentIntentClientSecret = $state('');
	let paymentReturnUrl = $state('');
	let isMounted = $state(false);

	const presetAmounts = [10, 25, 50, 100, 250];
	const recipient = $derived(data?.recipient ?? null);
	const hasRecipientError = $derived(Boolean(data?.loadError) || !recipient);
	const isGroupLookupError = $derived(
		hasRecipientError && (Boolean(data?.groupSlug) || data?.requestedRecipientType === 'group')
	);
	const isFlagshipRecipient = $derived(
		!hasRecipientError &&
			((recipient?.type ?? 'main') !== 'group' ||
				isFlagshipGroupSlug(recipient?.group?.slug || data?.groupSlug))
	);
	const recipientLabel = $derived(
		isFlagshipRecipient ? '3 Feet Please' : (recipient?.label ?? '3 Feet Please')
	);
	const recipientType = $derived(
		hasRecipientError
			? (data?.requestedRecipientType ?? 'main')
			: isFlagshipRecipient
				? 'main'
				: (recipient?.type ?? 'main')
	);
	const isGroupRecipient = $derived(!hasRecipientError && recipientType === 'group');
	const groupSlug = $derived(isGroupRecipient ? (recipient?.group?.slug ?? '') : '');
	const canLinkToGroupProfile = $derived(
		isGroupRecipient && Boolean(groupSlug) && recipient?.group?.is_published !== false
	);
	const resolvedTaxNotice = $derived(
		isGroupRecipient ? data?.taxNotice || '' : MAIN_ORG_TAX_NOTICE
	);
	const donationEnabled = $derived(recipient?.donationEnabled === true);
	const publishableKey = $derived(String(data?.publishableKey || '').trim());
	const connectedAccountId = $derived(String(data?.connectedAccountId || '').trim());
	const accountConnected = $derived(recipient?.accountConnected === true);
	const accountReady = $derived(recipient?.accountReady === true);
	const pageTitle = $derived(
		isGroupRecipient ? `Donate to ${recipientLabel} • 3 Feet Please` : 'Donate • 3 Feet Please'
	);
	const pageDescription = $derived(
		hasRecipientError
			? isGroupLookupError
				? 'We could not find the community group linked in this URL. Donate to 3 Feet Please or browse active community groups.'
				: 'Unable to load the donation form right now.'
			: isGroupRecipient
				? `Support ${recipientLabel} directly. Donations on this page go to this group's connected Stripe account and may not be tax-deductible.`
				: 'Support 3 Feet Please and help build safer streets for cyclists everywhere. Every dollar makes a difference.'
	);

	/** @type {any} */
	let stripe = null;
	/** @type {any} */
	let elements = null;
	/** @type {any} */
	let paymentElement = null;
	/** @type {ReturnType<typeof createElementsAmountSync> | null} */
	let elementsAmountSync = null;
	let amountUpdateError = '';
	let prepareGeneration = 0;
	let checkoutGeneration = 0;
	let gateAwaitInFlight = false;
	let submitPointerDown = false;
	/** @type {Promise<boolean> | null} */
	let activePreparePromise = null;
	let mountedRecipientKey = '';
	let preparedMountKey = '';
	let preparedSignature = '';
	let lastPrefill = initialPrefill;
	/** @type {ReturnType<typeof setTimeout> | null} */
	let emailPrepareTimer = null;
	/** @type {ReturnType<typeof setTimeout> | null} */
	let submitPointerTimer = null;

	function clearEmailPrepareTimer() {
		if (emailPrepareTimer !== null) {
			clearTimeout(emailPrepareTimer);
			emailPrepareTimer = null;
		}
	}

	function clearSubmitPointerDown() {
		submitPointerDown = false;
		if (submitPointerTimer !== null) {
			clearTimeout(submitPointerTimer);
			submitPointerTimer = null;
		}
	}

	function hasValidDonorEmail(value = donorEmail) {
		return checkValidDonorEmail(value);
	}

	function hasCompleteTypedEmail(value = donorEmail) {
		return checkCompleteTypedEmail(value);
	}

	function formatAmount(value) {
		return formatDonationAmount(value);
	}

	function toAmountCents(value) {
		return toDonationAmountCents(value);
	}

	function validateAmountOnly() {
		return validateDonationAmountOnly(amount);
	}

	function validateDonationForm() {
		return validateDonationFormState({ amount, donorEmail });
	}

	function validateDonationFormWithField() {
		const amountError = validateAmountOnly();
		if (amountError) {
			return { field: /** @type {'amount'} */ ('amount'), message: amountError };
		}
		const validationError = validateDonationForm();
		if (validationError) {
			return { field: /** @type {'email'} */ ('email'), message: validationError };
		}
		return { field: null, message: '' };
	}

	/**
	 * @param {'amount' | 'email'} field
	 */
	function clearInvalidField(field) {
		if (invalidField === field) {
			invalidField = null;
		}
	}

	function readPaymentFormState(overrides = {}) {
		return {
			recipientType,
			groupSlug,
			amount,
			donorName,
			donorEmail,
			donorMessage,
			requestAnonymity,
			donationEnabled,
			...overrides
		};
	}

	function buildPaymentSignature(amountValue = amount) {
		return computePaymentSignature(readPaymentFormState({ amount: amountValue }));
	}

	function buildMountKey() {
		return donationEnabled && publishableKey && connectedAccountId
			? `${publishableKey}:${connectedAccountId}:${recipientType}:${groupSlug}`
			: '';
	}

	const currentRecipientKey = $derived(buildRecipientKey({ recipientType, groupSlug }));
	const currentPaymentSignature = $derived(
		computePaymentSignature({
			recipientType,
			groupSlug,
			amount,
			donorName,
			donorEmail,
			donorMessage,
			requestAnonymity
		})
	);

	const intentCoordinator = createDonationIntentCoordinator({
		getState: () => readPaymentFormState(),
		onStateChange: (next) => {
			paymentIntentId = next.paymentIntentId;
			paymentIntentClientSecret = next.paymentIntentClientSecret;
			paymentReturnUrl = next.paymentReturnUrl;
			preparedSignature = next.preparedSignature;
			preparedRecipientKey = next.preparedRecipientKey;
		},
		updateIntentUrl: '/api/donations/update-payment-intent'
	});

	function teardownPaymentElement() {
		checkoutGeneration += 1;
		submitting = false;
		confirmingPayment = false;
		redirecting = false;
		gateAwaitInFlight = false;
		clearEmailPrepareTimer();
		clearSubmitPointerDown();
		intentCoordinator.reset();
		if (elementsAmountSync) {
			elementsAmountSync.dispose();
			elementsAmountSync = null;
		}
		if (paymentElement) {
			paymentElement.destroy();
			paymentElement = null;
		}
		elements = null;
		stripe = null;
		amountUpdateError = '';
		preparedMountKey = '';
		paymentFormReady = false;
	}

	function canAutoPreparePayment() {
		return (
			isMounted &&
			Boolean(buildMountKey()) &&
			Boolean(paymentElementHost) &&
			!paymentFormReady &&
			!preparingPayment &&
			!submitting &&
			!redirecting &&
			!submitPointerDown &&
			!validateAmountOnly()
		);
	}

	$effect(() => {
		const nextAmount = resolveDonationPrefillAmount(prefill?.amount ?? DEFAULT_DONATION_AMOUNT);
		const nextDonorName = prefill?.donorName ?? '';
		const nextDonorEmail = prefill?.donorEmail ?? '';

		if (nextAmount !== lastPrefill.amount) {
			amount = nextAmount;
		}
		if (nextDonorName !== lastPrefill.donorName) {
			donorName = nextDonorName;
			if (nextDonorName) {
				showOptionalDetails = true;
			}
		}
		if (nextDonorEmail !== lastPrefill.donorEmail) {
			donorEmail = nextDonorEmail;
		}

		lastPrefill = {
			amount: nextAmount,
			donorName: nextDonorName,
			donorEmail: nextDonorEmail
		};
	});

	$effect(() => {
		const recipientKey = currentRecipientKey;
		const signature = currentPaymentSignature;
		const enabled = donationEnabled;
		void recipientKey;
		void signature;
		untrack(() => {
			intentCoordinator.handleStateChange(readPaymentFormState({ donationEnabled: enabled }));
		});
	});

	function handleDonorEmailInput(event) {
		clearInvalidField('email');
		clearEmailPrepareTimer();
		const currentEmail = event?.currentTarget?.value ?? donorEmail;
		intentCoordinator.handleStateChange(readPaymentFormState({ donorEmail: currentEmail }));
		if (!canAutoPreparePayment() || !hasCompleteTypedEmail(currentEmail)) {
			return;
		}
		emailPrepareTimer = setTimeout(() => {
			emailPrepareTimer = null;
			if (canAutoPreparePayment() && hasCompleteTypedEmail(donorEmail)) {
				void preparePaymentElement({ quiet: true });
			}
		}, 450);
	}

	function markSubmitPointerDown() {
		clearEmailPrepareTimer();
		if (submitPointerTimer !== null) {
			clearTimeout(submitPointerTimer);
		}
		submitPointerDown = true;
		submitPointerTimer = setTimeout(() => {
			submitPointerTimer = null;
			submitPointerDown = false;
		}, 1000);
	}

	function handleDonorEmailCommit(event) {
		clearEmailPrepareTimer();
		const currentEmail = event?.currentTarget?.value ?? donorEmail;
		if (currentEmail !== donorEmail) {
			donorEmail = currentEmail;
		}
		intentCoordinator.handleStateChange(readPaymentFormState({ donorEmail: currentEmail }));
		const relatedTarget = event?.relatedTarget;
		const movingFocusToSubmit =
			submitPointerDown ||
			(event?.type === 'blur' &&
				typeof Element !== 'undefined' &&
				relatedTarget instanceof Element &&
				Boolean(relatedTarget.closest('button[type="submit"], input[type="submit"]')));
		if (movingFocusToSubmit) {
			return;
		}
		if (canAutoPreparePayment() && hasValidDonorEmail(currentEmail)) {
			void preparePaymentElement({ quiet: true });
		}
	}

	async function preparePaymentElement(options = {}) {
		const { quiet = false } = options;
		const generation = ++prepareGeneration;
		const expectedMountKey = buildMountKey();
		error = '';
		invalidField = null;
		if (!quiet) success = '';

		preparingPayment = true;
		const runPromise = (async () => {
			try {
				teardownPaymentElement();
				if (!publishableKey || !connectedAccountId || !expectedMountKey) {
					throw new Error('Stripe payment form could not be initialized.');
				}

				const loadedStripe = await loadStripe(publishableKey, {
					stripeAccount: connectedAccountId
				});
				if (
					generation !== prepareGeneration ||
					!isMounted ||
					buildMountKey() !== expectedMountKey
				) {
					return false;
				}
				if (!loadedStripe) {
					throw new Error('Stripe.js failed to load.');
				}

				await tick();
				if (
					generation !== prepareGeneration ||
					!isMounted ||
					buildMountKey() !== expectedMountKey
				) {
					return false;
				}
				if (!paymentElementHost) {
					throw new Error('Stripe payment form could not be initialized.');
				}

				const initialAmountCents = toAmountCents(amount) ?? DEFAULT_DONATION_AMOUNT * 100;
				stripe = loadedStripe;
				elements = stripe.elements({
					mode: 'payment',
					amount: initialAmountCents,
					currency: 'usd',
					appearance: STRIPE_PAYMENT_APPEARANCE
				});
				paymentElement = elements.create('payment', {
					layout: {
						type: 'tabs',
						defaultCollapsed: false
					}
				});
				paymentElement.mount(paymentElementHost);
				elementsAmountSync = createElementsAmountSync({
					initialAmountCents,
					updateAmount: (nextAmountCents) => elements.update({ amount: nextAmountCents }),
					onBackgroundError: (updateErr) => {
						amountUpdateError = updateErr.message;
						if (!submitting && !redirecting) {
							error = updateErr.message;
						}
					},
					onBackgroundSuccess: () => {
						if (amountUpdateError && error === amountUpdateError) {
							error = '';
						}
						amountUpdateError = '';
					}
				});
				preparedMountKey = expectedMountKey;
				paymentFormReady = true;
				const latestAmountCents = toAmountCents(amount);
				if (latestAmountCents !== null && latestAmountCents !== initialAmountCents) {
					elementsAmountSync.updateInBackground(latestAmountCents);
				}
				if (!quiet) {
					success = 'Secure payment form loaded below.';
				}
				return true;
			} catch (err) {
				if (generation !== prepareGeneration) {
					return false;
				}
				teardownPaymentElement();
				error = err?.message || 'Unable to prepare payment form.';
				return false;
			} finally {
				if (generation === prepareGeneration) {
					preparingPayment = false;
					activePreparePromise = null;
				}
			}
		})();
		activePreparePromise = runPromise;
		return runPromise;
	}

	$effect(() => {
		const nextAmountCents = toAmountCents(amount);
		if (!paymentFormReady || !elements || !elementsAmountSync || nextAmountCents === null) {
			return;
		}
		elementsAmountSync.updateInBackground(nextAmountCents);
	});

	$effect(() => {
		const nextRecipientKey =
			isMounted && donationEnabled && publishableKey && connectedAccountId
				? `${publishableKey}:${connectedAccountId}:${recipientType}:${groupSlug}`
				: '';
		if (nextRecipientKey === mountedRecipientKey) {
			return;
		}
		mountedRecipientKey = nextRecipientKey;
		if (!nextRecipientKey) {
			prepareGeneration += 1;
			preparingPayment = false;
			teardownPaymentElement();
			return;
		}
		void untrack(() => preparePaymentElement({ quiet: true }));
	});

	async function createPaymentIntentForSubmission(checkoutAmount = Number(amount)) {
		await intentCoordinator.createForSubmission(checkoutAmount);
	}

	async function syncPaymentIntentDetails(checkoutAmount = Number(amount)) {
		await intentCoordinator.syncForSubmission(checkoutAmount);
	}

	async function startCheckout(event) {
		event?.preventDefault?.();
		intentCoordinator.handleStateChange(readPaymentFormState());
		if (submitting || redirecting || gateAwaitInFlight) return;
		clearEmailPrepareTimer();
		clearSubmitPointerDown();
		error = '';
		invalidField = null;
		success = '';

		const validation = validateDonationFormWithField();
		if (validation.message) {
			error = validation.message;
			invalidField = validation.field;
			return;
		}

		const expectedMountKey = buildMountKey();
		if (paymentFormReady && (!expectedMountKey || preparedMountKey !== expectedMountKey)) {
			teardownPaymentElement();
		}

		if (!paymentFormReady) {
			const requestMountKey = expectedMountKey;
			gateAwaitInFlight = true;
			let prepared = false;
			try {
				prepared =
					preparingPayment && activePreparePromise
						? await activePreparePromise
						: await preparePaymentElement({ quiet: true });
			} finally {
				gateAwaitInFlight = false;
			}
			if (!isMounted || buildMountKey() !== requestMountKey) {
				return;
			}
			if (!prepared || !paymentFormReady) {
				if (!error) {
					error = 'Stripe payment form is not ready yet.';
				}
				return;
			}
			const postLoadValidation = validateDonationFormWithField();
			if (postLoadValidation.message) {
				error = postLoadValidation.message;
				invalidField = postLoadValidation.field;
				return;
			}
			success =
				'Secure payment form loaded below. Enter your payment details and submit again to complete your donation.';
			paymentElement?.focus?.();
			return;
		}

		if (preparingPayment) return;

		if (!stripe || !elements || !elementsAmountSync) {
			if (!error) {
				error = 'Stripe payment form is not ready yet.';
			}
			return;
		}

		const amountCents = toAmountCents(amount);
		if (amountCents === null) {
			error = 'Donation amount must be between $1 and $25,000.';
			invalidField = 'amount';
			return;
		}
		const checkoutAmount = amountCents / 100;
		const activeStripe = stripe;
		const activeElements = elements;
		const activeAmountSync = elementsAmountSync;
		const checkoutMountKey = expectedMountKey;
		const checkoutRecipientKey = currentRecipientKey;
		const checkoutSignature = buildPaymentSignature(checkoutAmount);
		const currentCheckoutGeneration = ++checkoutGeneration;

		const isActiveCheckoutContext = () =>
			isMounted &&
			currentCheckoutGeneration === checkoutGeneration &&
			paymentFormReady &&
			stripe === activeStripe &&
			elements === activeElements &&
			elementsAmountSync === activeAmountSync &&
			preparedMountKey === checkoutMountKey &&
			buildMountKey() === checkoutMountKey &&
			currentRecipientKey === checkoutRecipientKey;

		const assertCheckoutSnapshotMatches = () => {
			if (!isActiveCheckoutContext() || buildPaymentSignature() !== checkoutSignature) {
				throw new Error(
					'Donation details changed while preparing payment. Please review and submit again.'
				);
			}
		};

		submitting = true;
		try {
			try {
				await elementsAmountSync.ensureSynced(amountCents);
				amountUpdateError = '';
			} catch (err) {
				const updateErr = normalizeElementsAmountUpdateError(err);
				amountUpdateError = updateErr.message;
				throw updateErr;
			}

			assertCheckoutSnapshotMatches();

			const { error: submitError } = await elements.submit();
			assertCheckoutSnapshotMatches();
			if (submitError) {
				throw new Error(submitError.message || 'Please check your payment details and try again.');
			}

			if (
				paymentIntentId &&
				paymentIntentClientSecret &&
				preparedRecipientKey === checkoutRecipientKey
			) {
				if (preparedSignature !== checkoutSignature) {
					await syncPaymentIntentDetails(checkoutAmount);
				}
			} else {
				await createPaymentIntentForSubmission(checkoutAmount);
			}

			assertCheckoutSnapshotMatches();

			if (
				!paymentIntentClientSecret ||
				!paymentReturnUrl ||
				preparedRecipientKey !== checkoutRecipientKey ||
				preparedSignature !== checkoutSignature
			) {
				throw new Error('Stripe payment is not ready yet.');
			}

			confirmingPayment = true;
			paymentElement?.update?.({ readOnly: true });
			const { error: stripeError } = await stripe.confirmPayment({
				elements,
				clientSecret: paymentIntentClientSecret,
				confirmParams: {
					return_url: paymentReturnUrl
				}
			});

			if (!isActiveCheckoutContext()) {
				return;
			}

			if (stripeError) {
				confirmingPayment = false;
				paymentElement?.update?.({ readOnly: false });
				throw new Error(stripeError.message || 'Unable to confirm payment.');
			}

			redirecting = true;
			intentCoordinator.reset();
		} catch (err) {
			if (currentCheckoutGeneration === checkoutGeneration && isMounted) {
				confirmingPayment = false;
				paymentElement?.update?.({ readOnly: false });
				error = err?.message || 'Unable to confirm payment.';
			}
		} finally {
			if (currentCheckoutGeneration === checkoutGeneration && !redirecting) {
				confirmingPayment = false;
				submitting = false;
			}
		}
	}

	function requestDisconnectMainStripe() {
		if (disconnecting) return;
		disconnectConfirmOpen = true;
	}

	async function disconnectMainStripe() {
		if (disconnecting) return;
		error = '';
		invalidField = null;
		success = '';
		disconnecting = true;
		try {
			const response = await fetch('/api/donations/connect/disconnect', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ recipient: 'main' })
			});
			const payload = await response.json().catch(() => ({}));
			if (!response.ok) {
				throw new Error(payload?.error || 'Failed to disconnect Stripe.');
			}
			success = 'Main organization Stripe account disconnected.';
			window.location.reload();
		} catch (err) {
			error = err?.message || 'Failed to disconnect Stripe.';
		} finally {
			disconnecting = false;
			disconnectConfirmOpen = false;
		}
	}

	onDestroy(() => {
		isMounted = false;
		mountedRecipientKey = '';
		prepareGeneration += 1;
		clearEmailPrepareTimer();
		clearSubmitPointerDown();
		teardownPaymentElement();
	});

	onMount(() => {
		isMounted = true;
	});
</script>

<svelte:head>
	<title>{pageTitle}</title>
	<meta name="description" content={pageDescription} />
</svelte:head>

<div class="text-surface-50 -m-4 flex flex-col overflow-hidden">
	<!-- HERO -->
	<section
		class="bg-surface-950 text-surface-50 border-surface-800 grid border-b-2"
		aria-labelledby="donate-heading"
	>
		<div
			class="border-primary-500 flex flex-col justify-between gap-3 border-l-4 px-4 py-3.5 sm:px-6 lg:gap-6 lg:px-12 lg:py-10"
		>
			<div class="flex flex-col gap-1.5 lg:gap-3">
				<div
					class="{hasRecipientError
						? 'flex'
						: 'hidden lg:flex'} flex-wrap items-center gap-2 text-xs font-bold tracking-[0.22em] uppercase"
				>
					<span
						class="bg-primary-500 text-surface-950 inline-flex items-center gap-1.5 px-2.5 py-1"
					>
						<IconHeart class="h-3.5 w-3.5" />
						Donate
					</span>
					{#if !hasRecipientError}
						{#if isGroupRecipient}
							<span class="bg-secondary-500 text-surface-50 px-2.5 py-1">Community Group</span>
							<span class="bg-tertiary-500 text-surface-950 px-2.5 py-1">Tax Status Varies</span>
						{:else}
							<span class="bg-secondary-500 text-surface-50 px-2.5 py-1">501(c)(3) Nonprofit</span>
							<span class="bg-tertiary-500 text-surface-950 px-2.5 py-1">Tax-Deductible</span>
						{/if}
					{/if}
				</div>

				<h1
					id="donate-heading"
					class="text-surface-50! m-0 text-2xl leading-none font-black tracking-[-0.03em] text-balance uppercase italic lg:text-5xl lg:leading-[0.94]"
				>
					{#if hasRecipientError}
						Donation recipient unavailable
					{:else}
						<span class="lg:hidden">Support {recipientLabel}</span>
						<span class="hidden lg:inline">
							{#if isGroupRecipient}
								Support {recipientLabel}.
								<span class="text-primary-500">Fund local impact.</span>
							{:else}
								Every ride counts. <span class="text-primary-500">Fund safer streets.</span>
							{/if}
						</span>
					{/if}
				</h1>
				{#if hasRecipientError}
					<p class="text-surface-300 m-0 max-w-xl text-sm leading-snug font-medium lg:text-base">
						{#if isGroupLookupError}
							We could not find the community group linked in this URL.
						{:else}
							We could not load this donation page right now.
						{/if}
					</p>
				{:else}
					<p class="text-surface-300 m-0 text-xs leading-snug tracking-wide lg:hidden">
						{#if isGroupRecipient}
							Tax status varies · Secure via Stripe
						{:else}
							501(c)(3) tax-deductible · Secure via Stripe
						{/if}
					</p>
					<p
						class="text-surface-300 m-0 hidden max-w-xl text-base leading-snug font-medium text-balance lg:block"
					>
						{#if isGroupRecipient}
							This page sends donations directly to <strong class="text-surface-50"
								>{recipientLabel}</strong
							> through their connected Stripe account. Tax deductibility depends on that group's legal
							status and may not apply.
						{:else}
							3 Feet Please is a 501(c)(3) nonprofit fighting for cyclist safety and stronger
							cycling culture. Your tax-deductible gift powers advocacy, education, and community
							programs that protect riders everywhere.
						{/if}
					</p>
				{/if}
			</div>

			{#if !hasRecipientError || data.canceled || data.stripeStatus === 'connected' || data.stripeStatus === 'error'}
				<div
					class="{data.canceled ||
					data.stripeStatus === 'connected' ||
					data.stripeStatus === 'error'
						? 'flex'
						: 'hidden lg:flex'} flex-col gap-3 lg:gap-4"
				>
					{#if !hasRecipientError}
						<div
							class="border-surface-800 text-surface-300 hidden flex-wrap items-center gap-x-6 gap-y-2 border-t pt-4 text-xs font-bold tracking-[0.14em] uppercase lg:flex"
						>
							<span class="flex items-center gap-2">
								<IconLock class="text-primary-500 h-4 w-4 shrink-0" />
								Secure via Stripe
							</span>
							<span class="flex items-center gap-2">
								<IconShield class="text-secondary-400 h-4 w-4 shrink-0" />
								{#if isGroupRecipient}
									Tax status depends on the group
								{:else}
									Tax-deductible (EIN 99-3658890)
								{/if}
							</span>
							<span class="flex items-center gap-2">
								<IconEyeOff class="text-tertiary-500 h-4 w-4 shrink-0" />
								Anonymity available
							</span>
						</div>
					{/if}

					{#if data.canceled}
						<div
							role="status"
							class="bg-surface-900 text-primary-500 border-surface-700 border px-4 py-3 text-sm font-bold"
						>
							Checkout was canceled. No donation was charged.
						</div>
					{/if}
					{#if data.stripeStatus === 'connected'}
						<div
							role="status"
							class="bg-surface-900 text-primary-500 border-surface-700 flex items-center gap-2 border px-4 py-3 text-sm font-bold"
						>
							<IconCheck class="h-4 w-4 shrink-0" />
							Stripe account connected successfully.
						</div>
					{:else if data.stripeStatus === 'error'}
						<div role="alert" class="bg-tertiary-500 text-surface-950 px-4 py-3 text-sm font-bold">
							Stripe connection failed. {data.stripeReason ? `Reason: ${data.stripeReason}` : ''}
						</div>
					{/if}
				</div>
			{/if}
		</div>
	</section>

	<!-- ADMIN: MANAGE MAIN STRIPE -->
	{#if data.showManageMain}
		<section
			class="bg-secondary-500 text-surface-50 border-surface-950 border-b-[3px] px-6 py-10 sm:px-10 lg:px-14"
			aria-labelledby="admin-stripe-heading"
		>
			<div class="flex flex-wrap items-start justify-between gap-6">
				<div class="flex items-start gap-4">
					<span
						class="bg-primary-500 text-surface-950 flex h-12 w-12 shrink-0 items-center justify-center"
					>
						<IconSparkles class="h-6 w-6" />
					</span>
					<div class="flex flex-col gap-1">
						<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">Admin</p>
						<h2
							id="admin-stripe-heading"
							class="text-surface-50! m-0 text-2xl font-black uppercase italic sm:text-3xl"
						>
							Main Organization Stripe
						</h2>
						<p class="m-0 max-w-2xl text-sm opacity-90">
							Connect or replace the main 3 Feet Please Stripe account used by the global Donate
							button.
						</p>
						{#if accountConnected}
							<p class="text-primary-500 m-0 pt-1 text-sm font-bold">
								{#if accountReady}
									Account connected and ready to accept charges.
								{:else}
									Account connected, but Stripe has not enabled charges yet.
								{/if}
							</p>
						{/if}
					</div>
				</div>
				<div class="flex flex-wrap items-center gap-3">
					<a
						href="/api/donations/connect/start?recipient=main"
						class="bg-primary-500 text-surface-950 hover:bg-surface-50 inline-flex items-center gap-2 px-6 py-3 text-sm font-black tracking-wide uppercase transition hover:no-underline"
					>
						<IconSparkles class="h-4 w-4" />
						Connect / Reconnect Stripe
					</a>
					{#if recipient?.accountConnected}
						<button
							bind:this={disconnectBtnEl}
							type="button"
							class="border-surface-50 text-surface-50 hover:bg-surface-50 hover:text-surface-950 border-[3px] px-6 py-2.5 text-sm font-black tracking-wide uppercase transition pointer-coarse:min-h-11"
							disabled={disconnecting}
							onclick={requestDisconnectMainStripe}
						>
							{disconnecting ? 'Disconnecting…' : 'Disconnect'}
						</button>
					{/if}
				</div>
			</div>
		</section>

		<ConfirmDialog
			open={disconnectConfirmOpen}
			title="Disconnect main Stripe account?"
			description="Disconnect the main 3 Feet Please Stripe account? Public donations on the Donate page will be disabled immediately until another Stripe account is connected."
			details={connectedAccountId ? [{ label: 'Stripe account', value: connectedAccountId }] : []}
			warning="You can reconnect a Stripe account later from Main Organization Stripe."
			confirmLabel="Disconnect Stripe"
			busyLabel="Disconnecting…"
			cancelLabel="Cancel"
			tone="danger"
			busy={disconnecting}
			returnFocusEl={disconnectBtnEl}
			onCancel={() => {
				disconnectConfirmOpen = false;
			}}
			onConfirm={disconnectMainStripe}
		/>
	{/if}

	<!-- DONATION FORM / STATUS -->
	<section
		class="bg-surface-950 text-surface-50 px-4 py-4 sm:px-6 sm:py-5 lg:px-14 lg:py-20"
		aria-labelledby="donation-form-heading"
	>
		{#if data.loadError}
			<div class="border-tertiary-500 flex max-w-2xl flex-col gap-3 border-l-4 pl-6">
				<p class="text-tertiary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">Error</p>
				<h2
					id="donation-form-heading"
					class="text-surface-50! m-0 text-3xl font-black uppercase italic sm:text-5xl"
				>
					Unable to load donation form
				</h2>
				<p class="text-surface-300 m-0 text-base leading-relaxed sm:text-lg">
					{#if isGroupLookupError}
						{data.loadError} The group link may be outdated or unpublished, but you can still support
						3 Feet Please directly or browse active community groups.
					{:else}
						{data.loadError}
					{/if}
				</p>
				<div class="mt-3 flex flex-wrap items-center gap-3">
					{#if isGroupLookupError}
						<a
							href="/donate"
							class="bg-primary-500 text-surface-950 hover:bg-surface-50 inline-flex min-h-11 items-center justify-center px-6 py-3 text-sm font-black tracking-wide uppercase transition hover:no-underline"
						>
							Donate to 3 Feet Please
						</a>
						<a
							href="/groups"
							class="border-surface-50 text-surface-50 hover:bg-surface-50 hover:text-surface-950 inline-flex min-h-11 items-center justify-center border-2 px-6 py-3 text-sm font-black tracking-wide uppercase transition hover:no-underline"
						>
							Browse Groups
						</a>
					{:else}
						<a
							href="/donate"
							class="bg-primary-500 text-surface-950 hover:bg-surface-50 inline-flex min-h-11 items-center justify-center px-6 py-3 text-sm font-black tracking-wide uppercase transition hover:no-underline"
						>
							Try Again
						</a>
						<a
							href="/"
							class="border-surface-50 text-surface-50 hover:bg-surface-50 hover:text-surface-950 inline-flex min-h-11 items-center justify-center border-2 px-6 py-3 text-sm font-black tracking-wide uppercase transition hover:no-underline"
						>
							Return Home
						</a>
					{/if}
				</div>
			</div>
		{:else if !recipient}
			<div class="border-tertiary-500 flex max-w-2xl flex-col gap-3 border-l-4 pl-6">
				<p class="text-tertiary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">Error</p>
				<h2
					id="donation-form-heading"
					class="text-surface-50! m-0 text-3xl font-black uppercase italic sm:text-5xl"
				>
					Recipient unavailable
				</h2>
				<p class="text-surface-300 m-0 text-base leading-relaxed sm:text-lg">
					{#if isGroupLookupError}
						Donation recipient could not be loaded. The group link may be outdated or unpublished,
						but you can still support 3 Feet Please directly or browse active community groups.
					{:else}
						Donation recipient could not be loaded.
					{/if}
				</p>
				<div class="mt-3 flex flex-wrap items-center gap-3">
					{#if isGroupLookupError}
						<a
							href="/donate"
							class="bg-primary-500 text-surface-950 hover:bg-surface-50 inline-flex min-h-11 items-center justify-center px-6 py-3 text-sm font-black tracking-wide uppercase transition hover:no-underline"
						>
							Donate to 3 Feet Please
						</a>
						<a
							href="/groups"
							class="border-surface-50 text-surface-50 hover:bg-surface-50 hover:text-surface-950 inline-flex min-h-11 items-center justify-center border-2 px-6 py-3 text-sm font-black tracking-wide uppercase transition hover:no-underline"
						>
							Browse Groups
						</a>
					{:else}
						<a
							href="/donate"
							class="bg-primary-500 text-surface-950 hover:bg-surface-50 inline-flex min-h-11 items-center justify-center px-6 py-3 text-sm font-black tracking-wide uppercase transition hover:no-underline"
						>
							Try Again
						</a>
						<a
							href="/"
							class="border-surface-50 text-surface-50 hover:bg-surface-50 hover:text-surface-950 inline-flex min-h-11 items-center justify-center border-2 px-6 py-3 text-sm font-black tracking-wide uppercase transition hover:no-underline"
						>
							Return Home
						</a>
					{/if}
				</div>
			</div>
		{:else if isGroupRecipient && !recipient?.claimed}
			<div class="border-primary-500 flex flex-col gap-3 border-l-4 pl-6">
				<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
					Group Status
				</p>
				<h2
					id="donation-form-heading"
					class="text-surface-50! m-0 text-3xl font-black uppercase italic sm:text-5xl"
				>
					Donations not enabled yet
				</h2>
				<p class="text-surface-300 m-0 text-lg">
					This group has not been claimed yet, so donations are not enabled.
				</p>
				{#if canLinkToGroupProfile}
					<a
						href={`/groups/${encodeURIComponent(groupSlug)}`}
						class="text-primary-500 inline-flex min-h-6 items-center self-start py-1 text-sm font-black uppercase underline pointer-coarse:min-h-11 pointer-coarse:min-w-11"
					>
						Back to {recipientLabel}
					</a>
				{/if}
			</div>
		{:else if !donationEnabled}
			<div class="border-surface-50 flex flex-col gap-6 border-t-2 pt-10">
				<span
					class="bg-primary-500 text-surface-950 flex h-14 w-14 items-center justify-center"
					aria-hidden="true"
				>
					<IconHeart class="h-7 w-7" />
				</span>
				<div class="flex flex-col gap-3">
					<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
						Status update
					</p>
					<h2
						id="donation-form-heading"
						class="text-surface-50! m-0 text-4xl leading-[0.92] font-black tracking-[-0.03em] uppercase italic sm:text-6xl"
					>
						Donations coming soon
					</h2>
					<p class="text-surface-300 m-0 max-w-xl text-lg leading-relaxed">
						{#if accountConnected}
							Stripe is connected, but this account is not yet ready to accept charges.
						{:else if isGroupRecipient}
							This group hasn't connected Stripe donations yet.
						{:else}
							The main organization hasn't connected Stripe donations yet.
						{/if}
					</p>
					{#if canLinkToGroupProfile}
						<a
							href={`/groups/${encodeURIComponent(groupSlug)}`}
							class="text-primary-500 inline-flex min-h-6 items-center self-start py-1 text-sm font-black uppercase underline pointer-coarse:min-h-11 pointer-coarse:min-w-11"
						>
							Back to {recipientLabel}
						</a>
					{:else if !isGroupRecipient}
						<a
							href="/"
							class="text-primary-500 inline-flex min-h-6 items-center self-start py-1 text-sm font-black uppercase underline pointer-coarse:min-h-11 pointer-coarse:min-w-11"
						>
							Back to {recipientLabel}
						</a>
					{/if}
				</div>
			</div>
		{:else}
			<div class="grid gap-12 lg:grid-cols-[minmax(0,0.85fr)_minmax(0,1.15fr)] lg:gap-16">
				<!-- Left column: Form header & context (visually desktop only; heading stays in mobile accessibility tree) -->
				<div class="contents flex-col justify-between gap-10 lg:flex">
					<div class="contents flex-col gap-5 lg:flex">
						<p
							class="text-primary-500 m-0 hidden items-center gap-2 text-xs font-bold tracking-[0.22em] uppercase lg:flex"
						>
							<IconSparkles class="h-4 w-4" />
							Secure Donation
						</p>
						<h2
							id="donation-form-heading"
							class="text-surface-50! sr-only m-0 text-4xl leading-[0.92] font-black tracking-[-0.03em] text-balance uppercase italic sm:text-6xl lg:not-sr-only"
						>
							<span class="lg:hidden">Donation form</span>
							<span class="hidden lg:inline">Support {recipientLabel}</span>
						</h2>
						<p class="text-surface-300 m-0 hidden max-w-md text-lg leading-snug lg:block">
							{#if isGroupRecipient}
								Choose an amount and complete your gift directly to this group with Stripe.
							{:else}
								Choose an amount and complete your gift directly on this page with Stripe.
							{/if}
						</p>

						<!-- lane divider -->
						<div
							class="my-2 hidden h-1.5 bg-[repeating-linear-gradient(90deg,var(--color-primary-500)_0_56px,transparent_56px_96px)] lg:block"
							aria-hidden="true"
						></div>
					</div>

					<p
						class="border-surface-800 text-surface-300 m-0 hidden border-t pt-5 text-xs leading-relaxed lg:block"
					>
						{resolvedTaxNotice}
					</p>
				</div>

				<!-- Right column: Interactive form -->
				<form
					class="border-surface-800 flex flex-col gap-5 lg:gap-8 lg:border-l lg:pl-14"
					onsubmit={startCheckout}
				>
					<!-- Amount selector -->
					<div class="flex flex-col gap-3 lg:gap-4">
						<label
							class="text-primary-500 text-xs font-bold tracking-[0.22em] uppercase"
							for="donation_amount"
						>
							01 / Choose your amount (USD)
						</label>
						<div class="grid grid-cols-3 gap-2 sm:grid-cols-5">
							{#each presetAmounts as preset (preset)}
								<button
									type="button"
									aria-pressed={Number(amount) === preset}
									disabled={submitting || redirecting}
									class="min-h-11 border-[3px] px-3 py-2.5 text-base font-black tracking-wide uppercase tabular-nums transition disabled:opacity-50 lg:px-4 lg:py-3 lg:text-lg {Number(
										amount
									) === preset
										? 'border-primary-500 bg-primary-500 text-surface-950'
										: 'border-surface-50 text-surface-50 hover:bg-surface-50 hover:text-surface-950'}"
									onclick={() => {
										amount = preset;
										clearInvalidField('amount');
									}}
								>
									${preset}
								</button>
							{/each}
						</div>
						<div class="relative w-full lg:max-w-xs">
							<span
								aria-hidden="true"
								class="text-primary-500 pointer-events-none absolute top-1/2 left-4 -translate-y-1/2 text-xl font-black"
							>
								$
							</span>
							<input
								id="donation_amount"
								type="number"
								class="border-surface-50 bg-surface-950 text-surface-50 focus:border-primary-500 focus-visible:outline-primary-500 min-h-11 w-full border-[3px] py-2.5 pr-4 pl-9 text-lg font-black tabular-nums focus-visible:outline-2 focus-visible:outline-offset-2 disabled:opacity-50 lg:py-3 lg:text-xl"
								min="1"
								max="25000"
								step="0.01"
								disabled={submitting || redirecting}
								bind:value={amount}
								oninput={() => clearInvalidField('amount')}
								aria-invalid={invalidField === 'amount' ? 'true' : undefined}
								aria-describedby={error && invalidField === 'amount'
									? 'donation-form-error'
									: undefined}
								required
							/>
						</div>
					</div>

					<!-- Donor info -->
					<div class="border-surface-800 flex flex-col gap-3.5 border-t pt-4 lg:gap-5 lg:pt-6">
						<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
							02 / Donor details
						</p>
						<div class="grid grid-cols-1 gap-3.5 lg:grid-cols-2 lg:gap-x-4 lg:gap-y-5">
							<div class="flex flex-col gap-1.5 lg:order-2">
								<label
									class="text-surface-50 text-xs font-bold tracking-[0.16em] uppercase"
									for="donor_email"
								>
									Email <span class="text-surface-300 normal-case">(for receipt)</span>
									<span class="text-primary-500 lg:hidden" aria-hidden="true">*</span>
								</label>
								<input
									id="donor_email"
									class="border-surface-500 bg-surface-950 text-surface-50 focus:border-primary-500 focus-visible:outline-primary-500 min-h-11 w-full border-2 px-4 py-2.5 text-base focus-visible:outline-2 focus-visible:outline-offset-2 disabled:opacity-50 lg:py-3"
									type="email"
									autocomplete="email"
									maxlength="160"
									placeholder="you@example.com"
									disabled={confirmingPayment || redirecting}
									bind:value={donorEmail}
									oninput={handleDonorEmailInput}
									onchange={handleDonorEmailCommit}
									onblur={handleDonorEmailCommit}
									aria-invalid={invalidField === 'email' ? 'true' : undefined}
									aria-describedby={error && invalidField === 'email'
										? 'donation-form-error'
										: undefined}
									required
								/>
							</div>

							<div class="border-surface-700 border-2 lg:contents">
								<button
									type="button"
									aria-expanded={showOptionalDetails}
									aria-controls="optional-donor-details"
									class="bg-surface-900 text-surface-200 hover:text-surface-50 flex min-h-11 w-full items-center justify-between gap-3 px-4 py-3 text-left text-xs font-semibold tracking-wide transition lg:hidden"
									onclick={() => (showOptionalDetails = !showOptionalDetails)}
								>
									<span>Add name, message, or anonymity (optional)</span>
									<IconPlus
										class="text-primary-500 h-4 w-4 shrink-0 transition-transform {showOptionalDetails
											? 'rotate-45'
											: ''}"
										aria-hidden="true"
									/>
								</button>

								<div
									id="optional-donor-details"
									class="{showOptionalDetails
										? 'flex'
										: 'hidden'} border-surface-800 flex-col gap-4 border-t p-4 lg:contents"
								>
									<div class="flex flex-col gap-1.5 lg:order-1">
										<label
											class="text-surface-50 text-xs font-bold tracking-[0.16em] uppercase"
											for="donor_name"
										>
											Name <span class="text-surface-300 normal-case">(optional)</span>
										</label>
										<input
											id="donor_name"
											class="border-surface-500 bg-surface-950 text-surface-50 focus:border-primary-500 focus-visible:outline-primary-500 min-h-11 w-full border-2 px-4 py-2.5 text-base focus-visible:outline-2 focus-visible:outline-offset-2 disabled:opacity-50 lg:py-3"
											type="text"
											autocomplete="name"
											maxlength="120"
											placeholder="Your name"
											disabled={confirmingPayment || redirecting}
											bind:value={donorName}
										/>
									</div>

									<div class="flex flex-col gap-1.5 lg:order-3 lg:col-span-2">
										<label
											class="text-surface-50 text-xs font-bold tracking-[0.16em] uppercase"
											for="donor_message"
										>
											Message <span class="text-surface-300 normal-case">(optional)</span>
										</label>
										<textarea
											id="donor_message"
											class="border-surface-500 bg-surface-950 text-surface-50 focus:border-primary-500 focus-visible:outline-primary-500 w-full border-2 px-4 py-3 text-base focus-visible:outline-2 focus-visible:outline-offset-2 disabled:opacity-50"
											rows="3"
											maxlength="1000"
											placeholder="Share what inspires you to give…"
											disabled={confirmingPayment || redirecting}
											bind:value={donorMessage}></textarea>
									</div>

									<!-- Anonymity checkbox -->
									<label
										class="flex cursor-pointer items-start gap-3 border-2 p-4 transition lg:order-4 lg:col-span-2 {requestAnonymity
											? 'border-primary-500 bg-surface-950'
											: 'border-surface-500 bg-surface-950 hover:border-primary-500'}"
									>
										<input
											type="checkbox"
											class="checkbox border-surface-400 bg-surface-950 checked:border-primary-500 mt-0.5 shrink-0"
											disabled={confirmingPayment || redirecting}
											bind:checked={requestAnonymity}
										/>
										<div class="flex flex-col gap-1">
											<div
												class="text-surface-50 flex items-center gap-2 text-sm font-black uppercase"
											>
												<IconEyeOff class="text-primary-500 h-4 w-4" />
												Request anonymity from the recipient
											</div>
											<p class="text-surface-300 m-0 text-xs leading-relaxed">
												Card and payment records may still contain identifying information; this
												asks the recipient to keep your donation private.
											</p>
										</div>
									</label>
								</div>
							</div>
						</div>
					</div>

					<!-- Payment Element -->
					<div class="border-surface-800 flex flex-col gap-3 border-t pt-4 lg:pt-6">
						<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
							03 / Payment method
						</p>
						<div class="border-surface-700 bg-surface-900 min-h-24 border-2 p-3.5 lg:p-4">
							<div bind:this={paymentElementHost}></div>
							{#if !paymentFormReady}
								<p role="status" class="text-surface-300 m-0 text-sm">
									{#if preparingPayment}
										Loading secure payment form…
									{:else}
										Enter your email above or submit below to load the secure card form.
									{/if}
								</p>
							{/if}
						</div>
					</div>

					<!-- Errors / success -->
					{#if error}
						<div
							id="donation-form-error"
							role="alert"
							class="border-tertiary-500 bg-surface-900 text-surface-50 border-l-4 px-5 py-4 text-sm font-bold"
							in:slide
						>
							{error}
						</div>
					{/if}
					{#if success}
						<div
							role="status"
							class="border-primary-500 bg-surface-900 text-surface-50 flex items-center gap-2 border-l-4 px-5 py-4 text-sm font-bold"
							in:slide
						>
							<IconCheck class="text-primary-500 h-4 w-4 shrink-0" />
							{success}
						</div>
					{/if}

					<!-- Submit -->
					<div class="flex flex-col flex-wrap gap-3 sm:flex-row sm:items-center">
						<button
							type="submit"
							class="group bg-primary-500 text-surface-950 hover:bg-tertiary-500 hover:text-surface-950 inline-flex min-h-12 w-full items-center justify-center gap-3 px-8 py-3.5 text-base font-black tracking-wide uppercase transition disabled:opacity-50 sm:w-auto lg:py-4"
							disabled={submitting || preparingPayment || redirecting}
							onpointerdown={markSubmitPointerDown}
							onmousedown={markSubmitPointerDown}
						>
							{#if preparingPayment}
								<span>Loading secure payment form…</span>
							{:else if redirecting}
								<span>Redirecting…</span>
							{:else if submitting}
								<span>Confirming donation…</span>
							{:else}
								<IconHeart class="h-5 w-5" />
								Donate
								{formatAmount(amount) !== '0.00' ? ` $${formatAmount(amount)}` : ''}
								<IconArrowRight class="h-5 w-5 transition group-hover:translate-x-1" />
							{/if}
						</button>
						{#if !paymentFormReady}
							<p role="status" class="text-surface-300 m-0 text-xs">
								{#if preparingPayment}
									Loading Stripe's secure card form directly into this page…
								{:else}
									Stripe's secure card form loads once you enter your email or continue.
								{/if}
							</p>
						{/if}
					</div>

					{#if resolvedTaxNotice}
						<p
							class="border-surface-800 text-surface-300 m-0 border-t pt-4 text-xs leading-relaxed lg:hidden"
						>
							{resolvedTaxNotice}
						</p>
					{/if}
				</form>
			</div>
		{/if}
	</section>
</div>
