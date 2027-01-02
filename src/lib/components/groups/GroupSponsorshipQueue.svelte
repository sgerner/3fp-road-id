<script>
	import { tick } from 'svelte';
	import IconCheck from '@lucide/svelte/icons/check';
	import IconExternalLink from '@lucide/svelte/icons/external-link';
	import IconHandshake from '@lucide/svelte/icons/handshake';
	import IconLoader from '@lucide/svelte/icons/loader-circle';
	import IconX from '@lucide/svelte/icons/x';
	import { refreshPageData } from '#lib/client/navigation';

	const MAX_DECISION_NOTE_LENGTH = 1000;

	let {
		groupSlug = '',
		groupName = 'this organization',
		initialRequests = [],
		onRequestsChange = () => {}
	} = $props();

	/** @type {Record<string, any>} */
	let updatedRequestsById = $state({});
	/** @type {Record<string, string>} */
	let declineNotesById = $state({});
	let decliningRequestId = $state('');
	let busyRequestId = $state('');
	let busyDecision = $state('');
	let actionError = $state('');
	let actionNotice = $state('');
	/** @type {HTMLElement | null} */
	let queueSectionEl = $state(null);
	/** @type {HTMLHeadingElement | null} */
	let headingEl = $state(null);

	const requests = $derived(
		(Array.isArray(initialRequests) ? initialRequests : []).map(
			(entry) => updatedRequestsById[entry.id] ?? entry
		)
	);
	const pendingRequests = $derived(requests.filter((item) => item?.status === 'pending'));
	const reviewedRequests = $derived(
		requests
			.filter((item) => item?.status === 'approved' || item?.status === 'declined')
			.slice(0, 5)
	);

	/**
	 * @param {string | null | undefined} isoValue
	 * @param {string} [timezone]
	 */
	function formatWhen(isoValue, timezone = 'UTC') {
		if (!isoValue) return 'Date TBD';
		const date = new Date(isoValue);
		if (Number.isNaN(date.getTime())) return 'Date TBD';
		try {
			return new Intl.DateTimeFormat(undefined, {
				dateStyle: 'medium',
				timeStyle: 'short',
				timeZone: timezone || 'UTC'
			}).format(date);
		} catch {
			return date.toLocaleString();
		}
	}

	/**
	 * @param {string} requestId
	 * @param {string} value
	 */
	function updateDeclineNote(requestId, value) {
		declineNotesById = {
			...declineNotesById,
			[requestId]: String(value ?? '').slice(0, MAX_DECISION_NOTE_LENGTH)
		};
	}

	/**
	 * @param {Record<string, any>} requestItem
	 * @param {'approve' | 'decline'} action
	 */
	async function handleDecision(requestItem, action) {
		if (!requestItem?.id || !groupSlug || busyRequestId) return;
		const decidedIndex = pendingRequests.findIndex((item) => item?.id === requestItem.id);
		busyRequestId = requestItem.id;
		busyDecision = action;
		actionError = '';
		actionNotice = '';
		let decisionSucceeded = false;

		const decisionNote =
			action === 'decline'
				? String(declineNotesById[requestItem.id] ?? '')
						.trim()
						.slice(0, MAX_DECISION_NOTE_LENGTH)
				: '';

		try {
			const response = await fetch(
				`/api/groups/${encodeURIComponent(groupSlug)}/sponsorship-requests/${encodeURIComponent(requestItem.id)}`,
				{
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ action, decisionNote })
				}
			);
			const result = await response.json().catch(() => ({}));
			if (!response.ok) {
				throw new Error(result?.error || `Unable to ${action} sponsorship request.`);
			}

			const updated = result.data ?? {
				...requestItem,
				status: action === 'approve' ? 'approved' : 'declined',
				decisionNote,
				reviewedAt: new Date().toISOString()
			};
			updatedRequestsById = {
				...updatedRequestsById,
				[requestItem.id]: updated
			};
			decliningRequestId = '';
			decisionSucceeded = true;
			onRequestsChange(requests.map((entry) => (entry.id === requestItem.id ? updated : entry)));

			actionNotice =
				action === 'approve'
					? `Approved "${requestItem.eventTitle}". ${groupName} is now linked on the public event page.`
					: `Declined "${requestItem.eventTitle}". The event remains under personal hosting.`;

			try {
				await refreshPageData();
			} catch (refreshErr) {
				console.warn('Unable to refresh page data after sponsorship review', refreshErr);
			}
		} catch (error) {
			actionError =
				error instanceof Error ? error.message : `Unable to ${action} sponsorship request.`;
		} finally {
			busyRequestId = '';
			busyDecision = '';
		}

		if (decisionSucceeded) {
			await tick();
			const activeEl =
				typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
					? document.activeElement
					: null;
			if (!activeEl || activeEl === document.body || !activeEl.isConnected) {
				const approveButtons = Array.from(
					queueSectionEl?.querySelectorAll('button[data-sponsorship-approve]:not(:disabled)') ?? []
				);
				if (approveButtons.length > 0) {
					const nextIndex = Math.max(
						0,
						Math.min(decidedIndex < 0 ? 0 : decidedIndex, approveButtons.length - 1)
					);
					const target = approveButtons[nextIndex];
					if (target instanceof HTMLElement) {
						target.focus({ preventScroll: true });
					}
				} else if (headingEl instanceof HTMLElement && headingEl.isConnected) {
					headingEl.focus({ preventScroll: true });
				}
			}
		}
	}
