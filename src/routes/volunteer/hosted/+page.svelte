<script>
	import IconCalendar from '@lucide/svelte/icons/calendar';
	import IconClipboardList from '@lucide/svelte/icons/clipboard-list';
	import IconCopyPlus from '@lucide/svelte/icons/copy-plus';
	import IconLoader from '@lucide/svelte/icons/loader-circle';
	import IconPlus from '@lucide/svelte/icons/plus';
	import IconSquarePen from '@lucide/svelte/icons/square-pen';
	import IconTrash from '@lucide/svelte/icons/trash';
	import { deleteVolunteerEvent } from '#lib/services/volunteers';
	import { toaster } from '../../toaster-svelte';

	const { data } = $props();

	/** @type {string[]} */
	let deletedEventIds = $state([]);
	/** @type {HTMLDialogElement | null} */
	let deleteDialogEl = $state(null);
	/** @type {Record<string, any> | null} */
	let pendingDeleteEvent = $state(null);
	let deletingId = $state('');
	let deleteError = $state('');

	const hostedEvents = $derived(
		(data?.hostedEvents ?? []).filter(
			(event) => event && !deletedEventIds.includes(String(event.id))
		)
	);

	const dateFormatter = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
	const timeFormatter = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' });

	function parseDate(value) {
		if (!value) return null;
		const parsed = new Date(value);
		return Number.isNaN(parsed.getTime()) ? null : parsed;
	}

	function eventDateRange(event) {
		const start = parseDate(event?.event_start);
		const end = parseDate(event?.event_end);
		if (!start) return 'Date to be announced';
		if (!end || start.toDateString() === end.toDateString()) return dateFormatter.format(start);
		return `${dateFormatter.format(start)} → ${dateFormatter.format(end)}`;
	}

	function eventTimeRange(event) {
		const start = parseDate(event?.event_start);
		const end = parseDate(event?.event_end);
		if (!start) return '';
		if (!end || start.toDateString() !== end.toDateString()) return timeFormatter.format(start);
		return `${timeFormatter.format(start)} – ${timeFormatter.format(end)}`;
	}

	function statusPreset(status) {
		switch ((status ?? '').toLowerCase()) {
			case 'published':
				return 'chip preset-tonal-success rounded-none';
			case 'draft':
				return 'chip preset-tonal-warning rounded-none';
			case 'cancelled':
				return 'chip preset-tonal-error rounded-none';
			default:
				return 'chip preset-tonal-surface rounded-none';
		}
	}

	function isDraftEvent(event) {
		return (event?.status ?? '').toLowerCase() === 'draft';
	}

	function openDeleteDialog(event) {
		if (!event?.id) return;
		pendingDeleteEvent = event;
		deleteError = '';
		deleteDialogEl?.showModal();
	}

	function closeDeleteDialog() {
		if (deletingId) return;
		deleteDialogEl?.close();
	}

	function handleDialogClose() {
		if (!deletingId) {
			pendingDeleteEvent = null;
			deleteError = '';
		}
	}

	async function confirmDeleteDraft() {
		if (!pendingDeleteEvent?.id || deletingId) return;
		const target = pendingDeleteEvent;
		deletingId = String(target.id);
		deleteError = '';
		try {
			const res = await deleteVolunteerEvent(target.id);
			const deletedRows = Array.isArray(res?.deleted)
				? res.deleted
				: Array.isArray(res?.data)
					? res.data
					: [];
			if (!deletedRows.length) {
				throw new Error(
					'Unable to delete this draft. Verify you have host permissions and try again.'
				);
			}
			deletedEventIds = [...deletedEventIds, String(target.id)];
			deletingId = '';
			deleteDialogEl?.close();
			pendingDeleteEvent = null;
			toaster.success({ title: `Deleted draft “${target.title || 'Untitled event'}”` });
		} catch (err) {
			deletingId = '';
			deleteError = err?.message || 'Unable to delete draft right now.';
		}
	}
</script>

<svelte:head>
	<title>Hosted Volunteer Events</title>
	<meta name="robots" content="noindex,nofollow" />
</svelte:head>

