<script>
	import { beforeNavigate, goto } from '$app/navigation';
	import { focusScrollTarget } from '#lib/client/focusTarget';
	import { createUnsavedNavigationGuard, navigateAfterMutation } from '#lib/client/navigation';
	import { watchImageError } from '#lib/media/optimized';
	import { onMount, tick } from 'svelte';
	import {
		DEFAULT_RIDE_EMAIL_TEMPLATES,
		DEFAULT_RIDE_FORM,
		MONTH_POSITION_OPTIONS,
		RIDE_TIMEZONES,
		SURFACE_TYPE_OPTIONS,
		BIKE_SUITABILITY_OPTIONS,
		WEEKDAY_OPTIONS
	} from '#lib/rides/constants';
	import { formatRideSchedule, getTimezoneShortName } from '#lib/calendar/monthGrid';
	import { isValidLatLng, parseCoordinate } from '#lib/map/leaflet';
	import {
		applyRideHostingMode,
		buildOccurrenceDraft,
		buildRideSavePayload,
		countActiveRsvpRecipients,
		hasUnsavedOccurrenceDraft,
		hasUnsavedOrganizerEmailDraft,
		normalizeRideImageAltByUrl,
		partitionOccurrenceRsvps,
		resolveInitialRideHostedMode,
		toLocalDateTimeValue
	} from '#lib/rides/editorHelpers';
	import {
		consumeSponsorshipRecoveryHandoff,
		stashSponsorshipRecoveryHandoff
	} from '#lib/groups/sponsorshipHandoff';
	import IconSparkles from '@lucide/svelte/icons/sparkles';
	import IconMapPin from '@lucide/svelte/icons/map-pin';
	import IconMail from '@lucide/svelte/icons/mail';
	import IconCalendarClock from '@lucide/svelte/icons/calendar-clock';
	import IconUsers from '@lucide/svelte/icons/users';
	import IconSave from '@lucide/svelte/icons/save';
	import IconLoader from '@lucide/svelte/icons/loader-circle';
	import IconPlus from '@lucide/svelte/icons/plus';
	import IconTrash2 from '@lucide/svelte/icons/trash';
	import IconUndo2 from '@lucide/svelte/icons/undo-2';
	import CoverMediaField from '#lib/components/ai/CoverMediaField.svelte';
	import ConfirmDialog from '#lib/components/ui/ConfirmDialog.svelte';
	import UnsavedNavigationDialog from '#lib/components/ui/UnsavedNavigationDialog.svelte';
	import FileUploadTrigger from '#lib/components/ui/FileUploadTrigger.svelte';
	import HostOrganizationSelector from '#lib/components/groups/HostOrganizationSelector.svelte';
	import LandmarkAside from '#lib/components/ui/LandmarkAside.svelte';
	import { HOST_GROUP_STATUS } from '#lib/groups/hostGroupDirectory';
	import { getAssistantContext } from '#lib/ai/assistantContext.svelte.js';
	import {
		rideDraftFingerprint,
		verifyAppliedFingerprint,
		verifyBaseFingerprint
	} from '#lib/ai/assistantHelpers.js';

	let {
		pageTitle = 'New Ride',
		pageDescription = '',
		initialRide = null,
		initialSponsorshipRequest = null,
		difficultyLevels = [],
		disciplines = [],
		hostGroups = [],
		currentUser = null,
		currentProfile = null,
		manageMode = false
	} = $props();

	function cloneDefaultForm() {
		return JSON.parse(JSON.stringify(DEFAULT_RIDE_FORM));
	}

	function supportedTimezoneOptions() {
		try {
			if (typeof Intl !== 'undefined' && typeof Intl.supportedValuesOf === 'function') {
				const values = Intl.supportedValuesOf('timeZone');
				return values.length ? values : RIDE_TIMEZONES;
			}
		} catch {
			// ignore unsupported browsers
		}
		return RIDE_TIMEZONES;
	}

	async function syncTimezoneFromCoordinates(latitude, longitude) {
		const timezone = await resolveTimezoneForCoordinates(latitude, longitude);
		if (timezone && timezone !== form.timezone) {
			form = { ...form, timezone };
		}
	}

	function safeTrim(value) {
		return value == null ? '' : String(value).trim();
	}

	function slugify(value) {
		return safeTrim(value)
			.toLowerCase()
			.normalize('NFKD')
			.replace(/[^\w\s-]/g, '')
			.replace(/[\s_-]+/g, '-')
			.replace(/^-+|-+$/g, '');
	}

	function initializeForm(ride) {
		const base = cloneDefaultForm();
		if (!ride) {
			base.contactEmail = currentProfile?.email || currentUser?.email || '';
			base.contactPhone = currentProfile?.phone || '';
			return base;
		}

		const activity = ride.activity ?? {};
		const rideDetails = ride.rideDetails ?? {};
		const recurrenceRule = ride.recurrenceRule ?? null;
		const resolvedTimezone = activity.timezone || base.timezone;

		return {
			...base,
			title: activity.title || '',
			slug: activity.slug || '',
			summary: activity.summary || '',
			description: activity.description || '',
			status: activity.status || 'published',
			timezone: resolvedTimezone,
			isHost: Boolean(activity.host_user_id),
			startsAt: toLocalDateTimeValue(activity.starts_at, resolvedTimezone),
			endsAt: toLocalDateTimeValue(activity.ends_at, resolvedTimezone),
			startLocationName: activity.start_location_name || '',
			startLocationAddress: activity.start_location_address || '',
			startLatitude: activity.start_latitude ?? '',
			startLongitude: activity.start_longitude ?? '',
			endLocationName: rideDetails.end_location_name || '',
			endLocationAddress: rideDetails.end_location_address || '',
			endLatitude: rideDetails.end_latitude ?? '',
			endLongitude: rideDetails.end_longitude ?? '',
			contactEmail: activity.contact_email || '',
			contactPhone: activity.contact_phone || '',
			hostGroupId: activity.host_group_id || '',
			externalEventUrl: rideDetails.external_event_url || '',
			externalOrganizerName: rideDetails.external_organizer_name || '',
			imageUrls: rideDetails.image_urls ?? [],
			imageAltByUrl: normalizeRideImageAltByUrl(
				rideDetails.image_alt_by_url ?? rideDetails.imageAltByUrl,
				rideDetails.image_urls ?? []
			),
			participantVisibility: rideDetails.participant_visibility || 'public',
			estimatedDistanceMiles: rideDetails.estimated_distance_miles ?? '',
			estimatedDurationMinutes: rideDetails.estimated_duration_minutes ?? '',
			elevationGainFeet: rideDetails.elevation_gain_feet ?? '',
			paceNotes: rideDetails.pace_notes || '',
			isNoDrop: rideDetails.is_no_drop ?? true,
			surfaceTypes: rideDetails.surface_types ?? [],
			bikeSuitability: rideDetails.bike_suitability ?? [],
			accessibilityNotes: rideDetails.accessibility_notes || '',
			waiverRequired: rideDetails.waiver_required ?? false,
			difficultyLevelIds: (ride.difficultyLevels ?? []).map((item) => item.id),
			ridingDisciplineIds: (ride.ridingDisciplines ?? []).map((item) => item.id),
			recurrenceEnabled: Boolean(recurrenceRule),
			recurrenceFrequency: recurrenceRule?.frequency || 'weekly',
			recurrenceInterval: recurrenceRule?.interval_count || 1,
			recurrenceWeekdays: recurrenceRule?.by_weekdays ?? [],
			recurrenceMonthPositions: recurrenceRule?.by_set_positions ?? [1],
			recurrenceUntilOn: recurrenceRule?.until_on || '',
			exclusions: (ride.exclusions ?? []).map((entry) => ({
				id: entry.id,
				starts_on: entry.starts_on,
				ends_on: entry.ends_on,
				note: entry.note || ''
			})),
			emailTemplates:
				ride.emailTemplates?.map((template, index) => ({
					id: template.id || `template-${index + 1}`,
					name: template.name,
					templateType: template.template_type || template.templateType || 'reminder',
					sendOffsetMinutes: template.send_offset_minutes ?? template.sendOffsetMinutes ?? '',
					subject: template.subject || '',
					body: template.body || '',
					isActive: template.is_active ?? template.isActive ?? true
				})) ?? base.emailTemplates
		};
	}

	function getEffectiveImageAltByUrl(targetForm = form) {
		const leadUrl = targetForm.imageUrls?.[0] || '';
		const merged = {
			...(targetForm.imageAltByUrl ?? {}),
			...imageAltByUrl,
			...(leadUrl ? { [leadUrl]: leadImageAlt } : {})
		};
		return normalizeRideImageAltByUrl(merged, targetForm.imageUrls ?? []);
	}

	function buildPayload() {
		return buildRideSavePayload(
			{
				...form,
				imageAltByUrl: getEffectiveImageAltByUrl(form)
			},
			{
				sponsorshipGroupId,
				sponsorshipMessage,
				cancelPendingSponsorship
			}
		);
	}

	function mergeDraft(draft) {
		if (!draft) return;
		const metadata = draft.metadata ?? {};
		const rideDraft = draft.ride ?? {};
		const recurrence = draft.recurrence ?? {};
		const draftTimezone = safeTrim(metadata.timezone) || form.timezone;

		form = {
			...form,
			title: metadata.title ?? form.title,
			summary: metadata.summary ?? form.summary,
			description: metadata.description ?? form.description,
			status: metadata.status ?? form.status,
			timezone: draftTimezone,
			startsAt: metadata.starts_at
				? toLocalDateTimeValue(metadata.starts_at, draftTimezone)
				: form.startsAt,
			endsAt: metadata.ends_at
				? toLocalDateTimeValue(metadata.ends_at, draftTimezone)
				: form.endsAt,
			startLocationName: metadata.start_location_name ?? form.startLocationName,
			startLocationAddress: metadata.start_location_address ?? form.startLocationAddress,
			startLatitude: metadata.start_latitude ?? form.startLatitude,
			startLongitude: metadata.start_longitude ?? form.startLongitude,
			endLocationName: metadata.end_location_name ?? form.endLocationName,
			endLocationAddress: metadata.end_location_address ?? form.endLocationAddress,
			endLatitude: metadata.end_latitude ?? form.endLatitude,
			endLongitude: metadata.end_longitude ?? form.endLongitude,
			participantVisibility: rideDraft.participant_visibility ?? form.participantVisibility,
			estimatedDistanceMiles: rideDraft.estimated_distance_miles ?? form.estimatedDistanceMiles,
			estimatedDurationMinutes:
				rideDraft.estimated_duration_minutes ?? form.estimatedDurationMinutes,
			elevationGainFeet: rideDraft.elevation_gain_feet ?? form.elevationGainFeet,
			paceNotes: rideDraft.pace_notes ?? form.paceNotes,
			isNoDrop: rideDraft.is_no_drop ?? form.isNoDrop,
			surfaceTypes: rideDraft.surface_types ?? form.surfaceTypes,
			bikeSuitability: rideDraft.bike_suitability ?? form.bikeSuitability,
			accessibilityNotes: rideDraft.accessibility_notes ?? form.accessibilityNotes,
			waiverRequired: rideDraft.waiver_required ?? form.waiverRequired,
			externalEventUrl: rideDraft.external_event_url ?? form.externalEventUrl,
			externalOrganizerName: rideDraft.external_organizer_name ?? form.externalOrganizerName,
			recurrenceEnabled: recurrence.enabled ?? form.recurrenceEnabled,
			recurrenceFrequency: recurrence.frequency ?? form.recurrenceFrequency,
			recurrenceInterval: recurrence.interval_count ?? form.recurrenceInterval,
			recurrenceWeekdays: recurrence.by_weekdays ?? form.recurrenceWeekdays,
			recurrenceMonthPositions: recurrence.by_set_positions ?? form.recurrenceMonthPositions,
			recurrenceUntilOn: recurrence.until_on ?? form.recurrenceUntilOn
		};

		if (!slugTouched && form.title) {
			form.slug = slugify(form.title);
		}

		if (rideDraft.difficulty_labels?.length) {
			form.difficultyLevelIds = difficultyLevels
				.filter((level) =>
					rideDraft.difficulty_labels.some(
						(label) =>
							safeTrim(label).toLowerCase() === safeTrim(level.name).toLowerCase() ||
							safeTrim(label).toLowerCase() === safeTrim(level.slug).toLowerCase()
					)
				)
				.map((level) => level.id);
		}

		if (rideDraft.riding_disciplines?.length) {
			form.ridingDisciplineIds = disciplines
				.filter((discipline) =>
					rideDraft.riding_disciplines.some(
						(label) =>
							safeTrim(label).toLowerCase() === safeTrim(discipline.name).toLowerCase() ||
							safeTrim(label).toLowerCase() === safeTrim(discipline.slug).toLowerCase()
					)
				)
				.map((discipline) => discipline.id);
		}

		if (draft.email_templates?.length) {
			form.emailTemplates = draft.email_templates.map((template, index) => ({
				id: `ai-template-${index + 1}-${Date.now()}`,
				name: template.name || `Reminder ${index + 1}`,
				templateType: template.template_type || 'reminder',
				sendOffsetMinutes: template.send_offset_minutes ?? '',
				subject: template.subject || '',
				body: template.body || '',
				isActive: true
			}));
		}
	}

	function toggleSelection(listKey, value) {
		const next = new Set(form[listKey]);
		if (next.has(value)) next.delete(value);
		else next.add(value);
		form = { ...form, [listKey]: Array.from(next) };
	}

	function addExclusion() {
		form = {
			...form,
			exclusions: [
				...form.exclusions,
				{ id: `new-exclusion-${Date.now()}`, starts_on: '', ends_on: '', note: '' }
			]
		};
	}

	function updateExclusion(id, key, value) {
		form = {
			...form,
			exclusions: form.exclusions.map((entry) =>
				entry.id === id ? { ...entry, [key]: value } : entry
			)
		};
	}

	async function clearExternalEventUrl() {
		form = { ...form, externalEventUrl: '' };
		await tick();
		externalEventUrlInputEl?.focus();
	}

	async function clearExternalOrganizerName() {
		form = { ...form, externalOrganizerName: '' };
		await tick();
		externalOrganizerNameInputEl?.focus();
	}

	async function removeExclusion(id) {
		const removedIndex = form.exclusions.findIndex((entry) => entry.id === id);
		const nextExclusions = form.exclusions.filter((entry) => entry.id !== id);
		form = { ...form, exclusions: nextExclusions };
		await tick();
		if (nextExclusions.length > 0) {
			const targetIndex = Math.min(Math.max(removedIndex, 0), nextExclusions.length - 1);
			const rows = exclusionsListEl?.querySelectorAll('[data-exclusion-row]');
			const targetInput = rows?.[targetIndex]?.querySelector('input:not([disabled])');
			if (targetInput instanceof HTMLElement) {
				targetInput.focus();
				return;
			}
		}
		addExclusionBtnEl?.focus();
	}

	function addEmailTemplate() {
		form = {
			...form,
			emailTemplates: [
				...form.emailTemplates,
				{
					id: `template-${Date.now()}`,
					name: 'Reminder',
					templateType: 'reminder',
					sendOffsetMinutes: 24 * 60,
					subject: '',
					body: '',
					isActive: true
				}
			]
		};
	}

	function updateEmailTemplate(id, key, value) {
		form = {
			...form,
			emailTemplates: form.emailTemplates.map((template) =>
				template.id === id ? { ...template, [key]: value } : template
			)
		};
	}

	async function removeEmailTemplate(id) {
		const removedIndex = form.emailTemplates.findIndex((template) => template.id === id);
		const nextTemplates = form.emailTemplates.filter((template) => template.id !== id);
		form = { ...form, emailTemplates: nextTemplates };
		await tick();
		if (nextTemplates.length > 0) {
			const targetIndex = Math.min(Math.max(removedIndex, 0), nextTemplates.length - 1);
			const rows = emailTemplatesListEl?.querySelectorAll('[data-email-template-row]');
			const targetInput = rows?.[targetIndex]?.querySelector('input:not([disabled])');
			if (targetInput instanceof HTMLElement) {
				targetInput.focus();
				return;
			}
		}
		addEmailTemplateBtnEl?.focus();
	}

	async function restoreDefaultEmailTemplates() {
		const nextTemplates = DEFAULT_RIDE_EMAIL_TEMPLATES.map((template, index) => ({
			id: `new-template-${index + 1}`,
			...template,
			isActive: true
		}));
		form = {
			...form,
			emailTemplates: nextTemplates
		};
		await tick();
		if (nextTemplates.length > 0) {
			const rows = emailTemplatesListEl?.querySelectorAll('[data-email-template-row]');
			const targetInput = rows?.[0]?.querySelector('input:not([disabled])');
			if (targetInput instanceof HTMLElement) {
				targetInput.focus();
				return;
			}
		}
		addEmailTemplateBtnEl?.focus();
	}

	function updateSeriesLocationField(prefix, field, value) {
		const latKey = prefix === 'start' ? 'startLatitude' : 'endLatitude';
		const lngKey = prefix === 'start' ? 'startLongitude' : 'endLongitude';
		form = {
			...form,
			[field]: value,
			[latKey]: '',
			[lngKey]: ''
		};
	}

	function updateTitle(value) {
		form = { ...form, title: value };
		if (!slugTouched) {
			form = { ...form, slug: slugify(value) };
		}
	}

	const MAX_FINISH_DISTANCE_KM = 500;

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

	function isWithinFinishDistance(startLat, startLng, endLat, endLng) {
		const distanceKm = haversineDistanceKm(startLat, startLng, endLat, endLng);
		return distanceKm === null || distanceKm <= MAX_FINISH_DISTANCE_KM;
	}

	async function geocodeLocation(query) {
		if (!safeTrim(query)) return null;
		const response = await fetch(`/api/geocode?q=${encodeURIComponent(query)}`);
		const payload = await response.json().catch(() => ({}));
		if (!response.ok) throw new Error(payload?.error || 'Unable to geocode location.');
		return payload?.data?.[0] ?? null;
	}

	async function resolveTimezoneForCoordinates(latitude, longitude) {
		if (latitude == null || longitude == null || latitude === '' || longitude === '') return null;
		const response = await fetch(
			`/api/timezone?latitude=${encodeURIComponent(latitude)}&longitude=${encodeURIComponent(longitude)}`
		);
		const payload = await response.json().catch(() => ({}));
		if (!response.ok) return null;
		return safeTrim(payload?.data?.timezone) || null;
	}

	async function geocode(prefix) {
		const query =
			prefix === 'start'
				? form.startLocationAddress || form.startLocationName
				: safeTrim(form.endLocationAddress);
		if (!safeTrim(query)) return;

		geocodeLoading = prefix;
		geocodeError = '';
		try {
			const match = await geocodeLocation(query);
			if (!match) throw new Error('No matching location was found.');
			if (prefix === 'start') {
				const timezone =
					(await resolveTimezoneForCoordinates(match.latitude, match.longitude)) || form.timezone;
				form = {
					...form,
					startLocationAddress: form.startLocationAddress || match.label,
					startLatitude: match.latitude,
					startLongitude: match.longitude,
					timezone
				};
			} else {
				if (
					!isWithinFinishDistance(
						form.startLatitude,
						form.startLongitude,
						match.latitude,
						match.longitude
					)
				) {
					throw new Error('Matched finish location is more than 500 km from the start location.');
				}
				form = {
					...form,
					endLocationAddress: form.endLocationAddress || match.label,
					endLatitude: match.latitude,
					endLongitude: match.longitude
				};
			}
		} catch (error) {
			geocodeError = error.message || 'Unable to geocode location.';
		} finally {
			geocodeLoading = '';
		}
	}

	async function ensureGeocodedForm() {
		let nextForm = { ...form };
		let didUpdate = false;
		let warningMessage = '';

		const startQuery = safeTrim(nextForm.startLocationAddress || nextForm.startLocationName);
		if (!startQuery) {
			if (
				(nextForm.startLatitude !== '' && nextForm.startLatitude != null) ||
				(nextForm.startLongitude !== '' && nextForm.startLongitude != null)
			) {
				nextForm.startLatitude = '';
				nextForm.startLongitude = '';
				didUpdate = true;
			}
		} else if (
			nextForm.startLatitude === '' ||
			nextForm.startLatitude == null ||
			nextForm.startLongitude === '' ||
			nextForm.startLongitude == null
		) {
			try {
				const match = await geocodeLocation(startQuery);
				if (match) {
					const timezone =
						(await resolveTimezoneForCoordinates(match.latitude, match.longitude).catch(
							() => null
						)) || nextForm.timezone;
					nextForm = {
						...nextForm,
						startLocationAddress: nextForm.startLocationAddress || match.label,
						startLatitude: match.latitude,
						startLongitude: match.longitude,
						timezone
					};
					didUpdate = true;
				}
			} catch (error) {
				warningMessage =
					error instanceof Error && error.message
						? error.message
						: 'Unable to geocode location right now.';
			}
		}

		const endAddress = safeTrim(nextForm.endLocationAddress);
		if (!endAddress) {
			if (
				(nextForm.endLatitude !== '' && nextForm.endLatitude != null) ||
				(nextForm.endLongitude !== '' && nextForm.endLongitude != null)
			) {
				nextForm = {
					...nextForm,
					endLatitude: '',
					endLongitude: ''
				};
				didUpdate = true;
			}
		} else if (
			nextForm.endLatitude === '' ||
			nextForm.endLatitude == null ||
			nextForm.endLongitude === '' ||
			nextForm.endLongitude == null
		) {
			try {
				const match = await geocodeLocation(endAddress);
				if (
					match &&
					isWithinFinishDistance(
						nextForm.startLatitude,
						nextForm.startLongitude,
						match.latitude,
						match.longitude
					)
				) {
					nextForm = {
						...nextForm,
						endLatitude: match.latitude,
						endLongitude: match.longitude
					};
					didUpdate = true;
				}
			} catch (error) {
				if (!warningMessage) {
					warningMessage =
						error instanceof Error && error.message
							? error.message
							: 'Unable to geocode location right now.';
				}
			}
		}

		if (didUpdate) form = nextForm;
		if (warningMessage) geocodeError = warningMessage;
		return nextForm;
	}

	function clearFieldError(key) {
		if (fieldErrors[key]) {
			fieldErrors = { ...fieldErrors, [key]: '' };
		}
	}

	function validateRequiredFields() {
		const nextErrors = {
			title: safeTrim(form.title) ? '' : 'Ride title is required.',
			startsAt: safeTrim(form.startsAt) ? '' : 'Ride start time is required.',
			endsAt: safeTrim(form.endsAt) ? '' : 'Ride end time is required.',
			startLocationName: safeTrim(form.startLocationName) ? '' : 'Start location is required.'
		};
		fieldErrors = nextErrors;

		const orderedChecks = [
			{ key: 'title', id: 'ride-editor-title' },
			{ key: 'startsAt', id: 'ride-editor-starts-at' },
			{ key: 'endsAt', id: 'ride-editor-ends-at' },
			{ key: 'startLocationName', id: 'ride-editor-start-location' }
		];
		const firstMissing = orderedChecks.find((entry) => Boolean(nextErrors[entry.key]));
		if (!firstMissing) return true;

		saveError = nextErrors[firstMissing.key];
		focusScrollTarget(firstMissing.id, { block: 'center' });
		return false;
	}

	async function saveRide() {
		saveError = '';
		saveSuccess = '';
		geocodeError = '';
		if (!validateRequiredFields()) {
			return;
		}
		saving = true;
		try {
			const targetRideId = rideId || createdRideId;
			const isUpdatingExisting = manageMode || Boolean(targetRideId);
			const endpoint = isUpdatingExisting ? `/api/rides/${targetRideId}` : '/api/rides';
			const geocodedForm = await ensureGeocodedForm();
			const payload = buildRideSavePayload(
				{
					...geocodedForm,
					imageAltByUrl: getEffectiveImageAltByUrl(geocodedForm)
				},
				{
					sponsorshipGroupId,
					sponsorshipMessage,
					cancelPendingSponsorship
				}
			);
			if (isUpdatingExisting && form.recurrenceEnabled && applyFromOccurrenceStart) {
				payload.cutoffStart = applyFromOccurrenceStart;
			}

			const response = await fetch(endpoint, {
				method: isUpdatingExisting ? 'PUT' : 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(payload)
			});
			const result = await response.json().catch(() => ({}));
			if (!response.ok) throw new Error(result?.error || 'Unable to save ride.');

			const slug = result?.data?.activity?.slug;
			if (result?.data?.activity?.id) {
				createdRideId = String(result.data.activity.id);
			}
			if (payload.sponsorshipGroupId && form.hostGroupId) {
				form = { ...form, hostGroupId: '' };
			}

			const failedSponsorship = Boolean(
				result?.sponsorshipWarning || (payload.sponsorshipGroupId && !result?.sponsorshipRequest)
			);
			if (failedSponsorship) {
				const warningText =
					result?.sponsorshipWarning ||
					'Ride saved under personal hosting, but the sponsorship request could not be sent.';
				sponsorshipWarning = warningText;
				if (!manageMode && slug) {
					let stashed = false;
					try {
						stashed = stashSponsorshipRecoveryHandoff('ride', slug, {
							groupId: sponsorshipGroupId,
							message: sponsorshipMessage,
							warning: warningText
						});
					} catch {
						stashed = false;
					}
					if (stashed) {
						try {
							await navigateAfterMutation(`/ride/${encodeURIComponent(slug)}/manage`, {
								replace: true
							});
						} catch {
							// Keep inline sponsorshipWarning + createdRideId retry banner active on the current view.
						}
					}
					return;
				}
				if (manageMode && slug && slug !== rideSlug) {
					let stashed = false;
					try {
						stashed = stashSponsorshipRecoveryHandoff('ride', slug, {
							groupId: sponsorshipGroupId,
							message: sponsorshipMessage,
							warning: warningText
						});
					} catch {
						stashed = false;
					}
					if (stashed) {
						try {
							await navigateAfterMutation(`/ride/${encodeURIComponent(slug)}/manage`, {
								replace: true
							});
						} catch {
							// Keep inline sponsorshipWarning + retry banner active on the current view.
						}
					}
					return;
				}
				return;
			}

			cancelPendingSponsorship = false;
			sponsorshipWarning = '';
			if (result?.sponsorshipRequest) {
				activeSponsorshipRequest = result.sponsorshipRequest;
				sponsorshipGroupId = '';
				sponsorshipMessage = '';
			} else if (
				(payload.cancelPendingSponsorship || payload.hostGroupId) &&
				activeSponsorshipRequest?.status === 'pending'
			) {
				activeSponsorshipRequest = null;
			}
			saveSuccess = result?.sponsorshipRequest
				? isUpdatingExisting
					? 'Ride updated under personal hosting and sponsorship request sent.'
					: 'Ride created under personal hosting and sponsorship request sent.'
				: isUpdatingExisting
					? 'Ride updated.'
					: 'Ride created.';
			savedRideFingerprint = rideDraftFingerprint(buildPayload());
			if (slug && !geocodeError) {
				try {
					await navigateAfterMutation(`/ride/${encodeURIComponent(slug)}`, {
						replace: isUpdatingExisting
					});
				} catch {
					// Preserve saveSuccess on the current view if client navigation fails.
				}
			}
		} catch (error) {
			saveError = error.message || 'Unable to save ride.';
		} finally {
			saving = false;
		}
	}

	async function retrySponsorshipRequest() {
		if (!effectiveRideId || !sponsorshipGroupId || sponsorshipRetrying) return;
		sponsorshipRetrying = true;
		saveError = '';
		saveSuccess = '';
		try {
			const response = await fetch('/api/event-sponsorship-requests', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					eventType: 'ride',
					eventId: effectiveRideId,
					groupId: sponsorshipGroupId,
					message: sponsorshipMessage
				})
			});
			const result = await response.json().catch(() => ({}));
			if (!response.ok) {
				sponsorshipWarning = result?.error || 'Unable to send sponsorship request right now.';
				return;
			}
			activeSponsorshipRequest = result?.data ?? null;
			if (form.hostGroupId) {
				form = { ...form, hostGroupId: '' };
			}
			sponsorshipGroupId = '';
			sponsorshipMessage = '';
			sponsorshipWarning = '';
			saveSuccess =
				'Sponsorship request sent. Your ride remains under personal hosting until approved.';
		} catch (error) {
			sponsorshipWarning =
				error instanceof Error ? error.message : 'Unable to send sponsorship request right now.';
		} finally {
			sponsorshipRetrying = false;
		}
	}

	async function uploadCoverImage(files) {
		const file = files?.[0];
		if (!file) return;
		imageUploadError = '';
		imageUploading = true;
		try {
			const formData = new FormData();
			formData.append('files', file);

			const response = await fetch('/api/rides/images', {
				method: 'POST',
				body: formData
			});
			const result = await response.json().catch(() => ({}));
			if (!response.ok) throw new Error(result?.error || 'Unable to upload cover image.');

			const uploadedUrl = (result?.files ?? []).map((entry) => entry?.url).find(Boolean);
			if (!uploadedUrl) throw new Error('Unable to upload cover image.');

			const rest = form.imageUrls
				.slice(form.imageUrls.length ? 1 : 0)
				.filter((imageUrl) => imageUrl !== uploadedUrl);
			form = {
				...form,
				imageUrls: [uploadedUrl, ...rest].slice(0, 6)
			};
		} catch (error) {
			imageUploadError = error.message || 'Unable to upload cover image.';
		} finally {
			imageUploading = false;
		}
	}

	async function uploadImages(files) {
		if (!files?.length) return;
		imageUploadError = '';
		imageUploading = true;
		try {
			const remainingSlots = Math.max(0, 6 - form.imageUrls.length);
			if (!remainingSlots) {
				throw new Error('You can attach up to 6 images per ride.');
			}

			const selectedFiles = Array.from(files).slice(0, remainingSlots);
			const formData = new FormData();
			for (const file of selectedFiles) {
				formData.append('files', file);
			}

			const response = await fetch('/api/rides/images', {
				method: 'POST',
				body: formData
			});
			const result = await response.json().catch(() => ({}));
			if (!response.ok) throw new Error(result?.error || 'Unable to upload images.');

			const urls = (result?.files ?? []).map((file) => file?.url).filter(Boolean);
			form = {
				...form,
				imageUrls: [...form.imageUrls, ...urls].slice(0, 6)
			};
		} catch (error) {
			imageUploadError = error.message || 'Unable to upload images.';
		} finally {
			imageUploading = false;
		}
	}

	function buildRideImageContext() {
		const contextGroupId = form.hostGroupId || sponsorshipGroupId;
		const selectedHostGroup = localHostGroups.find(
			(group) => String(group.id) === String(contextGroupId)
		);
		const startLocation = [safeTrim(form.startLocationName), safeTrim(form.startLocationAddress)]
			.filter(Boolean)
			.join(' · ');
		const endLocation = [safeTrim(form.endLocationName), safeTrim(form.endLocationAddress)]
			.filter(Boolean)
			.join(' · ');
		const difficulty = difficultyLevels
			.filter((level) => form.difficultyLevelIds.includes(level.id))
			.map((level) => level.name);
		const selectedDisciplines = disciplines
			.filter((discipline) => form.ridingDisciplineIds.includes(discipline.id))
			.map((discipline) => discipline.name);

		return {
			title: form.title,
			summary: form.summary,
			description: form.description,
			startLocation,
			endLocation,
			hostGroupLocation: [
				selectedHostGroup?.city,
				selectedHostGroup?.state_region,
				selectedHostGroup?.country
			]
				.filter((value) => safeTrim(value))
				.join(', '),
			hostGroupState: safeTrim(selectedHostGroup?.state_region),
			time: [form.startsAt, form.endsAt].filter(Boolean).join(' to '),
			distance: form.estimatedDistanceMiles ? `${form.estimatedDistanceMiles} miles` : '',
			difficulty,
			disciplines: selectedDisciplines,
			hostGroup: selectedHostGroup?.name || '',
			paceNotes: form.paceNotes,
			accessibilityNotes: form.accessibilityNotes
		};
	}

	function applyGeneratedRideImage(result) {
		const url = safeTrim(result?.url);
		if (!url) return;
		const generatedAlt = safeTrim(result?.alt_text || result?.altText);
		const nextImages = [url, ...form.imageUrls.filter((imageUrl) => imageUrl !== url)].slice(0, 6);
		let nextAltMap = { ...imageAltByUrl };
		if (generatedAlt) {
			nextAltMap = {
				...nextAltMap,
				[url]: generatedAlt
			};
			imageAltByUrl = nextAltMap;
			leadImageAlt = generatedAlt;
		}

		form = {
			...form,
			imageUrls: nextImages,
			imageAltByUrl: normalizeRideImageAltByUrl(nextAltMap, nextImages)
		};
	}

	async function removeImage(index) {
		const removedUrl = form.imageUrls[index] || '';
		const currentLeadUrl = form.imageUrls[0] || '';
		const flushedAltMap = {
			...imageAltByUrl,
			...(currentLeadUrl ? { [currentLeadUrl]: leadImageAlt } : {})
		};
		const nextImages = form.imageUrls.filter((_, imageIndex) => imageIndex !== index);
		const nextAltMap = normalizeRideImageAltByUrl(flushedAltMap, nextImages);
		imageAltByUrl = nextAltMap;
		if (removedUrl && failedGalleryUrls[removedUrl]) {
			const { [removedUrl]: _removedFailed, ...remainingFailed } = failedGalleryUrls;
			void _removedFailed;
			failedGalleryUrls = remainingFailed;
		}
		form = {
			...form,
			imageUrls: nextImages,
			imageAltByUrl: nextAltMap
		};
		leadImageAlt = nextImages[0] ? nextAltMap[nextImages[0]] || '' : '';
		await tick();

		if (index > 0 && nextImages.length > 1) {
			const targetCardIndex = Math.min(Math.max(index - 1, 0), nextImages.length - 2);
			const cards = imagesSectionEl?.querySelectorAll('.ride-image-card');
			const targetButton = cards?.[targetCardIndex]?.querySelector('button:not([disabled])');
			if (targetButton instanceof HTMLElement) {
				targetButton.focus();
				return;
			}
		}

		if (index > 0 && nextImages.length === 1) {
			const galleryUploadTrigger = imagesSectionEl?.querySelector(
				'[data-focus-key="ride-add-gallery-photos"]:not([disabled])'
			);
			if (galleryUploadTrigger instanceof HTMLElement) {
				galleryUploadTrigger.focus();
				return;
			}
		}

		if (index === 0 && nextImages.length > 0) {
			const coverRemoveTrigger = imagesSectionEl?.querySelector(
				'.cover-media-preview-actions button:not([disabled])'
			);
			if (coverRemoveTrigger instanceof HTMLElement) {
				coverRemoveTrigger.focus();
				return;
			}
		}

		const coverUploadTrigger = imagesSectionEl?.querySelector(
			'.cover-media-field button:not([disabled])'
		);
		if (coverUploadTrigger instanceof HTMLElement) {
			coverUploadTrigger.focus();
		}
	}

	async function promoteImage(index) {
		if (index <= 0 || index >= form.imageUrls.length) return;
		const currentLeadUrl = form.imageUrls[0] || '';
		const flushedAltMap = {
			...imageAltByUrl,
			...(currentLeadUrl ? { [currentLeadUrl]: leadImageAlt } : {})
		};
		const nextImages = [...form.imageUrls];
		const [selected] = nextImages.splice(index, 1);
		nextImages.unshift(selected);
		const nextAltMap = normalizeRideImageAltByUrl(flushedAltMap, nextImages);
		imageAltByUrl = nextAltMap;
		form = {
			...form,
			imageUrls: nextImages,
			imageAltByUrl: nextAltMap
		};
		leadImageAlt = nextAltMap[selected] || '';
		await tick();

		if (nextImages.length > 1) {
			const targetCardIndex = Math.min(Math.max(index - 1, 0), nextImages.length - 2);
			const cards = imagesSectionEl?.querySelectorAll('.ride-image-card');
			const targetButton = cards?.[targetCardIndex]?.querySelector('button:not([disabled])');
			if (targetButton instanceof HTMLElement) {
				targetButton.focus();
				return;
			}
		}

		const coverActionTrigger = imagesSectionEl?.querySelector(
			'.cover-media-preview-actions button:not([disabled])'
		);
		if (coverActionTrigger instanceof HTMLElement) {
			coverActionTrigger.focus();
			return;
		}

		const coverUploadTrigger = imagesSectionEl?.querySelector(
			'.cover-media-field button:not([disabled])'
		);
		if (coverUploadTrigger instanceof HTMLElement) {
			coverUploadTrigger.focus();
		}
	}

	/**
	 * @param {string} nextTabId
	 * @param {HTMLElement | null} [triggerEl]
	 */
	function selectManageTab(nextTabId, triggerEl = null) {
		if (nextTabId === activeManageTab) return;
		const hasUnsavedDraft =
			(activeManageTab === 'occurrence' &&
				hasUnsavedOccurrenceDraft(
					occurrenceDraft,
					occurrenceEntries,
					form.timezone || initialRide?.activity?.timezone
				)) ||
			(activeManageTab === 'email' &&
				hasUnsavedOrganizerEmailDraft(organizerEmailSubject, organizerEmailBody));
		if (hasUnsavedDraft) {
			pendingManageTab = nextTabId;
			pendingManageTabTriggerEl =
				triggerEl instanceof HTMLElement
					? triggerEl
					: typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
						? document.activeElement
						: null;
			return;
		}
		pendingManageTab = null;
		activeManageTab = nextTabId;
	}

	function cancelSelectManageTab() {
		pendingManageTab = null;
	}

	function confirmSelectManageTab() {
		if (!pendingManageTab) return;
		const nextTab = pendingManageTab;
		pendingManageTab = null;
		activeManageTab = nextTab;
	}

	function applyRideAiProposal(proposal) {
		if (!proposal?.draft) {
			return { ok: false, error: 'No ride draft to apply.' };
		}
		const currentFp = rideDraftFingerprint(buildPayload());
		const check = verifyBaseFingerprint(
			currentFp,
			proposal.baseFingerprint,
			'Your ride form changed after this draft was created. Ask Ride Muse again so it uses your latest edits.'
		);
		if (!check.ok) return check;

		const previous = {
			form: JSON.parse(JSON.stringify(form)),
			slugTouched
		};
		mergeDraft(proposal.draft);
		aiAppliedSnapshot = previous;
		aiAppliedFingerprint = rideDraftFingerprint(buildPayload());
		aiUndoConflictMessage = '';
		return { ok: true };
	}

	function undoRideAiProposal() {
		if (!aiAppliedSnapshot) {
			return { ok: false, error: 'No applied Ride Muse draft to undo.' };
		}
		const currentFp = rideDraftFingerprint(buildPayload());
		const check = verifyAppliedFingerprint(
			currentFp,
			aiAppliedFingerprint,
			'You edited the ride form after applying this draft, so undo was skipped to protect your newer changes.'
		);
		if (!check.ok) {
			aiUndoConflictMessage = check.error;
			return check;
		}
		form = JSON.parse(JSON.stringify(aiAppliedSnapshot.form));
		slugTouched = aiAppliedSnapshot.slugTouched;
		aiAppliedSnapshot = null;
		aiAppliedFingerprint = '';
		aiUndoConflictMessage = '';
		return { ok: true };
	}

	function openRideMuse(prompt = '', triggerEl = rideMuseBtnEl) {
		assistantContext.open({
			mode: 'page',
			prompt,
			submit: Boolean(prompt),
			triggerEl
		});
	}

	function formatOccurrenceOptionLabel(occurrence) {
		if (!occurrence?.starts_at) return '';
		const tz = form.timezone || initialRide?.activity?.timezone || 'UTC';
		const schedule = formatRideSchedule(occurrence.starts_at, occurrence.ends_at, tz, {
			rangeSeparator: ' - '
		});
		const shortTz = getTimezoneShortName(occurrence.starts_at, tz);
		const base = shortTz ? `${schedule} (${shortTz})` : schedule;
		const titleOverride = safeTrim(occurrence.title_override);
		return titleOverride ? `${base} · ${titleOverride}` : base;
	}

	function beginOccurrenceEdit(occurrence) {
		occurrenceSaveError = '';
		occurrenceGeocodeError = '';
		if (!occurrence) {
			occurrenceDraft = null;
			return;
		}
		selectedManageOccurrenceId = occurrence.id ?? selectedManageOccurrenceId;
		occurrenceDraft = buildOccurrenceDraft(
			occurrence,
			form.timezone || initialRide?.activity?.timezone
		);
	}

	function updateOccurrenceLocationField(prefix, field, value) {
		if (!occurrenceDraft) return;
		const latKey = prefix === 'start' ? 'startLatitude' : 'endLatitude';
		const lngKey = prefix === 'start' ? 'startLongitude' : 'endLongitude';
		occurrenceDraft = {
			...occurrenceDraft,
			[field]: value,
			[latKey]: null,
			[lngKey]: null
		};
	}

	function resolveOccurrenceReferenceStartCoords(draft) {
		if (isValidLatLng(draft?.startLatitude, draft?.startLongitude)) {
			return { latitude: draft.startLatitude, longitude: draft.startLongitude };
		}
		if (!safeTrim(draft?.startLocationAddress || draft?.startLocationName)) {
			if (isValidLatLng(form.startLatitude, form.startLongitude)) {
				return { latitude: form.startLatitude, longitude: form.startLongitude };
			}
			if (
				isValidLatLng(initialRide?.activity?.start_latitude, initialRide?.activity?.start_longitude)
			) {
				return {
					latitude: initialRide.activity.start_latitude,
					longitude: initialRide.activity.start_longitude
				};
			}
		}
		return null;
	}

	async function geocodeOccurrence(prefix) {
		if (!occurrenceDraft) return;
		const query =
			prefix === 'start'
				? occurrenceDraft.startLocationAddress || occurrenceDraft.startLocationName
				: safeTrim(occurrenceDraft.endLocationAddress);
		if (!safeTrim(query)) return;

		occurrenceGeocodeLoading = prefix;
		occurrenceGeocodeError = '';
		try {
			const match = await geocodeLocation(query);
			if (!match) throw new Error('No matching location was found.');
			if (prefix === 'start') {
				occurrenceDraft = {
					...occurrenceDraft,
					startLocationAddress: occurrenceDraft.startLocationAddress || match.label,
					startLatitude: match.latitude,
					startLongitude: match.longitude
				};
			} else {
				const refStart = resolveOccurrenceReferenceStartCoords(occurrenceDraft);
				if (
					refStart &&
					!isWithinFinishDistance(
						refStart.latitude,
						refStart.longitude,
						match.latitude,
						match.longitude
					)
				) {
					throw new Error('Matched finish location is more than 500 km from the start location.');
				}
				occurrenceDraft = {
					...occurrenceDraft,
					endLocationAddress: occurrenceDraft.endLocationAddress || match.label,
					endLatitude: match.latitude,
					endLongitude: match.longitude
				};
			}
		} catch (error) {
			occurrenceGeocodeError = error.message || 'Unable to geocode location.';
		} finally {
			occurrenceGeocodeLoading = '';
		}
	}

	async function ensureGeocodedOccurrenceDraft() {
		if (!occurrenceDraft) return null;
		let nextDraft = { ...occurrenceDraft };
		let didUpdate = false;

		const startQuery = safeTrim(nextDraft.startLocationAddress || nextDraft.startLocationName);
		if (!startQuery) {
			if (nextDraft.startLatitude !== null || nextDraft.startLongitude !== null) {
				nextDraft.startLatitude = null;
				nextDraft.startLongitude = null;
				didUpdate = true;
			}
		} else if (nextDraft.startLatitude == null || nextDraft.startLongitude == null) {
			const match = await geocodeLocation(startQuery).catch(() => null);
			if (match) {
				nextDraft = {
					...nextDraft,
					startLocationAddress: nextDraft.startLocationAddress || match.label,
					startLatitude: match.latitude,
					startLongitude: match.longitude
				};
				didUpdate = true;
			}
		}

		const endAddress = safeTrim(nextDraft.endLocationAddress);
		if (!endAddress) {
			if (nextDraft.endLatitude !== null || nextDraft.endLongitude !== null) {
				nextDraft.endLatitude = null;
				nextDraft.endLongitude = null;
				didUpdate = true;
			}
		} else if (nextDraft.endLatitude == null || nextDraft.endLongitude == null) {
			const match = await geocodeLocation(endAddress).catch(() => null);
			const refStart = resolveOccurrenceReferenceStartCoords(nextDraft);
			if (
				match &&
				(!refStart ||
					isWithinFinishDistance(
						refStart.latitude,
						refStart.longitude,
						match.latitude,
						match.longitude
					))
			) {
				nextDraft = {
					...nextDraft,
					endLatitude: match.latitude,
					endLongitude: match.longitude
				};
				didUpdate = true;
			}
		}

		if (didUpdate) occurrenceDraft = nextDraft;
		return nextDraft;
	}

	async function saveOccurrence() {
		if (!occurrenceDraft?.id) return;
		occurrenceSaveError = '';
		occurrenceGeocodeError = '';
		occurrenceSaving = true;
		try {
			const draftPayload = (await ensureGeocodedOccurrenceDraft()) ?? occurrenceDraft;
			const response = await fetch(`/api/rides/${rideId}/occurrences/${draftPayload.id}`, {
				method: 'PUT',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(draftPayload)
			});
			const result = await response.json().catch(() => ({}));
			if (!response.ok) throw new Error(result?.error || 'Unable to update occurrence.');
			await navigateAfterMutation(`/ride/${rideSlug}/manage`);
		} catch (error) {
			occurrenceSaveError = error.message || 'Unable to update occurrence.';
		} finally {
			occurrenceSaving = false;
		}
	}

	async function addHost() {
		if (!newHostEmail.trim()) return;
		hostError = '';
		hostSaving = true;
		try {
			const response = await fetch(`/api/rides/${rideId}/hosts`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ email: newHostEmail })
			});
			const result = await response.json().catch(() => ({}));
			if (!response.ok) throw new Error(result?.error || 'Unable to add co-host.');
			hostEntries = [...hostEntries, result.data];
			newHostEmail = '';
		} catch (error) {
			hostError = error.message || 'Unable to add co-host.';
		} finally {
			hostSaving = false;
		}
	}

	/** @param {any} host */
	function getHostLabel(host) {
		return safeTrim(host?.profile?.fullName) || safeTrim(host?.profile?.email) || 'co-host';
	}

	/**
	 * @param {any} host
	 * @param {MouseEvent} [event]
	 */
	function openRemoveHostConfirm(host, event) {
		if (!host?.userId || hostSaving) return;
		pendingRemoveHost = host;
		removeHostReturnFocusEl =
			event?.currentTarget instanceof HTMLElement
				? event.currentTarget
				: typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
					? document.activeElement
					: null;
		removeHostConfirmOpen = true;
	}

	function cancelRemoveHostConfirm() {
		removeHostConfirmOpen = false;
		pendingRemoveHost = null;
	}

	async function confirmRemoveHost() {
		const target = pendingRemoveHost;
		if (!target?.userId) return;
		const removed = await removeHost(target.userId);
		if (removed && newHostEmailInputEl) {
			removeHostReturnFocusEl = newHostEmailInputEl;
		}
		pendingRemoveHost = null;
	}

	async function removeHost(userId) {
		hostError = '';
		hostSaving = true;
		try {
			const response = await fetch(`/api/rides/${rideId}/hosts`, {
				method: 'DELETE',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ userId })
			});
			const result = await response.json().catch(() => ({}));
			if (!response.ok) throw new Error(result?.error || 'Unable to remove co-host.');
			hostEntries = hostEntries.filter((entry) => entry.userId !== userId);
			return true;
		} catch (error) {
			hostError = error.message || 'Unable to remove co-host.';
			return false;
		} finally {
			hostSaving = false;
		}
	}

	function openOrganizerEmailConfirm() {
		if (organizerEmailSending) return;
		organizerEmailError = '';
		organizerEmailSuccess = '';
		const occurrenceId = selectedOccurrence?.id ?? null;
		const trimmedSubject = organizerEmailSubject.trim();
		const trimmedBody = organizerEmailBody.trim();
		if (!occurrenceId) {
			organizerEmailError = 'Choose a ride occurrence before sending.';
			return;
		}
		if (!trimmedSubject && !trimmedBody) {
			organizerEmailError = 'Enter a subject and message before sending.';
			return;
		}
		if (!trimmedSubject) {
			organizerEmailError = 'Enter a subject before sending.';
			return;
		}
		if (!trimmedBody) {
			organizerEmailError = 'Enter a message before sending.';
			return;
		}
		if (activeOccurrenceRecipientCount <= 0) {
			organizerEmailError = 'No active participants found for this occurrence.';
			return;
		}
		organizerEmailConfirmOpen = true;
	}

	async function sendOrganizerEmail() {
		const occurrenceId = selectedOccurrence?.id ?? null;
		if (
			organizerEmailSending ||
			!occurrenceId ||
			!organizerEmailSubject.trim() ||
			!organizerEmailBody.trim() ||
			activeOccurrenceRecipientCount <= 0
		) {
			return;
		}
		organizerEmailError = '';
		organizerEmailSuccess = '';
		organizerEmailSending = true;
		try {
			const response = await fetch(`/api/rides/${rideId}/emails`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					occurrenceId,
					subject: organizerEmailSubject,
					body: organizerEmailBody
				})
			});
			const result = await response.json().catch(() => ({}));
			if (!response.ok) throw new Error(result?.error || 'Unable to send organizer email.');
			organizerEmailSuccess = `Sent ${result?.data?.sent ?? 0} emails.`;
			organizerEmailSubject = '';
			organizerEmailBody = '';
		} catch (error) {
			organizerEmailError = error.message || 'Unable to send organizer email.';
		} finally {
			organizerEmailSending = false;
		}
	}

	function openDeleteRideConfirm() {
		if (!rideId || deleting) return;
		deleteConfirmOpen = true;
	}

	async function deleteRide() {
		if (!rideId || deleting) return;

		deleteError = '';
		deleting = true;
		try {
			const response = await fetch(`/api/rides/${rideId}`, {
				method: 'DELETE'
			});
			const result = await response.json().catch(() => ({}));
			if (!response.ok) throw new Error(result?.error || 'Unable to delete ride.');
			await navigateAfterMutation('/ride', { replace: false });
		} catch (error) {
			deleteError = error.message || 'Unable to delete ride.';
		} finally {
			deleting = false;
		}
	}

	const rideId = $derived(initialRide?.activity?.id ?? null);
	const rideSlug = $derived(initialRide?.activity?.slug ?? null);
	let createdRideId = $state('');
	const effectiveRideId = $derived(rideId || createdRideId || null);
	// svelte-ignore state_referenced_locally
	let form = $state(initializeForm(initialRide));
	// svelte-ignore state_referenced_locally
	let isHostedMode = $state(resolveInitialRideHostedMode(initialRide, initialSponsorshipRequest));
	let cancelPendingSponsorship = $state(false);
	let sponsorshipWarning = $state('');
	let sponsorshipRetrying = $state(false);
	let slugTouched = $state(false);
	let saving = $state(false);
	let saveError = $state('');
	let saveSuccess = $state('');
	let fieldErrors = $state({
		title: '',
		startsAt: '',
		endsAt: '',
		startLocationName: ''
	});
	let imageUploading = $state(false);
	let imageUploadError = $state('');
	/** @type {Record<string, boolean>} */
	let failedGalleryUrls = $state({});
	// svelte-ignore state_referenced_locally
	let imageAltByUrl = $state(form.imageAltByUrl ?? {});
	// svelte-ignore state_referenced_locally
	let leadImageAlt = $state(
		form.imageUrls?.[0] ? (form.imageAltByUrl?.[form.imageUrls[0]] ?? '') : ''
	);
	let geocodeLoading = $state('');
	let geocodeError = $state('');
	const assistantContext = getAssistantContext();
	/** @type {HTMLButtonElement | null} */
	let rideMuseBtnEl = $state(null);
	/** @type {{ form: any, slugTouched: boolean } | null} */
	let aiAppliedSnapshot = $state(null);
	let aiAppliedFingerprint = $state('');
	let aiUndoConflictMessage = $state('');
	/** @type {Record<string, any> | null} */
	let occurrenceDraft = $state(null);
	let occurrenceSaving = $state(false);
	let occurrenceSaveError = $state('');
	let occurrenceGeocodeLoading = $state('');
	let occurrenceGeocodeError = $state('');
	let rosterStatusFilter = $state('going');
	let newHostEmail = $state('');
	/** @type {HTMLInputElement | null} */
	let newHostEmailInputEl = $state(null);
	let hostSaving = $state(false);
	let hostError = $state('');
	let hostEntries = $state([]);
	let removeHostConfirmOpen = $state(false);
	/** @type {any} */
	let pendingRemoveHost = $state(null);
	/** @type {HTMLElement | null} */
	let removeHostReturnFocusEl = $state(null);
	let organizerEmailSubject = $state('');
	let organizerEmailBody = $state('');
	let organizerEmailSending = $state(false);
	let organizerEmailError = $state('');
	let organizerEmailSuccess = $state('');
	let organizerEmailConfirmOpen = $state(false);
	/** @type {HTMLButtonElement | null} */
	let sendOrganizerEmailBtnEl = $state(null);
	let selectedManageOccurrenceId = $state(null);
	let applyFromOccurrenceId = $state('');
	let localHostGroups = $state([]);
	let sponsorshipGroupId = $state('');
	let sponsorshipMessage = $state('');
	/** @type {Record<string, any> | null} */
	let activeSponsorshipRequest = $state(null);
	let activeManageTab = $state('details');
	/** @type {string | null} */
	let pendingManageTab = $state(null);
	/** @type {HTMLElement | null} */
	let pendingManageTabTriggerEl = $state(null);
	let deleteError = $state('');
	let deleting = $state(false);
	let deleteConfirmOpen = $state(false);
	/** @type {HTMLButtonElement | null} */
	let deleteRideBtnEl = $state(null);
	/** @type {HTMLInputElement | null} */
	let externalEventUrlInputEl = $state(null);
	/** @type {HTMLInputElement | null} */
	let externalOrganizerNameInputEl = $state(null);
	/** @type {HTMLButtonElement | null} */
	let addExclusionBtnEl = $state(null);
	/** @type {HTMLElement | null} */
	let exclusionsListEl = $state(null);
	/** @type {HTMLButtonElement | null} */
	let addEmailTemplateBtnEl = $state(null);
	/** @type {HTMLElement | null} */
	let emailTemplatesListEl = $state(null);
	/** @type {HTMLElement | null} */
	let imagesSectionEl = $state(null);
	let timezoneOptions = $state(RIDE_TIMEZONES);
	const initialRideHostGroupId = $derived(initialRide?.activity?.host_group_id || '');

	const manageSections = [
		{ id: 'details', label: 'Series Details', icon: IconCalendarClock },
		{ id: 'hosts', label: 'Hosts and Participants', icon: IconUsers },
		{ id: 'email', label: 'Email Participants', icon: IconMail },
		{ id: 'occurrence', label: 'Edit One Occurrence', icon: IconMapPin }
	];

	const occurrenceEntries = $derived(initialRide?.occurrences ?? []);
	const applyFromOccurrence = $derived(
		occurrenceEntries.find(
			(occurrence) =>
				occurrence.status === 'scheduled' && String(occurrence.id) === String(applyFromOccurrenceId)
		) ?? null
	);
	const applyFromOccurrenceStart = $derived(
		applyFromOccurrence
			? toLocalDateTimeValue(
					applyFromOccurrence.starts_at,
					form.timezone || initialRide?.activity?.timezone || 'UTC'
				)
			: ''
	);
	const selectedOccurrence = $derived(
		occurrenceEntries.find(
			(occurrence) => String(occurrence.id) === String(selectedManageOccurrenceId)
		) ?? null
	);
	const selectedOccurrenceRsvps = $derived(selectedOccurrence?.rsvps ?? []);
	const partitionedOccurrenceRsvps = $derived(partitionOccurrenceRsvps(selectedOccurrenceRsvps));
	const goingOccurrenceRsvps = $derived(partitionedOccurrenceRsvps.going);
	const cancelledOccurrenceRsvps = $derived(partitionedOccurrenceRsvps.cancelled);
	const filteredOccurrenceRsvps = $derived(
		rosterStatusFilter === 'cancelled' ? cancelledOccurrenceRsvps : goingOccurrenceRsvps
	);
	const activeOccurrenceRecipientCount = $derived(
		countActiveRsvpRecipients(selectedOccurrenceRsvps)
	);
	const organizerEmailConfirmDetails = $derived.by(() => {
		/** @type {Array<{ label: string; value: string }>} */
		const items = [];
		if (selectedOccurrence) {
			items.push({
				label: 'Occurrence',
				value: formatOccurrenceOptionLabel(selectedOccurrence)
			});
		}
		items.push({
			label: 'Recipients',
			value: `${activeOccurrenceRecipientCount} active ${activeOccurrenceRecipientCount === 1 ? 'recipient' : 'recipients'}`
		});
		const trimmedSubject = safeTrim(organizerEmailSubject);
		if (trimmedSubject) {
			items.push({ label: 'Subject', value: trimmedSubject });
		}
		return items;
	});
	const showHeroSeriesSave = $derived(!manageMode || activeManageTab === 'details');
	const publicRideHref = $derived(rideSlug ? `/ride/${encodeURIComponent(rideSlug)}` : '/ride');
	const primarySaveLabel = $derived(
		manageMode ? 'Save changes' : form.status === 'draft' ? 'Save draft' : 'Create ride'
	);
	const actionBarHeadline = $derived.by(() => {
		if (manageMode) {
			return form.status === 'draft' ? 'Ready to update this draft?' : 'Ready to update this ride?';
		}
		if (form.status === 'draft') return 'Ready to save this draft?';
		if (form.status === 'cancelled') return 'Ready to save this cancelled ride?';
		return 'Ready to publish this ride?';
	});

	let initializedFromProps = $state(false);
	let lastConsumedHandoffSlug = $state('');
	let savedRideFingerprint = $state('');

	const isRideDetailsDirty = $derived(
		Boolean(savedRideFingerprint) && rideDraftFingerprint(buildPayload()) !== savedRideFingerprint
	);
	const isOccurrenceDraftDirty = $derived(
		hasUnsavedOccurrenceDraft(
			occurrenceDraft,
			occurrenceEntries,
			form.timezone || initialRide?.activity?.timezone
		)
	);
	const isOrganizerEmailDirty = $derived(
		hasUnsavedOrganizerEmailDraft(organizerEmailSubject, organizerEmailBody)
	);
	const hasUnsavedRideChanges = $derived(
		isRideDetailsDirty || isOccurrenceDraftDirty || isOrganizerEmailDirty
	);
	const isRideSaving = $derived(saving || occurrenceSaving || organizerEmailSending || deleting);

	let leaveConfirmOpen = $state(false);
	const unsavedNavigationGuard = createUnsavedNavigationGuard({
		isDirty: () => hasUnsavedRideChanges && !isRideSaving,
		navigate: (target) => goto(target),
		onOpenChange: (open) => {
			leaveConfirmOpen = open;
		}
	});

	beforeNavigate((navigation) => {
		unsavedNavigationGuard.handleBeforeNavigate(navigation);
	});

	$effect(() => {
		return assistantContext.register(() => ({
			mode: 'ride-write',
			getContext: () => {
				const payload = buildPayload();
				return {
					payload,
					fingerprint: rideDraftFingerprint(payload)
				};
			},
			applyDraft: applyRideAiProposal,
			undoDraft: undoRideAiProposal,
			canUndoDraft: Boolean(aiAppliedSnapshot) && !aiUndoConflictMessage,
			undoConflictMessage: aiUndoConflictMessage
		}));
	});

	$effect(() => {
		if (initializedFromProps) return;
		const nextForm = initializeForm(initialRide);
		let nextHostedMode = resolveInitialRideHostedMode(initialRide, initialSponsorshipRequest);
		let nextCancelPendingSponsorship = false;
		let nextSponsorshipGroupId = '';
		let nextSponsorshipMessage = '';
		let nextSponsorshipWarning = '';

		const currentSlug = initialRide?.activity?.slug || '';
		if (manageMode && currentSlug) {
			lastConsumedHandoffSlug = currentSlug;
			const handoff = consumeSponsorshipRecoveryHandoff('ride', currentSlug);
			if (handoff) {
				nextSponsorshipGroupId = handoff.groupId;
				nextSponsorshipMessage = handoff.message;
				nextSponsorshipWarning = handoff.warning;
				if (handoff.groupId) {
					nextHostedMode = true;
					nextForm.isHost = true;
					nextForm.hostGroupId = '';
				} else if (initialSponsorshipRequest?.status === 'pending' && !nextForm.isHost) {
					nextHostedMode = false;
					nextCancelPendingSponsorship = true;
				}
			}
		}

		form = nextForm;
		imageAltByUrl = { ...(nextForm.imageAltByUrl ?? {}) };
		leadImageAlt = nextForm.imageUrls?.[0] ? imageAltByUrl[nextForm.imageUrls[0]] || '' : '';
		isHostedMode = nextHostedMode;
		cancelPendingSponsorship = nextCancelPendingSponsorship;
		sponsorshipGroupId = nextSponsorshipGroupId;
		sponsorshipMessage = nextSponsorshipMessage;
		sponsorshipWarning = nextSponsorshipWarning;
		slugTouched = Boolean(initialRide?.activity?.slug);
		hostEntries = initialRide?.hosts ?? [];
		const nextOccurrence =
			(initialRide?.occurrences ?? []).find(
				(occurrence) => new Date(occurrence.starts_at) >= new Date()
			) ??
			initialRide?.occurrences?.[0] ??
			null;
		selectedManageOccurrenceId = nextOccurrence?.id ?? null;
		applyFromOccurrenceId =
			manageMode && nextForm.recurrenceEnabled && nextOccurrence?.status === 'scheduled'
				? String(nextOccurrence.id)
				: '';
		localHostGroups = Array.isArray(hostGroups) ? [...hostGroups] : [];
		activeSponsorshipRequest = initialSponsorshipRequest ?? null;
		savedRideFingerprint = rideDraftFingerprint(buildPayload());
		initializedFromProps = true;
	});

	$effect(() => {
		if (!initializedFromProps) return;
		if (!localHostGroups.length && Array.isArray(hostGroups) && hostGroups.length) {
			localHostGroups = [...hostGroups];
		}
	});

	$effect(() => {
		if (!initializedFromProps || !manageMode || !rideSlug) return;
		if (rideSlug === lastConsumedHandoffSlug) return;
		lastConsumedHandoffSlug = rideSlug;
		const handoff = consumeSponsorshipRecoveryHandoff('ride', rideSlug);
		if (handoff) {
			sponsorshipGroupId = handoff.groupId;
			sponsorshipMessage = handoff.message;
			sponsorshipWarning = handoff.warning;
			if (handoff.groupId) {
				isHostedMode = true;
				form = { ...form, isHost: true, hostGroupId: '' };
			} else if (activeSponsorshipRequest?.status === 'pending' && !form.isHost) {
				isHostedMode = false;
				cancelPendingSponsorship = true;
			}
		}
	});

	onMount(() => {
		void (async () => {
			timezoneOptions = supportedTimezoneOptions();
			const fallbackTimezone = timezoneOptions.includes(form.timezone)
				? form.timezone
				: timezoneOptions[0] || 'UTC';
			let nextTimezone = fallbackTimezone;

			try {
				const browserTimezone = Intl.DateTimeFormat().resolvedOptions()?.timeZone;
				if (
					!initialRide?.activity?.timezone &&
					browserTimezone &&
					timezoneOptions.includes(browserTimezone) &&
					form.timezone === DEFAULT_RIDE_FORM.timezone
				) {
					nextTimezone = browserTimezone;
				}
			} catch {
				// ignore unsupported browsers
			}

			if (form.startLatitude !== '' && form.startLongitude !== '') {
				const coordinateTimezone = await resolveTimezoneForCoordinates(
					form.startLatitude,
					form.startLongitude
				);
				if (coordinateTimezone) nextTimezone = coordinateTimezone;
			}

			if (nextTimezone !== form.timezone) {
				const wasClean =
					!savedRideFingerprint || rideDraftFingerprint(buildPayload()) === savedRideFingerprint;
				form = { ...form, timezone: nextTimezone };
				if (wasClean) {
					savedRideFingerprint = rideDraftFingerprint(buildPayload());
				}
			}
		})();

		/** @param {BeforeUnloadEvent} event */
		const warn = (event) => {
			if (!hasUnsavedRideChanges || isRideSaving) return;
			event.preventDefault();
			event.returnValue = '';
		};
		window.addEventListener('beforeunload', warn);
		return () => window.removeEventListener('beforeunload', warn);
	});

	$effect(() => {
		const leadUrl = form.imageUrls[0] || '';
		leadImageAlt = leadUrl ? imageAltByUrl[leadUrl] || '' : '';
	});

	$effect(() => {
		if (form.startLatitude === '' || form.startLongitude === '') return;
		void syncTimezoneFromCoordinates(form.startLatitude, form.startLongitude);
	});

	function setHostingMode(hosted) {
		const next = applyRideHostingMode(
			{
				form,
				sponsorshipGroupId,
				sponsorshipMessage,
				activeSponsorshipRequest,
				cancelPendingSponsorship,
				manageMode
			},
			hosted
		);
		isHostedMode = next.isHostedMode;
		form = next.form;
		sponsorshipGroupId = next.sponsorshipGroupId;
		sponsorshipMessage = next.sponsorshipMessage;
		activeSponsorshipRequest = next.activeSponsorshipRequest;
		cancelPendingSponsorship = next.cancelPendingSponsorship;
		if (!hosted) {
			sponsorshipWarning = '';
		}
	}

	function handleHostGroupChange(nextGroupId) {
		form = { ...form, hostGroupId: nextGroupId || '' };
		if (nextGroupId) {
			sponsorshipWarning = '';
			cancelPendingSponsorship = false;
		}
	}

	function handleSponsorshipChange({ groupId = '', message = '' } = {}) {
		sponsorshipGroupId = groupId || '';
		sponsorshipMessage = message || '';
		if (sponsorshipGroupId) {
			isHostedMode = true;
			cancelPendingSponsorship = false;
			if (!form.isHost) {
				form = { ...form, isHost: true };
			}
		} else {
			sponsorshipWarning = '';
		}
	}

	function handleGroupClaimed(claimedGroup) {
		if (!claimedGroup?.id) return;
		const claimedId = String(claimedGroup.id);
		localHostGroups = localHostGroups.map((group) =>
			String(group.id) === claimedId
				? { ...group, status: HOST_GROUP_STATUS.MANAGED, isClaimed: true, canManage: true }
				: group
		);
	}
