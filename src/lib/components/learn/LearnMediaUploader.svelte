<script>
	import { onDestroy } from 'svelte';
	import IconCheck from '@lucide/svelte/icons/check';
	import IconCopy from '@lucide/svelte/icons/copy';
	import IconExternalLink from '@lucide/svelte/icons/external-link';
	import IconEye from '@lucide/svelte/icons/eye';
	import IconFile from '@lucide/svelte/icons/file';
	import IconFileImage from '@lucide/svelte/icons/file-image';
	import IconFileSpreadsheet from '@lucide/svelte/icons/file-spreadsheet';
	import IconFileText from '@lucide/svelte/icons/file-text';
	import IconImage from '@lucide/svelte/icons/image';
	import IconLoader from '@lucide/svelte/icons/loader-circle';
	import IconSearch from '@lucide/svelte/icons/search';
	import IconSparkles from '@lucide/svelte/icons/sparkles';
	import IconUpload from '@lucide/svelte/icons/upload';
	import IconX from '@lucide/svelte/icons/x';
	import {
		acquireDocumentScrollLock,
		isDialogBackdropClick,
		restoreDialogFocus
	} from '#lib/components/ui/modalDialog.js';
	import {
		LEARN_ALT_TEXT_MAX_LENGTH,
		buildLearnImageMarkdownSnippet,
		sanitizeAltText
	} from '#lib/learn/altText';

	/** @type {Record<string, any>} */
	let {
		articleId = '',
		uploaded = [],
		heading = 'Media Library',
		description = '',
		allowUpload = true,
		embedded = false,
		onInsertSnippet = null,
		onInsertMedia = null,
		onAssetsUploaded = null,
		onUploadingChange = null,
		getContext = null
	} = $props();

	const fileInputId = $props.id();

	const FILTERS = [
		{ value: 'all', label: 'All files' },
		{ value: 'images', label: 'Images' },
		{ value: 'documents', label: 'Documents' }
	];

	let loading = $state(false);
	let error = $state('');
	let statusNotice = $state('');
	let search = $state('');
	let activeFilter = $state('all');
	let currentPage = $state(1);
	let copiedAssetId = $state('');
	let insertedAssetId = $state('');
	let copiedNotice = $state('');
	let previewAssetId = $state('');
	let pendingAltFocusAssetKey = $state('');
	/** @type {HTMLDialogElement | null} */
	let previewDialog = $state(null);
	/** @type {HTMLInputElement | null} */
	let searchInputEl = $state(null);
	/** @type {HTMLInputElement | null} */
	let fileInputEl = $state(null);
	/** @type {HTMLElement | null} */
	let lastPreviewTrigger = null;
	/** @type {(() => void) | null} */
	let releasePreviewScrollLock = null;
	/** @type {any[]} */
	let localUploads = $state([]);
	/** @type {Record<string, any>} */
	let assetOverrides = $state({});
	let results = $derived.by(() => {
		const seen = new Set();
		const merged = [];
		for (const item of [...localUploads, ...(Array.isArray(uploaded) ? uploaded : [])]) {
			if (!item) continue;
			const key = item.id || item.url || item.public_url;
			if (key && seen.has(key)) continue;
			if (key) seen.add(key);
			merged.push(item);
		}
		return merged;
	});
	const PAGE_SIZE = 12;

	function updateAssetOverride(assetKey, patch) {
		if (!assetKey) return;
		assetOverrides = {
			...assetOverrides,
			[assetKey]: {
				...(assetOverrides[assetKey] || {}),
				...patch
			}
		};
	}

	function buildSnippet(item) {
		if (!item?.url) return '';
		if (item.isImage || (item.mimeType || '').startsWith('image/')) {
			return buildLearnImageMarkdownSnippet({
				url: item.url,
				altText: item.altText,
				isDecorative: item.isDecorative
			});
		}
		return `[${item.fileName}](${item.url})`;
	}

	function normalizeAsset(item) {
		const mimeType = item?.mimeType ?? item?.mime_type ?? '';
		const fileName = item?.fileName ?? item?.file_name ?? 'Asset';
		const normalizedArticleId = item?.articleId ?? item?.article_id ?? '';
		const url = item?.url ?? item?.public_url ?? '';
		const metadata = item?.metadata && typeof item.metadata === 'object' ? item.metadata : {};
		const assetKey = item?.id || url || fileName;
		const override = assetOverrides[assetKey] || null;
		const initialAlt = sanitizeAltText(item?.altText ?? item?.alt_text ?? '', {
			fileName,
			imageUrl: url
		});
		const initialDecorative = Boolean(item?.isDecorative ?? metadata.is_decorative);
		const initialAltGenerated = Boolean(item?.altGenerated ?? metadata.alt_generated);
		return {
			id: item?.id,
			assetKey,
			articleId: normalizedArticleId,
			url,
			fileName,
			mimeType,
			sizeBytes: item?.sizeBytes ?? item?.size_bytes ?? null,
			createdAt: item?.createdAt ?? item?.created_at ?? '',
			sourceType: item?.sourceType ?? item?.source_type ?? 'upload',
			sourcePath: item?.sourcePath ?? item?.source_path ?? '',
			usageKind: item?.usageKind ?? item?.usage_kind ?? 'attachment',
			altText: override?.altText !== undefined ? override.altText : initialAlt,
			isDecorative:
				override?.isDecorative !== undefined ? Boolean(override.isDecorative) : initialDecorative,
			altGenerated:
				override?.altGenerated !== undefined ? Boolean(override.altGenerated) : initialAltGenerated,
			savingAlt: Boolean(override?.savingAlt),
			draftingAlt: Boolean(override?.draftingAlt),
			isImage: mimeType.startsWith('image/'),
			isPdf: mimeType === 'application/pdf',
			isCsv: mimeType === 'text/csv' || fileName.toLowerCase().endsWith('.csv'),
			isAttachedToArticle: Boolean(
				articleId && normalizedArticleId && normalizedArticleId === articleId
			)
		};
	}

	let displayItems = $derived(results.map(normalizeAsset));
	let previewAsset = $derived(
		displayItems.find((item) => item.assetKey === previewAssetId || item.id === previewAssetId) ??
			null
	);
	function lockPreviewScroll() {
		if (!releasePreviewScrollLock) {
			releasePreviewScrollLock = acquireDocumentScrollLock();
		}
	}

	function unlockPreviewScroll() {
		releasePreviewScrollLock?.();
		releasePreviewScrollLock = null;
	}

	onDestroy(() => {
		unlockPreviewScroll();
	});

	$effect(() => {
		if (previewAsset && previewDialog && !previewDialog.open) {
			lockPreviewScroll();
			try {
				previewDialog.showModal();
			} catch (showError) {
				unlockPreviewScroll();
				throw showError;
			}
			if (!previewDialog.open) {
				unlockPreviewScroll();
				return;
			}
		} else if (!previewAsset) {
			unlockPreviewScroll();
		}
		if (previewAsset && previewDialog?.open && pendingAltFocusAssetKey === previewAsset.assetKey) {
			pendingAltFocusAssetKey = '';
			focusAltInput(previewAsset);
		}
	});

	/**
	 * @param {any} item
	 * @param {MouseEvent} event
	 */
	function openAssetPreview(item, event) {
		error = '';
		lastPreviewTrigger = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
		previewAssetId = item.assetKey;
	}

	function closePreviewDialog() {
		if (previewDialog?.open) {
			previewDialog.close();
		}
		unlockPreviewScroll();
	}

	/**
	 * @param {MouseEvent} event
	 */
	function handlePreviewBackdropClick(event) {
		if (isDialogBackdropClick(event)) {
			closePreviewDialog();
		}
	}

	function handlePreviewClose() {
		unlockPreviewScroll();
		previewAssetId = '';
		pendingAltFocusAssetKey = '';
		const trigger = lastPreviewTrigger;
		lastPreviewTrigger = null;
		restoreDialogFocus(trigger, [searchInputEl, fileInputEl]);
	}

	let visibleFilters = $derived(
		articleId ? [...FILTERS, { value: 'article', label: 'This article' }] : FILTERS
	);
	let filteredItems = $derived.by(() => {
		const term = search.trim().toLowerCase();
		return displayItems.filter((item) => {
			if (activeFilter === 'images' && !item.isImage) return false;
			if (activeFilter === 'documents' && item.isImage) return false;
			if (activeFilter === 'article' && !item.isAttachedToArticle) return false;
			if (!term) return true;

			return [item.fileName, item.mimeType, item.sourcePath, item.usageKind, item.altText]
				.filter(Boolean)
				.some((value) => value.toLowerCase().includes(term));
		});
	});
	let totalPages = $derived(Math.max(1, Math.ceil(filteredItems.length / PAGE_SIZE)));
	let pagedItems = $derived.by(() => {
		const start = (currentPage - 1) * PAGE_SIZE;
		return filteredItems.slice(start, start + PAGE_SIZE);
	});

	$effect(() => {
		if (currentPage > totalPages) currentPage = totalPages;
		if (currentPage < 1) currentPage = 1;
	});

	function formatSize(sizeBytes) {
		if (!sizeBytes || Number.isNaN(sizeBytes)) return '';
		if (sizeBytes < 1024) return `${sizeBytes} B`;
		if (sizeBytes < 1024 * 1024) return `${Math.round(sizeBytes / 1024)} KB`;
		return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`;
	}

	function formatDate(value) {
		if (!value) return '';
		const date = new Date(value);
		if (Number.isNaN(date.getTime())) return '';
		return new Intl.DateTimeFormat(undefined, {
			month: 'short',
			day: 'numeric',
			year: 'numeric'
		}).format(date);
	}

	function getPreviewIcon(item) {
		if (item?.isImage) return IconImage;
		if (item?.isPdf) return IconFileText;
		if (item?.isCsv) return IconFileSpreadsheet;
		return IconFile;
	}

	function focusAltInput(item) {
		if (typeof document === 'undefined' || !item?.assetKey) return;
		document.getElementById(`dialog-alt-input-${item.assetKey}`)?.focus();
	}

	async function persistAssetAlt(item, overrides = {}) {
		if (!item?.id || !item?.isImage) return;
		const nextDecorative =
			overrides.isDecorative !== undefined ? Boolean(overrides.isDecorative) : item.isDecorative;
		const rawAlt = overrides.altText !== undefined ? overrides.altText : item.altText;
		const sanitized = nextDecorative
			? ''
			: sanitizeAltText(rawAlt, {
					fileName: item.fileName,
					imageUrl: item.url
				});

		if (!nextDecorative && String(rawAlt || '').trim() && !sanitized) {
			error = `Alt text for ${item.fileName} must describe the image rather than repeating its filename.`;
			statusNotice = error;
			return;
		}

		if (!nextDecorative && sanitized && sanitized !== rawAlt) {
			updateAssetOverride(item.assetKey, { altText: sanitized });
		}

		updateAssetOverride(item.assetKey, { savingAlt: true });
		try {
			await fetch('/api/learn/assets', {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					assetId: item.id,
					altText: sanitized,
					isDecorative: nextDecorative
				})
			});
		} catch {
			// Non-blocking persistence; local state still drives markdown snippet insertion.
		} finally {
			updateAssetOverride(item.assetKey, { savingAlt: false });
		}
	}

	async function draftAssetAlt(item) {
		if (!item?.isImage || item.draftingAlt) return;
		error = '';
		copiedNotice = '';
		updateAssetOverride(item.assetKey, { draftingAlt: true });
		statusNotice = `Drafting AI alt text for ${item.fileName}…`;

		try {
			const ctx = getContext?.() ?? {};
			const response = await fetch('/api/learn/ai', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					action: 'draft_asset_alt',
					...(item.id ? { assetId: item.id } : {}),
					imageUrl: item.url,
					mimeType: item.mimeType,
					title: ctx.title || '',
					content: ctx.bodyMarkdown || ''
				})
			});
			const result = await response.json().catch(() => ({}));
			const drafted = sanitizeAltText(result?.altText ?? result?.alt_text ?? '', {
				fileName: item.fileName,
				imageUrl: item.url
			});
			if (!response.ok || !drafted) {
				statusNotice = `AI alt-text drafting is unavailable right now for ${item.fileName}. Enter alt text manually below.`;
				focusAltInput(item);
				return;
			}

			updateAssetOverride(item.assetKey, {
				altText: drafted,
				isDecorative: Boolean(result?.isDecorative),
				altGenerated: true
			});
			statusNotice = `AI drafted alt text for ${item.fileName}. Review or edit before inserting.`;
		} catch {
			statusNotice = `AI alt-text drafting timed out for ${item.fileName}. Enter alt text manually below.`;
			focusAltInput(item);
		} finally {
			updateAssetOverride(item.assetKey, { draftingAlt: false });
		}
	}

	/**
	 * @param {any} item
	 * @param {MouseEvent | null} [event]
	 */
	function requireReadySnippet(item, event = null) {
		const snippet = buildSnippet(item);
		if (snippet) return snippet;
		if (item?.isImage) {
			error = `Add descriptive alt text for ${item.fileName} (not a filename) or mark it decorative before inserting.`;
			statusNotice = error;
			const dialogOpenForItem = previewDialog?.open && previewAsset?.assetKey === item.assetKey;
			if (dialogOpenForItem) {
				focusAltInput(item);
			} else {
				if (event?.currentTarget instanceof HTMLElement) {
					lastPreviewTrigger = event.currentTarget;
				}
				pendingAltFocusAssetKey = item.assetKey;
				previewAssetId = item.assetKey;
			}
		}
		return '';
	}

	async function copySnippet(item) {
		const snippet = requireReadySnippet(item);
		if (!snippet) return;
		error = '';
		void persistAssetAlt(item);

		try {
			await navigator.clipboard.writeText(snippet);
			copiedAssetId = item.assetKey;
			insertedAssetId = '';
			copiedNotice = `${item.fileName} copied. Paste it into the article body.`;
			statusNotice = copiedNotice;
		} catch (copyError) {
			error = copyError?.message || 'Unable to copy the asset link.';
		}
	}

	/**
	 * @param {any} item
	 * @param {MouseEvent | null} [event]
	 */
	async function insertSnippet(item, event = null) {
		const snippet = requireReadySnippet(item, event);
		if (!snippet) return false;
		error = '';
		void persistAssetAlt(item);

		const inserted = onInsertMedia
			? onInsertMedia({
					id: item.id,
					url: item.url,
					altText: item.altText,
					fileName: item.fileName,
					isImage: item.isImage,
					isDecorative: item.isDecorative,
					markdown: snippet
				})
			: onInsertSnippet?.(snippet);
		if (inserted) {
			insertedAssetId = item.assetKey;
			copiedAssetId = '';
			copiedNotice = `${item.fileName} inserted into the article.`;
			statusNotice = copiedNotice;
			return true;
		}

		await copySnippet(item);
		return false;
	}

	async function insertFromPreview(item) {
		const inserted = await insertSnippet(item);
		if (inserted) {
			previewDialog?.close();
		}
	}

	/**
	 * @param {File[]} selectedFiles
	 */
	async function uploadFiles(selectedFiles) {
		if (!allowUpload || !selectedFiles.length) return;
		if (selectedFiles.length > 8) {
			error = 'You can upload up to 8 files at a time.';
			return;
		}
		if (selectedFiles.reduce((total, file) => total + file.size, 0) > 64 * 1024 * 1024) {
			error = 'Choose files totaling no more than 64 MB per upload.';
			return;
		}
		error = '';
		copiedNotice = '';
		statusNotice = 'Uploading files and drafting image alt text…';
		loading = true;
		onUploadingChange?.(true);

		try {
			const ctx = getContext?.() ?? {};
			const payload = new FormData();
			for (const file of selectedFiles) payload.append('files', file);
			if (articleId) payload.append('articleId', articleId);
			if (ctx.title) payload.append('articleTitle', ctx.title);
			if (ctx.bodyMarkdown) payload.append('bodyMarkdown', ctx.bodyMarkdown);

			const response = await fetch('/api/learn/assets', {
				method: 'POST',
				body: payload
			});
			const body = await response.json().catch(() => ({}));
			if (!response.ok) {
				throw new Error(body?.error || 'Upload failed.');
			}

			const uploadedBatch = Array.isArray(body?.files) ? body.files : [];
			localUploads = [...uploadedBatch, ...localUploads];
			onAssetsUploaded?.(uploadedBatch);
			currentPage = 1;

			const uploadedImages = uploadedBatch.filter((item) =>
				String(item?.mimeType ?? '').startsWith('image/')
			);
			const summary = body?.aiAltSummary ?? {};
			if (uploadedImages.length) {
				if ((summary.unavailable ?? 0) > 0 && (summary.generated ?? 0) === 0) {
					statusNotice = `Uploaded ${uploadedImages.length} image(s). AI alt-text suggestions are unavailable right now—enter alt text manually below before inserting.`;
				} else if ((summary.unavailable ?? 0) > 0) {
					statusNotice = `Uploaded ${uploadedImages.length} image(s). AI drafted ${summary.generated} description(s); enter alt text manually for ${summary.unavailable} image(s).`;
				} else {
					statusNotice = `Uploaded ${uploadedImages.length} image(s) with AI-drafted alt text. Review or edit each description before inserting.`;
				}
			} else {
				statusNotice = `Uploaded ${uploadedBatch.length} file(s).`;
			}
		} catch (uploadError) {
			error = /** @type {any} */ (uploadError)?.message || 'Upload failed.';
			statusNotice = '';
		} finally {
			loading = false;
			onUploadingChange?.(false);
		}
	}

	/**
	 * @param {Event & { currentTarget: HTMLInputElement }} event
	 */
	function handleFileInputChange(event) {
		const selected = Array.from(event.currentTarget.files ?? []);
		event.currentTarget.value = '';
		if (selected.length) {
			void uploadFiles(selected);
		}
	}
</script>

<section
	class={embedded
		? 'min-w-0 space-y-4 [color-scheme:dark]'
		: 'border-surface-700 bg-surface-900 min-w-0 space-y-4 border-2 p-4 [color-scheme:dark] sm:p-5'}
>
	<div class="flex min-w-0 flex-wrap items-start justify-between gap-4">
		<div class="min-w-0 space-y-1">
			{#if !embedded && heading}
				<p class="text-primary-500 m-0 text-xs font-black tracking-[0.2em] uppercase">{heading}</p>
			{/if}
			<p class="text-surface-300 m-0 min-w-0 text-sm wrap-anywhere">
				{description ||
					'Select files to upload immediately, review image alt text, and insert media into the article.'}
			</p>
		</div>

		{#if allowUpload}
			<div class="flex min-w-0 flex-wrap items-center gap-3">
				<label
					for={fileInputId}
					class="bg-secondary-500 text-surface-50 hover:bg-primary-500 hover:text-surface-950 focus-within:outline-primary-500 inline-flex min-h-11 cursor-pointer items-center gap-2 px-4 py-2.5 text-xs font-black tracking-[0.16em] uppercase transition focus-within:outline-2 focus-within:outline-offset-2 pointer-coarse:min-h-11 pointer-coarse:min-w-11 {loading
						? 'pointer-events-none opacity-60'
						: ''}"
				>
					{#if loading}
						<IconLoader class="h-4 w-4 motion-safe:animate-spin" aria-hidden="true" />
						<span>Uploading…</span>
					{:else}
						<IconUpload class="h-4 w-4" aria-hidden="true" />
						<span>Select files</span>
					{/if}
					<input
						bind:this={fileInputEl}
						id={fileInputId}
						class="sr-only"
						type="file"
						multiple
						disabled={loading}
						accept="image/jpeg,image/png,image/webp,image/gif,application/pdf,text/csv"
						onchange={handleFileInputChange}
					/>
				</label>
			</div>
		{/if}
	</div>

	<div class="min-w-0" aria-live="polite" role="status">
		{#if copiedNotice}
			<div
				class="border-primary-500 bg-surface-950 text-surface-50 flex min-w-0 items-start gap-3 border-2 p-3 text-sm"
			>
				<IconCheck class="text-primary-500 mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
				<p class="m-0 min-w-0 wrap-anywhere">{copiedNotice}</p>
			</div>
		{:else if statusNotice}
			<p
				class="border-primary-500 bg-surface-950 text-surface-200 m-0 min-w-0 border-l-4 px-3 py-2 text-xs font-medium wrap-anywhere"
			>
				{statusNotice}
			</p>
		{/if}
	</div>

	{#if error}
		<p
			class="bg-tertiary-500 text-surface-950 m-0 min-w-0 px-3 py-2 text-sm font-bold wrap-anywhere"
			role="alert"
		>
			{error}
		</p>
	{/if}

	{#if displayItems.length}
		<div class="flex min-w-0 flex-col gap-3 md:flex-row md:items-center md:justify-between">
			<label class="relative block min-w-0 md:max-w-md md:flex-1">
				<span class="sr-only">Search media library</span>
				<IconSearch
					class="text-surface-400 pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2"
					aria-hidden="true"
				/>
				<input
					bind:this={searchInputEl}
					class="bg-surface-950 text-surface-50 placeholder:text-surface-400 border-surface-600 focus:border-primary-500 h-10 w-full min-w-0 border-2 pr-3 pl-10 text-sm pointer-coarse:min-h-11 pointer-coarse:min-w-11"
					type="search"
					placeholder="Search files, alt text, types, or paths"
					bind:value={search}
					oninput={() => {
						currentPage = 1;
					}}
				/>
			</label>

			<div class="flex min-w-0 flex-wrap gap-1.5" role="group" aria-label="Filter media files">
				{#each visibleFilters as filter}
					<button
						type="button"
						aria-pressed={activeFilter === filter.value}
						class="inline-flex min-h-9 items-center justify-center border-2 px-3 py-1.5 text-xs font-black tracking-[0.14em] uppercase transition pointer-coarse:min-h-11 pointer-coarse:min-w-11 {activeFilter ===
						filter.value
							? 'bg-primary-500 border-primary-500 text-surface-950'
							: 'bg-surface-950 border-surface-700 text-surface-50 hover:border-primary-500'}"
						onclick={() => {
							activeFilter = filter.value;
							currentPage = 1;
						}}
					>
						{filter.label}
					</button>
				{/each}
			</div>
		</div>

		{#if filteredItems.length}
			<div class="grid min-w-0 grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
				{#each pagedItems as item (item.assetKey)}
					<div
						class="border-surface-700 bg-surface-950 flex min-w-0 flex-col justify-between border-2"
					>
						<div
							class="bg-surface-900 border-surface-800 flex h-28 w-full items-center justify-center overflow-hidden border-b-2 sm:h-44"
						>
							{#if item.isImage}
								<img
									class="h-full w-full object-cover"
									src={item.url}
									alt=""
									aria-hidden="true"
									loading="lazy"
								/>
							{:else}
								{@const PreviewIcon = getPreviewIcon(item)}
								<div
									class="flex min-w-0 flex-col items-center gap-2 px-4 text-center sm:px-6"
									aria-hidden="true"
								>
									<PreviewIcon class="h-8 w-8 shrink-0 opacity-70 sm:h-10 sm:w-10" />
									<p class="m-0 min-w-0 text-xs font-bold wrap-anywhere uppercase">
										{item.mimeType || 'Document'}
									</p>
								</div>
							{/if}
						</div>

						<div class="flex min-w-0 flex-1 flex-col justify-between gap-3 p-4">
							<div class="min-w-0 space-y-2">
								<div class="flex min-w-0 items-start justify-between gap-3">
									<p class="m-0 line-clamp-2 min-w-0 text-sm font-bold wrap-anywhere">
										{item.fileName}
									</p>
									<div
										class="flex shrink-0 flex-wrap justify-end gap-1 text-[10px] font-bold uppercase"
									>
										{#if item.usageKind}
											<span class="bg-surface-800 text-surface-200 px-2 py-0.5"
												>{item.usageKind}</span
											>
										{/if}
										{#if item.altGenerated && !item.isDecorative}
											<span class="bg-secondary-500 text-surface-50 px-2 py-0.5">AI alt</span>
										{/if}
										{#if item.isAttachedToArticle}
											<span class="bg-primary-500 text-surface-950 px-2 py-0.5">attached</span>
										{/if}
									</div>
								</div>

								<div class="text-surface-400 flex min-w-0 flex-wrap gap-x-3 gap-y-1 text-xs">
									<span class="min-w-0 wrap-anywhere">{item.mimeType || 'file'}</span>
									{#if item.sizeBytes}
										<span>{formatSize(item.sizeBytes)}</span>
									{/if}
									{#if item.createdAt}
										<span>{formatDate(item.createdAt)}</span>
									{/if}
								</div>
							</div>

							{#if item.isImage}
								{#if item.isDecorative}
									<p class="text-surface-400 m-0 min-w-0 truncate text-xs">Decorative image</p>
								{:else if item.altText}
									<p class="text-surface-300 m-0 min-w-0 truncate text-xs" title={item.altText}>
										{item.altText}
									</p>
								{:else}
									<p class="text-primary-500 m-0 min-w-0 truncate text-xs font-semibold">
										Alt text needed
									</p>
								{/if}
							{/if}

							<div class="flex min-w-0 flex-wrap gap-2">
								<button
									class="bg-primary-500 text-surface-950 hover:bg-tertiary-500 inline-flex min-h-9 items-center gap-2 px-3.5 py-1.5 text-xs font-black tracking-[0.14em] uppercase transition pointer-coarse:min-h-11 pointer-coarse:min-w-11"
									type="button"
									onclick={(event) => insertSnippet(item, event)}
								>
									{#if insertedAssetId === item.assetKey}
										<IconCheck class="h-4 w-4 shrink-0" aria-hidden="true" />
										<span>Inserted<span class="sr-only">, {item.fileName} into article</span></span>
									{:else}
										<IconFileImage class="h-4 w-4 shrink-0" aria-hidden="true" />
										<span>Insert<span class="sr-only">, {item.fileName} into article</span></span>
									{/if}
								</button>
								<button
									class="border-surface-600 text-surface-50 hover:border-primary-500 hover:text-primary-500 inline-flex min-h-9 items-center gap-2 border-2 px-3.5 py-1.5 text-xs font-black tracking-[0.14em] uppercase transition pointer-coarse:min-h-11 pointer-coarse:min-w-11"
									type="button"
									onclick={(event) => openAssetPreview(item, event)}
								>
									<IconEye class="h-4 w-4 shrink-0" aria-hidden="true" />
									<span>Preview<span class="sr-only">, {item.fileName}</span></span>
								</button>
							</div>
						</div>
					</div>
				{/each}
			</div>

			{#if totalPages > 1}
				<div class="flex min-w-0 flex-wrap items-center justify-between gap-3">
					<p class="text-surface-300 m-0 text-xs">
						Showing {(currentPage - 1) * PAGE_SIZE + 1}–{Math.min(
							currentPage * PAGE_SIZE,
							filteredItems.length
						)} of {filteredItems.length}
					</p>
					<div class="flex min-w-0 flex-wrap items-center gap-2">
						<button
							class="border-surface-600 text-surface-50 hover:border-primary-500 inline-flex min-h-9 items-center justify-center border-2 px-3 py-1 text-xs font-bold uppercase disabled:opacity-40 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
							type="button"
							disabled={currentPage <= 1}
							onclick={() => {
								if (currentPage > 1) currentPage -= 1;
							}}
						>
							Previous
						</button>
						<p class="text-surface-300 m-0 text-xs">Page {currentPage} / {totalPages}</p>
						<button
							class="border-surface-600 text-surface-50 hover:border-primary-500 inline-flex min-h-9 items-center justify-center border-2 px-3 py-1 text-xs font-bold uppercase disabled:opacity-40 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
							type="button"
							disabled={currentPage >= totalPages}
							onclick={() => {
								if (currentPage < totalPages) currentPage += 1;
							}}
						>
							Next
						</button>
					</div>
				</div>
			{/if}
		{:else}
			<div class="border-surface-700 bg-surface-950 text-surface-300 min-w-0 border-2 p-6 text-sm">
				No assets match that search yet.
			</div>
		{/if}
	{:else if !allowUpload}
		<div class="border-surface-700 bg-surface-950 text-surface-300 min-w-0 border-2 p-6 text-sm">
			No archive files are currently available.
		</div>
	{/if}
</section>

{#if previewAsset}
	<dialog
		bind:this={previewDialog}
		class="border-surface-700 border-t-primary-500 bg-surface-950 text-surface-50 backdrop:bg-surface-950/80 fixed inset-0 m-auto w-[calc(100%-2rem)] max-w-[min(56rem,calc(100vw-2rem))] min-w-0 overflow-hidden border-2 border-t-4 p-0 [color-scheme:dark]"
		aria-label={`Preview ${previewAsset.fileName}`}
		onclose={handlePreviewClose}
		oncancel={unlockPreviewScroll}
		onclick={handlePreviewBackdropClick}
	>
		<div class="flex max-h-[90dvh] min-w-0 flex-col">
			<div class="border-surface-800 flex min-w-0 items-start justify-between gap-4 border-b-2 p-5">
				<div class="min-w-0 space-y-1">
					<p class="m-0 min-w-0 text-lg font-black wrap-anywhere uppercase">
						{previewAsset.fileName}
					</p>
					<div class="text-surface-400 flex min-w-0 flex-wrap gap-x-3 gap-y-1 text-xs">
						<span class="min-w-0 wrap-anywhere">{previewAsset.mimeType || 'file'}</span>
						{#if previewAsset.sizeBytes}
							<span>{formatSize(previewAsset.sizeBytes)}</span>
						{/if}
						{#if previewAsset.createdAt}
							<span>{formatDate(previewAsset.createdAt)}</span>
						{/if}
					</div>
				</div>
				<button
					class="border-surface-600 text-surface-50 hover:bg-primary-500 hover:border-primary-500 hover:text-surface-950 inline-flex min-h-9 min-w-9 shrink-0 items-center justify-center border-2 p-2 transition pointer-coarse:min-h-11 pointer-coarse:min-w-11"
					type="button"
					aria-label="Close media preview"
					onclick={closePreviewDialog}
				>
					<IconX class="h-4 w-4" aria-hidden="true" />
				</button>
			</div>

			<div class="min-w-0 flex-1 overflow-auto p-5">
				{#if previewAsset.isImage}
					<img
						class="mx-auto max-h-[52vh] max-w-full object-contain"
						src={previewAsset.url}
						alt={previewAsset.isDecorative
							? ''
							: previewAsset.altText || `Preview of ${previewAsset.fileName}`}
					/>
				{:else if previewAsset.isPdf}
					<iframe
						class="border-surface-700 bg-surface-900 h-[60vh] w-full min-w-0 border-2"
						src={previewAsset.url}
						title={previewAsset.fileName}
					></iframe>
				{:else}
					{@const PreviewIcon = getPreviewIcon(previewAsset)}
					<div
						class="border-surface-700 bg-surface-900 flex h-[32vh] min-w-0 flex-col items-center justify-center border-2 px-6 text-center"
					>
						<PreviewIcon class="h-14 w-14 opacity-65" />
						<p class="m-0 mt-4 text-base font-bold uppercase">
							Preview not embedded for this file type
						</p>
						<p class="text-surface-300 m-0 mt-2 max-w-xl text-sm">
							Use the actions below to copy a markdown link or open the file directly.
						</p>
					</div>
				{/if}

				{#if previewAsset.sourcePath}
					<p class="text-surface-400 m-0 mt-4 min-w-0 text-xs wrap-anywhere">
						{previewAsset.sourcePath}
					</p>
				{/if}

				{#if error}
					<p
						class="bg-tertiary-500 text-surface-950 m-0 mt-4 min-w-0 px-3 py-2 text-sm font-bold wrap-anywhere"
						role="alert"
					>
						{error}
					</p>
				{/if}

				<div class="min-w-0" role="status" aria-live="polite">
					{#if !error && statusNotice && !copiedNotice}
						<p
							class="border-primary-500 bg-surface-900 text-surface-200 m-0 mt-4 min-w-0 border-l-4 px-3 py-2 text-xs font-medium wrap-anywhere"
						>
							{statusNotice}
						</p>
					{/if}
				</div>

				{#if previewAsset.isImage}
					<div class="border-surface-700 bg-surface-900 mt-4 min-w-0 space-y-2 border-2 p-4">
						<div class="flex min-w-0 items-center justify-between gap-2">
							<label
								class="text-xs font-bold tracking-wide uppercase"
								for={`dialog-alt-input-${previewAsset.assetKey}`}
							>
								Image alt text
							</label>
							<span class="text-surface-300 text-xs tabular-nums">
								{previewAsset.isDecorative
									? 0
									: previewAsset.altText.length}/{LEARN_ALT_TEXT_MAX_LENGTH}
							</span>
						</div>
						<input
							id={`dialog-alt-input-${previewAsset.assetKey}`}
							class="bg-surface-950 text-surface-50 border-surface-600 focus:border-primary-500 h-10 w-full min-w-0 border-2 px-3 text-sm disabled:opacity-50 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
							type="text"
							maxlength={LEARN_ALT_TEXT_MAX_LENGTH}
							disabled={previewAsset.isDecorative}
							value={previewAsset.isDecorative ? '' : previewAsset.altText}
							placeholder={previewAsset.isDecorative
								? 'Decorative image — empty alt="" will be inserted'
								: 'Describe key visual details or poster text…'}
							oninput={(event) => {
								error = '';
								updateAssetOverride(previewAsset.assetKey, {
									altText: event.currentTarget.value,
									altGenerated: false
								});
							}}
							onblur={() => {
								void persistAssetAlt(previewAsset);
							}}
						/>
						<div class="flex min-w-0 flex-wrap items-center justify-between gap-2">
							<label
								class="flex min-w-0 cursor-pointer items-center gap-2 text-xs pointer-coarse:min-h-11 pointer-coarse:min-w-11"
							>
								<input
									type="checkbox"
									class="checkbox accent-secondary-500 shrink-0"
									checked={previewAsset.isDecorative}
									onchange={(event) => {
										error = '';
										const checked = event.currentTarget.checked;
										updateAssetOverride(previewAsset.assetKey, { isDecorative: checked });
										void persistAssetAlt(previewAsset, { isDecorative: checked });
									}}
								/>
								<span class="min-w-0">Decorative image (empty <code>alt=""</code>)</span>
							</label>
							<button
								type="button"
								class="bg-surface-800 text-surface-50 hover:bg-primary-500 hover:text-surface-950 inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold uppercase transition disabled:opacity-50 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
								disabled={previewAsset.draftingAlt || previewAsset.isDecorative}
								onclick={() => draftAssetAlt(previewAsset)}
							>
								{#if previewAsset.draftingAlt}
									<IconLoader
										class="h-3.5 w-3.5 shrink-0 motion-safe:animate-spin"
										aria-hidden="true"
									/>
									<span
										>Drafting…<span class="sr-only">, alt text for {previewAsset.fileName}</span
										></span
									>
								{:else}
									<IconSparkles class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
									<span
										>Draft with AI<span class="sr-only">, alt text for {previewAsset.fileName}</span
										></span
									>
								{/if}
							</button>
						</div>
					</div>
				{/if}

				<textarea
					class="bg-surface-900 text-surface-200 border-surface-700 mt-4 min-h-24 w-full min-w-0 border-2 p-3 font-mono text-xs wrap-anywhere"
					aria-label="Markdown snippet"
					readonly
					value={buildSnippet(previewAsset) ||
						(previewAsset.isImage
							? 'Add descriptive alt text above or mark as decorative to generate markdown.'
							: '')}></textarea>
			</div>

			<div
				class="border-surface-800 flex min-w-0 flex-wrap items-center justify-end gap-2 border-t-2 p-5"
			>
				<a
					class="border-surface-600 text-surface-50 hover:border-primary-500 hover:text-primary-500 inline-flex min-h-10 items-center gap-2 border-2 px-4 py-2 text-xs font-black tracking-[0.14em] uppercase transition hover:no-underline pointer-coarse:min-h-11 pointer-coarse:min-w-11"
					href={previewAsset.url}
					target="_blank"
					rel="noreferrer"
				>
					<IconExternalLink class="h-4 w-4 shrink-0" aria-hidden="true" />
					<span>Open file<span class="sr-only">, {previewAsset.fileName}</span></span>
				</a>
				<button
					class="border-surface-600 text-surface-50 hover:border-primary-500 hover:text-primary-500 inline-flex min-h-10 items-center gap-2 border-2 px-4 py-2 text-xs font-black tracking-[0.14em] uppercase transition pointer-coarse:min-h-11 pointer-coarse:min-w-11"
					type="button"
					onclick={() => copySnippet(previewAsset)}
				>
					{#if copiedAssetId === previewAsset.assetKey}
						<IconCheck class="h-4 w-4 shrink-0" aria-hidden="true" />
						<span>Copied<span class="sr-only">, markdown for {previewAsset.fileName}</span></span>
					{:else}
						<IconCopy class="h-4 w-4 shrink-0" aria-hidden="true" />
						<span>Copy markdown<span class="sr-only">, for {previewAsset.fileName}</span></span>
					{/if}
				</button>
				<button
					class="bg-primary-500 text-surface-950 hover:bg-tertiary-500 inline-flex min-h-10 items-center gap-2 px-4 py-2 text-xs font-black tracking-[0.14em] uppercase transition pointer-coarse:min-h-11 pointer-coarse:min-w-11"
					type="button"
					onclick={() => insertFromPreview(previewAsset)}
				>
					<IconFileImage class="h-4 w-4 shrink-0" aria-hidden="true" />
					<span>Insert<span class="sr-only">, {previewAsset.fileName} into article</span></span>
				</button>
			</div>
		</div>
	</dialog>
{/if}
