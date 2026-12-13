<script>
	import GroupHeroCard from '#lib/components/groups/GroupHeroCard.svelte';
	import FullBleedShell from '#lib/components/layout/FullBleedShell.svelte';
	import VolunteerEventsExplorer from '#lib/components/volunteer/VolunteerEventsExplorer.svelte';
	import { buildContactLinks, selectPrimaryCta } from '#lib/groups/contactLinks';
	import { buildGroupProfileHref } from '#lib/groups/groupContext.js';
	import { buildVolunteerExplorerProps } from '#lib/volunteer/event-utils.js';
	import { page } from '$app/state';
	import { buildCanonicalUrl, cleanSeoText, limitSeoText } from '#lib/seo';

	/** @type {{ data: Record<string, any> }} */
	const { data } = $props();

	const group = $derived(data?.group ?? null);
	const isGroupPublished = $derived(Boolean(group && group.is_published !== false));
	const groupProfileHref = $derived(isGroupPublished ? buildGroupProfileHref(group?.slug) : '');
	const contactLinks = $derived(buildContactLinks(group));
	const primaryCta = $derived(selectPrimaryCta(group, contactLinks));
	const explorerProps = $derived(buildVolunteerExplorerProps(data));

	/** @type {any} */
	const locationLabel = $derived.by(() => {
		if (!group) return '';
		return [group.city, group.state_region, group.country]
			.map((part) => (part || '').trim())
			.filter(Boolean)
			.join(', ');
	});
	/** @type {any} */
	const title = $derived(
		group?.name ? cleanSeoText(`Volunteer with ${group.name}`) : 'Volunteer Opportunities'
	);
	/** @type {any} */
	const description = $derived.by(() => {
		if (!group) {
			return 'Join upcoming volunteer opportunities hosted by this group.';
		}
		const loc = locationLabel;
		if (loc) {
			return `Support ${group.name} by joining volunteer events in ${loc}.`;
		}
		return `Support ${group.name} by joining their upcoming volunteer events.`;
	});
	/** @type {any} */
	const seoCanonical = $derived(buildCanonicalUrl(page.url));
</script>

<svelte:head>
	<title>{group?.name ? `Volunteer with ${group.name}` : 'Group Volunteer Opportunities'}</title>
	<meta
		name="description"
		content={group
			? limitSeoText(description, 165)
			: 'Join upcoming volunteer opportunities hosted by this group.'}
	/>
	<meta
		name="robots"
		content="index,follow,max-image-preview:large,max-snippet:-1,max-video-preview:-1"
	/>
	<link rel="canonical" href={seoCanonical} />
</svelte:head>

<FullBleedShell class="text-surface-50">
	{#if group}
		<GroupHeroCard {group} canEdit={false} {contactLinks} {primaryCta} profileHref="" />
	{/if}

	<VolunteerEventsExplorer
		{...explorerProps}
		{title}
		{description}
		scopedClub={Boolean(group)}
		showCreateButton={false}
		showHero={false}
		scopedGroupSlug={group?.slug}
		{groupProfileHref}
		groupName={group?.name ?? ''}
	/>
</FullBleedShell>
