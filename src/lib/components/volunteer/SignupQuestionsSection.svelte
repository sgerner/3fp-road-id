<script>
	import IconPlus from '@lucide/svelte/icons/plus';
	import IconTrash from '@lucide/svelte/icons/trash';
	import Toggle from '#lib/components/ui/Toggle.svelte';
	import { tick } from 'svelte';
	import { slide } from 'svelte/transition';

	/**
	 * @type {{
	 *   customQuestions?: any[],
	 *   opportunities?: any[],
	 *   fieldTypeOptions?: any[],
	 *   showHeader?: boolean,
	 *   onAddQuestion?: () => any,
	 *   onRemoveQuestion?: (id: any) => any,
	 *   onUpdateQuestion?: (id: any, patch: Record<string, any>) => any
	 * }}
	 */
	let {
		customQuestions = [],
		opportunities = [],
		fieldTypeOptions = [],
		showHeader = false,
		onAddQuestion = () => {},
		onRemoveQuestion = () => {},
		onUpdateQuestion = () => {}
	} = $props();

	const OPTION_FIELD_TYPES = new Set(['select', 'multiselect', 'checkbox']);

	const supportsOptionField = (type) => OPTION_FIELD_TYPES.has(type);

	function parseOptions(raw) {
		return (raw || '')
			.split(/\r?\n/)
			.map((value) => value.trim())
			.filter(Boolean);
	}

	function addOption(question) {
		const draft = question?.optionDraft?.trim();
		if (!draft) return;
		const existing = parseOptions(question.optionsRaw);
		if (existing.includes(draft)) {
			onUpdateQuestion(question.id, { optionDraft: '' });
			return;
		}
		const next = [...existing, draft];
		onUpdateQuestion(question.id, {
			optionsRaw: next.join('\n'),
			optionDraft: ''
		});
	}

	/** @type {Map<string, HTMLButtonElement>} */
	const questionRemoveButtonEls = new Map();
	/** @type {Map<string, HTMLButtonElement>} */
	const optionRemoveButtonEls = new Map();
	/** @type {Map<string, HTMLInputElement>} */
	const optionDraftInputEls = new Map();
	/** @type {HTMLButtonElement | null} */
	let headerAddQuestionButtonEl = $state(null);
	/** @type {HTMLButtonElement | null} */
	let footerAddQuestionButtonEl = $state(null);

	/**
	 * @template {HTMLElement} T
	 * @param {Map<string, T>} map
	 */
	function createElementRegistrar(map) {
		/**
		 * @param {T} node
		 * @param {any} key
		 */
		return function registerElement(node, key) {
			let currentKey = String(key);
			map.set(currentKey, node);
			return {
				/** @param {any} nextKey */
				update(nextKey) {
					const resolvedKey = String(nextKey);
					if (resolvedKey !== currentKey) {
						if (map.get(currentKey) === node) {
							map.delete(currentKey);
						}
						currentKey = resolvedKey;
						map.set(currentKey, node);
					}
				},
				destroy() {
					if (map.get(currentKey) === node) {
						map.delete(currentKey);
					}
				}
			};
		};
	}

	const registerQuestionRemoveButton = createElementRegistrar(questionRemoveButtonEls);
	const registerOptionRemoveButton = createElementRegistrar(optionRemoveButtonEls);
	const registerOptionDraftInput = createElementRegistrar(optionDraftInputEls);

	/**
	 * @param {any} questionId
	 */
	async function handleRemoveQuestion(questionId) {
		const previousIds = (customQuestions ?? []).map((entry) => String(entry.id));
		const removedKey = String(questionId);
		const removedIndex = previousIds.indexOf(removedKey);

		await onRemoveQuestion(questionId);
		await tick();

		const remainingIds = (customQuestions ?? []).map((entry) => String(entry.id));
		if (remainingIds.includes(removedKey)) {
			return;
		}

		if (remainingIds.length > 0) {
			const nextIndex = removedIndex >= 0 ? Math.min(removedIndex, remainingIds.length - 1) : 0;
			const targetBtn = questionRemoveButtonEls.get(remainingIds[nextIndex]);
			if (targetBtn?.isConnected) {
				targetBtn.focus({ preventScroll: true });
				return;
			}
		}

		const addQuestionBtn = headerAddQuestionButtonEl?.isConnected
			? headerAddQuestionButtonEl
			: footerAddQuestionButtonEl;
		if (addQuestionBtn?.isConnected) {
			addQuestionBtn.focus({ preventScroll: true });
		}
	}

	async function removeOption(question, value) {
		const questionKey = String(question.id);
		const previousOptions = parseOptions(question.optionsRaw);
		const removedIndex = previousOptions.indexOf(value);
		const next = previousOptions.filter((option) => option !== value);

		await onUpdateQuestion(question.id, { optionsRaw: next.join('\n') });
		await tick();

		const currentQuestion = (customQuestions ?? []).find(
			(entry) => String(entry.id) === questionKey
		);
		if (!currentQuestion) {
			return;
		}

		const remainingOptions = parseOptions(currentQuestion.optionsRaw);
		if (remainingOptions.includes(value)) {
			return;
		}

		if (remainingOptions.length > 0) {
			const nextIndex = removedIndex >= 0 ? Math.min(removedIndex, remainingOptions.length - 1) : 0;
			const targetBtn = optionRemoveButtonEls.get(`${questionKey}:${remainingOptions[nextIndex]}`);
			if (targetBtn?.isConnected) {
				targetBtn.focus({ preventScroll: true });
				return;
			}
		}

		const draftInput = optionDraftInputEls.get(questionKey);
		if (draftInput?.isConnected) {
			draftInput.focus({ preventScroll: true });
		}
	}
