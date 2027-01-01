<script>
	import { tick } from 'svelte';
	import BreadcrumbNav from '#lib/components/ui/BreadcrumbNav.svelte';
	import LiveStatusRegion from '#lib/components/ui/LiveStatusRegion.svelte';
	import ShareButton from '#lib/components/ui/ShareButton.svelte';
	let { data } = $props();
	import { page } from '$app/state';
	import { goto } from '$app/navigation';
	import { supabase } from '#lib/supabaseClient';
	import { renderMarkdown } from '#lib/markdown';
	import { isReservedGroupSocialLinkKey } from '#lib/groups/contactLinks.js';
	import { safeNavigationUrl } from '#lib/security/urls.js';
	import {
		createVolunteerSignup,
		updateVolunteerSignup,
		createVolunteerSignupShift,
		updateVolunteerSignupShift,
		deleteVolunteerSignupShift,
		createVolunteerSignupResponse,
		updateVolunteerSignupResponse,
		deleteVolunteerSignupResponse
	} from '#lib/services/volunteers';
	import { plainTextFromHtml } from '#lib/volunteer/responses';
	import { notifyVolunteerHosts } from '#lib/services/volunteerHostNotifications';
	import { buildVolunteerStatusUpdateEmail } from '#lib/volunteer/email-templates.js';
	import {
		buildSignupConfirmationSummary,
		formatShiftCapacityLabel as formatShiftCapacityStatusLabel,
		getShiftAvailability,
		groupAddedShiftsByStatus,
		isOccupyingShiftStatus,
		normalizeShiftStatus,
		requiresSignupApproval,
		resolveRequestedShiftStatus
	} from '#lib/volunteer/signup-rules.js';
	import { buildGoogleCalendarUrl, eventLocation } from '#lib/calendar/links';
	import { getTimezoneShortName } from '#lib/calendar/monthGrid';
	import {
		isThreeFeetPleaseGroup,
		THREE_FEET_PLEASE_PUBLIC_HOST_HREF
	} from '#lib/microsites/threeFeetPlease.js';
	import AccessibleMapShell from '#lib/components/map/AccessibleMapShell.svelte';
	import { isValidLatLng } from '#lib/map/leaflet';
	import IconCalendar from '@lucide/svelte/icons/calendar';
	import IconCircleCheckBig from '@lucide/svelte/icons/circle-check-big';
	import IconMapPin from '@lucide/svelte/icons/map-pin';
	import IconUsers from '@lucide/svelte/icons/users';
	import IconBuilding from '@lucide/svelte/icons/building';
	import IconLoader from '@lucide/svelte/icons/loader-circle';
	import IconMail from '@lucide/svelte/icons/mail';
	import IconPhone from '@lucide/svelte/icons/phone';
	import IconClock from '@lucide/svelte/icons/clock';
	import IconChevronDown from '@lucide/svelte/icons/chevron-down';
	import IconCheckCircle from '@lucide/svelte/icons/circle-check';
	import IconAlertCircle from '@lucide/svelte/icons/circle-alert';
	import IconArrowRight from '@lucide/svelte/icons/arrow-right';
	import IconArrowUp from '@lucide/svelte/icons/arrow-up';
	import IconArrowDown from '@lucide/svelte/icons/arrow-down';
	import VolunteerQuestionFields from '#lib/components/volunteer/VolunteerQuestionFields.svelte';
	import VolunteerContactFields from '#lib/components/volunteer/VolunteerContactFields.svelte';
	import VolunteerSelectedShifts from '#lib/components/volunteer/VolunteerSelectedShifts.svelte';
	import SmsInlineSection from '#lib/components/sms/SmsInlineSection.svelte';
	import {
		SMS_INLINE_DEFAULT_CONSENT_TEXT,
		VOLUNTEER_SIGNUP_SMS_CATEGORIES,
		createSingleFlightPreferencesLoader,
		emptySmsPreferences,
		getInlineSmsMode,
		getSelectedNewCategoryKeys,
		resolveInlineConsentSource,
		saveInlineSmsPreferences,
		validateInlineSmsInput
	} from '#lib/sms/inlineEnrollment';
	import { slide } from 'svelte/transition';
	import SeoHead from '#lib/components/seo/SeoHead.svelte';
	import {
		buildAbsoluteUrl,
		buildCanonicalUrl,
		cleanSeoText,
		limitSeoText,
		resolveSeoImageUrl
	} from '#lib/seo';

	function getInitialPageData() {
		return data ?? {};
	}
	const initialPageData = getInitialPageData();
	const pageData = $derived(data ?? {});
	const event = $derived(pageData.event ?? {});
	const eventFinished = $derived(pageData.eventFinished ?? false);
	const hostGroup = $derived(pageData.hostGroup ?? null);
	const isFlagshipHostGroup = $derived(isThreeFeetPleaseGroup(hostGroup));
	const isHostGroupPublished = $derived(Boolean(hostGroup && hostGroup.is_published !== false));
	const hostProfileHref = $derived(
		isFlagshipHostGroup
			? THREE_FEET_PLEASE_PUBLIC_HOST_HREF
			: isHostGroupPublished && hostGroup?.slug
				? `/groups/${hostGroup.slug}`
				: ''
	);
	const hostBreadcrumbHref = $derived(
		isFlagshipHostGroup
			? THREE_FEET_PLEASE_PUBLIC_HOST_HREF
			: isHostGroupPublished && hostGroup?.slug
				? `/volunteer/groups/${hostGroup.slug}`
				: ''
	);
	const eventType = $derived(pageData.eventType ?? null);
	const customQuestions = $derived(pageData.customQuestions ?? []);
	const eventQuestions = $derived(customQuestions.filter((question) => !question?.opportunity_id));
	const authRequired = $derived(pageData.authRequired ?? false);
	const draftRestricted = $derived(pageData.draftForbidden ?? false);
	const canManage = $derived(pageData.canManageEvent ?? false);
	const isSponsorshipPreview = $derived(Boolean(pageData.isSponsorshipPreview));
	const sponsorshipPreviewRequest = $derived(pageData.sponsorshipPreviewRequest ?? null);
	let signups = $state([...(initialPageData.signups ?? [])]);
	let signupShifts = $state([...(initialPageData.signupShifts ?? [])]);
	let signupResponses = $state([...(initialPageData.signupResponses ?? [])]);
	let shiftSignupCounts = $state({ ...(initialPageData.shiftSignupCounts ?? {}) });
	const user = $derived(pageData.user ?? null);
	let profile = $state(initialPageData.profile ?? null);
	let userSignups = $state([...(initialPageData.userSignups ?? [])]);

	let lastSyncedPageData = initialPageData;
	$effect(() => {
		const nextPageData = pageData;
		if (nextPageData === lastSyncedPageData) return;
		lastSyncedPageData = nextPageData;
		signups = [...(nextPageData.signups ?? [])];
		signupShifts = [...(nextPageData.signupShifts ?? [])];
		signupResponses = [...(nextPageData.signupResponses ?? [])];
		shiftSignupCounts = { ...(nextPageData.shiftSignupCounts ?? {}) };
		profile = nextPageData.profile ?? null;
		userSignups = [...(nextPageData.userSignups ?? [])];
	});

	const opportunityTypeLabels = {
		coordination: 'Coordination & Leads',
		'check-in': 'Check-in & Registration',
		logistics: 'Logistics & Support',
		mechanic: 'Mechanics & Repairs',
		education: 'Education & Coaching',
		hospitality: 'Hospitality & Culture',
		safety: 'Safety & Course Marshals',
		outreach: 'Outreach & Info Booths',
		other: 'Other'
	};

	function emptyValueForQuestion(question) {
		switch (question?.field_type) {
			case 'multiselect':
				return [];
			case 'checkbox':
				return false;
			default:
				return '';
		}
	}

	function normalizeResponseValue(question, responseRow) {
		const rawValue =
			responseRow && typeof responseRow === 'object' && 'response' in responseRow
				? responseRow.response
				: responseRow;
		if (rawValue === null || rawValue === undefined) return emptyValueForQuestion(question);
		if (question?.field_type === 'checkbox') {
			return Boolean(rawValue);
		}
		if (question?.field_type === 'multiselect') {
			if (Array.isArray(rawValue)) return rawValue;
			if (typeof rawValue === 'string' && rawValue.trim()) {
				try {
					const parsed = JSON.parse(rawValue);
					if (Array.isArray(parsed)) return parsed;
				} catch {
					return [rawValue];
				}
				return [rawValue];
			}
			return [];
		}
		if (question?.field_type === 'number') {
			if (rawValue === '') return '';
			if (typeof rawValue === 'number') return rawValue;
			const parsed = Number(rawValue);
			return Number.isNaN(parsed) ? rawValue : parsed;
		}
		if (typeof rawValue === 'string') return rawValue;
		return rawValue ?? '';
	}

	function isResponseEmpty(question, value) {
		switch (question?.field_type) {
			case 'multiselect':
				return !Array.isArray(value) || value.length === 0;
			case 'checkbox':
				return value !== true;
			case 'number':
				return value === '' || value === null || Number.isNaN(value);
			default:
				return !value || (typeof value === 'string' && value.trim().length === 0);
		}
	}

	function formatResponseForApi(question, value) {
		if (question?.field_type === 'multiselect') {
			return Array.isArray(value) ? value : [];
		}
		if (question?.field_type === 'checkbox') {
			return Boolean(value);
		}
		if (question?.field_type === 'number') {
			if (value === '' || value === null || value === undefined) return null;
			const parsed = Number(value);
			return Number.isNaN(parsed) ? null : parsed;
		}
		if (typeof value === 'string') return value.trim();
		return value ?? null;
	}

	function requiredQuestionMessage(question) {
		if (question?.field_type === 'checkbox') return 'Please confirm this checkbox.';
		return 'This question is required.';
	}

	function requireValidationMessage(result) {
		if (result?.reason === 'validation') {
			return 'Please resolve the highlighted questions before submitting.';
		}
		return result?.error || 'Unable to save signups. Please try again.';
	}

	const TRUNCATE_LIMIT = 360;

	const truncateText = (text, limit = TRUNCATE_LIMIT) => {
		if (!text) return '';
		if (text.length <= limit) return text;
		return `${text.slice(0, limit).trimEnd()}...`;
	};

	const eventDescriptionHtml = $derived(renderMarkdown(event.description || event.summary || ''));
	const eventDescriptionPlain = $derived(plainTextFromHtml(eventDescriptionHtml));
	let showFullOverview = $state(false);
	let expandedOpportunityDescriptions = $state(new Set());

	const toggleOpportunityDescription = (id) => {
		const next = new Set(expandedOpportunityDescriptions);
		if (next.has(id)) {
			next.delete(id);
		} else {
			next.add(id);
		}
		expandedOpportunityDescriptions = next;
	};

	function humanizeSlug(value) {
		return value.replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
	}

	const eventTypeLabel = $derived(
		eventType?.event_type
			? eventType.event_type
			: event?.event_type_slug
				? humanizeSlug(event.event_type_slug)
				: ''
	);

	const hostWebsite = $derived(safeNavigationUrl(hostGroup?.website_url));
	const hostSocialLinks = $derived.by(() => {
		const raw = hostGroup?.social_links;
		if (!raw || typeof raw !== 'object') return [];
		return Object.entries(raw)
			.filter(
				([key, value]) =>
					!isReservedGroupSocialLinkKey(key) && typeof value === 'string' && value.trim().length > 0
			)
			.map(([key, value]) => ({ key, url: safeNavigationUrl(value) }))
			.filter((link) => link.url);
	});

	const organizerEmail = $derived((pageData.organizerEmail || '').trim());
	const contactEmail = $derived((event.contact_email || '').trim());
	const contactPhone = $derived((event.contact_phone || '').trim());

	const INACTIVE_SHIFT_STATUSES = new Set(['cancelled', 'declined', 'no_show']);

	function isActiveShiftAssignment(row) {
		if (!row) return false;
		if (row.cancelled_at) return false;
		const status = String(row.status || '')
			.trim()
			.toLowerCase();
		return !INACTIVE_SHIFT_STATUSES.has(status);
	}

	const signupByOpportunity = $derived.by(() =>
		userSignups.reduce((acc, signup) => {
			if (signup?.opportunity_id) acc[signup.opportunity_id] = signup;
			return acc;
		}, {})
	);
	const shiftRowsBySignup = $derived.by(() =>
		signupShifts.reduce((acc, row) => {
			if (!row?.signup_id) return acc;
			if (!acc[row.signup_id]) acc[row.signup_id] = [];
			acc[row.signup_id].push(row);
			return acc;
		}, {})
	);
	const responsesBySignup = $derived.by(() =>
		signupResponses.reduce((acc, row) => {
			const signupId = row?.signup_id;
			const questionId = row?.question_id;
			if (!signupId || !questionId) return acc;
			if (!acc[signupId]) acc[signupId] = {};
			acc[signupId][questionId] = row;
			return acc;
		}, {})
	);

	const opportunitiesRaw = $derived(pageData.opportunities ?? []);
	const mapOpportunityMeta = (
		opportunity,
		signupMap = signupByOpportunity,
		shiftMap = shiftRowsBySignup
	) => {
		const userSignup = signupMap[opportunity.id];
		const userShiftRows = userSignup
			? (shiftMap[userSignup.id] ?? []).filter(isActiveShiftAssignment)
			: [];
		const shiftIds = userShiftRows.map((row) => row.shift_id).filter(Boolean);
		const descriptionHtml = renderMarkdown(opportunity.description || '');
		return {
			...opportunity,
			userSignup,
			defaultShiftIds: shiftIds,
			descriptionHtml,
			descriptionPlain: plainTextFromHtml(descriptionHtml)
		};
	};
	const opportunities = $derived.by(() =>
		opportunitiesRaw.map((opportunity) =>
			mapOpportunityMeta(opportunity, signupByOpportunity, shiftRowsBySignup)
		)
	);

	const defaultName = $derived((profile?.full_name || user?.user_metadata?.full_name || '').trim());
	const defaultEmail = $derived((profile?.email || user?.email || '').trim());
	const defaultPhone = $derived((profile?.phone || '').trim());
	const defaultEmergencyName = $derived((profile?.emergency_contact_name || '').trim());
	const defaultEmergencyPhone = $derived((profile?.emergency_contact_phone || '').trim());

	function computeFormDefaultsFromPageData(sourceData) {
		const rawQuestions = sourceData.customQuestions ?? [];
		const rawEventQuestions = rawQuestions.filter((question) => !question?.opportunity_id);
		const rawUserSignups = sourceData.userSignups ?? [];
		const rawSignupShifts = sourceData.signupShifts ?? [];
		const rawSignupResponses = sourceData.signupResponses ?? [];
		const rawOpportunities = sourceData.opportunities ?? [];
		const rawProfile = sourceData.profile ?? null;
		const rawUser = sourceData.user ?? null;
		const rawEvent = sourceData.event ?? {};
		const rawShiftSignupCounts = sourceData.shiftSignupCounts ?? {};
		const rawIsSponsorshipPreview = Boolean(sourceData.isSponsorshipPreview);

		const signupMap = rawUserSignups.reduce((acc, signup) => {
			if (signup?.opportunity_id) acc[signup.opportunity_id] = signup;
			return acc;
		}, {});
		const shiftMap = rawSignupShifts.reduce((acc, row) => {
			if (!row?.signup_id) return acc;
			if (!acc[row.signup_id]) acc[row.signup_id] = [];
			acc[row.signup_id].push(row);
			return acc;
		}, {});
		const responseMapBySignup = rawSignupResponses.reduce((acc, row) => {
			const signupId = row?.signup_id;
			const questionId = row?.question_id;
			if (!signupId || !questionId) return acc;
			if (!acc[signupId]) acc[signupId] = {};
			acc[signupId][questionId] = row;
			return acc;
		}, {});

		const mappedOpportunities = rawOpportunities.map((opportunity) =>
			mapOpportunityMeta(opportunity, signupMap, shiftMap)
		);
		const fallbackName = (rawProfile?.full_name || rawUser?.user_metadata?.full_name || '').trim();
		const fallbackEmail = (rawProfile?.email || rawUser?.email || '').trim();
		const fallbackPhone = (rawProfile?.phone || '').trim();
		const fallbackEmergencyName = (rawProfile?.emergency_contact_name || '').trim();
		const fallbackEmergencyPhone = (rawProfile?.emergency_contact_phone || '').trim();

		const computedEventQuestionDefaults = rawEventQuestions.reduce((acc, question) => {
			let existingValue = emptyValueForQuestion(question);
			const relatedSignup = rawUserSignups.find((signup) => {
				const responses = responseMapBySignup[signup.id];
				return responses && responses[question.id];
			});
			if (relatedSignup) {
				const responseRow = responseMapBySignup[relatedSignup.id]?.[question.id];
				existingValue = normalizeResponseValue(question, responseRow);
			}
			acc[question.id] = existingValue;
			return acc;
		}, {});

		const computedSignupFormDefaults = mappedOpportunities.reduce((acc, opportunity) => {
			const existing = opportunity.userSignup;
			const responseMap = existing?.id ? (responseMapBySignup[existing.id] ?? {}) : {};
			const opportunityQuestions = rawQuestions.filter(
				(question) => question?.opportunity_id === opportunity.id
			);
			const questionResponses = opportunityQuestions.reduce((map, question) => {
				map[question.id] = normalizeResponseValue(question, responseMap[question.id]);
				return map;
			}, {});
			const questionRecords = opportunityQuestions.reduce((map, question) => {
				const row = responseMap[question.id];
				if (row?.id) map[question.id] = row;
				return map;
			}, {});
			const eventQuestionRecords = rawEventQuestions.reduce((map, question) => {
				const row = responseMap[question.id];
				if (row?.id) map[question.id] = row;
				return map;
			}, {});
			const initialShiftIds = (() => {
				const preset = [...(opportunity.defaultShiftIds ?? [])];
				if (preset.length) {
					return preset;
				}
				if (
					!rawIsSponsorshipPreview &&
					rawOpportunities?.length === 1 &&
					!existing &&
					opportunity.shifts?.length === 1
				) {
					const onlyShift = opportunity.shifts[0];
					const rawCountEntry = rawShiftSignupCounts[onlyShift.id];
					const approvedCount =
						rawCountEntry && typeof rawCountEntry === 'object'
							? Number(rawCountEntry.approved) || 0
							: Number(rawCountEntry) || 0;
					const availability = getShiftAvailability({
						approvedCount,
						capacity: onlyShift.capacity,
						waitlistEnabled: Boolean(rawEvent?.waitlist_enabled),
						isUserAssigned: false
					});
					if (!availability.isBlocked) {
						return [onlyShift.id];
					}
				}
				return [];
			})();

			acc[opportunity.id] = {
				volunteerName: existing?.volunteer_name?.trim() || fallbackName || '',
				volunteerEmail: existing?.volunteer_email?.trim() || fallbackEmail || '',
				volunteerPhone: existing?.volunteer_phone?.trim() || fallbackPhone,
				emergencyContactName: existing?.emergency_contact_name?.trim() || fallbackEmergencyName,
				emergencyContactPhone: existing?.emergency_contact_phone?.trim() || fallbackEmergencyPhone,
				shiftIds: initialShiftIds,
				questionResponses,
				questionRecords,
				eventQuestionRecords,
				questionErrors: {},
				loading: false,
				success: '',
				error: ''
			};
			return acc;
		}, {});

		const firstWithSignup =
			mappedOpportunities.find((opp) => opp.userSignup) ?? mappedOpportunities[0];
		const initialForm = firstWithSignup
			? (computedSignupFormDefaults[firstWithSignup.id] ?? {})
			: null;
		const computedSharedDetails = initialForm
			? {
					volunteerName: initialForm.volunteerName ?? '',
					volunteerEmail: initialForm.volunteerEmail ?? '',
					volunteerPhone: initialForm.volunteerPhone ?? '',
					emergencyContactName: initialForm.emergencyContactName ?? '',
					emergencyContactPhone: initialForm.emergencyContactPhone ?? ''
				}
			: {
					volunteerName: fallbackName || '',
					volunteerEmail: fallbackEmail || '',
					volunteerPhone: fallbackPhone || '',
					emergencyContactName: fallbackEmergencyName || '',
					emergencyContactPhone: fallbackEmergencyPhone || ''
				};

		for (const opportunity of mappedOpportunities) {
			const id = opportunity.id;
			computedSignupFormDefaults[id] = {
				...computedSignupFormDefaults[id],
				...computedSharedDetails
			};
		}

		const rawEventTitle = sourceData.event?.title;
		const computedQuestionSubject = rawEventTitle
			? `Question about ${rawEventTitle}`
			: 'Question about your volunteer event';

		return {
			eventQuestionDefaults: computedEventQuestionDefaults,
			signupFormDefaults: computedSignupFormDefaults,
			sharedDetailsDefaults: computedSharedDetails,
			defaultEmail: fallbackEmail,
			defaultQuestionSubject: computedQuestionSubject
		};
	}

	const eventQuestionDefaults = $derived.by(() =>
		eventQuestions.reduce((acc, question) => {
			let existingValue = emptyValueForQuestion(question);
			const relatedSignup = userSignups.find((signup) => {
				const responses = responsesBySignup[signup.id];
				return responses && responses[question.id];
			});
			if (relatedSignup) {
				const responseRow = responsesBySignup[relatedSignup.id]?.[question.id];
				existingValue = normalizeResponseValue(question, responseRow);
			}
			acc[question.id] = existingValue;
			return acc;
		}, {})
	);

	const rawSignupFormDefaults = $derived.by(() =>
		opportunities.reduce((acc, opportunity) => {
			const existing = opportunity.userSignup;
			const responseMap = existing?.id ? (responsesBySignup[existing.id] ?? {}) : {};
			const opportunityQuestions = getQuestionsForOpportunity(opportunity.id);
			const questionResponses = opportunityQuestions.reduce((map, question) => {
				map[question.id] = normalizeResponseValue(question, responseMap[question.id]);
				return map;
			}, {});
			const questionRecords = opportunityQuestions.reduce((map, question) => {
				const row = responseMap[question.id];
				if (row?.id) map[question.id] = row;
				return map;
			}, {});
			const eventQuestionRecords = eventQuestions.reduce((map, question) => {
				const row = responseMap[question.id];
				if (row?.id) map[question.id] = row;
				return map;
			}, {});
			const initialShiftIds = (() => {
				const preset = [...(opportunity.defaultShiftIds ?? [])];
				if (preset.length) {
					return preset;
				}
				if (
					!isSponsorshipPreview &&
					opportunitiesRaw?.length === 1 &&
					!existing &&
					opportunity.shifts?.length === 1
				) {
					const onlyShift = opportunity.shifts[0];
					const availability = getShiftAvailability({
						approvedCount: getShiftSignupCount(onlyShift.id),
						capacity: onlyShift.capacity,
						waitlistEnabled: Boolean(event?.waitlist_enabled),
						isUserAssigned: false
					});
					if (!availability.isBlocked) {
						return [onlyShift.id];
					}
				}
				return [];
			})();

			acc[opportunity.id] = {
				volunteerName: existing?.volunteer_name?.trim() || defaultName || '',
				volunteerEmail: existing?.volunteer_email?.trim() || defaultEmail || '',
				volunteerPhone: existing?.volunteer_phone?.trim() || defaultPhone,
				emergencyContactName: existing?.emergency_contact_name?.trim() || defaultEmergencyName,
				emergencyContactPhone: existing?.emergency_contact_phone?.trim() || defaultEmergencyPhone,
				shiftIds: initialShiftIds,
				questionResponses,
				questionRecords,
				eventQuestionRecords,
				questionErrors: {},
				loading: false,
				success: '',
				error: ''
			};
			return acc;
		}, {})
	);

	const sharedDetailsDefaults = $derived.by(() => {
		const firstWithSignup = opportunities.find((opp) => opp.userSignup) ?? opportunities[0];
		if (!firstWithSignup) {
			return {
				volunteerName: defaultName || '',
				volunteerEmail: defaultEmail || '',
				volunteerPhone: defaultPhone || '',
				emergencyContactName: defaultEmergencyName || '',
				emergencyContactPhone: defaultEmergencyPhone || ''
			};
		}
		const initialForm = rawSignupFormDefaults[firstWithSignup.id] ?? {};
		return {
			volunteerName: initialForm.volunteerName ?? '',
			volunteerEmail: initialForm.volunteerEmail ?? '',
			volunteerPhone: initialForm.volunteerPhone ?? '',
			emergencyContactName: initialForm.emergencyContactName ?? '',
			emergencyContactPhone: initialForm.emergencyContactPhone ?? ''
		};
	});

	const signupFormDefaults = $derived.by(() => {
		const shared = sharedDetailsDefaults;
		const normalized = {};
		for (const opportunity of opportunities) {
			const id = opportunity.id;
			normalized[id] = {
				...(rawSignupFormDefaults[id] ?? {}),
				volunteerName: shared.volunteerName ?? '',
				volunteerEmail: shared.volunteerEmail ?? '',
				volunteerPhone: shared.volunteerPhone ?? '',
				emergencyContactName: shared.emergencyContactName ?? '',
				emergencyContactPhone: shared.emergencyContactPhone ?? ''
			};
		}
		return normalized;
	});

	const initialSeed = computeFormDefaultsFromPageData(initialPageData);

	let eventQuestionResponses = $state(initialSeed.eventQuestionDefaults);
	let eventQuestionErrors = $state({});
	let signupForms = $state(initialSeed.signupFormDefaults);
	let sharedDetails = $state(initialSeed.sharedDetailsDefaults);

	/** @type {Set<string>} */
	let editedSharedDetailKeys = new Set();
	/** @type {Set<string>} */
	let editedShiftOpportunityIds = new Set();
	/** @type {Set<string>} */
	let editedOpportunityQuestionKeys = new Set();
	/** @type {Set<string>} */
	let editedEventQuestionIds = new Set();
	/** @type {Set<string>} */
	let editedQuestionFieldKeys = new Set();

	function applySharedDetailsToForms(details) {
		const nextForms = {};
		for (const opportunity of opportunities) {
			const id = opportunity.id;
			const current = signupForms[id] ?? signupFormDefaults[id] ?? {};
			nextForms[id] = {
				...current,
				volunteerName: details.volunteerName ?? '',
				volunteerEmail: details.volunteerEmail ?? '',
				volunteerPhone: details.volunteerPhone ?? '',
				emergencyContactName: details.emergencyContactName ?? '',
				emergencyContactPhone: details.emergencyContactPhone ?? ''
			};
		}
		signupForms = nextForms;
	}

	function updateSharedDetail(key, value, { markEdited = true } = {}) {
		if (markEdited) {
			editedSharedDetailKeys.add(String(key));
		}
		const nextDetails = { ...sharedDetails, [key]: value };
		sharedDetails = nextDetails;
		applySharedDetailsToForms(nextDetails);
		if (key === 'volunteerPhone') {
			volunteerPhoneEdited = markEdited;
			volunteerPhoneError = '';
			volunteerSmsError = '';
		}
	}

	const smsPreferencesLoader = createSingleFlightPreferencesLoader();
	let smsLoading = $state(false);
	let smsPreferences = $state(emptySmsPreferences());
	let smsConsentText = $state(SMS_INLINE_DEFAULT_CONSENT_TEXT);
	let volunteerPhoneEdited = $state(false);
	let volunteerPhoneError = $state('');
	let volunteerSmsSelected = $state({ volunteer_reminders: false, admin_messages: false });
	let volunteerSmsConsent = $state(false);
	let volunteerSmsConsentError = $state('');
	let volunteerSmsError = $state('');
	let volunteerSmsSuccess = $state('');
	let volunteerSmsSaving = $state(false);
	let volunteerSmsRetryNeeded = $state(false);
	const volunteerSmsMode = $derived(
		getInlineSmsMode(smsPreferences, VOLUNTEER_SIGNUP_SMS_CATEGORIES)
	);
	const selectedVolunteerSmsKeys = $derived(
		getSelectedNewCategoryKeys(volunteerSmsMode.availableCategories, volunteerSmsSelected)
	);

	$effect(() => {
		const activeUserId = user?.id ? String(user.id) : '';
		if (!activeUserId || eventFinished) {
			smsLoading = false;
			if (!activeUserId) {
				smsPreferences = emptySmsPreferences();
				smsConsentText = SMS_INLINE_DEFAULT_CONSENT_TEXT;
			}
			return;
		}
		let cancelled = false;
		smsLoading = true;
		void smsPreferencesLoader
			.load({ cacheKey: activeUserId })
			.then((loaded) => {
				if (cancelled) return;
				smsPreferences = loaded.preferences;
				smsConsentText = loaded.consentText;
				if (
					!volunteerPhoneEdited &&
					!(sharedDetails.volunteerPhone || '').trim() &&
					loaded.preferences.phone
				) {
					updateSharedDetail('volunteerPhone', loaded.preferences.phone, { markEdited: false });
				}
			})
			.catch(() => {
				// Keep default SMS state so shift signup stays available.
			})
			.finally(() => {
				if (!cancelled) {
					smsLoading = false;
				}
			});
		return () => {
			cancelled = true;
		};
	});

	function updateEventQuestionResponse(questionId, value) {
		editedEventQuestionIds.add(String(questionId));
		eventQuestionResponses = { ...eventQuestionResponses, [questionId]: value };
		if (eventQuestionErrors[questionId]) {
			const nextErrors = { ...eventQuestionErrors };
			delete nextErrors[questionId];
			eventQuestionErrors = nextErrors;
		}
		if (bulkSubmit.error) {
			bulkSubmit = { ...bulkSubmit, error: '' };
		}
	}

	const selectedOpportunities = $derived(getSelectedOpportunities());
	const removalOpportunities = $derived(getRemovalOpportunities());
	const actionableOpportunities = $derived(getActionableOpportunities());
	const selectedShiftCount = $derived(
		opportunities.reduce((total, opportunity) => {
			const form = signupForms[opportunity.id] ?? signupFormDefaults[opportunity.id];
			return total + getSelectedShiftEntries(opportunity, form).length;
		}, 0)
	);
	let bulkSubmit = $state({
		loading: false,
		success: '',
		error: '',
		emailWarning: '',
		mode: 'signup'
	});
	let bulkSubmitSummary = $state({
		heading: '',
		body: ''
	});
	let bulkStatusSeq = $state(0);
	/** @type {HTMLHeadingElement | null} */
	let signupSuccessHeadingEl = $state(null);
	/** @type {HTMLElement | null} */
	let signInSectionEl = $state(null);
	/** @type {HTMLButtonElement | null} */
	let signInButtonEl = $state(null);
	/** @type {HTMLElement | null} */
	let completeSignupSectionEl = $state(null);
	/** @type {HTMLHeadingElement | null} */
	let completeSignupHeadingEl = $state(null);
	/** @type {HTMLButtonElement | null} */
	let completeSignupSubmitEl = $state(null);
	let showStickyVolunteerBar = $state(false);

	function prefersReducedMotionEnabled() {
		return (
			typeof window !== 'undefined' &&
			Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches)
		);
	}

	/**
	 * @param {Element} node
	 * @param {import('svelte/transition').SlideParams} [params]
	 */
	function motionSafeSlide(node, params) {
		return slide(node, prefersReducedMotionEnabled() ? { ...params, duration: 0 } : params);
	}

	function scrollToCompleteSignup() {
		if (typeof document === 'undefined' || typeof window === 'undefined') return;
		const target = completeSignupHeadingEl ?? document.getElementById('complete-signup-heading');
		if (!target) return;
		const reducedMotion = prefersReducedMotionEnabled();
		const computeTop = () => {
			const rawHeader = getComputedStyle(document.documentElement).getPropertyValue(
				'--app-header-height'
			);
			const headerPx = Number.parseFloat(rawHeader);
			const offset = (Number.isFinite(headerPx) ? headerPx : 73) + 36;
			return Math.max(0, window.scrollY + target.getBoundingClientRect().top - offset);
		};
		window.scrollTo({
			top: computeTop(),
			behavior: reducedMotion ? 'auto' : 'smooth'
		});
		target.focus?.({ preventScroll: true });
	}

	$effect(() => {
		if (
			typeof window === 'undefined' ||
			draftRestricted ||
			authRequired ||
			isSponsorshipPreview ||
			eventFinished ||
			bulkSubmit.success
		) {
			showStickyVolunteerBar = false;
			return;
		}

		const activeSectionEl = user ? completeSignupSectionEl : signInSectionEl;
		if (!activeSectionEl) {
			showStickyVolunteerBar = false;
			return;
		}

		const headerOffset = () => {
			const raw = getComputedStyle(document.documentElement).getPropertyValue(
				'--app-header-height'
			);
			const parsed = Number.parseFloat(raw);
			return Number.isFinite(parsed) ? parsed : 73;
		};

		const updateStickyBar = () => {
			if (eventFinished || bulkSubmit.success || isSponsorshipPreview) {
				showStickyVolunteerBar = false;
				return;
			}
			const topLimit = headerOffset();
			const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 667;

			if (!user) {
				const target = signInButtonEl ?? signInSectionEl;
				if (!target) {
					showStickyVolunteerBar = false;
					return;
				}
				const rect = target.getBoundingClientRect();
				showStickyVolunteerBar = rect.bottom <= topLimit + 4 || rect.top >= viewportHeight - 4;
				return;
			}

			if (!completeSignupSectionEl) {
				showStickyVolunteerBar = false;
				return;
			}

			const sectionRect = completeSignupSectionEl.getBoundingClientRect();
			if (sectionRect.bottom <= topLimit + 48 || sectionRect.top >= viewportHeight) {
				showStickyVolunteerBar = true;
				return;
			}

			const headingRect = completeSignupHeadingEl?.getBoundingClientRect() ?? sectionRect;
			const submitRect = completeSignupSubmitEl?.getBoundingClientRect() ?? null;
			const submitInView = Boolean(
				submitRect && submitRect.top < viewportHeight - 16 && submitRect.bottom > topLimit
			);
			const headingReachedReadingZone = headingRect.top <= viewportHeight * 0.55;
			showStickyVolunteerBar = !headingReachedReadingZone && !submitInView;
		};

		updateStickyBar();
		const observer = new IntersectionObserver(updateStickyBar, {
			rootMargin: '-73px 0px 0px 0px',
			threshold: [0, 0.1, 0.5, 1]
		});
		observer.observe(activeSectionEl);
		if (user && completeSignupHeadingEl) observer.observe(completeSignupHeadingEl);
		if (user && completeSignupSubmitEl) observer.observe(completeSignupSubmitEl);
		if (!user && signInButtonEl) observer.observe(signInButtonEl);
		window.addEventListener('scroll', updateStickyBar, { passive: true });
		window.addEventListener('resize', updateStickyBar, { passive: true });
		return () => {
			observer.disconnect();
			window.removeEventListener('scroll', updateStickyBar);
			window.removeEventListener('resize', updateStickyBar);
		};
	});

	const defaultQuestionSubject = $derived(
		event.title ? `Question about ${event.title}` : 'Question about your volunteer event'
	);

	let questionForm = $state({
		replyTo: initialSeed.defaultEmail || '',
		subject: initialSeed.defaultQuestionSubject,
		message: ''
	});
	/** @type {Record<string, string>} */
	let questionErrors = $state({});
	let questionStatus = $state({ loading: false, success: '', error: '' });

	let hydratedEventId = initialPageData.event?.id ?? null;
	let hydratedUserId = initialPageData.user?.id ?? null;

	$effect(() => {
		const nextEventId = event?.id ?? null;
		const nextUserId = user?.id ?? null;
		const nextSharedDefaults = sharedDetailsDefaults;
		const nextFormDefaults = signupFormDefaults;
		const nextEventQuestionDefaults = eventQuestionDefaults;
		const nextReplyTo = defaultEmail || '';
		const nextSubject = defaultQuestionSubject;

		const eventChanged = nextEventId !== hydratedEventId;
		const signedOutTransition = Boolean(hydratedUserId && !nextUserId);
		if (eventChanged || signedOutTransition) {
			editedSharedDetailKeys = new Set();
			editedShiftOpportunityIds = new Set();
			editedOpportunityQuestionKeys = new Set();
			editedEventQuestionIds = new Set();
			volunteerPhoneEdited = false;
			if (bulkSubmit.success || bulkSubmit.error) {
				bulkSubmit = { loading: false, success: '', error: '', emailWarning: '', mode: 'signup' };
				bulkSubmitSummary = { heading: '', body: '' };
			}
			if (eventChanged) {
				editedQuestionFieldKeys = new Set();
			}
		}
		hydratedEventId = nextEventId;
		hydratedUserId = nextUserId;

		const mergedShared = { ...sharedDetails };
		let sharedChanged = false;
		for (const key of [
			'volunteerName',
			'volunteerEmail',
			'volunteerPhone',
			'emergencyContactName',
			'emergencyContactPhone'
		]) {
			if (!editedSharedDetailKeys.has(key)) {
				const candidate = nextSharedDefaults[key] ?? '';
				if (mergedShared[key] !== candidate) {
					mergedShared[key] = candidate;
					sharedChanged = true;
				}
			}
		}
		if (sharedChanged) {
			sharedDetails = mergedShared;
		}

		const mergedForms = {};
		let formsChanged = Object.keys(signupForms).length !== opportunities.length;
		for (const opportunity of opportunities) {
			const id = opportunity.id;
			const defaults = nextFormDefaults[id] ?? {};
			const current = signupForms[id];
			if (!current) {
				formsChanged = true;
				mergedForms[id] = {
					...defaults,
					...mergedShared
				};
				continue;
			}
			const nextQuestionResponses = { ...(defaults.questionResponses ?? {}) };
			for (const [qId, currentVal] of Object.entries(current.questionResponses ?? {})) {
				if (editedOpportunityQuestionKeys.has(`${id}:${qId}`)) {
					nextQuestionResponses[qId] = currentVal;
				}
			}
			const nextShiftIds = editedShiftOpportunityIds.has(String(id))
				? current.shiftIds
				: defaults.shiftIds;
			const candidateForm = {
				...current,
				volunteerName: mergedShared.volunteerName ?? '',
				volunteerEmail: mergedShared.volunteerEmail ?? '',
				volunteerPhone: mergedShared.volunteerPhone ?? '',
				emergencyContactName: mergedShared.emergencyContactName ?? '',
				emergencyContactPhone: mergedShared.emergencyContactPhone ?? '',
				shiftIds: nextShiftIds,
				questionResponses: nextQuestionResponses,
				questionRecords: {
					...(defaults.questionRecords ?? {}),
					...(current.questionRecords ?? {})
				},
				eventQuestionRecords: {
					...(defaults.eventQuestionRecords ?? {}),
					...(current.eventQuestionRecords ?? {})
				}
			};
			mergedForms[id] = candidateForm;
			if (
				candidateForm.volunteerName !== current.volunteerName ||
				candidateForm.volunteerEmail !== current.volunteerEmail ||
				candidateForm.volunteerPhone !== current.volunteerPhone ||
				candidateForm.emergencyContactName !== current.emergencyContactName ||
				candidateForm.emergencyContactPhone !== current.emergencyContactPhone ||
				JSON.stringify(candidateForm.shiftIds ?? []) !== JSON.stringify(current.shiftIds ?? []) ||
				JSON.stringify(candidateForm.questionResponses ?? {}) !==
					JSON.stringify(current.questionResponses ?? {})
			) {
				formsChanged = true;
			}
		}
		if (formsChanged) {
			signupForms = mergedForms;
		}

		const mergedEventQuestions = { ...nextEventQuestionDefaults };
		for (const [qId, currentVal] of Object.entries(eventQuestionResponses ?? {})) {
			if (editedEventQuestionIds.has(String(qId))) {
				mergedEventQuestions[qId] = currentVal;
			}
		}
		if (JSON.stringify(mergedEventQuestions) !== JSON.stringify(eventQuestionResponses)) {
			eventQuestionResponses = mergedEventQuestions;
		}

		const nextQuestionForm = {
			replyTo: editedQuestionFieldKeys.has('replyTo') ? questionForm.replyTo : nextReplyTo,
			subject: editedQuestionFieldKeys.has('subject') ? questionForm.subject : nextSubject,
			message: eventChanged ? '' : questionForm.message
		};
		if (
			nextQuestionForm.replyTo !== questionForm.replyTo ||
			nextQuestionForm.subject !== questionForm.subject ||
			nextQuestionForm.message !== questionForm.message
		) {
			questionForm = nextQuestionForm;
		}
	});

	const questionEmailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

	function updateQuestionField(key, value) {
		editedQuestionFieldKeys.add(String(key));
		questionForm = { ...questionForm, [key]: value };
		if (questionErrors[key]) {
			const nextErrors = { ...questionErrors };
			delete nextErrors[key];
			questionErrors = nextErrors;
		}
		if (questionStatus.success || questionStatus.error) {
			questionStatus = { ...questionStatus, success: '', error: '' };
		}
	}

	function escapeQuestionHtml(value = '') {
		return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
	}

	function formatQuestionHtml(message) {
		if (!message) return '';
		const escaped = escapeQuestionHtml(message.trim());
		if (!escaped) return '';
		return escaped
			.split(/\n{2,}/)
			.map((block) => block.trim())
			.filter(Boolean)
			.map((block) => `<p>${block.replace(/\n/g, '<br />')}</p>`)
			.join('');
	}

	async function handleQuestionSubmit(event) {
		event.preventDefault();
		if (!organizerEmail) {
			questionStatus = {
				loading: false,
				success: '',
				error: 'We could not find a contact for this event just yet. Please try again later.'
			};
			return;
		}

		const replyTo = (questionForm.replyTo || '').trim();
		const subject = (questionForm.subject || '').trim();
		const message = questionForm.message;

		/** @type {Record<string, string>} */
		const nextErrors = {};
		if (!replyTo || !questionEmailPattern.test(replyTo)) {
			nextErrors.replyTo = 'Enter a valid email address so the organizer can respond.';
		}
		if (subject.length < 3) {
			nextErrors.subject = 'Subject must be at least 3 characters long.';
		}
		if (!message) {
			nextErrors.message = 'Please include a question or message for the organizer.';
		}

		if (Object.keys(nextErrors).length) {
			questionErrors = nextErrors;
			questionStatus = {
				loading: false,
				success: '',
				error: 'Please fix the highlighted fields before sending your question.'
			};
			return;
		}

		questionErrors = {};
		questionStatus = { loading: true, success: '', error: '' };

		try {
			const htmlBody = formatQuestionHtml(message);
			const payload = {
				to: organizerEmail,
				subject,
				text: message,
				replyTo,
				...(htmlBody ? { html: htmlBody } : {}),
				tags: [
					{ Name: 'context', Value: 'volunteer-question' },
					event?.id ? { Name: 'volunteer_event_id', Value: String(event.id) } : null
				].filter(Boolean)
			};

			const response = await fetch('/api/v1/email', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(payload)
			});

			let responseBody = null;
			try {
				responseBody = await response.json();
			} catch {
				responseBody = null;
			}

			if (!response.ok) {
				const errorMessage =
					(responseBody && responseBody.error) ||
					'We could not send your question. Please try again.';
				throw new Error(errorMessage);
			}

			questionStatus = {
				loading: false,
				success: 'Your question was sent to the event organizer.',
				error: ''
			};
			questionForm = { ...questionForm, message: '' };
		} catch (err) {
			questionStatus = {
				loading: false,
				success: '',
				error: err?.message || 'We could not send your question. Please try again.'
			};
		}
	}

	const hasCoords = $derived(isValidLatLng(event?.latitude, event?.longitude));

	const statusStyles = {
		draft: {
			label: 'Draft',
			className:
				'bg-surface-950 text-primary-500 px-3 py-1 text-xs font-black tracking-[0.18em] uppercase'
		},
		published: {
			label: 'Published',
			className:
				'bg-surface-950 text-primary-500 px-3 py-1 text-xs font-black tracking-[0.18em] uppercase'
		},
		cancelled: {
			label: 'Cancelled',
			className:
				'bg-tertiary-500 text-surface-950 px-3 py-1 text-xs font-black tracking-[0.18em] uppercase'
		},
		archived: {
			label: 'Archived',
			className:
				'border-2 border-surface-950 text-surface-950 px-3 py-0.5 text-xs font-black tracking-[0.18em] uppercase'
		}
	};
	const statusInfo = $derived(
		statusStyles[event.status] ?? {
			label: event.status ? event.status.replace(/_/g, ' ') : 'Unknown',
			className:
				'border-2 border-surface-950 text-surface-950 px-3 py-0.5 text-xs font-black tracking-[0.18em] uppercase'
		}
	);

	function typeLabel(value) {
		const normalized = (value || '').toLowerCase();
		return opportunityTypeLabels[normalized] || capitalize(value || 'Other');
	}

	function capitalize(value) {
		return value ? value.charAt(0).toUpperCase() + value.slice(1) : value;
	}

	function formatDateTime(value, timezone, options = {}) {
		if (!value) return 'TBD';
		try {
			const date = new Date(value);
			const config = {};
			const tz = timezone || event.timezone;
			if (tz) config.timeZone = tz;
			const dateStyle = options.dateStyle ?? 'medium';
			const timeStyle = options.timeStyle ?? 'short';
			if (dateStyle && dateStyle !== 'none') config.dateStyle = dateStyle;
			if (timeStyle && timeStyle !== 'none') config.timeStyle = timeStyle;
			if (!config.dateStyle && !config.timeStyle) config.timeStyle = 'short';
			const formatter = new Intl.DateTimeFormat(undefined, config);
			return formatter.format(date);
		} catch {
			try {
				return new Date(value).toLocaleString();
			} catch {
				return value;
			}
		}
	}

	function isSameDay(startIso, endIso, timezone) {
		try {
			const tz = timezone || event.timezone || 'UTC';
			/** @type {Intl.DateTimeFormatOptions} */
			const opts = { timeZone: tz, year: 'numeric', month: 'numeric', day: 'numeric' };
			const fmt = new Intl.DateTimeFormat(undefined, opts);
			return fmt.format(new Date(startIso)) === fmt.format(new Date(endIso));
		} catch {
			return false;
		}
	}

	function formatShiftRange(shift) {
		const tz = shift?.timezone || event.timezone;
		const start = formatDateTime(shift?.starts_at, tz, { dateStyle: 'medium', timeStyle: 'short' });
		const end = formatDateTime(shift?.ends_at, tz, { timeStyle: 'short', dateStyle: 'none' });
		if (shift?.starts_at && shift?.ends_at) {
			const sameDay = isSameDay(shift.starts_at, shift.ends_at, tz);
			if (sameDay) return `${start} - ${end}`;
			return `${start} -> ${end}`;
		}
		return start || end || 'Shift timing TBD';
	}

	function formatShiftTimezoneLabel(shift) {
		const tz = shift?.timezone || event.timezone;
		if (!tz) return 'Timezone TBD';
		const referenceInstant =
			shift?.starts_at || shift?.ends_at || event.event_start || event.event_end || new Date();
		return getTimezoneShortName(referenceInstant, tz) || 'Local time';
	}

	function formatShiftCapacityLabel(approvedCount, cap, options = {}) {
		return formatShiftCapacityStatusLabel(approvedCount, cap, options);
	}

	function isShiftPast(shift, now = new Date()) {
		if (eventFinished) return true;
		const endRaw = shift?.ends_at || shift?.starts_at;
		if (!endRaw) return false;
		const endDate = new Date(endRaw);
		if (Number.isNaN(endDate.getTime())) return false;
		return endDate < now;
	}

	function volunteerShiftCalendarLinks(shift, opportunity) {
		if (isSponsorshipPreview || event?.status === 'draft' || isShiftPast(shift)) {
			return { googleUrl: '', icsUrl: '' };
		}
		const origin = page?.url?.origin || '';
		const slug = event?.slug || '';
		const eventUrl =
			origin && slug ? new URL(`/volunteer/${encodeURIComponent(slug)}`, origin).toString() : '';
		const icsUrl =
			origin && slug && shift?.id
				? new URL(
						`/api/calendar/volunteer-events/${encodeURIComponent(slug)}?shiftId=${encodeURIComponent(shift.id)}`,
						origin
					).toString()
				: '';
		const googleUrl = buildGoogleCalendarUrl({
			title: `${event?.title || 'Volunteer event'} - ${opportunity?.title || 'Shift'}`,
			start: shift?.starts_at,
			end: shift?.ends_at,
			description: shift?.notes || opportunity?.description || event?.summary || '',
			location: eventLocation(
				shift?.location_name || opportunity?.location_name || event?.location_name,
				shift?.location_address || opportunity?.location_address || event?.location_address
			),
			url: eventUrl
		});
		return { googleUrl, icsUrl };
	}

	function eventDateLabel(startIso, endIso, timezone) {
		if (!startIso && !endIso) return 'Date coming soon';
		const tz = timezone || event.timezone;
		const startDate = startIso
			? formatDateTime(startIso, tz, { dateStyle: 'full', timeStyle: 'none' })
			: null;
		const endDate = endIso
			? formatDateTime(endIso, tz, { dateStyle: 'full', timeStyle: 'none' })
			: null;
		if (startDate && endDate) {
			return isSameDay(startIso, endIso, tz) ? startDate : `${startDate} → ${endDate}`;
		}
		return startDate || endDate || 'Date coming soon';
	}

	function eventTimeLabel(startIso, endIso, timezone) {
		if (!startIso && !endIso) return 'Time coming soon';
		const tz = timezone || event.timezone;
		const startTime = startIso
			? formatDateTime(startIso, tz, { timeStyle: 'short', dateStyle: 'none' })
			: null;
		const endTime = endIso
			? formatDateTime(endIso, tz, { timeStyle: 'short', dateStyle: 'none' })
			: null;
		if (startTime && endTime) {
			if (isSameDay(startIso, endIso, tz)) {
				return `${startTime} – ${endTime}`.trim();
			}
			const startDate = formatDateTime(startIso, tz, { dateStyle: 'short', timeStyle: 'none' });
			const endDate = formatDateTime(endIso, tz, { dateStyle: 'short', timeStyle: 'none' });
			return `${startTime} (${startDate}) → ${endTime} (${endDate})`;
		}
		return (startTime || endTime || 'Time coming soon') + (tz ? ` ${tz}` : '');
	}

	function getQuestionsForOpportunity(opportunityId) {
		if (!customQuestions.length) return [];
		return customQuestions.filter((question) => question?.opportunity_id === opportunityId);
	}

	function hostLocationLabel() {
		if (!hostGroup) return '';
		const parts = [hostGroup.city, hostGroup.state_region, hostGroup.country]
			.map((part) => (part || '').trim())
			.filter(Boolean);
		return parts.join(', ');
	}

	function getOpportunitySignupCount(opportunityId) {
		return signups.filter((signup) => signup?.opportunity_id === opportunityId).length;
	}

	function ensureShiftCountEntry(shiftId) {
		const current = shiftSignupCounts[shiftId];
		if (current && typeof current === 'object') {
			const approved = Number(current.approved) || 0;
			const waitlisted = Number(current.waitlisted) || 0;
			return { approved, waitlisted };
		}
		if (typeof current === 'number') {
			return { approved: current, waitlisted: 0 };
		}
		return { approved: 0, waitlisted: 0 };
	}

	function getShiftSignupCount(shiftId) {
		return ensureShiftCountEntry(shiftId).approved || 0;
	}

	function getShiftWaitlistCount(shiftId) {
		return ensureShiftCountEntry(shiftId).waitlisted || 0;
	}

	function findShift(opportunity, shiftId) {
		return opportunity?.shifts?.find((shift) => shift.id === shiftId);
	}

	function getSelectedShiftEntries(opportunity, form) {
		if (!form?.shiftIds?.length) return [];
		return form.shiftIds
			.map((shiftId) => {
				const shift = findShift(opportunity, shiftId);
				if (!shift) return null;
				return { id: shiftId, label: formatShiftRange(shift) };
			})
			.filter(Boolean);
	}

	function getSavedActiveShiftIds(opportunity) {
		const existingSignup = signupByOpportunity[opportunity.id];
		if (!existingSignup?.id) return [];
		const rows = shiftRowsBySignup[existingSignup.id] ?? [];
		return rows
			.filter(isActiveShiftAssignment)
			.map((row) => row.shift_id)
			.filter(Boolean);
	}

	function getSelectedOpportunities() {
		return opportunities.filter((opportunity) => {
			const form = signupForms[opportunity.id] ?? signupFormDefaults[opportunity.id];
			return getSelectedShiftEntries(opportunity, form).length > 0;
		});
	}

	function getRemovalOpportunities() {
		return opportunities.filter((opportunity) => {
			const form = signupForms[opportunity.id] ?? signupFormDefaults[opportunity.id];
			return (
				getSelectedShiftEntries(opportunity, form).length === 0 &&
				getSavedActiveShiftIds(opportunity).length > 0
			);
		});
	}

	function getActionableOpportunities() {
		return opportunities.filter((opportunity) => {
			const form = signupForms[opportunity.id] ?? signupFormDefaults[opportunity.id];
			return (
				getSelectedShiftEntries(opportunity, form).length > 0 ||
				getSavedActiveShiftIds(opportunity).length > 0
			);
		});
	}

	function resetRoleLoadingStates(targets = opportunities) {
		const nextForms = { ...signupForms };
		let changed = false;
		for (const opportunity of targets) {
			const current = nextForms[opportunity.id] ?? signupFormDefaults[opportunity.id];
			if (current?.loading) {
				nextForms[opportunity.id] = { ...current, loading: false };
				changed = true;
			}
		}
		if (changed) {
			signupForms = nextForms;
		}
	}

	function validateOpportunitiesBeforeSubmit(targets) {
		if (!user) {
			const authMessage = 'Please sign in with a magic link to volunteer.';
			for (const opportunity of targets) {
				updateSignupForm(opportunity.id, {
					loading: false,
					error: authMessage,
					success: ''
				});
			}
			return { ok: false, reason: 'auth', error: authMessage, hasAnySelectedShifts: false };
		}

		for (const opportunity of targets) {
			const form = signupForms[opportunity.id] ?? signupFormDefaults[opportunity.id];
			const volunteerName = (form.volunteerName || '').trim();
			const volunteerEmail = (form.volunteerEmail || '').trim();
			if (!volunteerName) {
				const error = 'Add your name so the host can confirm you.';
				updateSignupForm(opportunity.id, { loading: false, error, success: '' });
				return { ok: false, reason: 'contact', error, hasAnySelectedShifts: false };
			}
			if (!emailPattern.test(volunteerEmail)) {
				const error = 'Enter a valid email address.';
				updateSignupForm(opportunity.id, { loading: false, error, success: '' });
				return { ok: false, reason: 'contact', error, hasAnySelectedShifts: false };
			}
		}

		let hasQuestionErrors = false;
		let hasAnySelectedShifts = false;
		const nextForms = { ...signupForms };

		for (const opportunity of targets) {
			const form = nextForms[opportunity.id] ?? signupFormDefaults[opportunity.id];
			const hasSelectedShifts = getSelectedShiftEntries(opportunity, form).length > 0;
			if (hasSelectedShifts) {
				hasAnySelectedShifts = true;
			}
			const questionErrors = {};
			if (hasSelectedShifts) {
				const opportunityQuestions = getQuestionsForOpportunity(opportunity.id);
				const questionResponses = form.questionResponses ?? {};
				for (const question of opportunityQuestions) {
					const value = questionResponses[question.id];
					if (question.is_required && isResponseEmpty(question, value)) {
						questionErrors[question.id] = requiredQuestionMessage(question);
						hasQuestionErrors = true;
					}
				}
			}
			nextForms[opportunity.id] = {
				...form,
				loading: false,
				error: '',
				success: '',
				questionErrors
			};
		}

		const nextEventErrors = {};
		if (hasAnySelectedShifts) {
			for (const question of eventQuestions) {
				const value = eventQuestionResponses[question.id];
				if (question.is_required && isResponseEmpty(question, value)) {
					nextEventErrors[question.id] = requiredQuestionMessage(question);
					hasQuestionErrors = true;
				}
			}
		}

		signupForms = nextForms;
		eventQuestionErrors = nextEventErrors;

		if (hasQuestionErrors) {
			return {
				ok: false,
				reason: 'validation',
				error: 'Please resolve the highlighted questions before submitting.',
				hasAnySelectedShifts
			};
		}

		return { ok: true, reason: '', error: '', hasAnySelectedShifts };
	}

	async function handleBulkSignupSubmission() {
		if (eventFinished) {
			bulkSubmit = {
				loading: false,
				success: '',
				error: 'Sign-ups have closed for this event.',
				emailWarning: '',
				mode: 'signup'
			};
			return;
		}

		if (bulkSubmit.loading) return;
		const actionable = getActionableOpportunities();
		if (!actionable.length) {
			bulkSubmit = {
				loading: false,
				success: '',
				error: 'Select at least one shift above to enable signup.',
				emailWarning: '',
				mode: 'signup'
			};
			return;
		}

		volunteerPhoneError = '';
		volunteerSmsConsentError = '';
		volunteerSmsError = '';
		volunteerSmsSuccess = '';

		const preflight = validateOpportunitiesBeforeSubmit(actionable);
		if (!preflight.ok) {
			resetRoleLoadingStates(actionable);
			bulkSubmit = {
				loading: false,
				success: '',
				error: preflight.error || requireValidationMessage(preflight),
				emailWarning: '',
				mode: preflight.hasAnySelectedShifts ? 'signup' : 'removal'
			};
			return;
		}

		if (preflight.hasAnySelectedShifts && selectedVolunteerSmsKeys.length > 0) {
			const smsValidation = validateInlineSmsInput({
				selectedKeys: selectedVolunteerSmsKeys,
				phone: sharedDetails.volunteerPhone,
				consentChecked: volunteerSmsConsent
			});
			if (!smsValidation.ok) {
				volunteerPhoneError = smsValidation.phoneError;
				volunteerSmsConsentError = smsValidation.consentError;
				bulkSubmit = {
					loading: false,
					success: '',
					error: smsValidation.error,
					emailWarning: '',
					mode: 'signup'
				};
				return;
			}
		}

		const submitMode = preflight.hasAnySelectedShifts ? 'signup' : 'removal';
		bulkSubmit = { loading: true, success: '', error: '', emailWarning: '', mode: submitMode };

		const allCreatedAssignmentIds = [];
		const allNewlyAddedShiftEntries = [];
		let volunteerInfo = null;
		let completedRoles = 0;

		try {
			for (const opportunity of actionable) {
				const result = await handleSignupSubmission(null, opportunity, { skipRefresh: true });
				if (!result?.ok) {
					const failureMessage = result?.error || requireValidationMessage(result);
					const errorBanner =
						completedRoles > 0
							? `Saved ${completedRoles} of ${actionable.length} role updates before an error interrupted submission: ${failureMessage} Review your selections and submit again to finish.`
							: failureMessage;
					bulkSubmit = {
						loading: false,
						success: '',
						error: errorBanner,
						emailWarning: '',
						mode: submitMode
					};
					return;
				}
				completedRoles += 1;
				if (result.createdAssignmentIds?.length) {
					allCreatedAssignmentIds.push(...result.createdAssignmentIds);
				}
				if (result.newlyAddedShiftEntries?.length) {
					allNewlyAddedShiftEntries.push(...result.newlyAddedShiftEntries);
				} else if (result.newlyAddedShifts?.length) {
					for (const shift of result.newlyAddedShifts) {
						allNewlyAddedShiftEntries.push({
							opportunity: result.opportunity,
							shift,
							status: result.status || 'approved'
						});
					}
				}
				if (result.volunteer && !volunteerInfo) {
					volunteerInfo = result.volunteer;
				}
			}

			// Send grouped host notifications after all responses have been saved
			if (allCreatedAssignmentIds.length) {
				await notifyVolunteerHosts({
					assignmentIds: allCreatedAssignmentIds,
					type: 'register'
				}).catch((error) => {
					console.warn('Failed to notify hosts about new volunteer signups', error);
				});
			}

			let emailWarning = '';
			const groupedAddedShifts = groupAddedShiftsByStatus(allNewlyAddedShiftEntries);
			if (groupedAddedShifts.length && volunteerInfo) {
				for (const group of groupedAddedShifts) {
					const emailResult = await sendVolunteerStatusUpdateEmail({
						shifts: group.shifts,
						opportunity: group.opportunity,
						status: group.status,
						volunteer: volunteerInfo
					});
					if (emailResult && !emailResult.ok) {
						emailWarning =
							'Your volunteer registration is saved, but we could not send your confirmation email. View your schedule and calendar links on your shifts page.';
					}
				}
			}

			bulkSubmitSummary =
				submitMode === 'removal'
					? {
							heading: 'Shifts updated',
							body: 'Your unchecked shifts have been removed from your schedule.'
						}
					: buildSignupConfirmationSummary(allNewlyAddedShiftEntries);

			bulkSubmit = {
				loading: false,
				success:
					submitMode === 'removal'
						? 'Your volunteer shifts have been updated.'
						: bulkSubmitSummary.body || "Thanks for volunteering! We'll be in touch soon.",
				error: '',
				emailWarning,
				mode: submitMode
			};
			bulkStatusSeq += 1;
			await tick();
			if (signupSuccessHeadingEl instanceof HTMLElement) {
				signupSuccessHeadingEl.focus();
			}

			if (submitMode === 'signup' && selectedVolunteerSmsKeys.length > 0) {
				volunteerSmsSaving = true;
				try {
					const smsResult = await saveInlineSmsPreferences({
						phone: sharedDetails.volunteerPhone,
						selectedKeys: selectedVolunteerSmsKeys,
						source: resolveInlineConsentSource('volunteer-signup', selectedVolunteerSmsKeys),
						registrationLabel: 'shift signup'
					});
					if (smsResult.ok) {
						smsPreferences = smsResult.preferences;
						smsConsentText = smsResult.consentText || smsConsentText;
						smsPreferencesLoader.setCached(
							{
								preferences: smsPreferences,
								consentText: smsConsentText
							},
							{ cacheKey: String(user?.id || 'default') }
						);
						volunteerSmsSelected = { volunteer_reminders: false, admin_messages: false };
						volunteerSmsConsent = false;
						volunteerSmsRetryNeeded = false;
						volunteerSmsSuccess = 'Text updates are enabled for your volunteer shifts.';
					} else {
						volunteerSmsRetryNeeded = true;
						volunteerSmsError = smsResult.retryMessage;
						if (smsResult.phoneInvalid) {
							volunteerPhoneError = smsResult.error;
						}
					}
				} finally {
					volunteerSmsSaving = false;
				}
			}
		} catch (err) {
			const baseMessage = err?.message || 'Unable to save signups. Please try again.';
			bulkSubmit = {
				loading: false,
				success: '',
				error:
					completedRoles > 0
						? `Saved ${completedRoles} of ${actionable.length} role updates before an error interrupted submission: ${baseMessage} Review your selections and submit again to finish.`
						: baseMessage,
				emailWarning: '',
				mode: submitMode
			};
		} finally {
			resetRoleLoadingStates(actionable);
		}
	}

	async function retryVolunteerSms() {
		if (volunteerSmsSaving) return;
		volunteerPhoneError = '';
		volunteerSmsConsentError = '';
		volunteerSmsError = '';

		const validation = validateInlineSmsInput({
			selectedKeys: selectedVolunteerSmsKeys,
			phone: sharedDetails.volunteerPhone,
			consentChecked: volunteerSmsConsent,
			requireSelection: true
		});
		if (!validation.ok) {
			volunteerPhoneError = validation.phoneError;
			volunteerSmsConsentError = validation.consentError;
			volunteerSmsError = validation.error;
			return;
		}

		volunteerSmsSaving = true;
		try {
			const smsResult = await saveInlineSmsPreferences({
				phone: sharedDetails.volunteerPhone,
				selectedKeys: selectedVolunteerSmsKeys,
				source: resolveInlineConsentSource('volunteer-signup', selectedVolunteerSmsKeys),
				registrationLabel: 'shift signup'
			});
			if (!smsResult.ok) {
				volunteerSmsError = smsResult.retryMessage;
				if (smsResult.phoneInvalid) {
					volunteerPhoneError = smsResult.error;
				}
				return;
			}
			smsPreferences = smsResult.preferences;
			smsConsentText = smsResult.consentText || smsConsentText;
			smsPreferencesLoader.setCached(
				{
					preferences: smsPreferences,
					consentText: smsConsentText
				},
				{ cacheKey: String(user?.id || 'default') }
			);
			volunteerSmsSelected = { volunteer_reminders: false, admin_messages: false };
			volunteerSmsConsent = false;
			volunteerSmsRetryNeeded = false;
			volunteerSmsSuccess = 'Text updates are enabled for your volunteer shifts.';
		} finally {
			volunteerSmsSaving = false;
		}
	}

	function updateSignupForm(opportunityId, patch) {
		const current = signupForms[opportunityId] ?? signupFormDefaults[opportunityId];
		signupForms = {
			...signupForms,
			[opportunityId]: { ...current, ...patch }
		};
	}

	function toggleShiftSelection(opportunityId, shiftId) {
		if (eventFinished) return;
		const current = signupForms[opportunityId] ?? signupFormDefaults[opportunityId];
		const next = new Set(current.shiftIds || []);
		if (next.has(shiftId)) {
			next.delete(shiftId);
		} else {
			const opportunity = opportunities.find((opp) => opp.id === opportunityId);
			const shift = findShift(opportunity, shiftId);
			const isUserAssigned = opportunity
				? getSavedActiveShiftIds(opportunity).includes(shiftId)
				: false;
			const availability = getShiftAvailability({
				approvedCount: getShiftSignupCount(shiftId),
				capacity: shift?.capacity,
				waitlistEnabled: Boolean(event?.waitlist_enabled),
				isUserAssigned
			});
			if (availability.isBlocked) return;
			next.add(shiftId);
		}
		editedShiftOpportunityIds.add(String(opportunityId));
		updateSignupForm(opportunityId, { shiftIds: Array.from(next) });
	}

	async function restoreSelectedShiftsFallbackFocus() {
		await tick();
		const remainingShiftIds = new Set(
			selectedOpportunities.flatMap((opp) => {
				const form = signupForms[opp.id] ?? signupFormDefaults[opp.id];
				return getSelectedShiftEntries(opp, form).map((entry) => String(entry.id));
			})
		);
		if (completeSignupSectionEl?.isConnected && remainingShiftIds.size > 0) {
			const buttons = completeSignupSectionEl.querySelectorAll(
				'button[data-selected-shift-remove]'
			);
			for (const button of buttons) {
				const shiftId = button.getAttribute('data-selected-shift-remove');
				if (
					shiftId &&
					remainingShiftIds.has(shiftId) &&
					button instanceof HTMLElement &&
					button.isConnected
				) {
					button.focus({ preventScroll: true });
					return;
				}
			}
		}
		if (completeSignupHeadingEl?.isConnected) {
			completeSignupHeadingEl.focus({ preventScroll: true });
		}
	}

	const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

	async function maybeUpdateProfile(details) {
		if (!user) return;
		const current = profile || {};
		/** @type {Record<string, any>} */
		const payload = { user_id: user.id };
		let changed = false;

		const assign = (key, raw) => {
			const value = (raw || '').trim();
			const normalized = value ? value : null;
			const currentValue = current[key] ?? null;
			if (normalized !== currentValue) {
				payload[key] = normalized;
				changed = true;
			}
		};

		if (details.full_name !== undefined) assign('full_name', details.full_name);
		if (details.phone !== undefined) assign('phone', details.phone);
		if (details.emergency_contact_name !== undefined)
			assign('emergency_contact_name', details.emergency_contact_name);
		if (details.emergency_contact_phone !== undefined)
			assign('emergency_contact_phone', details.emergency_contact_phone);

		if (!changed) return;

		const mutablePayload = { ...payload };
		delete mutablePayload.user_id;

		const syncResponse = await fetch('/api/profile', {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(mutablePayload)
		});
		if (syncResponse.ok) {
			const syncedPayload = await syncResponse.json().catch(() => ({}));
			profile = syncedPayload?.profile ?? { ...current, user_id: user.id, ...mutablePayload };
			return;
		}

		// Fallback to direct client update if endpoint is unavailable
		let profileResult = await supabase
			.from('profiles')
			.update(mutablePayload)
			.eq('user_id', user.id)
			.select()
			.maybeSingle();

		if (!profileResult.error && !profileResult.data) {
			profileResult = await supabase
				.from('profiles')
				.insert({ user_id: user.id, ...mutablePayload })
				.select()
				.single();
		}

		const { error: profileError, data: updated } = profileResult;
		if (profileError) {
			throw new Error(profileError.message || 'Unable to update profile');
		}
		profile = updated ?? { ...current, user_id: user.id, ...mutablePayload };
	}

	async function sendVolunteerStatusUpdateEmail({ shifts, opportunity, status, volunteer }) {
		if (!Array.isArray(shifts) || !shifts.length) return { ok: true, skipped: true };
		const volunteerName = volunteer?.name ?? '';
		const volunteerEmail = volunteer?.email ?? '';
		if (!volunteerEmail) return { ok: true, skipped: true };

		let eventUrl = '';
		let origin = '';

		if (page?.url) {
			eventUrl = page.url.href;
			origin = page.url.origin;
		}

		if ((!eventUrl || !origin) && typeof window !== 'undefined') {
			eventUrl = eventUrl || window.location.href;
			origin = origin || window.location.origin;
		}

		const shiftsUrl = origin ? new URL('/volunteer/shifts', origin).toString() : '';

		const emailPayload = buildVolunteerStatusUpdateEmail({
			event,
			opportunity,
			shifts,
			volunteer: { name: volunteerName, email: volunteerEmail },
			hostGroup,
			contactEmail,
			contactPhone,
			hostEmail: organizerEmail,
			eventUrl,
			shiftsUrl,
			status
		});

		if (!emailPayload) return { ok: true, skipped: true };

		try {
			const response = await fetch('/api/v1/email', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(emailPayload)
			});

			if (!response.ok) {
				const errorText = await response.text().catch(() => '');
				console.error('Failed to send volunteer status update email', response.status, errorText);
				return {
					ok: false,
					status: response.status,
					error: errorText || `Email request failed with status ${response.status}`
				};
			}
			return { ok: true };
		} catch (emailError) {
			console.error('Failed to send volunteer status update email', emailError);
			return {
				ok: false,
				error:
					emailError instanceof Error
						? emailError.message
						: 'Unable to send confirmation email right now.'
			};
		}
	}

	function signupStatusText(opportunity) {
		const total = getOpportunitySignupCount(opportunity.id);
		const max = Number(opportunity.max_volunteers) || null;
		if (max) return `${total} of ${max} spots claimed`;
		if (total === 1) return '1 volunteer registered';
		return `${total} volunteers registered`;
	}

	async function handleSignupSubmission(eventObj, opportunity, options = {}) {
		const { skipRefresh = false } = options ?? {};
		eventObj?.preventDefault?.();
		const form = signupForms[opportunity.id] ?? signupFormDefaults[opportunity.id];

		if (!user) {
			updateSignupForm(opportunity.id, {
				error: 'Please sign in with a magic link to volunteer.',
				success: ''
			});
			return { ok: false, reason: 'auth', error: 'Please sign in with a magic link to volunteer.' };
		}

		const volunteerName = (form.volunteerName || '').trim();
		const volunteerEmail = (form.volunteerEmail || '').trim();
		const volunteerPhone = (form.volunteerPhone || '').trim();
		const emergencyContactName = (form.emergencyContactName || '').trim();
		const emergencyContactPhone = (form.emergencyContactPhone || '').trim();
		const selectedShiftIds = (form.shiftIds || []).filter(Boolean);

		if (!volunteerName) {
			updateSignupForm(opportunity.id, {
				error: 'Add your name so the host can confirm you.',
				success: ''
			});
			return { ok: false, reason: 'validation' };
		}
		if (!emailPattern.test(volunteerEmail)) {
			updateSignupForm(opportunity.id, {
				error: 'Enter a valid email address.',
				success: ''
			});
			return { ok: false, reason: 'validation' };
		}

		const hasSelectedShifts = selectedShiftIds.length > 0;
		const opportunityQuestions = getQuestionsForOpportunity(opportunity.id);
		const questionResponses = form.questionResponses ?? {};
		const questionErrors = {};
		let hasQuestionErrors = false;

		if (hasSelectedShifts) {
			for (const question of opportunityQuestions) {
				const value = questionResponses[question.id];
				if (question.is_required && isResponseEmpty(question, value)) {
					questionErrors[question.id] = requiredQuestionMessage(question);
					hasQuestionErrors = true;
				}
			}
		}

		const eventErrors = {};
		if (hasSelectedShifts) {
			for (const question of eventQuestions) {
				const value = eventQuestionResponses[question.id];
				if (question.is_required && isResponseEmpty(question, value)) {
					eventErrors[question.id] = requiredQuestionMessage(question);
					hasQuestionErrors = true;
				}
			}
		}

		if (hasQuestionErrors) {
			updateSignupForm(opportunity.id, {
				loading: false,
				questionErrors,
				error: '',
				success: ''
			});
			eventQuestionErrors = eventErrors;
			return { ok: false, reason: 'validation' };
		}

		eventQuestionErrors = {};
		updateSignupForm(opportunity.id, { loading: true, error: '', success: '', questionErrors: {} });

		try {
			const basePayload = {
				event_id: event.id,
				opportunity_id: opportunity.id,
				volunteer_user_id: user.id,
				volunteer_name: volunteerName,
				volunteer_email: volunteerEmail,
				volunteer_phone: volunteerPhone || null,
				emergency_contact_name: emergencyContactName || null,
				emergency_contact_phone: emergencyContactPhone || null,
				signed_waiver: signupByOpportunity[opportunity.id]?.signed_waiver ?? true,
				source: 'volunteer-event-page'
			};

			let signupRecord = signupByOpportunity[opportunity.id];
			if (signupRecord?.id) {
				const response = await updateVolunteerSignup(signupRecord.id, basePayload);
				signupRecord = response?.data ?? response ?? signupRecord;
				signups = signups.map((row) => (row.id === signupRecord.id ? signupRecord : row));
				userSignups = userSignups.map((row) => (row.id === signupRecord.id ? signupRecord : row));
			} else {
				const response = await createVolunteerSignup(basePayload);
				signupRecord = response?.data ?? response;
				if (!signupRecord?.id) throw new Error('Unable to save signup.');
				signups = [...signups, signupRecord];
				userSignups = [...userSignups, signupRecord];
			}

			await maybeUpdateProfile({
				full_name: volunteerName,
				email: volunteerEmail,
				phone: volunteerPhone,
				emergency_contact_name: emergencyContactName,
				emergency_contact_phone: emergencyContactPhone
			});

			const allExistingShiftRows = signupRecord?.id
				? signupShifts.filter((row) => row.signup_id === signupRecord.id)
				: [];
			const existingShiftRows = allExistingShiftRows.filter(isActiveShiftAssignment);
			const existingShiftIds = existingShiftRows.map((row) => row.shift_id);
			const toAdd = selectedShiftIds.filter((shiftId) => !existingShiftIds.includes(shiftId));
			const toRemove = existingShiftIds.filter((shiftId) => !selectedShiftIds.includes(shiftId));

			const newlyAddedShifts = [];
			const newlyAddedShiftEntries = [];
			const createdAssignmentIds = [];

			for (const shiftId of toAdd) {
				const shiftDetails = findShift(opportunity, shiftId);
				const counts = ensureShiftCountEntry(shiftId);
				const requestedStatus = resolveRequestedShiftStatus({
					event,
					opportunity,
					approvedCount: counts.approved,
					capacity: shiftDetails?.capacity
				});
				if (!requestedStatus) {
					throw new Error('Shift is full');
				}

				const inactiveRow = allExistingShiftRows.find(
					(row) => row.shift_id === shiftId && !isActiveShiftAssignment(row)
				);
				let savedRow;
				if (inactiveRow?.id) {
					const response = await updateVolunteerSignupShift(inactiveRow.id, {
						status: requestedStatus,
						cancelled_at: null,
						confirmed_at: null
					});
					savedRow = response?.data ??
						response ?? {
							...inactiveRow,
							status: requestedStatus,
							cancelled_at: null,
							confirmed_at: null
						};
					signupShifts = signupShifts.map((row) => (row.id === inactiveRow.id ? savedRow : row));
				} else {
					const response = await createVolunteerSignupShift({
						signup_id: signupRecord.id,
						shift_id: shiftId,
						status: requestedStatus
					});
					savedRow = response?.data ?? response;
					if (savedRow?.id) {
						signupShifts = [...signupShifts, savedRow];
					}
				}
				if (savedRow?.id) {
					const savedStatus = normalizeShiftStatus(savedRow.status || requestedStatus);
					createdAssignmentIds.push(savedRow.id);
					if (shiftDetails) {
						newlyAddedShifts.push(shiftDetails);
						newlyAddedShiftEntries.push({
							shift: shiftDetails,
							opportunity,
							status: savedStatus
						});
					}
					if (isOccupyingShiftStatus(savedStatus)) {
						shiftSignupCounts = {
							...shiftSignupCounts,
							[shiftId]: {
								...counts,
								approved: counts.approved + 1
							}
						};
					} else if (savedStatus === 'waitlisted') {
						shiftSignupCounts = {
							...shiftSignupCounts,
							[shiftId]: {
								...counts,
								waitlisted: counts.waitlisted + 1
							}
						};
					}
				}
			}

			for (const shiftId of toRemove) {
				const row = signupShifts.find(
					(existing) =>
						existing.signup_id === signupRecord.id &&
						existing.shift_id === shiftId &&
						isActiveShiftAssignment(existing)
				);
				if (row?.id) {
					await deleteVolunteerSignupShift(row.id);
					signupShifts = signupShifts.filter((existing) => existing.id !== row.id);
					const counts = ensureShiftCountEntry(shiftId);
					if (isOccupyingShiftStatus(row.status)) {
						shiftSignupCounts = {
							...shiftSignupCounts,
							[shiftId]: {
								...counts,
								approved: Math.max(counts.approved - 1, 0)
							}
						};
					} else if (normalizeShiftStatus(row.status) === 'waitlisted') {
						shiftSignupCounts = {
							...shiftSignupCounts,
							[shiftId]: {
								...counts,
								waitlisted: Math.max(counts.waitlisted - 1, 0)
							}
						};
					}
				}
			}

			const latestForm = signupForms[opportunity.id] ?? form;
			await syncSignupResponses(signupRecord, opportunity, latestForm);

			const groupedAddedShifts = groupAddedShiftsByStatus(newlyAddedShiftEntries);
			const primaryStatus =
				groupedAddedShifts[0]?.status ??
				(requiresSignupApproval(event, opportunity) ? 'pending' : 'approved');

			if (!skipRefresh) {
				if (createdAssignmentIds.length) {
					await notifyVolunteerHosts({
						assignmentIds: createdAssignmentIds,
						type: 'register'
					}).catch((error) => {
						console.warn('Failed to notify hosts about new volunteer signup', error);
					});
				}

				for (const group of groupedAddedShifts) {
					await sendVolunteerStatusUpdateEmail({
						shifts: group.shifts,
						opportunity,
						status: group.status,
						volunteer: { name: volunteerName, email: volunteerEmail }
					});
				}
			}

			const inlineSummary = buildSignupConfirmationSummary(newlyAddedShiftEntries);
			updateSignupForm(opportunity.id, {
				loading: false,
				success: skipRefresh ? inlineSummary.body : `${inlineSummary.body} Refreshing...`,
				error: '',
				questionErrors: {}
			});

			if (!skipRefresh && typeof window !== 'undefined') {
				await new Promise((resolve) => setTimeout(resolve, 650));
				await goto(window.location.pathname + window.location.search, {
					replace: true,
					reset: false,
					refreshAll: true
				});
			}

			return {
				ok: true,
				signup: signupRecord,
				createdAssignmentIds,
				newlyAddedShifts,
				newlyAddedShiftEntries,
				volunteer: { name: volunteerName, email: volunteerEmail },
				opportunity,
				status: primaryStatus
			};
		} catch (err) {
			console.error(err);
			updateSignupForm(opportunity.id, {
				loading: false,
				error: err?.message || 'Unable to save signup. Please try again.',
				success: ''
			});
			return { ok: false, error: err?.message || 'Unable to save signup. Please try again.' };
		} finally {
			const current = signupForms[opportunity.id];
			if (current?.loading) {
				updateSignupForm(opportunity.id, { loading: false });
			}
		}
	}

	async function syncSignupResponses(signupRecord, opportunity, form) {
		const signupId = signupRecord?.id;
		if (!signupId) return;
		const opportunityQuestions = getQuestionsForOpportunity(opportunity.id);
		const questionResponses = form.questionResponses ?? {};
		const questionRecords = { ...(form.questionRecords ?? {}) };
		const eventRecords = { ...(form.eventQuestionRecords ?? {}) };

		const upsertResponse = async (question, value, existingRecord, recordMap) => {
			if (isResponseEmpty(question, value)) {
				if (existingRecord?.id) {
					await deleteVolunteerSignupResponse(existingRecord.id);
					delete recordMap[question.id];
				}
				return;
			}
			const payload = {
				signup_id: signupId,
				question_id: question.id,
				response: formatResponseForApi(question, value)
			};
			if (existingRecord?.id) {
				const response = await updateVolunteerSignupResponse(existingRecord.id, payload);
				const updated = response?.data ?? response ?? existingRecord;
				recordMap[question.id] = updated;
			} else {
				const response = await createVolunteerSignupResponse(payload);
				const created = response?.data ?? response;
				if (created?.id) recordMap[question.id] = created;
			}
		};

		for (const question of opportunityQuestions) {
			await upsertResponse(
				question,
				questionResponses[question.id],
				questionRecords[question.id],
				questionRecords
			);
		}

		for (const question of eventQuestions) {
			await upsertResponse(
				question,
				eventQuestionResponses[question.id],
				eventRecords[question.id],
				eventRecords
			);
		}

		updateSignupForm(opportunity.id, {
			questionRecords,
			eventQuestionRecords: eventRecords
		});

		const nextRecords = Object.values({ ...questionRecords, ...eventRecords }).filter(Boolean);
		signupResponses = [
			...signupResponses.filter((row) => row?.signup_id !== signupId),
			...nextRecords
		];
	}

	// Notices via query params
	const authFlag = $derived((page && page.url && page.url.searchParams.get('auth')) || '');

	let showQuestion = $state(false);

	const seoTitle = $derived(cleanSeoText(event.title || 'Volunteer Event'));
	const seoDescription = $derived(
		limitSeoText(
			event.summary ||
				eventType?.description ||
				`${seoTitle} on 3 Feet Please with roles, shifts, and signup details.`,
			165
		)
	);
	const seoCanonical = $derived(buildCanonicalUrl(page.url, ['auth']));
	const seoImage = $derived(
		resolveSeoImageUrl(hostGroup?.cover_photo_url || hostGroup?.logo_url, page.url.origin)
	);
	const seoStructuredData = $derived.by(() => {
		const breadcrumbs = {
			'@context': 'https://schema.org',
			'@type': 'BreadcrumbList',
			itemListElement: [
				{
					'@type': 'ListItem',
					position: 1,
					name: 'Volunteer',
					item: buildAbsoluteUrl(page.url.origin, '/volunteer')
				},
				{
					'@type': 'ListItem',
					position: 2,
					name: seoTitle,
					item: seoCanonical
				}
			]
		};
		const eventSchema = {
			'@context': 'https://schema.org',
			'@type': 'Event',
			name: seoTitle,
			description: seoDescription,
			url: seoCanonical,
			image: seoImage || undefined,
			startDate: event?.event_start || undefined,
			endDate: event?.event_end || undefined,
			eventAttendanceMode: 'https://schema.org/OfflineEventAttendanceMode',
			location:
				event?.location_name || event?.location_address
					? {
							'@type': 'Place',
							name: event?.location_name || undefined,
							address: event?.location_address || undefined
						}
					: undefined,
			organizer: hostGroup?.name
				? {
						'@type': 'Organization',
						name: hostGroup.name,
						url: hostProfileHref ? buildAbsoluteUrl(page.url.origin, hostProfileHref) : undefined
					}
				: undefined
		};
		return [breadcrumbs, eventSchema];
	});
