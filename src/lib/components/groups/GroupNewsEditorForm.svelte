<script>
	import IconCheck from '@lucide/svelte/icons/check';
	import IconEye from '@lucide/svelte/icons/eye';
	import IconGlobe from '@lucide/svelte/icons/globe';
	import IconLock from '@lucide/svelte/icons/lock';
	import IconMail from '@lucide/svelte/icons/mail';
	import IconRefreshCw from '@lucide/svelte/icons/refresh-cw';
	import IconSave from '@lucide/svelte/icons/save';
	import IconSend from '@lucide/svelte/icons/send';
	import IconSparkles from '@lucide/svelte/icons/sparkles';
	import IconTrash2 from '@lucide/svelte/icons/trash';
	import IconUsers from '@lucide/svelte/icons/users';
	import { tick, untrack } from 'svelte';
	import { enhance } from '$app/forms';
	import { completeFormUpdate, replaceShallowQueryParam } from '#lib/client/navigation.js';
	import LearnEditor from '#lib/components/learn/LearnEditor.svelte';
	import ConfirmDialog from '#lib/components/ui/ConfirmDialog.svelte';
	import LiveStatusRegion from '#lib/components/ui/LiveStatusRegion.svelte';
	import { buildGroupNewsPreviewText } from '#lib/groups/newsPreview.js';

	/** @type {Record<string, any>} */
	let {
		group,
		values = {},
		error = '',
		isEditing = false,
		isPublished = false,
		memberEmailCount = 0,
		memberEmailCountsByStatus = {},
		emailAudienceStatusOptions = ['active', 'past_due', 'cancelled'],
		emailMembers = false,
		emailAudienceStatuses = ['active'],
		publicHref = '',
		resetHref = '',
		onDelete = null,
		onActionResult = null,
		onDirtyChange = null
	} = $props();

	const publishLabel = $derived(isPublished ? 'Update published post' : 'Publish update');
	const draftLabel = $derived(isPublished ? 'Unpublish to draft' : 'Save draft');
	const STYLE_OPTIONS = [
		{
			value: 'warm_community',
			label: 'Warm community',
			description: 'Friendly and polished. Good default for most member-facing updates.'
		},
		{
			value: 'quick_bulletin',
			label: 'Quick bulletin',
			description: 'Short, crisp, and factual. Best for route changes and practical notices.'
		},
		{
			value: 'energy_boost',
			label: 'Energy boost',
			description: 'More upbeat and lively for recaps, launches, and momentum-building posts.'
		},
		{
			value: 'action_focused',
			label: 'Action focused',
			description: 'Built around deadlines, next steps, and clear calls to action.'
		}
	];

	function normalizeStatuses(list) {
		return Array.isArray(list) && list.length ? [...new Set(list)] : ['active'];
	}

	function serializeDraftSnapshot({
		title = '',
		summary = '',
		bodyMarkdown = '',
		isPrivate = false,
		emailMembers: sendEmail = false,
		emailAudienceStatuses: statuses = ['active']
	}) {
		return JSON.stringify({
			title: String(title ?? ''),
			summary: String(summary ?? ''),
			bodyMarkdown: String(bodyMarkdown ?? ''),
			isPrivate: Boolean(isPrivate),
			emailMembers: Boolean(sendEmail),
			emailAudienceStatuses: [...normalizeStatuses(statuses)].sort()
		});
	}

	/** @type {any} */
	let titleEl = $state(null);
	/** @type {any} */
	let editorApi = $state(null);
	let aiOpen = $state(false);
	let aiStylePreset = $state('warm_community');
	let aiPrompt = $state('');
	let aiLoading = $state(false);
	let aiError = $state('');
	let aiStatus = $state('');
	/** @type {any[]} */
	let aiMessages = $state([]);
	let draftSessionKey = untrack(() => String(values.postId || 'new'));
	let pendingCreatedPostId = '';
	let savingIntent = $state('');
	let formTitle = $state(untrack(() => values.title || ''));
	let formSummary = $state(untrack(() => values.summary || ''));
	let formSlug = $state(untrack(() => values.slug || ''));
	let formBodyMarkdown = $state(untrack(() => values.bodyMarkdown || ''));
	let formIsPrivate = $state(untrack(() => Boolean(values.isPrivate)));
	let formEmailMembers = $state(untrack(() => Boolean(emailMembers)));
	let formEmailAudienceStatuses = $state(untrack(() => normalizeStatuses(emailAudienceStatuses)));
	let savedDraftSnapshot = $state(
		untrack(() =>
			serializeDraftSnapshot({
				title: values.title || '',
				summary: values.summary || '',
				bodyMarkdown: values.bodyMarkdown || '',
				isPrivate: Boolean(values.isPrivate),
				emailMembers: Boolean(emailMembers),
				emailAudienceStatuses
			})
		)
	);
	/** @type {any} */
	let aiMessagesEl = $state(null);
	let resetConfirmOpen = $state(false);
	/** @type {HTMLElement | null} */
	let resetConfirmReturnFocusEl = $state(null);

	const isSubmitting = $derived(Boolean(savingIntent));
	const isDirty = $derived(
		serializeDraftSnapshot({
			title: formTitle,
			summary: formSummary,
			bodyMarkdown: formBodyMarkdown,
			isPrivate: formIsPrivate,
			emailMembers: formEmailMembers,
			emailAudienceStatuses: formEmailAudienceStatuses
		}) !== savedDraftSnapshot
	);

	$effect(() => {
		onDirtyChange?.(isDirty && !isSubmitting);
	});

	const audienceMemberCount = $derived(
		formEmailAudienceStatuses.reduce(
			(total, status) =>
				total +
				Number(memberEmailCountsByStatus?.[status] ?? (status === 'active' ? memberEmailCount : 0)),
			0
		)
	);

	const selectedStyle = $derived(
		STYLE_OPTIONS.find((option) => option.value === aiStylePreset) ?? STYLE_OPTIONS[0]
	);

	function safeTrim(value) {
		if (value === null || value === undefined) return '';
		return String(value).trim();
	}

	const fallbackPreview = $derived(
		buildGroupNewsPreviewText({ summary: '', body_markdown: formBodyMarkdown })
	);

	function getCurrentDraftContext() {
		return {
			group: {
				name: group?.name || '',
				city: group?.city || '',
				state: group?.state || group?.state_region || '',
				description: group?.description || group?.short_description || ''
			},
			draft: {
				title: safeTrim(formTitle),
				summary: safeTrim(formSummary),
				body_markdown: safeTrim(editorApi?.getMarkdown?.() || formBodyMarkdown)
			}
		};
	}

	function safeParseJson(text) {
		if (!text) return null;
		const first = text.indexOf('{');
		const last = text.lastIndexOf('}');
		if (first === -1 || last === -1 || last <= first) return null;
		const candidate = text.slice(first, last + 1).trim();
		try {
			return JSON.parse(candidate);
		} catch {
			const cleaned = candidate.replace(/^```json\s*/i, '').replace(/```$/i, '');
			try {
				return JSON.parse(cleaned);
			} catch {
				return null;
			}
		}
	}

	function applyAiDraft(draft) {
		if (!draft || typeof draft !== 'object') return;
		if (safeTrim(draft.title)) {
			formTitle = safeTrim(draft.title);
		}
		if (Object.prototype.hasOwnProperty.call(draft, 'summary')) {
			formSummary = typeof draft.summary === 'string' ? draft.summary : '';
		}
		if (safeTrim(draft.body_markdown)) {
			formBodyMarkdown = draft.body_markdown;
			if (editorApi?.setMarkdown) {
				editorApi.setMarkdown(formBodyMarkdown);
			}
		}
	}

	function resetAiChat() {
		aiMessages = [];
		aiPrompt = '';
		aiError = '';
		aiStatus = '';
	}

	function performResetDraft() {
		formTitle = '';
		formSummary = '';
		formSlug = '';
		formBodyMarkdown = '';
		formIsPrivate = false;
		formEmailMembers = false;
		formEmailAudienceStatuses = ['active'];
		if (editorApi?.setMarkdown) {
			editorApi.setMarkdown('');
		}
		resetAiChat();
	}

	function handleResetDraft(event) {
		event.preventDefault();
		if (isDirty) {
			resetConfirmReturnFocusEl =
				event?.currentTarget instanceof HTMLElement
					? event.currentTarget
					: typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
						? document.activeElement
						: null;
			resetConfirmOpen = true;
			return;
		}
		performResetDraft();
	}

	async function scrollAiMessagesToBottom() {
		await tick();
		if (!aiMessagesEl) return;
		aiMessagesEl.scrollTop = aiMessagesEl.scrollHeight;
	}

	$effect(() => {
		const nextKey = String(values.postId || 'new');
		if (nextKey === draftSessionKey) {
			if (values.slug && values.slug !== formSlug) {
				formSlug = values.slug;
			}
			return;
		}
		if (draftSessionKey === 'new' && pendingCreatedPostId && nextKey === pendingCreatedPostId) {
			draftSessionKey = nextKey;
			pendingCreatedPostId = '';
			if (values.slug && values.slug !== formSlug) {
				formSlug = values.slug;
			}
			return;
		}
		draftSessionKey = nextKey;
		pendingCreatedPostId = '';
		formTitle = values.title || '';
		formSummary = values.summary || '';
		formSlug = values.slug || '';
		formBodyMarkdown = values.bodyMarkdown || '';
		formIsPrivate = Boolean(values.isPrivate);
		formEmailMembers = Boolean(emailMembers);
		formEmailAudienceStatuses = normalizeStatuses(emailAudienceStatuses);
		savedDraftSnapshot = serializeDraftSnapshot({
			title: formTitle,
			summary: formSummary,
			bodyMarkdown: formBodyMarkdown,
			isPrivate: formIsPrivate,
			emailMembers: formEmailMembers,
			emailAudienceStatuses: formEmailAudienceStatuses
		});
		if (editorApi?.setMarkdown) {
			editorApi.setMarkdown(formBodyMarkdown);
		}
		resetAiChat();
	});

	function toggleAudienceStatus(status, checked) {
		if (checked) {
			formEmailAudienceStatuses = Array.from(new Set([...formEmailAudienceStatuses, status]));
			return;
		}
		const next = formEmailAudienceStatuses.filter((value) => value !== status);
		formEmailAudienceStatuses = next.length ? next : [status];
	}

	function handleAiPromptKeydown(event) {
		if (event.key === 'Enter' && (!event.shiftKey || event.metaKey || event.ctrlKey)) {
			event.preventDefault();
			sendAiPrompt();
		}
	}

	async function sendAiPrompt() {
		const prompt = safeTrim(aiPrompt);
		if (!prompt || aiLoading) return;

		aiLoading = true;
		aiError = '';
		aiStatus = '';
		const nextMessages = [...aiMessages, { role: 'user', content: prompt }];
		aiMessages = nextMessages;
		aiPrompt = '';

		try {
			const response = await fetch('/api/ai/group-update-writer', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					messages: nextMessages,
					style_preset: aiStylePreset,
					context: getCurrentDraftContext()
				})
			});
			const raw = await response.text();
			const payload = safeParseJson(raw) ?? JSON.parse(raw || '{}');
			if (!response.ok) {
				throw new Error(payload?.error || 'Unable to draft update content right now.');
			}

			const assistantMessages = [];
			if (safeTrim(payload?.reply)) {
				assistantMessages.push({ role: 'assistant', content: safeTrim(payload.reply) });
			}
			if (Array.isArray(payload?.follow_up_questions) && payload.follow_up_questions.length) {
				assistantMessages.push({
					role: 'assistant',
					content: payload.follow_up_questions
						.map((question) => safeTrim(question))
						.filter(Boolean)
						.map((question) => `• ${question}`)
						.join('\n')
				});
			}

			if (assistantMessages.length) {
				aiMessages = [...nextMessages, ...assistantMessages];
			}

			if (payload?.draft) {
				applyAiDraft(payload.draft);
				aiStatus = 'Draft applied below.';
			}
			await scrollAiMessagesToBottom();
		} catch (submitErr) {
			aiMessages = nextMessages;
			aiPrompt = prompt;
			aiError = submitErr?.message || 'Unable to draft update content right now.';
			await scrollAiMessagesToBottom();
		} finally {
			aiLoading = false;
		}
	}

	function handleEnhance({ formData, submitter }) {
		const submittedIntent = submitter?.getAttribute('value') || 'save_draft';
		if (submittedIntent === 'delete') {
			return;
		}
		if (editorApi?.getMarkdown) {
			const latestMarkdown = editorApi.getMarkdown();
			formBodyMarkdown = latestMarkdown;
			formData.set('bodyMarkdown', latestMarkdown);
		}
		savingIntent = submittedIntent;

		return async ({ result, update }) => {
			try {
				const returnedPostId = result?.data?.values?.postId;
				if (returnedPostId && draftSessionKey === 'new') {
					pendingCreatedPostId = String(returnedPostId);
				}

				if (result?.type === 'failure') {
					const nextSlug = result?.data?.editingSlug || result?.data?.post?.slug || '';
					if (nextSlug && result?.data?.post) {
						formSlug = nextSlug;
					}
					onActionResult?.(result?.data ?? null);
				}

				const didSucceed = await completeFormUpdate(update, result, {
					reset: false,
					succeeded: result?.type === 'success' && Boolean(result?.data?.success),
					onSuccess: async (res) => {
						const nextSlug = res?.data?.editingSlug || '';
						if (nextSlug) {
							formSlug = nextSlug;
						}
						if (res?.data?.intent === 'publish') {
							formEmailMembers = false;
						}
						savedDraftSnapshot = serializeDraftSnapshot({
							title: formTitle,
							summary: formSummary,
							bodyMarkdown: formBodyMarkdown,
							isPrivate: formIsPrivate,
							emailMembers: formEmailMembers,
							emailAudienceStatuses: formEmailAudienceStatuses
						});
						onActionResult?.(res?.data ?? null);
					}
				});

				if (didSucceed) {
					const nextSlug = result?.data?.editingSlug || null;
					const currentEdit =
						typeof window !== 'undefined'
							? new URL(window.location.href).searchParams.get('edit') || null
							: null;
					if (currentEdit !== nextSlug) {
						await replaceShallowQueryParam('edit', nextSlug);
					}
				}
			} finally {
				savingIntent = '';
			}
		};
	}
