<script>
	import { onMount, tick, untrack } from 'svelte';
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import IconArrowRight from '@lucide/svelte/icons/arrow-right';
	import IconChevronDown from '@lucide/svelte/icons/chevron-down';
	import IconHeart from '@lucide/svelte/icons/heart';
	import IconHeartHandshake from '@lucide/svelte/icons/heart-handshake';
	import BrandInstagram from '#lib/icons/BrandInstagram.svelte';
	import IconMapPin from '@lucide/svelte/icons/map-pin';
	import IconNewspaper from '@lucide/svelte/icons/newspaper';
	import IconUsers from '@lucide/svelte/icons/users';
	import IconImage from '@lucide/svelte/icons/image';
	import IconHelpCircle from '@lucide/svelte/icons/circle-question-mark';
	import IconCalendar from '@lucide/svelte/icons/calendar';
	import IconExternalLink from '@lucide/svelte/icons/external-link';
	import IconSearch from '@lucide/svelte/icons/search';
	import IconShieldCheck from '@lucide/svelte/icons/shield-check';
	import AutoLinkText from '#lib/components/ui/AutoLinkText.svelte';
	import MicrositeGalleryLightbox from '#lib/components/microsites/MicrositeGalleryLightbox.svelte';
	import { MAIN_ORG_EIN, isFlagshipGroupSlug } from '#lib/donations/constants';
	import { buildInstagramPostLabel } from '#lib/groups/cardLinkLabels.js';
	import {
		CONTACT_ICON_MAP,
		CONTACT_LABELS,
		formatContactValue,
		resolveGroupCoverAlt
	} from '#lib/groups/contactLinks';
	import { optimizedImageUrl, watchImageError } from '#lib/media/optimized';
	import { sanitizeStorageMediaUrl } from '#lib/media/storageUrls.js';
	import { LAZY_IMAGE_PLACEHOLDER, lazyImage } from '#lib/media/lazyImage';
	import { getGroupSiteBlockTone } from '#lib/microsites/blocks';
	import {
		deriveMicrositeCapabilities,
		isSamePageReloadHref,
		resolveMicrositeAction
	} from '#lib/microsites/capabilities';
	import { buildRideWidgetSearchParams } from '#lib/rides/widgetConfig';
	import {
		inferTbagSourceMediaPage,
		tbagSourceMediaKey
	} from '#lib/microsites/tempeBicycleActionGroup';
	import { focusScrollTarget } from '#lib/client/focusTarget.js';
	import { buildShallowReplaceGotoOptions } from '#lib/client/navigationCore.js';
	import {
		THREE_FEET_LAWS,
		THREE_FEET_LAWS_LAST_REVIEWED,
		THREE_FEET_LAWS_SOURCE_FILE,
		THREE_FEET_LAW_STATUS_LABELS,
		applyLawDirectoryUrlState,
		filterAndRankThreeFeetLaws,
		parseLawDirectoryUrlState
	} from '#lib/microsites/laws';
	import { slide } from 'svelte/transition';
	/** @type {Record<string, any>} */
	let { data } = $props();
	/** @type {any} */
	const site = $derived(data.site);
	/** @type {any} */
	const capabilities = $derived(deriveMicrositeCapabilities(site));
	/** @type {any} */
	const contactLinks = $derived(capabilities.contactLinks);
	/** @type {any} */
	const group = $derived(site.group);
	const heroCoverAlt = $derived(resolveGroupCoverAlt(group, group?.name || 'Cycling Group'));
	/** @type {any} */
	const groupWebsiteUrl = $derived(capabilities.externalWebsiteUrl || '');
	/** @type {any} */
	const config = $derived(site.siteConfig);
	/** @type {string | null} */
	const sanitizedCoverPhotoUrl = $derived(sanitizeStorageMediaUrl(group?.cover_photo_url));
	/** @type {string | null} */
	const sanitizedLogoUrl = $derived(sanitizeStorageMediaUrl(group?.logo_url));
	/** @type {Record<string, boolean>} */
	let failedHeroImageUrls = $state({});
	/** @param {string} url */
	function markHeroImageFailed(url) {
		if (!url || failedHeroImageUrls[url]) return;
		failedHeroImageUrls = { ...failedHeroImageUrls, [url]: true };
	}
	/** @type {any} */
	const heroImageHref = $derived(
		optimizedImageUrl(sanitizedCoverPhotoUrl, { width: 1600, quality: 58 })
	);
	/** @type {any} */
	const heroImageSrcSet = $derived(
		sanitizedCoverPhotoUrl
			? `${optimizedImageUrl(sanitizedCoverPhotoUrl, { width: 480, quality: 46 })} 480w, ${optimizedImageUrl(sanitizedCoverPhotoUrl, { width: 800, quality: 50 })} 800w, ${heroImageHref} 1600w`
			: ''
	);
	/** @type {any} */
	const heroImageMobileSrcSet = $derived(
		sanitizedCoverPhotoUrl
			? `${optimizedImageUrl(sanitizedCoverPhotoUrl, { width: 480, quality: 46 })} 480w, ${optimizedImageUrl(sanitizedCoverPhotoUrl, { width: 640, quality: 50 })} 640w`
			: ''
	);
	/** @type {any} */
	const heroImageSmallSrcSet = $derived(
		sanitizedCoverPhotoUrl
			? `${optimizedImageUrl(sanitizedCoverPhotoUrl, { width: 320, quality: 40 })} 320w`
			: ''
	);
	/** @type {any} */
	const logoImageHref = $derived(optimizedImageUrl(sanitizedLogoUrl, { width: 128, quality: 58 }));
	const showHeroCover = $derived(
		Boolean(sanitizedCoverPhotoUrl && heroImageHref && !failedHeroImageUrls[heroImageHref])
	);
	const showHeroLogo = $derived(
		Boolean(sanitizedLogoUrl && logoImageHref && !failedHeroImageUrls[logoImageHref])
	);
	const groupMonogramInitial = $derived((group?.name || 'G').trim().slice(0, 1));
	/** @type {any} */
	const currentPage = $derived(
		data.currentPage || config?.site_pages?.find((page) => page.is_home) || config?.site_pages?.[0]
	);
	/** @type {any} */
	const pageBlocks = $derived(currentPage?.blocks || config?.page_blocks || []);
	/** @type {any} */
	const heroBlock = $derived(pageBlocks.find((block) => block.type === 'hero') || null);
	/** @type {any} */
	const isAdvocacySite = $derived(isFlagshipGroupSlug(group?.slug));
	/** @type {any} */
	const isFlagshipGroup = $derived(isFlagshipGroupSlug(group?.slug));
	/** @type {any} */
	const isTbagSite = $derived(config?.site_variant === 'tbag');
	/** @type {any} */
	const heroTitle = $derived(
		heroBlock?.title ||
			(currentPage?.is_home ? config?.site_title : currentPage?.title || config?.site_title)
	);
	/** @type {any} */
	const heroTagline = $derived(
		currentPage?.is_home ? config?.site_tagline : currentPage?.description || config?.site_tagline
	);
	/** @type {any} */
	const heroStyle = $derived(config?.hero_style || 'immersive');
	/** @type {any} */
	const panelStyle = $derived(config?.panel_style || 'glass');
	/** @type {any} */
	const panelTone = $derived(config?.panel_tone || 'surface');
	/** @type {any} */
	const pageStyleClass = $derived(`hero-mode-${heroStyle} panel-${panelStyle} tone-${panelTone}`);
	/** @type {any} */
	const taxonomy = $derived(site.taxonomy || { audiences: [], disciplines: [], skills: [] });
	/** @type {any} */
	const basePath = $derived(site.basePath || '');
	/** @type {any} */
	const galleryHref = $derived(basePath ? `${basePath}/gallery` : '/gallery');
	/** @type {any} */
	const showNotice = $derived(Boolean(site.announcementIsActive && config.microsite_notice));
	/** @type {any} */
	const hasNewRiderNote = $derived(Boolean((config?.new_rider_note || '').trim()));
	/** @type {any} */
	const location = $derived([group?.city, group?.state_region].filter(Boolean).join(', ') || null);
	/** @type {any} */
	const mapsHref = $derived.by(() => {
		const lat = Number(group?.latitude);
		const lng = Number(group?.longitude);
		if (!Number.isFinite(lat) || !Number.isFinite(lng)) return '';
		return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${lat},${lng}`)}`;
	});
	const donateAmountPresets = [10, 25, 50, 100];
	/** @type {any} */
	let donateAmount = $state(25);
	/** @type {any} */
	let signupFirstName = $state('');
	/** @type {any} */
	let signupEmail = $state('');
	/** @type {any} */
	let signupConsent = $state(false);
	/** @type {any} */
	let signupState = $state('idle');
	/** @type {any} */
	let signupMessage = $state('');
	/** @type {any} */
	let signupCompany = $state('');
	/**
	 * @param {any} event
	 */
	async function subscribeToGroupEmails(event) {
		event.preventDefault();
		if (signupState === 'submitting') return;
		signupState = 'submitting';
		signupMessage = '';
		try {
			const response = await fetch(
				`/api/groups/${encodeURIComponent(group.slug)}/email/subscribe`,
				{
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({
						first_name: signupFirstName,
						email: signupEmail,
						consent: signupConsent,
						company: signupCompany
					})
				}
			);
			const payload = await response.json().catch(() => ({}));
			if (!response.ok) throw new Error(payload.error || 'Unable to sign up.');
			signupState = 'success';
			signupMessage = payload.message || "You're signed up.";
			signupEmail = '';
			signupConsent = false;
		} catch (error) {
			signupState = 'error';
			signupMessage = error?.message || 'Unable to sign up. Please try again.';
		}
	}
	// Lightbox state
	/** @type {any} */
	let lightboxStartIndex = $state(0);
	/** @type {any} */
	let lightboxItems = $state([]);
	// The regular gallery remains a small site-wide preview. Imported resource
	// pages can opt into their own source collection through gallery_source_page.
	/** @type {any} */
	const galleryImages = $derived(site.photoBucket?.image_assets || []);
	/**
	 * @param {any} block
	 */
	function galleryImagesForBlock(block) {
		const sourcePage = String(block?.gallery_source_page || '')
			.trim()
			.toLowerCase();
		const seen = new Set();
		return galleryImages
			.filter((asset) => {
				const metadataPage = String(asset?.metadata?.source_page || '')
					.trim()
					.toLowerCase();
				const matchesPage =
					!sourcePage ||
					metadataPage === sourcePage ||
					inferTbagSourceMediaPage(asset?.metadata?.source_url || asset?.href) === sourcePage;
				if (!matchesPage) return false;
				const sourceKey = tbagSourceMediaKey(asset?.metadata?.source_url || asset?.href);
				const key = sourceKey || asset?.id || asset?.href;
				if (seen.has(key)) return false;
				seen.add(key);
				return true;
			})
			.slice(0, sourcePage ? 12 : 3);
	}
	// Instagram posts
	/** @type {any} */
	let deferredInstagramPosts = $state([]);
	/** @type {any} */
	const instagramPosts = $derived(
		(site.instagramPosts?.length ? site.instagramPosts : deferredInstagramPosts).slice(0, 3)
	);
	/** @type {any} */
	const hasInstagramPosts = $derived(instagramPosts.length > 0);

	onMount(() => {
		if (site.instagramPosts?.length || !pageBlocks.some((block) => block.type === 'gallery')) {
			return;
		}

		let cancelled = false;
		let started = false;
		/** @type {any} */
		let observer;
		/** @type {any} */
		let idleHandle;
		/** @type {any} */
		let timeoutHandle;
		/** @type {any} */
		const loadDeferredInstagram = async () => {
			if (started) return;
			started = true;
			try {
				const response = await fetch(
					`/api/groups/${encodeURIComponent(group.slug)}/site/instagram`
				);
				const payload = await response.json().catch(() => ({}));
				if (!cancelled && response.ok) {
					deferredInstagramPosts = payload.data?.instagramPosts || [];
				}
			} catch {
				// Social content is optional; the page remains complete without it.
			}
		};

		/** @type {any} */
		const startWhenGalleryIsNear = () => {
			if ('requestIdleCallback' in window) {
				idleHandle = window.requestIdleCallback(loadDeferredInstagram, { timeout: 1200 });
			} else {
				timeoutHandle = /** @type {any} */ (window).setTimeout(loadDeferredInstagram, 0);
			}
		};
		const galleryTarget = document.querySelector('[data-site-block-type="gallery"]');
		if ('IntersectionObserver' in window && galleryTarget) {
			observer = new IntersectionObserver(
				(entries) => {
					if (!entries.some((entry) => entry.isIntersecting)) return;
					observer?.disconnect();
					startWhenGalleryIsNear();
				},
				{ rootMargin: '600px 0px' }
			);
			observer.observe(galleryTarget);
		} else {
			timeoutHandle = window.setTimeout(loadDeferredInstagram, 4000);
		}

		return () => {
			cancelled = true;
			observer?.disconnect();
			if (idleHandle !== undefined) window.cancelIdleCallback?.(idleHandle);
			if (timeoutHandle !== undefined) window.clearTimeout(timeoutHandle);
		};
	});
	// Sponsor items
	/** @type {any} */
	const sponsorItems = $derived.by(() => {
		if (Array.isArray(config?.sponsor_items) && config.sponsor_items.length) {
			return config.sponsor_items
				.map((item) => ({
					name: String(item?.name || '').trim(),
					text: String(item?.text || '').trim(),
					logo: String(item?.logo || '').trim(),
					url: String(item?.url || '').trim()
				}))
				.filter((item) => item.name || item.text || item.logo || item.url);
		}
		if (Array.isArray(config?.sponsor_links) && config.sponsor_links.length) {
			return config.sponsor_links
				.map((url) => String(url || '').trim())
				.filter(Boolean)
				.map((url) => ({ name: '', text: '', logo: '', url }));
		}
		return [];
	});
	// Ride widget
	/** @type {any} */
	const rideWidgetFramePath = $derived.by(() => {
		if (!capabilities.hasRideWidget) return '';
		const baseConfig = { ...(config?.ride_widget_config || {}) };
		if ((config?.ride_widget_host_scope || 'group_only') === 'group_only') {
			baseConfig.organizationSlug = group?.slug || '';
		}
		const params = buildRideWidgetSearchParams(baseConfig);
		params.set('host_scope', config?.ride_widget_host_scope || 'group_only');
		if (
			config?.ride_widget_host_scope === 'selected_groups' &&
			Array.isArray(config?.ride_widget_group_ids) &&
			config.ride_widget_group_ids.length
		) {
			params.set('group_ids', config.ride_widget_group_ids.join(','));
		}
		const query = params.toString();
		return query ? `/ride/widget/frame?${query}` : '/ride/widget/frame';
	});
	// FAQ state
	/** @type {any} */
	let faqOpen = $state(0);
	/**
	 * @param {any} id
	 */
	function toggleFaq(id) {
		faqOpen = faqOpen === id ? 0 : id;
	}
	// Sponsor logo tone detection
	/** @type {any} */
	let sponsorLogoFrameMode = $state({});
	/**
	 * @param {any} event
	 * @param {any} index
	 */
	function detectSponsorLogoTone(event, index) {
		const img = event.target;
		if (!img?.naturalWidth) return;
		const canvas = document.createElement('canvas');
		const ctx = canvas.getContext('2d');
		if (!ctx) return;
		canvas.width = 1;
		canvas.height = 1;
		try {
			ctx.drawImage(img, 0, 0, 1, 1);
			const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
			const brightness = (r * 0.299 + g * 0.587 + b * 0.114) / 255;
			sponsorLogoFrameMode = {
				...sponsorLogoFrameMode,
				[index]: brightness > 0.5 ? 'light' : 'dark'
			};
		} catch {
			sponsorLogoFrameMode = { ...sponsorLogoFrameMode, [index]: 'auto' };
		}
	}
	// Combined events (rides + volunteer + news)
	/** @type {any} */
	const upcomingEvents = $derived.by(() => {
		/** @type {any} */
		const events = [];
		if (site.rides?.length) {
			events.push(...site.rides.slice(0, 3).map((r) => ({ ...r, type: 'ride' })));
		}
		if (site.volunteerEvents?.length) {
			events.push(...site.volunteerEvents.slice(0, 2).map((v) => ({ ...v, type: 'volunteer' })));
		}
		if (site.newsPosts?.length) {
			events.push(...site.newsPosts.slice(0, 2).map((n) => ({ ...n, type: 'news' })));
		}
		return events.slice(0, 5);
	});
	/** @type {any} */
	const hasEvents = $derived(upcomingEvents.length > 0);
	/** @type {any} */
	const hasRides = $derived(site.rides?.length > 0);
	/** @type {any} */
	const hasVolunteer = $derived(site.volunteerEvents?.length > 0);
	/** @type {any} */
	const hasNews = $derived(site.newsPosts?.length > 0);
	const initialLawsUrlState = untrack(() =>
		parseLawDirectoryUrlState(page.url?.searchParams, page.url?.hash || '', THREE_FEET_LAWS)
	);
	/**
	 * @param {{ query?: string, filter?: string, expandedSlug?: string }} state
	 */
	function computeDefaultOpenLawSlugs({ query = '', filter = 'all', expandedSlug = '' } = {}) {
		const matches = filterAndRankThreeFeetLaws(THREE_FEET_LAWS, { query, filter });
		if (matches.length === 1) return [matches[0].slug];
		if (expandedSlug && matches.some((law) => law.slug === expandedSlug)) return [expandedSlug];
		if (!String(query ?? '').trim() && matches[0]) return [matches[0].slug];
		return [];
	}
	/** @type {any} */
	let lawsQuery = $state(initialLawsUrlState.query);
	/** @type {any} */
	let lawsFilter = $state(initialLawsUrlState.filter);
	/** @type {any} */
	let expandedLawSlug = $state(initialLawsUrlState.expandedSlug);
	/** @type {string[]} */
	let openLawSlugs = $state(computeDefaultOpenLawSlugs(initialLawsUrlState));
	/** @type {any} */
	const filteredLaws = $derived.by(() =>
		filterAndRankThreeFeetLaws(THREE_FEET_LAWS, {
			query: lawsQuery,
			filter: lawsFilter
		})
	);
	/** @type {any} */
	const activeExpandedLawSlug = $derived.by(() => {
		if (filteredLaws.length === 1) return filteredLaws[0].slug;
		if (expandedLawSlug && filteredLaws.some((law) => law.slug === expandedLawSlug)) {
			return expandedLawSlug;
		}
		return '';
	});
	/** @type {Set<string>} */
	const openLawSlugSet = $derived(new Set(openLawSlugs));
	/**
	 * @param {any} law
	 */
	function isMicrositeLawOpen(law) {
		if (filteredLaws.length === 1) return true;
		return openLawSlugSet.has(law.slug);
	}
	/**
	 * @param {{ query?: string, filter?: string, slug?: string }} [next]
	 */
	function syncMicrositeLawUrl({
		query = lawsQuery,
		filter = lawsFilter,
		slug = activeExpandedLawSlug
	} = {}) {
		if (typeof window === 'undefined') return;
		if (!pageBlocks.some((block) => block.type === 'law_directory')) return;
		const nextUrl = applyLawDirectoryUrlState(
			window.location.href,
			{
				query,
				filter,
				expandedSlug: slug
			},
			THREE_FEET_LAWS
		);
		if (nextUrl.href === window.location.href) return;
		Promise.resolve(goto(nextUrl, buildShallowReplaceGotoOptions({}))).catch(() => {});
		if (window.location.href !== nextUrl.href && window.history?.replaceState) {
			window.history.replaceState(window.history.state, '', nextUrl.toString());
		}
	}
	/**
	 * @param {string} slug
	 */
	async function scrollMicrositeLawIntoView(slug) {
		if (!slug || typeof document === 'undefined') return;
		await tick();
		focusScrollTarget(slug, { behavior: 'instant' });
		const restoreIfResetToBody = () => {
			const active = document.activeElement;
			if (!active || active === document.body || active === document.documentElement) {
				focusScrollTarget(slug, { behavior: 'instant' });
			}
		};
		if (typeof window !== 'undefined') {
			window.requestAnimationFrame(restoreIfResetToBody);
			if (document.readyState !== 'complete') {
				window.addEventListener(
					'load',
					() => {
						window.setTimeout(restoreIfResetToBody, 0);
					},
					{ once: true }
				);
			}
		}
	}
	/**
	 * @param {string} nextQuery
	 */
	function updateMicrositeLawQuery(nextQuery) {
		lawsQuery = nextQuery;
		const matches = filterAndRankThreeFeetLaws(THREE_FEET_LAWS, {
			query: nextQuery,
			filter: lawsFilter
		});
		const nextSlug = matches.length === 1 ? matches[0].slug : '';
		expandedLawSlug = nextSlug;
		openLawSlugs = computeDefaultOpenLawSlugs({
			query: nextQuery,
			filter: lawsFilter,
			expandedSlug: nextSlug
		});
		syncMicrositeLawUrl({ query: nextQuery, filter: lawsFilter, slug: nextSlug });
	}
	/**
	 * @param {any} event
	 */
	function handleMicrositeLawQueryInput(event) {
		updateMicrositeLawQuery(event.currentTarget.value);
	}
	function clearMicrositeLawQuery() {
		updateMicrositeLawQuery('');
	}
	function resetMicrositeLawDirectoryFilters() {
		lawsQuery = '';
		lawsFilter = 'all';
		expandedLawSlug = '';
		openLawSlugs = computeDefaultOpenLawSlugs({
			query: '',
			filter: 'all',
			expandedSlug: ''
		});
		syncMicrositeLawUrl({ query: '', filter: 'all', slug: '' });
	}
	/**
	 * @param {'all' | 'rule' | 'higher-standard' | 'no-specific-law'} nextFilter
	 */
	function setMicrositeLawFilter(nextFilter) {
		lawsFilter = nextFilter;
		const matches = filterAndRankThreeFeetLaws(THREE_FEET_LAWS, {
			query: lawsQuery,
			filter: nextFilter
		});
		const nextSlug =
			matches.length === 1
				? matches[0].slug
				: matches.some((item) => item.slug === expandedLawSlug)
					? expandedLawSlug
					: '';
		expandedLawSlug = nextSlug;
		openLawSlugs = computeDefaultOpenLawSlugs({
			query: lawsQuery,
			filter: nextFilter,
			expandedSlug: nextSlug
		});
		syncMicrositeLawUrl({ query: lawsQuery, filter: nextFilter, slug: nextSlug });
	}
	/**
	 * @param {any} law
	 * @param {any} event
	 */
	function handleMicrositeLawToggle(law, event) {
		if (filteredLaws.length === 1) return;
		const detailsEl = /** @type {HTMLDetailsElement | null} */ (event.currentTarget);
		if (!detailsEl) return;
		if (detailsEl.open) {
			if (!openLawSlugSet.has(law.slug)) {
				const listEl = detailsEl.closest('.laws-directory-list');
				const domOpenSlugs = listEl
					? Array.from(listEl.querySelectorAll('details.law-entry[open]'))
							.map((el) => el.id)
							.filter(Boolean)
					: [];
				const newlyOpenedCount = domOpenSlugs.filter((slug) => !openLawSlugSet.has(slug)).length;
				if (newlyOpenedCount > 1) {
					const merged = new Set(openLawSlugs);
					for (const slug of domOpenSlugs) merged.add(slug);
					openLawSlugs = Array.from(merged);
					if (expandedLawSlug) {
						expandedLawSlug = '';
						syncMicrositeLawUrl({ query: lawsQuery, filter: lawsFilter, slug: '' });
					}
				} else {
					openLawSlugs = [...openLawSlugs, law.slug];
					expandedLawSlug = law.slug;
					syncMicrositeLawUrl({ query: lawsQuery, filter: lawsFilter, slug: law.slug });
				}
			}
		} else if (openLawSlugSet.has(law.slug)) {
			openLawSlugs = openLawSlugs.filter((slug) => slug !== law.slug);
			if (expandedLawSlug === law.slug) {
				expandedLawSlug = '';
				syncMicrositeLawUrl({ query: lawsQuery, filter: lawsFilter, slug: '' });
			}
		}
	}
	onMount(() => {
		if (!pageBlocks.some((block) => block.type === 'law_directory')) return;
		const syncFromLocation = async () => {
			const parsed = parseLawDirectoryUrlState(
				window.location.search,
				window.location.hash,
				THREE_FEET_LAWS
			);
			lawsQuery = parsed.query;
			lawsFilter = parsed.filter;
			expandedLawSlug = parsed.expandedSlug;
			openLawSlugs = computeDefaultOpenLawSlugs(parsed);
			if (parsed.scrollTargetSlug) {
				await scrollMicrositeLawIntoView(parsed.scrollTargetSlug);
			}
		};
		syncFromLocation();
		window.addEventListener('hashchange', syncFromLocation);
		window.addEventListener('popstate', syncFromLocation);
		return () => {
			window.removeEventListener('hashchange', syncFromLocation);
			window.removeEventListener('popstate', syncFromLocation);
		};
	});
	/** @type {any} */
	const lawCounts = $derived.by(() => ({
		all: THREE_FEET_LAWS.length,
		rule: THREE_FEET_LAWS.filter((law) => law.status !== 'no-specific-law').length,
		'higher-standard': THREE_FEET_LAWS.filter((law) => law.status === 'higher-standard').length,
		'no-specific-law': THREE_FEET_LAWS.filter((law) => law.status === 'no-specific-law').length
	}));
	/**
	 * @param {any} status
	 */
	function lawStatusLabel(status) {
		return THREE_FEET_LAW_STATUS_LABELS[status] || 'Reference entry';
	}
	/** @type {any} */
	const actionBlockTypes = [
		'call_to_action',
		'email_signup',
		'membership',
		'volunteer',
		'updates',
		'resources'
	];
	/**
	 * @param {any} path
	 */
	function siteChildHref(path) {
		return basePath ? `${basePath}${path}` : path;
	}
	/**
	 * @param {any} block
	 */
	function blockAction(block) {
		return resolveMicrositeAction(block, {
			site,
			capabilities,
			currentPage,
			currentPathname: page.url.pathname,
			currentSearch: page.url.search,
			basePath,
			origin: page.url.origin
		});
	}
	/**
	 * @param {any} block
	 */
	function blockActionHref(block) {
		return blockAction(block).href;
	}
	/** @type {any} */
	const ridesCalendarHref = $derived.by(() => {
		if (capabilities.hasRideWidget) {
			if (
				pageBlocks.some(
					(candidate) => candidate?.type === 'ride_calendar' && candidate.enabled !== false
				)
			) {
				return '#rides-widget';
			}
			const calendarPage = (config?.site_pages || []).find(
				(candidate) =>
					Array.isArray(candidate?.blocks) &&
					candidate.blocks.some(
						(entry) => entry?.type === 'ride_calendar' && entry.enabled !== false
					)
			);
			if (calendarPage) {
				const targetPath = calendarPage.is_home ? '/' : `/${calendarPage.slug}`;
				return `${siteChildHref(targetPath)}#rides-widget`;
			}
		}
		return capabilities.groupProfileHref || '';
	});
	/** @type {any} */
	const volunteerOpportunitiesHref = $derived(
		hasVolunteer && group?.is_published !== false && group?.slug
			? `/volunteer/groups/${encodeURIComponent(group.slug)}`
			: ''
	);
	/** @type {any} */
	const heroActions = $derived.by(() => {
		if (heroBlock?.button_label && heroBlock?.button_url) {
			const href = blockActionHref(heroBlock);
			if (!href) return [];
			return [
				{
					label: heroBlock.button_label,
					href,
					external: /^https?:\/\//i.test(href)
				}
			];
		}
		if (isAdvocacySite && currentPage?.is_home) {
			return [{ label: 'Check state passing laws', href: siteChildHref('/laws'), external: false }];
		}
		if (!currentPage?.is_home) return [];
		return (site.actions || []).filter(
			(action) =>
				action?.href &&
				!isSamePageReloadHref(action.href, {
					currentPathname: page.url.pathname,
					currentSearch: page.url.search,
					origin: page.url.origin
				})
		);
	});
	/**
	 * @param {any} href
	 */
	function normalizeComparableHref(href) {
		const raw = String(href || '').trim();
		if (!raw) return '';
		if (/^(?:mailto|tel):/i.test(raw)) {
			return raw.toLowerCase();
		}
		try {
			const parsed = new URL(raw, page.url.origin);
			const normalizedPath = parsed.pathname.replace(/\/+$/, '') || '/';
			return `${parsed.origin.toLowerCase()}${normalizedPath}${parsed.search}${parsed.hash}`.toLowerCase();
		} catch {
			return raw.replace(/\/+$/, '').toLowerCase();
		}
	}
	const heroActionHrefs = $derived(
		new Set(heroActions.map((action) => normalizeComparableHref(action?.href)).filter(Boolean))
	);
	/** @type {any} */
	const displayedContactLinks = $derived(
		contactLinks.filter((link) => {
			const normalized = normalizeComparableHref(link?.href);
			return !normalized || !heroActionHrefs.has(normalized);
		})
	);
	const showContactDirectoryProfileRow = $derived(
		Boolean(
			group?.slug &&
			capabilities.isGroupPublished &&
			capabilities.groupProfileHref &&
			!isAdvocacySite &&
			!isTbagSite
		)
	);
	const hasVisibleContactBlockLinks = $derived(
		displayedContactLinks.length > 0 || showContactDirectoryProfileRow
	);
	const hasVisibleContactSection = $derived(
		pageBlocks.some((candidate) => candidate?.type === 'contact' && candidate.enabled !== false) &&
			hasVisibleContactBlockLinks
	);
	const showAboutFactsContactCells = $derived(!hasVisibleContactSection);
	const firstEmailSignupBlockIndex = $derived(
		pageBlocks.findIndex((candidate) => candidate?.type === 'email_signup')
	);
	/**
	 * @param {any} link
	 */
	function contactLabel(link) {
		if (!link?.key) return 'Link';
		return CONTACT_LABELS[link.key] || link.key.charAt(0).toUpperCase() + link.key.slice(1);
	}
	/** @type {HTMLElement | null} */
	let lightboxTriggerEl = $state(null);
	/**
	 * @param {any} index
	 * @param {any} [items]
	 * @param {MouseEvent} [event]
	 */
	function openLightbox(index, items = galleryImages, event = undefined) {
		lightboxTriggerEl = event?.currentTarget instanceof HTMLElement ? event.currentTarget : null;
		lightboxItems = items;
		lightboxStartIndex = index;
	}
	function closeLightbox() {
		lightboxItems = [];
		lightboxTriggerEl = null;
	}
