<script context="module">
	let idSequence = 0;
</script>

<script>
	import { onDestroy, tick } from 'svelte';
	import {
		getComboboxAriaState,
		getComboboxStatusMessage,
		measureComboboxPlacement,
		observeComboboxViewport,
		shouldCloseComboboxOnFocusOut,
		shouldCloseComboboxOnWindowClick
	} from '#lib/ui/formControlHelpers';

	/** @type {any} */
	export let items = [];
	/** @type {any} */
	export let query = '';
	/** @type {any} */
	export let placeholder = 'Search';
	/** @type {any} */
	export let ariaLabel = '';
	/** @type {any} */
	export let id = '';
	/** @type {any} */
	export let emptyMessage = 'No matches.';
	/** @type {any} */
	export let maxItems = 12;
	/** @type {any} */
	export let disabled = false;
	/** @type {any} */
	export let onQueryChange = undefined;
	/** @type {any} */
	export let onSelect = undefined;
	/** @type {any} */
	export let itemLabel = (item) => item?.label || '';
	/** @type {any} */
	export let itemMeta = () => '';

	let open = false;
	let listboxId = '';
	let activeIndex = -1;
	/** @type {HTMLDivElement | null} */
	let containerEl = null;
	/** @type {HTMLInputElement | null} */
	let inputEl = null;
	let openUpward = false;
	/** @type {number | null} */
	let listboxMaxHeight = null;
	/** @type {(() => void) | null} */
	let stopViewportObserver = null;

	function ensureListboxId() {
		if (listboxId) return;
		idSequence += 1;
		listboxId = id || `searchable-select-${idSequence}`;
	}

	function updateListboxPlacement() {
		if (typeof window === 'undefined' || !inputEl) return;
		const placement = measureComboboxPlacement(inputEl, {
			preferredMaxHeight: 224,
			menuGap: 8,
			targetWindow: window
		});
		openUpward = placement.openUpward;
		listboxMaxHeight = placement.maxHeight;
	}

	/**
	 * @param {boolean} isOpen
	 */
	function syncViewportObserver(isOpen) {
		if (!isOpen || typeof window === 'undefined') {
			stopViewportObserver?.();
			stopViewportObserver = null;
			return;
		}
		updateListboxPlacement();
		if (!stopViewportObserver) {
			stopViewportObserver = observeComboboxViewport(updateListboxPlacement, window);
		}
	}

	onDestroy(() => {
		stopViewportObserver?.();
		stopViewportObserver = null;
	});

	/**
	 * @param {any} value
	 */
	function handleQueryChange(value) {
		if (disabled) return;
		query = value;
		activeIndex = -1;
		if (typeof onQueryChange === 'function') onQueryChange(value);
	}

	function openListbox() {
		if (disabled) return;
		ensureListboxId();
		updateListboxPlacement();
		open = true;
	}

	function handleFocus() {
		openListbox();
	}

	/**
	 * @param {any} event
	 */
	function handleWindowClick(event) {
		if (!open || !containerEl) return;
		if (shouldCloseComboboxOnWindowClick(containerEl, event?.target)) {
			open = false;
			activeIndex = -1;
		}
	}

	/**
	 * @param {any} event
	 */
	function handleFocusOut(event) {
		if (shouldCloseComboboxOnFocusOut(event?.currentTarget, event?.relatedTarget)) {
			open = false;
			activeIndex = -1;
		}
	}

	/**
	 * @param {any} item
	 */
	function choose(item) {
		if (disabled) return;
		const label = itemLabel(item);
		handleQueryChange(label);
		open = false;
		if (typeof onSelect === 'function') onSelect(item);
	}

	$: visibleItems = /** @type {any} */ (Array.isArray(items) ? items.slice(0, maxItems) : []);
	$: if (activeIndex >= visibleItems.length) activeIndex = visibleItems.length - 1;
	$: if (disabled && open) {
		open = false;
		activeIndex = -1;
	}
	$: syncViewportObserver(open);
	$: activeOptionId = activeIndex >= 0 && listboxId ? `${listboxId}-option-${activeIndex}` : '';
	$: comboboxAria = getComboboxAriaState({
		open,
		optionCount: visibleItems.length,
		listboxId,
		activeOptionId
	});
	$: statusMessage = getComboboxStatusMessage({
		open,
		optionCount: visibleItems.length,
		emptyMessage
	});

	async function scrollActiveOptionIntoView() {
		await tick();
		if (activeIndex < 0 || !listboxId) return;
		document
			.getElementById(`${listboxId}-option-${activeIndex}`)
			?.scrollIntoView?.({ block: 'nearest' });
	}

	/**
	 * @param {any} event
	 */
	function handleKeydown(event) {
		if (disabled) return;

		if (event.key === 'Tab' && open) {
			open = false;
			activeIndex = -1;
			return;
		}

		if (event.key === 'ArrowDown') {
			event.preventDefault();
			openListbox();
			if (visibleItems.length) {
				activeIndex = Math.min(activeIndex + 1, visibleItems.length - 1);
				void scrollActiveOptionIntoView();
			}
			return;
		}

		if (event.key === 'ArrowUp') {
			event.preventDefault();
			openListbox();
			if (visibleItems.length) {
				activeIndex = activeIndex < 0 ? visibleItems.length - 1 : Math.max(activeIndex - 1, 0);
				void scrollActiveOptionIntoView();
			}
			return;
		}

		if (event.key === 'Enter' && open && activeIndex >= 0) {
			event.preventDefault();
			choose(visibleItems[activeIndex]);
			return;
		}

		if (event.key === 'Escape' && open) {
			event.preventDefault();
			open = false;
			activeIndex = -1;
		}
	}
