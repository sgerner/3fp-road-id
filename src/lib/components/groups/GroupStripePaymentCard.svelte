<script>
	import ConfirmDialog from '#lib/components/ui/ConfirmDialog.svelte';
	import ManageActionRow from './ManageActionRow.svelte';

	let {
		slug = '',
		stripeConnection = null,
		billingGuard = null,
		title = 'Payments & Stripe',
		description = 'Connect a Stripe account to accept donations and paid membership contributions.',
		returnTo = '',
		stripeStatus = '',
		stripeReason = '',
		primaryAction = true,
		onOpenProgramAndTiers = null,
		onDisconnected = null
	} = $props();

	let localDisconnected = $state(false);
	let busy = $state(false);
	let disconnectConfirmOpen = $state(false);
	/** @type {HTMLButtonElement | null} */
	let disconnectBtnEl = $state(null);
	let errorMessage = $state('');
	let blockedTitle = $state('Stripe disconnect blocked');
	let blockedReason = $state('');
	let blockedManageUrl = $state('');
	let statusMessage = $state('');

	const effectiveConnection = $derived(localDisconnected ? null : stripeConnection);
	const connected = $derived(
		Boolean(effectiveConnection?.connected || effectiveConnection?.stripe_account_id)
	);
	const chargesEnabled = $derived(effectiveConnection?.charges_enabled === true);
	const accountLabel = $derived(
		effectiveConnection?.stripe_account_email || effectiveConnection?.stripe_account_id || ''
	);

	const activePaidTierCount = $derived(
		Number(
			billingGuard?.active_paid_tier_count ?? effectiveConnection?.active_paid_tier_count ?? 0
		) || 0
	);
	const activeSubscriptionCount = $derived(
		Number(
			billingGuard?.active_subscription_count ?? effectiveConnection?.active_subscription_count ?? 0
		) || 0
	);
	const pastDueCount = $derived(
		Number(billingGuard?.past_due_count ?? effectiveConnection?.past_due_count ?? 0) || 0
	);
	const defaultManageUrl = $derived(
		billingGuard?.manage_url ||
			effectiveConnection?.manage_url ||
			(slug ? `/groups/${encodeURIComponent(slug)}/manage/membership?view=program` : '')
	);
	const hasActiveBilling = $derived(activePaidTierCount > 0 || activeSubscriptionCount > 0);

	const initialBannerMessage = $derived(
		statusMessage ? statusMessage : stripeStatus === 'connected' ? 'Stripe account connected.' : ''
	);
	const initialErrorBanner = $derived(
		stripeStatus === 'error'
			? stripeReason === 'active_membership_billing'
				? `Cannot switch Stripe accounts while active paid tiers or member subscriptions exist (${stripeReason}).`
				: `Stripe connection failed${stripeReason ? `: ${stripeReason}` : ''}`
			: ''
	);

	function buildLocalBlockMessage(action = 'disconnect') {
		const reasons = [];
		if (activePaidTierCount > 0) {
			reasons.push(
				`${activePaidTierCount} active paid ${activePaidTierCount === 1 ? 'tier' : 'tiers'}`
			);
		}
		if (activeSubscriptionCount > 0) {
			reasons.push(
				`${activeSubscriptionCount} active or past-due member ${
					activeSubscriptionCount === 1 ? 'subscription' : 'subscriptions'
				}`
			);
		}
		if (!reasons.length) return '';
		if (action === 'replace') {
			return `Cannot switch Stripe accounts while this group has ${reasons.join(' and ')}. Deactivate paid tiers and cancel active member subscriptions in Program and Tiers before replacing Stripe.`;
		}
		return `Cannot disconnect Stripe while this group has ${reasons.join(' and ')}. Deactivate paid tiers and cancel active member subscriptions in Program and Tiers before disconnecting Stripe.`;
	}

	function connectStripe() {
		if (!slug) return;
		errorMessage = '';
		statusMessage = '';
		if (connected && chargesEnabled && hasActiveBilling) {
			blockedTitle = 'Stripe account change blocked';
			blockedReason =
				buildLocalBlockMessage('replace') ||
				billingGuard?.disconnect_block_reason ||
				billingGuard?.block_reason ||
				effectiveConnection?.disconnect_block_reason ||
				'Cannot switch Stripe accounts while active paid tiers or member subscriptions exist.';
			blockedManageUrl = defaultManageUrl;
			return;
		}
		blockedReason = '';
		const params = new URLSearchParams({
			recipient: 'group',
			group: slug
		});
		if (returnTo) {
			params.set('return_to', returnTo);
		}
		window.location.href = `/api/donations/connect/start?${params.toString()}`;
	}

	function requestDisconnectStripe() {
		if (busy) return;
		errorMessage = '';
		statusMessage = '';

		if (hasActiveBilling) {
			blockedTitle = 'Stripe disconnect blocked';
			blockedReason =
				billingGuard?.disconnect_block_reason ||
				billingGuard?.block_reason ||
				effectiveConnection?.disconnect_block_reason ||
				buildLocalBlockMessage('disconnect');
			blockedManageUrl = defaultManageUrl;
			return;
		}

		disconnectConfirmOpen = true;
	}

	async function disconnectStripe() {
		if (busy) return;
		errorMessage = '';
		statusMessage = '';

		if (hasActiveBilling) {
			blockedTitle = 'Stripe disconnect blocked';
			blockedReason =
				billingGuard?.disconnect_block_reason ||
				billingGuard?.block_reason ||
				effectiveConnection?.disconnect_block_reason ||
				buildLocalBlockMessage('disconnect');
			blockedManageUrl = defaultManageUrl;
			return;
		}

		busy = true;
		blockedReason = '';
		try {
			const response = await fetch('/api/donations/connect/disconnect', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ recipient: 'group', group: slug })
			});
			const payload = await response.json().catch(() => ({}));
			if (!response.ok) {
				if (response.status === 409 || payload?.code === 'active_membership_billing') {
					blockedTitle = 'Stripe disconnect blocked';
					blockedReason =
						payload?.error ||
						buildLocalBlockMessage('disconnect') ||
						'Cannot disconnect Stripe while active paid tiers or subscriptions exist.';
					blockedManageUrl = payload?.manage_url || defaultManageUrl;
					return;
				}
				throw new Error(payload?.error || 'Failed to disconnect Stripe account.');
			}

			localDisconnected = true;
			blockedReason = '';
			statusMessage = 'Stripe account disconnected.';
			onDisconnected?.();
		} catch (err) {
			errorMessage = err instanceof Error ? err.message : 'Failed to disconnect Stripe account.';
		} finally {
			busy = false;
		}
	}

	/**
	 * @param {MouseEvent} event
	 */
	function handleManageLinkClick(event) {
		if (typeof onOpenProgramAndTiers === 'function') {
			event.preventDefault();
			onOpenProgramAndTiers();
		}
	}
