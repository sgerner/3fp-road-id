import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import http from 'node:http';
import { resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { build as buildVite } from 'vite';
import { createGroupSiteBlock } from '../microsites/blocks.js';
import { buildDefaultGroupSiteConfig, mergeGroupSiteConfig } from '../microsites/config.js';
import { buildThreeFeetPleaseSite } from '../microsites/threeFeetPlease.js';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');

const SVG_IMAGE =
	'data:image/svg+xml;utf8,' +
	encodeURIComponent(
		'<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"><rect width="800" height="600" fill="#18181b"/><rect x="60" y="60" width="240" height="320" fill="#ffd600"/></svg>'
	);

const SVG_IMAGE_ALT =
	'data:image/svg+xml;utf8,' +
	encodeURIComponent(
		'<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"><rect width="800" height="600" fill="#27272a"/><circle cx="400" cy="300" r="180" fill="#00e5ff"/></svg>'
	);

const SAMPLE_CART_ITEMS = [
	{
		variantId: 'var-tee-m',
		productName: '3 Feet Please Jersey',
		productImageUrl: SVG_IMAGE,
		variantName: '3 Feet Please Jersey / Medium',
		optionValues: { Size: 'Medium' },
		partnerProvider: 'manual',
		priceCents: 4500,
		quantity: 2
	}
];

function buildSampleRides(count = 12) {
	const difficulties = ['Beginner', 'Casual', 'Intermediate', 'Challenging'];
	return Array.from({ length: count }, (_, idx) => {
		const day = String((idx % 20) + 5).padStart(2, '0');
		const diff = difficulties[idx % difficulties.length];
		return {
			id: `ride-${idx + 1}`,
			slug: `community-ride-${idx + 1}`,
			title: `Tempe Safe Streets Social Roll #${idx + 1}`,
			summary: 'No-drop neighborhood ride highlighting safe passing corridors.',
			nextOccurrenceStart: `2026-12-${day}T18:30:00Z`,
			nextOccurrenceEnd: `2026-12-${day}T20:30:00Z`,
			startLocationName: 'Tempe Beach Park',
			startLocationAddress: '80 W Rio Salado Pkwy, Tempe, AZ',
			startLocationCity: idx % 2 === 0 ? 'Tempe' : 'Phoenix',
			startLocationState: 'AZ',
			startLatitude: 33.4294 + idx * 0.002,
			startLongitude: -111.9431 - idx * 0.002,
			difficultyLevels: [{ name: diff }],
			ridingDisciplines: [{ name: 'Road' }],
			hostGroup: { name: 'Tempe Bicycle Action Group', slug: 'tempe-bicycle-action-group' },
			imageUrls: [SVG_IMAGE]
		};
	});
}

function buildAdvocacySiteFixture(pageSlug = 'laws') {
	const group = {
		id: 'group-3fp',
		slug: '3-feet-please',
		microsite_slug: '3feetplease',
		name: '3 Feet Please',
		city: 'Tempe',
		state_region: 'AZ',
		country: 'United States',
		zip_code: '85281',
		cover_photo_url: SVG_IMAGE,
		logo_url: SVG_IMAGE_ALT,
		how_to_join_instructions:
			'Join the safe passing movement, share state law resources, or support rider visibility campaigns.',
		public_contact_email: 'hello@3feetplease.org',
		website_url: 'https://3feetplease.org'
	};
	const baseConfig = buildThreeFeetPleaseSite({ group });
	const emailBlock = createGroupSiteBlock('email_signup', {
		overrides: {
			heading: 'Get Safe Passing Campaign Updates',
			body: 'Occasional dispatches when safe-passing laws advance or new rider kits ship.'
		}
	});
	const pagesWithEmail = (baseConfig.site_pages || []).map((p, idx) =>
		idx === 0 ? { ...p, blocks: [...(p.blocks || []), emailBlock] } : p
	);
	const currentPage = pagesWithEmail.find((p) => p.slug === pageSlug) || pagesWithEmail[0] || null;
	const siteConfig = {
		...baseConfig,
		site_pages: pagesWithEmail,
		page_blocks: currentPage?.blocks || baseConfig.page_blocks || []
	};

	return {
		site: {
			group,
			siteConfig,
			basePath: '/3feetplease',
			announcementIsActive: false,
			emailFollowEnabled: true,
			donationEnabled: true,
			membershipEnabled: true,
			membershipProgram: {
				id: 'prog-3fp',
				enabled: true,
				access_mode: 'public',
				contribution_mode: 'paid',
				default_tier_id: 'tier-advocate',
				policy_markdown: 'Supporter contributions sustain safe-passing education.'
			},
			membershipTiers: [
				{
					id: 'tier-advocate',
					name: 'Safe Streets Advocate',
					description: 'Supports roadside signage and rider education.',
					billing_type: 'recurring',
					amount_cents: 1000,
					monthly_amount_cents: 1000,
					annual_amount_cents: 10000,
					allow_custom_amount: false
				},
				{
					id: 'tier-supporter',
					name: 'Community Member',
					description: 'Open annual supporter tier.',
					billing_type: 'recurring',
					amount_cents: 500,
					monthly_amount_cents: 500,
					annual_amount_cents: 5000,
					allow_custom_amount: false
				}
			],
			taxonomy: {
				audiences: ['Everyday riders'],
				disciplines: ['Advocacy'],
				skills: ['All paces']
			},
			rides: buildSampleRides(3),
			volunteerEvents: [],
			newsPosts: [],
			instagramPosts: [],
			photoBucket: null,
			assetBuckets: [],
			contactLinks: [],
			storyParagraphs: ['3 Feet Please campaigns for clear safe-passing laws nationwide.'],
			actions: [{ label: 'Join Campaign', href: '/3feetplease/join', external: false }]
		},
		currentPage
	};
}

function buildTbagSiteFixture() {
	const group = {
		id: 'group-tbag',
		slug: 'tempe-bicycle-action-group',
		microsite_slug: 'biketempe',
		name: 'Tempe Bicycle Action Group',
		tagline: 'Advocating for safe, connected everyday bicycling across Tempe.',
		city: 'Tempe',
		state_region: 'AZ',
		country: 'United States',
		zip_code: '85281',
		cover_photo_url: SVG_IMAGE,
		logo_url: SVG_IMAGE_ALT,
		typical_activity_day_time: 'Second Tuesdays at 6:30 PM',
		activity_frequency: 'Weekly social rides & monthly advocacy meetings',
		specific_meeting_point_address: 'Tempe Beach Park, 80 W Rio Salado Pkwy, Tempe, AZ',
		how_to_join_instructions: 'Roll up to any community ride or become a sustaining member.',
		public_contact_email: 'hello@biketempe.org',
		public_phone_number: '480-555-0148',
		website_url: 'https://www.biketempe.org',
		social_links: {
			instagram: 'https://www.instagram.com/biketempe/'
		}
	};

	const heroBlock = createGroupSiteBlock('hero', {
		overrides: {
			eyebrow: 'Tempe Bicycle Action Group',
			title: 'Safe, Everyday Bicycling in Tempe',
			button_label: 'Join TBAG',
			button_url: '/biketempe/join'
		}
	});
	const storyBlock = createGroupSiteBlock('story');
	const donateBlock = createGroupSiteBlock('donation', {
		overrides: {
			title: 'Support Bike Lights & Valet',
			body: 'Contributions fund free commuter lights and neighborhood street audits.'
		}
	});
	const emailBlock = createGroupSiteBlock('email_signup', {
		overrides: {
			title: 'Tempe Bike Updates',
			body: 'Monthly ride announcements, council alerts, and volunteer calls.'
		}
	});
	const contactBlock = createGroupSiteBlock('contact');

	const homePage = {
		id: 'home',
		title: 'Home',
		slug: '',
		description: 'Safe, everyday bicycling in Tempe.',
		is_home: true,
		blocks: [heroBlock, storyBlock, donateBlock, emailBlock, contactBlock].filter(Boolean)
	};

	const baseConfig = mergeGroupSiteConfig(buildDefaultGroupSiteConfig(group), {
		site_title: 'Tempe Bicycle Action Group',
		site_tagline: 'Safe, connected everyday bicycling across Tempe and the East Valley.',
		home_intro: 'Community rides, street safety campaigns, and bike valet service across Tempe.',
		hero_style: 'immersive',
		site_variant: 'tbag',
		faq_items: [
			{
				question: 'Are community rides no-drop?',
				answer: 'Yes, every social ride has a sweep and welcomes all paces.'
			},
			{
				question: 'How do bike valet events work?',
				answer: 'Volunteers staff secure bike corrals at major Tempe events.'
			}
		]
	});

	const siteConfig = {
		...baseConfig,
		site_variant: 'tbag',
		page_blocks: homePage.blocks,
		site_pages: [homePage]
	};

	const newsPosts = Array.from({ length: 14 }, (_, idx) => ({
		id: `post-${idx + 1}`,
		slug: `tempe-street-update-${idx + 1}`,
		title: `Tempe Bike Network & Valet Dispatch #${idx + 1}`,
		summary: 'Recap of protected bike lane progress, volunteer shifts, and upcoming social rides.',
		body_markdown:
			'Volunteers counted riders at five intersections and distributed 60 commuter light sets.',
		published_at: `2026-11-${String((idx % 25) + 1).padStart(2, '0')}T16:00:00Z`,
		updated_at: `2026-11-${String((idx % 25) + 1).padStart(2, '0')}T16:00:00Z`
	}));

	return {
		site: {
			group,
			siteConfig,
			basePath: '/biketempe',
			announcementIsActive: false,
			emailFollowEnabled: true,
			donationEnabled: true,
			membershipEnabled: true,
			membershipProgram: {
				id: 'prog-tbag',
				enabled: true,
				access_mode: 'public',
				contribution_mode: 'paid',
				default_tier_id: 'tier-sustaining',
				policy_markdown: 'Memberships fund commuter lights, bike valet, and advocacy.'
			},
			membershipTiers: [
				{
					id: 'tier-sustaining',
					name: 'Sustaining Rider',
					description: 'Supports commuter light giveaways and advocacy nights.',
					billing_type: 'recurring',
					amount_cents: 500,
					monthly_amount_cents: 500,
					annual_amount_cents: 5000,
					allow_custom_amount: false
				},
				{
					id: 'tier-household',
					name: 'Household Supporter',
					description: 'Supports neighborhood rides and safe-streets campaigns.',
					billing_type: 'recurring',
					amount_cents: 1500,
					monthly_amount_cents: 1500,
					annual_amount_cents: 15000,
					allow_custom_amount: false
				}
			],
			taxonomy: {
				audiences: ['Commuters & families'],
				disciplines: ['Urban & social'],
				skills: ['All levels']
			},
			rides: buildSampleRides(4),
			volunteerEvents: [],
			newsPosts: newsPosts.slice(0, 3),
			instagramPosts: [],
			photoBucket: null,
			assetBuckets: [],
			contactLinks: [],
			storyParagraphs: [
				'Tempe Bicycle Action Group organizes social rides, bike counts, and street safety campaigns.'
			],
			actions: [{ label: 'Join TBAG', href: '/biketempe/join', external: false }]
		},
		currentPage: homePage,
		allPosts: newsPosts
	};
}

function buildRouteFixtures() {
	const advocacyLaws = buildAdvocacySiteFixture('laws');
	const advocacyJoin = buildAdvocacySiteFixture('');
	const tbag = buildTbagSiteFixture();
	const sampleRides = buildSampleRides(12);

	return {
		'/donate': {
			pathname: '/donate',
			layoutType: 'app',
			entry: '/src/routes/donate/+page.svelte',
			seedCart: false,
			data: {
				publishableKey: '',
				connectedAccountId: '',
				prefill: { amount: 25, donorName: '', donorEmail: '' },
				recipient: {
					type: 'main',
					label: '3 Feet Please',
					donationEnabled: true,
					accountConnected: true,
					accountReady: true
				}
			}
		},
		'/get-involved': {
			pathname: '/get-involved',
			layoutType: 'app',
			entry: '/src/routes/get-involved/+page.svelte',
			seedCart: false,
			data: {
				turnstileEnabled: true,
				prefill: { fullName: '', email: '', phone: '' },
				opportunities: [
					{
						id: 'opp-1',
						title: 'Community Partnerships & Chapter Outreach',
						description: 'Connect local cycling clubs with safe-passing kits.'
					},
					{
						id: 'opp-2',
						title: 'Event Support & Visibility Crew',
						description: 'Staff community tents and distribute rider safety gear.'
					}
				]
			}
		},
		'/merch': {
			pathname: '/merch',
			layoutType: 'merch',
			entry: '/src/routes/merch/+page.svelte',
			seedCart: true,
			data: {
				isAdmin: true,
				store: {
					id: 'store-main',
					name: '3 Feet Please Merch',
					slug: 'main',
					is_active: true,
					sales_enabled: true
				},
				products: [
					{
						id: 'prod-jersey',
						name: '3 Feet Please Jersey',
						slug: '3fp-jersey',
						description: 'High-visibility club cut jersey with 3 Feet Please back graphic.',
						image_url: SVG_IMAGE,
						images: [SVG_IMAGE, SVG_IMAGE_ALT],
						partner_provider: 'manual',
						variants: [
							{
								id: 'var-tee-s',
								name: '3 Feet Please Jersey / Small',
								sku: '3FP-J-S',
								price_cents: 4500,
								is_active: true,
								in_stock: true,
								option_values: { Size: 'Small' }
							},
							{
								id: 'var-tee-m',
								name: '3 Feet Please Jersey / Medium',
								sku: '3FP-J-M',
								price_cents: 4500,
								is_active: true,
								in_stock: true,
								option_values: { Size: 'Medium' }
							},
							{
								id: 'var-tee-l',
								name: '3 Feet Please Jersey / Large',
								sku: '3FP-J-L',
								price_cents: 4500,
								is_active: true,
								in_stock: true,
								option_values: { Size: 'Large' }
							}
						]
					}
				]
			}
		},
		'/merch/checkout': {
			pathname: '/merch/checkout',
			layoutType: 'merch',
			entry: '/src/routes/merch/checkout/+page.svelte',
			seedCart: true,
			data: {
				isAdmin: false,
				publishableKey: '',
				store: {
					id: 'store-main',
					name: '3 Feet Please Merch',
					slug: 'main',
					is_active: true,
					sales_enabled: true
				},
				fulfillmentMethods: [
					{
						id: 'method-usps',
						name: 'USPS Ground Advantage',
						description: 'Ships within 3-5 business days.',
						requires_address: true,
						base_fee_cents: 600,
						is_active: true
					},
					{
						id: 'method-pickup',
						name: 'Tempe Local Pickup',
						description: 'Pick up at the next Tuesday social ride.',
						requires_address: false,
						base_fee_cents: 0,
						is_active: true
					}
				],
				taxConfigured: true
			}
		},
		'/merch/orders': {
			pathname: '/merch/orders',
			layoutType: 'merch',
			entry: '/src/routes/merch/orders/+page.svelte',
			seedCart: false,
			data: {
				authRequired: true,
				user: null,
				orders: [],
				guestOrder: null,
				guestLookupError: '',
				prefillOrderNumber: '',
				prefillEmail: ''
			}
		},
		'/ride/new': {
			pathname: '/ride/new',
			layoutType: 'ride',
			entry: '/src/routes/ride/new/+page.svelte',
			seedCart: false,
			data: {
				currentUser: null,
				currentProfile: null,
				hostGroups: [],
				difficultyLevels: [],
				disciplines: []
			}
		},
		'/ride/sample-ride/manage': {
			pathname: '/ride/sample-ride/manage',
			layoutType: 'ride',
			entry: '/src/routes/ride/[slug]/manage/+page.svelte',
			seedCart: false,
			data: {
				currentUser: { id: 'organizer-1', email: 'organizer@3fp.org' },
				activeSponsorshipRequest: null,
				difficultyLevels: [],
				disciplines: [],
				hostGroups: [],
				ride: {
					activity: {
						id: 'ride-sample',
						slug: 'sample-ride',
						title: 'Tempe Safe Streets Social Roll',
						summary: 'No-drop neighborhood ride.',
						description: 'Bring front and rear lights.',
						status: 'published',
						timezone: 'America/Phoenix',
						starts_at: '2026-12-11T02:00:00.000Z',
						ends_at: '2026-12-11T04:00:00.000Z',
						start_location_name: 'Tempe Beach Park',
						start_location_address: '80 W Rio Salado Pkwy, Tempe, AZ',
						start_latitude: 33.4294,
						start_longitude: -111.9431,
						host_user_id: 'organizer-1',
						host_group_id: null
					},
					rideDetails: {
						participant_visibility: 'public',
						is_no_drop: true,
						image_urls: [SVG_IMAGE],
						end_location_name: 'Tempe Beach Park',
						end_location_address: '80 W Rio Salado Pkwy, Tempe, AZ',
						end_latitude: 33.4294,
						end_longitude: -111.9431,
						external_event_url: null,
						external_organizer_name: null
					},
					recurrenceRule: null,
					exclusions: [],
					emailTemplates: [],
					hosts: [],
					occurrences: [
						{
							id: 'occ-1',
							starts_at: '2026-12-11T02:00:00.000Z',
							ends_at: '2026-12-11T04:00:00.000Z',
							status: 'scheduled',
							rsvps: [
								{
									id: 'rsvp-1',
									status: 'going',
									participantName: 'Alex Rider',
									participantEmail: 'alex@example.com'
								},
								{
									id: 'rsvp-2',
									status: 'cancelled',
									participantName: 'Sam Cyclist',
									participantEmail: 'sam@example.com'
								}
							]
						}
					]
				}
			}
		},
		'/ride/widget': {
			pathname: '/ride/widget?org=tempe-bicycle-action-group',
			layoutType: 'ride',
			entry: '/src/routes/ride/widget/+page.svelte',
			seedCart: false,
			data: {
				legacyWidRetired: true,
				organizations: [
					{
						id: 'group-tbag',
						slug: 'tempe-bicycle-action-group',
						name: 'Tempe Bicycle Action Group',
						city: 'Tempe',
						state: 'AZ'
					},
					{
						id: 'group-3fp',
						slug: '3-feet-please',
						name: '3 Feet Please',
						city: 'Phoenix',
						state: 'AZ'
					}
				],
				preselectedOrganization: {
					id: 'group-tbag',
					slug: 'tempe-bicycle-action-group',
					name: 'Tempe Bicycle Action Group',
					city: 'Tempe',
					state: 'AZ'
				}
			}
		},
		'/ride/widget/frame': {
			pathname: '/ride/widget/frame',
			layoutType: 'widgetFrame',
			entry: '/src/routes/ride/widget/frame/+page.svelte',
			seedCart: false,
			data: {
				rides: sampleRides,
				config: {
					theme: 'light',
					defaultTab: 'list',
					density: 'comfortable',
					showUserFilters: true,
					difficultyColors: true,
					showAddButton: true,
					excludeRideIds: [],
					near: 'Tempe, AZ',
					radiusMiles: 25
				}
			}
		},
		'/3feetplease/laws': {
			pathname: '/3feetplease/laws',
			siteSlug: '3feetplease',
			pageSlug: 'laws',
			layoutType: 'microsite',
			entry: '/src/routes/[siteSlug]/[pageSlug]/+page.svelte',
			seedCart: false,
			data: {
				site: advocacyLaws.site,
				currentPage: advocacyLaws.currentPage,
				isHostMounted: false,
				resolvedMicrositeSlug: '3feetplease'
			}
		},
		'/3feetplease/join': {
			pathname: '/3feetplease/join',
			siteSlug: '3feetplease',
			layoutType: 'microsite',
			entry: '/src/routes/[siteSlug]/join/+page.svelte',
			seedCart: false,
			data: {
				site: advocacyJoin.site,
				currentPage: advocacyJoin.currentPage,
				isHostMounted: false,
				resolvedMicrositeSlug: '3feetplease'
			}
		},
		'/biketempe': {
			pathname: '/biketempe',
			siteSlug: 'biketempe',
			layoutType: 'microsite',
			entry: '/src/routes/[siteSlug]/+page.svelte',
			seedCart: false,
			data: {
				site: tbag.site,
				currentPage: tbag.currentPage,
				isHostMounted: false,
				resolvedMicrositeSlug: 'biketempe'
			}
		},
		'/biketempe/join': {
			pathname: '/biketempe/join',
			siteSlug: 'biketempe',
			layoutType: 'microsite',
			entry: '/src/routes/[siteSlug]/join/+page.svelte',
			seedCart: false,
			data: {
				site: tbag.site,
				currentPage: tbag.currentPage,
				isHostMounted: false,
				resolvedMicrositeSlug: 'biketempe'
			}
		},
		'/biketempe/updates': {
			pathname: '/biketempe/updates',
			siteSlug: 'biketempe',
			layoutType: 'microsite',
			entry: '/src/routes/[siteSlug]/updates/+page.svelte',
			seedCart: false,
			data: {
				site: tbag.site,
				posts: tbag.allPosts.slice(0, 10),
				openPost: tbag.allPosts[0],
				initialOpenSlug: tbag.allPosts[0].slug,
				page: 1,
				pageSize: 10,
				totalCount: tbag.allPosts.length,
				search: 'bike',
				isHostMounted: false,
				resolvedMicrositeSlug: 'biketempe'
			}
		},
		'/roadid': {
			pathname: '/roadid',
			layoutType: 'app',
			entry: '/src/routes/roadid/+page.svelte',
			seedCart: false,
			data: {
				currentUser: { id: 'rider-1', email: 'rider@example.com' },
				claimedCodes: ['3feetpls'],
				safetySummary: {
					blood_type: 'O+',
					has_allergies: true,
					has_medication: false,
					emergency_contact_count: 1
				}
			}
		},
		'/roadid/unclaimed': {
			pathname: '/roadid/TESTUNCLAIMED',
			layoutType: 'app',
			entry: '/src/routes/roadid/[code]/+page.svelte',
			seedCart: false,
			data: {
				lookupStatus: 'ok',
				notFound: false,
				retryAfterSeconds: null,
				code: 'TESTUNCLAIMED',
				user: null,
				turnstileEnabled: true,
				qrData: {
					profile: {
						claimed: false
					}
				}
			}
		},
		'/roadid/claimed': {
			pathname: '/roadid/TESTCLAIMED',
			layoutType: 'app',
			entry: '/src/routes/roadid/[code]/+page.svelte',
			seedCart: false,
			data: {
				lookupStatus: 'ok',
				notFound: false,
				retryAfterSeconds: null,
				code: 'TESTCLAIMED',
				user: null,
				turnstileEnabled: true,
				qrData: {
					profile: {
						claimed: true,
						is_owner: false,
						full_name: 'Alex Rider',
						blood_type: 'O+',
						allergies: 'Penicillin',
						medication: 'None',
						emergency_contacts: [
							{
								name: 'Jordan Rider',
								relationship: 'Partner',
								phone: '480-555-0199'
							}
						]
					}
				}
			}
		}
	};
}

const ROUTE_FIXTURES = buildRouteFixtures();
const ALL_ROUTE_KEYS = Object.keys(ROUTE_FIXTURES);
const DEDICATED_CONTRAST_ROUTES = new Set([
	'/ride/new',
	'/ride/sample-ride/manage',
	'/roadid',
	'/roadid/unclaimed',
	'/roadid/claimed'
]);
const ALL_TWELVE_ROUTES = ALL_ROUTE_KEYS.filter((key) => !DEDICATED_CONTRAST_ROUTES.has(key));

/** @type {import('playwright').Browser | null} */
let sharedBrowser = null;
/** @type {{ origin: string, close: () => Promise<void> } | null} */
let sharedHarness = null;

/**
 * @param {{ skip: (msg?: string) => void }} t
 */
async function getSharedBrowserOrSkip(t) {
	if (sharedBrowser) return sharedBrowser;
	const launchArgs = [
		'--no-sandbox',
		'--disable-setuid-sandbox',
		'--disable-dev-shm-usage',
		'--disable-webgl',
		'--disable-webgl2'
	];
	try {
		sharedBrowser = await chromium.launch({ headless: true, args: launchArgs });
		return sharedBrowser;
	} catch {
		const candidates = [
			'/usr/bin/google-chrome',
			'/usr/bin/google-chrome-stable',
			'/usr/bin/chromium',
			'/usr/bin/chromium-browser'
		];
		const executablePath = candidates.find((candidate) => existsSync(candidate));
		if (!executablePath) {
			t.skip('No Chromium or Chrome executable available for Playwright contrast test');
			return null;
		}
		sharedBrowser = await chromium.launch({ headless: true, executablePath, args: launchArgs });
		return sharedBrowser;
	}
}

before(async () => {
	const uniqueEntries = [...new Set(ALL_ROUTE_KEYS.map((key) => ROUTE_FIXTURES[key].entry))];
	const routeImports = uniqueEntries
		.map((entry, idx) => `import Route_${idx} from '${entry}';`)
		.join('\n');
	const routeMapEntries = ALL_ROUTE_KEYS.map((routeKey) => {
		const entryIdx = uniqueEntries.indexOf(ROUTE_FIXTURES[routeKey].entry);
		return `${JSON.stringify(routeKey)}: Route_${entryIdx}`;
	}).join(',\n');

	const virtualModules = {
		'$app/state': `
			export const page = {
				get url() {
					return new URL(globalThis.__ROUTE_HREF || globalThis.location?.href || 'http://127.0.0.1/');
				},
				get params() {
					return globalThis.__PAGE_PARAMS || {};
				},
				get data() {
					return globalThis.__PAGE_DATA || {};
				},
				error: null
			};
		`,
		'$app/env': `
			export const browser = typeof window !== 'undefined';
			export const dev = false;
			export const building = false;
		`,
		'$app/environment': `
			export const browser = typeof window !== 'undefined';
			export const dev = false;
			export const building = false;
		`,
		'$app/env/public': `
			export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
			export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder-anon-key';
			export const PUBLIC_TURNSTILE_SITE_KEY = '3x00000000000000000000FF';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
		`,
		'$env/static/public': `
			export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
			export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder-anon-key';
			export const PUBLIC_TURNSTILE_SITE_KEY = '3x00000000000000000000FF';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
		`,
		'$app/navigation': `
			export async function goto() {}
			export function afterNavigate() {}
			export function beforeNavigate() {}
			export function onNavigate() {}
			export function replaceState() {}
			export function pushState() {}
			export async function invalidate() {}
			export async function invalidateAll() {}
			export async function refreshAll() {}
			export async function preloadData() {}
			export async function preloadCode() {}
		`,
		'$app/forms': `
			export function enhance(formElement) {
				const onSubmit = (event) => event.preventDefault();
				formElement.addEventListener('submit', onSubmit);
				return {
					destroy() {
						formElement.removeEventListener('submit', onSubmit);
					}
				};
			}
		`,
		'virtual:contrast-harness-entry': `
			import { createRawSnippet, flushSync, mount, tick, unmount } from 'svelte';
			import '/src/app.css';
			import RootLayout from '/src/routes/+layout.svelte';
			import MerchLayout from '/src/routes/merch/+layout.svelte';
			import RideLayout from '/src/routes/ride/+layout.svelte';
			import MicrositeLayout from '/src/routes/[siteSlug]/+layout.svelte';
			import { merchCart } from '#lib/merch/cart';
			${routeImports}

			const ROUTE_COMPONENTS = {
				${routeMapEntries}
			};

			window.turnstile = {
				render(element) {
					element.innerHTML = '';
					return 'mock-turnstile';
				},
				execute() {},
				remove() {}
			};

			let activeInstance = null;

			globalThis.__renderAuditedRoute = async ({
				routeKey,
				pathname,
				layoutType,
				siteSlug,
				pageSlug,
				colorMode,
				hostDarkOverride,
				cartItems,
				data
			}) => {
				const appTarget = document.getElementById('app');
				if (activeInstance) {
					unmount(activeInstance);
					activeInstance = null;
				}
				appTarget.innerHTML = '';

				const rootEl = document.documentElement;
				rootEl.setAttribute('data-theme', '3fp');

				const hostMode = hostDarkOverride ?? colorMode;
				window.localStorage.setItem('3fp-theme', '3fp');
				window.localStorage.setItem('3fp-color-mode', hostMode);
				window.localStorage.setItem('3fp-microsite-color-mode', colorMode);
				rootEl.classList.toggle('dark', hostMode === 'dark');
				rootEl.style.colorScheme = hostMode;

				if (Array.isArray(cartItems) && cartItems.length > 0) {
					window.localStorage.setItem('3fp_merch_cart_main', JSON.stringify(cartItems));
					merchCart.set(cartItems);
				} else {
					window.localStorage.removeItem('3fp_merch_cart_main');
					merchCart.set([]);
				}

				globalThis.__ROUTE_HREF = new URL(pathname, window.location.origin).href;
				globalThis.__PAGE_PARAMS = {
					...(siteSlug ? { siteSlug } : {}),
					...(pageSlug ? { pageSlug } : {})
				};
				globalThis.__PAGE_DATA = data;
				window.history.replaceState(null, '', pathname);

				const RouteComponent = ROUTE_COMPONENTS[routeKey];
				if (!RouteComponent) {
					throw new Error('Unknown route component for ' + routeKey);
				}

				const pageSnippet = createRawSnippet(() => ({
					render: () => '<div data-route-leaf></div>',
					setup(target) {
						const leaf = mount(RouteComponent, {
							target,
							props: { data, form: null }
						});
						return () => unmount(leaf);
					}
				}));

				const wrappedChildren =
					layoutType === 'merch'
						? createRawSnippet(() => ({
								render: () => '<div data-merch-slot></div>',
								setup(target) {
									const merch = mount(MerchLayout, {
										target,
										props: { children: pageSnippet }
									});
									return () => unmount(merch);
								}
							}))
						: layoutType === 'ride' || layoutType === 'widgetFrame'
							? createRawSnippet(() => ({
									render: () => '<div data-ride-slot></div>',
									setup(target) {
										const ride = mount(RideLayout, {
											target,
											props: { children: pageSnippet }
										});
										return () => unmount(ride);
									}
								}))
							: layoutType === 'microsite'
								? createRawSnippet(() => ({
										render: () => '<div data-microsite-slot></div>',
										setup(target) {
											const ms = mount(MicrositeLayout, {
												target,
												props: { data, children: pageSnippet }
											});
											return () => unmount(ms);
										}
									}))
								: pageSnippet;

				flushSync(() => {
					activeInstance = mount(RootLayout, {
						target: appTarget,
						props: {
							data: {
								user: null,
								userProfile: null,
								ownedGroups: [],
								claimedCodes: [],
								isAdmin: Boolean(data?.isAdmin),
								isMicrosite: layoutType === 'microsite',
								turnstileEnabled: true
							},
							children: wrappedChildren
						}
					});
				});

				await tick();
				rootEl.classList.toggle('dark', hostMode === 'dark');
				rootEl.style.colorScheme = hostMode;
				const msShell = document.querySelector('.microsite-shell');
				if (msShell) {
					msShell.setAttribute('data-color-mode', colorMode);
				}
				await tick();
				await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
			};

			window.__CONTRAST_HARNESS_READY = true;
		`
	};

	const buildResult = await buildVite({
		root: ROOT_DIR,
		configFile: false,
		logLevel: 'error',
		resolve: {
			alias: {
				'#lib': resolve(ROOT_DIR, 'src/lib')
			}
		},
		plugins: [
			{
				name: 'contrast-test-virtual-entries',
				resolveId(id) {
					if (id in virtualModules) return `\0${id}`;
					return null;
				},
				load(id) {
					if (id.startsWith('\0')) {
						const key = id.slice(1);
						if (key in virtualModules) return virtualModules[key];
					}
					return null;
				}
			},
			svelte({ preprocess: vitePreprocess() }),
			tailwindcss()
		],
		build: {
			write: false,
			minify: false,
			cssCodeSplit: false,
			rollupOptions: {
				input: 'virtual:contrast-harness-entry',
				output: {
					codeSplitting: false,
					entryFileNames: 'harness.js',
					assetFileNames: 'harness.[ext]'
				}
			}
		}
	});

	const rawBuild = /** @type {any} */ (buildResult);
	const outputs = Array.isArray(rawBuild) ? rawBuild[0].output : rawBuild.output;
	const jsChunk = outputs.find(
		(/** @type {any} */ item) => item.type === 'chunk' && item.fileName === 'harness.js'
	);
	const cssAsset = outputs.find(
		(/** @type {any} */ item) => item.type === 'asset' && item.fileName.endsWith('.css')
	);
	assert.ok(jsChunk, 'Expected compiled harness.js chunk');
	assert.ok(cssAsset, 'Expected compiled harness.css asset');

	const htmlShell = `<!doctype html>
<html lang="en" data-theme="3fp" class="dark">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="stylesheet" href="/harness.css" />
	<style>*, *::before, *::after { transition-duration: 0s !important; animation-duration: 0s !important; }</style>
</head>
<body>
	<div id="app"></div>
	<script type="module" src="/harness.js"></script>
</body>
</html>`;

	const server = http.createServer((req, res) => {
		const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
		if (reqUrl.pathname === '/harness.js') {
			res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
			res.end(jsChunk.code);
			return;
		}
		if (reqUrl.pathname === '/harness.css') {
			res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
			res.end(cssAsset.source);
			return;
		}
		if (reqUrl.pathname.startsWith('/api/')) {
			res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
			res.end(JSON.stringify({ ok: true, results: [] }));
			return;
		}
		res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
		res.end(htmlShell);
	});

	await new Promise((resolveListen) => {
		server.listen(0, '127.0.0.1', () => resolveListen(undefined));
	});
	const addr = server.address();
	const port = typeof addr === 'object' && addr ? addr.port : 0;

	sharedHarness = {
		origin: `http://127.0.0.1:${port}`,
		close: () => new Promise((resolveClose) => server.close(() => resolveClose()))
	};
});

after(async () => {
	if (sharedBrowser) {
		await sharedBrowser.close();
		sharedBrowser = null;
	}
	if (sharedHarness) {
		await sharedHarness.close();
		sharedHarness = null;
	}
});

/**
 * Installs in-page WCAG 2.2 SC 1.4.11 color parsing and contrast measurement helpers.
 * Supports sRGB (`rgb`/`rgba`), `oklch()`, `oklab()`, and `color(srgb ...)` with exact floating-point math
 * plus a 2D canvas fallback for any additional CSS color syntax.
 * @param {import('playwright').Page} page
 */
async function installContrastHelpers(page) {
	await page.evaluate(() => {
		if (globalThis.__wcagContrastHelpersInstalled) return;

		const canvas = document.createElement('canvas');
		canvas.width = 1;
		canvas.height = 1;
		const ctx = canvas.getContext('2d', { willReadFrequently: true });

		function clamp01(v) {
			return Math.min(1, Math.max(0, v));
		}

		function linearToSrgb(c) {
			const cl = clamp01(c);
			return cl <= 0.0031308 ? 12.92 * cl : 1.055 * Math.pow(cl, 1 / 2.4) - 0.055;
		}

		function srgbToLinear(c) {
			const cl = clamp01(c);
			return cl <= 0.04045 ? cl / 12.92 : Math.pow((cl + 0.055) / 1.055, 2.4);
		}

		function oklabToSrgb(L, a, b) {
			const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
			const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
			const s_ = L - 0.0894841775 * a - 1.291485548 * b;

			const l = l_ * l_ * l_;
			const m = m_ * m_ * m_;
			const s = s_ * s_ * s_;

			const rLin = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
			const gLin = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
			const bLin = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;

			return {
				r: linearToSrgb(rLin),
				g: linearToSrgb(gLin),
				b: linearToSrgb(bLin)
			};
		}

		function parseAlphaToken(raw) {
			if (raw === undefined || raw === null || raw === '') return 1;
			const trimmed = String(raw).trim();
			if (trimmed === 'none') return 0;
			if (trimmed.endsWith('%')) return clamp01(parseFloat(trimmed) / 100);
			const num = parseFloat(trimmed);
			return Number.isFinite(num) ? clamp01(num) : 1;
		}

		function parseCssColor(str) {
			if (!str || str === 'transparent' || str === 'rgba(0, 0, 0, 0)') {
				return { r: 0, g: 0, b: 0, a: 0 };
			}
			const s = String(str).trim();

			const rgbMatch = s.match(/^rgba?\(([^)]+)\)$/i);
			if (rgbMatch) {
				const [channelsPart, alphaPart] = rgbMatch[1].split('/');
				const parts = channelsPart
					.trim()
					.split(/[\s,]+/)
					.filter(Boolean);
				if (parts.length >= 3) {
					const parseChan = (tok) =>
						tok.endsWith('%') ? clamp01(parseFloat(tok) / 100) : clamp01(parseFloat(tok) / 255);
					const a =
						alphaPart !== undefined
							? parseAlphaToken(alphaPart)
							: parts[3] !== undefined
								? parseAlphaToken(parts[3])
								: 1;
					return {
						r: parseChan(parts[0]),
						g: parseChan(parts[1]),
						b: parseChan(parts[2]),
						a
					};
				}
			}

			const oklchMatch = s.match(/^oklch\(([^)]+)\)$/i);
			if (oklchMatch) {
				const [channelsPart, alphaPart] = oklchMatch[1].split('/');
				const [lTok, cTok, hTok] = channelsPart.trim().split(/\s+/);
				const L = lTok.endsWith('%') ? parseFloat(lTok) / 100 : parseFloat(lTok);
				const C = cTok === 'none' ? 0 : parseFloat(cTok);
				let H = 0;
				if (hTok && hTok !== 'none') {
					if (hTok.endsWith('rad')) H = (parseFloat(hTok) * 180) / Math.PI;
					else if (hTok.endsWith('turn')) H = parseFloat(hTok) * 360;
					else H = parseFloat(hTok);
				}
				const rad = (H * Math.PI) / 180;
				const { r, g, b } = oklabToSrgb(L, C * Math.cos(rad), C * Math.sin(rad));
				return { r, g, b, a: parseAlphaToken(alphaPart) };
			}

			const oklabMatch = s.match(/^oklab\(([^)]+)\)$/i);
			if (oklabMatch) {
				const [channelsPart, alphaPart] = oklabMatch[1].split('/');
				const [lTok, aTok, bTok] = channelsPart.trim().split(/\s+/);
				const L = lTok.endsWith('%') ? parseFloat(lTok) / 100 : parseFloat(lTok);
				const aVal = aTok === 'none' ? 0 : parseFloat(aTok);
				const bVal = bTok === 'none' ? 0 : parseFloat(bTok);
				const { r, g, b } = oklabToSrgb(L, aVal, bVal);
				return { r, g, b, a: parseAlphaToken(alphaPart) };
			}

			const colorSrgbMatch = s.match(/^color\(srgb\s+([^)]+)\)$/i);
			if (colorSrgbMatch) {
				const [channelsPart, alphaPart] = colorSrgbMatch[1].split('/');
				const [rTok, gTok, bTok] = channelsPart.trim().split(/\s+/);
				return {
					r: rTok === 'none' ? 0 : clamp01(parseFloat(rTok)),
					g: gTok === 'none' ? 0 : clamp01(parseFloat(gTok)),
					b: bTok === 'none' ? 0 : clamp01(parseFloat(bTok)),
					a: parseAlphaToken(alphaPart)
				};
			}

			if (ctx) {
				ctx.clearRect(0, 0, 1, 1);
				ctx.fillStyle = 'rgba(0,0,0,0)';
				ctx.fillStyle = s;
				ctx.fillRect(0, 0, 1, 1);
				const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
				return { r: r / 255, g: g / 255, b: b / 255, a: a / 255 };
			}
			return { r: 0, g: 0, b: 0, a: 0 };
		}

		function blendOver(fg, bg) {
			const a = fg.a + bg.a * (1 - fg.a);
			if (a <= 0) return { r: 0, g: 0, b: 0, a: 0 };
			return {
				r: (fg.r * fg.a + bg.r * bg.a * (1 - fg.a)) / a,
				g: (fg.g * fg.a + bg.g * bg.a * (1 - fg.a)) / a,
				b: (fg.b * fg.a + bg.b * bg.a * (1 - fg.a)) / a,
				a
			};
		}

		function extractGradientStop(bgImage) {
			if (!bgImage || bgImage === 'none') return null;
			const tokens = bgImage.match(/(?:oklch|oklab|rgba?|color)\([^)]+\)|#[0-9a-fA-F]{3,8}/g);
			if (!tokens || !tokens.length) return null;
			for (let i = tokens.length - 1; i >= 0; i -= 1) {
				const parsed = parseCssColor(tokens[i]);
				if (parsed.a >= 0.999) return parsed;
			}
			return parseCssColor(tokens[0]);
		}

		function resolveBackdropAt(startParent) {
			const chain = [];
			let cur = startParent;
			while (cur && cur instanceof Element) {
				const cs = getComputedStyle(cur);
				const bg = parseCssColor(cs.backgroundColor);
				if (bg.a > 0) {
					chain.push(bg);
				} else if (cs.backgroundImage && cs.backgroundImage !== 'none') {
					const stop = extractGradientStop(cs.backgroundImage);
					if (stop && stop.a > 0) {
						chain.push(stop);
						if (stop.a >= 0.999) break;
					}
				}
				if (bg.a >= 0.999) break;
				cur = cur.parentElement;
			}
			const rootScheme = getComputedStyle(document.documentElement).colorScheme || '';
			const canvasBase = rootScheme.includes('dark')
				? { r: 9 / 255, g: 9 / 255, b: 11 / 255, a: 1 }
				: { r: 1, g: 1, b: 1, a: 1 };

			let acc = canvasBase;
			for (let i = chain.length - 1; i >= 0; i -= 1) {
				acc = blendOver(chain[i], acc);
			}
			return acc;
		}

		function relativeLuminance(rgb) {
			return (
				0.2126 * srgbToLinear(rgb.r) + 0.7152 * srgbToLinear(rgb.g) + 0.0722 * srgbToLinear(rgb.b)
			);
		}

		function contrastRatio(c1, c2) {
			const l1 = relativeLuminance(c1);
			const l2 = relativeLuminance(c2);
			const lighter = Math.max(l1, l2);
			const darker = Math.min(l1, l2);
			return (lighter + 0.05) / (darker + 0.05);
		}

		function isElementVisible(el) {
			if (!(el instanceof HTMLElement)) return false;
			if (el.closest('[aria-hidden="true"], .sr-only, dialog:not([open])')) return false;
			/** @type {HTMLElement | null} */
			let cur = el;
			while (cur) {
				const cs = getComputedStyle(cur);
				if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) {
					return false;
				}
				cur = cur.parentElement;
			}
			const rect = el.getBoundingClientRect();
			return rect.width > 2 && rect.height > 2;
		}

		function measureControlContrast(el) {
			const cs = getComputedStyle(el);
			const outerBg = resolveBackdropAt(el.parentElement);
			const ownBgRaw = parseCssColor(cs.backgroundColor);
			const ownGrad =
				ownBgRaw.a === 0 && cs.backgroundImage !== 'none'
					? extractGradientStop(cs.backgroundImage)
					: null;
			const ownBgLayer = ownBgRaw.a > 0 ? ownBgRaw : ownGrad || { r: 0, g: 0, b: 0, a: 0 };
			const fill = blendOver(ownBgLayer, outerBg);
			const fillContrast = ownBgLayer.a > 0 ? contrastRatio(fill, outerBg) : 1;

			const sides = ['Top', 'Right', 'Bottom', 'Left'];
			let maxBorderWidth = 0;
			let borderRaw = { r: 0, g: 0, b: 0, a: 0 };
			for (const side of sides) {
				const style = cs[`border${side}Style`];
				const width = parseFloat(cs[`border${side}Width`] || '0');
				if (style !== 'none' && width > maxBorderWidth) {
					maxBorderWidth = width;
					borderRaw = parseCssColor(cs[`border${side}Color`]);
				}
			}

			const hasOwnBorder = maxBorderWidth > 0 && borderRaw.a > 0;
			const borderComposited = hasOwnBorder ? blendOver(borderRaw, outerBg) : outerBg;
			const borderContrast = hasOwnBorder ? contrastRatio(borderComposited, outerBg) : 1;

			let wrapperContrast = 1;
			let wrapperSelector = null;
			if (!hasOwnBorder && fillContrast < 3.0) {
				const wrapper = el.closest(
					'.search-input-wrap, .laws-directory-search, .advocacy-faq-item, .faq-item, .widget-tabs, .calendar-nav'
				);
				if (wrapper && wrapper !== el) {
					const wcs = getComputedStyle(wrapper);
					const wOuter = resolveBackdropAt(wrapper.parentElement);
					const wBorderRaw = parseCssColor(wcs.borderTopColor);
					const wBorderW = parseFloat(wcs.borderTopWidth || '0');
					if (wcs.borderTopStyle !== 'none' && wBorderW > 0 && wBorderRaw.a > 0) {
						wrapperContrast = contrastRatio(blendOver(wBorderRaw, wOuter), wOuter);
						wrapperSelector = wrapper.className;
					}
				}
			}

			const fgColor = blendOver(parseCssColor(cs.color), fill);
			const fgContrast = contrastRatio(fgColor, fill);

			const effectiveBoundaryContrast = Math.max(borderContrast, fillContrast, wrapperContrast);

			return {
				hasOwnBorder,
				hasOwnFill: ownBgLayer.a > 0,
				hasWrapperBorder: wrapperSelector !== null,
				borderWidth: maxBorderWidth,
				borderContrast: Number(borderContrast.toFixed(2)),
				fillContrast: Number(fillContrast.toFixed(2)),
				wrapperContrast: Number(wrapperContrast.toFixed(2)),
				fgContrast: Number(fgContrast.toFixed(2)),
				effectiveBoundaryContrast: Number(effectiveBoundaryContrast.toFixed(2)),
				borderColorCss: cs.borderTopColor,
				bgColorCss: cs.backgroundColor
			};
		}

		globalThis.__wcagContrast = {
			parseCssColor,
			blendOver,
			resolveBackdropAt,
			contrastRatio,
			isElementVisible,
			measureControlContrast
		};
		globalThis.__wcagContrastHelpersInstalled = true;
	});
}

