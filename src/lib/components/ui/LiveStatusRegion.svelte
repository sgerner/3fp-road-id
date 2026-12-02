<script lang="ts">
	import { onDestroy, onMount, tick } from 'svelte';
	import { createLiveStatusController, DEFAULT_STATUS_DEBOUNCE_MS } from '#lib/ui/liveStatus';

	type Props = {
		message?: string;
		announceKey?: string | number | boolean | null;
		debounceMs?: number;
		busy?: boolean;
		atomic?: boolean;
		srOnly?: boolean;
		as?: 'p' | 'span' | 'div';
		id?: string;
		class?: string;
	};

	let {
		message = '',
		announceKey = 0,
		debounceMs = DEFAULT_STATUS_DEBOUNCE_MS,
		busy = false,
		atomic = true,
		srOnly = true,
		as = 'p',
		id = undefined,
		class: className = ''
	}: Props = $props();

	let announcedText = $state('');
	let armed = $state(false);

	const controller = createLiveStatusController({
		onUpdate: (nextText) => {
			announcedText = nextText;
		}
	});

	const resolvedClass = $derived(
		[srOnly ? 'sr-only' : '', className].filter(Boolean).join(' ') || undefined
	);

	onMount(() => {
		let cancelled = false;
		void tick().then(() => {
			if (cancelled) return;
			controller.arm(message, announceKey);
			armed = true;
		});
		return () => {
			cancelled = true;
			controller.destroy();
		};
	});

	onDestroy(() => {
		controller.destroy();
	});

	$effect(() => {
		const nextMessage = message;
		const nextKey = announceKey;
		const nextDelay = debounceMs;
		if (!armed) return;
		controller.update(nextMessage, nextKey, nextDelay);
	});
</script>

{#if as === 'span'}
	<span
		{id}
		class={resolvedClass}
		role="status"
		aria-live="polite"
		aria-atomic={atomic ? 'true' : 'false'}
		aria-busy={busy ? 'true' : undefined}>{announcedText}</span
	>
{:else if as === 'div'}
	<div
		{id}
		class={resolvedClass}
		role="status"
		aria-live="polite"
		aria-atomic={atomic ? 'true' : 'false'}
		aria-busy={busy ? 'true' : undefined}
	>
		{announcedText}
	</div>
{:else}
	<p
		{id}
		class={resolvedClass}
		role="status"
		aria-live="polite"
		aria-atomic={atomic ? 'true' : 'false'}
		aria-busy={busy ? 'true' : undefined}
	>
		{announcedText}
	</p>
{/if}
