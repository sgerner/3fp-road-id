<script>
	import { enhance } from '$app/forms';
	import IconArrowRight from '@lucide/svelte/icons/arrow-right';
	import IconLoaderCircle from '@lucide/svelte/icons/loader-circle';
	import IconReceiptText from '@lucide/svelte/icons/receipt-text';
	import IconSearch from '@lucide/svelte/icons/search';
	import IconShoppingBag from '@lucide/svelte/icons/shopping-bag';
	import IconUser from '@lucide/svelte/icons/user';
	import { merchStatusClasses, summarizeMerchOrderStatus } from '#lib/merch/status';

	/** @type {Record<string, any>} */
	let { data, form } = $props();
	let lookingUp = $state(false);

	const activeGuestOrder = $derived(form?.guestOrder ?? data?.guestOrder ?? null);
	const lookupError = $derived(String(form?.lookupError || data?.guestLookupError || '').trim());

	/** @type {import('./$types').SubmitFunction} */
	const handleLookupEnhance = () => {
		lookingUp = true;
		return async ({ update }) => {
			try {
				await update({ reset: false });
			} finally {
				lookingUp = false;
			}
		};
	};

	function formatDate(value) {
		if (!value) return '';
		const date = new Date(value);
		if (Number.isNaN(date.getTime())) return '';
		return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(
			date
		);
	}

	function resolveOrderSummary(order) {
		return order?.statusSummary || summarizeMerchOrderStatus(order);
	}
</script>

<svelte:head>
	<title>Order History • 3 Feet Please Merch</title>
	<meta name="robots" content="noindex,nofollow" />
</svelte:head>

