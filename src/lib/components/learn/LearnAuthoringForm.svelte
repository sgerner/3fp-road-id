<script>
	import { onMount, untrack } from 'svelte';
	import { enhance } from '$app/forms';
	import { beforeNavigate, goto } from '$app/navigation';
	import { createUnsavedNavigationGuard } from '#lib/client/navigation';
	import LearnEditor from '#lib/components/learn/LearnEditor.svelte';
	import LearnMediaUploader from '#lib/components/learn/LearnMediaUploader.svelte';
	import LearnWritingAssistant from '#lib/components/learn/LearnWritingAssistant.svelte';
	import CoverMediaField from '#lib/components/ai/CoverMediaField.svelte';
	import UnsavedNavigationDialog from '#lib/components/ui/UnsavedNavigationDialog.svelte';
	import { resolveLearnAssetArchiveUrl, rewriteLearnWikiArchiveUrl } from '#lib/learn/wikiArchive';
	import IconBookPlus from '@lucide/svelte/icons/book-plus';
	import IconChevronDown from '@lucide/svelte/icons/chevron-down';
	import IconPencil from '@lucide/svelte/icons/pencil';

	/** @type {Record<string, any>} */
	let { data, form, editing = false } = $props();
	const initialValues = $derived(data?.initialValues ?? {});
	const values = $derived(form?.values ?? initialValues);
	const article = $derived(data?.article ?? null);
	const learnMediaAvailable = $derived(data?.learnMediaAvailable !== false);

	/**
	 * @param {string} rawUrl
	 */
	function isRetiredOrUnavailableLearnAssetUrl(rawUrl, mediaAvailable) {
		const trimmed = String(rawUrl || '').trim();
		if (!trimmed) return true;
		if (rewriteLearnWikiArchiveUrl(trimmed)) return false;
		if (/^https?:\/\//i.test(trimmed)) {
			try {
				const parsed = new URL(trimmed);
				const hostname = parsed.hostname.toLowerCase();
				if (hostname === 'supabase.co' || hostname.endsWith('.supabase.co')) {
					return true;
				}
				if (
					!mediaAvailable &&
					/(?:^|\/)(?:storage\/v1\/(?:object|render\/image)\/(?:public|sign|authenticated)\/)?learn-media(?:\/|$)/i.test(
						parsed.pathname
					)
				) {
					return true;
				}
				return false;
			} catch {
				return true;
			}
		}
		if (
			!mediaAvailable &&
			/(?:^|\/)(?:storage\/v1\/(?:object|render\/image)\/(?:public|sign|authenticated)\/)?learn-media(?:\/|$)/i.test(
				trimmed
			)
		) {
			return true;
		}
		return false;
	}

	/**
	 * @param {Record<string, any>} asset
	 * @param {boolean} mediaAvailable
	 */
	function normalizeEditorAsset(asset, mediaAvailable) {
		if (!asset || typeof asset !== 'object') return null;
		const archiveUrl =
			resolveLearnAssetArchiveUrl(asset) ||
			rewriteLearnWikiArchiveUrl(asset.url || asset.public_url || '');
		if (archiveUrl) {
			return {
				...asset,
				url: archiveUrl,
				public_url: archiveUrl
			};
		}
		const candidateUrl = asset.url || asset.public_url || '';
		if (isRetiredOrUnavailableLearnAssetUrl(candidateUrl, mediaAvailable)) {
			return null;
		}
		return asset;
	}

	const assetLibrary = $derived(
		Array.from(
			new Map(
				[...(data.articleAssets ?? []), ...(data.recentAssets ?? [])]
					.map((asset) => normalizeEditorAsset(asset, learnMediaAvailable))
					.filter((asset) => asset !== null)
					.map((asset) => [asset.id || asset.url || asset.public_url, asset])
			).values()
		)
	);

	/**
	 * @param {unknown} raw
	 */
	function slugifyCategory(raw) {
		return String(raw ?? '')
			.trim()
			.toLowerCase()
			.normalize('NFKD')
			.replace(/[^\w\s-]/g, '')
			.replace(/[\s_-]+/g, '-')
			.replace(/^-+|-+$/g, '');
	}

	/**
	 * @param {unknown} raw
	 * @returns {string[]}
	 */
	function parseAssetIds(raw) {
		if (Array.isArray(raw)) return raw.map((id) => String(id || '').trim()).filter(Boolean);
		if (typeof raw !== 'string' || !raw.trim()) return [];
		try {
			const parsed = JSON.parse(raw);
			return Array.isArray(parsed)
				? parsed.map((id) => String(id || '').trim()).filter(Boolean)
				: [];
		} catch {
			return [];
		}
	}

	/**
	 * @param {{
	 *   title?: string;
	 *   slug?: string;
	 *   summary?: string;
	 *   categoryName?: string;
	 *   subcategorySlug?: string;
	 *   bodyMarkdown?: string;
	 *   coverImageUrl?: string;
	 *   coverImageAlt?: string;
	 *   linkedAssetIds?: string[];
	 * }} draft
	 */
	function serializeDraftSnapshot({
		title = '',
		slug = '',
		summary = '',
		categoryName = '',
		subcategorySlug = '',
		bodyMarkdown = '',
		coverImageUrl: nextCoverImageUrl = '',
		coverImageAlt: nextCoverImageAlt = '',
		linkedAssetIds: nextLinkedAssetIds = []
	}) {
		return JSON.stringify({
			title: String(title ?? ''),
			slug: String(slug ?? ''),
			summary: String(summary ?? ''),
			categoryName: String(categoryName ?? ''),
			subcategorySlug: String(subcategorySlug ?? ''),
			bodyMarkdown: String(bodyMarkdown ?? ''),
			coverImageUrl: String(nextCoverImageUrl ?? ''),
			coverImageAlt: String(nextCoverImageAlt ?? ''),
			linkedAssetIds: Array.from(
				new Set(nextLinkedAssetIds.map((id) => String(id || '').trim()).filter(Boolean))
			).sort()
		});
	}

	/**
	 * @param {Record<string, any>} source
	 * @param {string} [normalizedBodyMarkdown]
	 */
	function serializeInitialSnapshot(source, normalizedBodyMarkdown) {
		return serializeDraftSnapshot({
			title: source?.title || '',
			slug: source?.slug || '',
			summary: source?.summary || '',
			categoryName: source?.categoryName || data?.categories?.[0]?.name || 'General',
			subcategorySlug: source?.subcategorySlug || '',
			bodyMarkdown:
				typeof normalizedBodyMarkdown === 'string'
					? normalizedBodyMarkdown
					: source?.bodyMarkdown || '',
			coverImageUrl: source?.coverImageUrl || '',
			coverImageAlt: source?.coverImageAlt || '',
			linkedAssetIds: parseAssetIds(source?.linkedAssetIds)
		});
	}

	/** @type {HTMLFormElement | undefined} */
	let formEl = $state();
	let titleValue = $state(untrack(() => values.title || ''));
	let slugValue = $state(untrack(() => values.slug || ''));
	let coverImageUrl = $state(untrack(() => values.coverImageUrl || ''));
	let coverImageAlt = $state(untrack(() => values.coverImageAlt || ''));
	let generatedCoverAssetId = $state('');
	let coverUploading = $state(false);
	let coverUploadError = $state('');
	/** @type {any[]} */
	let extraUploadedAssets = $state([]);
	/** @type {string[]} */
	let sessionLinkedAssetIds = $state(untrack(() => parseAssetIds(values.linkedAssetIds)));
	let summaryValue = $state(untrack(() => values.summary || ''));
	let bodyMarkdownValue = $state(untrack(() => values.bodyMarkdown || ''));
	let selectedCategoryName = $state(
		untrack(() => values.categoryName || data?.categories?.[0]?.name || 'General')
	);
	let selectedSubcategorySlug = $state(untrack(() => values.subcategorySlug || ''));
	/** @type {any} */
	let lastValuesRef = untrack(() => values);
	/** @type {any} */
	let lastInitialValuesRef = untrack(() => initialValues);
	let savedDraftSnapshot = $state(untrack(() => serializeInitialSnapshot(initialValues)));
	let baselineHydratedFromEditor = false;
	/** @type {any} */
	let editorApi = $state(null);
	let editorReady = $state(false);
	let mediaUploading = $state(false);
	let saving = $state(false);
	let leaveConfirmOpen = $state(false);

	$effect(() => {
		if (initialValues !== lastInitialValuesRef) {
			lastInitialValuesRef = initialValues;
			savedDraftSnapshot = serializeInitialSnapshot(initialValues);
			baselineHydratedFromEditor = false;
		}
	});

	$effect(() => {
		if (values !== lastValuesRef) {
			lastValuesRef = values;
			titleValue = values.title || '';
			slugValue = values.slug || '';
			coverImageUrl = values.coverImageUrl || '';
			coverImageAlt = values.coverImageAlt || '';
			summaryValue = values.summary || '';
			bodyMarkdownValue = values.bodyMarkdown || '';
			selectedCategoryName = values.categoryName || data?.categories?.[0]?.name || 'General';
			selectedSubcategorySlug = values.subcategorySlug || '';
			const restoredIds = parseAssetIds(values.linkedAssetIds);
			if (restoredIds.length) {
				sessionLinkedAssetIds = Array.from(new Set([...sessionLinkedAssetIds, ...restoredIds]));
			}
		}
	});

	const categoryOptions = $derived.by(() => {
		const base = Array.isArray(data?.categories) ? [...data.categories] : [];
		const currentName = selectedCategoryName.trim();
		if (
			currentName &&
			!base.some((cat) => String(cat?.name || '').toLowerCase() === currentName.toLowerCase())
		) {
			base.unshift({
				slug: slugifyCategory(currentName) || 'general',
				name: currentName
			});
		}
		if (!base.length) {
			base.push({ slug: 'general', name: 'General' });
		}
		return base;
	});

	const selectedCategorySlug = $derived.by(() => {
		const normalizedName = selectedCategoryName.trim().toLowerCase();
		const matched = categoryOptions.find(
			(cat) =>
				String(cat?.name || '')
					.trim()
					.toLowerCase() === normalizedName
		);
		return matched?.slug || slugifyCategory(selectedCategoryName) || 'general';
	});

	const filteredSubcategories = $derived(
		(data?.subcategories ?? []).filter(
			(sub) => String(sub?.category_slug || '').trim() === selectedCategorySlug
		)
	);

	/**
	 * @param {Event & { currentTarget: HTMLSelectElement }} event
	 */
	function handleCategoryChange(event) {
		const nextCategoryName = event.currentTarget.value;
		selectedCategoryName = nextCategoryName;
		const normalizedName = nextCategoryName.trim().toLowerCase();
		const matchedCategory = categoryOptions.find(
			(cat) =>
				String(cat?.name || '')
					.trim()
					.toLowerCase() === normalizedName
		);
		const nextCategorySlug =
			matchedCategory?.slug || slugifyCategory(nextCategoryName) || 'general';
		const isCompatible = (data?.subcategories ?? []).some(
			(sub) =>
				sub.slug === selectedSubcategorySlug &&
				String(sub.category_slug || '').trim() === nextCategorySlug
		);
		if (!isCompatible) {
			selectedSubcategorySlug = '';
		}
	}

	const isArchiveCoverUrl = $derived(
		Boolean(coverImageUrl && rewriteLearnWikiArchiveUrl(coverImageUrl))
	);
	const normalizedCoverPreviewUrl = $derived(
		coverImageUrl ? rewriteLearnWikiArchiveUrl(coverImageUrl) || coverImageUrl : ''
	);
	const isBrokenEditorCover = $derived(
		Boolean(
			coverImageUrl &&
			!isArchiveCoverUrl &&
			isRetiredOrUnavailableLearnAssetUrl(coverImageUrl, learnMediaAvailable)
		)
	);

	const mergedAssets = $derived(
		Array.from(
			new Map(
				[
					...extraUploadedAssets,
					...(editing
						? assetLibrary
						: (data.recentAssets ?? [])
								.map((asset) => normalizeEditorAsset(asset, learnMediaAvailable))
								.filter((asset) => asset !== null)),
					...(Array.isArray(data?.archiveAssets) ? data.archiveAssets : [])
				].map((asset) => [asset.id || asset.url || asset.public_url, asset])
			).values()
		)
	);

	const linkedAssetIds = $derived(
		Array.from(
			new Set(
				[
					...sessionLinkedAssetIds,
					...extraUploadedAssets.map((asset) => asset?.id),
					generatedCoverAssetId
				]
					.map((id) => String(id || '').trim())
					.filter(Boolean)
			)
		)
	);

	const currentDraftSnapshot = $derived(
		serializeDraftSnapshot({
			title: titleValue,
			slug: slugValue,
			summary: summaryValue,
			categoryName: selectedCategoryName,
			subcategorySlug: selectedSubcategorySlug,
			bodyMarkdown: bodyMarkdownValue,
			coverImageUrl,
			coverImageAlt,
			linkedAssetIds
		})
	);

	const isDirty = $derived(currentDraftSnapshot !== savedDraftSnapshot);

	const unsavedNavigationGuard = createUnsavedNavigationGuard({
		isDirty: () => isDirty && !saving,
		navigate: (target) => goto(target),
		onOpenChange: (open) => {
			leaveConfirmOpen = open;
		}
	});

	beforeNavigate((navigation) => {
		unsavedNavigationGuard.handleBeforeNavigate(navigation);
	});

	onMount(() => {
		/** @param {BeforeUnloadEvent} event */
		const warn = (event) => {
			if (!isDirty || saving) return;
			event.preventDefault();
			event.returnValue = '';
		};
		window.addEventListener('beforeunload', warn);
		return () => window.removeEventListener('beforeunload', warn);
	});

	/**
	 * @param {any[]} batch
	 */
	function handleAssetsUploaded(batch) {
		if (!Array.isArray(batch) || !batch.length) return;
		extraUploadedAssets = [...batch, ...extraUploadedAssets];
		const uploadedIds = batch.map((item) => String(item?.id || '').trim()).filter(Boolean);
		if (uploadedIds.length) {
			sessionLinkedAssetIds = Array.from(new Set([...sessionLinkedAssetIds, ...uploadedIds]));
		}
	}

	/**
	 * @param {any} mediaItem
	 */
	function handleInsertMedia(mediaItem) {
		if (mediaItem?.id) {
			sessionLinkedAssetIds = Array.from(
				new Set([...sessionLinkedAssetIds, String(mediaItem.id).trim()])
			);
		}
		if (editorApi?.insertMedia) {
			return editorApi.insertMedia(mediaItem);
		}
		return editorApi?.insertSnippet?.(mediaItem?.markdown || '') ?? false;
	}

	function buildContext() {
		if (!formEl) return {};
		const formData = new FormData(formEl);
		return {
			title: formData.get('title')?.toString().trim() || article?.title || '',
			summary: formData.get('summary')?.toString().trim() || '',
			category: selectedCategoryName.trim(),
			subcategory:
				(data.subcategories ?? []).find((sub) => sub.slug === selectedSubcategorySlug)?.name || '',
			bodyMarkdown: formData.get('bodyMarkdown')?.toString() || ''
		};
	}

	function applyGeneratedImage(result) {
		coverUploadError = '';
		coverImageUrl = result?.url || coverImageUrl;
		if (result?.alt_text || result?.altText) {
			coverImageAlt = result.alt_text || result.altText;
		}
		if (result?.assetId || result?.asset?.id) {
			generatedCoverAssetId = result.assetId || result.asset.id;
		}
		if (result?.asset) {
			extraUploadedAssets = [result.asset, ...extraUploadedAssets];
		}
	}

	async function syncCoverAssetAlt(nextAlt) {
		const targetAssetId =
			generatedCoverAssetId ||
			mergedAssets.find(
				(asset) =>
					(asset.public_url || asset.url) && (asset.public_url || asset.url) === coverImageUrl
			)?.id ||
			'';
		if (!targetAssetId) return;
		try {
			await fetch('/api/learn/assets', {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					assetId: targetAssetId,
					altText: nextAlt
				})
			});
		} catch {
			// Best-effort sync; form submission also persists coverImageAlt to learn_assets.
		}
	}

	async function uploadCoverFiles(files) {
		const file = files?.[0];
		if (!file) return;
		coverUploadError = '';
		if (file.size > 25 * 1024 * 1024) {
			coverUploadError = 'Cover image exceeds the 25 MB upload limit.';
			return;
		}
		coverUploading = true;
		try {
			const context = buildContext();
			const payload = new FormData();
			payload.append('files', file);
			payload.append('usageKind', 'cover');
			if (article?.id) payload.append('articleId', article.id);
			if (context?.title) payload.append('articleTitle', context.title);
			if (context?.bodyMarkdown) payload.append('bodyMarkdown', context.bodyMarkdown);

			const response = await fetch('/api/learn/assets', {
				method: 'POST',
				body: payload
			});
			const body = await response.json().catch(() => ({}));
			if (!response.ok) {
				throw new Error(body?.error || 'Unable to upload cover image.');
			}
			const uploadedAsset = body?.files?.[0];
			if (!uploadedAsset?.url) {
				throw new Error('Unable to upload cover image.');
			}
			coverImageUrl = uploadedAsset.url;
			coverImageAlt = uploadedAsset.altText || '';
			generatedCoverAssetId = uploadedAsset.id || '';
			extraUploadedAssets = [uploadedAsset, ...extraUploadedAssets];
		} catch (uploadError) {
			coverUploadError =
				/** @type {any} */ (uploadError)?.message || 'Unable to upload cover image.';
		} finally {
			coverUploading = false;
		}
	}

	function removeCoverImage() {
		coverUploadError = '';
		coverImageUrl = '';
		coverImageAlt = '';
		generatedCoverAssetId = '';
	}
