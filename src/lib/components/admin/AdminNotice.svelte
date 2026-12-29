<script>
	import IconAlertCircle from '@lucide/svelte/icons/circle-alert';
	import IconCheck from '@lucide/svelte/icons/check';
	import IconTriangleAlert from '@lucide/svelte/icons/triangle-alert';

	// Flat solid status block. Every field uses dark text (AA on error, warning, and success).
	/** @type {Record<string, any>} */
	let { tone = 'error', title, children, actions } = $props();

	const TONES = {
		error: { icon: IconAlertCircle, field: 'bg-error-500', role: 'alert' },
		warning: { icon: IconTriangleAlert, field: 'bg-warning-500', role: 'status' },
		success: { icon: IconCheck, field: 'bg-success-500', role: 'status' }
	};

	const current = $derived(TONES[tone] ?? TONES.error);
	const Icon = $derived(current.icon);
</script>

<div
	class="{current.field} text-surface-950 flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-start sm:justify-between"
>
	<div class="flex min-w-0 flex-1 items-start gap-3">
		<Icon class="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
		<div role={current.role} class="min-w-0 flex-1 text-sm leading-snug font-medium">
			{#if title}
				<p class="m-0 font-black tracking-wide uppercase">{title}</p>
			{/if}
			{#if children}
				<div class="m-0">{@render children()}</div>
			{/if}
		</div>
	</div>
	{#if actions}
		<div class="flex shrink-0 flex-wrap items-center gap-2 sm:self-center">
			{@render actions()}
		</div>
	{/if}
</div>
