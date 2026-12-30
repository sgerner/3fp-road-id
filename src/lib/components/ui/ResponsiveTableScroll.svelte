<script>
	import { DEFAULT_SCROLL_RIGHT_CUE, observeTableScrollOverflow } from './responsiveTableScroll.js';

	/**
	 * @typedef {{
	 *   label?: string,
	 *   class?: string,
	 *   scrollClass?: string,
	 *   children?: import('svelte').Snippet
	 * }} Props
	 */

	/** @type {Props} */
	let { label = 'Scrollable table', class: className = '', scrollClass = '', children } = $props();

	/** @type {HTMLDivElement | null} */
	let scrollEl = $state(null);
	let isOverflowing = $state(false);
	let canScrollRight = $state(false);
	let cueText = $state(DEFAULT_SCROLL_RIGHT_CUE);

	const regionLabel = $derived(label.trim() || 'Scrollable table');

	$effect(() => {
		const scrollBox = scrollEl;
		if (!scrollBox) return;

		const tables = Array.from(scrollBox.querySelectorAll('table'));
		return observeTableScrollOverflow({
			scrollBox,
			observeTargets: tables,
			onChange: (state) => {
				isOverflowing = state.isOverflowing;
				canScrollRight = state.canScrollRight;
				cueText = state.cueText;
			}
		});
	});
</script>

<div
	class={`responsive-table-wrap ${className}`.trim()}
	data-overflowing={isOverflowing ? 'true' : 'false'}
	data-can-scroll-right={canScrollRight ? 'true' : 'false'}
>
	<div class="responsive-table-cue no-print" aria-hidden="true">
		{cueText}
	</div>
	<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
	<div
		bind:this={scrollEl}
		class={`responsive-table-scroll ${scrollClass}`.trim()}
		tabindex={isOverflowing ? 0 : undefined}
		role={isOverflowing ? 'region' : undefined}
		aria-label={isOverflowing ? regionLabel : undefined}
	>
		{@render children?.()}
	</div>
</div>

<style>
	.responsive-table-wrap {
		width: 100%;
		max-width: 100%;
		min-width: 0;
	}

	.responsive-table-cue {
		display: none;
		padding: 0.45rem 0.75rem;
		background: var(--color-primary-500);
		color: var(--color-surface-950);
		font-size: 0.7rem;
		font-weight: 900;
		line-height: 1.3;
		letter-spacing: 0.16em;
		text-transform: uppercase;
	}

	.responsive-table-wrap[data-overflowing='true'] > .responsive-table-cue {
		display: block;
	}

	.responsive-table-scroll {
		width: 100%;
		max-width: 100%;
		min-width: 0;
		overflow-x: auto;
	}

	.responsive-table-wrap[data-can-scroll-right='true'] > .responsive-table-scroll {
		border-right: 4px solid var(--color-primary-500);
	}

	.responsive-table-scroll:focus-visible {
		outline: 2px solid
			var(--control-border-focus, light-dark(var(--color-surface-950), var(--color-primary-500)));
		outline-offset: 2px;
	}

	@media print {
		.responsive-table-cue {
			display: none !important;
		}
	}
</style>
