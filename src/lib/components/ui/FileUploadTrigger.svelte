<script>
	/** @type {Record<string, any>} */
	let {
		variant = 'button',
		inputId = '',
		externalInputId = '',
		name = undefined,
		accept = undefined,
		multiple = false,
		disabled = false,
		resetOnSelect = undefined,
		ariaLabel = undefined,
		title = undefined,
		dataFocusKey = undefined,
		class: className = '',
		dragActiveClass = '',
		onchange = undefined,
		onSelectFiles = undefined,
		children
	} = $props();

	const uid = $props.id();
	const resolvedInputId = $derived(inputId || `${uid}-file-input`);
	const shouldResetAfterSelect = $derived(resetOnSelect ?? !name);

	/** @type {HTMLInputElement | null} */
	let fileInputEl = $state(null);
	/** @type {HTMLButtonElement | null} */
	let buttonEl = $state(null);
	let dragActive = $state(false);

	function getTargetInput() {
		if (externalInputId) {
			const el = globalThis.document?.getElementById(externalInputId);
			return el instanceof HTMLInputElement ? el : null;
		}
		return fileInputEl;
	}

	function openPicker() {
		if (disabled) return;
		const input = getTargetInput();
		input?.click();
	}

	function handleInputChange(event) {
		const input = event.currentTarget;
		if (disabled) {
			if (input && shouldResetAfterSelect) {
				input.value = '';
			}
			return;
		}

		const files = Array.from(input?.files || []).filter(Boolean);
		onchange?.(event);

		if (input && shouldResetAfterSelect) {
			input.value = '';
		}

		if (files.length && typeof onSelectFiles === 'function') {
			void onSelectFiles(files, {
				source: 'picker',
				input,
				form: input?.closest('form') ?? buttonEl?.closest('form') ?? null
			});
		}
	}

	function handleDragOver(event) {
		if (variant !== 'dropzone' || disabled) return;
		event.preventDefault();
		event.stopPropagation();
		dragActive = true;
		if (event.dataTransfer) {
			event.dataTransfer.dropEffect = 'copy';
		}
	}

	function handleDragLeave(event) {
		if (variant !== 'dropzone') return;
		event.preventDefault();
		event.stopPropagation();
		const related = event.relatedTarget;
		if (related && buttonEl?.contains?.(related)) return;
		dragActive = false;
	}

	function handleDrop(event) {
		if (variant !== 'dropzone') return;
		event.preventDefault();
		event.stopPropagation();
		dragActive = false;
		if (disabled) return;

		let files = Array.from(event.dataTransfer?.files || []).filter(
			(file) => file && (typeof File === 'undefined' || file instanceof File)
		);
		if (!files.length) return;
		if (!multiple && files.length > 1) {
			files = [files[0]];
		}

		const input = getTargetInput();
		if (input && !shouldResetAfterSelect && typeof DataTransfer !== 'undefined') {
			const transfer = new DataTransfer();
			for (const file of files) {
				transfer.items.add(file);
			}
			input.files = transfer.files;
		}

		if (typeof onchange === 'function' && input) {
			onchange({ currentTarget: input, target: input });
		}

		if (typeof onSelectFiles === 'function') {
			void onSelectFiles(files, {
				source: 'drop',
				input,
				form: input?.closest('form') ?? buttonEl?.closest('form') ?? null
			});
		}
	}

	const focusClasses =
		'cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--control-border-focus)] focus-visible:outline-solid disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50';

	const buttonClasses = $derived.by(() => {
		if (variant === 'dropzone') {
			return [
				'flex min-h-24 w-full flex-col items-center justify-center gap-2 border-2 border-dashed p-4 text-center transition',
				focusClasses,
				className ||
					'border-surface-500 bg-surface-950 text-surface-50 hover:border-primary-500 hover:bg-surface-900',
				dragActive ? dragActiveClass || 'border-primary-500 bg-surface-900' : ''
			]
				.filter(Boolean)
				.join(' ');
		}

		return [
			focusClasses,
			className || 'btn preset-tonal-surface inline-flex min-h-11 items-center justify-center gap-2'
		]
			.filter(Boolean)
			.join(' ');
	});
</script>

{#if !externalInputId}
	<input
		bind:this={fileInputEl}
		id={resolvedInputId}
		type="file"
		{name}
		{accept}
		{multiple}
		class="pointer-events-none sr-only"
		tabindex="-1"
		aria-hidden="true"
		disabled={disabled && !name}
		onchange={handleInputChange}
	/>
{/if}

<button
	bind:this={buttonEl}
	type="button"
	class={buttonClasses}
	aria-label={ariaLabel}
	{title}
	data-focus-key={dataFocusKey}
	data-drag-active={variant === 'dropzone' && dragActive ? 'true' : undefined}
	{disabled}
	onclick={openPicker}
	ondragover={variant === 'dropzone' ? handleDragOver : undefined}
	ondragenter={variant === 'dropzone' ? handleDragOver : undefined}
	ondragleave={variant === 'dropzone' ? handleDragLeave : undefined}
	ondrop={variant === 'dropzone' ? handleDrop : undefined}
>
	{@render children?.()}
</button>

<style>
	button:focus-visible {
		outline: 2px solid
			var(--control-border-focus, light-dark(var(--color-surface-950), var(--color-primary-500)));
		outline-offset: 2px;
	}
</style>