/**
 * Renders one of the 12 audited routes in the requested light or dark mode.
 * @param {import('playwright').Page} page
 * @param {string} routeKey
 * @param {'light' | 'dark'} colorMode
 * @param {{ hostDarkOverride?: 'light' | 'dark', widgetTab?: 'list' | 'calendar' }} [opts]
 */
async function renderRouteInMode(page, routeKey, colorMode, opts = {}) {
	const fixture = ROUTE_FIXTURES[routeKey];
	assert.ok(fixture, `Missing fixture for ${routeKey}`);

	const dataCopy = structuredClone(fixture.data);
	if (routeKey === '/ride/widget/frame') {
		dataCopy.config.theme = colorMode;
		if (opts.widgetTab) {
			dataCopy.config.defaultTab = opts.widgetTab;
		}
	}

	await page.evaluate(
		async ({
			key,
			pathname,
			layoutType,
			siteSlug,
			pageSlug,
			mode,
			hostDarkOverride,
			cartItems,
			data
		}) => {
			await globalThis.__renderAuditedRoute({
				routeKey: key,
				pathname,
				layoutType,
				siteSlug,
				pageSlug,
				colorMode: mode,
				hostDarkOverride,
				cartItems,
				data
			});
		},
		{
			key: routeKey,
			pathname: fixture.pathname,
			layoutType: fixture.layoutType,
			siteSlug: fixture.siteSlug || '',
			pageSlug: fixture.pageSlug || '',
			mode: colorMode,
			hostDarkOverride: opts.hostDarkOverride,
			cartItems: fixture.seedCart ? SAMPLE_CART_ITEMS : [],
			data: dataCopy
		}
	);
	await installContrastHelpers(page);
}

