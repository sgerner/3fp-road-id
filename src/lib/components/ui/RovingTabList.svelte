<script>
	import { setContext, untrack } from 'svelte';
	import {
		alignHorizontalScroll,
		horizontalScrollAlign
	} from '#lib/client/horizontalScrollAlign.js';
	import {
		ROVING_TABLIST_CONTEXT_KEY,
		resolveAccessibleTabListName,
		resolveEnabledTabFallback,
		resolveRovingTabKey,
		resolveTabListOrientation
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
	 *   orientation?: import('./rovingTabs.js').RovingTabListOrientation,
	 *   'aria-orientation'?: import('./rovingTabs.js').RovingTabListOrientation,
	 *   onSelect?: (nextValue: string) => void,
	 *   class?: import('svelte/elements').ClassValue,
	 *   elementRef?: HTMLElement | null,
	 *   children?: import('svelte').Snippet
	 * } & Omit<import('svelte/elements').SvelteHTMLElements['div'], 'aria-label' | 'aria-labelledby' | 'aria-orientation' | 'class' | 'role' | 'tabindex'>} RovingTabListProps
	 */

	/** @type {RovingTabListProps & { tabindex?: unknown }} */
	let {
		ariaLabel,
		ariaLabelledby,
		orientation,
		'aria-orientation': ariaOrientation,
		value,
		values = [],
		onSelect,
		class: className = '',
		elementRef = $bindable(null),
		children,
		tabindex: _ignoredTabindex,
		...restProps
	} = $props();

	/** @type {import('./rovingTabs.js').RegisteredRovingTab[]} */
	let registeredTabs = $state([]);
	/** @type {Map<string, boolean>} */
	const ssrDisabledByValue = new Map();

	const accessibleNameAttrs = $derived.by(() =>
		resolveAccessibleTabListName({ ariaLabel, ariaLabelledby })
	);

	const resolvedOrientation = $derived.by(() =>
		resolveTabListOrientation({ orientation, ariaOrientation })
	);

	const ariaOrientationAttr = $derived(
		resolvedOrientation === 'vertical'
			? 'vertical'
			: ariaOrientation !== undefined
				? 'horizontal'
				: undefined
	);

	const orderedTabStates = $derived.by(() => {
		const knownOrder = Array.isArray(values) ? values : [];
		if (registeredTabs.length > 0) {
			const snapshots = registeredTabs.map((entry) => ({
				entry,
				value: entry.getValue(),
				disabled: entry.isDisabled(),
				el: entry.getElement()
			}));
			snapshots.sort((left, right) => {
				if (left.el && right.el && left.el !== right.el) {
					const position = left.el.compareDocumentPosition(right.el);
					if (position & 4) return -1;
					if (position & 2) return 1;
				}
				const leftIdx = knownOrder.indexOf(left.value);
				const rightIdx = knownOrder.indexOf(right.value);
				if (leftIdx >= 0 && rightIdx >= 0 && leftIdx !== rightIdx) {
					return leftIdx - rightIdx;
				}
				return 0;
			});
			return snapshots;
		}
		return knownOrder.map((tabValue) => ({
			entry: null,
			value: tabValue,
			disabled: ssrDisabledByValue.get(tabValue) ?? false,
			el: null
		}));
	});

	const resolvedActiveValue = $derived.by(() => {
		if (orderedTabStates.length === 0) {
			return value;
		}
		return resolveEnabledTabFallback(orderedTabStates, value);
	});

	const focusableValue = $derived(resolvedActiveValue);

	$effect(() => {
		if (registeredTabs.length === 0) return;
		if (resolvedActiveValue === null || resolvedActiveValue === value) return;

		let disabledTabHeldFocus = Boolean(
			elementRef &&
			typeof document !== 'undefined' &&
			document.activeElement &&
			elementRef.contains(document.activeElement)
		);
		for (const item of orderedTabStates) {
			if (item.disabled && item.entry?.consumePreDisableFocus()) {
				disabledTabHeldFocus = true;
			}
		}

		onSelect?.(resolvedActiveValue);

		if (disabledTabHeldFocus) {
			const fallbackTarget = orderedTabStates.find(
				(item) => item.value === resolvedActiveValue && !item.disabled
			);
			fallbackTarget?.el?.focus({ preventScroll: true });
		}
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
		getActiveValue: () => resolvedActiveValue,
		getFocusableValue: () => focusableValue,
		activateTab(nextValue) {
			onSelect?.(nextValue);
		},
		registerTab(entry) {
			untrack(() => {
				registeredTabs = [...registeredTabs.filter((item) => item.token !== entry.token), entry];
			});
			return () => {
				untrack(() => {
					registeredTabs = registeredTabs.filter((item) => item.token !== entry.token);
				});
			};
		},
		recordSsrTab(getValue, isDisabled) {
			ssrDisabledByValue.set(getValue(), isDisabled());
		},
		handleTabKeydown(event, currentTabEl, tabValue) {
			if (currentTabEl.disabled) return;
			const tabEls = collectOwnedTabs();
			if (elementRef && tabEls.length === 0) return;
			const count = elementRef ? tabEls.length : values.length;
			const domIndex = tabEls.indexOf(currentTabEl);
			const currentIndex = elementRef ? domIndex : values.indexOf(tabValue);
			const nextIndex = resolveRovingTabKey(event.key, currentIndex, count, resolvedOrientation);
			if (nextIndex < 0) return;

			event.preventDefault();
			const nextEl = tabEls[nextIndex] ?? null;
			const nextValue = nextEl?.dataset.rovingValue ?? values[nextIndex];
			if (nextValue !== undefined) {
				onSelect?.(nextValue);
			}
			nextEl?.focus({ preventScroll: true });
			if (resolvedOrientation === 'horizontal' && elementRef && nextEl) {
				alignHorizontalScroll(elementRef, { target: nextEl });
			}
		}
	};

	setContext(ROVING_TABLIST_CONTEXT_KEY, tabListContext);
</script>

<div
	bind:this={elementRef}
	use:horizontalScrollAlign={{
		key: `${resolvedActiveValue ?? ''}::${registeredTabs.length}`,
		enabled: resolvedOrientation === 'horizontal'
	}}
	role="tablist"
	aria-orientation={ariaOrientationAttr}
	class={className}
	{...accessibleNameAttrs}
	{...restProps}
>
	{@render children?.()}
</div>
