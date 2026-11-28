<script>
	import IconChevronDown from '@lucide/svelte/icons/chevron-down';
	import IconChevronUp from '@lucide/svelte/icons/chevron-up';
	import IconChevronLeft from '@lucide/svelte/icons/chevron-left';
	import IconNewspaper from '@lucide/svelte/icons/newspaper';
	import IconClock3 from '@lucide/svelte/icons/clock-3';
	import IconSearch from '@lucide/svelte/icons/search';
	import IconX from '@lucide/svelte/icons/x';
	import AutoLinkText from '#lib/components/ui/AutoLinkText.svelte';
	import { isTbagLegacyUrl } from '#lib/microsites/tempeBicycleActionGroup';
	import { safeNavigationUrl } from '#lib/security/urls.js';
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import {
		buildAbsoluteUrl,
		buildCanonicalUrl,
		cleanSeoText,
		limitSeoText,
		toJsonLd
	} from '#lib/seo';

	const { data } = $props();
	const openSlug = $derived(data.initialOpenSlug || '');
	let pendingSlug = $state('');

	const posts = $derived(data.posts || []);
	const openPost = $derived(data.openPost || null);
	const currentPage = $derived(Math.max(1, Number(data.page) || 1));
	const pageSize = $derived(Math.max(1, Number(data.pageSize) || 24));
	const totalCount = $derived(Number(data.totalCount ?? posts.length) || 0);
	const totalPages = $derived(Math.max(1, Math.ceil(totalCount / pageSize)));
	const visiblePosts = $derived.by(() => {
		const items = [...posts];
		if (openPost && !items.some((post) => post.slug === openPost.slug)) {
			items.unshift(openPost);
		}
		return items;
	});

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

	function estimateReadTime(body) {
		if (!body) return 1;
		const words = body.split(/\s+/).length;
		return Math.max(1, Math.ceil(words / 200));
	}

	function archiveHref(pageNumber) {
		const params = new URLSearchParams();
		if (data.search) params.set('q', data.search);
		if (pageNumber > 1) params.set('page', String(pageNumber));
		const query = params.toString();
		return query ? `${page.url.pathname}?${query}` : page.url.pathname;
	}

	async function togglePost(post) {
		const nextSlug = openSlug === post.slug ? '' : post.slug;
		pendingSlug = post.slug;
		const params = new URLSearchParams();
		if (data.search) params.set('q', data.search);
		if (currentPage > 1) params.set('page', String(currentPage));
		if (nextSlug) params.set('open', nextSlug);
		const query = params.toString();
		const target = query ? `${page.url.pathname}?${query}` : page.url.pathname;
		try {
			await goto(target, {
				replaceState: true,
				reset: false
			});
		} finally {
			pendingSlug = '';
		}
	}

	const seoTitle = $derived.by(() => cleanSeoText(`${data.group.name} Updates`));
	const seoDescription = $derived.by(() =>
		limitSeoText(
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
	const seoImage = $derived.by(() => {
		const image = data.group.cover_photo_url || data.group.logo_url || '';
		if (!image) return '';
		try {
			return new URL(image, page.url.origin).toString();
		} catch {
			return image;
		}
	});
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
		return toJsonLd([breadcrumbs, archive]);
	});
</script>

