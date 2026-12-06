<script>
	import IconCheck from '@lucide/svelte/icons/check';
	import IconCircleAlert from '@lucide/svelte/icons/circle-alert';
	import IconExternalLink from '@lucide/svelte/icons/external-link';
	import IconRefresh from '@lucide/svelte/icons/refresh-cw';
	import IconTriangleAlert from '@lucide/svelte/icons/triangle-alert';
	import DomainPurchasePanel from '#lib/components/groups/DomainPurchasePanel.svelte';

	/** @type {Record<string, any>} */
	let {
		group,
		purchaseOpen = $bindable(false),
		returnBanner = null,
		visibleOrders = [],
		orderRecoveryBusy = '',
		customDomainIngressEnabled = false,
		initialSearchQuery = '',
		returnPath = '',
		purchaseSummary = 'Find and buy a domain',
		domainLabelClass = '',
		pausedNoticeTestId = 'domain-purchase-paused-notice',
		pausedHeading = 'Custom domain checkout is temporarily paused',
		pausedCopy = '',
		includedUrl = '',
		onOrderUpdated = null,
		onRecoverOrder = null,
		betweenOrdersAndPurchase = null,
		children = null
	} = $props();
</script>

{#if returnBanner}
	<div
		role={returnBanner.tone === 'error' ? 'alert' : 'status'}
		class="text-surface-950 flex items-start gap-2.5 px-4 py-3 text-sm font-medium {returnBanner.tone ===
		'success'
			? 'bg-success-500'
			: returnBanner.tone === 'warning'
				? 'bg-warning-500'
				: 'bg-error-500'}"
	>
		{#if returnBanner.tone === 'success'}
			<IconCheck class="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
		{:else if returnBanner.tone === 'warning'}
			<IconTriangleAlert class="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
		{:else}
			<IconCircleAlert class="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
		{/if}
		<p class="m-0 min-w-0 leading-snug">{returnBanner.message}</p>
	</div>
{/if}

{#if visibleOrders.length}
	<section
		aria-label="Domain registration orders"
		class="border-surface-700 bg-surface-900 border-t-tertiary-500 grid gap-3 border border-t-4 p-4"
	>
		<p class="text-surface-300 m-0 text-xs font-bold tracking-[0.18em] uppercase">
			Domain order status
		</p>
		<div class="grid gap-2">
			{#each visibleOrders as orderItem (orderItem.id)}
				<article class="border-surface-700 bg-surface-950 grid gap-1.5 border p-3 text-xs">
					<div class="flex flex-wrap items-center justify-between gap-2">
						<span class="text-surface-50 font-bold{domainLabelClass ? ` ${domainLabelClass}` : ''}"
							>{orderItem.domain}</span
						>
						<span
							class="badge {orderItem.tone === 'success'
								? 'bg-success-500 text-surface-950'
								: orderItem.tone === 'warning'
									? 'bg-warning-500 text-surface-950'
									: 'bg-error-500 text-surface-950'}"
						>
							{orderItem.badgeLabel}
						</span>
					</div>
					<p class="text-surface-300 m-0 leading-snug">{orderItem.summary}</p>
					{#if orderItem.canRetry || orderItem.canRefund}
						<div class="mt-1 flex flex-wrap gap-1.5">
							{#if orderItem.canRetry}
								<button
									class="btn btn-sm preset-outlined-surface-500 border-surface-500 text-surface-50 border-2"
									type="button"
									onclick={() => void onRecoverOrder?.(orderItem, 'retry')}
									disabled={Boolean(orderRecoveryBusy)}
								>
									<IconRefresh
										class="h-3.5 w-3.5 {orderRecoveryBusy === `${orderItem.id}:retry`
											? 'motion-safe:animate-spin'
											: ''}"
									/>
									{orderRecoveryBusy === `${orderItem.id}:retry`
										? 'Checking…'
										: 'Reconcile / retry'}
								</button>
							{/if}
							{#if orderItem.canRefund}
								<button
									class="btn btn-sm preset-outlined-surface-500 border-surface-500 text-surface-50 border-2"
									type="button"
									onclick={() => void onRecoverOrder?.(orderItem, 'refund')}
									disabled={Boolean(orderRecoveryBusy)}
								>
									{orderRecoveryBusy === `${orderItem.id}:refund` ? 'Refunding…' : 'Refund payment'}
								</button>
							{/if}
						</div>
					{/if}
				</article>
			{/each}
		</div>
	</section>
{/if}

{#if betweenOrdersAndPurchase}
	{@render betweenOrdersAndPurchase()}
{:else if children}
	{@render children()}
{/if}

<details
	bind:open={purchaseOpen}
	class="border-surface-700 bg-surface-900 border-t-primary-500 border border-t-4"
>
	<summary class="text-surface-50 cursor-pointer p-4 font-bold uppercase">
		{purchaseSummary}
	</summary>
	<div class="border-surface-800 border-t-2 p-4">
		{#if customDomainIngressEnabled}
			<DomainPurchasePanel
				groupSlug={group?.slug}
				{initialSearchQuery}
				defaultContact={{
					email: group?.public_contact_email || group?.contact_email || '',
					city: group?.city || '',
					state: group?.state_region || '',
					country: 'US'
				}}
				{returnPath}
				title="Find a domain"
				{onOrderUpdated}
			/>
		{:else}
			<div
				data-testid={pausedNoticeTestId}
				role="status"
				class="border-warning-500 bg-surface-950 grid gap-3 border-2 p-4 text-sm"
			>
				<div class="flex items-start gap-2.5">
					<IconTriangleAlert class="text-warning-500 mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
					<div class="grid min-w-0 gap-1.5">
						<p class="text-surface-50 m-0 font-bold uppercase">
							{pausedHeading}
						</p>
						<p class="text-surface-200 m-0 leading-snug">
							{pausedCopy}
						</p>
					</div>
				</div>
				<a
					class="btn preset-outlined-surface-500 border-surface-500 text-surface-50 w-fit max-w-full border-2"
					href={includedUrl}
					target="_blank"
					rel="noreferrer"
				>
					<span class="truncate">{includedUrl}</span>
					<IconExternalLink class="h-4 w-4 shrink-0" />
				</a>
			</div>
		{/if}
	</div>
</details>
