<script>
	import IconGlobe from '@lucide/svelte/icons/earth';
	import IconRss from '@lucide/svelte/icons/rss';
	import IconArrowRight from '@lucide/svelte/icons/arrow-right';
	import IconUsers from '@lucide/svelte/icons/users';
	import IconIdCard from '@lucide/svelte/icons/id-card';
	import IconNewspaper from '@lucide/svelte/icons/newspaper';
	import IconSparkles from '@lucide/svelte/icons/sparkles';
	import IconAlertCircle from '@lucide/svelte/icons/circle-alert';
	import IconFolderOpen from '@lucide/svelte/icons/folder-open';
	import IconChevronRight from '@lucide/svelte/icons/chevron-right';
	import IconMail from '@lucide/svelte/icons/mail';
	import IconRefresh from '@lucide/svelte/icons/refresh-ccw';
	import IconWalletCards from '@lucide/svelte/icons/wallet-cards';
	import GroupSponsorshipQueue from '#lib/components/groups/GroupSponsorshipQueue.svelte';
	import PageTitle from '#lib/components/ui/PageTitle.svelte';
	import { isReservedGroupSocialLinkKey } from '#lib/groups/contactLinks.js';

	/** @type {Record<string, any>} */
	let { data } = $props();

	const slug = $derived(data.group?.slug ?? '');
	const isPublished = $derived(data.group?.is_published !== false);
	const sponsorshipRequests = $derived(
		(Array.isArray(data.sponsorship_requests) ? data.sponsorship_requests : []).filter(
			(req) => req?.status === 'pending' || req?.status === 'approved' || req?.status === 'declined'
		)
	);

	// Profile completion
	const completionStats = $derived(() => {
		const g = data.group || {};
		const fields = [
			{ value: g.name },
			{ value: g.description },
			{ value: g.city && g.state_region },
			{ value: g.logo_url },
			{ value: g.cover_photo_url },
			{ value: g.website_url || g.public_contact_email || g.public_phone_number },
			{
				value:
					g.social_links &&
					Object.entries(g.social_links).some(
						([key, val]) => !isReservedGroupSocialLinkKey(key) && Boolean(val)
					)
			}
		];
		const completed = fields.filter((f) => Boolean(f.value)).length;
		return Math.round((completed / fields.length) * 100);
	});

	const canEdit = $derived(
		data.can_edit !== undefined
			? Boolean(data.can_edit)
			: data.is_owner !== undefined || data.is_admin !== undefined
				? Boolean(data.is_owner || data.is_admin)
				: true
	);
	const canManageGroup = $derived(
		data.can_manage_group !== undefined
			? Boolean(data.can_manage_group)
			: Boolean(canEdit || data.is_group_admin || data.is_social_manager || data.can_manage_social)
	);

	const manageActions = $derived(() => {
		const completion = completionStats();
		const assetCount = data.asset_summary?.assets ?? 0;

		return [
			...(canEdit
				? [
						{
							id: 'presence',
							label: 'Public Presence',
							description: 'Directory profile, custom website, domain & branding',
							icon: IconGlobe,
							href: `/groups/${slug}/manage/presence`,
							accent: 'primary',
							badge: completion < 100 ? `${completion}%` : null,
							badgeVariant: completion < 50 ? 'error' : completion < 80 ? 'warning' : 'success'
						}
					]
				: []),
			...(canManageGroup
				? [
						{
							id: 'email',
							label: 'Email Studio',
							description: 'Mailchimp-style campaigns with custom sender domains',
							icon: IconMail,
							href: `/groups/${slug}/manage/email`,
							accent: 'primary',
							badge: 'New',
							badgeVariant: 'success'
						},
						{
							id: 'membership',
							label: 'Membership',
							description: 'Tiers, applications, roster, billing',
							icon: IconIdCard,
							href: `/groups/${slug}/manage/membership`,
							accent: 'primary',
							badge: null
						},
						{
							id: 'accounting',
							label: 'Accounting',
							description: 'Income, expenses, budgets, reports',
							icon: IconWalletCards,
							href: `/groups/${slug}/manage/accounting`,
							accent: 'secondary',
							badge: 'New',
							badgeVariant: 'success'
						}
					]
				: []),
			...(data.can_manage_social
				? [
						{
							id: 'social',
							label: 'Social Media',
							description: 'Connect Facebook & Instagram',
							icon: IconRss,
							href: `/groups/${slug}/manage/social`,
							accent: 'secondary',
							badge: null
						}
					]
				: []),
			...(canEdit
				? [
						{
							id: 'assets',
							label: 'Shared Assets',
							description: 'Photos, files, links for public page',
							icon: IconFolderOpen,
							href: `/groups/${slug}/manage/assets`,
							accent: 'secondary',
							badge: assetCount > 0 ? `${assetCount}` : null,
							badgeVariant: assetCount > 0 ? 'success' : 'surface'
						},
						{
							id: 'news',
							label: 'Updates',
							description: 'Publish news to your group page',
							icon: IconNewspaper,
							href: `/groups/${slug}/manage/news`,
							accent: 'secondary',
							badge: null
						}
					]
				: []),
			...(canManageGroup
				? [
						{
							id: 'events',
							label: 'Volunteer Events',
							description: isPublished
								? 'Manage volunteer opportunities'
								: 'Republish group to enable public volunteer hub',
							icon: IconUsers,
							href: isPublished ? `/volunteer/groups/${slug}` : '',
							disabled: !isPublished,
							accent: 'tertiary',
							badge: isPublished ? null : 'Unpublished',
							badgeVariant: 'warning'
						}
					]
				: [])
		];
	});

	const accentStyles = {
		primary: 'bg-primary-500 text-surface-950',
		secondary: 'bg-secondary-500 text-surface-50',
		tertiary: 'bg-tertiary-500 text-surface-950'
	};

	const badgeStyles = {
		success: 'badge preset-filled-success-500',
		warning: 'badge preset-filled-warning-500',
		error: 'badge preset-filled-error-500',
		surface: 'badge preset-tonal-surface'
	};
