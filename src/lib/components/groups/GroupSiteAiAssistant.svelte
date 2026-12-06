<script>
	import IconSparkles from '@lucide/svelte/icons/sparkles';
	import { getAssistantContext } from '#lib/ai/assistantContext.svelte.js';

	const assistantContext = getAssistantContext();
	/** @type {HTMLButtonElement | null} */
	let openBtnEl = $state(null);

	function openSiteAssistant() {
		assistantContext.open({
			mode: 'page',
			triggerEl: openBtnEl
		});
	}
</script>

<button
	bind:this={openBtnEl}
	type="button"
	class="btn btn-sm preset-filled-secondary-500 min-h-11 shrink-0 gap-2"
	onclick={openSiteAssistant}
>
	<IconSparkles class="h-4 w-4" />
	<span>Website AI</span>
</button>
