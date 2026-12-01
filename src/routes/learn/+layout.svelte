<script>
	import { onMount } from 'svelte';
	import { replaceState } from '$app/navigation';
	import { page } from '$app/state';
	import FullBleedShell from '#lib/components/layout/FullBleedShell.svelte';
	import IconArrowLeft from '@lucide/svelte/icons/arrow-left';
	import IconBookOpen from '@lucide/svelte/icons/book-open';
	import IconHistory from '@lucide/svelte/icons/rotate-ccw-clock';
	import IconPlus from '@lucide/svelte/icons/plus';
	import IconSquarePen from '@lucide/svelte/icons/square-pen';

	/** @type {Record<string, any>} */
	let { children } = $props();

	const pathname = $derived(page.url.pathname);
	const currentUser = $derived(page.data?.currentUser ?? page.data?.user ?? null);
	const currentArticleSlug = $derived(page.data?.article?.slug ?? null);
	const currentArticleTitle = $derived(page.data?.article?.title ?? '');
	const isProtectedArticle = $derived(Boolean(page.data?.isProtectedCatalogArticle));

	const currentCategorySlug = $derived(
		page.data?.category?.slug ?? page.data?.article?.category_slug ?? null
	);
	const currentCategoryName = $derived(
		page.data?.category?.name ?? page.data?.article?.category_name ?? ''
	);
	const isNewRoute = $derived(pathname === '/learn/new');
	const isEditRoute = $derived(pathname.endsWith('/edit'));
	const isEditorRoute = $derived(isNewRoute || isEditRoute);
	const isArticleRoute = $derived(Boolean(currentArticleSlug && !isEditorRoute));
	const isResearchReport = $derived(pathname === '/learn/safer-cycling-better-messages');

	const createArticleHref = $derived(
		currentCategorySlug && pathname.startsWith('/learn/category/')
			? `/learn/new?category=${encodeURIComponent(currentCategorySlug)}`
			: '/learn/new'
	);
	const editArticleHref = $derived(
		currentArticleSlug ? `/learn/${currentArticleSlug}/edit` : '/learn'
	);
	const viewingRevision = $derived(page.data?.viewingRevision ?? null);

	/**
	 * @param {string} returnTo
	 * @param {string} message
	 */
	function openSignInPrompt(returnTo, message) {
		if (typeof window === 'undefined') return;
		window.dispatchEvent(
			new CustomEvent('open-login', {
				detail: {
					returnTo,
					message
				}
			})
		);
	}

	/**
	 * @param {string | null | undefined} value
	 */
	function formatRevisionDate(value) {
		if (!value) return '';
		const parsed = new Date(value);
		if (Number.isNaN(parsed.getTime())) return '';
		return parsed.toLocaleString(undefined, {
			month: 'short',
			day: 'numeric',
			year: 'numeric',
			hour: 'numeric',
			minute: '2-digit'
		});
	}

	onMount(() => {
		if (!currentUser && page.url.searchParams.get('auth') === 'required') {
			const requestedReturnTo = page.url.searchParams.get('returnTo') || pathname;
			const message = requestedReturnTo.endsWith('/edit')
				? 'Sign in to edit this guide.'
				: 'Sign in to create a Learn guide.';
			openSignInPrompt(requestedReturnTo, message);
			const cleanedUrl = new URL(window.location.href);
			cleanedUrl.searchParams.delete('auth');
			cleanedUrl.searchParams.delete('returnTo');
			replaceState(cleanedUrl, { ...page.state });
		}
	});
</script>

