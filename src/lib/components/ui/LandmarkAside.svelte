<script>
	/**
	 * @typedef {{
	 *   ariaLabel: string,
	 *   ariaLabelledby?: undefined
	 * } | {
	 *   ariaLabelledby: string,
	 *   ariaLabel?: undefined
	 * }} LandmarkAsideNameProps
	 */

	/**
	 * @typedef {LandmarkAsideNameProps & {
	 *   class?: import('svelte/elements').ClassValue,
	 *   elementRef?: HTMLElement | null,
	 *   children?: import('svelte').Snippet
	 * } & Omit<import('svelte/elements').SvelteHTMLElements['aside'], 'aria-label' | 'aria-labelledby' | 'class'>} LandmarkAsideProps
	 */

	/** @type {LandmarkAsideProps} */
	let {
		ariaLabel,
		ariaLabelledby,
		class: className = '',
		elementRef = $bindable(null),
		children,
		...restProps
	} = $props();

	const accessibleNameAttrs = $derived.by(() => {
		const labelledby = ariaLabelledby?.trim() || undefined;
		const label = labelledby ? undefined : ariaLabel?.trim() || undefined;
		if (!labelledby && !label) {
			throw new Error('LandmarkAside requires a non-empty ariaLabel or ariaLabelledby prop.');
		}
		return {
			'aria-label': label,
			'aria-labelledby': labelledby
		};
	});
</script>

<aside bind:this={elementRef} class={className} {...accessibleNameAttrs} {...restProps}>
	{@render children?.()}
</aside>
