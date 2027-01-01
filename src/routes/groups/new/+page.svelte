<script>
	/** @type {Record<string, any>} */
	let { data, form } = $props();
	import { Progress } from '@skeletonlabs/skeleton-svelte';
	import CoverMediaField from '#lib/components/ai/CoverMediaField.svelte';
	import { onMount, onDestroy, tick, untrack } from 'svelte';
	import { beforeNavigate, goto } from '$app/navigation';
	import * as env from '$app/env/public';
	import { createUnsavedNavigationGuard } from '#lib/client/navigation';
	import UnsavedNavigationDialog from '#lib/components/ui/UnsavedNavigationDialog.svelte';
	import { geocodeAddress } from '#lib/groups/geocoding';
	import { GROUP_SOCIAL_CHANNELS, isReservedGroupSocialLinkKey } from '#lib/groups/socialLinks.js';
	import { resolveTaxonomyCategoryIds } from '#lib/groups/taxonomyClassifier.js';

	const SOCIAL_PLATFORM_OPTIONS = GROUP_SOCIAL_CHANNELS.map((channel) => ({
		key: channel.key,
		label: channel.inputLabel,
		placeholder: channel.urlPlaceholder
	}));
	const SOCIAL_PLATFORM_MAP = new Map(SOCIAL_PLATFORM_OPTIONS.map((item) => [item.key, item]));

	/**
	 * @param {string} key
	 */
	function getSocialPlatformLabel(key) {
		const normalized = String(key || '')
			.trim()
			.toLowerCase();
		const known = SOCIAL_PLATFORM_MAP.get(normalized);
		if (known) return known.label;
		if (!normalized) return 'Social';
		return normalized.charAt(0).toUpperCase() + normalized.slice(1);
	}

	/**
	 * @param {string} key
	 */
	function getSocialPlatformPlaceholder(key) {
		const normalized = String(key || '')
			.trim()
			.toLowerCase();
		return SOCIAL_PLATFORM_MAP.get(normalized)?.placeholder || 'https://';
	}

	function getInitialValues() {
		return form?.values ?? {};
	}
	function getDuplicateCandidates() {
		return form?.duplicate_candidates ?? [];
	}
	/**
	 * @param {any} candidateCount
	 */
	function getNeedsDuplicateOverride(candidateCount) {
		return Boolean(form?.needs_duplicate_override && candidateCount);
	}
	const initialValues = getInitialValues();
	const duplicateCandidates = getDuplicateCandidates();
	const needsDuplicateOverride = getNeedsDuplicateOverride(duplicateCandidates.length);
	/** @type {any} */
	let duplicateOverrideConfirmed = $state(false);

	/**
	 * @param {any} input
	 * @returns {string[]}
	 */
	function toValueList(input) {
		if (Array.isArray(input)) return input.map((value) => String(value));
		if (input == null || input === '') return [];
		return [String(input)];
	}

	/** @type {string[]} */
	let selectedGroupTypeIds = $state(toValueList(initialValues['group_type_ids']));
	/** @type {string[]} */
	let selectedAudienceFocusIds = $state(toValueList(initialValues['audience_focus_ids']));
	/** @type {string[]} */
	let selectedRidingDisciplineIds = $state(toValueList(initialValues['riding_discipline_ids']));
	/** @type {string[]} */
	let selectedSkillLevelIds = $state(toValueList(initialValues['skill_level_ids']));

	// Visible form field state
	/** @type {string} */
	let name = $state(String(initialValues.name || ''));
	/** @type {string} */
	let handle = $state(String(initialValues.slug || ''));
	/** @type {boolean} */
	let handleTouched = $state(Boolean(initialValues.slug));
	/** @type {string} */
	let handleStatus = $state(''); // '', 'checking', 'available', 'taken', 'invalid'
	/** @type {any} */
	let handleTimer;
	/** @type {string} */
	let tagline = $state(String(initialValues.tagline || ''));
	/** @type {string} */
	let description = $state(String(initialValues.description || ''));
	/** @type {string} */
	let city = $state(String(initialValues.city || ''));
	/** @type {string} */
	let stateRegion = $state(String(initialValues.state_region || ''));
	/** @type {string} */
	let country = $state(String(initialValues.country || 'US'));
	/** @type {boolean} */
	let countryTouched = $state(Boolean(initialValues.country));
	/** @type {string} */
	let websiteUrl = $state(String(initialValues.website_url || ''));
	/** @type {string} */
	let publicContactEmail = $state(String(initialValues.public_contact_email || ''));
	/** @type {string} */
	let publicPhoneNumber = $state(String(initialValues.public_phone_number || ''));
	/** @type {string} */
	let preferredContactMethod = $state(
		String(initialValues.preferred_contact_method_instructions || '')
	);
	/** @type {string} */
	let howToJoinInstructions = $state(String(initialValues.how_to_join_instructions || ''));

	// AI Autofill status state (reads directly from canonical websiteUrl and socialLinkRows)
	let aiLoading = $state(false);
	let aiError = $state('');
	let aiPopulatedSocials = $state(false);
	let aiSummary = $state('');
	/**
	 * @typedef {{
	 *   prev: string;
	 *   filled: string;
	 * }} ScalarFieldPatch
	 *
	 * @typedef {{
	 *   fields: Partial<Record<
	 *     | 'name'
	 *     | 'tagline'
	 *     | 'description'
	 *     | 'websiteUrl'
	 *     | 'publicContactEmail'
	 *     | 'publicPhoneNumber'
	 *     | 'preferredContactMethod'
	 *     | 'howToJoinInstructions'
	 *     | 'city'
	 *     | 'stateRegion'
	 *     | 'hiddenCoverUrl',
	 *     ScalarFieldPatch
	 *   >>;
	 *   derivedHandle?: {
	 *     prevHandle: string;
	 *     prevHandleTouched: boolean;
	 *     expectedHandle: string;
	 *   };
	 *   country?: {
	 *     prev: string;
	 *     prevTouched: boolean;
	 *     filled: string;
	 *   };
	 *   coords?: {
	 *     prevLat: string;
	 *     prevLng: string;
	 *     filledLat: string;
	 *     filledLng: string;
	 *   };
	 *   filledSocialRows: Array<{ id: string; platform: string; prevValue: string; filledValue: string }>;
	 *   addedSocialRows: Array<{ id: string; platform: string; filledValue: string }>;
	 *   prevAiPopulatedSocials?: boolean;
	 *   addedCategories: {
	 *     group_types: string[];
	 *     audience_focuses: string[];
	 *     riding_disciplines: string[];
	 *     skill_levels: string[];
	 *   };
	 * }} AutofillUndoPatch
	 */
	/** @type {AutofillUndoPatch | null} */
	let aiUndoPatch = $state(null);

	const initialParsedSocialLinks = (() => {
		const raw = initialValues.social_links;
		if (!raw) return null;
		if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
		try {
			const parsed = JSON.parse(String(raw));
			return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
		} catch {
			return null;
		}
	})();

	let socialRowSeq = 0;
	function nextSocialRowId() {
		socialRowSeq += 1;
		return `social-row-${socialRowSeq}`;
	}

	/**
	 * @param {Record<string, any> | null} parsed
	 * @returns {Array<{ id: string; platform: string; value: string; selectable: boolean }>}
	 */
	function buildInitialSocialLinkRows(parsed) {
		/** @type {Array<{ id: string; platform: string; value: string; selectable: boolean }>} */
		const rows = [
			{
				id: nextSocialRowId(),
				platform: 'instagram',
				value: typeof parsed?.instagram === 'string' ? parsed.instagram : '',
				selectable: false
			},
			{
				id: nextSocialRowId(),
				platform: 'facebook',
				value: typeof parsed?.facebook === 'string' ? parsed.facebook : '',
				selectable: false
			}
		];
		if (parsed && typeof parsed === 'object') {
			for (const [rawKey, rawValue] of Object.entries(parsed)) {
				const key = String(rawKey || '')
					.trim()
					.toLowerCase();
				if (
					!key ||
					key === 'instagram' ||
					key === 'facebook' ||
					key === 'website' ||
					isReservedGroupSocialLinkKey(key)
				) {
					continue;
				}
				if (typeof rawValue !== 'string' || !rawValue.trim()) continue;
				rows.push({
					id: nextSocialRowId(),
					platform: key,
					value: rawValue.trim(),
					selectable: false
				});
			}
		}
		return rows;
	}

	/** @type {Array<{ id: string; platform: string; value: string; selectable: boolean }>} */
	let socialLinkRows = $state(buildInitialSocialLinkRows(initialParsedSocialLinks));

	const serializedSocialLinks = $derived.by(() => {
		/** @type {Record<string, string>} */
		const out = {};
		for (const row of socialLinkRows) {
			const key = String(row.platform || '')
				.trim()
				.toLowerCase();
			const value = String(row.value || '').trim();
			if (!key || !value || key === 'website' || isReservedGroupSocialLinkKey(key)) continue;
			out[key] = value;
		}
		return Object.keys(out).length ? JSON.stringify(out) : '';
	});

	const availableExtraPlatforms = $derived.by(() => {
		const used = new Set(socialLinkRows.map((row) => row.platform.toLowerCase()));
		return SOCIAL_PLATFORM_OPTIONS.filter((opt) => !used.has(opt.key));
	});

	/**
	 * @param {string} platform
	 * @returns {string}
	 */
	function getSocialLinkValue(platform) {
		const target = platform.toLowerCase();
		for (const row of socialLinkRows) {
			if (
				String(row.platform || '')
					.trim()
					.toLowerCase() !== target
			) {
				continue;
			}
			const value = String(row.value || '').trim();
			if (value) return value;
		}
		return '';
	}

	const autofillWebsite = $derived(websiteUrl.trim());
	const autofillInstagram = $derived(getSocialLinkValue('instagram'));
	const autofillFacebook = $derived(getSocialLinkValue('facebook'));
	const hasAutofillSource = $derived(
		Boolean(autofillWebsite || autofillInstagram || autofillFacebook)
	);

	function addSocialLinkRow() {
		const nextPlatform = availableExtraPlatforms[0]?.key || 'other';
		socialLinkRows = [
			...socialLinkRows,
			{
				id: nextSocialRowId(),
				platform: nextPlatform,
				value: '',
				selectable: true
			}
		];
	}

	/** @type {HTMLButtonElement | null} */
	let addSocialLinkBtnEl = $state(null);

	/**
	 * @param {string} rowId
	 */
	async function removeSocialLinkRow(rowId) {
		const removedIndex = socialLinkRows.findIndex((row) => row.id === rowId);
		const nextRows = socialLinkRows.filter((row) => row.id !== rowId);
		socialLinkRows = nextRows;
		await tick();
		if (nextRows.length > 0 && typeof document !== 'undefined') {
			const targetIndex = removedIndex >= 0 ? Math.min(removedIndex, nextRows.length - 1) : 0;
			const targetRow = nextRows[targetIndex];
			const targetInput = targetRow ? document.getElementById(`social-link-${targetRow.id}`) : null;
			if (targetInput instanceof HTMLElement) {
				targetInput.focus();
				return;
			}
		}
		if (addSocialLinkBtnEl) {
			addSocialLinkBtnEl.focus();
			return;
		}
		websiteInputEl?.focus();
	}

	// Non-text values kept for geocoded coordinates and visible cover media
	/** @type {string} */
	let hiddenLat = $state(String(initialValues.latitude ?? ''));
	/** @type {string} */
	let hiddenLng = $state(String(initialValues.longitude ?? ''));
	/** @type {string} */
	let hiddenCoverUrl = $state(String(initialValues.cover_photo_url || ''));
	let hiddenCoverAlt = $state(
		String(initialValues.cover_photo_alt ?? initialParsedSocialLinks?.cover_photo_alt ?? '')
	);
	let coverUploading = $state(false);
	let coverUploadError = $state('');
	/** @type {HTMLInputElement | null} */
	let websiteInputEl = $state(null);

	function clearWebsite() {
		websiteUrl = '';
		websiteInputEl?.focus();
	}

	/**
	 * @param {any} lat
	 * @param {any} lng
	 */
	function updateHiddenLatLng(lat, lng) {
		if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
		hiddenLat = lat.toFixed(6);
		hiddenLng = lng.toFixed(6);
	}
	function loadGooglePlaces() {
		if (typeof window === 'undefined') return;
		if (window.google?.maps?.places) {
			initGooglePlaces();
			return;
		}
		const key = env.PUBLIC_GOOGLE_MAPS_API_KEY;
		if (!key) {
			console.warn('Missing PUBLIC_GOOGLE_MAPS_API_KEY; cannot geocode group location.');
			return;
		}
		if (document.getElementById('gmaps-places-groups-new')) return;
		const script = document.createElement('script');
		script.id = 'gmaps-places-groups-new';
		script.src = `https://maps.googleapis.com/maps/api/js?key=${key}&libraries=places&loading=async&v=beta&callback=initGroupsNewPlaces`;
		script.async = true;
		script.defer = true;
		script.onerror = () => console.error('Failed to load Google Maps Places for new group form.');
		window.initGroupsNewPlaces = initGooglePlaces;
		document.head.appendChild(script);
	}
	function initGooglePlaces() {
		const maps = window.google?.maps;
		if (!maps?.places) return;
		geocoder = geocoder || new maps.Geocoder();
		googleReady = true;
		if (pendingGeocode?.query) {
			scheduleGeocode(pendingGeocode.query, pendingGeocode.country, {
				immediate: true,
				force: true
			});
		}
		if (window.initGroupsNewPlaces === initGooglePlaces) delete window.initGroupsNewPlaces;
	}
	/**
	 * @param {any} query
	 * @param {any} countryCode
	 */
	function fetchLatLngWithGeocoder(query, countryCode) {
		return geocodeAddress(geocoder, query, countryCode, window.google?.maps?.GeocoderStatus?.OK);
	}
	/**
	 * @param {any} config
	 */
	function runGeocode(config) {
		if (!config) return;
		const currentKey = config.key;
		const revision = geocodeRevision;
		/** @type {any} */
		const execute = async () => {
			try {
				const coords = await fetchLatLngWithGeocoder(config.query, config.country);
				if (!coords) return;
				if (revision !== geocodeRevision || pendingGeocode?.key !== currentKey) return;
				lastGeocodeKey = currentKey;
				updateHiddenLatLng(coords.lat, coords.lng);
			} catch (error) {
				console.error('Unable to geocode new group location', error);
			}
		};
		void execute();
	}
	/**
	 * @param {any} query
	 * @param {any} countryCode
	 * @param {any} [options]
	 */
	function scheduleGeocode(query, countryCode, options = {}) {
		const q = (query || '').trim();
		if (!q) return;
		const countryCodeNorm = (countryCode || '').trim().toUpperCase();
		const key = `${q}|${countryCodeNorm}`;
		if (!options.force && pendingGeocode?.key === key) return;
		if (!options.force && key === lastGeocodeKey) {
			cancelPendingGeocode();
			return;
		}
		cancelPendingGeocode();
		const config = { query: q, country: countryCodeNorm, key };
		pendingGeocode = config;
		if (!googleReady) return;
		/** @type {any} */
		const run = () => runGeocode(config);
		clearTimeout(geocodeTimeout);
		if (options.immediate) run();
		else geocodeTimeout = setTimeout(run, 600);
	}
	/** @type {any} */
	let googleReady = $state(false);
	/** @type {any} */
	let pendingGeocode;
	let geocodeRevision = 0;
	let lastGeocodeKey = '';
	/** @type {any} */
	let geocodeTimeout;
	/** @type {any} */
	let geocoder;
	/**
	 * @param {unknown} value
	 * @returns {string}
	 */
	function trimNonEmpty(value) {
		if (value == null) return '';
		return String(value).trim();
	}

	/**
	 * @param {number} count
	 * @param {string} singular
	 * @param {string} [plural]
	 * @returns {string}
	 */
	function pluralize(count, singular, plural = `${singular}s`) {
		return count === 1 ? singular : plural;
	}

	/**
	 * @param {'group_types' | 'audience_focuses' | 'riding_disciplines' | 'skill_levels'} facetKey
	 * @param {string} id
	 */
	function clearCategoryFromUndoPatch(facetKey, id) {
		if (!aiUndoPatch) return;
		const existing = aiUndoPatch.addedCategories[facetKey];
		if (!existing.includes(id)) return;
		aiUndoPatch = {
			...aiUndoPatch,
			addedCategories: {
				...aiUndoPatch.addedCategories,
				[facetKey]: existing.filter((item) => item !== id)
			}
		};
	}

	/**
	 * @param {string} rowId
	 */
	function clearSocialRowFromUndoPatch(rowId) {
		if (!aiUndoPatch) return;
		const hasFilled = aiUndoPatch.filledSocialRows.some((entry) => entry.id === rowId);
		const hasAdded = aiUndoPatch.addedSocialRows.some((entry) => entry.id === rowId);
		if (!hasFilled && !hasAdded) return;
		aiUndoPatch = {
			...aiUndoPatch,
			filledSocialRows: aiUndoPatch.filledSocialRows.filter((entry) => entry.id !== rowId),
			addedSocialRows: aiUndoPatch.addedSocialRows.filter((entry) => entry.id !== rowId)
		};
	}

	function undoAutofill() {
		if (!aiUndoPatch) return;
		const patch = aiUndoPatch;
		const restoredLocation = Boolean(
			patch.fields.city || patch.fields.stateRegion || patch.country
		);

		if (patch.fields.name && name === patch.fields.name.filled) {
			name = patch.fields.name.prev;
			if (patch.derivedHandle && !handleTouched && handle === patch.derivedHandle.expectedHandle) {
				handleTouched = patch.derivedHandle.prevHandleTouched;
				handle = patch.derivedHandle.prevHandle;
			}
		}
		if (patch.fields.tagline && tagline === patch.fields.tagline.filled) {
			tagline = patch.fields.tagline.prev;
		}
		if (patch.fields.description && description === patch.fields.description.filled) {
			description = patch.fields.description.prev;
		}
		if (patch.fields.websiteUrl && websiteUrl === patch.fields.websiteUrl.filled) {
			websiteUrl = patch.fields.websiteUrl.prev;
		}
		if (
			patch.fields.publicContactEmail &&
			publicContactEmail === patch.fields.publicContactEmail.filled
		) {
			publicContactEmail = patch.fields.publicContactEmail.prev;
		}
		if (
			patch.fields.publicPhoneNumber &&
			publicPhoneNumber === patch.fields.publicPhoneNumber.filled
		) {
			publicPhoneNumber = patch.fields.publicPhoneNumber.prev;
		}
		if (
			patch.fields.preferredContactMethod &&
			preferredContactMethod === patch.fields.preferredContactMethod.filled
		) {
			preferredContactMethod = patch.fields.preferredContactMethod.prev;
		}
		if (
			patch.fields.howToJoinInstructions &&
			howToJoinInstructions === patch.fields.howToJoinInstructions.filled
		) {
			howToJoinInstructions = patch.fields.howToJoinInstructions.prev;
		}
		if (patch.fields.city && city === patch.fields.city.filled) {
			city = patch.fields.city.prev;
		}
		if (patch.fields.stateRegion && stateRegion === patch.fields.stateRegion.filled) {
			stateRegion = patch.fields.stateRegion.prev;
		}
		if (patch.fields.hiddenCoverUrl && hiddenCoverUrl === patch.fields.hiddenCoverUrl.filled) {
			hiddenCoverUrl = patch.fields.hiddenCoverUrl.prev;
		}
		if (patch.country && !countryTouched && country === patch.country.filled) {
			country = patch.country.prev;
			countryTouched = patch.country.prevTouched;
		}
		if (restoredLocation && !city.trim() && !stateRegion.trim()) invalidateGeocode();
		if (
			patch.coords &&
			hiddenLat === patch.coords.filledLat &&
			hiddenLng === patch.coords.filledLng
		) {
			hiddenLat = patch.coords.prevLat;
			hiddenLng = patch.coords.prevLng;
		}

		if (patch.filledSocialRows.length > 0 || patch.addedSocialRows.length > 0) {
			const filledMap = new Map(patch.filledSocialRows.map((entry) => [entry.id, entry]));
			const addedMap = new Map(patch.addedSocialRows.map((entry) => [entry.id, entry]));
			/** @type {typeof socialLinkRows} */
			const nextRows = [];
			for (const row of socialLinkRows) {
				const addedEntry = addedMap.get(row.id);
				if (addedEntry) {
					if (row.value === addedEntry.filledValue && row.platform === addedEntry.platform) {
						continue;
					}
					nextRows.push(row);
					continue;
				}
				const filledEntry = filledMap.get(row.id);
				if (
					filledEntry &&
					row.value === filledEntry.filledValue &&
					row.platform === filledEntry.platform
				) {
					nextRows.push({ ...row, value: filledEntry.prevValue });
					continue;
				}
				nextRows.push(row);
			}
			socialLinkRows = nextRows;
			if (patch.prevAiPopulatedSocials !== undefined) {
				aiPopulatedSocials = patch.prevAiPopulatedSocials;
			}
		}

		if (patch.addedCategories.group_types.length > 0) {
			const removeSet = new Set(patch.addedCategories.group_types);
			selectedGroupTypeIds = selectedGroupTypeIds.filter((id) => !removeSet.has(id));
		}
		if (patch.addedCategories.audience_focuses.length > 0) {
			const removeSet = new Set(patch.addedCategories.audience_focuses);
			selectedAudienceFocusIds = selectedAudienceFocusIds.filter((id) => !removeSet.has(id));
		}
		if (patch.addedCategories.riding_disciplines.length > 0) {
			const removeSet = new Set(patch.addedCategories.riding_disciplines);
			selectedRidingDisciplineIds = selectedRidingDisciplineIds.filter((id) => !removeSet.has(id));
		}
		if (patch.addedCategories.skill_levels.length > 0) {
			const removeSet = new Set(patch.addedCategories.skill_levels);
			selectedSkillLevelIds = selectedSkillLevelIds.filter((id) => !removeSet.has(id));
		}

		aiUndoPatch = null;
		aiSummary = '';
	}

	function cancelPendingGeocode() {
		geocodeRevision += 1;
		pendingGeocode = undefined;
		clearTimeout(geocodeTimeout);
	}

	function invalidateGeocode() {
		cancelPendingGeocode();
		lastGeocodeKey = '';
	}

	async function suggestFromAI() {
		if (aiLoading || !hasAutofillSource) return;
		const instagramInput = autofillInstagram;
		const facebookInput = autofillFacebook;
		const websiteInput = autofillWebsite;
		aiError = '';
		aiLoading = true;
		try {
			const res = await fetch('/api/ai/enrich-group', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					instagram: instagramInput || null,
					facebook: facebookInput || null,
					website: websiteInput || null,
					name,
					scope: 'create'
				})
			});
			if (!res.ok) {
				const t = await res.text();
				throw new Error(t || 'AI request failed');
			}
			const payload = await res.json();
			const f = payload.fields || {};

			/** @type {AutofillUndoPatch} */
			const patch = {
				fields: {},
				filledSocialRows: [],
				addedSocialRows: [],
				addedCategories: {
					group_types: [],
					audience_focuses: [],
					riding_disciplines: [],
					skill_levels: []
				}
			};
			let keptCount = 0;
			for (const existing of [
				name,
				tagline,
				description,
				websiteUrl,
				publicContactEmail,
				publicPhoneNumber,
				preferredContactMethod,
				howToJoinInstructions,
				city,
				stateRegion,
				hiddenCoverUrl
			]) {
				if (existing.trim()) keptCount += 1;
			}
			if (handleTouched && handle.trim()) keptCount += 1;
			if (countryTouched && country.trim()) keptCount += 1;
			if (hiddenLat.trim() && hiddenLng.trim()) keptCount += 1;
			for (const row of socialLinkRows) {
				if (String(row.value || '').trim()) keptCount += 1;
			}

			let filledFieldCount = 0;
			let locationFilledFromBlank = false;

			const aiName = trimNonEmpty(f.name);
			if (aiName && !name.trim()) {
				patch.fields.name = { prev: name, filled: aiName };
				if (handle.trim()) {
					handleTouched = true;
				} else if (!handleTouched) {
					patch.derivedHandle = {
						prevHandle: handle,
						prevHandleTouched: handleTouched,
						expectedHandle: slugify(aiName)
					};
				}
				name = aiName;
				filledFieldCount += 1;
			}

			const aiTagline = trimNonEmpty(f.tagline);
			if (aiTagline && !tagline.trim()) {
				patch.fields.tagline = { prev: tagline, filled: aiTagline };
				tagline = aiTagline;
				filledFieldCount += 1;
			}

			const aiDescription = trimNonEmpty(f.description);
			if (aiDescription && !description.trim()) {
				patch.fields.description = { prev: description, filled: aiDescription };
				description = aiDescription;
				filledFieldCount += 1;
			}

			const aiWebsiteUrl = trimNonEmpty(f.website_url) || trimNonEmpty(f.social_links?.website);
			if (aiWebsiteUrl && !websiteUrl.trim()) {
				patch.fields.websiteUrl = { prev: websiteUrl, filled: aiWebsiteUrl };
				websiteUrl = aiWebsiteUrl;
				filledFieldCount += 1;
			}

			const aiEmail = trimNonEmpty(f.public_contact_email);
			if (aiEmail && !publicContactEmail.trim()) {
				patch.fields.publicContactEmail = { prev: publicContactEmail, filled: aiEmail };
				publicContactEmail = aiEmail;
				filledFieldCount += 1;
			}

			const aiPhone = trimNonEmpty(f.public_phone_number);
			if (aiPhone && !publicPhoneNumber.trim()) {
				patch.fields.publicPhoneNumber = { prev: publicPhoneNumber, filled: aiPhone };
				publicPhoneNumber = aiPhone;
				filledFieldCount += 1;
			}

			const aiPreferredContact = trimNonEmpty(f.preferred_contact_method_instructions);
			if (aiPreferredContact && !preferredContactMethod.trim()) {
				patch.fields.preferredContactMethod = {
					prev: preferredContactMethod,
					filled: aiPreferredContact
				};
				preferredContactMethod = aiPreferredContact;
				filledFieldCount += 1;
			}

			const aiHowToJoin = trimNonEmpty(f.how_to_join_instructions);
			if (aiHowToJoin && !howToJoinInstructions.trim()) {
				patch.fields.howToJoinInstructions = { prev: howToJoinInstructions, filled: aiHowToJoin };
				howToJoinInstructions = aiHowToJoin;
				filledFieldCount += 1;
			}

			const aiCity = trimNonEmpty(f.city);
			if (aiCity && !city.trim()) {
				patch.fields.city = { prev: city, filled: aiCity };
				city = aiCity;
				filledFieldCount += 1;
				locationFilledFromBlank = true;
			}

			const aiStateRegion = trimNonEmpty(f.state_region);
			if (aiStateRegion && !stateRegion.trim()) {
				patch.fields.stateRegion = { prev: stateRegion, filled: aiStateRegion };
				stateRegion = aiStateRegion;
				filledFieldCount += 1;
				locationFilledFromBlank = true;
			}

			const aiCountry = trimNonEmpty(f.country).toUpperCase();
			if (aiCountry && !countryTouched && aiCountry !== country.trim().toUpperCase()) {
				patch.country = { prev: country, prevTouched: countryTouched, filled: aiCountry };
				country = aiCountry;
				filledFieldCount += 1;
				locationFilledFromBlank = true;
			}

			const aiLatStr = trimNonEmpty(f.latitude);
			const aiLngStr = trimNonEmpty(f.longitude);
			if (aiLatStr && aiLngStr) {
				const latNum = Number(aiLatStr);
				const lngNum = Number(aiLngStr);
				const bothCoordsBlank = !hiddenLat.trim() && !hiddenLng.trim();
				if (
					Number.isFinite(latNum) &&
					Number.isFinite(lngNum) &&
					(bothCoordsBlank || locationFilledFromBlank)
				) {
					const nextLat = latNum.toFixed(6);
					const nextLng = lngNum.toFixed(6);
					if (nextLat !== hiddenLat || nextLng !== hiddenLng) {
						patch.coords = {
							prevLat: hiddenLat,
							prevLng: hiddenLng,
							filledLat: nextLat,
							filledLng: nextLng
						};
						updateHiddenLatLng(latNum, lngNum);
						filledFieldCount += 1;
					}
				}
			}

			const aiCoverUrl = trimNonEmpty(f.cover_photo_url);
			if (aiCoverUrl && !hiddenCoverUrl.trim()) {
				patch.fields.hiddenCoverUrl = { prev: hiddenCoverUrl, filled: aiCoverUrl };
				hiddenCoverUrl = aiCoverUrl;
				filledFieldCount += 1;
			}

			if (f.social_links && typeof f.social_links === 'object' && !Array.isArray(f.social_links)) {
				const nextRows = socialLinkRows.map((row) => ({ ...row }));
				let populatedAny = false;
				for (const [rawKey, rawVal] of Object.entries(f.social_links)) {
					const key = String(rawKey || '')
						.trim()
						.toLowerCase();
					const value = typeof rawVal === 'string' ? rawVal.trim() : '';
					if (!key || !value || key === 'website' || isReservedGroupSocialLinkKey(key)) continue;
					const existingIdx = nextRows.findIndex(
						(row) =>
							String(row.platform || '')
								.trim()
								.toLowerCase() === key
					);
					if (existingIdx >= 0) {
						if (!String(nextRows[existingIdx].value || '').trim()) {
							const prevRow = nextRows[existingIdx];
							nextRows[existingIdx] = { ...prevRow, value };
							patch.filledSocialRows.push({
								id: prevRow.id,
								platform: prevRow.platform,
								prevValue: prevRow.value,
								filledValue: value
							});
							populatedAny = true;
							filledFieldCount += 1;
						}
					} else {
						const rowId = nextSocialRowId();
						nextRows.push({
							id: rowId,
							platform: key,
							value,
							selectable: false
						});
						patch.addedSocialRows.push({
							id: rowId,
							platform: key,
							filledValue: value
						});
						populatedAny = true;
						filledFieldCount += 1;
					}
				}
				if (populatedAny) {
					patch.prevAiPopulatedSocials = aiPopulatedSocials;
					socialLinkRows = nextRows;
					aiPopulatedSocials = true;
				}
			}

			const cats = payload.categories || {};
			/**
			 * @param {'group_types' | 'audience_focuses' | 'riding_disciplines' | 'skill_levels'} facetKey
			 * @param {unknown[]} rawNames
			 * @param {Array<{ id: number | string; name?: string | null }>} catalogRows
			 * @param {string[]} currentIds
			 */
			const mergeTaxonomySelection = (facetKey, rawNames, catalogRows, currentIds) => {
				const matchedIds = resolveTaxonomyCategoryIds(facetKey, rawNames || [], catalogRows || []);
				if (!matchedIds.length) return currentIds;
				return Array.from(new Set([...currentIds, ...matchedIds.map((id) => String(id))]));
			};
			let addedCategoryCount = 0;
			const nextGroupTypeIds = mergeTaxonomySelection(
				'group_types',
				cats.group_types,
				data.group_types,
				selectedGroupTypeIds
			);
			patch.addedCategories.group_types = nextGroupTypeIds.filter(
				(id) => !selectedGroupTypeIds.includes(id)
			);
			addedCategoryCount += patch.addedCategories.group_types.length;
			selectedGroupTypeIds = nextGroupTypeIds;

			const nextAudienceFocusIds = mergeTaxonomySelection(
				'audience_focuses',
				cats.audience_focuses,
				data.audience_focuses,
				selectedAudienceFocusIds
			);
			patch.addedCategories.audience_focuses = nextAudienceFocusIds.filter(
				(id) => !selectedAudienceFocusIds.includes(id)
			);
			addedCategoryCount += patch.addedCategories.audience_focuses.length;
			selectedAudienceFocusIds = nextAudienceFocusIds;

			const nextRidingDisciplineIds = mergeTaxonomySelection(
				'riding_disciplines',
				cats.riding_disciplines,
				data.riding_disciplines,
				selectedRidingDisciplineIds
			);
			patch.addedCategories.riding_disciplines = nextRidingDisciplineIds.filter(
				(id) => !selectedRidingDisciplineIds.includes(id)
			);
			addedCategoryCount += patch.addedCategories.riding_disciplines.length;
			selectedRidingDisciplineIds = nextRidingDisciplineIds;

			const nextSkillLevelIds = mergeTaxonomySelection(
				'skill_levels',
				cats.skill_levels,
				data.skill_levels,
				selectedSkillLevelIds
			);
			patch.addedCategories.skill_levels = nextSkillLevelIds.filter(
				(id) => !selectedSkillLevelIds.includes(id)
			);
			addedCategoryCount += patch.addedCategories.skill_levels.length;
			selectedSkillLevelIds = nextSkillLevelIds;

			if (filledFieldCount === 0 && addedCategoryCount === 0) {
				aiSummary = 'All details are already filled';
			} else {
				aiUndoPatch = patch;
				const parts = [];
				if (filledFieldCount > 0 && addedCategoryCount > 0) {
					parts.push(
						`Filled ${filledFieldCount} blank ${pluralize(filledFieldCount, 'field')} and ${addedCategoryCount} ${pluralize(addedCategoryCount, 'category', 'categories')}`
					);
				} else if (filledFieldCount > 0) {
					parts.push(`Filled ${filledFieldCount} blank ${pluralize(filledFieldCount, 'field')}`);
				} else {
					parts.push(
						`Added ${addedCategoryCount} ${pluralize(addedCategoryCount, 'category', 'categories')}`
					);
				}
				if (keptCount > 0) {
					parts.push(`Kept ${keptCount} existing ${pluralize(keptCount, 'field')}`);
				}
				aiSummary = parts.join(' · ');
			}
		} catch (/** @type {any} */ e) {
			aiError = e?.message || 'Failed to fetch suggestions.';
		} finally {
			aiLoading = false;
		}
	}
	$effect(() => {
		if (!data.groupsNavUser?.id) return;
		const cityPart = (city || '').trim();
		const statePart = (stateRegion || '').trim();
		const countryPart = (country || '').trim().toUpperCase();
		/** @type {string[]} */
		const manualParts = [];
		if (cityPart) manualParts.push(cityPart);
		if (statePart) manualParts.push(statePart);
		if (manualParts.length && countryPart && countryPart !== 'OTHER') manualParts.push(countryPart);
		const manualQuery = manualParts.join(', ');
		if (!manualQuery) {
			invalidateGeocode();
			hiddenLat = '';
			hiddenLng = '';
			return;
		}
		const countryForRequest = countryPart && countryPart !== 'OTHER' ? countryPart : '';
		scheduleGeocode(manualQuery, countryForRequest, { immediate: false });
	});
	/**
	 * @param {any} text
	 */
	function slugify(text) {
		return (text || '')
			.toString()
			.trim()
			.toLowerCase()
			.replace(/[^a-z0-9\s-]/g, '')
			.replace(/\s+/g, '-')
			.replace(/-+/g, '-');
	}
	$effect(() => {
		if (!data.groupsNavUser?.id) return;
		if (!handleTouched) handle = slugify(name);
	});

	// Debounced slug availability check
	$effect(() => {
		if (!data.groupsNavUser?.id) return;
		if (!handle) {
			handleStatus = '';
			return;
		}
		handleStatus = 'checking';
		clearTimeout(handleTimer);
		handleTimer = setTimeout(async () => {
			try {
				/** @type {any} */
				const res = await fetch(`/api/groups/check-slug?slug=${encodeURIComponent(handle)}`);
				if (!res.ok) throw new Error('check failed');
				/** @type {any} */
				const j = await res.json();
				if (!j.slug || j.slug !== handle) {
					if (!handleTouched && j.slug) handle = j.slug;
				}
				if (j.reason === 'too_short_or_invalid') handleStatus = 'invalid';
				else handleStatus = j.available ? 'available' : 'taken';
			} catch (_) {
				handleStatus = '';
			}
		}, 350);
	});
	onMount(() => {
		if (typeof window === 'undefined' || !data.groupsNavUser?.id) return;
		loadGooglePlaces();
	});
	onDestroy(() => {
		if (geocodeTimeout) clearTimeout(geocodeTimeout);
		if (typeof window !== 'undefined' && window.initGroupsNewPlaces === initGooglePlaces) {
			delete window.initGroupsNewPlaces;
		}
	});

	function buildImageContext() {
		const selectedAudience = selectedAudienceFocusIds
			.map((id) => data.audience_focuses.find((item) => String(item.id) === id)?.name || '')
			.filter(Boolean);
		const selectedDisciplines = selectedRidingDisciplineIds
			.map((id) => data.riding_disciplines.find((item) => String(item.id) === id)?.name || '')
			.filter(Boolean);

		return {
			name: name.trim(),
			tagline: tagline.trim(),
			description: description.trim(),
			location: [city, stateRegion, country]
				.map((value) => String(value || '').trim())
				.filter(Boolean)
				.join(', '),
			ridingDisciplines: selectedDisciplines,
			audienceFocuses: selectedAudience,
			howToJoin: howToJoinInstructions.trim()
		};
	}

	/**
	 * @param {any} result
	 */
	function applyGeneratedGroupImage(result) {
		coverUploadError = '';
		hiddenCoverUrl = result?.url || hiddenCoverUrl;
		if (result?.alt_text || result?.altText) {
			hiddenCoverAlt = result.alt_text || result.altText;
		}
	}

	async function uploadNewGroupCoverFiles(files) {
		const file = files?.[0];
		if (!file) return;
		coverUploadError = '';
		if (file.size > 10 * 1024 * 1024) {
			coverUploadError = 'Cover image exceeds the 10 MB upload limit.';
			return;
		}
		coverUploading = true;
		try {
			const payload = new FormData();
			payload.append('file', file);
			const response = await fetch('/api/groups/cover', {
				method: 'POST',
				body: payload
			});
			const result = await response.json().catch(() => ({}));
			if (!response.ok || !result?.url) {
				throw new Error(result?.error || 'Unable to upload cover image.');
			}
			hiddenCoverUrl = result.url;
		} catch (uploadError) {
			coverUploadError = uploadError?.message || 'Unable to upload cover image.';
		} finally {
			coverUploading = false;
		}
	}

	function removeNewGroupCover() {
		coverUploadError = '';
		hiddenCoverUrl = '';
		hiddenCoverAlt = '';
	}

	let submitting = $state(false);
	let leaveConfirmOpen = $state(false);

	function serializeGroupDraftSnapshot() {
		return JSON.stringify({
			name,
			handle,
			tagline,
			description,
			hiddenCoverUrl,
			hiddenCoverAlt,
			city,
			stateRegion,
			country,
			websiteUrl,
			publicContactEmail,
			publicPhoneNumber,
			preferredContactMethod,
			howToJoinInstructions,
			socialLinkRows: socialLinkRows.map((row) => ({
				platform: row.platform,
				value: row.value
			})),
			selectedGroupTypeIds: [...selectedGroupTypeIds].sort(),
			selectedAudienceFocusIds: [...selectedAudienceFocusIds].sort(),
			selectedRidingDisciplineIds: [...selectedRidingDisciplineIds].sort(),
			selectedSkillLevelIds: [...selectedSkillLevelIds].sort(),
			duplicateOverrideConfirmed
		});
	}

	const initialDraftSnapshot = untrack(() => serializeGroupDraftSnapshot());
	const isDirty = $derived(
		Boolean(data.groupsNavUser?.id) && serializeGroupDraftSnapshot() !== initialDraftSnapshot
	);

	const unsavedNavigationGuard = createUnsavedNavigationGuard({
		isDirty: () => isDirty && !submitting,
		navigate: (target) => goto(target),
		onOpenChange: (open) => {
			leaveConfirmOpen = open;
		}
	});

	beforeNavigate((navigation) => {
		unsavedNavigationGuard.handleBeforeNavigate(navigation);
	});

	onMount(() => {
		/** @param {BeforeUnloadEvent} event */
		const warn = (event) => {
			if (!isDirty || submitting) return;
			event.preventDefault();
			event.returnValue = '';
		};
		const resetSubmitting = () => {
			submitting = false;
		};
		window.addEventListener('beforeunload', warn);
		window.addEventListener('pageshow', resetSubmitting);
		return () => {
			window.removeEventListener('beforeunload', warn);
			window.removeEventListener('pageshow', resetSubmitting);
		};
	});
