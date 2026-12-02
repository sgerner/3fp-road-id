<script>
	import IconCheck from '@lucide/svelte/icons/check';
	import IconChevronDown from '@lucide/svelte/icons/chevron-down';
	import IconLoader from '@lucide/svelte/icons/loader-circle';
	import IconSearch from '@lucide/svelte/icons/search';
	import IconX from '@lucide/svelte/icons/x';
	import {
		HOST_GROUP_STATUS,
		filterHostGroups,
		formatHostGroupLocation,
		getHostGroupBadgeMeta,
		getHostGroupStatus
	} from '#lib/groups/hostGroupDirectory';
	import {
		getComboboxAriaState,
		getComboboxStatusMessage,
		shouldCloseComboboxOnFocusOut
	} from '#lib/ui/formControlHelpers';

	let {
		hostGroups = [],
		hostGroupId = '',
		initialHostGroupId = '',
		sponsorshipGroupId = '',
		sponsorshipMessage = '',
		activeSponsorshipRequest = null,
		immediateSponsorshipMode = false,
		eventType = 'ride',
		eventId = '',
		label = 'Host organization (optional)',
		helperText = 'Leave blank to host independently.',
		inputId = 'host-organization-search',
		onHostGroupChange = () => {},
		onSponsorshipChange = () => {},
		onActiveSponsorshipRequestChange = () => {},
		onGroupClaimed = () => {}
	} = $props();

	/** @type {Record<string, boolean>} */
	let claimedIdsOverride = $state({});
	/** @type {Record<string, boolean>} */
	let externalIdsOverride = $state({});
	let searchQuery = $state('');
	let isOpen = $state(false);
	let highlightedIndex = $state(0);
	let pendingClaimGroupId = $state('');
	let claimInFlight = $state(false);
	let claimError = $state('');
	let claimSuccessMessage = $state('');
	let sponsorshipSendInFlight = $state(false);
	let sponsorshipCancelInFlight = $state(false);
	let sponsorshipActionError = $state('');
	let sponsorshipActionSuccess = $state('');
	/** @type {HTMLDivElement | null} */
	let containerEl = $state(null);
	/** @type {HTMLDivElement | null} */
	let comboboxBarEl = $state(null);
	/** @type {number | null} */
	let listboxMaxHeight = $state(null);
	let openUpward = $state(false);

	const listboxId = $derived(`${inputId}-listbox`);

	const directoryGroups = $derived(
		(Array.isArray(hostGroups) ? hostGroups : []).map((group) => {
			const id = String(group?.id ?? '');
			if (claimedIdsOverride[id]) {
				return {
					...group,
					id,
					status: HOST_GROUP_STATUS.MANAGED,
					isClaimed: true,
					canManage: true
				};
			}
			if (externalIdsOverride[id]) {
				return {
					...group,
					id,
					status: HOST_GROUP_STATUS.EXTERNAL,
					isClaimed: true,
					canManage: false
				};
			}
			return {
				...group,
				id,
				status: getHostGroupStatus(group)
			};
		})
	);

	const filteredResult = $derived(filterHostGroups(directoryGroups, searchQuery, { limit: 60 }));
	const visibleGroups = $derived(filteredResult.items);
	const activeOptionId = $derived(
		visibleGroups[highlightedIndex] ? `${inputId}-option-${visibleGroups[highlightedIndex].id}` : ''
	);
	const comboboxAria = $derived(
		getComboboxAriaState({
			open: isOpen,
			optionCount: visibleGroups.length,
			listboxId,
			activeOptionId
		})
	);
	const emptyHostStatusMessage = $derived(
		`No organizations match "${searchQuery}". Clear your search or leave blank for personal hosting.`
	);
	const hostMatchCountMessage = $derived(
		`Showing ${visibleGroups.length} of ${filteredResult.totalMatches.toLocaleString()} matching (${filteredResult.totalGroups.toLocaleString()} total)`
	);
	const hostStatusMessage = $derived(
		getComboboxStatusMessage({
			open: isOpen,
			optionCount: visibleGroups.length,
			emptyMessage: emptyHostStatusMessage,
			matchCountMessage: hostMatchCountMessage
		})
	);

	const attachedGroup = $derived(
		hostGroupId
			? (directoryGroups.find((group) => String(group.id) === String(hostGroupId)) ?? null)
			: null
	);

	const pendingClaimGroup = $derived(
		pendingClaimGroupId
			? (directoryGroups.find((group) => String(group.id) === String(pendingClaimGroupId)) ?? null)
			: null
	);

	const stagedSponsorshipGroup = $derived(
		sponsorshipGroupId
			? (directoryGroups.find((group) => String(group.id) === String(sponsorshipGroupId)) ?? null)
			: null
	);

	const isPreservedCoHostAffiliation = $derived(
		Boolean(
			attachedGroup &&
			initialHostGroupId &&
			String(attachedGroup.id) === String(initialHostGroupId) &&
			getHostGroupStatus(attachedGroup) !== HOST_GROUP_STATUS.MANAGED
		)
	);

	const placeholderText = $derived(
		directoryGroups.length > 0
			? `Search ${directoryGroups.length.toLocaleString()} organizations by name or city…`
			: 'No organizations available'
	);

	/** @param {MouseEvent} event */
	function handleWindowClick(event) {
		if (!isOpen || !containerEl) return;
		if (event.target instanceof Node && !containerEl.contains(event.target)) {
			isOpen = false;
		}
	}

	function updateListboxPlacement() {
		if (typeof window === 'undefined' || !comboboxBarEl) return;
		const anchorRect = comboboxBarEl.getBoundingClientRect();
		const headerEl = document.querySelector('.app-header');
		const headerBottom = headerEl ? Math.max(0, headerEl.getBoundingClientRect().bottom) : 0;
		const actionBarEl = document.getElementById('volunteer-form-action-bar');
		let bottomLimit = window.innerHeight - 12;
		if (actionBarEl) {
			const barRect = actionBarEl.getBoundingClientRect();
			if (barRect.height > 0 && barRect.top < window.innerHeight && barRect.bottom > 0) {
				bottomLimit = Math.min(bottomLimit, barRect.top - 8);
			}
		}
		const preferredCap = window.innerWidth < 640 ? 224 : 320;
		const spaceBelow = bottomLimit - anchorRect.bottom - 4;
		const spaceAbove = anchorRect.top - headerBottom - 12;
		if (spaceBelow < 160 && spaceAbove > spaceBelow) {
			openUpward = true;
			listboxMaxHeight = Math.max(120, Math.min(preferredCap, Math.floor(spaceAbove)));
		} else {
			openUpward = false;
			listboxMaxHeight = Math.max(96, Math.min(preferredCap, Math.floor(spaceBelow)));
		}
	}

	$effect(() => {
		if (!isOpen || typeof window === 'undefined') return;
		updateListboxPlacement();
		const handleViewportUpdate = () => updateListboxPlacement();
		window.addEventListener('resize', handleViewportUpdate, { passive: true });
		window.addEventListener('scroll', handleViewportUpdate, { passive: true });
		return () => {
			window.removeEventListener('resize', handleViewportUpdate);
			window.removeEventListener('scroll', handleViewportUpdate);
		};
	});

	function openDropdown() {
		if (!directoryGroups.length) return;
		updateListboxPlacement();
		isOpen = true;
		highlightedIndex = 0;
	}

	/** @param {Event & { currentTarget: HTMLInputElement }} event */
	function handleSearchInput(event) {
		searchQuery = event.currentTarget.value;
		updateListboxPlacement();
		isOpen = true;
		highlightedIndex = 0;
		claimError = '';
		sponsorshipActionError = '';
	}

	/** @param {number} nextIndex */
	function scrollHighlightedOptionIntoView(nextIndex) {
		if (typeof document === 'undefined') return;
		const group = visibleGroups[nextIndex];
		if (!group) return;
		document
			.getElementById(`${inputId}-option-${group.id}`)
			?.scrollIntoView?.({ block: 'nearest' });
	}

	/** @param {FocusEvent & { currentTarget: HTMLElement }} event */
	function handleComboboxFocusOut(event) {
		if (shouldCloseComboboxOnFocusOut(event.currentTarget, event.relatedTarget)) {
			isOpen = false;
		}
	}

	/** @param {KeyboardEvent} event */
	function handleKeydown(event) {
		if (event.key === 'Tab') {
			if (isOpen) {
				isOpen = false;
			}
			return;
		}
		if (!isOpen && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
			event.preventDefault();
			openDropdown();
			return;
		}
		if (!isOpen) return;

		if (event.key === 'ArrowDown') {
			event.preventDefault();
			if (visibleGroups.length > 0) {
				highlightedIndex = (highlightedIndex + 1) % visibleGroups.length;
				scrollHighlightedOptionIntoView(highlightedIndex);
			}
		} else if (event.key === 'ArrowUp') {
			event.preventDefault();
			if (visibleGroups.length > 0) {
				highlightedIndex = (highlightedIndex - 1 + visibleGroups.length) % visibleGroups.length;
				scrollHighlightedOptionIntoView(highlightedIndex);
			}
		} else if (event.key === 'Enter') {
			if (visibleGroups[highlightedIndex]) {
				event.preventDefault();
				selectOrganization(visibleGroups[highlightedIndex]);
			}
		} else if (event.key === 'Escape') {
			event.preventDefault();
			isOpen = false;
		}
	}

	/** @param {Record<string, any>} group */
	function selectOrganization(group) {
		if (!group?.id) return;
		isOpen = false;
		searchQuery = '';
		claimError = '';
		claimSuccessMessage = '';
		sponsorshipActionError = '';
		sponsorshipActionSuccess = '';

		const status = getHostGroupStatus(group);
		const isUnchangedExisting =
			initialHostGroupId && String(group.id) === String(initialHostGroupId);

		if (status === HOST_GROUP_STATUS.MANAGED || isUnchangedExisting) {
			pendingClaimGroupId = '';
			if (sponsorshipGroupId) {
				onSponsorshipChange({ groupId: '', message: '' });
			}
			onHostGroupChange(String(group.id));
			return;
		}

		if (status === HOST_GROUP_STATUS.UNCLAIMED) {
			pendingClaimGroupId = String(group.id);
			if (sponsorshipGroupId) {
				onSponsorshipChange({ groupId: '', message: '' });
			}
			return;
		}

		// External claimed organization -> personal hosting + sponsorship request
		pendingClaimGroupId = '';
		onSponsorshipChange({
			groupId: String(group.id),
			message: sponsorshipMessage
		});
	}

	function cancelStaging() {
		pendingClaimGroupId = '';
		searchQuery = '';
		claimError = '';
		claimSuccessMessage = '';
		sponsorshipActionError = '';
		sponsorshipActionSuccess = '';
		if (sponsorshipGroupId || sponsorshipMessage) {
			onSponsorshipChange({ groupId: '', message: '' });
		}
	}

	function choosePersonalHosting() {
		pendingClaimGroupId = '';
		searchQuery = '';
		claimError = '';
		claimSuccessMessage = '';
		sponsorshipActionError = '';
		sponsorshipActionSuccess = '';
		if (sponsorshipGroupId) {
			onSponsorshipChange({ groupId: '', message: '' });
		}
		if (hostGroupId) {
			onHostGroupChange('');
		}
	}

	async function claimSelectedGroup() {
		const group = pendingClaimGroup;
		if (!group?.slug || claimInFlight) return;

		claimInFlight = true;
		claimError = '';
		claimSuccessMessage = '';

		try {
			const response = await fetch(`/api/groups/${encodeURIComponent(group.slug)}/claim`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' }
			});
			const result = await response.json().catch(() => ({}));

			if (response.status === 409) {
				externalIdsOverride = { ...externalIdsOverride, [group.id]: true };
				pendingClaimGroupId = '';
				onSponsorshipChange({
					groupId: String(group.id),
					message: sponsorshipMessage
				});
				sponsorshipActionError =
					'This organization was already claimed. You can request sponsorship from its managers below.';
				return;
			}

			if (!response.ok) {
				throw new Error(result?.error || 'Unable to claim organization right now.');
			}

			claimedIdsOverride = { ...claimedIdsOverride, [group.id]: true };
			pendingClaimGroupId = '';
			claimSuccessMessage = `You now manage ${group.name}. It is attached to this event.`;
			onGroupClaimed({
				...group,
				status: HOST_GROUP_STATUS.MANAGED,
				isClaimed: true,
				canManage: true
			});
			onHostGroupChange(String(group.id));
		} catch (error) {
			claimError = error instanceof Error ? error.message : 'Unable to claim organization.';
		} finally {
			claimInFlight = false;
		}
	}

	/** @param {Event & { currentTarget: HTMLTextAreaElement }} event */
	function handleMessageInput(event) {
		const nextMessage = event.currentTarget.value;
		onSponsorshipChange({
			groupId: sponsorshipGroupId,
			message: nextMessage
		});
	}

	async function submitImmediateSponsorshipRequest() {
		const group = stagedSponsorshipGroup;
		if (!group?.id || !eventId || sponsorshipSendInFlight) return;

		sponsorshipSendInFlight = true;
		sponsorshipActionError = '';
		sponsorshipActionSuccess = '';

		try {
			const response = await fetch('/api/event-sponsorship-requests', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					eventType,
					eventId,
					groupId: group.id,
					message: sponsorshipMessage
				})
			});
			const result = await response.json().catch(() => ({}));
			if (!response.ok) {
				throw new Error(result?.error || 'Unable to send sponsorship request.');
			}

			onActiveSponsorshipRequestChange(result.data ?? null);
			onSponsorshipChange({ groupId: '', message: '' });
			if (hostGroupId) {
				onHostGroupChange('', { skipAutosave: true });
			}
			sponsorshipActionSuccess = `Sponsorship request sent to ${group.name}. This event stays under personal hosting until approved.`;
		} catch (error) {
			sponsorshipActionError =
				error instanceof Error ? error.message : 'Unable to send sponsorship request.';
		} finally {
			sponsorshipSendInFlight = false;
		}
	}

	async function cancelActiveSponsorship() {
		if (!activeSponsorshipRequest?.id || sponsorshipCancelInFlight) return;

		sponsorshipCancelInFlight = true;
		sponsorshipActionError = '';
		sponsorshipActionSuccess = '';

		try {
			const response = await fetch('/api/event-sponsorship-requests', {
				method: 'DELETE',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ requestId: activeSponsorshipRequest.id })
			});
			const result = await response.json().catch(() => ({}));
			if (!response.ok) {
				throw new Error(result?.error || 'Unable to cancel sponsorship request.');
			}

			onActiveSponsorshipRequestChange(null);
			sponsorshipActionSuccess = 'Pending sponsorship request cancelled.';
		} catch (error) {
			sponsorshipActionError =
				error instanceof Error ? error.message : 'Unable to cancel sponsorship request.';
		} finally {
			sponsorshipCancelInFlight = false;
		}
	}
