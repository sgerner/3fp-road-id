<script>
	import { afterNavigate, beforeNavigate, goto } from '$app/navigation';
	import { page } from '$app/state';
	import { flushSync, onDestroy, onMount, tick, untrack } from 'svelte';
	import { focusScrollTarget } from '#lib/client/focusTarget.js';
	import { createUnsavedNavigationGuard } from '#lib/client/navigationCore.js';
	import IconBike from '@lucide/svelte/icons/bike';
	import IconCamera from '@lucide/svelte/icons/camera';
	import IconChevronRight from '@lucide/svelte/icons/chevron-right';
	import IconContact from '@lucide/svelte/icons/contact';
	import IconDownload from '@lucide/svelte/icons/download';
	import IconExternalLink from '@lucide/svelte/icons/external-link';
	import IconHandHeart from '@lucide/svelte/icons/hand-heart';
	import IconLink2 from '@lucide/svelte/icons/link-2';
	import IconMapPin from '@lucide/svelte/icons/map-pin';
	import IconPhone from '@lucide/svelte/icons/phone';
	import IconPlus from '@lucide/svelte/icons/plus';
	import IconPrinter from '@lucide/svelte/icons/printer';
	import IconQrCode from '@lucide/svelte/icons/qr-code';
	import IconSave from '@lucide/svelte/icons/save';
	import IconTrash2 from '@lucide/svelte/icons/trash';
	import IconUsers from '@lucide/svelte/icons/users';
	import IconUserCircle2 from '@lucide/svelte/icons/circle-user-round';
	import IconX from '@lucide/svelte/icons/x';
	import RoadIdResponderCard from '#lib/components/RoadIdResponderCard.svelte';
	import ConfirmDialog from '#lib/components/ui/ConfirmDialog.svelte';
	import UnsavedNavigationDialog from '#lib/components/ui/UnsavedNavigationDialog.svelte';
	import { formatPhoneNumber } from '#lib/utils/phone';
	import {
		buildProfileServerSeed,
		reconcileHydratedAvatar,
		reconcileHydratedLinkedCodes,
		reconcileHydratedSave,
		reconcileProfileServerRefresh
	} from '#lib/utils/profileHydration';
	import {
		NONE_KNOWN_LABEL,
		addCustomMedicalItems,
		cloneProfileWorkspaceDraft,
		computeProfileReadiness,
		inspectContactDraft,
		partitionPresetAndCustomItems,
		reconcileProfileSaveResponse,
		removeMedicalItem,
		resolveEmergencyIdentityState,
		sanitizeAccountDisplayName,
		serializeProfileWorkspaceDraft,
		shouldEnableSeparateSmsPhone,
		toggleMedicalNoneKnown,
		toggleMedicalPreset,
		validateUnifiedProfileForm
	} from '#lib/utils/profileWorkspace';
	import { renderPrintableQrSheetSvg, renderQrSvg } from '#lib/utils/qr';
	import {
		ALLERGY_OPTIONS,
		BLOOD_TYPE_OPTIONS,
		MAX_DIGITAL_ROAD_ID_CODES_PER_USER,
		MEDICATION_OPTIONS,
		isDigitalRoadIdCode,
		normalizeMedicationItem,
		splitCommaItems
	} from '#lib/utils/roadId';

	const { data } = $props();
	function getPageData() {
		return data ?? {};
	}
	const pageData = getPageData();
	const initialUser = pageData.currentUser ?? null;

	const currentUser = $derived(data?.currentUser ?? null);
	const recommendationOptions = $derived((data?.recommendationOptions ?? []).filter(Boolean));
	const interestSuggestions = $derived((data?.interestSuggestions ?? []).filter(Boolean));
	const existingProfile = pageData.profile ?? null;
	const existingRoadId = pageData.roadIdProfile ?? null;
	const publicOrigin = $derived(
		String(data?.publicOrigin || 'https://3fp.org').replace(/\/+$/, '')
	);
	const existingContext = pageData.context ?? {
		location: '',
		interests: [],
		recommendation_focus: []
	};

	const initialEmergencyIdentity = resolveEmergencyIdentityState(
		existingRoadId,
		existingProfile,
		initialUser
	);
	const defaultAccountName = initialEmergencyIdentity.accountName;
	const defaultAccountPhone = formatPhoneNumber(existingProfile?.phone ?? '');
	const initialSmsPhoneFormatted = formatPhoneNumber(pageData.smsPreferences?.phone ?? '');
	const initialSmsPhoneOverridden = shouldEnableSeparateSmsPhone({
		primaryPhone: defaultAccountPhone,
		smsPhone: initialSmsPhoneFormatted
	});

	let fullName = $state(defaultAccountName);
	let phone = $state(defaultAccountPhone);
	let avatarUrl = $state(existingProfile?.avatar_url ?? '');
	let bio = $state(existingProfile?.bio ?? '');

	const initialSmsStatus = pageData.smsPreferences?.status ?? 'paused';
	const initialSmsActive = initialSmsStatus === 'active';
	let hasSmsSubscription = $state(
		typeof pageData.hasSmsSubscription === 'boolean'
			? pageData.hasSmsSubscription
			: Boolean(pageData.smsPreferences?.phone)
	);
	let smsStatus = $state(initialSmsStatus);
	let smsPhoneOverridden = $state(initialSmsPhoneOverridden);
	let customSmsPhone = $state(initialSmsPhoneOverridden ? initialSmsPhoneFormatted : '');
	let smsConsent = $state(initialSmsActive);
	let smsRideReminders = $state(
		initialSmsActive && pageData.smsPreferences?.ride_reminders === true
	);
	let smsVolunteerReminders = $state(
		initialSmsActive && pageData.smsPreferences?.volunteer_reminders === true
	);
	let smsAdminMessages = $state(
		initialSmsActive && pageData.smsPreferences?.admin_messages === true
	);
	let smsBikeValetMessages = $state(
		initialSmsActive && pageData.smsPreferences?.bike_valet_messages === true
	);
	let baselineSmsCategories = $state({
		ride_reminders: initialSmsActive && pageData.smsPreferences?.ride_reminders === true,
		volunteer_reminders: initialSmsActive && pageData.smsPreferences?.volunteer_reminders === true,
		admin_messages: initialSmsActive && pageData.smsPreferences?.admin_messages === true,
		bike_valet_messages: initialSmsActive && pageData.smsPreferences?.bike_valet_messages === true
	});

	let location = $state(existingContext?.location ?? '');
	let interests = $state([...(existingContext?.interests ?? [])]);
	let recommendationFocus = $state([...(existingContext?.recommendation_focus ?? [])]);
	let customInterest = $state('');

	let saving = $state(false);
	let saveError = $state('');
	let saveSuccess = $state('');
	let locationConfirmation = $state(existingContext?.home_location?.label ?? '');

	let uploadingAvatar = $state(false);
	let removingAvatar = $state(false);
	let avatarError = $state('');
	let avatarStatus = $state('');
	/** @type {any} */
	let fileInputEl = $state(null);
	/** @type {HTMLButtonElement | null} */
	let uploadAvatarBtnEl = $state(null);
	let removeAvatarConfirmOpen = $state(false);
	/** @type {HTMLElement | null} */
	let removeAvatarReturnFocusEl = $state(null);

	// ---------------------------
	// Emergency ID / Safety & Ride Tag State
	// ---------------------------
	let emergencyFullName = $state(initialEmergencyIdentity.emergencyFullName);
	let emergencyPhone = $state(initialEmergencyIdentity.emergencyPhone);
	let emergencyNameOverridden = $state(initialEmergencyIdentity.emergencyNameOverridden);
	let emergencyPhoneOverridden = $state(initialEmergencyIdentity.emergencyPhoneOverridden);
	let hasExplicitSavedName = $state(initialEmergencyIdentity.hasExplicitSavedName);
	let hasExplicitSavedPhone = $state(initialEmergencyIdentity.hasExplicitSavedPhone);
	const emergencyIdentityOverridden = $derived(emergencyNameOverridden || emergencyPhoneOverridden);
	let emergencyBloodType = $state(existingRoadId?.blood_type ?? '');
	let emergencyAllergies = $state(existingRoadId?.allergies ?? '');
	let emergencyMedication = $state(existingRoadId?.medication ?? '');
	let customAllergyInput = $state('');
	let customMedicationInput = $state('');

	let emergencyContacts = $state(
		(pageData.emergencyContacts ?? []).map((contact) => ({
			id: contact.id ?? null,
			contact_name: contact.contact_name ?? '',
			contact_phone: formatPhoneNumber(contact.contact_phone ?? ''),
			contact_relationship: contact.contact_relationship ?? ''
		}))
	);
	let newContact = $state({
		contact_name: '',
		contact_phone: '',
		contact_relationship: ''
	});
	let contactError = $state('');

	let linkedCodes = $state(
		Array.isArray(pageData.linkedCodes) && pageData.linkedCodes.length
			? [...pageData.linkedCodes]
			: (pageData.claimedCodes ?? []).map((code) => ({ code, created_at: null }))
	);
	let claimedNoticeCode = $state(initialUser ? (pageData.claimedCode ?? null) : null);
	let claimCodeInput = $state('');
	let claimingCode = $state(false);
	let issuingDigitalCode = $state(false);
	let digitalIssuanceUnavailableRuntime = $state(false);
	let claimError = $state('');
	let claimSuccess = $state('');
	let confirmUnlinkCode = $state('');
	let unlinkingCode = $state('');

	let qrScope = $state('all');
	let qrCopiesPerCode = $state(2);
	let activeSessionUserId = initialUser?.id ?? null;
	let activeDataRef = getPageData();
	let activeProfileRef = existingProfile;
	let activeRoadIdRef = existingRoadId;

	const PROFILE_TABS = [
		{
			id: 'profile',
			tabId: 'tab-profile',
			panelId: 'panel-profile',
			hash: '',
			label: 'Profile'
		},
		{
			id: 'sms',
			tabId: 'tab-sms',
			panelId: 'panel-sms',
			hash: '#sms',
			label: 'SMS'
		},
		{
			id: 'road-id',
			tabId: 'tab-road-id',
			panelId: 'panel-road-id',
			hash: '#road-id',
			label: 'Emergency ID'
		}
	];

	/**
	 * @param {string | null} [hash]
	 * @param {string | null} [search]
	 * @param {string | null} [fallbackClaimedCode]
	 */
	function resolveProfileTab(hash = '', search = '', fallbackClaimedCode = null) {
		const normalizedHash = String(hash || '')
			.replace(/^#/, '')
			.trim()
			.toLowerCase();
		if (
			normalizedHash === 'road-id' ||
			normalizedHash === 'safety' ||
			normalizedHash === 'road-id-heading' ||
			normalizedHash === 'road-id-medical' ||
			normalizedHash === 'road-id-contacts' ||
			normalizedHash === 'road-id-bracelets'
		) {
			return 'road-id';
		}
		if (normalizedHash === 'sms' || normalizedHash === 'sms-heading') {
			return 'sms';
		}
		if (
			normalizedHash === 'profile' ||
			normalizedHash === 'essentials' ||
			normalizedHash === 'essentials-heading'
		) {
			return 'profile';
		}
		const params = new URLSearchParams(String(search || ''));
		if (params.has('claimed') || Boolean(fallbackClaimedCode)) {
			return 'road-id';
		}
		return 'profile';
	}

	let activeTab = $state(
		resolveProfileTab(page.url?.hash ?? '', page.url?.search ?? '', pageData.claimedCode ?? null)
	);
	/** @type {HTMLDivElement | null} */
	let tabListEl = $state(null);
	/** @type {Record<string, HTMLButtonElement | null>} */
	let tabButtonEls = $state({
		profile: null,
		sms: null,
		'road-id': null
	});

	const PROFILE_SECTION_ANCHORS = new Set([
		'profile',
		'essentials',
		'essentials-heading',
		'sms',
		'sms-heading',
		'road-id',
		'safety',
		'road-id-heading'
	]);

	/** @type {Record<string, { tab: 'profile' | 'sms' | 'road-id', scrollToId: string }>} */
	const READINESS_PILLAR_TARGETS = {
		discovery: { tab: 'profile', scrollToId: 'essentials-heading' },
		medical: { tab: 'road-id', scrollToId: 'road-id-medical' },
		contacts: { tab: 'road-id', scrollToId: 'road-id-contacts' },
		bracelets: { tab: 'road-id', scrollToId: 'road-id-bracelets' }
	};

	/**
	 * @param {{ behavior?: ScrollBehavior }} [options]
	 */
	function alignTabListBelowHeader({ behavior } = {}) {
		if (typeof document === 'undefined') return;
		const resolvedTabList =
			tabListEl ?? /** @type {HTMLElement | null} */ (document.querySelector('[role="tablist"]'));
		if (!resolvedTabList) return;
		focusScrollTarget(resolvedTabList, {
			focus: false,
			scroll: true,
			block: 'start',
			...(behavior ? { behavior } : {})
		});
	}

	async function selectTab(tabId, { focusTab = false, scrollToId = '', skipScroll = false } = {}) {
		const matched = PROFILE_TABS.find((tab) => tab.id === tabId) ?? PROFILE_TABS[0];
		activeTab = matched.id;
		if (typeof window !== 'undefined') {
			const nextUrl = new URL(window.location.href);
			if (matched.id !== 'road-id' && nextUrl.searchParams.has('claimed')) {
				nextUrl.searchParams.delete('claimed');
			}
			nextUrl.hash = scrollToId ? `#${scrollToId}` : matched.hash;
			const relativeUrl = `${nextUrl.pathname}${nextUrl.search}${nextUrl.hash}`;
			window.history.replaceState(window.history.state, '', relativeUrl);
		}
		await tick();
		if (focusTab) {
			tabButtonEls[matched.id]?.focus();
		}
		if (skipScroll) return;
		if (scrollToId && typeof document !== 'undefined') {
			const normalizedTarget = scrollToId.trim().replace(/^#/, '').toLowerCase();
			const hasTabList = Boolean(tabListEl ?? document.querySelector('[role="tablist"]'));
			if (PROFILE_SECTION_ANCHORS.has(normalizedTarget) && hasTabList) {
				const focusId = normalizedTarget === 'safety' ? 'road-id' : scrollToId;
				if (!focusTab) {
					focusScrollTarget(focusId, { scroll: false, focus: true });
				}
				alignTabListBelowHeader();
			} else {
				focusScrollTarget(scrollToId, { focus: !focusTab });
			}
		} else if (typeof document !== 'undefined' && typeof window !== 'undefined') {
			const resolvedTabList =
				tabListEl ?? /** @type {HTMLElement | null} */ (document.querySelector('[role="tablist"]'));
			const headerEl = document.querySelector('.app-header');
			const headerBottom = headerEl ? headerEl.getBoundingClientRect().bottom : 0;
			if (resolvedTabList && resolvedTabList.getBoundingClientRect().top < headerBottom) {
				alignTabListBelowHeader();
			}
		}
	}

	function handleTabKeydown(event, index) {
		const count = PROFILE_TABS.length;
		let nextIndex = -1;
		if (event.key === 'ArrowRight') nextIndex = (index + 1) % count;
		else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + count) % count;
		else if (event.key === 'Home') nextIndex = 0;
		else if (event.key === 'End') nextIndex = count - 1;
		if (nextIndex >= 0) {
			event.preventDefault();
			selectTab(PROFILE_TABS[nextIndex].id, { focusTab: true });
		}
	}

	function syncTabFromLocation({ scroll = false, instant = false } = {}) {
		if (typeof window === 'undefined') return;
		const rawHash = window.location.hash ? window.location.hash.slice(1).trim() : '';
		const nextTab = resolveProfileTab(
			window.location.hash,
			window.location.search,
			rawHash ? null : claimedNoticeCode
		);
		flushSync(() => {
			activeTab = nextTab;
		});
		if (scroll && rawHash && typeof document !== 'undefined') {
			let targetId = rawHash;
			try {
				targetId = decodeURIComponent(rawHash);
			} catch {
				// Ignore malformed URI fragments.
			}
			const normalizedTarget = targetId.trim().replace(/^#/, '').toLowerCase();
			const hasTabList = Boolean(tabListEl ?? document.querySelector('[role="tablist"]'));
			if (PROFILE_SECTION_ANCHORS.has(normalizedTarget) && hasTabList) {
				const focusId = normalizedTarget === 'safety' ? 'road-id' : targetId;
				focusScrollTarget(focusId, { scroll: false, focus: true });
				alignTabListBelowHeader(instant ? { behavior: 'instant' } : {});
				if (instant && typeof window.requestAnimationFrame === 'function') {
					window.requestAnimationFrame(() => {
						alignTabListBelowHeader({ behavior: 'instant' });
					});
				}
			} else {
				focusScrollTarget(targetId, instant ? { behavior: 'instant' } : {});
			}
		}
	}

	function handleHashChange() {
		syncTabFromLocation({ scroll: true });
	}

	onMount(() => {
		syncTabFromLocation({ scroll: Boolean(window.location.hash), instant: true });
		if (!window.location.hash || typeof document === 'undefined') return;
		const normalizedInitialHash = window.location.hash.slice(1).trim().toLowerCase();
		if (!PROFILE_SECTION_ANCHORS.has(normalizedInitialHash)) return;
		const realignAfterNativeFragmentJump = () => {
			const resolvedTabList =
				tabListEl ?? /** @type {HTMLElement | null} */ (document.querySelector('[role="tablist"]'));
			if (!resolvedTabList) return;
			const headerEl = document.querySelector('.app-header');
			const headerBottom = headerEl ? headerEl.getBoundingClientRect().bottom : 0;
			if (resolvedTabList.getBoundingClientRect().top < headerBottom) {
				alignTabListBelowHeader({ behavior: 'instant' });
			}
		};
		const timerId = window.setTimeout(realignAfterNativeFragmentJump, 0);
		if (document.readyState !== 'complete') {
			window.addEventListener('load', realignAfterNativeFragmentJump, { once: true });
		}
		return () => {
			window.clearTimeout(timerId);
			window.removeEventListener('load', realignAfterNativeFragmentJump);
		};
	});

	let leaveConfirmOpen = $state(false);
	const unsavedNavigationGuard = createUnsavedNavigationGuard({
		isDirty: () => Boolean(currentUser?.id && hasUnsavedChanges && !saving),
		navigate: (target) => goto(target),
		skipSamePathname: true,
		onOpenChange: (open) => {
			leaveConfirmOpen = open;
		}
	});

	beforeNavigate((navigation) => {
		unsavedNavigationGuard.handleBeforeNavigate(navigation);
	});

	afterNavigate(() => {
		syncTabFromLocation({ scroll: Boolean(window.location.hash), instant: true });
	});

	let hydratedSeed = buildProfileServerSeed(pageData, {
		resolveEmergencyIdentity: resolveEmergencyIdentityState
	});

	function currentWorkspaceStateObject() {
		return cloneProfileWorkspaceDraft({
			fullName,
			phone,
			avatarUrl,
			bio,
			location,
			locationConfirmation,
			interests,
			recommendationFocus,
			hasSmsSubscription,
			smsStatus,
			smsPhoneOverridden,
			customSmsPhone,
			smsConsent,
			smsRideReminders,
			smsVolunteerReminders,
			smsAdminMessages,
			smsBikeValetMessages,
			baselineSmsCategories,
			emergencyNameOverridden,
			emergencyPhoneOverridden,
			emergencyIdentityOverridden,
			emergencyFullName,
			emergencyPhone,
			hasExplicitSavedName,
			hasExplicitSavedPhone,
			emergencyBloodType,
			emergencyAllergies,
			emergencyMedication,
			customInterest,
			customAllergyInput,
			customMedicationInput,
			emergencyContacts,
			newContact,
			linkedCodes
		});
	}

	function currentLiveProfileState() {
		return {
			...currentWorkspaceStateObject(),
			claimedNoticeCode,
			claimCodeInput,
			confirmUnlinkCode
		};
	}

	function applyReconciledProfileState(next) {
		fullName = next.fullName;
		phone = next.phone;
		avatarUrl = next.avatarUrl;
		bio = next.bio;
		hasSmsSubscription = next.hasSmsSubscription;
		smsStatus = next.smsStatus;
		smsPhoneOverridden = next.smsPhoneOverridden;
		customSmsPhone = next.customSmsPhone;
		smsConsent = next.smsConsent;
		smsRideReminders = next.smsRideReminders;
		smsVolunteerReminders = next.smsVolunteerReminders;
		smsAdminMessages = next.smsAdminMessages;
		smsBikeValetMessages = next.smsBikeValetMessages;
		baselineSmsCategories = next.baselineSmsCategories;
		location = next.location;
		locationConfirmation = next.locationConfirmation;
		interests = next.interests;
		recommendationFocus = next.recommendationFocus;
		customInterest = next.customInterest;
		emergencyFullName = next.emergencyFullName;
		emergencyPhone = next.emergencyPhone;
		emergencyNameOverridden = next.emergencyNameOverridden;
		emergencyPhoneOverridden = next.emergencyPhoneOverridden;
		hasExplicitSavedName = next.hasExplicitSavedName;
		hasExplicitSavedPhone = next.hasExplicitSavedPhone;
		emergencyBloodType = next.emergencyBloodType;
		emergencyAllergies = next.emergencyAllergies;
		emergencyMedication = next.emergencyMedication;
		customAllergyInput = next.customAllergyInput;
		customMedicationInput = next.customMedicationInput;
		emergencyContacts = next.emergencyContacts;
		newContact = next.newContact;
		linkedCodes = next.linkedCodes;
		claimedNoticeCode = next.claimedNoticeCode;
		claimCodeInput = next.claimCodeInput;
		confirmUnlinkCode = next.confirmUnlinkCode;
	}

	const activeDigitalCodeCount = $derived.by(
		() => linkedCodes.filter((item) => isDigitalRoadIdCode(item?.code)).length
	);
	const digitalIssuanceAvailable = $derived(
		(data?.digitalIssuanceAvailable ?? pageData.digitalIssuanceAvailable) === true &&
			!digitalIssuanceUnavailableRuntime
	);
	const atDigitalCodeCap = $derived(activeDigitalCodeCount >= MAX_DIGITAL_ROAD_ID_CODES_PER_USER);
	const digitalIssuanceDisabled = $derived(
		issuingDigitalCode || !digitalIssuanceAvailable || atDigitalCodeCap
	);

	function currentWorkspaceSnapshot() {
		return serializeProfileWorkspaceDraft(currentWorkspaceStateObject());
	}

	let savedSnapshot = $state(currentWorkspaceSnapshot());
	const liveSnapshot = $derived(currentWorkspaceSnapshot());
	const hasUnsavedChanges = $derived(Boolean(currentUser?.id && liveSnapshot !== savedSnapshot));
	const pinSaveBar = $derived(Boolean(hasUnsavedChanges || saving || saveError));

	// Code issuance is persisted independently of the unified profile form.
	// Advance only the saved code-list baseline so identity/contact drafts stay dirty.
	function reconcileSavedLinkedCodes(codes) {
		const savedDraft = JSON.parse(savedSnapshot);
		savedDraft.linkedCodes = Array.isArray(codes) ? codes.map((code) => ({ ...code })) : [];
		savedSnapshot = serializeProfileWorkspaceDraft(savedDraft);
	}

	function syncExplicitRoadIdFlags(roadProfile) {
		if (!roadProfile || typeof roadProfile !== 'object') return;
		if (typeof roadProfile.has_explicit_name === 'boolean') {
			hasExplicitSavedName = roadProfile.has_explicit_name;
		} else if (typeof roadProfile.full_name === 'string') {
			hasExplicitSavedName = !roadProfile.full_name.includes('@');
		}
		if (typeof roadProfile.has_explicit_phone === 'boolean') {
			hasExplicitSavedPhone = roadProfile.has_explicit_phone;
		} else if (typeof roadProfile.phone === 'string') {
			hasExplicitSavedPhone = true;
		}
	}

	$effect(() => {
		const nextUser = currentUser;
		const nextUserId = nextUser?.id ?? null;
		const nextProfile = data?.profile ?? null;
		const nextRoadId = data?.roadIdProfile ?? null;
		const dataChanged =
			data !== activeDataRef || nextProfile !== activeProfileRef || nextRoadId !== activeRoadIdRef;
		if (nextUserId === activeSessionUserId && !dataChanged) return;
		activeSessionUserId = nextUserId;
		activeDataRef = data;
		activeProfileRef = nextProfile;
		activeRoadIdRef = nextRoadId;

		const nextSeed = buildProfileServerSeed(data, {
			resolveEmergencyIdentity: resolveEmergencyIdentityState
		});
		untrack(() => {
			const reconciled = reconcileProfileServerRefresh({
				previousSeed: hydratedSeed,
				nextSeed,
				liveState: currentLiveProfileState()
			});
			hydratedSeed = reconciled.baselineSeed;
			applyReconciledProfileState(reconciled.nextState);
			digitalIssuanceUnavailableRuntime = false;
			savedSnapshot = serializeProfileWorkspaceDraft(reconciled.baselineSeed);
			if (reconciled.identityChanged) {
				saveError = '';
				saveSuccess = '';
				contactError = '';
				claimError = '';
				claimSuccess = '';
				avatarError = '';
				avatarStatus = '';
			}
			if (
				reconciled.claimedNoticeActivated &&
				typeof window !== 'undefined' &&
				!window.location.hash
			) {
				activeTab = resolveProfileTab(
					window.location.hash,
					window.location.search,
					reconciled.nextState.claimedNoticeCode
				);
			}
		});
	});

	const hasPrimaryPhone = $derived(Boolean(String(phone ?? '').trim()));
	const showSmsPhoneInput = $derived(smsPhoneOverridden || !hasPrimaryPhone);
	const effectiveSmsPhone = $derived(
		showSmsPhoneInput
			? formatPhoneNumber(customSmsPhone) || customSmsPhone
			: formatPhoneNumber(phone)
	);
	const effectiveEmergencyFullName = $derived(
		emergencyNameOverridden ? String(emergencyFullName ?? '').trim() : String(fullName ?? '').trim()
	);
	const effectiveEmergencyPhone = $derived(
		emergencyPhoneOverridden ? formatPhoneNumber(emergencyPhone) : formatPhoneNumber(phone)
	);

	const interestPartition = $derived(
		partitionPresetAndCustomItems(interests, interestSuggestions, { excludeNoneKnown: false })
	);
	const allergyPartition = $derived(
		partitionPresetAndCustomItems(splitCommaItems(emergencyAllergies), ALLERGY_OPTIONS, {
			excludeNoneKnown: true
		})
	);
	const medicationPartition = $derived(
		partitionPresetAndCustomItems(
			splitCommaItems(emergencyMedication, normalizeMedicationItem),
			MEDICATION_OPTIONS,
			{ excludeNoneKnown: true }
		)
	);

	const claimedCodes = $derived(linkedCodes.map((item) => item.code).filter(Boolean));

	const previewContacts = $derived.by(() => {
		const draftCheck = inspectContactDraft(newContact);
		return draftCheck.hasAnyContent ? [...emergencyContacts, newContact] : emergencyContacts;
	});

	const activePreviewCode = $derived.by(() => {
		if (!linkedCodes.length) return '';
		if (qrScope !== 'all' && linkedCodes.some((item) => item.code === qrScope)) {
			return qrScope;
		}
		return linkedCodes[0]?.code ?? '';
	});

	const selectedQrCodes = $derived.by(() => {
		if (!linkedCodes.length) return [];
		if (qrScope === 'all') return linkedCodes.map((item) => item.code);
		const matched = linkedCodes.find((item) => item.code === qrScope);
		return matched ? [matched.code] : [linkedCodes[0].code];
	});

	const liveEmergencyProfile = $derived({
		full_name: effectiveEmergencyFullName,
		phone: effectiveEmergencyPhone,
		blood_type: emergencyBloodType,
		allergies: emergencyAllergies,
		medication: emergencyMedication
	});

	const singleQrPreviewUrl = $derived(
		activePreviewCode ? `${publicOrigin}/roadid/${encodeURIComponent(activePreviewCode)}` : ''
	);

	const singleQrPreviewSvg = $derived.by(() => {
		if (!singleQrPreviewUrl) return '';
		try {
			return renderQrSvg(singleQrPreviewUrl, {
				pixelSize: 184,
				label: `Emergency ID QR code for ${activePreviewCode}`
			});
		} catch {
			return '';
		}
	});

	const printableSheetSvg = $derived.by(() => {
		if (!selectedQrCodes.length) return '';
		try {
			return renderPrintableQrSheetSvg({
				codes: selectedQrCodes,
				origin: publicOrigin,
				riderName: effectiveEmergencyFullName,
				copiesPerCode: qrCopiesPerCode
			});
		} catch {
			return '';
		}
	});

	const readiness = $derived(
		computeProfileReadiness({
			avatarUrl,
			fullName,
			location,
			interests,
			recommendationFocus,
			allergies: emergencyAllergies,
			medication: emergencyMedication,
			bloodType: emergencyBloodType,
			emergencyContacts,
			linkedCodes
		})
	);

	const completionScore = $derived(readiness.score);
	const profileSummary = $derived(readiness.summary);

	function clearSaveConfirmation() {
		if (saveSuccess) saveSuccess = '';
	}

	function handleBeforeUnload(event) {
		if (!currentUser?.id || !hasUnsavedChanges || saving) return;
		event.preventDefault();
		event.returnValue = '';
	}

	function dispatchProfileUpdated(profilePayload = existingProfile, canManageSms = undefined) {
		if (typeof window === 'undefined') return;
		window.dispatchEvent(
			new CustomEvent('profile-updated', {
				detail: {
					profile: profilePayload,
					claimedCodes,
					...(typeof canManageSms === 'boolean' ? { canManageSms } : {})
				}
			})
		);
	}

	function normalizeInterest(value) {
		return String(value || '')
			.trim()
			.replace(/\s+/g, ' ')
			.slice(0, 40);
	}

	function toggleInterest(value) {
		const interest = normalizeInterest(value);
		if (!interest) return;
		clearSaveConfirmation();
		if (interests.some((item) => item.toLowerCase() === interest.toLowerCase())) {
			interests = interests.filter((item) => item.toLowerCase() !== interest.toLowerCase());
			return;
		}
		if (interests.length >= 12) return;
		interests = [...interests, interest];
	}

	function addCustomInterest() {
		const raw = normalizeInterest(customInterest);
		if (!raw) return;
		clearSaveConfirmation();
		const matchingPreset = interestSuggestions.find(
			(suggestion) => suggestion.toLowerCase() === raw.toLowerCase()
		);
		const target = matchingPreset ?? raw;
		if (!interests.some((item) => item.toLowerCase() === target.toLowerCase())) {
			if (interests.length < 12) {
				interests = [...interests, target];
			}
		}
		customInterest = '';
	}

	/**
	 * @template T, K
	 * @param {Map<K, HTMLButtonElement>} registry
	 * @param {HTMLButtonElement} node
	 * @param {T} initialValue
	 * @param {(value: T) => K} [normalizeKey]
	 */
	function registerButtonInMap(registry, node, initialValue, normalizeKey) {
		const toKey = normalizeKey ?? /** @type {(value: T) => K} */ ((value) => value);
		let currentKey = toKey(initialValue);
		registry.set(currentKey, node);
		return {
			/** @param {T} nextValue */
			update(nextValue) {
				const nextKey = toKey(nextValue);
				if (nextKey !== currentKey) {
					if (registry.get(currentKey) === node) {
						registry.delete(currentKey);
					}
					currentKey = nextKey;
					registry.set(currentKey, node);
				}
			},
			destroy() {
				if (registry.get(currentKey) === node) {
					registry.delete(currentKey);
				}
			}
		};
	}

	/** @type {HTMLInputElement | null} */
	let customInterestInputEl = $state(null);
	/** @type {Map<string, HTMLButtonElement>} */
	const customInterestRemoveButtons = new Map();

	/**
	 * @param {HTMLButtonElement} node
	 * @param {string} interest
	 */
	function registerCustomInterestRemoveButton(node, interest) {
		return registerButtonInMap(customInterestRemoveButtons, node, interest, (value) =>
			String(value || '').toLowerCase()
		);
	}

	async function removeInterest(value) {
		const normalizedTarget = String(value || '').toLowerCase();
		const previousCustomItems = interestPartition.customItems;
		const removedIndex = previousCustomItems.findIndex(
			(item) => item.toLowerCase() === normalizedTarget
		);
		clearSaveConfirmation();
		interests = interests.filter((item) => item.toLowerCase() !== normalizedTarget);
		await tick();
		const remainingCustomItems = interestPartition.customItems;
		if (remainingCustomItems.length > 0) {
			const nextIndex =
				removedIndex >= 0 ? Math.min(removedIndex, remainingCustomItems.length - 1) : 0;
			const nextKey = String(remainingCustomItems[nextIndex] || '').toLowerCase();
			const targetBtn = customInterestRemoveButtons.get(nextKey);
			if (targetBtn?.isConnected) {
				targetBtn.focus({ preventScroll: true });
				return;
			}
		}
		if (customInterestInputEl?.isConnected) {
			customInterestInputEl.focus({ preventScroll: true });
		}
	}

	function toggleRecommendationFocus(value) {
		const normalized = String(value || '').toLowerCase();
		if (!['groups', 'rides', 'volunteer'].includes(normalized)) return;
		clearSaveConfirmation();
		if (recommendationFocus.includes(normalized)) {
			recommendationFocus = recommendationFocus.filter((item) => item !== normalized);
			return;
		}
		recommendationFocus = [...recommendationFocus, normalized];
	}

	function focusIcon(value) {
		if (value === 'groups') return IconUsers;
		if (value === 'rides') return IconBike;
		return IconHandHeart;
	}

	function toInitials(value) {
		const parts = String(value || '')
			.trim()
			.split(/\s+/)
			.filter(Boolean);
		if (!parts.length) return 'U';
		const initials = parts.slice(0, 2).map((part) => part.charAt(0).toUpperCase());
		return initials.join('') || 'U';
	}

	const avatarFallback = $derived.by(() => toInitials(fullName || currentUser?.email || 'Rider'));

	// SMS & Emergency ID override switch handlers
	function handleToggleSmsSeparatePhone(event) {
		const checked = Boolean(event?.currentTarget?.checked);
		clearSaveConfirmation();
		if (checked && !String(customSmsPhone || '').trim()) {
			customSmsPhone = formatPhoneNumber(phone);
		}
		smsPhoneOverridden = checked;
	}

	function handleToggleEmergencyIdentityOverride(event) {
		const checked = Boolean(event?.currentTarget?.checked);
		clearSaveConfirmation();
		if (checked) {
			if (!emergencyNameOverridden) {
				emergencyFullName = String(fullName || '').trim();
			}
			if (!emergencyPhoneOverridden) {
				emergencyPhone = formatPhoneNumber(phone);
			}
			emergencyNameOverridden = true;
			emergencyPhoneOverridden = true;
		} else {
			emergencyNameOverridden = false;
			emergencyPhoneOverridden = false;
			emergencyFullName = String(fullName || '').trim();
			emergencyPhone = formatPhoneNumber(phone);
		}
	}

	/** @type {HTMLInputElement | null} */
	let customAllergyInputEl = $state(null);
	/** @type {Map<string, HTMLButtonElement>} */
	const customAllergyRemoveButtons = new Map();
	/** @type {HTMLInputElement | null} */
	let customMedicationInputEl = $state(null);
	/** @type {Map<string, HTMLButtonElement>} */
	const customMedicationRemoveButtons = new Map();
	/** @type {HTMLInputElement | null} */
	let newEmergencyContactNameInputEl = $state(null);
	/** @type {Map<number, HTMLButtonElement>} */
	const emergencyContactRemoveButtons = new Map();
	/** @type {HTMLInputElement | null} */
	let claimBraceletCodeInputEl = $state(null);
	/** @type {Map<string, HTMLButtonElement>} */
	const braceletUnlinkButtons = new Map();
	/** @type {Map<string, HTMLButtonElement>} */
	const braceletCancelUnlinkButtons = new Map();

	/**
	 * @param {HTMLButtonElement} node
	 * @param {string} item
	 */
	function registerCustomAllergyRemoveButton(node, item) {
		return registerButtonInMap(customAllergyRemoveButtons, node, item, (value) =>
			String(value || '').toLowerCase()
		);
	}

	/**
	 * @param {HTMLButtonElement} node
	 * @param {string} item
	 */
	function registerCustomMedicationRemoveButton(node, item) {
		return registerButtonInMap(customMedicationRemoveButtons, node, item, (value) =>
			String(value || '').toLowerCase()
		);
	}

	/**
	 * @param {HTMLButtonElement} node
	 * @param {number} idx
	 */
	function registerEmergencyContactRemoveButton(node, idx) {
		return registerButtonInMap(emergencyContactRemoveButtons, node, idx);
	}

	/**
	 * @param {HTMLButtonElement} node
	 * @param {string} code
	 */
	function registerBraceletUnlinkButton(node, code) {
		return registerButtonInMap(braceletUnlinkButtons, node, code, (value) => String(value || ''));
	}

	/**
	 * @param {HTMLButtonElement} node
	 * @param {string} code
	 */
	function registerBraceletCancelUnlinkButton(node, code) {
		return registerButtonInMap(braceletCancelUnlinkButtons, node, code, (value) =>
			String(value || '')
		);
	}

	// Allergy & Medication unified chip helpers
	function handleToggleAllergyPreset(option) {
		clearSaveConfirmation();
		emergencyAllergies = toggleMedicalPreset(emergencyAllergies, option);
	}

	function handleToggleAllergyNoneKnown() {
		clearSaveConfirmation();
		emergencyAllergies = toggleMedicalNoneKnown(emergencyAllergies);
	}

	function handleAddCustomAllergy() {
		const raw = String(customAllergyInput || '').trim();
		if (!raw) return;
		clearSaveConfirmation();
		emergencyAllergies = addCustomMedicalItems(emergencyAllergies, raw, {
			presetOptions: ALLERGY_OPTIONS
		});
		customAllergyInput = '';
	}

	async function handleRemoveCustomAllergy(item) {
		const normalizedTarget = String(item || '').toLowerCase();
		const previousCustomItems = allergyPartition.customItems;
		const removedIndex = previousCustomItems.findIndex(
			(entry) => entry.toLowerCase() === normalizedTarget
		);
		clearSaveConfirmation();
		emergencyAllergies = removeMedicalItem(emergencyAllergies, item);
		await tick();
		if (activeTab !== 'road-id') return;
		const remainingCustomItems = allergyPartition.customItems;
		if (remainingCustomItems.length > 0) {
			const nextIndex =
				removedIndex >= 0 ? Math.min(removedIndex, remainingCustomItems.length - 1) : 0;
			const nextKey = String(remainingCustomItems[nextIndex] || '').toLowerCase();
			const targetBtn = customAllergyRemoveButtons.get(nextKey);
			if (targetBtn?.isConnected) {
				targetBtn.focus({ preventScroll: true });
				return;
			}
		}
		if (customAllergyInputEl?.isConnected) {
			customAllergyInputEl.focus({ preventScroll: true });
		}
	}

	function handleToggleMedicationPreset(option) {
		clearSaveConfirmation();
		emergencyMedication = toggleMedicalPreset(emergencyMedication, option, {
			normalizer: normalizeMedicationItem
		});
	}

	function handleToggleMedicationNoneKnown() {
		clearSaveConfirmation();
		emergencyMedication = toggleMedicalNoneKnown(emergencyMedication, {
			normalizer: normalizeMedicationItem
		});
	}

	function handleAddCustomMedication() {
		const raw = String(customMedicationInput || '').trim();
		if (!raw) return;
		clearSaveConfirmation();
		emergencyMedication = addCustomMedicalItems(emergencyMedication, raw, {
			normalizer: normalizeMedicationItem,
			presetOptions: MEDICATION_OPTIONS
		});
		customMedicationInput = '';
	}

	async function handleRemoveCustomMedication(item) {
		const normalizedTarget = String(item || '').toLowerCase();
		const previousCustomItems = medicationPartition.customItems;
		const removedIndex = previousCustomItems.findIndex(
			(entry) => entry.toLowerCase() === normalizedTarget
		);
		clearSaveConfirmation();
		emergencyMedication = removeMedicalItem(emergencyMedication, item, {
			normalizer: normalizeMedicationItem
		});
		await tick();
		if (activeTab !== 'road-id') return;
		const remainingCustomItems = medicationPartition.customItems;
		if (remainingCustomItems.length > 0) {
			const nextIndex =
				removedIndex >= 0 ? Math.min(removedIndex, remainingCustomItems.length - 1) : 0;
			const nextKey = String(remainingCustomItems[nextIndex] || '').toLowerCase();
			const targetBtn = customMedicationRemoveButtons.get(nextKey);
			if (targetBtn?.isConnected) {
				targetBtn.focus({ preventScroll: true });
				return;
			}
		}
		if (customMedicationInputEl?.isConnected) {
			customMedicationInputEl.focus({ preventScroll: true });
		}
	}

	// Emergency contact list staging helpers (persisted via sticky primary Save)
	function handleStageNewContact() {
		contactError = '';
		saveError = '';
		clearSaveConfirmation();

		const draftCheck = inspectContactDraft(newContact);
		if (!draftCheck.hasAnyContent) {
			contactError = 'Enter a contact name and phone number to add an emergency contact.';
			return;
		}
		if (!draftCheck.isComplete) {
			contactError = draftCheck.error;
			return;
		}
		if (emergencyContacts.length >= 10) {
			contactError = 'You can save up to 10 emergency contacts.';
			return;
		}

		emergencyContacts = [
			...emergencyContacts,
			{
				id: null,
				contact_name: newContact.contact_name.trim(),
				contact_phone: formatPhoneNumber(newContact.contact_phone.trim()),
				contact_relationship: newContact.contact_relationship.trim()
			}
		];
		newContact = { contact_name: '', contact_phone: '', contact_relationship: '' };
	}

	async function handleRemoveStagedContact(index) {
		contactError = '';
		clearSaveConfirmation();
		emergencyContacts = emergencyContacts.filter((_, idx) => idx !== index);
		await tick();
		if (activeTab !== 'road-id') return;
		if (emergencyContacts.length > 0) {
			const nextIndex = index >= 0 ? Math.min(index, emergencyContacts.length - 1) : 0;
			const targetBtn = emergencyContactRemoveButtons.get(nextIndex);
			if (targetBtn?.isConnected) {
				targetBtn.focus({ preventScroll: true });
				return;
			}
		}
		if (newEmergencyContactNameInputEl?.isConnected) {
			newEmergencyContactNameInputEl.focus({ preventScroll: true });
		}
	}

	// Immediate photo upload & removal
	async function handleAvatarInput(event) {
		const file = event?.currentTarget?.files?.[0];
		if (!file) return;

		uploadingAvatar = true;
		avatarError = '';
		avatarStatus = '';

		try {
			const formData = new FormData();
			formData.append('file', file);
			const response = await fetch('/api/profile/avatar', {
				method: 'POST',
				body: formData
			});
			const payload = await response.json().catch(() => ({}));
			if (!response.ok) {
				throw new Error(payload?.error || 'Unable to upload profile picture.');
			}
			avatarUrl = String(payload?.url || '').trim();
			hydratedSeed = reconcileHydratedAvatar(hydratedSeed, avatarUrl);
			avatarStatus = 'Profile photo saved.';
			dispatchProfileUpdated(
				payload?.profile ?? {
					...(existingProfile ?? {}),
					user_id: currentUser?.id ?? null,
					avatar_url: avatarUrl
				}
			);
		} catch (error) {
			avatarError = error?.message || 'Unable to upload profile picture.';
		} finally {
			uploadingAvatar = false;
			if (fileInputEl) fileInputEl.value = '';
		}
	}

	/** @param {MouseEvent} [event] */
	function openRemoveAvatarConfirm(event) {
		if (!avatarUrl || removingAvatar || uploadingAvatar) return;
		removeAvatarReturnFocusEl =
			event?.currentTarget instanceof HTMLElement
				? event.currentTarget
				: typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
					? document.activeElement
					: null;
		removeAvatarConfirmOpen = true;
	}

	function closeRemoveAvatarConfirm() {
		removeAvatarConfirmOpen = false;
	}

	async function confirmRemoveAvatar() {
		const removed = await handleRemoveAvatar();
		if (removed && uploadAvatarBtnEl) {
			removeAvatarReturnFocusEl = uploadAvatarBtnEl;
		}
	}

	async function handleRemoveAvatar() {
		if (!avatarUrl || removingAvatar || uploadingAvatar) return false;

		removingAvatar = true;
		avatarError = '';
		avatarStatus = '';

		try {
			const response = await fetch('/api/profile/avatar', {
				method: 'DELETE'
			});
			const payload = await response.json().catch(() => ({}));
			if (!response.ok) {
				throw new Error(payload?.error || 'Unable to remove profile picture.');
			}
			avatarUrl = '';
			hydratedSeed = reconcileHydratedAvatar(hydratedSeed, '');
			avatarStatus = 'Profile photo removed.';
			dispatchProfileUpdated(
				payload?.profile ?? {
					...(existingProfile ?? {}),
					user_id: currentUser?.id ?? null,
					avatar_url: null
				}
			);
			return true;
		} catch (error) {
			avatarError = error?.message || 'Unable to remove profile picture.';
			return false;
		} finally {
			removingAvatar = false;
		}
	}

	async function saveProfile(event) {
		event?.preventDefault?.();
		if (!currentUser?.id || saving) return;

		if (String(customInterest || '').trim()) {
			addCustomInterest();
		}
		if (String(customAllergyInput || '').trim()) {
			handleAddCustomAllergy();
		}
		if (String(customMedicationInput || '').trim()) {
			handleAddCustomMedication();
		}

		saveError = '';
		saveSuccess = '';
		contactError = '';

		const validation = validateUnifiedProfileForm({
			phone,
			smsPhoneOverridden,
			customSmsPhone,
			hasSmsSubscription,
			smsStatus,
			smsConsent,
			smsCategories: {
				ride_reminders: smsRideReminders,
				volunteer_reminders: smsVolunteerReminders,
				admin_messages: smsAdminMessages,
				bike_valet_messages: smsBikeValetMessages
			},
			baselineSmsCategories,
			emergencyNameOverridden,
			emergencyPhoneOverridden,
			emergencyIdentityOverridden,
			emergencyFullName,
			emergencyPhone,
			emergencyContacts,
			newContact
		});

		if (!validation.ok) {
			saveError = validation.error;
			if (validation.contactError) {
				contactError = validation.contactError;
			}
			if (validation.targetTab && activeTab !== validation.targetTab) {
				await selectTab(validation.targetTab, {
					skipScroll: Boolean(validation.targetFieldId)
				});
			}
			if (validation.targetFieldId && typeof document !== 'undefined') {
				await tick();
				focusScrollTarget(validation.targetFieldId, {
					scroll: true,
					focus: true,
					block: 'center'
				});
			}
			return;
		}

		saving = true;

		try {
			const submittedDraft = currentWorkspaceStateObject();
			const contactsPayload = submittedDraft.emergencyContacts
				.filter(
					(contact) =>
						String(contact.contact_name ?? '').trim() ||
						String(contact.contact_phone ?? '').trim() ||
						String(contact.contact_relationship ?? '').trim()
				)
				.map((contact) => ({
					id: contact.id,
					contact_name: contact.contact_name,
					contact_relationship: contact.contact_relationship,
					contact_phone: contact.contact_phone
				}));
			const draftCheck = inspectContactDraft(submittedDraft.newContact);
			if (draftCheck.isComplete) {
				contactsPayload.push({
					id: null,
					contact_name: submittedDraft.newContact.contact_name.trim(),
					contact_relationship: submittedDraft.newContact.contact_relationship.trim(),
					contact_phone: submittedDraft.newContact.contact_phone.trim()
				});
			}

			const useSeparateSmsPhone = Boolean(
				submittedDraft.smsPhoneOverridden ||
				(!String(submittedDraft.phone ?? '').trim() &&
					String(submittedDraft.customSmsPhone ?? '').trim())
			);

			const response = await fetch('/api/profile', {
				method: 'PUT',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					full_name: submittedDraft.fullName,
					phone: submittedDraft.phone,
					avatar_url: submittedDraft.avatarUrl,
					bio: submittedDraft.bio,
					location: submittedDraft.location,
					interests: submittedDraft.interests,
					recommendation_focus: submittedDraft.recommendationFocus,
					safety: {
						...(submittedDraft.emergencyNameOverridden
							? { full_name: submittedDraft.emergencyFullName }
							: submittedDraft.hasExplicitSavedName
								? { clear_emergency_name: true }
								: {}),
						...(submittedDraft.emergencyPhoneOverridden
							? { phone: submittedDraft.emergencyPhone }
							: submittedDraft.hasExplicitSavedPhone
								? { clear_emergency_phone: true }
								: {}),
						blood_type: submittedDraft.emergencyBloodType,
						allergies: splitCommaItems(submittedDraft.emergencyAllergies).join(', '),
						medication: splitCommaItems(
							submittedDraft.emergencyMedication,
							normalizeMedicationItem
						).join(', '),
						emergency_contacts: contactsPayload
					},
					sms: {
						use_separate_phone: useSeparateSmsPhone,
						phone: useSeparateSmsPhone ? submittedDraft.customSmsPhone : submittedDraft.phone,
						sms_consent: submittedDraft.smsConsent,
						ride_reminders: submittedDraft.smsRideReminders,
						volunteer_reminders: submittedDraft.smsVolunteerReminders,
						admin_messages: submittedDraft.smsAdminMessages,
						bike_valet_messages: submittedDraft.smsBikeValetMessages,
						source: 'profile'
					}
				})
			});
			const payload = await response.json().catch(() => ({}));
			if (!response.ok) {
				saveError = payload?.error || 'Unable to save profile.';
				if (response.status === 409 && (!payload?.targetTab || payload.targetTab === 'sms')) {
					if (activeTab !== 'sms') {
						await selectTab('sms', { skipScroll: true });
					}
					if (typeof document !== 'undefined') {
						await tick();
						focusScrollTarget(
							showSmsPhoneInput ? 'sms-mobile-phone' : 'sms-separate-phone-switch',
							{
								scroll: true,
								focus: true,
								block: 'center'
							}
						);
					}
				} else if ((response.status === 400 || response.status === 409) && payload?.targetTab) {
					await selectTab(payload.targetTab, { focusTab: true });
				}
				return;
			}

			const reconciled = reconcileProfileSaveResponse({
				submittedDraft,
				liveDraft: currentWorkspaceStateObject(),
				payload
			});
			const next = reconciled.nextDraft;

			fullName = next.fullName;
			phone = next.phone;
			avatarUrl = next.avatarUrl;
			bio = next.bio;
			location = next.location;
			locationConfirmation = next.locationConfirmation;
			interests = next.interests;
			recommendationFocus = next.recommendationFocus;
			hasSmsSubscription = next.hasSmsSubscription;
			smsStatus = next.smsStatus;
			smsPhoneOverridden = next.smsPhoneOverridden;
			customSmsPhone = next.customSmsPhone;
			smsConsent = next.smsConsent;
			smsRideReminders = next.smsRideReminders;
			smsVolunteerReminders = next.smsVolunteerReminders;
			smsAdminMessages = next.smsAdminMessages;
			smsBikeValetMessages = next.smsBikeValetMessages;
			baselineSmsCategories = next.baselineSmsCategories;
			emergencyNameOverridden = next.emergencyNameOverridden;
			emergencyPhoneOverridden = next.emergencyPhoneOverridden;
			emergencyFullName = next.emergencyFullName;
			emergencyPhone = next.emergencyPhone;
			hasExplicitSavedName = next.hasExplicitSavedName;
			hasExplicitSavedPhone = next.hasExplicitSavedPhone;
			emergencyBloodType = next.emergencyBloodType;
			emergencyAllergies = next.emergencyAllergies;
			emergencyMedication = next.emergencyMedication;
			customInterest = next.customInterest;
			customAllergyInput = next.customAllergyInput;
			customMedicationInput = next.customMedicationInput;
			emergencyContacts = next.emergencyContacts;
			newContact = next.newContact;
			linkedCodes = next.linkedCodes;

			hydratedSeed = reconcileHydratedSave(hydratedSeed, {
				...reconciled.savedDraft,
				...(payload?.smsPreferences ? { smsPhone: String(payload.smsPreferences.phone ?? '') } : {})
			});
			savedSnapshot = reconciled.savedSnapshot;
			saveSuccess = reconciled.hasUnsavedChanges
				? ''
				: 'Profile, SMS preferences, and Emergency ID saved.';
			const savedProfile = payload?.profile ?? null;
			dispatchProfileUpdated(
				savedProfile && next.avatarUrl !== submittedDraft.avatarUrl
					? { ...savedProfile, avatar_url: next.avatarUrl || null }
					: savedProfile,
				payload?.canManageSms
			);
		} catch (error) {
			saveError = error?.message || 'Unable to save profile.';
		} finally {
			saving = false;
		}
	}

	async function handleClaimBracelet(event) {
		event?.preventDefault?.();
		if (!currentUser?.id || claimingCode) return;

		const raw = claimCodeInput.trim();
		if (!raw) {
			claimError = 'Enter the bracelet code printed on your band.';
			return;
		}

		claimingCode = true;
		claimError = '';
		claimSuccess = '';
		try {
			const res = await fetch('/api/v1/road-id-profile/codes', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ code: raw })
			});
			const payload = await res.json().catch(() => ({}));
			if (!res.ok) {
				throw new Error(payload?.error || 'Unable to claim bracelet code.');
			}

			const wasCleanBeforeClaim = !hasUnsavedChanges;
			const savedBaseline = JSON.parse(savedSnapshot);
			if (Array.isArray(payload?.codes)) {
				linkedCodes = payload.codes;
			}
			/** @type {Record<string, any>} */
			const claimPatch = { roadIdProfile: payload?.profile };
			if (payload?.profile) {
				syncExplicitRoadIdFlags(payload.profile);
				const claimedName = sanitizeAccountDisplayName(
					payload.profile.full_name,
					currentUser?.email
				);
				if (
					!String(savedBaseline.fullName || '').trim() &&
					!String(fullName || '').trim() &&
					claimedName
				) {
					fullName = claimedName;
					claimPatch.fullName = claimedName;
				}
				if (
					!String(savedBaseline.phone || '').trim() &&
					!String(phone || '').trim() &&
					payload.profile.phone
				) {
					phone = formatPhoneNumber(payload.profile.phone);
					claimPatch.phone = phone;
				}
				if (
					wasCleanBeforeClaim &&
					!emergencyNameOverridden &&
					!emergencyFullName.trim() &&
					claimedName
				) {
					emergencyFullName = claimedName;
					claimPatch.emergencyFullName = claimedName;
				}
				if (
					wasCleanBeforeClaim &&
					!emergencyPhoneOverridden &&
					!emergencyPhone.trim() &&
					payload.profile.phone
				) {
					emergencyPhone = formatPhoneNumber(payload.profile.phone);
					claimPatch.emergencyPhone = emergencyPhone;
				}
			}
			hydratedSeed = reconcileHydratedLinkedCodes(hydratedSeed, linkedCodes, claimPatch);
			if (wasCleanBeforeClaim) {
				savedSnapshot = currentWorkspaceSnapshot();
			} else {
				reconcileSavedLinkedCodes(linkedCodes);
			}
			if (payload?.code) {
				qrScope = linkedCodes.length > 1 ? 'all' : payload.code;
			}
			claimCodeInput = '';
			claimSuccess = `Bracelet ${payload?.code || ''} linked to your Emergency ID.`;
			dispatchProfileUpdated();
		} catch (err) {
			claimError = err?.message || 'Unable to claim bracelet code.';
		} finally {
			claimingCode = false;
		}
	}

	async function handleIssueDigitalCode() {
		if (!currentUser?.id || digitalIssuanceDisabled) return;

		issuingDigitalCode = true;
		claimError = '';
		claimSuccess = '';
		try {
			const res = await fetch('/api/v1/road-id-profile/codes', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ action: 'issue' })
			});
			const payload = await res.json().catch(() => ({}));
			if (!res.ok) {
				if (res.status === 503) {
					digitalIssuanceUnavailableRuntime = true;
				}
				throw new Error(payload?.error || 'Unable to generate digital QR code.');
			}

			if (Array.isArray(payload?.codes)) {
				linkedCodes = payload.codes;
			} else if (payload?.code) {
				linkedCodes = [...linkedCodes, { code: payload.code, created_at: null }];
			}
			syncExplicitRoadIdFlags(payload?.profile);
			reconcileSavedLinkedCodes(linkedCodes);
			hydratedSeed = reconcileHydratedLinkedCodes(hydratedSeed, linkedCodes, {
				roadIdProfile: payload?.profile
			});
			if (payload?.code) {
				qrScope = payload.code;
			}
			claimSuccess = `Digital QR code ${payload?.code || ''} ready to print.`;
			dispatchProfileUpdated();
		} catch (err) {
			claimError = err?.message || 'Unable to generate digital QR code.';
		} finally {
			issuingDigitalCode = false;
		}
	}

	async function handleOpenUnlinkConfirm(code) {
		if (!code) return;
		confirmUnlinkCode = code;
		await tick();
		if (activeTab !== 'road-id') return;
		const cancelBtn = braceletCancelUnlinkButtons.get(code);
		if (cancelBtn?.isConnected) {
			cancelBtn.focus({ preventScroll: true });
		}
	}

	async function handleCancelUnlinkConfirm(code) {
		confirmUnlinkCode = '';
		await tick();
		if (activeTab !== 'road-id') return;
		const unlinkBtn = braceletUnlinkButtons.get(code);
		if (unlinkBtn?.isConnected) {
			unlinkBtn.focus({ preventScroll: true });
		}
	}

	async function handleUnlinkBracelet(code) {
		if (!code || unlinkingCode) return;
		const isDigital = isDigitalRoadIdCode(code);
		const removedIndex = linkedCodes.findIndex((item) => item.code === code);
		let unlinked = false;
		const entryFocusEl = document.activeElement;
		unlinkingCode = code;
		claimError = '';
		claimSuccess = '';
		try {
			const res = await fetch(`/api/v1/road-id-profile/codes/${encodeURIComponent(code)}`, {
				method: 'DELETE'
			});
			const payload = await res.json().catch(() => ({}));
			if (!res.ok) {
				throw new Error(
					payload?.error ||
						(isDigital ? 'Unable to delete digital QR code.' : 'Unable to unlink bracelet code.')
				);
			}
			linkedCodes = Array.isArray(payload?.codes)
				? payload.codes
				: linkedCodes.filter((item) => item.code !== code);
			reconcileSavedLinkedCodes(linkedCodes);
			if (qrScope === code) {
				qrScope = 'all';
			}
			if (claimedNoticeCode === code) {
				claimedNoticeCode = null;
			}
			hydratedSeed = reconcileHydratedLinkedCodes(
				hydratedSeed,
				linkedCodes,
				claimedNoticeCode === null ? { claimedNoticeCode: null } : undefined
			);
			confirmUnlinkCode = '';
			unlinked = true;
			claimSuccess =
				payload?.deleted || isDigital
					? `Digital QR code ${code} permanently deleted.`
					: `Bracelet ${code} unlinked.`;
			dispatchProfileUpdated();
		} catch (err) {
			claimError =
				err?.message ||
				(isDigital ? 'Unable to delete digital QR code.' : 'Unable to unlink bracelet code.');
		} finally {
			unlinkingCode = '';
		}
		await tick();
		if (activeTab !== 'road-id') return;
		// Leave focus alone if the user moved elsewhere while the request was pending.
		if (document.activeElement !== document.body && document.activeElement !== entryFocusEl) return;
		if (unlinked) {
			if (linkedCodes.length > 0) {
				const nextIndex = removedIndex >= 0 ? Math.min(removedIndex, linkedCodes.length - 1) : 0;
				const nextCode = linkedCodes[nextIndex]?.code;
				const targetBtn = nextCode ? braceletUnlinkButtons.get(nextCode) : null;
				if (targetBtn?.isConnected) {
					targetBtn.focus({ preventScroll: true });
					return;
				}
			}
			if (claimBraceletCodeInputEl?.isConnected) {
				claimBraceletCodeInputEl.focus({ preventScroll: true });
			}
		} else if (confirmUnlinkCode === code) {
			const cancelBtn = braceletCancelUnlinkButtons.get(code);
			if (cancelBtn?.isConnected) {
				cancelBtn.focus({ preventScroll: true });
			}
		}
	}

	function downloadQrSheetSvg() {
		if (!printableSheetSvg || typeof window === 'undefined') return;
		const blob = new Blob([printableSheetSvg], { type: 'image/svg+xml;charset=utf-8' });
		const url = URL.createObjectURL(blob);
		const anchor = document.createElement('a');
		const suffix =
			selectedQrCodes.length === 1 ? selectedQrCodes[0] : `${selectedQrCodes.length}-codes`;
		anchor.href = url;
		anchor.download = `3fp-emergency-id-${suffix}.svg`;
		document.body.appendChild(anchor);
		anchor.click();
		anchor.remove();
		setTimeout(() => URL.revokeObjectURL(url), 1000);
	}

	/** @type {(() => void) | null} */
	let removeQrPrintListeners = null;

	function clearQrPrintMode() {
		if (typeof document !== 'undefined') {
			document.body.classList.remove('printing-roadid-qr');
		}
		if (removeQrPrintListeners) {
			const teardown = removeQrPrintListeners;
			removeQrPrintListeners = null;
			teardown();
		}
	}

	function printQrSheet() {
		if (!printableSheetSvg || typeof window === 'undefined') return;
		clearQrPrintMode();
		document.body.classList.add('printing-roadid-qr');

		const printMedia = typeof window.matchMedia === 'function' ? window.matchMedia('print') : null;
		const handleAfterPrint = () => {
			clearQrPrintMode();
		};
		const handlePrintMediaChange = (event) => {
			if (!event.matches) {
				clearQrPrintMode();
			}
		};

		window.addEventListener('afterprint', handleAfterPrint);
		printMedia?.addEventListener?.('change', handlePrintMediaChange);
		removeQrPrintListeners = () => {
			window.removeEventListener('afterprint', handleAfterPrint);
			printMedia?.removeEventListener?.('change', handlePrintMediaChange);
		};

		window.print();
	}

	onDestroy(() => {
		clearQrPrintMode();
	});
