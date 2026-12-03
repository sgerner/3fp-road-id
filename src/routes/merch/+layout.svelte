<script>
	import { onMount } from 'svelte';
	import { page } from '$app/state';
	import IconStore from '@lucide/svelte/icons/store';
	import IconCreditCard from '@lucide/svelte/icons/credit-card';
	import IconReceiptText from '@lucide/svelte/icons/receipt-text';
	import IconSettings from '@lucide/svelte/icons/settings';
	import { merchCart } from '#lib/merch/cart';

	/** @type {Record<string, any>} */
	let { children } = $props();

	onMount(() => {
		merchCart.load();
	});

	const pathname = $derived(page.url.pathname);
	const isAdmin = $derived(Boolean(page.data?.isAdmin));
	const isManageRoute = $derived(pathname.startsWith('/merch/manage'));
	const cartItems = $derived($merchCart ?? []);
	const cartItemCount = $derived(
		cartItems.reduce((count, line) => count + Math.max(0, Number(line?.quantity) || 0), 0)
	);

	const navItems = $derived([
		{
			label: 'Store',
			href: '/merch',
			icon: IconStore,
			disabled: false
		},
		{
			label: 'Checkout',
			href: '/merch/checkout',
			icon: IconCreditCard,
			disabled: cartItemCount <= 0
		},
		{
			label: 'Order History',
			href: '/merch/orders',
			icon: IconReceiptText,
			disabled: false
		}
	]);

	function isActive(href) {
		return pathname === href;
	}
</script>

<div class="-mx-4 -mt-4 flex flex-col {isManageRoute ? 'mb-0' : '-mb-4 overflow-hidden'}">
	<nav
		aria-label="Merch secondary navigation"
		class="bg-surface-950 text-surface-50 border-surface-800 flex flex-wrap items-stretch justify-between border-b-[3px] px-4 sm:px-8 lg:px-14"
	>
		<div class="flex flex-wrap items-stretch">
			<div
				class="border-surface-800 mr-2 flex items-center gap-2.5 py-3 pr-4 sm:mr-4 sm:border-r-[3px] sm:pr-6"
			>
				<span class="bg-tertiary-500 h-3 w-3 shrink-0" aria-hidden="true"></span>
				<span class="text-primary-500 text-xs font-black tracking-[0.22em] uppercase">
					Merch Stand
				</span>
			</div>

			<div class="flex flex-wrap items-stretch gap-1 py-2">
				{#each navItems as item (item.href)}
					{@const active = isActive(item.href)}
					{#if item.disabled}
						<span
							role="link"
							aria-disabled="true"
							title="Add an item to your cart to check out"
							class="border-surface-700 text-surface-300 inline-flex cursor-not-allowed items-center gap-2 border border-dashed px-4 py-2 text-xs font-black tracking-[0.16em] uppercase select-none pointer-coarse:min-h-11 pointer-coarse:min-w-11"
						>
							<item.icon class="h-4 w-4 shrink-0" aria-hidden="true" />
							<span>{item.label}</span>
						</span>
					{:else}
						<a
							href={item.href}
							aria-current={active ? 'page' : undefined}
							class="inline-flex items-center gap-2 px-4 py-2 text-xs font-black tracking-[0.16em] uppercase transition hover:no-underline pointer-coarse:min-h-11 pointer-coarse:min-w-11 {active
								? 'bg-primary-500 text-surface-950'
								: 'text-surface-50 hover:bg-secondary-500 hover:text-surface-50'}"
						>
							<item.icon class="h-4 w-4 shrink-0" aria-hidden="true" />
							<span>{item.label}</span>
						</a>
					{/if}
				{/each}
			</div>
		</div>

		{#if isAdmin}
			<div class="flex items-center py-2">
				<a
					href="/merch/manage"
					aria-current={isManageRoute ? 'page' : undefined}
					class="inline-flex items-center gap-2 border-2 px-4 py-1.5 text-xs font-black tracking-[0.16em] uppercase transition hover:no-underline pointer-coarse:min-h-11 pointer-coarse:min-w-11 {isManageRoute
						? 'border-tertiary-500 bg-tertiary-500 text-surface-950'
						: 'border-surface-50 text-surface-50 hover:bg-surface-50 hover:text-surface-950'}"
				>
					<IconSettings class="h-3.5 w-3.5 shrink-0" />
					<span>Manage Store</span>
				</a>
			</div>
		{/if}
	</nav>

	{#if isManageRoute}
		<div class="p-4 pt-6">
			{@render children()}
		</div>
	{:else}
		{@render children()}
	{/if}
</div>
