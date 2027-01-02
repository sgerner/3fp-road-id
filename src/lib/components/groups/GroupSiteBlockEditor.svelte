<script>
	import { onDestroy, onMount, tick, untrack } from 'svelte';
	import IconArrowRight from '@lucide/svelte/icons/arrow-right';
	import IconCalendar from '@lucide/svelte/icons/calendar-days';
	import IconCheck from '@lucide/svelte/icons/check';
	import IconCopy from '@lucide/svelte/icons/copy';
	import IconGrip from '@lucide/svelte/icons/grip-vertical';
	import IconImage from '@lucide/svelte/icons/image';
	import IconLayout from '@lucide/svelte/icons/layout-template';
	import IconLink from '@lucide/svelte/icons/link';
	import IconMail from '@lucide/svelte/icons/mail';
	import IconMapPin from '@lucide/svelte/icons/map-pin';
	import IconMonitor from '@lucide/svelte/icons/monitor';
	import IconPhone from '@lucide/svelte/icons/smartphone';
	import IconPlus from '@lucide/svelte/icons/plus';
	import IconX from '@lucide/svelte/icons/x';
	import IconRedo from '@lucide/svelte/icons/redo-2';
	import IconSearch from '@lucide/svelte/icons/search';
	import IconTrash from '@lucide/svelte/icons/trash';
	import IconUndo from '@lucide/svelte/icons/undo-2';
	import IconUsers from '@lucide/svelte/icons/users';
	import LiveStatusRegion from '#lib/components/ui/LiveStatusRegion.svelte';
	import {
		acquireDocumentScrollLock,
		isDialogBackdropClick
	} from '#lib/components/ui/modalDialog.js';
	import PositionAssignmentBar from '#lib/components/ui/PositionAssignmentBar.svelte';
	import { buildContactLinks, selectPrimaryCta } from '#lib/groups/contactLinks';
	import { watchImageError } from '#lib/media/optimized';
	import { sanitizeStorageMediaUrl } from '#lib/media/storageUrls.js';
	import { safeNavigationUrl } from '#lib/security/urls.js';
	import { reorderListItem, restoreControlFocus } from '#lib/ui/formControlHelpers';
	import {
		createGroupSiteBlock,
		GROUP_SITE_BLOCK_LIMIT,
		GROUP_SITE_BLOCK_TYPES,
		getGroupSiteBlockTone
	} from '#lib/microsites/blocks';
	import { normalizePalette } from '#lib/microsites/theme';

	/** @type {Record<string, any>} */
	let {
		blocks = [],
		config = {},
		group = {},
		page = null,
		onchange = () => {},
		onconfigchange = () => {},
		oneditcore = null
	} = $props();

	const clone = (value) => JSON.parse(JSON.stringify(value));
	let selectedId = $state('site-hero');
	/** @type {any} */
	let undoStack = $state([]);
	/** @type {any} */
	let redoStack = $state([]);
	let device = $state('desktop');
	let draggedBlockId = $state('');
	let draggedPaletteType = $state('');
	let dropIndex = $state(-1);
	let announcement = $state('');
	let announcementKey = $state(0);
	/** @type {number | null} */
	let manualInsertIndex = $state(null);
	let mobileInspectorOpen = $state(false);
	let mobilePaletteOpen = $state(false);
	/** @type {HTMLDialogElement | null} */
	let mobileInspectorDialog = $state(null);
	/** @type {HTMLButtonElement | null} */
	let mobileInspectorCloseButton = $state(null);
	/** @type {HTMLElement | null} */
	let desktopInspectorAsideEl = $state(null);
	/** @type {HTMLElement | null} */
	let mobileInspectorReturnFocus = null;
	let suppressMobileInspectorFocusRestore = false;
	/** @type {(() => void) | null} */
	let releaseMobileInspectorScrollLock = null;
	/** @type {HTMLDialogElement | null} */
	let mobilePaletteDialog = $state(null);
	/** @type {HTMLButtonElement | null} */
	let mobilePaletteCloseButton = $state(null);
	/** @type {HTMLElement | null} */
	let mobilePaletteReturnFocus = null;
	let suppressMobilePaletteFocusRestore = false;
	let openInspectorAfterPaletteClose = false;
	/** @type {(() => void) | null} */
	let releaseMobilePaletteScrollLock = null;
	let suppressPaletteClick = false;
	let lastPageId = untrack(() => page?.id ?? null);
	/** @type {Record<string, boolean>} */
	let failedPreviewImageUrls = $state({});
	/** @param {string | null | undefined} url */
	function markPreviewImageFailed(url) {
		if (!url || failedPreviewImageUrls[url]) return;
		failedPreviewImageUrls = { ...failedPreviewImageUrls, [url]: true };
	}
	const previewCoverUrl = $derived(sanitizeStorageMediaUrl(group?.cover_photo_url));
	const previewLogoUrl = $derived(sanitizeStorageMediaUrl(group?.logo_url));
	const showPreviewCover = $derived(
		Boolean(previewCoverUrl && !failedPreviewImageUrls[previewCoverUrl])
	);
	const showPreviewLogo = $derived(
		Boolean(previewLogoUrl && !failedPreviewImageUrls[previewLogoUrl])
	);
	let sequence = 0;

	function previewToneClass(block, index) {
		const tone = getGroupSiteBlockTone(block.type, index);
		return tone === 'surface'
			? 'preset-tonal-surface'
			: `preset-tonal-surface preset-outlined-${tone}-500`;
	}

	const selectedBlock = $derived(
		blocks.find((block) => block.id === selectedId) || blocks[0] || null
	);
	const selectedIndex = $derived(
		selectedBlock ? blocks.findIndex((block) => block.id === selectedBlock.id) : -1
	);
	const minInsertIndex = $derived(blocks.length > 0 ? 1 : 0);
	const defaultInsertIndex = $derived(
		selectedIndex >= 0
			? Math.max(minInsertIndex, Math.min(selectedIndex + 1, blocks.length))
			: blocks.length
	);
	const resolvedInsertIndex = $derived(
		manualInsertIndex === null
			? defaultInsertIndex
			: Math.max(minInsertIndex, Math.min(manualInsertIndex, blocks.length))
	);
	const insertPositionOptions = $derived.by(() => {
		const nextCount = blocks.length + 1;
		const options = [];
		for (let index = minInsertIndex; index <= blocks.length; index += 1) {
			let label = `Position ${index + 1} of ${nextCount}`;
			if (selectedIndex >= 0 && index === selectedIndex + 1) {
				label = `After selected (Position ${index + 1} of ${nextCount})`;
			} else if (selectedIndex > 0 && index === selectedIndex) {
				label = `Before selected (Position ${index + 1} of ${nextCount})`;
			} else if (index === blocks.length) {
				label = `At bottom of page (Position ${index + 1} of ${nextCount})`;
			}
			options.push({ value: index, label });
		}
		return options;
	});
	const viewportClass = $derived(
		device === 'phone' ? 'max-w-[24rem]' : device === 'tablet' ? 'max-w-[48rem]' : 'max-w-[72rem]'
	);
	const isPhonePreview = $derived(device === 'phone');
	const isHomePage = $derived(page?.is_home !== false);
	const previewHeroStyle = $derived(config.hero_style || 'immersive');
	const isTbagPreview = $derived(config.site_variant === 'tbag');
	const previewLocation = $derived([group?.city, group?.state_region].filter(Boolean).join(', '));
	const resolvedPalette = $derived(
		normalizePalette(
			config.theme_mode === 'custom' ? config.theme_colors : null,
			group?.slug || group?.name || ''
		)
	);
	const sitePrimary = $derived(resolvedPalette.primary);
	const siteSecondary = $derived(resolvedPalette.secondary);
	const siteAccent = $derived(resolvedPalette.accent);
	const siteSurface = $derived(resolvedPalette.surface);
	const siteText = $derived.by(() => {
		const channels = (siteSurface.slice(1).match(/.{2}/g) || ['FF', 'FF', 'FF']).map((value) =>
			Number.parseInt(value, 16)
		);
		const luminance = (channels[0] * 299 + channels[1] * 587 + channels[2] * 114) / 1000;
		return luminance > 150 ? '#171717' : '#FAFAFA';
	});
	const siteFont = $derived(
		config.font_pairing === 'editorial'
			? 'Georgia, ui-serif, serif'
			: config.font_pairing === 'clean'
				? 'Inter, ui-sans-serif, sans-serif'
				: 'Arial Black, Inter, ui-sans-serif, sans-serif'
	);
	const actionBlockTypes = [
		'call_to_action',
		'email_signup',
		'membership',
		'volunteer',
		'updates',
		'resources'
	];
	const isThreeFeetPlease = $derived(group?.slug === '3-feet-please');
	function heroPreviewActions(heroBlock) {
		const configuredHeroLabel = String(heroBlock?.button_label || '').trim();
		if (configuredHeroLabel) {
			return [configuredHeroLabel];
		}
		if (!isHomePage) return [];
		if (isThreeFeetPlease) return ['Explore safety resources'];
		const actions = [];
		const primaryCta = selectPrimaryCta(group, buildContactLinks(group));
		if (primaryCta?.label) {
			actions.push(primaryCta.label);
		} else if (safeNavigationUrl(group?.website_url)) {
			actions.push('Website');
		}
		for (const candidate of blocks) {
			if (!actionBlockTypes.includes(candidate?.type)) continue;
			const label = String(candidate?.button_label || '').trim();
			if (label && !actions.includes(label)) actions.push(label);
			if (actions.length >= 2) break;
		}
		if (!actions.length) actions.push('Explore the group');
		return actions.slice(0, 2);
	}
	const previewFacts = $derived.by(() => {
		if (isTbagPreview) {
			return [
				{ label: 'Focus', value: 'Safer streets and better bicycling' },
				{ label: 'Based in', value: previewLocation || 'Tempe, Arizona' },
				{ label: 'Organization', value: 'Tempe-based 501(c)(3)' },
				{ label: 'Get involved', value: 'Find your next step' }
			];
		}
		const facts = [];
		const addFact = (label, value) => {
			const text = String(value || '').trim();
			if (text) facts.push({ label, value: text });
		};
		addFact('When we ride', group?.activity_frequency);
		addFact('Where we meet', group?.specific_meeting_point_address || previewLocation);
		addFact('Who can join', group?.audience_focus);
		addFact('How to join', group?.how_to_join_instructions || group?.membership_info);
		addFact('Typical schedule', group?.typical_activity_day_time);
		addFact('Primary discipline', group?.primary_discipline);
		addFact('Typical skill level', group?.typical_skill_level);
		addFact('ZIP code', group?.zip_code);
		const websiteHref = safeNavigationUrl(group?.website_url);
		if (websiteHref) addFact('Website', websiteHref.replace(/^https?:\/\//, ''));
		addFact('Email', group?.public_contact_email);
		addFact('Phone', group?.public_phone_number);
		addFact('Best way to reach us', group?.preferred_contact_method_instructions);
		if (facts.length) return facts;
		return [
			{ label: 'When we ride', value: 'Weekly rides' },
			{ label: 'Where we meet', value: previewLocation || 'Shared in ride details' },
			{ label: 'Who can join', value: 'Anyone on two wheels' }
		];
	});
	const paletteGroups = $derived([
		{
			label: 'Grow your community',
			types: ['email_signup', 'membership', 'volunteer', 'donation']
		},
		{ label: 'Keep people informed', types: ['events', 'ride_calendar', 'updates'] },
		{
			label: 'Tell your story',
			types: ['story', 'gallery', 'text', ...(isThreeFeetPlease ? ['law_directory'] : [])]
		},
		{ label: 'Useful next steps', types: ['contact', 'sponsors', 'resources', 'call_to_action'] }
	]);
	const automaticDestination = {
		membership: 'your membership options',
		volunteer: 'your volunteer opportunities',
		updates: 'your published updates',
		resources: 'your shared resources'
	};
	const recommendedType = $derived(
		['email_signup', 'membership', 'updates'].find(
			(type) => !blocks.some((block) => block.type === type)
		) || ''
	);
	const setupNotes = $derived({
		gallery: 'Publishes after photos or Instagram posts are available.',
		sponsors: (config.sponsor_items || []).length
			? ''
			: 'Add at least one partner in AI & Extras before this publishes.',
		donation: 'Publishes only when fundraising is enabled for this group.',
		events: 'Uses your published rides, volunteer events, and updates.',
		ride_calendar: 'Uses published rides; the full interactive calendar appears on your live site.'
	});

	function isDesktopInspectorViewport() {
		return typeof window !== 'undefined' && window.matchMedia('(min-width: 96rem)').matches;
	}

	function isDesktopPaletteViewport() {
		return typeof window !== 'undefined' && window.matchMedia('(min-width: 64rem)').matches;
	}

	function unlockMobileInspectorScroll() {
		releaseMobileInspectorScrollLock?.();
		releaseMobileInspectorScrollLock = null;
	}

	function unlockMobilePaletteScroll() {
		releaseMobilePaletteScrollLock?.();
		releaseMobilePaletteScrollLock = null;
	}

	/**
	 * @param {EventTarget | null | undefined} trigger
	 */
	function resolveReturnFocusElement(trigger) {
		if (trigger instanceof HTMLElement) return trigger;
		if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
			return document.activeElement;
		}
		return null;
	}

	/**
	 * @param {EventTarget | null} [trigger]
	 */
	async function openMobilePalette(trigger = null) {
		if (isDesktopPaletteViewport()) return;
		if (!mobilePaletteDialog) return;
		mobilePaletteReturnFocus = resolveReturnFocusElement(trigger);
		suppressMobilePaletteFocusRestore = false;
		openInspectorAfterPaletteClose = false;
		if (!releaseMobilePaletteScrollLock) {
			releaseMobilePaletteScrollLock = acquireDocumentScrollLock();
		}
		mobilePaletteOpen = true;
		await tick();
		if (!mobilePaletteOpen || !mobilePaletteDialog) {
			unlockMobilePaletteScroll();
			return;
		}
		try {
			if (!mobilePaletteDialog.open) {
				mobilePaletteDialog.showModal();
			}
		} catch (error) {
			mobilePaletteOpen = false;
			unlockMobilePaletteScroll();
			throw error;
		}
		if (!mobilePaletteDialog.open) {
			mobilePaletteOpen = false;
			unlockMobilePaletteScroll();
			return;
		}
		mobilePaletteCloseButton?.focus();
	}

	/**
	 * @param {{ restoreFocus?: boolean }} [options]
	 */
	function closeMobilePalette({ restoreFocus = true } = {}) {
		if (!restoreFocus) {
			suppressMobilePaletteFocusRestore = true;
		}
		mobilePaletteOpen = false;
		if (mobilePaletteDialog?.open) {
			mobilePaletteDialog.close();
		} else if (!restoreFocus) {
			mobilePaletteReturnFocus = null;
			suppressMobilePaletteFocusRestore = false;
		}
		unlockMobilePaletteScroll();
	}

	function handleMobilePaletteClose() {
		mobilePaletteOpen = false;
		unlockMobilePaletteScroll();
		const trigger = mobilePaletteReturnFocus;
		mobilePaletteReturnFocus = null;
		const shouldRestore = !suppressMobilePaletteFocusRestore;
		suppressMobilePaletteFocusRestore = false;
		if (openInspectorAfterPaletteClose) {
			openInspectorAfterPaletteClose = false;
			if (!isDesktopInspectorViewport()) {
				void tick().then(() => {
					const selectedBlockButton =
						typeof document !== 'undefined'
							? document.querySelector(`[data-editor-block-id="${selectedId}"] button`)
							: null;
					void openMobileInspector(
						selectedBlockButton instanceof HTMLElement ? selectedBlockButton : trigger
					);
				});
				return;
			}
		}
		if (shouldRestore) {
			void tick().then(() => {
				if (trigger instanceof HTMLElement && trigger.isConnected) {
					trigger.focus();
				}
			});
		}
	}

	/**
	 * @param {EventTarget | null} [trigger]
	 */
	async function openMobileInspector(trigger = null) {
		if (isDesktopInspectorViewport()) return;
		if (!mobileInspectorDialog) return;
		mobileInspectorReturnFocus = resolveReturnFocusElement(trigger);
		suppressMobileInspectorFocusRestore = false;
		if (!releaseMobileInspectorScrollLock) {
			releaseMobileInspectorScrollLock = acquireDocumentScrollLock();
		}
		mobileInspectorOpen = true;
		await tick();
		if (!mobileInspectorOpen || !mobileInspectorDialog) {
			unlockMobileInspectorScroll();
			return;
		}
		try {
			if (!mobileInspectorDialog.open) {
				mobileInspectorDialog.showModal();
			}
		} catch (error) {
			mobileInspectorOpen = false;
			unlockMobileInspectorScroll();
			throw error;
		}
		if (!mobileInspectorDialog.open) {
			mobileInspectorOpen = false;
			unlockMobileInspectorScroll();
			return;
		}
		mobileInspectorCloseButton?.focus();
	}

	/**
	 * @param {{ restoreFocus?: boolean }} [options]
	 */
	function closeMobileInspector({ restoreFocus = true } = {}) {
		if (!restoreFocus) {
			suppressMobileInspectorFocusRestore = true;
		}
		mobileInspectorOpen = false;
		if (mobileInspectorDialog?.open) {
			mobileInspectorDialog.close();
		} else if (!restoreFocus) {
			mobileInspectorReturnFocus = null;
			suppressMobileInspectorFocusRestore = false;
		}
		unlockMobileInspectorScroll();
	}

	function handleMobileInspectorClose() {
		mobileInspectorOpen = false;
		unlockMobileInspectorScroll();
		const trigger = mobileInspectorReturnFocus;
		mobileInspectorReturnFocus = null;
		const shouldRestore = !suppressMobileInspectorFocusRestore;
		suppressMobileInspectorFocusRestore = false;
		if (shouldRestore) {
			void tick().then(() => {
				if (trigger instanceof HTMLElement && trigger.isConnected) {
					trigger.focus();
				}
			});
		}
	}

	onMount(() => {
		if (window.matchMedia('(max-width: 639px)').matches) device = 'phone';
		const desktopPaletteQuery = window.matchMedia('(min-width: 64rem)');
		const desktopInspectorQuery = window.matchMedia('(min-width: 96rem)');

		/** @param {MediaQueryListEvent} event */
		const handleDesktopPaletteChange = (event) => {
			if (event.matches) {
				openInspectorAfterPaletteClose = false;
				closeMobilePalette({ restoreFocus: false });
			}
		};

		/** @param {MediaQueryListEvent} event */
		const handleDesktopInspectorChange = (event) => {
			if (event.matches) {
				openInspectorAfterPaletteClose = false;
				closeMobilePalette({ restoreFocus: false });
				closeMobileInspector({ restoreFocus: false });
			}
		};

		desktopPaletteQuery.addEventListener('change', handleDesktopPaletteChange);
		desktopInspectorQuery.addEventListener('change', handleDesktopInspectorChange);

		return () => {
			desktopPaletteQuery.removeEventListener('change', handleDesktopPaletteChange);
			desktopInspectorQuery.removeEventListener('change', handleDesktopInspectorChange);
		};
	});

	onDestroy(() => {
		unlockMobilePaletteScroll();
		unlockMobileInspectorScroll();
	});

	$effect(() => {
		const nextPageId = page?.id ?? null;
		if (nextPageId === lastPageId) return;
		lastPageId = nextPageId;
		undoStack = [];
		redoStack = [];
		selectedId = untrack(() => blocks[0]?.id || 'site-hero');
		manualInsertIndex = null;
		openInspectorAfterPaletteClose = false;
		closeMobileInspector({ restoreFocus: false });
		closeMobilePalette({ restoreFocus: false });
		draggedBlockId = '';
		draggedPaletteType = '';
		dropIndex = -1;
		suppressPaletteClick = false;
	});

	function announce(message) {
		if (!message) return;
		announcement = message;
		announcementKey += 1;
	}

	function commit(nextBlocks, message, { record = true } = {}) {
		if (record) {
			undoStack = [...undoStack, clone(blocks)].slice(-40);
			redoStack = [];
		}
		onchange(clone(nextBlocks));
		if (message) announce(message);
	}

	function newCustomId(type) {
		sequence += 1;
		return `site-${type.replaceAll('_', '-')}-${Date.now().toString(36)}-${sequence}`;
	}

	/**
	 * @param {string} type
	 * @param {number} [atIndex]
	 * @param {EventTarget | null} [trigger]
	 */
	function addBlock(type, atIndex = blocks.length, trigger = null) {
		const definition = GROUP_SITE_BLOCK_TYPES[type];
		if (!definition) return;
		const existing = definition.singleton && blocks.find((block) => block.type === type);
		if (existing) {
			selectedId = existing.id;
			if (mobilePaletteOpen) {
				openInspectorAfterPaletteClose = true;
				closeMobilePalette({ restoreFocus: false });
			} else if (!isDesktopInspectorViewport()) {
				void openMobileInspector(trigger);
			}
			announce(`${definition.label} is already on the page.`);
			return;
		}
		if (blocks.length >= GROUP_SITE_BLOCK_LIMIT) {
			announce('This page already has the maximum of 20 sections.');
			return;
		}
		const block = createGroupSiteBlock(type, {
			id: definition.singleton ? '' : newCustomId(type),
			overrides: type === 'ride_calendar' ? { title: config.ride_widget_title } : {}
		});
		if (!block) return;
		const target = Math.max(
			1,
			Math.min(Math.trunc(Number(atIndex) || blocks.length), blocks.length)
		);
		const next = [...blocks];
		next.splice(target, 0, block);
		selectedId = block.id;
		manualInsertIndex = null;
		commit(next, `${definition.label} section added at position ${target + 1} of ${next.length}.`);
		if (mobilePaletteOpen) {
			openInspectorAfterPaletteClose = true;
			closeMobilePalette({ restoreFocus: false });
		} else if (!isDesktopInspectorViewport()) {
			void openMobileInspector(trigger);
		}
	}

	async function removeSelected() {
		if (!selectedBlock || selectedBlock.type === 'hero') return;
		const label = GROUP_SITE_BLOCK_TYPES[selectedBlock.type]?.label || 'Section';
		const next = blocks.filter((block) => block.id !== selectedBlock.id);
		const nextSelection = next[Math.max(0, Math.min(selectedIndex - 1, next.length - 1))];
		selectedId = nextSelection?.id || next[0]?.id || 'site-hero';
		commit(next, `${label} section removed.`);
		await tick();
		const activeEl =
			typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
				? document.activeElement
				: null;
		if (!activeEl || activeEl === document.body || !activeEl.isConnected) {
			const isMobileActive = Boolean(mobileInspectorOpen && mobileInspectorDialog?.open);
			const activeContainer = isMobileActive ? mobileInspectorDialog : desktopInspectorAsideEl;
			const editCoreButton = activeContainer?.querySelector(
				'button[data-site-edit-core-profile]:not(:disabled)'
			);
			const headingEl = activeContainer?.querySelector('[data-site-inspector-heading]');
			const fallbackCandidates = isMobileActive
				? [mobileInspectorCloseButton, editCoreButton, headingEl]
				: [editCoreButton, headingEl];
			const target = fallbackCandidates.find(
				(candidate) =>
					candidate instanceof HTMLElement &&
					candidate.isConnected &&
					!candidate.hasAttribute('disabled') &&
					candidate.getClientRects().length > 0
			);
			if (target instanceof HTMLElement) {
				target.focus({ preventScroll: true });
			}
		}
	}

	function moveBlock(id, insertionIndex) {
		const from = blocks.findIndex((block) => block.id === id);
		if (from <= 0) return;
		const next = [...blocks];
		const [block] = next.splice(from, 1);
		let target = Math.max(1, Math.min(insertionIndex, blocks.length));
		if (from < target) target -= 1;
		next.splice(target, 0, block);
		if (next.every((candidate, index) => candidate.id === blocks[index]?.id)) return;
		commit(next, `${GROUP_SITE_BLOCK_TYPES[block.type]?.label || 'Section'} moved.`);
	}

	function moveSelectedTo(targetIndex, focusKey = '') {
		if (selectedIndex <= 0) return;
		const target = Math.max(1, Math.min(Math.trunc(Number(targetIndex) || 1), blocks.length - 1));
		if (target === selectedIndex) return;
		const next = reorderListItem(blocks, selectedIndex, target);
		commit(
			next,
			`${GROUP_SITE_BLOCK_TYPES[selectedBlock.type]?.label || 'Section'} moved to position ${target + 1} of ${next.length}.`
		);
		void restoreControlFocus(focusKey, { wait: tick });
	}

	function duplicateSelected() {
		if (
			!selectedBlock ||
			GROUP_SITE_BLOCK_TYPES[selectedBlock.type]?.singleton ||
			blocks.length >= GROUP_SITE_BLOCK_LIMIT
		)
			return;
		const duplicate = {
			...clone(selectedBlock),
			id: newCustomId(selectedBlock.type),
			title: selectedBlock.title ? `${selectedBlock.title} copy` : 'Copy'
		};
		const next = [...blocks];
		next.splice(selectedIndex + 1, 0, duplicate);
		selectedId = duplicate.id;
		commit(next, 'Section duplicated.');
	}

	function updateBlock(field, value) {
		if (!selectedBlock) return;
		const next = blocks.map((block) =>
			block.id === selectedBlock.id ? { ...block, [field]: value } : block
		);
		commit(next, '', { record: false });
	}

	function updateConfig(field, value) {
		onconfigchange({ [field]: value });
	}

	function undo() {
		const previous = undoStack.at(-1);
		if (!previous) return;
		redoStack = [...redoStack, clone(blocks)].slice(-40);
		undoStack = undoStack.slice(0, -1);
		onchange(clone(previous));
		if (!previous.some((block) => block.id === selectedId)) selectedId = previous[0]?.id || '';
		announce('Last section change undone.');
	}

	function redo() {
		const next = redoStack.at(-1);
		if (!next) return;
		undoStack = [...undoStack, clone(blocks)].slice(-40);
		redoStack = redoStack.slice(0, -1);
		onchange(clone(next));
		if (!next.some((block) => block.id === selectedId)) selectedId = next[0]?.id || '';
		announce('Section change restored.');
	}

	function beginPaletteDrag(event, type) {
		suppressPaletteClick = true;
		draggedPaletteType = type;
		draggedBlockId = '';
		event.dataTransfer.effectAllowed = 'copy';
		event.dataTransfer.setData('text/plain', `new:${type}`);
	}

	function beginBlockDrag(event, block) {
		if (block.type === 'hero') {
			event.preventDefault();
			return;
		}
		draggedBlockId = block.id;
		draggedPaletteType = '';
		event.dataTransfer.effectAllowed = 'move';
		event.dataTransfer.setData('text/plain', `block:${block.id}`);
	}

	function handleDrop(event, index) {
		event.preventDefault();
		const payload = event.dataTransfer.getData('text/plain');
		if (payload.startsWith('new:')) addBlock(payload.slice(4), index);
		if (payload.startsWith('block:')) moveBlock(payload.slice(6), index);
		clearDrag();
	}

	function clearDrag() {
		draggedBlockId = '';
		draggedPaletteType = '';
		dropIndex = -1;
		setTimeout(() => (suppressPaletteClick = false), 0);
	}

	/**
	 * @param {string} type
	 * @param {EventTarget | null} [trigger]
	 */
	function choosePaletteBlock(type, trigger = null) {
		if (suppressPaletteClick) {
			suppressPaletteClick = false;
			return;
		}
		addBlock(type, resolvedInsertIndex, trigger);
	}

	function blockHeading(block) {
		if (block.type === 'hero') return group.name || config.site_title || 'Your group';
		if (block.type === 'story') return block.title || 'Who we are';
		if (block.type === 'ride_calendar') return block.title || config.ride_widget_title;
		return block.title || GROUP_SITE_BLOCK_TYPES[block.type]?.label || 'Section';
	}

	/**
	 * @param {string} id
	 * @param {EventTarget | null} [trigger]
	 */
	function selectBlock(id, trigger = null) {
		selectedId = id;
		if (!isDesktopInspectorViewport()) {
			void openMobileInspector(trigger);
		}
	}
</script>

{#snippet sectionPalette(compact = false)}
	{@const insertSelectId = compact ? 'site-mobile-insert-position' : 'site-insert-position'}
	<div class="grid gap-4">
		<div class="grid gap-1 px-1">
			<label for={insertSelectId} class="text-xs font-semibold tracking-wide uppercase opacity-70">
				Insert position
			</label>
			<select
				id={insertSelectId}
				class="select border-surface-500 bg-surface-950 text-surface-50 focus:border-primary-500 focus-visible:outline-primary-500 border-2 text-xs font-semibold tabular-nums [color-scheme:dark] focus-visible:outline-2 focus-visible:outline-offset-2"
				value={resolvedInsertIndex}
				disabled={blocks.length >= GROUP_SITE_BLOCK_LIMIT}
				onchange={(event) => {
					const parsed = Number.parseInt(event.currentTarget.value, 10);
					manualInsertIndex = Number.isFinite(parsed) ? parsed : null;
				}}
			>
				{#each insertPositionOptions as option (option.value)}
					<option value={option.value}>{option.label}</option>
				{/each}
			</select>
		</div>
		{#each paletteGroups as paletteGroup}
			<div class="grid gap-2">
				<p class="px-1 text-xs font-semibold tracking-wide uppercase opacity-55">
					{paletteGroup.label}
				</p>
				<div class="grid gap-2 {compact ? 'grid-cols-1 sm:grid-cols-3' : ''}">
					{#each paletteGroup.types as type}
						{@const definition = GROUP_SITE_BLOCK_TYPES[type]}
						{@const existing = definition.singleton && blocks.find((block) => block.type === type)}
						<button
							class="card group flex min-h-20 items-start gap-3 p-3 text-left transition-all duration-200 hover:-translate-y-0.5 hover:shadow-lg active:scale-[0.98] {existing
								? 'preset-tonal-primary cursor-pointer'
								: 'preset-tonal-surface cursor-grab active:cursor-grabbing'}"
							type="button"
							draggable={!existing}
							ondragstart={(event) => beginPaletteDrag(event, type)}
							ondragend={clearDrag}
							onclick={(event) => choosePaletteBlock(type, event.currentTarget)}
						>
							<span
								class="card preset-tonal-primary p-2 transition-transform duration-200 group-hover:scale-110"
								>{#if existing}<IconCheck class="h-4 w-4" />{:else}<IconPlus
										class="h-4 w-4"
									/>{/if}</span
							>
							<span class="min-w-0 grow">
								<span class="flex min-w-0 flex-wrap items-center gap-1.5 text-sm font-semibold"
									>{definition.label}{#if existing}<span
											class="badge preset-tonal-surface text-[0.65rem]">On page</span
										>{/if}</span
								>
								<span class="mt-0.5 block text-xs opacity-55">{definition.description}</span>
								{#if setupNotes[type]}<span class="mt-1 block text-[0.68rem] font-medium opacity-70"
										>{setupNotes[type]}</span
									>{/if}
							</span>
						</button>
					{/each}
				</div>
			</div>
		{/each}
	</div>
{/snippet}

{#snippet sectionSettingsContent(isMobile = false)}
	{#if selectedBlock}
		<div class="flex items-start gap-3">
			<span class="card preset-tonal-primary p-2"><IconGrip class="h-4 w-4" /></span>
			<div class="min-w-0 grow">
				<p
					id={isMobile ? 'site-section-settings-title' : undefined}
					tabindex="-1"
					data-site-inspector-heading
					class="font-semibold"
				>
					{GROUP_SITE_BLOCK_TYPES[selectedBlock.type]?.label}
				</p>
				<p class="text-xs opacity-55">Section {selectedIndex + 1} of {blocks.length}</p>
			</div>
			{#if isMobile}
				<button
					bind:this={mobileInspectorCloseButton}
					class="btn btn-sm preset-tonal-surface"
					type="button"
					onclick={() => closeMobileInspector()}>Done</button
				>
			{/if}
		</div>

		<div class="border-surface-700 bg-surface-900 border p-3">
			<PositionAssignmentBar
				itemLabel={GROUP_SITE_BLOCK_TYPES[selectedBlock.type]?.label || 'Section'}
				index={selectedIndex}
				count={blocks.length}
				minIndex={1}
				disabled={selectedBlock.type === 'hero'}
				focusKey={`site-block-${selectedBlock.id}`}
				onPositionChange={(targetIndex, focusKey) => moveSelectedTo(targetIndex, focusKey)}
				onMove={(delta, focusKey) => moveSelectedTo(selectedIndex + delta, focusKey)}
				onAnnounce={announce}
			/>
		</div>

		<div class="preset-divider-top grid gap-3 pt-4">
			{#if selectedBlock.type === 'hero'}
				{#if page?.is_home === false}
					<div class="border-surface-700 bg-surface-950 grid gap-2 border p-3 text-xs">
						<p class="text-surface-100 font-semibold">Managed in the page bar above</p>
						<p class="text-surface-300 leading-relaxed">
							Page title and introduction are managed in the page bar above.
						</p>
					</div>
				{:else}
					<div class="border-surface-700 bg-surface-950 grid gap-2 border p-3 text-xs">
						<p class="text-surface-100 font-semibold">Synced with Core Profile</p>
						<p class="text-surface-300 leading-relaxed">
							Your homepage hero automatically uses your group name, tagline, logo, cover photo, and
							primary call-to-action so the directory listing and custom website stay in sync.
						</p>
						{#if oneditcore}
							<button
								data-site-edit-core-profile
								class="btn btn-sm preset-outlined-primary-500 text-surface-50 mt-1 w-fit"
								type="button"
								onclick={() => oneditcore()}
							>
								Edit Core Profile
							</button>
						{/if}
					</div>
				{/if}
				<p class="card preset-tonal-surface p-3 text-xs opacity-65">
					The hero stays first so every page has a clear introduction.
				</p>
			{:else}
				<label class="label"
					><span>Small label</span><input
						class="input"
						value={selectedBlock.eyebrow || ''}
						maxlength="80"
						oninput={(event) => updateBlock('eyebrow', event.currentTarget.value)}
					/></label
				><label class="label"
					><span>Heading</span><input
						class="input"
						value={selectedBlock.title || ''}
						maxlength="140"
						oninput={(event) => {
							updateBlock('title', event.currentTarget.value);
							if (selectedBlock.type === 'ride_calendar')
								updateConfig('ride_widget_title', event.currentTarget.value);
						}}
					/></label
				>
				{#if selectedBlock.type === 'story'}
					<div class="border-surface-700 bg-surface-950 grid gap-2 border p-3 text-xs">
						<p class="text-surface-100 font-semibold">Story text comes from Core Profile</p>
						<p class="text-surface-300 leading-relaxed">
							This section displays your group description, schedule, meeting area, and join details
							from Core Profile.
						</p>
						{#if oneditcore}
							<button
								class="btn btn-sm preset-outlined-primary-500 text-surface-50 mt-1 w-fit"
								type="button"
								onclick={() => oneditcore()}
							>
								Edit Core Profile
							</button>
						{/if}
					</div>
				{:else}
					<label class="label"
						><span>Body</span><textarea
							class="textarea min-h-32"
							maxlength="1200"
							value={selectedBlock.body || ''}
							oninput={(event) => updateBlock('body', event.currentTarget.value)}></textarea></label
					>
					{#if actionBlockTypes.includes(selectedBlock.type)}
						<label class="label"
							><span>Button label</span><input
								class="input"
								maxlength="80"
								value={selectedBlock.button_label || ''}
								oninput={(event) => updateBlock('button_label', event.currentTarget.value)}
							/></label
						>
						{#if selectedBlock.type === 'call_to_action'}<label class="label"
								><span>Button destination</span><input
									class="input"
									value={selectedBlock.button_url || ''}
									placeholder="https://example.org or /rides"
									oninput={(event) => updateBlock('button_url', event.currentTarget.value)}
								/></label
							>{:else if selectedBlock.type === 'email_signup'}<p
								class="card preset-tonal-primary p-3 text-xs"
							>
								A consent checkbox and working email signup form are added automatically. You can
								include these subscribers from the desktop Email Studio.
							</p>{:else}<p class="card preset-tonal-primary p-3 text-xs">
								The button automatically opens {automaticDestination[selectedBlock.type] ||
									'the right page'}.
							</p>{/if}
					{/if}
				{/if}
			{/if}
		</div>

		{#if selectedBlock.type !== 'hero'}
			<div class="preset-divider-top flex gap-2 pt-4">
				{#if !GROUP_SITE_BLOCK_TYPES[selectedBlock.type]?.singleton}
					<button
						class="btn btn-sm preset-tonal-surface grow"
						type="button"
						disabled={blocks.length >= GROUP_SITE_BLOCK_LIMIT}
						onclick={duplicateSelected}><IconCopy class="h-4 w-4" /> Duplicate</button
					>
				{/if}
				<button class="btn btn-sm preset-tonal-error grow" type="button" onclick={removeSelected}
					><IconTrash class="h-4 w-4" /> Remove</button
				>
			</div>
		{/if}
	{/if}
{/snippet}

{#if recommendedType}
	<div class="card preset-tonal-primary mb-4 flex flex-wrap items-center gap-3 p-4">
		<div class="mr-auto max-w-2xl">
			<p class="text-xs font-semibold tracking-wide uppercase opacity-60">Recommended next step</p>
			<p class="font-semibold">{GROUP_SITE_BLOCK_TYPES[recommendedType].label}</p>
			<p class="text-sm opacity-70">{GROUP_SITE_BLOCK_TYPES[recommendedType].description}</p>
		</div>
		<button
			class="btn preset-filled-primary-500"
			type="button"
			onclick={(event) => addBlock(recommendedType, blocks.length, event.currentTarget)}
		>
			<IconPlus class="h-4 w-4" /> Add to page
		</button>
	</div>
{/if}

<div
	class="grid min-w-0 gap-4 lg:grid-cols-[14rem_minmax(0,1fr)] 2xl:grid-cols-[16rem_minmax(0,1fr)_20rem]"
>
	<aside
		class="card preset-tonal-surface order-2 hidden content-start gap-3 p-3 lg:sticky lg:top-3 lg:order-1 lg:grid lg:max-h-[calc(100dvh-1.5rem)] lg:overflow-y-auto"
		aria-label="Section library"
	>
		<div class="px-1">
			<p class="font-semibold">Add a section</p>
			<p class="text-xs opacity-60">
				Select an insert position, then click or press Enter to add. You can also drag on desktop.
			</p>
		</div>
		{@render sectionPalette()}
		{#if blocks.length >= GROUP_SITE_BLOCK_LIMIT}
			<p class="card preset-tonal-warning p-2 text-xs">
				This page has reached its 20-section limit.
			</p>
		{/if}
	</aside>

	<section class="order-1 min-w-0 lg:order-2" aria-label="Website canvas">
		<div class="card preset-tonal-surface overflow-hidden">
			<div class="flex flex-wrap items-center gap-2 p-3">
				<div class="mr-auto flex items-center gap-2">
					<span class="card preset-tonal-primary p-2"><IconLayout class="h-4 w-4" /></span>
					<div>
						<p class="text-sm font-semibold">Live page canvas</p>
						<p class="text-xs opacity-55">Select a section to edit it.</p>
					</div>
				</div>
				<div class="flex gap-1" role="group" aria-label="Preview width">
					<button
						class="btn btn-icon btn-sm {device === 'desktop'
							? 'preset-filled-primary-500'
							: 'preset-tonal-surface'}"
						type="button"
						onclick={() => (device = 'desktop')}
						aria-label="Desktop preview"
						aria-pressed={device === 'desktop'}
						><IconMonitor class="h-4 w-4" /><span class="hidden sm:inline">Desktop</span></button
					>
					<button
						class="btn btn-icon btn-sm {device === 'tablet'
							? 'preset-filled-primary-500'
							: 'preset-tonal-surface'}"
						type="button"
						onclick={() => (device = 'tablet')}
						aria-label="Tablet preview"
						aria-pressed={device === 'tablet'}
						><IconLayout class="h-4 w-4" /><span class="hidden sm:inline">Tablet</span></button
					>
					<button
						class="btn btn-icon btn-sm {device === 'phone'
							? 'preset-filled-primary-500'
							: 'preset-tonal-surface'}"
						type="button"
						onclick={() => (device = 'phone')}
						aria-label="Phone preview"
						aria-pressed={device === 'phone'}
						><IconPhone class="h-4 w-4" /><span class="hidden sm:inline">Phone</span></button
					>
				</div>
				<span class="preset-divider-vertical hidden h-7 sm:block"></span>
				<button
					class="btn btn-icon btn-sm preset-tonal-surface"
					type="button"
					onclick={undo}
					disabled={!undoStack.length}
					aria-label="Undo layout change"><IconUndo class="h-4 w-4" /></button
				><button
					class="btn btn-icon btn-sm preset-tonal-surface"
					type="button"
					onclick={redo}
					disabled={!redoStack.length}
					aria-label="Redo layout change"><IconRedo class="h-4 w-4" /></button
				>
				<button
					class="btn btn-sm preset-filled-primary-500 lg:hidden"
					type="button"
					onclick={(event) => void openMobilePalette(event.currentTarget)}
					aria-expanded={mobilePaletteOpen}
					aria-controls="site-section-library"
					aria-haspopup="dialog"
				>
					<IconPlus class="h-4 w-4" /> Add section
				</button>
			</div>

			<div class="preset-tonal-surface min-h-[42rem] overflow-auto p-2 sm:p-4">
				<div
					class="mx-auto grid overflow-hidden shadow-2xl transition-all duration-500 ease-out {viewportClass}"
					style:--color-primary-500={sitePrimary}
					style:--color-secondary-500={siteSecondary}
					style:--color-tertiary-500={siteAccent}
					style:--site-surface={siteSurface}
					style:--site-text={siteText}
					style:background-color={siteSurface}
					style:color={siteText}
					style:font-family={siteFont}
					class:site-preview-root={true}
					role="region"
					aria-label={`${device} page preview`}
				>
					{#each blocks as block, index (block.id)}
						{#if index > 0}
							<div
								class="grid h-1 place-items-center transition-all duration-200 {dropIndex === index
									? 'preset-filled-primary-500 h-10'
									: draggedBlockId || draggedPaletteType
										? 'preset-tonal-primary h-7'
										: ''}"
								ondragover={(event) => {
									event.preventDefault();
									dropIndex = index;
								}}
								ondragleave={() => (dropIndex = -1)}
								ondrop={(event) => handleDrop(event, index)}
								data-site-drop-index={index}
								role="none"
							>
								{#if draggedBlockId || draggedPaletteType}<span class="text-xs font-semibold"
										>Place section here</span
									>{/if}
							</div>
						{/if}
						{@const sectionHeadingText =
							block.type === 'hero'
								? block.title ||
									(isHomePage ? blockHeading(block) : page?.title || blockHeading(block))
								: blockHeading(block)}
						<div
							class="site-preview-block group relative overflow-hidden transition-all duration-300 {selectedBlock?.id ===
							block.id
								? 'ring-primary-500 ring-4 ring-inset'
								: 'hover:ring-primary-500/40 hover:ring-2 hover:ring-inset'} {draggedBlockId ===
							block.id
								? 'scale-[0.98] opacity-40'
								: ''}"
							data-editor-block-id={block.id}
						>
							<button
								type="button"
								class="focus-visible:ring-primary-500 focus-visible:outline-primary-500 absolute inset-0 z-20 bg-transparent text-left focus-visible:ring-4 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:ring-inset {selectedBlock?.id ===
								block.id
									? 'ring-primary-500 ring-4 ring-inset'
									: 'hover:ring-primary-500/40 hover:ring-2 hover:ring-inset'} {block.type !==
								'hero'
									? 'cursor-grab active:cursor-grabbing'
									: 'cursor-pointer'}"
								aria-pressed={selectedBlock?.id === block.id}
								draggable={block.type !== 'hero'}
								ondragstart={(event) => beginBlockDrag(event, block)}
								ondragend={clearDrag}
								onclick={(event) => selectBlock(block.id, event.currentTarget)}
							>
								<span class="sr-only"
									>Edit {GROUP_SITE_BLOCK_TYPES[block.type]?.label || 'section'}, section {index +
										1}: {sectionHeadingText}</span
								>
							</button>
							<div
								class="pointer-events-none absolute top-2 right-2 z-30 flex items-center gap-1"
								aria-hidden="true"
							>
								<span class="badge preset-tonal-surface text-[0.65rem]">{index + 1}</span>
								{#if block.type !== 'hero'}<span class="card preset-tonal-surface p-1.5"
										><IconGrip class="h-4 w-4" /></span
									>{/if}
							</div>

							{#if block.type === 'hero'}
								{@const previewHeroTitle =
									block.title ||
									(isHomePage ? blockHeading(block) : page?.title || blockHeading(block))}
								{@const previewHeroTagline = isHomePage
									? group.tagline || config.site_tagline || 'A welcoming cycling community.'
									: page?.description ||
										group.tagline ||
										config.site_tagline ||
										'Add a short introduction for this page.'}
								{@const previewActions = heroPreviewActions(block)}
								{#if previewHeroStyle === 'bold'}
									<div
										class="bg-surface-950 relative grid overflow-hidden text-white {isPhonePreview
											? 'min-h-72 p-5'
											: 'min-h-80 p-6 sm:aspect-[21/9] sm:p-10'}"
										data-preview-hero-style="bold"
									>
										<div
											class="absolute inset-0 [background:linear-gradient(105deg,color-mix(in_oklab,var(--color-primary-500)_10%,var(--color-surface-950))_0%,color-mix(in_oklab,var(--color-surface-950)_95%,transparent)_55%)] {isPhonePreview
												? '[clip-path:polygon(0_0,70%_0,55%_100%,0_100%)]'
												: '[clip-path:polygon(0_0,60%_0,45%_100%,0_100%)]'}"
										></div>
										<div
											class="absolute inset-0 {isPhonePreview
												? '[clip-path:polygon(65%_0,100%_0,100%_100%,50%_100%)]'
												: '[clip-path:polygon(55%_0,100%_0,100%_100%,40%_100%)]'}"
										>
											{#if showPreviewCover}<img
													class="h-full w-full object-cover"
													src={previewCoverUrl}
													alt=""
													use:watchImageError={() => markPreviewImageFailed(previewCoverUrl)}
												/>{:else}<div
													class="from-secondary-500/30 via-tertiary-500/25 to-primary-500/30 h-full w-full bg-gradient-to-br"
												></div>{/if}
										</div>
										<div class="relative z-10 flex h-full min-w-0 items-end">
											<div
												class="min-w-0 border [border-color:color-mix(in_oklab,var(--color-surface-50)_12%,transparent)] [background:color-mix(in_oklab,var(--color-surface-950)_86%,transparent)] {isPhonePreview
													? 'w-full p-5'
													: 'max-w-[37.5rem] p-6'}"
											>
												<span class="badge preset-tonal-surface inline-flex items-center gap-1.5"
													>{#if previewLocation && isHomePage}<IconMapPin
															class="h-3 w-3 shrink-0"
														/>{/if}{isHomePage
														? previewLocation || `${group.city || 'Local'} community`
														: 'Website page'}</span
												>
												<div class="mt-4 flex min-w-0 items-start gap-4">
													{#if showPreviewLogo}<img
															class="shrink-0 object-cover shadow-xl {isPhonePreview
																? 'h-14 w-14'
																: 'h-14 w-14 sm:h-20 sm:w-20'}"
															src={previewLogoUrl}
															alt=""
															use:watchImageError={() => markPreviewImageFailed(previewLogoUrl)}
														/>{/if}
													<h2
														class="min-w-0 font-black tracking-tight break-words {isPhonePreview
															? 'text-[2rem] leading-[0.95]'
															: 'text-4xl leading-[0.92] sm:text-5xl'}"
													>
														{previewHeroTitle}
													</h2>
												</div>
												<p
													class="mt-4 max-w-xl break-words opacity-90 {isPhonePreview
														? 'text-base'
														: 'text-base sm:text-lg'}"
												>
													{previewHeroTagline}
												</p>
												{#if previewActions.length}
													<div class="mt-6 flex min-w-0 flex-wrap items-center gap-2">
														{#each previewActions as actionLabel, actionIndex}
															<span
																class="btn max-w-full gap-2 {isPhonePreview
																	? 'btn-sm whitespace-normal'
																	: 'whitespace-nowrap'} {actionIndex === 0
																	? 'preset-filled-primary-500'
																	: 'preset-tonal-surface'}"
															>
																<span class="min-w-0 [overflow-wrap:anywhere] break-words"
																	>{actionLabel}</span
																>
																<IconArrowRight class="h-4 w-4 shrink-0" />
															</span>
														{/each}
													</div>
												{/if}
											</div>
										</div>
									</div>
								{:else if previewHeroStyle === 'orbit'}
									<div
										class="bg-surface-950 relative grid overflow-hidden text-white {isPhonePreview
											? 'min-h-72 p-5'
											: 'min-h-80 p-5 sm:aspect-[21/9] sm:p-8'}"
										data-preview-hero-style="orbit"
									>
										{#if showPreviewCover}<img
												class="absolute inset-0 h-full w-full object-cover opacity-55"
												src={previewCoverUrl}
												alt=""
												use:watchImageError={() => markPreviewImageFailed(previewCoverUrl)}
											/>{:else}<div
												class="from-primary-500/25 via-surface-500/10 to-secondary-500/25 absolute inset-0 bg-gradient-to-br"
											></div>{/if}
										<div
											class="from-surface-950/80 via-surface-950/50 to-surface-950/70 absolute inset-0 bg-gradient-to-b"
										></div>
										<div class="relative z-10 flex h-full min-w-0 items-center justify-center">
											<div
												class="border-surface-50/15 bg-surface-950/75 w-full max-w-xl min-w-0 border text-center {isPhonePreview
													? 'px-4 py-6'
													: 'px-6 py-8'}"
											>
												<div class="flex min-w-0 flex-col items-center">
													{#if showPreviewLogo}<img
															class="object-cover shadow-2xl {isPhonePreview
																? 'h-16 w-16'
																: 'h-16 w-16 sm:h-20 sm:w-20'}"
															src={previewLogoUrl}
															alt=""
															use:watchImageError={() => markPreviewImageFailed(previewLogoUrl)}
														/>{/if}
													<p
														class="mt-3 flex items-center gap-1.5 text-[10px] font-semibold tracking-[0.3em] uppercase opacity-70"
													>
														{#if previewLocation && isHomePage}<IconMapPin
																class="h-3 w-3 shrink-0"
															/>{/if}{isHomePage
															? previewLocation || `${group.city || 'Local'} community`
															: 'Website page'}
													</p>
													<h2
														class="mt-3 max-w-full font-black tracking-tight break-words {isPhonePreview
															? 'text-3xl leading-[0.95]'
															: 'text-3xl leading-[0.95] sm:text-5xl'}"
													>
														{previewHeroTitle}
													</h2>
													<p class="mt-3 max-w-md text-base leading-relaxed break-words opacity-85">
														{previewHeroTagline}
													</p>
												</div>
												{#if previewActions.length}
													<div
														class="mt-6 flex min-w-0 flex-wrap items-center justify-center gap-2"
													>
														{#each previewActions as actionLabel, actionIndex}
															<span
																class="btn max-w-full gap-2 {isPhonePreview
																	? 'btn-sm whitespace-normal'
																	: 'whitespace-nowrap'} {actionIndex === 0
																	? 'preset-filled-primary-500'
																	: 'preset-tonal-secondary'}"
															>
																<span class="min-w-0 [overflow-wrap:anywhere] break-words"
																	>{actionLabel}</span
																>
																<IconArrowRight class="h-4 w-4 shrink-0" />
															</span>
														{/each}
													</div>
												{/if}
											</div>
										</div>
									</div>
								{:else}
									<div
										class="bg-surface-950 relative grid overflow-hidden text-white {isPhonePreview
											? 'min-h-72 p-5'
											: 'min-h-80 p-5 sm:aspect-[21/9] sm:p-8'}"
										data-preview-hero-style="immersive"
									>
										{#if showPreviewCover}<img
												class="absolute inset-0 h-full w-full object-cover opacity-65 transition-transform duration-700 group-hover:scale-105"
												src={previewCoverUrl}
												alt=""
												use:watchImageError={() => markPreviewImageFailed(previewCoverUrl)}
											/>{:else}<div
												class="from-primary-500/30 via-secondary-500/20 to-tertiary-500/30 absolute inset-0 bg-gradient-to-br"
											></div>{/if}
										<div
											class="from-surface-950 via-surface-950/65 to-surface-950/10 absolute inset-0 bg-gradient-to-t"
										></div>
										<div class="relative z-10 flex h-full min-w-0 flex-col justify-end gap-5">
											<div class="flex min-w-0 items-start gap-4">
												{#if showPreviewLogo}<img
														class="shrink-0 object-cover shadow-xl {isPhonePreview
															? 'h-16 w-16'
															: 'h-16 w-16 sm:h-20 sm:w-20'}"
														src={previewLogoUrl}
														alt=""
														use:watchImageError={() => markPreviewImageFailed(previewLogoUrl)}
													/>{:else}<div
														class="from-primary-500 to-secondary-500 flex shrink-0 items-center justify-center bg-gradient-to-br shadow-2xl {isPhonePreview
															? 'h-16 w-16'
															: 'h-16 w-16 sm:h-20 sm:w-20'}"
													>
														<IconUsers class="h-7 w-7 text-white/80" />
													</div>{/if}
												<div class="min-w-0 pb-0.5">
													<p
														class="mb-1 flex items-center gap-1.5 text-xs font-semibold tracking-[0.25em] uppercase opacity-75"
													>
														{#if previewLocation && isHomePage}<IconMapPin
																class="h-3 w-3 shrink-0"
															/>{/if}{isHomePage
															? previewLocation || `${group.city || 'Local'} community`
															: 'Website page'}
													</p>
													<h2
														class="leading-tight font-black tracking-tight break-words {isPhonePreview
															? 'text-3xl'
															: 'text-3xl sm:text-5xl'}"
													>
														{previewHeroTitle}
													</h2>
												</div>
											</div>
											<div
												class="flex min-w-0 flex-col gap-4 {isPhonePreview
													? ''
													: 'sm:flex-row sm:items-end sm:justify-between'}"
											>
												<p
													class="max-w-xl leading-relaxed break-words opacity-90 {isPhonePreview
														? 'text-base'
														: 'text-lg sm:text-xl'}"
												>
													{previewHeroTagline}
												</p>
												{#if previewActions.length}
													<div
														class="flex max-w-full min-w-0 flex-wrap items-center gap-2 {isPhonePreview
															? ''
															: 'sm:flex-nowrap sm:gap-3'}"
													>
														{#each previewActions as actionLabel, actionIndex}
															<span
																class="btn max-w-full gap-2 {isPhonePreview
																	? 'btn-sm whitespace-normal'
																	: 'btn-sm sm:btn-base whitespace-nowrap'} {actionIndex === 0
																	? 'preset-filled-primary-500'
																	: 'preset-tonal-tertiary'}"
															>
																<span class="min-w-0 [overflow-wrap:anywhere] break-words"
																	>{actionLabel}</span
																>
																<IconArrowRight class="h-4 w-4 shrink-0" />
															</span>
														{/each}
													</div>
												{/if}
											</div>
										</div>
									</div>
								{/if}
							{:else if block.type === 'story'}
								<div
									class="grid min-w-0 gap-4 {isPhonePreview
										? 'p-5'
										: 'p-5 sm:grid-cols-[auto_1fr] sm:p-7'}"
								>
									<span class="card preset-tonal-primary h-fit w-fit p-3"
										><IconUsers class="h-5 w-5" /></span
									>
									<div class="grid min-w-0 gap-2">
										<p class="text-xs font-semibold tracking-wider uppercase opacity-55">
											{block.eyebrow}
										</p>
										<h2 class="text-2xl font-bold break-words">{blockHeading(block)}</h2>
										<p class="max-w-3xl [overflow-wrap:anywhere] break-words opacity-70">
											{group.description ||
												config.home_intro ||
												'Tell visitors what makes this group special.'}
										</p>
										<div
											class="mt-2 grid gap-2 {isPhonePreview
												? isTbagPreview
													? 'grid-cols-[repeat(2,minmax(0,1fr))]'
													: 'grid-cols-[minmax(0,1fr)]'
												: device === 'tablet'
													? 'grid-cols-[repeat(2,minmax(0,1fr))]'
													: 'grid-cols-[repeat(2,minmax(0,1fr))] md:grid-cols-[repeat(4,minmax(0,1fr))]'}"
											data-preview-facts-grid
										>
											{#each previewFacts as fact}
												<div class="card preset-tonal-surface min-w-0 p-3 text-sm">
													<p
														class="text-[0.6875rem] font-semibold tracking-[0.15em] uppercase opacity-70"
													>
														{fact.label}
													</p>
													<p class="mt-1 min-w-0 leading-snug [overflow-wrap:anywhere] break-words">
														{fact.value}
													</p>
												</div>
											{/each}
										</div>
									</div>
								</div>
							{:else if block.type === 'events'}
								<div class="grid gap-4 {isPhonePreview ? 'p-5' : 'p-5 sm:p-7'}">
									<div>
										<p class="text-xs font-semibold tracking-wider uppercase opacity-55">
											{block.eyebrow}
										</p>
										<h2 class="text-2xl font-bold">{blockHeading(block)}</h2>
										{#if block.body}<p class="mt-1 text-sm break-words opacity-65">
												{block.body}
											</p>{/if}
									</div>
									<div class="grid gap-2 {isPhonePreview ? 'grid-cols-1' : 'sm:grid-cols-3'}">
										{#each ['Saturday ride', 'Volunteer day', 'Latest update'] as item, itemIndex}<div
												class="card {itemIndex === 0
													? 'preset-tonal-primary'
													: itemIndex === 1
														? 'preset-tonal-tertiary'
														: 'preset-tonal-secondary'} p-3"
											>
												<p class="text-xs opacity-55">Coming up</p>
												<p class="font-semibold">{item}</p>
											</div>{/each}
									</div>
								</div>
							{:else if block.type === 'gallery'}
								<div class="grid gap-4 {isPhonePreview ? 'p-5' : 'p-5 sm:p-7'}">
									<div>
										<p class="text-xs font-semibold tracking-wider uppercase opacity-55">
											{block.eyebrow}
										</p>
										<h2 class="text-2xl font-bold">{blockHeading(block)}</h2>
										{#if block.body}<p class="mt-1 text-sm break-words opacity-65">
												{block.body}
											</p>{/if}
									</div>
									<div class="card preset-tonal-surface flex items-center gap-3 p-4">
										<IconImage class="h-6 w-6 shrink-0 opacity-60" />
										<p class="text-sm">Photos and Instagram posts appear here when available.</p>
									</div>
								</div>
							{:else if block.type === 'ride_calendar'}
								<div class="grid gap-4 {isPhonePreview ? 'p-5' : 'p-5 sm:p-7'}">
									<div class="flex items-center gap-3">
										<span class="card preset-tonal-primary p-3"
											><IconCalendar class="h-5 w-5" /></span
										>
										<div>
											<p class="text-xs font-semibold tracking-wider uppercase opacity-55">
												{block.eyebrow}
											</p>
											<h2 class="text-2xl font-bold">{blockHeading(block)}</h2>
											{#if block.body}<p class="mt-1 text-sm break-words opacity-65">
													{block.body}
												</p>{/if}
										</div>
									</div>
									<div class="card preset-tonal-surface grid gap-2 p-3">
										<div class="grid grid-cols-[5rem_1fr_auto] items-center gap-3 text-sm">
											<span class="badge preset-tonal-primary">SAT 18</span><span
												class="font-semibold">Community ride</span
											><span class="opacity-55">8:00 AM</span>
										</div>
										<div class="grid grid-cols-[5rem_1fr_auto] items-center gap-3 text-sm">
											<span class="badge preset-tonal-secondary">WED 22</span><span
												class="font-semibold">Evening social</span
											><span class="opacity-55">6:00 PM</span>
										</div>
									</div>
								</div>
							{:else if block.type === 'contact'}
								<div class="grid gap-4 {isPhonePreview ? 'p-5' : 'p-5 sm:p-7'}">
									<div>
										<p class="text-xs font-semibold tracking-wider uppercase opacity-55">
											{block.eyebrow}
										</p>
										<h2 class="text-2xl font-bold">{blockHeading(block)}</h2>
										{#if block.body}<p class="mt-1 text-sm break-words opacity-65">
												{block.body}
											</p>{/if}
									</div>
									<div class="flex flex-wrap gap-2">
										<span class="btn preset-tonal-primary"><IconMail class="h-4 w-4" /> Email</span
										><span class="btn preset-tonal-secondary"
											><IconLink class="h-4 w-4" /> Website</span
										>
									</div>
								</div>
							{:else if block.type === 'sponsors'}
								<div class="grid gap-4 {isPhonePreview ? 'p-5' : 'p-5 sm:p-7'}">
									<div>
										<p class="text-xs font-semibold tracking-wider uppercase opacity-55">
											{block.eyebrow}
										</p>
										<h2 class="text-2xl font-bold">{blockHeading(block)}</h2>
										{#if block.body}<p class="mt-1 text-sm break-words opacity-65">
												{block.body}
											</p>{/if}
									</div>
									{#if (config.sponsor_items || []).length}<div
											class="grid grid-cols-2 gap-2 {isPhonePreview ? '' : 'sm:grid-cols-4'}"
										>
											{#each config.sponsor_items.slice(0, 4) as sponsor}<span
													class="card preset-tonal-surface grid min-h-16 place-items-center p-2 text-center text-xs font-semibold"
													>{sponsor.name || 'Partner'}</span
												>{/each}
										</div>{:else}<p class="card preset-tonal-warning p-4 text-sm">
											Add a partner in AI & Extras to publish this section.
										</p>{/if}
								</div>
							{:else if block.type === 'donation'}
								<div
									class="preset-tonal-primary grid gap-3 {isPhonePreview ? 'p-5' : 'p-5 sm:p-7'}"
								>
									<div class="mr-auto">
										<p class="text-xs font-semibold tracking-wider uppercase opacity-55">
											{block.eyebrow}
										</p>
										<h2 class="text-2xl font-bold">{blockHeading(block)}</h2>
										{#if block.body}<p class="mt-1 text-sm break-words opacity-65">
												{block.body}
											</p>{/if}
									</div>
									<p class="card preset-tonal-warning p-3 text-sm">
										This publishes after fundraising is enabled for the group.
									</p>
								</div>
							{:else if block.type === 'law_directory'}
								<div class="grid gap-4 {isPhonePreview ? 'p-5' : 'p-5 sm:p-7'}">
									<div class="flex items-start gap-3">
										<span class="card preset-tonal-primary p-3"><IconSearch class="h-5 w-5" /></span
										>
										<div>
											<p class="text-xs font-semibold tracking-wider uppercase opacity-55">
												{block.eyebrow}
											</p>
											<h2 class="text-2xl font-bold">{blockHeading(block)}</h2>
											<p class="mt-1 text-sm opacity-65">{block.body}</p>
										</div>
									</div>
									<div class="input flex items-center gap-2 opacity-75">
										<IconSearch class="h-4 w-4" />
										<span>Search by state or statute</span>
									</div>
									<div class="grid gap-2 {isPhonePreview ? 'grid-cols-1' : 'sm:grid-cols-2'}">
										{#each ['Arizona · 3 feet', 'Massachusetts · 4 feet', 'Texas · no specific law'] as item}
											<div class="card preset-tonal-surface p-3 text-sm font-semibold">{item}</div>
										{/each}
									</div>
								</div>
							{:else}
								<div
									class="grid min-w-0 gap-3 {isPhonePreview
										? 'p-5'
										: 'p-5 sm:p-8'} {actionBlockTypes.includes(block.type)
										? `${previewToneClass(block, index)} text-center ${isPhonePreview ? 'justify-items-center' : 'sm:justify-items-center'}`
										: ''}"
								>
									<p class="text-xs font-semibold tracking-wider uppercase opacity-55">
										{block.eyebrow}
									</p>
									<h2
										class="font-bold break-words {isPhonePreview
											? 'text-2xl'
											: 'text-2xl sm:text-3xl'}"
									>
										{blockHeading(block)}
									</h2>
									{#if block.body}<p class="max-w-3xl break-words opacity-70">{block.body}</p>{/if}
									{#if block.button_label}<span
											class="btn preset-filled-primary-500 w-fit max-w-full {isPhonePreview
												? 'whitespace-normal'
												: ''}"
											><span class="min-w-0 [overflow-wrap:anywhere] break-words"
												>{block.button_label}</span
											></span
										>{/if}
								</div>
							{/if}
						</div>
					{/each}
					<div
						class="grid h-3 place-items-center rounded-full transition-all {dropIndex ===
						blocks.length
							? 'preset-filled-primary-500 h-10'
							: draggedBlockId || draggedPaletteType
								? 'preset-tonal-primary h-7'
								: ''}"
						ondragover={(event) => {
							event.preventDefault();
							dropIndex = blocks.length;
						}}
						ondragleave={() => (dropIndex = -1)}
						ondrop={(event) => handleDrop(event, blocks.length)}
						data-site-drop-index={blocks.length}
						role="none"
					>
						{#if draggedBlockId || draggedPaletteType}<span class="text-xs font-semibold"
								>Place section here</span
							>{/if}
					</div>
				</div>
				<div class="mt-3 flex justify-center lg:hidden">
					<button
						class="btn btn-sm preset-tonal-primary w-full justify-center"
						type="button"
						onclick={(event) => void openMobilePalette(event.currentTarget)}
						aria-expanded={mobilePaletteOpen}
						aria-controls="site-section-library"
						aria-haspopup="dialog"
					>
						<IconPlus class="h-4 w-4" /> Add section
					</button>
				</div>
			</div>
		</div>
	</section>

	<aside
		bind:this={desktopInspectorAsideEl}
		class="card preset-tonal-surface order-3 hidden content-start gap-4 p-4 2xl:sticky 2xl:top-3 2xl:grid 2xl:max-h-none 2xl:overflow-visible"
		aria-label="Section settings"
	>
		{@render sectionSettingsContent(false)}
	</aside>
</div>

<dialog
	bind:this={mobileInspectorDialog}
	id="site-section-settings"
	class="card preset-tonal-surface border-surface-500 border-t-primary-500 backdrop:bg-surface-950/80 fixed inset-x-3 top-auto bottom-3 z-50 m-0 hidden max-h-[calc(100dvh-1.5rem)] w-auto max-w-none content-start gap-4 overflow-y-auto overscroll-contain border-2 border-t-4 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] shadow-2xl open:grid lg:inset-y-3 lg:right-3 lg:left-auto lg:w-[24rem] 2xl:hidden"
	aria-label="Section settings"
	aria-modal="true"
	oncancel={() => {
		mobileInspectorOpen = false;
		unlockMobileInspectorScroll();
	}}
	onclose={handleMobileInspectorClose}
	onclick={(event) => {
		if (isDialogBackdropClick(event)) {
			closeMobileInspector();
		}
	}}
>
	{#if mobileInspectorOpen}
		{@render sectionSettingsContent(true)}
	{/if}
</dialog>

<dialog
	bind:this={mobilePaletteDialog}
	id="site-section-library"
	class="card preset-tonal-surface border-surface-500 border-t-primary-500 backdrop:bg-surface-950/80 fixed inset-x-3 top-auto bottom-3 z-50 m-0 hidden max-h-[78dvh] w-auto max-w-none gap-3 overflow-y-auto overscroll-contain border-2 border-t-4 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] shadow-2xl open:grid lg:hidden"
	aria-labelledby="site-section-library-title"
	aria-modal="true"
	oncancel={() => {
		mobilePaletteOpen = false;
		unlockMobilePaletteScroll();
	}}
	onclose={handleMobilePaletteClose}
	onclick={(event) => {
		if (isDialogBackdropClick(event)) {
			closeMobilePalette();
		}
	}}
>
	{#if mobilePaletteOpen}
		<div class="flex items-start gap-3">
			<div class="grow">
				<p id="site-section-library-title" class="font-semibold">Add a section</p>
				<p class="text-xs opacity-60">
					Select an insert position, then tap a section to add it. Reorder sections anytime in
					Section settings.
				</p>
			</div>
			<button
				bind:this={mobilePaletteCloseButton}
				class="btn btn-icon btn-sm preset-tonal-surface"
				type="button"
				aria-label="Close section library"
				onclick={() => closeMobilePalette()}><IconX class="h-4 w-4" /></button
			>
		</div>
		{@render sectionPalette(true)}
	{/if}
</dialog>

<LiveStatusRegion message={announcement} announceKey={announcementKey} />

<style>
	.site-preview-block {
		background: var(--site-surface);
		color: var(--site-text);
	}

	.site-preview-root :global(h2),
	.site-preview-root :global(p) {
		color: inherit;
	}

	.site-preview-root :global(.preset-tonal-surface) {
		background: color-mix(in srgb, var(--site-surface) 90%, var(--site-text));
		color: var(--site-text);
	}
</style>
