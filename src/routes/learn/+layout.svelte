<script>
	import { onMount } from 'svelte';
	import { replaceState } from '$app/navigation';
	import { page } from '$app/state';
	import FullBleedShell from '#lib/components/layout/FullBleedShell.svelte';
	import SecondarySectionNav from '#lib/components/ui/SecondarySectionNav.svelte';
	import IconArrowLeft from '@lucide/svelte/icons/arrow-left';
	import IconBookOpen from '@lucide/svelte/icons/book-open';
	import IconHistory from '@lucide/svelte/icons/rotate-ccw-clock';
	import IconPlus from '@lucide/svelte/icons/plus';
	import IconShieldCheck from '@lucide/svelte/icons/shield-check';
	import IconSquarePen from '@lucide/svelte/icons/square-pen';

	/** @type {Record<string, any>} */
	let { data, children } = $props();

	const pathname = $derived(page.url.pathname);
	const currentUser = $derived(page.data?.currentUser ?? page.data?.user ?? data?.user ?? null);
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
	const isSafePassingLawsRoute = $derived(pathname === '/learn/safe-passing-laws');
	const isResearchReport = $derived(pathname === '/learn/safer-cycling-better-messages');

	const createArticleHref = $derived(
		isNewRoute
			? '/learn/new'
			: currentCategorySlug && pathname.startsWith('/learn/category/')
				? `/learn/new?category=${encodeURIComponent(currentCategorySlug)}`
				: '/learn/new'
	);
	const editArticleHref = $derived(
		currentArticleSlug ? `/learn/${currentArticleSlug}/edit` : '/learn'
	);
	const viewingRevision = $derived(page.data?.viewingRevision ?? null);

	const navSections = $derived.by(() => {
		/** @type {Array<{ label: string, href: string, icon?: any, tone?: string, match?: string }>} */
		const primaryItems = [
			{
				label: 'Learn Library',
				href: '/learn',
				icon: IconBookOpen
			}
		];

		if (currentCategorySlug && !isSafePassingLawsRoute) {
			primaryItems.push({
				label: currentCategoryName || 'Overview',
				href: `/learn/category/${currentCategorySlug}`
			});
		}

		primaryItems.push({
			label: 'Passing Laws',
			href: '/learn/safe-passing-laws',
			icon: IconShieldCheck
		});

		if (currentArticleSlug && currentArticleTitle && !isSafePassingLawsRoute) {
			primaryItems.push({
				label: currentArticleTitle,
				href: `/learn/${currentArticleSlug}`
			});
		}

		/** @type {Array<{ label: string, items: Array<{ label: string, href: string, icon?: any, tone?: string, match?: string }> }>} */
		const sections = [
			{
				label: '',
				items: primaryItems
			}
		];

		if (currentUser) {
			/** @type {Array<{ label: string, href: string, icon?: any, tone?: string, match?: string }>} */
			const editorItems = [];
			if (currentArticleSlug && !isSafePassingLawsRoute && !isProtectedArticle) {
				editorItems.push({
					label: 'Edit article',
					href: editArticleHref,
					icon: IconSquarePen,
					tone: 'secondary'
				});
			} else if (!currentArticleSlug || isSafePassingLawsRoute) {
				editorItems.push({
					label: 'Create article',
					href: createArticleHref,
					icon: IconPlus,
					tone: 'secondary'
				});
			}

			if (editorItems.length > 0) {
				sections.push({
					label: '',
					items: editorItems
				});
			}
		}

		return sections;
	});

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
	<SecondarySectionNav
		title="Learn"
		ariaLabel="Learn secondary navigation"
		sections={navSections}
		{pathname}
	/>
	<FullBleedShell fullHeight class="text-surface-50 [color-scheme:dark]">
		{#if viewingRevision && currentArticleSlug}
			<div
				class="bg-tertiary-500 text-surface-950 border-surface-950 flex flex-wrap items-center justify-between gap-3 border-b-2 px-6 py-2.5 text-xs font-bold sm:px-10 lg:px-14"
			>
				<span class="flex flex-wrap items-center gap-2" role="status" aria-live="polite">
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

		{#if isEditorRoute}
			<div class="bg-surface-950 flex-1 p-4 sm:p-6 lg:p-10">
				{@render children()}
			</div>
		{:else}
			{@render children()}
		{/if}
	</FullBleedShell>
{/if}