</script>

<svelte:window
	onhashchange={handleHashChange}
	onpopstate={handleHashChange}
	onbeforeunload={handleBeforeUnload}
/>

<svelte:head>
	<title>Profile &amp; Emergency ID · 3 Feet Please</title>
	<meta
		name="description"
		content="Manage your 3 Feet Please rider profile, SMS notifications, Emergency ID medical details, bracelets, and printable QR labels."
	/>
	<meta name="robots" content="noindex,nofollow" />
</svelte:head>

{#if printableSheetSvg}
	<div class="roadid-qr-print-only" aria-hidden="true">
		<!-- eslint-disable-next-line svelte/no-at-html-tags -->
		{@html printableSheetSvg}
	</div>
{/if}

<div
	class="roadid-screen-workspace bg-surface-950 text-surface-50 -m-4 flex min-h-[calc(100dvh-41px)] flex-col overflow-x-clip [color-scheme:dark]"
>
	<!-- HERO -->
	<section
		class="bg-surface-950 text-surface-50 border-surface-800 grid border-b-2 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,0.8fr)]"
		aria-labelledby="profile-heading"
	>
		<div
			class="border-primary-500 flex min-w-0 flex-col justify-between gap-2.5 border-l-4 px-4 py-4 sm:gap-5 sm:px-10 sm:py-8 lg:col-start-1 lg:row-start-1 lg:px-12 lg:py-10"
		>
			<p
				class="text-primary-500 m-0 flex flex-wrap items-center gap-2 text-xs font-bold tracking-[0.18em] uppercase sm:gap-3 sm:tracking-[0.22em]"
			>
				<span class="bg-tertiary-500 h-2.5 w-2.5 shrink-0" aria-hidden="true"></span>
				<IconUserCircle2 class="h-4 w-4 shrink-0" />
				<span>Profile &amp; Emergency ID</span>
			</p>

			<div class="flex flex-col gap-2 sm:gap-3">
				<h1
					id="profile-heading"
					class="text-surface-50! m-0 text-2xl leading-[0.94] font-black tracking-[-0.03em] text-balance uppercase italic sm:text-5xl"
				>
					Shape your experience. <span class="text-primary-500">Ride prepared.</span>
				</h1>
				<p class="text-surface-300 m-0 max-w-2xl text-xs leading-snug font-medium sm:text-base">
					Manage local group and ride recommendations, SMS preferences, Emergency ID medical
					details, and linked In Case bracelets in one workspace.
				</p>
			</div>
		</div>

		{#if currentUser}
			<!-- WORKSPACE TABS -->
			<div
				bind:this={tabListEl}
				class="bg-surface-900 border-surface-800 grid scroll-mt-24 grid-cols-3 border-t-2 lg:col-span-2 lg:row-start-2"
				role="tablist"
				aria-label="Profile sections"
			>
				{#each PROFILE_TABS as tab, idx (tab.id)}
					{@const selected = activeTab === tab.id}
					<button
						type="button"
						role="tab"
						id={tab.tabId}
						bind:this={tabButtonEls[tab.id]}
						aria-selected={selected}
						aria-controls={tab.panelId}
						tabindex={selected ? 0 : -1}
						class={`border-surface-800 flex min-h-11 min-w-0 scroll-mt-24 items-center justify-center border-r px-2 py-2.5 text-center text-[0.7rem] leading-tight font-black tracking-[0.08em] uppercase transition last:border-r-0 sm:min-h-12 sm:px-6 sm:py-3 sm:text-sm sm:tracking-[0.18em] ${
							selected
								? 'bg-primary-500 text-surface-950 border-b-tertiary-500 border-b-4'
								: 'text-surface-200 hover:bg-surface-800 hover:text-primary-500 border-b-4 border-b-transparent'
						}`}
						onclick={() => selectTab(tab.id)}
						onkeydown={(event) => handleTabKeydown(event, idx)}
					>
						<span class="min-w-0">{tab.label}</span>
					</button>
				{/each}
			</div>
		{/if}

		<div
			class="bg-surface-900 text-surface-50 border-surface-800 border-t-secondary-500 flex min-w-0 flex-col justify-between gap-4 border-t-4 px-4 py-5 sm:gap-5 sm:px-10 sm:py-7 lg:col-start-2 lg:row-start-1 lg:border-l-2 lg:px-10 lg:py-8"
		>
			{#if currentUser}
				<div class="flex flex-col gap-3 sm:gap-4">
					<div class="flex flex-wrap items-center justify-between gap-2">
						<span
							class={`px-2.5 py-1 text-xs font-black tracking-[0.2em] uppercase ${
								completionScore === 100
									? 'bg-success-500 text-surface-950'
									: 'bg-primary-500 text-surface-950'
							}`}
						>
							{completionScore === 100 ? '100% Complete' : `${completionScore}% Ready`}
						</span>
						<span
							class="border-surface-500 text-surface-200 border px-2.5 py-1 text-xs font-bold tracking-[0.16em] uppercase"
						>
							{readiness.completedChecks}/{readiness.totalChecks} Signals Ready
						</span>
					</div>

					<div class="flex items-center gap-3 sm:gap-4">
						<div
							class="bg-surface-950 text-primary-500 border-primary-500 flex h-12 w-12 shrink-0 items-center justify-center overflow-hidden border-2 text-base font-black sm:h-14 sm:w-14"
						>
							{#if avatarUrl}
								<img src={avatarUrl} alt="Profile" class="h-full w-full object-cover" />
							{:else}
								<span>{avatarFallback}</span>
							{/if}
						</div>
						<div class="min-w-0">
							<p class="m-0 truncate text-base font-black uppercase sm:text-lg">
								{fullName || currentUser?.email || 'Rider profile'}
							</p>
							<p class="text-surface-300 m-0 mt-0.5 text-xs leading-snug">{profileSummary}</p>
						</div>
					</div>
				</div>

				<div class="border-surface-800 overflow-hidden border-t-2">
					<div class="-ml-0.5 grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-2">
						{#each readiness.pillars as pillar (pillar.key)}
							{@const target =
								READINESS_PILLAR_TARGETS[pillar.key] ?? READINESS_PILLAR_TARGETS.discovery}
							<button
								type="button"
								data-readiness-pillar={pillar.key}
								class="border-surface-800 hover:bg-surface-800 focus-visible:outline-primary-500 group flex min-h-11 min-w-0 cursor-pointer flex-wrap items-center justify-between gap-x-2 gap-y-1 border-b-2 border-l-2 px-3 py-2.5 text-left transition focus-visible:outline-2 focus-visible:-outline-offset-2"
								onclick={() => selectTab(target.tab, { scrollToId: target.scrollToId })}
							>
								<span
									class="flex min-w-0 items-center gap-2 text-xs font-black tracking-wider uppercase"
								>
									<span
										class={`h-2.5 w-2.5 shrink-0 ${
											pillar.ready ? 'bg-success-500' : 'bg-warning-500'
										}`}
										aria-hidden="true"
									></span>
									<span class="group-hover:text-primary-500 min-w-0 break-words transition"
										>{pillar.label}</span
									>
								</span>
								<span class="flex min-w-0 items-center gap-1.5">
									<span
										class={`min-w-0 text-[0.7rem] font-bold tracking-wider uppercase ${
											pillar.ready ? 'text-primary-500' : 'text-surface-300'
										}`}
									>
										{pillar.status}
									</span>
									<IconChevronRight
										class="text-surface-400 group-hover:text-primary-500 h-3.5 w-3.5 shrink-0 transition"
										aria-hidden="true"
									/>
								</span>
							</button>
						{/each}
					</div>
				</div>
			{:else}
				<div class="flex flex-col gap-3">
					<span
						class="bg-primary-500 text-surface-950 self-start px-2.5 py-0.5 text-xs font-black tracking-[0.2em] uppercase"
					>
						Members
					</span>
					<h2 class="text-surface-50! m-0 text-2xl leading-none font-black uppercase italic">
						Log in to access your profile &amp; Emergency ID
					</h2>
					<p class="text-surface-300 m-0 text-sm leading-relaxed">
						Sign in to personalize recommendations, update medical information, and manage In Case
						bracelets.
					</p>
				</div>
				<button
					type="button"
					class="bg-primary-500 text-surface-950 hover:bg-secondary-500 hover:text-surface-50 inline-flex min-h-11 items-center justify-center gap-2 self-start px-7 py-4 text-sm font-black tracking-wide uppercase transition"
					onclick={(event) => {
						event.stopPropagation();
						const hash = typeof window !== 'undefined' ? window.location.hash : '';
						const returnTo =
							hash === '#road-id' || hash === '#safety'
								? '/profile#road-id'
								: hash === '#sms' || hash === '#sms-heading'
									? '/profile#sms'
									: '/profile';
						window.dispatchEvent(
							new CustomEvent('open-login', {
								detail: {
									returnTo,
									message: 'Sign in to manage your profile and Emergency ID.'
								}
							})
						);
					}}
				>
					Log in / Register
				</button>
			{/if}
		</div>
	</section>

	{#if currentUser}
		<!-- TAB 1: PROFILE (ESSENTIALS + INTERESTS/FOCUS) -->
		<div
			id="panel-profile"
			role="tabpanel"
			aria-labelledby="tab-profile"
			hidden={activeTab !== 'profile'}
		>
			<section
				id="profile"
				class="bg-surface-950 scroll-mt-24"
				aria-labelledby="essentials-heading"
			>
				<form class="grid lg:grid-cols-[minmax(0,1.15fr)_minmax(0,0.85fr)]" onsubmit={saveProfile}>
					<button type="submit" class="sr-only" tabindex="-1">Save profile changes</button>
					<div
						class="lg:border-surface-800 flex min-w-0 flex-col gap-8 px-6 py-12 sm:px-10 lg:border-r lg:px-14 lg:py-16"
					>
						<div class="flex min-w-0 flex-col gap-1">
							<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
								Essentials
							</p>
							<h2
								id="essentials-heading"
								class="text-surface-50! m-0 text-3xl leading-[0.92] font-black tracking-[-0.03em] uppercase italic sm:text-5xl"
							>
								Identity and location
							</h2>
						</div>

						<div class="border-surface-800 flex flex-col gap-3 border-t pt-6">
							<div class="flex flex-wrap items-center gap-5">
								<div
									class="bg-secondary-500 text-surface-50 border-primary-500 flex h-20 w-20 shrink-0 items-center justify-center overflow-hidden border-[3px] text-xl font-black"
								>
									{#if avatarUrl}
										<img src={avatarUrl} alt="Profile" class="h-full w-full object-cover" />
									{:else}
										<span>{avatarFallback}</span>
									{/if}
								</div>
								<div class="flex flex-wrap gap-3">
									<input
										bind:this={fileInputEl}
										type="file"
										accept="image/jpeg,image/png,image/webp,image/gif"
										class="hidden"
										onchange={handleAvatarInput}
									/>
									<button
										bind:this={uploadAvatarBtnEl}
										type="button"
										class="border-primary-500 text-primary-500 hover:bg-primary-500 hover:text-surface-950 inline-flex min-h-11 items-center gap-2 border-2 px-5 py-3 text-sm font-black tracking-wide uppercase transition"
										onclick={() => fileInputEl?.click()}
										disabled={uploadingAvatar || removingAvatar}
									>
										<IconCamera class="h-4 w-4" />
										{uploadingAvatar ? 'Uploading…' : avatarUrl ? 'Replace photo' : 'Upload photo'}
									</button>
									{#if avatarUrl}
										<button
											type="button"
											class="border-surface-50 text-surface-50 hover:bg-tertiary-500 hover:border-tertiary-500 hover:text-surface-950 inline-flex min-h-11 items-center gap-2 border-2 px-5 py-3 text-sm font-black tracking-wide uppercase transition"
											onclick={openRemoveAvatarConfirm}
											disabled={uploadingAvatar || removingAvatar}
										>
											{removingAvatar ? 'Removing…' : 'Remove photo'}
										</button>
									{/if}
								</div>
							</div>
							<p class="text-surface-300 m-0 text-xs leading-relaxed">
								Photo uploads and removals save immediately across 3 Feet Please.
							</p>
						</div>
						{#if avatarError}
							<p class="bg-error-500 text-surface-950 m-0 px-4 py-2 text-xs font-bold" role="alert">
								{avatarError}
							</p>
						{/if}
						{#if avatarStatus}
							<p
								class="bg-primary-500 text-surface-950 m-0 px-4 py-2 text-xs font-black uppercase"
								role="status"
							>
								{avatarStatus}
							</p>
						{/if}

						<div class="flex flex-col gap-6">
							<div class="flex flex-col gap-2">
								<label class="flex flex-col gap-2" for="profile-full-name">
									<span class="text-primary-500 text-xs font-bold tracking-[0.22em] uppercase">
										Display name
									</span>
									<input
										id="profile-full-name"
										class="input bg-surface-950 border-surface-500 text-surface-50 focus:border-primary-500 min-h-11 border-2"
										autocomplete="name"
										bind:value={fullName}
										oninput={() => {
											clearSaveConfirmation();
											if (!emergencyNameOverridden) {
												emergencyFullName = fullName;
											}
										}}
										maxlength="120"
										placeholder="How should we show your name?"
									/>
								</label>
								<p class="text-surface-300 m-0 text-xs leading-relaxed">
									Shared with your community profile and Emergency ID responder card unless
									overridden on the
									<button
										type="button"
										class="text-primary-500 hover:text-surface-50 inline-flex min-h-6 min-w-6 cursor-pointer items-center px-1 align-middle font-bold underline pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:px-2"
										onclick={() => selectTab('road-id', { scrollToId: 'road-id-medical' })}
									>
										Emergency ID tab
									</button>.
								</p>
							</div>

							<div class="flex flex-col gap-2">
								<label class="flex flex-col gap-2" for="profile-phone">
									<span
										class="text-primary-500 flex items-center gap-1.5 text-xs font-bold tracking-[0.22em] uppercase"
									>
										<IconPhone class="h-3.5 w-3.5" />
										Primary phone number (optional)
									</span>
									<input
										id="profile-phone"
										type="tel"
										autocomplete="tel"
										class="input bg-surface-950 border-surface-500 text-surface-50 focus:border-primary-500 min-h-11 border-2"
										bind:value={phone}
										oninput={() => {
											clearSaveConfirmation();
											if (!emergencyPhoneOverridden) {
												emergencyPhone = phone;
											}
										}}
										maxlength="24"
										placeholder="(480) 555-0123"
									/>
								</label>
								<p class="text-surface-300 m-0 text-xs leading-relaxed">
									Shared with volunteer shift signups, SMS updates (when enabled), and your
									Emergency ID card unless you turn on a separate number on the
									<button
										type="button"
										class="text-primary-500 hover:text-surface-50 inline-flex min-h-6 min-w-6 cursor-pointer items-center px-1 align-middle font-bold underline pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:px-2"
										onclick={() => selectTab('sms')}
									>
										SMS tab
									</button>
									or
									<button
										type="button"
										class="text-primary-500 hover:text-surface-50 inline-flex min-h-6 min-w-6 cursor-pointer items-center px-1 align-middle font-bold underline pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:px-2"
										onclick={() => selectTab('road-id', { scrollToId: 'road-id-medical' })}
									>
										Emergency ID tab
									</button>. Entering a phone here never opts you into SMS text alerts on its own.
								</p>
							</div>

							<label class="flex flex-col gap-2">
								<span
									class="text-primary-500 flex items-center gap-1.5 text-xs font-bold tracking-[0.22em] uppercase"
								>
									<IconMapPin class="h-3.5 w-3.5" />
									General location
								</span>
								<input
									class="input bg-surface-950 border-surface-500 text-surface-50 focus:border-primary-500 min-h-11 border-2"
									bind:value={location}
									oninput={clearSaveConfirmation}
									maxlength="120"
									placeholder="City, State (example: Phoenix, AZ)"
								/>
								<p class="text-surface-300 m-0 text-xs leading-relaxed">
									Use a city or neighborhood—we’ll resolve it to a map point for nearby suggestions.
									No street address needed.
								</p>
								{#if locationConfirmation}
									<p class="text-primary-500 m-0 text-xs font-bold uppercase">
										Saved area: {locationConfirmation}
									</p>
								{/if}
							</label>

							<label class="flex flex-col gap-2">
								<span class="text-primary-500 text-xs font-bold tracking-[0.22em] uppercase">
									Short bio (optional)
								</span>
								<textarea
									class="textarea bg-surface-950 border-surface-500 text-surface-50 focus:border-primary-500 min-h-32 border-2"
									bind:value={bio}
									oninput={clearSaveConfirmation}
									maxlength="600"
									placeholder="A sentence or two about your riding style or what you care about."
								></textarea>
							</label>
						</div>
					</div>

					<div class="divide-surface-800 flex min-w-0 flex-col divide-y-2">
						<!-- Interests -->
						<div class="flex min-w-0 flex-col gap-6 px-6 py-12 sm:px-10 lg:px-12 lg:py-14">
							<div class="flex min-w-0 flex-col gap-1">
								<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
									Interests
								</p>
								<h2
									class="text-surface-50! m-0 text-3xl leading-[0.92] font-black tracking-[-0.03em] uppercase italic sm:text-4xl"
								>
									What are you into?
								</h2>
							</div>
							<p class="text-surface-300 m-0 text-sm leading-relaxed">
								Pick the things that best describe what you like to do. Add custom tags below if
								yours isn’t listed.
							</p>

							<div class="flex flex-wrap gap-2">
								{#each interestSuggestions as suggestion (suggestion)}
									{@const active = interests.some(
										(item) => item.toLowerCase() === suggestion.toLowerCase()
									)}
									<button
										type="button"
										aria-pressed={active}
										class={`inline-flex min-h-11 items-center border-2 px-3.5 py-2 text-xs font-black tracking-wider uppercase transition ${
											active
												? 'bg-primary-500 text-surface-950 border-primary-500'
												: 'bg-surface-900 text-surface-50 border-surface-500 hover:border-primary-500'
										}`}
										onclick={() => toggleInterest(suggestion)}
									>
										{suggestion}
									</button>
								{/each}
							</div>

							{#if interestPartition.customItems.length}
								<div class="flex flex-col gap-2">
									<span class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase">
										Custom interests
									</span>
									<div class="flex flex-wrap gap-2">
										{#each interestPartition.customItems as interest (interest)}
											<span
												class="bg-secondary-500 text-surface-50 inline-flex min-h-11 items-center gap-1 pr-1 pl-3.5 text-xs font-black uppercase"
											>
												<span>{interest}</span>
												<button
													type="button"
													use:registerCustomInterestRemoveButton={interest}
													class="hover:text-primary-500 inline-flex min-h-11 min-w-11 items-center justify-center"
													onclick={() => removeInterest(interest)}
													aria-label={`Remove custom interest ${interest}`}
												>
													<IconX class="h-4 w-4" />
												</button>
											</span>
										{/each}
									</div>
								</div>
							{/if}

							<div class="flex flex-wrap gap-2 sm:flex-nowrap">
								<input
									bind:this={customInterestInputEl}
									class="input bg-surface-950 border-surface-500 text-surface-50 focus:border-primary-500 min-h-11 min-w-0 flex-1 border-2"
									bind:value={customInterest}
									oninput={clearSaveConfirmation}
									placeholder="Add custom interest"
									maxlength="40"
									aria-label="Custom interest"
									onkeydown={(event) => {
										if (event.key === 'Enter') {
											event.preventDefault();
											addCustomInterest();
										}
									}}
								/>
								<button
									type="button"
									class="border-surface-50 text-surface-50 hover:bg-primary-500 hover:border-primary-500 hover:text-surface-950 inline-flex min-h-11 shrink-0 items-center gap-1.5 border-2 px-5 py-2.5 text-sm font-black uppercase transition"
									onclick={addCustomInterest}
								>
									<IconPlus class="h-4 w-4" />
									Add
								</button>
							</div>
						</div>

						<!-- Recommendation focus -->
						<div class="flex min-w-0 flex-col gap-6 px-6 py-12 sm:px-10 lg:px-12 lg:py-14">
							<div class="flex min-w-0 flex-col gap-1">
								<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
									Recommendation focus
								</p>
								<h2
									class="text-surface-50! m-0 text-3xl leading-[0.92] font-black tracking-[-0.03em] uppercase italic sm:text-4xl"
								>
									What should we prioritize?
								</h2>
							</div>
							<div class="border-surface-50 flex flex-col border-t-2">
								{#each recommendationOptions as option (option.value)}
									{@const FocusIcon = focusIcon(option.value)}
									{@const selected = recommendationFocus.includes(option.value)}
									<button
										type="button"
										aria-pressed={selected}
										class={`border-surface-800 flex min-h-11 w-full items-start gap-4 border-b px-4 py-4 text-left transition ${
											selected
												? 'bg-primary-500 text-surface-950'
												: 'text-surface-50 hover:bg-surface-900'
										}`}
										onclick={() => toggleRecommendationFocus(option.value)}
									>
										<FocusIcon class="mt-0.5 h-6 w-6 shrink-0" />
										<div class="min-w-0 flex-1">
											<div class="text-base font-black uppercase">{option.label}</div>
											<div class={`text-xs ${selected ? 'opacity-90' : 'text-surface-300'}`}>
												{option.description}
											</div>
										</div>
										<span class="text-xs font-black tracking-widest uppercase">
											{selected ? 'Active' : 'Select'}
										</span>
									</button>
								{/each}
							</div>
						</div>
					</div>
				</form>
			</section>
		</div>

		<!-- TAB 2: SMS UPDATES -->
		<div id="panel-sms" role="tabpanel" aria-labelledby="tab-sms" hidden={activeTab !== 'sms'}>
			<section
				id="sms"
				class="bg-secondary-500 text-surface-50 border-surface-950 scroll-mt-24 border-t-[3px] px-6 py-12 sm:px-10 lg:px-14 lg:py-16"
				aria-labelledby="sms-heading"
			>
				<form class="flex flex-col gap-8" onsubmit={saveProfile}>
					<button type="submit" class="sr-only" tabindex="-1">Save SMS preferences</button>
					<div class="flex max-w-3xl flex-col gap-3">
						<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
							Optional notifications
						</p>
						<h2
							id="sms-heading"
							class="text-surface-50! m-0 text-4xl leading-[0.92] font-black tracking-[-0.03em] uppercase italic sm:text-5xl"
						>
							SMS updates
						</h2>
						<p class="m-0 text-base leading-relaxed opacity-90">
							Choose the kinds of 3 Feet Please messages you want to receive. Frequency varies with
							your upcoming RSVPs, shifts, and conversations; messages are not marketing.
						</p>
					</div>

					{#if smsStatus === 'blocked'}
						<div class="bg-surface-950 border-t-error-500 max-w-2xl border-t-4 p-5">
							<p
								class="text-primary-500 m-0 text-xs font-black tracking-[0.18em] uppercase"
								role="status"
							>
								SMS cannot be enabled for this number
							</p>
							<p class="text-surface-200 m-0 mt-1 text-sm leading-relaxed">
								Contact
								<a
									class="text-primary-500 hover:text-surface-50 inline-flex min-h-6 min-w-6 items-center px-1 align-middle font-bold underline pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:px-2"
									href="mailto:hi@3fp.org">hi@3fp.org</a
								>
								for help with this subscription.
							</p>
						</div>
					{:else if smsStatus === 'unsubscribed'}
						<div class="bg-surface-950 border-t-warning-500 max-w-2xl border-t-4 p-5" role="status">
							<p class="text-primary-500 m-0 text-xs font-black tracking-[0.18em] uppercase">
								SMS opted out via STOP
							</p>
							<p class="text-surface-200 m-0 mt-1 text-sm leading-relaxed">
								Reply START from your mobile phone, or select at least one category, check consent
								below, and save to resume text alerts.
							</p>
						</div>
					{:else if hasSmsSubscription && smsStatus === 'paused'}
						<div class="bg-surface-950 border-t-primary-500 max-w-2xl border-t-4 p-5" role="status">
							<p class="text-primary-500 m-0 text-xs font-black tracking-[0.18em] uppercase">
								SMS updates paused
							</p>
							<p class="text-surface-200 m-0 mt-1 text-sm leading-relaxed">
								Text alerts are currently paused. Select at least one category, check consent below,
								and save to resume text alerts.
							</p>
						</div>
					{/if}

					<div class="flex max-w-xl flex-col gap-4">
						{#if hasPrimaryPhone}
							<div
								class="sms-option bg-surface-950 border-surface-50 text-surface-50 min-h-11 cursor-default!"
							>
								<div class="flex min-w-0 flex-1 flex-col gap-0.5">
									<label
										for="sms-separate-phone-switch"
										class="cursor-pointer font-black uppercase"
									>
										Use a separate mobile number for SMS
									</label>
									<small class="text-surface-300">
										{#if smsPhoneOverridden}
											Using a dedicated SMS mobile number instead of the Profile tab.
										{:else}
											Inheriting primary phone from Profile tab: {effectiveSmsPhone}.
										{/if}
										<button
											type="button"
											class="text-primary-500 hover:text-surface-50 inline-flex min-h-6 min-w-6 cursor-pointer items-center px-1 align-middle font-bold underline pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:px-2"
											onclick={() => selectTab('profile', { scrollToId: 'profile-phone' })}
										>
											Edit in Profile tab
										</button>
									</small>
								</div>
								<input
									id="sms-separate-phone-switch"
									type="checkbox"
									role="switch"
									aria-checked={smsPhoneOverridden}
									checked={smsPhoneOverridden}
									onchange={handleToggleSmsSeparatePhone}
								/>
							</div>
						{/if}

						{#if showSmsPhoneInput}
							<div class="flex max-w-md flex-col gap-2">
								<label class="flex flex-col gap-2" for="sms-mobile-phone">
									<span class="text-primary-500 text-xs font-bold tracking-[0.22em] uppercase">
										{hasPrimaryPhone ? 'Separate SMS mobile number' : 'Mobile phone number'}
									</span>
									<input
										id="sms-mobile-phone"
										class="input bg-surface-950 border-surface-50 text-surface-50 min-h-11 border-2"
										bind:value={customSmsPhone}
										oninput={clearSaveConfirmation}
										type="tel"
										autocomplete="tel"
										maxlength="20"
										placeholder="(480) 555-0123"
									/>
								</label>
								<span class="text-xs opacity-85">
									Separate from your emergency profile phone. Enter any 10-digit US mobile number.{#if hasPrimaryPhone}
										Turn off the switch above anytime to inherit your primary phone from the Profile
										tab.{/if}
								</span>
							</div>
						{/if}
					</div>

					<div class="grid gap-4 md:grid-cols-2">
						<label class="sms-option bg-surface-950 border-surface-50 text-surface-50 min-h-11">
							<input
								type="checkbox"
								role="switch"
								id="sms-ride-reminders"
								aria-checked={smsRideReminders}
								bind:checked={smsRideReminders}
								onchange={clearSaveConfirmation}
							/>
							<span>
								<strong class="font-black uppercase">Ride reminders</strong>
								<small class="text-surface-300">Upcoming rides you RSVP for.</small>
							</span>
						</label>
						<label class="sms-option bg-surface-950 border-surface-50 text-surface-50 min-h-11">
							<input
								type="checkbox"
								role="switch"
								aria-checked={smsVolunteerReminders}
								bind:checked={smsVolunteerReminders}
								onchange={clearSaveConfirmation}
							/>
							<span>
								<strong class="font-black uppercase">Volunteer shift reminders</strong>
								<small class="text-surface-300">Upcoming shifts you are assigned to.</small>
							</span>
						</label>
						<label class="sms-option bg-surface-950 border-surface-50 text-surface-50 min-h-11">
							<input
								type="checkbox"
								role="switch"
								aria-checked={smsAdminMessages}
								bind:checked={smsAdminMessages}
								onchange={clearSaveConfirmation}
							/>
							<span>
								<strong class="font-black uppercase">Ride and volunteer admin messages</strong>
								<small class="text-surface-300">Replies and updates from event admins.</small>
							</span>
						</label>
						<label class="sms-option bg-surface-950 border-surface-50 text-surface-50 min-h-11">
							<input
								type="checkbox"
								role="switch"
								aria-checked={smsBikeValetMessages}
								bind:checked={smsBikeValetMessages}
								onchange={clearSaveConfirmation}
							/>
							<span>
								<strong class="font-black uppercase">Bike valet coordination</strong>
								<small class="text-surface-300"
									>Claim, pickup, and service details when available.</small
								>
							</span>
						</label>
					</div>
					<p class="m-0 text-xs opacity-85">Category switches are saved with your profile below.</p>

					<label
						class="bg-primary-500 text-surface-950 border-surface-950 flex min-h-11 items-start gap-4 border-[3px] p-5"
					>
						<input
							id="sms-consent-checkbox"
							class="mt-0.5 h-6 w-6 shrink-0 pointer-coarse:mt-0 pointer-coarse:h-11 pointer-coarse:w-11"
							type="checkbox"
							bind:checked={smsConsent}
							onchange={clearSaveConfirmation}
						/>
						<span class="text-sm leading-relaxed font-medium">
							{data?.smsConsentText ??
								pageData.smsConsentText ??
								'By checking this box, I agree to receive recurring 3 Feet Please SMS messages about the categories I select. Message frequency varies. Message and data rates may apply. Reply STOP to opt out, START to rejoin, or HELP for help.'}
						</span>
					</label>
					<p class="m-0 text-xs leading-relaxed opacity-85">
						SMS is optional. We send plain text only, do not support multimedia, and limit message
						volume to control cost and abuse. You can change these choices here or reply STOP at any
						time. See the
						<a
							class="text-primary-500 hover:text-surface-50 inline-flex min-h-6 min-w-6 items-center px-1 align-middle font-bold underline pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:px-2"
							href="/terms">Terms</a
						>
						and
						<a
							class="text-primary-500 hover:text-surface-50 inline-flex min-h-6 min-w-6 items-center px-1 align-middle font-bold underline pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:px-2"
							href="/privacy">Privacy Policy</a
						>.
					</p>
				</form>
			</section>
		</div>

		<!-- TAB 3: RIDE TAG / EMERGENCY ID WORKSPACE -->
		<div
			id="panel-road-id"
			role="tabpanel"
			aria-labelledby="tab-road-id"
			hidden={activeTab !== 'road-id'}
		>
			<div id="safety" class="scroll-mt-24"></div>
			<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
			<section
				id="road-id"
				tabindex={-1}
				class="bg-surface-950 border-surface-950 focus-visible:outline-primary-500 scroll-mt-24 border-t-[3px] focus:outline-none focus-visible:outline-2 focus-visible:-outline-offset-2"
				aria-labelledby="road-id-heading"
			>
				<!-- Section Intro Band -->
				<div
					class="border-surface-800 flex flex-wrap items-end justify-between gap-6 border-b-2 px-6 py-12 sm:px-10 lg:px-14"
				>
					<div class="flex max-w-3xl min-w-0 flex-col gap-2">
						<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
							In Case Bracelet · Safety &amp; Roadside Profile
						</p>
						<h2
							id="road-id-heading"
							class="text-surface-50! m-0 text-4xl leading-[0.92] font-black tracking-[-0.03em] uppercase italic sm:text-6xl"
						>
							Emergency ID
						</h2>
						<p class="text-surface-300 m-0 text-base leading-relaxed">
							Save medical details, emergency contacts, and linked bracelets in one place. Your
							primary contact prefills volunteer signups automatically, and linked bracelets display
							this responder summary on scan.
						</p>
					</div>

					<div class="flex flex-wrap items-center gap-3">
						<a
							href="/roadid"
							class="border-surface-500 text-surface-50 hover:border-primary-500 hover:text-primary-500 inline-flex min-h-11 items-center gap-2 border-2 px-4 py-2.5 text-xs font-black tracking-[0.18em] uppercase transition"
						>
							<IconContact class="h-4 w-4 shrink-0" />
							Ride Tag &amp; responder tools
						</a>
					</div>
				</div>

				{#if claimedNoticeCode}
					<div class="border-surface-800 border-b-2 px-6 py-5 sm:px-10 lg:px-14">
						<div
							class="bg-primary-500 text-surface-950 flex flex-wrap items-center justify-between gap-4 p-5"
						>
							<div class="min-w-0 flex-1" role="status">
								<p class="m-0 text-xs font-black tracking-[0.2em] uppercase">Bracelet Linked</p>
								<p class="m-0 mt-1 text-sm font-bold">
									Code <strong>{claimedNoticeCode}</strong> is linked to your Emergency ID. Review your
									medical details and emergency contacts below.
								</p>
							</div>
							<a
								href={`/roadid/${encodeURIComponent(claimedNoticeCode)}`}
								class="bg-surface-950 text-primary-500 hover:bg-secondary-500 hover:text-surface-50 inline-flex min-h-11 items-center gap-2 px-4 py-2.5 text-xs font-black tracking-[0.18em] uppercase transition"
							>
								Preview bracelet
								<IconExternalLink class="h-3.5 w-3.5" />
							</a>
						</div>
					</div>
				{/if}

				<div class="grid lg:grid-cols-[minmax(0,1.1fr)_minmax(0,0.9fr)]">
					<!-- LEFT COLUMN: Medical Details + Emergency Contacts -->
					<div
						class="lg:border-surface-800 divide-surface-800 flex min-w-0 flex-col divide-y-2 lg:border-r-2"
					>
						<!-- Medical Details Form -->
						<form
							id="road-id-medical"
							class="flex min-w-0 scroll-mt-24 flex-col gap-6 px-6 py-10 sm:px-10 lg:px-14 lg:py-12"
							onsubmit={saveProfile}
						>
							<button type="submit" class="sr-only" tabindex="-1">Save medical details</button>
							<div class="flex flex-col gap-1">
								<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
									Rider Medical Details
								</p>
								<h3 class="text-surface-50! m-0 text-2xl font-black uppercase">
									Emergency Information
								</h3>
							</div>

							<!-- Responder Identity Inheritance + Explicit Override Switch -->
							<div class="flex flex-col gap-4">
								<div
									class="sms-option bg-surface-900 border-surface-500 text-surface-50 min-h-11 cursor-default!"
								>
									<div class="flex min-w-0 flex-1 flex-col gap-0.5">
										<label
											for="emergency-identity-override-switch"
											class="cursor-pointer font-black uppercase"
										>
											Use different name or phone on Emergency ID
										</label>
										<small class="text-surface-300">
											{#if emergencyIdentityOverridden}
												Using separate responder name and phone inputs below instead of the Profile
												tab.
											{:else}
												Inheriting from Profile tab: {effectiveEmergencyFullName || 'No name yet'} · {effectiveEmergencyPhone ||
													'No phone yet'}
											{/if}
											<button
												type="button"
												class="text-primary-500 hover:text-surface-50 inline-flex min-h-6 min-w-6 cursor-pointer items-center px-1 align-middle font-bold underline pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:px-2"
												onclick={() => selectTab('profile', { scrollToId: 'profile-full-name' })}
											>
												Edit in Profile tab
											</button>
										</small>
									</div>
									<input
										id="emergency-identity-override-switch"
										type="checkbox"
										role="switch"
										aria-checked={emergencyIdentityOverridden}
										checked={emergencyIdentityOverridden}
										onchange={handleToggleEmergencyIdentityOverride}
									/>
								</div>

								{#if emergencyIdentityOverridden}
									<div class="grid gap-5 sm:grid-cols-2">
										<label class="flex min-w-0 flex-col gap-2">
											<span class="text-primary-500 text-xs font-bold tracking-[0.22em] uppercase">
												Emergency Name
											</span>
											<input
												id="emergency-override-name"
												type="text"
												autocomplete="off"
												class="input bg-surface-950 border-surface-500 text-surface-50 focus:border-primary-500 min-h-11 border-2"
												bind:value={emergencyFullName}
												oninput={() => {
													emergencyNameOverridden = true;
													clearSaveConfirmation();
												}}
												maxlength="200"
												placeholder="Full legal name for responders"
											/>
											<span class="text-surface-300 text-xs">
												Turn off the override switch above anytime to inherit your Profile tab name.
											</span>
										</label>

										<label class="flex min-w-0 flex-col gap-2">
											<span class="text-primary-500 text-xs font-bold tracking-[0.22em] uppercase">
												Rider Phone (Emergency Card)
											</span>
											<input
												id="emergency-override-phone"
												type="tel"
												autocomplete="off"
												class="input bg-surface-950 border-surface-500 text-surface-50 focus:border-primary-500 min-h-11 border-2"
												bind:value={emergencyPhone}
												oninput={() => {
													emergencyPhoneOverridden = true;
													clearSaveConfirmation();
												}}
												maxlength="64"
												placeholder="(480) 555-0123"
											/>
											<span class="text-surface-300 text-xs">
												Shown on your responder card; independent of SMS opt-in.
											</span>
										</label>
									</div>
								{/if}
							</div>

							<label class="flex max-w-xs flex-col gap-2" for="blood_type">
								<span class="text-primary-500 text-xs font-bold tracking-[0.22em] uppercase">
									Blood Type
								</span>
								<select
									id="blood_type"
									class="select bg-surface-950 border-surface-500 text-surface-50 focus:border-primary-500 min-h-11 border-2"
									bind:value={emergencyBloodType}
									onchange={clearSaveConfirmation}
								>
									<option value="">Not listed</option>
									{#each BLOOD_TYPE_OPTIONS as bt (bt)}
										<option value={bt}>{bt}</option>
									{/each}
								</select>
							</label>

							<!-- Unified Allergies Chip Selector -->
							<div class="flex flex-col gap-3">
								<p
									id="emergency-allergies-label"
									class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase"
								>
									Allergies
								</p>
								<div
									class="flex flex-wrap gap-2"
									role="group"
									aria-labelledby="emergency-allergies-label"
								>
									<button
										type="button"
										aria-pressed={allergyPartition.noneKnownSelected}
										class={`inline-flex min-h-11 items-center border-2 px-3.5 py-2 text-xs font-black tracking-wider uppercase transition ${
											allergyPartition.noneKnownSelected
												? 'bg-primary-500 text-surface-950 border-primary-500'
												: 'bg-surface-900 text-surface-50 border-surface-500 hover:border-primary-500'
										}`}
										onclick={handleToggleAllergyNoneKnown}
									>
										{NONE_KNOWN_LABEL}
									</button>
									{#each ALLERGY_OPTIONS as allergy (allergy)}
										{@const active = allergyPartition.activePresets.some(
											(item) => item.toLowerCase() === allergy.toLowerCase()
										)}
										<button
											type="button"
											aria-pressed={active}
											class={`inline-flex min-h-11 items-center border-2 px-3.5 py-2 text-xs font-black tracking-wider uppercase transition ${
												active
													? 'bg-primary-500 text-surface-950 border-primary-500'
													: 'bg-surface-900 text-surface-50 border-surface-500 hover:border-primary-500'
											}`}
											onclick={() => handleToggleAllergyPreset(allergy)}
										>
											{allergy}
										</button>
									{/each}
								</div>

								{#if allergyPartition.customItems.length}
									<div class="flex flex-wrap gap-2">
										{#each allergyPartition.customItems as item (item)}
											<span
												class="bg-secondary-500 text-surface-50 inline-flex min-h-11 items-center gap-1 pr-1 pl-3.5 text-xs font-black uppercase"
											>
												<span>{item}</span>
												<button
													type="button"
													use:registerCustomAllergyRemoveButton={item}
													class="hover:text-primary-500 inline-flex min-h-11 min-w-11 items-center justify-center"
													onclick={() => handleRemoveCustomAllergy(item)}
													aria-label={`Remove custom allergy ${item}`}
												>
													<IconX class="h-4 w-4" />
												</button>
											</span>
										{/each}
									</div>
								{/if}

								<div class="flex flex-wrap gap-2 sm:flex-nowrap">
									<input
										bind:this={customAllergyInputEl}
										type="text"
										class="input bg-surface-950 border-surface-500 text-surface-50 focus:border-primary-500 min-h-11 min-w-0 flex-1 border-2"
										bind:value={customAllergyInput}
										oninput={clearSaveConfirmation}
										maxlength="120"
										placeholder="Add custom allergy (e.g. Bee stings)"
										aria-label="Custom allergy"
										onkeydown={(event) => {
											if (event.key === 'Enter') {
												event.preventDefault();
												handleAddCustomAllergy();
											}
										}}
									/>
									<button
										type="button"
										class="border-surface-50 text-surface-50 hover:bg-primary-500 hover:border-primary-500 hover:text-surface-950 inline-flex min-h-11 shrink-0 items-center gap-1.5 border-2 px-5 py-2.5 text-xs font-black tracking-wider uppercase transition"
										onclick={handleAddCustomAllergy}
									>
										<IconPlus class="h-4 w-4" />
										Add
									</button>
								</div>
							</div>

							<!-- Unified Medications Chip Selector -->
							<div class="flex flex-col gap-3">
								<p
									id="emergency-medication-label"
									class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase"
								>
									Medications
								</p>
								<div
									class="flex flex-wrap gap-2"
									role="group"
									aria-labelledby="emergency-medication-label"
								>
									<button
										type="button"
										aria-pressed={medicationPartition.noneKnownSelected}
										class={`inline-flex min-h-11 items-center border-2 px-3.5 py-2 text-xs font-black tracking-wider uppercase transition ${
											medicationPartition.noneKnownSelected
												? 'bg-primary-500 text-surface-950 border-primary-500'
												: 'bg-surface-900 text-surface-50 border-surface-500 hover:border-primary-500'
										}`}
										onclick={handleToggleMedicationNoneKnown}
									>
										{NONE_KNOWN_LABEL}
									</button>
									{#each MEDICATION_OPTIONS as med (med)}
										{@const active = medicationPartition.activePresets.some(
											(item) => item.toLowerCase() === med.toLowerCase()
										)}
										<button
											type="button"
											aria-pressed={active}
											class={`inline-flex min-h-11 items-center border-2 px-3.5 py-2 text-xs font-black tracking-wider uppercase transition ${
												active
													? 'bg-primary-500 text-surface-950 border-primary-500'
													: 'bg-surface-900 text-surface-50 border-surface-500 hover:border-primary-500'
											}`}
											onclick={() => handleToggleMedicationPreset(med)}
										>
											{med}
										</button>
									{/each}
								</div>

								{#if medicationPartition.customItems.length}
									<div class="flex flex-wrap gap-2">
										{#each medicationPartition.customItems as item (item)}
											<span
												class="bg-secondary-500 text-surface-50 inline-flex min-h-11 items-center gap-1 pr-1 pl-3.5 text-xs font-black uppercase"
											>
												<span>{item}</span>
												<button
													type="button"
													use:registerCustomMedicationRemoveButton={item}
													class="hover:text-primary-500 inline-flex min-h-11 min-w-11 items-center justify-center"
													onclick={() => handleRemoveCustomMedication(item)}
													aria-label={`Remove custom medication ${item}`}
												>
													<IconX class="h-4 w-4" />
												</button>
											</span>
										{/each}
									</div>
								{/if}

								<div class="flex flex-wrap gap-2 sm:flex-nowrap">
									<input
										bind:this={customMedicationInputEl}
										type="text"
										class="input bg-surface-950 border-surface-500 text-surface-50 focus:border-primary-500 min-h-11 min-w-0 flex-1 border-2"
										bind:value={customMedicationInput}
										oninput={clearSaveConfirmation}
										maxlength="120"
										placeholder="Add custom medication (e.g. Eliquis 5mg)"
										aria-label="Custom medication"
										onkeydown={(event) => {
											if (event.key === 'Enter') {
												event.preventDefault();
												handleAddCustomMedication();
											}
										}}
									/>
									<button
										type="button"
										class="border-surface-50 text-surface-50 hover:bg-primary-500 hover:border-primary-500 hover:text-surface-950 inline-flex min-h-11 shrink-0 items-center gap-1.5 border-2 px-5 py-2.5 text-xs font-black tracking-wider uppercase transition"
										onclick={handleAddCustomMedication}
									>
										<IconPlus class="h-4 w-4" />
										Add
									</button>
								</div>
							</div>
						</form>

						<!-- Emergency Contacts Section -->
						<form
							id="road-id-contacts"
							class="flex min-w-0 scroll-mt-24 flex-col gap-6 px-6 py-10 sm:px-10 lg:px-14 lg:py-12"
							onsubmit={saveProfile}
						>
							<button type="submit" class="sr-only" tabindex="-1">Save emergency contacts</button>
							<div class="flex flex-col gap-1">
								<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
									Who First Responders Should Call
								</p>
								<h3 class="text-surface-50! m-0 text-2xl font-black uppercase">
									Emergency Contacts
								</h3>
								<p class="text-surface-300 m-0 mt-1 text-xs leading-relaxed">
									Contact #1 prefills your emergency contact on volunteer shift signups. Emergency
									contact phone numbers are never subscribed to SMS notifications.
								</p>
							</div>

							{#if contactError}
								<p
									class="bg-error-500 text-surface-950 m-0 px-4 py-2 text-xs font-bold uppercase"
									role="alert"
								>
									{contactError}
								</p>
							{/if}

							{#if emergencyContacts.length}
								<div class="border-surface-50 divide-surface-800 flex flex-col divide-y border-t-2">
									{#each emergencyContacts as contact, idx (contact.id ?? `staged-${idx}`)}
										<div class="flex min-w-0 flex-col gap-4 py-5">
											<div class="flex flex-wrap items-center justify-between gap-2">
												<span
													class={`px-2.5 py-1 text-xs font-black tracking-[0.18em] uppercase ${
														idx === 0
															? 'bg-primary-500 text-surface-950'
															: 'bg-surface-900 text-surface-300 border-surface-700 border'
													}`}
												>
													{idx === 0
														? 'Primary Contact · Volunteer & Ride Tag'
														: `Contact #${idx + 1}`}
												</span>
												<button
													type="button"
													use:registerEmergencyContactRemoveButton={idx}
													class="border-tertiary-500 text-tertiary-500 hover:bg-tertiary-500 hover:text-surface-950 inline-flex min-h-11 items-center gap-2 border-2 px-3.5 py-2 text-xs font-black uppercase transition"
													aria-label={`Remove emergency contact ${contact.contact_name || `#${idx + 1}`}`}
													onclick={() => handleRemoveStagedContact(idx)}
												>
													<IconTrash2 class="h-3.5 w-3.5" />
													Remove
												</button>
											</div>
											<div class="grid gap-3 sm:grid-cols-3">
												<label class="flex min-w-0 flex-col gap-1.5">
													<span
														class="text-primary-500 text-xs font-bold tracking-[0.18em] uppercase"
													>
														Name
													</span>
													<input
														id={`emergency-contact-${idx}-name`}
														type="text"
														class="input bg-surface-950 border-surface-500 text-surface-50 focus:border-primary-500 min-h-11 border-2"
														bind:value={contact.contact_name}
														oninput={() => {
															contactError = '';
															clearSaveConfirmation();
														}}
														maxlength="200"
													/>
												</label>
												<label class="flex min-w-0 flex-col gap-1.5">
													<span
														class="text-primary-500 text-xs font-bold tracking-[0.18em] uppercase"
													>
														Relationship
													</span>
													<input
														id={`emergency-contact-${idx}-relationship`}
														type="text"
														class="input bg-surface-950 border-surface-500 text-surface-50 focus:border-primary-500 min-h-11 border-2"
														bind:value={contact.contact_relationship}
														oninput={() => {
															contactError = '';
															clearSaveConfirmation();
														}}
														maxlength="120"
													/>
												</label>
												<label class="flex min-w-0 flex-col gap-1.5">
													<span
														class="text-primary-500 text-xs font-bold tracking-[0.18em] uppercase"
													>
														Phone
													</span>
													<input
														id={`emergency-contact-${idx}-phone`}
														type="tel"
														autocomplete="off"
														class="input bg-surface-950 border-surface-500 text-surface-50 focus:border-primary-500 min-h-11 border-2"
														bind:value={contact.contact_phone}
														oninput={() => {
															contactError = '';
															clearSaveConfirmation();
														}}
														maxlength="64"
													/>
												</label>
											</div>
										</div>
									{/each}
								</div>
							{:else}
								<p class="text-surface-300 m-0 text-sm">
									No emergency contacts added yet. Add at least one person first responders can
									call.
								</p>
							{/if}

							<div
								class="bg-surface-900 border-t-secondary-500 flex min-w-0 flex-col gap-4 border-t-4 p-5 sm:p-6"
								role="group"
								aria-labelledby="new-emergency-contact-heading"
							>
								<h4
									id="new-emergency-contact-heading"
									class="text-surface-50! m-0 text-base font-black uppercase"
								>
									Add Emergency Contact
								</h4>
								<div class="grid gap-3 sm:grid-cols-3">
									<label class="flex min-w-0 flex-col gap-1.5">
										<span class="text-primary-500 text-xs font-bold tracking-[0.18em] uppercase">
											Name
										</span>
										<input
											bind:this={newEmergencyContactNameInputEl}
											id="new-emergency-contact-name"
											type="text"
											class="input bg-surface-950 border-surface-500 text-surface-50 focus:border-primary-500 min-h-11 border-2"
											bind:value={newContact.contact_name}
											oninput={() => {
												contactError = '';
												clearSaveConfirmation();
											}}
											maxlength="200"
											placeholder="Alex Rivera"
										/>
									</label>
									<label class="flex min-w-0 flex-col gap-1.5">
										<span class="text-primary-500 text-xs font-bold tracking-[0.18em] uppercase">
											Relationship
										</span>
										<input
											id="new-emergency-contact-relationship"
											type="text"
											class="input bg-surface-950 border-surface-500 text-surface-50 focus:border-primary-500 min-h-11 border-2"
											bind:value={newContact.contact_relationship}
											oninput={() => {
												contactError = '';
												clearSaveConfirmation();
											}}
											maxlength="120"
											placeholder="Partner / Parent"
										/>
									</label>
									<label class="flex min-w-0 flex-col gap-1.5">
										<span class="text-primary-500 text-xs font-bold tracking-[0.18em] uppercase">
											Phone
										</span>
										<input
											id="new-emergency-contact-phone"
											type="tel"
											autocomplete="off"
											class="input bg-surface-950 border-surface-500 text-surface-50 focus:border-primary-500 min-h-11 border-2"
											bind:value={newContact.contact_phone}
											oninput={() => {
												contactError = '';
												clearSaveConfirmation();
											}}
											maxlength="64"
											placeholder="(480) 555-0199"
										/>
									</label>
								</div>
								<div class="flex flex-wrap items-center justify-between gap-3">
									<button
										type="button"
										class="border-surface-50 text-surface-50 hover:bg-primary-500 hover:border-primary-500 hover:text-surface-950 inline-flex min-h-11 items-center gap-2 border-2 px-5 py-2.5 text-xs font-black tracking-wider uppercase transition"
										onclick={handleStageNewContact}
									>
										<IconPlus class="h-4 w-4" />
										Add to list
									</button>
									<span class="text-surface-300 text-xs">
										Saved together when you click Save changes below.
									</span>
								</div>
							</div>
						</form>
					</div>

					<!-- RIGHT COLUMN: Bracelets + Live Responder Preview + Printable Vector QR Generator -->
					<div class="divide-surface-800 flex min-w-0 flex-col divide-y-2">
						<!-- Bracelets & Linked Codes -->
						<div
							id="road-id-bracelets"
							class="flex min-w-0 scroll-mt-24 flex-col gap-6 px-6 py-10 sm:px-10 lg:px-12 lg:py-12"
						>
							<div class="flex flex-col gap-1">
								<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
									Wristbands &amp; Digital Stickers
								</p>
								<h3 class="text-surface-50! m-0 text-2xl font-black uppercase">
									Linked Bracelets &amp; QR Codes
								</h3>
								<p class="text-surface-300 m-0 text-sm leading-relaxed">
									Link In Case wristbands, generate printable digital QR sticker codes for helmets
									and frames, or unlink retired codes.
								</p>
							</div>

							<form class="flex flex-wrap gap-2.5" onsubmit={handleClaimBracelet}>
								<label class="sr-only" for="claim-bracelet-code">Bracelet code</label>
								<input
									bind:this={claimBraceletCodeInputEl}
									id="claim-bracelet-code"
									type="text"
									class="input bg-surface-950 border-surface-500 text-surface-50 focus:border-primary-500 min-h-11 min-w-0 flex-1 border-2"
									bind:value={claimCodeInput}
									maxlength="120"
									placeholder="Enter bracelet code (e.g. ABC12345)"
								/>
								<button
									type="submit"
									class="border-primary-500 text-primary-500 hover:bg-primary-500 hover:text-surface-950 inline-flex min-h-11 shrink-0 items-center gap-2 border-2 px-5 py-2.5 text-xs font-black tracking-wider uppercase transition"
									disabled={claimingCode}
								>
									<IconLink2 class="h-4 w-4" />
									{claimingCode ? 'Claiming…' : 'Claim Bracelet'}
								</button>
							</form>

							<div
								class="bg-surface-900 border-surface-700 flex min-w-0 flex-wrap items-center justify-between gap-3 border p-4"
							>
								<div class="min-w-0 basis-full sm:min-w-[12rem] sm:flex-1 sm:basis-auto">
									<p class="text-primary-500 m-0 text-xs font-black tracking-[0.18em] uppercase">
										No wristband needed · Printable Stickers
									</p>
									<p class="text-surface-300 m-0 mt-1 text-xs leading-relaxed">
										{#if digitalIssuanceAvailable}
											Mint a scannable <code class="text-surface-50 font-mono">qr-</code> code for
											helmets, bike frames, or wallet cards ({activeDigitalCodeCount}/{MAX_DIGITAL_ROAD_ID_CODES_PER_USER}
											active).
										{:else}
											Digital <code class="text-surface-50 font-mono">qr-</code> sticker issuance will
											unlock once the database update finishes deploying. You can claim physical wristbands
											and save medical details now.
										{/if}
									</p>
								</div>
								<button
									type="button"
									class="border-primary-500 text-primary-500 hover:bg-primary-500 hover:text-surface-950 inline-flex min-h-11 w-full min-w-0 items-center justify-center gap-2 border-2 px-4 py-2.5 text-center text-xs font-black tracking-wider uppercase transition disabled:cursor-not-allowed disabled:opacity-50 sm:w-auto sm:shrink-0"
									onclick={handleIssueDigitalCode}
									disabled={digitalIssuanceDisabled}
								>
									<IconQrCode class="h-4 w-4 shrink-0" />
									{issuingDigitalCode ? 'Generating…' : 'Generate Digital QR Code'}
								</button>
							</div>

							{#if claimError}
								<p
									class="bg-error-500 text-surface-950 m-0 px-4 py-2 text-xs font-bold uppercase"
									role="alert"
								>
									{claimError}
								</p>
							{/if}
							{#if claimSuccess}
								<p
									class="bg-primary-500 text-surface-950 m-0 px-4 py-2 text-xs font-black uppercase"
									role="status"
								>
									{claimSuccess}
								</p>
							{/if}

							{#if linkedCodes.length}
								{#if hasUnsavedChanges}
									<div
										class="bg-warning-500 text-surface-950 flex flex-wrap items-center justify-between gap-4 p-4"
										data-testid="emergency-id-unsaved-banner"
									>
										<p class="m-0 min-w-0 flex-1 text-xs leading-snug font-bold" role="status">
											<strong class="font-black tracking-wide uppercase">
												Unsaved Emergency ID draft:
											</strong>
											Save changes before opening Responder View so public scans show your latest edits.
										</p>
										<button
											type="button"
											class="bg-surface-950 text-surface-50 hover:bg-surface-800 inline-flex min-h-11 shrink-0 items-center justify-center px-3.5 py-2 text-xs font-black tracking-wider uppercase transition disabled:cursor-not-allowed disabled:opacity-60"
											onclick={saveProfile}
											disabled={saving}
										>
											{saving ? 'Saving…' : 'Save now'}
										</button>
									</div>
								{/if}
								<ul
									class="border-surface-50 divide-surface-800 m-0 list-none divide-y border-t-2 p-0"
								>
									{#each linkedCodes as item (item.code)}
										{@const digitalCode = isDigitalRoadIdCode(item.code)}
										<li class="flex flex-col gap-3 py-4">
											<div class="flex flex-wrap items-center justify-between gap-3">
												<div class="flex min-w-0 flex-wrap items-center gap-2.5">
													<span
														class="bg-primary-500 text-surface-950 px-3 py-1 font-mono text-sm font-black"
													>
														{item.code}
													</span>
													<span
														class="border-surface-600 text-surface-200 border px-2 py-0.5 text-[0.68rem] font-bold tracking-[0.16em] uppercase"
													>
														{digitalCode ? 'Digital Sticker' : 'Wristband'}
													</span>
													<span class="text-surface-300 font-mono text-xs break-all">
														/roadid/{item.code}
													</span>
												</div>
												<div class="flex flex-wrap items-center gap-2">
													<a
														href={`/roadid/${encodeURIComponent(item.code)}`}
														class="border-surface-50 text-surface-50 hover:bg-primary-500 hover:border-primary-500 hover:text-surface-950 inline-flex min-h-11 items-center gap-1.5 border-2 px-3.5 py-2 text-xs font-black uppercase transition"
													>
														<span>Responder View</span>
														<IconExternalLink class="h-3.5 w-3.5" />
													</a>
													{#if confirmUnlinkCode === item.code}
														<button
															type="button"
															class="bg-tertiary-500 text-surface-950 hover:bg-surface-50 inline-flex min-h-11 items-center px-3.5 py-2 text-xs font-black uppercase transition"
															onclick={() => handleUnlinkBracelet(item.code)}
															disabled={unlinkingCode === item.code}
														>
															{unlinkingCode === item.code ? 'Unlinking…' : 'Confirm Unlink'}
														</button>
														<button
															type="button"
															use:registerBraceletCancelUnlinkButton={item.code}
															class="border-surface-500 text-surface-200 hover:border-surface-50 inline-flex min-h-11 items-center border-2 px-3.5 py-2 text-xs font-black uppercase transition"
															onclick={() => handleCancelUnlinkConfirm(item.code)}
														>
															Cancel
														</button>
													{:else}
														<button
															type="button"
															use:registerBraceletUnlinkButton={item.code}
															class="border-tertiary-500 text-tertiary-500 hover:bg-tertiary-500 hover:text-surface-950 inline-flex min-h-11 items-center border-2 px-3.5 py-2 text-xs font-black uppercase transition"
															aria-label={digitalCode
																? `Unlink digital QR code ${item.code}`
																: `Unlink bracelet ${item.code}`}
															onclick={() => handleOpenUnlinkConfirm(item.code)}
														>
															Unlink
														</button>
													{/if}
												</div>
											</div>
											{#if confirmUnlinkCode === item.code && digitalCode}
												<p class="text-tertiary-400 m-0 text-xs font-semibold">
													Unlinking permanently deletes <code class="font-mono">{item.code}</code> so
													discarded stickers show not-found instead of a claim form.
												</p>
											{/if}
										</li>
									{/each}
								</ul>
							{/if}
						</div>

						<!-- Live Responder Preview Card -->
						<div class="flex min-w-0 flex-col gap-5 px-6 py-10 sm:px-10 lg:px-12 lg:py-12">
							<div class="flex flex-col gap-1">
								<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
									Roadside Formatting Check
								</p>
								<h3 class="text-surface-50! m-0 text-2xl font-black uppercase">
									Live Responder Preview
								</h3>
								<p class="text-surface-300 m-0 text-sm leading-relaxed">
									Updates as you type so you can verify what paramedics and fellow riders see.
								</p>
							</div>

							<RoadIdResponderCard
								preview={true}
								dirty={hasUnsavedChanges}
								code={activePreviewCode}
								profile={liveEmergencyProfile}
								contacts={previewContacts}
								headingLevel="h4"
							/>
						</div>

						<!-- Printable Vector QR Sticker & Sheet Generator -->
						<div class="flex min-w-0 flex-col gap-6 px-6 py-10 sm:px-10 lg:px-12 lg:py-12">
							<div class="flex flex-col gap-1">
								<p
									class="text-primary-500 m-0 flex items-center gap-2 text-xs font-bold tracking-[0.22em] uppercase"
								>
									<IconQrCode class="h-4 w-4" />
									<span>Local Vector QR Generator</span>
								</p>
								<h3 class="text-surface-50! m-0 text-2xl font-black uppercase">
									Backup QR Labels &amp; Print Sheet
								</h3>
								<p class="text-surface-300 m-0 text-sm leading-relaxed">
									Generate crisp vector QR stickers locally in your browser for helmets, bike
									frames, or wallet cards.
								</p>
							</div>

							{#if linkedCodes.length}
								<div class="grid gap-4 sm:grid-cols-2">
									<label class="flex min-w-0 flex-col gap-1.5">
										<span class="text-primary-500 text-xs font-bold tracking-[0.18em] uppercase">
											Codes to include
										</span>
										<select
											class="select bg-surface-950 border-surface-500 text-surface-50 focus:border-primary-500 min-h-11 border-2"
											bind:value={qrScope}
										>
											{#if linkedCodes.length > 1}
												<option value="all">All linked codes ({linkedCodes.length})</option>
											{/if}
											{#each linkedCodes as item (item.code)}
												<option value={item.code}>Code: {item.code}</option>
											{/each}
										</select>
									</label>

									<label class="flex min-w-0 flex-col gap-1.5">
										<span class="text-primary-500 text-xs font-bold tracking-[0.18em] uppercase">
											Stickers per code
										</span>
										<select
											class="select bg-surface-950 border-surface-500 text-surface-50 focus:border-primary-500 min-h-11 border-2"
											bind:value={qrCopiesPerCode}
										>
											<option value={1}>1 label</option>
											<option value={2}>2 labels</option>
											<option value={4}>4 labels</option>
											<option value={6}>6 labels</option>
										</select>
									</label>
								</div>

								<div
									class="bg-surface-900 border-t-secondary-500 flex flex-wrap items-center gap-6 border-t-4 p-5"
								>
									{#if singleQrPreviewSvg}
										<div class="bg-surface-50 shrink-0 p-2">
											<!-- eslint-disable-next-line svelte/no-at-html-tags -->
											{@html singleQrPreviewSvg}
										</div>
									{/if}
									<div class="flex min-w-[12rem] flex-1 flex-col gap-3">
										<div>
											<p
												class="text-primary-500 m-0 text-xs font-black tracking-[0.18em] uppercase"
											>
												Scannable Target URL
											</p>
											<p class="m-0 mt-1 font-mono text-sm font-bold break-all">
												{singleQrPreviewUrl}
											</p>
										</div>
										<p class="text-surface-300 m-0 text-xs leading-relaxed">
											Sheet includes {selectedQrCodes.length * qrCopiesPerCode} high-contrast vector
											{selectedQrCodes.length * qrCopiesPerCode === 1 ? 'label' : 'labels'}.
										</p>
										<div class="flex flex-wrap gap-3 pt-1">
											<button
												type="button"
												class="border-primary-500 text-primary-500 hover:bg-primary-500 hover:text-surface-950 inline-flex min-h-11 items-center gap-2 border-2 px-5 py-2.5 text-xs font-black tracking-wider uppercase transition"
												onclick={printQrSheet}
											>
												<IconPrinter class="h-4 w-4" />
												Print QR Sheet
											</button>
											<button
												type="button"
												class="border-surface-50 text-surface-50 hover:bg-secondary-500 hover:border-secondary-500 inline-flex min-h-11 items-center gap-2 border-2 px-5 py-2.5 text-xs font-black tracking-wider uppercase transition"
												onclick={downloadQrSheetSvg}
											>
												<IconDownload class="h-4 w-4" />
												Download Vector SVG
											</button>
										</div>
									</div>
								</div>
							{:else}
								<p
									class="text-surface-300 border-surface-800 m-0 border-t pt-4 text-sm leading-relaxed"
								>
									Claim a bracelet or generate a digital <code class="text-surface-50 font-mono"
										>qr-</code
									> code above to unlock printable sticker sheets and vector SVG downloads.
								</p>
							{/if}
						</div>
					</div>
				</div>
			</section>
		</div>

		<!-- UNIFIED STICKY PRIMARY SAVE BAR -->
		<section
			id="profile-sticky-save-bar"
			class={`bg-surface-900 text-surface-50 mt-auto flex flex-col items-stretch justify-between gap-3 border-t-4 px-4 py-3.5 sm:flex-row sm:flex-wrap sm:items-center sm:gap-4 sm:px-10 sm:py-4 lg:px-14 ${
				pinSaveBar ? 'sticky bottom-0 z-30' : ''
			} ${
				saveError
					? 'border-t-error-500'
					: hasUnsavedChanges
						? 'border-t-warning-500'
						: 'border-t-primary-500'
			}`}
			aria-label="Save profile, SMS preferences, and Emergency ID"
		>
			<div class="flex min-w-0 flex-1 flex-wrap items-center gap-3">
				{#if saveError}
					<p
						class="bg-error-500 text-surface-950 m-0 px-4 py-2.5 text-xs font-black uppercase sm:text-sm"
						role="alert"
					>
						{saveError}
					</p>
				{:else if hasUnsavedChanges}
					<p
						class="text-surface-50 m-0 flex items-center gap-2.5 text-xs font-black tracking-[0.18em] uppercase"
					>
						<span class="bg-warning-500 h-2.5 w-2.5 shrink-0" aria-hidden="true"></span>
						<span>Unsaved edits across profile &amp; Emergency ID</span>
					</p>
				{:else if saveSuccess}
					<p
						class="bg-primary-500 text-surface-950 m-0 px-4 py-2.5 text-xs font-black uppercase sm:text-sm"
						role="status"
					>
						{saveSuccess}
					</p>
				{:else}
					<p
						class="text-surface-300 m-0 flex items-center gap-2.5 text-xs font-bold tracking-[0.18em] uppercase"
					>
						<span class="bg-success-500 h-2.5 w-2.5 shrink-0" aria-hidden="true"></span>
						<span>Profile, SMS &amp; Emergency ID in sync</span>
					</p>
				{/if}
			</div>

			<button
				id="profile-unified-save-button"
				type="button"
				class="bg-primary-500 text-surface-950 hover:bg-secondary-500 hover:text-surface-50 inline-flex min-h-11 w-full shrink-0 items-center justify-center gap-2.5 px-7 py-4 text-sm font-black tracking-wide uppercase transition disabled:cursor-not-allowed disabled:opacity-60 sm:w-auto"
				onclick={saveProfile}
				disabled={saving}
			>
				<IconSave class="h-4 w-4 shrink-0" />
				{saving ? 'Saving…' : 'Save changes'}
			</button>
		</section>
	{:else}
		<div id="safety" class="scroll-mt-24"></div>
		<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
		<section
			id="road-id"
			tabindex={-1}
			class="bg-surface-950 focus-visible:outline-primary-500 flex flex-1 scroll-mt-24 flex-col justify-between gap-8 px-6 py-12 focus:outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 sm:px-10 lg:px-14"
		>
			<div class="grid gap-8 lg:grid-cols-2">
				<div class="flex max-w-2xl flex-col gap-3">
					<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
						Why create a profile
					</p>
					<h2
						class="text-surface-50! m-0 text-3xl leading-[0.92] font-black tracking-[-0.03em] uppercase italic sm:text-5xl"
					>
						Local groups, rides, shifts, and Emergency ID in one place.
					</h2>
				</div>
				<div class="bg-surface-900 border-t-tertiary-500 flex flex-col gap-4 border-t-4 p-6">
					<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
						In Case Bracelet · Emergency ID
					</p>
					<p class="text-surface-200 m-0 text-sm leading-relaxed">
						Sign in to claim wristbands, update allergies, medications, and emergency contacts, and
						print replacement vector QR labels.
					</p>
				</div>
			</div>
			<div
				class="h-1.5 bg-[repeating-linear-gradient(90deg,var(--color-primary-500)_0_56px,transparent_56px_96px)]"
				aria-hidden="true"
			></div>
		</section>
	{/if}
</div>

<ConfirmDialog
	bind:open={removeAvatarConfirmOpen}
	title="Remove profile photo?"
	description="Your profile photo will be permanently removed from your account."
	warning="This deletes your photo immediately across 3 Feet Please and cannot be undone."
	confirmLabel="Remove photo"
	busyLabel="Removing…"
	cancelLabel="Cancel"
	tone="danger"
	busy={removingAvatar}
	returnFocusEl={removeAvatarReturnFocusEl}
	onCancel={closeRemoveAvatarConfirm}
	onConfirm={confirmRemoveAvatar}
/>

<UnsavedNavigationDialog
	open={leaveConfirmOpen}
	title="Leave without saving?"
	description="Leave without saving your profile and Emergency ID changes? Public QR scans only show saved edits."
	confirmLabel="Leave page"
	cancelLabel="Stay on page"
	onConfirm={unsavedNavigationGuard.confirmLeave}
	onCancel={unsavedNavigationGuard.cancelLeave}
/>

<style>
	.roadid-screen-workspace {
		--color-error-contrast-500: var(--color-surface-950);
	}

	.roadid-qr-print-only {
		display: none;
	}

	@media print {
		:global(body.printing-roadid-qr) {
			background: #ffffff !important;
		}

		:global(body.printing-roadid-qr::before),
		:global(body.printing-roadid-qr::after),
		:global(body.printing-roadid-qr .app-header),
		:global(body.printing-roadid-qr .app-rail),
		:global(body.printing-roadid-qr .roadid-screen-workspace),
		.roadid-qr-print-only ~ .roadid-screen-workspace {
			display: none !important;
		}

		:global(#main-content) {
			overflow: visible !important;
		}

		.roadid-qr-print-only,
		.roadid-qr-print-only :global(*) {
			visibility: visible !important;
		}

		.roadid-qr-print-only {
			display: block !important;
			position: absolute;
			top: 0;
			left: 0;
			width: 100%;
			background: #ffffff;
			padding: 0;
		}

		.roadid-qr-print-only :global(svg) {
			display: block;
			max-width: 100%;
			height: auto;
		}
	}

	.sms-option {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 1rem;
		border-width: 2px;
		padding: 1rem 1.15rem;
		cursor: pointer;
	}

	.sms-option span {
		display: flex;
		flex-direction: column;
		gap: 0.2rem;
	}

	.sms-option small {
		font-size: 0.78rem;
	}

	.sms-option input[role='switch'] {
		appearance: none;
		-webkit-appearance: none;
		position: relative;
		flex: 0 0 auto;
		width: 3.25rem;
		min-height: 1.75rem;
		height: 1.75rem;
		margin: 0;
		border: 2px solid var(--color-surface-50);
		background: var(--color-surface-800);
		background-image: linear-gradient(var(--color-surface-50), var(--color-surface-50));
		background-repeat: no-repeat;
		background-position: 0.2rem center;
		background-size: 1.125rem 1.125rem;
		cursor: pointer;
		transition:
			background-color 150ms ease,
			border-color 150ms ease,
			background-position 150ms ease;
	}

	.sms-option input[role='switch']:checked {
		border-color: var(--color-primary-500);
		background-color: var(--color-primary-500);
		background-image: linear-gradient(var(--color-surface-950), var(--color-surface-950));
		background-position: 1.675rem center;
	}

	@media (pointer: coarse) {
		.sms-option input[role='switch'] {
			min-width: 3.5rem;
			width: 3.5rem;
			min-height: 2.75rem;
			height: 2.75rem;
			background-position: 0.3rem center;
			background-size: 1.25rem 1.25rem;
		}

		.sms-option input[role='switch']:checked {
			background-position: 1.7rem center;
		}
	}

	.sms-option input[role='switch']:focus-visible {
		outline: 3px solid var(--color-primary-500);
		outline-offset: 3px;
	}
</style>
