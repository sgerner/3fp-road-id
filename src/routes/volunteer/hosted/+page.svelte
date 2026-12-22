<script>
	import { onDestroy, tick } from 'svelte';
	import IconArrowRight from '@lucide/svelte/icons/arrow-right';
	import IconCalendar from '@lucide/svelte/icons/calendar';
	import IconClipboardList from '@lucide/svelte/icons/clipboard-list';
	import IconCopyPlus from '@lucide/svelte/icons/copy-plus';
	import IconLoader from '@lucide/svelte/icons/loader-circle';
	import IconPlus from '@lucide/svelte/icons/plus';
	import IconSquarePen from '@lucide/svelte/icons/square-pen';
	import IconTrash from '@lucide/svelte/icons/trash';
	import { deleteVolunteerEvent } from '#lib/services/volunteers';
	import {
		acquireDocumentScrollLock,
		isDialogBackdropClick,
		restoreDialogFocus
	} from '#lib/components/ui/modalDialog.js';
	import { toaster } from '../../toaster-svelte';

	const { data } = $props();

	/** @type {string[]} */
	let deletedEventIds = $state([]);
	let activeTab = $state(/** @type {'upcoming' | 'drafts' | 'past'} */ ('upcoming'));
	/** @type {HTMLDialogElement | null} */
	let deleteDialogEl = $state(null);
	/** @type {HTMLButtonElement | null} */
	let cancelDeleteBtnEl = $state(null);
	/** @type {Record<string, any> | null} */
	let pendingDeleteEvent = $state(null);
	let deletingId = $state('');
	let deleteError = $state('');
	/** @type {(() => void) | null} */
	let releaseDeleteScrollLock = null;
	/** @type {HTMLElement | null} */
	let deleteReturnFocusEl = null;
	let deleteReturnIndex = -1;
	let deleteFocusRestorePending = false;

	const hostedEvents = $derived(
		(data?.hostedEvents ?? []).filter(
			(event) => event && !deletedEventIds.includes(String(event.id))
		)
	);

	const dateFormatter = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
	const timeFormatter = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' });
	const currentTime = new Date();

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

	function isDraftEvent(event) {
		return (event?.status ?? '').toLowerCase() === 'draft';
	}

	function isCancelledEvent(event) {
		const status = (event?.status ?? '').toLowerCase();
		return status === 'cancelled' || status === 'canceled';
	}

	function isEndedEvent(event, now = currentTime) {
		const end = parseDate(event?.event_end) ?? parseDate(event?.event_start);
		return Boolean(end && end < now);
	}

	function statusTag(event) {
		if (isDraftEvent(event)) {
			return {
				label: 'Draft',
				cls: 'bg-warning-500 text-surface-950'
			};
		}
		if (isCancelledEvent(event)) {
			return {
				label: 'Cancelled',
				cls: 'bg-error-500 text-surface-950'
			};
		}
		if (isEndedEvent(event)) {
			return {
				label: 'Past',
				cls: 'border border-surface-500 bg-surface-900 text-surface-200'
			};
		}
		if ((event?.status ?? '').toLowerCase() === 'published') {
			return {
				label: 'Published',
				cls: 'bg-success-500 text-surface-950'
			};
		}
		return {
			label: event?.status ?? 'Unknown',
			cls: 'bg-surface-800 text-surface-50'
		};
	}

	const upcomingHostedEvents = $derived(
		hostedEvents
			.filter((event) => !isDraftEvent(event) && !isCancelledEvent(event) && !isEndedEvent(event))
			.sort((a, b) => {
				const aStart = parseDate(a?.event_start)?.getTime() ?? Infinity;
				const bStart = parseDate(b?.event_start)?.getTime() ?? Infinity;
				return aStart - bStart;
			})
	);

	const draftHostedEvents = $derived(hostedEvents.filter((event) => isDraftEvent(event)));

	const pastAndCancelledHostedEvents = $derived(
		hostedEvents
			.filter((event) => !isDraftEvent(event) && (isCancelledEvent(event) || isEndedEvent(event)))
			.sort((a, b) => {
				const aStart = parseDate(a?.event_start)?.getTime() ?? 0;
				const bStart = parseDate(b?.event_start)?.getTime() ?? 0;
				return bStart - aStart;
			})
	);

	const statusTabs = $derived([
		{
			key: /** @type {const} */ ('upcoming'),
			label: 'Upcoming',
			count: upcomingHostedEvents.length
		},
		{ key: /** @type {const} */ ('drafts'), label: 'Drafts', count: draftHostedEvents.length },
		{
			key: /** @type {const} */ ('past'),
			label: 'Past & Cancelled',
			count: pastAndCancelledHostedEvents.length
		}
	]);

	const visibleEvents = $derived(
		activeTab === 'drafts'
			? draftHostedEvents
			: activeTab === 'past'
				? pastAndCancelledHostedEvents
				: upcomingHostedEvents
	);

	function lockDeleteDialogScroll() {
		if (!releaseDeleteScrollLock) {
			releaseDeleteScrollLock = acquireDocumentScrollLock();
		}
	}

	function unlockDeleteDialogScroll() {
		releaseDeleteScrollLock?.();
		releaseDeleteScrollLock = null;
	}

	onDestroy(() => {
		unlockDeleteDialogScroll();
	});

	function openDeleteDialog(event) {
		if (!event?.id || !deleteDialogEl) return;
		deleteReturnFocusEl =
			typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
				? document.activeElement
				: null;
		deleteReturnIndex = draftHostedEvents.findIndex((item) => String(item.id) === String(event.id));
		deleteFocusRestorePending = true;
		pendingDeleteEvent = event;
		deleteError = '';
		lockDeleteDialogScroll();
		try {
			deleteDialogEl.showModal();
		} catch (error) {
			deleteFocusRestorePending = false;
			unlockDeleteDialogScroll();
			throw error;
		}
		if (!deleteDialogEl.open) {
			deleteFocusRestorePending = false;
			unlockDeleteDialogScroll();
			return;
		}
		void tick().then(() => {
			cancelDeleteBtnEl?.focus?.({ preventScroll: true });
		});
	}

	function restoreDeleteDialogFocus() {
		if (!deleteFocusRestorePending) return;
		deleteFocusRestorePending = false;
		const triggerEl = deleteReturnFocusEl;
		const deletedIdx = deleteReturnIndex;
		deleteReturnFocusEl = null;
		deleteReturnIndex = -1;
		void tick().then(() => {
			restoreDialogFocus(triggerEl, [
				() => {
					if (typeof document === 'undefined') return null;
					const buttons = Array.from(document.querySelectorAll('[data-draft-delete-btn]'));
					if (!buttons.length) return null;
					const idx = Math.min(Math.max(deletedIdx, 0), buttons.length - 1);
					return /** @type {HTMLElement} */ (buttons[idx]);
				},
				'#hosted-tab-drafts',
				'a[href="/volunteer/new"]'
			]);
		});
	}

	function closeDeleteDialog() {
		if (deletingId) return;
		deleteDialogEl?.close();
		unlockDeleteDialogScroll();
		restoreDeleteDialogFocus();
	}

	/**
	 * @param {Event} event
	 */
	function handleDeleteDialogCancel(event) {
		event.preventDefault();
		event.stopPropagation();
		closeDeleteDialog();
	}

	/**
	 * @param {KeyboardEvent} event
	 */
	function handleDeleteDialogKeydown(event) {
		if (event.key === 'Escape') {
			event.preventDefault();
			event.stopPropagation();
			closeDeleteDialog();
		}
	}

	/**
	 * @param {MouseEvent} event
	 */
	function handleDeleteDialogClick(event) {
		if (isDialogBackdropClick(event)) {
			event.stopPropagation();
			closeDeleteDialog();
		}
	}

	function handleDialogClose() {
		unlockDeleteDialogScroll();
		if (!deletingId) {
			pendingDeleteEvent = null;
			deleteError = '';
		}
		restoreDeleteDialogFocus();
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
			unlockDeleteDialogScroll();
			pendingDeleteEvent = null;
			restoreDeleteDialogFocus();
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

<div
	class="bg-surface-950 text-surface-50 -m-4 flex min-h-[calc(100dvh-var(--app-header-height))] flex-col overflow-hidden"
>
	<!-- COMPACT SECONDARY HERO -->
	<header class="bg-surface-950 border-surface-800 border-b-2">
		<div
			class="border-primary-500 flex flex-col justify-between gap-6 border-l-4 px-6 py-8 sm:px-10 lg:flex-row lg:items-end lg:px-14 lg:py-10"
		>
			<div class="flex flex-col gap-3">
				<p
					class="text-primary-500 m-0 flex items-center gap-3 text-xs font-bold tracking-[0.22em] uppercase"
				>
					<span class="bg-tertiary-500 h-2.5 w-2.5" aria-hidden="true"></span>
					<span>Host Tools</span>
				</p>
				<h1
					class="text-surface-50! m-0 text-3xl leading-[0.94] font-black tracking-[-0.03em] uppercase italic sm:text-5xl"
				>
					Hosted Volunteer Events
				</h1>
				<p class="text-surface-300 m-0 max-w-xl text-base leading-snug font-medium">
					View and manage every volunteer event you host or oversee.
				</p>
			</div>

			<a
				href="/volunteer/new"
				class="bg-primary-500 text-surface-950 hover:bg-secondary-500 hover:text-surface-50 inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-2 self-start px-6 py-3 text-xs font-black tracking-wide uppercase hover:no-underline motion-safe:transition lg:self-end"
			>
				<IconPlus class="h-4 w-4" />
				<span>Create Event</span>
			</a>
		</div>
	</header>

	<section
		class="flex flex-1 flex-col gap-8 px-6 py-10 sm:px-10 lg:px-14 lg:py-12"
		aria-labelledby="hosted-events-list-heading"
	>
		<h2 id="hosted-events-list-heading" class="sr-only">Hosted event roster by status</h2>

		{#if hostedEvents.length === 0}
			<div class="border-surface-50 flex flex-col gap-5 border-t-2 py-10">
				<p class="text-tertiary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
					Organizer workspace
				</p>
				<h3
					class="text-surface-50! m-0 text-3xl leading-none font-black uppercase italic sm:text-4xl"
				>
					No hosted events yet
				</h3>
				<p class="text-surface-300 m-0 max-w-xl text-base leading-relaxed">
					Create a volunteer event to start collecting signups and managing shifts.
				</p>
				<div>
					<a
						href="/volunteer/new"
						class="group bg-primary-500 text-surface-950 hover:bg-secondary-500 hover:text-surface-50 inline-flex min-h-11 items-center gap-2 px-6 py-3 text-xs font-black tracking-wide uppercase hover:no-underline motion-safe:transition"
					>
						<IconPlus class="h-4 w-4" />
						<span>Create Event</span>
						<IconArrowRight
							class="h-4 w-4 motion-safe:transition motion-safe:group-hover:translate-x-1"
						/>
					</a>
				</div>
			</div>
		{:else}
			<!-- CLIENT STATUS TABS -->
			<div
				class="border-surface-800 flex flex-wrap gap-2 border-b-2 sm:gap-6"
				role="group"
				aria-label="Filter hosted events by status"
			>
				{#each statusTabs as tab (tab.key)}
					{@const isActive = activeTab === tab.key}
					<button
						id={`hosted-tab-${tab.key}`}
						type="button"
						aria-pressed={isActive}
						class="-mb-0.5 inline-flex min-h-11 cursor-pointer items-center gap-2.5 border-b-4 px-3 py-3 text-xs font-black tracking-[0.14em] uppercase motion-safe:transition sm:px-4 sm:text-sm {isActive
							? 'border-primary-500 text-primary-500'
							: 'text-surface-300 hover:text-surface-50 border-transparent'}"
						onclick={() => (activeTab = tab.key)}
					>
						<span>{tab.label}</span>
						<span
							class="px-2 py-0.5 text-xs font-black tabular-nums {isActive
								? 'bg-primary-500 text-surface-950'
								: 'bg-surface-800 text-surface-200'}"
						>
							{tab.count}
						</span>
					</button>
				{/each}
			</div>

			{#if visibleEvents.length === 0}
				<div class="border-surface-800 flex flex-col gap-3 border-t py-8">
					<h3 class="text-surface-50! m-0 text-2xl font-black uppercase italic">
						{#if activeTab === 'drafts'}
							No draft events
						{:else if activeTab === 'past'}
							No past or cancelled events
						{:else}
							No upcoming hosted events
						{/if}
					</h3>
					<p class="text-surface-300 m-0 max-w-xl text-sm leading-relaxed">
						{#if activeTab === 'drafts'}
							Unpublished event drafts you save will appear here until you publish or delete them.
						{:else if activeTab === 'past'}
							Completed and cancelled volunteer events will appear here for reference or cloning.
						{:else if draftHostedEvents.length > 0}
							You have {draftHostedEvents.length} unpublished draft{draftHostedEvents.length === 1
								? ''
								: 's'} ready to finish in the Drafts tab.
						{:else}
							Start a new volunteer event or clone a previous setup when you are ready to schedule
							shifts.
						{/if}
					</p>
				</div>
			{:else}
				<ul class="border-surface-50 divide-surface-800 m-0 list-none divide-y border-t-2 p-0">
					{#each visibleEvents as event, i (event.id)}
						{@const badge = statusTag(event)}
						{@const draft = isDraftEvent(event)}
						{@const cancelled = isCancelledEvent(event)}
						<li class="flex flex-col gap-5 py-6 lg:flex-row lg:items-start lg:justify-between">
							<div class="flex min-w-0 flex-1 gap-4 sm:gap-6">
								<span
									class="text-tertiary-500 w-9 shrink-0 text-2xl leading-none font-black italic tabular-nums sm:w-12 sm:text-3xl"
								>
									{String(i + 1).padStart(2, '0')}
								</span>

								<div class="flex min-w-0 flex-1 flex-col gap-2.5">
									<div class="flex flex-wrap items-center gap-2">
										<span
											class="{badge.cls} px-2.5 py-1 text-xs font-black tracking-[0.14em] uppercase"
										>
											{badge.label}
										</span>
										{#if event.hostGroup?.name}
											<span
												class="bg-secondary-500 text-surface-50 px-2.5 py-1 text-xs font-black tracking-[0.14em] uppercase"
											>
												{event.hostGroup.name}
											</span>
										{/if}
									</div>

									<a
										href={draft ? `/volunteer/${event.slug}/edit` : `/volunteer/${event.slug}`}
										class="text-surface-50 hover:text-primary-500 block min-w-0 text-xl leading-tight font-black wrap-anywhere uppercase italic hover:no-underline motion-safe:transition sm:text-2xl"
									>
										{event.title}
									</a>

									<div
										class="text-surface-300 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs font-bold tracking-wide uppercase"
									>
										<span class="text-primary-500 inline-flex items-center gap-1.5">
											<IconCalendar class="h-4 w-4 shrink-0" />
											{eventDateRange(event)}
										</span>
										{#if eventTimeRange(event)}
											<span>{eventTimeRange(event)}</span>
										{/if}
									</div>
								</div>
							</div>

							<div
								class="flex shrink-0 flex-wrap items-center gap-2.5 pl-13 sm:pl-18 lg:justify-end lg:pl-0"
							>
								{#if draft}
									<a
										class="bg-primary-500 text-surface-950 hover:bg-surface-50 inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 px-5 py-2.5 text-xs font-black tracking-wide uppercase hover:no-underline motion-safe:transition"
										href={`/volunteer/${event.slug}/edit`}
									>
										<IconSquarePen class="h-4 w-4" />
										<span>Edit</span>
									</a>
									<a
										class="border-surface-500 text-surface-50 hover:border-primary-500 hover:text-primary-500 inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 border-2 px-4 py-2 text-xs font-black tracking-wide uppercase hover:no-underline motion-safe:transition"
										href={`/volunteer/new?clone=${encodeURIComponent(event.slug || event.id)}`}
									>
										<IconCopyPlus class="h-4 w-4" />
										<span>Clone</span>
									</a>
									<button
										type="button"
										data-draft-delete-btn
										class="border-error-500 text-surface-50 hover:bg-error-500 hover:text-surface-950 inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 border-2 px-4 py-2 text-xs font-black tracking-wide uppercase motion-safe:transition"
										aria-label={`Delete draft ${event.title || 'Untitled event'}`}
										onclick={() => openDeleteDialog(event)}
									>
										<IconTrash class="h-4 w-4" />
										<span>Delete</span>
									</button>
								{:else if activeTab === 'upcoming'}
									<a
										class="bg-primary-500 text-surface-950 hover:bg-surface-50 inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 px-5 py-2.5 text-xs font-black tracking-wide uppercase hover:no-underline motion-safe:transition"
										href={`/volunteer/${event.slug}/manage`}
									>
										<IconClipboardList class="h-4 w-4" />
										<span>Manage</span>
									</a>
									<a
										class="border-surface-500 text-surface-50 hover:border-primary-500 hover:text-primary-500 inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 border-2 px-4 py-2 text-xs font-black tracking-wide uppercase hover:no-underline motion-safe:transition"
										href={`/volunteer/${event.slug}/edit`}
									>
										<IconSquarePen class="h-4 w-4" />
										<span>Edit</span>
									</a>
									<a
										class="border-surface-500 text-surface-50 hover:border-primary-500 hover:text-primary-500 inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 border-2 px-4 py-2 text-xs font-black tracking-wide uppercase hover:no-underline motion-safe:transition"
										href={`/volunteer/${event.slug}`}
									>
										<span>View</span>
									</a>
									<a
										class="border-surface-500 text-surface-50 hover:border-primary-500 hover:text-primary-500 inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 border-2 px-4 py-2 text-xs font-black tracking-wide uppercase hover:no-underline motion-safe:transition"
										href={`/volunteer/new?clone=${encodeURIComponent(event.slug || event.id)}`}
									>
										<IconCopyPlus class="h-4 w-4" />
										<span>Clone</span>
									</a>
								{:else}
									<a
										class="bg-primary-500 text-surface-950 hover:bg-surface-50 inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 px-5 py-2.5 text-xs font-black tracking-wide uppercase hover:no-underline motion-safe:transition"
										href={`/volunteer/new?clone=${encodeURIComponent(event.slug || event.id)}`}
									>
										<IconCopyPlus class="h-4 w-4" />
										<span>Clone</span>
									</a>
									<a
										class="border-surface-500 text-surface-50 hover:border-primary-500 hover:text-primary-500 inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 border-2 px-4 py-2 text-xs font-black tracking-wide uppercase hover:no-underline motion-safe:transition"
										href={`/volunteer/${event.slug}/manage`}
									>
										<IconClipboardList class="h-4 w-4" />
										<span>Manage</span>
									</a>
									{#if cancelled}
										<a
											class="border-surface-500 text-surface-50 hover:border-primary-500 hover:text-primary-500 inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 border-2 px-4 py-2 text-xs font-black tracking-wide uppercase hover:no-underline motion-safe:transition"
											href={`/volunteer/${event.slug}/edit`}
										>
											<IconSquarePen class="h-4 w-4" />
											<span>Edit</span>
										</a>
									{/if}
									<a
										class="border-surface-500 text-surface-50 hover:border-primary-500 hover:text-primary-500 inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 border-2 px-4 py-2 text-xs font-black tracking-wide uppercase hover:no-underline motion-safe:transition"
										href={`/volunteer/${event.slug}`}
									>
										<span>View</span>
									</a>
								{/if}
							</div>
						</li>
					{/each}
				</ul>
			{/if}
		{/if}
	</section>

	<dialog
		bind:this={deleteDialogEl}
		oncancel={handleDeleteDialogCancel}
		onclose={handleDialogClose}
		onkeydown={handleDeleteDialogKeydown}
		onclick={handleDeleteDialogClick}
		aria-labelledby="delete-draft-dialog-title"
		aria-describedby="delete-draft-dialog-desc"
		class="bg-surface-900 text-surface-50 border-primary-500 backdrop:bg-surface-950/80 m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-lg flex-col gap-5 overflow-y-auto overscroll-contain border-2 border-t-4 p-6 open:flex"
	>
		<div class="flex flex-col gap-2">
			<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
				Confirm draft deletion
			</p>
			<h2
				id="delete-draft-dialog-title"
				class="text-surface-50! m-0 text-2xl font-black uppercase italic"
			>
				Delete draft event?
			</h2>
			<p id="delete-draft-dialog-desc" class="text-surface-300 m-0 text-sm leading-relaxed">
				Permanently delete <strong class="text-surface-50"
					>{pendingDeleteEvent?.title || 'Untitled event'}</strong
				>? Any draft roles, shifts, signup questions, and scheduled reminder templates will also be
				removed. This action cannot be undone.
			</p>
		</div>

		{#if deleteError}
			<p
				role="alert"
				class="border-error-500 bg-error-500 text-surface-950 m-0 border p-3 text-sm font-semibold"
			>
				{deleteError}
			</p>
		{/if}

		<div class="flex flex-wrap items-center justify-end gap-3">
			<button
				bind:this={cancelDeleteBtnEl}
				type="button"
				class="border-surface-500 text-surface-50 hover:border-primary-500 hover:text-primary-500 inline-flex min-h-11 min-w-11 items-center justify-center border-2 px-5 py-2.5 text-xs font-black tracking-[0.14em] uppercase motion-safe:transition"
				onclick={closeDeleteDialog}
				disabled={Boolean(deletingId)}
			>
				Cancel
			</button>
			<button
				type="button"
				class="bg-error-500 text-surface-950 hover:bg-error-400 inline-flex min-h-11 min-w-11 items-center justify-center gap-2 px-5 py-2.5 text-xs font-black tracking-[0.14em] uppercase motion-safe:transition"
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
</div>
