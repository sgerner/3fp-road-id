<script>
	import LandmarkAside from '#lib/components/ui/LandmarkAside.svelte';
	import ShareButton from '#lib/components/ui/ShareButton.svelte';
	import { classifyExternalRideUrl, normalizeExternalRideUrl } from '#lib/rides/externalLinks';
	import { DEFAULT_RIDE_IMAGE_URL, getRideImages } from '#lib/rides/media';
	import { optimizedImageUrl, watchImageError } from '#lib/media/optimized';
	import { onMount } from 'svelte';
	import { page } from '$app/state';
	import { navigateAfterMutation, refreshPageData } from '#lib/client/navigation';
	import IconBadgeInfo from '@lucide/svelte/icons/badge-info';
	import IconArrowUpRight from '@lucide/svelte/icons/arrow-up-right';
	import IconCalendarClock from '@lucide/svelte/icons/calendar-clock';
	import IconImage from '@lucide/svelte/icons/image';
	import IconMapPin from '@lucide/svelte/icons/map-pin';
	import IconUsers from '@lucide/svelte/icons/users';
	import IconRoute from '@lucide/svelte/icons/route';
	import IconShieldQuestion from '@lucide/svelte/icons/shield-question-mark';
	import SmsPreferencesSheet from '#lib/components/sms/SmsPreferencesSheet.svelte';
	import AccessibleMapShell from '#lib/components/map/AccessibleMapShell.svelte';
	import { isValidLatLng, parseCoordinate } from '#lib/map/leaflet';
	import { escapeHtml } from '#lib/markdown';
	import { buildGoogleCalendarUrl, eventLocation } from '#lib/calendar/links';
	import { formatRideSchedule, getTimezoneBadge, getViewerTimezone } from '#lib/calendar/monthGrid';
	import SeoHead from '#lib/components/seo/SeoHead.svelte';
	import { getAssistantContext } from '#lib/ai/assistantContext.svelte.js';
	import {
		buildAbsoluteUrl,
		buildCanonicalUrl,
		cleanSeoText,
		limitSeoText,
		resolveSeoImageUrl
	} from '#lib/seo';

	const { data } = $props();
	const assistantContext = getAssistantContext();
	const ride = $derived.by(() => data?.ride ?? null);
	const activity = $derived.by(() => ride?.activity ?? null);
	const rideDetails = $derived.by(() => ride?.rideDetails ?? {});
	/** @type {Record<string, boolean>} */
	let failedImageUrls = $state({});

	/**
	 * @param {string | null | undefined} url
	 */
	function markImageFailed(url) {
		if (!url || failedImageUrls[url]) return;
		failedImageUrls = { ...failedImageUrls, [url]: true };
	}

	const rideImageSources = $derived.by(() => getRideImages(rideDetails));
	const imageAltByUrl = $derived.by(() =>
		rideDetails?.image_alt_by_url &&
		typeof rideDetails.image_alt_by_url === 'object' &&
		!Array.isArray(rideDetails.image_alt_by_url)
			? rideDetails.image_alt_by_url
			: {}
	);
	/**
	 * @param {string | null | undefined} rawUrl
	 * @param {string} fallbackAlt
	 */
	function resolveRideImageAlt(rawUrl, fallbackAlt) {
		if (!rawUrl || rawUrl === DEFAULT_RIDE_IMAGE_URL) return fallbackAlt;
		const custom = safeTrimText(imageAltByUrl[rawUrl]);
		return custom || fallbackAlt;
	}
	const rideImages = $derived.by(() =>
		rideImageSources.map((image) =>
			optimizedImageUrl(image, { width: 768, height: 512, quality: 64 })
		)
	);
	const rawLeadRideImage = $derived.by(
		() => optimizedImageUrl(rideImageSources[0], { width: 1200, height: 576, quality: 68 }) || null
	);
	const leadRideImage = $derived.by(() =>
		rawLeadRideImage && !failedImageUrls[rawLeadRideImage]
			? rawLeadRideImage
			: DEFAULT_RIDE_IMAGE_URL
	);
	const leadRideImageAlt = $derived.by(() => {
		const fallback = activity?.title || 'Ride';
		if (leadRideImage === DEFAULT_RIDE_IMAGE_URL) return fallback;
		return resolveRideImageAlt(rideImageSources[0], fallback);
	});
	const authFlag = $derived((page && page.url && page.url.searchParams.get('auth')) || '');
	const occurrences = $derived.by(() => ride?.occurrences ?? []);
	let rsvpLoadingId = $state('');
	let rsvpError = $state('');
	let localRsvpByOccurrence = $state({});
	let hasSubmittedGoingRsvp = $state(false);
	let lastRideId = $state(null);
	let claimLoading = $state(false);
	let claimError = $state('');
	let selectedOccurrenceId = $state(null);
	let visibleOccurrenceCount = $state(5);
	let nowMs = $state(Date.now());
	/** @type {HTMLDivElement | null} */
	let heroRsvpEl = $state(null);
	let showStickyRsvpBar = $state(false);
	let viewerTimezone = $state('UTC');

	const MAX_FINISH_DISTANCE_KM = 500;
	const OCCURRENCE_BATCH_SIZE = 10;

	const canManage = $derived(Boolean(data?.canManage));
	const isSponsorshipPreview = $derived(Boolean(data?.isSponsorshipPreview));
	const sponsorshipPreviewRequest = $derived(data?.sponsorshipPreviewRequest ?? null);
	const currentUser = $derived(data?.currentUser ?? null);
	const upcomingOccurrences = $derived(
		occurrences.filter((occurrence) => isUpcomingOccurrence(occurrence))
	);
	const visibleDifficultyLevels = $derived(
		(ride?.difficultyLevels ?? []).filter(
			(level) => level?.name && String(level.name).trim().toLowerCase() !== 'uncategorized'
		)
	);
	const visibleRidingDisciplines = $derived(
		(ride?.ridingDisciplines ?? []).filter(
			(discipline) =>
				discipline?.name && String(discipline.name).trim().toLowerCase() !== 'uncategorized'
		)
	);
	function safeTrimText(value) {
		return value == null ? '' : String(value).trim();
	}
	function normalizeComparableText(value) {
		return safeTrimText(value).replace(/\s+/g, ' ').toLowerCase();
	}
	function normalizeLocationKey(value) {
		return safeTrimText(value)
			.toLowerCase()
			.replace(/[^\p{L}\p{N}]+/gu, ' ')
			.trim();
	}
	function isSameLocationText(left, right) {
		const normalizedLeft = normalizeLocationKey(left);
		const normalizedRight = normalizeLocationKey(right);
		return Boolean(normalizedLeft && normalizedRight && normalizedLeft === normalizedRight);
	}
	function haversineDistanceKm(startLat, startLng, endLat, endLng) {
		if (!isValidLatLng(startLat, startLng) || !isValidLatLng(endLat, endLng)) {
			return null;
		}
		const lat1 = (Number(parseCoordinate(startLat)) * Math.PI) / 180;
		const lat2 = (Number(parseCoordinate(endLat)) * Math.PI) / 180;
		const dLat = lat2 - lat1;
		const dLng =
			((Number(parseCoordinate(endLng)) - Number(parseCoordinate(startLng))) * Math.PI) / 180;
		const sinLat = Math.sin(dLat / 2);
		const sinLng = Math.sin(dLng / 2);
		const a = sinLat * sinLat + Math.cos(lat1) * Math.cos(lat2) * sinLng * sinLng;
		return 2 * 6371 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
	}

	const selectedOccurrence = $derived(
		upcomingOccurrences.find(
			(occurrence) => String(occurrence.id) === String(selectedOccurrenceId)
		) ??
			upcomingOccurrences[0] ??
			null
	);
	const selectedTitle = $derived(
		safeTrimText(selectedOccurrence?.title_override) || safeTrimText(activity?.title) || 'Ride'
	);
	const hasSelectedTitleOverride = $derived(
		Boolean(
			safeTrimText(selectedOccurrence?.title_override) &&
			safeTrimText(selectedOccurrence?.title_override) !== safeTrimText(activity?.title)
		)
	);
	const selectedStartLocationName = $derived(
		safeTrimText(selectedOccurrence?.start_location_name) ||
			safeTrimText(activity?.start_location_name)
	);
	const selectedStartLocationAddress = $derived(
		safeTrimText(selectedOccurrence?.start_location_address) ||
			safeTrimText(activity?.start_location_address)
	);
	const distinctStartLocationAddress = $derived(
		selectedStartLocationAddress &&
			!isSameLocationText(selectedStartLocationAddress, selectedStartLocationName)
			? selectedStartLocationAddress
			: ''
	);
	const hasSelectedStartOverride = $derived(
		Boolean(
			(safeTrimText(selectedOccurrence?.start_location_name) &&
				safeTrimText(selectedOccurrence?.start_location_name) !==
					safeTrimText(activity?.start_location_name)) ||
			(safeTrimText(selectedOccurrence?.start_location_address) &&
				safeTrimText(selectedOccurrence?.start_location_address) !==
					safeTrimText(activity?.start_location_address))
		)
	);
	const selectedEndLocationName = $derived(
		safeTrimText(selectedOccurrence?.end_location_name) ||
			safeTrimText(rideDetails?.end_location_name)
	);
	const selectedEndLocationAddress = $derived(resolveEffectiveEndAddress(selectedOccurrence));
	const distinctEndLocationAddress = $derived(
		selectedEndLocationAddress &&
			!isSameLocationText(selectedEndLocationAddress, selectedEndLocationName) &&
			!isSameLocationText(selectedEndLocationAddress, selectedStartLocationAddress)
			? selectedEndLocationAddress
			: ''
	);
	const hasSelectedEndOverride = $derived(
		Boolean(
			(safeTrimText(selectedOccurrence?.end_location_name) &&
				safeTrimText(selectedOccurrence?.end_location_name) !==
					safeTrimText(rideDetails?.end_location_name)) ||
			(safeTrimText(selectedOccurrence?.end_location_address) &&
				selectedEndLocationAddress &&
				safeTrimText(selectedOccurrence?.end_location_address) !==
					safeTrimText(rideDetails?.end_location_address))
		)
	);
	const participantListVisible = $derived(
		canManage || rideDetails?.participant_visibility !== 'private'
	);
	const visibleOccurrences = $derived(upcomingOccurrences.slice(0, visibleOccurrenceCount));
	const canClaim = $derived(
		!isSponsorshipPreview &&
			Boolean(currentUser?.id) &&
			!activity?.host_user_id &&
			!activity?.host_group_id
	);
	const isUnclaimed = $derived(!activity?.host_user_id && !activity?.host_group_id);
	const externalEventUrl = $derived(
		normalizeExternalRideUrl(rideDetails?.external_event_url ?? ride?.external_event_url) ?? ''
	);
	const externalGroupUrl = $derived(
		normalizeExternalRideUrl(
			rideDetails?.external_group_url ??
				(ride && 'external_group_url' in ride ? ride.external_group_url : null)
		) ?? ''
	);
	const primaryExternalUrl = $derived(externalEventUrl || (isUnclaimed ? externalGroupUrl : ''));
	const externalOrganizerName = $derived(
		String(rideDetails?.external_organizer_name ?? ride?.external_organizer_name ?? '').trim()
	);
	const externalLinkMeta = $derived(classifyExternalRideUrl(primaryExternalUrl));
	const externalActionLabel = $derived(externalLinkMeta?.heroLabel ?? '');
	const showLocalRsvp = $derived(!isSponsorshipPreview && !isUnclaimed && !externalEventUrl);
	const showUnclaimedRsvpNotice = $derived(
		!isSponsorshipPreview && isUnclaimed && !externalLinkMeta?.isRegistration
	);
	const openRideParticipation = $derived.by(() => {
		if (externalLinkMeta?.isRegistration) {
			return {
				mode: 'external_register',
				label: externalActionLabel,
				detail: externalOrganizerName
					? `Hosted by ${externalOrganizerName}`
					: 'External signup link',
				externalEventUrl: primaryExternalUrl,
				targetSelector: '#ride-rsvp-actions'
			};
		}
		if (isUnclaimed) {
			return {
				mode: 'unclaimed',
				label: 'Unclaimed ride · Local RSVP off',
				detail: `${ride?.recurrenceRule ? 'Claim Ride Series' : 'Claim Ride'} to enable 3FP RSVPs`,
				externalEventUrl: '',
				targetSelector: '#unclaimed-heading'
			};
		}
		if (externalEventUrl || !selectedOccurrence) {
			return {
				mode: externalEventUrl ? 'external_info' : 'closed',
				label: externalActionLabel || 'RSVP closed',
				detail: '3FP RSVP is unavailable',
				externalEventUrl,
				targetSelector: '#ride-rsvp-actions'
			};
		}
		return {
			mode: 'local_rsvp',
			label: 'On-page 3FP RSVP',
			detail: currentUser ? 'RSVP on this page' : 'Log in on this page to RSVP',
			externalEventUrl: '',
			targetSelector: '#ride-rsvp-actions'
		};
	});
	const hasActiveGoingRsvp = $derived(
		Boolean(currentUser?.id) &&
			upcomingOccurrences.some((occurrence) => currentUserRsvp(occurrence)?.status === 'going')
	);
	const showSmsPreferences = $derived(
		showLocalRsvp &&
			Boolean(currentUser?.id) &&
			!isSponsorshipPreview &&
			upcomingOccurrences.length > 0 &&
			(hasActiveGoingRsvp || hasSubmittedGoingRsvp)
	);
	const distinctPaceNotes = $derived.by(() => {
		const pace = String(rideDetails?.pace_notes ?? '').trim();
		if (!pace) return '';
		const summary = String(activity?.summary ?? '').trim();
		const description = String(activity?.description ?? '').trim();
		if (summary && pace.toLowerCase() === summary.toLowerCase()) return '';
		if (description && pace.toLowerCase() === description.toLowerCase()) return '';
		return pace;
	});
	const distinctDescription = $derived.by(() => {
		const description = String(activity?.description ?? '')
			.replace(/\r\n?/g, '\n')
			.trim();
		if (!description) return '';
		const summary = String(activity?.summary ?? '')
			.replace(/\r\n?/g, '\n')
			.trim();
		if (!summary) return description;
		if (normalizeComparableText(description) === normalizeComparableText(summary)) {
			return '';
		}
		const [firstParagraph, ...restParagraphs] = description.split(/\n\s*\n/);
		if (normalizeComparableText(firstParagraph) === normalizeComparableText(summary)) {
			return restParagraphs.join('\n\n').trim();
		}
		const isTruncatedEllipsis = /(?:\.{3}|…)\s*$/.test(summary);
		if (
			!isTruncatedEllipsis &&
			description.toLowerCase().startsWith(summary.toLowerCase()) &&
			(description.length === summary.length ||
				/[.,!?;:]$/.test(summary) ||
				/^[\s.,!?;:\-–—\n]/.test(description.slice(summary.length)))
		) {
			return description
				.slice(summary.length)
				.replace(/^(?:[.,!?;:\-–—]+\s*|\s+)/, '')
				.trim();
		}
		return description;
	});
	const heroLocationLabel = $derived.by(() => {
		const rawName = selectedStartLocationName;
		if (rawName && rawName.toLowerCase() !== 'meetup event') return rawName;
		const rawAddress = selectedStartLocationAddress;
		if (!rawAddress) return '';
		return (
			rawAddress
				.split(',')
				.map((part) => part.trim())
				.find(Boolean) || ''
		);
	});
	const heroSubtitleParts = $derived.by(() => {
		/** @type {string[]} */
		const parts = [];
		const seen = new Set();
		const organizerCandidate =
			!activity?.host_group_id &&
			externalOrganizerName &&
			!isSameLocationText(externalOrganizerName, heroLocationLabel)
				? safeTrimText(externalOrganizerName)
				: '';
		const candidates = [
			organizerCandidate,
			safeTrimText(heroLocationLabel),
			selectedOccurrence ? safeTrimText(occurrenceLabel(selectedOccurrence)) : ''
		];
		for (const candidate of candidates) {
			if (!candidate) continue;
			const key = normalizeLocationKey(candidate);
			if (seen.has(key)) continue;
			seen.add(key);
			parts.push(candidate);
		}
		return parts;
	});
	const claimLabel = $derived(ride?.recurrenceRule ? 'Claim Ride Series' : 'Claim Ride');
	const selectedCalendarLinks = $derived(selectedOccurrenceCalendarLinks());
	const seoTitle = $derived(cleanSeoText(activity?.title || 'Ride'));
	const seoDescription = $derived(
		limitSeoText(
			activity?.summary ||
				activity?.description ||
				`${seoTitle} on 3 Feet Please with route details, RSVP links, and calendar downloads.`,
			165
		)
	);
	const seoCanonical = $derived(buildCanonicalUrl(page.url, ['auth', 'returnTo']));
	const seoImage = $derived(resolveSeoImageUrl(leadRideImage, page.url.origin));
	const seoStructuredData = $derived.by(() => {
		const breadcrumbs = {
			'@context': 'https://schema.org',
			'@type': 'BreadcrumbList',
			itemListElement: [
				{
					'@type': 'ListItem',
					position: 1,
					name: 'Rides',
					item: buildAbsoluteUrl(page.url.origin, '/ride')
				},
				{
					'@type': 'ListItem',
					position: 2,
					name: seoTitle,
					item: seoCanonical
				}
			]
		};
		const rideEvent = {
			'@context': 'https://schema.org',
			'@type': 'Event',
			name: selectedTitle || seoTitle,
			description: seoDescription,
			url: seoCanonical,
			image: seoImage || undefined,
			startDate: selectedOccurrence?.starts_at || activity?.starts_at || undefined,
			endDate: selectedOccurrence?.ends_at || activity?.ends_at || undefined,
			eventAttendanceMode: 'https://schema.org/OfflineEventAttendanceMode',
			location:
				selectedStartLocationName || selectedStartLocationAddress
					? {
							'@type': 'Place',
							name: selectedStartLocationName || selectedStartLocationAddress || undefined,
							address: selectedStartLocationAddress || undefined
						}
					: undefined
		};
		return [breadcrumbs, rideEvent];
	});
	const urlPattern = /(?:https?:\/\/|www\.)[^\s<]+/gi;
	const maxLinkLabelLength = 88;

	function splitTrailingPunctuation(url) {
		let value = url;
		let trailing = '';
		while (/[.,!?;:]$/.test(value)) {
			trailing = value.slice(-1) + trailing;
			value = value.slice(0, -1);
		}
		if (value.endsWith(')') && !value.includes('(')) {
			trailing = ')' + trailing;
			value = value.slice(0, -1);
		}
		return { value, trailing };
	}

	function truncateMiddle(text, max = maxLinkLabelLength) {
		if (text.length <= max) return text;
		const head = Math.max(12, Math.floor((max - 1) * 0.68));
		const tail = Math.max(8, max - head - 1);
		return `${text.slice(0, head)}…${text.slice(-tail)}`;
	}

	function formatLinkLabel(href, rawValue) {
		try {
			const url = new URL(href);
			const host = url.hostname.replace(/^www\./i, '');
			const path = url.pathname === '/' ? '' : url.pathname;
			const query = url.search ? url.search : '';
			const hash = url.hash ? url.hash : '';
			const full = `${host}${path}${query}${hash}`;
			if (full.length <= maxLinkLabelLength) return full;
			if (query) {
				const base = `${host}${path}`;
				if (base.length <= maxLinkLabelLength - 6) {
					return `${base}${base.includes('?') ? '&' : '?'}…`;
				}
			}
			return truncateMiddle(full);
		} catch {
			return truncateMiddle(rawValue.replace(/^https?:\/\//i, '').replace(/^www\./i, ''));
		}
	}

	function renderLinkifiedText(text) {
		const input = String(text ?? '').replace(/\r\n?/g, '\n');
		if (!input) return '';
		let output = '';
		let lastIndex = 0;
		for (const match of input.matchAll(urlPattern)) {
			const start = match.index ?? 0;
			const rawUrl = match[0] ?? '';
			const end = start + rawUrl.length;
			output += escapeHtml(input.slice(lastIndex, start));
			const { value, trailing } = splitTrailingPunctuation(rawUrl);
			if (value) {
				const href = value.startsWith('www.') ? `https://${value}` : value;
				const label = formatLinkLabel(href, value);
				output += `<a class="linkified-url" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>`;
			}
			output += escapeHtml(trailing);
			lastIndex = end;
		}
		output += escapeHtml(input.slice(lastIndex));
		return output.replace(/\n/g, '<br />');
	}

	function formatPlainLocationText(text) {
		const input = String(text ?? '').replace(/\r\n?/g, '\n');
		if (!input) return '';
		let output = '';
		let lastIndex = 0;
		for (const match of input.matchAll(urlPattern)) {
			const start = match.index ?? 0;
			const rawUrl = match[0] ?? '';
			const end = start + rawUrl.length;
			output += input.slice(lastIndex, start);
			const { value, trailing } = splitTrailingPunctuation(rawUrl);
			if (value) {
				const href = value.startsWith('www.') ? `https://${value}` : value;
				output += formatLinkLabel(href, value);
			}
			output += trailing;
			lastIndex = end;
		}
		output += input.slice(lastIndex);
		return output;
	}

	$effect(() => {
		const nextRideId = activity?.id ?? null;
		if (nextRideId !== lastRideId) {
			lastRideId = nextRideId;
			localRsvpByOccurrence = {};
			hasSubmittedGoingRsvp = false;
			visibleOccurrenceCount = 5;
		}
	});

	$effect(() => {
		if (
			upcomingOccurrences.some(
				(occurrence) => String(occurrence.id) === String(selectedOccurrenceId)
			)
		) {
			return;
		}
		selectedOccurrenceId = upcomingOccurrences[0]?.id ?? null;
	});

	$effect(() => {
		if (isSponsorshipPreview) return;
		return assistantContext.register(() => ({
			mode: 'discover',
			selectedOccurrenceId:
				selectedOccurrence?.id !== null && selectedOccurrence?.id !== undefined
					? String(selectedOccurrence.id)
					: null,
			openRide: {
				title: selectedTitle || activity?.title || 'Ride',
				slug: activity?.slug || '',
				participationMode: openRideParticipation.mode,
				participationLabel: openRideParticipation.label,
				participationDetail: openRideParticipation.detail,
				externalEventUrl: openRideParticipation.externalEventUrl || null,
				targetSelector: openRideParticipation.targetSelector
			}
		}));
	});

	$effect(() => {
		if (typeof window === 'undefined' || !heroRsvpEl || !selectedOccurrence) {
			showStickyRsvpBar = false;
			return;
		}
		const headerOffset = () => {
			const shell = document.querySelector('.app-shell');
			const shellRaw = shell ? getComputedStyle(shell).getPropertyValue('--app-header-height') : '';
			const raw =
				shellRaw ||
				getComputedStyle(document.documentElement).getPropertyValue('--app-header-height');
			const parsed = Number.parseFloat(raw);
			return Number.isFinite(parsed) && parsed > 0 ? parsed : 73;
		};
		const updateStickyBar = () => {
			if (!heroRsvpEl) {
				showStickyRsvpBar = false;
				return;
			}
			showStickyRsvpBar = heroRsvpEl.getBoundingClientRect().bottom <= headerOffset() + 4;
		};
		updateStickyBar();
		const observer = new IntersectionObserver(updateStickyBar, {
			rootMargin: `-${Math.round(headerOffset())}px 0px 0px 0px`,
			threshold: [0, 1]
		});
		observer.observe(heroRsvpEl);
		window.addEventListener('scroll', updateStickyBar, { passive: true });
		window.addEventListener('resize', updateStickyBar, { passive: true });
		return () => {
			observer.disconnect();
			window.removeEventListener('scroll', updateStickyBar);
			window.removeEventListener('resize', updateStickyBar);
		};
	});

	onMount(() => {
		viewerTimezone = getViewerTimezone('UTC') || 'UTC';
		const timer = window.setInterval(() => (nowMs = Date.now()), 60_000);
		return () => window.clearInterval(timer);
	});

	function isUpcomingOccurrence(occurrence) {
		const startsAt = Date.parse(occurrence?.starts_at ?? '');
		return occurrence?.status === 'scheduled' && Number.isFinite(startsAt) && startsAt > nowMs;
	}

	function resolveOccurrenceTimezone(occurrence) {
		return occurrence?.timezone || activity?.timezone || null;
	}

	function occurrenceLabel(occurrence) {
		return formatRideSchedule(
			occurrence?.starts_at,
			occurrence?.ends_at,
			resolveOccurrenceTimezone(occurrence),
			{ rangeSeparator: ' - ' }
		);
	}

	function occurrenceTimezoneBadge(occurrence) {
		return getTimezoneBadge(
			occurrence?.starts_at,
			resolveOccurrenceTimezone(occurrence),
			viewerTimezone
		);
	}

	function selectedOccurrenceCalendarLinks() {
		if (
			isSponsorshipPreview ||
			activity?.status === 'draft' ||
			!isUpcomingOccurrence(selectedOccurrence)
		) {
			return { googleUrl: '', icsUrl: '' };
		}
		const origin = page?.url?.origin || '';
		const slug = activity?.slug || '';
		const rideUrl = origin && slug ? `${origin}/ride/${encodeURIComponent(slug)}` : '';
		const icsUrl =
			origin && slug && selectedOccurrence?.id
				? `${origin}/api/calendar/rides/${encodeURIComponent(slug)}?occurrenceId=${encodeURIComponent(selectedOccurrence.id)}`
				: '';
		const finishLocation = eventLocation(selectedEndLocationName, selectedEndLocationAddress);
		const calendarDescription = [
			safeTrimText(activity?.summary || activity?.description),
			finishLocation ? `Finish: ${finishLocation}` : ''
		]
			.filter(Boolean)
			.join('\n\n');
		const googleUrl = buildGoogleCalendarUrl({
			title: selectedTitle,
			start: selectedOccurrence.starts_at,
			end: selectedOccurrence.ends_at,
			description: calendarDescription,
			location: eventLocation(selectedStartLocationName, selectedStartLocationAddress),
			url: rideUrl
		});
		return { googleUrl, icsUrl };
	}

	function currentUserRsvp(occurrence) {
		if (!currentUser?.id || !occurrence?.id) return null;
		const localOverride = localRsvpByOccurrence[String(occurrence.id)];
		if (localOverride && localOverride.userId === currentUser.id) return localOverride;
		return occurrence?.rsvps?.find((entry) => entry.userId === currentUser.id) ?? null;
	}

	async function submitRsvp(status) {
		if (!selectedOccurrence?.id) return;
		const targetOccurrenceId = String(selectedOccurrence.id);
		rsvpLoadingId = selectedOccurrence.id;
		rsvpError = '';
		try {
			const response = await fetch(`/api/rides/${activity.id}/rsvp`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					occurrenceId: selectedOccurrence.id,
					status
				})
			});
			const result = await response.json().catch(() => ({}));
			if (!response.ok) throw new Error(result?.error || 'Unable to update RSVP.');
			if ((result?.data?.status || status) === 'going') {
				hasSubmittedGoingRsvp = true;
			}
			if (result?.data && currentUser?.id) {
				localRsvpByOccurrence = {
					...localRsvpByOccurrence,
					[targetOccurrenceId]: {
						id: result.data.id,
						userId: result.data.user_id || currentUser.id,
						status: result.data.status || status,
						participantName: result.data.participant_name || 'Rider'
					}
				};
			}
			await refreshPageData();
		} catch (error) {
			rsvpError = error?.message || 'Unable to update RSVP.';
		} finally {
			rsvpLoadingId = '';
		}
	}

	async function claimRide() {
		if (!activity?.slug) return;
		claimLoading = true;
		claimError = '';
		try {
			const response = await fetch(`/api/rides/${activity.slug}/claim`, {
				method: 'POST'
			});
			const result = await response.json().catch(() => ({}));
			if (!response.ok) throw new Error(result?.error || 'Unable to claim ride.');
			await navigateAfterMutation(`/ride/${activity.slug}`);
		} catch (error) {
			claimError = error.message || 'Unable to claim ride.';
		} finally {
			claimLoading = false;
		}
	}

	function hasCoordinateAxis(value) {
		if (value === null || value === undefined || typeof value === 'boolean') return false;
		if (typeof value === 'string') return value.trim() !== '';
		return true;
	}

	function resolveCoordinatePair(record) {
		if (!record) return null;
		const hasSnakeCoords =
			hasCoordinateAxis(record.start_latitude) || hasCoordinateAxis(record.start_longitude);
		const rawLat = hasSnakeCoords ? record.start_latitude : record.startLatitude;
		const rawLng = hasSnakeCoords ? record.start_longitude : record.startLongitude;
		if (!isValidLatLng(rawLat, rawLng)) return null;
		const latitude = parseCoordinate(rawLat);
		const longitude = parseCoordinate(rawLng);
		if (latitude === null || longitude === null) return null;
		return { latitude, longitude };
	}

	function resolveEndCoordinatePair(record) {
		if (!record) return null;
		const hasSnakeCoords =
			hasCoordinateAxis(record.end_latitude) || hasCoordinateAxis(record.end_longitude);
		const rawLat = hasSnakeCoords ? record.end_latitude : record.endLatitude;
		const rawLng = hasSnakeCoords ? record.end_longitude : record.endLongitude;
		if (!isValidLatLng(rawLat, rawLng)) return null;
		const latitude = parseCoordinate(rawLat);
		const longitude = parseCoordinate(rawLng);
		if (latitude === null || longitude === null) return null;
		return { latitude, longitude };
	}

	function resolveEffectiveStartCoordinates(occurrence) {
		const hasStartOverride = Boolean(
			(safeTrimText(occurrence?.start_location_name) &&
				safeTrimText(occurrence?.start_location_name) !==
					safeTrimText(activity?.start_location_name)) ||
			(safeTrimText(occurrence?.start_location_address) &&
				safeTrimText(occurrence?.start_location_address) !==
					safeTrimText(activity?.start_location_address))
		);
		return (
			resolveCoordinatePair(occurrence) ??
			(hasStartOverride ? null : resolveCoordinatePair(activity))
		);
	}

	function resolveEffectiveEndAddress(occurrence) {
		const occEndAddress = safeTrimText(occurrence?.end_location_address);
		const occEndName = safeTrimText(occurrence?.end_location_name);
		const rawEndAddress = occEndAddress || safeTrimText(rideDetails?.end_location_address);
		if (!rawEndAddress) return '';
		const hasEndOverride = Boolean(
			(occEndName && occEndName !== safeTrimText(rideDetails?.end_location_name)) ||
			(occEndAddress && occEndAddress !== safeTrimText(rideDetails?.end_location_address))
		);
		const startCoords = resolveEffectiveStartCoordinates(occurrence);
		const endCoords =
			resolveEndCoordinatePair(occurrence) ??
			(hasEndOverride ? null : resolveEndCoordinatePair(rideDetails));
		if (startCoords && endCoords) {
			const distanceKm = haversineDistanceKm(
				startCoords.latitude,
				startCoords.longitude,
				endCoords.latitude,
				endCoords.longitude
			);
			if (distanceKm !== null && distanceKm > MAX_FINISH_DISTANCE_KM) {
				return '';
			}
		}
		return rawEndAddress;
	}

	function occurrenceFinishText(occurrence) {
		const rawFinish =
			safeTrimText(occurrence?.end_location_name) ||
			resolveEffectiveEndAddress(occurrence) ||
			safeTrimText(rideDetails?.end_location_name);
		const startName =
			safeTrimText(occurrence?.start_location_name) || safeTrimText(activity?.start_location_name);
		if (!rawFinish || isSameLocationText(rawFinish, startName)) return '';
		return formatPlainLocationText(rawFinish);
	}

	const mapCoordinates = $derived(
		resolveCoordinatePair(selectedOccurrence) ??
			(hasSelectedStartOverride ? null : resolveCoordinatePair(activity))
	);
	const mapLatitude = $derived(mapCoordinates?.latitude ?? null);
	const mapLongitude = $derived(mapCoordinates?.longitude ?? null);
	const hasMapCoords = $derived(mapCoordinates !== null);