</script>

{#if pendingRequests.length > 0 || reviewedRequests.length > 0 || actionNotice || actionError}
	<section
		bind:this={queueSectionEl}
		id="sponsorship-requests"
		aria-labelledby="sponsorship-requests-heading"
		class="bg-surface-900 border-y-2 {pendingRequests.length > 0
			? 'border-warning-500'
			: 'border-surface-800'}"
	>
		<div class="flex flex-col justify-between gap-3 px-4 py-4 sm:flex-row sm:items-center sm:px-5">
			<div class="flex items-start gap-3">
				<div
					class="flex h-10 w-10 shrink-0 items-center justify-center {pendingRequests.length > 0
						? 'bg-warning-500 text-surface-950'
						: 'bg-surface-800 text-surface-200'}"
				>
					<IconHandshake class="h-5 w-5" />
				</div>
				<div class="min-w-0 space-y-0.5">
					<div class="flex flex-wrap items-center gap-2">
						<h2
							bind:this={headingEl}
							id="sponsorship-requests-heading"
							tabindex="-1"
							class="text-surface-50! text-base font-black uppercase"
						>
							Event Sponsorship Requests
						</h2>
						{#if pendingRequests.length > 0}
							<span
								class="bg-warning-500 text-surface-950 rounded-none px-2 py-0.5 text-xs font-black uppercase tabular-nums"
							>
								{pendingRequests.length} Pending
							</span>
						{/if}
					</div>
					<p class="text-surface-300 text-xs leading-relaxed">
						{#if pendingRequests.length > 0}
							Approve legitimate partner events to link {groupName} on their public page in one click,
							or decline with an optional note for the organizer.
						{:else}
							Recent sponsorship decisions for {groupName}.
						{/if}
					</p>
				</div>
			</div>
		</div>

		{#if actionNotice}
			<div
				class="bg-success-500 text-surface-950 border-surface-800 border-t px-4 py-3 text-xs font-semibold"
				role="status"
			>
				{actionNotice}
			</div>
		{/if}

		{#if actionError}
			<div
				class="bg-error-500 text-surface-950 border-surface-800 border-t px-4 py-3 text-xs font-semibold"
				role="alert"
			>
				{actionError}
			</div>
		{/if}

		{#if pendingRequests.length > 0}
			<div class="border-surface-800 divide-surface-800 divide-y border-t">
				{#each pendingRequests as req (req.id)}
					{@const isBusy = busyRequestId === req.id}
					{@const isDeclining = decliningRequestId === req.id}
					{@const declineNote = declineNotesById[req.id] ?? ''}
					<div class="bg-surface-950 space-y-3 px-4 py-4 sm:px-5">
						<div class="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
							<div class="min-w-0 flex-1 space-y-2">
								<div class="flex flex-wrap items-center gap-2">
									<span
										class="rounded-none px-2 py-0.5 text-[0.68rem] font-black tracking-wider uppercase {req.eventType ===
										'ride'
											? 'bg-primary-500 text-surface-950'
											: 'bg-tertiary-500 text-surface-950'}"
									>
										{req.eventType === 'ride' ? 'Ride' : 'Volunteer'}
									</span>
									{#if !req.eventStatus || req.eventStatus === 'draft'}
										<span
											class="border-warning-500 bg-surface-900 text-warning-400 rounded-none border px-2 py-0.5 text-[0.68rem] font-black tracking-wider uppercase"
										>
											Draft
										</span>
									{/if}
									{#if req.eventPublicPath}
										<a
											href={req.eventPublicPath}
											target="_blank"
											rel="noreferrer"
											class="text-surface-50 hover:text-primary-500 inline-flex items-center gap-1.5 text-sm font-bold underline-offset-2 hover:underline"
										>
											<span>{req.eventTitle}</span>
											<IconExternalLink class="h-3.5 w-3.5 shrink-0" />
										</a>
									{:else}
										<span class="text-surface-50 text-sm font-bold">{req.eventTitle}</span>
									{/if}
								</div>

								<p class="text-surface-300 text-xs">
									<strong>When:</strong>
									{formatWhen(req.eventStartsAt, req.eventTimezone)} ·
									<strong>Requested by:</strong>
									{req.requesterName}
								</p>

								{#if req.message}
									<div
										class="border-secondary-500 text-surface-200 border-l-4 pl-3 text-xs leading-relaxed"
									>
										&ldquo;{req.message}&rdquo;
									</div>
								{/if}
							</div>

							<div class="flex shrink-0 flex-wrap items-center gap-2">
								<button
									type="button"
									data-sponsorship-approve={req.id}
									class="bg-success-500 text-surface-950 hover:bg-primary-500 inline-flex min-h-11 items-center gap-1.5 rounded-none px-4 py-2 text-xs font-black tracking-wide uppercase transition-colors disabled:opacity-60"
									disabled={Boolean(busyRequestId)}
									onclick={() => handleDecision(req, 'approve')}
								>
									{#if isBusy && busyDecision === 'approve'}
										<IconLoader class="h-3.5 w-3.5 motion-safe:animate-spin" />
										<span>Approving…</span>
									{:else}
										<IconCheck class="h-3.5 w-3.5" />
										<span>Approve &amp; link event</span>
									{/if}
								</button>
								<button
									type="button"
									aria-expanded={isDeclining}
									class="border-surface-500 text-surface-100 hover:border-error-500 hover:text-error-400 inline-flex min-h-11 items-center gap-1.5 rounded-none border-2 px-4 py-2 text-xs font-bold tracking-wide uppercase transition-colors disabled:opacity-60"
									disabled={Boolean(busyRequestId)}
									onclick={() => {
										actionError = '';
										decliningRequestId = isDeclining ? '' : req.id;
									}}
								>
									<IconX class="h-3.5 w-3.5" />
									<span>{isDeclining ? 'Cancel' : 'Decline'}</span>
								</button>
							</div>
						</div>

						{#if isDeclining}
							<div class="border-surface-800 space-y-2.5 border-t pt-3">
								<div class="flex items-center justify-between gap-2">
									<label
										class="text-surface-200 text-xs font-bold tracking-[0.14em] uppercase"
										for="decline-note-{req.id}"
									>
										Note for organizer (optional)
									</label>
									<span class="text-surface-300 text-xs tabular-nums">
										{declineNote.length}/{MAX_DECISION_NOTE_LENGTH}
									</span>
								</div>
								<textarea
									id="decline-note-{req.id}"
									rows="2"
									maxlength={MAX_DECISION_NOTE_LENGTH}
									class="border-surface-500 bg-surface-950 text-surface-50 placeholder:text-surface-400 focus:border-primary-500 focus-visible:outline-primary-500 w-full rounded-none border-2 px-3 py-2 text-xs focus:ring-0 focus-visible:outline-2 focus-visible:outline-offset-2"
									placeholder="Share context so the organizer knows why this request was declined…"
									value={declineNote}
									oninput={(event) => updateDeclineNote(req.id, event.currentTarget.value)}
								></textarea>
								<div class="flex flex-wrap items-center gap-2">
									<button
										type="button"
										class="bg-error-500 text-surface-950 hover:bg-surface-50 inline-flex min-h-11 items-center gap-1.5 rounded-none px-4 py-2 text-xs font-black tracking-wide uppercase transition-colors disabled:opacity-60"
										disabled={Boolean(busyRequestId)}
										onclick={() => handleDecision(req, 'decline')}
									>
										{#if isBusy && busyDecision === 'decline'}
											<IconLoader class="h-3.5 w-3.5 motion-safe:animate-spin" />
											<span>Declining…</span>
										{:else}
											<IconX class="h-3.5 w-3.5" />
											<span>Confirm decline</span>
										{/if}
									</button>
								</div>
							</div>
						{/if}
					</div>
				{/each}
			</div>
		{/if}

		{#if reviewedRequests.length > 0}
			<div class="border-surface-800 bg-surface-950 border-t px-4 py-3 sm:px-5">
				<p class="text-surface-300 mb-2 text-[0.68rem] font-bold tracking-wider uppercase">
					Recent Decisions
				</p>
				<div class="divide-surface-800 divide-y">
					{#each reviewedRequests as item (item.id)}
						<div class="space-y-1 py-2 text-xs">
							<div class="flex flex-wrap items-center justify-between gap-2">
								<div class="flex flex-wrap items-center gap-2">
									<span
										aria-hidden="true"
										class="inline-block h-2.5 w-2.5 shrink-0 {item.status === 'approved'
											? 'bg-success-500'
											: 'bg-error-500'}"
									></span>
									<span class="text-surface-200 text-[0.68rem] font-black uppercase">
										{item.status}
									</span>
									{#if item.eventPublicPath}
										<a
											href={item.eventPublicPath}
											target="_blank"
											rel="noreferrer"
											class="text-surface-100 hover:text-primary-500 font-semibold hover:underline"
										>
											{item.eventTitle}
										</a>
									{:else}
										<span class="text-surface-100 font-semibold">{item.eventTitle}</span>
									{/if}
									<span class="text-surface-300">· {item.requesterName}</span>
								</div>
								<span class="text-surface-300 tabular-nums">
									{formatWhen(item.reviewedAt || item.updatedAt, item.eventTimezone)}
								</span>
							</div>
							{#if item.decisionNote}
								<p class="text-surface-300 m-0 pl-4.5">Note: {item.decisionNote}</p>
							{/if}
						</div>
					{/each}
				</div>
			</div>
		{/if}
	</section>
{/if}
