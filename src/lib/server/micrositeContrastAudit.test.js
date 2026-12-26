import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { createServer as createViteServer } from 'vite';
import { createGroupSiteBlock } from '#lib/microsites/blocks.js';
import {
	deriveMicrositeCapabilities,
	parseMicrositeResourceFilterState,
	scopeGroupAssetBuckets
} from '#lib/microsites/capabilities.js';
import { buildDefaultGroupSiteConfig, mergeGroupSiteConfig } from '#lib/microsites/config.js';
import {
	TBAG_COLORS,
	buildTempeBicycleActionGroupSite
} from '#lib/microsites/tempeBicycleActionGroup.js';
import {
	FALLBACK_PALETTES,
	buildMicrositeThemeStyle,
	normalizePalette
} from '#lib/microsites/theme.js';
import {
	THREE_FEET_PLEASE_COLORS,
	buildThreeFeetPleaseSite
} from '#lib/microsites/threeFeetPlease.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const VIRTUAL_AUDIT_SHELL_ID = '/__virtual_microsite_contrast_shell.svelte';
const VIRTUAL_AUDIT_SHELL_RESOLVED = path.resolve(
	repoRoot,
	'src/routes/[siteSlug]/__virtual_microsite_contrast_shell.svelte'
);

const TEST_COVER_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="1000" viewBox="0 0 1600 1000">
	<defs>
		<linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
			<stop offset="0%" stop-color="#F8FAFC" />
			<stop offset="48%" stop-color="#E0F2FE" />
			<stop offset="76%" stop-color="#FEF3C7" />
			<stop offset="100%" stop-color="#CBD5E1" />
		</linearGradient>
	</defs>
	<rect width="1600" height="1000" fill="url(#sky)" />
	<circle cx="1260" cy="180" r="140" fill="#FFFFFF" opacity="0.92" />
	<path d="M0 640 L480 520 L980 610 L1600 470 L1600 1000 L0 1000 Z" fill="#E2E8F0" />
	<path d="M0 780 L640 700 L1220 760 L1600 690 L1600 1000 L0 1000 Z" fill="#94A3B8" />
</svg>`;

const TEST_LOGO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128">
	<rect width="128" height="128" rx="24" fill="#155E75" />
	<circle cx="64" cy="64" r="34" fill="#F8FAFC" />
</svg>`;

/** @type {import('vite').ViteDevServer | null} */
let vite = null;
/** @type {http.Server | null} */
let httpServer = null;
/** @type {import('playwright').Browser | null} */
let browser = null;
/** @type {string} */
let httpOrigin = '';
/** @type {string | null} */
let viteCacheDir = null;
/** @type {Map<string, Record<string, any>>} */
const routeFixtures = new Map();

/**
 * @param {number} count
 * @param {string} slugPrefix
 * @returns {Array<Record<string, any>>}
 */
function buildMockPosts(count, slugPrefix) {
	/** @type {Array<Record<string, any>>} */
	const posts = [];
	for (let index = 1; index <= count; index += 1) {
		const day = String(((index - 1) % 28) + 1).padStart(2, '0');
		posts.push({
			id: `${slugPrefix}-post-${index}`,
			slug: `${slugPrefix}-update-${index}`,
			title: `Community Streets Update #${index}: Safer Crossings & Neighborhood Rides`,
			summary: `Field notes, council agenda highlights, and volunteer ride marshaling details for update #${index}.`,
			preview_text: `Field notes, council agenda highlights, and volunteer ride marshaling details for update #${index}.`,
			published_at: `2026-08-${day}T16:00:00.000Z`,
			updated_at: `2026-08-${day}T16:00:00.000Z`,
			estimated_read_minutes: 3
		});
	}
	return posts;
}

/**
 * @param {string} origin
 * @param {string} basePath
 */
function buildMockAssetBuckets(origin, basePath) {
	const rawBuckets = [
		{
			id: 'bucket-photos',
			slug: 'photos',
			name: 'Photos',
			description: 'Community ride and campaign photos.',
			asset_count: 3,
			image_assets: [
				{
					id: 'photo-1',
					title: 'Morning group roll-out',
					href: '/__test-cover.svg',
					file_url: '/__test-cover.svg',
					asset_kind: 'image',
					mime_type: 'image/svg+xml'
				},
				{
					id: 'photo-2',
					title: 'Protected bike lane ribbon cutting',
					href: '/__test-cover.svg',
					file_url: '/__test-cover.svg',
					asset_kind: 'image',
					mime_type: 'image/svg+xml'
				},
				{
					id: 'photo-3',
					title: 'Neighborhood safety ambassadors',
					href: '/__test-cover.svg',
					file_url: '/__test-cover.svg',
					asset_kind: 'image',
					mime_type: 'image/svg+xml'
				}
			],
			file_assets: [],
			link_assets: []
		},
		{
			id: 'bucket-maps',
			slug: 'maps-routes',
			name: 'Maps & Routes',
			description: 'Printable route maps and safe-corridor guides.',
			asset_count: 2,
			image_assets: [],
			file_assets: [
				{
					id: 'file-1',
					title: '2026 Safe Streets Corridor Map (PDF)',
					description: 'Low-stress neighborhood bike network map and crossing guide.',
					href: `${origin}/files/corridor-map.pdf`,
					file_name: 'corridor-map.pdf',
					file_size_bytes: 482100,
					mime_type: 'application/pdf',
					asset_kind: 'file'
				}
			],
			link_assets: [
				{
					id: 'link-1',
					title: 'Interactive Bikeway Map',
					description: 'Live municipal bikeway and trail status map.',
					href: 'https://example.org/bike-map',
					external_url: 'https://example.org/bike-map',
					asset_kind: 'link'
				}
			]
		},
		{
			id: 'bucket-governance',
			slug: 'governance',
			name: 'Governance & Guides',
			description: 'Bylaws, safety toolkits, and volunteer checklists.',
			asset_count: 1,
			image_assets: [],
			file_assets: [
				{
					id: 'file-2',
					title: 'Organization Bylaws & Safety Charter',
					description: 'Adopted board bylaws and ride leader safety expectations.',
					href: `${origin}/files/bylaws.pdf`,
					file_name: 'bylaws.pdf',
					file_size_bytes: 214000,
					mime_type: 'application/pdf',
					asset_kind: 'file'
				}
			],
			link_assets: []
		}
	];
	const assetBuckets = scopeGroupAssetBuckets(rawBuckets, { basePath });
	const photoBucket = assetBuckets.find((entry) => entry.slug === 'photos') || null;
	return { assetBuckets, photoBucket };
}

/**
 * @param {{
 *   origin: string,
 *   micrositeSlug: string,
 *   group: Record<string, any>,
 *   siteConfig: Record<string, any>,
 *   palette: Record<string, string> | null,
 *   themeMode?: 'custom' | 'repo',
 *   donationEnabled?: boolean,
 *   hasMembership?: boolean
 * }} options
 */
