<script>
	import IconArrowRight from '@lucide/svelte/icons/arrow-right';
	import IconChevronLeft from '@lucide/svelte/icons/chevron-left';
	import IconChevronUp from '@lucide/svelte/icons/chevron-up';
	import IconClock3 from '@lucide/svelte/icons/clock-3';
	import IconNewspaper from '@lucide/svelte/icons/newspaper';
	import IconSearch from '@lucide/svelte/icons/search';
	import IconX from '@lucide/svelte/icons/x';
	import { page } from '$app/state';
	import SeoHead from '#lib/components/seo/SeoHead.svelte';
	import AutoLinkText from '#lib/components/ui/AutoLinkText.svelte';
	import BreadcrumbNav from '#lib/components/ui/BreadcrumbNav.svelte';
	import { isTbagLegacyUrl } from '#lib/microsites/tempeBicycleActionGroup';
	import { safeNavigationUrl } from '#lib/security/urls.js';
	import {
		buildAbsoluteUrl,
		buildCanonicalUrl,
		cleanSeoText,
		limitSeoText,
		resolveSeoImageUrl
	} from '#lib/seo';

	const { data } = $props();

	const openSlug = $derived(data.initialOpenSlug || '');
	const posts = $derived(data.posts || []);
	const openPost = $derived(data.openPost || null);
	const currentPage = $derived(Math.max(1, Number(data.page) || 1));
	const pageSize = $derived(Math.max(1, Number(data.pageSize) || 24));
	const totalCount = $derived(Number(data.totalCount ?? posts.length) || 0);
	const totalPages = $derived(Math.max(1, Math.ceil(totalCount / pageSize)));
	const basePath = $derived(`/groups/${encodeURIComponent(data.group.slug)}/news`);

	const visiblePosts = $derived.by(() => {
		const items = [...posts];
		if (openPost && !items.some((post) => post.slug === openPost.slug)) {
			items.unshift(openPost);
		}
		return items;
	});

	const rangeStart = $derived(totalCount > 0 ? (currentPage - 1) * pageSize + 1 : 0);
	const rangeEnd = $derived(
		totalCount > 0 ? Math.min(totalCount, (currentPage - 1) * pageSize + posts.length) : 0
	);

	/**
	 * @param {number} pageNum
	 * @param {number} maxPages
	 * @returns {Array<number | 'ellipsis'>}
	 */
	function buildPageItems(pageNum, maxPages) {
		if (maxPages <= 7) {
			return Array.from({ length: maxPages }, (_, idx) => idx + 1);
		}
		/** @type {Array<number | 'ellipsis'>} */
		const items = [1];
		const windowStart = Math.max(2, pageNum - 1);
		const windowEnd = Math.min(maxPages - 1, pageNum + 1);

		if (windowStart > 2) {
			items.push('ellipsis');
		}
		for (let p = windowStart; p <= windowEnd; p += 1) {
			items.push(p);
		}
		if (windowEnd < maxPages - 1) {
			items.push('ellipsis');
		}
		items.push(maxPages);
		return items;
	}

	const paginationItems = $derived(buildPageItems(currentPage, totalPages));

	function formatDate(value) {
		if (!value) return 'Recently';
		const date = new Date(value);
		if (Number.isNaN(date.getTime())) return 'Recently';
		return new Intl.DateTimeFormat(undefined, {
			month: 'short',
			day: 'numeric',
			year: 'numeric'
		}).format(date);
	}

	function archiveHref(pageNumber) {
		const params = new URLSearchParams();
		if (data.search) params.set('q', data.search);
		if (pageNumber > 1) params.set('page', String(pageNumber));
		const query = params.toString();
		return query ? `${basePath}?${query}` : basePath;
	}

	function postToggleHref(slug) {
		const nextOpen = openSlug === slug ? '' : slug;
		const params = new URLSearchParams();
		if (data.search) params.set('q', data.search);
		if (currentPage > 1) params.set('page', String(currentPage));
		if (nextOpen) params.set('open', nextOpen);
		const query = params.toString();
		return query ? `${basePath}?${query}` : basePath;
	}

	const seoTitle = $derived(cleanSeoText(`${data.group.name} Updates`));
	const seoDescription = $derived(
		limitSeoText(
			openPost?.preview_text ||
				`${data.group.name} updates, route changes, event recaps, volunteer asks, and announcements.`,
			165
		)
	);
	const seoCanonical = $derived.by(() => {
		const raw = buildCanonicalUrl(page.url, ['open', 'q']);
		try {
			const canonical = new URL(raw);
			if (data.search || page.url.searchParams.get('q') || currentPage <= 1) {
				canonical.searchParams.delete('page');
			} else {
				canonical.searchParams.set('page', String(currentPage));
			}
			return canonical.toString();
		} catch {
			return raw;
		}
	});
	const seoImage = $derived(
		resolveSeoImageUrl(
			openPost?.cover_image_url || data.group.cover_photo_url || data.group.logo_url,
			page.url.origin
		)
	);
	const hasOpenOrSearchQuery = $derived(
		Boolean(
			openSlug ||
			data.initialOpenSlug ||
			page.url.searchParams.get('open') ||
			data.search ||
			page.url.searchParams.get('q')
		)
	);
	const seoStructuredData = $derived.by(() => {
		const breadcrumbs = {
			'@context': 'https://schema.org',
			'@type': 'BreadcrumbList',
			itemListElement: [
				{
					'@type': 'ListItem',
					position: 1,
					name: 'Groups',
					item: buildAbsoluteUrl(page.url.origin, '/groups')
				},
				{
					'@type': 'ListItem',
					position: 2,
					name: data.group.name,
					item: buildAbsoluteUrl(page.url.origin, `/groups/${data.group.slug}`)
				},
				{
					'@type': 'ListItem',
					position: 3,
					name: 'Updates',
					item: seoCanonical
				}
			]
		};
		const archive = {
			'@context': 'https://schema.org',
			'@type': 'CollectionPage',
			name: seoTitle,
			description: seoDescription,
			url: seoCanonical,
			mainEntity: {
				'@type': 'ItemList',
				numberOfItems: totalCount || posts.length,
				itemListElement: posts.map((post, index) => ({
					'@type': 'ListItem',
					position: (currentPage - 1) * pageSize + index + 1,
					name: post.title,
					url: buildAbsoluteUrl(
						page.url.origin,
						`/groups/${data.group.slug}/news?open=${encodeURIComponent(post.slug)}`
					)
				}))
			}
		};
		return [breadcrumbs, archive];
	});
