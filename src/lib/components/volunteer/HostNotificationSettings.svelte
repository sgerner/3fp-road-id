<script>
	import Toggle from '#lib/components/ui/Toggle.svelte';

	/**
	 * @type {{
	 *   value?: { register?: boolean, cancel?: boolean } | null,
	 *   onChange?: ((next: { register: boolean, cancel: boolean }) => any) | null,
	 *   disabled?: boolean,
	 *   saving?: boolean
	 * }}
	 */
	let {
		value = { register: true, cancel: true },
		onChange = null,
		disabled = false,
		saving = false
	} = $props();

	const coerceBoolean = (input, fallback = false) => {
		if (input === true) return true;
		if (input === false) return false;
		return fallback;
	};

	const registerEnabled = $derived(coerceBoolean(value?.register, true));
	const cancelEnabled = $derived(coerceBoolean(value?.cancel, true));
	const isInteractive = $derived(!disabled && !saving && typeof onChange === 'function');

	function handleToggle(key, checked) {
		if (!isInteractive || typeof onChange !== 'function') return;
		const next = {
			register: registerEnabled,
			cancel: cancelEnabled,
			[key]: Boolean(checked)
		};
		onChange(next);
	}
</script>

<div class="space-y-4">
	<div class="preset-tonal-surface divide-y overflow-hidden rounded-xl">
		<div class="bg-surface-200-800/30 flex min-h-12 items-center px-4 py-3">
			<Toggle
				name="host-register"
				ariaLabelledby="host-notify-register-label host-notify-register-desc"
				checked={registerEnabled}
				disabled={!isInteractive}
				onChange={(v) => handleToggle('register', v)}
				class="w-full gap-4"
			>
				<span>
					<span id="host-notify-register-label">New sign-up</span><span
						id="host-notify-register-desc"
						class="ml-2 text-xs opacity-60">When a volunteer registers</span
					>
				</span>
			</Toggle>
		</div>

		<div class="bg-surface-200-800/30 flex min-h-12 items-center px-4 py-3">
			<Toggle
				name="host-cancel"
				ariaLabelledby="host-notify-cancel-label host-notify-cancel-desc"
				checked={cancelEnabled}
				disabled={!isInteractive}
				onChange={(v) => handleToggle('cancel', v)}
				class="w-full gap-4"
			>
				<span>
					<span id="host-notify-cancel-label">Cancellation</span>
					<span id="host-notify-cancel-desc" class="ml-2 text-xs opacity-60"
						>When a volunteer backs out</span
					>
				</span>
			</Toggle>
		</div>
	</div>

	{#if saving}
		<p class="text-surface-700-300 text-xs italic">Saving…</p>
	{/if}
</div>
