<script>
	import IconImage from '@lucide/svelte/icons/image';
	import IconLoader from '@lucide/svelte/icons/loader-circle';
	import IconSparkles from '@lucide/svelte/icons/sparkles';
	import IconTrash2 from '@lucide/svelte/icons/trash';
	import IconUpload from '@lucide/svelte/icons/upload';
	import FileUploadTrigger from '#lib/components/ui/FileUploadTrigger.svelte';
	import { LEARN_ALT_TEXT_MAX_LENGTH, sanitizeAltText } from '#lib/learn/altText';
	import { watchImageError } from '#lib/media/optimized';

	/** @type {Record<string, any>} */
	let {
		label = 'Cover photo',
		description = 'Upload a cover photo directly, or open the artwork studio to generate an illustration.',
		helperNote = 'PNG, JPG, WebP, or GIF · 16:9 recommended',
		accept = 'image/jpeg,image/png,image/webp,image/gif',
		multiple = false,
		aspectRatio = '16:9',
		imageUrl = '',
		imageAlt = $bindable(''),
		showAltField = false,
		uploading = false,
		error = '',
		disabled = false,
		studioDisabled = false,
		allowUpload = true,
		allowStudio = true,
		readOnlyNotice = '',
		hidePreviewImage = false,
		uploadButtonLabel = 'Upload photo',
		replaceButtonLabel = 'Replace photo',
		studioButtonLabel = 'Create cover art',
		removeButtonLabel = 'Remove cover',
		studioHeading = 'Create cover art',
		studioDescription = 'Generate textless cover artwork from your form details, compare candidates, and apply the one you want.',
		studioHelperText = '',
		target = 'group',
		storageBucket = '',
		articleId = null,
		defaultStyleId = 'comic_house',
		stacked = false,
		buildContext = () => ({}),
		onSelectFiles = null,
		onRemove = null,
		onAltChange = null,
		onApplyArtwork = () => {},
		onStudioOpenChange = null
	} = $props();

	const inputId = $props.id();
	const altInputId = `${inputId}-alt`;

	/** @type {HTMLButtonElement | null} */
	let studioTriggerEl = $state(null);
	/** @type {any} */
	let StudioModalComponent = $state(null);
	let loadingStudio = $state(false);
	let studioOpen = $state(false);
	let studioLoadError = $state('');
	let dragActive = $state(false);
	let failedImageUrl = $state('');
	/** @type {any[]} */
	let sessionCandidates = $state([]);

	const previewAspectClass = $derived.by(() => {
		if (aspectRatio === '1:1') return 'aspect-square';
		if (aspectRatio === '4:5') return 'aspect-[4/5]';
		if (aspectRatio === '4:3') return 'aspect-[4/3]';
		return 'aspect-[16/9]';
	});

	const displayError = $derived(error || studioLoadError);
	const previewFailed = $derived(Boolean(imageUrl) && failedImageUrl === imageUrl);
	const effectivePreviewAlt = $derived(imageAlt?.trim() || `${label} preview`);

	function handleAltBlur() {
		const sanitized = sanitizeAltText(imageAlt || '', { imageUrl });
		if (sanitized !== (imageAlt || '')) {
			imageAlt = sanitized;
		}
		onAltChange?.(sanitized);
	}

	async function handleStudioApply(result) {
		failedImageUrl = '';
		const nextAlt = result?.alt_text || result?.altText || '';
		if (nextAlt) {
			imageAlt = nextAlt;
		}
		await onApplyArtwork?.(result);
	}

	async function handleFiles(fileList) {
		const files = Array.from(fileList ?? []).filter(Boolean);
		if (!files.length || !allowUpload || disabled || uploading) return;
		failedImageUrl = '';
		await onSelectFiles?.(multiple ? files : files.slice(0, 1));
	}

	function handleDragOver(event) {
		if (!allowUpload || disabled || uploading) return;
		event.preventDefault();
		dragActive = true;
	}

	function handleDragLeave() {
		dragActive = false;
	}

	function handleDrop(event) {
		event.preventDefault();
		dragActive = false;
		if (!allowUpload || disabled || uploading) return;
		const files = event.dataTransfer?.files;
		if (files?.length) {
			void handleFiles(multiple ? files : [files[0]]);
		}
	}

	async function openStudio() {
		if (!allowStudio || loadingStudio || studioDisabled) return;
		studioLoadError = '';
		if (!StudioModalComponent) {
			loadingStudio = true;
			try {
				const mod = await import('#lib/components/ai/ArtworkStudioModal.svelte');
				StudioModalComponent = mod.default;
			} catch (loadErr) {
				studioLoadError = loadErr?.message || 'Unable to load artwork studio.';
				return;
			} finally {
				loadingStudio = false;
			}
		}
		studioOpen = true;
		onStudioOpenChange?.(true);
	}

	function handleStudioClose() {
		studioOpen = false;
		onStudioOpenChange?.(false);
	}

	export function closeStudio() {
		if (studioOpen) {
			studioOpen = false;
			onStudioOpenChange?.(false);
		}
	}