test('all 12 audited routes record 0 active control failures below 3.0:1 across light and dark modes', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	const page = await context.newPage();
	await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
	await page.waitForFunction(() => /** @type {any} */ (window).__CONTRAST_HARNESS_READY === true);

	const failures = [];

	for (const routeKey of ALL_TWELVE_ROUTES) {
		for (const colorMode of /** @type {const} */ (['light', 'dark'])) {
			await renderRouteInMode(page, routeKey, colorMode);

			// On /merch/checkout, select the shipping fulfillment method so address fields & State Combobox render!
			if (routeKey === '/merch/checkout') {
				const methodSelect = page.locator('#manual_method');
				if ((await methodSelect.count()) > 0) {
					await methodSelect.selectOption('method-usps');
					await page.waitForTimeout(50);
				}
			}

			const routeFailures = await page.evaluate(
				({ currentRoute, currentMode }) => {
					const { isElementVisible, measureControlContrast } = globalThis.__wcagContrast;
					const scope =
						document.querySelector('.microsite-shell') ||
						document.querySelector('.widget-shell') ||
						document.querySelector('.app-shell main') ||
						document.body;

					const controls = scope.querySelectorAll(
						'input:not([type="hidden"]), select, textarea, button, [role="switch"], [role="combobox"]'
					);
					const bad = [];

					for (const el of controls) {
						if (!isElementVisible(el)) continue;
						if (
							/** @type {any} */ (el).disabled ||
							el.matches(':disabled') ||
							el.getAttribute('aria-disabled') === 'true'
						) {
							continue;
						}

						const metrics = measureControlContrast(el);
						const tag = el.tagName.toLowerCase();
						const isFormField =
							tag === 'input' ||
							tag === 'select' ||
							tag === 'textarea' ||
							el.getAttribute('role') === 'combobox' ||
							el.getAttribute('role') === 'switch';

						// Every form field, switch, combobox, and bordered/filled button must reach >= 3.0:1 boundary contrast.
						// Borderless/transparent text or icon buttons must reach >= 3.0:1 via either enclosing group border or icon/label contrast (G207).
						const ratio =
							isFormField || metrics.hasOwnBorder || metrics.fillContrast >= 1.2
								? metrics.effectiveBoundaryContrast
								: Math.max(metrics.effectiveBoundaryContrast, metrics.fgContrast);

						if (ratio < 3.0) {
							const id = el.id ? `#${el.id}` : '';
							const label = (
								el.getAttribute('aria-label') ||
								el.textContent ||
								el.getAttribute('placeholder') ||
								el.getAttribute('name') ||
								''
							)
								.trim()
								.slice(0, 48);
							bad.push({
								route: currentRoute,
								mode: currentMode,
								control: `${tag}${id} (${label})`,
								ratio,
								metrics
							});
						}
					}
					return bad;
				},
				{ currentRoute: routeKey, currentMode: colorMode }
			);

			failures.push(...routeFailures);

			// Also verify /ride/widget/frame calendar view controls (.calendar-nav, .calendar-nav button)
			if (routeKey === '/ride/widget/frame') {
				await renderRouteInMode(page, routeKey, colorMode, { widgetTab: 'calendar' });
				const calendarFailures = await page.evaluate(
					({ currentRoute, currentMode }) => {
						const { isElementVisible, measureControlContrast } = globalThis.__wcagContrast;
						const navButtons = document.querySelectorAll('.calendar-nav button');
						const bad = [];
						for (const btn of navButtons) {
							if (!isElementVisible(btn)) continue;
							const metrics = measureControlContrast(btn);
							if (metrics.effectiveBoundaryContrast < 3.0) {
								bad.push({
									route: `${currentRoute} (calendar)`,
									mode: currentMode,
									control: `calendar-nav button (${(btn.textContent || '').trim()})`,
									ratio: metrics.effectiveBoundaryContrast,
									metrics
								});
							}
						}
						return bad;
					},
					{ currentRoute: routeKey, currentMode: colorMode }
				);
				failures.push(...calendarFailures);
			}
		}
	}

	await context.close();
	assert.deepEqual(
		failures,
		[],
		`Expected 0 active controls below 3.0:1 across all 12 audited routes, found:\n${JSON.stringify(failures, null, 2)}`
	);
});