</script>

<svelte:window onclick={handleWindowClick} />

<div class="relative" bind:this={containerEl} onfocusout={handleFocusOut}>
	<input
		bind:this={inputEl}
		class="input preset-tonal-surface min-h-11 py-2 text-base"
		type="search"
		role="combobox"
		autocomplete="off"
		aria-autocomplete="list"
		aria-haspopup="listbox"
		aria-expanded={comboboxAria.ariaExpanded}
		aria-controls={comboboxAria.ariaControls}
		aria-activedescendant={comboboxAria.ariaActiveDescendant}
		aria-label={ariaLabel || placeholder}
		{placeholder}
		bind:value={query}
		{disabled}
		onfocus={handleFocus}
		onclick={openListbox}
		oninput={(event) => {
			openListbox();
			handleQueryChange(event.currentTarget.value);
		}}
		onkeydown={handleKeydown}
	/>

	{#if comboboxAria.isListboxOpen}
		<div
			id={listboxId}
			role="listbox"
			aria-label={`${ariaLabel || placeholder} suggestions`}
			class="bg-surface-50-950 text-surface-950-50 border-surface-300-700 absolute right-0 left-0 z-50 max-h-56 w-full overflow-auto border p-1 shadow-xl {openUpward
				? 'bottom-full mb-2'
				: 'mt-2'}"
			style:max-height={listboxMaxHeight !== null ? `${listboxMaxHeight}px` : undefined}
		>
			{#each visibleItems as item, index}
				<button
					id={`${listboxId}-option-${index}`}
					role="option"
					aria-selected={activeIndex === index}
					tabindex="-1"
					class="hover:bg-surface-200-800 flex min-h-11 w-full items-center justify-between gap-3 px-3 py-2 text-left text-sm {activeIndex ===
					index
						? 'bg-surface-200-800'
						: ''}"
					type="button"
					onpointerdown={(event) => {
						event.preventDefault();
					}}
					onmousedown={(event) => {
						event.preventDefault();
					}}
					onclick={() => choose(item)}
				>
					<span class="min-w-0 truncate font-medium">{itemLabel(item)}</span>
					<span class="text-surface-700-300 shrink-0 text-[10px] font-semibold uppercase">
						{itemMeta(item)}
					</span>
				</button>
			{/each}
		</div>
	{/if}

	<div
		role="status"
		aria-live="polite"
		aria-atomic="true"
		class="text-surface-700-300 {comboboxAria.showEmptyStatus
			? openUpward
				? 'bg-surface-50-950 border-surface-300-700 absolute right-0 bottom-full left-0 z-50 mb-2 w-full border px-3 py-2 text-sm shadow-xl'
				: 'bg-surface-50-950 border-surface-300-700 absolute right-0 left-0 z-50 mt-2 w-full border px-3 py-2 text-sm shadow-xl'
			: 'sr-only'}"
	>
		{statusMessage}
	</div>
</div>