</script>

<div class="space-y-3" data-testid="group-stripe-payment-card">
	<div>
		<h2 class="text-surface-50! text-lg font-semibold">{title}</h2>
		{#if description}
			<p class="text-surface-300 mt-1 text-sm">{description}</p>
		{/if}
	</div>

	<div class="border-surface-800 bg-surface-900 text-surface-50 border p-4">
		<div class="flex min-w-0 flex-wrap items-start justify-between gap-3">
			<div class="min-w-[min(100%,12rem)] flex-1 space-y-1 text-sm [overflow-wrap:anywhere]">
				<div class="flex flex-wrap items-center gap-2 font-semibold">
					<span>{connected ? 'Stripe account connected' : 'Stripe not connected'}</span>
					{#if connected}
						<span
							class={`border px-2 py-0.5 text-xs ${
								chargesEnabled
									? 'border-success-500 bg-surface-950 text-success-300'
									: 'border-warning-500 bg-surface-950 text-warning-300'
							}`}
						>
							{chargesEnabled ? 'Charges enabled' : 'Charges pending setup'}
						</span>
					{/if}
				</div>

				{#if connected}
					{#if accountLabel}
						<div class="text-surface-300 text-xs">{accountLabel}</div>
					{/if}
					<div class="text-surface-300 text-xs">
						{chargesEnabled
							? 'Ready to process donations and paid membership tiers.'
							: 'Finish Stripe onboarding so paid membership tiers and donations can accept charges.'}
					</div>
					{#if hasActiveBilling}
						<div class="text-surface-300 pt-1 text-xs">
							Active billing: {activePaidTierCount} paid {activePaidTierCount === 1
								? 'tier'
								: 'tiers'} · {activeSubscriptionCount} member {activeSubscriptionCount === 1
								? 'subscription'
								: 'subscriptions'}{#if pastDueCount > 0}
								({pastDueCount} past due){/if}
						</div>
					{/if}
				{:else}
					<div class="text-surface-300 text-xs">
						Connect Stripe before enabling paid membership tiers or recurring billing.
					</div>
				{/if}
			</div>

			<ManageActionRow>
				<button
					type="button"
					class={`btn ${primaryAction ? 'preset-filled-primary-500' : 'preset-outlined-primary-500'}`}
					disabled={busy || !slug}
					onclick={connectStripe}
				>
					{connected ? 'Reconnect Stripe' : 'Connect Stripe'}
				</button>
				{#if connected}
					<button
						bind:this={disconnectBtnEl}
						type="button"
						class="btn preset-outlined-error-500"
						disabled={busy}
						onclick={requestDisconnectStripe}
					>
						{busy ? 'Disconnecting…' : 'Disconnect'}
					</button>
				{/if}
			</ManageActionRow>
		</div>

		{#if blockedReason}
			<div
				class="border-warning-500 bg-surface-950 text-surface-50 mt-3 border p-3 text-sm"
				data-testid="stripe-disconnect-guard-alert"
			>
				<div role="alert">
					<p class="font-medium">{blockedTitle}</p>
					<p class="mt-1 opacity-90">{blockedReason}</p>
				</div>
				{#if blockedManageUrl || defaultManageUrl}
					<p class="mt-2">
						<a
							href={blockedManageUrl || defaultManageUrl}
							class="text-primary-500 hover:text-surface-50 focus-visible:text-surface-50 inline-flex items-center font-semibold underline pointer-coarse:min-h-11 pointer-coarse:min-w-11"
							onclick={handleManageLinkClick}
						>
							Go to Program and Tiers
						</a>
					</p>
				{/if}
			</div>
		{/if}

		{#if errorMessage || initialErrorBanner}
			<div role="alert" class="text-error-400 mt-3 text-sm">
				{errorMessage || initialErrorBanner}
			</div>
		{/if}

		{#if initialBannerMessage}
			<div class="text-success-400 mt-3 text-sm">{initialBannerMessage}</div>
		{/if}
	</div>
</div>

<ConfirmDialog
	bind:open={disconnectConfirmOpen}
	title="Disconnect Stripe account?"
	description="Disconnect this group's Stripe account? New donations and paid membership charges will stop until another Stripe account is connected."
	details={accountLabel ? [{ label: 'Stripe account', value: accountLabel }] : []}
	warning="You can reconnect a Stripe account later from Payments & Stripe."
	confirmLabel="Disconnect Stripe"
	busyLabel="Disconnecting…"
	cancelLabel="Cancel"
	tone="danger"
	{busy}
	returnFocusEl={disconnectBtnEl}
	onCancel={() => {
		disconnectConfirmOpen = false;
	}}
	onConfirm={disconnectStripe}
/>