test('asphalt controls render >= 3.25:1 at rest and >= 17.0:1 on focus, while #country stays disabled and muted', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	const page = await context.newPage();
	await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
	await page.waitForFunction(() => /** @type {any} */ (window).__CONTRAST_HARNESS_READY === true);

	const routeControlSelectors = [
		{ route: '/donate', selectors: ['#donor_name', '#donor_email', '#donor_message'] },
		{
			route: '/get-involved',
			selectors: ['#fullName', '#email', '#phone', '#message']
		},
		{
			route: '/merch/checkout',
			selectors: [
				'#customer_name',
				'#customer_email',
				'#customer_phone',
				'#manual_method',
				'#line1',
				'#line2',
				'#city',
				'#state',
				'button[aria-label="Toggle state options"]',
				'#postal'
			]
		},
		{
			route: '/merch/orders',
			selectors: ['#lookup_order_number', '#lookup_email']
		}
	];

	for (const colorMode of /** @type {const} */ (['light', 'dark'])) {
		for (const { route, selectors } of routeControlSelectors) {
			await renderRouteInMode(page, route, colorMode);
			if (route === '/merch/checkout') {
				await page.locator('#manual_method').selectOption('method-usps');
				await page.waitForTimeout(50);

				const countryDisabled = await page.$eval('#country', (el) => ({
					disabled: /** @type {HTMLInputElement} */ (el).disabled,
					className: el.className
				}));
				assert.equal(countryDisabled.disabled, true, '#country must remain disabled');
				assert.match(countryDisabled.className, /border-surface-800/);
			}

			for (const selector of selectors) {
				const restMetrics = await page.$eval(selector, (el) =>
					globalThis.__wcagContrast.measureControlContrast(el)
				);
				assert.ok(
					restMetrics.borderContrast >= 3.25,
					`${route} (${colorMode}) ${selector} rest border contrast ${restMetrics.borderContrast}:1 must be >= 3.25:1`
				);

				await page.locator(selector).focus();
				const focusMetrics = await page.$eval(selector, (el) =>
					globalThis.__wcagContrast.measureControlContrast(el)
				);
				assert.ok(
					focusMetrics.borderContrast >= 17.0,
					`${route} (${colorMode}) ${selector} focus border contrast ${focusMetrics.borderContrast}:1 must be >= 17.0:1`
				);
			}
		}
	}

	await context.close();
});

