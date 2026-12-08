<script lang="ts">
	export type ActionSelectOption = {
		value: string | number;
		label: string;
		disabled?: boolean;
	};

	type Props = {
		id: string;
		label: string;
		srLabelSuffix?: string;
		name?: string;
		options?: ActionSelectOption[];
		value?: string;
		placeholder?: string;
		submitLabel?: string;
		method?: 'get' | 'GET' | 'post' | 'POST';
		action?: string;
		disabled?: boolean;
		class?: string;
		labelClass?: string;
		selectClass?: string;
		buttonClass?: string;
		onSubmit?: (value: string, event: SubmitEvent) => void | Promise<void>;
	};

	let {
		id,
		label,
		srLabelSuffix = '',
		name = undefined,
		options = [],
		value = $bindable(''),
		placeholder = '',
		submitLabel = 'Apply',
		method = 'GET',
		action = undefined,
		disabled = false,
		class: className = 'flex flex-wrap items-center gap-2',
		labelClass = 'text-xs font-semibold whitespace-nowrap',
		selectClass = 'select h-10 text-sm',
		buttonClass = 'btn btn-sm preset-filled-primary-500 font-semibold',
		onSubmit = undefined
	}: Props = $props();

	function handleSubmit(event: SubmitEvent) {
		if (!onSubmit) return;
		event.preventDefault();
		void onSubmit(value, event);
	}
</script>

<form {method} {action} class={className} onsubmit={onSubmit ? handleSubmit : undefined}>
	<label for={id} class={labelClass}>
		{label}{#if srLabelSuffix}<span class="sr-only">{srLabelSuffix}</span>{/if}
	</label>
	<select {id} {name} class={selectClass} bind:value {disabled}>
		{#if placeholder}
			<option value="" disabled selected={value === ''}>{placeholder}</option>
		{/if}
		{#each options as option (option.value)}
			{@const optionValue = String(option.value)}
			<option
				value={optionValue}
				selected={optionValue === String(value)}
				disabled={option.disabled}
			>
				{option.label}
			</option>
		{/each}
	</select>
	<button type="submit" class={buttonClass} {disabled}>
		{submitLabel}
	</button>
</form>