</script>

<SeoHead
	title={`${seoTitle} | 3 Feet Please`}
	description={seoDescription}
	canonicalUrl={seoCanonical}
	image={seoImage}
	imageAlt={leadRideImageAlt}
	ogType="event"
	noindex={isSponsorshipPreview || activity?.status === 'draft'}
	nofollow={isSponsorshipPreview || activity?.status === 'draft'}
	structuredData={seoStructuredData}
/>

<div
	class={`bg-surface-950 text-surface-50 -m-4 flex flex-col overflow-hidden ${
		!isSponsorshipPreview && selectedOccurrence && (primaryExternalUrl || showLocalRsvp)
			? 'pb-[calc(7.5rem+env(safe-area-inset-bottom))] md:pb-0'
			: ''
	}`}
>
	{#if (authFlag === 'required' && !currentUser?.id) || authFlag === 'forbidden'}
		<section
			class="border-surface-950 border-b-[3px] px-6 py-4 sm:px-10 lg:px-14 {authFlag === 'required'
				? 'bg-primary-500 text-surface-950'
				: 'bg-tertiary-500 text-surface-950'}"
		>
			{#if authFlag === 'required'}
				<div class="text-sm">
					<strong class="font-black uppercase">Sign in to manage this ride</strong>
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
					<strong class="font-black uppercase">You don't have permission to edit this ride.</strong>
					<div>Ask the ride host or an organization owner to add you as a co-host.</div>
				</div>
			{/if}
		</section>
	{/if}
	{#if isSponsorshipPreview}
		<section
			role="status"
			aria-label="Draft sponsorship preview"
			class="bg-warning-500 text-surface-950 border-surface-950 border-b-[3px] px-6 py-4 sm:px-10 lg:px-14"
		>
			<div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
				<div class="space-y-1">
					<p class="m-0 flex items-center gap-2 text-xs font-black tracking-[0.2em] uppercase">
						<span class="bg-surface-950 text-warning-400 px-2 py-0.5">Draft</span>
						<span>Read-only sponsorship preview</span>
					</p>
					<p class="m-0 text-sm font-semibold">
						Reviewing unpublished ride details requested for {sponsorshipPreviewRequest?.groupName ||
							'your organization'}. Public RSVPs and editing controls are disabled until published
						or approved.
					</p>
				</div>
				{#if sponsorshipPreviewRequest?.groupSlug}
					<a
						href={`/groups/${encodeURIComponent(sponsorshipPreviewRequest.groupSlug)}/manage#sponsorship-requests`}
						class="bg-surface-950 text-warning-400 hover:bg-secondary-500 hover:text-surface-50 inline-flex shrink-0 items-center justify-center px-4 py-2.5 text-xs font-black tracking-wide uppercase transition hover:no-underline"
					>
						Back to sponsorship queue
					</a>
				{/if}
			</div>
		</section>
	{/if}

	<!-- HERO -->
	<section
		class="bg-primary-500 text-surface-950 grid grid-cols-1 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]"
		aria-labelledby="ride-title"
	>
		<div
			class="flex flex-col justify-between gap-8 px-6 pt-8 pb-12 sm:px-10 lg:px-14 lg:pt-12 lg:pb-16"
		>
			{#if visibleDifficultyLevels.length || visibleRidingDisciplines.length}
				<div class="flex flex-wrap gap-2">
					{#each visibleDifficultyLevels as level (level.name)}
						<span
							class="bg-surface-950 text-primary-500 px-3 py-1 text-xs font-black tracking-[0.16em] uppercase"
						>
							{level.name}
						</span>
					{/each}
					{#each visibleRidingDisciplines as discipline (discipline.name)}
						<span
							class="bg-secondary-500 text-surface-50 px-3 py-1 text-xs font-black tracking-[0.16em] uppercase"
						>
							{discipline.name}
						</span>
					{/each}
				</div>
			{/if}

			<div class="flex flex-col gap-5">
				<h1
					id="ride-title"
					class="text-surface-950! m-0 text-[clamp(2.5rem,6vw,5.6rem)] leading-[0.88] font-black tracking-[-0.04em] text-balance wrap-anywhere uppercase italic"
				>
					{selectedTitle}
				</h1>
				{#if hasSelectedTitleOverride && activity?.title}
					<p
						class="m-0 flex flex-wrap items-center gap-2 text-xs font-black tracking-[0.16em] uppercase"
					>
						<span class="bg-surface-950 text-primary-500 px-2.5 py-1">Special edition</span>
						<span>Series: {activity.title}</span>
					</p>
				{/if}
				{#if activity?.summary}
					<p class="m-0 max-w-2xl text-lg leading-snug font-medium sm:text-xl">
						{@html renderLinkifiedText(activity.summary)}
					</p>
				{/if}
				{#if heroSubtitleParts.length}
					{@const heroOccBadge = selectedOccurrence
						? occurrenceTimezoneBadge(selectedOccurrence)
						: ''}
					<p
						class="border-surface-950 m-0 inline-flex flex-wrap items-center gap-2 border-l-[4px] pl-3 text-sm font-black tracking-wide uppercase"
					>
						<span>{heroSubtitleParts.join(' · ')}</span>
						{#if heroOccBadge}
							<span
								class="bg-surface-950 text-primary-500 shrink-0 px-2 py-0.5 text-xs leading-none font-black tracking-[0.14em] uppercase"
							>
								{heroOccBadge}
							</span>
						{/if}
					</p>
				{/if}
			</div>

			<div class="flex flex-col gap-6">
				<div
					id="ride-rsvp-actions"
					bind:this={heroRsvpEl}
					class="flex flex-wrap items-center gap-3"
				>
					{#if !isSponsorshipPreview && primaryExternalUrl}
						<a
							href={primaryExternalUrl}
							target="_blank"
							rel="noopener noreferrer"
							class="bg-surface-950 text-primary-500 hover:bg-secondary-500 hover:text-surface-50 inline-flex items-center justify-center gap-2 px-7 py-4 text-base font-black tracking-wide uppercase transition hover:no-underline"
						>
							{externalActionLabel}
							<IconArrowUpRight class="h-5 w-5 shrink-0" />
						</a>
					{:else if !isSponsorshipPreview && showLocalRsvp && selectedOccurrence && currentUser}
						<button
							type="button"
							class="bg-surface-950 text-primary-500 hover:bg-secondary-500 hover:text-surface-50 inline-flex items-center justify-center gap-2 px-7 py-4 text-base font-black tracking-wide uppercase transition"
							onclick={() =>
								submitRsvp(
									currentUserRsvp(selectedOccurrence)?.status === 'going' ? 'cancelled' : 'going'
								)}
							disabled={rsvpLoadingId === selectedOccurrence?.id}
						>
							{#if currentUserRsvp(selectedOccurrence)?.status === 'going'}
								Leave ride
							{:else}
								RSVP
							{/if}
						</button>
					{:else if !isSponsorshipPreview && showLocalRsvp && selectedOccurrence}
						<button
							type="button"
							class="bg-surface-950 text-primary-500 hover:bg-secondary-500 hover:text-surface-50 inline-flex items-center justify-center gap-2 px-7 py-4 text-base font-black tracking-wide uppercase transition hover:no-underline"
							onclick={(event) => {
								event.stopPropagation();
								window.dispatchEvent(new Event('open-login'));
							}}
						>
							Log in to RSVP
						</button>
					{/if}

					{#if selectedCalendarLinks.googleUrl}
						<a
							class="border-surface-950 text-surface-950 hover:bg-surface-950 hover:text-primary-500 inline-flex items-center justify-center border-[3px] px-5 py-3.5 text-sm font-black tracking-wide uppercase transition hover:no-underline"
							href={selectedCalendarLinks.googleUrl}
							target="_blank"
							rel="noopener noreferrer"
						>
							Add to Google Calendar
						</a>
					{/if}
					{#if selectedCalendarLinks.icsUrl}
						<a
							class="border-surface-950 text-surface-950 hover:bg-surface-950 hover:text-primary-500 inline-flex items-center justify-center border-[3px] px-5 py-3.5 text-sm font-black tracking-wide uppercase transition hover:no-underline"
							href={selectedCalendarLinks.icsUrl}
						>
							Download .ics
						</a>
					{/if}

					{#if !isSponsorshipPreview && activity?.status !== 'draft'}
						<ShareButton title={seoTitle} text={seoDescription} url={seoCanonical} kind="ride" />
					{/if}
				</div>

				{#if rsvpError}
					<div
						class="bg-tertiary-500 text-surface-950 border-surface-950 border-[3px] p-4 text-sm font-black uppercase"
					>
						{rsvpError}
					</div>
				{/if}
			</div>
		</div>

		<div class="bg-surface-950 relative min-h-[24rem] sm:min-h-[30rem]">
			<img
				src={leadRideImage || DEFAULT_RIDE_IMAGE_URL}
				alt={leadRideImageAlt}
				class="absolute inset-0 h-full w-full object-cover"
				width="1200"
				height="576"
				fetchpriority="high"
				use:watchImageError={{
					fallbackSrc: DEFAULT_RIDE_IMAGE_URL,
					onError: () => markImageFailed(rawLeadRideImage)
				}}
			/>

			<!-- Signature: the 3-foot ruler -->
			<div
				class="bg-tertiary-500 text-surface-950 absolute inset-y-0 left-0 flex w-12 flex-col items-center justify-between py-4 sm:w-16"
				aria-hidden="true"
			>
				<span class="text-lg leading-none font-black italic sm:text-2xl">3FT</span>
				<span
					class="my-4 flex-1 self-stretch bg-[repeating-linear-gradient(180deg,currentColor_0_3px,transparent_3px_18px)] [mask-image:linear-gradient(90deg,#000_0_45%,transparent_45%)]"
				></span>
				<span class="text-lg leading-none font-black italic sm:text-2xl">0</span>
			</div>

			<div
				class="bg-surface-950 text-surface-50 absolute right-0 bottom-0 left-12 flex flex-wrap items-center gap-x-6 gap-y-3 px-5 py-4 sm:left-16 sm:gap-x-8"
			>
				{#if rideDetails?.estimated_distance_miles}
					<div>
						<span
							class="text-primary-500 block text-[0.65rem] font-bold tracking-[0.2em] uppercase"
						>
							Distance
						</span>
						<span class="block text-sm font-black uppercase tabular-nums">
							{rideDetails.estimated_distance_miles} mi
						</span>
					</div>
				{/if}
				{#if rideDetails?.estimated_duration_minutes}
					<div>
						<span
							class="text-primary-500 block text-[0.65rem] font-bold tracking-[0.2em] uppercase"
						>
							Duration
						</span>
						<span class="block text-sm font-black uppercase tabular-nums">
							{rideDetails.estimated_duration_minutes} min
						</span>
					</div>
				{/if}
				{#if rideDetails?.elevation_gain_feet}
					<div>
						<span
							class="text-primary-500 block text-[0.65rem] font-bold tracking-[0.2em] uppercase"
						>
							Elevation
						</span>
						<span class="block text-sm font-black uppercase tabular-nums">
							{rideDetails.elevation_gain_feet} ft
						</span>
					</div>
				{/if}
				<div>
					<span class="text-primary-500 block text-[0.65rem] font-bold tracking-[0.2em] uppercase">
						Drop style
					</span>
					<span class="block text-sm font-black uppercase">
						{rideDetails?.is_no_drop ? 'No-drop' : 'Drop ride'}
					</span>
				</div>
			</div>
		</div>
	</section>

	{#if showSmsPreferences}
		{#key currentUser.id}
			<SmsPreferencesSheet />
		{/key}
	{/if}

	<!-- UNCLAIMED CALLOUT -->
	{#if !isSponsorshipPreview && !activity?.host_user_id && !activity?.host_group_id}
		<section
			class="bg-tertiary-500 text-surface-950 border-surface-950 border-b-[3px] px-6 py-8 sm:px-10 lg:px-14"
			aria-labelledby="unclaimed-heading"
		>
			<div class="flex flex-col gap-5 md:flex-row md:items-center md:justify-between">
				<div class="flex flex-col gap-2">
					<h2
						id="unclaimed-heading"
						class="text-surface-950! m-0 flex items-center gap-2.5 text-2xl font-black uppercase italic sm:text-3xl"
					>
						<IconShieldQuestion class="h-6 w-6 shrink-0" />
						This {ride?.recurrenceRule ? 'ride series is' : 'ride is'} currently unclaimed
					</h2>
					<p class="m-0 max-w-3xl text-base leading-snug font-medium">
						The listing is public, but no host or host organization is attached yet. Claim it to
						manage updates, RSVPs, reminder emails, and rider communication.
					</p>
				</div>
				{#if canClaim}
					<button
						type="button"
						class="bg-surface-950 text-primary-500 hover:bg-secondary-500 hover:text-surface-50 shrink-0 px-6 py-3.5 text-sm font-black tracking-wide uppercase transition"
						onclick={claimRide}
						disabled={claimLoading}
					>
						{claimLoading ? 'Claiming...' : claimLabel}
					</button>
				{:else if !currentUser}
					<button
						type="button"
						class="border-surface-950 bg-surface-950 text-primary-500 hover:bg-secondary-500 hover:text-surface-50 shrink-0 border-[3px] px-4 py-2.5 text-xs font-black tracking-[0.16em] uppercase transition"
						onclick={() => window.dispatchEvent(new Event('open-login'))}
					>
						Log in to claim this ride
					</button>
				{/if}
			</div>
			{#if claimError}
				<div
					role="alert"
					class="bg-surface-950 text-surface-50 border-surface-950 mt-4 border-[3px] p-4 text-sm font-black uppercase"
				>
					{claimError}
				</div>
			{/if}
		</section>
	{/if}

	<!-- DETAILS + SIDEBAR -->
	<div class="bg-surface-950 grid lg:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
		<div class="flex min-w-0 flex-col gap-12 px-6 py-12 sm:px-10 lg:px-14 lg:py-16">
			<!-- Ride Details -->
			<section class="flex flex-col gap-6" aria-labelledby="ride-details-heading">
				<div class="flex flex-col gap-2">
					<p
						class="text-primary-500 m-0 flex items-center gap-2 text-xs font-bold tracking-[0.22em] uppercase"
					>
						<IconRoute class="h-4 w-4" /> Route & Specs
					</p>
					<h2
						id="ride-details-heading"
						class="text-surface-50! m-0 text-4xl leading-[0.92] font-black tracking-[-0.03em] uppercase italic sm:text-5xl"
					>
						Ride Details
					</h2>
				</div>

				<div class="border-surface-50 grid border-t-2 sm:grid-cols-2">
					<div class="border-surface-800 border-b py-5 sm:border-r sm:pr-6">
						<div class="flex flex-wrap items-center gap-2">
							<span class="text-primary-500 text-xs font-bold tracking-[0.22em] uppercase"
								>Meet</span
							>
							{#if hasSelectedStartOverride}
								<span
									class="bg-warning-500 text-surface-950 px-2 py-0.5 text-[0.65rem] font-black tracking-[0.16em] uppercase"
								>
									Date override
								</span>
							{/if}
						</div>
						<div class="text-surface-50 mt-1 text-lg font-black">
							{@html renderLinkifiedText(
								selectedOccurrence?.start_location_name || activity?.start_location_name
							)}
						</div>
						{#if distinctStartLocationAddress}
							<div class="text-surface-300 mt-0.5 text-sm">
								{@html renderLinkifiedText(distinctStartLocationAddress)}
							</div>
						{/if}
					</div>

					<div class="border-surface-800 border-b py-5 sm:pl-6">
						<div class="flex flex-wrap items-center gap-2">
							<span class="text-primary-500 text-xs font-bold tracking-[0.22em] uppercase"
								>Finish</span
							>
							{#if hasSelectedEndOverride}
								<span
									class="bg-warning-500 text-surface-950 px-2 py-0.5 text-[0.65rem] font-black tracking-[0.16em] uppercase"
								>
									Date override
								</span>
							{/if}
						</div>
						{#if selectedEndLocationName}
							<div class="text-surface-50 mt-1 text-lg font-black">
								{@html renderLinkifiedText(selectedEndLocationName)}
							</div>
						{:else if !distinctEndLocationAddress}
							<div class="text-surface-50 mt-1 text-lg font-black">
								Same as start or route-dependent
							</div>
						{/if}
						{#if distinctEndLocationAddress}
							<div class="text-surface-300 mt-0.5 text-sm">
								{@html renderLinkifiedText(distinctEndLocationAddress)}
							</div>
						{/if}
					</div>

					{#if rideDetails?.pace_notes}
						{#if distinctPaceNotes}
							<div class="border-surface-800 border-b py-5 sm:col-span-2">
								<div class="text-primary-500 text-xs font-bold tracking-[0.22em] uppercase">
									Pace
								</div>
								<div class="text-surface-50 mt-1.5 text-base leading-relaxed font-medium">
									{@html renderLinkifiedText(distinctPaceNotes)}
								</div>
							</div>
						{/if}
					{/if}

					{#if (rideDetails?.surface_types ?? []).length}
						<div class="border-surface-800 border-b py-5 sm:col-span-2">
							<div class="text-primary-500 text-xs font-bold tracking-[0.22em] uppercase">
								Surface
							</div>
							<div class="mt-2.5 flex flex-wrap gap-2">
								{#each rideDetails?.surface_types ?? [] as surface (surface)}
									<span
										class="bg-primary-500 text-surface-950 px-3 py-1 text-xs font-black uppercase"
									>
										{surface}
									</span>
								{/each}
							</div>
						</div>
					{/if}

					{#if (rideDetails?.bike_suitability ?? []).length}
						<div class="border-surface-800 border-b py-5 sm:col-span-2">
							<div class="text-primary-500 text-xs font-bold tracking-[0.22em] uppercase">
								Bike suitability
							</div>
							<div class="mt-2.5 flex flex-wrap gap-2">
								{#each rideDetails?.bike_suitability ?? [] as bike (bike)}
									<span
										class="bg-secondary-500 text-surface-50 px-3 py-1 text-xs font-black uppercase"
									>
										{bike}
									</span>
								{/each}
							</div>
						</div>
					{/if}

					{#if rideDetails?.accessibility_notes}
						<div class="border-surface-800 border-b py-5 sm:col-span-2">
							<div class="text-primary-500 text-xs font-bold tracking-[0.22em] uppercase">
								Accessibility
							</div>
							<div class="text-surface-50 mt-1.5 text-base leading-relaxed">
								{@html renderLinkifiedText(rideDetails.accessibility_notes)}
							</div>
						</div>
					{/if}

					{#if distinctDescription}
						<div class="border-surface-800 border-b py-5 sm:col-span-2">
							<div class="text-primary-500 text-xs font-bold tracking-[0.22em] uppercase">
								About this ride
							</div>
							<div class="text-surface-50 mt-2 text-base leading-7">
								{@html renderLinkifiedText(distinctDescription)}
							</div>
						</div>
					{/if}
				</div>
			</section>

			<!-- Hosting -->
			{#if activity?.host_group_id || activity?.host_user_id}
				<section class="flex flex-col gap-6" aria-labelledby="hosting-heading">
					<div class="flex flex-col gap-2">
						<p
							class="text-primary-500 m-0 flex items-center gap-2 text-xs font-bold tracking-[0.22em] uppercase"
						>
							<IconBadgeInfo class="h-4 w-4" /> Organization
						</p>
						<h2
							id="hosting-heading"
							class="text-surface-50! m-0 text-3xl leading-[0.92] font-black tracking-[-0.03em] uppercase italic sm:text-4xl"
						>
							Hosting
						</h2>
					</div>

					<div class="border-surface-50 border-t-2">
						<div class="border-surface-800 border-b py-5">
							<div class="text-primary-500 text-xs font-bold tracking-[0.22em] uppercase">
								Organizer
							</div>
							<div class="text-surface-50 mt-1 text-lg font-black uppercase">
								{#if activity?.host_group_id}
									{#if activity?.group?.slug && activity?.group?.name}
										<a
											class="text-primary-500 hover:text-surface-50 inline-flex min-h-8 items-center underline decoration-2 underline-offset-4 pointer-coarse:min-h-11"
											href={`/groups/${encodeURIComponent(activity.group.slug)}`}
										>
											{activity.group.name}
										</a>
									{:else}
										Organization-hosted ride
									{/if}
								{:else}
									Hosted by a rider on 3FP
								{/if}
								{#if externalOrganizerName && externalOrganizerName.toLowerCase() !== String(activity?.group?.name ?? '')
											.trim()
											.toLowerCase()}
									<div class="text-surface-300 mt-1 text-xs font-bold tracking-wide">
										External host: {externalOrganizerName}
									</div>
								{/if}
							</div>
						</div>
					</div>
				</section>
			{/if}

			<!-- Upcoming Occurrences -->
			<section class="flex flex-col gap-6" aria-labelledby="occurrences-heading">
				<div class="flex flex-col gap-2">
					<p
						class="text-primary-500 m-0 flex items-center gap-2 text-xs font-bold tracking-[0.22em] uppercase"
					>
						<IconCalendarClock class="h-4 w-4" /> Schedule
					</p>
					<h2
						id="occurrences-heading"
						class="text-surface-50! m-0 text-3xl leading-[0.92] font-black tracking-[-0.03em] uppercase italic sm:text-4xl"
					>
						Upcoming Occurrences
					</h2>
				</div>

				{#snippet occurrenceRowContent(occurrence, index, isSelected)}
					{@const occTzBadge = occurrenceTimezoneBadge(occurrence)}
					{@const finishLabel = occurrenceFinishText(occurrence)}
					<div class="flex min-w-0 items-center gap-4">
						<span
							class={`w-10 shrink-0 text-2xl font-black italic tabular-nums sm:text-3xl ${
								isSelected ? 'text-secondary-500' : 'text-tertiary-500'
							}`}
						>
							{String(index + 1).padStart(2, '0')}
						</span>
						<div class="min-w-0">
							<div
								class="flex flex-wrap items-center gap-2 text-base font-black uppercase sm:text-lg"
							>
								<span>{occurrenceLabel(occurrence)}</span>
								{#if occTzBadge}
									<span
										class={`shrink-0 border px-2 py-0.5 text-xs leading-none font-black tracking-[0.14em] uppercase ${
											isSelected
												? 'border-surface-950 bg-surface-950 text-primary-500'
												: 'border-surface-500 bg-surface-900 text-primary-500'
										}`}
									>
										{occTzBadge}
									</span>
								{/if}
							</div>
							<div class="mt-0.5 text-sm whitespace-pre-line opacity-80">
								{formatPlainLocationText(
									occurrence.start_location_name || activity?.start_location_name
								)}{finishLabel ? ` → ${finishLabel}` : ''}
							</div>
							{#if safeTrimText(occurrence.title_override)}
								<div
									class="mt-1.5 flex flex-wrap items-center gap-2 text-xs font-black tracking-[0.14em] uppercase"
								>
									<span class="bg-warning-500 text-surface-950 px-2 py-0.5">Override</span>
									<span>{safeTrimText(occurrence.title_override)}</span>
								</div>
							{/if}
						</div>
					</div>
					{#if showLocalRsvp && currentUserRsvp(occurrence)?.status === 'going'}
						<span
							class="bg-tertiary-500 text-surface-950 shrink-0 px-3 py-1 text-xs font-black uppercase"
						>
							You're in
						</span>
					{/if}
				{/snippet}

				<div class="border-surface-50 border-t-2">
					{#if visibleOccurrences.length}
						{#if upcomingOccurrences.length === 1}
							<div
								class="border-surface-800 text-surface-50 flex w-full items-center justify-between gap-4 border-b px-4 py-5"
							>
								{@render occurrenceRowContent(visibleOccurrences[0], 0, false)}
							</div>
						{:else}
							{#each visibleOccurrences as occurrence, i (occurrence.id)}
								{@const isSelected = String(selectedOccurrence?.id) === String(occurrence.id)}
								<button
									type="button"
									class={`border-surface-800 flex w-full items-center justify-between gap-4 border-b px-4 py-5 text-left transition ${
										isSelected
											? 'bg-primary-500 text-surface-950'
											: 'text-surface-50 hover:bg-surface-900'
									}`}
									aria-pressed={isSelected}
									onclick={() => (selectedOccurrenceId = occurrence.id)}
								>
									{@render occurrenceRowContent(occurrence, i, isSelected)}
								</button>
							{/each}
						{/if}
					{:else}
						<p class="text-surface-300 m-0 py-5 text-sm" role="status">
							There are no upcoming dates for this ride. Check back later for schedule updates.
						</p>
					{/if}
					{#if upcomingOccurrences.length > visibleOccurrences.length}
						<div class="flex flex-wrap items-center justify-between gap-3 pt-4">
							<p class="text-surface-300 m-0 text-xs font-bold tracking-[0.16em] uppercase">
								Showing {visibleOccurrences.length} of {upcomingOccurrences.length} upcoming dates.
							</p>
							<button
								type="button"
								class="border-surface-500 text-surface-50 hover:border-primary-500 hover:bg-primary-500 hover:text-surface-950 inline-flex min-h-11 items-center justify-center border-2 px-4 py-2.5 text-xs font-black tracking-[0.14em] uppercase transition"
								onclick={() =>
									(visibleOccurrenceCount = Math.min(
										upcomingOccurrences.length,
										visibleOccurrenceCount + OCCURRENCE_BATCH_SIZE
									))}
							>
								Show more dates
							</button>
						</div>
					{/if}
					{#if !isSponsorshipPreview && selectedOccurrence}
						{#if upcomingOccurrences.length > 1}
							{@const desktopOccBadge = occurrenceTimezoneBadge(selectedOccurrence)}
							<div
								role="region"
								aria-label="Selected occurrence actions"
								data-testid="desktop-occurrence-actions"
								class="bg-surface-900 border-primary-500 mt-4 hidden flex-col gap-3 border-t-4 p-5 md:flex"
							>
								<div class="flex flex-wrap items-center justify-between gap-3">
									<div class="flex min-w-0 flex-col gap-1">
										<span class="text-primary-500 text-xs font-bold tracking-[0.22em] uppercase">
											Selected date
										</span>
										<p
											class="text-surface-50 m-0 flex flex-wrap items-center gap-2 text-sm font-black tracking-wide uppercase"
										>
											<span>{occurrenceLabel(selectedOccurrence)}</span>
											{#if desktopOccBadge}
												<span
													class="border-surface-300 bg-surface-950 text-primary-500 shrink-0 border px-2 py-0.5 text-xs leading-none font-black tracking-[0.14em] uppercase"
												>
													{desktopOccBadge}
												</span>
											{/if}
											{#if hasSelectedTitleOverride}
												<span
													class="bg-warning-500 text-surface-950 shrink-0 px-2 py-0.5 text-xs leading-none font-black tracking-[0.14em] uppercase"
												>
													{selectedTitle}
												</span>
											{/if}
										</p>
									</div>
									{#if showLocalRsvp && currentUserRsvp(selectedOccurrence)?.status === 'going'}
										<span
											class="bg-tertiary-500 text-surface-950 shrink-0 px-3 py-1 text-xs font-black tracking-[0.14em] uppercase"
										>
											You're in
										</span>
									{/if}
								</div>

								{#if rsvpError}
									<p
										role="alert"
										class="bg-tertiary-500 text-surface-950 m-0 px-4 py-3 text-xs font-black tracking-wide uppercase"
									>
										{rsvpError}
									</p>
								{/if}

								<div class="flex flex-wrap items-center gap-3">
									{#if primaryExternalUrl}
										<a
											href={primaryExternalUrl}
											target="_blank"
											rel="noopener noreferrer"
											class="bg-primary-500 text-surface-950 hover:bg-primary-400 inline-flex min-h-11 items-center justify-center gap-1.5 px-5 py-3 text-xs font-black tracking-[0.14em] uppercase transition hover:no-underline"
										>
											<span>{externalActionLabel}</span>
											<IconArrowUpRight class="h-4 w-4 shrink-0" />
										</a>
									{:else if showLocalRsvp && currentUser}
										<button
											type="button"
											class="bg-primary-500 text-surface-950 hover:bg-primary-400 inline-flex min-h-11 items-center justify-center px-5 py-3 text-xs font-black tracking-[0.14em] uppercase transition disabled:cursor-not-allowed disabled:opacity-60"
											onclick={() =>
												submitRsvp(
													currentUserRsvp(selectedOccurrence)?.status === 'going'
														? 'cancelled'
														: 'going'
												)}
											disabled={rsvpLoadingId === selectedOccurrence?.id}
										>
											{#if rsvpLoadingId === selectedOccurrence?.id}
												Saving…
											{:else if currentUserRsvp(selectedOccurrence)?.status === 'going'}
												Leave ride
											{:else}
												RSVP
											{/if}
										</button>
									{:else if showLocalRsvp}
										<button
											type="button"
											class="bg-primary-500 text-surface-950 hover:bg-primary-400 inline-flex min-h-11 items-center justify-center px-5 py-3 text-xs font-black tracking-[0.14em] uppercase transition"
											onclick={(event) => {
												event.stopPropagation();
												window.dispatchEvent(new Event('open-login'));
											}}
										>
											Log in to RSVP
										</button>
									{/if}

									{#if selectedCalendarLinks.googleUrl}
										<a
											href={selectedCalendarLinks.googleUrl}
											target="_blank"
											rel="noopener noreferrer"
											class="border-surface-300 text-surface-50 hover:border-primary-500 hover:bg-primary-500 hover:text-surface-950 inline-flex min-h-11 items-center justify-center border-2 px-4 py-2.5 text-xs font-black tracking-[0.12em] uppercase transition hover:no-underline"
										>
											Add to Google Calendar
										</a>
									{/if}

									{#if selectedCalendarLinks.icsUrl}
										<a
											href={selectedCalendarLinks.icsUrl}
											class="border-surface-300 text-surface-50 hover:border-primary-500 hover:bg-primary-500 hover:text-surface-950 inline-flex min-h-11 items-center justify-center border-2 px-4 py-2.5 text-xs font-black tracking-[0.12em] uppercase transition hover:no-underline"
										>
											Download .ics
										</a>
									{/if}
								</div>
							</div>
						{/if}
					{/if}
				</div>
			</section>
		</div>

		<!-- SIDEBAR: MAP + PARTICIPANTS -->
		<LandmarkAside
			ariaLabel={showLocalRsvp || canManage
				? 'Ride map and participants'
				: showUnclaimedRsvpNotice
					? 'Ride map and RSVP status'
					: 'Ride map'}
			class="bg-secondary-500 text-surface-50 flex min-w-0 flex-col justify-between"
		>
			<div class="flex flex-col">
				<section class="px-6 pt-12 pb-8 sm:px-10" aria-labelledby="map-heading">
					<div class="mb-4 flex flex-col gap-1">
						<p
							class="text-primary-500 m-0 flex items-center gap-2 text-xs font-bold tracking-[0.22em] uppercase"
						>
							<IconMapPin class="h-4 w-4" /> Start line
						</p>
						<h2
							id="map-heading"
							class="text-surface-50! m-0 text-3xl leading-[0.92] font-black uppercase italic"
						>
							Map
						</h2>
					</div>
					{#if hasMapCoords && mapLatitude !== null && mapLongitude !== null}
						<AccessibleMapShell
							regionLabel={`Start location map for ${activity?.title || 'this ride'}`}
							lazy
							lazyRootMargin="200px"
							center={[Number(mapLatitude), Number(mapLongitude)]}
							zoom={13}
							staticMarker={{ lat: mapLatitude, lng: mapLongitude }}
							shellClass="border-surface-950 isolate z-0 scroll-mb-32 overflow-hidden border-[3px]"
							canvasClass="h-72 w-full"
						/>
					{:else}
						<p class="m-0 text-sm opacity-85">
							Map pin will appear when the start location has coordinates.
						</p>
					{/if}
				</section>

				{#if showLocalRsvp || canManage}
					<section
						class="border-surface-950/30 border-t-2 px-6 py-10 sm:px-10"
						aria-labelledby="participants-heading"
					>
						<div class="mb-4 flex flex-col gap-1">
							<p
								class="text-primary-500 m-0 flex items-center gap-2 text-xs font-bold tracking-[0.22em] uppercase"
							>
								<IconUsers class="h-4 w-4" /> Roll call
							</p>
							<h2
								id="participants-heading"
								class="text-surface-50! m-0 text-3xl leading-[0.92] font-black uppercase italic"
							>
								Participants
							</h2>
						</div>
						{#if participantListVisible}
							<div class="border-surface-50 border-t-2">
								{#each selectedOccurrence?.rsvps?.filter((entry) => entry.status === 'going') ?? [] as rsvp, idx (rsvp.id)}
									<div class="border-surface-50/20 flex items-center gap-4 border-b py-3.5">
										<span class="text-primary-500 text-xl font-black italic tabular-nums">
											{String(idx + 1).padStart(2, '0')}
										</span>
										<div class="min-w-0">
											<div class="truncate font-black uppercase">{rsvp.participantName}</div>
											{#if canManage}
												<div class="truncate text-xs opacity-80">{rsvp.participantEmail}</div>
											{/if}
										</div>
									</div>
								{/each}
								{#if !selectedOccurrence}
									<p class="m-0 pt-4 text-sm font-medium opacity-85">
										There is no upcoming occurrence to show participants for.
									</p>
								{:else if !selectedOccurrence.rsvps?.some((entry) => entry.status === 'going')}
									{#if externalLinkMeta?.isRegistration}
										<p class="m-0 pt-4 text-sm font-medium opacity-90">
											Registration for this ride is hosted externally.
										</p>
									{:else if isUnclaimed}
										<p class="m-0 pt-4 text-sm font-medium opacity-90">
											This ride is unclaimed and does not collect RSVPs on 3FP yet.
										</p>
									{:else}
										<p class="m-0 pt-4 text-sm font-medium opacity-85">
											No RSVPs yet for the selected occurrence.
										</p>
									{/if}
								{/if}
							</div>
						{:else}
							<p class="border-surface-50 m-0 border-t-2 pt-4 text-sm font-medium opacity-85">
								The organizer has kept the participant list private.
							</p>
						{/if}
					</section>
				{:else if showUnclaimedRsvpNotice}
					<section
						class="border-surface-950/30 border-t-2 px-6 py-10 sm:px-10"
						aria-labelledby="unclaimed-rsvp-heading"
					>
						<div class="mb-4 flex flex-col gap-1">
							<p
								class="text-primary-500 m-0 flex items-center gap-2 text-xs font-bold tracking-[0.22em] uppercase"
							>
								<IconUsers class="h-4 w-4" /> Roll call
							</p>
							<h2
								id="unclaimed-rsvp-heading"
								class="text-surface-50! m-0 text-3xl leading-[0.92] font-black uppercase italic"
							>
								RSVPs
							</h2>
						</div>
						<p class="border-surface-50 m-0 border-t-2 pt-4 text-sm font-medium opacity-90">
							This ride is unclaimed and does not collect RSVPs on 3FP yet.
						</p>
					</section>
				{/if}
			</div>

			<!-- Ruler band: 0 -> 3 ft -->
			<div
				class="bg-tertiary-500 text-surface-950 border-surface-950 grid grid-cols-3 border-t-[3px]"
				aria-hidden="true"
			>
				{#each ['0', '1 ft', '2 ft'] as mark, i (mark)}
					<div class="border-surface-950 relative h-14 border-l-[3px] first:border-l-0">
						<span
							class="absolute inset-x-0 top-0 h-5 bg-[repeating-linear-gradient(90deg,var(--color-surface-950)_0_2px,transparent_2px_calc(100%/12))]"
						></span>
						<span class="absolute bottom-2 left-3 text-sm font-black uppercase">{mark}</span>
						{#if i === 2}
							<span class="absolute right-3 bottom-2 text-sm font-black uppercase">3 ft</span>
						{/if}
					</div>
				{/each}
			</div>
		</LandmarkAside>
	</div>

	<!-- PHOTO GALLERY -->
	{#if rideImages.length > 1}
		<section
			class="bg-surface-950 text-surface-50 border-surface-800 border-t-2 px-6 py-12 sm:px-10 lg:px-14 lg:py-16"
			aria-labelledby="photos-heading"
		>
			<div class="mb-8 flex flex-wrap items-end justify-between gap-4">
				<div class="flex flex-col gap-2">
					<div class="text-primary-500 text-xs font-bold tracking-[0.22em] uppercase">Photos</div>
					<h2
						id="photos-heading"
						class="text-surface-50! m-0 text-3xl leading-[0.92] font-black uppercase italic sm:text-5xl"
					>
						Route and ride vibe
					</h2>
				</div>
				<div class="text-surface-300 text-xs font-bold tracking-[0.22em] uppercase">
					{rideImages.length} images
				</div>
			</div>
			<div class="grid gap-4 md:grid-cols-[minmax(0,1.2fr)_minmax(0,0.8fr)]">
				<div
					class="bg-surface-900 border-surface-800 flex min-h-72 items-center justify-center overflow-hidden border"
				>
					{#if rideImages[1] && !failedImageUrls[rideImages[1]]}
						<img
							src={rideImages[1]}
							alt={resolveRideImageAlt(rideImageSources[1], `${activity?.title || 'Ride'} photo 2`)}
							class="h-full w-full object-cover"
							loading="lazy"
							width="768"
							height="512"
							decoding="async"
							use:watchImageError={() => markImageFailed(rideImages[1])}
						/>
					{:else}
						<div
							class="text-surface-300 flex flex-col items-center justify-center gap-2 p-6 text-center"
							role="img"
							aria-label={`${activity?.title || 'Ride'} photo 2 unavailable`}
						>
							<IconImage class="text-primary-500 h-8 w-8" aria-hidden="true" />
							<span class="text-xs font-bold tracking-[0.18em] uppercase">Photo unavailable</span>
						</div>
					{/if}
				</div>
				<div class="grid gap-4 sm:grid-cols-2">
					{#each rideImages.slice(2) as imageUrl, index (`${imageUrl}-${index}`)}
						<div class="bg-surface-900 border-surface-800 overflow-hidden border">
							{#if imageUrl && !failedImageUrls[imageUrl]}
								<img
									src={imageUrl}
									alt={resolveRideImageAlt(
										rideImageSources[index + 2],
										`${activity?.title || 'Ride'} photo ${index + 3}`
									)}
									class="h-56 w-full object-cover"
									loading="lazy"
									width="768"
									height="512"
									decoding="async"
									use:watchImageError={() => markImageFailed(imageUrl)}
								/>
							{:else}
								<div
									class="text-surface-300 flex h-56 w-full flex-col items-center justify-center gap-2 p-4 text-center"
									role="img"
									aria-label={`${activity?.title || 'Ride'} photo ${index + 3} unavailable`}
								>
									<IconImage class="text-primary-500 h-7 w-7" aria-hidden="true" />
									<span class="text-xs font-bold tracking-[0.18em] uppercase">
										Photo unavailable
									</span>
								</div>
							{/if}
						</div>
					{/each}
				</div>
			</div>
			{#if rideImages.length === 2}
				<div class="text-surface-300 mt-4 text-sm">
					More ride photos will appear here as organizers add them.
				</div>
			{/if}
		</section>
	{/if}

	{#if !isSponsorshipPreview && selectedOccurrence && showStickyRsvpBar && (primaryExternalUrl || showLocalRsvp)}
		{@const stickyOccBadge = occurrenceTimezoneBadge(selectedOccurrence)}
		<div
			role="region"
			aria-label="Selected occurrence RSVP actions"
			data-testid="sticky-ride-rsvp-bar"
			class="bg-surface-950 text-surface-50 border-primary-400 fixed inset-x-0 bottom-0 z-30 border-t-[3px] pb-[env(safe-area-inset-bottom)] md:hidden"
		>
			<div class="flex flex-col gap-2 px-4 py-2.5">
				<div class="flex items-center justify-between gap-2">
					<p
						class="text-surface-50 m-0 flex min-w-0 items-center gap-2 text-xs font-black tracking-wide uppercase"
					>
						<span class="min-w-0 truncate">{occurrenceLabel(selectedOccurrence)}</span>
						{#if stickyOccBadge}
							<span
								class="border-surface-500 bg-surface-900 text-primary-300 shrink-0 border px-2 py-0.5 text-[0.65rem] leading-none font-black tracking-[0.14em] uppercase"
							>
								{stickyOccBadge}
							</span>
						{/if}
					</p>
					{#if showLocalRsvp && currentUserRsvp(selectedOccurrence)?.status === 'going'}
						<span
							class="bg-success-300 text-surface-950 shrink-0 px-2 py-0.5 text-[0.65rem] font-black tracking-[0.14em] uppercase"
						>
							You're in
						</span>
					{/if}
				</div>

				{#if rsvpError}
					<p class="text-error-200 m-0 text-xs font-semibold" role="alert">{rsvpError}</p>
				{/if}

				<div class="flex items-center gap-2">
					{#if primaryExternalUrl}
						<a
							href={primaryExternalUrl}
							target="_blank"
							rel="noopener noreferrer"
							class="bg-primary-400 text-surface-950 hover:bg-primary-300 inline-flex min-h-11 flex-1 items-center justify-center gap-1.5 px-4 py-2.5 text-xs font-black tracking-[0.14em] uppercase transition hover:no-underline"
						>
							<span>{externalActionLabel}</span>
							<IconArrowUpRight class="h-4 w-4 shrink-0" />
						</a>
					{:else if showLocalRsvp && currentUser}
						<button
							type="button"
							class="bg-primary-400 text-surface-950 hover:bg-primary-300 inline-flex min-h-11 flex-1 items-center justify-center px-4 py-2.5 text-xs font-black tracking-[0.14em] uppercase transition disabled:cursor-not-allowed disabled:opacity-60"
							onclick={() =>
								submitRsvp(
									currentUserRsvp(selectedOccurrence)?.status === 'going' ? 'cancelled' : 'going'
								)}
							disabled={rsvpLoadingId === selectedOccurrence?.id}
						>
							{#if rsvpLoadingId === selectedOccurrence?.id}
								Saving…
							{:else if currentUserRsvp(selectedOccurrence)?.status === 'going'}
								Leave ride
							{:else}
								RSVP
							{/if}
						</button>
					{:else if showLocalRsvp}
						<button
							type="button"
							class="bg-primary-400 text-surface-950 hover:bg-primary-300 inline-flex min-h-11 flex-1 items-center justify-center px-4 py-2.5 text-xs font-black tracking-[0.14em] uppercase transition"
							onclick={(event) => {
								event.stopPropagation();
								window.dispatchEvent(new Event('open-login'));
							}}
						>
							Log in to RSVP
						</button>
					{/if}

					{#if selectedCalendarLinks.googleUrl}
						<a
							href={selectedCalendarLinks.googleUrl}
							target="_blank"
							rel="noopener noreferrer"
							aria-label="Add selected ride date to Google Calendar"
							class="border-surface-300 text-surface-50 hover:border-primary-400 hover:text-primary-300 inline-flex min-h-11 shrink-0 items-center justify-center border-2 px-3 py-2 text-xs font-black tracking-[0.12em] uppercase transition hover:no-underline"
						>
							Google
						</a>
					{/if}

					{#if selectedCalendarLinks.icsUrl}
						<a
							href={selectedCalendarLinks.icsUrl}
							aria-label="Download .ics calendar file for selected ride date"
							class="border-surface-300 text-surface-50 hover:border-primary-400 hover:text-primary-300 inline-flex min-h-11 shrink-0 items-center justify-center border-2 px-3 py-2 text-xs font-black tracking-[0.12em] uppercase transition hover:no-underline"
						>
							.ICS
						</a>
					{/if}
				</div>
			</div>
		</div>
	{/if}
</div>

<style>
	:global(.linkified-url) {
		word-break: break-word;
		overflow-wrap: anywhere;
	}
</style>