test('surface-900 and surface-100-900 panel controls reach >= 4.30:1 in dark mode and >= 5.60:1 in light mode with >= 3.0:1 icons', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	const page = await context.newPage();
	await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
	await page.waitForFunction(() => /** @type {any} */ (window).__CONTRAST_HARNESS_READY === true);

	// 1. /merch desktop cart steppers and remove button on bg-surface-900
	for (const colorMode of /** @type {const} */ (['light', 'dark'])) {
		await renderRouteInMode(page, '/merch', colorMode);
		const cartMetrics = await page.evaluate(() => {
			const { isElementVisible, measureControlContrast } = globalThis.__wcagContrast;
			const removeBtn = Array.from(document.querySelectorAll('button[aria-label^="Remove "]')).find(
				(el) => isElementVisible(el)
			);
			const minusBtn = Array.from(
				document.querySelectorAll('button[aria-label^="Decrease quantity"]')
			).find((el) => isElementVisible(el));
			if (!removeBtn || !minusBtn) return null;

			const stepperGroup = minusBtn.parentElement;
			return {
				remove: measureControlContrast(removeBtn),
				stepperGroup: stepperGroup ? measureControlContrast(stepperGroup) : null,
				minusIconContrast: measureControlContrast(minusBtn).fgContrast
			};
		});

		assert.ok(cartMetrics, `Expected visible desktop cart controls on /merch (${colorMode})`);
		assert.ok(
			cartMetrics.remove.borderContrast >= 4.3,
			`/merch (${colorMode}) remove button border contrast ${cartMetrics.remove.borderContrast}:1 must be >= 4.30:1`
		);
		assert.ok(
			cartMetrics.stepperGroup && cartMetrics.stepperGroup.borderContrast >= 4.3,
			`/merch (${colorMode}) stepper group border contrast ${cartMetrics.stepperGroup?.borderContrast}:1 must be >= 4.30:1`
		);
		assert.ok(
			cartMetrics.remove.fgContrast >= 3.0 && cartMetrics.minusIconContrast >= 3.0,
			`/merch (${colorMode}) stepper/remove icon contrast must stay >= 3.0:1`
		);
	}

	// 2. /merch/checkout #notes on bg-surface-100-900 adaptive panel
	await renderRouteInMode(page, '/merch/checkout', 'dark');
	const darkNotes = await page.$eval('#notes', (el) =>
		globalThis.__wcagContrast.measureControlContrast(el)
	);
	assert.ok(
		darkNotes.borderContrast >= 4.3,
		`/merch/checkout (dark) #notes border contrast ${darkNotes.borderContrast}:1 must be >= 4.30:1`
	);

	await renderRouteInMode(page, '/merch/checkout', 'light');
	const lightNotes = await page.$eval('#notes', (el) =>
		globalThis.__wcagContrast.measureControlContrast(el)
	);
	assert.ok(
		lightNotes.borderContrast >= 5.6,
		`/merch/checkout (light) #notes border contrast ${lightNotes.borderContrast}:1 must be >= 5.60:1`
	);

	await context.close();
});

