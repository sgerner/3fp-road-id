<script>
	import { page } from '$app/state';
	import IconCalendar from '@lucide/svelte/icons/calendar';
	import IconClipboardList from '@lucide/svelte/icons/clipboard-list';
	import IconHandHeart from '@lucide/svelte/icons/hand-heart';
	import IconPlus from '@lucide/svelte/icons/plus';
	import IconSquarePen from '@lucide/svelte/icons/square-pen';
	import IconUsers from '@lucide/svelte/icons/users';
	import SecondarySectionNav from '#lib/components/ui/SecondarySectionNav.svelte';
	import { resolveVolunteerLayoutGroupContext } from '#lib/groups/groupContext.js';

	/** @type {Record<string, any>} */
	let { data, children } = $props();

	const pathname = $derived(page.url.pathname);
	const currentUser = $derived(data?.volunteerNavUser ?? null);
	const currentEvent = $derived(page.data?.event ?? null);
	const currentEventSlug = $derived(currentEvent?.slug ?? null);
	const volunteerGroupContext = $derived(
		resolveVolunteerLayoutGroupContext({
			layoutData: data,
			pageData: page.data,
			pathname
		})
	);
	const currentGroupProfileHref = $derived(volunteerGroupContext.groupProfileHref);
	const canManageCurrentEvent = $derived(
		Boolean(
			currentEventSlug &&
			(page.data?.canManageEvent ||
				pathname === `/volunteer/${currentEventSlug}/edit` ||
				pathname === `/volunteer/${currentEventSlug}/manage`)
		)
	);

	const navSections = $derived.by(() => {
		/** @type {Array<{ label: string, href: string, icon?: any, tone?: string, match?: string }>} */
		const primaryItems = [
			{
				label: 'Volunteer',
				href: '/volunteer',
				icon: IconHandHeart
			},
			{
				label: 'By Group',
				href: '/volunteer/groups',
				icon: IconUsers,
				tone: 'tertiary'
			},
			{
				label: 'My Shifts',
				href: '/volunteer/shifts',
				icon: IconClipboardList,
				tone: 'primary'
			}
		];

		if (currentGroupProfileHref) {
			primaryItems.push({
				label: 'Group Profile',
				href: currentGroupProfileHref,
				icon: IconUsers,
				tone: 'secondary'
			});
		}

		/** @type {Array<{ label: string, items: Array<{ label: string, href: string, icon?: any, tone?: string, match?: string }> }>} */
		const sections = [
			{
				label: '',
				items: primaryItems
			}
		];

		if (currentUser && currentEventSlug && canManageCurrentEvent) {
			sections.push({
				label: 'Host Tools',
				items: [
					{
						label: 'View Event',
						href: `/volunteer/${currentEventSlug}`,
						icon: IconCalendar
					},
					{
						label: 'Edit Event',
						href: `/volunteer/${currentEventSlug}/edit`,
						icon: IconSquarePen,
						tone: 'secondary'
					},
					{
						label: 'Manage Event',
						href: `/volunteer/${currentEventSlug}/manage`,
						icon: IconClipboardList,
						tone: 'primary'
					}
				]
			});
		} else if (currentUser) {
			sections.push({
				label: 'Host',
				items: [
					{
						label: 'Hosted Events',
						href: '/volunteer/hosted',
						icon: IconCalendar,
						tone: 'primary'
					},
					{
						label: 'Create Event',
						href: '/volunteer/new',
						icon: IconPlus,
						tone: 'secondary'
					}
				]
			});
		}

		return sections;
	});
</script>

<SecondarySectionNav
	title="Volunteer"
	ariaLabel="Volunteer secondary navigation"
	sections={navSections}
	{pathname}
/>

{@render children()}
