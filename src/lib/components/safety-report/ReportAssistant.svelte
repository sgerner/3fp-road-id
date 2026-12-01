<script>
	import { getAssistantContext } from '#lib/ai/assistantContext.svelte.js';
	import {
		buildSafetyReportPrompts,
		normalizeReportTopicLabel,
		tokenizeReportCitations
	} from '#lib/ai/assistantHelpers.js';

	/** @type {{ report: Record<string, any>, initialQuestion?: string, activeView?: string, currentTopic?: string, answer?: string, onNavigate?: (target: string) => void, onCitationSelect?: ((target: string) => void) | null }} */
	let {
		report,
		initialQuestion = '',
		activeView = 'Read Report',
		currentTopic = '',
		answer = '',
		onNavigate = undefined,
		onCitationSelect = null
	} = $props();

	const assistantContext = getAssistantContext();
	/** @type {HTMLButtonElement | null} */
	let openBtnEl = $state(null);

	const validRecordIds = $derived(
		(report?.sources ?? [])
			.map((source) => String(source?.record || source?.id || ''))
			.filter(Boolean)
	);
	const answerSegments = $derived(tokenizeReportCitations(answer, validRecordIds));

	/**
	 * @param {string} targetId
	 * @param {MouseEvent | null} [event]
	 */
	export function openTarget(targetId, event = null) {
		event?.preventDefault();
		const cleanId = String(targetId || '')
			.replace(/^#/, '')
			.trim();
		if (!cleanId) return;
		const handler = onCitationSelect ?? onNavigate;
		if (typeof handler === 'function') {
			handler(cleanId);
		}
	}

	const topicLabel = $derived(normalizeReportTopicLabel(currentTopic));
	const prompts = $derived(buildSafetyReportPrompts(topicLabel, activeView));
	const dispatchTopic = $derived(
		topicLabel || (activeView && activeView !== 'Read Report' ? activeView : '')
	);
	const contextSubtitle = $derived(
		topicLabel
			? `Research review · ${activeView && activeView !== 'Read Report' && topicLabel !== activeView ? `${activeView} · ` : ''}${topicLabel}`
			: activeView && activeView !== 'Read Report'
				? `Research review · ${activeView} (68 sources)`
				: 'Grounded in Safer Cycling, Better Messages (68 sources)'
	);

	$effect(() => {
		return assistantContext.register(() => ({
			mode: 'safety-report',
			topic: dispatchTopic,
			subtitle: contextSubtitle,
			starterPrompts: prompts,
			report,
			onCitationSelect: (targetId) => openTarget(targetId)
		}));
	});

	/**
	 * Ask from another report control, such as the encounter lab or campaign planner.
	 * @param {string} [question]
	 * @param {HTMLElement | null} [triggerEl]
	 */
	export async function ask(question, triggerEl = null) {
		const trimmed = typeof question === 'string' ? question.trim().slice(0, 1200) : '';
		assistantContext.open({
			mode: 'page',
			prompt: trimmed,
			submit: Boolean(trimmed),
			topic: dispatchTopic,
			triggerEl: triggerEl ?? openBtnEl
		});
	}

	/** @param {HTMLElement | null} [triggerEl] */
	export function openReportAssistant(triggerEl = null) {
		assistantContext.open({
			mode: 'page',
			prompt: initialQuestion ? String(initialQuestion).trim().slice(0, 1200) : '',
			submit: false,
			topic: dispatchTopic,
			triggerEl: triggerEl ?? openBtnEl
		});
	}
</script>

<div class="assistant">
	<div class="assistant-header">
		<div class="intro">
			<p class="eyebrow">
				{`ASK THE REPORT · ${activeView}${topicLabel && topicLabel !== activeView ? ` · ${topicLabel}` : ''}`}
			</p>
			<h2>Ask the report</h2>
			<p>
				Open the 3FP Assistant in research mode for source-linked answers across all 68 cited
				studies and chapters.
			</p>
		</div>
		<button
			bind:this={openBtnEl}
			type="button"
			class="open-btn"
			onclick={() => openReportAssistant(openBtnEl)}
		>
			Open report assistant ↗
		</button>
	</div>
	<div class="suggestions" aria-label="Suggested questions">
		{#each prompts as prompt (prompt)}
			<button type="button" onclick={(event) => ask(prompt, event.currentTarget)}>{prompt}</button>
		{/each}
	</div>
	{#if answerSegments.length}
		<p class="answer-preview">
			{#each answerSegments as segment}
				{#if segment.type === 'citation'}
					<a
						href={`#${segment.targetId}`}
						class="citation-chip"
						onclick={(event) => openTarget(segment.targetId, event)}>{segment.label}</a
					>
				{:else}{segment.value}{/if}
			{/each}
		</p>
	{/if}
</div>

<style>
	h2 {
		color: var(--ink, light-dark(var(--color-secondary-950), var(--color-surface-50))) !important;
	}
	.assistant {
		--ra-ink: var(--ink, light-dark(var(--color-secondary-950), var(--color-surface-50)));
		--ra-pink: var(--pink, light-dark(var(--color-tertiary-700), var(--color-tertiary-300)));
		--ra-border: var(
			--report-border,
			light-dark(var(--color-secondary-400), var(--color-surface-400))
		);
		--ra-paper: var(--report-paper, light-dark(var(--color-surface-50), var(--color-surface-950)));
		--ra-soft: var(
			--report-soft,
			light-dark(
				color-mix(in srgb, var(--color-secondary-50) 24%, var(--color-surface-50)),
				var(--color-surface-900)
			)
		);
		background: var(--ra-paper);
		border: 2px solid var(--ra-ink);
		border-top: 5px solid var(--ra-pink);
		border-radius: 0;
		color: var(--ra-ink);
		padding: clamp(1.2rem, 3vw, 2rem);
	}
	.assistant-header {
		display: flex;
		flex-wrap: wrap;
		align-items: flex-start;
		justify-content: space-between;
		gap: 1rem;
	}
	.intro {
		max-width: 44rem;
	}
	.intro h2 {
		font-size: clamp(1.7rem, 3vw, 2.3rem);
		line-height: 1.1;
		margin: 0.25rem 0 0.55rem;
		text-transform: none;
	}
	.intro p {
		line-height: 1.6;
		margin: 0;
	}
	.eyebrow {
		color: var(--ra-pink);
		font-size: 0.78rem;
		font-weight: 800;
		letter-spacing: 0.08em;
		text-transform: uppercase;
	}
	.open-btn {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		box-sizing: border-box;
		min-height: 44px;
		background: var(--color-secondary-950);
		border: 2px solid var(--ra-ink);
		border-radius: 0;
		color: var(--color-primary-500);
		cursor: pointer;
		font: inherit;
		font-size: 0.9rem;
		font-weight: 800;
		padding: 0.7rem 1.15rem;
		text-transform: uppercase;
		letter-spacing: 0.06em;
	}
	.open-btn:hover {
		background: var(--color-primary-500);
		border-color: var(--ra-ink);
		color: var(--color-secondary-950);
	}
	.suggestions {
		display: flex;
		flex-wrap: wrap;
		gap: 0.5rem;
		margin-top: 1.25rem;
	}
	.suggestions button {
		display: inline-flex;
		align-items: center;
		box-sizing: border-box;
		min-height: 44px;
		background: var(--ra-soft);
		border: 2px solid var(--ra-border);
		border-radius: 0;
		color: var(--ra-ink);
		cursor: pointer;
		font: inherit;
		font-size: 0.88rem;
		font-weight: 700;
		padding: 0.55rem 0.85rem;
		text-align: left;
	}
	.suggestions button:hover {
		background: var(--color-primary-500);
		border-color: var(--ra-ink);
		color: var(--color-primary-contrast-500);
	}
	.answer-preview {
		border-top: 2px solid var(--ra-border);
		line-height: 1.65;
		margin: 1.25rem 0 0;
		padding-top: 1rem;
		white-space: pre-line;
	}
	.citation-chip {
		background: var(--color-primary-500);
		border: 1px solid var(--ra-ink);
		color: var(--color-secondary-950);
		display: inline-flex;
		font-size: 0.75rem;
		font-weight: 900;
		line-height: 1.2;
		margin: 0 0.15rem;
		padding: 0.1rem 0.4rem;
		text-decoration: none;
		text-transform: uppercase;
	}
	.citation-chip:hover {
		background: var(--ra-pink);
		color: var(--color-surface-50);
	}
	button:focus-visible,
	.citation-chip:focus-visible {
		outline: 3px solid var(--ra-pink);
		outline-offset: 3px;
	}
</style>
