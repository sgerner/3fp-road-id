<script>
	import IconChevronDown from '@lucide/svelte/icons/chevron-down';
	import IconChevronUp from '@lucide/svelte/icons/chevron-up';
	import IconMail from '@lucide/svelte/icons/mail';
	import IconPlus from '@lucide/svelte/icons/plus';
	import IconTrash2 from '@lucide/svelte/icons/trash';
	import { onDestroy, onMount, tick } from 'svelte';
	import { enhance } from '$app/forms';
	import { beforeNavigate, goto } from '$app/navigation';
	import {
		completeFormUpdate,
		createUnsavedNavigationGuard,
		replaceShallowQueryParam
	} from '#lib/client/navigation.js';
	import AdminNotice from '#lib/components/admin/AdminNotice.svelte';
	import GroupNewsEditorForm from '#lib/components/groups/GroupNewsEditorForm.svelte';
	import PageTitle from '#lib/components/ui/PageTitle.svelte';
	import UnsavedNavigationDialog from '#lib/components/ui/UnsavedNavigationDialog.svelte';
	import {
		acquireDocumentScrollLock,
		isDialogBackdropClick,
		restoreDialogFocus
	} from '#lib/components/ui/modalDialog.js';

	const { data, form } = $props();
	/** @type {Record<string, any> | null} */
	let clientActionResult = $state(null);
	const activeForm = $derived(form ?? clientActionResult);
	/** @type {Record<string, any>} */
	const values = $derived(
		activeForm?.values ??
			(activeForm?.intent === 'delete' && !activeForm?.editingSlug
				? /** @type {Record<string, any>} */ ({})
				: (data.initialValues ?? /** @type {Record<string, any>} */ ({})))
	);
	const emailMembers = $derived(Boolean(activeForm?.emailMembers));
	const emailAudienceStatuses = $derived(
		Array.isArray(activeForm?.emailAudienceStatuses) && activeForm.emailAudienceStatuses.length
			? activeForm.emailAudienceStatuses
			: Array.isArray(values?.emailAudienceStatuses) && values.emailAudienceStatuses.length
				? values.emailAudienceStatuses
				: ['active']
	);
	const editingSlug = $derived(activeForm?.editingSlug ?? data.selectedSlug ?? '');
	const deliveryByPostId = $derived.by(() => {
		/** @type {Record<string, any>} */
		const base = { ...(data.deliveryByPostId ?? {}) };
		if (activeForm?.post?.id && activeForm?.post?.delivery_summary) {
			base[activeForm.post.id] = activeForm.post.delivery_summary;
		}
		return base;
	});
	const sortedPosts = $derived.by(() => {
		const deletedId = activeForm?.deletedPostId || '';
		const formPost = activeForm?.post ?? null;
		const list = (data.posts ?? [])
			.filter((post) => !deletedId || post.id !== deletedId)
			.map((post) => {
				if (formPost && (post.id === formPost.id || post.slug === formPost.slug)) {
					return {
						...post,
						...formPost,
						delivery_summary:
							formPost.delivery_summary ??
							post.delivery_summary ??
							deliveryByPostId[post.id] ??
							null
					};
				}
				return {
					...post,
					delivery_summary: post.delivery_summary ?? deliveryByPostId[post.id] ?? null
				};
			});
		if (formPost && !list.some((post) => post.id === formPost.id || post.slug === formPost.slug)) {
			list.unshift({
				...formPost,
				delivery_summary: formPost.delivery_summary ?? deliveryByPostId[formPost.id] ?? null
			});
		}
		return list.sort((a, b) => {
			const aTime = Date.parse(a?.published_at || a?.updated_at || a?.created_at || 0);
			const bTime = Date.parse(b?.published_at || b?.updated_at || b?.created_at || 0);
			return (Number.isFinite(bTime) ? bTime : 0) - (Number.isFinite(aTime) ? aTime : 0);
		});
	});
	const selectedPost = $derived(
		editingSlug
			? (sortedPosts.find((post) => post.slug === editingSlug) ??
					activeForm?.post ??
					data.selectedPost ??
					null)
			: null
	);
	const isEditing = $derived(Boolean(values.postId || selectedPost));
	const isPublished = $derived(Boolean(selectedPost?.is_published));

	/** @type {boolean | null} */
	let postsOpenOverride = $state(null);
	const postsOpen = $derived(postsOpenOverride ?? sortedPosts.length > 0);
	let showAllPosts = $state(false);
	/** @type {{ id: string, title: string, slug: string } | null} */
	let deleteTarget = $state(null);
	let deletingPost = $state(false);
	let editorDirty = $state(false);
	let leaveConfirmOpen = $state(false);
	/** @type {'leave' | 'switch'} */
	let leaveConfirmMode = $state('leave');
	/** @type {HTMLDialogElement | null} */
	let deleteDialogEl = $state(null);
	/** @type {HTMLElement | null} */
	let deleteReturnFocusEl = null;
	/** @type {(() => void) | null} */
	let releaseDeleteScrollLock = null;

	function lockDeleteScroll() {
		if (!releaseDeleteScrollLock) {
			releaseDeleteScrollLock = acquireDocumentScrollLock();
		}
	}

	function unlockDeleteScroll() {
		releaseDeleteScrollLock?.();
		releaseDeleteScrollLock = null;
	}

	onDestroy(() => {
		unlockDeleteScroll();
	});

	const visiblePosts = $derived(showAllPosts ? sortedPosts : sortedPosts.slice(0, 3));
	const canShowMore = $derived(sortedPosts.length > 3 && !showAllPosts);
	const canShowLess = $derived(sortedPosts.length > 3 && showAllPosts);
	const formSuccess = $derived(Boolean(/** @type {any} */ (activeForm)?.success));
	const noticeTitle = $derived(/** @type {any} */ (activeForm)?.noticeTitle || 'Saved');
	const noticeMessage = $derived(/** @type {any} */ (activeForm)?.noticeMessage || 'Update saved.');

	$effect(() => {
		if (activeForm?.post && postsOpenOverride === false) {
			postsOpenOverride = true;
		}
	});

	$effect(() => {
		if (!deleteDialogEl) return;
		if (deleteTarget && !deleteDialogEl.open) {
			lockDeleteScroll();
			try {
				deleteDialogEl.showModal();
			} catch (error) {
				unlockDeleteScroll();
				throw error;
			}
			if (!deleteDialogEl.open) {
				unlockDeleteScroll();
			}
		} else if (!deleteTarget && deleteDialogEl.open) {
			deleteDialogEl.close();
			unlockDeleteScroll();
		}
	});

	function formatDateParts(value) {
		if (!value) return null;
		const date = new Date(value);
		if (Number.isNaN(date.getTime())) return null;
		return {
			month: new Intl.DateTimeFormat(undefined, { month: 'short' }).format(date),
			day: new Intl.DateTimeFormat(undefined, { day: 'numeric' }).format(date)
		};
	}

	function openDeleteDialog(post) {
		if (!post?.id) return;
		deleteReturnFocusEl =
			typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
				? document.activeElement
				: null;
		deleteTarget = {
			id: String(post.id),
			title: post.title || 'Untitled update',
			slug: post.slug || ''
		};
	}

	function closeDeleteDialog() {
		unlockDeleteScroll();
		if (deleteDialogEl?.open) {
			deleteDialogEl.close();
		} else {
			handleDeleteDialogClose();
		}
	}

	function handleDeleteDialogClose() {
		unlockDeleteScroll();
		deleteTarget = null;
		const triggerEl = deleteReturnFocusEl;
		deleteReturnFocusEl = null;
		void tick().then(() => {
			restoreDialogFocus(triggerEl, [
				'a[href*="/manage/news"]',
				'input:not([type="hidden"])',
				'main button',
				'button'
			]);
		});
	}

	function handleDeleteEnhance() {
		const deletingActivePost = Boolean(
			deleteTarget &&
			(deleteTarget.id === values.postId || (editingSlug && deleteTarget.slug === editingSlug))
		);
		clientActionResult = null;
		deletingPost = true;

		return async ({ result, update }) => {
			try {
				const didSucceed = await completeFormUpdate(update, result, {
					reset: false,
					succeeded: result?.type === 'success' && Boolean(result?.data?.success),
					onSuccess: (res) => {
						clientActionResult = res?.data ?? null;
						closeDeleteDialog();
					}
				});

				if (didSucceed && deletingActivePost) {
					const currentEdit =
						typeof window !== 'undefined'
							? new URL(window.location.href).searchParams.get('edit')
							: null;
					if (currentEdit !== null) {
						await replaceShallowQueryParam('edit', null);
					}
				}
			} finally {
				deletingPost = false;
			}
		};
	}

	const unsavedNavigationGuard = createUnsavedNavigationGuard({
		isDirty: () => editorDirty && !deletingPost,
		navigate: (target) => goto(target),
		onOpenChange: (open) => {
			leaveConfirmOpen = open;
			if (!open) {
				leaveConfirmMode = 'leave';
			}
		}
	});

	/**
	 * @param {MouseEvent} event
	 */
	function handlePostSwitchClick(event) {
		if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
			return;
		}
		const targetHref =
			event.currentTarget instanceof HTMLAnchorElement
				? event.currentTarget.getAttribute('href')
				: null;
		if (targetHref) {
			leaveConfirmMode = 'switch';
			const intercepted = unsavedNavigationGuard.requestNavigation(targetHref, {
				cancel: () => event.preventDefault(),
				onConfirm: () => {
					clientActionResult = null;
				}
			});
			if (intercepted) {
				return;
			}
			leaveConfirmMode = 'leave';
		}
		clientActionResult = null;
	}

	beforeNavigate((navigation) => {
		leaveConfirmMode = 'leave';
		unsavedNavigationGuard.handleBeforeNavigate(navigation);
	});

	onMount(() => {
		/** @param {BeforeUnloadEvent} event */
		const warn = (event) => {
			if (!editorDirty || deletingPost) return;
			event.preventDefault();
			event.returnValue = '';
		};
		window.addEventListener('beforeunload', warn);
		return () => window.removeEventListener('beforeunload', warn);
	});