</script>

<form class="editor-form" method="POST" use:enhance={handleEnhance}>
	<input name="postId" type="hidden" value={values.postId || ''} />
	<input name="slug" type="hidden" value={isPublished ? formSlug : ''} />

	<div class="editor-card">
		<header class="editor-header">
			<div class="flex flex-wrap items-center justify-between gap-3">
				<div class="flex flex-wrap items-center gap-3">
					<span class="status-tag {isPublished ? (formIsPrivate ? 'private' : 'live') : 'draft'}">
						{isPublished ? (formIsPrivate ? 'Private' : 'Live') : 'Draft'}
					</span>
					<h2 class="text-surface-50! m-0 text-xl font-black uppercase">
						{isEditing ? 'Edit update' : 'New update'}
					</h2>
				</div>

				<div class="flex flex-wrap items-center gap-2">
					{#if publicHref}
						<a
							class="btn border-surface-500 bg-surface-950 text-surface-50 hover:border-primary-500 gap-1.5 border-2 text-xs font-black uppercase"
							href={publicHref}
							target="_blank"
							rel="noreferrer"
						>
							<IconEye class="h-4 w-4" />
							View
						</a>
					{/if}
					{#if !isEditing && resetHref}
						<a
							class="btn border-surface-500 bg-surface-950 text-surface-50 hover:border-primary-500 border-2 text-xs font-black uppercase"
							href={resetHref}
							onclick={handleResetDraft}
						>
							Reset
						</a>
					{/if}
				</div>
			</div>
		</header>

		<div class="editor-body">
			<!-- AI Assistant -->
			<section class="ai-assistant" aria-label="AI writing assistant">
				<div class="ai-header">
					<div class="ai-header-left">
						<div class="ai-avatar" aria-hidden="true">
							<IconSparkles class="h-4 w-4" />
						</div>
						<div class="ai-header-text">
							<h3 class="text-surface-50! m-0 text-sm font-black uppercase">AI Assistant</h3>
							<p class="ai-subtitle m-0">Draft and refine your update</p>
						</div>
					</div>
					<button
						type="button"
						class="btn border-surface-500 bg-surface-950 text-surface-50 hover:border-primary-500 border-2 text-xs font-black uppercase"
						onclick={() => (aiOpen = !aiOpen)}
						aria-expanded={aiOpen}
						aria-controls="news-ai-panel"
					>
						{aiOpen ? 'Hide assistant' : 'Open assistant'}
					</button>
				</div>
				<div id="news-ai-panel" hidden={!aiOpen}>
					<div class="ai-chat-toolbar">
						<span class="text-surface-300 text-xs font-bold tracking-[0.16em] uppercase">
							Conversation
						</span>
						<button
							class="ai-clear-btn"
							type="button"
							onclick={resetAiChat}
							title="Clear conversation"
						>
							<IconRefreshCw class="h-3.5 w-3.5" aria-hidden="true" />
							<span>Clear<span class="sr-only"> conversation</span></span>
						</button>
					</div>

					<div class="ai-chat-container" bind:this={aiMessagesEl}>
						{#if aiMessages.length === 0}
							<div class="ai-welcome">
								<div class="ai-welcome-bubble">
									<p class="ai-welcome-text">
										Describe what you want to announce, and I'll draft it for you.
									</p>
									<div class="ai-quick-prompts">
										<button
											class="quick-prompt"
											type="button"
											onclick={() => {
												aiPrompt = 'Write a welcome message for new members';
												sendAiPrompt();
											}}
										>
											"Welcome new members..."
										</button>
										<button
											class="quick-prompt"
											type="button"
											onclick={() => {
												aiPrompt = 'Announce a route change for this weekend';
												sendAiPrompt();
											}}
										>
											"Route change this weekend..."
										</button>
										<button
											class="quick-prompt"
											type="button"
											onclick={() => {
												aiPrompt = 'Share results from our latest event';
												sendAiPrompt();
											}}
										>
											"Event results..."
										</button>
									</div>
								</div>
							</div>
						{:else}
							<div class="ai-messages">
								{#each aiMessages as message, i (i)}
									<div class="ai-message {message.role}">
										<div class="ai-message-avatar" aria-hidden="true">
											{#if message.role === 'assistant'}
												<IconSparkles class="h-4 w-4" />
											{:else}
												<span class="user-avatar">YOU</span>
											{/if}
										</div>
										<div class="ai-message-content">
											<p class="ai-message-text m-0">{message.content}</p>
										</div>
									</div>
								{/each}
								{#if aiLoading}
									<div class="ai-message assistant loading">
										<div class="ai-message-avatar" aria-hidden="true">
											<IconSparkles class="h-4 w-4" />
										</div>
										<div class="ai-message-content">
											<div class="typing-indicator" aria-hidden="true">
												<span></span>
												<span></span>
												<span></span>
											</div>
										</div>
									</div>
								{/if}
							</div>
						{/if}
					</div>
					<LiveStatusRegion message={aiLoading ? 'Generating draft' : ''} busy={aiLoading} />

					<div class="ai-composer">
						<div class="ai-style-select">
							<select aria-label="Draft tone" bind:value={aiStylePreset}>
								{#each STYLE_OPTIONS as option (option.value)}
									<option value={option.value}>{option.label}</option>
								{/each}
							</select>
							<span class="style-hint">{selectedStyle.description}</span>
						</div>
						<div class="ai-input-area">
							<textarea
								aria-label="Draft instructions"
								bind:value={aiPrompt}
								onkeydown={handleAiPromptKeydown}
								placeholder={aiMessages.length
									? 'Reply to refine the draft...'
									: 'What do you want to announce?'}
								rows="2"></textarea>
							<button
								class="ai-send-btn"
								type="button"
								onclick={sendAiPrompt}
								disabled={aiLoading || !safeTrim(aiPrompt)}
								aria-label="Send message"
							>
								<IconSend class="h-4 w-4" />
							</button>
						</div>
						{#if aiMessages.length > 0}
							<p class="ai-hint m-0">Press Enter to send, Shift+Enter for new line</p>
						{/if}
					</div>

					{#if aiStatus}
						<div class="ai-status success" role="status">
							<IconCheck class="h-4 w-4 shrink-0" />
							<span>{aiStatus}</span>
						</div>
					{/if}
					{#if aiError}
						<div class="ai-status error" role="alert">
							<span>{aiError}</span>
						</div>
					{/if}
				</div>
			</section>

			<!-- Title -->
			<label class="form-field" id="update-title-field" for="update-title-input">
				<span class="form-label">Title</span>
				<input
					bind:this={titleEl}
					bind:value={formTitle}
					class="input border-surface-500 bg-surface-950 text-surface-50 placeholder:text-surface-400 focus:border-primary-500 border-2"
					id="update-title-input"
					name="title"
					placeholder="Weekend route update"
					required
				/>
			</label>

			<!-- Optional Summary -->
			<div class="form-field">
				<label class="form-label" for="update-summary-input">
					Summary <span class="form-label-optional">(optional)</span>
				</label>
				<textarea
					id="update-summary-input"
					name="summary"
					rows="2"
					bind:value={formSummary}
					class="textarea border-surface-500 bg-surface-950 text-surface-50 placeholder:text-surface-400 focus:border-primary-500 border-2"
					placeholder="Short preview blurb for archive cards and member emails"></textarea>
				{#if !safeTrim(formSummary) && fallbackPreview}
					<p class="preview-fallback m-0">
						Archive preview fallback: <span class="text-surface-200">{fallbackPreview}</span>
					</p>
				{/if}
			</div>

			<!-- Visibility Card -->
			<div class="visibility-card" class:active={formIsPrivate}>
				<div class="visibility-header">
					<div class="visibility-icon {formIsPrivate ? 'private' : 'public'}" aria-hidden="true">
						{#if formIsPrivate}
							<IconLock class="h-4 w-4" />
						{:else}
							<IconGlobe class="h-4 w-4" />
						{/if}
					</div>
					<div class="visibility-text">
						<span id="update-visibility-label" class="visibility-title"
							>{formIsPrivate ? 'Private Update' : 'Public Update'}<span class="sr-only"
								>, private update mode</span
							></span
						>
						<span id="update-visibility-description" class="visibility-description">
							{formIsPrivate
								? "Members-only update. Hidden from your group's public news page and public links."
								: "Published on your group's news page and visible to the public."}
						</span>
					</div>
					<label class="visibility-toggle" title="Toggle private update mode">
						<input
							type="checkbox"
							name="isPrivate"
							role="switch"
							aria-checked={formIsPrivate}
							aria-labelledby="update-visibility-label"
							aria-describedby="update-visibility-description"
							checked={formIsPrivate}
							onchange={(event) => {
								formIsPrivate = event.currentTarget.checked;
							}}
						/>
						<span class="switch-track" aria-hidden="true">
							<span class="switch-thumb"></span>
						</span>
					</label>
				</div>
			</div>

			<!-- Content Editor -->
			<div class="content-section">
				<LearnEditor
					value={formBodyMarkdown}
					height="320px"
					label=""
					ariaLabel="Update body"
					placeholder="Write your update..."
					onReady={(api) => {
						editorApi = api;
					}}
					onChange={(markdown) => {
						formBodyMarkdown = markdown;
					}}
				/>
			</div>

			<!-- Actions -->
			<footer class="editor-footer">
				<div class="audience-section" class:active={formEmailMembers}>
					<div class="audience-content">
						<div class="audience-header">
							<div class="audience-header-left">
								<div class="audience-icon" aria-hidden="true">
									<IconMail class="h-4 w-4" />
								</div>
								<div class="audience-title-group">
									<span id="update-audience-label" class="audience-title">Email Members</span>
									<span id="update-audience-count" class="audience-count"
										>{audienceMemberCount || 0} recipients</span
									>
								</div>
							</div>
							<label class="audience-toggle" title="Email members when publishing">
								<input
									type="checkbox"
									name="emailMembers"
									role="switch"
									aria-checked={formEmailMembers}
									aria-labelledby="update-audience-label"
									aria-describedby="update-audience-count"
									checked={formEmailMembers}
									onchange={(event) => {
										formEmailMembers = event.currentTarget.checked;
									}}
								/>
								<span class="switch-track" aria-hidden="true">
									<span class="switch-thumb"></span>
								</span>
							</label>
						</div>

						<div class="audience-filters-inline" class:dimmed={!formEmailMembers}>
							<div class="audience-filters-header">
								<IconUsers class="h-3.5 w-3.5" aria-hidden="true" />
								<span>Recipient statuses</span>
							</div>
							<div
								class="audience-status-chips"
								role="group"
								aria-label="Member recipient statuses"
							>
								{#each emailAudienceStatusOptions as status (status)}
									{@const count = Number(
										memberEmailCountsByStatus?.[status] ??
											(status === 'active' ? memberEmailCount : 0)
									)}
									{@const isSelected = formEmailAudienceStatuses.includes(status)}
									<label class="status-chip" class:selected={isSelected}>
										<input
											type="checkbox"
											name="emailAudienceStatuses"
											value={status}
											checked={isSelected}
											onchange={(event) => {
												toggleAudienceStatus(status, event.currentTarget.checked);
												event.currentTarget.checked = formEmailAudienceStatuses.includes(status);
											}}
										/>
										<span class="chip-indicator" class:checked={isSelected} aria-hidden="true">
											{#if isSelected}
												<IconCheck class="h-3 w-3" />
											{/if}
										</span>
										<span class="chip-label">{status.replace('_', ' ')}</span>
										<span class="chip-count">{count}</span>
									</label>
								{/each}
							</div>
						</div>
					</div>
				</div>

				<div class="footer-actions">
					{#if onDelete && isEditing}
						<button
							class="btn-delete-icon"
							type="submit"
							name="intent"
							value="delete"
							formnovalidate
							onclick={(event) => {
								event.preventDefault();
								onDelete();
							}}
							aria-label="Delete post"
							title="Delete post"
						>
							<IconTrash2 class="h-4 w-4" />
						</button>
					{/if}
					<button
						class="btn bg-warning-500 text-surface-950 hover:bg-warning-400 gap-1.5 font-black uppercase"
						type="submit"
						name="intent"
						value="save_draft"
						disabled={isSubmitting}
					>
						<IconSave class="h-4 w-4" />
						{savingIntent === 'save_draft' ? 'Saving…' : draftLabel}
					</button>
					<button
						class="btn preset-filled-primary-500 gap-1.5 font-black uppercase"
						type="submit"
						name="intent"
						value="publish"
						disabled={isSubmitting}
					>
						{#if formIsPrivate}
							<IconLock class="h-4 w-4" />
						{:else}
							<IconGlobe class="h-4 w-4" />
						{/if}
						{savingIntent === 'publish' ? 'Publishing…' : publishLabel}
					</button>
				</div>
			</footer>
		</div>
	</div>

	{#if error}
		<p class="form-error" role="alert">{error}</p>
	{/if}
</form>

<ConfirmDialog
	bind:open={resetConfirmOpen}
	title="Discard unsaved update changes?"
	description="Resetting the form will clear your unsaved title, summary, body, and AI chat history."
	confirmLabel="Discard changes"
	cancelLabel="Keep editing"
	tone="warning"
	returnFocusEl={resetConfirmReturnFocusEl}
	onConfirm={performResetDraft}
/>

<style>
	.editor-form,
	.editor-card,
	.content-section {
		min-width: 0;
	}

	.editor-card {
		background: var(--color-surface-900);
		border: 2px solid var(--color-surface-800);
		border-top: 4px solid var(--color-primary-500);
	}

	.editor-header {
		padding: 1rem 1.25rem;
		border-bottom: 2px solid var(--color-surface-800);
		background: var(--color-surface-950);
	}

	.status-tag {
		display: inline-flex;
		align-items: center;
		padding: 0.25rem 0.625rem;
		font-size: 0.7rem;
		font-weight: 900;
		letter-spacing: 0.14em;
		text-transform: uppercase;
	}

	.status-tag.live {
		background: var(--color-success-500);
		color: var(--color-surface-950);
	}

	.status-tag.private {
		background: var(--color-secondary-500);
		color: var(--color-surface-50);
	}

	.status-tag.draft {
		background: var(--color-warning-500);
		color: var(--color-surface-950);
	}

	.editor-body {
		padding: 1.25rem;
		display: flex;
		flex-direction: column;
		gap: 1.25rem;
		min-width: 0;
	}

	.form-field {
		display: flex;
		flex-direction: column;
		gap: 0.375rem;
		min-width: 0;
	}

	.form-label {
		font-size: 0.75rem;
		font-weight: 700;
		color: var(--color-surface-300);
		text-transform: uppercase;
		letter-spacing: 0.18em;
	}

	.form-label-optional {
		font-weight: 600;
		color: var(--color-surface-400);
		letter-spacing: 0.08em;
	}

	.preview-fallback {
		font-size: 0.75rem;
		line-height: 1.45;
		color: var(--color-surface-300);
	}

	/* AI Assistant */
	.ai-assistant {
		min-width: 0;
		background: var(--color-surface-950);
		border: 2px solid var(--color-surface-800);
		border-top: 4px solid var(--color-secondary-500);
	}

	.ai-header {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 0.75rem;
		min-width: 0;
		padding: 0.875rem 1rem;
		border-bottom: 2px solid var(--color-surface-800);
		background: var(--color-surface-900);
	}

	.ai-header .btn {
		max-width: 100%;
		white-space: normal;
	}

	.ai-header-left {
		display: flex;
		align-items: center;
		gap: 0.75rem;
		min-width: 0;
	}

	.ai-avatar {
		flex-shrink: 0;
		display: flex;
		align-items: center;
		justify-content: center;
		width: 2rem;
		height: 2rem;
		background: var(--color-primary-500);
		color: var(--color-surface-950);
	}

	.ai-header-text {
		display: flex;
		flex-direction: column;
		gap: 0.125rem;
		min-width: 0;
	}

	.ai-subtitle {
		font-size: 0.75rem;
		color: var(--color-surface-300);
		line-height: 1.2;
	}

	.ai-chat-toolbar {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 0.5rem;
		min-width: 0;
		padding: 0.5rem 1rem;
		border-bottom: 1px solid var(--color-surface-800);
	}

	.ai-clear-btn {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		gap: 0.375rem;
		padding: 0.25rem 0.5rem;
		font-size: 0.7rem;
		font-weight: 800;
		text-transform: uppercase;
		letter-spacing: 0.08em;
		background: transparent;
		border: 1px solid var(--color-surface-600);
		color: var(--color-surface-300);
		cursor: pointer;
	}

	.ai-clear-btn:hover {
		border-color: var(--color-primary-500);
		color: var(--color-surface-50);
	}

	.ai-chat-container {
		padding: 1rem;
		min-height: 180px;
		max-height: 320px;
		overflow-y: auto;
	}

	.ai-welcome {
		display: flex;
		justify-content: center;
		padding: 0.25rem 0;
	}

	.ai-welcome-bubble {
		background: var(--color-surface-900);
		border: 2px solid var(--color-surface-800);
		padding: 1rem 1.25rem;
		width: 100%;
		max-width: 30rem;
	}

	.ai-welcome-text {
		font-size: 0.875rem;
		line-height: 1.5;
		color: var(--color-surface-200);
		margin-bottom: 0.875rem;
	}

	.ai-quick-prompts {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
	}

	.quick-prompt {
		display: flex;
		align-items: center;
		width: 100%;
		padding: 0.625rem 0.875rem;
		font-size: 0.8125rem;
		text-align: left;
		white-space: normal;
		overflow-wrap: anywhere;
		background: var(--color-surface-950);
		border: 2px solid var(--color-surface-700);
		color: var(--color-surface-50);
		cursor: pointer;
	}

	.quick-prompt:hover {
		border-color: var(--color-primary-500);
		background: var(--color-primary-500);
		color: var(--color-surface-950);
	}

	.ai-messages {
		display: flex;
		flex-direction: column;
		gap: 0.75rem;
	}

	.ai-message {
		display: flex;
		gap: 0.625rem;
		align-items: flex-start;
	}

	.ai-message.user {
		flex-direction: row-reverse;
	}

	.ai-message-avatar {
		flex-shrink: 0;
		width: 1.75rem;
		height: 1.75rem;
		display: flex;
		align-items: center;
		justify-content: center;
		background: var(--color-surface-800);
		color: var(--color-surface-200);
		font-size: 0.625rem;
		font-weight: 800;
	}

	.ai-message.assistant .ai-message-avatar {
		background: var(--color-primary-500);
		color: var(--color-surface-950);
	}

	.user-avatar {
		font-size: 0.6rem;
		letter-spacing: 0.06em;
	}

	.ai-message-content {
		flex: 1;
		max-width: calc(100% - 2.5rem);
	}

	.ai-message-text {
		font-size: 0.8125rem;
		line-height: 1.5;
		white-space: pre-wrap;
		word-wrap: break-word;
	}

	.ai-message.assistant .ai-message-content {
		background: var(--color-surface-900);
		border: 2px solid var(--color-surface-700);
		padding: 0.75rem 0.875rem;
	}

	.ai-message.user .ai-message-content {
		background: var(--color-secondary-500);
		color: var(--color-surface-50);
		border: 2px solid var(--color-secondary-500);
		padding: 0.75rem 0.875rem;
	}

	.typing-indicator {
		display: flex;
		gap: 0.25rem;
		padding: 0.5rem 0;
	}

	.typing-indicator span {
		width: 0.5rem;
		height: 0.5rem;
		background: var(--color-primary-500);
	}

	@media (prefers-reduced-motion: no-preference) {
		.typing-indicator span {
			animation: typing-bounce 1.4s ease-in-out infinite;
		}

		.typing-indicator span:nth-child(2) {
			animation-delay: 160ms;
		}

		.typing-indicator span:nth-child(3) {
			animation-delay: 320ms;
		}
	}

	@keyframes typing-bounce {
		0%,
		60%,
		100% {
			transform: translateY(0);
		}
		30% {
			transform: translateY(-4px);
		}
	}

	.ai-composer {
		padding: 0.875rem 1rem;
		border-top: 2px solid var(--color-surface-800);
		background: var(--color-surface-900);
	}

	.ai-style-select {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.625rem;
		min-width: 0;
		margin-bottom: 0.625rem;
	}

	.ai-style-select select {
		max-width: 100%;
		min-width: 0;
		padding: 0.375rem 0.625rem;
		font-size: 0.75rem;
		font-weight: 700;
		background: var(--color-surface-950);
		border: 2px solid var(--color-surface-500);
		color: var(--color-surface-50);
		cursor: pointer;
	}

	.ai-style-select select:focus {
		border-color: var(--color-primary-500);
	}

	.ai-style-select select:focus:not(:focus-visible) {
		outline: none;
	}

	.ai-style-select select:focus-visible {
		outline: 2px solid var(--color-primary-500);
		outline-offset: 2px;
	}

	.style-hint {
		font-size: 0.75rem;
		color: var(--color-surface-300);
		line-height: 1.3;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}

	@media (max-width: 480px) {
		.style-hint {
			display: none;
		}
	}

	.ai-input-area {
		display: flex;
		gap: 0.5rem;
		min-width: 0;
		background: var(--color-surface-950);
		border: 2px solid var(--color-surface-500);
		padding: 0.5rem;
	}

	.ai-input-area:focus-within {
		border-color: var(--color-primary-500);
	}

	.ai-input-area textarea {
		flex: 1;
		min-width: 0;
		min-height: 2.5rem;
		max-height: 6rem;
		padding: 0;
		font-size: 0.875rem;
		line-height: 1.5;
		background: transparent;
		border: none;
		color: var(--color-surface-50);
		resize: none;
	}

	.ai-input-area textarea:focus:not(:focus-visible) {
		outline: none;
	}

	.ai-input-area textarea:focus-visible {
		outline: 2px solid var(--color-primary-500);
		outline-offset: -2px;
	}

	.ai-input-area textarea::placeholder {
		color: var(--color-surface-400);
	}

	@media (pointer: coarse) {
		.ai-style-select select,
		.ai-input-area textarea {
			font-size: max(16px, 1rem);
		}
	}

	.ai-send-btn {
		flex-shrink: 0;
		width: 2.5rem;
		height: 2.5rem;
		display: flex;
		align-items: center;
		justify-content: center;
		background: var(--color-primary-500);
		border: none;
		color: var(--color-surface-950);
		cursor: pointer;
	}

	.ai-send-btn:disabled {
		opacity: 0.4;
		cursor: not-allowed;
	}

	.ai-hint {
		font-size: 0.7rem;
		color: var(--color-surface-300);
		padding-top: 0.5rem;
		text-align: center;
	}

	.ai-status {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		padding: 0.625rem 1rem;
		font-size: 0.8125rem;
		font-weight: 700;
	}

	.ai-status.success {
		background: var(--color-success-500);
		color: var(--color-surface-950);
	}

	.ai-status.error {
		background: var(--color-error-500);
		color: var(--color-surface-950);
	}

	/* Visibility Card */
	.visibility-card {
		min-width: 0;
		background: var(--color-surface-950);
		border: 2px solid var(--color-surface-700);
		padding: 1rem;
	}

	.visibility-card.active {
		border-color: var(--color-secondary-500);
	}

	.visibility-header {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.875rem;
		min-width: 0;
	}

	.visibility-icon {
		flex-shrink: 0;
		width: 2.25rem;
		height: 2.25rem;
		display: flex;
		align-items: center;
		justify-content: center;
	}

	.visibility-icon.public {
		background: var(--color-primary-500);
		color: var(--color-surface-950);
	}

	.visibility-icon.private {
		background: var(--color-secondary-500);
		color: var(--color-surface-50);
	}

	.visibility-text {
		display: flex;
		flex-direction: column;
		gap: 0.125rem;
		flex: 1 1 7.5rem;
		min-width: 0;
		overflow-wrap: break-word;
	}

	.visibility-title {
		font-size: 0.875rem;
		font-weight: 800;
		text-transform: uppercase;
		letter-spacing: 0.04em;
		color: var(--color-surface-50);
	}

	.visibility-description {
		font-size: 0.8125rem;
		color: var(--color-surface-300);
		line-height: 1.4;
	}

	.visibility-toggle,
	.audience-toggle {
		position: relative;
		display: inline-flex;
		align-items: center;
		justify-content: center;
		flex-shrink: 0;
		margin-left: auto;
		cursor: pointer;
	}

	.visibility-toggle input,
	.audience-toggle input {
		position: absolute;
		inset: 0;
		opacity: 0;
		width: 100%;
		height: 100%;
		margin: 0;
		cursor: pointer;
		z-index: 1;
	}

	.switch-track {
		position: relative;
		width: 48px;
		height: 26px;
		background: var(--color-surface-800);
		border: 2px solid var(--color-surface-500);
		flex-shrink: 0;
	}

	.switch-thumb {
		position: absolute;
		top: 2px;
		left: 2px;
		width: 18px;
		height: 18px;
		background: var(--color-surface-50);
		transition: transform 150ms ease;
	}

	.audience-toggle input:checked + .switch-track,
	.visibility-toggle input:checked + .switch-track {
		background: var(--color-primary-500);
		border-color: var(--color-primary-500);
	}

	.audience-toggle input:checked + .switch-track .switch-thumb,
	.visibility-toggle input:checked + .switch-track .switch-thumb {
		background: var(--color-surface-950);
		transform: translateX(22px);
	}

	.audience-toggle input:focus-visible + .switch-track,
	.visibility-toggle input:focus-visible + .switch-track {
		outline: 2px solid var(--color-primary-500);
		outline-offset: 2px;
	}

	/* Footer & Audience */
	.editor-footer {
		display: flex;
		flex-wrap: wrap;
		align-items: flex-end;
		justify-content: space-between;
		gap: 1rem;
		padding-top: 1rem;
		border-top: 2px solid var(--color-surface-800);
	}

	.audience-section {
		flex: 1 1 20rem;
		min-width: 0;
		background: var(--color-surface-950);
		border: 2px solid var(--color-surface-700);
		padding: 0.875rem 1rem;
	}

	.audience-section.active {
		border-color: var(--color-primary-500);
	}

	.audience-content {
		display: flex;
		flex-direction: column;
		gap: 0.75rem;
		min-width: 0;
	}

	.audience-header {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 1rem;
		min-width: 0;
	}

	.audience-header-left {
		display: flex;
		align-items: center;
		gap: 0.75rem;
		min-width: 0;
	}

	.audience-icon {
		flex-shrink: 0;
		width: 2rem;
		height: 2rem;
		background: var(--color-secondary-500);
		color: var(--color-surface-50);
		display: flex;
		align-items: center;
		justify-content: center;
	}

	.audience-title-group {
		display: flex;
		flex-direction: column;
		gap: 0.125rem;
		min-width: 0;
	}

	.audience-title {
		font-size: 0.875rem;
		font-weight: 800;
		text-transform: uppercase;
		letter-spacing: 0.04em;
		color: var(--color-surface-50);
	}

	.audience-count {
		font-size: 0.75rem;
		color: var(--color-surface-300);
	}

	.audience-filters-inline {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
		padding-top: 0.75rem;
		border-top: 1px solid var(--color-surface-800);
	}

	.audience-filters-inline.dimmed {
		opacity: 0.75;
	}

	.audience-filters-header {
		display: flex;
		align-items: center;
		gap: 0.375rem;
		font-size: 0.7rem;
		font-weight: 700;
		text-transform: uppercase;
		letter-spacing: 0.14em;
		color: var(--color-surface-300);
	}

	.audience-status-chips {
		display: flex;
		flex-wrap: wrap;
		gap: 0.5rem;
		min-width: 0;
	}

	.status-chip {
		position: relative;
		display: inline-flex;
		align-items: center;
		gap: 0.5rem;
		max-width: 100%;
		padding: 0.4rem 0.65rem;
		background: var(--color-surface-900);
		border: 2px solid var(--color-surface-600);
		font-size: 0.75rem;
		font-weight: 800;
		text-transform: uppercase;
		letter-spacing: 0.06em;
		color: var(--color-surface-200);
		cursor: pointer;
	}

	.status-chip input {
		position: absolute;
		inset: 0;
		opacity: 0;
		width: 100%;
		height: 100%;
		margin: 0;
		cursor: pointer;
		z-index: 1;
	}

	.status-chip:hover {
		border-color: var(--color-primary-500);
	}

	.status-chip:has(input:focus-visible) {
		outline: 2px solid var(--color-primary-500);
		outline-offset: 2px;
	}

	.status-chip.selected {
		background: var(--color-secondary-500);
		border-color: var(--color-secondary-500);
		color: var(--color-surface-50);
	}

	.chip-indicator {
		width: 1rem;
		height: 1rem;
		border: 2px solid var(--color-surface-400);
		display: flex;
		align-items: center;
		justify-content: center;
	}

	.chip-indicator.checked {
		background: var(--color-primary-500);
		border-color: var(--color-primary-500);
		color: var(--color-surface-950);
	}

	.chip-label {
		white-space: nowrap;
	}

	.chip-count {
		font-variant-numeric: tabular-nums;
		opacity: 0.85;
	}

	.footer-actions {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		flex-wrap: wrap;
		min-width: 0;
	}

	.btn-delete-icon {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		width: 2.75rem;
		height: 2.75rem;
		background: var(--color-error-500);
		border: 2px solid var(--color-error-500);
		color: var(--color-surface-950);
		cursor: pointer;
	}

	.btn-delete-icon:hover {
		filter: brightness(1.08);
	}

	.form-error {
		color: var(--color-error-400);
		font-size: 0.875rem;
		margin-top: 0.5rem;
	}

	@media (pointer: coarse) {
		.visibility-toggle,
		.audience-toggle {
			min-width: 2.75rem;
			min-height: 2.75rem;
		}

		.ai-clear-btn,
		.status-chip,
		.quick-prompt,
		.ai-style-select select,
		#update-title-input {
			min-width: 2.75rem;
			min-height: 2.75rem;
		}

		.ai-send-btn {
			width: 2.75rem;
			height: 2.75rem;
			min-width: 2.75rem;
			min-height: 2.75rem;
		}

		.ai-input-area textarea {
			min-height: 2.75rem;
		}
	}

	@media (max-width: 640px) {
		.editor-body {
			padding: 0.875rem;
			gap: 1rem;
		}

		.editor-header {
			padding: 0.875rem;
		}

		.visibility-card {
			padding: 0.875rem;
		}

		.visibility-header {
			gap: 0.625rem;
		}

		.editor-footer {
			flex-direction: column;
			align-items: stretch;
		}

		.audience-section {
			flex: 0 0 auto;
			flex-basis: auto;
			width: 100%;
			min-width: 0;
		}

		.footer-actions {
			flex-direction: column;
			align-items: stretch;
			width: 100%;
			min-width: 0;
		}

		.footer-actions .btn {
			flex: 0 0 auto;
			width: 100%;
			max-width: 100%;
			min-width: 0;
			white-space: normal;
			text-align: center;
			justify-content: center;
		}

		.footer-actions .btn-delete-icon {
			align-self: flex-start;
			flex: 0 0 auto;
		}
	}
</style>