function buildSitePayload({
	origin,
	micrositeSlug,
	group,
	siteConfig,
	palette,
	themeMode = 'custom',
	donationEnabled = true,
	hasMembership = true
}) {
	const basePath = `/${micrositeSlug}`;
	const resolvedPalette =
		themeMode === 'repo' ? null : normalizePalette(palette || undefined, group.slug);
	const themeStyle =
		themeMode === 'repo'
			? ''
			: buildMicrositeThemeStyle({
					palette: resolvedPalette || undefined,
					fontPairing: siteConfig.font_pairing
				});
	const { assetBuckets, photoBucket } = buildMockAssetBuckets(origin, basePath);
	const newsPosts = buildMockPosts(3, micrositeSlug);
	const rides = [
		{
			id: `${micrositeSlug}-ride-1`,
			slug: `${micrositeSlug}-saturday-social-roll`,
			title: 'Saturday Morning Social Roll',
			next_occurrence_start: '2026-09-12T15:00:00.000Z',
			start_location_name: 'Downtown Civic Plaza',
			distance_miles: 18
		}
	];
	const volunteerEvents = [
		{
			id: `${micrositeSlug}-vol-1`,
			slug: `${micrositeSlug}-bike-valet-crew`,
			title: 'Community Bike Valet & Light Giveaway',
			event_start: '2026-09-19T16:00:00.000Z',
			location_name: 'Tempe Beach Park'
		}
	];
	const contactLinks = [
		{
			key: 'email',
			label: 'Email',
			value: group.public_contact_email || 'hello@example.org',
			href: `mailto:${group.public_contact_email || 'hello@example.org'}`
		},
		{
			key: 'instagram',
			label: 'Instagram',
			value: '@cyclingcommunity',
			href: 'https://instagram.com/cyclingcommunity'
		}
	];
	const membershipProgram = hasMembership
		? {
				id: `${micrositeSlug}-program`,
				enabled: true,
				access_mode: 'public',
				cta_label: 'Join',
				default_tier_id: 'tier-individual',
				policy_version: '1.0',
				policy_markdown: 'Members support safer streets, group rides, and local education.'
			}
		: null;
	const membershipTiers = hasMembership
		? [
				{
					id: 'tier-individual',
					name: 'Individual Member',
					description: 'Supports year-round rides, advocacy, and rider education.',
					billing_type: 'recurring',
					monthly_amount_cents: 500,
					annual_amount_cents: 4500
				},
				{
					id: 'tier-household',
					name: 'Household Supporter',
					description: 'Covers everyone in your household and funds community bike lights.',
					billing_type: 'recurring',
					monthly_amount_cents: 1000,
					annual_amount_cents: 9500
				}
			]
		: [];
	const trust = {
		isClaimed: true,
		ownerCount: 2,
		lastUpdatedAt: '2026-09-01T12:00:00.000Z'
	};
	const capabilities = deriveMicrositeCapabilities({
		group,
		siteConfig,
		contactLinks,
		trust,
		rides,
		widgetRides: rides,
		volunteerEvents,
		newsPosts,
		membershipProgram,
		membershipTiers,
		donationEnabled
	});

	return {
		group,
		micrositeSlug,
		isHostMounted: false,
		siteConfig,
		capabilities,
		theme: {
			dataTheme: '3fp',
			style: themeStyle,
			palette: resolvedPalette
		},
		siteUrl: `${origin}${basePath}`,
		previewPath: basePath,
		basePath,
		contactLinks,
		primaryCta: {
			key: 'join',
			label: 'Get involved',
			href: `${basePath}/join`
		},
		actions: [],
		stats: [
			{ label: 'Active members', value: '340+' },
			{ label: 'Weekly rides', value: '6' },
			{ label: 'Volunteer shifts', value: '24' }
		],
		taxonomy: {
			audiences: ['All ages & abilities', 'Commuters'],
			disciplines: ['Road', 'Urban & Utility'],
			skills: ['No-drop', 'Beginner welcoming']
		},
		weekSpotlight: {
			ride: rides[0],
			volunteer: volunteerEvents[0],
			news: newsPosts[0]
		},
		trust,
		announcementIsActive: Boolean(siteConfig.microsite_notice),
		storyParagraphs: [
			group.description ||
				'We bring neighbors and riders together for welcoming group rides, practical road-safety education, and better local bike infrastructure.',
			'New riders are welcome at every casual roll, and seasoned ride leaders share route notes before rolling out.'
		],
		assetBuckets,
		photoBucket,
		connectedInstagram: null,
		instagramPosts: [],
		instagramPostsSource: 'none',
		newsPosts,
		rides,
		widgetRides: rides,
		volunteerEvents,
		membershipProgram,
		membershipTiers,
		membershipFormFields: [],
		donationEnabled,
		donationUrl: group.slug === '3-feet-please' ? '/donate' : `/donate?group=${group.slug}`
	};
}

/**
 * @param {string} origin
 */
