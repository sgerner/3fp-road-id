<script>
	import IconArrowRight from '@lucide/svelte/icons/arrow-right';
	import IconChevronUp from '@lucide/svelte/icons/chevron-up';
	import IconClock3 from '@lucide/svelte/icons/clock-3';
	import IconNewspaper from '@lucide/svelte/icons/newspaper';
	import { tick } from 'svelte';
	import { goto } from '$app/navigation';
	import { focusScrollTarget } from '#lib/client/focusTarget.js';
	import { scrollableProseRegions } from '#lib/client/scrollableRegion.js';
	import AutoLinkText from '#lib/components/ui/AutoLinkText.svelte';
	import {
		buildArchivePageItems,
		buildGroupNewsArchiveHref,
		buildVisibleArchivePosts,
		formatDate,
		resolveArchiveReadMinutes
	} from '#lib/groups/groupNewsArchiveView.js';
	import { watchImageError } from '#lib/media/optimized.js';
	import { sanitizeStorageMediaUrl } from '#lib/media/storageUrls.js';
	import { safeNavigationUrl } from '#lib/security/urls.js';

	/**
	 * @type {{
	 *   variant?: 'group' | 'microsite',
	 *   posts?: Record<string, any>[],
	 *   openPost?: Record<string, any> | null,
	 *   initialOpenSlug?: string,
	 *   page?: number,
	 *   pageSize?: number,
	 *   totalCount?: number,
	 *   search?: string,
	 *   baseHref?: string,
	 *   publisherName?: string,
	 *   preferServerReadMinutes?: boolean,
	 *   allowSourceLink?: boolean | ((sourceUrl: string) => boolean),
	 *   showEmptySearchReset?: boolean
	 * }}
	 */
	let {
		variant = 'group',
		posts = [],
		openPost = null,
		initialOpenSlug = '',
		page = 1,
		pageSize = 24,
		totalCount = 0,
		search = '',
		baseHref = '?',
		publisherName = '',
		preferServerReadMinutes = true,
		allowSourceLink = true,
		showEmptySearchReset = false
	} = $props();

	const isMicrosite = $derived(variant === 'microsite');
	const openSlug = $derived(initialOpenSlug || '');
	let pendingSlug = $state('');
	let failedImageUrls = $state(/** @type {Record<string, boolean>} */ ({}));

	/** @param {string} url */
	function markImageFailed(url) {
		if (!url || failedImageUrls[url]) return;
		failedImageUrls = { ...failedImageUrls, [url]: true };
	}

	/** @param {string | null | undefined} rawUrl */
	function resolveDetailCoverImage(rawUrl) {
		const sanitized = sanitizeStorageMediaUrl(rawUrl);
		return sanitized && !failedImageUrls[sanitized] ? sanitized : '';
	}

	/** @type {string | null} */
	let inPlaceToggleSlug = null;
	/** @type {HTMLElement | null} */
	let inPlaceToggleTarget = null;
	/** @type {HTMLElement | null} */
	let archivePaginationNavEl = $state(null);
	/** @type {{ fromPage: number, trigger: HTMLElement | null } | null} */
	let pendingArchivePageFocus = null;
	let lastFocusedPostKey = '';

	const currentPage = $derived(Math.max(1, Number(page) || 1));
	const normalizedPageSize = $derived(Math.max(1, Number(pageSize) || 24));
	const normalizedTotalCount = $derived(Number(totalCount ?? posts?.length) || 0);
	const totalPages = $derived(Math.max(1, Math.ceil(normalizedTotalCount / normalizedPageSize)));
	const visiblePosts = $derived(buildVisibleArchivePosts(posts, openPost));
	const paginationItems = $derived(buildArchivePageItems(currentPage, totalPages));
	const resetHref = $derived(buildGroupNewsArchiveHref(baseHref));

	/**
	 * @param {string} slug
	 * @param {EventTarget | null} trigger
	 */
	function noteInPlaceToggle(slug, trigger) {
		inPlaceToggleSlug = openSlug === slug ? '' : slug;
		inPlaceToggleTarget = trigger instanceof HTMLElement ? trigger : null;
	}

	$effect(() => {
		const slug = openSlug;
		const resolvedPost = slug && openPost?.slug === slug && openPost?.id ? openPost : null;

		if (inPlaceToggleSlug !== null && inPlaceToggleSlug === slug) {
			const toggleEl = inPlaceToggleTarget;
			inPlaceToggleSlug = null;
			inPlaceToggleTarget = null;
			lastFocusedPostKey = resolvedPost ? `${slug}:${resolvedPost.id}` : '';
			void tick().then(() => {
				if (toggleEl?.isConnected && document.activeElement !== toggleEl) {
					toggleEl.focus({ preventScroll: true });
				}
			});
			return;
		}

		inPlaceToggleSlug = null;
		inPlaceToggleTarget = null;

		if (!slug || !resolvedPost) {
			lastFocusedPostKey = '';
			return;
		}

		const targetId = `post-${resolvedPost.id}`;
		const nextKey = `${slug}:${resolvedPost.id}`;
		if (lastFocusedPostKey === nextKey) return;
		lastFocusedPostKey = nextKey;

		let cancelled = false;
		void tick().then(() => {
			if (cancelled) return;
			const articleEl = typeof document !== 'undefined' ? document.getElementById(targetId) : null;
			if (!articleEl) return;
			if (
				document.activeElement instanceof HTMLElement &&
				document.activeElement !== articleEl &&
				articleEl.contains(document.activeElement)
			) {
				return;
			}
			focusScrollTarget(`#${targetId}`);
		});

		return () => {
			cancelled = true;
		};
	});

	/**
	 * @param {number} pageNumber
	 */
	function archiveHref(pageNumber) {
		return buildGroupNewsArchiveHref(baseHref, { search, page: pageNumber });
	}

	/**
	 * @param {string} slug
	 */
	function postToggleHref(slug) {
		return buildGroupNewsArchiveHref(baseHref, {
			search,
			page: currentPage,
			openSlug: openSlug === slug ? '' : slug
		});
	}

	/**
	 * @param {string | null | undefined} sourceUrl
	 */
	function resolveSourceHref(sourceUrl) {
		const safeUrl = safeNavigationUrl(sourceUrl);
		if (!safeUrl) return '';
		const allowed =
			typeof allowSourceLink === 'function'
				? allowSourceLink(String(sourceUrl || ''))
				: Boolean(allowSourceLink);
		return allowed ? safeUrl : '';
	}

	/**
	 * @param {HTMLElement | null} triggerEl
	 */
	function restoreArchivePaginationFocus(triggerEl) {
		if (triggerEl?.isConnected) {
			if (document.activeElement !== triggerEl) {
				focusScrollTarget(triggerEl, { scroll: false });
			}
			return;
		}
		const fallbackLink =
			archivePaginationNavEl?.querySelector('a[aria-current="page"]') ??
			archivePaginationNavEl?.querySelector('a[href]');
		if (fallbackLink instanceof HTMLElement) {
			focusScrollTarget(fallbackLink, { scroll: false });
		}
	}

	$effect(() => {
		const pageNum = currentPage;
		if (!pendingArchivePageFocus || pendingArchivePageFocus.fromPage === pageNum) return;
		const { trigger } = pendingArchivePageFocus;
		pendingArchivePageFocus = null;
		void tick().then(() => {
			restoreArchivePaginationFocus(trigger);
		});
	});

	/**
	 * @param {MouseEvent} event
	 * @param {number} targetPage
	 */
	async function handleArchivePageClick(event, targetPage) {
		if (
			event.defaultPrevented ||
			event.button !== 0 ||
			event.metaKey ||
			event.ctrlKey ||
			event.shiftKey ||
			event.altKey
		) {
			return;
		}
		event.preventDefault();
		const triggerEl = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
		pendingArchivePageFocus = { fromPage: currentPage, trigger: triggerEl };
		try {
			await goto(archiveHref(targetPage), {
				reset: false
			});
			await tick();
			if (pendingArchivePageFocus?.trigger === triggerEl) {
				pendingArchivePageFocus = null;
			}
			restoreArchivePaginationFocus(triggerEl);
		} catch {
			if (pendingArchivePageFocus?.trigger === triggerEl) {
				pendingArchivePageFocus = null;
			}
		}
	}

	/**
	 * @param {MouseEvent} event
	 * @param {Record<string, any>} post
	 */
	async function handleGroupToggleClick(event, post) {
		if (
			event.defaultPrevented ||
			event.button !== 0 ||
			event.metaKey ||
			event.ctrlKey ||
			event.shiftKey ||
			event.altKey
		) {
			return;
		}
		event.preventDefault();
		const triggerEl = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
		noteInPlaceToggle(post.slug, triggerEl);
		try {
			await goto(postToggleHref(post.slug), {
				replace: true,
				reset: false
			});
		} catch {
			inPlaceToggleSlug = null;
			inPlaceToggleTarget = null;
			return;
		}
		await tick();
		if (triggerEl?.isConnected && document.activeElement !== triggerEl) {
			triggerEl.focus({ preventScroll: true });
		}
	}

	/**
	 * @param {Record<string, any>} post
	 * @param {EventTarget | null} [trigger]
	 */
	async function togglePost(post, trigger = null) {
		if (!post?.slug || pendingSlug === post.slug) return;
		const triggerEl = trigger instanceof HTMLElement ? trigger : null;
		noteInPlaceToggle(post.slug, triggerEl);
		pendingSlug = post.slug;
		try {
			await goto(postToggleHref(post.slug), {
				replace: true,
				reset: false
			});
		} catch {
			inPlaceToggleSlug = null;
			inPlaceToggleTarget = null;
		} finally {
			if (pendingSlug === post.slug) {
				pendingSlug = '';
				await tick();
				if (triggerEl?.isConnected && document.activeElement !== triggerEl) {
					triggerEl.focus({ preventScroll: true });
				}
			}
		}
	}