</script>

<div class="cover-media-field">
	<div class="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
		<div class="space-y-1">
			<div class="flex items-center gap-2">
				<span class="label m-0">{label}</span>
				<span class="cover-media-muted text-xs">({aspectRatio})</span>
			</div>
			{#if description}
				<p class="cover-media-muted m-0 text-sm">{description}</p>
			{/if}
		</div>

		{#if allowUpload || allowStudio}
			<div class="flex flex-wrap items-center gap-2">
				{#if allowUpload}
					<FileUploadTrigger
						{inputId}
						{accept}
						{multiple}
						disabled={disabled || uploading}
						resetOnSelect={true}
						class="btn preset-filled-primary-500 gap-2"
						onSelectFiles={handleFiles}
					>
						{#if uploading}
							<IconLoader class="h-4 w-4 animate-spin" aria-hidden="true" />
							<span>Uploading…</span>
						{:else}
							<IconUpload class="h-4 w-4" aria-hidden="true" />
							<span>{imageUrl ? replaceButtonLabel : uploadButtonLabel}</span>
						{/if}
					</FileUploadTrigger>
				{/if}

				{#if allowStudio}
					<button
						bind:this={studioTriggerEl}
						type="button"
						class="btn preset-tonal-surface gap-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--control-border-focus)] focus-visible:outline-solid"
						disabled={studioDisabled || loadingStudio}
						onclick={openStudio}
					>
						{#if loadingStudio}
							<IconLoader class="h-4 w-4 animate-spin" aria-hidden="true" />
							<span>Opening studio…</span>
						{:else}
							<IconSparkles class="h-4 w-4" aria-hidden="true" />
							<span>{studioButtonLabel}</span>
						{/if}
					</button>
				{/if}
			</div>
		{/if}
	</div>

	{#if readOnlyNotice}
		<div
			class="bg-warning-500 text-surface-950 border-surface-950 flex items-start gap-2.5 border-2 px-4 py-3 text-xs font-bold tracking-[0.04em]"
			role="status"
		>
			<span>{readOnlyNotice}</span>
		</div>
	{/if}

	{#if displayError}
		<div class="card preset-tonal-warning p-3 text-sm" role="alert">{displayError}</div>
	{/if}

	{#if imageUrl}
		{#if !hidePreviewImage && !previewFailed}
			<div
				class="cover-media-preview-frame"
				class:cover-media-preview-frame--drag={dragActive}
				role="region"
				aria-label={`${label} preview`}
				ondragover={handleDragOver}
				ondragenter={handleDragOver}
				ondragleave={handleDragLeave}
				ondrop={handleDrop}
			>
				<img
					src={imageUrl}
					alt={effectivePreviewAlt}
					class={`${previewAspectClass} w-full object-cover`}
					use:watchImageError={{
						onError: () => {
							failedImageUrl = imageUrl;
						}
					}}
				/>
				{#if onRemove}
					<div class="cover-media-preview-actions">
						<button
							type="button"
							class="btn btn-sm bg-surface-950/85 text-surface-50 hover:bg-error-500 hover:text-surface-950 gap-1.5 border border-white/25 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--control-border-focus)] focus-visible:outline-solid"
							onclick={onRemove}
							disabled={uploading}
						>
							<IconTrash2 class="h-3.5 w-3.5" aria-hidden="true" />
							<span>{removeButtonLabel}</span>
						</button>
					</div>
				{/if}
			</div>
			{#if showAltField}
				<div class="space-y-1">
					<div class="flex items-center justify-between gap-2">
						<label class="label m-0 text-xs" for={altInputId}>Cover image alt text</label>
						<span class="cover-media-muted text-xs">
							{(imageAlt || '').length}/{LEARN_ALT_TEXT_MAX_LENGTH}
						</span>
					</div>
					<input
						id={altInputId}
						type="text"
						class="input text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--control-border-focus)] focus-visible:outline-solid"
						maxlength={LEARN_ALT_TEXT_MAX_LENGTH}
						placeholder="Describe the key visual subject for screen-reader users"
						bind:value={imageAlt}
						disabled={disabled || uploading}
						onblur={handleAltBlur}
					/>
				</div>
			{/if}
		{:else if onRemove || previewFailed}
			<div
				class="border-surface-700 bg-surface-950 flex flex-wrap items-center justify-between gap-3 border-2 px-4 py-3"
			>
				<span class="cover-media-muted min-w-0 truncate text-xs font-medium">{imageUrl}</span>
				{#if onRemove}
					<button
						type="button"
						class="btn btn-sm bg-surface-950 text-surface-50 hover:bg-error-500 hover:text-surface-950 gap-1.5 border border-white/25 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--control-border-focus)] focus-visible:outline-solid"
						onclick={onRemove}
						disabled={uploading}
					>
						<IconTrash2 class="h-3.5 w-3.5" aria-hidden="true" />
						<span>{previewFailed ? 'Remove broken cover' : removeButtonLabel}</span>
					</button>
				{/if}
			</div>
		{/if}
	{:else if allowUpload}
		<FileUploadTrigger
			variant="dropzone"
			externalInputId={inputId}
			{multiple}
			disabled={disabled || uploading}
			class={`cover-media-dropzone ${previewAspectClass}`}
			dragActiveClass="cover-media-dropzone--drag"
			onSelectFiles={handleFiles}
		>
			<IconImage class="cover-media-muted h-7 w-7" aria-hidden="true" />
			<span class="text-sm font-medium">Drop a cover image here or browse a local file</span>
			{#if helperNote}
				<span class="cover-media-muted text-xs">{helperNote}</span>
			{/if}
			<span class="sr-only">, {label} ({uploadButtonLabel})</span>
		</FileUploadTrigger>
	{/if}
</div>

{#if StudioModalComponent}
	{@const StudioModal = StudioModalComponent}
	<StudioModal
		bind:open={studioOpen}
		bind:candidates={sessionCandidates}
		{target}
		{storageBucket}
		heading={studioHeading}
		description={studioDescription}
		helperText={studioHelperText}
		{aspectRatio}
		{articleId}
		currentImageUrl={imageUrl}
		currentImageAlt={imageAlt}
		{defaultStyleId}
		returnFocusEl={studioTriggerEl}
		{stacked}
		{buildContext}
		onApply={handleStudioApply}
		onClose={handleStudioClose}
	/>
{/if}

<style>
	.cover-media-field {
		display: flex;
		flex-direction: column;
		gap: 0.875rem;
		padding: 1rem;
		border: 1px solid color-mix(in oklab, var(--color-surface-600) 35%, transparent);
		background: color-mix(in oklab, var(--color-surface-900) 65%, var(--color-surface-950));
		color: var(--color-surface-50);
		--color-primary-contrast-500: var(--color-surface-950);
		--control-border-focus: var(--color-primary-500);
	}

	.cover-media-muted {
		color: var(--color-surface-300);
	}

	.cover-media-field :global(:is(.input, .select, .textarea)) {
		background-color: var(--color-surface-950);
		border: 2px solid var(--color-surface-500);
		color: var(--color-surface-50);
		--tw-ring-color: transparent;
		color-scheme: dark;
	}

	.cover-media-field :global(:is(.input, .select, .textarea):focus) {
		border-color: var(--color-primary-500);
		--tw-ring-color: var(--color-primary-500);
	}

	.cover-media-field :global(:is(.input, .textarea)::placeholder) {
		color: var(--color-surface-400);
	}

	.cover-media-field
		:global(:is(.btn, .btn-icon):is(.preset-tonal-surface, [class*='preset-outlined'])) {
		background-color: var(--color-surface-950);
		border: 2px solid var(--color-surface-500);
		color: var(--color-surface-50);
	}

	.cover-media-field
		:global(
			:is(.btn, .btn-icon):is(.preset-tonal-surface, [class*='preset-outlined-surface']):hover:not(
					:disabled
				)
		) {
		border-color: var(--color-primary-500);
		color: var(--color-primary-500);
	}

	.cover-media-field .card.preset-tonal-warning {
		background: var(--color-warning-500);
		border: 2px solid var(--color-warning-500);
		color: var(--color-surface-950);
		padding: 0.75rem;
	}

	.cover-media-preview-frame {
		position: relative;
		overflow: hidden;
		border: 1px solid color-mix(in oklab, var(--color-surface-600) 45%, transparent);
		background: var(--color-surface-950);
	}

	.cover-media-preview-frame--drag {
		border-color: var(--color-primary-500);
		box-shadow: 0 0 0 2px color-mix(in oklab, var(--color-primary-500) 35%, transparent);
	}

	.cover-media-preview-actions {
		position: absolute;
		top: 0.625rem;
		right: 0.625rem;
		display: flex;
		gap: 0.5rem;
	}

	.cover-media-preview-actions button:focus-visible {
		box-shadow: 0 0 0 6px var(--color-surface-950);
	}

	.cover-media-field :global(.cover-media-dropzone) {
		position: relative;
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 0.375rem;
		width: 100%;
		max-height: 15rem;
		padding: 1.5rem;
		border: 2px dashed var(--color-surface-400);
		background: color-mix(in oklab, var(--color-surface-950) 75%, transparent);
		color: var(--color-surface-50);
		text-align: center;
		cursor: pointer;
		transition:
			border-color 160ms ease,
			background 160ms ease;
	}

	.cover-media-field :global(.cover-media-dropzone:hover),
	.cover-media-field :global(.cover-media-dropzone--drag) {
		border-color: var(--color-primary-500);
		background: color-mix(in oklab, var(--color-surface-800) 55%, var(--color-surface-950));
	}

	@media (prefers-reduced-motion: reduce) {
		.cover-media-field :global(:is(.btn, .btn-icon, .cover-media-dropzone)) {
			transition: none;
		}
	}
</style>