function seedAllRouteFixtures(origin) {
	routeFixtures.clear();

	// 1. Bike Tempe (TBAG)
	const tbagGroup = {
		id: 'group-tbag',
		slug: 'tempe-bicycle-action-group',
		microsite_slug: 'biketempe',
		name: 'Tempe Bicycle Action Group',
		city: 'Tempe',
		state_region: 'AZ',
		country: 'US',
		cover_photo_url: '/__test-cover.svg',
		logo_url: '/__test-logo.svg',
		public_contact_email: 'info@biketempe.org',
		membership_email_enabled: true,
		description:
			'Tempe Bicycle Action Group works to make bicycling a prominent, safe, and convenient way to get around and enjoy Tempe.'
	};
	const tbagConfig = buildTempeBicycleActionGroupSite({ group: tbagGroup });
	const tbagSite = buildSitePayload({
		origin,
		micrositeSlug: 'biketempe',
		group: tbagGroup,
		siteConfig: tbagConfig,
		palette: TBAG_COLORS,
		donationEnabled: true,
		hasMembership: true
	});
	const tbagHome = tbagConfig.site_pages.find((entry) => entry.is_home) || tbagConfig.site_pages[0];
	const tbagTakeAction = tbagConfig.site_pages.find((entry) => entry.slug === 'take-action');
	const tbagAbout = tbagConfig.site_pages.find((entry) => entry.slug === 'about');
	const tbagPosts24 = buildMockPosts(24, 'biketempe');

	routeFixtures.set('/biketempe', {
		routeKind: 'website',
		isMicrosite: true,
		isHostMounted: false,
		resolvedMicrositeSlug: null,
		site: tbagSite,
		currentPage: tbagHome
	});
	routeFixtures.set('/biketempe/take-action', {
		routeKind: 'website',
		isMicrosite: true,
		isHostMounted: false,
		resolvedMicrositeSlug: null,
		site: tbagSite,
		currentPage: tbagTakeAction
	});
	routeFixtures.set('/biketempe/about', {
		routeKind: 'website',
		isMicrosite: true,
		isHostMounted: false,
		resolvedMicrositeSlug: null,
		site: tbagSite,
		currentPage: tbagAbout
	});
	routeFixtures.set('/biketempe/updates', {
		routeKind: 'updates',
		isMicrosite: true,
		isHostMounted: false,
		resolvedMicrositeSlug: null,
		site: tbagSite,
		posts: tbagPosts24,
		openPost: null,
		initialOpenSlug: '',
		page: 1,
		pageSize: 24,
		totalCount: 24,
		search: ''
	});
	routeFixtures.set('/biketempe/assets', {
		routeKind: 'assets',
		isMicrosite: true,
		isHostMounted: false,
		resolvedMicrositeSlug: null,
		site: tbagSite,
		initialPanel: 'all',
		initialQuery: ''
	});
	routeFixtures.set('/biketempe/join', {
		routeKind: 'join',
		isMicrosite: true,
		isHostMounted: false,
		resolvedMicrositeSlug: null,
		site: tbagSite
	});
	routeFixtures.set('/biketempe/gallery', {
		routeKind: 'gallery',
		isMicrosite: true,
		isHostMounted: false,
		resolvedMicrositeSlug: null,
		site: tbagSite
	});

	// 2. 3 Feet Please (Advocacy flagship)
	const advocacyGroup = {
		id: 'group-3fp',
		slug: '3-feet-please',
		microsite_slug: '3feetplease',
		name: '3 Feet Please',
		city: 'Boulder',
		state_region: 'CO',
		country: 'US',
		cover_photo_url: '/__test-cover.svg',
		logo_url: '/__test-logo.svg',
		public_contact_email: 'hi@3fp.org',
		membership_email_enabled: true,
		description:
			'Making roads safer for cyclists through education, visible safe-passing reminders, and grassroots advocacy.'
	};
	const advocacyConfig = buildThreeFeetPleaseSite({ group: advocacyGroup });
	const advocacySite = buildSitePayload({
		origin,
		micrositeSlug: '3feetplease',
		group: advocacyGroup,
		siteConfig: advocacyConfig,
		palette: THREE_FEET_PLEASE_COLORS,
		donationEnabled: true,
		hasMembership: false
	});
	const advocacyHome =
		advocacyConfig.site_pages.find((entry) => entry.is_home) || advocacyConfig.site_pages[0];
	const advocacyLaws = advocacyConfig.site_pages.find((entry) => entry.slug === 'laws');
	const advocacyInvolved = advocacyConfig.site_pages.find((entry) => entry.slug === 'get-involved');
	const advocacySafety = advocacyConfig.site_pages.find((entry) => entry.slug === 'safety-tips');
	const advocacyPosts = buildMockPosts(8, '3feetplease');

	routeFixtures.set('/3feetplease', {
		routeKind: 'website',
		isMicrosite: true,
		isHostMounted: false,
		resolvedMicrositeSlug: null,
		site: advocacySite,
		currentPage: advocacyHome
	});
	routeFixtures.set('/3feetplease/laws', {
		routeKind: 'website',
		isMicrosite: true,
		isHostMounted: false,
		resolvedMicrositeSlug: null,
		site: advocacySite,
		currentPage: advocacyLaws
	});
	routeFixtures.set('/3feetplease/get-involved', {
		routeKind: 'website',
		isMicrosite: true,
		isHostMounted: false,
		resolvedMicrositeSlug: null,
		site: advocacySite,
		currentPage: advocacyInvolved
	});
	routeFixtures.set('/3feetplease/safety-tips', {
		routeKind: 'website',
		isMicrosite: true,
		isHostMounted: false,
		resolvedMicrositeSlug: null,
		site: advocacySite,
		currentPage: advocacySafety
	});
	routeFixtures.set('/3feetplease/assets', {
		routeKind: 'assets',
		isMicrosite: true,
		isHostMounted: false,
		resolvedMicrositeSlug: null,
		site: advocacySite,
		initialPanel: 'all',
		initialQuery: ''
	});
	routeFixtures.set('/3feetplease/updates', {
		routeKind: 'updates',
		isMicrosite: true,
		isHostMounted: false,
		resolvedMicrositeSlug: null,
		site: advocacySite,
		posts: advocacyPosts,
		openPost: null,
		initialOpenSlug: '',
		page: 1,
		pageSize: 12,
		totalCount: advocacyPosts.length,
		search: ''
	});

	// 3. Club microsites: immersive (bright amber), bold (dark navy), orbit (bright rose)
	/** @type {Array<{ slug: string, name: string, city: string, state: string, heroStyle: string, panelStyle: string, backgroundStyle: string, palette: Record<string, string>, includeAssets?: boolean }>} */
	const clubConfigs = [
		{
			slug: 'restonbikeclubrestonva',
			name: 'Reston Bike Club',
			city: 'Reston',
			state: 'VA',
			heroStyle: 'immersive',
			panelStyle: 'glass',
			backgroundStyle: 'cinematic',
			palette: FALLBACK_PALETTES[0],
			includeAssets: true
		},
		{
			slug: 'akronbicycleclubcopleyoh',
			name: 'Akron Bicycle Club',
			city: 'Copley',
			state: 'OH',
			heroStyle: 'bold',
			panelStyle: 'filled',
			backgroundStyle: 'aurora',
			palette: {
				primary: '#1B2A4A',
				secondary: '#0F172A',
				accent: '#B45309',
				surface: '#10161F'
			}
		},
		{
			slug: 'cascadepelotonseattlewa',
			name: 'Cascade Peloton Club',
			city: 'Seattle',
			state: 'WA',
			heroStyle: 'orbit',
			panelStyle: 'outlined',
			backgroundStyle: 'prism',
			palette: FALLBACK_PALETTES[2]
		}
	];

	for (const club of clubConfigs) {
		const clubGroup = {
			id: `group-${club.slug}`,
			slug: club.slug,
			microsite_slug: club.slug,
			name: club.name,
			city: club.city,
			state_region: club.state,
			country: 'US',
			cover_photo_url: '/__test-cover.svg',
			logo_url: '',
			public_contact_email: `hello@${club.slug}.org`,
			membership_email_enabled: true,
			usual_meeting_point: 'Town Green Pavilion',
			description: `${club.name} hosts weekly no-drop social rides, skills clinics, and regional trail stewardship days.`
		};
		const baseClubConfig = buildDefaultGroupSiteConfig(clubGroup);
		const customBlocks = [
			createGroupSiteBlock('hero', {
				overrides: {
					eyebrow: `${club.city}, ${club.state}`,
					title: `${club.name}`,
					button_label: 'Ride with us',
					button_url: '/join'
				}
			}),
			createGroupSiteBlock('story', {
				overrides: {
					eyebrow: 'About our club',
					title: 'Welcoming rides for every pace'
				}
			}),
			createGroupSiteBlock('events', {
				overrides: {
					eyebrow: 'This week',
					title: 'Upcoming rides, volunteer shifts & updates'
				}
			}),
			createGroupSiteBlock('donation', {
				overrides: {
					eyebrow: 'Trail & Youth Fund',
					title: 'Chip in for youth helmets and trail maintenance',
					body: 'Every gift funds youth safety clinics and public repair stands.'
				}
			}),
			createGroupSiteBlock('gallery', {
				overrides: {
					eyebrow: 'Club gallery',
					title: 'Moments from the road'
				}
			}),
			createGroupSiteBlock('email_signup', {
				overrides: {
					eyebrow: 'Weekly ride sheet',
					title: 'Get Friday route notes by email'
				}
			}),
			createGroupSiteBlock('contact', {
				overrides: {
					eyebrow: 'Get in touch',
					title: `Connect with ${club.name}`
				}
			})
		];
		const mergedClubConfig = mergeGroupSiteConfig(baseClubConfig, {
			hero_style: club.heroStyle,
			panel_style: club.panelStyle,
			background_style: club.backgroundStyle,
			theme_mode: 'custom',
			theme_colors: club.palette,
			microsite_notice: 'Helmet & rear blinky light required on all Tuesday twilight rides.',
			microsite_notice_href: '/join',
			new_rider_note: 'Arrive 15 minutes early for a quick group-riding briefing.',
			faq_1_q: 'Do I need to be a member for my first ride?',
			faq_1_a: 'Guests are welcome on up to two introductory rides before joining.',
			faq_2_q: 'What pace groups roll out?',
			faq_2_a: 'We split into casual (12-14 mph), tempo (16-18 mph), and spirited groups.',
			page_blocks: customBlocks,
			site_pages: [
				{
					...baseClubConfig.site_pages[0],
					is_home: true,
					blocks: customBlocks
				}
			]
		});
		const clubSite = buildSitePayload({
			origin,
			micrositeSlug: club.slug,
			group: clubGroup,
			siteConfig: mergedClubConfig,
			palette: club.palette,
			donationEnabled: true,
			hasMembership: true
		});
		routeFixtures.set(`/${club.slug}`, {
			routeKind: 'website',
			isMicrosite: true,
			isHostMounted: false,
			resolvedMicrositeSlug: null,
			site: clubSite,
			currentPage: mergedClubConfig.site_pages[0]
		});
		if (club.includeAssets) {
			routeFixtures.set(`/${club.slug}/assets`, {
				routeKind: 'assets',
				isMicrosite: true,
				isHostMounted: false,
				resolvedMicrositeSlug: null,
				site: clubSite,
				initialPanel: 'all',
				initialQuery: ''
			});
		}
	}

	// 4. Repo-theme microsite (data-theme="3fp" with empty inline style)
	const repoClubGroup = {
		id: 'group-repothemeclub',
		slug: 'repothemeclub',
		microsite_slug: 'repothemeclub',
		name: 'Desert Sun Cycling Club',
		city: 'Phoenix',
		state_region: 'AZ',
		country: 'US',
		cover_photo_url: '/__test-cover.svg',
		logo_url: '',
		website_url: 'https://desertsun.example.org',
		public_contact_email: 'hello@desertsun.example.org',
		membership_email_enabled: true,
		usual_meeting_point: 'Papago Park Trailhead',
		specific_meeting_point_address: '625 N Galvin Pkwy, Phoenix, AZ 85008',
		latitude: 33.4555,
		longitude: -111.9478,
		description:
			'Desert Sun Cycling Club hosts weekly no-drop rides, safe-passing outreach, and local route guides.'
	};
	const baseRepoConfig = buildDefaultGroupSiteConfig(repoClubGroup);
	const repoBlocks = [
		createGroupSiteBlock('hero', {
			overrides: {
				eyebrow: 'Phoenix, AZ',
				title: 'Desert Sun Cycling Club',
				button_label: 'Ride with us',
				button_url: '/join'
			}
		}),
		createGroupSiteBlock('story', {
			overrides: {
				eyebrow: 'About our club',
				title: 'Welcoming rides across the valley'
			}
		}),
		createGroupSiteBlock('events', {
			overrides: {
				eyebrow: 'This week',
				title: 'Upcoming rides & volunteer shifts'
			}
		}),
		createGroupSiteBlock('donation', {
			overrides: {
				eyebrow: 'Community Bike Fund',
				title: 'Support free bike lights and youth helmets',
				body: 'Every gift helps riders stay visible at dusk.'
			}
		}),
		createGroupSiteBlock('gallery', {
			overrides: {
				eyebrow: 'Club gallery',
				title: 'Moments from the road'
			}
		}),
		createGroupSiteBlock('text', {
			overrides: {
				eyebrow: 'Route library',
				title: 'Explore local bikeways',
				body: 'Check our route handbook at https://desertsun.example.org/routes before rolling out.'
			}
		}),
		createGroupSiteBlock('contact', {
			overrides: {
				eyebrow: 'Get in touch',
				title: 'Connect with Desert Sun Cycling Club'
			}
		})
	];
	const mergedRepoConfig = mergeGroupSiteConfig(baseRepoConfig, {
		hero_style: 'immersive',
		panel_style: 'glass',
		background_style: 'cinematic',
		theme_mode: 'repo',
		new_rider_note:
			'Review rider etiquette at https://desertsun.example.org/safety before joining.',
		page_blocks: repoBlocks,
		site_pages: [
			{
				...baseRepoConfig.site_pages[0],
				is_home: true,
				blocks: repoBlocks
			}
		]
	});
	const repoClubSite = buildSitePayload({
		origin,
		micrositeSlug: 'repothemeclub',
		group: repoClubGroup,
		siteConfig: mergedRepoConfig,
		palette: null,
		themeMode: 'repo',
		donationEnabled: true,
		hasMembership: true
	});
	routeFixtures.set('/repothemeclub', {
		routeKind: 'website',
		isMicrosite: true,
		isHostMounted: false,
		resolvedMicrositeSlug: null,
		site: repoClubSite,
		currentPage: mergedRepoConfig.site_pages[0]
	});
	routeFixtures.set('/repothemeclub/assets', {
		routeKind: 'assets',
		isMicrosite: true,
		isHostMounted: false,
		resolvedMicrositeSlug: null,
		site: repoClubSite,
		initialPanel: 'all',
		initialQuery: ''
	});
	const repoAdvocacySite = buildSitePayload({
		origin,
		micrositeSlug: 'repotheme3fp',
		group: { ...advocacyGroup, microsite_slug: 'repotheme3fp' },
		siteConfig: { ...advocacyConfig, theme_mode: 'repo' },
		palette: null,
		themeMode: 'repo',
		donationEnabled: true,
		hasMembership: false
	});
	routeFixtures.set('/repotheme3fp/assets', {
		routeKind: 'assets',
		isMicrosite: true,
		isHostMounted: false,
		resolvedMicrositeSlug: null,
		site: repoAdvocacySite,
		initialPanel: 'all',
		initialQuery: ''
	});
}

