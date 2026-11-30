<script>
	/**
	 * @typedef {{
	 *   label: string,
	 *   href?: string,
	 *   current?: boolean
	 * }} BreadcrumbItem
	 */

	/**
	 * @typedef {{
	 *   ariaLabel?: string,
	 *   items?: BreadcrumbItem[],
	 *   class?: import('svelte/elements').ClassValue,
	 *   children?: import('svelte').Snippet
	 * } & Omit<import('svelte/elements').SvelteHTMLElements['nav'], 'aria-label' | 'class'>} BreadcrumbNavProps
	 */

	/** @type {BreadcrumbNavProps} */
	let {
		ariaLabel = 'Breadcrumb',
		items = [],
		class: className = 'flex flex-wrap items-center gap-2 text-sm',
		children,
		...restProps
	} = $props();

	const resolvedAriaLabel = $derived.by(() => {
		const trimmed = ariaLabel?.trim() || '';
		if (!trimmed) {
			throw new Error('BreadcrumbNav requires a non-empty ariaLabel prop.');
		}
		return trimmed;
	});
</script>

<nav aria-label={resolvedAriaLabel} class={className} {...restProps}>
	{#if children}
		{@render children()}
	{:else}
		{#each items as item, index (item.href ?? `${item.label}-${index}`)}
			{#if index > 0}
				<span aria-hidden="true">/</span>
			{/if}
			{#if item.href && !item.current}
				<a href={item.href}>{item.label}</a>
			{:else}
				<span aria-current={item.current ? 'page' : undefined}>{item.label}</span>
			{/if}
		{/each}
	{/if}
</nav>