{#if isResearchReport}
	{@render children()}
{:else}
	<FullBleedShell fullHeight class="text-surface-50">
		<nav
			aria-label="Learn secondary navigation"
			class="bg-surface-950 border-surface-800 flex flex-col border-b-2"
		>
			<div class="flex flex-wrap items-center justify-between gap-3 px-6 py-3 sm:px-10 lg:px-14">
				<ol class="m-0 flex min-w-0 list-none flex-wrap items-center gap-2 p-0">
					<li class="flex items-center gap-2">
						<span class="bg-tertiary-500 h-3 w-3 shrink-0" aria-hidden="true"></span>
						<a
							href="/learn"
							aria-current={pathname === '/learn' ? 'page' : undefined}
							class="inline-flex items-center gap-2 px-3 py-1.5 text-xs font-black tracking-[0.2em] uppercase transition hover:no-underline pointer-coarse:min-h-11 pointer-coarse:min-w-11 {pathname ===
							'/learn'
								? 'bg-primary-500 text-surface-950'
								: 'text-surface-50 hover:bg-surface-800'}"
						>
							<IconBookOpen class="h-3.5 w-3.5 shrink-0" />
							<span>Learn Library</span>
						</a>
					</li>

					{#if currentCategorySlug}
						<li class="flex min-w-0 items-center gap-2">
							<span class="text-tertiary-500 px-1 text-xs font-black" aria-hidden="true">/</span>
							<a
								href={`/learn/category/${currentCategorySlug}`}
								aria-current={pathname === `/learn/category/${currentCategorySlug}`
									? 'page'
									: undefined}
								class="inline-flex min-w-0 items-center gap-2 px-3 py-1.5 text-xs font-black tracking-[0.2em] uppercase transition hover:no-underline pointer-coarse:min-h-11 pointer-coarse:min-w-11 {pathname ===
								`/learn/category/${currentCategorySlug}`
									? 'bg-primary-500 text-surface-950'
									: 'bg-surface-800 text-surface-50 hover:bg-primary-500 hover:text-surface-950'}"
							>
								<span class="max-w-[14rem] min-w-0 truncate"
									>{currentCategoryName || 'Overview'}</span
								>
							</a>
						</li>
					{/if}

					{#if currentArticleSlug && currentArticleTitle}
						<li class="flex min-w-0 items-center gap-2">
							<span class="text-tertiary-500 px-1 text-xs font-black" aria-hidden="true">/</span>
							{#if isEditRoute}
								<a
									href={`/learn/${currentArticleSlug}`}
									class="text-surface-50 hover:bg-surface-800 inline-flex min-w-0 items-center px-3 py-1.5 text-xs font-bold tracking-[0.14em] uppercase transition hover:no-underline pointer-coarse:min-h-11"
								>
									<span class="max-w-[14rem] min-w-0 truncate sm:max-w-[20rem]"
										>{currentArticleTitle}</span
									>
								</a>
							{:else}
								<span
									aria-current="page"
									class="text-surface-300 max-w-[14rem] min-w-0 truncate px-2 py-1 text-xs font-bold tracking-[0.14em] uppercase sm:max-w-[22rem]"
								>
									{currentArticleTitle}
								</span>
							{/if}
						</li>
					{/if}

					{#if isEditRoute}
						<li class="flex items-center gap-2">
							<span class="text-tertiary-500 px-1 text-xs font-black" aria-hidden="true">/</span>
							<span
								aria-current="page"
								class="bg-primary-500 text-surface-950 px-3 py-1.5 text-xs font-black tracking-[0.18em] uppercase"
							>
								Edit
							</span>
						</li>
					{:else if isNewRoute}
						<li class="flex items-center gap-2">
							<span class="text-tertiary-500 px-1 text-xs font-black" aria-hidden="true">/</span>
							<span
								aria-current="page"
								class="bg-primary-500 text-surface-950 px-3 py-1.5 text-xs font-black tracking-[0.18em] uppercase"
							>
								Create article
							</span>
						</li>
					{/if}
				</ol>

				{#if !isEditorRoute}
					<div class="flex flex-wrap items-center gap-2">
						{#if isArticleRoute}
							{#if !isProtectedArticle}
								{#if currentUser}
									<a
										href={editArticleHref}
										class="bg-primary-500 text-surface-950 hover:bg-secondary-500 hover:text-surface-50 inline-flex items-center gap-2 px-4 py-2 text-xs font-black tracking-[0.18em] uppercase transition hover:no-underline pointer-coarse:min-h-11 pointer-coarse:min-w-11"
									>
										<IconSquarePen class="h-3.5 w-3.5 shrink-0" />
										<span>Edit article</span>
									</a>
								{:else}
									<button
										type="button"
										class="bg-primary-500 text-surface-950 hover:bg-secondary-500 hover:text-surface-50 inline-flex items-center gap-2 px-4 py-2 text-xs font-black tracking-[0.18em] uppercase transition pointer-coarse:min-h-11 pointer-coarse:min-w-11"
										onclick={() => openSignInPrompt(editArticleHref, 'Sign in to edit this guide.')}
									>
										<IconSquarePen class="h-3.5 w-3.5 shrink-0" />
										<span>Edit article</span>
									</button>
								{/if}
							{/if}
						{:else if currentUser}
							<a
								href={createArticleHref}
								class="bg-primary-500 text-surface-950 hover:bg-secondary-500 hover:text-surface-50 inline-flex items-center gap-2 px-4 py-2 text-xs font-black tracking-[0.18em] uppercase transition hover:no-underline pointer-coarse:min-h-11 pointer-coarse:min-w-11"
							>
								<IconPlus class="h-3.5 w-3.5 shrink-0" />
								<span>Create article</span>
							</a>
						{:else}
							<button
								type="button"
								class="bg-primary-500 text-surface-950 hover:bg-secondary-500 hover:text-surface-50 inline-flex items-center gap-2 px-4 py-2 text-xs font-black tracking-[0.18em] uppercase transition pointer-coarse:min-h-11 pointer-coarse:min-w-11"
								onclick={() =>
									openSignInPrompt(createArticleHref, 'Sign in to create a Learn guide.')}
							>
								<IconPlus class="h-3.5 w-3.5 shrink-0" />
								<span>Create article</span>
							</button>
						{/if}
					</div>
				{/if}
			</div>

			{#if viewingRevision && currentArticleSlug}
				<div
					class="bg-tertiary-500 text-surface-950 border-surface-950 flex flex-wrap items-center justify-between gap-3 border-t-2 px-6 py-2.5 text-xs font-bold sm:px-10 lg:px-14"
					role="status"
				>
					<span class="flex flex-wrap items-center gap-2">
						<IconHistory class="h-4 w-4 shrink-0" aria-hidden="true" />
						<span class="font-black tracking-[0.14em] uppercase">
							Viewing revision {viewingRevision.revisionNumber}
						</span>
						{#if formatRevisionDate(viewingRevision.createdAt)}
							<span>from {formatRevisionDate(viewingRevision.createdAt)}</span>
						{/if}
					</span>
					<a
						href={`/learn/${currentArticleSlug}`}
						class="bg-surface-950 text-primary-500 hover:bg-secondary-500 hover:text-surface-50 inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-black tracking-[0.16em] uppercase transition hover:no-underline pointer-coarse:min-h-11"
					>
						<IconArrowLeft class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
						<span>Return to current version</span>
					</a>
				</div>
			{/if}
		</nav>

		{#if isEditorRoute}
			<div class="p-4 sm:p-6 lg:p-10">
				{@render children()}
			</div>
		{:else}
			{@render children()}
		{/if}
	</FullBleedShell>
{/if}