<section class="mx-auto w-full max-w-5xl space-y-6">
	<header class="space-y-3">
		<div class="flex flex-wrap items-center justify-between gap-3">
			<div class="space-y-1">
				<h1 class="m-0 text-3xl font-bold">Hosted Volunteer Events</h1>
				<p class="text-surface-600-400 text-sm">
					View and manage every volunteer event you host or oversee.
				</p>
			</div>
			<a href="/volunteer/new" class="btn preset-outlined-secondary-500 rounded-none">
				<IconPlus class="h-4 w-4" />
				Create Event
			</a>
		</div>
	</header>

	{#if hostedEvents.length === 0}
		<div class="border-surface-300-700 bg-surface-100-900 border p-6 text-center">
			<h2 class="text-xl font-semibold">No hosted events yet</h2>
			<p class="text-surface-600-400 mt-2 text-sm">
				Create a volunteer event to start collecting signups and managing shifts.
			</p>
		</div>
	{:else}
		<ul class="space-y-3">
			{#each hostedEvents as event (event.id)}
				<li class="border-surface-300-700 bg-surface-100-900 border p-4">
					<div class="flex flex-col gap-4 md:flex-row md:items-start md:justify-between">
						<div class="space-y-2">
							<div class="flex flex-wrap items-center gap-2">
								<span class={statusPreset(event.status)}>
									{event.status ?? 'unknown'}
								</span>
								{#if event.hostGroup?.name}
									<span class="chip preset-tonal-tertiary rounded-none">{event.hostGroup.name}</span
									>
								{/if}
							</div>
							<a
								href={`/volunteer/${event.slug}`}
								class="text-secondary-800-200 text-xl font-semibold hover:underline"
							>
								{event.title}
							</a>
							<div class="text-surface-700-300 flex flex-wrap items-center gap-3 text-sm">
								<span class="inline-flex items-center gap-1.5">
									<IconCalendar class="h-4 w-4" />
									{eventDateRange(event)}
								</span>
								{#if eventTimeRange(event)}
									<span>{eventTimeRange(event)}</span>
								{/if}
							</div>
						</div>
						<div class="flex flex-wrap items-center gap-2 md:justify-end">
							<a
								class="btn btn-sm preset-tonal-surface rounded-none"
								href={`/volunteer/${event.slug}`}
							>
								View
							</a>
							<a
								class="btn btn-sm preset-outlined-primary-500 rounded-none"
								href={`/volunteer/${event.slug}/edit`}
							>
								<IconSquarePen class="h-4 w-4" />
								Edit
							</a>
							<a
								class="btn btn-sm preset-outlined-secondary-500 rounded-none"
								href={`/volunteer/new?clone=${encodeURIComponent(event.slug || event.id)}`}
							>
								<IconCopyPlus class="h-4 w-4" />
								Clone
							</a>
							<a
								class="btn btn-sm preset-tonal-tertiary rounded-none"
								href={`/volunteer/${event.slug}/manage`}
							>
								<IconClipboardList class="h-4 w-4" />
								Manage
							</a>
							{#if isDraftEvent(event)}
								<button
									type="button"
									class="btn btn-sm border-error-500 bg-error-500 text-surface-950 hover:bg-error-400 rounded-none border font-bold"
									aria-label={`Delete draft ${event.title || 'Untitled event'}`}
									onclick={() => openDeleteDialog(event)}
								>
									<IconTrash class="h-4 w-4" />
									Delete
								</button>
							{/if}
						</div>
					</div>
				</li>
			{/each}
		</ul>
	{/if}

	<dialog
		bind:this={deleteDialogEl}
		onclose={handleDialogClose}
		aria-labelledby="delete-draft-dialog-title"
		class="bg-surface-900 text-surface-50 border-primary-500 backdrop:bg-surface-950/80 m-auto w-[calc(100%-2rem)] max-w-lg flex-col gap-5 rounded-none border-2 border-t-4 p-6 open:flex"
	>
		<div class="space-y-2">
			<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
				Confirm draft deletion
			</p>
			<h2 id="delete-draft-dialog-title" class="text-surface-50! m-0 text-2xl font-black uppercase">
				Delete draft event?
			</h2>
			<p class="text-surface-300 m-0 text-sm leading-relaxed">
				Permanently delete <strong class="text-surface-50"
					>{pendingDeleteEvent?.title || 'Untitled event'}</strong
				>? Any draft roles, shifts, signup questions, and scheduled reminder templates will also be
				removed. This action cannot be undone.
			</p>
		</div>

		{#if deleteError}
			<p
				role="alert"
				class="border-error-500 bg-error-500 text-surface-950 m-0 rounded-none border p-3 text-sm font-semibold"
			>
				{deleteError}
			</p>
		{/if}

		<div class="flex flex-wrap items-center justify-end gap-3">
			<button
				type="button"
				class="border-surface-500 text-surface-50 hover:border-primary-500 hover:text-primary-500 min-h-11 rounded-none border-2 px-5 py-2.5 text-xs font-black tracking-[0.14em] uppercase transition"
				onclick={closeDeleteDialog}
				disabled={Boolean(deletingId)}
			>
				Cancel
			</button>
			<button
				type="button"
				class="bg-error-500 text-surface-950 hover:bg-error-400 inline-flex min-h-11 items-center gap-2 rounded-none px-5 py-2.5 text-xs font-black tracking-[0.14em] uppercase transition"
				onclick={confirmDeleteDraft}
				disabled={Boolean(deletingId)}
			>
				{#if deletingId}
					<IconLoader class="h-4 w-4 motion-safe:animate-spin" />
					<span>Deleting…</span>
				{:else}
					<IconTrash class="h-4 w-4" />
					<span>Delete draft</span>
				{/if}
			</button>
		</div>
	</dialog>
</section>
