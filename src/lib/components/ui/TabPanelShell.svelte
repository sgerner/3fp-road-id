<script>
	import { resolveRequiredId } from './rovingTabs.js';

	/**
	 * @typedef {{
	 *   panelId: string,
	 *   tabId: string,
	 *   active: boolean,
	 *   class?: import('svelte/elements').ClassValue,
	 *   elementRef?: HTMLDivElement | null,
	 *   children?: import('svelte').Snippet
	 * } & Omit<import('svelte/elements').SvelteHTMLElements['div'], 'id' | 'role' | 'aria-labelledby' | 'hidden' | 'class'>} TabPanelShellProps
	 */

	/** @type {TabPanelShellProps} */
	let {
		panelId,
		tabId,
		active,
		class: className = '',
		elementRef = $bindable(null),
		children,
		...restProps
	} = $props();

	const resolvedPanelId = $derived(
		resolveRequiredId(panelId, 'TabPanelShell requires a non-empty whitespace-free panelId prop.')
	);
	const resolvedTabId = $derived(
		resolveRequiredId(tabId, 'TabPanelShell requires a non-empty whitespace-free tabId prop.')
	);
</script>

<div
	bind:this={elementRef}
	id={resolvedPanelId}
	role="tabpanel"
	aria-labelledby={resolvedTabId}
	hidden={!active}
	class={className}
	{...restProps}
>
	{#if active}
		{@render children?.()}
	{/if}
</div>

<style>
	div[hidden] {
		display: none !important;
	}
</style>
