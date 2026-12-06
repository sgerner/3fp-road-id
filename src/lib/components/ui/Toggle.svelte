<script>
	export let checked = false;
	export let disabled = false;
	export let id = '';
	export let name = '';
	/** @type {'switch' | 'checkbox' | ''} */
	export let role = 'switch';
	export let ariaLabel = '';
	export let ariaLabelledby = '';
	export let ariaDescribedby = '';
	export let onChange = undefined; // Support optional callback

	$: hasExternalLabel = Boolean(ariaLabelledby.trim() || id.trim());
	$: resolvedAriaLabel = hasExternalLabel ? undefined : ariaLabel || name || 'Toggle';

	function handleChange(e) {
		if (disabled) return;
		checked = e.currentTarget.checked;
		if (typeof onChange === 'function') {
			onChange(checked);
		}
	}
</script>

<label
	class="relative inline-flex cursor-pointer items-center {disabled
		? 'cursor-not-allowed opacity-50'
		: ''}"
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
		on:change={handleChange}
		class="peer sr-only"
	/>
	<div
		aria-hidden="true"
		class="peer-focus-visible:ring-primary-400 h-6 w-11 rounded-full transition-colors duration-200 ease-in-out peer-focus-visible:ring-2 peer-focus-visible:ring-offset-2 {checked
			? 'preset-filled-primary-500'
			: 'preset-outlined-primary-800-200'}"
	>
		<div
			class="bg-surface-50 absolute top-[2px] left-[2px] h-5 w-5 rounded-full shadow-sm transition-transform duration-200 ease-in-out {checked
				? 'translate-x-full'
				: 'translate-x-0'}"
		></div>
	</div>
</label>
