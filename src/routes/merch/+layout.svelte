<script>
	import { onMount } from 'svelte';
	import { page } from '$app/state';
	import FullBleedShell from '#lib/components/layout/FullBleedShell.svelte';
	import SecondarySectionNav from '#lib/components/ui/SecondarySectionNav.svelte';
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

	// SecondarySectionNav renders disabled items with role="link" and aria-disabled="true".
	const navSections = $derived.by(() => {
		/** @type {Array<{ label: string, items: Array<{ label: string, href: string, icon?: any, tone?: string, match?: string, disabled?: boolean, disabledTitle?: string }> }>} */
		const sections = [
			{
				label: '',
				items: [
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
						disabled: cartItemCount <= 0,
						disabledTitle: 'Add an item to your cart to check out'
					},
					{
						label: 'Order History',
						href: '/merch/orders',
						icon: IconReceiptText,
						disabled: false
					}
				]
			}
		];

		if (isAdmin) {
			sections.push({
				label: '',
				items: [
					{
						label: 'Manage Store',
						href: '/merch/manage',
						icon: IconSettings,
						tone: 'secondary',
						match: 'prefix'
					}
				]
			});
		}

		return sections;
	});
</script>

<SecondarySectionNav
	title="Merch Stand"
	ariaLabel="Merch secondary navigation"
	sections={navSections}
	{pathname}
	hideOnMobile={isManageRoute}
/>

<FullBleedShell class="text-surface-50">
	{#if isManageRoute}
		<div class="p-4 pt-6">
			{@render children()}
		</div>
	{:else}
		{@render children()}
	{/if}
</FullBleedShell>
