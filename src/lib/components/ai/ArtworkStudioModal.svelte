<script>
	import { onDestroy, tick } from 'svelte';
	import IconCheck from '@lucide/svelte/icons/check';
	import IconLoader from '@lucide/svelte/icons/loader-circle';
	import IconSlidersHorizontal from '@lucide/svelte/icons/sliders-horizontal';
	import IconSparkles from '@lucide/svelte/icons/sparkles';
	import IconX from '@lucide/svelte/icons/x';
	import ArtworkStyleFields from '#lib/components/ai/ArtworkStyleFields.svelte';
	import {
		acquireDocumentScrollLock,
		isDialogBackdropClick
	} from '#lib/components/ui/modalDialog.js';
	import RovingTab from '#lib/components/ui/RovingTab.svelte';
	import RovingTabList from '#lib/components/ui/RovingTabList.svelte';
	import TabPanelShell from '#lib/components/ui/TabPanelShell.svelte';
	import { COVER_MOOD_OPTIONS, getImageTonePreset } from '#lib/ai/imageTones';
	import {
		BIKE_VIBE_OPTIONS,
		IMAGE_STYLE_PRESETS,
		US_STATE_OPTIONS,
		buildArtworkStyleOptions,
		resolveDefaultBikeVibeId,
		resolveDefaultStateCode,
		styleRequiresBikeVibeSelection,
		styleRequiresStateSelection,
		validateArtworkStyleSelection
	} from '#lib/ai/artworkStudio';
	import {
		buildContextualCoverAlt,
		LEARN_ALT_TEXT_MAX_LENGTH,
		sanitizeAltText
	} from '#lib/learn/altText';

	/** @type {Record<string, any>} */
	let {
		open = $bindable(false),
		target = 'group',
		storageBucket = '',
		heading = 'Create cover art',
		description = 'Generate textless cover artwork from the details on this page, compare candidates, and apply the one you want.',
		helperText = '',
		aspectRatio = '16:9',
		articleId = null,
		currentImageUrl = '',
		currentImageAlt = '',
		defaultStyleId = 'comic_house',
		candidates = $bindable([]),
		returnFocusEl = null,
		stacked = false,
		buildContext = () => ({}),
		onApply = () => {},
		onClose = () => {}
	} = $props();

	const uid = $props.id();
	const titleId = `${uid}-studio-title`;
	const descId = `${uid}-studio-desc`;
	const STUDIO_CONTROL_MODES = ['quick', 'advanced'];

	/** @type {HTMLDialogElement | null} */
	let dialogEl = $state(null);
	/** @type {HTMLDivElement | null} */
	let bodyEl = $state(null);
	/** @type {HTMLDivElement | null} */
	let controlsEl = $state(null);
	/** @type {HTMLDivElement | null} */
	let stageEl = $state(null);
	/** @type {HTMLButtonElement | null} */
	let quickGenerateBtnEl = $state(null);
	/** @type {HTMLButtonElement | null} */
	let advancedTabEl = $state(null);
	/** @type {HTMLDivElement | null} */
	let advancedPanelEl = $state(null);
	/** @type {HTMLButtonElement | null} */
	let advancedGenerateBtnEl = $state(null);
	/** @type {HTMLInputElement | null} */
	let candidateAltInputEl = $state(null);
	/** @type {HTMLButtonElement | null} */
	let applyBtnEl = $state(null);
	/** @type {HTMLDivElement | null} */
	let errorAlertEl = $state(null);
	let viewMode = $state('quick'); // 'quick' | 'advanced'
	let styleId = $state('');
	let moodId = $state('');
	let userPrompt = $state('');
	let selectedStateCode = $state('');
	let selectedBikeVibeId = $state('');
	let generating = $state(false);
	let applying = $state(false);
	let error = $state('');
	/** @type {'validation' | 'generate' | 'apply'} */
	let errorSource = $state('generate');
	let selectedCandidateId = $state('');
	let statusAnnouncement = $state('');

	const selectedStyle = $derived(
		IMAGE_STYLE_PRESETS.find((preset) => preset.id === styleId) ?? IMAGE_STYLE_PRESETS[0] ?? null
	);
	const selectedMood = $derived(getImageTonePreset(moodId));
	const requiresState = $derived(styleRequiresStateSelection(styleId));
	const requiresBikeVibe = $derived(styleRequiresBikeVibeSelection(styleId));

	const selectedCandidate = $derived.by(() => {
		if (!candidates.length) return null;
		return candidates.find((entry) => entry.id === selectedCandidateId) ?? candidates[0] ?? null;
	});

	const stageAspectClass = $derived.by(() => {
		if (aspectRatio === '1:1') return 'aspect-square';
		if (aspectRatio === '4:5') return 'aspect-[4/5]';
		if (aspectRatio === '9:16') return 'aspect-[9/16]';
		if (aspectRatio === '4:3') return 'aspect-[4/3]';
		if (aspectRatio === '3:4') return 'aspect-[3/4]';
		return 'aspect-[16/9]';
	});

	$effect(() => {
		if (!styleId) {
			styleId = defaultStyleId || IMAGE_STYLE_PRESETS[0]?.id || 'comic_house';
		}
	});

	$effect(() => {
		if (candidates.length && !candidates.some((entry) => entry.id === selectedCandidateId)) {
			selectedCandidateId = candidates[0].id;
		}
	});

	$effect(() => {
		if (
			error &&
			errorSource === 'validation' &&
			!validateArtworkStyleSelection({
				styleId,
				stateCode: selectedStateCode,
				bikeVibeId: selectedBikeVibeId
			})
		) {
			error = '';
		}
	});

	let suppressedCloseEvents = 0;
	/** @type {(() => void) | null} */
	let releaseScrollLock = null;

	function lockDocumentScroll() {
		if (!releaseScrollLock) {
			releaseScrollLock = acquireDocumentScrollLock();
		}
	}

	function unlockDocumentScroll() {
		releaseScrollLock?.();
		releaseScrollLock = null;
	}

	onDestroy(() => {
		unlockDocumentScroll();
	});

	$effect(() => {
		if (!dialogEl) return;
		if (open && !dialogEl.open) {
			error = '';
			errorSource = 'generate';
			lockDocumentScroll();
			try {
				dialogEl.showModal();
			} catch (showError) {
				unlockDocumentScroll();
				throw showError;
			}
			if (!dialogEl.open) {
				unlockDocumentScroll();
				return;
			}
			void tick().then(() => {
				if (bodyEl) {
					bodyEl.scrollTop = 0;
				}
				const initialBtn = viewMode === 'quick' ? quickGenerateBtnEl : advancedGenerateBtnEl;
				revealElementInBody(initialBtn);
				initialBtn?.focus?.({ preventScroll: true });
			});
		} else if (!open && dialogEl.open) {
			dialogEl.close();
			unlockDocumentScroll();
		}
	});

	async function restoreTriggerFocus() {
		await tick();
		if (returnFocusEl && typeof returnFocusEl.focus === 'function') {
			returnFocusEl.focus();
		}
	}

	function dismissModal() {
		if (!dialogEl?.open && !open) {
			unlockDocumentScroll();
			return;
		}
		error = '';
		if (dialogEl?.open) {
			suppressedCloseEvents += 1;
			dialogEl.close();
		}
		unlockDocumentScroll();
		if (open) {
			open = false;
		}
		onClose?.();
		void restoreTriggerFocus();
	}

	function handleDialogClose() {
		if (suppressedCloseEvents > 0) {
			suppressedCloseEvents -= 1;
			unlockDocumentScroll();
			return;
		}
		if (dialogEl?.open) return;
		unlockDocumentScroll();
		if (open) {
			open = false;
		}
		onClose?.();
		void restoreTriggerFocus();
	}

	function handleDialogKeydown(event) {
		if (event.key === 'Escape') {
			event.preventDefault();
			event.stopPropagation();
			dismissModal();
			return;
		}
		if (event.key !== 'Tab' || !dialogEl) return;

		const focusable = Array.from(
			dialogEl.querySelectorAll(
				'button:not([disabled]):not([tabindex="-1"]), [href]:not([tabindex="-1"]), input:not([disabled]):not([tabindex="-1"]), select:not([disabled]):not([tabindex="-1"]), textarea:not([disabled]):not([tabindex="-1"]), [tabindex]:not([tabindex="-1"])'
			)
		).filter(
			/** @param {Element} el @returns {el is HTMLElement} */ (el) =>
				el instanceof HTMLElement && el.offsetParent !== null
		);

		if (!focusable.length) return;
		const first = focusable[0];
		const last = focusable[focusable.length - 1];
		const active = document.activeElement;

		if (event.shiftKey && (active === first || !dialogEl.contains(active))) {
			event.preventDefault();
			last.focus();
		} else if (!event.shiftKey && active === last) {
			event.preventDefault();
			first.focus();
		}
	}

	function prefersReducedMotion() {
		return (
			typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
		);
	}

	function isCompactStudioViewport() {
		return typeof window !== 'undefined' && !window.matchMedia('(min-width: 900px)').matches;
	}

	/**
	 * Scrolls `.artwork-studio-body` when needed so `targetEl` is completely visible
	 * inside the scrollport, while keeping `preferTopEl` / `companionEl` in view when space allows.
	 *
	 * @param {HTMLElement | null} targetEl
	 * @param {{ preferTopEl?: HTMLElement | null; companionEl?: HTMLElement | null }} [options]
	 */
	function revealElementInBody(targetEl, options = {}) {
		if (!bodyEl || !targetEl || !bodyEl.contains(targetEl)) return;
		const bodyRect = bodyEl.getBoundingClientRect();
		const viewHeight = bodyEl.clientHeight || bodyRect.height;
		if (viewHeight <= 0) return;

		const pad = 8;
		const toContentY = (/** @type {number} */ clientY) =>
			bodyEl ? bodyEl.scrollTop + (clientY - bodyRect.top) : 0;

		const targetRect = targetEl.getBoundingClientRect();
		const targetTop = toContentY(targetRect.top);
		const targetBottom = toContentY(targetRect.bottom);
		let regionTop = targetTop;
		let regionBottom = targetBottom;

		if (options.companionEl && bodyEl.contains(options.companionEl)) {
			const compRect = options.companionEl.getBoundingClientRect();
			regionTop = Math.min(regionTop, toContentY(compRect.top));
			regionBottom = Math.max(regionBottom, toContentY(compRect.bottom));
		}

		let nextTop = bodyEl.scrollTop;

		if (options.preferTopEl && bodyEl.contains(options.preferTopEl)) {
			nextTop = toContentY(options.preferTopEl.getBoundingClientRect().top) - pad;
		} else if (regionTop - pad < nextTop) {
			nextTop = regionTop - pad;
		} else if (regionBottom + pad > nextTop + viewHeight) {
			nextTop = regionBottom + pad - viewHeight;
		}

		if (regionBottom - regionTop + pad * 2 <= viewHeight) {
			if (nextTop > regionTop - pad) {
				nextTop = regionTop - pad;
			}
			if (nextTop + viewHeight < regionBottom + pad) {
				nextTop = regionBottom + pad - viewHeight;
			}
		}

		const minTopForTarget = targetBottom + pad - viewHeight;
		const maxTopForTarget = targetTop - pad;
		if (minTopForTarget <= maxTopForTarget) {
			nextTop = Math.min(Math.max(nextTop, minTopForTarget), maxTopForTarget);
		} else {
			nextTop = maxTopForTarget;
		}

		const maxScrollTop = Math.max(0, bodyEl.scrollHeight - viewHeight);
		const clampedTop = Math.min(Math.max(0, nextTop), maxScrollTop);

		if (Math.abs(clampedTop - bodyEl.scrollTop) > 1) {
			bodyEl.scrollTo({
				top: clampedTop,
				behavior: prefersReducedMotion() ? 'auto' : 'smooth'
			});
		}
	}

	async function switchToAdvancedMode() {
		viewMode = 'advanced';
		await tick();
		const firstControl = /** @type {HTMLElement | null} */ (
			advancedPanelEl?.querySelector(
				'select:not([disabled]), input:not([disabled]), textarea:not([disabled]), button:not([disabled])'
			)
		);
		const nextFocus = firstControl ?? advancedTabEl;
		if (nextFocus) {
			revealElementInBody(nextFocus);
			nextFocus.focus({ preventScroll: true });
		}
	}

	async function revealStageAndFocusAlt() {
		await tick();
		revealElementInBody(candidateAltInputEl ?? stageEl, {
			preferTopEl: isCompactStudioViewport() ? stageEl : null,
			companionEl: stageEl
		});
		candidateAltInputEl?.focus?.({ preventScroll: true });
	}

	/**
	 * @param {HTMLElement | null} previousTriggerEl
	 * @param {boolean} [preferValidationSelect]
	 */
	async function restoreControlsFocusAfterFailure(
		previousTriggerEl,
		preferValidationSelect = false
	) {
		await tick();
		/** @type {HTMLElement | null} */
		let focusTarget = null;
		if (preferValidationSelect && controlsEl) {
			const validationControls = Array.from(
				controlsEl.querySelectorAll(
					'[id$="-adv-state"]:not([disabled]), [id$="-adv-bike"]:not([disabled])'
				)
			).filter(
				/** @param {Element} el @returns {el is HTMLSelectElement} */ (el) =>
					el instanceof HTMLSelectElement
			);
			focusTarget = validationControls.find((el) => !el.value) ?? validationControls[0] ?? null;
		}
		if (
			!focusTarget &&
			previousTriggerEl instanceof HTMLElement &&
			previousTriggerEl.isConnected &&
			!previousTriggerEl.hasAttribute('disabled')
		) {
			focusTarget = previousTriggerEl;
		}
		if (!focusTarget) {
			focusTarget = viewMode === 'quick' ? quickGenerateBtnEl : advancedGenerateBtnEl;
		}
		if (focusTarget) {
			revealElementInBody(focusTarget, { companionEl: errorAlertEl });
			focusTarget.focus({ preventScroll: true });
		} else if (errorAlertEl) {
			revealElementInBody(errorAlertEl);
		}
	}

	async function generateCandidate() {
		const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
		const previousTriggerEl =
			activeEl instanceof HTMLElement && dialogEl?.contains(activeEl) ? activeEl : null;
		let generatedCandidate = false;
		let validationFailed = false;
		error = '';
		errorSource = 'generate';
		generating = true;

		try {
			const context = (await buildContext?.()) ?? {};
			if (requiresState && !selectedStateCode) {
				selectedStateCode = await resolveDefaultStateCode({
					currentStateCode: selectedStateCode,
					context
				});
			}
			if (requiresBikeVibe && !selectedBikeVibeId) {
				selectedBikeVibeId = resolveDefaultBikeVibeId({
					currentBikeVibeId: selectedBikeVibeId,
					context
				});
			}

			const validationError = validateArtworkStyleSelection({
				styleId,
				stateCode: selectedStateCode,
				bikeVibeId: selectedBikeVibeId
			});
			if (validationError) {
				error = validationError;
				errorSource = 'validation';
				viewMode = 'advanced';
				validationFailed = true;
			} else {
				const styleOptions = buildArtworkStyleOptions({
					styleId,
					stateCode: selectedStateCode,
					bikeVibeId: selectedBikeVibeId
				});

				const response = await fetch('/api/ai/generate-image', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({
						target,
						...(storageBucket ? { storageBucket } : {}),
						aspectRatio,
						styleId,
						toneId: moodId,
						prompt: userPrompt.trim() || null,
						styleOptions,
						context,
						articleId
					})
				});
				const result = await response.json().catch(() => ({}));
				if (!response.ok) {
					throw new Error(result?.error || 'Unable to generate artwork.');
				}
				if (!result?.url) {
					throw new Error('Image generation returned no image URL.');
				}

				const draftedAlt =
					sanitizeAltText(result.alt_text || result.altText || '', { imageUrl: result.url }) ||
					buildContextualCoverAlt({
						target,
						context,
						styleLabel: selectedStyle?.label || ''
					});
				const altGenerated = Boolean(result.alt_generated && (result.alt_text || result.altText));

				const candidateEntry = {
					id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
					url: result.url,
					altText: draftedAlt,
					altGenerated,
					styleId,
					styleLabel: selectedStyle?.label || 'Artwork',
					moodId: moodId || '',
					moodLabel: selectedMood?.label || 'Match style',
					prompt: userPrompt.trim(),
					createdAt: new Date().toISOString(),
					result
				};

				candidates = [
					candidateEntry,
					...candidates.filter((existing) => existing.url !== candidateEntry.url)
				];
				selectedCandidateId = candidateEntry.id;
				statusAnnouncement = altGenerated
					? 'Generated candidate ready with AI-drafted alt text.'
					: 'Generated candidate ready with contextual alt text.';
				generatedCandidate = true;
			}
		} catch (generationError) {
			error = generationError?.message || 'Unable to generate artwork.';
			errorSource = 'generate';
		} finally {
			generating = false;
		}

		if (generatedCandidate) {
			await revealStageAndFocusAlt();
		} else {
			await restoreControlsFocusAfterFailure(previousTriggerEl, validationFailed);
		}
	}

	function updateSelectedCandidateAlt(nextValue) {
		if (!selectedCandidate) return;
		const capped = String(nextValue ?? '').slice(0, LEARN_ALT_TEXT_MAX_LENGTH);
		candidates = candidates.map((entry) =>
			entry.id === selectedCandidate.id ? { ...entry, altText: capped, altGenerated: false } : entry
		);
	}

	/**
	 * @param {any} candidate
	 * @param {number} index
	 * @param {MouseEvent} event
	 */
	async function selectSessionCandidate(candidate, index, event) {
		selectedCandidateId = candidate.id;
		statusAnnouncement = `Selected candidate ${index + 1}: ${candidate.styleLabel}.`;
		const trigger = event.currentTarget;
		await tick();
		if (trigger instanceof HTMLElement && trigger.isConnected) {
			revealElementInBody(trigger);
		}
	}

	async function confirmSelectedCandidate() {
		if (!selectedCandidate?.result || applying || generating) return;
		let applied = false;
		error = '';
		errorSource = 'apply';
		applying = true;
		try {
			const resolvedAlt =
				sanitizeAltText(selectedCandidate.altText || '', { imageUrl: selectedCandidate.url }) ||
				sanitizeAltText(
					selectedCandidate.result?.alt_text || selectedCandidate.result?.altText || '',
					{ imageUrl: selectedCandidate.url }
				);
			await onApply?.({
				...selectedCandidate.result,
				alt_text: resolvedAlt,
				altText: resolvedAlt,
				assetId: selectedCandidate.result?.assetId || selectedCandidate.result?.asset?.id || null
			});
			applied = true;
			dismissModal();
		} catch (applyError) {
			error = applyError?.message || 'Unable to apply selected artwork.';
			errorSource = 'apply';
		} finally {
			applying = false;
		}

		if (!applied) {
			await tick();
			applyBtnEl?.focus?.({ preventScroll: true });
		}
	}
