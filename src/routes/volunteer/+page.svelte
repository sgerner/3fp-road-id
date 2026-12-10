<script>
	import VolunteerEventsExplorer from '#lib/components/volunteer/VolunteerEventsExplorer.svelte';
	import { buildVolunteerExplorerProps } from '#lib/volunteer/event-utils.js';
	import IconArrowRight from '@lucide/svelte/icons/arrow-right';
	import { page } from '$app/state';

	/** @type {{ data: Record<string, any> }} */
	const { data } = $props();

	const explorerProps = $derived(buildVolunteerExplorerProps(data));
	const hasUpcomingEvents = $derived.by(() => {
		const now = new Date();
		return explorerProps.eventsData.some((event) => {
			const start = event?.event_start ? new Date(event.event_start) : null;
			const end = event?.event_end ? new Date(event.event_end) : start;
			return Boolean(
				start && !Number.isNaN(start.getTime()) && end && !Number.isNaN(end.getTime()) && end >= now
			);
		});
	});
	const authRequired = $derived(
		page.url.searchParams.get('auth') === 'required' && !explorerProps.user?.id
	);
</script>

<svelte:head>
	<title>Volunteer Hub</title>
</svelte:head>

<div class="text-surface-50 -m-4 flex min-w-0 flex-col overflow-x-clip">
	{#if authRequired}
		<section
			class="bg-tertiary-500 text-surface-950 flex flex-wrap items-center justify-between gap-4 px-6 py-5 sm:px-10 lg:px-14"
		>
			<div>
				<p class="m-0 text-sm font-black tracking-wide uppercase">Sign in to continue</p>
				<p class="m-0 mt-1 text-sm font-medium">We'll return you to the page you requested.</p>
			</div>
			<button
				type="button"
				class="bg-surface-950 text-primary-500 hover:bg-secondary-500 hover:text-surface-50 inline-flex items-center justify-center px-5 py-3 text-xs font-black tracking-wide uppercase transition pointer-coarse:min-h-11 pointer-coarse:min-w-11"
				onclick={() => window.dispatchEvent(new Event('open-login'))}
			>
				Sign in
			</button>
		</section>
	{/if}
	<VolunteerEventsExplorer
		{...explorerProps}
		title="Volunteer."
		description="Browse rides, pop-up shops, workshops, and more. Filter by host, type, and location to find the right place to pitch in."
		showCreateButton={true}
		createButtonHref="/volunteer/new"
	/>

	{#if hasUpcomingEvents}
		<section
			class="bg-tertiary-500 text-surface-950 border-surface-950 flex flex-wrap items-center justify-between gap-4 border-t-[3px] px-6 py-8 sm:px-10 lg:px-14"
			aria-label="Ongoing volunteer opportunities"
		>
			<p class="m-0 text-base font-bold sm:text-lg">
				Looking for ongoing ways to help outside specific event shifts?
			</p>
			<a
				href="/get-involved"
				class="group bg-surface-950 text-primary-500 hover:bg-secondary-500 hover:text-surface-50 inline-flex items-center gap-2 px-6 py-3 text-sm font-black tracking-wide uppercase transition hover:no-underline"
			>
				Visit Get Involved.
				<IconArrowRight class="h-4 w-4 transition group-hover:translate-x-1" />
			</a>
		</section>
	{/if}
</div>
