<script lang="ts">
	import { onDestroy, type Component } from 'svelte';
	import IconCheck from '@lucide/svelte/icons/check';
	import IconCircleAlert from '@lucide/svelte/icons/circle-alert';
	import IconCopy from '@lucide/svelte/icons/copy';
	import LiveStatusRegion from '#lib/components/ui/LiveStatusRegion.svelte';
	import { formatCopyButtonSrSuffix } from '#lib/ui/liveStatus';

	type Props = {
		value?: string | (() => string);
		label?: string;
		copiedLabel?: string;
		errorLabel?: string;
		successMessage?: string;
		errorMessage?: string;
		resetDelayMs?: number;
		debounceMs?: number;
		disabled?: boolean;
		showIcon?: boolean;
		icon?: Component<Record<string, unknown>> | null;
		iconClass?: string;
		ariaLabel?: string;
		stopPropagation?: boolean;
		class?: string;
		onCopy?: (copiedValue: string) => void;
		onError?: (error: unknown) => void;
	};

	let {
		value = '',
		label = 'Copy',
		copiedLabel = 'Copied!',
		errorLabel = 'Copy failed',
		successMessage = '',
		errorMessage = 'Unable to copy to clipboard.',
		resetDelayMs = 1800,
		debounceMs = 0,
		disabled = false,
		showIcon = true,
		icon = undefined,
		iconClass = 'h-4 w-4',
		ariaLabel = undefined,
		stopPropagation = false,
		class: className = 'btn btn-sm preset-tonal-surface gap-1.5',
		onCopy = undefined,
		onError = undefined
	}: Props = $props();

	let copyState = $state<'idle' | 'copied' | 'error'>('idle');
	let statusMessage = $state('');
	let statusSeq = $state(0);
	let resetTimer: ReturnType<typeof setTimeout> | null = null;

	const IdleIcon = $derived(icon === undefined ? IconCopy : icon);
	const activeVisibleLabel = $derived(
		copyState === 'copied' ? copiedLabel : copyState === 'error' ? errorLabel : label
	);
	const hasVisibleLabel = $derived(Boolean(String(activeVisibleLabel ?? '').trim()));
	const srOnlySuffix = $derived(
		formatCopyButtonSrSuffix({
			copyState,
			label,
			copiedLabel,
			errorLabel,
			ariaLabel
		})
	);
	const resolvedSuccessMessage = $derived.by(() => {
		if (successMessage) return successMessage;
		const cleanLabel = String(label || 'Text').trim();
		if (/^copy\b/i.test(cleanLabel)) {
			const subject = cleanLabel.replace(/^copy\s*/i, '').trim();
			return subject ? `Copied ${subject} to clipboard.` : 'Copied to clipboard. Ready to paste.';
		}
		return `${cleanLabel} copied to clipboard.`;
	});

	function clearResetTimer() {
		if (resetTimer !== null) {
			clearTimeout(resetTimer);
			resetTimer = null;
		}
	}

	function scheduleStateReset() {
		clearResetTimer();
		const delay = Math.max(300, Number(resetDelayMs) || 1800);
		resetTimer = setTimeout(() => {
			resetTimer = null;
			copyState = 'idle';
		}, delay);
	}

	async function handleClick(event: MouseEvent) {
		if (stopPropagation) {
			event.stopPropagation();
		}
		if (disabled) return;

		const resolved = typeof value === 'function' ? value() : value;
		const textToCopy = String(resolved ?? '');
		if (!textToCopy) {
			copyState = 'error';
			statusMessage = errorMessage;
			statusSeq += 1;
			scheduleStateReset();
			return;
		}

		try {
			if (!navigator?.clipboard?.writeText) {
				throw new Error('Clipboard unavailable');
			}
			await navigator.clipboard.writeText(textToCopy);
			copyState = 'copied';
			statusMessage = resolvedSuccessMessage;
			statusSeq += 1;
			scheduleStateReset();
			onCopy?.(textToCopy);
		} catch (cause) {
			copyState = 'error';
			statusMessage = errorMessage;
			statusSeq += 1;
			scheduleStateReset();
			onError?.(cause);
		}
	}

	onDestroy(() => {
		clearResetTimer();
	});
</script>

<button
	type="button"
	class={className}
	{disabled}
	aria-label={hasVisibleLabel ? undefined : ariaLabel}
	data-copy-state={copyState}
	onclick={handleClick}
>
	{#if showIcon}
		{#if copyState === 'copied'}
			<IconCheck class={iconClass} aria-hidden="true" />
		{:else if copyState === 'error'}
			<IconCircleAlert class={iconClass} aria-hidden="true" />
		{:else if IdleIcon}
			<IdleIcon class={iconClass} aria-hidden="true" />
		{/if}
	{/if}
	{#if hasVisibleLabel}
		<span
			>{activeVisibleLabel}{#if srOnlySuffix}<span class="sr-only">{srOnlySuffix}</span>{/if}</span
		>
	{/if}
</button>
<LiveStatusRegion as="span" message={statusMessage} announceKey={statusSeq} {debounceMs} />
