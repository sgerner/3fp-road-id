<script>
	import { setContext } from 'svelte';
	import {
		ROVING_TABLIST_CONTEXT_KEY,
		resolveAccessibleTabListName,
		resolveRovingTabKey
	} from './rovingTabs.js';

	/**
	 * @typedef {{
	 *   ariaLabel: string,
	 *   ariaLabelledby?: undefined
	 * } | {
	 *   ariaLabelledby: string,
	 *   ariaLabel?: undefined
	 * }} RovingTabListNameProps
	 */

	/**
	 * @typedef {RovingTabListNameProps & {
	 *   value: string,
	 *   values?: readonly string[],
	 *   onSelect?: (nextValue: string) => void,
	 *   class?: import('svelte/elements').ClassValue,
	 *   elementRef?: HTMLElement | null,
	 *   children?: import('svelte').Snippet
	 * } & Omit<import('svelte/elements').SvelteHTMLElements['div'], 'aria-label' | 'aria-labelledby' | 'class' | 'role' | 'tabindex'>} RovingTabListProps
	 */

	/** @type {RovingTabListProps & { tabindex?: unknown }} */
	let {
		ariaLabel,
		ariaLabelledby,
		value,
		values = [],
		onSelect,
		class: className = '',
		elementRef = $bindable(null),
		children,
		tabindex: _ignoredTabindex,
		...restProps
	} = $props();

	const accessibleNameAttrs = $derived.by(() =>
		resolveAccessibleTabListName({ ariaLabel, ariaLabelledby })
	);

	const focusableValue = $derived.by(() => {
		if (Array.isArray(values) && values.length > 0 && !values.includes(value)) {
			return values[0];
		}
		return value;
	});

	/**
	 * @returns {HTMLButtonElement[]}
	 */
	function collectOwnedTabs() {
		if (!elementRef) return [];
		return Array.from(elementRef.querySelectorAll('[role="tab"]')).filter(
			/** @param {Element} candidate @returns {candidate is HTMLButtonElement} */
			(candidate) =>
				candidate instanceof HTMLButtonElement &&
				candidate.closest('[role="tablist"]') === elementRef &&
				!candidate.disabled
		);
	}

	/** @type {import('./rovingTabs.js').RovingTabListContext} */
	const tabListContext = {
		getActiveValue: () => value,
		getFocusableValue: () => focusableValue,
		activateTab(nextValue) {
			onSelect?.(nextValue);
		},
		handleTabKeydown(event, currentTabEl, tabValue) {
			const tabEls = collectOwnedTabs();
			const count = tabEls.length || values.length;
			const domIndex = tabEls.indexOf(currentTabEl);
			const currentIndex = domIndex >= 0 ? domIndex : values.indexOf(tabValue);
			const nextIndex = resolveRovingTabKey(event.key, currentIndex, count);
			if (nextIndex < 0) return;

			event.preventDefault();
			const nextEl = tabEls[nextIndex] ?? null;
			const nextValue = nextEl?.dataset.rovingValue ?? values[nextIndex];
			if (nextValue !== undefined) {
				onSelect?.(nextValue);
			}
			nextEl?.focus();
		}
	};

	setContext(ROVING_TABLIST_CONTEXT_KEY, tabListContext);
</script>

<div
	bind:this={elementRef}
	role="tablist"
	class={className}
	{...accessibleNameAttrs}
	{...restProps}
>
	{@render children?.()}
</div>