test('/ride/widget switches and scope buttons meet >= 3.0:1 outer contrast and >= 4.5:1 inner thumb contrast in both modes', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	const page = await context.newPage();
	await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
	await page.waitForFunction(() => /** @type {any} */ (window).__CONTRAST_HARNESS_READY === true);

	for (const colorMode of /** @type {const} */ (['light', 'dark'])) {
		await renderRouteInMode(page, '/ride/widget', colorMode);

		const scopeButtons = page.locator('button[aria-pressed]');
		assert.equal(await scopeButtons.count(), 2, 'Expected 2 scope buttons on /ride/widget');
		for (let i = 0; i < 2; i += 1) {
			const metrics = await scopeButtons
				.nth(i)
				.evaluate((el) => globalThis.__wcagContrast.measureControlContrast(el));
			assert.ok(
				metrics.effectiveBoundaryContrast >= 3.0,
				`/ride/widget (${colorMode}) scope button #${i} contrast ${metrics.effectiveBoundaryContrast}:1 must be >= 3.0:1`
			);
		}

		const switches = page.locator('[role="switch"]');
		assert.equal(await switches.count(), 4, 'Expected 4 role="switch" controls on /ride/widget');

		for (let pass = 0; pass < 2; pass += 1) {
			for (let i = 0; i < 4; i += 1) {
				const sw = switches.nth(i);
				const switchMetrics = await sw.evaluate((el) => {
					const {
						parseCssColor,
						blendOver,
						resolveBackdropAt,
						contrastRatio,
						measureControlContrast
					} = globalThis.__wcagContrast;
					const outer = measureControlContrast(el);
					const thumb = el.querySelector('span');
					const trackBg = blendOver(
						parseCssColor(getComputedStyle(el).backgroundColor),
						resolveBackdropAt(el.parentElement)
					);
					const thumbBg = thumb
						? blendOver(parseCssColor(getComputedStyle(thumb).backgroundColor), trackBg)
						: trackBg;
					return {
						checked: el.getAttribute('aria-checked'),
						outerContrast: outer.effectiveBoundaryContrast,
						thumbContrast: Number(contrastRatio(thumbBg, trackBg).toFixed(2))
					};
				});

				assert.ok(
					switchMetrics.outerContrast >= 3.0,
					`/ride/widget (${colorMode}) switch #${i} (aria-checked=${switchMetrics.checked}) outer contrast ${switchMetrics.outerContrast}:1 must be >= 3.0:1`
				);
				assert.ok(
					switchMetrics.thumbContrast >= 4.5,
					`/ride/widget (${colorMode}) switch #${i} (aria-checked=${switchMetrics.checked}) thumb contrast ${switchMetrics.thumbContrast}:1 must be >= 4.5:1`
				);
			}
			// Toggle all 4 switches to verify the opposite checked/unchecked state as well!
			if (pass === 0) {
				for (let i = 0; i < 4; i += 1) {
					await switches.nth(i).click();
				}
				await page.waitForTimeout(40);
			}
		}
	}

	await context.close();
});