</script>

<div class="min-w-0 space-y-4">
	{#if showHeader}
		<div class="card preset-tonal-tertiary flex items-center justify-between px-4 py-2">
			<h2 class="!text-left text-lg font-bold">Signup questions</h2>
			<button
				type="button"
				bind:this={headerAddQuestionButtonEl}
				onclick={onAddQuestion}
				class="btn btn-sm preset-tonal-primary flex min-h-11 items-center gap-2"
			>
				<IconPlus class="h-3.5 w-3.5" />
				<span>Add question</span>
			</button>
		</div>
	{/if}

	{#if customQuestions.length === 0}
		<p class="text-surface-600-400 text-sm" transition:slide>
			Collect extra details like T-shirt size, certifications, or emergency contacts when volunteers
			sign up.
		</p>
	{:else}
		<div class="min-w-0 space-y-4">
			{#each customQuestions as question, idx (question.id)}
				<div class="card border-surface-500/15 bg-surface-200-800/20 min-w-0 border p-4 sm:p-5">
					<div class="mb-4 flex items-center justify-between gap-2">
						<h3 id={`question-heading-${question.id}`} class="text-base font-bold">
							Question {idx + 1}
						</h3>
						<button
							type="button"
							use:registerQuestionRemoveButton={question.id}
							class="btn btn-sm preset-tonal-error flex min-h-11 min-w-11 items-center justify-center gap-2"
							onclick={() => handleRemoveQuestion(question.id)}
						>
							<IconTrash class="h-4 w-4" aria-hidden="true" />
							<span class="max-sm:sr-only">Remove</span>
							<span class="sr-only"> question {idx + 1}</span>
						</button>
					</div>
					<div class="grid min-w-0 grid-cols-1 gap-4 md:grid-cols-2">
						<div class="flex min-w-0 flex-col gap-1.5 md:col-span-2">
							<label
								class="text-surface-800-200 text-sm font-medium"
								for={`question-label-${question.id}`}>Label *</label
							>
							<input
								id={`question-label-${question.id}`}
								class="input preset-tonal-surface min-h-11 w-full max-w-full min-w-0 px-4 py-2"
								value={question.label}
								oninput={(e) => onUpdateQuestion(question.id, { label: e.currentTarget.value })}
								placeholder="e.g. Any dietary restrictions or T-shirt size?"
							/>
						</div>
						<div class="flex min-w-0 flex-col gap-1.5">
							<label
								class="text-surface-800-200 text-sm font-medium"
								for={`question-type-${question.id}`}>Field type</label
							>
							<select
								id={`question-type-${question.id}`}
								class="select preset-tonal-surface min-h-11 w-full max-w-full min-w-0 px-4 py-2"
								value={question.fieldType}
								onchange={(e) =>
									onUpdateQuestion(question.id, { fieldType: e.currentTarget.value })}
							>
								{#each fieldTypeOptions as option (option)}
									<option value={option}>{option}</option>
								{/each}
							</select>
						</div>
						<div class="flex min-w-0 flex-col gap-1.5">
							<span
								id={`question-required-prompt-${question.id}`}
								class="text-surface-800-200 text-sm font-medium">Required?</span
							>
							<Toggle
								name={`question-required-${question.id}`}
								ariaLabelledby={`question-required-prompt-${question.id} question-required-label-${question.id} question-heading-${question.id}`}
								checked={question.isRequired}
								onChange={(v) => onUpdateQuestion(question.id, { isRequired: v })}
								class="min-h-11"
							>
								<span
									id={`question-required-label-${question.id}`}
									class="text-surface-800-200 text-sm">Required</span
								>
							</Toggle>
						</div>
						<div class="flex min-w-0 flex-col gap-1.5 md:col-span-2">
							<label
								class="text-surface-800-200 text-sm font-medium"
								for={`question-help-${question.id}`}>Help text</label
							>
							<textarea
								id={`question-help-${question.id}`}
								class="textarea preset-tonal-surface min-h-20 w-full max-w-full min-w-0 px-4 py-2"
								value={question.helpText}
								oninput={(e) => onUpdateQuestion(question.id, { helpText: e.currentTarget.value })}
								placeholder="Give volunteers context, links, or clarifications."></textarea>
						</div>
						{#if supportsOptionField(question.fieldType)}
							<div class="min-w-0 space-y-2 md:col-span-2">
								<div class="flex min-w-0 flex-col gap-1.5">
									<label
										class="text-surface-800-200 text-sm font-medium"
										for={`question-option-draft-${question.id}`}>Options</label
									>
									<div class="flex min-w-0 flex-col gap-2 py-1 md:flex-row md:items-center">
										<input
											id={`question-option-draft-${question.id}`}
											use:registerOptionDraftInput={question.id}
											class="input preset-tonal-surface min-h-11 w-full max-w-full min-w-0 px-4 py-2 md:w-64"
											value={question.optionDraft}
											oninput={(e) =>
												onUpdateQuestion(question.id, { optionDraft: e.currentTarget.value })}
											placeholder="Add a choice"
											onkeydown={(event) => {
												if (event.key === 'Enter') {
													event.preventDefault();
													addOption(question);
												}
											}}
										/>
										<button
											type="button"
											class="btn preset-tonal-surface flex min-h-11 items-center gap-2 md:w-auto"
											onclick={() => addOption(question)}
											disabled={!question.optionDraft?.trim()}
										>
											<IconPlus class="h-4 w-4" />
											<span>Add option</span>
										</button>
									</div>
								</div>
								{#if parseOptions(question.optionsRaw).length}
									<div class="flex flex-wrap gap-2 pt-2">
										{#each parseOptions(question.optionsRaw) as option (option)}
											<span
												class="bg-surface-200-800/40 text-surface-800-200 border-surface-500/15 inline-flex items-center gap-2 border py-1 pr-1 pl-3 text-sm font-medium"
											>
												{option}
												<button
													type="button"
													use:registerOptionRemoveButton={`${question.id}:${option}`}
													class="text-error-600-400 hover:text-error-500 grid size-11 shrink-0 place-items-center transition-colors"
													aria-label={`Remove option ${option}`}
													onclick={() => removeOption(question, option)}
												>
													<IconTrash class="h-3.5 w-3.5" />
												</button>
											</span>
										{/each}
									</div>
								{:else}
									<p class="text-surface-600-400 text-sm">
										Add at least one option for this field.
									</p>
								{/if}
							</div>
						{/if}
						<div class="flex min-w-0 flex-col gap-1.5 md:col-span-2">
							<label
								class="text-surface-800-200 text-sm font-medium"
								for={`question-role-${question.id}`}>Limit to role</label
							>
							<select
								id={`question-role-${question.id}`}
								class="select preset-tonal-surface min-h-11 w-full max-w-full min-w-0 px-4 py-2"
								value={question.opportunityId ?? ''}
								onchange={(e) =>
									onUpdateQuestion(question.id, { opportunityId: e.currentTarget.value })}
							>
								<option value="">Applies to all signups</option>
								{#each opportunities as opp (opp.id)}
									<option value={opp.id}>{opp.title || 'Unnamed role'}</option>
								{/each}
							</select>
						</div>
					</div>
				</div>
			{/each}
		</div>
	{/if}

	{#if !showHeader}
		<div class={customQuestions.length > 0 ? 'border-surface-500/15 border-t pt-4' : 'pt-1'}>
			<button
				type="button"
				bind:this={footerAddQuestionButtonEl}
				onclick={onAddQuestion}
				class="btn preset-tonal-surface min-h-11 gap-2 font-medium"
			>
				<IconPlus class="h-4 w-4" />
				<span>Add question</span>
			</button>
		</div>
	{/if}
</div>