</script>

<dialog
	bind:this={dialogEl}
	class="artwork-studio-dialog"
	class:artwork-studio-dialog--stacked={stacked}
	aria-labelledby={titleId}
	aria-describedby={descId}
	onclose={handleDialogClose}
	oncancel={(event) => {
		event.preventDefault();
		unlockDocumentScroll();
		dismissModal();
	}}
	onclick={(event) => {
		if (isDialogBackdropClick(event) && !generating && !applying) {
			dismissModal();
		}
	}}
	onkeydown={handleDialogKeydown}
>
	<div class="artwork-studio-panel">
		<header class="artwork-studio-header">
			<div class="space-y-0.5 sm:space-y-1">
				<div class="flex flex-wrap items-center gap-2">
					<span class="artwork-studio-badge">
						<IconSparkles class="h-3.5 w-3.5" />
						<span>Artwork studio</span>
					</span>
					<span class="chip preset-tonal-surface text-xs">{aspectRatio}</span>
				</div>
				<h2 id={titleId} class="text-surface-50! m-0 text-lg font-bold tracking-tight sm:text-xl">
					{heading}
				</h2>
				<p
					id={descId}
					class="artwork-studio-muted m-0 hidden text-xs leading-relaxed sm:block sm:text-sm"
				>
					{description}
				</p>
			</div>
			<button
				type="button"
				class="btn-icon preset-tonal-surface shrink-0"
				onclick={dismissModal}
				disabled={applying}
				aria-label="Close artwork studio"
			>
				<IconX class="h-4 w-4" />
			</button>
		</header>

		<div bind:this={bodyEl} class="artwork-studio-body">
			<div bind:this={controlsEl} class="artwork-studio-controls">
				<RovingTabList
					ariaLabel="Studio controls mode"
					value={viewMode}
					values={STUDIO_CONTROL_MODES}
					onSelect={(nextMode) => (viewMode = nextMode)}
					class="artwork-mode-tabs"
				>
					<RovingTab
						id={`${uid}-tab-quick`}
						panelId={`${uid}-panel-quick`}
						value="quick"
						class={`artwork-mode-tab${viewMode === 'quick' ? ' artwork-mode-tab--active' : ''}`}
					>
						Quick generate
					</RovingTab>
					<RovingTab
						bind:elementRef={advancedTabEl}
						id={`${uid}-tab-advanced`}
						panelId={`${uid}-panel-advanced`}
						value="advanced"
						class={`artwork-mode-tab${viewMode === 'advanced' ? ' artwork-mode-tab--active' : ''}`}
					>
						<IconSlidersHorizontal class="h-3.5 w-3.5" />
						<span>Style, mood & prompt</span>
					</RovingTab>
				</RovingTabList>

				<TabPanelShell
					panelId={`${uid}-panel-quick`}
					tabId={`${uid}-tab-quick`}
					active={viewMode === 'quick'}
					class="border-surface-700/70 bg-surface-950/70 space-y-3 rounded-xl border p-3 sm:space-y-4 sm:p-4"
				>
					<div class="space-y-1 sm:space-y-1.5">
						<p class="m-0 text-sm font-semibold">One-click illustration</p>
						<p class="artwork-studio-muted m-0 text-xs leading-relaxed">
							Uses the details already entered on the form with
							<strong class="text-surface-50">{selectedStyle?.label || '3FP House Style'}</strong>
							{#if selectedMood}
								and <strong class="text-surface-50">{selectedMood.label}</strong> visual mood
							{/if}.
							<span class="hidden sm:inline">
								Nothing updates your live or draft cover until you click
								<strong class="text-surface-50">Apply artwork</strong>.
							</span>
						</p>
					</div>

					{#if requiresState && !selectedStateCode}
						<label class="block" for={`${uid}-quick-state`}>
							<span class="label mb-1">State or territory</span>
							<select
								id={`${uid}-quick-state`}
								class="select"
								bind:value={selectedStateCode}
								disabled={generating}
							>
								<option value="">Select a state</option>
								{#each US_STATE_OPTIONS as option (option.code)}
									<option value={option.code}>{option.name} ({option.code})</option>
								{/each}
							</select>
						</label>
					{/if}

					{#if requiresBikeVibe && !selectedBikeVibeId}
						<label class="block" for={`${uid}-quick-bike`}>
							<span class="label mb-1">Bike type or vibe</span>
							<select
								id={`${uid}-quick-bike`}
								class="select"
								bind:value={selectedBikeVibeId}
								disabled={generating}
							>
								<option value="">Select a bike vibe</option>
								{#each BIKE_VIBE_OPTIONS as option (option.id)}
									<option value={option.id}>{option.label}</option>
								{/each}
							</select>
						</label>
					{/if}

					<div class="flex flex-wrap items-center gap-2.5">
						<button
							bind:this={quickGenerateBtnEl}
							type="button"
							class="btn preset-filled-primary-500 gap-2"
							disabled={generating || applying}
							onclick={generateCandidate}
						>
							{#if generating}
								<IconLoader class="h-4 w-4 animate-spin" />
								<span>Generating…</span>
							{:else}
								<IconSparkles class="h-4 w-4" />
								<span>{candidates.length ? 'Generate another' : 'Generate candidate'}</span>
							{/if}
						</button>
						<button
							type="button"
							class="btn preset-tonal-surface gap-1.5 text-xs"
							onclick={switchToAdvancedMode}
						>
							<IconSlidersHorizontal class="h-3.5 w-3.5" />
							<span>Customize options</span>
						</button>
					</div>
				</TabPanelShell>

				<TabPanelShell
					bind:elementRef={advancedPanelEl}
					panelId={`${uid}-panel-advanced`}
					tabId={`${uid}-tab-advanced`}
					active={viewMode === 'advanced'}
					class="space-y-4"
				>
					<ArtworkStyleFields
						bind:styleId
						bind:stateCode={selectedStateCode}
						bind:bikeVibeId={selectedBikeVibeId}
						disabled={generating || applying}
						idPrefix={`${uid}-adv`}
						{buildContext}
					/>

					{#if error && errorSource === 'validation'}
						<div
							bind:this={errorAlertEl}
							class="card preset-tonal-warning p-3 text-sm"
							role="alert"
						>
							{error}
						</div>
					{/if}

					<div class="space-y-1.5">
						<label class="block" for={`${uid}-mood`}>
							<span class="label mb-1">Visual mood</span>
							<select
								id={`${uid}-mood`}
								class="select"
								bind:value={moodId}
								disabled={generating || applying}
							>
								<option value="">Match the style</option>
								{#each COVER_MOOD_OPTIONS as mood (mood.id)}
									<option value={mood.id}>{mood.label}</option>
								{/each}
							</select>
						</label>
						{#if selectedMood?.description}
							<p class="artwork-studio-muted m-0 text-xs leading-relaxed">
								{selectedMood.description}
							</p>
						{/if}
					</div>

					<label class="block" for={`${uid}-prompt`}>
						<span class="label mb-1">Optional steering prompt</span>
						<textarea
							id={`${uid}-prompt`}
							class="textarea min-h-24"
							bind:value={userPrompt}
							disabled={generating || applying}
							placeholder="Add landmarks, rider details, lighting, props, or scene ideas."
						></textarea>
					</label>

					{#if helperText}
						<p class="artwork-studio-muted m-0 text-xs">{helperText}</p>
					{/if}

					<button
						bind:this={advancedGenerateBtnEl}
						type="button"
						class="btn preset-filled-primary-500 gap-2"
						disabled={generating || applying}
						onclick={generateCandidate}
					>
						{#if generating}
							<IconLoader class="h-4 w-4 animate-spin" />
							<span>Generating…</span>
						{:else}
							<IconSparkles class="h-4 w-4" />
							<span>{candidates.length ? 'Generate another' : 'Generate candidate'}</span>
						{/if}
					</button>
				</TabPanelShell>

				{#if error && (errorSource === 'generate' || (errorSource === 'validation' && viewMode === 'quick'))}
					<div bind:this={errorAlertEl} class="card preset-tonal-warning p-3 text-sm" role="alert">
						{error}
					</div>
				{/if}
			</div>

			<div bind:this={stageEl} class="artwork-studio-stage">
				<div class="flex items-center justify-between gap-2">
					<span class="label">
						{#if selectedCandidate}
							Selected candidate
						{:else if currentImageUrl}
							Current cover (unchanged)
						{:else}
							Preview
						{/if}
					</span>
					{#if selectedCandidate}
						<span class="artwork-studio-muted text-xs">
							{selectedCandidate.styleLabel}
							{#if selectedCandidate.moodId}
								· {selectedCandidate.moodLabel}
							{/if}
						</span>
					{/if}
				</div>

				{#if selectedCandidate}
					<div class="border-surface-600/40 bg-surface-950 overflow-hidden rounded-xl border">
						<img
							src={selectedCandidate.url}
							alt={selectedCandidate.altText ||
								`Generated ${selectedCandidate.styleLabel} candidate`}
							class={`${stageAspectClass} artwork-studio-preview-media w-full object-contain`}
						/>
					</div>
					<div class="space-y-1.5">
						<div class="flex flex-wrap items-center justify-between gap-2">
							<label class="label m-0 text-xs" for={`${uid}-candidate-alt`}>
								Candidate alt text
							</label>
							<div class="flex items-center gap-2 text-xs">
								<span class="chip preset-tonal-surface text-[11px]">
									{selectedCandidate.altGenerated ? 'AI-drafted' : 'Contextual'}
								</span>
								<span class="artwork-studio-muted">
									{(selectedCandidate.altText || '').length}/{LEARN_ALT_TEXT_MAX_LENGTH}
								</span>
							</div>
						</div>
						<input
							bind:this={candidateAltInputEl}
							id={`${uid}-candidate-alt`}
							type="text"
							class="input text-sm"
							maxlength={LEARN_ALT_TEXT_MAX_LENGTH}
							value={selectedCandidate.altText || ''}
							disabled={applying}
							placeholder="Concise description of the generated illustration"
							oninput={(event) => updateSelectedCandidateAlt(event.currentTarget.value)}
						/>
					</div>
				{:else if currentImageUrl}
					<div
						class="border-surface-600/40 bg-surface-950 relative overflow-hidden rounded-xl border"
					>
						<img
							src={currentImageUrl}
							alt={currentImageAlt || 'Current cover preview'}
							class={`${stageAspectClass} artwork-studio-preview-media w-full object-contain opacity-80`}
						/>
						<div class="bg-surface-950/90 absolute bottom-2 left-2 rounded px-2.5 py-1 text-xs">
							Current cover — generate a candidate to compare
						</div>
					</div>
				{:else}
					<div
						class={`artwork-studio-muted artwork-studio-preview-placeholder border-surface-400 bg-surface-950/60 flex ${stageAspectClass} items-center justify-center rounded-xl border-2 border-dashed p-6 text-center text-sm`}
					>
						Generated candidates will appear here so you can compare them before applying.
					</div>
				{/if}

				{#if candidates.length > 0}
					<div class="space-y-2">
						<div class="flex items-center justify-between gap-2">
							<span class="artwork-studio-muted text-xs font-semibold tracking-wider uppercase">
								Session candidates ({candidates.length})
							</span>
							<span class="artwork-studio-muted text-xs">Click a thumbnail to compare</span>
						</div>
						<div class="artwork-candidate-grid">
							{#each candidates as candidate, index (candidate.id)}
								{@const isSelected = selectedCandidate?.id === candidate.id}
								<button
									type="button"
									class="artwork-candidate-thumb"
									class:artwork-candidate-thumb--selected={isSelected}
									aria-pressed={isSelected}
									onclick={(event) => selectSessionCandidate(candidate, index, event)}
								>
									<img src={candidate.url} alt="" class="aspect-[16/9] w-full object-cover" />
									<span class="artwork-candidate-caption">
										<span class="truncate"
											>{candidate.styleLabel}<span class="sr-only"
												>, select candidate {index + 1}</span
											></span
										>
										{#if isSelected}
											<IconCheck class="text-primary-400 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
										{/if}
									</span>
								</button>
							{/each}
						</div>
					</div>
				{/if}
			</div>
		</div>

		<p class="sr-only" role="status" aria-live="polite">{statusAnnouncement}</p>

		<footer class="artwork-studio-footer">
			{#if error && errorSource === 'apply'}
				<div
					bind:this={errorAlertEl}
					class="card preset-tonal-warning artwork-studio-footer-alert w-full text-xs sm:text-sm"
					role="alert"
				>
					{error}
				</div>
			{/if}
			<p class="artwork-studio-muted m-0 hidden text-xs sm:block">
				{#if selectedCandidate}
					Ready to apply the selected candidate to your form.
				{:else}
					Canceling leaves your current cover image unchanged.
				{/if}
			</p>
			<div class="flex flex-wrap items-center justify-end gap-2 sm:gap-2.5">
				<button
					type="button"
					class="btn preset-tonal-surface"
					onclick={dismissModal}
					disabled={applying}
				>
					Cancel
				</button>
				<button
					bind:this={applyBtnEl}
					type="button"
					class="btn preset-filled-primary-500 gap-2"
					disabled={!selectedCandidate || generating || applying}
					onclick={confirmSelectedCandidate}
				>
					{#if applying}
						<IconLoader class="h-4 w-4 animate-spin" />
						<span>Applying…</span>
					{:else}
						<IconCheck class="h-4 w-4" />
						<span>Apply artwork</span>
					{/if}
				</button>
			</div>
		</footer>
	</div>
</dialog>

<style>
	.artwork-studio-dialog {
		position: fixed;
		inset: auto 0 0;
		z-index: 60;
		margin: 0 auto;
		width: 100%;
		max-width: 62rem;
		max-height: 94dvh;
		padding: 0;
		border: none;
		background: transparent;
		color: var(--color-surface-50);
		overscroll-behavior: contain;
		--color-primary-contrast-500: var(--color-surface-950);
	}

	.artwork-studio-dialog::backdrop {
		background: rgb(0 0 0 / 82%);
	}

	.artwork-studio-dialog--stacked {
		z-index: 120;
	}

	.artwork-studio-dialog--stacked::backdrop {
		background: rgb(0 0 0 / 90%);
	}

	.artwork-studio-dialog--stacked .artwork-studio-panel {
		border-color: var(--color-surface-600);
		box-shadow: 0 28px 72px rgb(0 0 0 / 78%);
	}

	@media (min-width: 640px) {
		.artwork-studio-dialog {
			inset: 0;
			margin: auto;
			width: calc(100% - 2rem);
			max-height: 90dvh;
		}
	}

	.artwork-studio-muted {
		color: var(--color-surface-300);
	}

	.artwork-studio-dialog :global(:is(h1, h2, h3, h4, h5, h6)) {
		color: var(--color-surface-50);
	}

	.artwork-studio-dialog :global(:is(.input, .select, .textarea)) {
		background-color: var(--color-surface-950);
		border: 2px solid var(--color-surface-500);
		color: var(--color-surface-50);
		--tw-ring-color: transparent;
		color-scheme: dark;
	}

	.artwork-studio-dialog :global(:is(.input, .select, .textarea):focus) {
		border-color: var(--color-primary-500);
		--tw-ring-color: var(--color-primary-500);
	}

	.artwork-studio-dialog :global(:is(.input, .textarea)::placeholder) {
		color: var(--color-surface-400);
	}

	.artwork-studio-dialog
		:global(:is(.btn, .btn-icon):is(.preset-tonal-surface, [class*='preset-outlined'])) {
		background-color: var(--color-surface-950);
		border: 2px solid var(--color-surface-500);
		color: var(--color-surface-50);
	}

	.artwork-studio-dialog
		:global(
			:is(.btn, .btn-icon):is(.preset-tonal-surface, [class*='preset-outlined-surface']):hover:not(
					:disabled
				)
		) {
		border-color: var(--color-primary-500);
		color: var(--color-primary-500);
	}

	.artwork-studio-dialog :global(.chip.preset-tonal-surface) {
		background-color: var(--color-surface-800);
		border: 1px solid var(--color-surface-600);
		color: var(--color-surface-100);
	}

	.artwork-studio-dialog .card.preset-tonal-warning {
		background: var(--color-warning-500);
		border: 2px solid var(--color-warning-500);
		color: var(--color-surface-950);
		padding: 0.75rem;
	}

	.artwork-studio-dialog .artwork-studio-footer-alert {
		padding: 0.5rem 0.75rem;
	}

	.artwork-studio-dialog
		:global(
			:is(button, .input, .select, .textarea, [tabindex]:not([tabindex='-1'])):focus-visible
		) {
		outline: 2px solid var(--color-primary-500);
		outline-offset: 2px;
	}

	.artwork-studio-panel {
		display: flex;
		flex-direction: column;
		max-height: 94dvh;
		background: var(--color-surface-900);
		border: 1px solid var(--color-surface-700);
		border-radius: 1rem 1rem 0 0;
		overflow: hidden;
		box-shadow: 0 24px 60px rgb(0 0 0 / 60%);
	}

	@media (min-width: 640px) {
		.artwork-studio-panel {
			max-height: 90dvh;
			border-radius: 1rem;
		}
	}

	.artwork-studio-header {
		display: flex;
		align-items: flex-start;
		justify-content: space-between;
		gap: 0.75rem;
		padding: 0.625rem 0.875rem;
		border-bottom: 1px solid color-mix(in oklab, var(--color-surface-700) 65%, transparent);
		flex-shrink: 0;
	}

	@media (min-width: 640px) {
		.artwork-studio-header {
			gap: 1rem;
			padding: 1rem 1.25rem;
		}
	}

	.artwork-studio-badge {
		display: inline-flex;
		align-items: center;
		gap: 0.375rem;
		font-size: 0.7rem;
		font-weight: 700;
		letter-spacing: 0.08em;
		text-transform: uppercase;
		color: var(--color-primary-400);
	}

	.artwork-studio-body {
		display: grid;
		gap: 1rem;
		padding: 0.875rem;
		min-height: 0;
		overflow-y: auto;
		overscroll-behavior: contain;
		flex: 1 1 auto;
	}

	@media (min-width: 640px) {
		.artwork-studio-body {
			gap: 1.25rem;
			padding: 1.25rem;
		}
	}

	@media (min-width: 900px) {
		.artwork-studio-body {
			grid-template-columns: minmax(0, 1fr) minmax(0, 1.05fr);
			align-items: start;
		}
	}

	.artwork-studio-controls {
		display: flex;
		flex-direction: column;
		gap: 0.875rem;
	}

	@media (min-width: 640px) {
		.artwork-studio-controls {
			gap: 1rem;
		}
	}

	.artwork-studio-stage {
		display: flex;
		flex-direction: column;
		gap: 0.75rem;
	}

	.artwork-studio-preview-media {
		display: block;
		max-height: clamp(6.5rem, 34dvh, 22rem);
	}

	.artwork-studio-preview-placeholder {
		max-height: clamp(6.5rem, 28dvh, 16rem);
	}

	@media (min-width: 900px) {
		.artwork-studio-preview-media {
			max-height: clamp(7.5rem, 42dvh, 24rem);
		}
	}

	.artwork-studio-controls :global(.artwork-mode-tabs) {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: 0.25rem;
		padding: 0.25rem;
		border-radius: 0.75rem;
		background: var(--color-surface-950);
		border: 1px solid color-mix(in oklab, var(--color-surface-700) 70%, transparent);
	}

	.artwork-studio-controls :global(.artwork-mode-tab) {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		gap: 0.375rem;
		min-height: 2.75rem;
		padding: 0.45rem 0.65rem;
		border-radius: 0.5rem;
		font-size: 0.78rem;
		font-weight: 600;
		color: var(--color-surface-300);
		background: transparent;
		transition:
			background 150ms ease,
			color 150ms ease;
	}

	@media (pointer: coarse) {
		.artwork-studio-controls :global(.artwork-mode-tab) {
			min-width: 2.75rem;
			min-height: 2.75rem;
		}

		.artwork-studio-dialog :global(:is(button, a, label):is(.btn, .btn-sm, .btn-icon)) {
			min-width: 2.75rem;
			min-height: 2.75rem;
		}
	}

	.artwork-studio-controls :global(.artwork-mode-tab--active) {
		background: color-mix(in oklab, var(--color-primary-500) 20%, var(--color-surface-800));
		color: var(--color-surface-50);
	}

	.artwork-candidate-grid {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(7.25rem, 1fr));
		gap: 0.6rem;
	}

	.artwork-candidate-thumb {
		display: flex;
		flex-direction: column;
		overflow: hidden;
		border-radius: 0.65rem;
		border: 2px solid color-mix(in oklab, var(--color-surface-600) 45%, transparent);
		background: var(--color-surface-950);
		text-align: left;
		transition:
			border-color 150ms ease,
			transform 150ms ease;
	}

	.artwork-candidate-thumb:hover {
		border-color: var(--color-surface-400);
	}

	.artwork-candidate-thumb--selected {
		border-color: var(--color-primary-500);
		box-shadow: 0 0 0 1px color-mix(in oklab, var(--color-primary-500) 45%, transparent);
	}

	.artwork-candidate-caption {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 0.25rem;
		padding: 0.3rem 0.45rem;
		font-size: 0.68rem;
		color: var(--color-surface-200);
	}

	.artwork-studio-footer {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: flex-end;
		gap: 0.5rem;
		padding: 0.625rem 0.875rem;
		padding-bottom: calc(0.625rem + env(safe-area-inset-bottom));
		border-top: 1px solid color-mix(in oklab, var(--color-surface-700) 65%, transparent);
		background: color-mix(in oklab, var(--color-surface-950) 75%, var(--color-surface-900));
		flex-shrink: 0;
	}

	@media (min-width: 640px) {
		.artwork-studio-footer {
			justify-content: space-between;
			gap: 0.75rem;
			padding: 0.875rem 1.25rem;
		}
	}
</style>