</script>

<svelte:window onclick={handleWindowClick} />

<div class="host-org-selector flex min-w-0 flex-col gap-2" bind:this={containerEl}>
	<div class="flex flex-wrap items-center justify-between gap-2">
		<label id="{inputId}-label" class="text-surface-900-100 text-sm font-bold" for={inputId}>
			{label}
		</label>
		<div class="flex flex-wrap items-center gap-1.5 text-[0.68rem] font-bold uppercase">
			<span class="bg-success-500 text-surface-950 px-1.5 py-0.5">Managed</span>
			<span class="bg-warning-500 text-surface-950 px-1.5 py-0.5">Unclaimed</span>
			<span class="bg-secondary-500 text-surface-50 px-1.5 py-0.5">Requires approval</span>
		</div>
	</div>

	<div class="relative min-w-0" onfocusout={handleComboboxFocusOut}>
		<div
			bind:this={comboboxBarEl}
			class="border-surface-600 bg-surface-950 focus-within:border-primary-500 flex min-w-0 items-stretch border-2"
		>
			<div class="text-surface-400 flex items-center pl-3">
				<IconSearch class="h-4 w-4 shrink-0" />
			</div>
			<input
				id={inputId}
				type="text"
				role="combobox"
				autocomplete="off"
				aria-haspopup="listbox"
				aria-expanded={comboboxAria.ariaExpanded}
				aria-controls={comboboxAria.ariaControls}
				aria-autocomplete="list"
				aria-activedescendant={comboboxAria.ariaActiveDescendant}
				class="text-surface-50 placeholder:text-surface-400 min-h-11 w-full min-w-0 border-0 bg-transparent px-3 py-2 text-base focus:ring-0 focus:outline-none sm:min-h-10 sm:text-sm pointer-coarse:min-h-11"
				placeholder={placeholderText}
				value={searchQuery}
				disabled={!directoryGroups.length}
				onfocus={openDropdown}
				onclick={openDropdown}
				oninput={handleSearchInput}
				onkeydown={handleKeydown}
			/>
			{#if searchQuery}
				<button
					type="button"
					class="text-surface-300 hover:text-surface-50 flex min-h-11 items-center justify-center px-2.5 sm:min-h-10 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
					aria-label="Clear search query"
					onclick={() => {
						searchQuery = '';
						document.getElementById(inputId)?.focus();
						openDropdown();
					}}
				>
					<IconX class="h-4 w-4" />
				</button>
			{/if}
			<button
				type="button"
				class="border-surface-700 text-surface-200 hover:bg-surface-800 flex min-h-11 items-center justify-center border-l px-3 sm:min-h-10 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
				aria-label="Toggle organization directory"
				disabled={!directoryGroups.length}
				onclick={() => {
					if (isOpen) isOpen = false;
					else {
						document.getElementById(inputId)?.focus();
						openDropdown();
					}
				}}
			>
				<IconChevronDown class="h-4 w-4" />
			</button>
		</div>

		{#if comboboxAria.isListboxOpen}
			<div
				class="border-primary-500 bg-surface-950 absolute right-0 left-0 z-30 flex max-h-56 flex-col border-2 sm:max-h-80 {openUpward
					? 'bottom-full mb-1'
					: 'mt-1'}"
				style:max-height={listboxMaxHeight ? `${listboxMaxHeight}px` : undefined}
			>
				<div
					id={listboxId}
					role="listbox"
					aria-labelledby="{inputId}-label"
					class="min-h-0 flex-1 overflow-y-auto"
				>
					{#each visibleGroups as group, index (group.id)}
						{@const status = getHostGroupStatus(group)}
						{@const badge = getHostGroupBadgeMeta(status)}
						{@const location = formatHostGroupLocation(group)}
						{@const activeSelectionId = pendingClaimGroupId || sponsorshipGroupId || hostGroupId}
						{@const isSelected =
							Boolean(activeSelectionId) && String(activeSelectionId) === String(group.id)}
						<button
							id="{inputId}-option-{group.id}"
							type="button"
							role="option"
							tabindex="-1"
							aria-selected={isSelected}
							class="border-surface-800 flex w-full min-w-0 flex-col items-start gap-1.5 border-b px-3 py-2.5 text-left transition-colors sm:flex-row sm:items-center sm:justify-between sm:gap-3 pointer-coarse:min-h-11 {index ===
							highlightedIndex
								? 'bg-surface-800 text-surface-50'
								: 'bg-surface-950 text-surface-100 hover:bg-surface-900'}"
							onmouseenter={() => (highlightedIndex = index)}
							onclick={() => {
								document.getElementById(inputId)?.focus();
								selectOrganization(group);
							}}
						>
							<div class="w-full min-w-0 sm:flex-1">
								<div class="flex min-w-0 items-start gap-2">
									<span class="min-w-0 text-sm leading-snug font-bold break-words whitespace-normal"
										>{group.name}</span
									>
									{#if isSelected}
										<IconCheck class="text-primary-500 mt-0.5 h-4 w-4 shrink-0" />
									{/if}
								</div>
								{#if location}
									<p class="text-surface-300 m-0 text-xs break-words">{location}</p>
								{/if}
							</div>
							<div
								class="flex flex-wrap items-center gap-x-2 gap-y-0.5 sm:shrink-0 sm:flex-col sm:items-end sm:gap-0.5"
							>
								<span
									class="px-2 py-0.5 text-[0.68rem] font-black tracking-wider uppercase {badge.badgeClass}"
								>
									{badge.label}
								</span>
								<span class="text-surface-300 text-[0.68rem]">{badge.actionHint}</span>
							</div>
						</button>
					{/each}
				</div>
				<div
					aria-hidden="true"
					class="border-surface-800 bg-surface-900 text-surface-300 flex shrink-0 flex-wrap items-center justify-between gap-1 border-t px-3 py-2 text-xs"
				>
					<span>{hostMatchCountMessage}</span>
					{#if filteredResult.totalMatches > visibleGroups.length}
						<span class="text-primary-400 font-semibold">Type to narrow</span>
					{/if}
				</div>
			</div>
		{/if}

		<div
			role="status"
			aria-live="polite"
			aria-atomic="true"
			class={comboboxAria.showEmptyStatus
				? `border-primary-500 bg-surface-950 text-surface-300 absolute right-0 left-0 z-30 border-2 px-4 py-3 text-sm ${openUpward ? 'bottom-full mb-1' : 'mt-1'}`
				: 'sr-only'}
		>
			{hostStatusMessage}
		</div>
	</div>

	{#if claimSuccessMessage}
		<div class="border-success-500 bg-surface-900 text-surface-50 border-l-4 px-3 py-2.5 text-xs">
			{claimSuccessMessage}
		</div>
	{/if}

	{#if sponsorshipActionSuccess}
		<div class="border-success-500 bg-surface-900 text-surface-50 border-l-4 px-3 py-2.5 text-xs">
			{sponsorshipActionSuccess}
		</div>
	{/if}

	{#if pendingClaimGroup}
		<div class="border-warning-500 bg-surface-900 space-y-3 border-t-4 p-4">
			<div class="space-y-1">
				<div class="flex flex-wrap items-center gap-2">
					<span
						class="bg-warning-500 text-surface-950 px-2 py-0.5 text-[0.68rem] font-black tracking-wider uppercase"
					>
						Unclaimed
					</span>
					<span class="text-surface-50 text-sm font-bold break-words">{pendingClaimGroup.name}</span
					>
				</div>
				<p class="text-surface-200 text-xs leading-relaxed">
					<strong>{pendingClaimGroup.name}</strong> has not been claimed yet. If you help run this organization,
					claim it now to attach it immediately without losing your form progress — or continue with independent
					hosting.
				</p>
			</div>

			{#if claimError}
				<div class="border-error-500 bg-surface-950 text-error-400 border-l-4 px-3 py-2 text-xs">
					{claimError}
				</div>
			{/if}

			<div class="flex flex-wrap items-center gap-2">
				<button
					type="button"
					class="bg-warning-500 text-surface-950 hover:bg-surface-50 inline-flex min-h-11 items-center gap-2 px-4 py-2 text-xs font-black tracking-wide uppercase transition-colors disabled:opacity-60 sm:min-h-0 pointer-coarse:min-h-11"
					disabled={claimInFlight}
					onclick={claimSelectedGroup}
				>
					{#if claimInFlight}
						<IconLoader class="h-3.5 w-3.5 motion-safe:animate-spin" />
						<span>Claiming…</span>
					{:else}
						<span>Claim {pendingClaimGroup.name} &amp; attach</span>
					{/if}
				</button>
				<button
					type="button"
					class="border-surface-600 text-surface-100 hover:border-surface-300 inline-flex min-h-11 items-center justify-center border-2 px-4 py-2 text-xs font-bold tracking-wide uppercase transition-colors sm:min-h-0 pointer-coarse:min-h-11"
					disabled={claimInFlight}
					onclick={choosePersonalHosting}
				>
					Host independently
				</button>
				<button
					type="button"
					class="border-surface-700 text-surface-300 hover:border-surface-400 hover:text-surface-50 inline-flex min-h-11 items-center justify-center border px-3 py-2 text-xs font-bold tracking-wide uppercase transition-colors sm:min-h-0 pointer-coarse:min-h-11"
					disabled={claimInFlight}
					onclick={cancelStaging}
				>
					Cancel
				</button>
			</div>
		</div>
	{:else if stagedSponsorshipGroup}
		<div class="border-secondary-500 bg-surface-900 min-w-0 space-y-3 border-t-4 p-4">
			<div class="space-y-1">
				<div class="flex flex-wrap items-center gap-2">
					<span
						class="bg-secondary-500 text-surface-50 px-2 py-0.5 text-[0.68rem] font-black tracking-wider uppercase"
					>
						Requires approval
					</span>
					<span class="text-surface-50 text-sm font-bold break-words"
						>{stagedSponsorshipGroup.name}</span
					>
				</div>
				<p class="text-surface-200 text-xs leading-relaxed">
					Your event will save under <strong>personal hosting</strong> right now and send a
					sponsorship request to <strong>{stagedSponsorshipGroup.name}</strong>'s managers. Their
					organization stays hidden on public pages until a manager approves.
				</p>
			</div>

			<div class="flex min-w-0 flex-col gap-1">
				<label class="text-surface-200 text-xs font-semibold" for="{inputId}-sponsorship-note">
					Note for {stagedSponsorshipGroup.name} managers (optional)
				</label>
				<textarea
					id="{inputId}-sponsorship-note"
					rows="2"
					maxlength="1000"
					class="border-surface-600 bg-surface-950 text-surface-50 placeholder:text-surface-400 focus:border-secondary-500 min-h-11 w-full max-w-full min-w-0 border-2 px-3 py-2 text-base focus:ring-0 focus:outline-none sm:text-xs pointer-coarse:min-h-11"
					placeholder="Share route details, expected turnout, or how your club can collaborate…"
					value={sponsorshipMessage}
					oninput={handleMessageInput}></textarea>
			</div>

			{#if sponsorshipActionError}
				<div class="border-error-500 bg-surface-950 text-error-400 border-l-4 px-3 py-2 text-xs">
					{sponsorshipActionError}
				</div>
			{/if}

			<div class="flex flex-wrap items-center justify-between gap-2">
				{#if immediateSponsorshipMode}
					<div class="flex flex-wrap items-center gap-2">
						<button
							type="button"
							class="bg-secondary-500 text-surface-50 hover:bg-primary-500 hover:text-surface-950 inline-flex min-h-11 items-center gap-2 px-4 py-2 text-xs font-black tracking-wide uppercase transition-colors disabled:opacity-60 sm:min-h-0 pointer-coarse:min-h-11"
							disabled={sponsorshipSendInFlight}
							onclick={submitImmediateSponsorshipRequest}
						>
							{#if sponsorshipSendInFlight}
								<IconLoader class="h-3.5 w-3.5 motion-safe:animate-spin" />
								<span>Sending request…</span>
							{:else}
								<span>Send sponsorship request</span>
							{/if}
						</button>
						<button
							type="button"
							class="border-surface-600 text-surface-100 hover:border-surface-300 inline-flex min-h-11 items-center justify-center border-2 px-4 py-2 text-xs font-bold tracking-wide uppercase transition-colors sm:min-h-0 pointer-coarse:min-h-11"
							disabled={sponsorshipSendInFlight}
							onclick={choosePersonalHosting}
						>
							Host independently
						</button>
						<button
							type="button"
							class="border-surface-700 text-surface-300 hover:border-surface-400 hover:text-surface-50 inline-flex min-h-11 items-center justify-center border px-3 py-2 text-xs font-bold tracking-wide uppercase transition-colors sm:min-h-0 pointer-coarse:min-h-11"
							disabled={sponsorshipSendInFlight}
							onclick={cancelStaging}
						>
							Cancel
						</button>
					</div>
				{:else}
					<span class="text-surface-300 text-xs">
						Sponsorship request will be queued automatically when you save this event.
					</span>
					<div class="flex flex-wrap items-center gap-2">
						<button
							type="button"
							class="border-surface-600 text-surface-100 hover:border-surface-300 inline-flex min-h-11 items-center justify-center border px-3 py-1.5 text-xs font-bold uppercase transition-colors sm:min-h-0 pointer-coarse:min-h-11"
							onclick={choosePersonalHosting}
						>
							Host independently
						</button>
						<button
							type="button"
							class="border-surface-700 text-surface-300 hover:border-surface-400 hover:text-surface-50 inline-flex min-h-11 items-center justify-center border px-3 py-1.5 text-xs font-bold uppercase transition-colors sm:min-h-0 pointer-coarse:min-h-11"
							onclick={cancelStaging}
						>
							Cancel
						</button>
					</div>
				{/if}
			</div>
		</div>
	{:else if attachedGroup}
		<div
			class="bg-surface-900 flex flex-col justify-between gap-3 border-l-4 p-3 sm:flex-row sm:items-center {isPreservedCoHostAffiliation
				? 'border-primary-500'
				: 'border-success-500'}"
		>
			<div class="min-w-0 space-y-1">
				<div class="flex flex-wrap items-center gap-2">
					<span
						class="px-2 py-0.5 text-[0.68rem] font-black tracking-wider uppercase {isPreservedCoHostAffiliation
							? 'bg-primary-500 text-surface-950'
							: 'bg-success-500 text-surface-950'}"
					>
						{isPreservedCoHostAffiliation ? 'Affiliated' : 'Managed'}
					</span>
					<span class="text-surface-50 text-sm font-bold break-words">{attachedGroup.name}</span>
					{#if formatHostGroupLocation(attachedGroup)}
						<span class="text-surface-400 text-xs">· {formatHostGroupLocation(attachedGroup)}</span>
					{/if}
				</div>
				<p class="text-surface-300 text-xs">
					{#if isPreservedCoHostAffiliation}
						Approved host organization. Saving your edits preserves this club affiliation.
					{:else}
						This event will publish directly under {attachedGroup.name}.
					{/if}
				</p>
			</div>
			<button
				type="button"
				class="border-surface-600 text-surface-200 hover:border-primary-500 hover:text-primary-500 inline-flex min-h-11 shrink-0 items-center justify-center border px-3 py-1.5 text-xs font-bold uppercase transition-colors sm:min-h-0 pointer-coarse:min-h-11"
				onclick={choosePersonalHosting}
			>
				Host independently
			</button>
		</div>
	{:else if activeSponsorshipRequest?.status === 'pending'}
		<div
			class="border-secondary-500 bg-surface-900 flex flex-col justify-between gap-3 border-l-4 p-4 sm:flex-row sm:items-center"
		>
			<div class="min-w-0 space-y-1">
				<div class="flex flex-wrap items-center gap-2">
					<span
						class="bg-secondary-500 text-surface-50 px-2 py-0.5 text-[0.68rem] font-black tracking-wider uppercase"
					>
						Pending approval
					</span>
					<span class="text-surface-50 text-sm font-bold break-words">
						{activeSponsorshipRequest.groupName || 'Requested organization'}
					</span>
				</div>
				<p class="text-surface-300 text-xs">
					Currently published under personal hosting while {activeSponsorshipRequest.groupName ||
						'the organization'} reviews your sponsorship request.
				</p>
			</div>
			<button
				type="button"
				class="border-surface-600 text-surface-200 hover:border-error-500 hover:text-error-400 inline-flex min-h-11 shrink-0 items-center gap-1.5 border px-3 py-1.5 text-xs font-bold uppercase transition-colors disabled:opacity-60 sm:min-h-0 pointer-coarse:min-h-11"
				disabled={sponsorshipCancelInFlight}
				onclick={cancelActiveSponsorship}
			>
				{#if sponsorshipCancelInFlight}
					<IconLoader class="h-3.5 w-3.5 motion-safe:animate-spin" />
					<span>Cancelling…</span>
				{:else}
					<span>Cancel request</span>
				{/if}
			</button>
		</div>
	{:else if activeSponsorshipRequest?.status === 'declined'}
		<div class="border-surface-600 bg-surface-900 border-l-4 p-3 text-xs">
			<p class="text-surface-200">
				<strong>{activeSponsorshipRequest.groupName || 'Organization'}</strong> declined the previous
				sponsorship request. Your event remains under personal hosting.
			</p>
			{#if activeSponsorshipRequest.decisionNote}
				<p class="text-surface-400 mt-1">Note: {activeSponsorshipRequest.decisionNote}</p>
			{/if}
		</div>
	{:else}
		<p class="text-surface-600-400 text-xs">{helperText}</p>
	{/if}
</div>