</script>

<PageTitle title="Updates Studio" context={data.group?.name || 'Group'} separator=" | " />

<div class="news-manage">
	{#if formSuccess}
		<AdminNotice tone="success" title={noticeTitle}>
			<p class="m-0">{noticeMessage}</p>
		</AdminNotice>
	{/if}

	{#if activeForm?.error}
		<AdminNotice tone="error" title="Unable to save update">
			<p class="m-0">{activeForm.error}</p>
		</AdminNotice>
	{/if}

	<!-- Updates List -->
	<section class="updates-card" aria-labelledby="manage-updates-heading">
		<div class="updates-header">
			<div class="updates-header-left">
				<div class="updates-icon" aria-hidden="true">
					<IconMail class="h-5 w-5" />
				</div>
				<div class="updates-title-group">
					<h2 id="manage-updates-heading" class="text-surface-50! m-0 text-lg font-black uppercase">
						Updates
					</h2>
					<span class="updates-count">{sortedPosts.length}</span>
				</div>
			</div>
			<div class="updates-header-right">
				<a
					class="btn-new"
					href={`/groups/${data.group.slug}/manage/news`}
					onclick={handlePostSwitchClick}
				>
					<IconPlus class="h-4 w-4" />
					<span>New</span>
				</a>
				{#if sortedPosts.length > 0}
					<button
						class="btn-toggle"
						type="button"
						onclick={() => (postsOpenOverride = !postsOpen)}
						aria-expanded={postsOpen}
					>
						<span>{postsOpen ? 'Hide' : 'Show'}</span>
						{#if postsOpen}
							<IconChevronUp class="h-4 w-4" />
						{:else}
							<IconChevronDown class="h-4 w-4" />
						{/if}
					</button>
				{/if}
			</div>
		</div>

		{#if postsOpen}
			<div class="updates-list">
				{#if sortedPosts.length}
					<div id="manage-updates-posts-list" class="posts-container">
						{#each visiblePosts as post (post.id)}
							{@const postDateParts = formatDateParts(
								post.is_published ? post.published_at : post.updated_at
							)}
							{@const isActive = editingSlug === post.slug}
							{@const delivery = post.delivery_summary ?? deliveryByPostId[post.id] ?? null}

							<div class="post-row {isActive ? 'active' : ''}">
								<a
									class="post-card-link"
									href={`/groups/${data.group.slug}/manage/news?edit=${encodeURIComponent(post.slug)}#update-title-field`}
									onclick={handlePostSwitchClick}
								>
									<div class="post-date">
										{#if postDateParts}
											<span class="post-month">{postDateParts.month}</span>
											<span class="post-day">{postDateParts.day}</span>
										{:else}
											<span class="post-month draft">Draft</span>
										{/if}
									</div>

									<div class="post-body">
										<h3 class="post-title m-0 text-inherit!">{post.title}</h3>
										{#if post.preview_text}
											<p class="post-preview m-0">{post.preview_text}</p>
										{/if}
										{#if delivery && (delivery.queued > 0 || delivery.sent > 0 || delivery.failed > 0)}
											<div class="post-delivery-counts">
												{#if delivery.queued > 0}
													<span class="delivery-chip queued">Queued {delivery.queued}</span>
												{/if}
												{#if delivery.sent > 0}
													<span class="delivery-chip sent">Sent {delivery.sent}</span>
												{/if}
												{#if delivery.failed > 0}
													<span class="delivery-chip failed">Failed {delivery.failed}</span>
												{/if}
											</div>
										{/if}
									</div>
								</a>

								<div class="post-meta">
									<span
										class="post-status {post.is_published
											? post.is_private
												? 'private'
												: 'live'
											: 'draft'}"
									>
										{post.is_published ? (post.is_private ? 'Private' : 'Live') : 'Draft'}
									</span>
									<form
										class="delete-form-inline"
										method="POST"
										onsubmit={(event) => {
											event.preventDefault();
											openDeleteDialog(post);
										}}
									>
										<input type="hidden" name="postId" value={post.id} />
										<input type="hidden" name="activeEditSlug" value={editingSlug} />
										<input type="hidden" name="intent" value="delete" />
										<button
											class="btn-delete-inline"
											type="submit"
											aria-label={`Delete ${post.title}`}
											title={`Delete ${post.title}`}
										>
											<IconTrash2 class="h-4 w-4" />
										</button>
									</form>
								</div>
							</div>
						{/each}
					</div>

					{#if canShowMore || canShowLess}
						<div class="show-more-container">
							<button
								class="btn-show-more"
								type="button"
								onclick={() => (showAllPosts = !showAllPosts)}
								aria-expanded={showAllPosts}
								aria-controls="manage-updates-posts-list"
							>
								{#if canShowMore}
									<span>Show {sortedPosts.length - 3} more</span>
									<IconChevronDown class="h-4 w-4" />
								{:else}
									<span>Show less</span>
									<IconChevronUp class="h-4 w-4" />
								{/if}
							</button>
						</div>
					{/if}
				{:else}
					<div class="empty-state">
						<p class="empty-title m-0">No updates yet</p>
						<p class="empty-subtitle m-0">Create your first update to share with members.</p>
					</div>
				{/if}
			</div>
		{/if}
	</section>

	<!-- Editor -->
	<GroupNewsEditorForm
		group={data.group}
		{values}
		error={activeForm?.error || ''}
		{isEditing}
		{isPublished}
		memberEmailCount={data.memberEmailCount ?? 0}
		memberEmailCountsByStatus={data.memberEmailCountsByStatus ?? {}}
		emailAudienceStatusOptions={data.emailAudienceStatusOptions ?? [
			'active',
			'past_due',
			'cancelled'
		]}
		{emailMembers}
		{emailAudienceStatuses}
		publicHref={selectedPost?.is_published && selectedPost?.slug
			? `/groups/${data.group.slug}/news?open=${encodeURIComponent(selectedPost.slug)}`
			: ''}
		resetHref={`/groups/${data.group.slug}/manage/news`}
		onDirtyChange={(dirty) => {
			editorDirty = Boolean(dirty);
		}}
		onActionResult={(actionData) => {
			clientActionResult = actionData ?? null;
		}}
		onDelete={selectedPost || values.postId
			? () =>
					openDeleteDialog(
						selectedPost ?? {
							id: values.postId,
							title: values.title || 'Untitled update',
							slug: editingSlug
						}
					)
			: null}
	/>

	<!-- Shared Native Delete Confirmation Modal -->
	<dialog
		bind:this={deleteDialogEl}
		aria-labelledby="delete-update-dialog-title"
		class="border-surface-700 border-t-primary-500 bg-surface-900 text-surface-50 backdrop:bg-surface-950/80 m-auto max-h-[calc(100dvh-2rem)] w-[min(100%-2rem,28rem)] overflow-y-auto border-2 border-t-4 p-0 open:flex open:flex-col"
		onclose={handleDeleteDialogClose}
		onclick={(event) => {
			if (isDialogBackdropClick(event)) {
				closeDeleteDialog();
			}
		}}
	>
		<div class="flex shrink-0 items-start gap-4 p-5">
			<div
				class="bg-error-500 text-surface-950 flex h-11 w-11 shrink-0 items-center justify-center"
				aria-hidden="true"
			>
				<IconTrash2 class="h-5 w-5" />
			</div>
			<div class="min-w-0">
				<h3
					id="delete-update-dialog-title"
					class="text-surface-50! m-0 text-xl font-black uppercase"
				>
					Delete update?
				</h3>
				<p class="text-surface-300 m-0 mt-1 text-sm">This action cannot be undone.</p>
			</div>
		</div>

		<div class="border-surface-800 bg-surface-950 mx-5 mb-5 min-w-0 shrink-0 border-2 px-4 py-3">
			<p class="dialog-target-title text-surface-50 m-0 text-sm font-bold break-words">
				“{deleteTarget?.title || ''}”
			</p>
		</div>

		<div
			class="border-surface-800 bg-surface-950 flex shrink-0 flex-wrap items-center justify-end gap-3 border-t-2 px-5 py-4"
		>
			<button
				class="btn border-surface-500 bg-surface-900 text-surface-50 hover:border-primary-500 border-2 text-xs font-black uppercase"
				type="button"
				onclick={closeDeleteDialog}
			>
				Cancel
			</button>
			<form class="max-w-full" method="POST" use:enhance={handleDeleteEnhance}>
				<input type="hidden" name="postId" value={deleteTarget?.id || ''} />
				<input type="hidden" name="activeEditSlug" value={editingSlug} />
				<input type="hidden" name="intent" value="delete" />
				<button
					class="btn bg-error-500 text-surface-950 hover:bg-error-400 max-w-full gap-2 text-xs font-black whitespace-normal uppercase"
					type="submit"
					disabled={deletingPost || !deleteTarget?.id}
				>
					<IconTrash2 class="h-4 w-4 shrink-0" />
					<span>{deletingPost ? 'Deleting…' : 'Delete permanently'}</span>
				</button>
			</form>
		</div>
	</dialog>
</div>

<UnsavedNavigationDialog
	open={leaveConfirmOpen}
	title={leaveConfirmMode === 'switch' ? 'Discard unsaved update?' : 'Leave Updates Studio?'}
	description={leaveConfirmMode === 'switch'
		? 'You have unsaved changes in this update. If you switch posts now, your edits will be lost.'
		: 'You have unsaved update changes. If you leave now, your edits will be lost.'}
	confirmLabel={leaveConfirmMode === 'switch' ? 'Discard and switch' : 'Leave studio'}
	cancelLabel={leaveConfirmMode === 'switch' ? 'Keep editing' : 'Stay in studio'}
	onConfirm={unsavedNavigationGuard.confirmLeave}
	onCancel={unsavedNavigationGuard.cancelLeave}
/>

<style>
	.news-manage {
		max-width: 72rem;
		width: 100%;
		min-width: 0;
		margin: 0 auto;
		display: flex;
		flex-direction: column;
		gap: 1.5rem;
	}

	/* Updates Card */
	.updates-card {
		min-width: 0;
		background: var(--color-surface-900);
		border: 2px solid var(--color-surface-800);
		border-top: 4px solid var(--color-secondary-500);
	}

	.updates-header {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 1rem;
		padding: 1rem 1.25rem;
		border-bottom: 2px solid var(--color-surface-800);
		background: var(--color-surface-950);
	}

	.updates-header-left {
		display: flex;
		align-items: center;
		gap: 0.75rem;
		min-width: 0;
	}

	.updates-icon {
		flex-shrink: 0;
		display: flex;
		align-items: center;
		justify-content: center;
		width: 2.25rem;
		height: 2.25rem;
		background: var(--color-secondary-500);
		color: var(--color-surface-50);
	}

	.updates-title-group {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.625rem;
		min-width: 0;
	}

	.updates-count {
		font-size: 0.75rem;
		font-weight: 900;
		font-variant-numeric: tabular-nums;
		padding: 0.2rem 0.5rem;
		background: var(--color-surface-800);
		color: var(--color-surface-50);
	}

	.updates-header-right {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.5rem;
	}

	.btn-new {
		display: inline-flex;
		align-items: center;
		gap: 0.375rem;
		padding: 0.5rem 0.875rem;
		font-size: 0.75rem;
		font-weight: 900;
		letter-spacing: 0.08em;
		text-transform: uppercase;
		background: var(--color-primary-500);
		color: var(--color-surface-950);
		text-decoration: none;
	}

	.btn-new:hover {
		filter: brightness(1.06);
	}

	.btn-toggle {
		display: inline-flex;
		align-items: center;
		gap: 0.375rem;
		padding: 0.5rem 0.75rem;
		font-size: 0.75rem;
		font-weight: 800;
		letter-spacing: 0.08em;
		text-transform: uppercase;
		background: var(--color-surface-900);
		border: 2px solid var(--color-surface-500);
		color: var(--color-surface-50);
		cursor: pointer;
	}

	.btn-toggle:hover {
		border-color: var(--color-primary-500);
	}

	/* Posts List */
	.posts-container {
		display: flex;
		flex-direction: column;
	}

	.post-row {
		display: flex;
		align-items: stretch;
		justify-content: space-between;
		border-bottom: 1px solid var(--color-surface-800);
		background: var(--color-surface-950);
	}

	.post-row.active {
		background: var(--color-surface-900);
		border-left: 4px solid var(--color-primary-500);
	}

	.post-card-link {
		flex: 1;
		min-width: 0;
		display: flex;
		align-items: stretch;
		text-decoration: none;
		color: var(--color-surface-50);
	}

	.post-card-link:hover {
		background: var(--color-primary-500);
		color: var(--color-surface-950);
	}

	.post-date {
		flex-shrink: 0;
		width: 4rem;
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 0.125rem;
		padding: 0.75rem 0.5rem;
		border-right: 1px solid var(--color-surface-800);
	}

	.post-month {
		font-size: 0.65rem;
		font-weight: 800;
		letter-spacing: 0.12em;
		text-transform: uppercase;
		opacity: 0.8;
		line-height: 1;
	}

	.post-day {
		font-size: 1.125rem;
		font-weight: 900;
		font-variant-numeric: tabular-nums;
		line-height: 1;
	}

	.post-body {
		flex: 1;
		min-width: 0;
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
		padding: 0.875rem 1rem;
		justify-content: center;
	}

	.post-title {
		font-size: 0.9375rem;
		font-weight: 800;
		line-height: 1.3;
		overflow-wrap: anywhere;
		display: -webkit-box;
		line-clamp: 2;
		-webkit-line-clamp: 2;
		-webkit-box-orient: vertical;
		overflow: hidden;
	}

	.post-preview {
		font-size: 0.8125rem;
		opacity: 0.8;
		line-height: 1.4;
		overflow-wrap: anywhere;
		display: -webkit-box;
		line-clamp: 2;
		-webkit-line-clamp: 2;
		-webkit-box-orient: vertical;
		overflow: hidden;
	}

	.post-delivery-counts {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.375rem;
		margin-top: 0.25rem;
	}

	.delivery-chip {
		display: inline-flex;
		align-items: center;
		padding: 0.15rem 0.45rem;
		font-size: 0.65rem;
		font-weight: 900;
		font-variant-numeric: tabular-nums;
		letter-spacing: 0.08em;
		text-transform: uppercase;
		border: 1px solid var(--color-surface-600);
		background: var(--color-surface-900);
		color: var(--color-surface-100);
	}

	.delivery-chip.queued {
		border-color: var(--color-warning-500);
		color: var(--color-warning-400);
	}

	.delivery-chip.sent {
		border-color: var(--color-success-500);
		color: var(--color-success-400);
	}

	.delivery-chip.failed {
		border-color: var(--color-error-500);
		color: var(--color-error-400);
	}

	.post-meta {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		padding: 0.75rem 1rem;
		flex-shrink: 0;
	}

	.post-status {
		font-size: 0.6875rem;
		font-weight: 900;
		padding: 0.25rem 0.5rem;
		text-transform: uppercase;
		letter-spacing: 0.1em;
	}

	.post-status.live {
		background: var(--color-success-500);
		color: var(--color-surface-950);
	}

	.post-status.private {
		background: var(--color-secondary-500);
		color: var(--color-surface-50);
	}

	.post-status.draft {
		background: var(--color-warning-500);
		color: var(--color-surface-950);
	}

	.delete-form-inline {
		display: flex;
		align-items: center;
	}

	.btn-delete-inline {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		width: 2.25rem;
		height: 2.25rem;
		background: var(--color-surface-900);
		border: 2px solid var(--color-surface-600);
		color: var(--color-surface-200);
		cursor: pointer;
	}

	.btn-delete-inline:hover {
		background: var(--color-error-500);
		border-color: var(--color-error-500);
		color: var(--color-surface-950);
	}

	.show-more-container {
		display: flex;
		justify-content: center;
		padding: 0.75rem;
		background: var(--color-surface-900);
	}

	.btn-show-more {
		display: inline-flex;
		align-items: center;
		gap: 0.375rem;
		padding: 0.5rem 1rem;
		font-size: 0.75rem;
		font-weight: 800;
		text-transform: uppercase;
		letter-spacing: 0.08em;
		background: var(--color-surface-950);
		border: 2px solid var(--color-surface-500);
		color: var(--color-surface-50);
		cursor: pointer;
	}

	.btn-show-more:hover {
		border-color: var(--color-primary-500);
	}

	.empty-state {
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 0.25rem;
		padding: 2.5rem 1.5rem;
		text-align: center;
	}

	.empty-title {
		font-size: 1rem;
		font-weight: 800;
		text-transform: uppercase;
		color: var(--color-surface-50);
	}

	.empty-subtitle {
		font-size: 0.8125rem;
		color: var(--color-surface-300);
	}

	.dialog-target-title {
		overflow-wrap: anywhere;
	}

	@media (pointer: coarse) {
		.btn-new,
		.btn-toggle,
		.btn-delete-inline,
		.btn-show-more {
			min-width: 2.75rem;
			min-height: 2.75rem;
			justify-content: center;
		}
	}

	@media (max-width: 640px) {
		.updates-header {
			padding: 0.875rem 1rem;
		}

		.post-row {
			flex-direction: column;
		}

		.post-card-link {
			flex-direction: column;
			width: 100%;
		}

		.post-date {
			width: 100%;
			flex-direction: row;
			align-items: center;
			justify-content: flex-start;
			gap: 0.375rem;
			padding: 0.5rem 0.875rem;
			border-right: none;
			border-bottom: 1px solid var(--color-surface-800);
		}

		.post-day {
			font-size: 0.875rem;
		}

		.post-body {
			width: 100%;
			padding: 0.75rem 0.875rem;
		}

		.post-meta {
			width: 100%;
			justify-content: space-between;
			flex-wrap: wrap;
			padding: 0.5rem 0.875rem;
			border-top: 1px solid var(--color-surface-800);
		}
	}
</style>
