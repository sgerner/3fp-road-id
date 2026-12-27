<script>
	import { onDestroy, onMount, tick } from 'svelte';
	import { enhance } from '$app/forms';
	import { formatDistanceToNow } from 'date-fns';
	import { fade } from 'svelte/transition';
	import IconUsers from '@lucide/svelte/icons/users';
	import IconExternalLink from '@lucide/svelte/icons/external-link';
	import IconFilter from '@lucide/svelte/icons/funnel';
	import IconArrowUpDown from '@lucide/svelte/icons/arrow-up-down';
	import IconSparkles from '@lucide/svelte/icons/sparkles';
	import IconSearch from '@lucide/svelte/icons/search';
	import IconRefreshCw from '@lucide/svelte/icons/refresh-cw';
	import IconTrash2 from '@lucide/svelte/icons/trash';
	import IconImageUp from '@lucide/svelte/icons/image-up';
	import IconX from '@lucide/svelte/icons/x';
	import IconSend from '@lucide/svelte/icons/send';
	import IconWand2 from '@lucide/svelte/icons/wand-sparkles';
	import IconLink from '@lucide/svelte/icons/link';
	import IconChevronLeft from '@lucide/svelte/icons/chevron-left';
	import IconAlertCircle from '@lucide/svelte/icons/circle-alert';
	import IconCheck from '@lucide/svelte/icons/check';
	import AdminHero from '#lib/components/admin/AdminHero.svelte';
	import ConfirmDialog from '#lib/components/ui/ConfirmDialog.svelte';
	import CopyStatusButton from '#lib/components/ui/CopyStatusButton.svelte';
	import {
		acquireDocumentScrollLock,
		isDialogBackdropClick,
		restoreDialogFocus
	} from '#lib/components/ui/modalDialog.js';
	import SliderImageFramer from '#lib/components/ui/SliderImageFramer.svelte';

	/** @type {Record<string, any>} */
	let { data, form } = $props();
	let removedGroupIds = $state(new Set());
	const groups = $derived((data.groups || []).filter((group) => !removedGroupIds.has(group.id)));
	const total = $derived(groups.length);

	/** @type {any} */
	let selectedGroupId = $state(null);
	/** @type {any} */
	let messageByGroup = $state({});
	/** @type {any} */
	let subjectByGroup = $state({});
	/** @type {any} */
	let emailStatusByGroup = $state({});
	let sending = $state(false);
	let generating = $state(false);
	let enriching = $state(false);
	let deletingGroup = $state(false);
	/** @type {any} */
	let confirmDeleteFor = $state(null);

	let imageModalOpen = $state(false);
	let imageEditTarget = $state('logo');
	let imageEditGroupId = $state('');
	let imageUrlDraft = $state('');
	let imagePreviewSrc = $state('');
	let cropScale = $state(1);
	let cropPanX = $state(0);
	let cropPanY = $state(0);
	let cropReady = $state(false);
	/** @type {any} */
	let cropFramer = $state(null);
	let savingAssets = $state(false);
	let logoCroppedDataUrl = $state('');
	let coverCroppedDataUrl = $state('');
	/** @type {any} */
	let imageFormEl = $state(null);
	/** @type {any} */
	let generateFormEl = $state(null);
	/** @type {HTMLFormElement | null} */
	let deleteGroupFormEl = $state(null);
	/** @type {HTMLDialogElement | null} */
	let imageDialogEl = $state(null);
	/** @type {HTMLDialogElement | null} */
	let mobileDetailDialogEl = $state(null);
	/** @type {HTMLButtonElement | null} */
	let mobileBackBtnEl = $state(null);
	/** @type {HTMLButtonElement | null} */
	let deleteTriggerBtnEl = $state(null);
	/** @type {HTMLInputElement | null} */
	let searchInputEl = $state(null);
	let isDesktopViewport = $state(true);
	/** @type {HTMLElement | null} */
	let mobileSheetReturnFocus = null;
	let suppressMobileSheetCloseHandling = false;
	/** @type {(() => void) | null} */
	let releaseMobileSheetScrollLock = null;
	/** @type {(() => void) | null} */
	let releaseImageDialogScrollLock = null;
	/** @type {HTMLElement | null} */
	let imageDialogReturnFocusEl = null;
	/** @type {((outcome: { deleted: boolean; nextGroupId: string | null }) => void) | null} */
	let pendingDeleteResolve = null;

	function lockImageDialogScroll() {
		if (!releaseImageDialogScrollLock) {
			releaseImageDialogScrollLock = acquireDocumentScrollLock();
		}
	}

	function unlockImageDialogScroll() {
		releaseImageDialogScrollLock?.();
		releaseImageDialogScrollLock = null;
	}

	/**
	 * @param {HTMLElement | null} triggerEl
	 */
	async function restoreImageDialogFocus(triggerEl) {
		await tick();
		restoreDialogFocus(triggerEl, [() => mobileBackBtnEl, () => searchInputEl]);
	}

	// Keep the native dialog in step with imageModalOpen, with its own reference-counted
	// scroll lock so stacked mobile dialogs keep the document locked until all close.
	$effect(() => {
		if (!imageDialogEl) return;
		if (imageModalOpen && !imageDialogEl.open) {
			lockImageDialogScroll();
			try {
				imageDialogEl.showModal();
			} catch (error) {
				unlockImageDialogScroll();
				throw error;
			}
			if (!imageDialogEl.open) {
				unlockImageDialogScroll();
			}
		} else if (!imageModalOpen && imageDialogEl.open) {
			imageDialogEl.close();
			unlockImageDialogScroll();
		}
	});

	const selectedGroup = $derived(groups.find((group) => group.id === selectedGroupId) || null);
	const confirmDeleteGroup = $derived(
		confirmDeleteFor ? groups.find((group) => group.id === confirmDeleteFor) || null : null
	);

	function isDesktopOutreachViewport() {
		return typeof window === 'undefined' || window.matchMedia('(min-width: 64rem)').matches;
	}

	function unlockMobileSheetScroll() {
		releaseMobileSheetScrollLock?.();
		releaseMobileSheetScrollLock = null;
	}

	/**
	 * @param {HTMLElement | null} targetEl
	 */
	async function restoreElementFocus(targetEl) {
		await tick();
		if (targetEl && targetEl.isConnected && typeof targetEl.focus === 'function') {
			targetEl.focus({ preventScroll: true });
		}
	}

	/**
	 * @param {string | null} nextGroupId
	 */
	async function focusAfterGroupDelete(nextGroupId) {
		await tick();
		await tick();
		if (nextGroupId && typeof document !== 'undefined') {
			const nextButton = document.querySelector(`[data-outreach-group-id="${nextGroupId}"]`);
			if (nextButton instanceof HTMLElement && nextButton.isConnected) {
				nextButton.focus({ preventScroll: true });
				return;
			}
		}
		if (searchInputEl && searchInputEl.isConnected) {
			searchInputEl.focus({ preventScroll: true });
		}
	}

	async function openMobileSheet() {
		if (isDesktopOutreachViewport()) return;
		await tick();
		if (!selectedGroup || isDesktopViewport || !mobileDetailDialogEl) return;
		if (!releaseMobileSheetScrollLock) {
			releaseMobileSheetScrollLock = acquireDocumentScrollLock();
		}
		try {
			if (!mobileDetailDialogEl.open) {
				mobileDetailDialogEl.showModal();
			}
		} catch (error) {
			unlockMobileSheetScroll();
			throw error;
		}
		if (!mobileDetailDialogEl.open) {
			unlockMobileSheetScroll();
			return;
		}
		await tick();
		mobileBackBtnEl?.focus?.({ preventScroll: true });
	}

	/**
	 * @param {{ clearSelection?: boolean; restoreFocus?: boolean }} [options]
	 */
	function closeMobileSheet({ clearSelection = true, restoreFocus = true } = {}) {
		const trigger = mobileSheetReturnFocus;
		if (clearSelection) {
			selectedGroupId = null;
			confirmDeleteFor = null;
		}
		if (mobileDetailDialogEl?.open) {
			suppressMobileSheetCloseHandling = true;
			mobileDetailDialogEl.close();
		}
		unlockMobileSheetScroll();
		if (restoreFocus) {
			mobileSheetReturnFocus = null;
			void restoreElementFocus(trigger);
		} else if (clearSelection) {
			mobileSheetReturnFocus = null;
		}
	}

	/**
	 * @param {Event} event
	 */
	function handleMobileSheetCancel(event) {
		event.preventDefault();
		closeMobileSheet({ clearSelection: true, restoreFocus: true });
	}

	function handleMobileSheetClose() {
		if (suppressMobileSheetCloseHandling) {
			suppressMobileSheetCloseHandling = false;
			unlockMobileSheetScroll();
			return;
		}
		const trigger = mobileSheetReturnFocus;
		mobileSheetReturnFocus = null;
		selectedGroupId = null;
		confirmDeleteFor = null;
		unlockMobileSheetScroll();
		void restoreElementFocus(trigger);
	}

	onMount(() => {
		const desktopQuery = window.matchMedia('(min-width: 64rem)');
		isDesktopViewport = desktopQuery.matches;

		/** @param {MediaQueryListEvent} event */
		const handleDesktopQueryChange = (event) => {
			isDesktopViewport = event.matches;
			if (event.matches) {
				closeMobileSheet({ clearSelection: false, restoreFocus: false });
			} else if (selectedGroup) {
				void openMobileSheet();
			}
		};

		desktopQuery.addEventListener('change', handleDesktopQueryChange);
		return () => {
			desktopQuery.removeEventListener('change', handleDesktopQueryChange);
		};
	});

	onDestroy(() => {
		unlockMobileSheetScroll();
		unlockImageDialogScroll();
		if (pendingDeleteResolve) {
			const resolvePending = pendingDeleteResolve;
			pendingDeleteResolve = null;
			resolvePending({ deleted: false, nextGroupId: null });
		}
	});

	async function confirmDeleteGroupAction() {
		if (!confirmDeleteGroup || !deleteGroupFormEl) {
			confirmDeleteFor = null;
			return;
		}
		/** @type {{ deleted: boolean; nextGroupId: string | null }} */
		const outcome = await new Promise((resolveOutcome) => {
			pendingDeleteResolve = resolveOutcome;
			deleteGroupFormEl?.requestSubmit?.();
		});
		confirmDeleteFor = null;
		if (outcome.deleted) {
			queueMicrotask(() => {
				void focusAfterGroupDelete(outcome.nextGroupId);
			});
		}
	}

	function enhanceWithFlag(setFlag) {
		return () => {
			setFlag(true);
			return async ({ update, result }) => {
				await update();
				if (result?.type === 'success') {
					if (result?.data?.selectedGroupId) {
						selectedGroupId = result.data.selectedGroupId;
					}
					if (result?.data?.generatedMessage && result?.data?.selectedGroupId) {
						messageByGroup = {
							...messageByGroup,
							[result.data.selectedGroupId]: result.data.generatedMessage
						};
					}
					if (result?.data?.generatedSubject && result?.data?.selectedGroupId) {
						subjectByGroup = {
							...subjectByGroup,
							[result.data.selectedGroupId]: result.data.generatedSubject
						};
					}
					if (result?.data?.emailSent && result?.data?.selectedGroupId) {
						emailStatusByGroup = {
							...emailStatusByGroup,
							[result.data.selectedGroupId]: {
								type: 'success',
								message: 'Email sent and outreach logged.'
							}
						};
					}
					if (result?.data?.deletedGroupId) {
						const deletedId = result.data.deletedGroupId;
						const deletedIndex = groups.findIndex((group) => group.id === deletedId);
						const remainingGroups = groups.filter((group) => group.id !== deletedId);
						const nextGroup =
							remainingGroups.length > 0
								? remainingGroups[Math.min(Math.max(deletedIndex, 0), remainingGroups.length - 1)]
								: null;
						const nextGroupId = nextGroup?.id ? String(nextGroup.id) : null;
						removedGroupIds = new Set([...removedGroupIds, deletedId]);
						confirmDeleteFor = null;
						if (selectedGroupId === deletedId) {
							closeMobileSheet({ clearSelection: true, restoreFocus: false });
						}
						if (pendingDeleteResolve) {
							const resolvePending = pendingDeleteResolve;
							pendingDeleteResolve = null;
							resolvePending({ deleted: true, nextGroupId });
						} else {
							void focusAfterGroupDelete(nextGroupId);
						}
					}
				} else if (result?.type === 'failure' && result?.data?.selectedGroupId) {
					emailStatusByGroup = {
						...emailStatusByGroup,
						[result.data.selectedGroupId]: {
							type: 'error',
							message: result.data.error || 'Unable to send email.'
						}
					};
				}
				if (pendingDeleteResolve) {
					const resolvePending = pendingDeleteResolve;
					pendingDeleteResolve = null;
					resolvePending({ deleted: false, nextGroupId: null });
				}
				setFlag(false);
			};
		};
	}

	$effect(() => {
		if (!selectedGroup) return;
		const id = selectedGroup.id;
		if (!subjectByGroup[id]) {
			subjectByGroup = {
				...subjectByGroup,
				[id]: `Quick hello from 3 Feet Please for ${selectedGroup.name}`
			};
		}
	});

	async function copyText(value) {
		const text = String(value || '').trim();
		if (!text) return;
		try {
			await navigator.clipboard.writeText(text);
		} catch {
			// Ignore clipboard failures when opening external social profiles
		}
	}

	async function openProfileAndCopy(url, message, event) {
		event?.stopPropagation?.();
		await copyText(message);
		window.open(url, '_blank', 'noopener,noreferrer');
	}

	function getMessage(group) {
		return messageByGroup[group.id] || '';
	}

	function setMessage(groupId, value) {
		messageByGroup = { ...messageByGroup, [groupId]: value };
	}

	function getSubject(group) {
		return subjectByGroup[group.id] || `Quick hello from 3 Feet Please for ${group.name}`;
	}

	function setSubject(groupId, value) {
		subjectByGroup = { ...subjectByGroup, [groupId]: value };
	}

	function getEmailStatus(groupId) {
		return emailStatusByGroup[groupId] || null;
	}

	function getContactItems(group) {
		const items = [];
		if (group.public_contact_email) items.push({ key: 'email', label: 'Email' });
		for (const [platform, url] of Object.entries(group.social_links || {})) {
			if (!url || platform === 'cover_photo_alt' || platform === 'instagram_posts') continue;
			items.push({ key: platform, label: platform });
		}
		return items;
	}

	/**
	 * @param {any} group
	 * @param {EventTarget | null} [trigger]
	 */
	function selectGroup(group, trigger = null) {
		mobileSheetReturnFocus =
			trigger instanceof HTMLElement
				? trigger
				: typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
					? document.activeElement
					: null;
		const desktop = isDesktopOutreachViewport();
		isDesktopViewport = desktop;
		selectedGroupId = group.id;
		confirmDeleteFor = null;
		emailStatusByGroup = { ...emailStatusByGroup, [group.id]: null };
		generating = true;
		if (!desktop) {
			void openMobileSheet();
		}
		void tick().then(() => generateFormEl?.requestSubmit?.());
	}

	function hasSocials(group) {
		return Object.entries(group.social_links || {}).some(
			([platform, url]) =>
				platform !== 'cover_photo_alt' && platform !== 'instagram_posts' && Boolean(url)
		);
	}

	/**
	 * @param {any} group
	 * @param {'logo' | 'cover'} target
	 * @param {EventTarget | null} [trigger]
	 */
	function openImageModal(group, target, trigger = null) {
		imageDialogReturnFocusEl =
			trigger instanceof HTMLElement
				? trigger
				: typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
					? document.activeElement
					: null;
		imageEditTarget = target;
		imageEditGroupId = group.id;
		imageUrlDraft = target === 'logo' ? group.logo_url || '' : group.cover_photo_url || '';
		imagePreviewSrc = imageUrlDraft;
		cropScale = 1;
		cropPanX = 0;
		cropPanY = 0;
		cropReady = false;
		logoCroppedDataUrl = '';
		coverCroppedDataUrl = '';
		imageModalOpen = true;
	}

	function closeImageModal() {
		if (savingAssets) return;
		imageModalOpen = false;
	}

	/**
	 * @param {Event} event
	 */
	function handleImageDialogCancel(event) {
		event.preventDefault();
		event.stopPropagation();
		closeImageModal();
	}

	function handleImageDialogClose() {
		if (imageDialogEl?.open) return;
		const triggerEl = imageDialogReturnFocusEl;
		imageDialogReturnFocusEl = null;
		unlockImageDialogScroll();
		imageModalOpen = false;
		void restoreImageDialogFocus(triggerEl);
	}

	/**
	 * @param {MouseEvent} event
	 */
	function handleImageDialogClick(event) {
		if (isDialogBackdropClick(event)) {
			event.stopPropagation();
			closeImageModal();
		}
	}

	async function onImageFileSelected(event) {
		const file = event?.target?.files?.[0];
		if (!file) return;
		const reader = new FileReader();
		reader.onload = () => (imagePreviewSrc = String(reader.result || ''));
		reader.readAsDataURL(file);
	}

	function applyUrlPreview() {
		imagePreviewSrc = imageUrlDraft;
	}

	async function prepareCroppedAndSubmit() {
		if (!imagePreviewSrc && imageUrlDraft) {
			imageFormEl?.requestSubmit?.();
			return;
		}
		const exported = await cropFramer?.exportCroppedImage({ quality: 0.9 });
		if (!exported?.dataUrl) {
			imageFormEl?.requestSubmit?.();
			return;
		}
		if (imageEditTarget === 'logo') logoCroppedDataUrl = exported.dataUrl;
		else coverCroppedDataUrl = exported.dataUrl;
		await Promise.resolve();
		imageFormEl?.requestSubmit?.();
	}

	function getSortValue(group) {
		const sort = data.sort || 'priority';
		// Solid tags keep dark text readable on asphalt rows and on the lemon selected/hover row.
		const NEUTRAL_TAG = 'bg-surface-800 text-surface-50';
		const PRIORITY_TAG = 'bg-tertiary-500 text-surface-950';
		switch (sort) {
			case 'priority':
				return { label: 'Priority', value: group.priority_score, tag: PRIORITY_TAG };
			case 'completeness':
				return {
					label: 'Complete',
					value: `${group.completeness}%`,
					tag:
						group.completeness >= 80
							? 'bg-success-500 text-surface-950'
							: group.completeness >= 50
								? 'bg-warning-500 text-surface-950'
								: 'bg-error-500 text-surface-950'
				};
			case 'newest':
				return {
					label: 'Added',
					value: group.enrichment?.created_at
						? formatDistanceToNow(new Date(group.enrichment.created_at), { addSuffix: true })
						: 'Unknown',
					tag: NEUTRAL_TAG
				};
			case 'stale':
				return {
					label: 'Last',
					value: group.last_contact
						? formatDistanceToNow(new Date(group.last_contact.contacted_at), { addSuffix: true })
						: 'Never',
					tag: NEUTRAL_TAG
				};
			default:
				return { label: 'Priority', value: group.priority_score, tag: PRIORITY_TAG };
		}
	}
