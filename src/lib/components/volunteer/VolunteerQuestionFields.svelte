<script>
	import { renderMarkdown } from '#lib/markdown';

	/**
	 * @type {{
	 *   questions?: any[],
	 *   values?: Record<string, any>,
	 *   errors?: Record<string, any>,
	 *   onChange?: (id: any, value: any) => any
	 * }}
	 */
	let { questions = [], values = {}, errors = {}, onChange = () => {} } = $props();

	/**
	 * @param {any} questionId
	 */
	function getValue(questionId) {
		return values?.[questionId];
	}

	/**
	 * @param {any} question
	 * @param {any} event
	 */
	function handleTextChange(question, event) {
		onChange(question.id, event.currentTarget.value);
	}

	/**
	 * @param {any} question
	 * @param {any} event
	 */
	function handleNumberChange(question, event) {
		const raw = event.currentTarget.value;
		if (raw === '') {
			onChange(question.id, '');
			return;
		}
		const parsed = Number(raw);
		onChange(question.id, Number.isNaN(parsed) ? raw : parsed);
	}

	/**
	 * @param {any} question
	 * @param {any} event
	 */
	function handleCheckboxChange(question, event) {
		onChange(question.id, event.currentTarget.checked);
	}

	/**
	 * @param {any} question
	 * @param {any} event
	 */
	function handleSelectChange(question, event) {
		onChange(question.id, event.currentTarget.value);
	}

	/**
	 * @param {any} question
	 * @param {any} option
	 * @param {any} event
	 */
	function handleMultiSelectChange(question, option, event) {
		const current = Array.isArray(values?.[question.id]) ? [...values[question.id]] : [];
		if (event.currentTarget.checked) {
			if (!current.includes(option)) current.push(option);
		} else {
			const idx = current.indexOf(option);
			if (idx !== -1) current.splice(idx, 1);
		}
		onChange(question.id, current);
	}

	/**
	 * @param {any} question
	 */
	function optionsFor(question) {
		if (!question?.options) return [];
		if (Array.isArray(question.options)) return question.options;
		try {
			const parsed = JSON.parse(question.options);
			return Array.isArray(parsed) ? parsed : [];
		} catch {
			return [];
		}
	}

	/**
	 * @param {any} question
	 */
	function inputType(question) {
		switch (question.field_type) {
			case 'email':
				return 'email';
			case 'phone':
				return 'tel';
			case 'url':
				return 'url';
			case 'number':
				return 'number';
			default:
				return 'text';
		}
	}
</script>

