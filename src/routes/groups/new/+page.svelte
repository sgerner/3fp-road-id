<script>
	/** @type {Record<string, any>} */
	let { data, form } = $props();
	import { Progress } from '@skeletonlabs/skeleton-svelte';
	import CoverMediaField from '#lib/components/ai/CoverMediaField.svelte';
	import { onMount, onDestroy } from 'svelte';
	import * as env from '$app/env/public';
	import { geocodeAddress } from '#lib/groups/geocoding';
	import { resolveTaxonomyCategoryIds } from '#lib/groups/taxonomyClassifier.js';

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
	 */
	function toValueSet(input) {
		if (Array.isArray(input)) return new Set(input.map((value) => String(value)));
		if (input == null || input === '') return new Set();
		return new Set([String(input)]);
	}

	const selectedGroupTypeIds = toValueSet(initialValues.group_type_ids);
	const selectedAudienceFocusIds = toValueSet(initialValues.audience_focus_ids);
	const selectedRidingDisciplineIds = toValueSet(initialValues.riding_discipline_ids);
	const selectedSkillLevelIds = toValueSet(initialValues.skill_level_ids);

	// Simple client-side slug preview
	/** @type {any} */
	let name = $state(initialValues.name || '');
	/** @type {any} */
	let handle = $state(initialValues.slug || '');
	/** @type {any} */
	let handleTouched = $state(Boolean(initialValues.slug));
	/** @type {any} */
	let handleStatus = $state(''); // '', 'checking', 'available', 'taken', 'invalid'
	/** @type {any} */
	let handleTimer;
	// Optional AI-assisted enrichment inputs
	const initialAiInstagram = String(initialValues.ai_instagram ?? initialValues.aiInstagram ?? '');
	const initialAiFacebook = String(initialValues.ai_facebook ?? initialValues.aiFacebook ?? '');
	const initialAiWebsite = String(initialValues.ai_website ?? initialValues.aiWebsite ?? '');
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
	/** @type {any} */
	let aiInstagram = $state(initialAiInstagram);
	/** @type {any} */
	let aiFacebook = $state(initialAiFacebook);
	/** @type {any} */
	let aiWebsite = $state(initialAiWebsite);
	/** @type {any} */
	let aiLoading = $state(false);
	/** @type {any} */
	let aiError = $state('');
	// Hidden values we will submit (extra AI fields not shown on this page)
	/** @type {any} */
	let hiddenSuggestedWebsite = $state(initialValues.suggested_website_url || '');
	/** @type {any} */
	let hiddenSocialLinks = $state(
		typeof initialValues.social_links === 'string'
			? initialValues.social_links
			: initialParsedSocialLinks
				? JSON.stringify(initialParsedSocialLinks)
				: ''
	); // JSON string
	/** @type {any} */
	let hiddenMembershipInfo = $state(initialValues.membership_info || '');
	/** @type {any} */
	let hiddenMeetingAddress = $state(initialValues.specific_meeting_point_address || '');
	/** @type {any} */
	let hiddenLat = $state(initialValues.latitude || '');
	/** @type {any} */
	let hiddenLng = $state(initialValues.longitude || '');
	/** @type {any} */
	let hiddenServiceArea = $state(initialValues.service_area_description || '');
	/** @type {any} */
	let hiddenSkills = $state(initialValues.skill_levels_description || '');
	/** @type {any} */
	let hiddenActivityFrequency = $state(initialValues.activity_frequency || '');
	/** @type {any} */
	let hiddenTypicalTime = $state(initialValues.typical_activity_day_time || '');
	/** @type {any} */
	let hiddenLogoUrl = $state(initialValues.logo_url || '');
	/** @type {any} */
	let hiddenCoverUrl = $state(initialValues.cover_photo_url || '');
	let hiddenCoverAlt = $state(
		String(initialValues.cover_photo_alt ?? initialParsedSocialLinks?.cover_photo_alt ?? '')
	);
	let coverUploading = $state(false);
	let coverUploadError = $state('');
	/** @type {any} */
	let formEl = $state();
	/**
	 * @param {any} id
	 * @param {any} value
	 */
	function applyLocationValue(id, value) {
		const v = value == null ? '' : `${value}`.trim();
		if (id === 'city') city = v;
		if (id === 'state_region') stateRegion = v;
		if (id === 'country') {
			const c = v || country;
			country = c ? c.toUpperCase() : '';
		}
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
		/** @type {any} */
		const execute = async () => {
			try {
				const coords = await fetchLatLngWithGeocoder(config.query, config.country);
				if (!coords) return;
				if (pendingGeocode?.key && pendingGeocode.key !== currentKey) return;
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
		if (!options.force && key === lastGeocodeKey) return;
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
	let city = $state(initialValues.city || '');
	/** @type {any} */
	let stateRegion = $state(initialValues.state_region || '');
	/** @type {any} */
	let country = $state(initialValues.country || 'US');
	/** @type {any} */
	let googleReady = $state(false);
	/** @type {any} */
	let pendingGeocode;
	let lastGeocodeKey = '';
	/** @type {any} */
	let geocodeTimeout;
	/** @type {any} */
	let geocoder;
	async function suggestFromAI() {
		aiError = '';
		aiLoading = true;
		try {
			const res = await fetch('/api/ai/enrich-group', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					instagram: aiInstagram.trim() || null,
					facebook: aiFacebook.trim() || null,
					website: aiWebsite.trim() || null,
					name
				})
			});
			if (!res.ok) {
				const t = await res.text();
				throw new Error(t || 'AI request failed');
			}
			const payload = await res.json();
			const f = payload.fields || {};
			/** @type {any} */
			const setVal = (id, v) => {
				if (v == null) return;
				const str = typeof v === 'string' ? v : `${v}`;
				const el = document.getElementById(id);
				if (
					el instanceof HTMLInputElement ||
					el instanceof HTMLTextAreaElement ||
					el instanceof HTMLSelectElement
				) {
					el.value = str;
				}
				applyLocationValue(id, str);
			};
			// Allow AI to suggest or correct the name
			if (f.name) {
				name = f.name;
				setVal('name', f.name);
				handleTouched = false; // allow slug to refresh from new name
			}
			setVal('tagline', f.tagline);
			setVal('description', f.description);
			setVal('website_url', f.website_url);
			setVal('public_contact_email', f.public_contact_email);
			setVal('public_phone_number', f.public_phone_number);
			setVal('preferred_contact_method_instructions', f.preferred_contact_method_instructions);
			setVal('how_to_join_instructions', f.how_to_join_instructions);
			setVal('city', f.city);
			setVal('state_region', f.state_region);
			if (f.country) {
				const sel = document.getElementById('country');
				if (sel instanceof HTMLSelectElement || sel instanceof HTMLInputElement) {
					sel.value = f.country;
				}
				applyLocationValue('country', f.country);
			}
			// Hidden fields not shown on this page
			hiddenSuggestedWebsite = f.website_url || hiddenSuggestedWebsite;
			hiddenMembershipInfo = f.membership_info || hiddenMembershipInfo;
			hiddenMeetingAddress = f.specific_meeting_point_address || hiddenMeetingAddress;
			hiddenLat = (f.latitude ?? '') + '';
			hiddenLng = (f.longitude ?? '') + '';
			hiddenServiceArea = f.service_area_description || hiddenServiceArea;
			hiddenSkills = f.skill_levels_description || hiddenSkills;
			hiddenActivityFrequency = f.activity_frequency || hiddenActivityFrequency;
			hiddenTypicalTime = f.typical_activity_day_time || hiddenTypicalTime;
			hiddenLogoUrl = f.logo_url || hiddenLogoUrl;
			hiddenCoverUrl = f.cover_photo_url || hiddenCoverUrl;
			if (f.social_links && typeof f.social_links === 'object') {
				try {
					hiddenSocialLinks = JSON.stringify(f.social_links);
				} catch {}
			}
			const cats = payload.categories || {};
			/**
			 * @param {'group_types' | 'audience_focuses' | 'riding_disciplines' | 'skill_levels'} facetKey
			 * @param {unknown[]} rawNames
			 * @param {Array<{ id: number | string; name?: string | null }>} catalogRows
			 * @param {string} inputName
			 */
			const applyCheckboxSelection = (facetKey, rawNames, catalogRows, inputName) => {
				const matchedIds = resolveTaxonomyCategoryIds(facetKey, rawNames || [], catalogRows || []);
				for (const id of matchedIds) {
					const box = document.querySelector(`input[name="${inputName}"][value="${id}"]`);
					if (box instanceof HTMLInputElement) box.checked = true;
				}
			};
			applyCheckboxSelection('group_types', cats.group_types, data.group_types, 'group_type_ids');
			applyCheckboxSelection(
				'audience_focuses',
				cats.audience_focuses,
				data.audience_focuses,
				'audience_focus_ids'
			);
			applyCheckboxSelection(
				'riding_disciplines',
				cats.riding_disciplines,
				data.riding_disciplines,
				'riding_discipline_ids'
			);
			applyCheckboxSelection(
				'skill_levels',
				cats.skill_levels,
				data.skill_levels,
				'skill_level_ids'
			);
		} catch (e) {
			aiError = e.message || 'Failed to fetch suggestions.';
		} finally {
			aiLoading = false;
		}
	}
	// Keep hidden fields in sync with user-provided AI inputs only after an AI input actually changes
	let lastSyncedAiInputs = `${initialAiInstagram}\u0000${initialAiFacebook}\u0000${initialAiWebsite}`;
	$effect(() => {
		if (!data.groupsNavUser?.id) return;
		const nextAiSnapshot = `${aiInstagram}\u0000${aiFacebook}\u0000${aiWebsite}`;
		if (nextAiSnapshot === lastSyncedAiInputs) return;
		lastSyncedAiInputs = nextAiSnapshot;
		// Suggested website falls back to AI Website field if visible Website is left blank
		hiddenSuggestedWebsite = (aiWebsite || '').trim();
		/** @type {Record<string, any>} */
		let preservedSocials = {};
		if (hiddenSocialLinks) {
			try {
				const parsed = JSON.parse(hiddenSocialLinks);
				if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
					preservedSocials = { ...parsed };
				}
			} catch {
				preservedSocials = {};
			}
		}
		delete preservedSocials.instagram;
		delete preservedSocials.facebook;
		delete preservedSocials.website;
		delete preservedSocials.cover_photo_alt;
		/** @type {any} */
		const socials = { ...preservedSocials };
		if ((aiInstagram || '').trim())
			socials.instagram = `https://www.instagram.com/${aiInstagram.replace(/^@/, '').trim()}`;
		if ((aiFacebook || '').trim()) socials.facebook = aiFacebook.trim();
		// If user provides direct website here, also reflect in social_links for completeness
		if ((aiWebsite || '').trim()) socials.website = (aiWebsite || '').trim();
		try {
			hiddenSocialLinks = Object.keys(socials).length ? JSON.stringify(socials) : '';
		} catch {
			hiddenSocialLinks = '';
		}
	});
	$effect(() => {
		if (!data.groupsNavUser?.id) return;
		const aiAddress = (hiddenMeetingAddress || '').trim();
		const cityPart = (city || '').trim();
		const statePart = (stateRegion || '').trim();
		const countryPart = (country || '').trim().toUpperCase();
		/** @type {any} */
		const manualParts = [];
		if (cityPart) manualParts.push(cityPart);
		if (statePart) manualParts.push(statePart);
		if (manualParts.length && countryPart && countryPart !== 'OTHER') manualParts.push(countryPart);
		const manualQuery = manualParts.join(', ');
		const query = aiAddress || manualQuery;
		if (!query) return;
		const countryForRequest = countryPart && countryPart !== 'OTHER' ? countryPart : '';
		scheduleGeocode(query, countryForRequest, { immediate: Boolean(aiAddress) });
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
		/** @param {string} id */
		const read = (id) => {
			const el = document.getElementById(id);
			return el instanceof HTMLInputElement ? el.value.trim() : '';
		};
		city = read('city');
		stateRegion = read('state_region');
		const countryEl = document.getElementById('country');
		if (countryEl instanceof HTMLSelectElement || countryEl instanceof HTMLInputElement) {
			country = (countryEl.value || country).trim().toUpperCase() || country;
		}
		loadGooglePlaces();
	});
	onDestroy(() => {
		if (geocodeTimeout) clearTimeout(geocodeTimeout);
		if (typeof window !== 'undefined' && window.initGroupsNewPlaces === initGooglePlaces) {
			delete window.initGroupsNewPlaces;
		}
	});

	function buildImageContext() {
		const formData = new FormData(formEl);
		const selectedAudience = Array.from(
			formEl?.querySelectorAll?.('input[name="audience_focus_ids"]:checked') ?? []
		)
			.map((input) => {
				const id = Number(input.value);
				return data.audience_focuses.find((item) => item.id === id)?.name || '';
			})
			.filter(Boolean);
		const selectedDisciplines = Array.from(
			formEl?.querySelectorAll?.('input[name="riding_discipline_ids"]:checked') ?? []
		)
			.map((input) => {
				const id = Number(input.value);
				return data.riding_disciplines.find((item) => item.id === id)?.name || '';
			})
			.filter(Boolean);

		return {
			name: formData.get('name')?.toString().trim() || name,
			tagline: formData.get('tagline')?.toString().trim() || '',
			description: formData.get('description')?.toString().trim() || '',
			location: [formData.get('city'), formData.get('state_region'), formData.get('country')]
				.map((value) => (value == null ? '' : String(value).trim()))
				.filter(Boolean)
				.join(', '),
			serviceArea: hiddenServiceArea,
			activityFrequency: hiddenActivityFrequency,
			typicalTime: hiddenTypicalTime,
			ridingDisciplines: selectedDisciplines,
			audienceFocuses: selectedAudience,
			howToJoin: formData.get('how_to_join_instructions')?.toString().trim() || ''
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
{/if}

<div hidden={!data.groupsNavUser?.id} class="text-surface-50 -m-4 flex flex-col overflow-hidden">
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

	<form method="POST" class="flex flex-col" bind:this={formEl}>
		<!-- OPTIONAL AI ASSIST -->
		<section
			class="bg-secondary-500 text-surface-50 border-surface-950 flex flex-col gap-6 border-t-[3px] px-6 py-10 sm:px-10 lg:px-14 lg:py-12"
			aria-labelledby="ai-autofill-heading"
		>
			<div class="flex flex-wrap items-end justify-between gap-4">
				<div class="flex flex-col gap-2">
					<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
						Fast Track · Optional
					</p>
					<h2
						id="ai-autofill-heading"
						class="text-surface-50! m-0 text-3xl leading-[0.92] font-black tracking-[-0.03em] uppercase italic sm:text-4xl"
					>
						Optional: AI Autofill
					</h2>
					<p class="m-0 max-w-2xl text-sm leading-relaxed opacity-90">
						Give us your Instagram, Facebook group name, or website and we'll pre-fill the form.
						Nothing is saved until you submit.
					</p>
				</div>
			</div>

			<div class="grid grid-cols-1 gap-4 md:grid-cols-3">
				<div class="flex flex-col gap-1.5">
					<label
						class="text-primary-500 text-xs font-bold tracking-[0.22em] uppercase"
						for="aiInstagram"
					>
						Instagram Username
					</label>
					<input
						id="aiInstagram"
						name="ai_instagram"
						class="input bg-surface-950 border-surface-50 text-surface-50"
						bind:value={aiInstagram}
						placeholder="e.g. bikeclub"
					/>
				</div>
				<div class="flex flex-col gap-1.5">
					<label
						class="text-primary-500 text-xs font-bold tracking-[0.22em] uppercase"
						for="aiFacebook"
					>
						Facebook Group Name
					</label>
					<input
						id="aiFacebook"
						name="ai_facebook"
						class="input bg-surface-950 border-surface-50 text-surface-50"
						bind:value={aiFacebook}
						placeholder="e.g. mybikegroup"
					/>
				</div>
				<div class="flex flex-col gap-1.5">
					<label
						class="text-primary-500 text-xs font-bold tracking-[0.22em] uppercase"
						for="aiWebsite"
					>
						Website
					</label>
					<input
						id="aiWebsite"
						name="ai_website"
						class="input bg-surface-950 border-surface-50 text-surface-50"
						bind:value={aiWebsite}
						placeholder="https://example.org"
					/>
				</div>
			</div>

			{#if aiError}
				<p class="bg-tertiary-500 text-surface-950 m-0 px-4 py-2 text-sm font-bold">{aiError}</p>
			{/if}

			<div class="flex flex-wrap items-center justify-end gap-4">
				{#if aiLoading}
					<Progress value={null} class="w-32" />
				{/if}
				<button
					class="bg-primary-500 text-surface-950 hover:bg-surface-50 inline-flex items-center gap-2 px-7 py-3.5 text-sm font-black tracking-wide uppercase transition {aiLoading
						? 'animate-pulse'
						: ''}"
					type="button"
					onclick={suggestFromAI}
					disabled={aiLoading}
				>
					{aiLoading ? 'Working…' : '✨ Autofill'}
				</button>
			</div>
		</section>

		<!-- Hidden AI-suggested fields -->
		<input type="hidden" name="suggested_website_url" value={hiddenSuggestedWebsite} />
		<input type="hidden" id="membership_info" name="membership_info" value={hiddenMembershipInfo} />
		<input
			type="hidden"
			id="specific_meeting_point_address"
			name="specific_meeting_point_address"
			value={hiddenMeetingAddress}
		/>
		<input type="hidden" id="latitude" name="latitude" value={hiddenLat} />
		<input type="hidden" id="longitude" name="longitude" value={hiddenLng} />
		<input
			type="hidden"
			id="service_area_description"
			name="service_area_description"
			value={hiddenServiceArea}
		/>
		<input
			type="hidden"
			id="activity_frequency"
			name="activity_frequency"
			value={hiddenActivityFrequency}
		/>
		<input
			type="hidden"
			id="typical_activity_day_time"
			name="typical_activity_day_time"
			value={hiddenTypicalTime}
		/>
		<input type="hidden" id="logo_url" name="logo_url" value={hiddenLogoUrl} />
		<input type="hidden" id="cover_photo_url" name="cover_photo_url" value={hiddenCoverUrl} />
		<input type="hidden" id="cover_photo_alt" name="cover_photo_alt" value={hiddenCoverAlt} />
		<input type="hidden" id="social_links" name="social_links" value={hiddenSocialLinks} />
		<input
			type="hidden"
			name="allow_duplicate_override"
			value={needsDuplicateOverride && duplicateOverrideConfirmed ? '1' : '0'}
		/>

		{#if form?.error}
			<div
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
									class="underline"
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
				<label class="bg-surface-950 text-surface-50 flex items-start gap-3 p-4 text-sm font-bold">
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
					<div class="flex flex-col gap-2">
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
						<div class="flex items-center justify-between">
							<p class="text-surface-300 m-0 text-xs">
								/groups/<code>{handle || 'your-group'}</code>
							</p>
							{#if handleStatus === 'checking'}
								<span class="text-surface-300 text-xs font-bold uppercase">Checking…</span>
							{:else if handleStatus === 'available'}
								<span class="text-primary-500 text-xs font-black uppercase">✓ Available</span>
							{:else if handleStatus === 'taken'}
								<span class="text-tertiary-500 text-xs font-black uppercase">✗ Already taken</span>
							{:else if handleStatus === 'invalid'}
								<span class="text-tertiary-500 text-xs font-bold uppercase"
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
						value={initialValues.tagline || ''}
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
						rows="4">{initialValues.description || ''}</textarea
					>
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
					<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">Visuals</p>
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
		<div class="bg-surface-950 border-surface-800 grid border-t-2 lg:grid-cols-2">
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
							Contact
						</h2>
					</div>
				</div>

				<div class="grid grid-cols-1 gap-5 md:grid-cols-2">
					<div class="flex flex-col gap-2">
						<label
							class="text-primary-500 text-xs font-bold tracking-[0.22em] uppercase"
							for="website_url"
						>
							Website
						</label>
						<input
							id="website_url"
							name="website_url"
							class="input bg-surface-900 border-surface-700 text-surface-50 focus:border-primary-500"
							placeholder="https://example.org"
							value={initialValues.website_url || ''}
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
							value={initialValues.public_contact_email || ''}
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
							value={initialValues.public_phone_number || ''}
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
							value={initialValues.preferred_contact_method_instructions || ''}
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
							rows="3">{initialValues.how_to_join_instructions || ''}</textarea
						>
					</div>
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
					<div class="flex flex-col gap-2.5 pb-6 lg:pr-6">
						{#each data.group_types as gt (gt.id)}
							<label
								class="hover:text-primary-500 flex cursor-pointer items-center gap-3 text-sm font-medium transition"
							>
								<input
									type="checkbox"
									name="group_type_ids"
									value={gt.id}
									class="checkbox"
									checked={selectedGroupTypeIds.has(String(gt.id))}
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
					<div class="flex flex-col gap-2.5 pb-6 lg:px-6">
						{#each data.audience_focuses as af (af.id)}
							<label
								class="hover:text-primary-500 flex cursor-pointer items-center gap-3 text-sm font-medium transition"
							>
								<input
									type="checkbox"
									name="audience_focus_ids"
									value={af.id}
									class="checkbox"
									checked={selectedAudienceFocusIds.has(String(af.id))}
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
					<div class="flex flex-col gap-2.5 pb-6 lg:px-6">
						{#each data.riding_disciplines as rd (rd.id)}
							<label
								class="hover:text-primary-500 flex cursor-pointer items-center gap-3 text-sm font-medium transition"
							>
								<input
									type="checkbox"
									name="riding_discipline_ids"
									value={rd.id}
									class="checkbox"
									checked={selectedRidingDisciplineIds.has(String(rd.id))}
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
					<div class="flex flex-col gap-2.5 pb-6 lg:pl-6">
						{#each data.skill_levels as sl (sl.id)}
							<label
								class="hover:text-primary-500 flex cursor-pointer items-center gap-3 text-sm font-medium transition"
							>
								<input
									type="checkbox"
									name="skill_level_ids"
									value={sl.id}
									class="checkbox"
									checked={selectedSkillLevelIds.has(String(sl.id))}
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