</script>

<SeoHead
	title={`${seoTitle} | Volunteer | 3 Feet Please`}
	description={seoDescription}
	canonicalUrl={seoCanonical}
	image={seoImage}
	ogType="event"
	noindex={isSponsorshipPreview || event.status === 'draft' || draftRestricted || authRequired}
	nofollow={isSponsorshipPreview || event.status === 'draft'}
	structuredData={seoStructuredData}
/>

<div
	class={`bg-surface-950 text-surface-50 -m-4 flex flex-col overflow-hidden ${
		showStickyVolunteerBar && !eventFinished && !bulkSubmit.success && !isSponsorshipPreview
			? 'pb-[calc(5.5rem+env(safe-area-inset-bottom))] md:pb-0'
			: ''
	}`}
>
	{#if draftRestricted}
		<section class="bg-tertiary-500 text-surface-950 px-6 py-16 sm:px-10 lg:px-14 lg:py-24">
			<div class="flex max-w-3xl flex-col gap-5">
				<p class="m-0 flex items-center gap-2 text-xs font-bold tracking-[0.22em] uppercase">
					<span class="bg-surface-950 h-3 w-3" aria-hidden="true"></span>
					<span>Restricted draft</span>
				</p>
				<h1
					class="text-surface-950! m-0 text-4xl leading-[0.88] font-black tracking-[-0.04em] uppercase italic sm:text-6xl"
				>
					This draft is locked
				</h1>
				<p class="m-0 max-w-xl text-lg leading-snug font-medium">
					Only the event host or owners of the hosting group can view draft events. Ask the
					organizer to publish or add you as an owner to continue.
				</p>
			</div>
		</section>
	{:else if authRequired}
		<section class="bg-primary-500 text-surface-950 px-6 py-16 sm:px-10 lg:px-14 lg:py-24">
			<div class="flex max-w-2xl flex-col gap-6">
				<p class="m-0 flex items-center gap-2 text-xs font-bold tracking-[0.22em] uppercase">
					<span class="bg-tertiary-500 h-3 w-3" aria-hidden="true"></span>
					<span>Authentication required</span>
				</p>
				<h1
					class="text-surface-950! m-0 text-4xl leading-[0.88] font-black tracking-[-0.04em] uppercase italic sm:text-6xl"
				>
					Log in to view this draft event
				</h1>
				<p class="m-0 text-lg leading-snug font-medium">
					This event is still in draft. Sign in to continue.
				</p>
				<button
					type="button"
					class="bg-surface-950 text-primary-500 inline-flex min-h-11 min-w-11 items-center justify-center self-start px-7 py-4 font-black uppercase"
					onclick={() => window.dispatchEvent(new CustomEvent('open-login'))}>Sign in</button
				>
			</div>
		</section>
	{:else}
		<!-- BREADCRUMB BAR -->
		<BreadcrumbNav
			class="bg-surface-950 text-surface-300 border-surface-800 flex flex-wrap items-center gap-2 border-b px-6 py-1.5 text-xs font-bold tracking-[0.18em] uppercase sm:px-10 lg:px-14"
		>
			<a
				class="text-primary-500 hover:text-surface-50 inline-flex min-h-11 min-w-11 items-center py-2 transition hover:no-underline"
				href="/volunteer"
			>
				Volunteer
			</a>
			<span aria-hidden="true">/</span>
			<span class="text-surface-50 min-w-0 wrap-anywhere">{seoTitle}</span>
			{#if hostBreadcrumbHref && hostGroup?.name}
				<span aria-hidden="true">·</span>
				<a
					class="text-surface-300 hover:text-primary-500 inline-flex min-h-11 min-w-11 items-center py-2 wrap-anywhere transition hover:no-underline"
					href={hostBreadcrumbHref}
				>
					{hostGroup.name}
				</a>
			{:else if hostGroup?.name}
				<span aria-hidden="true">·</span>
				<span class="text-surface-300 wrap-anywhere">{hostGroup.name}</span>
			{/if}
		</BreadcrumbNav>

		{#if (authFlag === 'required' && !user?.id) || authFlag === 'forbidden'}
			<section
				class="border-surface-950 border-b-[3px] px-6 py-4 sm:px-10 lg:px-14 {authFlag ===
				'required'
					? 'bg-primary-500 text-surface-950'
					: 'bg-tertiary-500 text-surface-950'}"
			>
				{#if authFlag === 'required'}
					<div class="text-sm">
						<strong class="font-black uppercase">Sign in to manage this event</strong>
						<div>We'll return you to the page you requested.</div>
						<button
							type="button"
							class="bg-surface-950 text-primary-500 hover:bg-secondary-500 hover:text-surface-50 mt-3 inline-flex min-h-11 min-w-11 items-center justify-center px-4 text-xs font-black tracking-wide uppercase transition"
							onclick={() => window.dispatchEvent(new Event('open-login'))}
						>
							Sign in
						</button>
					</div>
				{:else}
					<div class="text-sm">
						<strong class="font-black uppercase"
							>You don't have permission to edit this event.</strong
						>
						<div>Ask an existing owner to add you as an owner.</div>
					</div>
				{/if}
			</section>
		{/if}

		{#if isSponsorshipPreview}
			<section
				aria-label="Draft sponsorship preview"
				class="bg-warning-500 text-surface-950 border-surface-950 border-b-[3px] px-6 py-4 sm:px-10 lg:px-14"
			>
				<div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
					<div class="space-y-1" role="status">
						<p class="m-0 flex items-center gap-2 text-xs font-black tracking-[0.2em] uppercase">
							<span class="bg-surface-950 text-warning-400 px-2 py-0.5">Draft</span>
							<span>Read-only sponsorship preview</span>
						</p>
						<p class="m-0 text-sm font-semibold">
							Reviewing unpublished volunteer event details requested for {sponsorshipPreviewRequest?.groupName ||
								'your organization'}. Volunteer signups and editing controls are disabled until
							published or approved.
						</p>
					</div>
					{#if sponsorshipPreviewRequest?.groupSlug}
						<a
							href={`/groups/${encodeURIComponent(sponsorshipPreviewRequest.groupSlug)}/manage#sponsorship-requests`}
							class="bg-surface-950 text-warning-400 hover:bg-secondary-500 hover:text-surface-50 inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center px-4 py-2.5 text-xs font-black tracking-wide uppercase transition hover:no-underline"
						>
							Back to sponsorship queue
						</a>
					{/if}
				</div>
			</section>
		{/if}

		<!-- HERO BANNER -->
		<header class="bg-primary-500 text-surface-950">
			<div class="flex flex-col gap-8 px-6 pt-10 pb-12 sm:px-10 lg:px-14 lg:pt-14 lg:pb-16">
				<!-- Eyebrow & status row -->
				<div class="flex flex-wrap items-center gap-3">
					<span class="bg-tertiary-500 h-3 w-3 shrink-0" aria-hidden="true"></span>
					{#if eventTypeLabel}
						<span
							class="bg-secondary-500 text-surface-50 px-3 py-1 text-xs font-black tracking-[0.2em] uppercase"
						>
							{eventTypeLabel}
						</span>
					{:else}
						<span class="text-xs font-bold tracking-[0.22em] uppercase">Volunteer Event</span>
					{/if}
					{#if canManage || isSponsorshipPreview}
						<span class={statusInfo.className}>{statusInfo.label}</span>
						{#if canManage && event.waitlist_enabled}
							<span
								class="border-surface-950 text-surface-950 border-2 px-3 py-0.5 text-xs font-black tracking-[0.18em] uppercase"
							>
								Waitlist enabled
							</span>
						{/if}
					{/if}
				</div>

				<!-- Title + Actions row -->
				<div class="flex flex-col gap-6 lg:flex-row lg:items-end lg:justify-between">
					<div class="flex flex-col gap-4">
						<h1
							class="text-surface-950! m-0 text-[clamp(2.6rem,6.5vw,6rem)] leading-[0.88] font-black tracking-[-0.04em] text-balance uppercase italic"
						>
							{event.title || 'Untitled volunteer event'}
						</h1>
						{#if event.summary?.trim()}
							<p class="m-0 max-w-3xl text-lg leading-snug font-medium sm:text-2xl">
								{event.summary.trim()}
							</p>
						{:else if eventType?.description?.trim()}
							<p class="m-0 max-w-3xl text-lg leading-snug font-medium sm:text-xl">
								{eventType.description.trim()}
							</p>
						{/if}
					</div>

					<!-- Manage / Host CTA + Share -->
					<div class="flex shrink-0 flex-wrap items-center gap-3 self-start lg:self-end">
						{#if canManage}
							<a
								href={`/volunteer/${event.slug}/manage`}
								class="bg-surface-950 text-primary-500 hover:bg-secondary-500 hover:text-surface-50 inline-flex min-h-11 min-w-11 items-center justify-center gap-2 px-6 py-3.5 text-sm font-black tracking-wide uppercase transition hover:no-underline"
							>
								<span>Manage</span>
							</a>
							<a
								href={`/volunteer/${event.slug}/edit`}
								class="border-surface-950 text-surface-950 hover:bg-surface-950 hover:text-primary-500 inline-flex min-h-11 min-w-11 items-center justify-center gap-2 border-[3px] px-6 py-3 text-sm font-black tracking-wide uppercase transition hover:no-underline"
							>
								<span>Edit</span>
							</a>
						{:else if hostProfileHref}
							<a
								href={hostProfileHref}
								class="bg-surface-950 text-primary-500 hover:bg-secondary-500 hover:text-surface-50 inline-flex min-h-11 min-w-11 items-center justify-center gap-2 px-6 py-3.5 text-sm font-black tracking-wide uppercase transition hover:no-underline"
							>
								<IconBuilding class="h-4 w-4" />
								<span>{isFlagshipHostGroup ? 'Visit 3 Feet Please' : 'View host profile'}</span>
							</a>
						{/if}
						{#if event.status !== 'draft' && !eventFinished}
							<ShareButton
								title={seoTitle}
								text={seoDescription}
								url={seoCanonical}
								kind="volunteer event"
							/>
						{/if}
					</div>
				</div>
			</div>

			<!-- 3-TILE METADATA BAND -->
			<div class="border-surface-950 grid border-t-[3px] lg:grid-cols-3">
				<!-- 01 / Schedule -->
				<div
					class="bg-surface-950 text-surface-50 border-surface-800 flex flex-col justify-between gap-4 border-b p-6 sm:p-8 lg:border-r lg:border-b-0"
				>
					<p
						class="text-primary-500 m-0 flex items-center gap-2 text-xs font-bold tracking-[0.22em] uppercase"
					>
						<IconCalendar class="h-4 w-4" />
						<span>01 / Schedule</span>
					</p>
					<div class="flex flex-col gap-1">
						<p class="m-0 text-xl leading-tight font-black uppercase italic sm:text-2xl">
							{eventDateLabel(event.event_start, event.event_end, event.timezone)}
						</p>
						<p class="text-surface-300 m-0 text-sm font-bold uppercase">
							{eventTimeLabel(event.event_start, event.event_end, event.timezone)}
						</p>
					</div>
				</div>

				<!-- 02 / Location -->
				<div
					class="bg-secondary-500 text-surface-50 border-surface-950 flex flex-col justify-between gap-4 border-b p-6 sm:p-8 lg:border-r lg:border-b-0"
				>
					<p
						class="text-primary-500 m-0 flex items-center gap-2 text-xs font-bold tracking-[0.22em] uppercase"
					>
						<IconMapPin class="h-4 w-4" />
						<span>02 / Location</span>
					</p>
					<div class="flex flex-col gap-1">
						<p class="m-0 text-xl leading-tight font-black uppercase italic sm:text-2xl">
							{event.location_name || 'Meeting spot coming soon'}
						</p>
						{#if event.location_address}
							<p class="m-0 text-sm opacity-90">{event.location_address}</p>
						{/if}
					</div>
				</div>

				<!-- 03 / Host -->
				<div
					class="bg-tertiary-500 text-surface-950 flex flex-col justify-between gap-4 p-6 sm:p-8"
				>
					<p class="m-0 flex items-center gap-2 text-xs font-bold tracking-[0.22em] uppercase">
						<IconUsers class="h-4 w-4" />
						<span>03 / Host</span>
					</p>
					<div class="flex flex-col gap-1.5">
						<p class="m-0 text-xl leading-tight font-black uppercase italic sm:text-2xl">
							{hostGroup ? hostGroup.name : 'Independent host'}
						</p>
						{#if hostGroup}
							<p class="m-0 text-xs font-bold uppercase">
								{hostLocationLabel() || 'Local volunteer crew'}
							</p>
						{/if}
						{#if contactEmail}
							<a
								href={`mailto:${contactEmail}`}
								class="text-surface-950 inline-flex min-h-11 max-w-full min-w-11 items-center gap-2 py-2 text-xs font-bold break-all underline underline-offset-4"
							>
								<IconMail class="h-4 w-4 shrink-0" />
								{contactEmail}
							</a>
						{/if}
						{#if contactPhone}
							<a
								href={`tel:${contactPhone}`}
								class="text-surface-950 inline-flex min-h-11 min-w-11 items-center gap-2 py-2 text-xs font-bold underline underline-offset-4"
							>
								<IconPhone class="h-4 w-4 shrink-0" />
								{contactPhone}
							</a>
						{/if}
						{#if hostSocialLinks.length || hostWebsite}
							<div class="flex flex-wrap gap-2 pt-1">
								{#if hostWebsite}
									<a
										href={hostWebsite}
										target="_blank"
										rel="noopener noreferrer"
										class="border-surface-950 text-surface-950 hover:bg-surface-950 hover:text-primary-500 inline-flex min-h-11 min-w-11 items-center justify-center border-2 px-3 py-2 text-xs font-black tracking-wide uppercase transition hover:no-underline"
									>
										Website
									</a>
								{/if}
								{#each hostSocialLinks as link (link.key)}
									<a
										href={link.url}
										target="_blank"
										rel="noopener noreferrer"
										class="border-surface-950 text-surface-950 hover:bg-surface-950 hover:text-primary-500 inline-flex min-h-11 min-w-11 items-center justify-center border-2 px-3 py-2 text-xs font-black tracking-wide uppercase transition hover:no-underline"
									>
										{humanizeSlug(link.key)}
									</a>
								{/each}
							</div>
						{/if}
					</div>
				</div>
			</div>

			<!-- Map — flush inside hero -->
			{#if hasCoords}
				<AccessibleMapShell
					regionLabel={`Location map for ${event.title || 'volunteer event'}`}
					lazy
					lazyRootMargin="250px"
					center={[Number(event.latitude), Number(event.longitude)]}
					zoom={13}
					staticMarker={{ lat: Number(event.latitude), lng: Number(event.longitude) }}
					shellClass="border-surface-950 w-full overflow-hidden border-t-[3px]"
					canvasClass="h-64 w-full md:h-80"
				/>
			{/if}
		</header>

		<!-- EVENT FINISHED BANNER -->
		{#if eventFinished}
			<section
				aria-labelledby="event-finished-heading"
				class="bg-tertiary-500 text-surface-950 border-surface-950 flex flex-col gap-5 border-t-[3px] px-6 py-6 sm:px-10 lg:flex-row lg:items-center lg:justify-between lg:px-14"
			>
				<div class="flex items-start gap-4 sm:items-center">
					<span
						class="bg-surface-950 text-primary-500 flex h-12 w-12 shrink-0 items-center justify-center"
					>
						<IconAlertCircle class="h-6 w-6" />
					</span>
					<div>
						<h2
							id="event-finished-heading"
							class="text-surface-950! m-0 text-xl font-black uppercase italic"
						>
							This event has finished
						</h2>
						<p class="m-0 mt-1 text-sm font-medium">
							Sign-ups are closed, but you can pitch in through ongoing roles or browse upcoming
							volunteer events.
						</p>
					</div>
				</div>
				<div class="flex shrink-0 flex-wrap items-center gap-3">
					<a
						href="/get-involved"
						class="group bg-surface-950 text-primary-500 hover:bg-secondary-500 hover:text-surface-50 inline-flex min-h-11 min-w-11 items-center justify-center gap-2 px-5 py-3 text-xs font-black tracking-wide uppercase hover:no-underline motion-safe:transition"
					>
						<span>Explore open roles</span>
						<IconArrowRight
							class="h-4 w-4 shrink-0 motion-safe:transition motion-safe:group-hover:translate-x-1"
						/>
					</a>
					<a
						href="/volunteer"
						class="border-surface-950 text-surface-950 hover:bg-surface-950 hover:text-primary-500 inline-flex min-h-11 min-w-11 items-center justify-center gap-2 border-[3px] px-5 py-2.5 text-xs font-black tracking-wide uppercase hover:no-underline motion-safe:transition"
					>
						<span>Upcoming events</span>
					</a>
				</div>
			</section>
		{/if}

		<!-- OVERVIEW -->
		{#if eventDescriptionHtml}
			<section
				class="bg-surface-950 text-surface-50 border-surface-800 border-b px-6 py-12 sm:px-10 lg:px-14 lg:py-16"
				aria-labelledby="overview-heading"
			>
				<div class="flex flex-col gap-4">
					<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">Briefing</p>
					<h2
						id="overview-heading"
						class="text-surface-50! m-0 text-4xl leading-[0.92] font-black tracking-[-0.03em] uppercase italic sm:text-5xl"
					>
						Overview
					</h2>
				</div>
				<div
					id="volunteer-event-overview-details"
					class="prose prose-invert mt-6 max-w-3xl space-y-4 text-base leading-relaxed [&_a]:inline-block [&_a]:min-h-6 [&_a]:min-w-6 [&_a]:py-0.5 [&_a]:wrap-anywhere [&_a]:pointer-coarse:inline-flex [&_a]:pointer-coarse:min-h-11 [&_a]:pointer-coarse:min-w-11 [&_a]:pointer-coarse:items-center"
				>
					{#if eventFinished || showFullOverview || eventDescriptionPlain.length <= TRUNCATE_LIMIT}
						{@html eventDescriptionHtml}
					{:else}
						<p>{truncateText(eventDescriptionPlain)}</p>
					{/if}
				</div>
				{#if !eventFinished && eventDescriptionPlain.length > TRUNCATE_LIMIT}
					<button
						class="border-surface-50 text-surface-50 hover:bg-primary-500 hover:text-surface-950 hover:border-primary-500 mt-6 inline-flex min-h-11 min-w-11 items-center justify-center border-2 px-5 py-2.5 text-xs font-black tracking-wide uppercase transition"
						type="button"
						aria-expanded={showFullOverview}
						aria-controls="volunteer-event-overview-details"
						onclick={() => (showFullOverview = !showFullOverview)}
					>
						{showFullOverview ? 'Show less' : 'Show full details'}
					</button>
				{/if}
			</section>
		{/if}

		<!-- LOGIN / VOLUNTEER CTA -->
		{#if !user && !eventFinished && !isSponsorshipPreview}
			<section
				bind:this={signInSectionEl}
				class="bg-secondary-500 text-surface-50 border-surface-950 border-b-[3px] px-6 py-12 sm:px-10 lg:px-14 lg:py-16"
				aria-labelledby="ready-volunteer-heading"
			>
				<div class="flex max-w-3xl flex-col gap-4">
					<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
						Step 01 / Sign in
					</p>
					<h2
						id="ready-volunteer-heading"
						class="text-surface-50! m-0 text-4xl leading-[0.92] font-black tracking-[-0.03em] uppercase italic sm:text-5xl"
					>
						Ready to volunteer?
					</h2>
					<p class="m-0 text-base leading-relaxed opacity-90 sm:text-lg">
						Sign in to pick shifts and share the details organizers need.
					</p>
					<button
						bind:this={signInButtonEl}
						type="button"
						class="bg-primary-500 text-surface-950 inline-flex min-h-11 min-w-11 items-center justify-center self-start px-7 py-4 font-black uppercase"
						onclick={() => window.dispatchEvent(new CustomEvent('open-login'))}>Sign in</button
					>
				</div>
			</section>
		{/if}

		<!-- SIGNUP SUCCESS -->
		{#if bulkSubmit.success}
			<section
				class="bg-primary-500 text-surface-950 px-6 py-16 sm:px-10 lg:px-14 lg:py-20"
				transition:motionSafeSlide
			>
				<div class="flex max-w-2xl flex-col gap-5">
					<span class="bg-surface-950 text-primary-500 flex h-14 w-14 items-center justify-center">
						<IconCheckCircle class="h-8 w-8" />
					</span>
					<h2
						id="signup-success-heading"
						bind:this={signupSuccessHeadingEl}
						tabindex="-1"
						class="text-surface-950! m-0 scroll-mt-24 text-4xl leading-[0.9] font-black uppercase italic focus:outline-none sm:text-6xl"
					>
						{bulkSubmit.mode === 'removal'
							? 'Shifts updated'
							: bulkSubmitSummary.heading || 'Thank you for volunteering!'}
					</h2>
					<p class="m-0 text-lg font-medium">
						{bulkSubmit.mode === 'removal'
							? 'Your unchecked shifts have been removed from your schedule.'
							: bulkSubmitSummary.body ||
								'We received your signup and look forward to seeing you there.'}
					</p>
					<div>
						<a
							href="/volunteer/shifts"
							class="bg-surface-950 text-primary-500 hover:bg-secondary-500 hover:text-surface-50 inline-flex min-h-11 min-w-11 items-center justify-center gap-2 px-7 py-4 text-sm font-black tracking-wide uppercase transition hover:no-underline"
						>
							View my shifts
						</a>
					</div>
					{#if bulkSubmit.emailWarning}
						<div
							class="border-surface-950 bg-surface-950 text-warning-300 flex flex-wrap items-center gap-x-2 gap-y-1 border-2 px-4 py-3 text-sm font-medium"
						>
							<p class="m-0" role="status">{bulkSubmit.emailWarning}</p>
							<a
								href="/volunteer/shifts"
								class="text-primary-400 inline-flex items-center py-1 font-bold underline pointer-coarse:min-h-11 pointer-coarse:min-w-11"
							>
								Manage your shifts
							</a>
						</div>
					{/if}
					{#if volunteerSmsSuccess}
						<p
							class="bg-surface-950 text-primary-500 m-0 px-4 py-3 text-xs font-black tracking-wide uppercase"
							role="status"
						>
							{volunteerSmsSuccess}
						</p>
					{/if}
					{#if volunteerSmsRetryNeeded}
						<div class="border-surface-950 flex flex-col gap-4 border-t-[3px] pt-6">
							<SmsInlineSection
								categories={VOLUNTEER_SIGNUP_SMS_CATEGORIES}
								preferences={smsPreferences}
								consentText={smsConsentText}
								loading={smsLoading}
								saving={volunteerSmsSaving}
								tone="lemon"
								eyebrow="Finish optional text setup"
								heading="Retry SMS enrollment"
								selected={volunteerSmsSelected}
								phone={sharedDetails.volunteerPhone ?? ''}
								consentChecked={volunteerSmsConsent}
								showPhoneInput={true}
								phoneError={volunteerPhoneError}
								consentError={volunteerSmsConsentError}
								errorMessage={volunteerSmsError}
								standalone={true}
								submitLabel="Retry SMS signup"
								savingLabel="Retrying…"
								onToggleCategory={(key, checked) => {
									volunteerSmsSelected = { ...volunteerSmsSelected, [key]: checked };
									volunteerPhoneError = '';
									volunteerSmsConsentError = '';
									volunteerSmsError = '';
								}}
								onPhoneChange={(value) => updateSharedDetail('volunteerPhone', value)}
								onConsentChange={(checked) => {
									volunteerSmsConsent = checked;
									volunteerSmsConsentError = '';
									volunteerSmsError = '';
								}}
								onSubmit={retryVolunteerSms}
							/>
						</div>
					{/if}
				</div>
			</section>
		{/if}

		<!-- VOLUNTEER ROLES & SHIFTS -->
		{#if !bulkSubmit.success}
			<section
				id="opportunities"
				class="bg-surface-950 text-surface-50 flex flex-col gap-8 px-6 py-12 sm:px-10 lg:px-14 lg:py-16"
				aria-labelledby="roles-shifts-heading"
			>
				<div class="flex flex-wrap items-end justify-between gap-4">
					<div class="flex flex-col gap-2">
						<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
							Assignments
						</p>
						<h2
							id="roles-shifts-heading"
							class="text-surface-50! m-0 text-4xl leading-[0.92] font-black tracking-[-0.03em] uppercase italic sm:text-6xl"
						>
							{eventFinished ? 'Past roles & shifts' : 'Volunteer roles & shifts'}
						</h2>
					</div>
				</div>

				{#if opportunities.length === 0}
					<div class="border-surface-50 border-t-2 pt-8">
						<p class="text-surface-300 m-0 max-w-xl text-base leading-relaxed">
							No volunteer opportunities defined yet. Organizers can add roles, capacities, and
							shift coverage once planning begins.
						</p>
					</div>
				{:else}
					<div class="flex flex-col gap-6">
						<!-- Instruction banner -->
						{#if !eventFinished && !isSponsorshipPreview}
							{#if !user}
								<div
									class="border-primary-500 text-primary-500 border-l-4 pl-4 text-xs font-black tracking-[0.18em] uppercase"
								>
									<a
										class="inline-flex min-h-11 min-w-11 items-center py-2 underline underline-offset-4"
										href="#ready-volunteer-heading"
									>
										Sign in above to choose shifts and share your details.
									</a>
								</div>
							{:else}
								<div
									class="bg-secondary-500 text-surface-50 flex items-center gap-3 px-4 py-3 text-xs font-black tracking-[0.18em] uppercase"
								>
									<IconArrowDown class="text-primary-500 h-4 w-4 shrink-0" />
									<span>Click on any shift card below to select it.</span>
								</div>
							{/if}
						{/if}

						<div class="border-surface-50 divide-surface-800 divide-y-2 border-t-2">
							{#each opportunities as opportunity, idx (opportunity.id)}
								{@const form = signupForms[opportunity.id] ?? signupFormDefaults[opportunity.id]}
								<article class="flex flex-col gap-6 py-10">
									<header class="flex flex-wrap items-start justify-between gap-4">
										<div class="flex items-start gap-4 sm:gap-6">
											<span
												class="text-tertiary-500 w-10 shrink-0 text-3xl leading-none font-black italic tabular-nums sm:w-14 sm:text-5xl"
											>
												{String(idx + 1).padStart(2, '0')}
											</span>
											<div class="flex flex-col gap-1">
												<p
													class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase"
												>
													{typeLabel(opportunity.opportunity_type)}
												</p>
												<h3
													class="text-surface-50! m-0 text-2xl font-black uppercase italic sm:text-3xl"
												>
													{opportunity.title || 'Untitled role'}
												</h3>
											</div>
										</div>
										<div class="flex flex-wrap items-center gap-2 pl-14 sm:pl-0">
											<span
												class="bg-secondary-500 text-surface-50 px-3 py-1 text-xs font-black tracking-[0.16em] uppercase"
											>
												{signupStatusText(opportunity)}
											</span>
											{#if requiresSignupApproval(event, opportunity)}
												<span
													class="bg-tertiary-500 text-surface-950 px-3 py-1 text-xs font-black tracking-[0.16em] uppercase"
												>
													Approval required
												</span>
											{/if}
										</div>
									</header>

									{#if opportunity.descriptionHtml}
										<div class="lg:pl-20">
											<div
												id={`opportunity-description-${opportunity.id}`}
												class="prose prose-invert max-w-3xl space-y-3 text-sm leading-relaxed [&_a]:inline-block [&_a]:min-h-6 [&_a]:min-w-6 [&_a]:py-0.5 [&_a]:wrap-anywhere [&_a]:pointer-coarse:inline-flex [&_a]:pointer-coarse:min-h-11 [&_a]:pointer-coarse:min-w-11 [&_a]:pointer-coarse:items-center"
											>
												{#if eventFinished || expandedOpportunityDescriptions.has(opportunity.id) || opportunity.descriptionPlain.length <= TRUNCATE_LIMIT}
													{@html opportunity.descriptionHtml}
												{:else}
													<p>{truncateText(opportunity.descriptionPlain)}</p>
												{/if}
											</div>
											{#if !eventFinished && opportunity.descriptionPlain.length > TRUNCATE_LIMIT}
												<button
													class="text-primary-500 hover:text-surface-50 mt-2 inline-flex min-h-11 min-w-11 items-center py-2 text-xs font-black tracking-[0.16em] uppercase transition"
													type="button"
													aria-expanded={expandedOpportunityDescriptions.has(opportunity.id)}
													aria-controls={`opportunity-description-${opportunity.id}`}
													onclick={() => toggleOpportunityDescription(opportunity.id)}
												>
													{expandedOpportunityDescriptions.has(opportunity.id)
														? '↑ Show less'
														: '↓ Show full details'}
												</button>
											{/if}
										</div>
									{/if}

									<div class="lg:pl-20">
										{#if !opportunity.shifts || opportunity.shifts.length === 0}
											<p
												class="border-surface-800 text-surface-300 m-0 border-t border-b py-4 text-sm"
											>
												{eventFinished
													? 'No shift times were listed for this role.'
													: 'Organizers will add shift timing soon. Volunteers can still express interest below.'}
											</p>
										{:else if eventFinished}
											<ul
												class="border-surface-800 divide-surface-800 m-0 list-none divide-y border-t border-b p-0"
											>
												{#each opportunity.shifts as shift (shift.id)}
													{@const approvedCount = getShiftSignupCount(shift.id)}
													{@const waitlistedCount = getShiftWaitlistCount(shift.id)}
													{@const cap = Number(shift.capacity) || 0}
													{@const shiftTzLabel = formatShiftTimezoneLabel(shift)}
													<li class="flex flex-col gap-1.5 py-3">
														<div
															class="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1"
														>
															<p
																class="text-surface-50 m-0 text-sm leading-snug font-bold uppercase"
															>
																{formatShiftRange(shift)}{shiftTzLabel ? ` · ${shiftTzLabel}` : ''}
															</p>
															<div
																class="text-surface-300 shrink-0 text-xs font-bold tracking-[0.12em] uppercase tabular-nums"
															>
																<span
																	>{formatShiftCapacityLabel(approvedCount, cap, {
																		isPast: true
																	})}</span
																>
																{#if waitlistedCount > 0}
																	<span class="ml-2">{waitlistedCount} waitlisted</span>
																{/if}
															</div>
														</div>
														{#if shift.notes}
															<p class="text-surface-300 m-0 text-xs">{shift.notes}</p>
														{/if}
													</li>
												{/each}
											</ul>
										{:else}
											{@const savedActiveShiftIds = getSavedActiveShiftIds(opportunity)}
											<ul class="m-0 grid list-none gap-4 p-0 md:grid-cols-2">
												{#each opportunity.shifts as shift (shift.id)}
													{@const isSelected = form.shiftIds?.includes(shift.id)}
													{@const isUserAssigned = savedActiveShiftIds.includes(shift.id)}
													{@const approvedCount = getShiftSignupCount(shift.id)}
													{@const waitlistedCount = getShiftWaitlistCount(shift.id)}
													{@const calendarLinks = volunteerShiftCalendarLinks(shift, opportunity)}
													{@const cap = Number(shift.capacity) || 0}
													{@const availability = getShiftAvailability({
														approvedCount,
														capacity: cap,
														waitlistEnabled: Boolean(event.waitlist_enabled),
														isUserAssigned
													})}
													{@const pct = cap
														? Math.min(100, Math.round((approvedCount / cap) * 100))
														: 0}
													<li class="flex flex-col gap-2">
														<button
															type="button"
															class={`group relative min-h-11 w-full border-[3px] p-4 text-left transition ${
																isSelected
																	? 'border-primary-500 bg-primary-500 text-surface-950'
																	: availability.isBlocked
																		? 'border-surface-800 bg-surface-900/60 text-surface-400 cursor-not-allowed opacity-70'
																		: availability.canJoinWaitlist
																			? 'border-tertiary-500/80 bg-surface-900 text-surface-50 hover:border-tertiary-400'
																			: 'border-surface-700 bg-surface-900 text-surface-50 hover:border-primary-500'
															}`}
															aria-pressed={user && !isSponsorshipPreview && !availability.isBlocked
																? isSelected
																: undefined}
															disabled={isSponsorshipPreview || availability.isBlocked}
															onclick={() => {
																if (isSponsorshipPreview || availability.isBlocked) return;
																if (!user) {
																	window.dispatchEvent(new CustomEvent('open-login'));
																	return;
																}
																toggleShiftSelection(opportunity.id, shift.id);
															}}
														>
															<!-- capacity bar -->
															{#if cap > 0}
																<div class="bg-surface-800 absolute top-0 right-0 left-0 h-1">
																	<div
																		class="h-full {pct >= 100
																			? 'bg-tertiary-500'
																			: isSelected
																				? 'bg-surface-950'
																				: 'bg-primary-500'}"
																		style="width: {pct}%"
																	></div>
																</div>
															{/if}

															<div class="flex flex-wrap items-center justify-between gap-3 pt-1">
																<div class="flex items-center gap-3">
																	<span
																		class={`flex h-8 w-8 shrink-0 items-center justify-center ${
																			isSelected
																				? 'text-surface-950'
																				: availability.isBlocked
																					? 'text-surface-500'
																					: availability.canJoinWaitlist
																						? 'text-tertiary-400 group-hover:text-tertiary-300'
																						: 'text-surface-300 group-hover:text-primary-500'
																		}`}
																	>
																		<IconCircleCheckBig class="h-7 w-7" />
																	</span>
																	<div class="min-w-0">
																		<p class="m-0 text-sm leading-tight font-black uppercase">
																			{formatShiftRange(shift)}
																		</p>
																		<p
																			class="m-0 mt-1 flex items-center gap-1 text-[11px] font-bold uppercase opacity-80"
																		>
																			<IconClock class="h-3 w-3" />
																			{formatShiftTimezoneLabel(shift)}
																		</p>
																	</div>
																</div>
																<div class="text-right text-xs font-black uppercase tabular-nums">
																	<span
																		class={availability.canJoinWaitlist && !isSelected
																			? 'text-tertiary-400'
																			: ''}
																	>
																		{formatShiftCapacityLabel(approvedCount, cap, {
																			waitlistEnabled: Boolean(event.waitlist_enabled)
																		})}
																	</span>
																	{#if availability.isFull && cap > 0}
																		<p class="m-0 text-[11px] opacity-80">
																			{approvedCount}/{cap} spots filled
																		</p>
																	{/if}
																	{#if waitlistedCount > 0}
																		<p class="m-0 text-[11px]">
																			{waitlistedCount} waitlisted
																		</p>
																	{/if}
																</div>
															</div>
															{#if shift.notes}
																<p class="m-0 mt-2 text-xs opacity-85">{shift.notes}</p>
															{/if}
															{#if !user && !isSponsorshipPreview && !availability.isBlocked}<span
																	class="mt-2 block text-xs font-bold"
																	>{availability.canJoinWaitlist
																		? 'Sign in to join waitlist'
																		: 'Sign in to select'}</span
																>{/if}
														</button>
														{#if !eventFinished && !isShiftPast(shift) && (calendarLinks.googleUrl || calendarLinks.icsUrl)}
															<div class="flex flex-wrap gap-2 text-xs font-bold uppercase">
																{#if calendarLinks.googleUrl}
																	<a
																		href={calendarLinks.googleUrl}
																		target="_blank"
																		rel="noopener noreferrer"
																		class="border-surface-500 text-primary-500 hover:border-primary-500 hover:bg-surface-900 hover:text-surface-50 inline-flex min-h-11 min-w-11 items-center border-2 px-3 py-2 text-xs font-black tracking-wide uppercase transition hover:no-underline"
																		onclick={(eventObj) => eventObj.stopPropagation()}
																	>
																		Add to Google Calendar
																	</a>
																{/if}
																{#if calendarLinks.icsUrl}
																	<a
																		href={calendarLinks.icsUrl}
																		class="border-surface-500 text-primary-500 hover:border-primary-500 hover:bg-surface-900 hover:text-surface-50 inline-flex min-h-11 min-w-11 items-center border-2 px-3 py-2 text-xs font-black tracking-wide uppercase transition hover:no-underline"
																		onclick={(eventObj) => eventObj.stopPropagation()}
																	>
																		Download .ics
																	</a>
																{/if}
															</div>
														{/if}
													</li>
												{/each}
											</ul>
										{/if}
									</div>

									{#if !actionableOpportunities.length && user && !eventFinished && !isSponsorshipPreview}
										<div
											class="border-tertiary-500 text-tertiary-400 flex items-center gap-2 border-l-4 py-1 pl-4 text-xs font-black tracking-[0.16em] uppercase lg:ml-20"
											transition:motionSafeSlide
										>
											<IconArrowUp class="h-4 w-4 shrink-0" />
											<p class="m-0">
												You haven't selected any shifts yet. Pick one above to get started.
											</p>
										</div>
									{/if}
								</article>
							{/each}
						</div>
					</div>
				{/if}
			</section>
		{/if}

		<!-- COMPLETE SIGNUP (authenticated) -->
		{#if user && !bulkSubmit.success && !eventFinished && !isSponsorshipPreview}
			<section
				bind:this={completeSignupSectionEl}
				class="bg-secondary-500 text-surface-50 border-surface-950 border-t-[3px] px-6 py-12 sm:px-10 lg:px-14 lg:py-16"
				transition:motionSafeSlide
				aria-labelledby="complete-signup-heading"
			>
				<div class="flex flex-col gap-8">
					<div class="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
						<div>
							<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
								Final step
							</p>
							<h2
								id="complete-signup-heading"
								bind:this={completeSignupHeadingEl}
								tabindex="-1"
								class="text-surface-50! m-0 mt-1 scroll-mt-24 text-3xl leading-[0.92] font-black tracking-[-0.03em] uppercase italic focus:outline-none sm:text-5xl"
							>
								Complete your volunteer signup
							</h2>
						</div>
						<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.16em] uppercase">
							Signed in as {user.email}
						</p>
					</div>

					{#if selectedOpportunities.length}
						<div
							class="border-surface-950 flex flex-col gap-6 border-t-[3px] pt-6"
							transition:motionSafeSlide
						>
							<h3 class="text-primary-500! m-0 text-sm font-black tracking-[0.22em] uppercase">
								Selected shifts
							</h3>
							{#each selectedOpportunities as opportunity (opportunity.id)}
								{@const form = signupForms[opportunity.id] ?? signupFormDefaults[opportunity.id]}
								{@const selectedShifts = getSelectedShiftEntries(opportunity, form)}
								{@const opportunityQuestions = getQuestionsForOpportunity(opportunity.id)}
								<article class="flex flex-col gap-4" transition:motionSafeSlide>
									<VolunteerSelectedShifts
										{selectedShifts}
										{opportunity}
										requiresSelection={false}
										onRemoveShift={(shiftId) => toggleShiftSelection(opportunity.id, shiftId)}
										onEmptyAfterRemove={restoreSelectedShiftsFallbackFocus}
										optionalSelectionMessage="No shifts selected."
									/>
									{#if opportunityQuestions.length}
										<VolunteerQuestionFields
											questions={opportunityQuestions}
											values={form.questionResponses ?? {}}
											errors={form.questionErrors ?? {}}
											onChange={(questionId, value) => {
												editedOpportunityQuestionKeys.add(`${opportunity.id}:${questionId}`);
												const nextResponses = {
													...(form.questionResponses ?? {}),
													[questionId]: value
												};
												const nextErrors = { ...(form.questionErrors ?? {}) };
												if (nextErrors[questionId]) delete nextErrors[questionId];
												updateSignupForm(opportunity.id, {
													questionResponses: nextResponses,
													questionErrors: nextErrors
												});
												if (bulkSubmit.error) {
													bulkSubmit = { ...bulkSubmit, error: '' };
												}
											}}
										/>
									{/if}
								</article>
							{/each}
						</div>
					{:else if removalOpportunities.length}
						<p class="text-primary-500 m-0 text-sm font-bold uppercase">
							Saved shifts unchecked. Submit below to remove your shift signups.
						</p>
					{:else}
						<p class="text-primary-500 m-0 text-sm font-bold uppercase">
							Select at least one shift above to review your signup details.
						</p>
					{/if}

					<!-- Volunteer details (ruled section, no nested card) -->
					<div class="border-surface-950 flex flex-col gap-5 border-t-[3px] pt-6">
						<div class="flex flex-col gap-1">
							<h3 class="text-surface-50! m-0 text-xl font-black uppercase italic sm:text-2xl">
								Volunteer details &amp; questions
							</h3>
							<p class="m-0 text-xs opacity-85">
								These contact details apply to every role you sign up for above.
							</p>
						</div>
						<VolunteerContactFields
							values={sharedDetails}
							onChange={updateSharedDetail}
							disabled={bulkSubmit.loading}
							phoneRequired={selectedOpportunities.length > 0 &&
								selectedVolunteerSmsKeys.length > 0}
							phoneError={volunteerPhoneError}
						/>
						{#if selectedOpportunities.length > 0}
							<div class="border-surface-950 border-t-2 pt-5" transition:motionSafeSlide>
								<SmsInlineSection
									categories={VOLUNTEER_SIGNUP_SMS_CATEGORIES}
									preferences={smsPreferences}
									consentText={smsConsentText}
									loading={smsLoading}
									saving={bulkSubmit.loading}
									tone="violet"
									eyebrow="Optional text updates"
									selected={volunteerSmsSelected}
									phone={sharedDetails.volunteerPhone ?? ''}
									consentChecked={volunteerSmsConsent}
									showPhoneInput={false}
									consentError={volunteerSmsConsentError}
									errorMessage={volunteerSmsError}
									onToggleCategory={(key, checked) => {
										volunteerSmsSelected = { ...volunteerSmsSelected, [key]: checked };
										volunteerPhoneError = '';
										volunteerSmsConsentError = '';
										volunteerSmsError = '';
									}}
									onConsentChange={(checked) => {
										volunteerSmsConsent = checked;
										volunteerSmsConsentError = '';
										volunteerSmsError = '';
									}}
								/>
							</div>
						{/if}
						{#if eventQuestions.length}
							<VolunteerQuestionFields
								questions={eventQuestions}
								values={eventQuestionResponses}
								errors={eventQuestionErrors}
								onChange={(questionId, value) => updateEventQuestionResponse(questionId, value)}
							/>
						{/if}
					</div>

					<!-- Submit -->
					<div class="border-surface-950 flex flex-col gap-3 border-t-[3px] pt-6">
						<p class="m-0 text-xs opacity-85">
							We'll send confirmations to the contact details above once you submit.
						</p>
						<button
							bind:this={completeSignupSubmitEl}
							type="button"
							class="bg-primary-500 text-surface-950 hover:bg-surface-50 inline-flex min-h-11 w-full items-center justify-center gap-2 px-7 py-4 text-base font-black tracking-wide uppercase transition disabled:opacity-40 {bulkSubmit.loading
								? 'motion-safe:animate-pulse'
								: ''}"
							disabled={bulkSubmit.loading || actionableOpportunities.length === 0}
							onclick={handleBulkSignupSubmission}
						>
							{#if bulkSubmit.loading}
								<IconLoader class="h-5 w-5 motion-safe:animate-spin" />
								Processing…
							{:else if selectedOpportunities.length === 0 && removalOpportunities.length > 0}
								Update my shifts
							{:else}
								Sign me up!
							{/if}
						</button>
						{#if actionableOpportunities.length === 0 && !bulkSubmit.loading}
							<p class="text-primary-500 m-0 text-center text-xs font-bold uppercase">
								Select at least one shift above to enable the button.
							</p>
						{/if}
						{#if bulkSubmit.error}
							<p
								role="alert"
								class="bg-tertiary-500 text-surface-950 m-0 px-4 py-3 text-xs font-black uppercase"
							>
								{bulkSubmit.error}
							</p>
						{/if}
					</div>
				</div>
			</section>
		{/if}

		<!-- HAVE A QUESTION (collapsible) -->
		{#if !eventFinished && !isSponsorshipPreview && organizerEmail}
			<section
				class="bg-surface-950 text-surface-50 border-surface-800 border-t-[3px] px-6 py-10 sm:px-10 lg:px-14"
			>
				<button
					type="button"
					class="text-surface-50 hover:text-primary-500 flex min-h-11 w-full items-center justify-between py-2 text-left transition"
					aria-expanded={showQuestion}
					aria-controls={showQuestion ? 'volunteer-question-panel' : undefined}
					onclick={() => (showQuestion = !showQuestion)}
				>
					<span class="text-2xl font-black uppercase italic sm:text-3xl">Have a question?</span>
					<IconChevronDown
						class="text-primary-500 h-6 w-6 motion-safe:transition-transform motion-safe:duration-300 {showQuestion
							? 'rotate-180'
							: ''}"
					/>
				</button>

				{#if showQuestion}
					<div
						id="volunteer-question-panel"
						class="border-surface-800 mt-4 border-t pt-6"
						transition:motionSafeSlide
					>
						<p class="text-surface-300 m-0 max-w-2xl text-sm">
							Send the event organizer a message. We'll share your email address so they can reply
							directly.
						</p>
						{#if questionStatus.success}
							<div
								role="status"
								class="bg-primary-500 text-surface-950 mt-4 px-5 py-4 text-sm font-black uppercase"
								transition:motionSafeSlide
							>
								{questionStatus.success}
							</div>
						{:else}
							<form
								class="mt-6 flex max-w-3xl flex-col gap-5"
								onsubmit={handleQuestionSubmit}
								transition:motionSafeSlide
							>
								<div class="grid gap-4 md:grid-cols-2">
									<label class="flex flex-col gap-1.5 text-xs font-bold tracking-[0.2em] uppercase">
										<span class="text-primary-500">Your email</span>
										<input
											type="email"
											class="border-surface-50 bg-surface-900 text-surface-50 focus-visible:outline-primary-500 min-h-11 border-2 px-4 py-3 text-base font-medium focus-visible:outline-2 focus-visible:outline-offset-[-2px]"
											autocomplete="email"
											required
											aria-invalid={Boolean(questionErrors.replyTo) || undefined}
											aria-describedby={questionErrors.replyTo
												? 'organizer-question-reply-to-error'
												: undefined}
											value={questionForm.replyTo}
											oninput={(event) => updateQuestionField('replyTo', event.currentTarget.value)}
										/>
										{#if questionErrors.replyTo}
											<span
												id="organizer-question-reply-to-error"
												role="alert"
												class="text-tertiary-400 text-[11px] tracking-normal normal-case"
											>
												{questionErrors.replyTo}
											</span>
										{/if}
									</label>
									<label class="flex flex-col gap-1.5 text-xs font-bold tracking-[0.2em] uppercase">
										<span class="text-primary-500">Subject</span>
										<input
											type="text"
											class="border-surface-50 bg-surface-900 text-surface-50 focus-visible:outline-primary-500 min-h-11 border-2 px-4 py-3 text-base font-medium focus-visible:outline-2 focus-visible:outline-offset-[-2px]"
											required
											minlength="3"
											aria-invalid={Boolean(questionErrors.subject) || undefined}
											aria-describedby={questionErrors.subject
												? 'organizer-question-subject-error'
												: undefined}
											value={questionForm.subject}
											oninput={(event) => updateQuestionField('subject', event.currentTarget.value)}
										/>
										{#if questionErrors.subject}
											<span
												id="organizer-question-subject-error"
												role="alert"
												class="text-tertiary-400 text-[11px] tracking-normal normal-case"
											>
												{questionErrors.subject}
											</span>
										{/if}
									</label>
								</div>
								<label class="flex flex-col gap-1.5 text-xs font-bold tracking-[0.2em] uppercase">
									<span class="text-primary-500">Message</span>
									<textarea
										class="border-surface-50 bg-surface-900 text-surface-50 focus-visible:outline-primary-500 border-2 px-4 py-3 text-base font-medium focus-visible:outline-2 focus-visible:outline-offset-[-2px]"
										required
										rows="4"
										aria-invalid={Boolean(questionErrors.message) || undefined}
										aria-describedby={questionErrors.message
											? 'organizer-question-message-error'
											: undefined}
										bind:value={questionForm.message}></textarea>
									{#if questionErrors.message}
										<span
											id="organizer-question-message-error"
											role="alert"
											class="text-tertiary-400 text-[11px] tracking-normal normal-case"
										>
											{questionErrors.message}
										</span>
									{/if}
								</label>
								{#if !questionStatus.success && questionStatus.error}
									<p
										role="alert"
										class="bg-tertiary-500 text-surface-950 m-0 px-4 py-2 text-xs font-black uppercase"
									>
										{questionStatus.error}
									</p>
								{/if}
								<div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
									<button
										type="submit"
										class="bg-primary-500 text-surface-950 hover:bg-surface-50 inline-flex min-h-11 min-w-11 items-center justify-center gap-2 px-6 py-3.5 text-sm font-black tracking-wide uppercase transition"
										disabled={questionStatus.loading}
									>
										{#if questionStatus.loading}
											<IconLoader class="h-4 w-4 motion-safe:animate-spin" />
										{/if}
										<span>Send question</span>
									</button>
									{#if !questionStatus.success && !questionStatus.error}
										<p class="text-surface-300 m-0 text-xs">
											Responses will go to {questionForm.replyTo || 'your email'}.
										</p>
									{/if}
								</div>
							</form>
						{/if}
					</div>
				{/if}
			</section>
		{:else if !eventFinished && !isSponsorshipPreview}
			<section
				class="bg-surface-950 text-surface-50 border-surface-800 border-t-[3px] px-6 py-10 sm:px-10 lg:px-14"
			>
				<h2 class="text-surface-50! m-0 text-2xl font-black uppercase italic">
					Organizer contact coming soon
				</h2>
				<p class="text-surface-300 m-0 mt-2 max-w-xl text-sm">
					We're getting the organizer's contact information ready. Please check back later if you
					need to get in touch.
				</p>
			</section>
		{/if}

		{#if showStickyVolunteerBar && !eventFinished && !bulkSubmit.success && !isSponsorshipPreview}
			<div
				role="region"
				aria-label={user ? 'Selected shift signup actions' : 'Volunteer sign-in actions'}
				data-testid="sticky-volunteer-signup-bar"
				class="bg-surface-950 text-surface-50 border-primary-500 fixed inset-x-0 bottom-0 z-30 border-t-[3px] pb-[env(safe-area-inset-bottom)] md:hidden"
			>
				<div class="flex items-center justify-between gap-3 px-4 py-2.5">
					{#if user}
						<div class="min-w-0 flex-1" aria-live="polite">
							<p class="text-primary-500 m-0 text-[0.68rem] font-bold tracking-[0.18em] uppercase">
								{selectedShiftCount > 0 || removalOpportunities.length > 0
									? 'Ready to submit'
									: 'Pick shifts'}
							</p>
							<p class="text-surface-50 m-0 truncate text-xs font-black tracking-wide uppercase">
								{selectedShiftCount === 1
									? '1 shift selected'
									: selectedShiftCount === 0 && removalOpportunities.length > 0
										? 'Saved shifts unchecked'
										: `${selectedShiftCount} shifts selected`}
							</p>
						</div>
						<button
							type="button"
							class="bg-primary-500 text-surface-950 hover:bg-surface-50 inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1.5 px-4 py-2.5 text-xs font-black tracking-[0.14em] uppercase transition"
							onclick={scrollToCompleteSignup}
						>
							<span
								>{selectedShiftCount > 0
									? 'Complete signup'
									: removalOpportunities.length > 0
										? 'Update my shifts'
										: 'Review signup'}</span
							>
							<IconArrowDown class="h-4 w-4 shrink-0" />
						</button>
					{:else}
						<div class="min-w-0 flex-1">
							<p class="text-primary-500 m-0 text-[0.68rem] font-bold tracking-[0.18em] uppercase">
								Volunteer signup
							</p>
							<p class="text-surface-50 m-0 truncate text-xs font-black tracking-wide uppercase">
								Sign in to claim a role
							</p>
						</div>
						<button
							type="button"
							class="bg-primary-500 text-surface-950 hover:bg-surface-50 inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center px-4 py-2.5 text-xs font-black tracking-[0.14em] uppercase transition"
							onclick={(eventObj) => {
								eventObj.stopPropagation();
								window.dispatchEvent(new CustomEvent('open-login'));
							}}
						>
							Sign in
						</button>
					{/if}
				</div>
			</div>
		{/if}
	{/if}
	<LiveStatusRegion
		id="volunteer-signup-live-status"
		message={bulkSubmit.success}
		announceKey={bulkStatusSeq}
	/>
</div>
