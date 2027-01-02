<script>
	import { tick } from 'svelte';
	import IconCheck from '@lucide/svelte/icons/check';
	import IconChevronDown from '@lucide/svelte/icons/chevron-down';
	import IconLoader from '@lucide/svelte/icons/loader-circle';
	import IconSearch from '@lucide/svelte/icons/search';
	import IconX from '@lucide/svelte/icons/x';
	import ConfirmDialog from '#lib/components/ui/ConfirmDialog.svelte';
	import {
		HOST_GROUP_STATUS,
		filterHostGroups,
		formatHostGroupLocation,
		getHostGroupBadgeMeta,
		getHostGroupStatus
	} from '#lib/groups/hostGroupDirectory';
	import {
		COMBOBOX_FLIP_THRESHOLD_PX,
		getComboboxAriaState,
		getComboboxStatusMessage,
		measureComboboxPlacement,
		observeComboboxViewport,
		shouldCloseComboboxOnFocusOut,
		shouldCloseComboboxOnWindowClick
	} from '#lib/ui/formControlHelpers';

	let {
		hostGroups = [],
		hostGroupId = '',
		initialHostGroupId = '',
		sponsorshipGroupId = '',
		sponsorshipMessage = '',
		activeSponsorshipRequest = null,
		disabled = false,
		eventType: _eventType = 'ride',
		eventId: _eventId = '',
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
	let sponsorshipCancelInFlight = $state(false);
	let sponsorshipActionError = $state('');
	let sponsorshipActionSuccess = $state('');
	let cancelSponsorshipConfirmOpen = $state(false);
	let pendingCancelSponsorshipGroupName = $state('');
	/** @type {HTMLElement | null} */
	let cancelSponsorshipReturnFocusEl = $state(null);
	/** @type {HTMLInputElement | null} */
	let searchInputEl = $state(null);
	/** @type {HTMLDivElement | null} */
	let containerEl = $state(null);
	/** @type {HTMLDivElement | null} */
	let comboboxBarEl = $state(null);
	/** @type {number | null} */
	let listboxMaxHeight = $state(null);
	let openUpward = $state(false);
	let suppressFocusOpen = false;
	const showListboxFooter = $derived(
		listboxMaxHeight === null || listboxMaxHeight >= COMBOBOX_FLIP_THRESHOLD_PX
	);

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

	const selectedGroup = $derived(pendingClaimGroup || stagedSponsorshipGroup || attachedGroup);

	const activeStatus = $derived(
		pendingClaimGroup
			? HOST_GROUP_STATUS.UNCLAIMED
			: stagedSponsorshipGroup
				? HOST_GROUP_STATUS.EXTERNAL
				: attachedGroup
					? HOST_GROUP_STATUS.MANAGED
					: activeSponsorshipRequest?.status === 'pending'
						? HOST_GROUP_STATUS.EXTERNAL
						: ''
	);

	const statusLegendItems = [
		{
			status: HOST_GROUP_STATUS.MANAGED,
			label: 'Managed',
			markerClass: 'bg-success-500',
			activeClass: 'bg-success-500 text-surface-950 px-2 py-0.5'
		},
		{
			status: HOST_GROUP_STATUS.UNCLAIMED,
			label: 'Unclaimed',
			markerClass: 'bg-warning-500',
			activeClass: 'bg-warning-500 text-surface-950 px-2 py-0.5'
		},
		{
			status: HOST_GROUP_STATUS.EXTERNAL,
			label: 'Requires approval',
			markerClass: 'bg-secondary-500',
			activeClass: 'bg-secondary-500 text-surface-50 px-2 py-0.5'
		}
	];

	$effect(() => {
		if (!disabled) return;
		isOpen = false;
		searchQuery = '';
		pendingClaimGroupId = '';
		claimError = '';
		claimSuccessMessage = '';
		sponsorshipActionError = '';
		sponsorshipActionSuccess = '';
	});

	/** @param {MouseEvent} event */
	function handleWindowClick(event) {
		if (!isOpen || !containerEl) return;
		if (shouldCloseComboboxOnWindowClick(containerEl, event.target)) {
			isOpen = false;
		}
	}

	function updateListboxPlacement() {
		if (typeof window === 'undefined' || !comboboxBarEl) return;
		const placement = measureComboboxPlacement(comboboxBarEl, {
			mobileMaxHeight: 224,
			desktopMaxHeight: 320,
			menuGap: 4
		});
		openUpward = placement.openUpward;
		listboxMaxHeight = placement.maxHeight;
	}

	$effect(() => {
		if (!isOpen || typeof window === 'undefined') return;
		updateListboxPlacement();
		return observeComboboxViewport(updateListboxPlacement);
	});

	function openDropdown() {
		if (disabled || !directoryGroups.length) return;
		updateListboxPlacement();
		isOpen = true;
		highlightedIndex = 0;
	}

	function handleSearchFocus() {
		if (suppressFocusOpen) return;
		openDropdown();
	}

	async function restoreSearchInputFocus() {
		await tick();
		const active = document.activeElement;
		// The user moved elsewhere while a slow claim was pending.
		if (active && active !== document.body && !containerEl?.contains(active)) return;
		if (
			!searchInputEl ||
			!searchInputEl.isConnected ||
			disabled ||
			searchInputEl.disabled ||
			!directoryGroups.length ||
			typeof searchInputEl.focus !== 'function'
		) {
			return;
		}
		suppressFocusOpen = true;
		try {
			searchInputEl.focus({ preventScroll: true });
		} finally {
			suppressFocusOpen = false;
		}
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
		void restoreSearchInputFocus();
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
		void restoreSearchInputFocus();
	}

	async function claimSelectedGroup() {
		const group = pendingClaimGroup;
		if (!group?.slug || claimInFlight) return;

		claimInFlight = true;
		claimError = '';
		claimSuccessMessage = '';
		let shouldRestoreFocus = false;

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
				shouldRestoreFocus = true;
			} else if (!response.ok) {
				throw new Error(result?.error || 'Unable to claim organization right now.');
			} else {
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
				shouldRestoreFocus = true;
			}
		} catch (error) {
			claimError = error instanceof Error ? error.message : 'Unable to claim organization.';
		} finally {
			claimInFlight = false;
		}

		if (shouldRestoreFocus) {
			await restoreSearchInputFocus();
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

	/** @param {MouseEvent} [event] */
	function openCancelSponsorshipConfirm(event) {
		if (!activeSponsorshipRequest?.id || sponsorshipCancelInFlight) return;
		pendingCancelSponsorshipGroupName =
			activeSponsorshipRequest.groupName || 'Requested organization';
		cancelSponsorshipReturnFocusEl =
			event?.currentTarget instanceof HTMLElement
				? event.currentTarget
				: typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
					? document.activeElement
					: null;
		cancelSponsorshipConfirmOpen = true;
	}

	function closeCancelSponsorshipConfirm() {
		cancelSponsorshipConfirmOpen = false;
		pendingCancelSponsorshipGroupName = '';
	}

	async function confirmCancelSponsorship() {
		const cancelled = await cancelActiveSponsorship();
		if (cancelled && searchInputEl) {
			cancelSponsorshipReturnFocusEl = searchInputEl;
		}
		pendingCancelSponsorshipGroupName = '';
	}

	async function cancelActiveSponsorship() {
		if (!activeSponsorshipRequest?.id || sponsorshipCancelInFlight) return false;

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
			return true;
		} catch (error) {
			sponsorshipActionError =
				error instanceof Error ? error.message : 'Unable to cancel sponsorship request.';
			return false;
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
		<div class="flex flex-wrap items-center gap-2.5 text-[0.68rem] font-bold uppercase">
			{#each statusLegendItems as item (item.status)}
				{#if activeStatus === item.status}
					<span class="inline-flex items-center gap-1.5 font-black {item.activeClass}">
						<span aria-hidden="true" class="inline-block h-2 w-2 shrink-0 bg-current"></span>
						<span>{item.label}</span>
					</span>
				{:else}
					<span class="text-surface-700-300 inline-flex items-center gap-1.5">
						<span aria-hidden="true" class="inline-block h-2.5 w-2.5 shrink-0 {item.markerClass}"
						></span>
						<span>{item.label}</span>
					</span>
				{/if}
			{/each}
		</div>
	</div>

	<div class="relative min-w-0" onfocusout={handleComboboxFocusOut}>
		<div
			bind:this={comboboxBarEl}
			class="border-surface-500 bg-surface-950 focus-within:border-primary-500 flex min-w-0 items-stretch border-2"
		>
			<div class="text-surface-400 flex items-center pl-3">
				<IconSearch class="h-4 w-4 shrink-0" />
			</div>
			<input
				id={inputId}
				bind:this={searchInputEl}
				type="text"
				role="combobox"
				autocomplete="off"
				aria-haspopup="listbox"
				aria-expanded={comboboxAria.ariaExpanded}
				aria-controls={comboboxAria.ariaControls}
				aria-autocomplete="list"
				aria-activedescendant={comboboxAria.ariaActiveDescendant}
				class="text-surface-50 placeholder:text-surface-400 focus-visible:outline-primary-500 min-h-11 w-full min-w-0 border-0 bg-transparent px-3 py-2 text-base focus:ring-0 focus-visible:outline-2 focus-visible:outline-offset-[-2px] disabled:opacity-60 sm:min-h-10 sm:text-sm pointer-coarse:min-h-11"
				placeholder={placeholderText}
				value={searchQuery}
				disabled={disabled || !directoryGroups.length}
				onfocus={handleSearchFocus}
				onclick={openDropdown}
				oninput={handleSearchInput}
				onkeydown={handleKeydown}
			/>
			{#if searchQuery}
				<button
					type="button"
					class="text-surface-300 hover:text-surface-50 flex min-h-11 min-w-11 items-center justify-center px-2.5 sm:min-h-10 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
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
				class="border-surface-700 text-surface-200 hover:bg-surface-800 flex min-h-11 min-w-11 items-center justify-center border-l px-3 disabled:opacity-60 sm:min-h-10 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
				aria-label="Toggle organization directory"
				aria-expanded={comboboxAria.ariaExpanded}
				aria-controls={comboboxAria.ariaControls}
				disabled={disabled || !directoryGroups.length}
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
				class="border-primary-500 bg-surface-950 absolute right-0 left-0 z-[65] flex max-h-56 flex-col border-2 sm:max-h-80 {openUpward
					? 'bottom-full mb-1'
					: 'mt-1'}"
				style:max-height={listboxMaxHeight !== null ? `${listboxMaxHeight}px` : undefined}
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
							class="border-surface-800 flex min-h-11 w-full min-w-0 flex-col items-start gap-1.5 border-b px-3 py-2.5 text-left transition-colors sm:flex-row sm:items-center sm:justify-between sm:gap-3 pointer-coarse:min-h-11 {index ===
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
									class="text-surface-200 inline-flex items-center gap-1.5 text-[0.68rem] font-black tracking-wider uppercase"
								>
									<span
										aria-hidden="true"
										class="inline-block h-2.5 w-2.5 shrink-0 {badge.markerClass}"
									></span>
									<span>{badge.label}</span>
								</span>
								<span class="text-surface-300 text-[0.68rem]">{badge.actionHint}</span>
							</div>
						</button>
					{/each}
				</div>
				{#if showListboxFooter}
					<div
						aria-hidden="true"
						class="border-surface-800 bg-surface-950 text-surface-300 flex shrink-0 flex-wrap items-center justify-between gap-1 border-t px-3 py-2 text-xs"
					>
						<span>{hostMatchCountMessage}</span>
						{#if filteredResult.totalMatches > visibleGroups.length}
							<span class="text-primary-500 font-semibold">Type to narrow</span>
						{/if}
					</div>
				{/if}
			</div>
		{/if}

		<div
			role="status"
			aria-live="polite"
			aria-atomic="true"
			class={comboboxAria.showEmptyStatus
				? `border-primary-500 bg-surface-950 text-surface-300 absolute right-0 left-0 z-[65] border-2 px-4 py-3 text-sm ${openUpward ? 'bottom-full mb-1' : 'mt-1'}`
				: 'sr-only'}
		>
			{hostStatusMessage}
		</div>
	</div>

	{#if claimSuccessMessage}
		<div class="bg-success-500 text-surface-950 px-3 py-2.5 text-xs font-semibold" role="status">
			{claimSuccessMessage}
		</div>
	{/if}

	{#if sponsorshipActionSuccess}
		<div class="bg-success-500 text-surface-950 px-3 py-2.5 text-xs font-semibold" role="status">
			{sponsorshipActionSuccess}
		</div>
	{/if}

	{#if activeSponsorshipRequest?.status === 'pending'}
		<div
			class="border-surface-300-700 flex flex-col justify-between gap-3 border-t-2 pt-3 sm:flex-row sm:items-center"
		>
			<div class="min-w-0 space-y-1">
				<div class="flex flex-wrap items-center gap-2">
					<span aria-hidden="true" class="bg-secondary-500 inline-block h-2.5 w-2.5 shrink-0"
					></span>
					<span class="text-surface-700-300 text-[0.68rem] font-bold tracking-[0.18em] uppercase">
						Pending approval
					</span>
					<span class="text-surface-950-50 text-sm font-bold break-words">
						{activeSponsorshipRequest.groupName || 'Requested organization'}
					</span>
				</div>
				<p class="text-surface-700-300 m-0 text-xs">
					Currently published under personal hosting while {activeSponsorshipRequest.groupName ||
						'the organization'} reviews your sponsorship request.
				</p>
			</div>
			<button
				type="button"
				class="border-surface-600-400 text-surface-900-100 hover:border-error-800 hover:text-error-800 dark:hover:border-error-500 dark:hover:text-error-400 inline-flex min-h-11 shrink-0 items-center gap-1.5 border-2 px-3.5 py-2 text-xs font-bold uppercase transition-colors disabled:opacity-60"
				disabled={sponsorshipCancelInFlight}
				onclick={openCancelSponsorshipConfirm}
			>
				{#if sponsorshipCancelInFlight}
					<IconLoader class="h-3.5 w-3.5 motion-safe:animate-spin" />
					<span>Cancelling…</span>
				{:else}
					<span>Cancel request</span>
				{/if}
			</button>
		</div>
	{/if}

	{#if selectedGroup}
		{@const isShowingAttached =
			!pendingClaimGroup && !stagedSponsorshipGroup && Boolean(attachedGroup)}
		{@const markerClass = isShowingAttached
			? isPreservedCoHostAffiliation
				? 'bg-primary-500'
				: 'bg-success-500'
			: pendingClaimGroup
				? 'bg-warning-500'
				: 'bg-secondary-500'}
		{@const statusText = isShowingAttached
			? isPreservedCoHostAffiliation
				? 'Affiliated'
				: 'Managed'
			: pendingClaimGroup
				? 'Unclaimed'
				: 'Requires approval'}
		<div class="border-surface-300-700 min-w-0 space-y-3 border-t-2 pt-3">
			<div class="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
				<div class="min-w-0 space-y-1">
					<div class="flex flex-wrap items-center gap-2">
						<span aria-hidden="true" class="inline-block h-2.5 w-2.5 shrink-0 {markerClass}"></span>
						<span class="text-surface-700-300 text-[0.68rem] font-bold tracking-[0.18em] uppercase">
							{statusText}
						</span>
						<span class="text-surface-950-50 text-sm font-bold break-words"
							>{selectedGroup.name}</span
						>
						{#if formatHostGroupLocation(selectedGroup)}
							<span class="text-surface-700-300 text-xs"
								>· {formatHostGroupLocation(selectedGroup)}</span
							>
						{/if}
					</div>
					{#if pendingClaimGroup}
						<p class="text-surface-800-200 m-0 text-xs leading-relaxed">
							<strong>{pendingClaimGroup.name}</strong> has not been claimed yet. If you help run this
							organization, claim it now to attach it immediately without losing your form progress —
							or reset to independent hosting.
						</p>
					{:else if stagedSponsorshipGroup}
						<p class="text-surface-800-200 m-0 text-xs leading-relaxed">
							Your event will save under <strong>personal hosting</strong> right now and send a
							sponsorship request to <strong>{stagedSponsorshipGroup.name}</strong>&apos;s managers.
							{#if activeSponsorshipRequest?.status === 'pending' && String(activeSponsorshipRequest.groupId || '') !== String(stagedSponsorshipGroup.id)}
								Saving will replace your pending request to {activeSponsorshipRequest.groupName ||
									'the previous organization'}.
							{:else}
								Their organization stays hidden on public pages until a manager approves.
							{/if}
						</p>
					{:else if attachedGroup}
						<p class="text-surface-700-300 m-0 text-xs">
							{#if isPreservedCoHostAffiliation}
								Approved host organization. Saving your edits preserves this club affiliation.
							{:else if activeSponsorshipRequest?.status === 'pending'}
								Saving under {attachedGroup.name} will cancel your pending sponsorship request to {activeSponsorshipRequest.groupName ||
									'the requested organization'}.
							{:else}
								This event will publish directly under {attachedGroup.name}.
							{/if}
						</p>
					{/if}
				</div>
				<div class="flex shrink-0 flex-wrap items-center gap-2">
					{#if hostGroupId}
						<button
							type="button"
							class="border-surface-600-400 text-surface-900-100 hover:border-secondary-700 hover:text-secondary-700 dark:hover:border-primary-500 dark:hover:text-primary-500 inline-flex min-h-11 shrink-0 items-center justify-center border-2 px-3.5 py-2 text-xs font-bold tracking-wide uppercase transition-colors disabled:opacity-60"
							disabled={claimInFlight}
							onclick={choosePersonalHosting}
						>
							Host independently
						</button>
					{/if}
					{#if pendingClaimGroup || stagedSponsorshipGroup}
						<button
							type="button"
							class="border-surface-600-400 text-surface-800-200 hover:border-secondary-700 hover:text-secondary-700 dark:hover:border-primary-500 dark:hover:text-primary-500 inline-flex min-h-11 shrink-0 items-center justify-center border px-3.5 py-2 text-xs font-bold tracking-wide uppercase transition-colors disabled:opacity-60"
							disabled={claimInFlight}
							onclick={cancelStaging}
						>
							Cancel
						</button>
					{/if}
				</div>
			</div>

			{#if pendingClaimGroup}
				{#if claimError}
					<div class="bg-error-500 text-surface-950 px-3 py-2 text-xs font-semibold" role="alert">
						{claimError}
					</div>
				{/if}
				<div>
					<button
						type="button"
						class="bg-warning-500 text-surface-950 hover:bg-surface-50 inline-flex min-h-11 items-center gap-2 px-4 py-2 text-xs font-black tracking-wide uppercase transition-colors disabled:opacity-60"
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
				</div>
			{:else if stagedSponsorshipGroup}
				<div class="flex min-w-0 flex-col gap-1">
					<label
						class="text-surface-800-200 text-xs font-semibold"
						for="{inputId}-sponsorship-note"
					>
						Note for {stagedSponsorshipGroup.name} managers (optional)
					</label>
					<textarea
						id="{inputId}-sponsorship-note"
						rows="2"
						maxlength="1000"
						class="border-surface-500 bg-surface-950 text-surface-50 placeholder:text-surface-400 focus:border-primary-500 focus-visible:outline-primary-500 min-h-11 w-full max-w-full min-w-0 border-2 px-3 py-2 text-base focus:ring-0 focus-visible:outline-2 focus-visible:outline-offset-2 sm:text-xs pointer-coarse:min-h-11"
						placeholder="Share route details, expected turnout, or how your club can collaborate…"
						value={sponsorshipMessage}
						oninput={handleMessageInput}></textarea>
				</div>

				{#if sponsorshipActionError}
					<div class="bg-warning-500 text-surface-950 px-3 py-2 text-xs font-semibold" role="alert">
						{sponsorshipActionError}
					</div>
				{/if}

				<p class="text-surface-700-300 m-0 text-xs">
					Sponsorship request will be queued automatically when you save this event.
				</p>
			{/if}
		</div>
	{:else if activeSponsorshipRequest?.status === 'declined'}
		<div class="border-surface-300-700 space-y-1 border-t-2 pt-3 text-xs">
			<div class="flex items-start gap-2">
				<span aria-hidden="true" class="bg-error-500 mt-1 inline-block h-2.5 w-2.5 shrink-0"></span>
				<p class="text-surface-800-200 m-0">
					<strong>{activeSponsorshipRequest.groupName || 'Organization'}</strong> declined the previous
					sponsorship request. Your event remains under personal hosting.
				</p>
			</div>
			{#if activeSponsorshipRequest.decisionNote}
				<p class="text-surface-700-300 m-0 pl-4.5">Note: {activeSponsorshipRequest.decisionNote}</p>
			{/if}
		</div>
	{:else if activeSponsorshipRequest?.status !== 'pending'}
		<p class="text-surface-700-300 m-0 text-xs">{helperText}</p>
	{/if}
</div>

<ConfirmDialog
	bind:open={cancelSponsorshipConfirmOpen}
	title="Cancel sponsorship request?"
	description="This withdraws your pending sponsorship request so the organization's managers will no longer see it for approval."
	details={pendingCancelSponsorshipGroupName
		? [{ label: 'Organization', value: pendingCancelSponsorshipGroupName }]
		: []}
	warning="You can submit a new sponsorship request later if needed."
	confirmLabel="Cancel request"
	busyLabel="Cancelling…"
	cancelLabel="Keep request"
	tone="danger"
	busy={sponsorshipCancelInFlight}
	returnFocusEl={cancelSponsorshipReturnFocusEl}
	onCancel={closeCancelSponsorshipConfirm}
	onConfirm={confirmCancelSponsorship}
/>
