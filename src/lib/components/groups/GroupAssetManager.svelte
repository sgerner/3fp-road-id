<script>
	import IconImage from '@lucide/svelte/icons/image';
	import IconFileText from '@lucide/svelte/icons/file-text';
	import IconFile from '@lucide/svelte/icons/file';
	import IconFileSpreadsheet from '@lucide/svelte/icons/file-spreadsheet';
	import IconFileCode from '@lucide/svelte/icons/file-code';
	import IconFileArchive from '@lucide/svelte/icons/file-archive';
	import IconPresentation from '@lucide/svelte/icons/presentation';
	import IconLink from '@lucide/svelte/icons/link';
	import IconUpload from '@lucide/svelte/icons/upload';
	import IconPlus from '@lucide/svelte/icons/plus';
	import IconTrash2 from '@lucide/svelte/icons/trash';
	import IconExternalLink from '@lucide/svelte/icons/external-link';
	import IconX from '@lucide/svelte/icons/x';
	import IconChevronLeft from '@lucide/svelte/icons/chevron-left';
	import IconChevronRight from '@lucide/svelte/icons/chevron-right';
	import IconLoaderCircle from '@lucide/svelte/icons/loader-circle';
	import IconCheckCircle from '@lucide/svelte/icons/circle-check-big';
	import IconAlertCircle from '@lucide/svelte/icons/circle-alert';
	import IconSave from '@lucide/svelte/icons/check';
	import { enhance } from '$app/forms';
	import { horizontalScrollAlign } from '#lib/client/horizontalScrollAlign.js';
	import { completeFormUpdate } from '#lib/client/navigation';
	import FileUploadTrigger from '#lib/components/ui/FileUploadTrigger.svelte';
	import { fade, slide } from 'svelte/transition';
	import { tick, untrack } from 'svelte';
	import { flip } from 'svelte/animate';

	function getFileIcon(filename) {
		const ext = filename?.split('.').pop()?.toLowerCase();
		switch (ext) {
			case 'pdf':
				return { component: IconFileText, color: 'text-error-400', bg: 'bg-error-500/15' };
			case 'doc':
			case 'docx':
				return { component: IconFile, color: 'text-primary-400', bg: 'bg-primary-500/15' };
			case 'xls':
			case 'xlsx':
			case 'csv':
				return {
					component: IconFileSpreadsheet,
					color: 'text-success-400',
					bg: 'bg-success-500/15'
				};
			case 'ppt':
			case 'pptx':
				return { component: IconPresentation, color: 'text-warning-400', bg: 'bg-warning-500/15' };
			case 'txt':
			case 'md':
				return { component: IconFileText, color: 'text-surface-300', bg: 'bg-surface-500/15' };
			case 'json':
			case 'js':
			case 'ts':
			case 'css':
			case 'html':
				return { component: IconFileCode, color: 'text-tertiary-400', bg: 'bg-tertiary-500/15' };
			case 'zip':
			case 'rar':
			case '7z':
			case 'tar':
			case 'gz':
				return {
					component: IconFileArchive,
					color: 'text-secondary-400',
					bg: 'bg-secondary-500/15'
				};
			default:
				return { component: IconFile, color: 'text-surface-300', bg: 'bg-surface-800' };
		}
	}

	/** @type {Record<string, any>} */
	let { slug = '', buckets = [], form = null, initialTab = 'photos' } = $props();

	let successNotice = $state('');

	// Active tab state
	let activeTab = $state(untrack(() => initialTab || 'photos'));

	// Form states
	let linkTitle = $state('');
	let linkUrl = $state('');
	let linkDescription = $state('');
	let pendingUploadBucket = $state('');
	let pendingDeleteAssetId = $state('');
	let pendingAddLink = $state(false);
	let pendingUpdateAssetId = $state('');

	/** @type {HTMLDialogElement | null} */
	let lightboxDialog = $state(null);
	/** @type {any[]} */
	let lightboxItems = $state([]);
	let lightboxIndex = $state(0);

	$effect(() => {
		if (form?.success) {
			successNotice = form.success;
		}
	});

	function getBucket(bucketSlug) {
		return buckets.find((b) => b.slug === bucketSlug) || { assets: [], asset_count: 0 };
	}

	function getActiveBucket() {
		return getBucket(activeTab);
	}

	function iconForBucket(bucketSlug) {
		if (bucketSlug === 'photos') return IconImage;
		if (bucketSlug === 'links') return IconLink;
		return IconFileText;
	}

	function formatCount(bucket) {
		const count = bucket?.asset_count || 0;
		if (bucket?.slug === 'photos') return `${count} photo${count !== 1 ? 's' : ''}`;
		if (bucket?.slug === 'files') return `${count} file${count !== 1 ? 's' : ''}`;
		return `${count} link${count !== 1 ? 's' : ''}`;
	}

	function resetLinkForm() {
		linkTitle = '';
		linkUrl = '';
		linkDescription = '';
	}

	function enhanceUpload(bucketSlug) {
		return () => {
			activeTab = bucketSlug;
			successNotice = '';
			pendingUploadBucket = bucketSlug;

			return async ({ result, update }) => {
				pendingUploadBucket = '';
				await completeFormUpdate(update, result, {
					onSuccess: () => {
						successNotice = result.data?.success || 'Saved.';
					}
				});
			};
		};
	}

	function enhanceAddLink() {
		return () => {
			activeTab = 'links';
			successNotice = '';
			pendingAddLink = true;

			return async ({ result, update }) => {
				pendingAddLink = false;
				await completeFormUpdate(update, result, {
					onSuccess: () => {
						successNotice = result.data?.success || 'Saved.';
						resetLinkForm();
					}
				});
			};
		};
	}

	function enhanceDelete(assetId, bucketSlug, { closeOnSuccess = false } = {}) {
		return () => {
			activeTab = bucketSlug;
			successNotice = '';
			pendingDeleteAssetId = assetId;

			return async ({ result, update }) => {
				pendingDeleteAssetId = '';
				await completeFormUpdate(update, result, {
					onSuccess: () => {
						successNotice = result.data?.success || 'Saved.';
						if (closeOnSuccess) {
							closeLightbox();
						}
					}
				});
			};
		};
	}

	function enhanceUpdateAsset(assetId, bucketSlug) {
		return () => {
			activeTab = bucketSlug;
			successNotice = '';
			pendingUpdateAssetId = assetId;

			return async ({ result, update }) => {
				pendingUpdateAssetId = '';
				await completeFormUpdate(update, result, {
					reset: false,
					onSuccess: () => {
						successNotice = result.data?.success || 'Saved.';
					}
				});
			};
		};
	}

	async function openLightbox(bucketAssets, imageAssetId) {
		const images = (bucketAssets || []).filter((asset) => asset.isImage && asset.href);
		if (!images.length) return;
		const index = images.findIndex((asset) => asset.id === imageAssetId);
		lightboxItems = images;
		lightboxIndex = index >= 0 ? index : 0;
		await tick();
		if (lightboxDialog && !lightboxDialog.open) {
			lightboxDialog.showModal();
		}
	}

	function closeLightbox() {
		if (lightboxDialog?.open) {
			lightboxDialog.close();
		} else {
			handleLightboxClose();
		}
	}

	function handleLightboxClose() {
		lightboxItems = [];
		lightboxIndex = 0;
	}

	function handleLightboxKeydown(event) {
		if (event.key === 'ArrowLeft') previousLightboxImage();
		if (event.key === 'ArrowRight') nextLightboxImage();
	}

	function previousLightboxImage() {
		if (!lightboxItems.length) return;
		lightboxIndex = lightboxIndex <= 0 ? lightboxItems.length - 1 : lightboxIndex - 1;
	}

	function nextLightboxImage() {
		if (!lightboxItems.length) return;
		lightboxIndex = lightboxIndex >= lightboxItems.length - 1 ? 0 : lightboxIndex + 1;
	}