</script>

<svelte:head>
	<title>Group Outreach | Admin</title>
	<meta name="robots" content="noindex,nofollow" />
</svelte:head>

<AdminHero eyebrow="Groups" title="Group Outreach">
	{total} groups waiting for outreach
</AdminHero>

<!-- FILTERS -->
<section
	class="bg-surface-900 border-surface-800 border-b-2 px-6 py-5 sm:px-10 lg:px-14"
	aria-label="Outreach filters"
>
	<form method="GET" class="flex flex-wrap gap-3" transition:fade>
		<div class="relative min-w-0 flex-[1_1_16rem]">
			<IconSearch
				class="text-surface-300 pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2"
			/>
			<input
				bind:this={searchInputEl}
				type="search"
				name="q"
				aria-label="Search groups"
				value={data.q || ''}
				placeholder="Search groups..."
				class="input pl-9"
			/>
		</div>
		<div class="relative min-w-0 flex-[1_1_11rem]">
			<IconFilter
				class="text-surface-300 pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2"
			/>
			<select
				name="contact"
				aria-label="Filter by contact type"
				class="select pl-9"
				value={data.contact || 'all'}
			>
				<option value="all">All contacts</option>
				<option value="email">Has email</option>
				<option value="social">Has social</option>
				<option value="none">No contacts</option>
			</select>
		</div>
		<div class="relative min-w-0 flex-[1_1_14rem]">
			<IconFilter
				class="text-surface-300 pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2"
			/>
			<select
				name="min_completeness"
				aria-label="Minimum completeness"
				class="select pl-9"
				value={String(data.minCompleteness || 0)}
			>
				<option value="0">Any completeness</option>
				<option value="40">40%+ complete</option>
				<option value="60">60%+ complete</option>
				<option value="80">80%+ complete</option>
			</select>
		</div>
		<div class="flex min-w-0 flex-[1_1_21rem] items-center gap-3">
			<div class="relative min-w-0 flex-1">
				<IconArrowUpDown
					class="text-surface-300 pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2"
				/>
				<select
					name="sort"
					aria-label="Sort groups"
					class="select pl-9"
					value={data.sort || 'priority'}
				>
					<option value="priority">Priority (high first)</option>
					<option value="completeness">Most complete</option>
					<option value="newest">Newest first</option>
					<option value="stale">Stalest contact</option>
				</select>
			</div>
			<button type="submit" class="btn preset-filled-primary-500 px-4">Apply</button>
		</div>
	</form>
