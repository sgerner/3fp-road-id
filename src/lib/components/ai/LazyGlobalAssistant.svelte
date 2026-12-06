<script>
	import IconSparkles from '@lucide/svelte/icons/sparkles';
	import { getAssistantContext } from '#lib/ai/assistantContext.svelte.js';
	import { getAssistantTriggerSuffix } from '#lib/ai/assistantHelpers.js';

	let { userId = null, pathname = '/' } = $props();
	const assistantContext = getAssistantContext();
	/** @type {import('svelte').Component<any> | null} */
	let assistantComponent = $state(null);
	let loading = $state(false);
	/** @type {HTMLButtonElement | null} */
	let triggerBtnEl = $state(null);

	const buttonBadge = $derived(assistantContext.activeModeMeta?.buttonBadge || 'AI');
	const triggerSuffix = $derived(getAssistantTriggerSuffix(assistantContext.activeModeMeta));

	async function ensureAssistantLoaded() {
		if (assistantComponent || loading) return;
		loading = true;
		try {
			assistantComponent = (await import('#lib/components/ai/GlobalAssistant.svelte')).default;
		} finally {
			loading = false;
		}
	}

	function handleTriggerClick() {
		assistantContext.open({
			mode: assistantContext.hasPageMode ? 'page' : 'discover',
			triggerEl: triggerBtnEl
		});
		void ensureAssistantLoaded();
	}

	$effect(() => {
		if (assistantContext.requestedOpen && !assistantComponent && !loading) {
			void ensureAssistantLoaded();
		}
	});
</script>

{#if assistantComponent}
	{@const Assistant = assistantComponent}
	<Assistant {userId} {pathname} initialOpen={true} />
{:else}
	<div class="assistant-lane-root relative">
		<button
			bind:this={triggerBtnEl}
			type="button"
			class="group border-primary-500 bg-surface-950 text-surface-50 hover:bg-primary-500 hover:text-surface-950 inline-flex h-9 min-h-9 min-w-9 items-center justify-center gap-1.5 rounded-none border-2 px-2.5 text-xs font-black tracking-[0.16em] uppercase shadow-none transition-colors disabled:opacity-60 sm:px-3 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
			onclick={handleTriggerClick}
			disabled={loading}
		>
			<IconSparkles
				class="text-primary-500 group-hover:text-surface-950 h-3.5 w-3.5 shrink-0"
				aria-hidden="true"
			/>
			<span class="text-[11px] font-black tracking-[0.16em] uppercase sm:text-xs"
				>{buttonBadge}</span
			>
			<span class="sr-only">{triggerSuffix}</span>
		</button>
	</div>
{/if}
