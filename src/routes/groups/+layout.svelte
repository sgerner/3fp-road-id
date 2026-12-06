<script>
	import { page } from '$app/state';
	import IconHandHeart from '@lucide/svelte/icons/hand-heart';
	import IconNewspaper from '@lucide/svelte/icons/newspaper';
	import IconPlus from '@lucide/svelte/icons/plus';
	import IconSquarePen from '@lucide/svelte/icons/square-pen';
	import IconUsers from '@lucide/svelte/icons/users';
	import SecondarySectionNav from '#lib/components/ui/SecondarySectionNav.svelte';
	import { buildGroupManageHref, resolveGroupsLayoutContext } from '#lib/groups/groupContext.js';

	/** @type {Record<string, any>} */
	let { data, children } = $props();

	/** @type {any} */
	const pathname = $derived(page.url.pathname);
	const groupContext = $derived(
		resolveGroupsLayoutContext({
			layoutData: data,
			pageData: page.data,
			pathname
		})
	);
	/** @type {any} */
	const currentGroupSlug = $derived(groupContext.currentGroupSlug);
	/** @type {any} */
	const ownedGroups = $derived(groupContext.ownedGroups);
	/** @type {any} */
	const currentGroupCanEdit = $derived(groupContext.currentGroupCanEdit);

	/** @type {any} */
	const navSections = $derived.by(() => {
		/** @type {any} */
		const primaryItems = [
			{
				label: 'Browse Groups',
				href: '/groups',
				icon: IconUsers
			},
			{
				label: 'Add Group',
				href: '/groups/new',
				icon: IconPlus,
				tone: 'secondary'
			}
		];

		if (currentGroupSlug) {
			if (groupContext.groupProfileHref) {
				primaryItems.push({
					label: groupContext.currentGroupName,
					href: groupContext.groupProfileHref,
					icon: IconUsers
				});
			}
			if (groupContext.groupNewsHref) {
				primaryItems.push({
					label: 'Updates',
					href: groupContext.groupNewsHref,
					icon: IconNewspaper,
					match: 'prefix'
				});
			}
			if (groupContext.volunteerGroupHref) {
				primaryItems.push({
					label: 'Volunteer Opportunities',
					href: groupContext.volunteerGroupHref,
					icon: IconHandHeart,
					tone: 'tertiary'
				});
			}

			if (currentGroupCanEdit && groupContext.manageGroupHref) {
				primaryItems.push({
					label: 'Manage Group',
					href: groupContext.manageGroupHref,
					icon: IconSquarePen,
					tone: 'secondary',
					match: 'prefix'
				});
			}
		}

		/** @type {any} */
		const sections = [
			{
				label: '',
				items: primaryItems
			}
		];

		const ownedGroupItems = ownedGroups
			.filter((group) => group.slug !== currentGroupSlug)
			.slice(0, 4)
			.map((group) => ({
				label: group.name,
				href: buildGroupManageHref(group.slug),
				icon: IconUsers,
				tone: 'primary'
			}));
		if (ownedGroupItems.length) {
			sections.push({
				label: 'Owned',
				items: ownedGroupItems
			});
		}

		return sections;
	});
</script>

<SecondarySectionNav
	title="Groups"
	ariaLabel="Groups secondary navigation"
	sections={navSections}
	{pathname}
	hideOnMobile={groupContext.isManageRoute}
/>

{@render children()}
