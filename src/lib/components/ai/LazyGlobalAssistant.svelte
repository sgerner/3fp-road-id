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
	<div class="assistant-lane-root md:fixed md:right-4 md:bottom-4 md:z-[80]">
		<button
			bind:this={triggerBtnEl}
			type="button"
			class="group border-surface-950-50/10 text-surface-950-50/60 hover:bg-surface-950-50/10 hover:text-surface-950-50 md:border-primary-500 md:bg-secondary-500 md:text-surface-50 md:hover:bg-primary-500 md:hover:text-surface-950 inline-flex h-9 items-center justify-center gap-1 rounded-lg border bg-transparent px-2 text-xs font-medium shadow-none transition-colors disabled:opacity-60 md:h-auto md:min-h-10 md:min-w-10 md:gap-1.5 md:rounded-none md:border-2 md:px-3 md:py-2 md:font-black md:tracking-[0.16em] md:uppercase pointer-coarse:min-h-11 pointer-coarse:min-w-11"
			onclick={handleTriggerClick}
			disabled={loading}
		>
			<IconSparkles
				class="md:text-primary-500 md:group-hover:text-surface-950 h-3.5 w-3.5 shrink-0 text-current"
				aria-hidden="true"
			/>
			<span
				class="text-[11px] font-medium tracking-wide uppercase md:text-xs md:font-black md:tracking-[0.16em]"
				>{buttonBadge}</span
			>
			<span class="sr-only">{triggerSuffix}</span>
		</button>
	</div>
{/if}