<svelte:head>
	<title>{seoTitle} | 3 Feet Please</title>
	<meta name="description" content={seoDescription} />
	<meta
		name="robots"
		content={hasOpenOrSearchQuery
			? 'noindex,follow,max-image-preview:large,max-snippet:-1,max-video-preview:-1'
			: 'index,follow,max-image-preview:large,max-snippet:-1,max-video-preview:-1'}
	/>
	<link rel="canonical" href={seoCanonical} />

	<meta property="og:type" content="website" />
	<meta property="og:site_name" content="3 Feet Please" />
	<meta property="og:title" content={`${seoTitle} | 3 Feet Please`} />
	<meta property="og:description" content={seoDescription} />
	<meta property="og:url" content={seoCanonical} />
	{#if seoImage}
		<meta property="og:image" content={seoImage} />
	{/if}

	<meta name="twitter:card" content={seoImage ? 'summary_large_image' : 'summary'} />
	<meta name="twitter:title" content={`${seoTitle} | 3 Feet Please`} />
	<meta name="twitter:description" content={seoDescription} />
	{#if seoImage}
		<meta name="twitter:image" content={seoImage} />
	{/if}

	{@html '<script type="application/ld+json">' + seoStructuredData + '</script>'}
</svelte:head>

<div class="mx-auto w-full max-w-4xl min-w-0 pb-10">
	<nav
		aria-label="Breadcrumb"
		class="mb-3 flex min-w-0 flex-wrap items-center gap-x-1 gap-y-0 text-sm"
	>
		<a
			class="hover:text-primary-400 inline-flex min-h-11 min-w-11 items-center justify-center px-2 font-semibold opacity-85 transition hover:opacity-100"
			href="/groups"
		>
			Groups
		</a>
		<span aria-hidden="true" class="opacity-50">/</span>
		<a
			class="hover:text-primary-400 inline-flex min-h-11 max-w-full min-w-11 items-center px-2 font-semibold opacity-85 transition hover:opacity-100"
			href={`/groups/${data.group.slug}`}
		>
			<span class="truncate">{data.group.name}</span>
		</a>
		<span aria-hidden="true" class="opacity-50">/</span>
		<span class="inline-flex items-center px-1.5 py-1 font-medium opacity-75">Updates</span>
	</nav>

	<!-- Hero Section -->
	<section class="news-hero relative overflow-hidden">
		<div class="news-hero-cover">
			{#if data.group.cover_photo_url}
				<img
					src={data.group.cover_photo_url}
					alt={`${data.group.name} cover`}
					class="news-hero-image"
					loading="lazy"
				/>
			{:else}
				<div class="news-hero-fallback"></div>
			{/if}
			<div class="news-hero-scrim"></div>
		</div>

		<div
			class="relative z-10 flex min-h-[190px] flex-col justify-between gap-4 p-4 md:min-h-[220px] md:p-6"
		>
			<div class="flex flex-wrap items-center justify-between gap-3">
				<div class="news-hero-pill">
					<IconNewspaper class="h-4 w-4 text-white" />
					<span>Updates archive</span>
				</div>
				<a
					class="btn btn-sm preset-tonal-surface/70 inline-flex min-h-11 shrink-0 items-center gap-2 px-3.5"
					href={`/groups/${data.group.slug}`}
				>
					<IconChevronLeft class="h-4 w-4 shrink-0" />
					<span>Back to group</span>
				</a>
			</div>
			<div>
				<h1 class="text-2xl font-black wrap-anywhere text-white! md:text-3xl">
					{data.group.name}
				</h1>
				<p class="mt-2 max-w-2xl text-sm leading-6 text-white/85">
					Announcements, route changes, event recaps, volunteer asks, and other updates from the
					group, newest first.
				</p>
				<p class="text-primary-400 m-0 mt-2 text-xs font-bold tracking-[0.16em] uppercase">
					{totalCount} archived {totalCount === 1 ? 'update' : 'updates'}{data.search
						? ` matching “${data.search}”`
						: ''}
				</p>
			</div>
		</div>
	</section>

	<!-- Search Toolbar -->
	<section aria-label="Search updates" class="border-surface-800 bg-surface-900 mt-4 border-2 p-4">
		<form
			class="flex flex-col gap-2.5 sm:flex-row sm:items-center"
			method="GET"
			action={page.url.pathname}
		>
			<label class="min-w-0 flex-1">
				<span class="sr-only">Search {data.group.name} updates</span>
				<input
					class="input border-surface-500 bg-surface-950 text-surface-50 placeholder:text-surface-400 focus:border-primary-500 min-h-11 w-full px-3.5 text-sm"
					type="search"
					name="q"
					value={data.search || ''}
					placeholder="Search the archive"
					autocomplete="off"
				/>
			</label>
			<div class="flex flex-wrap items-center gap-2">
				<button
					type="submit"
					class="btn preset-filled-primary-500 inline-flex min-h-11 flex-1 items-center justify-center gap-2 px-5 sm:flex-initial"
				>
					<IconSearch class="h-4 w-4 shrink-0" />
					<span>Search</span>
				</button>
				{#if data.search}
					<a
						href={page.url.pathname}
						class="btn border-surface-500 text-surface-50 hover:border-primary-500 hover:text-primary-500 inline-flex min-h-11 items-center justify-center gap-1.5 border-2 px-4"
					>
						<IconX class="h-4 w-4 shrink-0" />
						<span>Clear</span>
					</a>
				{/if}
			</div>
		</form>
	</section>

	<!-- Posts List -->
	{#if visiblePosts.length}
		<div class="mt-5 space-y-4">
			{#each visiblePosts as post, i (post.id ?? post.slug)}
				{@const open = openSlug === post.slug}
				{@const detail = open && openPost?.slug === post.slug ? openPost : null}
				<article
					class="news-card group relative overflow-hidden border p-5 {i < 4
						? 'news-card-enter'
						: ''}"
					style={i < 4 ? `--stagger: ${i}` : undefined}
				>
					<button
						type="button"
						class="flex min-h-11 w-full cursor-pointer flex-col gap-4 text-left sm:flex-row sm:items-start sm:justify-between"
						onclick={() => togglePost(post)}
						disabled={pendingSlug === post.slug}
						aria-expanded={open}
						aria-controls={detail ? `post-${post.id}` : undefined}
					>
						<div class="min-w-0 flex-1">
							<!-- Meta -->
							<div class="flex flex-wrap items-center gap-3 text-xs opacity-70">
								<span>{formatDate(post.published_at || post.created_at)}</span>
								{#if post.source_url}
									<span class="text-primary-400 font-bold tracking-[0.14em] uppercase">
										Imported archive
									</span>
								{/if}
								{#if detail?.estimatedReadMinutes || detail?.body_markdown}
									<span class="flex items-center gap-1">
										<IconClock3 class="h-3 w-3 shrink-0" />
										{detail.estimatedReadMinutes || estimateReadTime(detail.body_markdown)} min read
									</span>
								{/if}
							</div>

							<!-- Title -->
							<h2
								class="group-hover:text-primary-400 mt-2 text-xl leading-snug font-bold wrap-anywhere transition-colors"
							>
								{post.title}
							</h2>

							<!-- Preview -->
							{#if post.preview_text}
								<AutoLinkText
									text={post.preview_text}
									plainText
									className="mt-2 block line-clamp-2 text-sm leading-relaxed wrap-anywhere opacity-80"
								/>
							{/if}
						</div>

						<!-- Unified CTA Indicator -->
						<span
							class="btn btn-sm preset-tonal-surface group-hover:preset-filled-primary-500 pointer-events-none inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1.5 self-start px-4 transition-colors"
							aria-hidden="true"
						>
							{#if pendingSlug === post.slug}
								<span>Opening…</span>
							{:else if open}
								<span>Close</span>
								<IconChevronUp class="h-4 w-4 shrink-0" />
							{:else}
								<span>Open</span>
								<IconChevronDown class="h-4 w-4 shrink-0" />
							{/if}
						</span>
					</button>

					{#if detail}
						<div id={`post-${post.id}`} class="border-surface-500/20 mt-4 border-t pt-4">
							{#if detail.cover_image_url}
								<img
									src={detail.cover_image_url}
									alt={detail.title}
									loading="lazy"
									class="mb-4 max-h-80 w-full object-cover"
								/>
							{/if}
							{#if detail.source_name || detail.source_published_at || (safeNavigationUrl(detail.source_url) && !isTbagLegacyUrl(detail.source_url))}
								<div
									class="text-surface-300 mb-4 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs"
								>
									<span>{detail.source_name || `Published by ${data.group.name}`}</span>
									{#if detail.source_published_at}
										<span>Originally published {formatDate(detail.source_published_at)}</span>
									{/if}
									{#if safeNavigationUrl(detail.source_url) && !isTbagLegacyUrl(detail.source_url)}
										<a
											href={safeNavigationUrl(detail.source_url)}
											target="_blank"
											rel="noopener noreferrer"
											class="text-primary-400 hover:text-primary-300 inline-flex min-h-11 items-center px-2 font-semibold underline underline-offset-2"
										>
											View original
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
				class="border-surface-800 mt-8 flex flex-wrap items-center justify-between gap-3 border-t-2 pt-5"
				aria-label="Updates archive pages"
			>
				{#if currentPage > 1}
					<a
						href={archiveHref(currentPage - 1)}
						class="btn border-surface-500 text-surface-50 hover:bg-primary-500 hover:border-primary-500 hover:text-surface-950 inline-flex min-h-11 items-center justify-center border-2 px-4"
					>
						Previous
					</a>
				{:else}
					<span></span>
				{/if}
				<p
					class="text-surface-300 m-0 text-center text-xs font-bold tracking-[0.16em] uppercase tabular-nums"
				>
					Page {currentPage} of {totalPages}
				</p>
				{#if currentPage < totalPages}
					<a
						href={archiveHref(currentPage + 1)}
						class="btn border-surface-500 text-surface-50 hover:bg-primary-500 hover:border-primary-500 hover:text-surface-950 inline-flex min-h-11 items-center justify-center border-2 px-4"
					>
						Older updates
					</a>
				{:else}
					<span></span>
				{/if}
			</nav>
		{/if}
	{:else}
		<!-- Empty State -->
		<section
			class="border-surface-500/20 bg-surface-950/40 mt-5 border border-dashed p-10 text-center"
		>
			<div class="bg-surface-800/50 mx-auto flex h-16 w-16 items-center justify-center">
				<IconNewspaper class="h-8 w-8 opacity-50" />
			</div>
			{#if data.search}
				<h2 class="mt-4 text-xl font-bold">No matching updates</h2>
				<p class="mt-2 text-sm opacity-75">
					No published updates matched “{data.search}”.
				</p>
				<a
					href={page.url.pathname}
					class="btn preset-filled-primary-500 mt-4 inline-flex min-h-11 items-center justify-center px-5"
				>
					Show all updates
				</a>
			{:else}
				<h2 class="mt-4 text-xl font-bold">No updates yet</h2>
				<p class="mt-2 text-sm opacity-70">Check back soon for updates from {data.group.name}.</p>
			{/if}
		</section>
	{/if}
</div>

<style>
	.news-hero {
		background: var(--color-surface-950);
		border: 1px solid rgb(251 191 36 / 0.18);
	}

	.news-hero-cover {
		position: absolute;
		inset: 0;
	}

	.news-hero-image {
		position: absolute;
		inset: 0;
		width: 100%;
		height: 100%;
		object-fit: cover;
	}

	.news-hero-fallback {
		position: absolute;
		inset: 0;
		background: linear-gradient(
			130deg,
			color-mix(in oklab, var(--color-primary-700) 70%, transparent),
			color-mix(in oklab, var(--color-secondary-600) 60%, transparent)
		);
	}

	.news-hero-scrim {
		position: absolute;
		inset: 0;
		background: linear-gradient(
			to top,
			rgb(10 10 15 / 0.84),
			rgb(10 10 15 / 0.52) 45%,
			rgb(10 10 15 / 0.35) 70%,
			rgb(10 10 15 / 0.2)
		);
	}

	.news-hero-pill {
		display: inline-flex;
		align-items: center;
		gap: 0.4rem;
		border: 1px solid rgb(255 255 255 / 0.2);
		background: rgb(7 12 26 / 0.55);
		padding: 0.3rem 0.65rem;
		font-size: 0.7rem;
		font-weight: 700;
		text-transform: uppercase;
		letter-spacing: 0.08em;
		color: rgb(255 255 255 / 0.9);
	}

	/* News Cards */
	.news-card {
		opacity: 1;
		background: color-mix(in oklab, var(--color-surface-900) 95%, var(--color-surface-800) 5%);
		border-color: color-mix(in oklab, var(--color-surface-500) 15%, transparent);
		transition:
			border-color 180ms ease,
			transform 180ms ease;
	}

	@media (prefers-reduced-motion: no-preference) {
		.news-card-enter {
			animation: card-in 200ms ease-out both;
			animation-delay: calc(min(var(--stagger, 0), 3) * 35ms);
		}

		.news-card:hover {
			border-color: color-mix(in oklab, var(--color-primary-500) 30%, transparent);
			transform: translateY(-2px);
		}
	}

	@media (prefers-reduced-motion: reduce) {
		.news-card,
		.news-card-enter {
			animation: none;
			transition: none;
		}
	}

	@keyframes card-in {
		from {
			transform: translateY(6px);
		}

		to {
			transform: translateY(0);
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
</style>