test('partner microsite light-dark() control borders isolate cleanly when html.dark disagrees with data-color-mode', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	const page = await context.newPage();
	await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
	await page.waitForFunction(() => /** @type {any} */ (window).__CONTRAST_HARNESS_READY === true);

	// Host html is .dark, while microsite shell is explicitly light mode (and vice versa)
	for (const [micrositeMode, hostOverride] of /** @type {const} */ ([
		['light', 'dark'],
		['dark', 'light']
	])) {
		await renderRouteInMode(page, '/biketempe/updates', micrositeMode, {
			hostDarkOverride: hostOverride
		});
		const searchInputContrast = await page.$eval('input[name="q"]', (el) =>
			globalThis.__wcagContrast.measureControlContrast(el)
		);
		assert.ok(
			searchInputContrast.borderContrast >= 3.0,
			`/biketempe/updates (microsite=${micrositeMode}, host=${hostOverride}) search input border contrast ${searchInputContrast.borderContrast}:1 must be >= 3.0:1`
		);
	}

	await context.close();
});

test('ride controls meet >= 4.5:1 text contrast in light and dark modes and /ride/new mobile CTAs wrap with centered gap', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	const page = await context.newPage();
	await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
	await page.waitForFunction(() => /** @type {any} */ (window).__CONTRAST_HARNESS_READY === true);

	for (const colorMode of /** @type {const} */ (['light', 'dark'])) {
		// 1. /ride/new unauthenticated gate text, yellow accent span, and Back to rides link
		await renderRouteInMode(page, '/ride/new', colorMode);
		const rideNewMetrics = await page.evaluate(() => {
			const { measureControlContrast, parseCssColor } = globalThis.__wcagContrast;
			const section = document.querySelector('main section');
			const heading = section?.querySelector('h1');
			const accentSpan = heading?.querySelector('span');
			const paragraph = section?.querySelector('p');
			const backLink = section?.querySelector('a[href="/ride"]');
			if (!heading || !accentSpan || !paragraph || !backLink) return null;

			const accentRgb = parseCssColor(getComputedStyle(accentSpan).color);
			const headingRgb = parseCssColor(getComputedStyle(heading).color);
			return {
				headingContrast: measureControlContrast(heading).fgContrast,
				accentContrast: measureControlContrast(accentSpan).fgContrast,
				accentIsDistinctYellow: accentRgb.r > 0.8 && accentRgb.g > 0.7 && accentRgb.b < 0.3,
				headingIsLight: headingRgb.r > 0.9 && headingRgb.g > 0.9 && headingRgb.b > 0.9,
				paragraphContrast: measureControlContrast(paragraph).fgContrast,
				backLinkContrast: measureControlContrast(backLink).fgContrast
			};
		});

		assert.ok(rideNewMetrics, `Expected /ride/new gate elements in ${colorMode} mode`);
		assert.ok(
			rideNewMetrics.headingContrast >= 4.5,
			`/ride/new (${colorMode}) h1 contrast ${rideNewMetrics.headingContrast}:1 must be >= 4.5:1`
		);
		assert.equal(
			rideNewMetrics.headingIsLight,
			true,
			`/ride/new (${colorMode}) h1 must render light text over dark hero`
		);
		assert.ok(
			rideNewMetrics.accentContrast >= 4.5,
			`/ride/new (${colorMode}) h1 span accent contrast ${rideNewMetrics.accentContrast}:1 must be >= 4.5:1`
		);
		assert.equal(
			rideNewMetrics.accentIsDistinctYellow,
			true,
			`/ride/new (${colorMode}) nested "event" span must stay yellow (not overridden by text-surface-50!)`
		);
		assert.ok(
			rideNewMetrics.paragraphContrast >= 4.5,
			`/ride/new (${colorMode}) paragraph contrast ${rideNewMetrics.paragraphContrast}:1 must be >= 4.5:1`
		);
		assert.ok(
			rideNewMetrics.backLinkContrast >= 4.5,
			`/ride/new (${colorMode}) Back to rides link contrast ${rideNewMetrics.backLinkContrast}:1 must be >= 4.5:1`
		);

		// 2. /ride/widget Reset button, Clear organization button, retired ?wid= banner icon, and geocoding alerts
		await renderRouteInMode(page, '/ride/widget', colorMode);
		const widgetStaticMetrics = await page.evaluate(() => {
			const { measureControlContrast } = globalThis.__wcagContrast;
			const buttons = Array.from(document.querySelectorAll('button'));
			const resetBtn = buttons.find((btn) => (btn.textContent || '').trim() === 'Reset');
			const clearOrgBtn = buttons.find((btn) =>
				(btn.textContent || '').includes('Clear organization')
			);
			const retiredBanner = Array.from(document.querySelectorAll('[role="status"]')).find((el) =>
				(el.textContent || '').includes('?wid=')
			);
			const retiredIcon = retiredBanner ? retiredBanner.querySelector('svg') : null;
			return {
				reset: resetBtn ? measureControlContrast(resetBtn) : null,
				clearOrg: clearOrgBtn ? measureControlContrast(clearOrgBtn) : null,
				retiredIcon: retiredIcon ? measureControlContrast(retiredIcon) : null
			};
		});
		assert.ok(widgetStaticMetrics.reset, `Expected Reset button on /ride/widget (${colorMode})`);
		assert.ok(
			widgetStaticMetrics.reset.fgContrast >= 4.5,
			`/ride/widget (${colorMode}) Reset button text contrast ${widgetStaticMetrics.reset.fgContrast}:1 must be >= 4.5:1`
		);
		assert.ok(
			widgetStaticMetrics.reset.effectiveBoundaryContrast >= 3.0,
			`/ride/widget (${colorMode}) Reset button boundary contrast ${widgetStaticMetrics.reset.effectiveBoundaryContrast}:1 must be >= 3.0:1`
		);
		assert.ok(
			widgetStaticMetrics.clearOrg,
			`Expected Clear organization button on /ride/widget (${colorMode})`
		);
		assert.ok(
			widgetStaticMetrics.clearOrg.fgContrast >= 4.5,
			`/ride/widget (${colorMode}) Clear organization button text contrast ${widgetStaticMetrics.clearOrg.fgContrast}:1 must be >= 4.5:1`
		);
		assert.ok(
			widgetStaticMetrics.retiredIcon,
			`Expected retired ?wid= banner icon on /ride/widget (${colorMode})`
		);
		assert.ok(
			widgetStaticMetrics.retiredIcon.fgContrast >= 3.0,
			`/ride/widget (${colorMode}) retired ?wid= banner icon contrast ${widgetStaticMetrics.retiredIcon.fgContrast}:1 must be >= 3.0:1`
		);

		const locationInput = page.locator('#widget-location-input');
		await locationInput.fill('Nowhereville 00000');
		const geoAlert = page.locator('p[role="alert"]').filter({ hasText: 'Nowhereville 00000' });
		await geoAlert.waitFor({ state: 'visible', timeout: 5000 });
		const unmatchedAlertMetrics = await geoAlert.evaluate((el) =>
			globalThis.__wcagContrast.measureControlContrast(el)
		);
		assert.ok(
			unmatchedAlertMetrics.fgContrast >= 4.5,
			`/ride/widget (${colorMode}) geocoding unmatched alert contrast ${unmatchedAlertMetrics.fgContrast}:1 must be >= 4.5:1`
		);

		const failGeocodeHandler = async (/** @type {import('playwright').Route} */ route) => {
			await route.fulfill({
				status: 503,
				contentType: 'application/json',
				body: JSON.stringify({ error: 'Geocode unavailable' })
			});
		};
		await page.route('**/api/geocode*', failGeocodeHandler);
		try {
			await locationInput.fill('Errorville 99999');
			const geoErrorAlert = page.locator('p[role="alert"]').filter({ hasText: 'Errorville 99999' });
			await geoErrorAlert.waitFor({ state: 'visible', timeout: 5000 });
			const errorAlertMetrics = await geoErrorAlert.evaluate((el) =>
				globalThis.__wcagContrast.measureControlContrast(el)
			);
			assert.ok(
				errorAlertMetrics.fgContrast >= 4.5,
				`/ride/widget (${colorMode}) geocoding error alert contrast ${errorAlertMetrics.fgContrast}:1 must be >= 4.5:1`
			);
		} finally {
			await page.unroute('**/api/geocode*', failGeocodeHandler);
		}

		// 3. RideEditor Required badges, Hosting heading/description, hero contrast, gallery trigger, and inactive roster tabs
		await renderRouteInMode(page, '/ride/sample-ride/manage', colorMode);
		const editorDetailsMetrics = await page.evaluate(() => {
			const {
				measureControlContrast,
				isElementVisible,
				parseCssColor,
				blendOver,
				resolveBackdropAt,
				contrastRatio
			} = globalThis.__wcagContrast;
			const requiredBadges = Array.from(document.querySelectorAll('span')).filter(
				(el) => (el.textContent || '').trim() === 'Required' && isElementVisible(el)
			);
			const hostingHeading = Array.from(document.querySelectorAll('div')).find(
				(el) =>
					el.children.length === 0 &&
					(el.textContent || '').trim() === 'Hosting' &&
					isElementVisible(el)
			);
			const hostingDesc = hostingHeading?.nextElementSibling;
			const heroDesc = document.querySelector('.editor-hero h1 + p');
			let heroDescContrast = 0;
			if (heroDesc && isElementVisible(heroDesc)) {
				const cs = getComputedStyle(heroDesc);
				const opacity = parseFloat(cs.opacity || '1');
				const fg = parseCssColor(cs.color);
				const bg = resolveBackdropAt(heroDesc);
				const effectiveFg = blendOver({ ...fg, a: fg.a * opacity }, bg);
				heroDescContrast = Number(contrastRatio(effectiveFg, bg).toFixed(2));
			}
			const addGalleryBtn = Array.from(document.querySelectorAll('button')).find(
				(el) => (el.textContent || '').trim() === 'Add gallery photos' && isElementVisible(el)
			);
			return {
				requiredCount: requiredBadges.length,
				requiredContrasts: requiredBadges.map((el) => measureControlContrast(el).fgContrast),
				hostingHeadingContrast: hostingHeading
					? measureControlContrast(hostingHeading).fgContrast
					: 0,
				hostingDescContrast: hostingDesc ? measureControlContrast(hostingDesc).fgContrast : 0,
				heroDescContrast,
				addGalleryMetrics: addGalleryBtn ? measureControlContrast(addGalleryBtn) : null
			};
		});

		assert.equal(
			editorDetailsMetrics.requiredCount,
			4,
			`Expected 4 visible Required badges in RideEditor (${colorMode})`
		);
		for (let i = 0; i < editorDetailsMetrics.requiredContrasts.length; i += 1) {
			assert.ok(
				editorDetailsMetrics.requiredContrasts[i] >= 4.5,
				`RideEditor (${colorMode}) Required badge #${i} contrast ${editorDetailsMetrics.requiredContrasts[i]}:1 must be >= 4.5:1`
			);
		}
		assert.ok(
			editorDetailsMetrics.hostingHeadingContrast >= 4.5,
			`RideEditor (${colorMode}) Hosting heading contrast ${editorDetailsMetrics.hostingHeadingContrast}:1 must be >= 4.5:1`
		);
		assert.ok(
			editorDetailsMetrics.hostingDescContrast >= 4.5,
			`RideEditor (${colorMode}) Hosting description contrast ${editorDetailsMetrics.hostingDescContrast}:1 must be >= 4.5:1`
		);
		assert.ok(
			editorDetailsMetrics.heroDescContrast >= 4.5,
			`RideEditor (${colorMode}) .editor-hero description contrast ${editorDetailsMetrics.heroDescContrast}:1 must be >= 4.5:1`
		);
		assert.ok(
			editorDetailsMetrics.addGalleryMetrics,
			`Expected visible Add gallery photos button in RideEditor (${colorMode})`
		);
		assert.ok(
			editorDetailsMetrics.addGalleryMetrics.effectiveBoundaryContrast >= 3.0,
			`RideEditor (${colorMode}) Add gallery photos boundary contrast ${editorDetailsMetrics.addGalleryMetrics.effectiveBoundaryContrast}:1 must be >= 3.0:1`
		);
		assert.ok(
			editorDetailsMetrics.addGalleryMetrics.fgContrast >= 4.5,
			`RideEditor (${colorMode}) Add gallery photos text contrast ${editorDetailsMetrics.addGalleryMetrics.fgContrast}:1 must be >= 4.5:1`
		);

		// Switch to Hosts and Participants tab to verify View public ride link and inactive Going / Cancelled roster tabs (idle & hover)
		await page.getByRole('button', { name: 'Hosts and Participants' }).click();
		await page.waitForTimeout(50);

		const viewPublicRideLink = page.locator('.editor-hero').getByRole('link', {
			name: 'View public ride'
		});
		const viewPublicRideMetrics = await viewPublicRideLink.evaluate((el) =>
			globalThis.__wcagContrast.measureControlContrast(el)
		);
		assert.ok(
			viewPublicRideMetrics.fgContrast >= 4.5,
			`RideEditor (${colorMode}) View public ride text contrast ${viewPublicRideMetrics.fgContrast}:1 must be >= 4.5:1`
		);
		assert.ok(
			viewPublicRideMetrics.effectiveBoundaryContrast >= 3.0,
			`RideEditor (${colorMode}) View public ride boundary contrast ${viewPublicRideMetrics.effectiveBoundaryContrast}:1 must be >= 3.0:1`
		);

		const rosterGroup = page.getByRole('group', {
			name: 'Filter occurrence roster by RSVP status'
		});
		const goingTab = rosterGroup.getByRole('button', { name: /Going/i });
		const cancelledTab = rosterGroup.getByRole('button', { name: /Cancelled/i });

		// Initially Going is active and Cancelled is inactive
		const cancelledIdle = await cancelledTab.evaluate((el) =>
			globalThis.__wcagContrast.measureControlContrast(el)
		);
		assert.ok(
			cancelledIdle.fgContrast >= 4.5,
			`RideEditor (${colorMode}) inactive Cancelled tab idle contrast ${cancelledIdle.fgContrast}:1 must be >= 4.5:1`
		);
		await cancelledTab.hover();
		const cancelledHover = await cancelledTab.evaluate((el) =>
			globalThis.__wcagContrast.measureControlContrast(el)
		);
		assert.ok(
			cancelledHover.fgContrast >= 4.5,
			`RideEditor (${colorMode}) inactive Cancelled tab hover contrast ${cancelledHover.fgContrast}:1 must be >= 4.5:1`
		);

		// Click Cancelled so Going becomes inactive
		await cancelledTab.click();
		await page.waitForTimeout(40);
		const goingIdle = await goingTab.evaluate((el) =>
			globalThis.__wcagContrast.measureControlContrast(el)
		);
		assert.ok(
			goingIdle.fgContrast >= 4.5,
			`RideEditor (${colorMode}) inactive Going tab idle contrast ${goingIdle.fgContrast}:1 must be >= 4.5:1`
		);
		await goingTab.hover();
		const goingHover = await goingTab.evaluate((el) =>
			globalThis.__wcagContrast.measureControlContrast(el)
		);
		assert.ok(
			goingHover.fgContrast >= 4.5,
			`RideEditor (${colorMode}) inactive Going tab hover contrast ${goingHover.fgContrast}:1 must be >= 4.5:1`
		);
	}

	// 4. Mobile 390x844 viewport check for /ride/new CTA wrapping, vertical gap, and centered alignment
	await page.setViewportSize({ width: 390, height: 844 });
	await renderRouteInMode(page, '/ride/new', 'light');
	const mobileCtaLayout = await page.evaluate(() => {
		const section = document.querySelector('main section');
		const loginBtn = section?.querySelector('button');
		const backLink = section?.querySelector('a[href="/ride"]');
		if (!loginBtn || !backLink) return null;
		const a = loginBtn.getBoundingClientRect();
		const b = backLink.getBoundingClientRect();
		const centerA = a.left + a.width / 2;
		const centerB = b.left + b.width / 2;
		return {
			verticalGap: Number((b.top - a.bottom).toFixed(2)),
			centerOffset: Number(Math.abs(centerA - centerB).toFixed(2))
		};
	});

	assert.ok(mobileCtaLayout, 'Expected /ride/new CTA controls on 390x844 viewport');
	assert.ok(
		mobileCtaLayout.verticalGap >= 10,
		`/ride/new mobile CTA vertical gap ${mobileCtaLayout.verticalGap}px must be >= 10px (gap-3)`
	);
	assert.ok(
		mobileCtaLayout.centerOffset <= 2,
		`/ride/new mobile CTA center offset ${mobileCtaLayout.centerOffset}px must be <= 2px (centered)`
	);

	await context.close();
});