<div class="text-surface-50 flex flex-col overflow-hidden">
	<!-- ═══ COMPACT ASPHALT HERO ══════════════════════════════════ -->
	<section
		class="bg-surface-950 text-surface-50 border-surface-800 grid items-end gap-6 border-b-2 px-6 py-8 sm:px-10 lg:grid-cols-[minmax(0,1fr)_auto] lg:px-12 lg:py-10"
		aria-labelledby="orders-heading"
	>
		<div class="border-primary-500 flex flex-col gap-3 border-l-4 pl-5 sm:pl-6">
			<p
				class="text-primary-500 m-0 flex items-center gap-2.5 text-xs font-black tracking-[0.22em] uppercase"
			>
				<span class="bg-tertiary-500 h-2.5 w-2.5 shrink-0" aria-hidden="true"></span>
				<IconReceiptText class="h-4 w-4 shrink-0" />
				<span>Merch Receipts & Fulfillment</span>
			</p>
			<h1
				id="orders-heading"
				class="text-surface-50! m-0 text-3xl leading-[0.94] font-black tracking-[-0.03em] uppercase italic sm:text-5xl"
			>
				Order <span class="text-primary-500">Status & History.</span>
			</h1>
			<p class="text-surface-300 m-0 max-w-2xl text-base leading-snug font-medium">
				Look up any guest order by order number and email, or sign in to view your full history.
			</p>
		</div>

		<a
			href="/merch"
			class="group bg-primary-500 text-surface-950 hover:bg-secondary-500 hover:text-surface-50 inline-flex items-center gap-2.5 self-start px-5 py-3 text-xs font-black tracking-[0.16em] uppercase transition hover:no-underline lg:self-end pointer-coarse:min-h-11"
		>
			<IconShoppingBag class="h-4 w-4" />
			<span>Back to Store</span>
			<IconArrowRight class="h-4 w-4 transition group-hover:translate-x-1" />
		</a>
	</section>

	<!-- ═══ CONTENT ═══════════════════════════════════════════════ -->
	<section
		class="bg-surface-950 text-surface-50 px-6 py-10 sm:px-10 lg:px-12 lg:py-14"
		aria-label="Order lookup and history"
	>
		{#if activeGuestOrder}
			{@const guestStatus = resolveOrderSummary(activeGuestOrder)}
			<article
				class="border-primary-500 bg-surface-900 mb-10 flex flex-col gap-6 border-t-4 p-6 sm:p-8"
				aria-label="Order {activeGuestOrder.orderNumber} status"
			>
				<div class="flex flex-wrap items-start justify-between gap-4">
					<div class="flex flex-col gap-1.5">
						<p class="text-primary-500 m-0 text-xs font-black tracking-[0.2em] uppercase">
							Order Status Lookup
						</p>
						<h2 class="text-surface-50! m-0 text-2xl font-black uppercase sm:text-3xl">
							Order {activeGuestOrder.orderNumber}
						</h2>
						{#if activeGuestOrder.createdAt}
							<p class="text-surface-300 m-0 text-xs font-bold tracking-[0.18em] uppercase">
								Placed {formatDate(activeGuestOrder.createdAt)}
							</p>
						{/if}
					</div>

					<div class="flex flex-col items-start gap-2 sm:items-end">
						<div class="text-primary-500 text-3xl font-black italic tabular-nums">
							{activeGuestOrder.total}
						</div>
						<span
							data-order-status-tag
							class="{merchStatusClasses(
								guestStatus.tone
							)} px-3 py-1 text-xs font-black tracking-[0.16em] uppercase"
						>
							{guestStatus.label}
						</span>
					</div>
				</div>

				{#if activeGuestOrder.shippingMethod || activeGuestOrder.shippingDestination}
					<div
						class="border-surface-800 flex flex-wrap gap-x-8 gap-y-2 border-t pt-4 text-xs font-bold uppercase"
					>
						{#if activeGuestOrder.shippingMethod}
							<div>
								<span class="text-surface-300">Fulfillment:</span>
								<span class="text-surface-50 ml-1.5">{activeGuestOrder.shippingMethod}</span>
							</div>
						{/if}
						{#if activeGuestOrder.shippingDestination?.city || activeGuestOrder.shippingDestination?.state}
							<div>
								<span class="text-surface-300">Destination:</span>
								<span class="text-surface-50 ml-1.5">
									{[
										activeGuestOrder.shippingDestination?.city,
										activeGuestOrder.shippingDestination?.state
									]
										.filter(Boolean)
										.join(', ')}
								</span>
							</div>
						{/if}
					</div>
				{/if}

				{#if (activeGuestOrder.items?.length ?? 0) > 0}
					<ul class="border-surface-800 m-0 flex list-none flex-col border-t p-0">
						{#each activeGuestOrder.items as item (item.id)}
							<li
								class="border-surface-800 flex items-center justify-between gap-4 border-b py-3.5 text-sm"
							>
								<div>
									<span class="text-primary-500 font-black tabular-nums">{item.quantity} ×</span>
									<span class="text-surface-50 ml-1 font-black uppercase">{item.productName}</span>
									{#if item.variantName}
										<span class="text-surface-300 ml-1 font-medium">— {item.variantName}</span>
									{/if}
								</div>
								{#if item.lineTotal}
									<span class="text-primary-500 shrink-0 font-black tabular-nums">
										{item.lineTotal}
									</span>
								{/if}
							</li>
						{/each}
					</ul>
				{/if}
			</article>
		{/if}

		{#if data.authRequired}
			<div class="grid gap-10 lg:grid-cols-[minmax(0,1.25fr)_minmax(18rem,0.75fr)]">
				<!-- Guest order lookup -->
				<div class="border-primary-500 flex flex-col gap-6 border-t-[3px] pt-6">
					<div class="flex flex-col gap-2">
						<span
							class="bg-primary-500 text-surface-950 inline-flex items-center gap-1.5 self-start px-3 py-1 text-xs font-black tracking-[0.2em] uppercase"
						>
							<IconSearch class="h-3.5 w-3.5" />
							Guest Order Lookup
						</span>
						<h2 class="text-surface-50! m-0 text-2xl font-black uppercase italic sm:text-3xl">
							Check an order without signing in.
						</h2>
						<p class="text-surface-300 m-0 text-sm leading-relaxed">
							Enter the order number from your confirmation email along with the email address used
							at checkout.
						</p>
					</div>

					{#if lookupError}
						<div
							class="bg-error-500 text-surface-950 px-4 py-3 text-xs font-black tracking-wide uppercase"
							role="alert"
						>
							{lookupError}
						</div>
					{/if}

					<form
						method="POST"
						action="?/lookup"
						use:enhance={handleLookupEnhance}
						class="flex flex-col gap-4"
					>
						<div class="grid gap-4 sm:grid-cols-2">
							<div class="flex flex-col gap-1.5">
								<label
									for="lookup_order_number"
									class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
								>
									Order Number <span class="text-tertiary-500 font-black">*</span>
								</label>
								<input
									id="lookup_order_number"
									name="order_number"
									type="text"
									autocomplete="off"
									required
									maxlength="80"
									value={form?.orderNumber ?? ''}
									placeholder="3FP-..."
									class="border-surface-500 bg-surface-950 text-surface-50 focus:border-primary-500 focus-visible:outline-primary-500 w-full border-2 px-4 py-3 text-base font-medium uppercase focus-visible:outline-2 focus-visible:outline-offset-2 sm:text-sm"
								/>
							</div>

							<div class="flex flex-col gap-1.5">
								<label
									for="lookup_email"
									class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
								>
									Checkout Email <span class="text-tertiary-500 font-black">*</span>
								</label>
								<input
									id="lookup_email"
									name="email"
									type="email"
									autocomplete="email"
									required
									maxlength="160"
									value={form?.email ?? ''}
									placeholder="rider@example.com"
									class="border-surface-500 bg-surface-950 text-surface-50 focus:border-primary-500 focus-visible:outline-primary-500 w-full border-2 px-4 py-3 text-base font-medium focus-visible:outline-2 focus-visible:outline-offset-2 sm:text-sm"
								/>
							</div>
						</div>

						<div>
							<button
								type="submit"
								disabled={lookingUp}
								class="bg-primary-500 text-surface-950 hover:bg-secondary-500 hover:text-surface-50 inline-flex cursor-pointer items-center gap-2 px-6 py-3.5 text-sm font-black tracking-wide uppercase transition disabled:cursor-not-allowed disabled:opacity-50 pointer-coarse:min-h-11"
							>
								{#if lookingUp}
									<IconLoaderCircle class="h-4 w-4 motion-safe:animate-spin" />
									<span>Looking up…</span>
								{:else}
									<IconSearch class="h-4 w-4" />
									<span>Find Order</span>
								{/if}
							</button>
						</div>
					</form>
				</div>

				<!-- Optional account login -->
				<aside
					aria-label="Account order history sign-in"
					class="border-secondary-500 bg-surface-900 flex flex-col justify-between gap-6 border-t-4 p-6 sm:p-8"
				>
					<div class="flex flex-col gap-3">
						<span
							class="bg-secondary-500 text-surface-50 inline-flex items-center gap-1.5 self-start px-3 py-1 text-xs font-black tracking-[0.2em] uppercase"
						>
							<IconUser class="h-3.5 w-3.5" />
							Optional Account Login
						</span>
						<h2 class="text-surface-50! m-0 text-xl font-black uppercase italic sm:text-2xl">
							View every past order in one place.
						</h2>
						<p class="text-surface-300 m-0 text-sm leading-relaxed">
							Have a 3 Feet Please account? Sign in with your checkout email to view all completed
							merch orders automatically.
						</p>
					</div>

					<div class="flex flex-wrap gap-3">
						<button
							type="button"
							class="bg-primary-500 text-surface-950 hover:bg-tertiary-500 cursor-pointer px-5 py-3 text-xs font-black tracking-[0.16em] uppercase transition pointer-coarse:min-h-11"
							onclick={() => window.dispatchEvent(new CustomEvent('open-login'))}
						>
							Sign in
						</button>
						<a
							href="/merch"
							class="group border-surface-400 text-surface-50 hover:border-primary-500 hover:text-primary-500 inline-flex items-center gap-2 border-2 px-5 py-3 text-xs font-black tracking-[0.16em] uppercase transition hover:no-underline pointer-coarse:min-h-11"
						>
							<span>Browse Store</span>
							<IconArrowRight class="h-3.5 w-3.5 transition group-hover:translate-x-1" />
						</a>
					</div>
				</aside>
			</div>
		{:else if data.error}
			<div class="bg-error-500 text-surface-950 p-6 text-base font-black uppercase" role="alert">
				{data.error}
			</div>
		{:else if (data.orders?.length ?? 0) === 0}
			<div class="border-surface-50 flex max-w-2xl flex-col gap-6 border-t-2 pt-8">
				<p class="text-surface-50 m-0 text-2xl font-black uppercase italic sm:text-3xl">
					No completed merch orders found yet.
				</p>
				<p class="text-surface-300 m-0 text-base leading-relaxed">
					Every piece of 3FP gear funds safer streets. Grab your first drop in the store.
				</p>
				<div>
					<a
						href="/merch"
						class="group bg-primary-500 text-surface-950 hover:bg-tertiary-500 inline-flex items-center gap-2 px-6 py-3.5 text-sm font-black tracking-wide uppercase transition hover:no-underline"
					>
						<span>Shop the Drop</span>
						<IconArrowRight class="h-4 w-4 transition group-hover:translate-x-1" />
					</a>
				</div>
			</div>
		{:else}
			{#if lookupError}
				<div
					class="bg-warning-500 text-surface-950 mb-6 px-4 py-3 text-xs font-black tracking-wide uppercase"
					role="alert"
				>
					{lookupError}
				</div>
			{/if}
			<ol class="border-surface-50 m-0 list-none border-t-2 p-0">
				{#each data.orders as order, index (order.id)}
					{@const summary = resolveOrderSummary(order)}
					<li class="border-surface-800 border-b py-8">
						<article class="flex flex-col gap-6 lg:flex-row lg:items-start lg:justify-between">
							<div class="flex items-start gap-4 sm:gap-6">
								<span
									class="text-tertiary-500 w-10 shrink-0 text-3xl leading-none font-black italic tabular-nums sm:w-14 sm:text-4xl"
								>
									{String(index + 1).padStart(2, '0')}
								</span>
								<div class="flex flex-col gap-4">
									<div>
										<h2 class="text-surface-50! m-0 text-2xl font-black uppercase sm:text-3xl">
											Order {order.orderNumber}
										</h2>
										<p
											class="text-surface-300 m-0 mt-1 text-xs font-bold tracking-[0.18em] uppercase"
										>
											{formatDate(order.createdAt)}
										</p>
									</div>

									<ul
										class="border-primary-500 m-0 flex list-none flex-col gap-1.5 border-l-[3px] py-0.5 pl-4"
									>
										{#each order.items as item (item.id)}
											<li class="text-surface-50 text-sm font-bold">
												<span class="text-primary-500 font-black tabular-nums"
													>{item.quantity} ×</span
												>
												{item.productName} —
												<span class="text-surface-300 font-medium">{item.variantName}</span>
											</li>
										{/each}
									</ul>
								</div>
							</div>

							<div class="flex flex-col items-start gap-3 pl-14 lg:items-end lg:pl-0">
								<div class="text-primary-500 text-3xl font-black italic tabular-nums">
									{order.total}
								</div>
								<span
									data-order-status-tag
									class="{merchStatusClasses(
										summary.tone
									)} px-3 py-1 text-xs font-black tracking-[0.16em] uppercase"
								>
									{summary.label}
								</span>
							</div>
						</article>
					</li>
				{/each}
			</ol>
		{/if}
	</section>
</div>