</script>

<SeoHead
	title={`${seoTitle} | 3 Feet Please`}
	description={seoDescription}
	canonicalUrl={seoCanonical}
	image={seoImage}
	noindex={hasOpenOrSearchQuery}
	structuredData={seoStructuredData}
/>

<div class="@container mx-auto w-full max-w-5xl min-w-0 pb-12">
	<BreadcrumbNav
		class="mb-4 flex min-w-0 flex-wrap items-center gap-x-1 gap-y-0 text-xs font-bold tracking-[0.14em] uppercase"
	>
		<a
			class="text-surface-300 hover:text-primary-500 inline-flex min-h-11 min-w-11 items-center justify-center px-2"
			href="/groups"
		>
			Groups
		</a>
		<span class="text-surface-500" aria-hidden="true">/</span>
		<a
			class="text-surface-300 hover:text-primary-500 inline-flex min-h-11 max-w-full min-w-11 items-center px-2"
			href={`/groups/${data.group.slug}`}
		>
			<span class="truncate">{data.group.name}</span>
		</a>
		<span class="text-surface-500" aria-hidden="true">/</span>
		<span aria-current="page" class="text-primary-500 inline-flex items-center px-2 py-1">
			Updates
		</span>
	</BreadcrumbNav>

	<!-- Hero Section -->
	<section class="news-hero min-w-0" aria-labelledby="group-news-heading">
		<div class="news-hero-main min-w-0">
			<div class="flex flex-wrap items-center justify-between gap-3">
				<p
					class="text-primary-500 m-0 inline-flex items-center gap-2 text-xs font-bold tracking-[0.22em] wrap-anywhere uppercase"
				>
					<IconNewspaper class="h-4 w-4 shrink-0" aria-hidden="true" />
					<span>Updates Archive</span>
				</p>
				<a
					class="btn border-surface-500 bg-surface-900 text-surface-50 hover:border-primary-500 inline-flex min-h-11 max-w-full items-center gap-2 border-2 px-4 py-2 text-xs font-black uppercase"
					href={`/groups/${data.group.slug}`}
				>
					<IconChevronLeft class="h-4 w-4 shrink-0" />
					<span>Back to group</span>
				</a>
			</div>

			<h1
				id="group-news-heading"
				class="text-surface-50! m-0 mt-3 min-w-0 text-2xl leading-[0.98] font-black tracking-[-0.03em] wrap-anywhere uppercase italic @[36rem]:text-4xl @[48rem]:text-5xl"
			>
				{data.group.name}
			</h1>
			<p
				class="text-surface-300 m-0 mt-3 max-w-2xl text-sm leading-relaxed wrap-anywhere @[36rem]:text-base"
			>
				Announcements, route changes, event recaps, volunteer asks, and public updates, newest
				first.
			</p>
		</div>

		{#if data.group.cover_photo_url}
			<div class="news-hero-cover overflow-hidden">
				<div class="bg-tertiary-500 w-2 shrink-0" aria-hidden="true"></div>
				<img
					src={data.group.cover_photo_url}
					alt={`${data.group.name} cover`}
					class="h-48 w-full object-cover @[48rem]:h-full"
					loading="lazy"
				/>
			</div>
		{/if}
	</section>

	<!-- Search & Count Toolbar -->
	<section
		aria-label="Search updates archive"
		class="border-surface-800 bg-surface-900 flex min-w-0 flex-col gap-4 border-2 border-t-0 p-4 @[36rem]:px-6"
	>
		<form class="flex min-w-0 flex-col gap-2 @[36rem]:flex-row" method="GET" action={basePath}>
			<label class="min-w-0 flex-1" for="group-news-search-input">
				<span class="sr-only">Search {data.group.name} updates</span>
				<input
					id="group-news-search-input"
					type="search"
					name="q"
					value={data.search || ''}
					placeholder="Search updates by keyword…"
					autocomplete="off"
					class="input border-surface-500 bg-surface-950 text-surface-50 placeholder:text-surface-400 focus:border-primary-500 min-h-11 w-full border-2"
				/>
			</label>
			<div class="flex flex-wrap items-center gap-2">
				<button
					type="submit"
					class="btn preset-filled-primary-500 inline-flex min-h-11 items-center gap-2 px-5 py-2.5 text-xs font-black uppercase"
				>
					<IconSearch class="h-4 w-4 shrink-0" aria-hidden="true" />
					<span>Search</span>
				</button>
				{#if data.search}
					<a
						href={basePath}
						class="btn border-surface-500 bg-surface-950 text-surface-50 hover:border-primary-500 inline-flex min-h-11 items-center gap-1.5 border-2 px-4 py-2.5 text-xs font-black uppercase"
					>
						<IconX class="h-4 w-4 shrink-0" aria-hidden="true" />
						<span>Clear</span>
					</a>
				{/if}
			</div>
		</form>

		<div
			class="flex min-w-0 flex-wrap items-center justify-between gap-2 text-xs"
			aria-live="polite"
		>
			<p class="text-surface-200 m-0 font-bold tracking-[0.12em] wrap-anywhere uppercase">
				{#if data.search}
					{totalCount} {totalCount === 1 ? 'update' : 'updates'} matching “{data.search}”
				{:else}
					{totalCount} archived {totalCount === 1 ? 'update' : 'updates'}
				{/if}
			</p>
			{#if totalCount > 0}
				<p class="text-surface-300 m-0 wrap-anywhere tabular-nums">
					Showing {rangeStart}–{rangeEnd} of {totalCount}
					{#if totalPages > 1}
						· Page {currentPage} of {totalPages}
					{/if}
				</p>
			{/if}
		</div>
	</section>

	<!-- Posts List -->
	{#if visiblePosts.length}
		<div class="mt-6 flex flex-col gap-4">
			{#each visiblePosts as post, i (post.id || post.slug)}
				{@const open = openSlug === post.slug}
				{@const detail = open && openPost?.slug === post.slug ? openPost : null}
				{@const toggleHref = postToggleHref(post.slug)}

				<article class="news-card min-w-0 {open ? 'expanded' : ''}">
					<div
						class="flex min-w-0 flex-col gap-4 @[36rem]:flex-row @[36rem]:items-start @[36rem]:justify-between"
					>
						<div class="min-w-0 flex-1">
							<div
								class="text-surface-300 flex flex-wrap items-center gap-3 text-xs font-bold tracking-[0.14em] uppercase"
							>
								<span class="text-tertiary-500 font-black italic tabular-nums">
									{String((currentPage - 1) * pageSize + i + 1).padStart(2, '0')}
								</span>
								<span>{formatDate(post.published_at || post.created_at)}</span>
								{#if post.source_url}
									<span
										class="bg-secondary-500 text-surface-50 px-2 py-0.5 text-[0.65rem] font-black tracking-[0.12em] uppercase"
									>
										Imported archive
									</span>
								{/if}
								{#if detail?.estimatedReadMinutes}
									<span class="inline-flex items-center gap-1">
										<IconClock3 class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
										{detail.estimatedReadMinutes} min read
									</span>
								{/if}
							</div>

							<h2
								class="text-surface-50! m-0 mt-2 min-w-0 text-xl leading-snug font-black wrap-anywhere uppercase @[36rem]:text-2xl"
							>
								<a
									class="hover:text-primary-500 inline-flex min-h-11 max-w-full min-w-0 items-center gap-2 wrap-anywhere text-inherit! no-underline"
									href={toggleHref}
									data-sveltekit-noscroll
									data-sveltekit-replacestate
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
								data-sveltekit-noscroll
								data-sveltekit-replacestate
								aria-expanded={open}
								aria-label={open ? `Close ${post.title}` : `Read ${post.title}`}
								class="btn {open
									? 'border-surface-500 bg-surface-950 text-surface-50 border-2'
									: 'preset-filled-primary-500'} inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 px-4 py-2 text-xs font-black uppercase"
							>
								{#if open}
									<span>Close</span>
									<IconChevronUp class="h-4 w-4 shrink-0" aria-hidden="true" />
								{:else}
									<span>Read</span>
									<IconArrowRight class="h-4 w-4 shrink-0" aria-hidden="true" />
								{/if}
							</a>
						</div>
					</div>

					{#if detail}
						<div id={`news-post-body-${post.id}`} class="border-surface-800 mt-5 border-t-2 pt-5">
							{#if detail.cover_image_url}
								<img
									src={detail.cover_image_url}
									alt={detail.title}
									loading="lazy"
									class="border-surface-800 mb-5 max-h-96 w-full border-2 object-cover"
								/>
							{/if}

							{#if detail.source_name || detail.source_published_at || (safeNavigationUrl(detail.source_url) && !isTbagLegacyUrl(detail.source_url))}
								<div
									class="text-surface-300 mb-4 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs"
								>
									{#if detail.source_name}
										<span>{detail.source_name}</span>
									{/if}
									{#if detail.source_published_at}
										<span>Originally published {formatDate(detail.source_published_at)}</span>
									{/if}
									{#if safeNavigationUrl(detail.source_url) && !isTbagLegacyUrl(detail.source_url)}
										<a
											href={safeNavigationUrl(detail.source_url)}
											target="_blank"
											rel="noopener noreferrer"
											class="text-primary-500 inline-flex min-h-11 items-center px-1 font-bold underline underline-offset-2"
										>
											View source
										</a>
									{/if}
								</div>
							{/if}

							<div class="prose prose-invert news-prose max-w-none">
								{@html detail.bodyHtml}
							</div>
						</div>
					{/if}
				</article>
			{/each}
		</div>

		{#if totalPages > 1}
			<nav
				class="border-surface-800 bg-surface-900 mt-8 flex flex-wrap items-center justify-between gap-3 border-2 p-4"
				aria-label="Updates archive pages"
			>
				<div>
					{#if currentPage > 1}
						<a
							href={archiveHref(currentPage - 1)}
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
								aria-current={item === currentPage ? 'page' : undefined}
								aria-label={`Page ${item}`}
								class="inline-flex min-h-11 min-w-11 items-center justify-center border-2 px-3 py-1.5 text-xs font-black tabular-nums no-underline {item ===
								currentPage
									? 'border-primary-500 bg-primary-500 text-surface-950'
									: 'border-surface-600 bg-surface-950 text-surface-50 hover:border-primary-500'}"
							>
								{item}
							</a>
						{/if}
					{/each}
				</div>

				<div>
					{#if currentPage < totalPages}
						<a
							href={archiveHref(currentPage + 1)}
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
			{#if data.search}
				<h2 class="text-surface-50! m-0 mt-4 text-xl font-black uppercase">No matching updates</h2>
				<p class="text-surface-300 m-0 mt-2 text-sm">
					No published updates matched “{data.search}”.
				</p>
				<div class="mt-5">
					<a
						href={basePath}
						class="btn preset-filled-primary-500 inline-flex min-h-11 items-center px-5 py-2.5 text-xs font-black uppercase"
					>
						Clear search
					</a>
				</div>
			{:else}
				<h2 class="text-surface-50! m-0 mt-4 text-xl font-black uppercase">No updates yet</h2>
				<p class="text-surface-300 m-0 mt-2 text-sm">
					Check back soon for updates from {data.group.name}.
				</p>
			{/if}
		</section>
	{/if}
</div>

<style>
	.news-hero {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		background: var(--color-surface-950);
		border: 2px solid var(--color-surface-800);
		border-left: 4px solid var(--color-primary-500);
	}

	@container (min-width: 48rem) {
		.news-hero:has(.news-hero-cover) {
			grid-template-columns: minmax(0, 1.35fr) minmax(0, 0.85fr);
		}
	}

	.news-hero-main {
		padding: 1.25rem;
		display: flex;
		flex-direction: column;
		justify-content: space-between;
	}

	@container (min-width: 36rem) {
		.news-hero-main {
			padding: 2rem;
		}
	}

	.news-hero-cover {
		display: flex;
		min-height: 12rem;
		border-top: 2px solid var(--color-surface-800);
	}

	@container (min-width: 48rem) {
		.news-hero-cover {
			border-top: 0;
			border-left: 2px solid var(--color-surface-800);
		}
	}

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

	.news-prose :global(a),
	.news-prose :global(p),
	.news-prose :global(li) {
		overflow-wrap: anywhere;
	}
</style>