</script>

<svelte:head>
	<title>{editing ? `Edit ${article?.title || 'article'}` : 'Create article'} · Learn</title>
	<meta name="robots" content="noindex,nofollow" />
</svelte:head>

<div class="mx-auto flex w-full max-w-5xl min-w-0 flex-col gap-6">
	<header class="border-primary-500 min-w-0 space-y-2 border-l-4 pl-4">
		<h1
			class="text-surface-50! m-0 text-3xl font-black tracking-tight uppercase italic sm:text-4xl"
		>
			{editing ? 'Edit article' : 'Create an article'}
		</h1>
		<p class="text-surface-300 m-0 max-w-2xl text-sm leading-6">
			Set the title, summary, and topic placement, write your guide, and attach any supporting files
			before publishing.
		</p>
	</header>

	<form
		class="min-w-0 space-y-6"
		method="POST"
		bind:this={formEl}
		use:enhance={() => {
			saving = true;
			return async ({ result, update }) => {
				let redirected = false;
				try {
					await update();
					redirected = result?.type === 'redirect';
				} finally {
					if (!redirected) {
						saving = false;
					}
				}
			};
		}}
	>
		<input type="hidden" name="linkedAssetIds" value={JSON.stringify(linkedAssetIds)} />
		<input type="hidden" name="coverImageUrl" value={coverImageUrl} />
		<input type="hidden" name="coverImageAlt" value={coverImageAlt} />

		<section
			class="border-surface-800 bg-surface-950 min-w-0 space-y-5 border-2 p-4 [color-scheme:dark] sm:p-7"
			aria-label="Article metadata and draft"
		>
			<label class="block min-w-0 space-y-2">
				<span class="text-xs font-black tracking-[0.18em] uppercase">Article title</span>
				<input
					class="bg-surface-900 text-surface-50 placeholder:text-surface-400 border-surface-600 focus:border-primary-500 h-12 w-full min-w-0 border-2 px-3.5 text-lg font-bold"
					name="title"
					placeholder="A clear, useful title"
					required
					bind:value={titleValue}
				/>
			</label>

			<label class="block min-w-0 space-y-2">
				<span class="text-xs font-black tracking-[0.18em] uppercase">Short summary</span>
				<textarea
					class="bg-surface-900 text-surface-50 placeholder:text-surface-400 border-surface-600 focus:border-primary-500 min-h-20 w-full min-w-0 border-2 p-3.5 text-sm"
					name="summary"
					placeholder="A short description for article cards and search results."
					bind:value={summaryValue}></textarea>
			</label>

			<div class="grid min-w-0 grid-cols-1 gap-4 md:grid-cols-2">
				<label class="block min-w-0 space-y-2">
					<span class="text-xs font-black tracking-[0.18em] uppercase">Category</span>
					<select
						class="bg-surface-900 text-surface-50 border-surface-600 focus:border-primary-500 h-11 w-full min-w-0 border-2 px-3 text-sm font-bold"
						name="categoryName"
						value={selectedCategoryName}
						onchange={handleCategoryChange}
					>
						{#each categoryOptions as cat (cat.slug)}
							<option value={cat.name}>{cat.name}</option>
						{/each}
					</select>
				</label>

				<label class="block min-w-0 space-y-2">
					<span class="text-xs font-black tracking-[0.18em] uppercase">Subcategory</span>
					<select
						class="bg-surface-900 text-surface-50 border-surface-600 focus:border-primary-500 h-11 w-full min-w-0 border-2 px-3 text-sm font-bold"
						name="subcategorySlug"
						value={selectedSubcategorySlug}
						onchange={(event) => {
							selectedSubcategorySlug = event.currentTarget.value;
						}}
					>
						<option value="">General (no subcategory)</option>
						{#each filteredSubcategories as sub (sub.slug)}
							<option value={sub.slug}>{sub.name}</option>
						{/each}
					</select>
				</label>
			</div>

			<LearnWritingAssistant
				articleId={article?.id ?? null}
				canAsk={!!article?.id}
				hasBodyText={Boolean(bodyMarkdownValue.trim())}
				getContext={buildContext}
				getEditor={() => editorApi}
				getSummary={() => summaryValue}
				setSummary={(value) => (summaryValue = value)}
			/>

			<LearnEditor
				label="Article body"
				name="bodyMarkdown"
				modeName="editorMode"
				value={values.bodyMarkdown || ''}
				mode={values.editorMode || 'wysiwyg'}
				placeholder="Give people a practical guide, story, or template they can use."
				height="min(62vh, 680px)"
				onReady={(api) => {
					editorApi = api;
					editorReady = !!api;
					if (api && !form?.error && !baselineHydratedFromEditor) {
						savedDraftSnapshot = serializeInitialSnapshot(initialValues, api.getMarkdown());
						baselineHydratedFromEditor = true;
					}
				}}
				onChange={(markdown) => {
					bodyMarkdownValue = markdown;
				}}
			/>

			<details
				class="border-surface-700 bg-surface-900 min-w-0 border-2"
				open={Boolean(values.slug || coverImageUrl || !learnMediaAvailable)}
			>
				<summary
					class="hover:bg-surface-800 flex cursor-pointer list-none items-center justify-between gap-3 px-4 py-3 text-xs font-black tracking-[0.18em] uppercase transition pointer-coarse:min-h-11 pointer-coarse:min-w-11 [&::-webkit-details-marker]:hidden"
				>
					<span class="min-w-0 wrap-anywhere"
						>Cover art & custom URL slug <span class="font-normal opacity-70">(optional)</span
						></span
					>
					<IconChevronDown class="h-4 w-4 shrink-0" aria-hidden="true" />
				</summary>
				<div class="border-surface-800 min-w-0 space-y-5 border-t-2 p-4 sm:p-5">
					<label class="block min-w-0 space-y-2">
						<span class="text-xs font-black tracking-[0.18em] uppercase">
							Custom URL slug <span class="font-normal opacity-65">(optional)</span>
						</span>
						<input
							class="bg-surface-950 text-surface-50 placeholder:text-surface-400 border-surface-600 focus:border-primary-500 h-11 w-full min-w-0 border-2 px-3 text-sm"
							name="slug"
							placeholder="generated-from-title"
							bind:value={slugValue}
						/>
					</label>

					<CoverMediaField
						label="Article cover"
						description={learnMediaAvailable
							? 'Upload a cover image directly, or open the studio to create editorial cover art.'
							: 'Cover uploads and AI cover studio are paused while media storage is unprovisioned.'}
						helperNote="PNG, JPG, WebP, or GIF · Max 25 MB · 16:9 recommended"
						imageUrl={normalizedCoverPreviewUrl}
						bind:imageAlt={coverImageAlt}
						showAltField={true}
						uploading={coverUploading}
						error={coverUploadError}
						allowUpload={learnMediaAvailable}
						allowStudio={learnMediaAvailable}
						readOnlyNotice={learnMediaAvailable
							? ''
							: 'Media uploads paused: self-hosted storage is unprovisioned. Publish text or reuse archive files.'}
						hidePreviewImage={isBrokenEditorCover}
						removeButtonLabel={isBrokenEditorCover ? 'Remove broken cover' : 'Remove cover'}
						target="learn"
						articleId={article?.id}
						defaultStyleId="quiet_gouache"
						studioHeading="Create cover art"
						studioDescription="Create an editorial illustration from the article you are writing."
						studioHelperText="Works best for bold, symbolic cover art."
						{buildContext}
						onSelectFiles={uploadCoverFiles}
						onRemove={coverImageUrl ? removeCoverImage : null}
						onAltChange={syncCoverAssetAlt}
						onApplyArtwork={applyGeneratedImage}
					/>
				</div>
			</details>

			<details
				class="border-surface-700 bg-surface-900 min-w-0 border-2"
				open={extraUploadedAssets.length > 0}
			>
				<summary
					class="hover:bg-surface-800 flex cursor-pointer list-none items-center justify-between gap-3 px-4 py-3 text-xs font-black tracking-[0.18em] uppercase transition pointer-coarse:min-h-11 pointer-coarse:min-w-11 [&::-webkit-details-marker]:hidden"
				>
					<span class="min-w-0 wrap-anywhere">
						{learnMediaAvailable ? 'Photos, files, and attachments' : 'Archive files & attachments'}
						<span class="font-normal opacity-70">
							({mergedAssets.length}
							{mergedAssets.length === 1 ? 'file' : 'files'})
						</span>
					</span>
					<IconChevronDown class="h-4 w-4 shrink-0" aria-hidden="true" />
				</summary>
				<div class="border-surface-800 min-w-0 border-t-2 p-2 sm:p-4">
					<LearnMediaUploader
						articleId={article?.id}
						uploaded={mergedAssets}
						allowUpload={learnMediaAvailable}
						embedded={true}
						heading={learnMediaAvailable
							? 'Photos, files, and attachments'
							: 'Archive files & attachments'}
						description={!learnMediaAvailable
							? 'Browse and insert repository-backed safety manuals, templates, and graphics while file uploads are paused.'
							: editing
								? 'Select files to upload automatically, insert media into the draft, or reuse recent uploads.'
								: 'Select files to upload automatically and insert images or attachments before publishing.'}
						getContext={buildContext}
						onAssetsUploaded={handleAssetsUploaded}
						onUploadingChange={(uploading) => (mediaUploading = uploading)}
						onInsertMedia={handleInsertMedia}
						onInsertSnippet={(snippet) => editorApi?.insertSnippet?.(snippet) ?? false}
					/>
				</div>
			</details>
		</section>

		{#if form?.error}
			<p
				class="bg-tertiary-500 text-surface-950 m-0 min-w-0 px-4 py-3 text-sm font-bold wrap-anywhere"
				role="alert"
			>
				{form.error}
			</p>
		{/if}

		<div
			id="learn-authoring-action-bar"
			class="border-primary-500 bg-surface-950 text-surface-50 sticky bottom-0 z-20 min-w-0 border-2 px-3 py-2 sm:bottom-3 sm:p-4"
		>
			<div class="flex min-w-0 flex-wrap items-center justify-between gap-2 sm:gap-3">
				<p class="text-surface-400 m-0 hidden min-w-0 flex-1 text-xs leading-5 sm:block">
					{editing
						? 'Saving updates the live article and keeps the previous version in its history.'
						: 'New articles publish immediately and link any uploaded attachments.'}
				</p>
				<div
					class="flex w-full min-w-0 flex-wrap items-center gap-2 sm:w-auto sm:shrink-0 sm:gap-3"
				>
					<button
						class="bg-primary-500 text-surface-950 hover:bg-tertiary-500 inline-flex min-h-11 min-w-0 flex-1 items-center justify-center gap-2 px-3 py-2.5 text-xs font-black tracking-[0.12em] uppercase transition disabled:opacity-50 sm:flex-initial sm:px-6 sm:py-3 sm:tracking-[0.18em] pointer-coarse:min-h-11 pointer-coarse:min-w-11"
						type="submit"
						disabled={!editorReady || saving || mediaUploading || coverUploading}
					>
						{#if saving}
							<span>Saving…</span>
						{:else if mediaUploading || coverUploading}
							<span>Uploading media…</span>
						{:else if !editorReady}
							<span>Preparing editor…</span>
						{:else if editing}
							<IconPencil class="h-4 w-4 shrink-0" aria-hidden="true" />
							<span>Save changes</span>
						{:else}
							<IconBookPlus class="h-4 w-4 shrink-0" aria-hidden="true" />
							<span>Publish article</span>
						{/if}
					</button>
					<a
						class="border-surface-600 text-surface-50 hover:border-primary-500 hover:text-primary-500 inline-flex min-h-11 items-center justify-center border-2 px-3.5 py-2.5 text-xs font-black tracking-[0.14em] uppercase transition hover:no-underline sm:px-5 sm:py-3 sm:tracking-[0.18em] pointer-coarse:min-h-11 pointer-coarse:min-w-11"
						href={editing ? `/learn/${article?.slug}` : '/learn'}
					>
						Cancel
					</a>
				</div>
			</div>
		</div>
	</form>
</div>

<UnsavedNavigationDialog
	open={leaveConfirmOpen}
	title={editing ? 'Leave without saving changes?' : 'Leave without publishing article?'}
	description="You have unsaved draft edits. If you leave now, your changes will be lost."
	confirmLabel="Leave page"
	cancelLabel="Stay on page"
	onConfirm={unsavedNavigationGuard.confirmLeave}
	onCancel={unsavedNavigationGuard.cancelLeave}
/>