</script>

{#if isMicrosite}
	<section class="mx-auto max-w-7xl px-4 pt-6 md:px-6 md:pt-8">
		{#if visiblePosts.length}
			<div class="space-y-4">
				{#each visiblePosts as post (post.id || post.slug)}
					{@const open = openSlug === post.slug}
					{@const detail = open && openPost?.slug === post.slug ? openPost : null}
					{@const readMinutes = resolveArchiveReadMinutes(detail, { preferServerReadMinutes })}
					{@const sourceHref = detail ? resolveSourceHref(detail.source_url) : ''}
					{@const detailCoverImage = detail ? resolveDetailCoverImage(detail.cover_image_url) : ''}
					<article
						id={`post-${post.id}`}
						class="glass-card card-interactive rounded-xl border p-5"
						data-scroll-reveal="stagger"
					>
						<button
							type="button"
							class="flex w-full flex-col gap-4 text-left aria-disabled:cursor-not-allowed aria-disabled:opacity-40 md:flex-row md:items-start md:justify-between"
							onclick={(event) => togglePost(post, event.currentTarget)}
							aria-disabled={pendingSlug === post.slug}
							aria-expanded={open}
							aria-controls={detail ? `microsite-post-body-${post.id}` : undefined}
						>
							<div class="min-w-0 flex-1">
								<div
									class="text-surface-600-400 flex flex-wrap items-center gap-3 text-[10px] font-semibold tracking-[0.15em] uppercase"
								>
									<span>{formatDate(post.published_at || post.created_at)}</span>
									{#if post.source_url}
										<span class="archive-source-badge">Imported archive</span>
									{/if}
									{#if readMinutes}
										<span
											class="bg-surface-500/10 inline-flex items-center gap-1 rounded-full px-2 py-0.5"
										>
											<IconClock3 class="h-3 w-3" />
											{readMinutes} min read
										</span>
									{/if}
								</div>
								<h2 class="text-surface-950-50 mt-2 text-lg font-bold tracking-tight">
									{post.title}
								</h2>
								<AutoLinkText
									text={post.preview_text}
									plainText
									className="block text-surface-700-300 mt-2 text-sm leading-relaxed"
								/>
							</div>
							<div class="btn btn-sm preset-tonal-primary pointer-events-none flex-shrink-0 gap-1">
								{#if pendingSlug === post.slug}
									Opening…
								{:else if open}
									Close
									<IconChevronUp class="h-4 w-4" />
								{:else}
									Read
									<IconArrowRight class="h-4 w-4" />
								{/if}
							</div>
						</button>
						{#if detail}
							<div
								id={`microsite-post-body-${post.id}`}
								class="border-surface-500/10 mt-5 border-t pt-5"
							>
								{#if detailCoverImage}
									<img
										src={detailCoverImage}
										alt={detail.title}
										loading="lazy"
										class="mb-5 max-h-80 w-full rounded-xl object-cover"
										use:watchImageError={() => markImageFailed(detailCoverImage)}
									/>
								{/if}
								<div
									class="archive-source-row mb-5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs"
								>
									<span>{detail.source_name || 'Published by ' + publisherName}</span>
									{#if detail.source_published_at}
										<span>Originally published {formatDate(detail.source_published_at)}</span>
									{/if}
									{#if sourceHref}
										<a
											href={sourceHref}
											target="_blank"
											rel="noopener noreferrer"
											class="font-semibold underline underline-offset-2">View original</a
										>
									{/if}
								</div>
								<div class="prose prose-surface max-w-none">
									{@html detail.bodyHtml}
								</div>
							</div>
						{/if}
					</article>
				{/each}
			</div>
			{#if totalPages > 1}
				<nav
					bind:this={archivePaginationNavEl}
					class="border-surface-500/15 mt-8 flex items-center justify-between gap-4 border-t pt-5"
					aria-label="Updates archive pages"
				>
					{#if currentPage > 1}
						<a
							href={archiveHref(currentPage - 1)}
							data-sveltekit-reset="false"
							onclick={(event) => handleArchivePageClick(event, currentPage - 1)}
							class="btn preset-tonal-surface min-h-11">Previous</a
						>
					{:else}
						<span></span>
					{/if}
					<p class="text-surface-600-400 text-center text-xs font-semibold">
						Page {currentPage} of {totalPages}
					</p>
					{#if currentPage < totalPages}
						<a
							href={archiveHref(currentPage + 1)}
							data-sveltekit-reset="false"
							onclick={(event) => handleArchivePageClick(event, currentPage + 1)}
							class="btn preset-tonal-surface min-h-11">Older updates</a
						>
					{:else}
						<span></span>
					{/if}
				</nav>
			{/if}
		{:else}
			<div class="glass-card border-surface-500/15 rounded-xl border p-8 text-center">
				<div
					class="bg-surface-500/10 mx-auto flex h-14 w-14 items-center justify-center rounded-full"
				>
					<IconNewspaper class="text-surface-600-400 h-6 w-6" />
				</div>
				{#if search && showEmptySearchReset}
					<h2 class="text-surface-950-50 mt-4 text-lg font-bold tracking-tight">
						No matching updates
					</h2>
					<p class="text-surface-600-400 mt-2 text-sm">
						No published updates matched “{search}”.
					</p>
					<div class="mt-5">
						<a href={resetHref} class="btn preset-filled-primary-500 min-h-11">Clear search</a>
					</div>
				{:else}
					<h2 class="text-surface-950-50 mt-4 text-lg font-bold tracking-tight">No updates yet</h2>
					<p class="text-surface-600-400 mt-2 text-sm">
						This archive fills in automatically when we publish updates.
					</p>
				{/if}
			</div>
		{/if}
	</section>
{:else if visiblePosts.length}
	<div class="mt-6 flex flex-col gap-4">
		{#each visiblePosts as post, i (post.id || post.slug)}
			{@const open = openSlug === post.slug}
			{@const detail = open && openPost?.slug === post.slug ? openPost : null}
			{@const toggleHref = postToggleHref(post.slug)}
			{@const readMinutes = resolveArchiveReadMinutes(detail, { preferServerReadMinutes })}
			{@const sourceHref = detail ? resolveSourceHref(detail.source_url) : ''}
			{@const detailCoverImage = detail ? resolveDetailCoverImage(detail.cover_image_url) : ''}

			<article id={`post-${post.id}`} class="news-card min-w-0 {open ? 'expanded' : ''}">
				<div
					class="flex min-w-0 flex-col gap-4 @[36rem]:flex-row @[36rem]:items-start @[36rem]:justify-between"
				>
					<div class="min-w-0 flex-1">
						<div
							class="text-surface-300 flex flex-wrap items-center gap-3 text-xs font-bold tracking-[0.14em] uppercase"
						>
							<span class="text-tertiary-500 font-black italic tabular-nums">
								{String((currentPage - 1) * normalizedPageSize + i + 1).padStart(2, '0')}
							</span>
							<span>{formatDate(post.published_at || post.created_at)}</span>
							{#if post.is_private}
								<span
									class="bg-primary-500 text-surface-950 px-2 py-0.5 text-[0.65rem] font-black tracking-[0.12em] uppercase"
								>
									Members only
								</span>
							{/if}
							{#if post.source_url}
								<span
									class="bg-secondary-500 text-surface-50 px-2 py-0.5 text-[0.65rem] font-black tracking-[0.12em] uppercase"
								>
									Imported archive
								</span>
							{/if}
							{#if readMinutes}
								<span class="inline-flex items-center gap-1">
									<IconClock3 class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
									{readMinutes} min read
								</span>
							{/if}
						</div>

						<h2
							class="text-surface-50! m-0 mt-2 min-w-0 text-xl leading-snug font-black wrap-anywhere uppercase @[36rem]:text-2xl"
						>
							<a
								class="hover:text-primary-500 inline-flex min-h-11 max-w-full min-w-0 items-center gap-2 wrap-anywhere text-inherit! no-underline"
								href={toggleHref}
								data-sveltekit-reset="false"
								data-sveltekit-replacestate
								onclick={(event) => handleGroupToggleClick(event, post)}
								aria-expanded={open}
								aria-controls={detail ? `news-post-body-${post.id}` : undefined}
							>
								<span class="min-w-0 wrap-anywhere">{post.title}</span>
							</a>
						</h2>

						{#if post.preview_text}
							<AutoLinkText
								text={post.preview_text}
								plainText
								className="text-surface-300 mt-2 block line-clamp-2 text-sm leading-relaxed wrap-anywhere"
							/>
						{/if}
					</div>

					<div class="shrink-0 @[36rem]:pt-1">
						<a
							href={toggleHref}
							data-sveltekit-reset="false"
							data-sveltekit-replacestate
							onclick={(event) => handleGroupToggleClick(event, post)}
							aria-expanded={open}
							aria-controls={detail ? `news-post-body-${post.id}` : undefined}
							class="btn {open
								? 'border-surface-500 bg-surface-950 text-surface-50 border-2'
								: 'preset-filled-primary-500'} inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 px-4 py-2 text-xs font-black uppercase"
						>
							{#if open}
								<span>Close</span>
								<span class="sr-only">, {post.title}</span>
								<IconChevronUp class="h-4 w-4 shrink-0" aria-hidden="true" />
							{:else}
								<span>Read</span>
								<span class="sr-only">, {post.title}</span>
								<IconArrowRight class="h-4 w-4 shrink-0" aria-hidden="true" />
							{/if}
						</a>
					</div>
				</div>

				{#if detail}
					<div id={`news-post-body-${post.id}`} class="border-surface-800 mt-5 border-t-2 pt-5">
						{#if detailCoverImage}
							<img
								src={detailCoverImage}
								alt={detail.title}
								loading="lazy"
								class="border-surface-800 mb-5 max-h-96 w-full border-2 object-cover"
								use:watchImageError={() => markImageFailed(detailCoverImage)}
							/>
						{/if}

						{#if detail.source_name || detail.source_published_at || sourceHref}
							<div
								class="text-surface-300 mb-4 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs"
							>
								{#if detail.source_name}
									<span>{detail.source_name}</span>
								{/if}
								{#if detail.source_published_at}
									<span>Originally published {formatDate(detail.source_published_at)}</span>
								{/if}
								{#if sourceHref}
									<a
										href={sourceHref}
										target="_blank"
										rel="noopener noreferrer"
										class="text-primary-500 inline-flex min-h-11 items-center px-1 font-bold underline underline-offset-2"
									>
										View source
									</a>
								{/if}
							</div>
						{/if}

						<div
							class="prose prose-invert news-prose max-w-none"
							use:scrollableProseRegions={{
								selector: 'pre, table',
								contentKey: detail.bodyHtml,
								getLabel: (el, index, total) => {
									const kind = el.tagName === 'TABLE' ? 'table' : 'code block';
									const titleText = String(detail.title || '').trim();
									if (titleText) {
										return total > 1
											? `Scrollable ${kind} ${index + 1}: ${titleText}`
											: `Scrollable ${kind}: ${titleText}`;
									}
									return total > 1 ? `Scrollable ${kind} ${index + 1}` : `Scrollable ${kind}`;
								}
							}}
						>
							{@html detail.bodyHtml}
						</div>
					</div>
				{/if}
			</article>
		{/each}
	</div>

	{#if totalPages > 1}
		<nav
			bind:this={archivePaginationNavEl}
			class="border-surface-800 bg-surface-900 mt-8 flex flex-wrap items-center justify-between gap-3 border-2 p-4"
			aria-label="Updates archive pages"
		>
			<div>
				{#if currentPage > 1}
					<a
						href={archiveHref(currentPage - 1)}
						data-sveltekit-reset="false"
						onclick={(event) => handleArchivePageClick(event, currentPage - 1)}
						class="btn border-surface-500 bg-surface-950 text-surface-50 hover:border-primary-500 inline-flex min-h-11 items-center justify-center border-2 px-4 py-2 text-xs font-black uppercase"
					>
						Previous
					</a>
				{/if}
			</div>

			<div class="flex flex-wrap items-center justify-center gap-1.5">
				{#each paginationItems as item, idx (item === 'ellipsis' ? `ellipsis-${idx}` : item)}
					{#if item === 'ellipsis'}
						<span class="text-surface-400 px-2 text-xs font-black" aria-hidden="true">…</span>
					{:else}
						<a
							href={archiveHref(item)}
							data-sveltekit-reset="false"
							onclick={(event) => handleArchivePageClick(event, item)}
							aria-current={item === currentPage ? 'page' : undefined}
							class="inline-flex min-h-11 min-w-11 items-center justify-center border-2 px-3 py-1.5 text-xs font-black tabular-nums no-underline {item ===
							currentPage
								? 'border-primary-500 bg-primary-500 text-surface-950'
								: 'border-surface-600 bg-surface-950 text-surface-50 hover:border-primary-500'}"
						>
							<span class="sr-only">Page </span>{item}
						</a>
					{/if}
				{/each}
			</div>

			<div>
				{#if currentPage < totalPages}
					<a
						href={archiveHref(currentPage + 1)}
						data-sveltekit-reset="false"
						onclick={(event) => handleArchivePageClick(event, currentPage + 1)}
						class="btn border-surface-500 bg-surface-950 text-surface-50 hover:border-primary-500 inline-flex min-h-11 items-center justify-center border-2 px-4 py-2 text-xs font-black uppercase"
					>
						Older updates
					</a>
				{/if}
			</div>
		</nav>
	{/if}
{:else}
	<section
		class="border-surface-800 bg-surface-900 border-t-secondary-500 mt-6 border-2 border-t-4 p-10 text-center"
	>
		<div
			class="bg-surface-950 border-surface-700 text-primary-500 mx-auto flex h-14 w-14 items-center justify-center border-2"
			aria-hidden="true"
		>
			<IconNewspaper class="h-7 w-7" />
		</div>
		{#if search}
			<h2 class="text-surface-50! m-0 mt-4 text-xl font-black uppercase">No matching updates</h2>
			<p class="text-surface-300 m-0 mt-2 text-sm">
				No published updates matched “{search}”.
			</p>
			{#if showEmptySearchReset}
				<div class="mt-5">
					<a
						href={resetHref}
						class="btn preset-filled-primary-500 inline-flex min-h-11 items-center px-5 py-2.5 text-xs font-black uppercase"
					>
						Clear search
					</a>
				</div>
			{/if}
		{:else}
			<h2 class="text-surface-50! m-0 mt-4 text-xl font-black uppercase">No updates yet</h2>
			<p class="text-surface-300 m-0 mt-2 text-sm">
				Check back soon for updates from {publisherName}.
			</p>
		{/if}
	</section>
{/if}

<style>
	.news-card {
		background: var(--color-surface-900);
		border: 2px solid var(--color-surface-800);
		padding: 1.25rem;
		transition: border-color 150ms ease;
	}

	.news-card:hover {
		border-color: var(--color-surface-600);
	}

	.news-card.expanded {
		background: var(--color-surface-950);
		border-color: var(--color-surface-700);
		border-top: 4px solid var(--color-primary-500);
	}

	@media (prefers-reduced-motion: reduce) {
		.news-card {
			transition: none;
		}
	}

	.news-prose {
		overflow-wrap: anywhere;
		word-break: break-word;
	}

	.news-prose :global(img),
	.news-prose :global(video),
	.news-prose :global(iframe) {
		max-width: 100%;
		height: auto;
	}

	.news-prose :global(pre),
	.news-prose :global(table) {
		max-width: 100%;
		overflow-x: auto;
	}

	.news-prose :global(pre:focus-visible),
	.news-prose :global(table:focus-visible) {
		outline: 2px solid var(--color-primary-500);
		outline-offset: 2px;
	}

	.news-prose :global(a),
	.news-prose :global(p),
	.news-prose :global(li) {
		overflow-wrap: anywhere;
	}

	/* Microsite interactive card effect */
	.card-interactive {
		background: color-mix(in oklab, var(--color-surface-50) 86%, transparent);
		border-color: var(
			--control-border-adaptive,
			light-dark(var(--color-surface-600), var(--color-surface-400))
		);
		backdrop-filter: blur(10px);
	}

	:global([data-color-mode='dark']) .card-interactive {
		background: color-mix(in oklab, var(--color-surface-950) 80%, transparent);
		border-color: var(--color-surface-400);
	}

	:global(.microsite-shell.site-tbag[data-color-mode='light']) .card-interactive {
		background: rgb(247 250 248 / 0.94);
		border-color: rgb(21 94 117 / 0.72);
	}

	:global(.microsite-shell.site-tbag[data-color-mode='dark']) .card-interactive {
		background: rgb(16 46 58 / 0.94);
		border-color: #6aaab2;
	}

	:global(.microsite-shell[data-color-mode='dark'] .microsite-updates-page) .prose-surface {
		color: rgb(226 232 240 / 0.94) !important;
	}

	:global(.microsite-shell[data-color-mode='dark'] .microsite-updates-page)
		.prose-surface
		:global(p),
	:global(.microsite-shell[data-color-mode='dark'] .microsite-updates-page)
		.prose-surface
		:global(li) {
		color: rgb(226 232 240 / 0.94);
	}

	:global(.microsite-shell[data-color-mode='dark'] .microsite-updates-page)
		.prose-surface
		:global(h1),
	:global(.microsite-shell[data-color-mode='dark'] .microsite-updates-page)
		.prose-surface
		:global(h2),
	:global(.microsite-shell[data-color-mode='dark'] .microsite-updates-page)
		.prose-surface
		:global(h3),
	:global(.microsite-shell[data-color-mode='dark'] .microsite-updates-page)
		.prose-surface
		:global(h4),
	:global(.microsite-shell[data-color-mode='dark'] .microsite-updates-page)
		.prose-surface
		:global(h5),
	:global(.microsite-shell[data-color-mode='dark'] .microsite-updates-page)
		.prose-surface
		:global(h6) {
		color: rgb(248 250 252 / 0.99);
	}

	:global(.microsite-shell[data-color-mode='dark'] .microsite-updates-page)
		.prose-surface
		:global(strong),
	:global(.microsite-shell[data-color-mode='dark'] .microsite-updates-page)
		.prose-surface
		:global(b),
	:global(.microsite-shell[data-color-mode='dark'] .microsite-updates-page)
		.prose-surface
		:global(.font-semibold) {
		color: rgb(248 250 252 / 0.98);
	}

	:global(.microsite-shell[data-color-mode='dark'] .microsite-updates-page)
		.prose-surface
		:global(a) {
		color: color-mix(in oklab, var(--color-primary-300) 72%, white 28%);
	}

	.prose-surface {
		color: var(--color-surface-950-50);
	}

	.prose-surface :global(p) {
		color: var(--color-surface-950-50);
		line-height: 1.75;
		margin-bottom: 1rem;
	}

	.prose-surface :global(p:last-child) {
		margin-bottom: 0;
	}

	.prose-surface :global(a) {
		color: var(--color-primary-700-300);
		text-decoration: underline;
		text-underline-offset: 2px;
	}

	.prose-surface :global(ul) {
		list-style-type: disc;
		padding-left: 1.25rem;
		margin-bottom: 1rem;
	}

	.prose-surface :global(li) {
		color: var(--color-surface-950-50);
		margin-bottom: 0.5rem;
	}

	.prose-surface :global(h2),
	.prose-surface :global(h3),
	.prose-surface :global(h4),
	.prose-surface :global(h5),
	.prose-surface :global(h6) {
		color: var(--color-surface-950-50);
		font-weight: 700;
		margin-bottom: 0.75rem;
	}

	.prose-surface :global(h2) {
		font-size: 1.25rem;
	}

	.prose-surface :global(h3) {
		font-size: 1.125rem;
	}

	.archive-source-badge {
		display: inline-flex;
		align-items: center;
		border-radius: 999px;
		padding: 0.125rem 0.5rem;
		background: color-mix(in oklab, var(--color-secondary-500) 12%, transparent);
		color: var(--color-secondary-700-300);
	}

	.archive-source-row {
		color: var(--color-surface-600-400);
	}

	.archive-source-row a {
		color: var(--color-primary-700-300);
	}
</style>
