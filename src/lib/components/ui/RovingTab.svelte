<script>
	import { getContext } from 'svelte';
	import { ROVING_TABLIST_CONTEXT_KEY, resolveRequiredId } from './rovingTabs.js';

	/**
	 * @typedef {{
	 *   id: string,
	 *   panelId: string,
	 *   value: string,
	 *   class?: import('svelte/elements').ClassValue,
	 *   elementRef?: HTMLButtonElement | null,
	 *   onclick?: import('svelte/elements').MouseEventHandler<HTMLButtonElement>,
	 *   onkeydown?: import('svelte/elements').KeyboardEventHandler<HTMLButtonElement>,
	 *   children?: import('svelte').Snippet
	 * } & Omit<import('svelte/elements').SvelteHTMLElements['button'], 'id' | 'role' | 'type' | 'aria-selected' | 'aria-controls' | 'tabindex' | 'class' | 'onclick' | 'onkeydown'>} RovingTabProps
	 */

	/** @type {RovingTabProps} */
	let {
		id,
		panelId,
		value,
		class: className = '',
		elementRef = $bindable(null),
		onclick,
		onkeydown,
		children,
		...restProps
	} = $props();

	const tabList = /** @type {import('./rovingTabs.js').RovingTabListContext | undefined} */ (
		getContext(ROVING_TABLIST_CONTEXT_KEY)
	);
	if (!tabList) {
		throw new Error('RovingTab must be rendered inside a RovingTabList.');
	}

	const resolvedTabId = $derived(
		resolveRequiredId(id, 'RovingTab requires a non-empty whitespace-free id prop.')
	);
	const resolvedPanelId = $derived(
		resolveRequiredId(panelId, 'RovingTab requires a non-empty whitespace-free panelId prop.')
	);
	const selected = $derived(tabList.getActiveValue() === value);
	const isTabStop = $derived(tabList.getFocusableValue() === value);
</script>

<button
	bind:this={elementRef}
	type="button"
	role="tab"
	id={resolvedTabId}
	aria-selected={selected}
	aria-controls={resolvedPanelId}
	tabindex={isTabStop ? 0 : -1}
	data-roving-value={value}
	class={className}
	onclick={(event) => {
		tabList.activateTab(value);
		onclick?.(event);
	}}
	onkeydown={(event) => {
		if (elementRef) {
			tabList.handleTabKeydown(event, elementRef, value);
		}
		onkeydown?.(event);
	}}
	{...restProps}
>
	{@render children?.()}
</button>