test('Road ID focused email borders meet >= 3.0:1 and signed-in Production Update label meets >= 4.5:1 across light and dark modes', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	const page = await context.newPage();
	await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
	await page.waitForFunction(() => /** @type {any} */ (window).__CONTRAST_HARNESS_READY === true);

	const emailStates = /** @type {const} */ ([
		{ label: 'untouched', value: null },
		{ label: 'invalid', value: 'not-an-email' },
		{ label: 'valid', value: 'jane@example.com' }
	]);

	for (const colorMode of /** @type {const} */ (['light', 'dark'])) {
		// 1. /roadid/[code] unclaimed: focused #claim-email across untouched, invalid, and valid states
		await renderRouteInMode(page, '/roadid/unclaimed', colorMode);
		const claimEmail = page.locator('#claim-email');
		await claimEmail.waitFor({ state: 'visible', timeout: 5000 });

		for (const state of emailStates) {
			if (state.value !== null) {
				await claimEmail.fill(state.value);
			}
			await claimEmail.focus();
			const focusMetrics = await claimEmail.evaluate((el) =>
				globalThis.__wcagContrast.measureControlContrast(el)
			);
			assert.ok(
				focusMetrics.borderContrast >= 3.0,
				`/roadid/unclaimed (${colorMode}, ${state.label}) focused #claim-email border contrast ${focusMetrics.borderContrast}:1 must be >= 3.0:1`
			);
		}

		// 2. /roadid/[code] claimed: focused #owner-email across untouched, invalid, and valid states
		await renderRouteInMode(page, '/roadid/claimed', colorMode);
		await page.getByRole('button', { name: /Owner\? Edit Emergency ID/i }).click();
		const ownerEmail = page.locator('#owner-email');
		await ownerEmail.waitFor({ state: 'visible', timeout: 5000 });

		for (const state of emailStates) {
			if (state.value !== null) {
				await ownerEmail.fill(state.value);
			}
			await ownerEmail.focus();
			const focusMetrics = await ownerEmail.evaluate((el) =>
				globalThis.__wcagContrast.measureControlContrast(el)
			);
			assert.ok(
				focusMetrics.borderContrast >= 3.0,
				`/roadid/claimed (${colorMode}, ${state.label}) focused #owner-email border contrast ${focusMetrics.borderContrast}:1 must be >= 3.0:1`
			);
		}

		// Verify adaptive sibling tab panels (Crash Response / Safety Tips) keep the page color-scheme
		for (const tabName of ['Crash Response', 'Safety Tips']) {
			await page.getByRole('tab', { name: tabName }).click();
			await page.waitForTimeout(30);
			const activePanelScheme = await page.evaluate(() => {
				const panel = document.querySelector('[role="tabpanel"]:not([hidden])');
				return panel ? getComputedStyle(panel).colorScheme : null;
			});
			assert.equal(
				activePanelScheme,
				colorMode,
				`/roadid/claimed (${colorMode}) "${tabName}" tab panel must stay in page color-scheme (${colorMode}), got ${activePanelScheme}`
			);
		}

		// 3. /roadid signed-in: Production Update: label text contrast >= 4.5:1
		await renderRouteInMode(page, '/roadid', colorMode);
		const noticeMetrics = await page.evaluate(() => {
			const { measureControlContrast, isElementVisible } = globalThis.__wcagContrast;
			const strong = Array.from(document.querySelectorAll('aside strong')).find(
				(el) => (el.textContent || '').trim() === 'Production Update:' && isElementVisible(el)
			);
			return strong ? measureControlContrast(strong) : null;
		});
		assert.ok(
			noticeMetrics,
			`Expected visible signed-in "Production Update:" label on /roadid (${colorMode})`
		);
		assert.ok(
			noticeMetrics.fgContrast >= 4.5,
			`/roadid (${colorMode}) "Production Update:" label contrast ${noticeMetrics.fgContrast}:1 must be >= 4.5:1`
		);
	}

	await context.close();
});