<div class="flex flex-col gap-5 [color-scheme:dark]">
	{#each questions as question (question.id)}
		{@const questionInputId = `question-input-${question.id}`}
		{@const questionErrorId = `question-error-${question.id}`}
		{@const questionPromptId = `question-prompt-${question.id}`}
		{@const questionAgreementId = `question-agreement-${question.id}`}
		{@const questionError = errors?.[question.id]}
		{#if question.field_type === 'multiselect'}
			<fieldset
				id={questionInputId}
				aria-describedby={questionError ? questionErrorId : undefined}
				class="m-0 min-w-0 border-0 p-0"
			>
				<legend
					class="text-surface-50 mb-2 block p-0 text-xs font-bold tracking-[0.18em] uppercase"
				>
					<span class="flex items-center gap-2">
						{question.label}
						{#if question.is_required}
							<span
								class="bg-primary-500 text-surface-950 px-2 py-0.5 text-[10px] font-black uppercase"
							>
								Required
							</span>
						{/if}
					</span>
				</legend>

				<div class="flex flex-col gap-2">
					{#if question.help_text}
						<div
							class="text-xs opacity-85 [&_a]:inline-block [&_a]:min-h-6 [&_a]:min-w-6 [&_a]:py-0.5 [&_a]:wrap-anywhere [&_a]:pointer-coarse:inline-flex [&_a]:pointer-coarse:min-h-11 [&_a]:pointer-coarse:min-w-11 [&_a]:pointer-coarse:items-center"
							data-prose-links
						>
							{@html renderMarkdown(question.help_text)}
						</div>
					{/if}

					<div
						class="border-surface-950 bg-surface-950 text-surface-50 flex flex-col gap-3 border-[3px] p-4"
					>
						{#each optionsFor(question) as option (option)}
							<label
								class="flex min-h-11 cursor-pointer items-center gap-3 py-2.5 text-base font-medium"
							>
								<input
									type="checkbox"
									class="checkbox h-6 w-6 shrink-0"
									aria-invalid={Boolean(questionError) || undefined}
									aria-describedby={questionError ? questionErrorId : undefined}
									checked={Array.isArray(getValue(question.id)) &&
										getValue(question.id).includes(option)}
									onchange={(event) => handleMultiSelectChange(question, option, event)}
								/>
								<span class="min-w-0 wrap-anywhere">{option}</span>
							</label>
						{/each}
					</div>

					{#if questionError}
						<p
							id={questionErrorId}
							role="alert"
							class="bg-tertiary-500 text-surface-950 m-0 px-3 py-1.5 text-xs font-black uppercase"
						>
							{questionError}
						</p>
					{/if}
				</div>
			</fieldset>
		{:else}
			<div class="flex flex-col gap-2">
				{#if question.field_type === 'checkbox'}
					<p
						id={questionPromptId}
						class="text-surface-50 m-0 block text-xs font-bold tracking-[0.18em] uppercase"
					>
						<span class="flex items-center gap-2">
							{question.label}
							{#if question.is_required}
								<span
									class="bg-primary-500 text-surface-950 px-2 py-0.5 text-[10px] font-black uppercase"
								>
									Required
								</span>
							{/if}
						</span>
					</p>
				{:else}
					<label
						class="text-surface-50 block text-xs font-bold tracking-[0.18em] uppercase"
						for={questionInputId}
					>
						<span class="flex items-center gap-2">
							{question.label}
							{#if question.is_required}
								<span
									class="bg-primary-500 text-surface-950 px-2 py-0.5 text-[10px] font-black uppercase"
								>
									Required
								</span>
							{/if}
						</span>
					</label>
				{/if}

				{#if question.help_text}
					<div
						class="text-xs opacity-85 [&_a]:inline-block [&_a]:min-h-6 [&_a]:min-w-6 [&_a]:py-0.5 [&_a]:wrap-anywhere [&_a]:pointer-coarse:inline-flex [&_a]:pointer-coarse:min-h-11 [&_a]:pointer-coarse:min-w-11 [&_a]:pointer-coarse:items-center"
						data-prose-links
					>
						{@html renderMarkdown(question.help_text)}
					</div>
				{/if}

				{#if question.field_type === 'textarea'}
					<textarea
						id={questionInputId}
						aria-invalid={Boolean(questionError) || undefined}
						aria-describedby={questionError ? questionErrorId : undefined}
						class="border-surface-950 bg-surface-950 text-surface-50 focus-visible:outline-primary-500 min-h-[120px] border-[3px] px-4 py-3 text-base font-medium focus-visible:outline-2 focus-visible:outline-offset-[-2px]"
						value={getValue(question.id) ?? ''}
						oninput={(event) => handleTextChange(question, event)}></textarea>
				{:else if question.field_type === 'select'}
					<select
						id={questionInputId}
						aria-invalid={Boolean(questionError) || undefined}
						aria-describedby={questionError ? questionErrorId : undefined}
						class="border-surface-950 bg-surface-950 text-surface-50 focus-visible:outline-primary-500 min-h-11 w-full max-w-full min-w-0 border-[3px] px-4 py-3 text-base font-medium focus-visible:outline-2 focus-visible:outline-offset-[-2px]"
						onchange={(event) => handleSelectChange(question, event)}
						value={getValue(question.id) ?? ''}
					>
						<option value="">Select an option</option>
						{#each optionsFor(question) as option (option)}
							<option value={option}>{option}</option>
						{/each}
					</select>
				{:else if question.field_type === 'checkbox'}
					<label
						class="border-surface-950 bg-surface-950 text-surface-50 flex min-h-11 cursor-pointer items-center gap-3 border-[3px] px-4 py-2.5 text-base font-medium"
					>
						<input
							id={questionInputId}
							type="checkbox"
							class="checkbox h-6 w-6 shrink-0"
							aria-labelledby={`${questionPromptId} ${questionAgreementId}`}
							aria-invalid={Boolean(questionError) || undefined}
							aria-describedby={questionError ? questionErrorId : undefined}
							checked={Boolean(getValue(question.id))}
							onchange={(event) => handleCheckboxChange(question, event)}
						/>
						<span id={questionAgreementId} class="min-w-0 wrap-anywhere">
							{question.help_text ? 'I agree' : 'Yes'}
						</span>
					</label>
				{:else if question.field_type === 'number'}
					<input
						id={questionInputId}
						type="number"
						aria-invalid={Boolean(questionError) || undefined}
						aria-describedby={questionError ? questionErrorId : undefined}
						class="border-surface-950 bg-surface-950 text-surface-50 focus-visible:outline-primary-500 min-h-11 border-[3px] px-4 py-3 text-base font-medium focus-visible:outline-2 focus-visible:outline-offset-[-2px]"
						value={getValue(question.id) ?? ''}
						oninput={(event) => handleNumberChange(question, event)}
					/>
				{:else}
					<input
						id={questionInputId}
						type={inputType(question)}
						aria-invalid={Boolean(questionError) || undefined}
						aria-describedby={questionError ? questionErrorId : undefined}
						class="border-surface-950 bg-surface-950 text-surface-50 focus-visible:outline-primary-500 min-h-11 border-[3px] px-4 py-3 text-base font-medium focus-visible:outline-2 focus-visible:outline-offset-[-2px]"
						value={getValue(question.id) ?? ''}
						oninput={(event) => handleTextChange(question, event)}
					/>
				{/if}

				{#if questionError}
					<p
						id={questionErrorId}
						role="alert"
						class="bg-tertiary-500 text-surface-950 m-0 px-3 py-1.5 text-xs font-black uppercase"
					>
						{questionError}
					</p>
				{/if}
			</div>
		{/if}
	{/each}
</div>