before(async () => {
	viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), '3fp-microsite-contrast-audit-'));
	/** @type {(req: http.IncomingMessage, res: http.ServerResponse) => void} */
	let requestListener = (_req, res) => {
		res.statusCode = 503;
		res.end();
	};
	httpServer = http.createServer((req, res) => requestListener(req, res));
	await new Promise((resolveListen) =>
		httpServer?.listen(0, '127.0.0.1', () => resolveListen(undefined))
	);
	const address = httpServer.address();
	if (!address || typeof address === 'string') {
		throw new Error('Expected TCP test server address');
	}
	httpOrigin = `http://127.0.0.1:${address.port}`;
	seedAllRouteFixtures(httpOrigin);

	const clientShellSource = `<script>
	import MicrositeLayout from '/src/routes/[siteSlug]/+layout.svelte';
	import WebsitePage from '/src/routes/[siteSlug]/+page.svelte';
	import UpdatesPage from '/src/routes/[siteSlug]/updates/+page.svelte';
	import AssetsPage from '/src/routes/[siteSlug]/assets/+page.svelte';
	import GalleryPage from '/src/routes/[siteSlug]/gallery/+page.svelte';
	import JoinPage from '/src/routes/[siteSlug]/join/+page.svelte';

	let { data } = $props();
</script>

<MicrositeLayout {data}>
	{#if data.routeKind === 'updates'}
		<UpdatesPage {data} />
	{:else if data.routeKind === 'assets'}
		<AssetsPage {data} />
	{:else if data.routeKind === 'gallery'}
		<GalleryPage {data} />
	{:else if data.routeKind === 'join'}
		<JoinPage {data} />
	{:else}
		<WebsitePage {data} />
	{/if}
</MicrositeLayout>
`;

	const virtualModules = {
		'$app/navigation': `
			export async function goto(url, options = {}) {
				if (typeof window !== 'undefined' && window.history?.replaceState) {
					const target = url instanceof URL ? url.toString() : String(url);
					window.history.replaceState(options.state || {}, '', target);
				}
			}
		`,
		'$app/state': `
			export const page = {
				get url() {
					const href = globalThis.location?.href ?? 'https://3fp.org/biketempe';
					return new URL(href);
				},
				get params() {
					const pathname = globalThis.location?.pathname ?? '/biketempe';
					const parts = pathname.split('/').filter(Boolean);
					return {
						siteSlug: parts[0] || '',
						pageSlug: parts[1] || ''
					};
				}
			};
		`,
		'virtual:microsite-contrast-client': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import Shell from '${VIRTUAL_AUDIT_SHELL_ID}';
			const target = document.getElementById('app');
			target.innerHTML = '';
			mount(Shell, {
				target,
				props: {
					data: window.__FIXTURE_DATA
				}
			});
			window.__TEST_READY = true;
		`,
		'$app/env/private': `
			export const SUPABASE_SERVICE_ROLE_KEY = '';
			export const SUPABASE_URL = '';
		`,
		'$app/env/public': `
			export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
			export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder';
		`,
		'$env/dynamic/private': `
			export const env = {};
		`,
		'$env/dynamic/public': `
			export const env = {
				PUBLIC_SUPABASE_URL: 'https://ci-placeholder.supabase.co',
				PUBLIC_SUPABASE_ANON_KEY: 'ci-placeholder'
			};
		`,
		'$env/static/public': `
			export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
			export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder';
		`
	};

	vite = await createViteServer({
		root: repoRoot,
		cacheDir: viteCacheDir,
		configFile: false,
		appType: 'custom',
		logLevel: 'error',
		server: {
			middlewareMode: true,
			hmr: false,
			ws: { server: httpServer },
			watch: null
		},
		optimizeDeps: {
			entries: [
				'src/routes/[siteSlug]/+layout.svelte',
				'src/routes/[siteSlug]/+page.svelte',
				'src/routes/[siteSlug]/updates/+page.svelte',
				'src/routes/[siteSlug]/assets/+page.svelte',
				'src/routes/[siteSlug]/gallery/+page.svelte',
				'src/routes/[siteSlug]/join/+page.svelte'
			]
		},
		resolve: {
			alias: {
				'#lib': path.join(repoRoot, 'src/lib'),
				$lib: path.join(repoRoot, 'src/lib')
			}
		},
		plugins: [
			{
				name: 'microsite-contrast-virtual-modules',
				resolveId(id) {
					if (id === VIRTUAL_AUDIT_SHELL_ID) return VIRTUAL_AUDIT_SHELL_RESOLVED;
					if (id in virtualModules) return `\0${id}`;
					return null;
				},
				load(id) {
					if (id === VIRTUAL_AUDIT_SHELL_RESOLVED) return clientShellSource;
					if (id.startsWith('\0')) {
						const key = id.slice(1);
						if (key in virtualModules) {
							return virtualModules[/** @type {keyof typeof virtualModules} */ (key)];
						}
					}
					return null;
				}
			},
			svelte({ preprocess: vitePreprocess() }),
			tailwindcss()
		]
	});
	await vite.waitForRequestsIdle?.();

	requestListener = async (req, res) => {
		try {
			const url = new URL(req.url || '/', httpOrigin);
			if (url.pathname === '/__test-cover.svg') {
				res.statusCode = 200;
				res.setHeader('content-type', 'image/svg+xml; charset=utf-8');
				res.end(TEST_COVER_SVG);
				return;
			}
			if (url.pathname === '/__test-logo.svg') {
				res.statusCode = 200;
				res.setHeader('content-type', 'image/svg+xml; charset=utf-8');
				res.end(TEST_LOGO_SVG);
				return;
			}
			const baseFixture = routeFixtures.get(url.pathname);
			if (baseFixture) {
				/** @type {Record<string, any>} */
				let pageData = baseFixture;
				if (baseFixture.routeKind === 'assets' && url.search) {
					const parsed = parseMicrositeResourceFilterState(url.searchParams);
					pageData = {
						...baseFixture,
						initialPanel: parsed.panel,
						initialQuery: parsed.query
					};
				}
				const serialized = JSON.stringify(pageData).replace(/</g, '\\u003c');
				// Intentionally matches src/app.html: <html lang="en" data-theme="3fp" class="dark">
				const rawHtml = `<!doctype html>
<html lang="en" data-theme="3fp" class="dark">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="icon" href="data:," />
</head>
<body style="margin:0">
	<div id="app"></div>
	<script>window.__FIXTURE_DATA = ${serialized};</script>
	<script type="module" src="/@id/__x00__virtual:microsite-contrast-client"></script>
</body>
</html>`;
				if (!vite) {
					throw new Error('Vite server is not initialized');
				}
				const html = await vite.transformIndexHtml(url.pathname, rawHtml);
				res.statusCode = 200;
				res.setHeader('content-type', 'text/html; charset=utf-8');
				res.end(html);
				return;
			}
			vite?.middlewares(req, res);
		} catch (err) {
			res.statusCode = 500;
			res.end(String(/** @type {any} */ (err)?.stack || err));
		}
	};

	browser = await chromium.launch({ headless: true, args: ['--disable-gpu'] });
});

after(async () => {
	if (browser) {
		await browser.close();
		browser = null;
	}
	if (vite) {
		await vite.close();
		vite = null;
	}
	if (httpServer) {
		httpServer.closeAllConnections?.();
		await new Promise((resolveClose) => httpServer?.close(() => resolveClose(undefined)));
		httpServer = null;
	}
	if (viteCacheDir) {
		fs.rmSync(viteCacheDir, { recursive: true, force: true });
		viteCacheDir = null;
	}
});

/**
 * Renders `routePath` in `colorMode` (`'light'` or `'dark'`), captures a glyph-free background
 * screenshot so real rendered gradients/overlays/photos/backdrop-filters are sampled without
 * glyph stroke contamination, and evaluates WCAG 2.2 SC 1.4.3 contrast on all visible text nodes.
 *
 * @param {import('playwright').Page} page
 * @param {string} routePath
 * @param {'light' | 'dark'} colorMode
 * @param {{ screenshotPath?: string, screenshotScrollSelector?: string }} [options]
 */
async function auditRouteContrast(page, routePath, colorMode, options = {}) {
	await page.goto(`${httpOrigin}${routePath}`, { waitUntil: 'domcontentloaded' });
	await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));
	await page.waitForSelector(`.microsite-shell[data-color-mode="${colorMode}"]`);

	// Ensure content-visibility: auto sections lay out, animations settle, and fixed shell backgrounds paint across fullPage height
	await page.addStyleTag({
		content: `
			.microsite-shell,
			.microsite-shell * {
				animation: none !important;
				transition: none !important;
			}
			.microsite-shell {
				background-attachment: scroll !important;
			}
			.microsite-shell .microsite-page > section,
			.microsite-shell .microsite-updates-page > section {
				content-visibility: visible !important;
			}
		`
	});
	if (routePath === '/3feetplease/laws') {
		await page.evaluate(() => {
			const firstLaw = document.querySelector('details.law-entry');
			if (firstLaw instanceof HTMLDetailsElement) {
				firstLaw.open = true;
			}
		});
	}
	await page.evaluate(async () => {
		const imgs = Array.from(document.querySelectorAll('img'));
		await Promise.all(
			imgs.map((img) => (img.complete ? Promise.resolve() : img.decode().catch(() => undefined)))
		);
		await new Promise((resolveFrame) => requestAnimationFrame(() => resolveFrame(undefined)));
	});
	// Full-page screenshots do not always paint below-the-fold content until it has been scrolled
	// into view. Walk the viewport through the page before collecting text and pixels so the audit
	// sees the rendered content and backgrounds rather than the shell color behind unpainted areas.
	await page.evaluate(async () => {
		const root = document.documentElement;
		const previousScrollBehavior = root.style.scrollBehavior;
		root.style.scrollBehavior = 'auto';
		const viewportHeight = window.innerHeight;
		const documentHeight = root.scrollHeight;
		if (documentHeight > viewportHeight) {
			for (let top = 0; top < documentHeight; top += viewportHeight) {
				window.scrollTo(0, top);
				await new Promise((resolveFrame) => requestAnimationFrame(() => resolveFrame(undefined)));
			}
		}
		root.style.scrollBehavior = previousScrollBehavior;
		window.scrollTo(0, 0);
		await new Promise((resolveFrame) => requestAnimationFrame(() => resolveFrame(undefined)));
	});

	if (options.screenshotPath) {
		if (options.screenshotScrollSelector) {
			await page.evaluate((sel) => {
				const target = document.querySelector(sel);
				if (target) {
					const top = Math.max(0, target.getBoundingClientRect().top + window.scrollY - 96);
					window.scrollTo(0, top);
				}
			}, options.screenshotScrollSelector);
		}
		await page.screenshot({
			path: options.screenshotPath,
			fullPage: false,
			animations: 'disabled'
		});
		if (options.screenshotScrollSelector) {
			await page.evaluate(() => window.scrollTo(0, 0));
		}
	}

	// Collect all visible text node rects + computed foreground colors at scrollY = 0
	const textTargets = await page.evaluate(() => {
		const colorCanvas = document.createElement('canvas');
		colorCanvas.width = 1;
		colorCanvas.height = 1;
		const colorCtx = colorCanvas.getContext('2d', { willReadFrequently: true });

		/**
		 * @param {string} cssColor
		 * @returns {{ r: number, g: number, b: number, a: number }}
		 */
		function parseCssRgba(cssColor) {
			if (!colorCtx || !cssColor) return { r: 0, g: 0, b: 0, a: 1 };
			colorCtx.clearRect(0, 0, 1, 1);
			colorCtx.fillStyle = cssColor;
			colorCtx.fillRect(0, 0, 1, 1);
			const pixel = colorCtx.getImageData(0, 0, 1, 1).data;
			return { r: pixel[0], g: pixel[1], b: pixel[2], a: pixel[3] / 255 };
		}

		/**
		 * @param {Element} element
		 * @returns {{ hidden: boolean, opacity: number }}
		 */
		function inspectAncestors(element) {
			const closedDetails = element.closest('details:not([open])');
			if (closedDetails) {
				const summary = element.closest('summary');
				if (!summary || summary.parentElement !== closedDetails) {
					return { hidden: true, opacity: 0 };
				}
			}
			let opacity = 1;
			/** @type {Element | null} */
			let cur = element;
			while (cur) {
				if (
					cur.matches?.(
						'svg, script, style, noscript, template, [aria-hidden="true"], .sr-only, .join-honeypot'
					)
				) {
					return { hidden: true, opacity: 0 };
				}
				const cs = window.getComputedStyle(cur);
				if (cs.display === 'none' || cs.visibility === 'hidden') {
					return { hidden: true, opacity: 0 };
				}
				if (cs.clip === 'rect(0px, 0px, 0px, 0px)' || cs.clipPath === 'inset(50%)') {
					return { hidden: true, opacity: 0 };
				}
				const op = Number.parseFloat(cs.opacity || '1');
				if (Number.isFinite(op)) opacity *= op;
				cur = cur.parentElement;
			}
			return { hidden: opacity <= 0.02, opacity };
		}

		/**
		 * @param {Element} el
		 * @returns {string}
		 */
		function describeElement(el) {
			const parts = [];
			/** @type {Element | null} */
			let cur = el;
			for (let depth = 0; cur && depth < 3; depth += 1) {
				const tag = cur.tagName.toLowerCase();
				const cls = (cur.getAttribute('class') || '')
					.split(/\s+/)
					.filter((token) => token && !token.startsWith('svelte-'))
					.join('.');
				parts.unshift(cls ? `${tag}.${cls}` : tag);
				cur = cur.parentElement;
			}
			return parts.join(' > ');
		}

		/** @type {Array<{ text: string, selector: string, classes: string, parentClasses: string, fg: { r: number, g: number, b: number, a: number }, fontSizePx: number, numericWeight: number, minRatio: number, inFixedNav: boolean, rect: { x: number, y: number, width: number, height: number } }>} */
		const collected = [];
		const shell = document.querySelector('.microsite-shell');
		if (!shell) return collected;

		const walker = document.createTreeWalker(shell, NodeFilter.SHOW_TEXT);
		let currentNode = walker.nextNode();
		while (currentNode) {
			const rawText = (currentNode.nodeValue || '').replace(/\s+/g, ' ').trim();
			const parentEl = currentNode.parentElement;
			if (rawText && parentEl) {
				const ancestorState = inspectAncestors(parentEl);
				if (!ancestorState.hidden) {
					const range = document.createRange();
					range.selectNodeContents(currentNode);
					const rects = Array.from(range.getClientRects()).filter(
						(rect) => rect.width >= 2 && rect.height >= 2
					);
					if (rects.length > 0) {
						const rect = rects[0];
						const cs = window.getComputedStyle(parentEl);
						const fg = parseCssRgba(cs.color);
						const fontSizePx = Number.parseFloat(cs.fontSize || '16') || 16;
						const rawWeight = cs.fontWeight || '400';
						const numericWeight =
							rawWeight === 'bold'
								? 700
								: rawWeight === 'normal'
									? 400
									: Number.parseInt(rawWeight, 10) || 400;
						const isLargeText = fontSizePx >= 24 || (fontSizePx >= 18.66 && numericWeight >= 700);
						const inFixedNav = Boolean(parentEl.closest('.microsite-nav-shell'));
						collected.push({
							text: rawText.slice(0, 64),
							selector: describeElement(parentEl),
							classes: parentEl.className || '',
							parentClasses: parentEl.parentElement?.className || '',
							fg: {
								r: fg.r,
								g: fg.g,
								b: fg.b,
								a: fg.a * ancestorState.opacity
							},
							fontSizePx,
							numericWeight,
							minRatio: isLargeText ? 3.0 : 4.5,
							inFixedNav,
							rect: {
								x: rect.left + window.scrollX,
								y: rect.top + window.scrollY,
								width: rect.width,
								height: rect.height
							}
						});
					}
				}
			}
			currentNode = walker.nextNode();
		}
		return collected;
	});

	// Hide text ink only (preserving all backgrounds, borders, images, overlays, and glass blurs)
	const probeStyle = await page.addStyleTag({
		content: `
			.microsite-shell,
			.microsite-shell *,
			.microsite-shell *::before,
			.microsite-shell *::after {
				color: transparent !important;
				-webkit-text-fill-color: transparent !important;
				text-shadow: none !important;
				caret-color: transparent !important;
			}
		`
	});
	const bgPngBuffer = await page.screenshot({ fullPage: true, animations: 'disabled' });
	await probeStyle.evaluate((el) => {
		el.parentNode?.removeChild(el);
	});

	const bgBase64 = bgPngBuffer.toString('base64');
	const results = await page.evaluate(
		/**
		 * @param {{
		 *   targets: typeof textTargets,
		 *   pngBase64: string
		 * }} payload
		 */
		async ({ targets, pngBase64 }) => {
			const response = await fetch(`data:image/png;base64,${pngBase64}`);
			const blob = await response.blob();
			const bitmap = await createImageBitmap(blob);
			const canvas = document.createElement('canvas');
			const canvasWidth = bitmap.width;
			const canvasHeight = bitmap.height;
			canvas.width = canvasWidth;
			canvas.height = canvasHeight;
			const ctx = canvas.getContext('2d', { willReadFrequently: true });
			if (!ctx) throw new Error('Unable to acquire 2d context');
			ctx.drawImage(bitmap, 0, 0);
			bitmap.close();
			const imageData = ctx.getImageData(0, 0, canvasWidth, canvasHeight).data;
			const dpr = window.devicePixelRatio || 1;

			/**
			 * @param {number} r
			 * @param {number} g
			 * @param {number} b
			 */
			function relLuminance(r, g, b) {
				const lin = [r, g, b].map((ch) => {
					const s = ch / 255;
					return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
				});
				return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
			}

			/**
			 * @param {{ r: number, g: number, b: number }} c1
			 * @param {{ r: number, g: number, b: number }} c2
			 */
			function g18Ratio(c1, c2) {
				const l1 = relLuminance(c1.r, c1.g, c1.b);
				const l2 = relLuminance(c2.r, c2.g, c2.b);
				return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
			}

			/**
			 * @param {{ r: number, g: number, b: number }} c
			 */
			function toHex(c) {
				return `#${[c.r, c.g, c.b]
					.map((v) =>
						Math.max(0, Math.min(255, Math.round(v)))
							.toString(16)
							.padStart(2, '0')
					)
					.join('')
					.toUpperCase()}`;
			}

			return targets.map((item) => {
				const sampleFractions = [0.2, 0.35, 0.5, 0.65, 0.8];
				const cy = Math.max(
					0,
					Math.min(canvasHeight - 1, Math.round((item.rect.y + item.rect.height * 0.5) * dpr))
				);
				/** @type {Array<{ ratio: number, bgHex: string, fgHex: string }>} */
				const samples = [];
				for (const frac of sampleFractions) {
					const cx = Math.max(
						0,
						Math.min(canvasWidth - 1, Math.round((item.rect.x + item.rect.width * frac) * dpr))
					);
					const offset = (cy * canvasWidth + cx) * 4;
					const bg = {
						r: imageData[offset],
						g: imageData[offset + 1],
						b: imageData[offset + 2]
					};
					const alpha = Math.max(0, Math.min(1, item.fg.a));
					const compositedFg = {
						r: item.fg.r * alpha + bg.r * (1 - alpha),
						g: item.fg.g * alpha + bg.g * (1 - alpha),
						b: item.fg.b * alpha + bg.b * (1 - alpha)
					};
					samples.push({
						ratio: g18Ratio(compositedFg, bg),
						bgHex: toHex(bg),
						fgHex: toHex(compositedFg)
					});
				}
				samples.sort((a, b) => a.ratio - b.ratio);
				const median = samples[Math.floor(samples.length / 2)];
				const minSample = samples[0];
				return {
					...item,
					ratio: median.ratio,
					minSampleRatio: minSample.ratio,
					bgHex: median.bgHex,
					fgHex: median.fgHex
				};
			});
		},
		{ targets: textTargets, pngBase64: bgBase64 }
	);

	const htmlHasDarkClass = await page.evaluate(() =>
		document.documentElement.classList.contains('dark')
	);
	assert.equal(htmlHasDarkClass, true, 'Expected <html class="dark"> to remain active on :root');

	const failures = results.filter((entry) => entry.ratio + 0.01 < entry.minRatio);
	return { results, failures };
}

test('Playwright pixel-contrast audit verifies zero WCAG 2.2 SC 1.4.3 failures across 17 microsite routes in light and dark modes', async () => {
	assert.ok(browser, 'Expected Chromium browser instance');
	const saveScreenshots = process.env.SAVE_CONTRAST_SCREENSHOTS === '1';

	/** @type {Array<string>} */
	const routes = [
		'/biketempe',
		'/biketempe/take-action',
		'/biketempe/about',
		'/biketempe/updates',
		'/biketempe/assets',
		'/biketempe/join',
		'/biketempe/gallery',
		'/3feetplease',
		'/3feetplease/laws',
		'/3feetplease/get-involved',
		'/3feetplease/safety-tips',
		'/3feetplease/assets',
		'/3feetplease/updates',
		'/restonbikeclubrestonva',
		'/restonbikeclubrestonva/assets',
		'/akronbicycleclubcopleyoh',
		'/cascadepelotonseattlewa'
	];
	assert.ok(routes.length >= 15, 'Expected at least 15 microsite routes');

	/** @type {Record<string, { path: string, scrollSelector?: string }>} */
	const screenshotMap = {
		'/biketempe/take-action|dark': {
			path: '/tmp/biketempe-dark.png',
			scrollSelector: '.custom-content-section'
		},
		'/biketempe/updates|light': {
			path: '/tmp/biketempe-updates-light.png'
		},
		'/3feetplease|light': {
			path: '/tmp/3feetplease-home-light.png'
		},
		'/3feetplease/laws|dark': {
			path: '/tmp/3feetplease-laws-dark.png',
			scrollSelector: '.laws-directory-card'
		},
		'/restonbikeclubrestonva|light': {
			path: '/tmp/reston-club-light.png'
		},
		'/3feetplease/assets|light': {
			path: '/tmp/3feetplease-assets-light.png'
		}
	};

	const storageKey = '3fp-microsite-color-mode';
	const lightContext = await browser.newContext({
		viewport: { width: 1360, height: 900 },
		reducedMotion: 'reduce'
	});
	const darkContext = await browser.newContext({
		viewport: { width: 1360, height: 900 },
		reducedMotion: 'reduce'
	});

	try {
		await lightContext.addInitScript(
			({ key }) => {
				try {
					window.localStorage.setItem(key, 'light');
				} catch {
					// ignore
				}
			},
			{ key: storageKey }
		);
		await darkContext.addInitScript(
			({ key }) => {
				try {
					window.localStorage.setItem(key, 'dark');
				} catch {
					// ignore
				}
			},
			{ key: storageKey }
		);

		/** @type {Array<string>} */
		const allFailures = [];

		/**
		 * @param {import('playwright').Page} page
		 * @param {string} routePath
		 * @param {'light' | 'dark'} colorMode
		 */
		const verifySingleRouteMode = async (page, routePath, colorMode) => {
			const screenshotKey = `${routePath}|${colorMode}`;
			const screenshotSpec =
				saveScreenshots && screenshotKey in screenshotMap
					? screenshotMap[screenshotKey]
					: undefined;

			const { results, failures } = await auditRouteContrast(page, routePath, colorMode, {
				screenshotPath: screenshotSpec?.path,
				screenshotScrollSelector: screenshotSpec?.scrollSelector
			});

			assert.ok(
				results.length >= 8,
				`Expected rendered text nodes on ${routePath} (${colorMode}), found ${results.length}`
			);

			for (const fail of failures) {
				allFailures.push(
					`${routePath} [${colorMode}] "${fail.text}" (${fail.selector}): ${fail.ratio.toFixed(2)}:1 < ${fail.minRatio}:1 (fg ${fail.fgHex} on bg ${fail.bgHex})`
				);
			}

			// Route-specific acceptance criteria assertions
			if (routePath === '/biketempe/updates' && colorMode === 'light') {
				const readButtons = results.filter(
					(item) => item.text === 'Read' && item.selector.includes('preset-tonal-primary')
				);
				assert.equal(
					readButtons.length,
					24,
					`Expected 24 .preset-tonal-primary Read buttons on /biketempe/updates, got ${readButtons.length}`
				);
				for (const btn of readButtons) {
					assert.ok(
						btn.ratio >= 4.5,
						`Expected /biketempe/updates light Read button >= 4.5:1 under html.dark, got ${btn.ratio.toFixed(2)}:1 (${btn.fgHex} on ${btn.bgHex})`
					);
				}
			}

			if (
				(routePath === '/biketempe' || routePath === '/biketempe/take-action') &&
				colorMode === 'dark'
			) {
				const tbagPrimaryButtons = results.filter(
					(item) =>
						item.selector.includes('custom-content-button') ||
						item.selector.includes('preset-filled-primary-500')
				);
				assert.ok(
					tbagPrimaryButtons.length >= 1,
					`Expected dark-mode primary action buttons on ${routePath}`
				);
				for (const btn of tbagPrimaryButtons) {
					assert.ok(
						btn.ratio >= 8.5,
						`Expected dark-mode TBAG primary button "${btn.text}" on ${routePath} >= 8.5:1, got ${btn.ratio.toFixed(2)}:1 (${btn.fgHex} on ${btn.bgHex})`
					);
				}
			}

			if (routePath === '/biketempe/about' && colorMode === 'dark') {
				const faqLabel = results.find((item) => item.selector.includes('about-faq-label'));
				assert.ok(faqLabel, 'Expected .about-faq-label on /biketempe/about');
				assert.ok(
					faqLabel.ratio >= 4.5,
					`Expected dark-mode .about-faq-label >= 4.5:1, got ${faqLabel.ratio.toFixed(2)}:1`
				);
			}

			if (routePath === '/3feetplease') {
				const galleryLabel = results.find((item) => item.selector.includes('gallery-label'));
				assert.ok(galleryLabel, `Expected .gallery-label on /3feetplease (${colorMode})`);
				assert.ok(
					galleryLabel.ratio >= 4.5,
					`Expected /3feetplease (${colorMode}) .gallery-label >= 4.5:1, got ${galleryLabel.ratio.toFixed(2)}:1 (${galleryLabel.fgHex} on ${galleryLabel.bgHex})`
				);
			}

			if (routePath === '/3feetplease/laws' && colorMode === 'dark') {
				const lawCodes = results.filter((item) => item.selector.includes('law-entry-code'));
				assert.ok(
					lawCodes.length >= 50,
					`Expected >= 50 .law-entry-code state badges on /3feetplease/laws, got ${lawCodes.length}`
				);
				for (const badge of lawCodes) {
					assert.ok(
						badge.ratio >= 4.5,
						`Expected dark-mode .law-entry-code "${badge.text}" >= 4.5:1, got ${badge.ratio.toFixed(2)}:1 (${badge.fgHex} on ${badge.bgHex})`
					);
				}
				const filterPills = results.filter((item) =>
					item.selector.includes('laws-directory-filters')
				);
				assert.ok(
					filterPills.length >= 6,
					`Expected laws-directory-filters pills and counts on /3feetplease/laws, got ${filterPills.length}`
				);
				for (const pill of filterPills) {
					assert.ok(
						pill.ratio >= 4.5,
						`Expected dark-mode laws filter pill "${pill.text}" >= 4.5:1, got ${pill.ratio.toFixed(2)}:1 (${pill.fgHex} on ${pill.bgHex})`
					);
				}
			}

			if (routePath === '/3feetplease/get-involved') {
				const donateLabel = results.find((item) => item.selector.includes('donate-label'));
				assert.ok(
					donateLabel,
					`Expected .donate-label on /3feetplease/get-involved (${colorMode})`
				);
				assert.ok(
					donateLabel.ratio >= 4.5,
					`Expected /3feetplease/get-involved (${colorMode}) .donate-label >= 4.5:1, got ${donateLabel.ratio.toFixed(2)}:1 (${donateLabel.fgHex} on ${donateLabel.bgHex})`
				);
			}

			if (routePath.endsWith('/assets')) {
				const activePills = results.filter((item) => item.selector.includes('filter-pill-active'));
				assert.ok(
					activePills.length >= 1,
					`Expected .filter-pill-active on ${routePath} (${colorMode})`
				);
				for (const pill of activePills) {
					assert.ok(
						pill.ratio >= 4.5,
						`Expected ${routePath} (${colorMode}) .filter-pill-active "${pill.text}" >= 4.5:1, got ${pill.ratio.toFixed(2)}:1 (${pill.fgHex} on ${pill.bgHex})`
					);
				}
			}
		};

		const lightPages = [await lightContext.newPage(), await lightContext.newPage()];
		const darkPages = [await darkContext.newPage(), await darkContext.newPage()];

		// Warm Vite SSR/client module graph on the first route before parallelizing workers
		await verifySingleRouteMode(lightPages[0], routes[0], 'light');

		/** @type {Array<{ routePath: string, colorMode: 'light' | 'dark' }>} */
		const lightQueue = routes.slice(1).map((routePath) => ({ routePath, colorMode: 'light' }));
		/** @type {Array<{ routePath: string, colorMode: 'light' | 'dark' }>} */
		const darkQueue = routes.map((routePath) => ({ routePath, colorMode: 'dark' }));

		/**
		 * @param {import('playwright').Page} workerPage
		 * @param {Array<{ routePath: string, colorMode: 'light' | 'dark' }>} queue
		 */
		const runQueueWorker = async (workerPage, queue) => {
			while (queue.length > 0) {
				const nextItem = queue.shift();
				if (!nextItem) break;
				await verifySingleRouteMode(workerPage, nextItem.routePath, nextItem.colorMode);
			}
		};

		await Promise.all([
			...lightPages.map((workerPage) => runQueueWorker(workerPage, lightQueue)),
			...darkPages.map((workerPage) => runQueueWorker(workerPage, darkQueue))
		]);

		assert.deepEqual(
			allFailures,
			[],
			`WCAG 2.2 SC 1.4.3 failures detected:\n${allFailures.join('\n')}`
		);
	} finally {
		await Promise.all([lightContext.close(), darkContext.close()]);
	}
});

/**
 * Measures rendered WCAG 2.2 SC 1.4.3 contrast for a single element selector against the actual
 * rendered pixels behind it (preserving hover state and open drawers).
 *
 * @param {import('playwright').Page} page
 * @param {string} selector
 * @returns {Promise<{ ratio: number, fgHex: string, bgHex: string, text: string }>}
 */
async function measureRenderedSelectorContrast(page, selector) {
	const target = await page.evaluate((sel) => {
		const el = document.querySelector(sel);
		if (!el) return null;
		const colorCanvas = document.createElement('canvas');
		colorCanvas.width = 1;
		colorCanvas.height = 1;
		const colorCtx = colorCanvas.getContext('2d', { willReadFrequently: true });
		const cs = window.getComputedStyle(el);
		let fg = { r: 0, g: 0, b: 0, a: 1 };
		if (colorCtx && cs.color) {
			colorCtx.clearRect(0, 0, 1, 1);
			colorCtx.fillStyle = cs.color;
			colorCtx.fillRect(0, 0, 1, 1);
			const px = colorCtx.getImageData(0, 0, 1, 1).data;
			fg = { r: px[0], g: px[1], b: px[2], a: px[3] / 255 };
		}
		const rect = el.getBoundingClientRect();
		return {
			text: (el.textContent || '').replace(/\s+/g, ' ').trim(),
			fg,
			rect: {
				x: rect.left,
				y: rect.top,
				width: rect.width,
				height: rect.height
			}
		};
	}, selector);

	assert.ok(target, `Expected element matching ${selector}`);
	assert.ok(
		target.rect.width >= 2 && target.rect.height >= 2,
		`Expected visible bounding box for ${selector}`
	);

	const probeStyle = await page.addStyleTag({
		content: `
			.microsite-shell,
			.microsite-shell *,
			.microsite-shell *::before,
			.microsite-shell *::after {
				color: transparent !important;
				-webkit-text-fill-color: transparent !important;
				text-shadow: none !important;
			}
		`
	});
	const bgPngBuffer = await page.screenshot({ fullPage: false, animations: 'disabled' });
	await probeStyle.evaluate((el) => {
		el.parentNode?.removeChild(el);
	});

	const bgBase64 = bgPngBuffer.toString('base64');
	return page.evaluate(
		async ({ item, pngBase64 }) => {
			const response = await fetch(`data:image/png;base64,${pngBase64}`);
			const blob = await response.blob();
			const bitmap = await createImageBitmap(blob);
			const canvas = document.createElement('canvas');
			canvas.width = bitmap.width;
			canvas.height = bitmap.height;
			const ctx = canvas.getContext('2d', { willReadFrequently: true });
			if (!ctx) throw new Error('Unable to acquire 2d context');
			ctx.drawImage(bitmap, 0, 0);
			bitmap.close();
			const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
			const dpr = window.devicePixelRatio || 1;

			/** @param {number} r @param {number} g @param {number} b */
			function relLuminance(r, g, b) {
				const lin = [r, g, b].map((ch) => {
					const s = ch / 255;
					return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
				});
				return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
			}

			/** @param {{ r: number, g: number, b: number }} c1 @param {{ r: number, g: number, b: number }} c2 */
			function g18Ratio(c1, c2) {
				const l1 = relLuminance(c1.r, c1.g, c1.b);
				const l2 = relLuminance(c2.r, c2.g, c2.b);
				return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
			}

			/** @param {{ r: number, g: number, b: number }} c */
			function toHex(c) {
				return `#${[c.r, c.g, c.b]
					.map((v) =>
						Math.max(0, Math.min(255, Math.round(v)))
							.toString(16)
							.padStart(2, '0')
					)
					.join('')
					.toUpperCase()}`;
			}

			const cy = Math.max(
				0,
				Math.min(canvas.height - 1, Math.round((item.rect.y + item.rect.height * 0.5) * dpr))
			);
			const samples = [0.2, 0.35, 0.5, 0.65, 0.8].map((frac) => {
				const cx = Math.max(
					0,
					Math.min(canvas.width - 1, Math.round((item.rect.x + item.rect.width * frac) * dpr))
				);
				const offset = (cy * canvas.width + cx) * 4;
				const bg = {
					r: imageData[offset],
					g: imageData[offset + 1],
					b: imageData[offset + 2]
				};
				const alpha = Math.max(0, Math.min(1, item.fg.a));
				const compositedFg = {
					r: item.fg.r * alpha + bg.r * (1 - alpha),
					g: item.fg.g * alpha + bg.g * (1 - alpha),
					b: item.fg.b * alpha + bg.b * (1 - alpha)
				};
				return {
					ratio: g18Ratio(compositedFg, bg),
					bgHex: toHex(bg),
					fgHex: toHex(compositedFg)
				};
			});
			samples.sort((a, b) => a.ratio - b.ratio);
			const median = samples[Math.floor(samples.length / 2)];
			return {
				ratio: median.ratio,
				fgHex: median.fgHex,
				bgHex: median.bgHex,
				text: item.text
			};
		},
		{ item: target, pngBase64: bgBase64 }
	);
}

test('repo-theme data-theme="3fp" microsites maintain >= 4.5:1 contrast for links, labels, opened mobile drawer, and hovered states in light and dark modes', async () => {
	assert.ok(browser, 'Expected Chromium browser instance');
	const saveScreenshots = process.env.SAVE_CONTRAST_SCREENSHOTS === '1';
	const storageKey = '3fp-microsite-color-mode';

	for (const colorMode of /** @type {const} */ (['light', 'dark'])) {
		const desktopContext = await browser.newContext({
			viewport: { width: 1360, height: 900 },
			reducedMotion: 'reduce'
		});
		const mobileContext = await browser.newContext({
			viewport: { width: 390, height: 844 },
			reducedMotion: 'reduce'
		});

		try {
			for (const ctx of [desktopContext, mobileContext]) {
				await ctx.addInitScript(
					({ key, mode }) => {
						try {
							window.localStorage.setItem(key, mode);
						} catch {
							// ignore
						}
					},
					{ key: storageKey, mode: colorMode }
				);
			}

			// 1. Desktop home route: verify repo theme attributes, labels, links, and hovered states
			const homePage = await desktopContext.newPage();
			await homePage.goto(`${httpOrigin}/repothemeclub`, { waitUntil: 'domcontentloaded' });
			await homePage.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));
			await homePage.waitForSelector(`.microsite-shell[data-color-mode="${colorMode}"]`);
			await homePage.addStyleTag({
				content: `
					.microsite-shell,
					.microsite-shell * {
						animation: none !important;
						transition: none !important;
					}
					.microsite-shell .microsite-page > section {
						content-visibility: visible !important;
					}
				`
			});

			const shellAttrs = await homePage.evaluate(() => {
				const shell = document.querySelector('.microsite-shell');
				return {
					dataTheme: shell?.getAttribute('data-theme') || '',
					style: (shell?.getAttribute('style') || '').trim()
				};
			});
			assert.equal(
				shellAttrs.dataTheme,
				'3fp',
				'Expected repo-theme fixture to use data-theme="3fp"'
			);
			assert.equal(shellAttrs.style, '', 'Expected repo-theme fixture to have empty inline style');

			const staticHomeSelectors = [
				'.donate-label',
				'.about-fact-label',
				'.contact-label-section',
				'.custom-content-label',
				'.custom-content-link'
			];
			for (const selector of staticHomeSelectors) {
				await homePage.locator(selector).first().scrollIntoViewIfNeeded();
				const metric = await measureRenderedSelectorContrast(homePage, selector);
				assert.ok(
					metric.ratio >= 4.5,
					`Expected /repothemeclub [${colorMode}] ${selector} ("${metric.text}") >= 4.5:1, got ${metric.ratio.toFixed(2)}:1 (${metric.fgHex} on ${metric.bgHex})`
				);
			}
			if (saveScreenshots && colorMode === 'light') {
				await homePage.locator('.custom-content-section').first().scrollIntoViewIfNeeded();
				await homePage.screenshot({
					path: '/tmp/repothemeclub-home-light.png',
					fullPage: false,
					animations: 'disabled'
				});
			}

			const hoverHomeChecks = [
				{ hoverSelector: '.event-card', measureSelector: '.event-card:hover .event-title' },
				{ hoverSelector: '.about-fact-link', measureSelector: '.about-fact-link:hover' }
			];
			for (const { hoverSelector, measureSelector } of hoverHomeChecks) {
				const target = homePage.locator(hoverSelector).first();
				await target.scrollIntoViewIfNeeded();
				await target.hover();
				const metric = await measureRenderedSelectorContrast(homePage, measureSelector);
				assert.ok(
					metric.ratio >= 4.5,
					`Expected /repothemeclub [${colorMode}] ${measureSelector} ("${metric.text}") >= 4.5:1, got ${metric.ratio.toFixed(2)}:1 (${metric.fgHex} on ${metric.bgHex})`
				);
			}

			// 2. Desktop /assets route with cross-panel link visible and hovered
			const assetsPage = await desktopContext.newPage();
			await assetsPage.goto(`${httpOrigin}/repothemeclub/assets?panel=files&q=map`, {
				waitUntil: 'domcontentloaded'
			});
			await assetsPage.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));
			await assetsPage.waitForSelector(`.microsite-shell[data-color-mode="${colorMode}"]`);
			await assetsPage.addStyleTag({
				content: `
					.microsite-shell,
					.microsite-shell * {
						animation: none !important;
						transition: none !important;
					}
				`
			});

			for (const selector of ['.file-action-label', '.cross-panel-link']) {
				await assetsPage.locator(selector).first().scrollIntoViewIfNeeded();
				const metric = await measureRenderedSelectorContrast(assetsPage, selector);
				assert.ok(
					metric.ratio >= 4.5,
					`Expected /repothemeclub/assets [${colorMode}] ${selector} ("${metric.text}") >= 4.5:1, got ${metric.ratio.toFixed(2)}:1 (${metric.fgHex} on ${metric.bgHex})`
				);
			}
			if (saveScreenshots && colorMode === 'light') {
				await assetsPage.screenshot({
					path: '/tmp/repothemeclub-assets-light.png',
					fullPage: false,
					animations: 'disabled'
				});
			}

			const crossPanelLink = assetsPage.locator('.cross-panel-link').first();
			await crossPanelLink.scrollIntoViewIfNeeded();
			await crossPanelLink.hover();
			const hoveredCrossPanel = await measureRenderedSelectorContrast(
				assetsPage,
				'.cross-panel-link:hover'
			);
			assert.ok(
				hoveredCrossPanel.ratio >= 4.5,
				`Expected /repothemeclub/assets [${colorMode}] .cross-panel-link:hover >= 4.5:1, got ${hoveredCrossPanel.ratio.toFixed(2)}:1 (${hoveredCrossPanel.fgHex} on ${hoveredCrossPanel.bgHex})`
			);

			// 3. Mobile drawer: open menu and verify .microsite-mobile-community-link contrast
			const mobilePage = await mobileContext.newPage();
			await mobilePage.goto(`${httpOrigin}/repotheme3fp/assets`, { waitUntil: 'domcontentloaded' });
			await mobilePage.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));
			await mobilePage.waitForSelector(`.microsite-shell[data-color-mode="${colorMode}"]`);
			await mobilePage.addStyleTag({
				content: `
					.microsite-shell,
					.microsite-shell * {
						animation: none !important;
						transition: none !important;
					}
				`
			});

			const mobileShellAttrs = await mobilePage.evaluate(() => {
				const shell = document.querySelector('.microsite-shell');
				return {
					dataTheme: shell?.getAttribute('data-theme') || '',
					style: (shell?.getAttribute('style') || '').trim()
				};
			});
			assert.equal(mobileShellAttrs.dataTheme, '3fp');
			assert.equal(mobileShellAttrs.style, '');

			await mobilePage.locator('.microsite-menu-btn').click();
			await mobilePage.waitForSelector('.microsite-mobile-community-link');
			if (saveScreenshots && colorMode === 'light') {
				await mobilePage.screenshot({
					path: '/tmp/repothemeclub-mobile-drawer-light.png',
					fullPage: false,
					animations: 'disabled'
				});
			}
			const mobileLinkMetric = await measureRenderedSelectorContrast(
				mobilePage,
				'.microsite-mobile-community-link'
			);
			assert.ok(
				mobileLinkMetric.ratio >= 4.5,
				`Expected /repotheme3fp/assets mobile drawer [${colorMode}] .microsite-mobile-community-link ("${mobileLinkMetric.text}") >= 4.5:1, got ${mobileLinkMetric.ratio.toFixed(2)}:1 (${mobileLinkMetric.fgHex} on ${mobileLinkMetric.bgHex})`
			);
		} finally {
			await Promise.all([desktopContext.close(), mobileContext.close()]);
		}
	}
});
