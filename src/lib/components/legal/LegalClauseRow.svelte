<script>
	/**
	 * Reusable Lane Lines legal clause row that stacks into a single full-width column
	 * whenever container inline size drops below 50rem (e.g. 320px reflow or 200% text size).
	 */
	/** @type {{ number: string | number, title: string, children?: import('svelte').Snippet }} */
	let { number, title, children = undefined } = $props();

	const formattedNumber = $derived(String(number).padStart(2, '0'));
</script>

<div
	class="border-surface-800 grid min-w-0 grid-cols-1 gap-4 border-b py-8 @[50rem]:grid-cols-[4.5rem_minmax(0,18rem)_minmax(0,1fr)] @[50rem]:gap-8"
>
	<span
		class="text-tertiary-500 text-3xl leading-none font-black italic tabular-nums sm:text-4xl"
		aria-hidden="true"
	>
		{formattedNumber}
	</span>
	<h2 class="text-surface-50! m-0 min-w-0 text-2xl font-black wrap-anywhere uppercase italic">
		{title}
	</h2>
	<div class="min-w-0 wrap-anywhere">
		{@render children?.()}
	</div>
</div>