</script>

<div class="mx-auto w-full max-w-7xl min-w-0 space-y-6 pb-24 xl:pb-0">
	<!-- ── Hero ── -->
	<section class="editor-hero border-primary-500 relative overflow-hidden border-t-4">
		<div
			class="relative z-10 flex flex-col gap-4 p-6 lg:flex-row lg:items-center lg:justify-between lg:p-8"
		>
			<div class="min-w-0 space-y-1.5">
				<p class="editor-eyebrow">Ride Builder</p>
				<h1 class="editor-title">{pageTitle}</h1>
				{#if pageDescription}
					<p class="max-w-2xl text-sm leading-relaxed opacity-75">{pageDescription}</p>
				{/if}
			</div>
			<div class="flex shrink-0 flex-col gap-2">
				{#if showHeroSeriesSave}
					{#if !currentUser}
						<p class="text-sm opacity-70">Log in to save your ride.</p>
					{/if}
					<button
						type="button"
						class="btn preset-filled-primary-500 min-h-11 gap-2"
						onclick={saveRide}
						disabled={!currentUser || saving}
					>
						{#if saving}
							<IconLoader class="h-4 w-4 animate-spin" />
							Saving…
						{:else}
							<IconSave class="h-4 w-4" />
							{primarySaveLabel}
						{/if}
					</button>
				{:else}
					<a
						class="btn preset-outlined-surface-500 border-surface-400 text-surface-50 min-h-11 justify-center border-2 hover:no-underline"
						href={publicRideHref}
					>
						View public ride
					</a>
				{/if}
			</div>
		</div>
		{#if sponsorshipWarning}
			<div
				class="bg-warning-500 text-surface-950 relative z-10 mx-6 mb-4 flex flex-col gap-3 p-4 text-sm sm:flex-row sm:items-center sm:justify-between"
			>
				<div class="min-w-0 space-y-1" role="alert">
					<p class="m-0 font-black uppercase">
						{#if cancelPendingSponsorship}
							Ride saved — pending sponsorship request could not be cancelled
						{:else}
							Ride saved under personal hosting — sponsorship request not sent
						{/if}
					</p>
					<p class="m-0 text-xs font-medium">{sponsorshipWarning}</p>
				</div>
				{#if effectiveRideId && sponsorshipGroupId}
					<button
						type="button"
						class="bg-surface-950 text-primary-500 hover:bg-surface-800 inline-flex min-h-11 shrink-0 items-center justify-center gap-2 px-4 py-2 text-xs font-black uppercase transition-colors disabled:opacity-60"
						disabled={sponsorshipRetrying}
						onclick={retrySponsorshipRequest}
					>
						{#if sponsorshipRetrying}
							<IconLoader class="h-4 w-4 motion-safe:animate-spin" />
							<span>Retrying…</span>
						{:else}
							<span>Retry sponsorship request</span>
						{/if}
					</button>
				{/if}
			</div>
		{/if}
		{#if saveError}
			<div
				class="border-error-500 bg-error-500 text-surface-950 relative z-10 mx-6 mb-4 border p-3 text-sm"
				role="alert"
			>
				{saveError}
			</div>
		{/if}
		{#if saveSuccess}
			<div
				class="border-success-500 bg-success-500 text-surface-950 relative z-10 mx-6 mb-4 border p-3 text-sm"
				role="status"
			>
				{saveSuccess}
			</div>
		{/if}
	</section>

	{#if manageMode}
		<div class="min-w-0">
			<div
				class="grid grid-cols-2 gap-1 sm:flex sm:flex-wrap"
				role="group"
				aria-label="Ride management sections"
			>
				{#each manageSections as section (section.id)}
					{@const active = activeManageTab === section.id}
					{@const Icon = section.icon}
					<button
						type="button"
						class={`flex min-h-11 min-w-0 items-center gap-1.5 border-b-2 px-2.5 py-2 text-left text-xs font-black tracking-wide uppercase transition-colors sm:px-3 sm:py-2.5 sm:text-sm ${
							active
								? 'border-primary-500 bg-primary-500 text-surface-950'
								: 'text-surface-700-300 hover:text-surface-950-50 hover:border-surface-500 border-transparent'
						}`}
						aria-pressed={active}
						onclick={(event) => selectManageTab(section.id, event.currentTarget)}
					>
						<Icon class="h-4 w-4 shrink-0" />
						<span class="min-w-0 leading-tight">{section.label}</span>
					</button>
				{/each}
			</div>
			<div
				aria-hidden="true"
				class="h-1.5 bg-[repeating-linear-gradient(90deg,var(--color-primary-500)_0_56px,transparent_56px_96px)]"
			></div>
		</div>
	{/if}

	<div
		class={`grid grid-cols-1 gap-6 ${!manageMode || activeManageTab === 'details' ? 'xl:grid-cols-[minmax(0,1.35fr)_minmax(340px,0.85fr)]' : ''}`}
	>
		<div class="order-1 min-w-0 space-y-6 xl:order-1">
			{#if !manageMode || activeManageTab === 'details'}
				<section class="editor-section card preset-tonal-surface">
					<div class="editor-section-header">
						<div class="editor-section-icon"><IconCalendarClock class="h-4 w-4" /></div>
						<h2 class="editor-section-title">Overview</h2>
					</div>
					<div class="p-5 pt-4">
						<div class="grid grid-cols-1 gap-4 md:grid-cols-2">
							<label class="block min-w-0 md:col-span-2" for="ride-editor-title">
								<span class="label mb-1 flex items-center justify-between gap-2">
									<span>Ride title</span>
									<span
										class="bg-primary-500 text-surface-950 px-1.5 py-0.5 text-[0.7rem] font-black tracking-[0.14em] uppercase"
										>Required</span
									>
								</span>
								<input
									id="ride-editor-title"
									class="input"
									required
									aria-required="true"
									aria-invalid={fieldErrors.title ? 'true' : undefined}
									value={form.title}
									oninput={(event) => {
										clearFieldError('title');
										updateTitle(event.currentTarget.value);
									}}
									placeholder="Sunrise gravel loop"
								/>
							</label>
							<label class="block min-w-0 md:col-span-2">
								<span class="label mb-1">Slug</span>
								<input
									class="input"
									value={form.slug}
									oninput={(event) => (
										(slugTouched = true),
										(form = { ...form, slug: slugify(event.currentTarget.value) })
									)}
								/>
							</label>
							<label class="block min-w-0 md:col-span-2">
								<span class="label mb-1">Summary</span>
								<input
									class="input"
									value={form.summary}
									oninput={(event) => (form = { ...form, summary: event.currentTarget.value })}
									placeholder="Short, sharp, public-facing hook"
								/>
							</label>
							<label class="block min-w-0 md:col-span-2">
								<span class="label mb-1">Description</span>
								<textarea
									class="textarea min-h-32"
									value={form.description}
									oninput={(event) => (form = { ...form, description: event.currentTarget.value })}
									placeholder="What the ride feels like, what riders should expect, and anything they should bring."
								></textarea>
							</label>
							<label class="block min-w-0">
								<span class="label mb-1">Status</span>
								<select class="select" bind:value={form.status}>
									<option value="draft">Draft</option>
									<option value="published">Published</option>
									<option value="cancelled">Cancelled</option>
								</select>
							</label>
							<label class="block min-w-0">
								<span class="label mb-1">Timezone</span>
								<select class="select" bind:value={form.timezone}>
									{#each timezoneOptions as timezone}
										<option value={timezone}>{timezone}</option>
									{/each}
								</select>
							</label>
							<div class="border-surface-800 min-w-0 space-y-4 border-y py-4 md:col-span-2">
								<div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
									<div class="min-w-0 space-y-1">
										<div class="text-surface-900-100 text-sm font-bold">Hosting</div>
										<p class="text-surface-700-300 m-0 text-xs">
											{#if isHostedMode}
												Host under your name, attach a managed organization, or request sponsorship.
											{:else}
												Posted without a host so riders or clubs can claim this community ride
												later.
											{/if}
										</p>
									</div>
									<div
										class="border-surface-500 inline-grid shrink-0 grid-cols-2 border-2"
										role="group"
										aria-label="Hosting mode"
									>
										<button
											type="button"
											aria-pressed={isHostedMode}
											class={`min-h-11 px-3.5 py-2 text-xs font-black uppercase transition-colors ${
												isHostedMode
													? 'bg-primary-500 text-surface-950'
													: 'bg-surface-950 text-surface-200 hover:text-surface-50'
											}`}
											onclick={() => setHostingMode(true)}
										>
											Hosted ride
										</button>
										<button
											type="button"
											aria-pressed={!isHostedMode}
											class={`border-surface-500 min-h-11 border-l-2 px-3.5 py-2 text-xs font-black uppercase transition-colors ${
												!isHostedMode
													? 'bg-primary-500 text-surface-950'
													: 'bg-surface-950 text-surface-200 hover:text-surface-50'
											}`}
											onclick={() => setHostingMode(false)}
										>
											Unhosted ride
										</button>
									</div>
								</div>

								{#if isHostedMode}
									<HostOrganizationSelector
										hostGroups={localHostGroups}
										hostGroupId={form.hostGroupId || ''}
										initialHostGroupId={initialRideHostGroupId}
										{sponsorshipGroupId}
										{sponsorshipMessage}
										{activeSponsorshipRequest}
										eventType="ride"
										eventId={effectiveRideId || ''}
										label="Organization (optional)"
										helperText="Leave blank for an independent organizer."
										inputId="ride-host-organization"
										onHostGroupChange={handleHostGroupChange}
										onSponsorshipChange={handleSponsorshipChange}
										onActiveSponsorshipRequestChange={(nextReq) => {
											activeSponsorshipRequest = nextReq;
											if (nextReq) {
												sponsorshipWarning = '';
											}
											if (nextReq?.status === 'pending') {
												cancelPendingSponsorship = false;
												isHostedMode = true;
												if (!form.isHost || form.hostGroupId) {
													form = { ...form, isHost: true, hostGroupId: '' };
												}
											}
										}}
										onGroupClaimed={handleGroupClaimed}
									/>
								{/if}
							</div>
							<label class="block min-w-0">
								<span class="label mb-1">Participant list</span>
								<select class="select" bind:value={form.participantVisibility}>
									<option value="public">Public</option>
									<option value="private">Private to hosts</option>
								</select>
							</label>
							<div
								class="border-surface-500 grid min-w-0 grid-cols-1 gap-4 border p-4 md:col-span-2"
							>
								<div class="min-w-0">
									<div class="font-medium">External registration &amp; attribution</div>
									<p class="text-sm opacity-75">
										Optional. Add an external event URL (Meetup, BikeReg, Eventbrite, etc.) to
										promote external registration in the hero instead of local RSVPs.
									</p>
								</div>
								<div class="flex min-w-0 flex-col gap-1.5">
									<label class="label" for="ride-external-event-url"
										>External registration link</label
									>
									<div class="flex min-w-0 flex-col gap-2 sm:flex-row">
										<input
											bind:this={externalEventUrlInputEl}
											id="ride-external-event-url"
											type="url"
											class="input min-h-11 w-full min-w-0 sm:flex-1"
											bind:value={form.externalEventUrl}
											placeholder="https://www.meetup.com/..."
										/>
										{#if form.externalEventUrl}
											<button
												type="button"
												class="btn preset-outlined-surface-500 min-h-11 shrink-0 px-3"
												onclick={clearExternalEventUrl}
											>
												Clear link
											</button>
										{/if}
									</div>
								</div>
								<div class="flex min-w-0 flex-col gap-1.5">
									<label class="label" for="ride-external-organizer-name"
										>External organizer name</label
									>
									<div class="flex min-w-0 flex-col gap-2 sm:flex-row">
										<input
											bind:this={externalOrganizerNameInputEl}
											id="ride-external-organizer-name"
											class="input min-h-11 w-full min-w-0 sm:flex-1"
											bind:value={form.externalOrganizerName}
											placeholder="Club or host name"
										/>
										{#if form.externalOrganizerName}
											<button
												type="button"
												class="btn preset-outlined-surface-500 min-h-11 shrink-0 px-3"
												onclick={clearExternalOrganizerName}
											>
												Clear organizer
											</button>
										{/if}
									</div>
								</div>
							</div>
						</div>
					</div>
				</section>

				<section class="editor-section card preset-tonal-surface">
					<div class="editor-section-header">
						<div class="editor-section-icon"><IconPlus class="h-4 w-4" /></div>
						<h2 class="editor-section-title">Images</h2>
					</div>
					<div bind:this={imagesSectionEl} class="min-w-0 space-y-4 p-5 pt-4">
						<CoverMediaField
							label="Lead cover photo"
							description="The lead image appears at the top of the ride page and on featured cards on /ride."
							helperNote="PNG, JPG, WebP, or GIF · Max 10 MB · 16:9 recommended"
							imageUrl={form.imageUrls[0] || ''}
							bind:imageAlt={leadImageAlt}
							showAltField={true}
							uploading={imageUploading}
							error={imageUploadError}
							disabled={!currentUser}
							studioDisabled={!currentUser}
							target="ride"
							studioHeading="Create ride cover art"
							studioDescription="Create a lead ride illustration from the ride details already entered on this page."
							buildContext={buildRideImageContext}
							onSelectFiles={uploadCoverImage}
							onRemove={form.imageUrls.length ? () => removeImage(0) : null}
							onAltChange={(nextAlt) => {
								const leadUrl = form.imageUrls[0] || '';
								if (leadUrl) {
									const nextAltMap = normalizeRideImageAltByUrl(
										{
											...imageAltByUrl,
											[leadUrl]: nextAlt
										},
										form.imageUrls
									);
									imageAltByUrl = nextAltMap;
									form = {
										...form,
										imageAltByUrl: nextAltMap
									};
								}
							}}
							onApplyArtwork={applyGeneratedRideImage}
						/>

						{#if form.imageUrls.length > 0}
							<div class="border-surface-500/25 min-w-0 space-y-3 border-t pt-4">
								<div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
									<div class="min-w-0 space-y-0.5">
										<p class="text-sm font-medium">Additional ride photos</p>
										<p class="text-xs opacity-70">
											Attach up to 5 extra photos for the ride page gallery ({form.imageUrls
												.length}/6 total).
										</p>
									</div>
									{#if form.imageUrls.length < 6}
										<FileUploadTrigger
											accept="image/jpeg,image/png,image/webp,image/gif"
											multiple
											disabled={!currentUser || imageUploading || form.imageUrls.length >= 6}
											resetOnSelect={true}
											dataFocusKey="ride-add-gallery-photos"
											class="btn btn-sm preset-tonal-surface min-h-11 gap-2"
											onSelectFiles={uploadImages}
										>
											{imageUploading ? 'Uploading…' : 'Add gallery photos'}
										</FileUploadTrigger>
									{/if}
								</div>

								{#if form.imageUrls.length > 1}
									<div class="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
										{#each form.imageUrls.slice(1) as imageUrl, extraIdx (imageUrl)}
											{@const index = extraIdx + 1}
											<div
												class="ride-image-card border-surface-500 min-w-0 overflow-hidden border"
											>
												{#if !failedGalleryUrls[imageUrl]}
													<img
														src={imageUrl}
														alt={imageAltByUrl[imageUrl] ||
															(form.title
																? `${form.title} ride photo ${index + 1}`
																: `Community bike ride photo ${index + 1}`)}
														class="h-44 w-full object-cover"
														use:watchImageError={{
															onError: () => {
																failedGalleryUrls = { ...failedGalleryUrls, [imageUrl]: true };
															}
														}}
													/>
												{:else}
													<div
														class="border-surface-700 bg-surface-950 text-surface-300 border-b px-3 py-2 text-xs"
													>
														<p class="m-0 font-bold uppercase">Image preview unavailable</p>
														<p class="m-0 truncate opacity-75">{imageUrl}</p>
													</div>
												{/if}
												<div class="flex flex-wrap items-center justify-between gap-2 p-3">
													<div class="text-sm font-medium">Image {index + 1}</div>
													<div class="flex flex-wrap gap-2">
														<button
															type="button"
															class="btn btn-sm preset-outlined-secondary-500 min-h-11"
															onclick={() => promoteImage(index)}
														>
															Use as cover
														</button>
														<button
															type="button"
															class="btn btn-sm preset-outlined-error-500 min-h-11 min-w-11"
															aria-label={`Remove ride image ${index + 1}`}
															onclick={() => removeImage(index)}
														>
															<IconTrash2 class="h-3.5 w-3.5" />
														</button>
													</div>
												</div>
											</div>
										{/each}
									</div>
								{/if}
							</div>
						{/if}
					</div>
				</section>

				<section class="editor-section card preset-tonal-surface">
					<div class="editor-section-header">
						<div class="editor-section-icon"><IconMapPin class="h-4 w-4" /></div>
						<h2 class="editor-section-title">Schedule and Route</h2>
					</div>
					<div class="p-5 pt-4">
						<div class="grid grid-cols-1 gap-4 md:grid-cols-2">
							<label class="block min-w-0" for="ride-editor-starts-at">
								<span class="label mb-1 flex items-center justify-between gap-2">
									<span>Start</span>
									<span
										class="bg-primary-500 text-surface-950 px-1.5 py-0.5 text-[0.7rem] font-black tracking-[0.14em] uppercase"
										>Required</span
									>
								</span>
								<input
									id="ride-editor-starts-at"
									type="datetime-local"
									class="input"
									required
									aria-required="true"
									aria-invalid={fieldErrors.startsAt ? 'true' : undefined}
									bind:value={form.startsAt}
									oninput={() => clearFieldError('startsAt')}
								/>
							</label>
							<label class="block min-w-0" for="ride-editor-ends-at">
								<span class="label mb-1 flex items-center justify-between gap-2">
									<span>End</span>
									<span
										class="bg-primary-500 text-surface-950 px-1.5 py-0.5 text-[0.7rem] font-black tracking-[0.14em] uppercase"
										>Required</span
									>
								</span>
								<input
									id="ride-editor-ends-at"
									type="datetime-local"
									class="input"
									required
									aria-required="true"
									aria-invalid={fieldErrors.endsAt ? 'true' : undefined}
									bind:value={form.endsAt}
									oninput={() => clearFieldError('endsAt')}
								/>
							</label>
							<label class="block min-w-0 md:col-span-2" for="ride-editor-start-location">
								<span class="label mb-1 flex items-center justify-between gap-2">
									<span>Start location</span>
									<span
										class="bg-primary-500 text-surface-950 px-1.5 py-0.5 text-[0.7rem] font-black tracking-[0.14em] uppercase"
										>Required</span
									>
								</span>
								<input
									id="ride-editor-start-location"
									class="input"
									required
									aria-required="true"
									aria-invalid={fieldErrors.startLocationName ? 'true' : undefined}
									value={form.startLocationName}
									oninput={(event) => {
										clearFieldError('startLocationName');
										updateSeriesLocationField(
											'start',
											'startLocationName',
											event.currentTarget.value
										);
									}}
									placeholder="Meet at..."
								/>
							</label>
							<div class="block min-w-0 md:col-span-2">
								<label class="label mb-1 block" for="ride-editor-start-address">Start address</label
								>
								<div class="flex min-w-0 flex-col gap-2 sm:flex-row">
									<input
										id="ride-editor-start-address"
										class="input min-h-11 w-full min-w-0 sm:flex-1"
										value={form.startLocationAddress}
										oninput={(event) =>
											updateSeriesLocationField(
												'start',
												'startLocationAddress',
												event.currentTarget.value
											)}
										placeholder="123 Main St, City, ST"
									/>
									<button
										type="button"
										class="btn preset-outlined-secondary-500 min-h-11 shrink-0"
										onclick={() => geocode('start')}
										disabled={geocodeLoading === 'start'}
									>
										{geocodeLoading === 'start' ? 'Locating...' : 'Geocode'}
									</button>
								</div>
							</div>
							<label class="block min-w-0">
								<span class="label mb-1">End location</span>
								<input
									class="input"
									value={form.endLocationName}
									oninput={(event) =>
										updateSeriesLocationField('end', 'endLocationName', event.currentTarget.value)}
									placeholder="Optional finish point"
								/>
							</label>
							<div class="block min-w-0">
								<label class="label mb-1 block" for="ride-editor-end-address">End address</label>
								<div class="flex min-w-0 flex-col gap-2 sm:flex-row">
									<input
										id="ride-editor-end-address"
										class="input min-h-11 w-full min-w-0 sm:flex-1"
										value={form.endLocationAddress}
										oninput={(event) =>
											updateSeriesLocationField(
												'end',
												'endLocationAddress',
												event.currentTarget.value
											)}
										placeholder="Optional finish address"
									/>
									<button
										type="button"
										class="btn preset-outlined-secondary-500 min-h-11 shrink-0"
										onclick={() => geocode('end')}
										disabled={geocodeLoading === 'end'}
									>
										{geocodeLoading === 'end' ? 'Locating...' : 'Geocode'}
									</button>
								</div>
							</div>
						</div>
						{#if geocodeError}
							<div class="card preset-tonal-warning mt-4 p-3 text-sm" role="alert">
								{geocodeError}
							</div>
						{/if}

						<div class="mt-6 space-y-4">
							<label class="flex min-h-11 items-center gap-3">
								<input type="checkbox" class="checkbox" bind:checked={form.recurrenceEnabled} />
								<span class="font-medium">Recurring ride</span>
							</label>
							{#if form.recurrenceEnabled}
								<div class="border-surface-500 grid grid-cols-1 gap-4 border p-4 md:grid-cols-2">
									<label class="block min-w-0">
										<span class="label mb-1">Pattern</span>
										<select class="select" bind:value={form.recurrenceFrequency}>
											<option value="weekly">Weekly</option>
											<option value="monthly">Monthly</option>
										</select>
									</label>
									<label class="block min-w-0">
										<span class="label mb-1">Interval</span>
										<input
											type="number"
											min="1"
											class="input"
											bind:value={form.recurrenceInterval}
										/>
									</label>
									<div class="min-w-0 md:col-span-2">
										<span class="label mb-2 block">Weekdays</span>
										<div class="flex flex-wrap gap-2" role="group" aria-label="Ride weekdays">
											{#each WEEKDAY_OPTIONS as option}
												<button
													type="button"
													aria-pressed={form.recurrenceWeekdays.includes(option.value)}
													class={`chip min-h-11 min-w-11 ${form.recurrenceWeekdays.includes(option.value) ? 'preset-filled-primary-500' : 'preset-tonal-surface'}`}
													onclick={() => toggleSelection('recurrenceWeekdays', option.value)}
												>
													{option.label}
												</button>
											{/each}
										</div>
									</div>
									{#if form.recurrenceFrequency === 'monthly'}
										<div class="min-w-0 md:col-span-2">
											<span class="label mb-2 block">Month positions</span>
											<div class="flex flex-wrap gap-2" role="group" aria-label="Month positions">
												{#each MONTH_POSITION_OPTIONS as option}
													<button
														type="button"
														aria-pressed={form.recurrenceMonthPositions.includes(option.value)}
														class={`chip min-h-11 min-w-11 ${form.recurrenceMonthPositions.includes(option.value) ? 'preset-filled-secondary-500' : 'preset-tonal-surface'}`}
														onclick={() =>
															toggleSelection('recurrenceMonthPositions', option.value)}
													>
														{option.label}
													</button>
												{/each}
											</div>
										</div>
									{/if}
									<label class="block min-w-0">
										<span class="label mb-1">Repeat until</span>
										<input type="date" class="input" bind:value={form.recurrenceUntilOn} />
									</label>
									{#if manageMode && occurrenceEntries.length}
										<label class="block min-w-0">
											<span class="label mb-1">Apply series changes from</span>
											<select class="select" bind:value={applyFromOccurrenceId}>
												<option value="">Series start</option>
												{#each occurrenceEntries.filter((entry) => entry.status === 'scheduled') as occurrence}
													<option value={String(occurrence.id)}>
														{formatOccurrenceOptionLabel(occurrence)}
													</option>
												{/each}
											</select>
										</label>
									{/if}
								</div>
							{/if}

							<div class="border-surface-500 min-w-0 border p-4">
								<div class="mb-3 flex flex-wrap items-center justify-between gap-3">
									<div class="min-w-0">
										<h3 class="font-semibold">Skipped dates</h3>
										<p class="text-sm opacity-70">
											One-off dates or ranges to skip for closures and holidays.
										</p>
									</div>
									<button
										bind:this={addExclusionBtnEl}
										type="button"
										class="btn preset-outlined-secondary-500 min-h-11 shrink-0"
										onclick={addExclusion}
									>
										<IconPlus class="h-4 w-4" aria-hidden="true" />
										<span>Add skip<span class="sr-only">, date or date range</span></span>
									</button>
								</div>
								<div bind:this={exclusionsListEl} class="space-y-3">
									{#each form.exclusions as exclusion, index (exclusion.id)}
										<div
											data-exclusion-row
											class="border-surface-500 grid grid-cols-1 gap-3 border p-3 md:grid-cols-[1fr_1fr_2fr_auto]"
										>
											<input
												type="date"
												class="input min-w-0"
												aria-label={`Skip range start date ${index + 1}`}
												value={exclusion.starts_on}
												oninput={(event) =>
													updateExclusion(exclusion.id, 'starts_on', event.currentTarget.value)}
											/>
											<input
												type="date"
												class="input min-w-0"
												aria-label={`Skip range end date ${index + 1}`}
												value={exclusion.ends_on}
												oninput={(event) =>
													updateExclusion(exclusion.id, 'ends_on', event.currentTarget.value)}
											/>
											<input
												class="input min-w-0"
												aria-label={`Optional note for skipped date ${index + 1}`}
												value={exclusion.note}
												placeholder="Optional note"
												oninput={(event) =>
													updateExclusion(exclusion.id, 'note', event.currentTarget.value)}
											/>
											<button
												type="button"
												class="btn preset-outlined-error-500 min-h-11 min-w-11"
												aria-label={`Remove skipped date ${index + 1}`}
												onclick={() => removeExclusion(exclusion.id)}
											>
												<IconTrash2 class="h-4 w-4" />
											</button>
										</div>
									{/each}
									{#if !form.exclusions.length}
										<p class="text-sm opacity-70">No skips yet.</p>
									{/if}
								</div>
							</div>
						</div>
					</div>
				</section>

				<section class="editor-section card preset-tonal-surface">
					<div class="editor-section-header">
						<div class="editor-section-icon"><IconUsers class="h-4 w-4" /></div>
						<h2 class="editor-section-title">Rider Fit and Labels</h2>
					</div>
					<div class="p-5 pt-4">
						<div class="grid grid-cols-1 gap-5 md:grid-cols-2">
							<div class="min-w-0">
								<span class="label mb-2 block">Difficulty</span>
								<div class="flex flex-wrap gap-2" role="group" aria-label="Ride difficulty">
									{#each difficultyLevels as level}
										<button
											type="button"
											aria-pressed={form.difficultyLevelIds.includes(level.id)}
											class={`chip min-h-11 ${form.difficultyLevelIds.includes(level.id) ? 'preset-filled-primary-500' : 'preset-tonal-surface'}`}
											onclick={() => toggleSelection('difficultyLevelIds', level.id)}
										>
											{level.name}
										</button>
									{/each}
								</div>
							</div>
							<div class="min-w-0">
								<span class="label mb-2 block">Discipline</span>
								<div class="flex flex-wrap gap-2" role="group" aria-label="Riding disciplines">
									{#each disciplines as discipline}
										<button
											type="button"
											aria-pressed={form.ridingDisciplineIds.includes(discipline.id)}
											class={`chip min-h-11 ${form.ridingDisciplineIds.includes(discipline.id) ? 'preset-filled-secondary-500' : 'preset-tonal-surface'}`}
											onclick={() => toggleSelection('ridingDisciplineIds', discipline.id)}
										>
											{discipline.name}
										</button>
									{/each}
								</div>
							</div>
							<label class="block min-w-0">
								<span class="label mb-1">Distance (miles)</span>
								<input
									type="number"
									step="0.1"
									class="input"
									bind:value={form.estimatedDistanceMiles}
								/>
							</label>
							<label class="block min-w-0">
								<span class="label mb-1">Duration (minutes)</span>
								<input
									type="number"
									min="0"
									class="input"
									bind:value={form.estimatedDurationMinutes}
								/>
							</label>
							<label class="block min-w-0">
								<span class="label mb-1">Elevation gain (feet)</span>
								<input type="number" min="0" class="input" bind:value={form.elevationGainFeet} />
							</label>
							<label class="block min-w-0">
								<span class="label mb-1">Pace notes</span>
								<input
									class="input"
									bind:value={form.paceNotes}
									placeholder="Conversational, spicy climbs, steady social pace..."
								/>
							</label>
							<div class="flex flex-wrap items-center gap-x-6 gap-y-2 md:col-span-2">
								<label class="flex min-h-11 items-center gap-2">
									<input type="checkbox" class="checkbox" bind:checked={form.isNoDrop} />
									<span>No-drop ride</span>
								</label>
								<label class="flex min-h-11 items-center gap-2">
									<input type="checkbox" class="checkbox" bind:checked={form.waiverRequired} />
									<span>Waiver required</span>
								</label>
							</div>
							<div class="min-w-0 md:col-span-2" role="group" aria-label="Ride surface types">
								<span class="label mb-2 block">Surface types</span>
								<div class="flex flex-wrap gap-2">
									{#each SURFACE_TYPE_OPTIONS as option}
										<button
											type="button"
											aria-pressed={form.surfaceTypes.includes(option)}
											class={`chip min-h-11 ${form.surfaceTypes.includes(option) ? 'preset-filled-success-500' : 'preset-tonal-surface'}`}
											onclick={() => toggleSelection('surfaceTypes', option)}
										>
											{option}
										</button>
									{/each}
								</div>
							</div>
							<div class="min-w-0 md:col-span-2" role="group" aria-label="Bike suitability">
								<span class="label mb-2 block">Bike suitability</span>
								<div class="flex flex-wrap gap-2">
									{#each BIKE_SUITABILITY_OPTIONS as option}
										<button
											type="button"
											aria-pressed={form.bikeSuitability.includes(option)}
											class={`chip min-h-11 ${form.bikeSuitability.includes(option) ? 'preset-filled-warning-500' : 'preset-tonal-surface'}`}
											onclick={() => toggleSelection('bikeSuitability', option)}
										>
											{option}
										</button>
									{/each}
								</div>
							</div>
							<label class="block min-w-0 md:col-span-2">
								<span class="label mb-1">Accessibility notes</span>
								<textarea
									class="textarea min-h-24"
									bind:value={form.accessibilityNotes}
									placeholder="Accessibility, regroup habits, transit access, bathroom notes, anything riders should know."
								></textarea>
							</label>
						</div>
					</div>
				</section>

				<section class="editor-section card preset-tonal-surface">
					<div class="editor-section-header flex-wrap">
						<div class="editor-section-icon"><IconMail class="h-4 w-4" /></div>
						<h2 class="editor-section-title">Reminder Emails</h2>
						<div class="ml-auto flex flex-wrap items-center gap-2">
							{#if !form.emailTemplates.length}
								<button
									type="button"
									class="btn btn-sm border-primary-500 text-primary-500 hover:bg-primary-500 hover:text-surface-950 min-h-11 gap-1 border"
									onclick={restoreDefaultEmailTemplates}
								>
									<IconUndo2 class="h-3.5 w-3.5" aria-hidden="true" />
									Restore default reminder
								</button>
							{/if}
							<button
								bind:this={addEmailTemplateBtnEl}
								type="button"
								class="btn btn-sm border-surface-300 text-surface-50 hover:bg-surface-800 min-h-11 gap-1 border"
								onclick={addEmailTemplate}
							>
								<IconPlus class="h-3.5 w-3.5" aria-hidden="true" />
								Add template
							</button>
						</div>
					</div>
					<div class="p-5 pt-4">
						<div bind:this={emailTemplatesListEl} class="space-y-4">
							{#if !form.emailTemplates.length}
								<p class="text-sm opacity-70">
									No reminder emails configured. Add a custom template or restore the default
									day-before reminder.
								</p>
							{/if}
							{#each form.emailTemplates as template (template.id)}
								<div data-email-template-row class="border-surface-500 min-w-0 border p-4">
									<div class="grid grid-cols-1 gap-3 md:grid-cols-2">
										<label class="block min-w-0">
											<span class="label mb-1">Template name</span>
											<input
												class="input"
												value={template.name}
												oninput={(event) =>
													updateEmailTemplate(template.id, 'name', event.currentTarget.value)}
											/>
										</label>
										<label class="block min-w-0">
											<span class="label mb-1">Send before ride (minutes)</span>
											<input
												type="number"
												min="0"
												class="input"
												value={template.sendOffsetMinutes}
												oninput={(event) =>
													updateEmailTemplate(
														template.id,
														'sendOffsetMinutes',
														event.currentTarget.value
													)}
											/>
										</label>
										<label class="block min-w-0 md:col-span-2">
											<span class="label mb-1">Subject</span>
											<input
												class="input"
												value={template.subject}
												oninput={(event) =>
													updateEmailTemplate(template.id, 'subject', event.currentTarget.value)}
												placeholder={'Tomorrow: {{ride_title}}'}
											/>
										</label>
										<label class="block min-w-0 md:col-span-2">
											<span class="label mb-1">Body</span>
											<textarea
												class="textarea min-h-28"
												value={template.body}
												oninput={(event) =>
													updateEmailTemplate(template.id, 'body', event.currentTarget.value)}
											></textarea>
										</label>
									</div>
									<div class="mt-3 flex flex-wrap items-center justify-between gap-3">
										<label class="flex min-h-11 items-center gap-2">
											<input
												type="checkbox"
												class="checkbox"
												checked={template.isActive}
												onchange={(event) =>
													updateEmailTemplate(template.id, 'isActive', event.currentTarget.checked)}
											/>
											<span>Active</span>
										</label>
										<button
											type="button"
											class="btn preset-outlined-error-500 min-h-11"
											onclick={() => removeEmailTemplate(template.id)}
										>
											<IconTrash2 class="h-4 w-4" aria-hidden="true" />
											<span
												>Remove<span class="sr-only">, {template.name || 'email template'}</span
												></span
											>
										</button>
									</div>
								</div>
							{/each}
						</div>
					</div>
				</section>

				<section class="editor-section card preset-tonal-surface">
					<div class="editor-section-header">
						<div class="editor-section-icon"><IconMail class="h-4 w-4" /></div>
						<h2 class="editor-section-title">Contact</h2>
					</div>
					<div class="grid grid-cols-1 gap-3 p-5 pt-4 md:grid-cols-2">
						<label class="block min-w-0">
							<span class="label mb-1">Reply-to email</span>
							<input class="input" bind:value={form.contactEmail} />
						</label>
						<label class="block min-w-0">
							<span class="label mb-1">Phone</span>
							<input class="input" bind:value={form.contactPhone} />
						</label>
					</div>
				</section>

				<section class="card preset-tonal-primary hidden min-w-0 space-y-3 p-5 xl:block">
					<div class="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
						<div class="min-w-0">
							<h2 class="text-lg font-semibold">
								{actionBarHeadline}
							</h2>
						</div>
						<button
							type="button"
							class="btn preset-filled-primary-500 min-h-11 gap-2"
							onclick={saveRide}
							disabled={!currentUser || saving}
						>
							{#if saving}
								<IconLoader class="h-4 w-4 animate-spin" />
								Saving…
							{:else}
								<IconSave class="h-4 w-4" />
								{primarySaveLabel}
							{/if}
						</button>
					</div>
					{#if saveError}
						<div
							class="border-error-500 bg-error-500 text-surface-950 border p-3 text-sm font-medium"
							role="alert"
						>
							{saveError}
						</div>
					{/if}
				</section>

				{#if manageMode}
					<section class="card preset-tonal-error min-w-0 p-5">
						<div class="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
							<div class="min-w-0">
								<h2 class="text-lg font-semibold">
									Delete this {initialRide?.recurrenceRule ? 'ride series' : 'ride'}
								</h2>
								<p class="mt-1 text-sm opacity-75">
									This permanently removes the ride, its occurrences, RSVPs, reminders, and host
									data.
								</p>
							</div>
							<button
								bind:this={deleteRideBtnEl}
								type="button"
								class="btn preset-outlined-error-500 min-h-11 gap-2"
								onclick={openDeleteRideConfirm}
								disabled={deleting}
							>
								{#if deleting}
									<IconLoader class="h-4 w-4 animate-spin" />
									Deleting…
								{:else}
									<IconTrash2 class="h-4 w-4" />
									Delete {initialRide?.recurrenceRule ? 'series' : 'ride'}
								{/if}
							</button>
						</div>
						{#if deleteError}
							<div class="mt-3 text-sm" role="alert">{deleteError}</div>
						{/if}
					</section>
				{/if}
			{/if}

			{#if manageMode && activeManageTab === 'hosts'}
				<section class="card preset-tonal-surface min-w-0 p-5">
					<h2 class="mb-4 flex items-center gap-2 text-lg font-semibold">
						<IconUsers class="h-5 w-5 shrink-0" />
						Hosts and Participants
					</h2>
					<div class="grid grid-cols-1 gap-6 xl:grid-cols-2">
						<div class="min-w-0 space-y-4">
							<div>
								<h3 class="font-semibold">Co-hosts</h3>
								<p class="text-sm opacity-70">
									Owners and admins of the attached organization already inherit access.
								</p>
							</div>
							<div class="flex min-w-0 flex-col gap-1.5">
								<label class="label" for="ride-cohost-email">Co-host email</label>
								<div class="flex min-w-0 flex-col gap-2 sm:flex-row">
									<input
										id="ride-cohost-email"
										bind:this={newHostEmailInputEl}
										type="email"
										class="input min-h-11 w-full min-w-0 sm:flex-1"
										bind:value={newHostEmail}
										placeholder="cohost@example.com"
									/>
									<button
										type="button"
										class="btn preset-filled-secondary-500 min-h-11 shrink-0"
										onclick={addHost}
										disabled={hostSaving}
									>
										Add
									</button>
								</div>
							</div>
							{#if hostError}
								<div class="card preset-tonal-error p-3 text-sm" role="alert">{hostError}</div>
							{/if}
							<div class="space-y-2">
								{#each hostEntries as host (host.userId)}
									<div
										class="border-surface-500 flex flex-wrap items-center justify-between gap-3 border p-3"
									>
										<div class="min-w-0 flex-1">
											<div class="font-medium break-words">
												{host.profile?.fullName || 'Unnamed host'}
											</div>
											<div class="text-sm break-all opacity-70">
												{host.profile?.email || 'No email on file'}
											</div>
										</div>
										<button
											type="button"
											class="btn btn-sm preset-outlined-error-500 min-h-11 shrink-0"
											onclick={(event) => openRemoveHostConfirm(host, event)}
											disabled={hostSaving}
										>
											Remove <span class="sr-only">{getHostLabel(host)}</span>
										</button>
									</div>
								{/each}
								{#if !hostEntries.length}
									<p class="text-sm opacity-70">No co-hosts yet.</p>
								{/if}
							</div>
						</div>

						<div class="min-w-0 space-y-4">
							<div class="flex flex-wrap items-start justify-between gap-2">
								<div>
									<h3 class="font-semibold">Occurrence roster</h3>
									<p class="text-sm opacity-70">
										Active riders are shown by default ({activeOccurrenceRecipientCount} email
										{activeOccurrenceRecipientCount === 1 ? 'recipient' : 'recipients'}).
									</p>
								</div>
								{#if selectedOccurrence}
									<span
										class="bg-success-500 text-surface-950 shrink-0 px-2.5 py-1 text-xs font-black tracking-wide uppercase tabular-nums"
									>
										{goingOccurrenceRsvps.length} going
									</span>
								{/if}
							</div>
							{#if occurrenceEntries.length}
								<select
									class="select w-full min-w-0"
									aria-label="Roster occurrence"
									bind:value={selectedManageOccurrenceId}
								>
									<option value="">Choose an occurrence</option>
									{#each occurrenceEntries as occurrence}
										<option value={occurrence.id}>{formatOccurrenceOptionLabel(occurrence)}</option>
									{/each}
								</select>

								<div
									class="border-surface-800 flex flex-wrap border-b-2"
									role="group"
									aria-label="Filter occurrence roster by RSVP status"
								>
									<button
										type="button"
										aria-pressed={rosterStatusFilter === 'going'}
										class={`flex min-h-11 items-center gap-2 border-b-4 px-3.5 py-2 text-xs font-black tracking-wide uppercase transition-colors ${
											rosterStatusFilter === 'going'
												? 'border-primary-500 bg-primary-500 text-surface-950'
												: 'text-surface-700-300 hover:text-surface-950-50 hover:border-surface-500 border-transparent'
										}`}
										onclick={() => (rosterStatusFilter = 'going')}
									>
										{#if rosterStatusFilter !== 'going'}
											<span class="bg-success-500 h-2.5 w-2.5 shrink-0" aria-hidden="true"></span>
										{/if}
										<span>Going ({goingOccurrenceRsvps.length})</span>
									</button>
									<button
										type="button"
										aria-pressed={rosterStatusFilter === 'cancelled'}
										class={`flex min-h-11 items-center gap-2 border-b-4 px-3.5 py-2 text-xs font-black tracking-wide uppercase transition-colors ${
											rosterStatusFilter === 'cancelled'
												? 'border-primary-500 bg-primary-500 text-surface-950'
												: 'text-surface-700-300 hover:text-surface-950-50 hover:border-surface-500 border-transparent'
										}`}
										onclick={() => (rosterStatusFilter = 'cancelled')}
									>
										{#if rosterStatusFilter !== 'cancelled'}
											<span class="bg-warning-500 h-2.5 w-2.5 shrink-0" aria-hidden="true"></span>
										{/if}
										<span>Cancelled ({cancelledOccurrenceRsvps.length})</span>
									</button>
								</div>

								<div class="space-y-2">
									{#each filteredOccurrenceRsvps as rsvp (rsvp.id)}
										<div
											class="border-surface-500 flex flex-wrap items-center justify-between gap-3 border p-3"
										>
											<div class="min-w-0 flex-1">
												<div class="font-medium break-words">{rsvp.participantName}</div>
												{#if rsvp.participantEmail}
													<div class="text-sm break-all opacity-70">{rsvp.participantEmail}</div>
												{/if}
											</div>
											<span
												class={`text-surface-950 shrink-0 px-2.5 py-1 text-xs font-black tracking-wide uppercase ${
													rsvp.status === 'cancelled' ? 'bg-warning-500' : 'bg-success-500'
												}`}
											>
												{rsvp.status === 'cancelled' ? 'Cancelled' : 'Going'}
											</span>
										</div>
									{/each}
									{#if !filteredOccurrenceRsvps.length}
										<p class="text-sm opacity-70">
											{rosterStatusFilter === 'cancelled'
												? 'No cancelled RSVPs for that occurrence.'
												: "No active riders have RSVP'd for that occurrence yet."}
										</p>
									{/if}
								</div>
							{/if}
						</div>
					</div>
				</section>
			{/if}

			{#if manageMode && activeManageTab === 'email'}
				<section class="card preset-tonal-surface min-w-0 p-5">
					<div class="mb-4 flex flex-wrap items-center justify-between gap-2">
						<h2 class="flex items-center gap-2 text-lg font-semibold">
							<IconMail class="h-5 w-5 shrink-0" />
							Email Participants
						</h2>
						{#if selectedOccurrence}
							<span
								class="bg-primary-500 text-surface-950 px-2.5 py-1 text-xs font-black tracking-wide uppercase tabular-nums"
							>
								{activeOccurrenceRecipientCount} active
								{activeOccurrenceRecipientCount === 1 ? 'recipient' : 'recipients'}
							</span>
						{/if}
					</div>
					<div class="grid grid-cols-1 gap-4">
						<label class="block min-w-0">
							<span class="label mb-1">Occurrence</span>
							<select class="select w-full min-w-0" bind:value={selectedManageOccurrenceId}>
								<option value="">Choose an occurrence</option>
								{#each occurrenceEntries as occurrence}
									<option value={occurrence.id}>{formatOccurrenceOptionLabel(occurrence)}</option>
								{/each}
							</select>
						</label>
						<label class="block min-w-0">
							<span class="label mb-1">Subject</span>
							<input class="input" bind:value={organizerEmailSubject} />
						</label>
						<label class="block min-w-0">
							<span class="label mb-1">Message</span>
							<textarea class="textarea min-h-28" bind:value={organizerEmailBody}></textarea>
						</label>
						<div class="flex flex-wrap items-center gap-3">
							<button
								bind:this={sendOrganizerEmailBtnEl}
								type="button"
								class="btn preset-filled-primary-500 min-h-11"
								onclick={openOrganizerEmailConfirm}
								disabled={organizerEmailSending || !selectedManageOccurrenceId}
							>
								{organizerEmailSending ? 'Sending...' : 'Send to participants'}
							</button>
							{#if organizerEmailSuccess}
								<span class="text-success-900-100 text-sm" role="status"
									>{organizerEmailSuccess}</span
								>
							{/if}
						</div>
						{#if organizerEmailError}
							<div class="card preset-tonal-error p-3 text-sm" role="alert">
								{organizerEmailError}
							</div>
						{/if}
					</div>
				</section>
			{/if}

			{#if manageMode && activeManageTab === 'occurrence'}
				<section class="card preset-tonal-surface min-w-0 p-5">
					<h2 class="mb-4 flex items-center gap-2 text-lg font-semibold">
						<IconCalendarClock class="h-5 w-5 shrink-0" />
						Edit One Occurrence
					</h2>
					{#if occurrenceEntries.length}
						<div class="grid grid-cols-1 gap-4">
							<label class="block min-w-0">
								<span class="label mb-1">Occurrence</span>
								<select
									class="select w-full min-w-0"
									value={occurrenceDraft?.id ?? ''}
									onchange={(event) =>
										beginOccurrenceEdit(
											occurrenceEntries.find(
												(entry) => String(entry.id) === event.currentTarget.value
											)
										)}
								>
									<option value="">Pick one occurrence</option>
									{#each occurrenceEntries as occurrence}
										<option value={occurrence.id}>{formatOccurrenceOptionLabel(occurrence)}</option>
									{/each}
								</select>
							</label>
							{#if occurrenceDraft}
								<div class="grid grid-cols-1 gap-4 md:grid-cols-2">
									<label class="block min-w-0">
										<span class="label mb-1">Start</span>
										<input
											type="datetime-local"
											class="input"
											bind:value={occurrenceDraft.startsAt}
										/>
									</label>
									<label class="block min-w-0">
										<span class="label mb-1">End</span>
										<input
											type="datetime-local"
											class="input"
											bind:value={occurrenceDraft.endsAt}
										/>
									</label>
									<label class="block min-w-0">
										<span class="label mb-1">Status</span>
										<select class="select" bind:value={occurrenceDraft.status}>
											<option value="scheduled">Scheduled</option>
											<option value="cancelled">Cancelled</option>
										</select>
									</label>
									<label class="block min-w-0">
										<span class="label mb-1">Title override</span>
										<input class="input" bind:value={occurrenceDraft.titleOverride} />
									</label>
									<label class="block min-w-0 md:col-span-2">
										<span class="label mb-1">Start location override</span>
										<input
											class="input"
											value={occurrenceDraft.startLocationName}
											oninput={(event) =>
												updateOccurrenceLocationField(
													'start',
													'startLocationName',
													event.currentTarget.value
												)}
										/>
									</label>
									<div class="block min-w-0 md:col-span-2">
										<label class="label mb-1 block" for="ride-occurrence-start-address"
											>Start address override</label
										>
										<div class="flex min-w-0 flex-col gap-2 sm:flex-row">
											<input
												id="ride-occurrence-start-address"
												class="input min-h-11 w-full min-w-0 sm:flex-1"
												value={occurrenceDraft.startLocationAddress}
												oninput={(event) =>
													updateOccurrenceLocationField(
														'start',
														'startLocationAddress',
														event.currentTarget.value
													)}
											/>
											<button
												type="button"
												class="btn preset-outlined-secondary-500 min-h-11 shrink-0"
												onclick={() => geocodeOccurrence('start')}
												disabled={occurrenceGeocodeLoading === 'start'}
											>
												{occurrenceGeocodeLoading === 'start' ? 'Locating...' : 'Geocode'}
											</button>
										</div>
									</div>
									<label class="block min-w-0">
										<span class="label mb-1">End location override</span>
										<input
											class="input"
											value={occurrenceDraft.endLocationName}
											oninput={(event) =>
												updateOccurrenceLocationField(
													'end',
													'endLocationName',
													event.currentTarget.value
												)}
										/>
									</label>
									<div class="block min-w-0">
										<label class="label mb-1 block" for="ride-occurrence-end-address"
											>End address override</label
										>
										<div class="flex min-w-0 flex-col gap-2 sm:flex-row">
											<input
												id="ride-occurrence-end-address"
												class="input min-h-11 w-full min-w-0 sm:flex-1"
												value={occurrenceDraft.endLocationAddress}
												oninput={(event) =>
													updateOccurrenceLocationField(
														'end',
														'endLocationAddress',
														event.currentTarget.value
													)}
											/>
											<button
												type="button"
												class="btn preset-outlined-secondary-500 min-h-11 shrink-0"
												onclick={() => geocodeOccurrence('end')}
												disabled={occurrenceGeocodeLoading === 'end'}
											>
												{occurrenceGeocodeLoading === 'end' ? 'Locating...' : 'Geocode'}
											</button>
										</div>
									</div>
								</div>
								{#if occurrenceGeocodeError}
									<div
										class="border-warning-500 bg-warning-500 text-surface-950 border p-3 text-sm"
										role="alert"
									>
										{occurrenceGeocodeError}
									</div>
								{/if}
								<div class="mt-4 flex flex-wrap items-center gap-3">
									<button
										type="button"
										class="btn preset-filled-primary-500 min-h-11"
										onclick={saveOccurrence}
										disabled={occurrenceSaving}
									>
										{occurrenceSaving ? 'Saving...' : 'Save occurrence'}
									</button>
									{#if occurrenceSaveError}
										<span class="text-error-900-100 text-sm" role="alert"
											>{occurrenceSaveError}</span
										>
									{/if}
								</div>
							{/if}
						</div>
					{:else}
						<p class="text-sm opacity-70">No occurrences have been generated yet.</p>
					{/if}
				</section>
			{/if}
		</div>

		{#if !manageMode || activeManageTab === 'details'}
			<LandmarkAside
				ariaLabel="Ride Muse"
				class="order-2 min-w-0 space-y-5 xl:sticky xl:top-24 xl:order-2 xl:self-start"
			>
				<!-- AI Intake -->
				<div class="flex flex-wrap items-center justify-between gap-2">
					<button
						bind:this={rideMuseBtnEl}
						type="button"
						class="btn btn-sm preset-filled-secondary-500 min-h-11 gap-2"
						onclick={() => openRideMuse('', rideMuseBtnEl)}
					>
						<IconSparkles class="h-4 w-4" />
						<span>Ride Muse</span>
					</button>
				</div>
			</LandmarkAside>
		{/if}
	</div>

	{#if !manageMode || activeManageTab === 'details'}
		<div
			id="ride-editor-action-bar"
			class="card border-primary-500 bg-surface-950 text-surface-50 sticky bottom-0 z-20 min-w-0 space-y-2 border-2 px-3 py-2 sm:bottom-3 sm:p-4 xl:hidden"
		>
			{#if saveError}
				<div
					class="border-error-500 bg-error-500 text-surface-950 border p-2.5 text-xs font-bold sm:text-sm"
					role="alert"
				>
					{saveError}
				</div>
			{/if}
			<div class="flex min-w-0 items-center justify-between gap-2 sm:gap-3">
				<div class="hidden min-w-0 space-y-0.5 text-sm sm:block">
					<p class="text-surface-50 m-0 font-bold">
						{#if !currentUser}
							Log in to save your ride
						{:else if saving}
							Saving…
						{:else}
							{actionBarHeadline}
						{/if}
					</p>
					<p class="text-surface-300 m-0 text-xs">
						Status: <strong class="text-surface-50 capitalize">{form.status}</strong>
					</p>
				</div>
				<button
					type="button"
					class="btn preset-filled-primary-500 flex min-h-11 w-full min-w-0 items-center justify-center gap-2 px-4 py-2 text-sm sm:w-auto sm:shrink-0"
					onclick={saveRide}
					disabled={!currentUser || saving}
				>
					{#if saving}
						<IconLoader class="h-4 w-4 shrink-0 motion-safe:animate-spin" />
						<span>Saving…</span>
					{:else}
						<IconSave class="h-4 w-4 shrink-0" />
						<span>{primarySaveLabel}</span>
					{/if}
				</button>
			</div>
		</div>
	{/if}
</div>

<ConfirmDialog
	open={pendingManageTab !== null}
	title="Leave with unsaved edits?"
	description="You have unsaved edits in this tab. Leave without saving?"
	confirmLabel="Leave tab"
	cancelLabel="Keep editing"
	tone="warning"
	returnFocusEl={pendingManageTabTriggerEl}
	onCancel={cancelSelectManageTab}
	onConfirm={confirmSelectManageTab}
/>

<ConfirmDialog
	bind:open={removeHostConfirmOpen}
	title="Remove ride co-host?"
	description="This person will lose access to manage this ride."
	details={pendingRemoveHost
		? [
				{ label: 'Co-host', value: getHostLabel(pendingRemoveHost) },
				...(safeTrim(pendingRemoveHost.profile?.fullName) &&
				safeTrim(pendingRemoveHost.profile?.email)
					? [{ label: 'Email', value: safeTrim(pendingRemoveHost.profile.email) }]
					: [])
			]
		: []}
	warning="You can add them back by email later if needed."
	confirmLabel="Remove co-host"
	busyLabel="Removing co-host…"
	cancelLabel="Cancel"
	tone="danger"
	busy={hostSaving}
	returnFocusEl={removeHostReturnFocusEl}
	onCancel={cancelRemoveHostConfirm}
	onConfirm={confirmRemoveHost}
/>

<ConfirmDialog
	bind:open={organizerEmailConfirmOpen}
	title="Send email to participants?"
	description={`Send this message to ${activeOccurrenceRecipientCount} active ${activeOccurrenceRecipientCount === 1 ? 'recipient' : 'recipients'} for the selected occurrence.`}
	details={organizerEmailConfirmDetails}
	warning="Emails are sent immediately and cannot be unsent."
	confirmLabel="Send email"
	busyLabel="Sending…"
	cancelLabel="Cancel"
	tone="primary"
	busy={organizerEmailSending}
	returnFocusEl={sendOrganizerEmailBtnEl}
	onCancel={() => {
		organizerEmailConfirmOpen = false;
	}}
	onConfirm={sendOrganizerEmail}
/>

<ConfirmDialog
	bind:open={deleteConfirmOpen}
	title={initialRide?.recurrenceRule ? 'Delete ride series?' : 'Delete ride?'}
	description={initialRide?.recurrenceRule
		? 'Delete this ride series? This permanently removes the ride series, its occurrences, RSVPs, reminders, and host data.'
		: 'Delete this ride? This permanently removes the ride, its occurrences, RSVPs, reminders, and host data.'}
	warning="This action cannot be undone."
	confirmLabel={initialRide?.recurrenceRule ? 'Delete series' : 'Delete ride'}
	busyLabel="Deleting…"
	cancelLabel="Cancel"
	tone="danger"
	busy={deleting}
	returnFocusEl={deleteRideBtnEl}
	onCancel={() => {
		deleteConfirmOpen = false;
	}}
	onConfirm={deleteRide}
/>

<UnsavedNavigationDialog
	open={leaveConfirmOpen}
	title="Leave Ride Editor?"
	description="You have unsaved ride changes. If you leave now, your edits will be lost."
	confirmLabel="Leave Ride Editor"
	cancelLabel="Stay on page"
	onConfirm={unsavedNavigationGuard.confirmLeave}
	onCancel={unsavedNavigationGuard.cancelLeave}
/>

<style>
	/* ── Hero ── */
	.editor-hero {
		background: var(--color-surface-900);
		color: var(--color-surface-50);
	}

	.editor-eyebrow {
		font-size: 0.75rem;
		font-weight: 700;
		text-transform: uppercase;
		letter-spacing: 0.22em;
		color: var(--color-primary-500);
	}

	.editor-title {
		font-size: clamp(2.25rem, 4vw, 3.25rem);
		font-weight: 900;
		color: var(--color-primary-500);
		text-align: left;
		text-transform: uppercase;
		font-style: italic;
		letter-spacing: -0.03em;
		overflow-wrap: anywhere;
	}

	/* ── Section cards ── */
	.editor-section {
		overflow: hidden;
	}

	.editor-section:has(:global([role='combobox'][aria-expanded='true'])) {
		overflow: visible;
	}

	.editor-section :global(.btn) {
		min-height: 2.75rem;
	}

	.editor-section-header {
		display: flex;
		align-items: center;
		gap: 0.625rem;
		padding: 0.875rem 1.25rem;
		border-bottom: 2px solid var(--color-surface-800);
		background: var(--color-surface-900);
	}

	.editor-section-icon {
		display: flex;
		align-items: center;
		justify-content: center;
		width: 1.75rem;
		height: 1.75rem;
		background: var(--color-primary-500);
		color: var(--color-surface-950);
		flex-shrink: 0;
	}

	.editor-section-title {
		font-size: 0.95rem;
		font-weight: 700;
		text-align: left;
		color: var(--color-surface-50);
		-webkit-text-fill-color: unset;
		background: none;
		-webkit-background-clip: unset;
		background-clip: unset;
	}

	@media (prefers-reduced-motion: reduce) {
		:global(.animate-spin),
		:global(.animate-ping) {
			animation: none;
		}
	}
</style>
