<script>
	import { page } from '$app/state';
	import IconHandHeart from '@lucide/svelte/icons/hand-heart';
	import IconNewspaper from '@lucide/svelte/icons/newspaper';
	import IconPlus from '@lucide/svelte/icons/plus';
	import IconSquarePen from '@lucide/svelte/icons/square-pen';
	import IconUsers from '@lucide/svelte/icons/users';
	import SecondarySectionNav from '#lib/components/ui/SecondarySectionNav.svelte';

	/** @type {Record<string, any>} */
	let { data, children } = $props();

	/** @type {any} */
	const pathname = $derived(page.url.pathname);
	/** @type {any} */
	const currentGroup = $derived(
		page.data?.group ?? page.data?.recipient?.group ?? data?.group ?? null
	);
	/** @type {any} */
	const ownedGroups = $derived((data?.groupsNavOwnedGroups ?? []).filter((group) => group?.slug));
	/** @type {any} */
	const currentGroupSlug = $derived(currentGroup?.slug ?? null);
	/** @type {any} */
	const currentGroupCanEdit = $derived(
		Boolean(
			currentGroupSlug &&
			(page.data?.can_edit ||
				page.data?.is_owner ||
				page.data?.is_admin ||
				page.data?.isAdmin ||
				data?.can_edit ||
				pathname.startsWith(`/groups/${currentGroupSlug}/manage`) ||
				ownedGroups.some((group) => group.slug === currentGroupSlug))
		)
	);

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
			primaryItems.push(
				{
					label: currentGroup?.name ?? 'Group Profile',
					href: `/groups/${currentGroupSlug}`,
					icon: IconUsers
				},
				{
					label: 'Updates',
					href: `/groups/${currentGroupSlug}/news`,
					icon: IconNewspaper,
					match: 'prefix'
				},
				{
					label: 'Volunteer Opportunities',
					href: `/volunteer/groups/${currentGroupSlug}`,
					icon: IconHandHeart,
					tone: 'tertiary'
				}
			);

			if (currentGroupCanEdit) {
				primaryItems.push({
					label: 'Manage Group',
					href: `/groups/${currentGroupSlug}/manage`,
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
				href: `/groups/${group.slug}/manage`,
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
/>

{@render children()}
