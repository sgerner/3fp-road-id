<script>
	/**
	 * Shared Lane Lines full-bleed shell that cancels outer <main> p-4 padding
	 * without clipping overflowing text or interactive controls (WCAG 1.4.10 / 1.4.4).
	 */
	/** @type {{ class?: string, fullHeight?: boolean, children?: import('svelte').Snippet, [key: string]: any }} */
	let { class: className = '', fullHeight = false, children = undefined, ...rest } = $props();
</script>

<div
	{...rest}
	class={`-m-4 flex min-w-0 flex-col${fullHeight ? ' min-h-[calc(100dvh-var(--app-header-height))]' : ''}${className ? ` ${className}` : ''}`}
>
	{@render children?.()}
</div>