</script>

<div class="assets-manager flex flex-col gap-6">
	<!-- Notifications -->
	{#if successNotice}
		<section
			aria-label="Success notice"
			class="bg-success-500 text-surface-950 border-surface-950 border-2 p-4 text-sm font-bold"
			role="status"
			in:slide={{ duration: 200 }}
		>
			<div class="flex items-center gap-2.5">
				<IconCheckCircle class="h-4 w-4 shrink-0" aria-hidden="true" />
				<span>{successNotice}</span>
			</div>
		</section>
	{/if}

	{#if form?.error}
		<section
			aria-label="Error notice"
			class="bg-error-500 text-surface-950 border-surface-950 border-2 p-4 text-sm font-bold"
			role="alert"
			in:slide={{ duration: 200 }}
		>
			<div class="flex items-center gap-2.5">
				<IconAlertCircle class="h-4 w-4 shrink-0" aria-hidden="true" />
				<span>{form.error}</span>
			</div>
		</section>
	{/if}

	<!-- Tabs -->
	<section class="tabs-wrapper" aria-label="Asset buckets" in:fade={{ duration: 250 }}>
		<div
			use:horizontalScrollAlign={activeTab}
			class="border-surface-800 bg-surface-950 flex gap-0 overflow-x-auto border-b-2"
		>
			{#each buckets as bucket (bucket.slug)}
				{@const Icon = iconForBucket(bucket.slug)}
				{@const isActive = activeTab === bucket.slug}
				<button
					type="button"
					aria-pressed={isActive}
					data-scroll-active={isActive ? 'true' : undefined}
					class="tab-button flex shrink-0 cursor-pointer items-center gap-1.5 border-b-4 px-2 py-2.5 text-[0.65rem] font-black tracking-[0.04em] whitespace-nowrap uppercase transition-colors sm:gap-2 sm:px-5 sm:py-3 sm:text-sm sm:tracking-[0.14em]
						{isActive
						? 'border-primary-500 bg-surface-900 text-primary-500'
						: 'text-surface-300 hover:border-surface-600 hover:bg-surface-900 hover:text-surface-50 border-transparent'}"
					onclick={() => (activeTab = bucket.slug)}
				>
					<Icon class="h-4 w-4 shrink-0" aria-hidden="true" />
					<span>{bucket.label}</span>
					<span
						class="tab-count px-2 py-0.5 text-xs font-black
							{isActive ? 'bg-primary-500 text-surface-950' : 'bg-surface-800 text-surface-200'}"
					>
						{bucket.asset_count || 0}
					</span>
				</button>
			{/each}
		</div>
	</section>

	<!-- Active Bucket Content -->
	{#key activeTab}
		{@const bucket = getActiveBucket()}
		{@const Icon = iconForBucket(activeTab)}
		{@const accentBorderClass =
			activeTab === 'photos'
				? 'border-t-secondary-500'
				: activeTab === 'links'
					? 'border-t-tertiary-500'
					: 'border-t-primary-500'}
		{@const badgeClass =
			activeTab === 'photos'
				? 'bg-secondary-500 text-surface-50'
				: activeTab === 'links'
					? 'bg-tertiary-500 text-surface-950'
					: 'bg-primary-500 text-surface-950'}
		<section
			class="bucket-content flex flex-col gap-5"
			aria-labelledby={`manage-bucket-heading-${activeTab}`}
			in:fade={{ duration: 200 }}
		>
			<!-- Upload/Add Section -->
			<div class="border-surface-800 bg-surface-900 border-2 border-t-4 {accentBorderClass} p-5">
				<div class="flex flex-wrap items-center justify-between gap-3">
					<div class="flex min-w-0 items-center gap-3">
						<div class="flex h-10 w-10 shrink-0 items-center justify-center {badgeClass}">
							<Icon class="h-5 w-5" aria-hidden="true" />
						</div>
						<div class="min-w-0">
							<h2
								id={`manage-bucket-heading-${activeTab}`}
								class="text-surface-50! m-0 text-lg font-black uppercase"
							>
								{bucket.label}
							</h2>
							<p class="text-surface-300 m-0 text-xs">{bucket.description}</p>
						</div>
					</div>
					{#if bucket.asset_count > 0}
						<a
							href={`/groups/${slug}/assets?bucket=${bucket.slug}`}
							target="_blank"
							rel="noopener noreferrer"
							class="btn border-surface-500 bg-surface-950 text-surface-50 hover:border-primary-500 inline-flex items-center gap-2 border-2 px-3 py-2 text-xs font-black uppercase"
						>
							<IconExternalLink class="h-3.5 w-3.5" aria-hidden="true" />
							<span>View Public</span>
						</a>
					{/if}
				</div>

				<!-- Upload/Add Form -->
				<div class="mt-5">
					{#if activeTab === 'links'}
						<form
							method="POST"
							action="?/addLink"
							class="flex flex-col gap-3"
							use:enhance={enhanceAddLink()}
						>
							<div class="grid gap-3 sm:grid-cols-2">
								<div class="flex flex-col gap-1.5">
									<label
										for="add-link-title"
										class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
									>
										Title
									</label>
									<input
										id="add-link-title"
										type="text"
										name="title"
										bind:value={linkTitle}
										placeholder="Volunteer Waiver"
										class="border-surface-500 bg-surface-950 text-surface-50 placeholder:text-surface-400 focus:border-primary-500 min-h-11 w-full border-2 px-3 py-2 text-sm focus:outline-none"
										required
									/>
								</div>
								<div class="flex flex-col gap-1.5">
									<label
										for="add-link-url"
										class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
									>
										URL
									</label>
									<input
										id="add-link-url"
										type="url"
										name="external_url"
										bind:value={linkUrl}
										placeholder="https://example.org/waiver"
										class="border-surface-500 bg-surface-950 text-surface-50 placeholder:text-surface-400 focus:border-primary-500 min-h-11 w-full border-2 px-3 py-2 font-mono text-sm focus:outline-none"
										required
									/>
								</div>
							</div>
							<div class="flex flex-col gap-3 sm:flex-row sm:items-end">
								<div class="flex min-w-0 flex-1 flex-col gap-1.5">
									<label
										for="add-link-description"
										class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
									>
										Description (optional)
									</label>
									<input
										id="add-link-description"
										type="text"
										name="description"
										bind:value={linkDescription}
										placeholder="Short summary for visitors"
										class="border-surface-500 bg-surface-950 text-surface-50 placeholder:text-surface-400 focus:border-primary-500 min-h-11 w-full border-2 px-3 py-2 text-sm focus:outline-none"
									/>
								</div>
								<button
									type="submit"
									class="btn preset-filled-primary-500 min-h-11 shrink-0 px-6 py-2.5 text-xs font-black uppercase"
									disabled={pendingAddLink}
								>
									{#if pendingAddLink}
										<IconLoaderCircle class="h-4 w-4 motion-safe:animate-spin" aria-hidden="true" />
										<span>Adding...</span>
									{:else}
										<IconPlus class="h-4 w-4" aria-hidden="true" />
										<span>Add</span>
									{/if}
								</button>
							</div>
						</form>
					{:else}
						<form
							method="POST"
							action={activeTab === 'photos' ? '?/uploadPhotos' : '?/uploadFiles'}
							enctype="multipart/form-data"
							class="flex flex-col gap-3 sm:flex-row sm:items-end"
							use:enhance={enhanceUpload(activeTab)}
						>
							<div class="flex-1">
								<FileUploadTrigger
									variant="dropzone"
									name="files"
									multiple
									accept={activeTab === 'photos'
										? 'image/*'
										: 'application/pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt,.csv,.zip'}
									disabled={pendingUploadBucket === activeTab}
									resetOnSelect={false}
									class="upload-zone border-surface-500 bg-surface-950 text-surface-50 hover:border-primary-500 hover:bg-surface-900 transition-colors {pendingUploadBucket ===
									activeTab
										? 'is-uploading'
										: ''}"
									dragActiveClass="is-dragging"
									onSelectFiles={(_, { form: uploadForm }) => {
										activeTab = bucket.slug;
										uploadForm?.requestSubmit();
									}}
								>
									{#if pendingUploadBucket === activeTab}
										<IconLoaderCircle
											class="h-5 w-5 opacity-80 motion-safe:animate-spin"
											aria-hidden="true"
										/>
									{:else}
										<IconUpload class="h-5 w-5 opacity-70" aria-hidden="true" />
									{/if}
									<span class="text-center text-sm font-bold">
										{#if pendingUploadBucket === activeTab}
											Uploading...
										{:else}
											{activeTab === 'photos'
												? 'Drop photos here or click to upload'
												: 'Drop files here or click to upload'}
										{/if}
									</span>
									<span class="text-surface-300 text-xs">
										{activeTab === 'photos'
											? 'JPG, PNG, WEBP up to 25MB'
											: 'PDF, DOC, XLS, PPT, TXT up to 25MB'}
									</span>
								</FileUploadTrigger>
							</div>
						</form>
					{/if}
				</div>
			</div>

			<!-- Assets List -->
			{#if bucket.assets.length > 0}
				<div class="flex flex-col gap-3">
					<div class="flex items-center justify-between">
						<h3 class="text-surface-300 m-0 text-xs font-bold tracking-[0.18em] uppercase">
							{formatCount(bucket)}
						</h3>
					</div>

					{#if activeTab === 'links'}
						<div class="flex flex-col gap-3">
							{#each bucket.assets as asset (asset.id)}
								{@const isSaving = pendingUpdateAssetId === asset.id}
								{@const isDeleting = pendingDeleteAssetId === asset.id}
								<div
									class="border-surface-800 bg-surface-900 border-2 p-4"
									animate:flip={{ duration: 200 }}
								>
									<div class="mb-3 flex items-center justify-between gap-3">
										<div class="flex min-w-0 items-center gap-2.5">
											<div
												class="bg-tertiary-500 text-surface-950 flex h-8 w-8 shrink-0 items-center justify-center"
											>
												<IconLink class="h-4 w-4" aria-hidden="true" />
											</div>
											<a
												href={asset.href}
												target="_blank"
												rel="noopener noreferrer"
												class="text-surface-50 hover:text-primary-500 inline-flex min-w-0 items-center gap-1.5 truncate text-sm font-bold hover:underline"
											>
												<span class="truncate">{asset.title}</span>
												<IconExternalLink class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
											</a>
										</div>

										<form
											method="POST"
											action="?/deleteAsset"
											class="shrink-0"
											use:enhance={enhanceDelete(asset.id, activeTab)}
										>
											<input type="hidden" name="asset_id" value={asset.id} />
											<button
												type="submit"
												class="btn bg-error-500 text-surface-950 hover:bg-error-400 flex min-h-10 min-w-10 items-center justify-center p-2"
												disabled={isDeleting || isSaving}
												onclick={(e) => !confirm('Remove this asset?') && e.preventDefault()}
												aria-label={`Remove ${asset.title}`}
											>
												{#if isDeleting}
													<IconLoaderCircle
														class="h-4 w-4 motion-safe:animate-spin"
														aria-hidden="true"
													/>
												{:else}
													<IconTrash2 class="h-4 w-4" aria-hidden="true" />
												{/if}
											</button>
										</form>
									</div>

									<form
										method="POST"
										action="?/updateAsset"
										class="flex flex-col gap-3"
										use:enhance={enhanceUpdateAsset(asset.id, 'links')}
									>
										<input type="hidden" name="asset_id" value={asset.id} />
										<div class="grid gap-3 sm:grid-cols-2">
											<div class="flex flex-col gap-1">
												<label
													for={`link-title-${asset.id}`}
													class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
												>
													Title
												</label>
												<input
													id={`link-title-${asset.id}`}
													type="text"
													name="title"
													value={asset.title || ''}
													class="border-surface-500 bg-surface-950 text-surface-50 placeholder:text-surface-400 focus:border-primary-500 min-h-10 w-full border-2 px-3 py-2 text-sm font-medium focus:outline-none"
													disabled={isDeleting || isSaving}
													placeholder="Title"
													required
												/>
											</div>
											<div class="flex flex-col gap-1">
												<label
													for={`link-url-${asset.id}`}
													class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
												>
													URL
												</label>
												<input
													id={`link-url-${asset.id}`}
													type="url"
													name="external_url"
													value={asset.external_url || asset.href || ''}
													class="border-surface-500 bg-surface-950 text-surface-50 placeholder:text-surface-400 focus:border-primary-500 min-h-10 w-full border-2 px-3 py-2 font-mono text-xs focus:outline-none"
													disabled={isDeleting || isSaving}
													placeholder="https://..."
													required
												/>
											</div>
										</div>
										<div class="flex flex-col gap-3 sm:flex-row sm:items-end">
											<div class="flex min-w-0 flex-1 flex-col gap-1">
												<label
													for={`link-description-${asset.id}`}
													class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
												>
													Description
												</label>
												<input
													id={`link-description-${asset.id}`}
													type="text"
													name="description"
													value={asset.description || ''}
													class="border-surface-500 bg-surface-950 text-surface-50 placeholder:text-surface-400 focus:border-primary-500 min-h-10 w-full border-2 px-3 py-2 text-xs focus:outline-none"
													disabled={isDeleting || isSaving}
													placeholder="Optional description"
												/>
											</div>
											<button
												type="submit"
												class="btn border-surface-500 bg-surface-950 text-surface-50 hover:border-primary-500 hover:bg-primary-500 hover:text-surface-950 min-h-10 shrink-0 border-2 px-4 py-2 text-xs font-black uppercase"
												disabled={isDeleting || isSaving}
											>
												{#if isSaving}
													<IconLoaderCircle
														class="h-3.5 w-3.5 motion-safe:animate-spin"
														aria-hidden="true"
													/>
													<span>Saving...<span class="sr-only"> {asset.title}</span></span>
												{:else}
													<IconSave class="h-3.5 w-3.5" aria-hidden="true" />
													<span>Save<span class="sr-only"> {asset.title}</span></span>
												{/if}
											</button>
										</div>
									</form>
								</div>
							{/each}
						</div>
					{:else if activeTab === 'photos'}
						<!-- Photos Grid Layout -->
						<div class="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
							{#each bucket.assets as asset (asset.id)}
								{@const isSaving = pendingUpdateAssetId === asset.id}
								{@const isDeleting = pendingDeleteAssetId === asset.id}
								<div
									class="asset-card border-surface-800 bg-surface-900 group relative flex flex-col overflow-hidden border-2"
									animate:flip={{ duration: 200 }}
								>
									<!-- Asset Preview -->
									<div
										class="bg-surface-950 border-surface-800 aspect-video overflow-hidden border-b-2"
									>
										{#if asset.isImage && asset.href}
											<button
												type="button"
												class="h-full w-full cursor-zoom-in"
												aria-label={`Preview ${asset.title}`}
												onclick={() => openLightbox(bucket.assets, asset.id)}
											>
												<img
													src={asset.href}
													alt={asset.title}
													class="h-full w-full object-cover transition-transform duration-300 motion-safe:group-hover:scale-105"
												/>
											</button>
										{:else}
											<div class="flex h-full w-full items-center justify-center">
												<Icon class="h-10 w-10 opacity-30" aria-hidden="true" />
											</div>
										{/if}
									</div>

									<!-- Asset Info & Metadata Form -->
									<div class="flex flex-1 flex-col gap-3 p-3.5">
										<div class="flex items-center justify-between gap-2">
											<div class="min-w-0 flex-1">
												<a
													href={asset.href}
													target="_blank"
													rel="noopener noreferrer"
													class="text-surface-300 hover:text-primary-500 inline-flex max-w-full items-center gap-1 truncate text-xs font-bold hover:underline"
												>
													<span class="truncate">{asset.file_name || asset.title}</span>
													<IconExternalLink class="h-3 w-3 shrink-0" aria-hidden="true" />
												</a>
												{#if asset.sizeLabel}
													<div class="text-surface-300 text-[11px]">{asset.sizeLabel}</div>
												{/if}
											</div>
											<form
												method="POST"
												action="?/deleteAsset"
												class="shrink-0"
												use:enhance={enhanceDelete(asset.id, activeTab)}
											>
												<input type="hidden" name="asset_id" value={asset.id} />
												<button
													type="submit"
													class="btn bg-error-500 text-surface-950 hover:bg-error-400 flex min-h-10 min-w-10 items-center justify-center p-2"
													disabled={isDeleting || isSaving}
													onclick={(e) => !confirm('Remove this asset?') && e.preventDefault()}
													aria-label={`Remove ${asset.title}`}
												>
													{#if isDeleting}
														<IconLoaderCircle
															class="h-3.5 w-3.5 motion-safe:animate-spin"
															aria-hidden="true"
														/>
													{:else}
														<IconTrash2 class="h-3.5 w-3.5" aria-hidden="true" />
													{/if}
												</button>
											</form>
										</div>

										<form
											method="POST"
											action="?/updateAsset"
											class="flex flex-col gap-2.5"
											use:enhance={enhanceUpdateAsset(asset.id, 'photos')}
										>
											<input type="hidden" name="asset_id" value={asset.id} />
											<div class="flex flex-col gap-1">
												<label
													for={`photo-title-${asset.id}`}
													class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
												>
													Title
												</label>
												<input
													id={`photo-title-${asset.id}`}
													type="text"
													name="title"
													value={asset.title || ''}
													class="border-surface-500 bg-surface-950 text-surface-50 placeholder:text-surface-400 focus:border-primary-500 min-h-10 w-full border-2 px-3 py-1.5 text-sm font-medium focus:outline-none"
													disabled={isDeleting || isSaving}
													placeholder="Photo title"
													required
												/>
											</div>
											<div class="flex flex-col gap-1">
												<label
													for={`photo-description-${asset.id}`}
													class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
												>
													Description
												</label>
												<input
													id={`photo-description-${asset.id}`}
													type="text"
													name="description"
													value={asset.description || ''}
													class="border-surface-500 bg-surface-950 text-surface-50 placeholder:text-surface-400 focus:border-primary-500 min-h-10 w-full border-2 px-3 py-1.5 text-xs focus:outline-none"
													disabled={isDeleting || isSaving}
													placeholder="Optional caption or description"
												/>
											</div>
											<div class="flex justify-end">
												<button
													type="submit"
													class="btn border-surface-500 bg-surface-950 text-surface-50 hover:border-primary-500 hover:bg-primary-500 hover:text-surface-950 min-h-10 border-2 px-4 py-1.5 text-xs font-black uppercase"
													disabled={isDeleting || isSaving}
												>
													{#if isSaving}
														<IconLoaderCircle
															class="h-3.5 w-3.5 motion-safe:animate-spin"
															aria-hidden="true"
														/>
														<span>Saving...<span class="sr-only"> {asset.title}</span></span>
													{:else}
														<IconSave class="h-3.5 w-3.5" aria-hidden="true" />
														<span>Save<span class="sr-only"> {asset.title}</span></span>
													{/if}
												</button>
											</div>
										</form>
									</div>
								</div>
							{/each}
						</div>
					{:else}
						<!-- Files List Layout -->
						<div class="flex flex-col gap-3">
							{#each bucket.assets as asset (asset.id)}
								{@const fileIcon = getFileIcon(asset.file_name || asset.title)}
								{@const FileIconComponent = fileIcon.component}
								{@const isSaving = pendingUpdateAssetId === asset.id}
								{@const isDeleting = pendingDeleteAssetId === asset.id}
								<div
									class="border-surface-800 bg-surface-900 border-2 p-4"
									animate:flip={{ duration: 200 }}
								>
									<div class="mb-3 flex items-center justify-between gap-3">
										<div class="flex min-w-0 items-center gap-3">
											{#if asset.thumbnailHref}
												<a
													href={asset.href}
													target="_blank"
													rel="noopener noreferrer"
													class="bg-surface-950 border-surface-800 h-11 w-11 shrink-0 overflow-hidden border"
												>
													<img
														src={asset.thumbnailHref}
														alt={asset.title}
														class="h-full w-full object-cover"
													/>
												</a>
											{:else}
												<div
													class="flex h-11 w-11 shrink-0 items-center justify-center {fileIcon.bg}"
												>
													<FileIconComponent class="h-5 w-5 {fileIcon.color}" aria-hidden="true" />
												</div>
											{/if}

											<div class="flex min-w-0 flex-col">
												<a
													href={asset.href}
													target="_blank"
													rel="noopener noreferrer"
													class="text-surface-50 hover:text-primary-500 inline-flex items-center gap-1.5 truncate text-sm font-bold hover:underline"
												>
													<span class="truncate">{asset.title}</span>
													<IconExternalLink class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
												</a>
												<div class="text-surface-300 flex flex-wrap gap-2 text-xs">
													{#if asset.file_name}
														<span class="truncate">{asset.file_name}</span>
													{/if}
													{#if asset.sizeLabel}
														<span>{asset.sizeLabel}</span>
													{/if}
												</div>
											</div>
										</div>

										<form
											method="POST"
											action="?/deleteAsset"
											class="shrink-0"
											use:enhance={enhanceDelete(asset.id, activeTab)}
										>
											<input type="hidden" name="asset_id" value={asset.id} />
											<button
												type="submit"
												class="btn bg-error-500 text-surface-950 hover:bg-error-400 flex min-h-10 min-w-10 items-center justify-center p-2"
												disabled={isDeleting || isSaving}
												onclick={(e) => !confirm('Remove this asset?') && e.preventDefault()}
												aria-label={`Remove ${asset.title}`}
											>
												{#if isDeleting}
													<IconLoaderCircle
														class="h-4 w-4 motion-safe:animate-spin"
														aria-hidden="true"
													/>
												{:else}
													<IconTrash2 class="h-4 w-4" aria-hidden="true" />
												{/if}
											</button>
										</form>
									</div>

									<form
										method="POST"
										action="?/updateAsset"
										class="flex flex-col gap-3 sm:flex-row sm:items-end"
										use:enhance={enhanceUpdateAsset(asset.id, 'files')}
									>
										<input type="hidden" name="asset_id" value={asset.id} />
										<div class="flex min-w-0 flex-1 flex-col gap-1">
											<label
												for={`file-title-${asset.id}`}
												class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
											>
												Title
											</label>
											<input
												id={`file-title-${asset.id}`}
												type="text"
												name="title"
												value={asset.title || ''}
												class="border-surface-500 bg-surface-950 text-surface-50 placeholder:text-surface-400 focus:border-primary-500 min-h-10 w-full border-2 px-3 py-2 text-sm font-medium focus:outline-none"
												disabled={isDeleting || isSaving}
												placeholder="Document title"
												required
											/>
										</div>
										<div class="flex min-w-0 flex-1 flex-col gap-1">
											<label
												for={`file-description-${asset.id}`}
												class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
											>
												Description
											</label>
											<input
												id={`file-description-${asset.id}`}
												type="text"
												name="description"
												value={asset.description || ''}
												class="border-surface-500 bg-surface-950 text-surface-50 placeholder:text-surface-400 focus:border-primary-500 min-h-10 w-full border-2 px-3 py-2 text-xs focus:outline-none"
												disabled={isDeleting || isSaving}
												placeholder="Optional description"
											/>
										</div>
										<button
											type="submit"
											class="btn border-surface-500 bg-surface-950 text-surface-50 hover:border-primary-500 hover:bg-primary-500 hover:text-surface-950 min-h-10 shrink-0 border-2 px-4 py-2 text-xs font-black uppercase"
											disabled={isDeleting || isSaving}
										>
											{#if isSaving}
												<IconLoaderCircle
													class="h-3.5 w-3.5 motion-safe:animate-spin"
													aria-hidden="true"
												/>
												<span>Saving...<span class="sr-only"> {asset.title}</span></span>
											{:else}
												<IconSave class="h-3.5 w-3.5" aria-hidden="true" />
												<span>Save<span class="sr-only"> {asset.title}</span></span>
											{/if}
										</button>
									</form>
								</div>
							{/each}
						</div>
					{/if}
				</div>
			{:else}
				<div
					class="border-surface-800 bg-surface-900 flex flex-col items-center justify-center border-2 p-8 text-center"
				>
					<div class="mb-3 flex h-12 w-12 items-center justify-center {badgeClass}">
						<Icon class="h-6 w-6" aria-hidden="true" />
					</div>
					<p class="text-surface-50 m-0 font-bold">{bucket.emptyLabel}</p>
					<p class="text-surface-300 m-0 mt-1 text-xs">
						{activeTab === 'links'
							? 'Enter a title and URL above, then click Add to share a link.'
							: activeTab === 'photos'
								? 'Upload photos using the dropzone above.'
								: 'Upload files using the dropzone above.'}
					</p>
				</div>
			{/if}
		</section>
	{/key}
</div>

<dialog
	bind:this={lightboxDialog}
	aria-labelledby={lightboxItems.length ? 'asset-lightbox-title' : undefined}
	aria-label={lightboxItems.length ? undefined : 'Photo preview'}
	class="border-surface-700 border-t-primary-500 bg-surface-950 text-surface-50 backdrop:bg-surface-950/80 m-auto max-h-[calc(100dvh-2rem)] w-[min(100%-2rem,72rem)] border-2 border-t-4 p-0 open:flex open:flex-col"
	onclose={handleLightboxClose}
	onclick={(event) => {
		if (event.target === lightboxDialog) closeLightbox();
	}}
	onkeydown={handleLightboxKeydown}
>
	{#if lightboxItems.length}
		{@const activeLightboxAsset = lightboxItems[lightboxIndex]}
		<div class="flex min-h-0 flex-1 flex-col gap-4 p-5">
			<div class="border-surface-800 flex items-center justify-between gap-4 border-b-2 pb-3">
				<div class="text-primary-500 text-sm font-black tabular-nums" aria-live="polite">
					{lightboxIndex + 1} / {lightboxItems.length}
				</div>
				<div class="flex items-center gap-2">
					<form
						method="POST"
						action="?/deleteAsset"
						use:enhance={enhanceDelete(activeLightboxAsset?.id, activeTab, {
							closeOnSuccess: true
						})}
					>
						<input type="hidden" name="asset_id" value={activeLightboxAsset?.id} />
						<button
							type="submit"
							class="btn bg-error-500 text-surface-950 hover:bg-error-400 flex h-10 w-10 items-center justify-center p-2"
							disabled={pendingDeleteAssetId === activeLightboxAsset?.id}
							onclick={(event) => !confirm('Remove this asset?') && event.preventDefault()}
							aria-label={`Remove ${activeLightboxAsset?.title || 'asset'}`}
						>
							{#if pendingDeleteAssetId === activeLightboxAsset?.id}
								<IconLoaderCircle class="h-4 w-4 motion-safe:animate-spin" aria-hidden="true" />
							{:else}
								<IconTrash2 class="h-4 w-4" aria-hidden="true" />
							{/if}
						</button>
					</form>
					<button
						type="button"
						class="border-surface-500 bg-surface-900 text-surface-50 hover:border-primary-500 hover:bg-primary-500 hover:text-surface-950 flex h-10 w-10 cursor-pointer items-center justify-center border-2"
						aria-label="Close image preview"
						onclick={closeLightbox}
					>
						<IconX class="h-5 w-5" aria-hidden="true" />
					</button>
				</div>
			</div>
			<div class="relative flex min-h-0 flex-1 items-center justify-center">
				<img
					src={activeLightboxAsset?.href}
					alt={activeLightboxAsset?.title}
					class="max-h-[68dvh] max-w-full object-contain"
				/>
				{#if lightboxItems.length > 1}
					<button
						type="button"
						class="bg-primary-500 text-surface-950 hover:bg-tertiary-500 absolute top-1/2 left-2 flex h-11 w-11 -translate-y-1/2 cursor-pointer items-center justify-center"
						aria-label="Previous image"
						onclick={previousLightboxImage}
					>
						<IconChevronLeft class="h-5 w-5" aria-hidden="true" />
					</button>
					<button
						type="button"
						class="bg-primary-500 text-surface-950 hover:bg-tertiary-500 absolute top-1/2 right-2 flex h-11 w-11 -translate-y-1/2 cursor-pointer items-center justify-center"
						aria-label="Next image"
						onclick={nextLightboxImage}
					>
						<IconChevronRight class="h-5 w-5" aria-hidden="true" />
					</button>
				{/if}
			</div>
			<div class="border-surface-800 border-t pt-3 text-center">
				<h2 id="asset-lightbox-title" class="text-surface-50! m-0 text-base font-bold">
					{activeLightboxAsset?.title}
				</h2>
				{#if activeLightboxAsset?.description}
					<p class="text-surface-300 m-0 mt-1 text-xs">{activeLightboxAsset.description}</p>
				{/if}
			</div>
		</div>
	{/if}
</dialog>

<style>
	.assets-manager {
		--color-error-contrast-500: var(--color-surface-950);
	}

	.tab-button {
		white-space: nowrap;
	}

	.tab-count {
		font-variant-numeric: tabular-nums;
	}

	.assets-manager :global(.upload-zone) {
		min-height: 100px;
	}

	.assets-manager :global(.upload-zone.is-uploading) {
		border-color: var(--color-primary-500);
		background: var(--color-surface-900);
	}

	.assets-manager :global(.upload-zone.is-dragging) {
		border-color: var(--color-primary-500);
		background: var(--color-surface-900);
	}

	@media (prefers-reduced-motion: no-preference) {
		.assets-manager :global(.upload-zone.is-uploading) {
			animation: uploading-pulse 900ms ease-in-out infinite;
		}
	}

	@keyframes uploading-pulse {
		0% {
			box-shadow: 0 0 0 0 color-mix(in oklab, var(--color-primary-500) 24%, transparent);
		}
		70% {
			box-shadow: 0 0 0 8px color-mix(in oklab, var(--color-primary-500) 0%, transparent);
		}
		100% {
			box-shadow: 0 0 0 0 color-mix(in oklab, var(--color-primary-500) 0%, transparent);
		}
	}
</style>