</script>

{#snippet heroCoverArt(pictureClass, imgClass, fallbackClass)}
	{#if showHeroCover}
		<picture class={pictureClass}>
			<source media="(max-width: 480px)" srcset={heroImageSmallSrcSet} sizes="100vw" />
			<source
				media="(min-width: 481px) and (max-width: 767px)"
				srcset={heroImageMobileSrcSet}
				sizes="100vw"
			/>
			<img
				src={heroImageHref}
				alt={heroCoverAlt}
				fetchpriority="high"
				decoding="async"
				srcset={heroImageSrcSet}
				sizes="100vw"
				class={imgClass}
				use:watchImageError={() => markHeroImageFailed(heroImageHref)}
			/>
		</picture>
	{:else}
		<div class={fallbackClass}></div>
	{/if}
{/snippet}

{#snippet heroLocationBadge(
	badgeClass,
	iconClass,
	fallbackClass = '',
	pill = false,
	hideFallbackOnAdvocacy = true
)}
	{#if location && !isAdvocacySite}
		{#if pill}
			<div class={badgeClass}>
				<IconMapPin class={iconClass} />
				<span>{location}</span>
			</div>
		{:else}
			<p class={badgeClass}>
				<IconMapPin class={iconClass} />{location}
			</p>
		{/if}
	{:else if fallbackClass && (!hideFallbackOnAdvocacy || !isAdvocacySite)}
		<div class={fallbackClass}></div>
	{/if}
{/snippet}

{#snippet heroLogo(imgClass, fallbackClass)}
	{#if showHeroLogo}
		<img
			src={logoImageHref}
			alt={`${group.name} logo`}
			class={imgClass}
			decoding="async"
			use:watchImageError={() => markHeroImageFailed(logoImageHref)}
		/>
	{:else}
		<div aria-hidden="true" class={fallbackClass}>
			<span class="text-2xl font-black uppercase md:text-4xl">{groupMonogramInitial}</span>
		</div>
	{/if}
{/snippet}

{#snippet heroAdvocacyKicker()}
	{#if isAdvocacySite && currentPage?.is_home && heroBlock?.eyebrow}
		<div class="site-advocacy-hero-kicker">{heroBlock.eyebrow}</div>
	{/if}
{/snippet}

{#snippet heroTaglineBlock(className, linkClass, fallbackClass = '')}
	{#if heroTagline}
		<AutoLinkText text={heroTagline} {basePath} {className} {linkClass} />
	{:else if fallbackClass}
		<div class={fallbackClass}></div>
	{/if}
{/snippet}

{#snippet heroActionsList(containerClass, baseClass, primaryClass, secondaryClass)}
	{#if heroActions.length}
		<div class={containerClass}>
			{#each heroActions as action, i}
				<a
					href={action.href}
					target={action.external ? '_blank' : undefined}
					rel={action.external ? 'noopener noreferrer' : undefined}
					class="{baseClass} {i === 0 ? primaryClass : secondaryClass}"
				>
					<span class="min-w-0 break-words">{action.label}</span>
					<IconArrowRight class="h-4 w-4 shrink-0" />
				</a>
			{/each}
		</div>
	{/if}
{/snippet}

{#snippet sponsorCardBody(sponsor, sponsorIndex, fallbackTitle)}
	{#if sponsor.logo}
		<div
			class="sponsor-logo-frame {sponsorLogoFrameMode[sponsorIndex] === 'dark'
				? 'logo-bg-dark'
				: sponsorLogoFrameMode[sponsorIndex] === 'light'
					? 'logo-bg-light'
					: 'logo-bg-auto'}"
		>
			<img
				src={sponsor.logo}
				alt={(sponsor.name || 'Sponsor') + ' logo'}
				crossorigin="anonymous"
				onload={(event) => detectSponsorLogoTone(event, sponsorIndex)}
			/>
		</div>
	{/if}
	<div class="sponsor-content">
		<h3 class="sponsor-name">{sponsor.name || fallbackTitle}</h3>
		{#if sponsor.text}
			<p class="sponsor-text">{sponsor.text}</p>
		{/if}
	</div>
{/snippet}

<svelte:head>
	<title
		>{currentPage?.is_home
			? config.site_title
			: `${currentPage?.title} — ${config.site_title}`}</title
	>
</svelte:head>
<div
	class="microsite-page max-w-7xl {pageStyleClass} {isAdvocacySite
		? 'site-advocacy'
		: ''} {isTbagSite ? 'site-tbag' : ''} {isTbagSite && !currentPage?.is_home
		? 'site-tbag-inner'
		: ''} {isAdvocacySite && currentPage?.is_home ? 'site-advocacy-home' : ''}"
>
	<!-- ═══════════════════════════════════════════════════════════
	     HERO SECTION — Clean, focused, single-purpose
     ═══════════════════════════════════════════════════════════ -->
	{#if showNotice}
		<section class="notice-banner">
			<div class="notice-content">
				<AutoLinkText
					text={config.microsite_notice}
					{basePath}
					className="notice-text"
					linkClass="notice-link"
				/>
				{#if config.microsite_notice_href}
					<a
						href={config.microsite_notice_href}
						target="_blank"
						rel="noopener noreferrer"
						class="notice-btn"
					>
						Details
						<IconArrowRight class="h-4 w-4" />
					</a>
				{/if}
			</div>
		</section>
	{/if}
	{#each pageBlocks as block, blockIndex (block.id)}
		{#if block.type === 'hero'}
			<!-- ═══════════════════════════════════
HERO — cinematic cover with integrated CTAs
═══════════════════════════════════ -->
			<section class="relative" data-site-block-id={block.id} data-site-block-type="hero">
				{#if heroStyle === 'bold'}
					<!-- ════════════════════════════════════════════════════════
	HERO BOLD — Magazine-style diagonal split with oversized typography
	════════════════════════════════════════════════════════ -->
					<div
						class="bg-surface-950 relative aspect-[21/9] overflow-hidden rounded-3xl max-md:aspect-auto"
					>
						<!-- Left diagonal panel with solid theme color -->
						<div
							class="absolute inset-0 [background:linear-gradient(105deg,color-mix(in_oklab,var(--color-primary-500)_8%,var(--color-surface-950))_0%,color-mix(in_oklab,var(--color-surface-950)_95%,transparent)_55%)] [clip-path:polygon(0_0,60%_0,45%_100%,0_100%)] max-md:[clip-path:polygon(0_0,70%_0,55%_100%,0_100%)]"
						></div>
						<div
							class="absolute inset-0 [background:linear-gradient(105deg,color-mix(in_oklab,var(--color-secondary-500)_15%,transparent)_0%,transparent_50%)] [clip-path:polygon(0_0,62%_0,47%_100%,0_100%)] max-md:[clip-path:polygon(0_0,72%_0,57%_100%,0_100%)]"
						></div>
						<!-- Image on right side -->
						<div
							class="absolute inset-0 [clip-path:polygon(55%_0,100%_0,100%_100%,40%_100%)] max-md:[clip-path:polygon(65%_0,100%_0,100%_100%,50%_100%)]"
						>
							{@render heroCoverArt(
								'absolute inset-0 block',
								'h-full w-full object-cover',
								'from-secondary-500/30 via-tertiary-500/25 to-primary-500/30 h-full w-full bg-gradient-to-br'
							)}
						</div>
						<!-- Content overlay -->
						<div
							class="relative z-10 flex h-full items-end p-6 pb-[clamp(1.5rem,5vw,3rem)] pl-[clamp(1.5rem,5vw,3rem)] md:p-10 md:pb-[clamp(1.5rem,5vw,3rem)] md:pl-[clamp(1.5rem,5vw,3rem)]"
						>
							<div
								class="site-advocacy-hero-copy max-w-[600px] min-w-0 rounded-2xl border [border-color:color-mix(in_oklab,var(--color-surface-50)_8%,transparent)] p-[clamp(1.25rem,3vw,2rem)] [backdrop-filter:blur(12px)] [background:color-mix(in_oklab,var(--color-surface-950)_90%,transparent)] [webkit-backdrop-filter:blur(12px)] max-md:max-w-full"
							>
								<!-- Location badge -->
								{@render heroLocationBadge(
									'text-primary-200 inline-flex items-center gap-2 rounded-full px-4 py-2 text-xs font-bold tracking-[0.1em] uppercase [background:color-mix(in_oklab,var(--color-surface-950)_86%,var(--color-primary-500)_14%)]',
									'h-3.5 w-3.5',
									'skeleton mb-3 h-4 w-32 rounded-full',
									true,
									true
								)}
								<!-- Logo + Title row -->
								<div class="site-hero-title-row mt-4 flex items-start gap-4 md:gap-6">
									{@render heroLogo(
										'h-14 w-14 rounded-xl object-cover shadow-xl ring-2 ring-[color-mix(in_oklab,var(--color-surface-50)_20%,transparent)] md:h-20 md:w-20',
										'bg-primary-500 text-primary-contrast-500 flex h-14 w-14 flex-shrink-0 items-center justify-center rounded-xl shadow-xl ring-2 ring-[color-mix(in_oklab,var(--color-surface-50)_20%,transparent)] md:h-20 md:w-20'
									)}
									<div class="min-w-0 flex-1">
										{#if heroTitle}
											<h1
												class="text-primary-200 text-4xl leading-[0.92] font-black tracking-tight break-words [text-shadow:0_2px_20px_color-mix(in_oklab,black_40%,transparent)] max-md:text-[2rem] max-md:leading-[0.95] md:text-6xl lg:text-7xl"
											>
												{heroTitle}
											</h1>
										{:else}
											<div class="skeleton mb-2 h-10 w-full rounded md:h-14"></div>
											<div class="skeleton h-10 w-2/3 rounded md:h-14"></div>
										{/if}
									</div>
								</div>
								{@render heroAdvocacyKicker()}
								<!-- Tagline -->
								{@render heroTaglineBlock(
									'!text-white block mt-4 max-w-xl break-words text-base [text-shadow:0_1px_12px_color-mix(in_oklab,black_30%,transparent)] md:text-lg',
									'!text-white underline underline-offset-2',
									'skeleton mt-4 h-4 w-full max-w-xl rounded'
								)}
								<!-- CTAs -->
								{@render heroActionsList(
									'mt-6 flex min-w-0 flex-wrap items-center gap-3',
									'inline-flex max-w-full items-center gap-2 rounded-full px-6 py-3.5 text-sm font-bold transition-all duration-150 max-md:px-4 max-md:py-2.5 max-md:whitespace-normal [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11',
									'bg-primary-500 text-primary-contrast-500 shadow-lg [box-shadow:0_4px_20px_-4px_color-mix(in_oklab,var(--color-primary-500)_50%,transparent)] hover:-translate-y-0.5 hover:[box-shadow:0_8px_28px_-4px_color-mix(in_oklab,var(--color-primary-500)_60%,transparent)]',
									'text-surface-100 border [border-color:color-mix(in_oklab,var(--color-surface-50)_15%,transparent)] [background:color-mix(in_oklab,var(--color-surface-50)_10%,transparent)] hover:[background:color-mix(in_oklab,var(--color-surface-50)_18%,transparent)]'
								)}
							</div>
						</div>
					</div>
				{:else if heroStyle === 'orbit'}
					<!-- ════════════════════════════════════════════════════════
	HERO ORBIT — Modern floating glass card with ambient glow
	════════════════════════════════════════════════════════ -->
					<div
						class="bg-surface-950 relative aspect-[21/9] overflow-hidden rounded-3xl max-md:aspect-auto"
					>
						{@render heroCoverArt(
							'absolute inset-0 block',
							'h-full w-full object-cover',
							'from-primary-500/25 via-surface-500/10 to-secondary-500/25 absolute inset-0 bg-gradient-to-br'
						)}
						<!-- Vignette overlay -->
						<div
							class="from-surface-950/88 via-surface-950/72 to-surface-950/85 absolute inset-0 bg-gradient-to-b"
						></div>
						<!-- Subtle dot pattern -->
						<div
							class="absolute inset-0 opacity-30"
							style="background-image: radial-gradient(circle at center, color-mix(in oklab, var(--color-surface-50) 6%, transparent) 0%, transparent 1px); background-size: 32px 32px;"
						></div>
						<!-- Content -->
						<div class="relative z-10 flex h-full items-center justify-center p-5 md:p-8">
							<div class="relative w-full max-w-xl min-w-0">
								<!-- Ambient glow behind card -->
								<div
									class="from-primary-500/40 via-secondary-500/30 to-tertiary-500/40 absolute -inset-1 rounded-[1.75rem] bg-gradient-to-br opacity-60 blur-xl"
								></div>
								<!-- Glass card -->
								<div
									class="border-surface-50/15 bg-surface-950/85 relative rounded-3xl border px-6 py-8 shadow-2xl shadow-black/50 backdrop-blur-xl max-md:px-4 max-md:py-6"
								>
									<div class="flex min-w-0 flex-col items-center text-center">
										{@render heroLogo(
											'ring-surface-50/30 h-16 w-16 rounded-2xl object-cover shadow-2xl ring-2 md:h-20 md:w-20',
											'bg-primary-500 text-primary-contrast-500 ring-surface-50/30 flex h-16 w-16 flex-shrink-0 items-center justify-center rounded-2xl shadow-2xl ring-2 md:h-20 md:w-20'
										)}
										{@render heroLocationBadge(
											'text-primary-200 mt-4 flex items-center gap-1.5 text-[10px] font-semibold tracking-[0.3em] uppercase',
											'h-3 w-3',
											'skeleton mt-4 h-3 w-24 rounded',
											false,
											false
										)}
										{#if heroTitle}
											<h1
												class="text-primary-200 mt-3 max-w-full text-3xl leading-[0.95] font-black tracking-tight break-words [text-shadow:0_4px_20px_color-mix(in_oklab,black_40%,transparent)] md:text-5xl"
											>
												{heroTitle}
											</h1>
										{:else}
											<div class="skeleton mt-3 h-10 w-48 rounded"></div>
										{/if}
										{@render heroTaglineBlock(
											'mt-3 block max-w-md break-words text-base leading-relaxed text-surface-50/92',
											'text-surface-50 underline underline-offset-2',
											'skeleton mt-3 h-4 w-64 rounded'
										)}
									</div>
									{@render heroActionsList(
										'mt-6 flex min-w-0 flex-wrap items-center justify-center gap-3 md:mt-8',
										'btn max-w-full gap-2 px-5 py-2.5 text-sm font-bold max-md:whitespace-normal',
										'preset-filled-primary-500 shadow-primary-500/25 shadow-lg',
										'preset-tonal-secondary border-surface-50/20 border'
									)}
								</div>
							</div>
						</div>
					</div>
				{:else}
					<div
						class="card bg-surface-950 relative grid aspect-[21/9] min-h-72 overflow-hidden rounded-3xl border-0 max-md:aspect-auto md:min-h-80"
					>
						{@render heroCoverArt(
							'site-advocacy-hero-image absolute inset-0 block',
							'absolute inset-0 h-full w-full object-cover',
							'from-primary-500/30 via-secondary-500/20 to-tertiary-500/30 absolute inset-0 bg-gradient-to-br'
						)}
						<div
							class="site-advocacy-hero-vignette absolute inset-0 bg-gradient-to-t from-[#071923] via-[#071923]/78 to-[#071923]/35 opacity-95"
						></div>
						<div
							class="site-advocacy-hero-wash absolute inset-0 bg-gradient-to-br from-[#071923]/40 via-transparent to-[#071923]/20 opacity-55"
						></div>
						<div
							class="site-advocacy-hero-content relative z-10 flex h-full min-w-0 flex-col justify-end p-5 md:p-8"
						>
							<div class="flex min-w-0 flex-col gap-6">
								{@render heroAdvocacyKicker()}
								<div class="flex min-w-0 items-start gap-4 md:items-end">
									{@render heroLogo(
										'ring-surface-50/20 h-16 w-16 flex-shrink-0 rounded-2xl object-cover shadow-2xl ring-2 md:h-20 md:w-20',
										'bg-primary-500 text-primary-contrast-500 ring-surface-50/20 flex h-16 w-16 flex-shrink-0 items-center justify-center rounded-2xl shadow-2xl ring-2 md:h-20 md:w-20'
									)}
									<div class="min-w-0 pb-0.5">
										{@render heroLocationBadge(
											'text-primary-200 mb-1 flex items-center gap-1.5 text-xs font-semibold tracking-[0.3em] uppercase',
											'h-3 w-3 shrink-0'
										)}
										<h1
											class="text-primary-200 text-3xl leading-tight font-black tracking-tight break-words md:text-4xl lg:text-5xl"
										>
											{heroTitle}
										</h1>
									</div>
								</div>
								<div
									class="flex min-w-0 flex-col gap-4 md:flex-row md:items-end md:justify-between"
								>
									{@render heroTaglineBlock(
										'block max-w-xl break-words text-lg leading-relaxed font-medium text-white/90 md:text-xl',
										'text-white underline underline-offset-2'
									)}
									{@render heroActionsList(
										'flex max-w-full min-w-0 flex-wrap items-center gap-2 md:flex-nowrap md:gap-3',
										'btn btn-sm md:btn-base max-w-full gap-2 whitespace-nowrap max-md:whitespace-normal',
										'preset-filled-primary-500',
										'preset-tonal-tertiary'
									)}
								</div>
							</div>
						</div>
					</div>
				{/if}
			</section>
		{:else if block.type === 'law_directory'}
			<section
				class="laws-directory-section"
				id="state-laws"
				data-site-block-id={block.id}
				data-site-block-type="law_directory"
			>
				<div class="laws-directory-card">
					<div class="laws-directory-heading">
						<div class="laws-directory-heading-copy">
							<div class="laws-directory-kicker">
								<span class="laws-directory-icon"><IconSearch class="h-4 w-4" /></span>
								<span>{block.eyebrow || 'State-by-state guide'}</span>
							</div>
							<h2 class="laws-directory-title">{block.title || 'Find the law where you ride'}</h2>
							{#if block.body}
								<p class="laws-directory-intro">{block.body}</p>
							{/if}
						</div>
						<div class="laws-directory-trust">
							<IconShieldCheck class="h-5 w-5" />
							<div>
								<strong>{THREE_FEET_LAWS_LAST_REVIEWED} reference</strong>
								<span>Verify before relying on a rule</span>
							</div>
						</div>
					</div>

					<div class="laws-directory-controls">
						<label class="laws-directory-search">
							<span class="sr-only">Search state laws</span>
							<IconSearch class="h-4 w-4 shrink-0" />
							<input
								type="search"
								placeholder="Search a state, postal code (UT, DC), statute, or keyword"
								aria-label="Search a state, postal code, statute, or keyword"
								value={lawsQuery}
								oninput={handleMicrositeLawQueryInput}
							/>
							{#if lawsQuery}
								<button type="button" aria-label="Clear law search" onclick={clearMicrositeLawQuery}
									>×</button
								>
							{/if}
						</label>
						<div class="laws-directory-filters" role="group" aria-label="Filter state laws">
							<button
								type="button"
								aria-pressed={lawsFilter === 'all'}
								class:active={lawsFilter === 'all'}
								onclick={() => setMicrositeLawFilter('all')}
							>
								All <span>{lawCounts.all}</span>
							</button>
							<button
								type="button"
								aria-pressed={lawsFilter === 'rule'}
								class:active={lawsFilter === 'rule'}
								onclick={() => setMicrositeLawFilter('rule')}
							>
								Passing rule <span>{lawCounts.rule}</span>
							</button>
							<button
								type="button"
								aria-pressed={lawsFilter === 'higher-standard'}
								class:active={lawsFilter === 'higher-standard'}
								onclick={() => setMicrositeLawFilter('higher-standard')}
							>
								4ft+ <span>{lawCounts['higher-standard']}</span>
							</button>
							<button
								type="button"
								aria-pressed={lawsFilter === 'no-specific-law'}
								class:active={lawsFilter === 'no-specific-law'}
								onclick={() => setMicrositeLawFilter('no-specific-law')}
							>
								No specific distance <span>{lawCounts['no-specific-law']}</span>
							</button>
						</div>
					</div>

					<div class="laws-directory-summary" aria-live="polite">
						<span
							>{filteredLaws.length}
							{filteredLaws.length === 1 ? 'jurisdiction' : 'jurisdictions'}</span
						>
						<span>Source: {THREE_FEET_LAWS_SOURCE_FILE}</span>
					</div>

					{#if filteredLaws.length}
						<div class="laws-directory-list">
							{#each filteredLaws as law (law.stateCode)}
								<details
									id={law.slug}
									class="law-entry"
									open={isMicrositeLawOpen(law)}
									ontoggle={(event) => handleMicrositeLawToggle(law, event)}
								>
									<summary class="law-entry-summary">
										<span class="law-entry-state">
											<span class="law-entry-code">{law.stateCode}</span>
											<span>{law.state}</span>
										</span>
										<span class="law-entry-distance">{law.distance}</span>
										<span class="law-entry-status">{lawStatusLabel(law.status)}</span>
										<span class="law-entry-chevron" aria-hidden="true">⌄</span>
									</summary>
									<div class="law-entry-detail">
										<p class="law-entry-summary-copy">{law.summary}</p>
										<div class="law-entry-meta">
											<div>
												<span>Statute or search term</span>
												<strong>{law.statute}</strong>
											</div>
											{#if law.passed}
												<div>
													<span>Listed as passed</span>
													<strong>{law.passed}</strong>
												</div>
											{/if}
											{#if law.ranking}
												<div>
													<span>Workbook ranking</span>
													<strong>#{law.ranking}</strong>
												</div>
											{/if}
										</div>
										<a
											href={law.sourceUrl}
											target="_blank"
											rel="noopener noreferrer"
											class="law-entry-source"
										>
											<span>{law.sourceLabel}</span>
											<IconExternalLink class="h-4 w-4 shrink-0" />
										</a>
									</div>
								</details>
							{/each}
						</div>
					{:else}
						<div class="laws-directory-empty">
							<IconSearch class="h-5 w-5" />
							<p>No states match “{lawsQuery}”.</p>
							<button
								type="button"
								class="btn preset-tonal-surface min-h-11"
								onclick={resetMicrositeLawDirectoryFilters}
							>
								Show all states
							</button>
						</div>
					{/if}

					<p class="laws-directory-disclaimer">
						Reference compiled from {THREE_FEET_LAWS_SOURCE_FILE}. Traffic laws change and may be
						interpreted differently by jurisdiction. Confirm the current statute with an official
						source; this page is educational information, not legal advice.
					</p>
				</div>
			</section>
			<!-- ═══════════════════════════════════════════════════════════
		     DONATE — Quick donation widget (optional)
     ═══════════════════════════════════════════════════════════ -->
		{:else if block.type === 'donation' && capabilities.hasDonation}
			<section
				class="donate-section"
				id="donate"
				data-site-block-id={block.id}
				data-site-block-type="donation"
			>
				<div class="donate-card">
					<form method="GET" action="/donate">
						{#if !isFlagshipGroup}
							<input type="hidden" name="group" value={group.slug} />
						{/if}
						<div class="donate-header">
							<div class="flex items-start gap-3">
								<div class="donate-icon">
									<IconHeart class="h-5 w-5 text-white" />
								</div>
								<div class="donate-copy">
									{#if block.eyebrow}
										<p class="donate-label">{block.eyebrow}</p>
									{/if}
									<h2 class="donate-title">{block.title || 'Support our work'}</h2>
									{#if isFlagshipGroup}
										<p class="donate-tax-meta">501(c)(3) Nonprofit · EIN {MAIN_ORG_EIN}</p>
									{/if}
									{#if block.body}
										<AutoLinkText
											text={block.body}
											{basePath}
											className="donate-body"
											linkClass="custom-content-link"
										/>
									{/if}
								</div>
							</div>
							<div class="donate-presets" role="group" aria-label="Preset donation amounts">
								{#each donateAmountPresets as preset (preset)}
									<button
										type="button"
										aria-pressed={Number(donateAmount) === preset}
										class="donate-preset {Number(donateAmount) === preset ? 'active' : ''}"
										onclick={() => (donateAmount = preset)}
									>
										${preset}
									</button>
								{/each}
							</div>
						</div>
						<div class="donate-input-row">
							<div class="donate-input-wrap">
								<label class="sr-only" for="donate-amount-{block.id || blockIndex}"
									>Donation amount (USD)</label
								>
								<span class="donate-currency" aria-hidden="true">$</span>
								<input
									id="donate-amount-{block.id || blockIndex}"
									type="number"
									min="1"
									max="25000"
									step="1"
									name="amount"
									bind:value={donateAmount}
									class="donate-input"
									placeholder="Other"
								/>
							</div>
							<button type="submit" class="donate-btn">
								Donate
								<IconArrowRight class="h-3.5 w-3.5" />
							</button>
						</div>
					</form>
				</div>
			</section>
			<!-- ═══════════════════════════════════════════════════════════
ABOUT — Comprehensive group profile
═══════════════════════════════════════════════════════════ -->
		{:else if block.type === 'story' && site.storyParagraphs.length}
			<section
				class="about-section"
				id="about"
				data-site-block-id={block.id}
				data-site-block-type="story"
			>
				<div class="about-card">
					<div class="about-header">
						<div class="about-icon"><IconUsers class="h-5 w-5" /></div>
						<div>
							<p class="about-label">{block.eyebrow || 'About us'}</p>
							<h2 class="about-title">{block.title || 'Who we are'}</h2>
						</div>
					</div>
					<div class="about-content">
						{#each site.storyParagraphs.slice(0, 2) as paragraph}
							<AutoLinkText
								text={paragraph}
								{basePath}
								className="about-paragraph"
								linkClass="about-link"
							/>
						{/each}

						<!-- New rider note -->
						{#if hasNewRiderNote}
							<div class="new-rider-note about-new-rider-note">
								<p class="note-label">New Riders</p>
								<AutoLinkText
									text={config.new_rider_note}
									{basePath}
									className="note-text"
									linkClass="note-link"
								/>
							</div>
						{/if}
					</div>

					<!-- Quick facts grid -->
					{#if isTbagSite}
						<div class="about-facts-grid about-facts-grid--tbag">
							<div class="about-fact">
								<p class="about-fact-label">Focus</p>
								<p class="about-fact-value">Safer streets and better bicycling</p>
							</div>
							<div class="about-fact">
								<p class="about-fact-label">Based in</p>
								<p class="about-fact-value">{location || 'Tempe, Arizona'}</p>
							</div>
							<div class="about-fact">
								<p class="about-fact-label">Organization</p>
								<p class="about-fact-value">Tempe-based 501(c)(3)</p>
							</div>
							<div class="about-fact">
								<p class="about-fact-label">Get involved</p>
								<a href={siteChildHref('/take-action')} class="about-fact-link">
									<span class="min-w-0 break-words">Find your next step</span>
									<IconArrowRight class="h-3.5 w-3.5 shrink-0" />
								</a>
							</div>
						</div>
					{:else}
						<div class="about-facts-grid">
							{#if group?.activity_frequency}
								<div class="about-fact">
									<p class="about-fact-label">When we ride</p>
									<p class="about-fact-value">
										<AutoLinkText
											text={group.activity_frequency}
											{basePath}
											linkClass="about-fact-inline-link"
										/>
									</p>
								</div>
							{/if}

							{#if location || group?.specific_meeting_point_address}
								<div class="about-fact">
									<p class="about-fact-label">Where we meet</p>
									{#if mapsHref && (group?.specific_meeting_point_address || location)}
										<a
											href={mapsHref}
											target="_blank"
											rel="noopener noreferrer"
											class="about-fact-link"
										>
											<span class="min-w-0 break-words"
												>{group?.specific_meeting_point_address || location}</span
											>
											<IconArrowRight class="h-3.5 w-3.5 shrink-0" />
										</a>
									{:else}
										<p class="about-fact-value">
											<AutoLinkText
												text={group?.specific_meeting_point_address ||
													location ||
													'Shared in ride details'}
												{basePath}
												linkClass="about-fact-inline-link"
											/>
										</p>
									{/if}
								</div>
							{/if}

							{#if taxonomy?.audiences?.length || group?.audience_focus}
								<div class="about-fact">
									<p class="about-fact-label">Who can join</p>
									<p class="about-fact-value">
										<AutoLinkText
											text={taxonomy?.audiences?.[0] ||
												group?.audience_focus ||
												'Anyone on two wheels'}
											{basePath}
											linkClass="about-fact-inline-link"
										/>
									</p>
								</div>
							{/if}

							{#if group?.how_to_join_instructions || group?.membership_info}
								<div class="about-fact">
									<p class="about-fact-label">How to join</p>
									<p class="about-fact-value">
										<AutoLinkText
											text={group?.how_to_join_instructions || group?.membership_info}
											{basePath}
											linkClass="about-fact-inline-link"
										/>
									</p>
								</div>
							{/if}

							{#if group?.typical_activity_day_time}
								<div class="about-fact">
									<p class="about-fact-label">Typical schedule</p>
									<p class="about-fact-value">
										<AutoLinkText
											text={group.typical_activity_day_time}
											{basePath}
											linkClass="about-fact-inline-link"
										/>
									</p>
								</div>
							{/if}

							{#if group?.primary_discipline}
								<div class="about-fact">
									<p class="about-fact-label">Primary discipline</p>
									<p class="about-fact-value">
										<AutoLinkText
											text={group.primary_discipline}
											{basePath}
											linkClass="about-fact-inline-link"
										/>
									</p>
								</div>
							{/if}

							{#if group?.typical_skill_level}
								<div class="about-fact">
									<p class="about-fact-label">Typical skill level</p>
									<p class="about-fact-value">
										<AutoLinkText
											text={group.typical_skill_level}
											{basePath}
											linkClass="about-fact-inline-link"
										/>
									</p>
								</div>
							{/if}

							{#if group?.zip_code}
								<div class="about-fact">
									<p class="about-fact-label">ZIP code</p>
									<p class="about-fact-value">
										<AutoLinkText
											text={group.zip_code}
											{basePath}
											linkClass="about-fact-inline-link"
										/>
									</p>
								</div>
							{/if}

							{#if showAboutFactsContactCells && groupWebsiteUrl && !isTbagSite && !heroActionHrefs.has(normalizeComparableHref(groupWebsiteUrl))}
								<div class="about-fact">
									<p class="about-fact-label">Website</p>
									<a
										href={groupWebsiteUrl}
										target="_blank"
										rel="noopener noreferrer"
										class="about-fact-link"
									>
										<span class="min-w-0 break-words"
											>{groupWebsiteUrl.replace(/^https?:\/\//, '')}</span
										>
										<IconArrowRight class="h-3.5 w-3.5 shrink-0" />
									</a>
								</div>
							{/if}

							{#if showAboutFactsContactCells && group?.public_contact_email && !heroActionHrefs.has(normalizeComparableHref(`mailto:${group.public_contact_email}`))}
								<div class="about-fact">
									<p class="about-fact-label">Email</p>
									<a href="mailto:{group.public_contact_email}" class="about-fact-link">
										<span class="min-w-0 break-words">{group.public_contact_email}</span>
										<IconArrowRight class="h-3.5 w-3.5 shrink-0" />
									</a>
								</div>
							{/if}

							{#if showAboutFactsContactCells && group?.public_phone_number && !heroActionHrefs.has(normalizeComparableHref(`tel:${group.public_phone_number}`))}
								<div class="about-fact">
									<p class="about-fact-label">Phone</p>
									<a href="tel:{group.public_phone_number}" class="about-fact-link">
										<span class="min-w-0 break-words">{group.public_phone_number}</span>
										<IconArrowRight class="h-3.5 w-3.5 shrink-0" />
									</a>
								</div>
							{/if}

							{#if group?.preferred_contact_method_instructions}
								<div class="about-fact">
									<p class="about-fact-label">Best way to reach us</p>
									<p class="about-fact-value">
										<AutoLinkText
											text={group.preferred_contact_method_instructions}
											{basePath}
											linkClass="about-fact-inline-link"
										/>
									</p>
								</div>
							{/if}
						</div>
					{/if}

					<!-- FAQ within About -->
					{#if config.faq_1_q || config.faq_1_a || config.faq_2_q || config.faq_2_a}
						<div class="about-faq">
							<p class="about-faq-label">FAQ</p>
							<div class="faq-list">
								{#if config.faq_1_q}
									<div class="faq-item">
										<button
											type="button"
											class="faq-question"
											onclick={() => toggleFaq(1)}
											aria-expanded={faqOpen === 1}
										>
											<span>{config.faq_1_q}</span>
											<IconChevronDown class="faq-chevron {faqOpen === 1 ? 'open' : ''}" />
										</button>
										{#if faqOpen === 1}
											<div class="faq-answer" transition:slide={{ duration: 200 }}>
												<p>{config.faq_1_a}</p>
											</div>
										{/if}
									</div>
								{/if}
								{#if config.faq_2_q}
									<div class="faq-item">
										<button
											type="button"
											class="faq-question"
											onclick={() => toggleFaq(2)}
											aria-expanded={faqOpen === 2}
										>
											<span>{config.faq_2_q}</span>
											<IconChevronDown class="faq-chevron {faqOpen === 2 ? 'open' : ''}" />
										</button>
										{#if faqOpen === 2}
											<div class="faq-answer" transition:slide={{ duration: 200 }}>
												<p>{config.faq_2_a}</p>
											</div>
										{/if}
									</div>
								{/if}
							</div>
						</div>
					{/if}

					{#if group.group_type || group.audience_focus || taxonomy.audiences?.length}
						<div class="about-tags">
							{#if group.group_type}
								<span class="tag tag-primary">{group.group_type}</span>
							{/if}
							{#if group.audience_focus}
								<span class="tag tag-secondary">{group.audience_focus}</span>
							{/if}
							{#each taxonomy.audiences.slice(0, 3) as item}
								<span class="tag tag-tonal">{item}</span>
							{/each}
						</div>
					{/if}
				</div>
			</section>
			<!-- ═══════════════════════════════════════════════════════════
	     UPCOMING EVENTS — Unified section for rides/volunteer/news
     ═══════════════════════════════════════════════════════════ -->
		{:else if block.type === 'events' && hasEvents}
			<section
				class="events-section"
				id="events"
				data-site-block-id={block.id}
				data-site-block-type="events"
			>
				<div class="events-card">
					<div class="events-header">
						<div class="events-header-main">
							<div class="events-icon"><IconNewspaper class="h-5 w-5" /></div>
							<div class="min-w-0">
								<p class="events-label">{block.eyebrow || 'Coming up'}</p>
								<h2 class="events-title">{block.title || "What's happening"}</h2>
								{#if block.body}
									<AutoLinkText
										text={block.body}
										{basePath}
										className="section-intro-body"
										linkClass="custom-content-link"
									/>
								{/if}
							</div>
						</div>
						{#if hasNews}
							<a
								href={siteChildHref('/updates')}
								class="btn btn-sm preset-tonal-secondary events-header-cta gap-1"
							>
								All updates
								<IconArrowRight class="h-4 w-4" />
							</a>
						{/if}
					</div>
					<div class="events-grid">
						{#each upcomingEvents as event}
							{@const eventDate =
								event.nextOccurrenceStart ||
								event.event_start ||
								event.published_at ||
								event.created_at}
							{@const eventHref =
								event.type === 'ride'
									? `/ride/${event.slug}`
									: event.type === 'volunteer'
										? `/volunteer/${event.slug}`
										: event.slug
											? siteChildHref(`/updates?open=${encodeURIComponent(event.slug)}`)
											: siteChildHref('/updates')}
							{@const eventColor =
								event.type === 'ride'
									? 'primary'
									: event.type === 'volunteer'
										? 'tertiary'
										: 'secondary'}
							{@const eventLabel =
								event.type === 'ride'
									? 'Ride'
									: event.type === 'volunteer'
										? 'Volunteer'
										: 'Update'}
							<a href={eventHref} class="event-card event-{event.type}">
								<div class="event-date">
									<span class="event-month"
										>{eventDate
											? new Date(eventDate).toLocaleDateString('en-US', { month: 'short' })
											: 'TBD'}</span
									>
									<span class="event-day">{eventDate ? new Date(eventDate).getDate() : '--'}</span>
								</div>
								<div class="event-content">
									<span class="event-type-badge badge-{eventColor}">{eventLabel}</span>
									<h3 class="event-title">{event.title}</h3>
									{#if event.summary || event.preview_text}
										<p class="event-summary">{event.summary || event.preview_text}</p>
									{/if}
								</div>
							</a>
						{/each}
					</div>
					{#if (hasRides && ridesCalendarHref) || volunteerOpportunitiesHref}
						<div class="border-surface-500/20 mt-5 flex flex-wrap gap-4 border-t pt-5">
							{#if hasRides && ridesCalendarHref}
								<a
									href={ridesCalendarHref}
									class="text-surface-700-300 hover:text-primary-500 inline-flex min-h-11 items-center py-2 text-sm font-semibold transition-colors"
									>View all rides →</a
								>
							{/if}
							{#if volunteerOpportunitiesHref}
								<a
									href={volunteerOpportunitiesHref}
									class="text-surface-700-300 hover:text-primary-500 inline-flex min-h-11 items-center py-2 text-sm font-semibold transition-colors"
									>Volunteer opportunities →</a
								>
							{/if}
						</div>
					{/if}
				</div>
			</section>
			<!-- ═══════════════════════════════════════════════════════════
GALLERY PREVIEW — Link to full gallery page with Instagram
═══════════════════════════════════════════════════════════ -->
		{:else if block.type === 'gallery' && (galleryImagesForBlock(block).length || hasInstagramPosts)}
			<section
				class="gallery-section"
				id="gallery"
				data-site-block-id={block.id}
				data-site-block-type="gallery"
			>
				<div class="gallery-card">
					<div class="gallery-header">
						<div class="gallery-header-main">
							<div class="gallery-icon"><IconImage class="h-5 w-5" /></div>
							<div class="min-w-0">
								<p class="gallery-label">{block.eyebrow || 'Gallery'}</p>
								<h2 class="gallery-title">{block.title || 'Scenes from our rides'}</h2>
								{#if block.body}
									<AutoLinkText
										text={block.body}
										{basePath}
										className="section-intro-body"
										linkClass="custom-content-link"
									/>
								{/if}
							</div>
						</div>
						{#if galleryImagesForBlock(block).length}
							<a
								href={galleryHref}
								class="btn btn-sm preset-tonal-secondary gallery-header-cta gap-1"
							>
								View full gallery
								<IconArrowRight class="h-4 w-4" />
							</a>
						{/if}
					</div>

					<!-- Gallery Images -->
					{#if galleryImagesForBlock(block).length}
						<div class="gallery-grid">
							{#each galleryImagesForBlock(block) as image, imageIndex}
								<a
									href={galleryHref}
									class="gallery-item"
									data-scroll-reveal="stagger"
									onclick={(event) => {
										event.preventDefault();
										openLightbox(imageIndex, galleryImagesForBlock(block), event);
									}}
								>
									<div class="gallery-overlay">
										<span class="gallery-view">View photo<span class="sr-only">, </span></span>
									</div>
									<img
										src={LAZY_IMAGE_PLACEHOLDER}
										data-src={optimizedImageUrl(image.href, { width: 960, quality: 70 })}
										alt={image.title}
										loading="lazy"
										decoding="async"
										use:lazyImage
									/>
									<noscript>
										<img
											src={optimizedImageUrl(image.href, { width: 960, quality: 70 })}
											alt={image.title}
										/>
									</noscript>
								</a>
							{/each}
						</div>
					{/if}

					<!-- Instagram Posts -->
					{#if hasInstagramPosts}
						<div class="instagram-preview-section">
							<p class="instagram-preview-label">Recent on Instagram</p>
							<div class="instagram-grid">
								{#each instagramPosts as post, index (post.id ?? post.permalink ?? index)}
									<a
										href={post.permalink}
										target="_blank"
										rel="noopener noreferrer"
										class="instagram-preview-item"
										aria-label={buildInstagramPostLabel(post, index)}
									>
										{#if post.media_url}
											<img
												src={LAZY_IMAGE_PLACEHOLDER}
												data-src={optimizedImageUrl(post.media_url, { width: 640, quality: 60 })}
												alt=""
												loading="lazy"
												decoding="async"
												use:lazyImage
											/>
											<noscript>
												<img
													src={optimizedImageUrl(post.media_url, { width: 640, quality: 60 })}
													alt=""
												/>
											</noscript>
											<div class="instagram-preview-overlay" aria-hidden="true">
												<BrandInstagram class="h-4 w-4 text-white" />
											</div>
										{/if}
									</a>
								{/each}
							</div>
						</div>
					{/if}
				</div>
			</section>
			<!-- ═══════════════════════════════════════════════════════════
DONATE — Quick donation widget (optional)
═══════════════════════════════════════════════════════════ -->
		{:else if block.type === 'ride_calendar' && capabilities.hasRideWidget}
			<section
				class="rides-widget-section"
				id="rides-widget"
				aria-labelledby={`rides-widget-heading-${block.id || blockIndex}`}
				data-site-block-id={block.id}
				data-site-block-type="ride_calendar"
			>
				<div class="rides-widget-header">
					<div class="rides-widget-title-row">
						<div class="rides-widget-icon"><IconCalendar class="h-5 w-5" /></div>
						<div>
							<p class="rides-widget-label">{block.eyebrow || 'Live calendar'}</p>
							<h2 class="rides-widget-title" id={`rides-widget-heading-${block.id || blockIndex}`}>
								{block.title || config.ride_widget_title || 'Upcoming rides'}
							</h2>
						</div>
					</div>
					{#if block.body}
						<p class="rides-widget-description">{block.body}</p>
					{/if}
				</div>
				<iframe
					src={rideWidgetFramePath}
					title={block.title || config.ride_widget_title || 'Upcoming rides'}
					class="rides-widget-iframe"
					loading="lazy"
				></iframe>
			</section>

			<!-- ═══════════════════════════════════════════════════════════
NEW RIDER NOTE — Helpful for newcomers (optional)
═══════════════════════════════════════════════════════════ -->
		{:else if block.type === 'contact' && hasVisibleContactBlockLinks}
			<section
				class="contact-section"
				id="contact"
				data-site-block-id={block.id}
				data-site-block-type="contact"
			>
				<div class="contact-card">
					<div class="contact-header">
						<div class="contact-icon"><IconHeartHandshake class="h-5 w-5" /></div>
						<div class="min-w-0">
							<p class="contact-label-section">{block.eyebrow || 'Get in touch'}</p>
							<h2 class="contact-title">{block.title || 'Connect with us'}</h2>
							{#if block.body}
								<AutoLinkText
									text={block.body}
									{basePath}
									className="section-intro-body"
									linkClass="custom-content-link"
								/>
							{/if}
						</div>
					</div>
					<div class="contact-links">
						{#each displayedContactLinks as link}
							{@const ContactIcon = CONTACT_ICON_MAP[link.key] || IconMapPin}
							<a
								href={link.href}
								target={/^https?:\/\//i.test(link.href) ? '_blank' : undefined}
								rel={/^https?:\/\//i.test(link.href) ? 'noopener noreferrer' : undefined}
								class="contact-link"
							>
								<div class="contact-link-icon"><ContactIcon class="h-4 w-4" /></div>
								<div class="contact-link-text">
									<span class="contact-link-label">{contactLabel(link)}</span>
									<span class="contact-link-value">{formatContactValue(link.href)}</span>
								</div>
								<IconArrowRight class="contact-link-arrow" />
							</a>
						{/each}
						{#if showContactDirectoryProfileRow}
							<a href={capabilities.groupProfileHref} class="contact-link contact-link-directory">
								<div class="contact-link-icon"><IconUsers class="h-4 w-4" /></div>
								<div class="contact-link-text">
									<span class="contact-link-label">3 Feet Please group profile</span>
									<span class="contact-link-value"
										>View {group?.name || config?.site_title || 'this group'} in the 3fp.org directory</span
									>
								</div>
								<IconArrowRight class="contact-link-arrow" />
							</a>
						{/if}
					</div>
				</div>
			</section>
			<!-- ═══════════════════════════════════════════════════════════
SPONSORS — Community partners showcase
═══════════════════════════════════════════════════════════ -->
		{:else if block.type === 'sponsors' && sponsorItems.length}
			<section
				class="sponsor-section"
				id="sponsors"
				data-site-block-id={block.id}
				data-site-block-type="sponsors"
			>
				<div class="sponsor-card">
					<div class="sponsor-header">
						<div class="sponsor-header-text">
							<p class="sponsor-label">{block.eyebrow || 'Community partners'}</p>
							<h2 class="sponsor-title">{block.title || 'Thanks to our partners'}</h2>
							{#if block.body}
								<AutoLinkText
									text={block.body}
									{basePath}
									className="sponsor-body"
									linkClass="custom-content-link"
								/>
							{/if}
						</div>
					</div>
					<div class="sponsor-grid">
						{#each sponsorItems as sponsor, sponsorIndex}
							{#if sponsor.url}
								<a
									href={sponsor.url}
									target="_blank"
									rel="noopener noreferrer"
									class="sponsor-item-link"
								>
									{@render sponsorCardBody(sponsor, sponsorIndex, sponsor.url || 'Sponsor')}
									<IconArrowRight class="sponsor-arrow" />
								</a>
							{:else}
								<div class="sponsor-item">
									{@render sponsorCardBody(sponsor, sponsorIndex, 'Sponsor')}
								</div>
							{/if}
						{/each}
					</div>
				</div>
			</section>
		{:else if (block.type === 'text' || actionBlockTypes.includes(block.type)) && (block.type !== 'updates' || capabilities.hasNewsPosts) && !(block.id === 'site-tbag-donate' && !capabilities.hasDonation)}
			<section
				id={block.type === 'email_signup' && blockIndex === firstEmailSignupBlockIndex
					? 'email-signup'
					: undefined}
				class="custom-content-section {actionBlockTypes.includes(block.type)
					? `custom-callout-section callout-tone-${getGroupSiteBlockTone(block.type, blockIndex)}`
					: ''}"
				data-site-block-id={block.id}
				data-site-block-type={block.type}
			>
				<div class="custom-content-card">
					{#if block.eyebrow}<p class="custom-content-label">{block.eyebrow}</p>{/if}
					<h2 class="custom-content-title">{block.title}</h2>
					{#if block.body}
						<AutoLinkText
							text={block.body}
							{basePath}
							className="custom-content-body"
							linkClass="custom-content-link"
						/>
					{/if}
					{#if block.type === 'email_signup'}
						<form
							class="mt-6 grid w-full max-w-2xl gap-3 text-left sm:grid-cols-2"
							onsubmit={subscribeToGroupEmails}
						>
							<label class="grid gap-1.5 text-sm font-medium"
								><span>First name <span class="opacity-70">(optional)</span></span><input
									class="input min-h-11"
									autocomplete="given-name"
									maxlength="120"
									bind:value={signupFirstName}
								/></label
							>
							<label class="grid gap-1.5 text-sm font-medium"
								><span>Email address</span><input
									class="input min-h-11"
									type="email"
									autocomplete="email"
									required
									maxlength="320"
									bind:value={signupEmail}
								/></label
							>
							<label class="sr-only" aria-hidden="true"
								>Company<input
									tabindex="-1"
									autocomplete="off"
									name="company"
									bind:value={signupCompany}
								/></label
							>
							<label
								class="flex min-h-11 cursor-pointer items-center gap-3 py-1 text-sm sm:col-span-2"
								><input
									class="checkbox h-5 w-5 shrink-0"
									type="checkbox"
									required
									bind:checked={signupConsent}
								/><span
									>I agree to receive emails from {group.name}. I can unsubscribe at any time.</span
								></label
							>
							<button
								class="btn preset-filled-primary-500 min-h-11 w-fit px-5 font-semibold sm:col-span-2"
								type="submit"
								disabled={signupState === 'submitting'}
								>{signupState === 'submitting'
									? 'Signing you up…'
									: block.button_label || 'Sign up for updates'}<IconArrowRight
									class="h-4 w-4"
								/></button
							>
							{#if signupMessage}<p
									class="text-sm font-medium sm:col-span-2 {signupState === 'error'
										? 'text-error-700 dark:text-error-300'
										: ''}"
									role={signupState === 'error' ? 'alert' : 'status'}
									aria-live={signupState === 'error' ? 'assertive' : 'polite'}
								>
									{signupMessage}
								</p>{/if}
						</form>
					{:else if actionBlockTypes.includes(block.type)}
						{@const action = blockAction(block)}
						{#if action.label && action.href}
							<a
								href={action.href}
								target={/^https?:\/\//i.test(action.href) ? '_blank' : undefined}
								rel={/^https?:\/\//i.test(action.href) ? 'noopener noreferrer' : undefined}
								class="btn preset-filled-primary-500 custom-content-button"
							>
								{action.label}
								<IconArrowRight class="h-4 w-4" />
							</a>
						{/if}
					{/if}
				</div>
			</section>
		{/if}
	{/each}
</div>
<!-- ═══════════════════════════════════════════════════════════
     LIGHTBOX — For gallery images
			═══════════════════════════════════════════════════════════ -->
{#if lightboxItems.length}
	<MicrositeGalleryLightbox
		images={lightboxItems}
		startIndex={lightboxStartIndex}
		returnFocusEl={lightboxTriggerEl}
		onClose={closeLightbox}
	/>
{/if}

<style>
	/* ═══════════════════════════════════════════════════════════
   BASE STYLES & CSS VARIABLES
   ═══════════════════════════════════════════════════════════ */
	.microsite-page {
		--ms-gap: 1.25rem;
		--ms-padding-x: 1rem;
		--panel-bg: color-mix(in oklab, var(--color-surface-50) 84%, transparent);
		--panel-bg-dark: color-mix(in oklab, var(--color-surface-950) 76%, transparent);
		--panel-border: color-mix(in oklab, var(--color-surface-500) 16%, transparent);
		--panel-blur: 20px;

		margin: 0 auto;
		padding: var(--ms-gap) var(--ms-padding-x) 3rem;
		display: flex;
		flex-direction: column;
		gap: var(--ms-gap);
	}
	.microsite-page > section[id],
	.law-entry {
		scroll-margin-top: var(--microsite-header-offset, 6.25rem);
	}
	@media (min-width: 768px) {
		.microsite-page {
			--ms-padding-x: 1.5rem;
			--ms-gap: 1.5rem;
		}
	}
	/* Keep long advocacy headlines confident and readable inside the split hero. */
	.microsite-page.site-tbag {
		--tbag-ink: #11333d;
		--tbag-blue: #155e75;
		--tbag-teal: #2f7a78;
		--tbag-clay: #c96f52;
		--tbag-paper: #f7faf8;
		--tbag-night: #102e3a;
		--tbag-line: rgb(21 94 117 / 0.16);
		--tbag-control-line: rgb(21 94 117 / 0.72);
	}

	.microsite-page.site-tbag.hero-mode-bold h1 {
		font-size: clamp(2.25rem, 4vw, 4.25rem);
		line-height: 0.96;
		color: #d7eef0 !important;
	}
	.microsite-page.site-tbag .site-advocacy-hero-copy {
		border-color: rgb(139 201 207 / 0.22) !important;
		background: rgb(8 31 41 / 0.9) !important;
		box-shadow: 0 18px 38px -26px rgb(0 0 0 / 0.76);
	}
	.microsite-page.site-tbag .text-primary-500 {
		color: #d7eef0 !important;
	}
	.microsite-page.site-tbag .custom-content-card {
		border-color: var(--tbag-line);
		background: rgb(247 250 248 / 0.88);
		box-shadow: 0 16px 34px -30px rgb(17 51 61 / 0.52);
		backdrop-filter: none;
	}
	.microsite-page.site-tbag .custom-content-title,
	.microsite-page.site-tbag .sponsor-title,
	.microsite-page.site-tbag .sponsor-name {
		color: var(--tbag-ink);
	}
	.microsite-page.site-tbag :global(.custom-content-body),
	.microsite-page.site-tbag .sponsor-text {
		color: #496673;
		opacity: 1;
	}
	.microsite-page.site-tbag .custom-content-label,
	.microsite-page.site-tbag .sponsor-label {
		color: var(--tbag-blue);
	}
	.microsite-page.site-tbag .custom-content-button,
	.microsite-page.site-tbag .preset-filled-primary-500,
	.microsite-page.site-tbag .donate-preset.active,
	.microsite-page.site-tbag .donate-btn {
		background: var(--tbag-blue);
		border: 1px solid var(--tbag-blue);
		color: #ffffff;
	}
	.microsite-page.site-tbag .custom-content-button:hover,
	.microsite-page.site-tbag .preset-filled-primary-500:hover,
	.microsite-page.site-tbag .donate-btn:hover {
		background: var(--tbag-teal);
		border-color: var(--tbag-teal);
	}
	.microsite-page.site-tbag :global(.btn.preset-tonal-surface),
	.microsite-page.site-tbag :global(.btn.preset-outlined-surface-950-50) {
		border: 1px solid var(--tbag-control-line);
	}
	.microsite-page.site-tbag .gallery-section,
	.microsite-page.site-tbag .contact-section,
	.microsite-page.site-tbag .about-section,
	.microsite-page.site-tbag .events-section,
	.microsite-page.site-tbag .rides-widget-section,
	.microsite-page.site-tbag .quick-info,
	.microsite-page.site-tbag .new-rider-note,
	.microsite-page.site-tbag .donate-section {
		border-color: var(--tbag-line);
		background: rgb(247 250 248 / 0.94);
		box-shadow: 0 16px 34px -30px rgb(17 51 61 / 0.46);
		backdrop-filter: none;
	}
	:global([data-color-mode='dark']) .microsite-page.site-tbag {
		--tbag-ink: #eef7f5;
		--tbag-blue: #8bc9cf;
		--tbag-teal: #70b8a7;
		--tbag-clay: #e0a084;
		--tbag-paper: #102e3a;
		--tbag-night: #0a222c;
		--tbag-line: rgb(139 201 207 / 0.18);
		--tbag-control-line: #6aaab2;
	}
	:global([data-color-mode='dark']) .microsite-page.site-tbag .custom-content-button,
	:global([data-color-mode='dark']) .microsite-page.site-tbag .preset-filled-primary-500,
	:global([data-color-mode='dark']) .microsite-page.site-tbag .donate-preset.active,
	:global([data-color-mode='dark']) .microsite-page.site-tbag .donate-btn {
		color: #0a222c;
	}
	:global([data-color-mode='dark']) .microsite-page.site-tbag .custom-content-card,
	:global([data-color-mode='dark']) .microsite-page.site-tbag .gallery-section,
	:global([data-color-mode='dark']) .microsite-page.site-tbag .contact-section,
	:global([data-color-mode='dark']) .microsite-page.site-tbag .about-section,
	:global([data-color-mode='dark']) .microsite-page.site-tbag .events-section,
	:global([data-color-mode='dark']) .microsite-page.site-tbag .rides-widget-section,
	:global([data-color-mode='dark']) .microsite-page.site-tbag .quick-info,
	:global([data-color-mode='dark']) .microsite-page.site-tbag .new-rider-note,
	:global([data-color-mode='dark']) .microsite-page.site-tbag .donate-section {
		background: rgb(16 46 58 / 0.94);
		box-shadow: 0 18px 40px -30px rgb(0 0 0 / 0.7);
	}
	:global([data-color-mode='dark']) .microsite-page.site-tbag :global(.custom-content-body),
	:global([data-color-mode='dark']) .microsite-page.site-tbag .sponsor-text {
		color: #b8d0d0;
	}
	:global([data-color-mode='dark']) .microsite-page.site-tbag .custom-content-title,
	:global([data-color-mode='dark']) .microsite-page.site-tbag .sponsor-title,
	:global([data-color-mode='dark']) .microsite-page.site-tbag .sponsor-name {
		color: var(--tbag-ink);
	}
	:global([data-color-mode='dark']) .microsite-page.site-tbag .custom-content-label,
	:global([data-color-mode='dark']) .microsite-page.site-tbag .sponsor-label {
		color: var(--tbag-blue);
	}
	:global([data-color-mode='dark']) .microsite-page.site-tbag .custom-content-button,
	:global([data-color-mode='dark']) .microsite-page.site-tbag .preset-filled-primary-500 {
		color: #0a222c;
	}
	:global([data-color-mode='dark']) .microsite-page.site-tbag .text-primary-500 {
		color: #b8e1e1 !important;
	}
	@media (max-width: 767px) {
		.microsite-page.site-tbag .site-advocacy-hero-copy {
			backdrop-filter: none;
			-webkit-backdrop-filter: none;
		}
		.microsite-page.site-tbag.hero-mode-bold h1 {
			font-size: clamp(2.1rem, 9vw, 3rem);
		}
		.microsite-page.site-tbag-inner.hero-mode-bold .site-hero-title-row {
			flex-direction: column;
		}
		.microsite-page.site-tbag-inner.hero-mode-bold h1 {
			font-size: clamp(2rem, 8vw, 3rem);
		}
	}
	/* Dark mode adjustments */
	:global([data-color-mode='dark']) .microsite-page {
		/* Variables are automatically swapped via CSS custom properties */
	}
	/* ═══════════════════════════════════════════════════════════
   NOTICE BANNER
   ═══════════════════════════════════════════════════════════ */
	.notice-banner {
		background: color-mix(in oklab, var(--color-warning-500) 15%, var(--color-surface-50));
		border: 1px solid color-mix(in oklab, var(--color-warning-500) 30%, transparent);
		border-radius: 0.75rem;
		padding: 1rem;
	}
	.notice-content {
		display: flex;
		flex-direction: column;
		gap: 0.75rem;
	}
	@media (min-width: 640px) {
		.notice-content {
			flex-direction: row;
			align-items: center;
			justify-content: space-between;
		}
	}
	.notice-text {
		font-size: 0.875rem;
		color: var(--color-surface-900);
		line-height: 1.5;
	}
	.notice-link {
		color: var(--color-warning-700);
		font-weight: 600;
		text-decoration: underline;
		text-underline-offset: 2px;
	}
	.notice-btn {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		gap: 0.375rem;
		min-height: 2.75rem;
		background: var(--color-warning-500);
		color: var(--color-warning-contrast-500);
		font-size: 0.875rem;
		font-weight: 600;
		padding: 0.5rem 1rem;
		border-radius: 0.5rem;
		transition: opacity 0.15s ease;
		flex-shrink: 0;
	}
	.notice-btn:hover {
		opacity: 0.9;
	}

	/* Dark mode adjustments for notice banner */
	:global([data-color-mode='dark']) .notice-banner {
		background: color-mix(in oklab, var(--color-warning-500) 15%, var(--color-surface-900));
		border-color: color-mix(in oklab, var(--color-warning-500) 40%, transparent);
	}
	:global([data-color-mode='dark']) .notice-text {
		color: var(--color-surface-50);
	}
	:global([data-color-mode='dark']) .notice-link {
		color: var(--color-warning-300);
	}

	/* ═══════════════════════════════════════════════════════════
   NEW RIDER NOTE
   ═══════════════════════════════════════════════════════════ */
	.new-rider-note {
		background: color-mix(in oklab, var(--color-tertiary-500) 10%, var(--panel-bg));
		backdrop-filter: blur(var(--panel-blur));
		border: 1px solid color-mix(in oklab, var(--color-tertiary-500) 25%, var(--panel-border));
		border-radius: 1rem;
		padding: 1.25rem;
	}
	:global([data-color-mode='dark']) .new-rider-note {
		background: color-mix(in oklab, var(--color-tertiary-500) 12%, var(--panel-bg-dark));
	}
	.note-label {
		font-size: 0.6875rem;
		font-weight: 600;
		color: var(--color-tertiary-600);
		letter-spacing: 0.15em;
		text-transform: uppercase;
		margin-bottom: 0.5rem;
	}
	:global([data-color-mode='dark']) .note-label {
		color: var(--color-tertiary-400);
	}
	.note-text {
		font-size: 0.9375rem;
		color: var(--color-surface-800);
		line-height: 1.6;
	}
	:global([data-color-mode='dark']) .note-text {
		color: var(--color-surface-200);
	}
	.note-link {
		color: var(--color-primary-600);
		text-decoration: underline;
		text-underline-offset: 2px;
	}
	:global([data-color-mode='dark']) .note-link {
		color: var(--color-primary-400);
	}
	/* ═══════════════════════════════════════════════════════════
   DONATE SECTION
   ═══════════════════════════════════════════════════════════ */
	.donate-section {
		background: var(--panel-bg);
		backdrop-filter: blur(var(--panel-blur));
		border: 1px solid var(--panel-border);
		border-radius: 1rem;
		padding: 1.25rem;
	}
	:global([data-color-mode='dark']) .donate-section {
		background: var(--panel-bg-dark);
	}
	.donate-header {
		display: flex;
		flex-direction: column;
		gap: 1rem;
		margin-bottom: 1rem;
		padding-bottom: 1rem;
		border-bottom: 1px solid var(--panel-border);
	}
	@media (min-width: 640px) {
		.donate-header {
			flex-direction: row;
			align-items: center;
			justify-content: space-between;
		}
	}
	.donate-copy {
		min-width: 0;
	}
	.donate-label {
		font-size: 0.6875rem;
		font-weight: 700;
		color: var(--color-primary-700, var(--color-primary-600));
		letter-spacing: 0.15em;
		text-transform: uppercase;
		margin-bottom: 0.2rem;
	}
	:global([data-color-mode='dark']) .donate-label {
		color: var(--color-primary-300);
	}
	.donate-title {
		font-size: 1.125rem;
		font-weight: 700;
		color: var(--color-surface-900);
	}
	:global([data-color-mode='dark']) .donate-title {
		color: var(--color-surface-100);
	}
	.donate-tax-meta {
		margin-top: 0.15rem;
		font-size: 0.75rem;
		font-weight: 700;
		letter-spacing: 0.04em;
		color: var(--color-surface-600);
	}
	:global([data-color-mode='dark']) .donate-tax-meta {
		color: var(--color-surface-300);
	}
	:global(.donate-body),
	:global(.section-intro-body) {
		display: block;
		margin-top: 0.35rem;
		max-width: 56ch;
		font-size: 0.9rem;
		line-height: 1.55;
		color: var(--color-surface-700);
		white-space: pre-line;
	}
	:global([data-color-mode='dark'] .donate-body),
	:global([data-color-mode='dark'] .section-intro-body) {
		color: var(--color-surface-300);
	}
	.donate-icon {
		width: 2.25rem;
		height: 2.25rem;
		background: linear-gradient(135deg, var(--color-secondary-500), var(--color-primary-500));
		border-radius: 0.5rem;
		display: flex;
		align-items: center;
		justify-content: center;
		color: white;
		flex-shrink: 0;
	}
	.donate-presets {
		display: flex;
		flex-wrap: wrap;
		gap: 0.5rem;
	}
	.donate-preset {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		min-height: 2.75rem;
		font-size: 0.875rem;
		font-weight: 600;
		padding: 0.5rem 0.875rem;
		border-radius: 0.5rem;
		background: white;
		border: 1px solid
			var(--control-border-adaptive, light-dark(var(--color-surface-600), var(--color-surface-400)));
		color: var(--color-surface-700);
		transition: all 0.15s ease;
	}
	:global([data-color-mode='dark']) .donate-preset {
		background: var(--color-surface-800);
		border-color: var(--color-surface-400);
		color: var(--color-surface-200);
	}
	.donate-preset:hover {
		background: var(--color-surface-50);
		border-color: var(--color-surface-950);
	}
	:global([data-color-mode='dark']) .donate-preset:hover {
		background: var(--color-surface-700);
		border-color: var(--color-surface-200);
	}
	.donate-preset.active {
		background: var(--color-primary-500);
		border-color: light-dark(var(--color-surface-950), var(--color-primary-500));
		color: var(--color-primary-contrast-500);
	}
	.donate-input-row {
		display: flex;
		gap: 0.75rem;
	}
	.donate-input-wrap {
		position: relative;
		flex: 1;
	}
	.donate-currency {
		position: absolute;
		left: 1rem;
		top: 50%;
		transform: translateY(-50%);
		font-size: 1rem;
		font-weight: 600;
		color: var(--color-surface-500);
		pointer-events: none;
	}
	.donate-input {
		width: 100%;
		height: 2.75rem;
		padding-left: 2rem;
		padding-right: 1rem;
		font-size: 1rem;
		font-weight: 600;
		background: white;
		border: 2px solid
			var(--control-border-adaptive, light-dark(var(--color-surface-600), var(--color-surface-400)));
		border-radius: 0.75rem;
		color: var(--color-surface-900);
		transition: all 0.15s ease;
	}
	.donate-input:focus {
		border-color: var(
			--control-border-focus,
			light-dark(var(--color-surface-950), var(--color-primary-500))
		);
		background: white;
	}
	.donate-input:focus-visible {
		outline: 2px solid
			var(--control-border-focus, light-dark(var(--color-surface-950), var(--color-primary-500)));
		outline-offset: 2px;
	}
	:global([data-color-mode='dark']) .donate-input {
		background: var(--color-surface-800);
		border-color: var(--color-surface-400);
		color: var(--color-surface-100);
	}
	:global([data-color-mode='dark']) .donate-input:focus {
		background: var(--color-surface-950);
		border-color: var(--color-primary-500);
	}
	:global([data-color-mode='dark']) .donate-input:focus-visible {
		outline-color: var(--color-primary-500);
	}
	:global([data-color-mode='dark']) .donate-currency {
		color: var(--color-surface-400);
	}
	.donate-btn {
		display: inline-flex;
		align-items: center;
		gap: 0.375rem;
		background: var(--color-primary-500);
		border: 1px solid light-dark(var(--color-surface-950), var(--color-primary-500));
		color: var(--color-primary-contrast-500);
		font-size: 0.875rem;
		font-weight: 700;
		padding: 0 1.25rem;
		border-radius: 0.75rem;
		transition: opacity 0.15s ease;
		flex-shrink: 0;
	}
	.donate-btn:hover {
		opacity: 0.9;
	}
	/* ═══════════════════════════════════════════════════════════
   ABOUT SECTION
   ═══════════════════════════════════════════════════════════ */
	.about-section {
		background: var(--panel-bg);
		backdrop-filter: blur(var(--panel-blur));
		border: 1px solid var(--panel-border);
		border-radius: 1rem;
		padding: 1.5rem;
	}
	:global([data-color-mode='dark']) .about-section {
		background: var(--panel-bg-dark);
	}
	.about-header {
		display: flex;
		align-items: center;
		gap: 0.875rem;
		margin-bottom: 1.25rem;
	}
	.about-icon {
		width: 2.25rem;
		height: 2.25rem;
		background: linear-gradient(135deg, var(--color-primary-500), var(--color-secondary-500));
		border-radius: 0.5rem;
		display: flex;
		align-items: center;
		justify-content: center;
		color: white;
		flex-shrink: 0;
	}
	.about-label {
		font-size: 0.6875rem;
		font-weight: 600;
		color: var(--color-secondary-600);
		letter-spacing: 0.15em;
		text-transform: uppercase;
	}
	:global([data-color-mode='dark']) .about-label {
		color: var(--color-secondary-300);
	}
	.about-title {
		font-size: 1.125rem;
		font-weight: 800;
		color: var(--color-surface-900);
		line-height: 1.2;
	}
	:global([data-color-mode='dark']) .about-title {
		color: var(--color-surface-100);
	}
	.about-content {
		margin-bottom: 1.25rem;
	}

	.about-new-rider-note {
		margin-top: 1rem;
		padding: 0.9rem 1rem;
		background: color-mix(in oklab, var(--color-surface-50) 74%, transparent);
		border: 1px solid color-mix(in oklab, var(--color-surface-500) 14%, transparent);
		border-left: 3px solid color-mix(in oklab, var(--color-primary-500) 42%, transparent);
		border-radius: 0.75rem;
		backdrop-filter: none;
	}

	:global([data-color-mode='dark']) .about-new-rider-note {
		background: color-mix(in oklab, var(--color-surface-950) 70%, transparent);
		border-color: color-mix(in oklab, var(--color-surface-50) 14%, transparent);
		border-left-color: color-mix(in oklab, var(--color-primary-400) 50%, transparent);
	}

	.about-new-rider-note .note-label {
		margin-bottom: 0.35rem;
	}
	.about-paragraph {
		font-size: 0.9375rem;
		color: var(--color-surface-700);
		line-height: 1.7;
		display: block;
	}
	.about-paragraph + .about-paragraph {
		margin-top: 0.75rem;
	}
	:global([data-color-mode='dark']) .about-paragraph {
		color: var(--color-surface-300);
	}
	.about-link {
		color: var(--color-primary-600);
		text-decoration: underline;
		text-underline-offset: 2px;
	}
	:global([data-color-mode='dark']) .about-link {
		color: var(--color-primary-400);
	}
	.about-tags {
		display: flex;
		flex-wrap: wrap;
		gap: 0.5rem;
		padding-top: 1.25rem;
		border-top: 1px solid var(--panel-border);
	}
	.tag {
		font-size: 0.75rem;
		font-weight: 600;
		padding: 0.375rem 0.75rem;
		border-radius: 9999px;
	}
	.tag-primary {
		background: var(--color-primary-500);
		color: var(--color-primary-contrast-500);
	}
	.tag-secondary {
		background: var(--color-secondary-500);
		color: var(--color-secondary-contrast-500);
	}
	.tag-tonal {
		background: color-mix(in oklab, var(--color-surface-500) 12%, transparent);
		color: var(--color-surface-700);
	}
	:global([data-color-mode='dark']) .tag-tonal {
		background: color-mix(in oklab, var(--color-surface-500) 20%, transparent);
		color: var(--color-surface-300);
	}

	/* About facts grid */
	.about-facts-grid {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: 1rem;
		margin: 1.25rem 0;
	}

	.about-facts-grid--tbag {
		grid-template-columns: repeat(2, minmax(0, 1fr));
	}

	@media (min-width: 640px) {
		.about-facts-grid {
			grid-template-columns: repeat(2, minmax(0, 1fr));
		}
	}

	@media (min-width: 768px) {
		.about-facts-grid {
			grid-template-columns: repeat(4, minmax(0, 1fr));
		}
	}

	.about-fact {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
		min-width: 0;
	}

	.about-fact-label {
		font-size: 0.6875rem;
		font-weight: 600;
		color: var(--color-primary-800);
		letter-spacing: 0.15em;
		text-transform: uppercase;
	}

	:global([data-color-mode='dark']) .about-fact-label {
		color: var(--color-primary-200);
	}

	.about-fact-value {
		font-size: 0.875rem;
		color: var(--color-surface-900);
		line-height: 1.4;
		min-width: 0;
		overflow-wrap: anywhere;
	}

	:global([data-color-mode='dark']) .about-fact-value {
		color: var(--color-surface-100);
	}

	:global(.about-fact-inline-link) {
		color: inherit;
		overflow-wrap: anywhere;
		text-decoration: underline;
		text-underline-offset: 2px;
		transition: color 0.15s ease;
	}

	:global(.about-fact-inline-link:hover) {
		color: var(--color-primary-500);
	}

	:global([data-color-mode='dark']) :global(.about-fact-inline-link:hover) {
		color: var(--color-primary-400);
	}

	.about-fact-link {
		font-size: 0.875rem;
		color: var(--color-surface-900);
		line-height: 1.4;
		display: inline-flex;
		align-items: center;
		gap: 0.25rem;
		width: fit-content;
		max-width: 100%;
		min-width: 0;
		overflow-wrap: anywhere;
		text-decoration: underline;
		text-underline-offset: 2px;
		transition: color 0.15s ease;
	}

	@media (pointer: coarse) {
		.about-fact-link {
			min-width: 2.75rem;
			min-height: 2.75rem;
		}
	}

	.about-fact-link > span {
		overflow-wrap: anywhere;
	}

	.about-fact-link:hover {
		color: var(--color-primary-500);
	}

	:global([data-color-mode='dark']) .about-fact-link {
		color: var(--color-surface-100);
	}

	:global([data-color-mode='dark']) .about-fact-link:hover {
		color: var(--color-primary-400);
	}

	/* ═══════════════════════════════════════════════════════════
EVENTS SECTION (Unified rides/volunteer/news)
═══════════════════════════════════════════════════════════ */
	.events-section {
		background: color-mix(in oklab, var(--color-surface-50) 82%, transparent);
		backdrop-filter: blur(var(--panel-blur));
		border: 1px solid color-mix(in oklab, var(--color-surface-500) 18%, transparent);
		border-radius: 1rem;
		padding: 1.5rem;
	}
	:global([data-color-mode='dark']) .events-section {
		background: color-mix(in oklab, var(--color-surface-950) 76%, transparent);
		border-color: color-mix(in oklab, var(--color-surface-50) 14%, transparent);
	}
	.events-header {
		display: flex;
		align-items: flex-start;
		justify-content: space-between;
		gap: 1rem;
		margin-bottom: 1.25rem;
	}
	.events-header-main {
		display: flex;
		align-items: center;
		gap: 0.875rem;
		min-width: 0;
	}
	.events-header-cta {
		margin-left: auto;
		flex-shrink: 0;
	}
	@media (max-width: 640px) {
		.events-header {
			flex-direction: column;
			align-items: flex-start;
		}
		.events-header-cta {
			margin-left: 0;
		}
	}
	.events-icon {
		width: 2.25rem;
		height: 2.25rem;
		background: linear-gradient(135deg, var(--color-secondary-500), var(--color-tertiary-500));
		border-radius: 0.5rem;
		display: flex;
		align-items: center;
		justify-content: center;
		color: white;
		flex-shrink: 0;
	}
	.events-label {
		font-size: 0.6875rem;
		font-weight: 600;
		color: var(--color-secondary-700);
		letter-spacing: 0.15em;
		text-transform: uppercase;
	}
	:global([data-color-mode='dark']) .events-label {
		color: var(--color-secondary-300);
	}
	.events-title {
		font-size: 1.125rem;
		font-weight: 800;
		color: var(--color-surface-900);
		line-height: 1.2;
	}
	:global([data-color-mode='dark']) .events-title {
		color: var(--color-surface-100);
	}
	.events-grid {
		display: flex;
		flex-direction: column;
		gap: 0.75rem;
	}
	.event-card {
		display: flex;
		gap: 1rem;
		padding: 1rem;
		background: color-mix(in oklab, var(--color-surface-50) 74%, transparent);
		border: 1px solid color-mix(in oklab, var(--color-surface-500) 16%, transparent);
		border-radius: 0.75rem;
		transition: all 0.15s ease;
	}
	:global([data-color-mode='dark']) .event-card {
		background: color-mix(in oklab, var(--color-surface-950) 66%, transparent);
		border-color: color-mix(in oklab, var(--color-surface-50) 12%, transparent);
	}
	.event-card:hover {
		transform: translateY(-2px);
		background: color-mix(in oklab, var(--color-surface-50) 84%, transparent);
		border-color: color-mix(in oklab, var(--color-primary-500) 26%, transparent);
	}
	:global([data-color-mode='dark']) .event-card:hover {
		background: color-mix(in oklab, var(--color-surface-950) 78%, transparent);
		border-color: color-mix(in oklab, var(--color-primary-400) 30%, transparent);
	}
	.event-date {
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		min-width: 3.5rem;
		background: var(--panel-bg);
		border: 1px solid var(--panel-border);
		border-radius: 0.5rem;
		padding: 0.5rem;
	}
	:global([data-color-mode='dark']) .event-date {
		background: var(--panel-bg-dark);
	}
	.event-month {
		font-size: 0.625rem;
		font-weight: 700;
		color: var(--color-surface-700);
		text-transform: uppercase;
		letter-spacing: 0.05em;
	}
	@media (prefers-reduced-motion: reduce) {
		.event-card {
			animation: none;
		}
	}
	:global([data-color-mode='dark']) .event-month {
		color: var(--color-surface-400);
	}
	.event-day {
		font-size: 1.25rem;
		font-weight: 800;
		color: var(--color-surface-900);
	}
	:global([data-color-mode='dark']) .event-day {
		color: var(--color-surface-100);
	}
	.event-content {
		flex: 1;
		min-width: 0;
	}
	.event-type-badge {
		display: inline-block;
		font-size: 0.625rem;
		font-weight: 700;
		letter-spacing: 0.05em;
		text-transform: uppercase;
		padding: 0.25rem 0.5rem;
		border-radius: 0.25rem;
		margin-bottom: 0.375rem;
	}
	.badge-primary {
		background: var(--color-primary-500);
		color: var(--color-primary-contrast-500);
	}
	.badge-secondary {
		background: var(--color-secondary-500);
		color: var(--color-secondary-contrast-500);
	}
	.badge-tertiary {
		background: var(--color-tertiary-500);
		color: var(--color-tertiary-contrast-500);
	}
	.event-title {
		font-size: 0.9375rem;
		font-weight: 700;
		color: var(--color-surface-900);
		line-height: 1.3;
		margin-bottom: 0.25rem;
	}
	:global([data-color-mode='dark']) .event-title {
		color: var(--color-surface-100);
	}
	.event-card:hover .event-title {
		color: var(--color-primary-500);
	}
	:global([data-color-mode='dark']) .event-card:hover .event-title {
		color: var(--color-primary-400);
	}
	.event-summary {
		font-size: 0.8125rem;
		color: var(--color-surface-700);
		line-height: 1.5;
		display: -webkit-box;
		-webkit-line-clamp: 2;
		-webkit-box-orient: vertical;
		overflow: hidden;
	}
	:global([data-color-mode='dark']) .event-summary {
		color: var(--color-surface-300);
	}
	/* ═══════════════════════════════════════════════════════════
   GALLERY SECTION
   ═══════════════════════════════════════════════════════════ */
	.gallery-section {
		background: var(--panel-bg);
		backdrop-filter: blur(var(--panel-blur));
		border: 1px solid var(--panel-border);
		border-radius: 1rem;
		padding: 1.5rem;
	}
	:global([data-color-mode='dark']) .gallery-section {
		background: var(--panel-bg-dark);
	}
	.gallery-header {
		display: flex;
		align-items: flex-start;
		justify-content: space-between;
		gap: 1rem;
		margin-bottom: 1rem;
	}
	.gallery-header-main {
		display: flex;
		align-items: center;
		gap: 0.875rem;
		min-width: 0;
	}
	.gallery-header-cta {
		margin-left: auto;
		flex-shrink: 0;
	}
	@media (max-width: 640px) {
		.gallery-header {
			flex-direction: column;
			align-items: flex-start;
		}
		.gallery-header-cta {
			margin-left: 0;
		}
	}
	.gallery-icon {
		width: 2.25rem;
		height: 2.25rem;
		background: linear-gradient(135deg, var(--color-tertiary-500), var(--color-primary-500));
		border-radius: 0.5rem;
		display: flex;
		align-items: center;
		justify-content: center;
		color: white;
		flex-shrink: 0;
	}
	.gallery-label {
		font-size: 0.6875rem;
		font-weight: 600;
		color: var(--color-tertiary-600);
		letter-spacing: 0.15em;
		text-transform: uppercase;
	}
	:global([data-color-mode='dark']) .gallery-label {
		color: var(--color-tertiary-400);
	}
	.gallery-title {
		font-size: 1.125rem;
		font-weight: 800;
		color: var(--color-surface-900);
		line-height: 1.2;
	}
	:global([data-color-mode='dark']) .gallery-title {
		color: var(--color-surface-100);
	}
	.gallery-grid {
		display: grid;
		grid-template-columns: repeat(3, 1fr);
		gap: 0.625rem;
	}
	.gallery-item {
		position: relative;
		aspect-ratio: 1;
		border-radius: 0.5rem;
		overflow: hidden;
		cursor: pointer;
	}
	.gallery-item:focus-visible {
		outline: 2px solid var(--color-primary-500);
		outline-offset: 2px;
	}
	.gallery-item img {
		width: 100%;
		height: 100%;
		object-fit: cover;
		transition: transform 0.4s ease;
	}
	.gallery-item:hover img,
	.gallery-item:focus-visible img {
		transform: scale(1.05);
	}

	/* Instagram Preview Section */
	.instagram-preview-section {
		margin-top: 1.125rem;
		padding-top: 1rem;
		border-top: 1px solid var(--panel-border);
	}
	.instagram-preview-label {
		font-size: 0.6875rem;
		font-weight: 600;
		color: var(--color-secondary-600);
		letter-spacing: 0.15em;
		text-transform: uppercase;
		margin-bottom: 0.75rem;
	}
	:global([data-color-mode='dark']) .instagram-preview-label {
		color: var(--color-secondary-400);
	}
	.instagram-grid {
		display: grid;
		grid-template-columns: repeat(3, 1fr);
		gap: 0.625rem;
	}
	.instagram-preview-item {
		position: relative;
		aspect-ratio: 4 / 5;
		border-radius: 0.5rem;
		overflow: hidden;
	}
	.instagram-preview-item:focus-visible {
		outline: 2px solid var(--color-primary-500);
		outline-offset: 2px;
	}
	.instagram-preview-item img {
		width: 100%;
		height: 100%;
		object-fit: cover;
		transition: transform 0.3s ease;
	}
	.instagram-preview-item:hover img,
	.instagram-preview-item:focus-visible img {
		transform: scale(1.05);
	}
	.instagram-preview-overlay {
		position: absolute;
		inset: 0;
		background: rgba(0, 0, 0, 0.4);
		display: flex;
		align-items: center;
		justify-content: center;
		opacity: 0;
		pointer-events: none;
		transition: opacity 0.2s ease;
	}
	.instagram-preview-item:hover .instagram-preview-overlay,
	.instagram-preview-item:focus-visible .instagram-preview-overlay {
		opacity: 1;
	}
	.gallery-overlay {
		position: absolute;
		inset-inline: 0;
		bottom: 0;
		z-index: 1;
		display: flex;
		align-items: flex-end;
		justify-content: center;
		padding: 0.45rem;
		pointer-events: none;
	}
	.gallery-view {
		font-size: 0.72rem;
		font-weight: 600;
		line-height: 1.2;
		color: #ffffff;
		background: rgba(15, 23, 42, 0.84);
		border: 1px solid rgba(255, 255, 255, 0.28);
		backdrop-filter: blur(6px);
		-webkit-backdrop-filter: blur(6px);
		padding: 0.25rem 0.6rem;
		border-radius: 9999px;
		box-shadow: 0 2px 8px rgba(0, 0, 0, 0.25);
		white-space: nowrap;
		max-width: calc(100% - 0.5rem);
		overflow: hidden;
		text-overflow: ellipsis;
		transition:
			background-color 0.2s ease,
			border-color 0.2s ease;
	}
	.gallery-item:hover .gallery-view,
	.gallery-item:focus-visible .gallery-view {
		background: rgba(15, 23, 42, 0.94);
		border-color: rgba(255, 255, 255, 0.85);
	}
	.gallery-footer {
		margin-top: 1rem;
		text-align: center;
	}
	.gallery-link {
		display: inline-flex;
		align-items: center;
		gap: 0.375rem;
		font-size: 0.875rem;
		font-weight: 600;
		color: var(--color-surface-600);
		transition: color 0.15s ease;
	}
	.gallery-link:hover {
		color: var(--color-primary-500);
	}
	:global([data-color-mode='dark']) .gallery-link {
		color: var(--color-surface-400);
	}
	:global([data-color-mode='dark']) .gallery-link:hover {
		color: var(--color-primary-400);
	}
	/* ═══════════════════════════════════════════════════════════
   CONTACT SECTION
   ═══════════════════════════════════════════════════════════ */
	.contact-section {
		background: var(--panel-bg);
		backdrop-filter: blur(var(--panel-blur));
		border: 1px solid var(--panel-border);
		border-radius: 1rem;
		padding: 1.5rem;
	}
	:global([data-color-mode='dark']) .contact-section {
		background: var(--panel-bg-dark);
	}
	.contact-header {
		display: flex;
		align-items: flex-start;
		gap: 0.875rem;
		margin-bottom: 1.25rem;
	}
	.contact-icon {
		width: 2.25rem;
		height: 2.25rem;
		background: linear-gradient(135deg, var(--color-primary-500), var(--color-tertiary-500));
		border-radius: 0.5rem;
		display: flex;
		align-items: center;
		justify-content: center;
		color: white;
		flex-shrink: 0;
	}
	.contact-label-section {
		font-size: 0.6875rem;
		font-weight: 600;
		color: var(--color-primary-600);
		letter-spacing: 0.15em;
		text-transform: uppercase;
	}
	:global([data-color-mode='dark']) .contact-label-section {
		color: var(--color-primary-200);
	}
	.contact-title {
		font-size: 1.125rem;
		font-weight: 800;
		color: var(--color-surface-950);
		line-height: 1.2;
	}
	:global([data-color-mode='dark']) .contact-title {
		color: var(--color-surface-50);
	}
	.contact-links {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
	}
	.contact-link {
		display: flex;
		align-items: center;
		gap: 0.875rem;
		padding: 0.875rem;
		border-radius: 0.625rem;
		transition: all 0.15s ease;
	}
	.contact-link:hover {
		background: color-mix(in oklab, var(--color-surface-500) 8%, transparent);
	}
	.contact-link-icon {
		width: 2.5rem;
		height: 2.5rem;
		background: color-mix(in oklab, var(--color-primary-500) 15%, transparent);
		border-radius: 9999px;
		display: flex;
		align-items: center;
		justify-content: center;
		color: var(--color-primary-700);
		flex-shrink: 0;
		transition: all 0.15s ease;
	}
	.contact-link:hover .contact-link-icon {
		background: var(--color-primary-500);
		color: var(--color-primary-contrast-500);
	}
	:global([data-color-mode='dark']) .contact-link-icon {
		background: color-mix(in oklab, var(--color-primary-500) 20%, transparent);
		color: var(--color-primary-300);
	}
	.contact-link-text {
		flex: 1;
		min-width: 0;
	}
	.contact-link-label {
		font-size: 0.875rem;
		font-weight: 600;
		color: var(--color-surface-950);
		display: block;
		overflow-wrap: anywhere;
	}
	:global([data-color-mode='dark']) .contact-link-label {
		color: var(--color-surface-50);
	}
	.contact-link-value {
		font-size: 0.75rem;
		color: var(--color-surface-700);
		display: block;
		overflow-wrap: anywhere;
	}
	:global([data-color-mode='dark']) .contact-link-value {
		color: var(--color-surface-200);
	}
	.contact-link-arrow {
		width: 1rem;
		height: 1rem;
		color: var(--color-surface-600);
		flex-shrink: 0;
		transition: all 0.15s ease;
	}
	.contact-link:hover .contact-link-arrow {
		color: var(--color-primary-500);
		transform: translateX(2px);
	}
	:global([data-color-mode='dark']) .contact-link-arrow {
		color: var(--color-surface-200);
	}
	:global([data-color-mode='dark']) .contact-link:hover .contact-link-arrow {
		color: var(--color-primary-300);
	}
	.custom-content-section {
		padding: 0;
	}
	.custom-content-card {
		background: var(--panel-bg);
		border: 1px solid var(--panel-border);
		border-radius: 1.25rem;
		padding: clamp(1.5rem, 4vw, 3rem);
		backdrop-filter: blur(var(--panel-blur));
	}
	:global([data-color-mode='dark']) .custom-content-card {
		background: var(--panel-bg-dark);
	}
	.custom-callout-section .custom-content-card {
		text-align: center;
	}
	.custom-callout-section.callout-tone-surface .custom-content-card {
		background: var(--panel-bg);
	}
	.custom-callout-section.callout-tone-primary .custom-content-card {
		background: color-mix(in oklab, var(--color-primary-500) 10%, var(--panel-bg));
		border-color: color-mix(in oklab, var(--color-primary-500) 24%, transparent);
	}
	.custom-callout-section.callout-tone-secondary .custom-content-card {
		background: color-mix(in oklab, var(--color-secondary-500) 10%, var(--panel-bg));
		border-color: color-mix(in oklab, var(--color-secondary-500) 24%, transparent);
	}
	.custom-callout-section.callout-tone-tertiary .custom-content-card {
		background: color-mix(in oklab, var(--color-tertiary-500) 10%, var(--panel-bg));
		border-color: color-mix(in oklab, var(--color-tertiary-500) 24%, transparent);
	}
	:global([data-color-mode='dark'])
		.custom-callout-section.callout-tone-surface
		.custom-content-card {
		background: var(--panel-bg-dark);
	}
	:global([data-color-mode='dark'])
		.custom-callout-section.callout-tone-primary
		.custom-content-card {
		background: color-mix(in oklab, var(--color-primary-500) 10%, var(--panel-bg-dark));
	}
	:global([data-color-mode='dark'])
		.custom-callout-section.callout-tone-secondary
		.custom-content-card {
		background: color-mix(in oklab, var(--color-secondary-500) 10%, var(--panel-bg-dark));
	}
	:global([data-color-mode='dark'])
		.custom-callout-section.callout-tone-tertiary
		.custom-content-card {
		background: color-mix(in oklab, var(--color-tertiary-500) 10%, var(--panel-bg-dark));
	}
	.custom-content-label {
		color: var(--color-primary-600);
		font-size: 0.75rem;
		font-weight: 750;
		letter-spacing: 0.12em;
		text-transform: uppercase;
	}
	.custom-content-title {
		font-size: clamp(1.5rem, 4vw, 2.5rem);
		font-weight: 800;
		line-height: 1.08;
		letter-spacing: -0.03em;
		margin-top: 0.35rem;
		overflow-wrap: anywhere;
	}
	:global(.custom-content-body) {
		display: block;
		line-height: 1.75;
		margin: 0.9rem auto 0;
		max-width: 52rem;
		opacity: 0.78;
		white-space: pre-line;
	}
	:global(.custom-content-link) {
		color: var(--color-primary-600);
		font-weight: 650;
		text-decoration: underline;
		text-underline-offset: 2px;
	}
	:global([data-color-mode='dark']) .custom-content-label,
	:global([data-color-mode='dark']) :global(.custom-content-link) {
		color: var(--color-primary-300);
	}
	.custom-content-button {
		margin-top: 1.25rem;
	}

	/* Advocacy presentation: restrained surfaces, clear hierarchy, and one
	   intentional accent per section. */
	.site-advocacy {
		--advocacy-ink: #0b2533;
		--advocacy-blue: #1d536b;
		--advocacy-lime: #c4d32d;
		--advocacy-coral: #d8795d;
		--advocacy-line: rgb(11 37 51 / 0.14);
		--advocacy-control-line: #55707e;
		--advocacy-muted: #496673;
		gap: 1.5rem;
		padding-top: 1.5rem;
	}

	.site-advocacy [data-site-block-type='hero'] > .card,
	.site-advocacy [data-site-block-type='hero'] > .bg-surface-950 {
		min-height: clamp(27rem, 46vw, 36rem);
		aspect-ratio: auto;
		border-radius: 1rem;
		background: var(--advocacy-ink);
		box-shadow: 0 20px 40px -28px rgb(16 32 46 / 0.7);
	}

	.site-advocacy [data-site-block-type='hero'] > .card > .site-advocacy-hero-image,
	.site-advocacy [data-site-block-type='hero'] > .bg-surface-950 img {
		opacity: 0.45;
		filter: saturate(0.72) contrast(1.08);
	}

	.site-advocacy [data-site-block-type='hero'] h1 {
		max-width: 12ch;
		font-size: clamp(2.7rem, 7vw, 5.6rem);
		line-height: 0.92;
		letter-spacing: -0.055em;
	}

	.site-advocacy [data-site-block-type='hero'] .bg-primary-500 {
		background: var(--advocacy-lime);
		color: var(--advocacy-ink);
	}

	.site-advocacy [data-site-block-type='hero'] h1 {
		color: #d3df91;
	}

	.site-advocacy .custom-content-card,
	.site-advocacy .donate-section,
	.site-advocacy .contact-section,
	.site-advocacy .events-section,
	.site-advocacy .about-section {
		border-color: var(--advocacy-line);
		border-radius: 1rem;
		background: #fbfcf9;
		box-shadow: 0 14px 30px -28px rgb(16 32 46 / 0.55);
		backdrop-filter: none;
	}

	.site-advocacy .custom-content-section:not(.custom-callout-section) .custom-content-card {
		max-width: 62rem;
		margin: 0 auto;
	}

	.site-advocacy .custom-content-label,
	.site-advocacy .laws-directory-kicker {
		color: var(--advocacy-blue);
		font-size: 0.72rem;
		font-weight: 800;
		letter-spacing: 0.16em;
		text-transform: uppercase;
	}

	.site-advocacy .custom-content-title {
		max-width: 22ch;
		color: var(--advocacy-ink);
		font-size: clamp(1.75rem, 4vw, 3rem);
		line-height: 1;
	}

	.site-advocacy .custom-content-body {
		max-width: 50rem;
		color: var(--advocacy-muted);
		font-size: 1.04rem;
		line-height: 1.7;
		opacity: 1;
	}

	.site-advocacy .custom-callout-section .custom-content-card {
		border-left: 5px solid var(--advocacy-blue);
		background: #e5eff0;
		text-align: left;
	}

	.site-advocacy .custom-callout-section.callout-tone-tertiary .custom-content-card {
		border-left-color: var(--advocacy-coral);
		background: #faeee9;
	}

	.site-advocacy .custom-callout-section.callout-tone-surface .custom-content-card {
		border-left-color: var(--advocacy-lime);
		background: #fbfcf9;
	}

	.site-advocacy .custom-callout-section .custom-content-title {
		max-width: 26ch;
	}

	.site-advocacy .custom-content-button {
		background: var(--advocacy-ink);
		color: #ffffff;
		box-shadow: none;
	}

	.site-advocacy .custom-content-button:hover {
		background: var(--advocacy-blue);
	}

	.site-advocacy .custom-content-card .input {
		border-color: var(--advocacy-control-line);
		background: #f5f8f6;
	}

	.site-advocacy .laws-directory-section {
		min-width: 0;
	}

	.site-advocacy .laws-directory-card {
		border: 1px solid var(--advocacy-line);
		border-radius: 1rem;
		background: #fbfcf9;
		box-shadow: 0 18px 34px -30px rgb(16 32 46 / 0.58);
		overflow: hidden;
	}

	.site-advocacy .laws-directory-heading {
		display: flex;
		align-items: flex-start;
		justify-content: space-between;
		gap: 2rem;
		padding: clamp(1.25rem, 4vw, 2.5rem);
		background: var(--advocacy-ink);
		color: #ffffff;
	}

	.site-advocacy .laws-directory-heading-copy {
		min-width: 0;
	}

	.site-advocacy .laws-directory-kicker {
		display: flex;
		align-items: center;
		gap: 0.55rem;
		color: var(--advocacy-lime);
	}

	.site-advocacy .laws-directory-icon {
		display: grid;
		place-items: center;
		width: 2rem;
		height: 2rem;
		border-radius: 0.55rem;
		background: rgb(196 211 45 / 0.16);
	}

	.site-advocacy .laws-directory-title {
		max-width: 15ch;
		margin-top: 0.7rem;
		font-size: clamp(2rem, 5vw, 3.8rem);
		font-weight: 850;
		line-height: 0.95;
		letter-spacing: -0.055em;
	}

	.site-advocacy .laws-directory-intro {
		max-width: 40rem;
		margin-top: 1rem;
		color: rgb(255 255 255 / 0.72);
		font-size: 1rem;
		line-height: 1.65;
	}

	.site-advocacy .laws-directory-trust {
		display: flex;
		flex: 0 0 auto;
		align-items: flex-start;
		gap: 0.65rem;
		max-width: 14rem;
		padding: 0.8rem;
		border: 1px solid rgb(255 255 255 / 0.16);
		border-radius: 0.7rem;
		color: var(--advocacy-lime);
	}

	.site-advocacy .laws-directory-trust strong,
	.site-advocacy .laws-directory-trust span {
		display: block;
	}

	.site-advocacy .laws-directory-trust strong {
		font-size: 0.78rem;
	}

	.site-advocacy .laws-directory-trust span {
		margin-top: 0.2rem;
		color: rgb(255 255 255 / 0.62);
		font-size: 0.7rem;
		line-height: 1.35;
	}

	.site-advocacy .laws-directory-controls {
		display: grid;
		gap: 1rem;
		padding: 1rem clamp(1.25rem, 4vw, 2.5rem);
		border-bottom: 1px solid var(--advocacy-line);
		background: #f5f8f6;
	}

	.site-advocacy .laws-directory-search {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		min-width: 0;
		min-height: 2.75rem;
		padding: 0 0.35rem 0 0.85rem;
		border: 1px solid var(--advocacy-control-line);
		border-radius: 0.65rem;
		background: #fbfcf9;
		color: var(--advocacy-blue);
	}

	.laws-directory-search:has(input:focus-visible) {
		outline: 2px solid
			var(--control-border-focus, light-dark(var(--color-surface-950), var(--color-primary-500)));
		outline-offset: 2px;
	}

	.site-advocacy .laws-directory-search:focus-within {
		border-color: var(--advocacy-blue);
		box-shadow: 0 0 0 2px rgb(29 83 107 / 0.2);
	}

	.site-advocacy .laws-directory-search:has(input:focus-visible) {
		outline: 2px solid var(--advocacy-blue);
		outline-offset: 2px;
	}

	.site-advocacy .laws-directory-search input {
		flex: 1;
		min-width: 0;
		width: 100%;
		min-height: 2.75rem;
		padding: 0.68rem 0.4rem 0.68rem 0;
		border: 0;
		outline: 0;
		box-shadow: none;
		background: transparent;
		color: var(--advocacy-ink);
		font-size: 1rem;
	}

	.site-advocacy .laws-directory-search input:focus {
		outline: 0;
		box-shadow: none;
	}

	.site-advocacy .laws-directory-search input::-webkit-search-cancel-button {
		-webkit-appearance: none;
		appearance: none;
		display: none;
	}

	.site-advocacy .laws-directory-search input::placeholder {
		color: #546875;
	}

	.site-advocacy .laws-directory-search button {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		flex-shrink: 0;
		width: 2.75rem;
		height: 2.75rem;
		min-width: 2.75rem;
		min-height: 2.75rem;
		border-radius: 999px;
		color: var(--advocacy-muted);
		font-size: 1.4rem;
		line-height: 1;
	}

	.site-advocacy .laws-directory-search button:hover {
		background: #e5ebc1;
		color: var(--advocacy-ink);
	}

	.site-advocacy .laws-directory-filters {
		display: flex;
		flex-wrap: wrap;
		gap: 0.45rem;
	}

	.site-advocacy .laws-directory-filters button {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		flex-shrink: 0;
		gap: 0.45rem;
		min-width: 2.75rem;
		min-height: 2.75rem;
		padding: 0.48rem 0.8rem;
		border: 1px solid var(--advocacy-control-line);
		border-radius: 999px;
		color: var(--advocacy-muted);
		font-size: 0.78rem;
		font-weight: 700;
		transition:
			background 150ms ease,
			color 150ms ease,
			border-color 150ms ease;
	}

	.site-advocacy .laws-directory-filters button span {
		display: grid;
		place-items: center;
		min-width: 1.35rem;
		height: 1.35rem;
		padding: 0 0.25rem;
		border-radius: 999px;
		background: #e5ece8;
		font-size: 0.68rem;
	}

	.site-advocacy .laws-directory-filters button:hover,
	.site-advocacy .laws-directory-filters button.active {
		border-color: var(--advocacy-blue);
		background: var(--advocacy-blue);
		color: #ffffff;
	}

	.site-advocacy .laws-directory-filters button:hover span,
	.site-advocacy .laws-directory-filters button.active span {
		background: rgb(255 255 255 / 0.18);
		color: #ffffff;
	}

	.site-advocacy .laws-directory-summary {
		display: flex;
		justify-content: space-between;
		gap: 1rem;
		padding: 0.85rem clamp(1.25rem, 4vw, 2.5rem);
		color: var(--advocacy-muted);
		font-size: 0.76rem;
		font-weight: 650;
	}

	.site-advocacy .laws-directory-list {
		padding: 0 clamp(1.25rem, 4vw, 2.5rem);
	}

	.site-advocacy .law-entry {
		border-top: 1px solid var(--advocacy-line);
	}

	.site-advocacy .law-entry-summary {
		display: grid;
		grid-template-columns: minmax(10rem, 1.1fr) minmax(12rem, 1.4fr) minmax(10rem, auto) auto;
		align-items: center;
		gap: 1rem;
		padding: 1rem 0;
		cursor: pointer;
		list-style: none;
	}

	.site-advocacy .law-entry-summary::-webkit-details-marker {
		display: none;
	}

	.site-advocacy .law-entry-state {
		display: inline-flex;
		align-items: center;
		gap: 0.55rem;
		min-width: 0;
		color: var(--advocacy-ink);
		font-size: 1rem;
		font-weight: 800;
	}

	.site-advocacy .law-entry-code {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		min-width: 2rem;
		padding: 0.15rem 0.35rem;
		border-radius: 0.35rem;
		background: rgba(29, 83, 107, 0.12);
		color: var(--advocacy-blue);
		font-size: 0.72rem;
		font-weight: 850;
		letter-spacing: 0.06em;
		font-variant-numeric: tabular-nums;
	}

	.site-advocacy .law-entry-distance {
		color: var(--advocacy-blue);
		font-size: 0.85rem;
		font-weight: 700;
	}

	.site-advocacy .law-entry-status {
		justify-self: start;
		padding: 0.32rem 0.55rem;
		border-radius: 999px;
		background: #e5ebc1;
		color: var(--advocacy-ink);
		font-size: 0.68rem;
		font-weight: 750;
		white-space: nowrap;
	}

	.site-advocacy .law-entry-chevron {
		color: var(--advocacy-blue);
		font-size: 1.25rem;
		transition: transform 150ms ease;
	}

	.site-advocacy .law-entry[open] .law-entry-chevron {
		transform: rotate(180deg);
	}

	.site-advocacy .law-entry-detail {
		display: grid;
		gap: 1rem;
		padding: 0 0 1.25rem;
	}

	.site-advocacy .law-entry-summary-copy {
		max-width: 58rem;
		color: var(--advocacy-muted);
		font-size: 0.94rem;
		line-height: 1.65;
	}

	.site-advocacy .law-entry-meta {
		display: flex;
		flex-wrap: wrap;
		gap: 1rem 2rem;
		padding: 0.9rem;
		border-radius: 0.65rem;
		background: #eef3f0;
	}

	.site-advocacy .law-entry-meta span,
	.site-advocacy .law-entry-meta strong {
		display: block;
	}

	.site-advocacy .law-entry-meta span {
		margin-bottom: 0.25rem;
		color: #3a5562;
		font-size: 0.68rem;
		font-weight: 700;
		letter-spacing: 0.06em;
		text-transform: uppercase;
	}

	.site-advocacy .law-entry-meta strong {
		color: var(--advocacy-ink);
		font-size: 0.82rem;
	}

	.site-advocacy .law-entry-source {
		display: inline-flex;
		align-items: center;
		justify-content: space-between;
		gap: 0.6rem;
		width: fit-content;
		max-width: 100%;
		min-height: 2.75rem;
		padding: 0.6rem 0.75rem;
		border-radius: 0.55rem;
		background: var(--advocacy-ink);
		color: #ffffff;
		font-size: 0.78rem;
		font-weight: 750;
		text-decoration: none;
	}

	.site-advocacy .law-entry-source:hover {
		background: var(--advocacy-blue);
	}

	.site-advocacy .laws-directory-empty {
		display: grid;
		place-items: center;
		gap: 0.6rem;
		padding: 3rem 1rem;
		color: var(--advocacy-muted);
		text-align: center;
	}

	.site-advocacy .laws-directory-disclaimer {
		margin: 0 clamp(1.25rem, 4vw, 2.5rem) 1.35rem;
		padding-top: 1rem;
		border-top: 1px solid var(--advocacy-line);
		color: var(--advocacy-muted);
		font-size: 0.73rem;
		line-height: 1.55;
	}

	:global([data-color-mode='dark']) .site-advocacy {
		--advocacy-line: rgb(243 248 246 / 0.14);
		--advocacy-control-line: #6f95a3;
		--advocacy-muted: #b8cdd0;
	}

	:global([data-color-mode='dark']) .site-advocacy .custom-content-card .input {
		background: #081c28;
		border-color: var(--advocacy-control-line);
		color: #f4f7f5;
	}

	:global([data-color-mode='dark']) .site-advocacy .custom-content-button {
		background: var(--advocacy-lime);
		color: var(--advocacy-ink);
	}

	:global([data-color-mode='dark']) .site-advocacy .laws-directory-search:focus-within {
		border-color: var(--advocacy-lime);
		box-shadow: 0 0 0 2px rgb(196 211 45 / 0.28);
	}

	:global([data-color-mode='dark']) .site-advocacy .laws-directory-search:has(input:focus-visible) {
		outline-color: var(--advocacy-lime);
	}

	:global([data-color-mode='dark']) .site-advocacy .laws-directory-search input {
		color: #f4f7f5;
	}

	:global([data-color-mode='dark']) .site-advocacy .laws-directory-search input::placeholder {
		color: #9ab3bd;
	}

	:global([data-color-mode='dark']) .site-advocacy .laws-directory-filters button span {
		background: rgb(243 248 246 / 0.14);
		color: #f4f7f5;
	}

	:global([data-color-mode='dark']) .site-advocacy .laws-directory-filters button:hover,
	:global([data-color-mode='dark']) .site-advocacy .laws-directory-filters button.active {
		border-color: var(--advocacy-lime);
		background: var(--advocacy-lime);
		color: var(--advocacy-ink);
	}

	:global([data-color-mode='dark']) .site-advocacy .laws-directory-filters button:hover span,
	:global([data-color-mode='dark']) .site-advocacy .laws-directory-filters button.active span {
		background: rgb(11 37 51 / 0.18);
		color: var(--advocacy-ink);
	}

	:global([data-color-mode='dark']) .site-advocacy .law-entry-source {
		background: var(--advocacy-lime);
		color: var(--advocacy-ink);
	}

	:global([data-color-mode='dark']) .site-advocacy .custom-content-card,
	:global([data-color-mode='dark']) .site-advocacy .donate-section,
	:global([data-color-mode='dark']) .site-advocacy .contact-section,
	:global([data-color-mode='dark']) .site-advocacy .events-section,
	:global([data-color-mode='dark']) .site-advocacy .about-section,
	:global([data-color-mode='dark']) .site-advocacy .laws-directory-card,
	:global([data-color-mode='dark']) .site-advocacy .laws-directory-search {
		background: #102e3e;
	}

	:global([data-color-mode='dark']) .site-advocacy .custom-content-title,
	:global([data-color-mode='dark']) .site-advocacy .law-entry-state,
	:global([data-color-mode='dark']) .site-advocacy .law-entry-meta strong {
		color: #f4f7f5;
	}

	:global([data-color-mode='dark']) .site-advocacy .custom-content-label,
	:global([data-color-mode='dark']) .site-advocacy .laws-directory-kicker,
	:global([data-color-mode='dark']) .site-advocacy .law-entry-distance {
		color: var(--advocacy-lime);
	}

	:global([data-color-mode='dark']) .site-advocacy .custom-content-body,
	:global([data-color-mode='dark']) .site-advocacy .law-entry-summary-copy,
	:global([data-color-mode='dark']) .site-advocacy .law-entry-meta span {
		color: var(--advocacy-muted);
	}

	:global([data-color-mode='dark']) .site-advocacy :global(.custom-content-body) {
		color: var(--advocacy-muted);
	}

	:global([data-color-mode='dark']) .site-advocacy .custom-callout-section .custom-content-card {
		background: #133d4d;
	}

	:global([data-color-mode='dark'])
		.site-advocacy
		.custom-callout-section.callout-tone-tertiary
		.custom-content-card {
		background: #4a302d;
	}

	:global([data-color-mode='dark'])
		.site-advocacy
		.custom-callout-section.callout-tone-surface
		.custom-content-card {
		background: #102e3e;
	}

	:global([data-color-mode='dark']) .site-advocacy .laws-directory-controls,
	:global([data-color-mode='dark']) .site-advocacy .law-entry-meta {
		background: #081c28;
	}

	:global([data-color-mode='dark']) .site-advocacy .laws-directory-summary,
	:global([data-color-mode='dark']) .site-advocacy .laws-directory-disclaimer {
		color: var(--advocacy-muted);
	}

	:global([data-color-mode='dark']) .site-advocacy .custom-content-card .input {
		border-color: var(--advocacy-line);
		background: #081c28;
		color: #f4f7f5;
	}

	:global([data-color-mode='dark']) .site-advocacy .laws-directory-search {
		color: #c7dde0;
	}

	:global([data-color-mode='dark']) .site-advocacy .laws-directory-search input {
		color: #f4f7f5;
	}

	:global([data-color-mode='dark']) .site-advocacy .laws-directory-search input::placeholder {
		color: #9eb7bc;
	}

	:global([data-color-mode='dark']) .site-advocacy .laws-directory-search button:hover {
		background: #173f52;
		color: #f4f7f5;
	}

	:global([data-color-mode='dark']) .site-advocacy .laws-directory-filters button {
		color: #d3e4e6;
	}

	:global([data-color-mode='dark']) .site-advocacy .laws-directory-filters button span {
		background: #173849;
		color: #e6f1f2;
	}

	:global([data-color-mode='dark']) .site-advocacy .laws-directory-filters button:hover,
	:global([data-color-mode='dark']) .site-advocacy .laws-directory-filters button.active {
		border-color: #8fc5cf;
		background: #8fc5cf;
		color: #081c28;
	}

	:global([data-color-mode='dark']) .site-advocacy .laws-directory-filters button:hover span,
	:global([data-color-mode='dark']) .site-advocacy .laws-directory-filters button.active span {
		background: rgb(8 28 40 / 0.16);
		color: #081c28;
	}

	:global([data-color-mode='dark']) .site-advocacy .law-entry-code {
		background: #173f52;
		color: #e2f1f4;
	}

	:global([data-color-mode='dark']) .site-advocacy .law-entry-chevron {
		color: #c7dde0;
	}

	@media (max-width: 700px) {
		.site-advocacy .laws-directory-heading {
			flex-direction: column;
			gap: 1.25rem;
		}

		.site-advocacy .laws-directory-trust {
			max-width: none;
			width: 100%;
		}

		.site-advocacy .law-entry-summary {
			grid-template-columns: minmax(0, 1fr) auto;
			gap: 0.45rem 0.75rem;
		}

		.site-advocacy .law-entry-distance {
			grid-column: 1;
			grid-row: 2;
		}

		.site-advocacy .law-entry-status {
			grid-column: 1;
			grid-row: 3;
			justify-self: start;
		}

		.site-advocacy .law-entry-chevron {
			grid-column: 2;
			grid-row: 1 / span 3;
			align-self: center;
		}

		.site-advocacy .laws-directory-summary {
			flex-direction: column;
			gap: 0.25rem;
		}
	}

	/* Homepage composition: full-bleed campaign hero, editorial rhythm, and
	   action cards that read as invitations instead of a stack of panels. */
	.site-advocacy.site-advocacy-home {
		max-width: none;
		gap: 0;
		padding: 0 0 5rem;
		background: linear-gradient(180deg, transparent 0%, rgb(29 83 107 / 0.035) 100%);
	}

	.site-advocacy-home > section:not([data-site-block-type='hero']) {
		width: min(calc(100% - 2rem), 72rem);
		margin: 1.5rem auto 0;
	}

	.site-advocacy-home > section[data-site-block-type='hero'] {
		width: 100%;
		margin: 0;
	}

	.site-advocacy-home [data-site-block-type='hero'] > .card {
		min-height: min(84svh, 47rem);
		border-radius: 0;
		box-shadow: none;
	}

	.site-advocacy-home [data-site-block-type='hero'] > .card > .site-advocacy-hero-image {
		opacity: 0.72;
		filter: saturate(1.08) contrast(1.06);
	}

	.site-advocacy-home [data-site-block-type='hero'] > .card > .site-advocacy-hero-vignette {
		opacity: 0.7;
		background: linear-gradient(
			to top,
			rgb(7 25 35 / 0.94) 4%,
			rgb(7 25 35 / 0.58) 46%,
			rgb(7 25 35 / 0.12) 100%
		);
	}

	.site-advocacy-home [data-site-block-type='hero'] > .card > .site-advocacy-hero-wash {
		opacity: 0.3;
		background: linear-gradient(110deg, rgb(7 25 35 / 0.58), transparent 62%);
	}

	.site-advocacy-home .site-advocacy-hero-copy {
		max-width: 46rem;
		padding: 0;
		border: 0;
		background: transparent;
		backdrop-filter: none;
	}

	.site-advocacy-home .site-advocacy-hero-kicker {
		display: inline-flex;
		align-self: flex-start;
		margin-top: 0;
		padding: 0.55rem 0.8rem;
		background: var(--advocacy-lime);
		color: var(--advocacy-ink);
		font-size: clamp(0.68rem, 1.2vw, 0.82rem);
		font-weight: 850;
		font-style: italic;
		letter-spacing: 0.055em;
		line-height: 1;
		text-transform: uppercase;
	}

	.site-advocacy-home [data-site-block-type='hero'] h1 {
		max-width: 12ch;
		color: #ffffff;
		font-size: clamp(3.2rem, 8vw, 6.8rem);
		line-height: 0.86;
		letter-spacing: -0.065em;
		text-shadow: 0 3px 24px rgb(0 0 0 / 0.4);
	}

	.site-advocacy-home [data-site-block-type='hero'] .btn,
	.site-advocacy-home [data-site-block-type='hero'] a {
		border-radius: 0.35rem;
	}

	.site-advocacy-home [data-site-block-type='hero'] a:first-child {
		background: var(--advocacy-lime);
		color: var(--advocacy-ink);
		box-shadow: 0 10px 24px -12px rgb(196 211 45 / 0.82);
	}

	.site-advocacy-home [data-site-block-type='hero'] a:first-child:hover {
		background: #d6df72;
	}

	.site-advocacy-home [data-site-block-type='hero'] a:nth-child(2) {
		border: 1px solid rgb(255 255 255 / 0.72);
		background: rgb(7 25 35 / 0.18);
		color: #ffffff;
		backdrop-filter: blur(6px);
	}

	.site-advocacy-home .custom-content-section:not(.custom-callout-section) .custom-content-card {
		padding: clamp(1.75rem, 5vw, 4rem);
	}

	.site-advocacy-home
		.custom-callout-section:not([data-site-block-type='email_signup'])
		.custom-content-card {
		display: grid;
		grid-template-columns: minmax(0, 1.08fr) minmax(15rem, 0.92fr);
		column-gap: clamp(1.5rem, 5vw, 4.5rem);
		align-items: end;
	}

	.site-advocacy-home
		.custom-callout-section:not([data-site-block-type='email_signup'])
		.custom-content-label {
		grid-column: 1 / -1;
	}

	.site-advocacy-home
		.custom-callout-section:not([data-site-block-type='email_signup'])
		.custom-content-title {
		grid-column: 1;
		grid-row: 2;
	}

	.site-advocacy-home
		.custom-callout-section:not([data-site-block-type='email_signup'])
		.custom-content-body {
		grid-column: 2;
		grid-row: 2;
		margin: 0;
	}

	.site-advocacy-home
		.custom-callout-section:not([data-site-block-type='email_signup'])
		.custom-content-button {
		grid-column: 2;
		grid-row: 3;
		justify-self: start;
	}

	.site-advocacy-home .gallery-section {
		padding: clamp(1.25rem, 4vw, 2.5rem);
		border-color: var(--advocacy-line);
		border-radius: 1rem;
		background: #fbfcf9;
		box-shadow: 0 18px 34px -30px rgb(16 32 46 / 0.58);
		backdrop-filter: none;
	}

	.site-advocacy-home .gallery-header {
		align-items: end;
		margin-bottom: 1.4rem;
	}

	.site-advocacy-home .gallery-icon {
		background: var(--advocacy-lime);
		color: var(--advocacy-ink);
	}

	.site-advocacy-home .gallery-label {
		color: #a64629;
	}

	.site-advocacy-home .gallery-title {
		color: var(--advocacy-ink);
		font-size: clamp(1.5rem, 3vw, 2.35rem);
		letter-spacing: -0.04em;
	}

	.site-advocacy-home .gallery-grid {
		grid-template-columns: 1.25fr 0.88fr;
		grid-template-rows: repeat(2, clamp(9rem, 18vw, 14rem));
		gap: 0.8rem;
	}

	.site-advocacy-home .gallery-item:first-child {
		grid-row: 1 / span 2;
		aspect-ratio: auto;
	}

	.site-advocacy-home .gallery-item {
		border-radius: 0.75rem;
	}

	.site-advocacy-home .gallery-header-cta {
		border-color: var(--advocacy-control-line);
		background: #eef3f0;
		color: var(--advocacy-blue);
	}

	.site-advocacy-home [data-site-block-type='email_signup'] .custom-content-card {
		display: grid;
		grid-template-columns: minmax(0, 0.9fr) minmax(19rem, 1.1fr);
		column-gap: clamp(1.5rem, 5vw, 4.5rem);
		align-items: center;
		border-color: rgb(29 83 107 / 0.24);
		background: linear-gradient(135deg, #e4efeb 0%, #eef1cf 100%);
	}

	.site-advocacy-home [data-site-block-type='email_signup'] .custom-content-label,
	.site-advocacy-home [data-site-block-type='email_signup'] .custom-content-title {
		grid-column: 1;
		color: var(--advocacy-ink);
	}

	.site-advocacy-home [data-site-block-type='email_signup'] :global(.custom-content-body) {
		grid-column: 1;
		color: var(--advocacy-ink);
	}

	.site-advocacy-home [data-site-block-type='email_signup'] form {
		grid-column: 2;
		grid-row: 1 / span 3;
		max-width: none;
		margin-top: 0;
	}

	.site-advocacy-home [data-site-block-type='email_signup'] .input {
		border-color: var(--advocacy-control-line);
		background: rgb(255 255 255 / 0.92);
		color: var(--advocacy-ink);
	}

	.site-advocacy-home [data-site-block-type='email_signup'] .btn {
		background: var(--advocacy-ink);
		color: #ffffff;
	}

	.site-advocacy-home [data-site-block-type='email_signup'] .btn:hover {
		background: var(--advocacy-blue);
	}

	:global([data-color-mode='dark']) .site-advocacy.site-advocacy-home {
		background: transparent;
	}

	:global([data-color-mode='dark']) .site-advocacy-home .gallery-section {
		background: #102e3e;
	}

	:global([data-color-mode='dark']) .site-advocacy-home .gallery-title {
		color: #f4f7f5;
	}

	:global([data-color-mode='dark']) .site-advocacy-home .gallery-label {
		color: #f0a38b;
	}

	:global([data-color-mode='dark']) .site-advocacy-home .gallery-header-cta {
		background: #133d4d;
		color: #f4f7f5;
	}

	:global([data-color-mode='dark'])
		.site-advocacy-home
		[data-site-block-type='email_signup']
		.custom-content-card {
		background: linear-gradient(135deg, #123d4c 0%, #2f4938 100%);
		color: #f3f8f6;
	}

	:global([data-color-mode='dark'])
		.site-advocacy-home
		[data-site-block-type='email_signup']
		.input {
		background: #081c28;
		border-color: var(--advocacy-control-line);
		color: #f3f8f6;
	}

	:global([data-color-mode='dark']) .site-advocacy-home [data-site-block-type='email_signup'] .btn {
		background: var(--advocacy-lime);
		color: var(--advocacy-ink);
	}

	:global([data-color-mode='dark'])
		.site-advocacy-home
		[data-site-block-type='email_signup']
		.custom-content-label,
	:global([data-color-mode='dark'])
		.site-advocacy-home
		[data-site-block-type='email_signup']
		.custom-content-title,
	:global([data-color-mode='dark'])
		.site-advocacy-home
		[data-site-block-type='email_signup']
		:global(.custom-content-body) {
		color: #f3f8f6;
	}

	@media (max-width: 700px) {
		.site-advocacy-home [data-site-block-type='hero'] > .card {
			min-height: min(88svh, 46rem);
		}

		.site-advocacy-home [data-site-block-type='hero'] h1 {
			font-size: clamp(2.8rem, 14vw, 4.3rem);
		}

		.site-advocacy-home
			.custom-callout-section:not([data-site-block-type='email_signup'])
			.custom-content-card,
		.site-advocacy-home [data-site-block-type='email_signup'] .custom-content-card {
			display: block;
		}

		.site-advocacy-home
			.custom-callout-section:not([data-site-block-type='email_signup'])
			.custom-content-body {
			margin-top: 0.9rem;
		}

		.site-advocacy-home
			.custom-callout-section:not([data-site-block-type='email_signup'])
			.custom-content-button {
			margin-top: 1.25rem;
		}

		.site-advocacy-home [data-site-block-type='email_signup'] form {
			margin-top: 1.5rem;
		}

		.site-advocacy-home .gallery-grid {
			grid-template-rows: 12rem 8rem;
		}
	}
	/* ═══════════════════════════════════════════════════════════
   PANEL STYLE VARIANTS
   ═══════════════════════════════════════════════════════════ */
	.microsite-page.panel-filled .quick-info,
	.microsite-page.panel-filled .new-rider-note,
	.microsite-page.panel-filled .donate-section,
	.microsite-page.panel-filled .about-section,
	.microsite-page.panel-filled .events-section,
	.microsite-page.panel-filled .gallery-section,
	.microsite-page.panel-filled .contact-section {
		backdrop-filter: none;
	}
	.microsite-page.panel-outlined .quick-info,
	.microsite-page.panel-outlined .new-rider-note,
	.microsite-page.panel-outlined .donate-section,
	.microsite-page.panel-outlined .about-section,
	.microsite-page.panel-outlined .events-section,
	.microsite-page.panel-outlined .gallery-section,
	.microsite-page.panel-outlined .contact-section {
		--panel-blur: 8px;
	}

	/* ═══════════════════════════════════════════════════════════
ABOUT FAQ — Nested accordion within About section
═══════════════════════════════════════════════════════════ */
	.about-faq {
		margin-top: 1.25rem;
		padding-top: 1.25rem;
		border-top: 1px solid var(--panel-border);
	}
	.about-faq-label {
		font-size: 0.6875rem;
		font-weight: 600;
		color: var(--color-secondary-600);
		letter-spacing: 0.15em;
		text-transform: uppercase;
		margin-bottom: 0.75rem;
	}
	:global([data-color-mode='dark']) .about-faq-label {
		color: var(--color-secondary-400);
	}

	/* Shared FAQ component styles */
	.faq-list {
		display: flex;
		flex-direction: column;
		gap: 0.75rem;
	}
	.faq-item {
		border: 1px solid
			var(
				--tbag-control-line,
				var(
					--advocacy-control-line,
					var(
						--control-border-adaptive,
						light-dark(var(--color-surface-600), var(--color-surface-400))
					)
				)
			);
		border-radius: 0.75rem;
		overflow: hidden;
	}
	.faq-question {
		display: flex;
		align-items: center;
		justify-content: space-between;
		width: 100%;
		padding: 1rem;
		background: color-mix(in oklab, var(--color-surface-500) 5%, transparent);
		color: var(--color-surface-900);
		font-weight: 600;
		font-size: 0.9375rem;
		text-align: left;
		transition: background-color 0.15s ease;
	}
	.faq-question:hover {
		background: color-mix(in oklab, var(--color-surface-500) 8%, transparent);
	}
	:global([data-color-mode='dark']) .faq-question {
		color: var(--color-surface-100);
	}
	.faq-chevron {
		width: 1.25rem;
		height: 1.25rem;
		transition: transform 0.2s ease;
		flex-shrink: 0;
	}
	.faq-chevron.open {
		transform: rotate(180deg);
	}
	.faq-answer {
		padding: 0 1rem 1rem;
		color: var(--color-surface-700);
		font-size: 0.9375rem;
		line-height: 1.6;
	}
	:global([data-color-mode='dark']) .faq-answer {
		color: var(--color-surface-300);
	}

	/* ═══════════════════════════════════════════════════════════
RIDES WIDGET SECTION — Standalone iframe embed
═══════════════════════════════════════════════════════════ */
	.rides-widget-section {
		background: var(--color-surface-50);
		border-radius: 0;
		overflow: hidden;
		border: 1px solid var(--panel-border);
		border-top: 4px solid var(--color-primary-500);
	}
	:global([data-color-mode='dark']) .rides-widget-section {
		background: var(--color-surface-950);
	}
	.rides-widget-header {
		display: flex;
		flex-direction: column;
		gap: 0.65rem;
		padding: 1.25rem 1.5rem;
		border-bottom: 1px solid var(--panel-border);
	}
	.rides-widget-title-row {
		display: flex;
		align-items: center;
		gap: 0.75rem;
	}
	.rides-widget-icon {
		display: flex;
		width: 2.25rem;
		height: 2.25rem;
		align-items: center;
		justify-content: center;
		background: var(--color-surface-950);
		color: var(--color-surface-50);
		flex-shrink: 0;
	}
	:global([data-color-mode='dark']) .rides-widget-icon {
		background: var(--color-surface-50);
		color: var(--color-surface-950);
	}
	.microsite-page.site-tbag .rides-widget-section {
		border-top-color: var(--tbag-blue);
	}
	.microsite-page.site-tbag .rides-widget-icon {
		background: #155e75;
		color: #ffffff;
	}
	:global([data-color-mode='dark']) .microsite-page.site-tbag .rides-widget-icon {
		background: #8bc9cf;
		color: #0a222c;
	}
	.rides-widget-label {
		font-size: 0.6875rem;
		font-weight: 700;
		letter-spacing: 0.16em;
		text-transform: uppercase;
		color: var(--color-primary-700, var(--color-surface-700));
	}
	:global([data-color-mode='dark']) .rides-widget-label {
		color: var(--color-primary-300, var(--color-surface-300));
	}
	.microsite-page.site-tbag .rides-widget-label {
		color: var(--tbag-blue);
	}
	.rides-widget-title {
		font-size: clamp(1.25rem, 2.2vw, 1.65rem);
		font-weight: 800;
		line-height: 1.15;
		color: var(--color-surface-950);
	}
	:global([data-color-mode='dark']) .rides-widget-title {
		color: var(--color-surface-50);
	}
	.microsite-page.site-tbag .rides-widget-title {
		color: var(--tbag-ink);
	}
	.rides-widget-description {
		max-width: 58ch;
		font-size: 0.9375rem;
		line-height: 1.55;
		color: var(--color-surface-700);
	}
	:global([data-color-mode='dark']) .rides-widget-description {
		color: var(--color-surface-300);
	}
	.microsite-page.site-tbag .rides-widget-description {
		color: #496673;
	}
	:global([data-color-mode='dark']) .microsite-page.site-tbag .rides-widget-description {
		color: #b8d0d0;
	}
	.rides-widget-iframe {
		width: 100%;
		aspect-ratio: 16/10;
		min-height: 540px;
		border: none;
		display: block;
	}
	@media (max-width: 640px) {
		.rides-widget-header {
			padding: 1rem 1.15rem;
		}
		.rides-widget-iframe {
			aspect-ratio: auto;
			min-height: 580px;
		}
	}

	/* ═══════════════════════════════════════════════════════════
SPONSORS SECTION
═══════════════════════════════════════════════════════════ */
	.sponsor-section {
		position: relative;
		overflow: hidden;
		background:
			radial-gradient(
				90% 140% at 0% 0%,
				color-mix(in oklab, var(--color-tertiary-500) 22%, transparent) 0%,
				transparent 55%
			),
			radial-gradient(
				70% 120% at 100% 100%,
				color-mix(in oklab, var(--color-secondary-500) 20%, transparent) 0%,
				transparent 58%
			),
			linear-gradient(
				135deg,
				color-mix(in oklab, var(--color-surface-50) 82%, transparent),
				color-mix(in oklab, var(--color-primary-500) 10%, transparent)
			);
		backdrop-filter: blur(var(--panel-blur));
		border: 1px solid color-mix(in oklab, var(--color-primary-500) 26%, transparent);
		border-radius: 1.15rem;
		padding: 1.35rem;
		box-shadow: inset 0 1px 0 color-mix(in oklab, var(--color-surface-50) 45%, transparent);
	}
	.sponsor-section::before {
		content: '';
		position: absolute;
		inset: 0;
		pointer-events: none;
		background: linear-gradient(
			120deg,
			color-mix(in oklab, var(--color-primary-500) 10%, transparent) 0%,
			transparent 40%,
			color-mix(in oklab, var(--color-tertiary-500) 8%, transparent) 100%
		);
		opacity: 0.45;
	}
	:global([data-color-mode='dark']) .sponsor-section {
		background:
			radial-gradient(
				90% 140% at 0% 0%,
				color-mix(in oklab, var(--color-tertiary-500) 28%, transparent) 0%,
				transparent 58%
			),
			radial-gradient(
				75% 120% at 100% 100%,
				color-mix(in oklab, var(--color-secondary-500) 24%, transparent) 0%,
				transparent 60%
			),
			linear-gradient(
				135deg,
				color-mix(in oklab, var(--color-surface-950) 72%, transparent),
				color-mix(in oklab, var(--color-primary-500) 14%, transparent)
			);
		border-color: color-mix(in oklab, var(--color-primary-400) 34%, transparent);
		box-shadow: inset 0 1px 0 color-mix(in oklab, var(--color-surface-50) 10%, transparent);
	}
	.sponsor-card {
		position: relative;
		z-index: 1;
		background: transparent;
	}
	.sponsor-header {
		margin-bottom: 1rem;
	}
	.sponsor-label {
		font-size: 0.7rem;
		font-weight: 700;
		color: var(--color-primary-800);
		letter-spacing: 0.17em;
		text-transform: uppercase;
	}
	:global([data-color-mode='dark']) .sponsor-label {
		color: var(--color-primary-200);
	}
	.sponsor-title {
		font-size: 1.95rem;
		font-weight: 900;
		color: var(--color-surface-950);
		line-height: 1.1;
		margin-top: 0.35rem;
		max-width: 22ch;
	}
	:global([data-color-mode='dark']) .sponsor-title {
		color: var(--color-surface-50);
	}
	:global(.sponsor-body) {
		display: block;
		margin-top: 0.45rem;
		max-width: 58ch;
		font-size: 0.9375rem;
		line-height: 1.55;
		color: var(--color-surface-700);
		white-space: pre-line;
	}
	:global([data-color-mode='dark'] .sponsor-body) {
		color: var(--color-surface-200);
	}
	@media (max-width: 640px) {
		.sponsor-title {
			font-size: 1.4rem;
		}
	}
	.sponsor-grid {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(min(100%, 16rem), 1fr));
		gap: 0.85rem;
	}
	.sponsor-item-link,
	.sponsor-item {
		position: relative;
		display: flex;
		align-items: center;
		gap: 0.8rem;
		min-width: 0;
		min-height: 5.25rem;
		background: color-mix(in oklab, var(--color-surface-50) 78%, transparent);
		border: 1px solid color-mix(in oklab, var(--color-surface-500) 16%, transparent);
		border-radius: 0.9rem;
		padding: 0.8rem 0.9rem;
		transition:
			transform 170ms ease,
			border-color 170ms ease,
			background 170ms ease,
			box-shadow 170ms ease;
	}
	.sponsor-item-link {
		text-decoration: none;
	}
	.sponsor-item-link:hover {
		transform: translateY(-2px);
		border-color: color-mix(in oklab, var(--color-primary-500) 38%, transparent);
		background: color-mix(in oklab, var(--color-surface-50) 90%, transparent);
		box-shadow: 0 10px 20px -14px color-mix(in oklab, var(--color-primary-500) 44%, transparent);
	}
	:global([data-color-mode='dark']) .sponsor-item-link,
	:global([data-color-mode='dark']) .sponsor-item {
		background: color-mix(in oklab, var(--color-surface-950) 70%, transparent);
		border-color: color-mix(in oklab, var(--color-surface-50) 14%, transparent);
	}
	:global([data-color-mode='dark']) .sponsor-item-link:hover {
		background: color-mix(in oklab, var(--color-surface-950) 82%, transparent);
		border-color: color-mix(in oklab, var(--color-primary-400) 42%, transparent);
		box-shadow: 0 10px 20px -14px color-mix(in oklab, var(--color-primary-400) 45%, transparent);
	}
	.sponsor-logo-frame {
		display: flex;
		width: 3rem;
		height: 3rem;
		flex-shrink: 0;
		align-items: center;
		justify-content: center;
		border-radius: 0.75rem;
		border: 1px solid color-mix(in oklab, var(--color-surface-500) 34%, transparent);
		box-shadow:
			inset 0 0 0 1px color-mix(in oklab, var(--color-surface-50) 52%, transparent),
			0 3px 8px rgb(0 0 0 / 0.14);
	}
	.sponsor-logo-frame.logo-bg-light {
		background: color-mix(in oklab, var(--color-surface-50) 90%, var(--color-primary-500) 10%);
	}
	.sponsor-logo-frame.logo-bg-dark {
		background: color-mix(in oklab, var(--color-surface-950) 88%, var(--color-surface-50) 12%);
	}
	.sponsor-logo-frame.logo-bg-auto {
		background: color-mix(in oklab, var(--color-surface-500) 26%, transparent);
	}
	:global([data-color-mode='dark']) .sponsor-logo-frame {
		border-color: color-mix(in oklab, var(--color-surface-50) 20%, transparent);
		box-shadow:
			inset 0 0 0 1px color-mix(in oklab, var(--color-surface-50) 12%, transparent),
			0 3px 10px rgb(0 0 0 / 0.38);
	}
	.sponsor-logo-frame img {
		max-height: 2.2rem;
		max-width: 2.2rem;
		object-fit: contain;
	}
	.sponsor-content {
		flex: 1;
		min-width: 0;
	}
	.sponsor-name {
		font-size: 1.03rem;
		font-weight: 800;
		color: var(--color-surface-950);
		line-height: 1.25;
	}
	:global([data-color-mode='dark']) .sponsor-name {
		color: var(--color-surface-50);
	}
	.sponsor-text {
		font-size: 0.875rem;
		color: var(--color-surface-700);
		line-height: 1.35;
		margin-top: 0.25rem;
		display: -webkit-box;
		-webkit-line-clamp: 2;
		-webkit-box-orient: vertical;
		overflow: hidden;
	}
	:global([data-color-mode='dark']) .sponsor-text {
		color: var(--color-surface-200);
	}
	.sponsor-arrow {
		width: 1.1rem;
		height: 1.1rem;
		color: var(--color-surface-600);
		flex-shrink: 0;
		transition:
			transform 170ms ease,
			color 170ms ease;
	}
	:global([data-color-mode='dark']) .sponsor-arrow {
		color: var(--color-surface-200);
	}
	.sponsor-item-link:hover .sponsor-arrow {
		color: var(--color-primary-500);
		transform: translateX(3px);
	}
	:global([data-color-mode='dark']) .sponsor-item-link:hover .sponsor-arrow {
		color: var(--color-primary-300);
	}
</style>
