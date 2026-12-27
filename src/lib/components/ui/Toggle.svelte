<script>
	/**
	 * @type {{
	 *   checked?: boolean;
	 *   disabled?: boolean;
	 *   id?: string;
	 *   name?: string;
	 *   role?: 'switch' | 'checkbox' | '';
	 *   ariaLabel?: string;
	 *   ariaLabelledby?: string;
	 *   ariaDescribedby?: string;
	 *   label?: string;
	 *   labelPosition?: 'start' | 'end';
	 *   class?: string;
	 *   onChange?: ((checked: boolean) => any) | undefined;
	 *   children?: import('svelte').Snippet | undefined;
	 * }}
	 */
	let {
		checked = $bindable(false),
		disabled = false,
		id = '',
		name = '',
		role = 'switch',
		ariaLabel = '',
		ariaLabelledby = '',
		ariaDescribedby = '',
		label = '',
		labelPosition = 'end',
		class: className = '',
		onChange = undefined,
		children = undefined
	} = $props();

	const hasInlineLabel = $derived(Boolean(label.trim() || children));
	const hasExternalLabel = $derived(Boolean(ariaLabelledby.trim() || id.trim() || hasInlineLabel));
	const resolvedAriaLabel = $derived(hasExternalLabel ? undefined : ariaLabel || name || 'Toggle');

	function handleChange(e) {
		if (disabled) return;
		checked = e.currentTarget.checked;
		if (typeof onChange === 'function') {
			onChange(checked);
		}
	}
</script>

<label
	class="relative inline-flex items-center gap-3 pointer-coarse:min-h-11 pointer-coarse:min-w-11 {disabled
		? 'cursor-not-allowed opacity-50'
		: 'cursor-pointer'} {className}"
>
	<input
		type="checkbox"
		id={id || undefined}
		{name}
		role={role || undefined}
		aria-checked={role === 'switch' ? Boolean(checked) : undefined}
		aria-label={resolvedAriaLabel}
		aria-labelledby={ariaLabelledby.trim() || undefined}
		aria-describedby={ariaDescribedby.trim() || undefined}
		bind:checked
		{disabled}
		onchange={handleChange}
		class="peer sr-only"
	/>
	{#if labelPosition === 'start' && hasInlineLabel}
		{#if children}
			{@render children()}
		{:else}
			<span>{label}</span>
		{/if}
	{/if}
	<span
		aria-hidden="true"
		class="relative inline-block h-6 w-11 shrink-0 rounded-full border-2 transition-colors duration-200 ease-in-out peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-[color:var(--control-border-focus)] {checked
			? 'bg-primary-500 border-[color:var(--control-border-focus)]'
			: 'border-[color:var(--control-border-adaptive)] bg-[color:light-dark(var(--color-surface-200),var(--color-surface-800))]'}"
	>
		<span
			class="absolute top-[2px] left-[2px] h-4 w-4 rounded-full shadow-sm transition-transform duration-200 ease-in-out {checked
				? 'bg-surface-950 translate-x-5'
				: 'translate-x-0 bg-[color:light-dark(var(--color-surface-950),var(--color-surface-50))]'}"
		></span>
	</span>
	{#if labelPosition !== 'start' && hasInlineLabel}
		{#if children}
			{@render children()}
		{:else}
			<span>{label}</span>
		{/if}
	{/if}
</label>
