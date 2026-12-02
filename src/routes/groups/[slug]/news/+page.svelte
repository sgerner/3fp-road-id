<script>
	import IconChevronLeft from '@lucide/svelte/icons/chevron-left';
	import IconNewspaper from '@lucide/svelte/icons/newspaper';
	import IconSearch from '@lucide/svelte/icons/search';
	import IconX from '@lucide/svelte/icons/x';
	import { page } from '$app/state';
	import GroupNewsArchiveView from '#lib/components/groups/GroupNewsArchiveView.svelte';
	import SeoHead from '#lib/components/seo/SeoHead.svelte';
	import BreadcrumbNav from '#lib/components/ui/BreadcrumbNav.svelte';
	import { isTbagLegacyUrl } from '#lib/microsites/tempeBicycleActionGroup';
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

	const rangeStart = $derived(totalCount > 0 ? (currentPage - 1) * pageSize + 1 : 0);
	const rangeEnd = $derived(
		totalCount > 0 ? Math.min(totalCount, (currentPage - 1) * pageSize + posts.length) : 0
	);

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

	<GroupNewsArchiveView
		variant="group"
		posts={data.posts}
		openPost={data.openPost}
		initialOpenSlug={data.initialOpenSlug}
		page={data.page}
		pageSize={data.pageSize}
		totalCount={data.totalCount}
		search={data.search}
		baseHref={page.url.pathname}
		publisherName={data.group.name}
		preferServerReadMinutes={true}
		allowSourceLink={(sourceUrl) => !isTbagLegacyUrl(sourceUrl)}
		showEmptySearchReset={true}
	/>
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
</style>