</section>

<div class="grid flex-1 grid-cols-1 lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
	<!-- GROUP LIST (one list for every screen size) -->
	<section
		class="bg-surface-900 border-surface-800 border-t-secondary-500 min-w-0 border-t-4 lg:border-r-2"
		aria-label="Groups awaiting outreach"
	>
		<ul
			class="m-0 flex min-w-0 list-none flex-col p-0 lg:max-h-[calc(100dvh-11rem)] lg:overflow-y-auto"
		>
			{#each groups as g (g.id)}
				{@const sortInfo = getSortValue(g)}
				{@const contacts = getContactItems(g)}
				{@const isSelected = selectedGroupId === g.id}
				{@const muted = isSelected ? '' : 'text-surface-300 group-hover:text-surface-950'}
				<li class="border-surface-800 min-w-0 border-b">
					<button
						type="button"
						data-outreach-group-id={g.id}
						aria-pressed={isSelected}
						class="group flex w-full min-w-0 cursor-pointer flex-col gap-2 px-5 py-3 text-left transition {isSelected
							? 'bg-primary-500 text-surface-950'
							: 'hover:bg-primary-500 hover:text-surface-950'}"
						onclick={(event) => selectGroup(g, event.currentTarget)}
					>
						<span class="flex w-full min-w-0 items-center gap-3">
							{#if g.logo_url}
								<img
									src={g.logo_url}
									alt=""
									class="bg-surface-50 h-10 w-10 shrink-0 object-cover"
								/>
							{:else}
								<span
									class="bg-surface-50 text-surface-950 flex h-10 w-10 shrink-0 items-center justify-center"
								>
									<IconUsers class="h-4 w-4" />
								</span>
							{/if}
							<span class="min-w-0 flex-1">
								<span class="flex min-w-0 items-center gap-2">
									<span class="min-w-0 truncate text-sm font-black">{g.name}</span>
									{#if g.is_low_priority}
										<span
											class="bg-warning-500 text-surface-950 shrink-0 px-1.5 py-0.5 text-[0.65rem] font-black tracking-wide uppercase"
										>
											Low
										</span>
									{/if}
								</span>
								<span class="block truncate text-xs {muted}">{g.city}, {g.state_region}</span>
							</span>
							<span class="flex shrink-0 flex-col items-end gap-1">
								<span
									class="{sortInfo.tag} px-2 py-0.5 text-xs font-black whitespace-nowrap tabular-nums"
								>
									{sortInfo.value}
								</span>
								<span class="text-[0.65rem] font-bold tracking-[0.14em] uppercase {muted}">
									{sortInfo.label}
								</span>
							</span>
						</span>
						<span class="flex flex-wrap gap-1">
							{#each contacts.slice(0, 4) as c}
								<span class="bg-surface-800 text-surface-50 px-1.5 py-0.5 text-xs">{c.label}</span>
							{/each}
							{#if contacts.length > 4}
								<span class="bg-surface-800 text-surface-50 px-1.5 py-0.5 text-xs">
									+{contacts.length - 4}
								</span>
							{/if}
						</span>
					</button>
				</li>
			{:else}
				<li class="flex flex-col items-center gap-3 px-6 py-16 text-center">
					<span class="bg-surface-50 text-surface-950 flex h-12 w-12 items-center justify-center">
						<IconSparkles class="h-6 w-6" aria-hidden="true" />
					</span>
					<p class="m-0 text-sm font-black tracking-wide uppercase">All caught up!</p>
				</li>
			{/each}
		</ul>
	</section>

	<!-- DETAIL: an inline pane from lg up; below lg, detailContent renders inside the native
	     <dialog> sheet below so form IDs and generateFormEl are rendered at most once. -->
	<section class="hidden min-w-0 lg:block" aria-label="Outreach details">
		{#if selectedGroup && isDesktopViewport}
			<div class="lg:sticky lg:top-4">
				{@render detailContent(selectedGroup)}
			</div>
		{:else}
			<div class="lg:sticky lg:top-4">
				<div
					class="flex min-h-[24rem] flex-col items-start justify-center gap-5 px-10 py-12 lg:px-14"
				>
					<span class="bg-secondary-500 text-surface-50 flex h-16 w-16 items-center justify-center">
						<IconSend class="h-8 w-8" aria-hidden="true" />
					</span>
					<h2 class="m-0 text-3xl leading-[0.92] sm:text-4xl">Select a group</h2>
					<p class="text-surface-300 m-0 max-w-md text-base leading-snug font-medium">
						Choose a group to compose your outreach message.
					</p>
				</div>
			</div>
		{/if}
	</section>
</div>

<dialog
	bind:this={mobileDetailDialogEl}
	aria-label="Outreach details"
	oncancel={handleMobileSheetCancel}
	onclose={handleMobileSheetClose}
	class="bg-surface-950 text-surface-50 border-primary-500 backdrop:bg-surface-950/80 fixed inset-x-0 top-[var(--app-header-height,0px)] bottom-0 m-0 hidden h-[calc(100dvh-var(--app-header-height,0px))] max-h-none w-full max-w-none flex-col overflow-hidden border-0 border-t-4 p-0 open:flex lg:hidden"
>
	{#if selectedGroup && !isDesktopViewport}
		<div
			class="border-surface-800 bg-surface-900 flex shrink-0 items-center justify-between border-b-2 px-4 py-3"
		>
			<button
				bind:this={mobileBackBtnEl}
				type="button"
				class="btn btn-sm preset-outlined-surface-500"
				onclick={() => closeMobileSheet({ clearSelection: true, restoreFocus: true })}
			>
				<IconChevronLeft class="h-4 w-4" aria-hidden="true" /> Back
			</button>
			<span class="text-surface-300 text-xs font-bold tracking-[0.22em] uppercase">Outreach</span>
			<div class="w-16"></div>
		</div>
		<div class="min-h-0 flex-1 overflow-y-auto">
			{@render detailContent(selectedGroup)}
		</div>
	{/if}
</dialog>

{#snippet detailContent(group)}
	<form
		bind:this={generateFormEl}
		method="POST"
		action="?/generate"
		use:enhance={enhanceWithFlag((v) => (generating = v))}
		class="hidden"
	>
		<input type="hidden" name="group_id" value={group.id} />
	</form>

	<!-- Group header -->
	<div class="border-surface-800 flex items-center gap-4 border-b-2 px-6 py-5">
		{#if group.logo_url}
			<img src={group.logo_url} alt="" class="bg-surface-50 h-14 w-14 shrink-0 object-cover" />
		{:else}
			<span
				class="bg-surface-50 text-surface-950 flex h-14 w-14 shrink-0 items-center justify-center"
			>
				<IconUsers class="h-6 w-6" />
			</span>
		{/if}
		<div class="min-w-0 flex-1">
			<div class="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2">
				<h2 class="m-0 max-w-full min-w-0 truncate text-2xl leading-tight">{group.name}</h2>
				<a
					href="/groups/{group.slug}"
					target="_blank"
					class="btn btn-sm preset-outlined-surface-500 shrink-0"
					onclick={(event) => event.stopPropagation()}
				>
					<IconExternalLink class="h-4 w-4" />
					Open group
				</a>
			</div>
			<p class="text-surface-300 m-0 text-sm">{group.city}, {group.state_region}</p>
		</div>
	</div>

	<!-- Compose -->
	<section class="flex flex-col gap-4 px-6 py-6" aria-label="Compose message">
		<div class="flex items-center justify-between gap-3">
			<h3 class="m-0 flex items-center gap-2 text-lg">
				<IconSend class="text-primary-500 h-4 w-4" aria-hidden="true" />
				Compose Message
			</h3>
			<p class="text-surface-300 m-0 text-xs" role="status">
				{generating ? 'Writing draft…' : ''}
			</p>
		</div>

		{#if group.public_contact_email}
			<form
				method="POST"
				action="?/sendMessage"
				use:enhance={enhanceWithFlag((v) => (sending = v))}
				class="flex flex-col gap-4"
			>
				<input type="hidden" name="group_id" value={group.id} />
				<div class="flex flex-col gap-2">
					<label
						class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
						for={`subject-${group.id}`}>Subject</label
					>
					<input
						id={`subject-${group.id}`}
						type="text"
						name="subject"
						class="input"
						value={getSubject(group)}
						oninput={(e) => setSubject(group.id, e.currentTarget.value)}
						disabled={generating}
					/>
				</div>
				<div class="flex flex-col gap-2">
					<label
						class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
						for={`message-${group.id}`}>Message</label
					>
					<textarea
						id={`message-${group.id}`}
						name="content"
						class="textarea min-h-44 w-full text-sm leading-relaxed"
						value={getMessage(group)}
						oninput={(e) => setMessage(group.id, e.currentTarget.value)}
						disabled={generating}></textarea>
				</div>
				<div class="flex flex-wrap items-center gap-4">
					<button
						type="submit"
						class="btn preset-filled-primary-500 px-7 py-3"
						disabled={sending || generating}
					>
						{#if sending}
							<IconRefreshCw class="h-4 w-4 motion-safe:animate-spin" />
						{:else}
							<IconSend class="h-4 w-4" />
						{/if}
						{sending ? 'Sending...' : 'Send Email'}
					</button>
					{#if getEmailStatus(group.id)?.type === 'success'}
						<span
							class="text-success-500 flex items-center gap-1.5 text-sm font-bold"
							role="status"
						>
							<IconCheck class="h-4 w-4" aria-hidden="true" />
							{getEmailStatus(group.id)?.message}
						</span>
					{:else if getEmailStatus(group.id)?.type === 'error'}
						<span class="text-error-500 flex items-center gap-1.5 text-sm font-bold" role="alert">
							<IconAlertCircle class="h-4 w-4" aria-hidden="true" />
							{getEmailStatus(group.id)?.message}
						</span>
					{/if}
				</div>
			</form>
		{:else}
			<div class="flex flex-col gap-2">
				<label
					class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
					for={`message-${group.id}`}>Message</label
				>
				<textarea
					id={`message-${group.id}`}
					class="textarea min-h-44 w-full text-sm leading-relaxed"
					value={getMessage(group)}
					oninput={(e) => setMessage(group.id, e.currentTarget.value)}
					disabled={generating}></textarea>
			</div>
			<div class="text-warning-500 flex items-center gap-2 text-sm font-bold">
				<IconAlertCircle class="h-4 w-4" />
				<span>No public email. Use social DMs below.</span>
			</div>
		{/if}

		{#if hasSocials(group)}
			<div class="flex flex-wrap gap-2 pt-2">
				{#each Object.entries(group.social_links || {}).filter(([platform, url]) => platform !== 'cover_photo_alt' && platform !== 'instagram_posts' && Boolean(url) && !String(url).includes('instagram.com/p/')) as [platform, url]}
					<button
						type="button"
						class="btn btn-sm preset-outlined-surface-500"
						onclick={(event) => openProfileAndCopy(url, getMessage(group), event)}
						disabled={generating}
					>
						Open {platform.replace(/_/g, ' ')}
					</button>
				{/each}
				<CopyStatusButton
					class="btn btn-sm preset-filled-secondary-500"
					value={getMessage(group)}
					disabled={generating}
					label="Copy"
					copiedLabel="Copied!"
					iconClass="h-3.5 w-3.5"
					ariaLabel={`Copy outreach message for ${group.name}`}
					successMessage={`Outreach message copied for ${group.name}.`}
					errorMessage="Unable to copy outreach message."
				/>
			</div>
		{/if}
	</section>

	<!-- Actions -->
	<div class="bg-surface-900 border-surface-800 flex flex-wrap gap-2 border-y-2 px-6 py-4">
		<CopyStatusButton
			class="btn btn-sm preset-outlined-surface-500"
			value={group.claim_url}
			label="Claim URL"
			copiedLabel="Copied!"
			icon={IconLink}
			iconClass="h-3.5 w-3.5"
			stopPropagation
			ariaLabel={`Copy Claim URL for ${group.name}`}
			successMessage={`Claim URL copied for ${group.name}.`}
			errorMessage="Unable to copy claim URL."
		/>
		<form
			method="POST"
			action="?/enrich"
			use:enhance={enhanceWithFlag((v) => (enriching = v))}
			class="contents"
		>
			<input type="hidden" name="group_id" value={group.id} />
			<button type="submit" class="btn btn-sm preset-filled-secondary-500" disabled={enriching}>
				<IconWand2 class="h-3.5 w-3.5 {enriching ? 'motion-safe:animate-spin' : ''}" />
				{enriching ? 'Enriching...' : 'Enrich'}
			</button>
		</form>
		<form method="POST" action="?/toggleLowPriority" use:enhance class="contents">
			<input type="hidden" name="group_id" value={group.id} />
			<input type="hidden" name="value" value={group.is_low_priority ? 'false' : 'true'} />
			<button
				type="submit"
				class="btn btn-sm {group.is_low_priority
					? 'preset-outlined-surface-500'
					: 'preset-outlined-warning-500'}"
			>
				{group.is_low_priority ? 'Restore' : 'Low Priority'}
			</button>
		</form>
		<button
			bind:this={deleteTriggerBtnEl}
			type="button"
			class="btn btn-sm preset-outlined-error-500"
			aria-label="Delete group"
			onclick={() => (confirmDeleteFor = group.id)}
		>
			<IconTrash2 class="h-3.5 w-3.5" aria-hidden="true" />
		</button>
	</div>

	<!-- Assets & stats -->
	<div class="flex flex-wrap items-center gap-x-6 gap-y-4 px-6 py-5">
		<div class="flex items-center gap-2">
			<div
				class="bg-surface-50 text-surface-950 flex h-10 w-10 items-center justify-center overflow-hidden"
			>
				{#if group.logo_url}
					<img src={group.logo_url} alt="" class="h-full w-full object-cover" />
				{:else}
					<IconImageUp class="h-4 w-4" />
				{/if}
			</div>
			<button
				type="button"
				class="text-surface-300 hover:text-primary-500 focus-visible:outline-primary-500 inline-flex min-h-9 min-w-9 cursor-pointer items-center justify-center px-2 text-xs font-black tracking-[0.14em] uppercase transition focus-visible:outline-2 focus-visible:outline-offset-2 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
				aria-label="Edit logo"
				onclick={(event) => openImageModal(group, 'logo', event.currentTarget)}
			>
				Edit
			</button>
		</div>
		<div class="flex items-center gap-2">
			<div
				class="bg-surface-50 text-surface-950 flex h-10 w-16 items-center justify-center overflow-hidden"
			>
				{#if group.cover_photo_url}
					<img src={group.cover_photo_url} alt="" class="h-full w-full object-cover" />
				{:else}
					<IconImageUp class="h-4 w-4" />
				{/if}
			</div>
			<button
				type="button"
				class="text-surface-300 hover:text-primary-500 focus-visible:outline-primary-500 inline-flex min-h-9 min-w-9 cursor-pointer items-center justify-center px-2 text-xs font-black tracking-[0.14em] uppercase transition focus-visible:outline-2 focus-visible:outline-offset-2 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
				aria-label="Edit cover"
				onclick={(event) => openImageModal(group, 'cover', event.currentTarget)}
			>
				Edit
			</button>
		</div>
		<dl class="m-0 ml-auto flex flex-wrap items-center gap-6">
			<div class="border-surface-700 flex flex-col-reverse gap-1 border-l-2 pl-3">
				<dt class="text-surface-300 text-[0.65rem] font-bold tracking-[0.16em] uppercase">
					Complete
				</dt>
				<dd
					class="m-0 text-xl leading-none font-black italic tabular-nums {group.completeness >= 80
						? 'text-success-500'
						: group.completeness >= 50
							? 'text-warning-500'
							: 'text-error-500'}"
				>
					{group.completeness}%
				</dd>
			</div>
			<div class="border-surface-700 flex flex-col-reverse gap-1 border-l-2 pl-3">
				<dt class="text-surface-300 text-[0.65rem] font-bold tracking-[0.16em] uppercase">
					Priority
				</dt>
				<dd class="text-tertiary-500 m-0 text-xl leading-none font-black italic tabular-nums">
					{group.priority_score}
				</dd>
			</div>
			<div class="border-surface-700 flex flex-col-reverse gap-1 border-l-2 pl-3">
				<dt class="text-surface-300 text-[0.65rem] font-bold tracking-[0.16em] uppercase">
					Contacts
				</dt>
				<dd class="m-0 text-xl leading-none font-black italic tabular-nums">
					{group.contacts_count}
				</dd>
			</div>
		</dl>
	</div>
{/snippet}

<!-- m-auto: Tailwind's reset zeroes the margin that centers a modal dialog. -->
<dialog
	bind:this={imageDialogEl}
	aria-labelledby="image-editor-heading"
	oncancel={handleImageDialogCancel}
	onclose={handleImageDialogClose}
	onclick={handleImageDialogClick}
	class="bg-surface-950 text-surface-50 border-surface-700 border-t-primary-500 backdrop:bg-surface-950/80 m-auto max-h-[92dvh] w-full max-w-[min(32rem,calc(100%-2rem))] flex-col overflow-hidden border-2 border-t-4 p-0 open:flex"
>
	{#if imageModalOpen}
		<div class="flex min-h-0 flex-1 flex-col overflow-hidden">
			<!-- Header -->
			<div
				class="border-surface-800 flex shrink-0 items-center justify-between border-b-2 px-4 py-2.5 sm:px-5 sm:py-4"
			>
				<div class="flex items-center gap-2">
					<IconImageUp class="text-primary-500 h-5 w-5" aria-hidden="true" />
					<h2 id="image-editor-heading" class="m-0 text-base sm:text-xl">
						Edit {imageEditTarget === 'logo' ? 'Logo' : 'Cover'}
					</h2>
				</div>
				<button
					type="button"
					class="border-surface-500 bg-surface-950 text-surface-50 hover:border-primary-500 hover:bg-primary-500 hover:text-surface-950 focus-visible:outline-primary-500 inline-flex h-9 min-h-9 w-9 min-w-9 items-center justify-center border-2 transition focus-visible:outline-2 focus-visible:outline-offset-2 pointer-coarse:h-11 pointer-coarse:min-h-11 pointer-coarse:w-11 pointer-coarse:min-w-11"
					aria-label="Close image editor"
					disabled={savingAssets}
					onclick={closeImageModal}
				>
					<IconX class="h-5 w-5" aria-hidden="true" />
				</button>
			</div>

			<!-- Framer + Source Controls -->
			<div class="flex min-h-0 flex-1 flex-col overflow-hidden px-4 py-2.5 sm:p-5">
				<SliderImageFramer
					bind:this={cropFramer}
					src={imagePreviewSrc}
					target={imageEditTarget}
					alt={imageEditTarget === 'logo'
						? 'Group logo framing preview'
						: 'Group cover framing preview'}
					bind:zoom={cropScale}
					bind:panX={cropPanX}
					bind:panY={cropPanY}
					bind:ready={cropReady}
					compact
				>
					<div class="flex flex-col gap-3">
						<div
							class="border-surface-500 grid grid-cols-2 border-2"
							role="group"
							aria-label="Image source"
						>
							<button
								type="button"
								class="focus-visible:outline-primary-500 inline-flex min-h-9 cursor-pointer items-center justify-center px-3 py-2 text-sm font-black tracking-wide uppercase transition focus-visible:outline-2 focus-visible:outline-offset-[-2px] pointer-coarse:min-h-11 pointer-coarse:min-w-11 {imageUrlDraft
									? 'bg-primary-500 text-surface-950'
									: 'text-surface-300 hover:text-surface-50'}"
								onclick={() => {
									imageUrlDraft = imagePreviewSrc || '';
								}}
							>
								URL
							</button>
							<label
								class="focus-within:outline-primary-500 inline-flex min-h-9 cursor-pointer items-center justify-center px-3 py-2 text-center text-sm font-black tracking-wide uppercase transition focus-within:outline-2 focus-within:outline-offset-[-2px] pointer-coarse:min-h-11 pointer-coarse:min-w-11 {imagePreviewSrc &&
								!imageUrlDraft
									? 'bg-primary-500 text-surface-950'
									: 'text-surface-300 hover:text-surface-50'}"
							>
								Upload
								<input
									type="file"
									accept="image/jpeg,image/png,image/webp,image/avif,image/gif"
									class="sr-only"
									onchange={onImageFileSelected}
								/>
							</label>
						</div>

						<div class="flex gap-2">
							<input
								type="text"
								class="input min-h-9 flex-1 pointer-coarse:min-h-11"
								aria-label="Image URL"
								bind:value={imageUrlDraft}
								placeholder="https://example.com/image.jpg"
								onkeydown={(e) => e.key === 'Enter' && applyUrlPreview()}
							/>
							<button
								type="button"
								class="btn preset-outlined-surface-500 min-h-9 min-w-9 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
								onclick={applyUrlPreview}
							>
								Load
							</button>
						</div>
					</div>
				</SliderImageFramer>
			</div>

			<!-- Footer -->
			<div
				class="border-surface-800 bg-surface-900 shrink-0 border-t-2 px-4 py-2.5 sm:px-5 sm:py-4"
			>
				<form
					bind:this={imageFormEl}
					method="POST"
					action="?/updateAssets"
					use:enhance={enhanceWithFlag((v) => (savingAssets = v))}
					class="flex justify-end gap-2"
				>
					<input type="hidden" name="group_id" value={imageEditGroupId} />
					{#if imageEditTarget === 'logo'}
						<input type="hidden" name="logo_file_cropped" value={logoCroppedDataUrl} />
						<input type="hidden" name="logo_url" value={imageUrlDraft} />
					{:else}
						<input type="hidden" name="cover_file_cropped" value={coverCroppedDataUrl} />
						<input type="hidden" name="cover_photo_url" value={imageUrlDraft} />
					{/if}
					<button
						type="button"
						class="btn preset-outlined-surface-500 min-h-9 min-w-9 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
						disabled={savingAssets}
						onclick={closeImageModal}>Cancel</button
					>
					<button
						type="button"
						class="btn preset-filled-primary-500 min-h-9 min-w-9 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
						disabled={savingAssets || !cropReady}
						onclick={prepareCroppedAndSubmit}
					>
						{#if savingAssets}<IconRefreshCw class="h-4 w-4 motion-safe:animate-spin" />{/if}
						{savingAssets ? 'Saving...' : 'Save'}
					</button>
				</form>
			</div>
		</div>
	{/if}
</dialog>

<form
	bind:this={deleteGroupFormEl}
	method="POST"
	action="?/deleteGroup"
	use:enhance={enhanceWithFlag((v) => (deletingGroup = v))}
	class="hidden"
>
	<input type="hidden" name="group_id" value={confirmDeleteGroup?.id || ''} />
</form>

<ConfirmDialog
	open={Boolean(confirmDeleteGroup)}
	title="Delete group permanently?"
	description={confirmDeleteGroup
		? `Remove ${confirmDeleteGroup.name} from the outreach queue and delete its group record.`
		: 'Remove this group permanently.'}
	warning="This action cannot be undone."
	confirmLabel="Delete group"
	busyLabel="Deleting..."
	cancelLabel="Cancel"
	tone="danger"
	busy={deletingGroup}
	returnFocusEl={deleteTriggerBtnEl}
	onCancel={() => (confirmDeleteFor = null)}
	onConfirm={confirmDeleteGroupAction}
/>