</script>

<PageTitle title="Overview" context={data.group?.name || 'Group'} separator=" | " />

<div class="manage-overview space-y-6 pb-6">
	{#if sponsorshipRequests.length > 0}
		<GroupSponsorshipQueue
			groupSlug={slug}
			groupName={data.group?.name || 'your organization'}
			initialRequests={sponsorshipRequests}
		/>
	{/if}

	{#if !isPublished}
		<section
			class="border-warning-500 bg-surface-900 flex flex-wrap items-center justify-between gap-4 border-y-2 px-4 py-4"
		>
			<div class="flex items-start gap-3">
				<span
					class="bg-warning-500 text-surface-950 px-2.5 py-1 text-xs font-black tracking-[0.14em] uppercase"
				>
					Unpublished
				</span>
				<div class="min-w-0">
					<h2 class="text-surface-50! m-0 text-sm font-bold">
						This group is hidden from public display
					</h2>
					<p class="text-surface-300 m-0 mt-0.5 text-xs">
						Public directory, volunteer group hub, and website routes are disabled until
						republished.
					</p>
				</div>
			</div>
			{#if canEdit}
				<form
					method="POST"
					action={`/groups/${encodeURIComponent(slug)}/manage/presence?/republish`}
				>
					<input type="hidden" name="return_to" value={`/groups/${slug}/manage`} />
					<button
						type="submit"
						class="btn btn-sm preset-filled-primary-500 text-surface-950 flex items-center gap-2 rounded-none font-black"
					>
						<IconRefresh class="h-4 w-4" />
						<span>Republish Group</span>
					</button>
				</form>
			{/if}
		</section>
	{/if}

	<!-- Profile completion reminder -->
	{#if canEdit && completionStats() < 100}
		<a
			href="/groups/{slug}/manage/presence"
			class="group border-surface-700 bg-surface-900 text-surface-50 hover:bg-warning-500 hover:text-surface-950 flex items-stretch gap-4 border-y-2 px-4 py-4 transition-colors"
		>
			<div
				class="bg-warning-500 text-surface-950 group-hover:bg-surface-950 group-hover:text-warning-500 flex h-10 w-10 shrink-0 items-center justify-center"
			>
				<IconSparkles class="h-5 w-5" />
			</div>
			<div class="min-w-0 flex-1">
				<div class="mt-2 flex items-center justify-between gap-3">
					<span class="text-sm font-bold">Complete your group profile</span>
					<span class="text-xs font-semibold">{completionStats()}% Complete</span>
				</div>
				<div class="bg-surface-800 mt-2 h-2 w-full overflow-hidden">
					<div class="bg-warning-500 h-full" style="width: {completionStats()}%"></div>
				</div>
			</div>
			<IconChevronRight class="h-5 w-5 opacity-60" />
		</a>
	{/if}

	<!-- Action cards -->
	<section class="border-surface-800 grid grid-cols-1 border-y-2 md:grid-cols-2 lg:grid-cols-3">
		{#each manageActions() as action}
			{@const Icon = action.icon}
			{#if action.disabled}
				<div
					aria-disabled="true"
					class="border-surface-800 bg-surface-900/75 flex min-w-0 items-center gap-4 border-r border-b p-4 opacity-80"
				>
					<div
						class="flex h-12 w-12 shrink-0 items-center justify-center {accentStyles[
							action.accent
						]}"
					>
						<Icon class="h-6 w-6" />
					</div>
					<div class="min-w-0 flex-1">
						<div class="flex items-center justify-between gap-2">
							<span class="text-surface-200 text-sm font-semibold">{action.label}</span>
							{#if action.badge}
								<span
									class="{badgeStyles[action.badgeVariant]} text-surface-950 rounded-none font-bold"
								>
									{action.badge}
								</span>
							{/if}
						</div>
						<p class="text-surface-400 mt-1 text-xs leading-relaxed">
							{action.description}
						</p>
					</div>
				</div>
			{:else}
				<a
					href={action.href}
					class="group border-surface-800 bg-surface-900 hover:bg-primary-500 hover:text-surface-950 flex min-w-0 items-center gap-4 border-r border-b p-4 transition-colors"
				>
					<div
						class="flex h-12 w-12 shrink-0 items-center justify-center {accentStyles[
							action.accent
						]}"
					>
						<Icon class="h-6 w-6" />
					</div>
					<div class="min-w-0 flex-1">
						<div class="flex items-center justify-between gap-2">
							<span class="text-surface-50 group-hover:text-surface-950 text-sm font-semibold"
								>{action.label}</span
							>
							{#if action.badge}
								<span class={badgeStyles[action.badgeVariant]}>
									{action.badge}
								</span>
							{:else}
								<IconArrowRight class="h-4 w-4 opacity-60" />
							{/if}
						</div>
						<p class="text-surface-300 group-hover:text-surface-950 mt-1 text-xs leading-relaxed">
							{action.description}
						</p>
					</div>
				</a>
			{/if}
		{/each}
	</section>

	<!-- Help -->
	<section
		class="border-surface-800 bg-surface-900 flex flex-col items-start justify-between gap-4 border-y-2 px-4 py-5 sm:flex-row sm:items-center"
	>
		<div class="flex w-full items-center gap-3">
			<div
				class="bg-secondary-500 text-surface-50 flex h-10 w-10 shrink-0 items-center justify-center"
			>
				<IconAlertCircle class="h-5 w-5" />
			</div>
			<div class="min-w-0 flex-1">
				<h2 class="text-surface-50! text-sm font-bold">Need help?</h2>
				<p class="text-surface-300 text-xs">Contact our team for assistance</p>
			</div>
		</div>
		<a
			href="mailto:hi@3fp.org"
			class="btn btn-sm preset-outlined-primary-500 text-surface-50 w-full font-semibold sm:w-auto"
		>
			Contact
		</a>
	</section>
</div>
