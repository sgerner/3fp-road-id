<script>
	import { getContext } from 'svelte';
	import { ROVING_TABLIST_CONTEXT_KEY, resolveRequiredId } from './rovingTabs.js';

	/**
	 * @typedef {{
	 *   id: string,
	 *   panelId: string,
	 *   value: string,
	 *   disabled?: boolean | null,
	 *   class?: import('svelte/elements').ClassValue,
	 *   elementRef?: HTMLButtonElement | null,
	 *   onclick?: import('svelte/elements').MouseEventHandler<HTMLButtonElement>,
	 *   onkeydown?: import('svelte/elements').KeyboardEventHandler<HTMLButtonElement>,
	 *   children?: import('svelte').Snippet
	 * } & Omit<import('svelte/elements').SvelteHTMLElements['button'], 'id' | 'role' | 'type' | 'aria-selected' | 'aria-controls' | 'tabindex' | 'disabled' | 'class' | 'onclick' | 'onkeydown'>} RovingTabProps
	 */

	/** @type {RovingTabProps} */
	let {
		id,
		panelId,
		value,
		disabled = false,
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

	const registrationToken = Symbol('roving-tab');
	let hadFocusBeforeDisable = false;

	const isDisabled = $derived(Boolean(disabled));
	if (typeof window === 'undefined') {
		tabList.recordSsrTab(
			() => value,
			() => isDisabled
		);
	}
	const resolvedTabId = $derived(
		resolveRequiredId(id, 'RovingTab requires a non-empty whitespace-free id prop.')
	);
	const resolvedPanelId = $derived(
		resolveRequiredId(panelId, 'RovingTab requires a non-empty whitespace-free panelId prop.')
	);
	const selected = $derived(!isDisabled && tabList.getActiveValue() === value);
	const isTabStop = $derived(!isDisabled && tabList.getFocusableValue() === value);

	$effect.pre(() => {
		if (
			isDisabled &&
			elementRef &&
			typeof document !== 'undefined' &&
			document.activeElement === elementRef
		) {
			hadFocusBeforeDisable = true;
		} else if (!isDisabled) {
			hadFocusBeforeDisable = false;
		}
	});

	$effect(() => {
		return tabList.registerTab({
			token: registrationToken,
			getValue: () => value,
			isDisabled: () => isDisabled,
			getElement: () => elementRef,
			consumePreDisableFocus() {
				const consumed = hadFocusBeforeDisable;
				hadFocusBeforeDisable = false;
				return consumed;
			}
		});
	});
</script>

<button
	bind:this={elementRef}
	type="button"
	role="tab"
	id={resolvedTabId}
	aria-selected={selected}
	aria-controls={resolvedPanelId}
	disabled={isDisabled}
	tabindex={isTabStop ? 0 : -1}
	data-roving-value={value}
	class={className}
	onclick={(event) => {
		if (isDisabled) return;
		tabList.activateTab(value);
		onclick?.(event);
	}}
	onkeydown={(event) => {
		if (!isDisabled && elementRef) {
			tabList.handleTabKeydown(event, elementRef, value);
		}
		onkeydown?.(event);
	}}
	{...restProps}
>
	{@render children?.()}
</button>