</script>

<svelte:head>
	<title>Create Group · 3 Feet Please</title>
	<meta name="robots" content="noindex,nofollow" />
</svelte:head>

{#if !data.groupsNavUser?.id}
	<div class="mx-auto w-full max-w-4xl px-4 py-12 lg:py-20">
		<section
			class="bg-surface-950 border-surface-800 flex flex-col gap-6 border-t-[3px] p-6 sm:p-10"
		>
			<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
				Community directory
			</p>
			<h1
				class="text-surface-50! m-0 text-4xl leading-[0.92] font-black uppercase italic sm:text-6xl"
			>
				Sign in to add a cycling group
			</h1>
			<p class="text-surface-300 m-0 max-w-2xl text-lg leading-relaxed">
				Sign in or create an account to add a group to the directory.
			</p>
			<div class="flex flex-wrap gap-3">
				<button
					type="button"
					class="bg-primary-500 text-surface-950 hover:bg-surface-50 px-6 py-3 text-sm font-black uppercase transition"
					onclick={() => window.dispatchEvent(new Event('open-login'))}
				>
					Log in / Register
				</button>
				<a
					class="border-surface-600 text-surface-50 hover:border-primary-500 hover:text-primary-500 border-2 px-6 py-3 text-sm font-black uppercase transition"
					href="/groups"
				>
					Browse groups
				</a>
			</div>
		</section>
	</div>
{:else}
	<div class="text-surface-50 -m-4 flex flex-col overflow-hidden">
		<!-- HERO -->
		<header
			class="bg-primary-500 text-surface-950 grid lg:grid-cols-[minmax(0,1fr)_auto]"
			aria-labelledby="new-group-heading"
		>
			<div
				class="flex flex-col justify-between gap-6 px-6 pt-10 pb-12 sm:px-10 lg:px-14 lg:pt-14 lg:pb-16"
			>
				<p class="m-0 flex items-center gap-3 text-xs font-bold tracking-[0.22em] uppercase">
					<span class="bg-tertiary-500 h-3 w-3" aria-hidden="true"></span>
					<span>Community Directory</span>
				</p>
				<div class="flex flex-col gap-4">
					<h1
						id="new-group-heading"
						class="text-surface-950! m-0 text-[clamp(2.8rem,6.6vw,6rem)] leading-[0.86] font-black tracking-[-0.04em] text-balance uppercase italic"
					>
						Add a Cycling <span class="text-secondary-500">Group</span>
					</h1>
					<p class="m-0 max-w-2xl text-lg leading-snug font-medium sm:text-2xl">
						Share local bike clubs, teams, and advocacy orgs with the community.
					</p>
				</div>
			</div>

			<div
				class="bg-tertiary-500 text-surface-950 border-surface-950 hidden w-24 flex-col items-center justify-between border-l-[3px] py-6 lg:flex"
				aria-hidden="true"
			>
				<span class="text-2xl leading-none font-black italic">3FT</span>
				<span
					class="my-4 flex-1 self-stretch bg-[repeating-linear-gradient(180deg,currentColor_0_3px,transparent_3px_18px)] [mask-image:linear-gradient(90deg,#000_0_45%,transparent_45%)]"
				></span>
				<span class="text-2xl leading-none font-black italic">0</span>
			</div>
		</header>

		<form
			method="POST"
			class="flex flex-col"
			onsubmit={() => {
				submitting = true;
			}}
		>
			<!-- Derived non-text fields (geocoded coordinates, visible cover media, serialized visible social links) -->
			<input type="hidden" id="latitude" name="latitude" value={hiddenLat} />
			<input type="hidden" id="longitude" name="longitude" value={hiddenLng} />
			<input type="hidden" id="cover_photo_url" name="cover_photo_url" value={hiddenCoverUrl} />
			<input type="hidden" id="cover_photo_alt" name="cover_photo_alt" value={hiddenCoverAlt} />
			<input type="hidden" id="social_links" name="social_links" value={serializedSocialLinks} />
			<input
				type="hidden"
				name="allow_duplicate_override"
				value={needsDuplicateOverride && duplicateOverrideConfirmed ? '1' : '0'}
			/>

			{#if form?.error}
				<div
					role="alert"
					class="bg-tertiary-500 text-surface-950 border-surface-950 border-t-[3px] px-6 py-5 sm:px-10 lg:px-14"
				>
					<p class="m-0 text-sm font-black uppercase">{form.error}</p>
				</div>
			{/if}

			{#if needsDuplicateOverride}
				<section
					class="bg-tertiary-500 text-surface-950 border-surface-950 flex flex-col gap-4 border-t-[3px] px-6 py-8 sm:px-10 lg:px-14"
				>
					<h2 class="text-surface-950! m-0 text-2xl font-black uppercase italic">
						Possible Duplicates
					</h2>
					<p class="m-0 text-sm font-medium">
						These existing groups look similar. Confirm the override below only if this is a false
						positive or a separate chapter.
					</p>
					<ul class="border-surface-950 m-0 list-none border-t-2 p-0">
						{#each duplicateCandidates as candidate (candidate.slug)}
							<li class="border-surface-950 border-b py-3 text-sm">
								<div class="font-black uppercase">
									<a
										href={`/groups/${candidate.slug}`}
										target="_blank"
										rel="noreferrer"
										class="inline-flex items-center underline pointer-coarse:min-h-11 pointer-coarse:py-2"
									>
										{candidate.name}
									</a>
								</div>
								<div class="font-medium">
									{#if candidate.city}{candidate.city},{/if}
									{candidate.state_region} · {candidate.country}
								</div>
								{#if candidate.duplicate_reason}
									<div class="text-xs font-bold uppercase">Match: {candidate.duplicate_reason}</div>
								{/if}
							</li>
						{/each}
					</ul>
					<label
						class="bg-surface-950 text-surface-50 flex items-start gap-3 p-4 text-sm font-bold"
					>
						<input
							type="checkbox"
							class="checkbox mt-0.5"
							bind:checked={duplicateOverrideConfirmed}
						/>
						<span> I confirm this is a new group and want to continue creating it. </span>
					</label>
				</section>
			{/if}

			<!-- 01 · IDENTITY -->
			<section
				class="bg-surface-950 border-surface-800 flex flex-col gap-8 border-t-2 px-6 py-12 sm:px-10 lg:px-14"
				aria-labelledby="identity-heading"
			>
				<div class="flex items-start gap-4">
					<span
						class="text-tertiary-500 text-4xl leading-none font-black italic tabular-nums sm:text-5xl"
						aria-hidden="true"
					>
						01
					</span>
					<div class="flex flex-col gap-1">
						<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
							Who you are
						</p>
						<h2
							id="identity-heading"
							class="text-surface-50! m-0 text-3xl leading-[0.92] font-black tracking-[-0.03em] uppercase italic sm:text-4xl"
						>
							Identity
						</h2>
					</div>
				</div>

				<div class="grid grid-cols-1 gap-6">
					<div class="grid grid-cols-1 gap-6 md:grid-cols-2">
						<div class="flex flex-col gap-2">
							<label
								class="text-primary-500 text-xs font-bold tracking-[0.22em] uppercase"
								for="name"
							>
								Group Name <span class="text-tertiary-500">*</span>
							</label>
							<input
								id="name"
								name="name"
								class="input bg-surface-900 border-surface-700 text-surface-50 focus:border-primary-500"
								required
								bind:value={name}
								oninput={(e) => {
									if (!handleTouched) handle = slugify(/** @type {any} */ (e.target).value);
								}}
							/>
						</div>
						<div class="flex min-w-0 flex-col gap-2">
							<label
								class="text-primary-500 text-xs font-bold tracking-[0.22em] uppercase"
								for="handle"
							>
								Group URL
							</label>
							<input
								id="handle"
								name="slug"
								class="input bg-surface-900 border-surface-700 text-surface-50 focus:border-primary-500"
								bind:value={handle}
								oninput={(e) => {
									handleTouched = true;
									handle = slugify(/** @type {any} */ (e.target).value);
								}}
								autocomplete="off"
							/>
							<div class="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
								<p class="text-surface-300 m-0 min-w-0 flex-1 basis-40 text-xs break-all">
									/groups/<code class="break-all whitespace-normal">{handle || 'your-group'}</code>
								</p>
								{#if handleStatus === 'checking'}
									<span class="text-surface-300 shrink-0 text-xs font-bold uppercase"
										>Checking…</span
									>
								{:else if handleStatus === 'available'}
									<span class="text-primary-500 shrink-0 text-xs font-black uppercase"
										>✓ Available</span
									>
								{:else if handleStatus === 'taken'}
									<span class="text-tertiary-500 shrink-0 text-xs font-black uppercase"
										>✗ Already taken</span
									>
								{:else if handleStatus === 'invalid'}
									<span class="text-tertiary-500 shrink-0 text-xs font-bold uppercase"
										>Use 3+ letters/numbers</span
									>
								{/if}
							</div>
						</div>
					</div>
					<div class="flex flex-col gap-2">
						<label
							class="text-primary-500 text-xs font-bold tracking-[0.22em] uppercase"
							for="tagline"
						>
							Tagline
						</label>
						<input
							id="tagline"
							name="tagline"
							class="input bg-surface-900 border-surface-700 text-surface-50 focus:border-primary-500"
							placeholder="A short, punchy description of your group"
							bind:value={tagline}
						/>
					</div>
					<div class="flex flex-col gap-2">
						<label
							class="text-primary-500 text-xs font-bold tracking-[0.22em] uppercase"
							for="description"
						>
							Description
						</label>
						<textarea
							id="description"
							name="description"
							class="textarea bg-surface-900 border-surface-700 text-surface-50 focus:border-primary-500"
							rows="4"
							bind:value={description}></textarea>
					</div>
				</div>
			</section>

			<!-- 02 · COVER PHOTO -->
			<section
				class="bg-surface-950 border-surface-800 flex flex-col gap-6 border-t-[3px] px-6 py-12 sm:px-10 lg:px-14"
				aria-labelledby="cover-art-heading"
			>
				<div class="flex items-start gap-4">
					<span
						class="text-tertiary-500 text-4xl leading-none font-black italic tabular-nums sm:text-5xl"
						aria-hidden="true"
					>
						02
					</span>
					<div class="flex flex-col gap-1">
						<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
							Visuals
						</p>
						<h2
							id="cover-art-heading"
							class="text-surface-50! m-0 text-3xl leading-[0.92] font-black tracking-[-0.03em] uppercase italic sm:text-4xl"
						>
							Cover Photo
						</h2>
					</div>
				</div>
				<div>
					<CoverMediaField
						label="Group cover photo"
						description="Upload a banner photo directly, or open the studio to create an illustrated cover."
						helperNote="PNG, JPG, WebP, GIF, or AVIF · Max 10 MB · 16:9 recommended"
						accept="image/jpeg,image/png,image/webp,image/gif,image/avif"
						imageUrl={hiddenCoverUrl}
						bind:imageAlt={hiddenCoverAlt}
						showAltField={true}
						uploading={coverUploading}
						error={coverUploadError}
						target="group"
						studioHeading="Create group cover art"
						studioDescription="Build an illustrated banner from the group name, description, location, and community focus on this page."
						studioHelperText="Confirming artwork sets your draft cover and stores it with the group when you submit."
						buildContext={buildImageContext}
						onSelectFiles={uploadNewGroupCoverFiles}
						onRemove={removeNewGroupCover}
						onApplyArtwork={applyGeneratedGroupImage}
					/>
				</div>
			</section>

			<!-- 03 · LOCATION & 04 · CONTACT -->
			<div
				class="bg-surface-950 border-surface-800 grid border-t-2 [color-scheme:dark] lg:grid-cols-2"
			>
				<section
					class="lg:border-surface-800 flex flex-col gap-8 px-6 py-12 sm:px-10 lg:border-r lg:px-14"
					aria-labelledby="location-heading"
				>
					<div class="flex items-start gap-4">
						<span
							class="text-tertiary-500 text-4xl leading-none font-black italic tabular-nums sm:text-5xl"
							aria-hidden="true"
						>
							03
						</span>
						<div class="flex flex-col gap-1">
							<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
								Where you ride
							</p>
							<h2
								id="location-heading"
								class="text-surface-50! m-0 text-3xl leading-[0.92] font-black tracking-[-0.03em] uppercase italic sm:text-4xl"
							>
								Location
							</h2>
						</div>
					</div>

					<div class="grid grid-cols-1 gap-5">
						<div class="flex flex-col gap-2">
							<label
								class="text-primary-500 text-xs font-bold tracking-[0.22em] uppercase"
								for="city"
							>
								City
							</label>
							<input
								id="city"
								name="city"
								class="input bg-surface-900 border-surface-700 text-surface-50 focus:border-primary-500"
								placeholder="Leave blank if statewide"
								bind:value={city}
							/>
						</div>
						<div class="flex flex-col gap-2">
							<label
								class="text-primary-500 text-xs font-bold tracking-[0.22em] uppercase"
								for="state_region"
							>
								State / Region <span class="text-tertiary-500">*</span>
							</label>
							<input
								id="state_region"
								name="state_region"
								class="input bg-surface-900 border-surface-700 text-surface-50 focus:border-primary-500"
								required
								bind:value={stateRegion}
							/>
						</div>
						<div class="flex flex-col gap-2">
							<label
								class="text-primary-500 text-xs font-bold tracking-[0.22em] uppercase"
								for="country"
							>
								Country <span class="text-tertiary-500">*</span>
							</label>
							<select
								id="country"
								name="country"
								class="select bg-surface-900 border-surface-700 text-surface-50 focus:border-primary-500"
								required
								bind:value={country}
								onchange={() => {
									countryTouched = true;
								}}
							>
								<option value="US">United States</option>
								<option value="CA">Canada</option>
								<option value="MX">Mexico</option>
								<option value="GB">United Kingdom</option>
								<option value="AU">Australia</option>
								<option value="NZ">New Zealand</option>
								<option value="OTHER">Other</option>
							</select>
						</div>
					</div>
				</section>

				<section
					class="border-surface-800 flex flex-col gap-8 border-t-2 px-6 py-12 sm:px-10 lg:border-t-0 lg:px-14"
					aria-labelledby="contact-heading"
				>
					<div class="flex items-start gap-4">
						<span
							class="text-tertiary-500 text-4xl leading-none font-black italic tabular-nums sm:text-5xl"
							aria-hidden="true"
						>
							04
						</span>
						<div class="flex flex-col gap-1">
							<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
								How riders reach you
							</p>
							<h2
								id="contact-heading"
								class="text-surface-50! m-0 text-3xl leading-[0.92] font-black tracking-[-0.03em] uppercase italic sm:text-4xl"
							>
								Contact & Links
							</h2>
						</div>
					</div>

					<div class="grid grid-cols-1 gap-5 md:grid-cols-2">
						<div class="flex flex-col gap-2">
							<div class="flex items-center justify-between gap-2">
								<label
									class="text-primary-500 text-xs font-bold tracking-[0.22em] uppercase"
									for="website_url"
								>
									Website
								</label>
								{#if websiteUrl}
									<button
										type="button"
										class="border-surface-700 bg-surface-900 text-surface-300 hover:border-primary-500 hover:text-primary-500 inline-flex items-center justify-center rounded-none border px-3 py-1 text-xs font-bold tracking-[0.16em] uppercase transition pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:px-4"
										onclick={clearWebsite}
									>
										Clear
									</button>
								{/if}
							</div>
							<input
								id="website_url"
								name="website_url"
								bind:this={websiteInputEl}
								class="input bg-surface-900 border-surface-700 text-surface-50 focus:border-primary-500"
								placeholder="https://example.org"
								bind:value={websiteUrl}
							/>
						</div>
						<div class="flex flex-col gap-2">
							<label
								class="text-primary-500 text-xs font-bold tracking-[0.22em] uppercase"
								for="public_contact_email"
							>
								Public Email
							</label>
							<input
								id="public_contact_email"
								name="public_contact_email"
								class="input bg-surface-900 border-surface-700 text-surface-50 focus:border-primary-500"
								bind:value={publicContactEmail}
							/>
						</div>
						<div class="flex flex-col gap-2">
							<label
								class="text-primary-500 text-xs font-bold tracking-[0.22em] uppercase"
								for="public_phone_number"
							>
								Public Phone
							</label>
							<input
								id="public_phone_number"
								name="public_phone_number"
								class="input bg-surface-900 border-surface-700 text-surface-50 focus:border-primary-500"
								bind:value={publicPhoneNumber}
							/>
						</div>
						<div class="flex flex-col gap-2">
							<label
								class="text-primary-500 text-xs font-bold tracking-[0.22em] uppercase"
								for="preferred_contact_method_instructions"
							>
								Preferred Contact Method
							</label>
							<input
								id="preferred_contact_method_instructions"
								name="preferred_contact_method_instructions"
								class="input bg-surface-900 border-surface-700 text-surface-50 focus:border-primary-500"
								placeholder="Best way to reach you"
								bind:value={preferredContactMethod}
							/>
						</div>
						<div class="flex flex-col gap-2 md:col-span-2">
							<label
								class="text-primary-500 text-xs font-bold tracking-[0.22em] uppercase"
								for="how_to_join_instructions"
							>
								How to Join
							</label>
							<textarea
								id="how_to_join_instructions"
								name="how_to_join_instructions"
								class="textarea bg-surface-900 border-surface-700 text-surface-50 focus:border-primary-500"
								rows="3"
								bind:value={howToJoinInstructions}></textarea>
						</div>
					</div>

					<div class="border-surface-800 flex flex-col gap-4 border-t-2 pt-6">
						<div class="flex items-center justify-between gap-2">
							<h3
								id="social-links-heading"
								class="text-primary-500! m-0 text-xs font-black tracking-[0.22em] uppercase"
							>
								Social Links
							</h3>
							{#if aiPopulatedSocials}
								<span class="text-surface-300 text-xs font-bold tracking-[0.16em] uppercase">
									Populated by AI
								</span>
							{/if}
						</div>

						<div class="flex flex-col gap-3" data-social-links-list>
							{#each socialLinkRows as row (row.id)}
								<div
									class="flex flex-col items-stretch gap-2 sm:flex-row sm:items-center"
									data-social-row={row.platform}
								>
									{#if row.selectable}
										<select
											aria-label="Social link platform"
											class="select bg-surface-900 border-surface-700 text-surface-50 focus:border-primary-500 shrink-0 text-xs font-bold uppercase sm:w-32"
											bind:value={row.platform}
											onchange={() => clearSocialRowFromUndoPatch(row.id)}
										>
											{#each SOCIAL_PLATFORM_OPTIONS as option (option.key)}
												<option value={option.key}>{option.label}</option>
											{/each}
										</select>
									{:else}
										<label
											class="text-surface-300 shrink-0 text-xs font-bold tracking-[0.16em] uppercase sm:w-32"
											for={`social-link-${row.id}`}
										>
											{getSocialPlatformLabel(row.platform)}
										</label>
									{/if}
									<input
										id={`social-link-${row.id}`}
										type="text"
										class="input bg-surface-900 border-surface-700 text-surface-50 focus:border-primary-500 flex-1"
										placeholder={getSocialPlatformPlaceholder(row.platform)}
										aria-label={`${getSocialPlatformLabel(row.platform)} link`}
										bind:value={row.value}
									/>
									<button
										type="button"
										class="border-surface-700 bg-surface-900 text-surface-300 hover:border-tertiary-500 hover:text-tertiary-500 inline-flex items-center justify-center rounded-none border px-3 py-2 text-xs font-bold tracking-[0.14em] uppercase transition pointer-coarse:min-h-11 pointer-coarse:min-w-11"
										aria-label={`Remove ${getSocialPlatformLabel(row.platform)} link`}
										onclick={() => removeSocialLinkRow(row.id)}
									>
										Remove
									</button>
								</div>
							{/each}
						</div>

						{#if availableExtraPlatforms.length > 0}
							<button
								bind:this={addSocialLinkBtnEl}
								type="button"
								class="border-surface-700 text-surface-50 hover:border-primary-500 hover:text-primary-500 inline-flex items-center justify-center self-stretch rounded-none border px-4 py-2 text-xs font-bold tracking-[0.18em] uppercase transition sm:self-start pointer-coarse:min-h-11 pointer-coarse:min-w-11"
								onclick={addSocialLinkRow}
							>
								+ Add Social Link
							</button>
						{/if}
					</div>

					<div
						class="bg-surface-900 border-surface-800 border-t-primary-500 mt-auto flex flex-col border border-t-2"
						data-autofill-bar
					>
						{#if aiError}
							<p
								class="bg-tertiary-500 text-surface-950 m-0 px-4 py-2 text-xs font-bold"
								role="alert"
							>
								{aiError}
							</p>
						{/if}
						<div
							class="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
						>
							<p class="text-surface-300 m-0 text-sm">
								Pre-fill remaining details from your website or social links
							</p>
							<div class="flex shrink-0 items-center gap-3">
								{#if aiLoading}
									<Progress value={null} class="w-24" />
								{/if}
								<button
									type="button"
									class="bg-primary-500 text-surface-950 hover:bg-surface-50 inline-flex items-center justify-center px-4 py-2.5 text-xs font-black tracking-[0.16em] uppercase transition disabled:cursor-not-allowed disabled:opacity-50 pointer-coarse:min-h-11 {aiLoading
										? 'motion-safe:animate-pulse'
										: ''}"
									onclick={suggestFromAI}
									disabled={aiLoading || !hasAutofillSource}
								>
									{aiLoading ? 'Working…' : 'Autofill from Links'}
								</button>
							</div>
						</div>
						{#if aiSummary}
							<div
								class="border-surface-800 bg-surface-950 flex flex-col gap-2.5 border-t px-4 py-2.5 sm:flex-row sm:items-center sm:justify-between"
								data-autofill-status
							>
								<p class="text-surface-300 m-0 text-xs font-medium" role="status">
									{aiSummary}
								</p>
								{#if aiUndoPatch}
									<button
										type="button"
										class="border-primary-500 text-primary-500 hover:bg-primary-500 hover:text-surface-950 inline-flex shrink-0 items-center justify-center rounded-none border px-3 py-1.5 text-xs font-bold tracking-[0.16em] uppercase transition pointer-coarse:min-h-11 pointer-coarse:px-4"
										onclick={undoAutofill}
									>
										Undo autofill
									</button>
								{/if}
							</div>
						{/if}
					</div>
				</section>
			</div>

			<!-- 05 · CATEGORIES & TAGS -->
			<section
				class="bg-surface-950 border-surface-800 flex flex-col gap-8 border-t-2 px-6 py-12 sm:px-10 lg:px-14"
				aria-labelledby="categories-heading"
			>
				<div class="flex flex-wrap items-end justify-between gap-4">
					<div class="flex items-start gap-4">
						<span
							class="text-tertiary-500 text-4xl leading-none font-black italic tabular-nums sm:text-5xl"
							aria-hidden="true"
						>
							05
						</span>
						<div class="flex flex-col gap-1">
							<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
								Directory Filters
							</p>
							<h2
								id="categories-heading"
								class="text-surface-50! m-0 text-3xl leading-[0.92] font-black tracking-[-0.03em] uppercase italic sm:text-4xl"
							>
								Categories & Tags
							</h2>
						</div>
					</div>
					<p class="text-surface-300 m-0 text-xs font-bold tracking-wider uppercase">
						Select all that apply — you can update these later.
					</p>
				</div>

				<div
					class="border-surface-50 divide-surface-800 grid grid-cols-1 divide-y border-t-2 md:grid-cols-2 lg:grid-cols-4 lg:divide-x lg:divide-y-0"
				>
					<fieldset class="m-0 min-w-0 border-0 p-0">
						<legend
							class="text-primary-500 px-0 pt-6 pb-4 text-xs font-black tracking-[0.22em] uppercase lg:pr-6"
						>
							Group Types
						</legend>
						<div class="flex flex-col gap-2.5 pb-6 lg:pr-6 pointer-coarse:gap-1">
							{#each data.group_types as gt (gt.id)}
								<label
									class="hover:text-primary-500 flex cursor-pointer items-center gap-3 text-sm font-medium transition pointer-coarse:min-h-11 pointer-coarse:py-2"
								>
									<input
										type="checkbox"
										name="group_type_ids"
										value={String(gt.id)}
										class="checkbox shrink-0"
										bind:group={selectedGroupTypeIds}
										onchange={() => clearCategoryFromUndoPatch('group_types', String(gt.id))}
									/>
									<span>{gt.name}</span>
								</label>
							{/each}
						</div>
					</fieldset>

					<fieldset class="m-0 min-w-0 border-0 p-0">
						<legend
							class="text-primary-500 px-0 pt-6 pb-4 text-xs font-black tracking-[0.22em] uppercase lg:px-6"
						>
							Audience Focus
						</legend>
						<div class="flex flex-col gap-2.5 pb-6 lg:px-6 pointer-coarse:gap-1">
							{#each data.audience_focuses as af (af.id)}
								<label
									class="hover:text-primary-500 flex cursor-pointer items-center gap-3 text-sm font-medium transition pointer-coarse:min-h-11 pointer-coarse:py-2"
								>
									<input
										type="checkbox"
										name="audience_focus_ids"
										value={String(af.id)}
										class="checkbox shrink-0"
										bind:group={selectedAudienceFocusIds}
										onchange={() => clearCategoryFromUndoPatch('audience_focuses', String(af.id))}
									/>
									<span>{af.name}</span>
								</label>
							{/each}
						</div>
					</fieldset>

					<fieldset class="m-0 min-w-0 border-0 p-0">
						<legend
							class="text-primary-500 px-0 pt-6 pb-4 text-xs font-black tracking-[0.22em] uppercase lg:px-6"
						>
							Riding Disciplines
						</legend>
						<div class="flex flex-col gap-2.5 pb-6 lg:px-6 pointer-coarse:gap-1">
							{#each data.riding_disciplines as rd (rd.id)}
								<label
									class="hover:text-primary-500 flex cursor-pointer items-center gap-3 text-sm font-medium transition pointer-coarse:min-h-11 pointer-coarse:py-2"
								>
									<input
										type="checkbox"
										name="riding_discipline_ids"
										value={String(rd.id)}
										class="checkbox shrink-0"
										bind:group={selectedRidingDisciplineIds}
										onchange={() => clearCategoryFromUndoPatch('riding_disciplines', String(rd.id))}
									/>
									<span>{rd.name}</span>
								</label>
							{/each}
						</div>
					</fieldset>

					<fieldset class="m-0 min-w-0 border-0 p-0">
						<legend
							class="text-primary-500 px-0 pt-6 pb-4 text-xs font-black tracking-[0.22em] uppercase lg:pl-6"
						>
							Skill Levels
						</legend>
						<div class="flex flex-col gap-2.5 pb-6 lg:pl-6 pointer-coarse:gap-1">
							{#each data.skill_levels as sl (sl.id)}
								<label
									class="hover:text-primary-500 flex cursor-pointer items-center gap-3 text-sm font-medium transition pointer-coarse:min-h-11 pointer-coarse:py-2"
								>
									<input
										type="checkbox"
										name="skill_level_ids"
										value={String(sl.id)}
										class="checkbox shrink-0"
										bind:group={selectedSkillLevelIds}
										onchange={() => clearCategoryFromUndoPatch('skill_levels', String(sl.id))}
									/>
									<span>{sl.name}</span>
								</label>
							{/each}
						</div>
					</fieldset>
				</div>
			</section>

			<!-- SUBMIT BAR -->
			<div
				class="bg-tertiary-500 text-surface-950 border-surface-950 flex flex-wrap items-center justify-between gap-4 border-t-[3px] px-6 py-8 sm:px-10 lg:px-14"
			>
				<p class="m-0 text-lg font-black tracking-tight uppercase italic">
					Put your crew on the map.
				</p>
				<button
					class="bg-surface-950 text-primary-500 hover:bg-secondary-500 hover:text-surface-50 inline-flex items-center gap-3 px-8 py-4 text-base font-black tracking-wide uppercase transition disabled:opacity-50"
					disabled={coverUploading || (needsDuplicateOverride && !duplicateOverrideConfirmed)}
				>
					{needsDuplicateOverride ? 'Create Group Anyway →' : 'Create Group →'}
				</button>
			</div>
		</form>
	</div>
{/if}

<UnsavedNavigationDialog
	open={leaveConfirmOpen}
	title="Leave group creation?"
	description="You have unsaved group details. If you leave now, your draft will be lost."
	confirmLabel="Leave page"
	cancelLabel="Keep editing"
	onConfirm={unsavedNavigationGuard.confirmLeave}
	onCancel={unsavedNavigationGuard.cancelLeave}
/>
