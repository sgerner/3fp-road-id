import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { build as buildVite } from 'vite';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');

const SVG_COVER =
	'data:image/svg+xml;utf8,' +
	encodeURIComponent(
		'<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="600"><rect width="1200" height="600" fill="#18181b"/><rect x="80" y="80" width="320" height="440" fill="#ffd600"/></svg>'
	);

const SVG_LOGO =
	'data:image/svg+xml;utf8,' +
	encodeURIComponent(
		'<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128"><rect width="128" height="128" fill="#ffd600"/><circle cx="64" cy="64" r="36" fill="#09090b"/></svg>'
	);

function buildFixtures() {
	const sampleGroup = {
		id: 'group-tbag',
		slug: 'tempe-bicycle-action-group',
		name: 'Tempe Bicycle Action Group',
		tagline: 'Advocating for safe, connected everyday bicycling across Tempe and the East Valley.',
		description:
			'Tempe Bicycle Action Group organizes community rides, street safety audits, bike valet service, and local advocacy campaigns across Tempe, Arizona.',
		city: 'Tempe',
		state_region: 'AZ',
		country: 'United States',
		zip_code: '85281',
		cover_photo_url: SVG_COVER,
		logo_url: SVG_LOGO,
		typical_activity_day_time: 'Second Tuesdays at 6:30 PM & Saturday Social Rides at 8:00 AM',
		activity_frequency: 'Weekly community rides and monthly advocacy meetings',
		specific_meeting_point_address:
			'Tempe Beach Park Amphitheater, 80 W Rio Salado Pkwy, Tempe, AZ',
		how_to_join_instructions:
			'Roll up to any social ride or RSVP at https://biketempe.example.org/calendar/upcoming-community-rides-and-advocacy-nights.',
		preferred_contact_method_instructions:
			'Email hello@biketempe.example.org or message on Instagram.',
		membership_info:
			'Open to all riders; annual sustaining memberships support bike valet & lights.',
		service_area_description: 'Tempe, Guadalupe, South Scottsdale, and West Mesa.',
		website_url: 'https://biketempe.example.org',
		public_contact_email: 'hello@biketempe.example.org',
		public_phone_number: '480-555-0148',
		instagram_url: 'https://instagram.com/biketempe'
	};

	const learnArticles = Array.from({ length: 6 }, (_, idx) => ({
		id: `article-${idx + 1}`,
		slug: idx === 0 ? 'ghost-bikes' : `safe-passing-guide-${idx + 1}`,
		title:
			idx === 0
				? 'Ghost Bikes & Roadside Memorial Stewardship'
				: idx === 1
					? 'Organizing Neighborhood Safe Passing Audits & Daylighting Walks'
					: `Community Cycling Field Guide Volume ${idx + 1}: Intersections & Protected Lanes`,
		summary:
			'Practical guidance for local organizers, riders, and families coordinating safe streets campaigns and community memorials.',
		category_name: idx % 2 === 0 ? 'Advocacy & Policy' : 'Group Riding & Safety',
		category_slug: idx % 2 === 0 ? 'advocacy-policy' : 'group-riding-safety',
		cover_image_url: idx % 2 === 0 ? SVG_COVER : '',
		updated_at: '2026-03-15T12:00:00Z'
	}));

	return {
		'/': {
			pathname: '/',
			entry: '/src/routes/+page.svelte',
			useLearnLayout: false,
			data: {
				siteOrigin: 'https://3fp.org',
				groupsHref: '/groups',
				featuredGroups: [
					sampleGroup,
					{
						...sampleGroup,
						id: 'group-boise',
						slug: 'boise-bicycle-project',
						name: 'Boise Bicycle Project',
						city: 'Boise',
						state_region: 'ID'
					},
					{
						...sampleGroup,
						id: 'group-austin',
						slug: 'social-cycling-austin',
						name: 'Social Cycling Austin',
						city: 'Austin',
						state_region: 'TX'
					}
				],
				localRides: [
					{
						id: 'ride-1',
						slug: 'tempe-tuesday-twilight-roll',
						title: 'Tempe Tuesday Twilight Community Roll',
						startLocationCity: 'Tempe',
						startLocationState: 'AZ',
						nextOccurrenceStart: '2026-05-12T18:30:00Z',
						imageUrls: [SVG_COVER]
					}
				]
			}
		},
		'/get-involved': {
			pathname: '/get-involved',
			entry: '/src/routes/get-involved/+page.svelte',
			useLearnLayout: false,
			data: {
				turnstileEnabled: true,
				prefill: { fullName: '', email: '', phone: '' },
				opportunities: [
					{
						id: 'opp-1',
						title: 'Community Partnerships & Chapter Outreach',
						description:
							'Connect local cycling clubs, bike kitchens, and advocacy coalitions with 3 Feet Please resources.\n- Introduce safe-passing jerseys and educational kits\n- Coordinate regional chapter onboarding calls'
					},
					{
						id: 'opp-2',
						title: 'Learn Library Editorial & Safety Research',
						description:
							'Help write, fact-check, and illustrate practical guides for everyday riders and organizers.\n- Draft clear street-safety checklists\n- Review state-by-state safe passing statutes'
					},
					{
						id: 'opp-3',
						title: 'Event Support & Roadside Visibility Crew',
						description:
							'Pitch in at open-streets festivals, group rides, and commuter light distributions.\n- Staff community tents and distribute In Case bracelets\n- Support ride marshals and route signage'
					},
					{
						id: 'opp-4',
						title: 'Design, Engineering & Accessibility',
						description:
							'Improve open tools for ride calendars, volunteer coordination, and emergency responder lookups.\n- Test mobile and assistive-technology workflows\n- Build durable civic cycling tools'
					}
				]
			}
		},
		'/auth/confirm': {
			pathname: '/auth/confirm',
			entry: '/src/routes/auth/confirm/+page.svelte',
			useLearnLayout: false,
			data: {
				turnstileEnabled: true
			}
		},
		'/privacy': {
			pathname: '/privacy',
			entry: '/src/routes/privacy/+page.svelte',
			useLearnLayout: false,
			data: {}
		},
		'/terms': {
			pathname: '/terms',
			entry: '/src/routes/terms/+page.svelte',
			useLearnLayout: false,
			data: {}
		},
		'/data-deletion': {
			pathname: '/data-deletion',
			entry: '/src/routes/data-deletion/+page.svelte',
			useLearnLayout: false,
			data: {}
		},
		'/roadid': {
			pathname: '/roadid',
			entry: '/src/routes/roadid/+page.svelte',
			useLearnLayout: false,
			data: {
				currentUser: { id: 'user-1', email: 'rider@3fp.org' },
				claimedCodes: ['3FEETPLS', 'TEMPE2026'],
				safetySummary: {
					fullName: 'Alex Rivera-Montgomery',
					bloodType: 'O+',
					emergencyContactsCount: 2,
					hasAllergies: true,
					hasMedication: true
				}
			}
		},
		'/roadid/3feetpls': {
			pathname: '/roadid/3feetpls',
			entry: '/src/routes/roadid/[code]/+page.svelte',
			useLearnLayout: false,
			data: {
				code: '3FEETPLS',
				notFound: false,
				turnstileEnabled: true,
				qrData: {
					profile: {
						claimed: true,
						is_owner: false,
						full_name: 'Alex Rivera-Montgomery',
						phone: '480-555-0199',
						blood_type: 'O+',
						allergies: 'Penicillin, Bee stings',
						medication: 'Albuterol inhaler (as needed)',
						emergency_contacts: [
							{
								id: 'ec-1',
								contact_name: 'Jordan Rivera-Montgomery',
								contact_relationship: 'Spouse / Primary Contact',
								contact_phone: '480-555-0123'
							},
							{
								id: 'ec-2',
								contact_name: 'Samira Patel',
								contact_relationship: 'Ride Partner',
								contact_phone: '602-555-0177'
							}
						]
					}
				}
			}
		},
		'/learn': {
			pathname: '/learn',
			entry: '/src/routes/learn/+page.svelte',
			useLearnLayout: true,
			data: {
				currentUser: { id: 'user-1', email: 'editor@3fp.org' },
				featuredReport: {
					sourceCount: 52,
					stepCount: 7,
					templateCount: 26,
					quickPdfUrl: '/files/safer-cycling-one-page-guide.pdf',
					posters: [
						{
							id: '01-give-people-space-poster-v9-page-01',
							src: SVG_COVER,
							alt: 'Give people space campaign poster'
						},
						{
							id: '03-a-person-on-a-bike-poster-v9-page-01',
							src: SVG_COVER,
							alt: 'A person on a bike campaign poster'
						},
						{
							id: '05-light-the-ride-poster-v9-page-01',
							src: SVG_COVER,
							alt: 'Light the ride campaign poster'
						}
					]
				},
				articles: learnArticles
			}
		},
		'/learn/ghost-bikes': {
			pathname: '/learn/ghost-bikes',
			entry: '/src/routes/learn/[slug]/+page.svelte',
			useLearnLayout: true,
			data: {
				currentUser: { id: 'user-1', email: 'editor@3fp.org' },
				canEdit: true,
				siteOrigin: 'https://3fp.org',
				article: {
					id: 'article-1',
					slug: 'ghost-bikes',
					title: 'Ghost Bikes & Roadside Memorial Stewardship',
					summary:
						'How cycling communities honor fallen riders, coordinate with families, and advocate for lasting corridor safety improvements.',
					category_name: 'Advocacy & Policy',
					category_slug: 'advocacy-policy',
					cover_image_url: SVG_COVER,
					coverImageAlt: 'Abstract lemon and asphalt geometric memorial illustration',
					last_revision_number: 4,
					updated_at: '2026-03-15T12:00:00Z',
					estimatedReadMinutes: 6,
					authorProfile: { full_name: 'Tempe Street Safety Collective' },
					keyTakeaways: [
						'Always center the wishes and timeline of the rider’s family before installing or relocating a memorial.',
						'Pair memorial maintenance with documented corridor safety requests and city council follow-through.'
					],
					headings: [
						{ id: 'family-first-coordination', text: 'Family-First Coordination', depth: 2 },
						{
							id: 'installation-and-stewardship',
							text: 'Installation & Ongoing Stewardship',
							depth: 2
						},
						{
							id: 'corridor-safety-advocacy',
							text: 'Connecting Memorials to Corridor Safety',
							depth: 3
						}
					],
					bodyHtml: `
						<h2 id="family-first-coordination">Family-First Coordination</h2>
						<p>Every roadside memorial starts with listening. Reach out through trusted liaisons and share resources at <a href="https://3fp.org/learn/ghost-bikes/stewardship-checklist">https://3fp.org/learn/ghost-bikes/stewardship-checklist</a>.</p>
						<h2 id="installation-and-stewardship">Installation &amp; Ongoing Stewardship</h2>
						<p>Choose durable white powder-coat or exterior enamel finishes, secure the bicycle clear of pedestrian curb ramps, and schedule seasonal maintenance checks.</p>
						<h3 id="corridor-safety-advocacy">Connecting Memorials to Corridor Safety</h3>
						<ul>
							<li>Document sightlines, posted speeds, and crossing distances.</li>
							<li>Coordinate public comment for protected bike lanes and leading pedestrian intervals.</li>
						</ul>
					`,
					assets: [
						{
							id: 'asset-pdf-1',
							file_name: 'memorial-stewardship-and-family-liaison-checklist.pdf',
							mime_type: 'application/pdf',
							public_url: 'https://3fp.org/files/stewardship-checklist.pdf',
							usage_kind: 'attachment'
						}
					],
					comments: [
						{
							id: 'comment-1',
							created_at: '2026-03-16T10:00:00Z',
							authorProfile: { full_name: 'Elena Morales' },
							bodyHtml:
								'<p>Thank you for documenting curb-ramp clearance and family liaison best practices.</p>'
						}
					],
					revisions: [
						{
							id: 'rev-4',
							revision_number: 4,
							created_at: '2026-03-15T12:00:00Z',
							authorProfile: { full_name: 'Tempe Street Safety Collective' }
						}
					]
				},
				relatedArticles: learnArticles.slice(1, 5)
			}
		},
		'/volunteer/groups': {
			pathname: '/volunteer/groups',
			entry: '/src/routes/volunteer/groups/+page.svelte',
			useLearnLayout: false,
			data: {
				groups: [
					{
						...sampleGroup,
						events: [
							{
								id: 'vol-1',
								slug: 'tempe-bike-valet-spring-arts',
								title: 'Tempe Spring Arts Bike Valet & Light Distribution',
								event_start: '2026-05-16T15:00:00Z',
								event_end: '2026-05-16T21:00:00Z',
								timezone: 'America/Phoenix',
								can_manage: false
							},
							{
								id: 'vol-2',
								slug: 'rural-road-corridor-count',
								title: 'Protected Bike Lane Count & Rider Survey Shift',
								event_start: '2026-05-20T14:00:00Z',
								event_end: '2026-05-20T17:00:00Z',
								timezone: 'America/Phoenix',
								can_manage: true
							}
						]
					}
				]
			}
		},
		'/groups/tempe-bicycle-action-group': {
			pathname: '/groups/tempe-bicycle-action-group',
			entry: '/src/routes/groups/[slug]/+page.svelte',
			useLearnLayout: false,
			data: {
				siteOrigin: 'https://3fp.org',
				group: sampleGroup,
				can_edit: false,
				is_claimed: true,
				has_owner: true,
				owners_count: 2,
				turnstileEnabled: true,
				donations_enabled: true,
				selected: {
					group_types: ['Advocacy Organization', 'Social Ride Club'],
					audience_focuses: ['Everyday Commuters', 'Families & Beginners'],
					riding_disciplines: ['Urban & Commuter', 'Road & Social'],
					skill_levels: ['All Paces Welcome', 'No-Drop']
				},
				rides: [
					{
						slug: 'tempe-tuesday-twilight-roll',
						title: 'Tempe Tuesday Twilight Community Roll',
						summary: 'Casual 10-mile neighborhood loop ending with patio social time.',
						nextOccurrenceStart: '2026-05-12T18:30:00Z',
						startLocationName: 'Tempe Beach Park Amphitheater'
					}
				],
				volunteer_events: [
					{
						slug: 'tempe-bike-valet-spring-arts',
						title: 'Tempe Spring Arts Bike Valet & Light Distribution',
						summary: 'Help park bikes securely and hand out free rechargeable commuter lights.',
						event_start: '2026-05-16T15:00:00Z',
						event_end: '2026-05-16T21:00:00Z',
						timezone: 'America/Phoenix',
						location_name: 'Mill Avenue & 5th Street'
					}
				],
				news_posts: [
					{
						slug: 'rio-salado-bridge-lighting-update',
						title: 'Rio Salado Multi-Use Path Lighting & Wayfinding Upgrade Schedule',
						preview_text: 'City crews begin installing low-glare LED path lighting next Monday.',
						published_at: '2026-03-10T12:00:00Z'
					},
					{
						slug: 'spring-bike-count-volunteers',
						title: 'Volunteer Signups Open for Annual East Valley Corridor Bike Count',
						preview_text:
							'Two-hour morning and evening intersection shifts available across Tempe.',
						published_at: '2026-03-04T12:00:00Z'
					},
					{
						slug: 'new-safe-passing-yard-signs',
						title: 'Free 3 Feet Please Safe-Passing Yard Signs Available at Saturday Rides',
						preview_text: 'Pick up weatherproof corridor signs for your neighborhood.',
						published_at: '2026-02-24T12:00:00Z'
					}
				],
				asset_buckets: [
					{
						slug: 'files',
						label: 'Documents',
						asset_count: 1,
						assets: [
							{
								id: 'doc-1',
								title: '2026 Tempe Bike Network Priority Corridors Map (PDF)',
								file_name: 'tempe-bike-network-priority-corridors-2026.pdf',
								href: 'https://biketempe.example.org/files/corridors-2026.pdf'
							}
						]
					}
				]
			}
		},
		'/groups/tempe-bicycle-action-group/news': {
			pathname: '/groups/tempe-bicycle-action-group/news?open=rio-salado-bridge-lighting-update',
			entry: '/src/routes/groups/[slug]/news/+page.svelte',
			useLearnLayout: false,
			data: {
				group: sampleGroup,
				initialOpenSlug: 'rio-salado-bridge-lighting-update',
				selectedSlug: 'rio-salado-bridge-lighting-update',
				page: 1,
				pageSize: 24,
				totalCount: 30,
				search: '',
				openPost: {
					id: 'post-1',
					slug: 'rio-salado-bridge-lighting-update',
					title: 'Rio Salado Multi-Use Path Lighting & Wayfinding Upgrade Schedule',
					preview_text:
						'City crews begin installing low-glare LED path lighting and detour signage next Monday.',
					body_markdown:
						'Full detour maps and night-riding recommendations are posted for commuters.',
					estimatedReadMinutes: 2,
					source_name: 'Tempe Bicycle Action Group',
					source_url: 'https://biketempe.example.org/updates/rio-salado-bridge-lighting-detour-map',
					source_published_at: '2026-03-10T12:00:00Z',
					bodyHtml:
						'<p>Full detour maps and night-riding recommendations are posted at <a href="https://biketempe.example.org/updates/rio-salado-bridge-lighting-detour-map">https://biketempe.example.org/updates/rio-salado-bridge-lighting-detour-map</a>.</p>',
					published_at: '2026-03-10T12:00:00Z'
				},
				posts: [
					{
						id: 'post-1',
						slug: 'rio-salado-bridge-lighting-update',
						title: 'Rio Salado Multi-Use Path Lighting & Wayfinding Upgrade Schedule',
						preview_text:
							'City crews begin installing low-glare LED path lighting and detour signage next Monday.',
						published_at: '2026-03-10T12:00:00Z'
					},
					{
						id: 'post-2',
						slug: 'spring-bike-count-volunteers',
						title: 'Volunteer Signups Open for Annual East Valley Corridor Bike Count',
						preview_text:
							'Two-hour morning and evening intersection shifts available across Tempe.',
						published_at: '2026-03-04T12:00:00Z'
					}
				]
			}
		},
		'/groups/tempe-bicycle-action-group/assets': {
			pathname: '/groups/tempe-bicycle-action-group/assets?bucket=files',
			entry: '/src/routes/groups/[slug]/assets/+page.svelte',
			useLearnLayout: false,
			data: {
				group: sampleGroup,
				can_edit: true,
				activeBucketSlug: 'files',
				buckets: [
					{
						slug: 'files',
						label: 'Documents & Waivers',
						asset_count: 2,
						assets: [
							{
								id: 'file-1',
								title: '2026 Tempe Protected Bike Network Priority Corridors Report',
								description:
									'Community audit of intersection daylighting, curb protection, and school bikeway connections.',
								file_name: 'tempe-protected-bike-network-priority-corridors-2026.pdf',
								sizeLabel: '2.4 MB',
								createdLabel: 'Mar 12, 2026',
								href: 'https://biketempe.example.org/files/corridors-2026.pdf'
							},
							{
								id: 'file-2',
								title: 'Group Ride Marshal Pocket Checklist & Incident Protocol',
								description:
									'Printable quick-reference sheet for Tuesday and Saturday ride leaders.',
								file_name: 'group-ride-marshal-pocket-checklist-v3.pdf',
								sizeLabel: '480 KB',
								createdLabel: 'Feb 19, 2026',
								href: 'https://biketempe.example.org/files/marshal-checklist.pdf'
							}
						]
					},
					{
						slug: 'links',
						label: 'Useful Links',
						asset_count: 1,
						link_assets: []
					},
					{
						slug: 'photos',
						label: 'Photos',
						asset_count: 2,
						image_assets: []
					}
				]
			}
		}
	};
}

/** @type {Record<string, { pathname: string, entry: string, useLearnLayout: boolean, data: Record<string, unknown> }>} */
const ROUTE_FIXTURES = buildFixtures();
const ALL_FOURTEEN_ROUTES = Object.keys(ROUTE_FIXTURES);
/** @type {Record<string, { pathname: string, entry: string, useLearnLayout: boolean, data: Record<string, unknown> }>} */
const EXTRA_ROUTE_FIXTURES = {
	'/groups/tempe-bicycle-action-group/membership': {
		pathname: '/groups/tempe-bicycle-action-group/membership',
		entry: '/src/routes/groups/[slug]/membership/+page.svelte',
		useLearnLayout: false,
		data: {
			group: ROUTE_FIXTURES['/groups/tempe-bicycle-action-group'].data.group,
			is_claimed: true,
			current_user_id: null,
			current_user_email: '',
			current_user_profile: null,
			turnstile_enabled: true,
			turnstileEnabled: true,
			my_memberships: [],
			my_applications: [],
			my_tier_change_requests: [],
			program_data: {
				program: {
					id: 'prog-tbag',
					group_id: 'group-tbag',
					enabled: true,
					access_mode: 'public',
					contribution_mode: 'paid',
					default_tier_id: 'tier-supporter',
					policy_markdown:
						'Memberships sustain commuter light giveaways, safe-passing signage, and neighborhood rides.',
					policy_version: 1
				},
				stripe_connection: {
					connected: true,
					charges_enabled: true
				},
				tiers: [
					{
						id: 'tier-supporter',
						name: 'Annual Sustaining Supporter',
						description: 'Supports commuter lights, yard signs, and monthly advocacy rides.',
						billing_type: 'recurring',
						amount_cents: 500,
						monthly_amount_cents: 500,
						annual_amount_cents: 5000,
						allow_custom_amount: false
					},
					{
						id: 'tier-community',
						name: 'Community Rider',
						description: 'Open community tier for East Valley riders.',
						billing_type: 'free',
						amount_cents: 0,
						monthly_amount_cents: 0,
						annual_amount_cents: 0,
						allow_custom_amount: false
					}
				],
				form_fields: []
			}
		}
	}
};
const ALL_HARNESS_ROUTES = [...ALL_FOURTEEN_ROUTES, ...Object.keys(EXTRA_ROUTE_FIXTURES)];

/** @type {import('playwright').Browser | null} */
let sharedBrowser = null;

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
			t.skip('No Chromium or Chrome executable available for Playwright rendering test');
			return null;
		}
		sharedBrowser = await chromium.launch({ headless: true, executablePath, args: launchArgs });
		return sharedBrowser;
	}
}

/** @type {{ origin: string, close: () => Promise<void> } | null} */
let sharedHarness = null;

before(async () => {
	const routeImports = ALL_HARNESS_ROUTES.map(
		(routeKey, idx) =>
			`import Route_${idx} from '${(ROUTE_FIXTURES[routeKey] || EXTRA_ROUTE_FIXTURES[routeKey]).entry}';`
	).join('\n');
	const routeMapEntries = ALL_HARNESS_ROUTES.map(
		(routeKey, idx) => `${JSON.stringify(routeKey)}: Route_${idx}`
	).join(',\n');

	/** @type {Record<string, string>} */
	const virtualModules = {
		'$app/state': `
			export const page = {
				get url() {
					return new URL(globalThis.__ROUTE_HREF || globalThis.location?.href || 'http://127.0.0.1/');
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
			export async function invalidateAll() {
				const hook = Reflect.get(globalThis, '__onInvalidateAll');
				if (typeof hook === 'function') {
					await hook();
				}
			}
			export async function refreshAll() {}
			export async function preloadData() {}
			export async function preloadCode() {}
		`,
		'$app/forms': `
			export function enhance(formElement, submit) {
				const onSubmit = async (event) => {
					event.preventDefault();
					if (typeof submit !== 'function') return;
					let cancelled = false;
					const formData = new FormData(formElement);
					await submit({
						action: new URL(formElement.action || window.location.href),
						formData,
						formElement,
						controller: new AbortController(),
						submitter: event.submitter ?? null,
						cancel: () => {
							cancelled = true;
						}
					});
					if (cancelled) return;
				};
				formElement.addEventListener('submit', onSubmit);
				return {
					destroy() {
						formElement.removeEventListener('submit', onSubmit);
					}
				};
			}
		`,
		'virtual:reflow-harness-entry': `
			import { createRawSnippet, flushSync, mount, tick, unmount } from 'svelte';
			import '/src/app.css';
			import RootLayout from '/src/routes/+layout.svelte';
			import GroupsLayout from '/src/routes/groups/+layout.svelte';
			import LearnLayout from '/src/routes/learn/+layout.svelte';
			${routeImports}

			const ROUTE_COMPONENTS = {
				${routeMapEntries}
			};

			let nextTurnstileId = 1;
			const activeTurnstileWidgets = new Map();
			globalThis.__turnstileRenderLog = [];
			window.turnstile = {
				render(element, options) {
					const id = 'mock-turnstile-' + nextTurnstileId++;
					const box = document.createElement('button');
					box.type = 'button';
					box.textContent = 'Verify human';
					box.setAttribute('data-mock-turnstile-iframe', options.size || 'flexible');
					if (options.size === 'compact') {
						box.style.cssText =
							'display:block;width:150px;min-width:150px;height:140px;box-sizing:border-box;padding:8px;background:#18181b;color:#fafafa;border:1px solid #52525b;';
					} else {
						box.style.cssText =
							'display:block;width:100%;min-width:300px;height:65px;box-sizing:border-box;padding:8px;background:#18181b;color:#fafafa;border:1px solid #52525b;';
					}
					element.innerHTML = '';
					element.appendChild(box);
					activeTurnstileWidgets.set(id, { element, options, box });
					globalThis.__turnstileRenderLog.push({
						id,
						size: options.size,
						slotWidth: element.getBoundingClientRect().width
					});
					return id;
				},
				execute(id) {
					const widget = activeTurnstileWidgets.get(id);
					if (!widget) return;
					queueMicrotask(() => {
						if (!activeTurnstileWidgets.has(id)) return;
						widget.options['before-interactive-callback']?.();
					});
				},
				remove(id) {
					const widget = activeTurnstileWidgets.get(id);
					if (widget) {
						widget.box.remove();
						activeTurnstileWidgets.delete(id);
					}
				}
			};

			let activeInstance = null;

			globalThis.__renderRoute = async ({ routeKey, pathname, useLearnLayout, data, fontScale }) => {
				const appTarget = document.getElementById('app');
				if (activeInstance) {
					unmount(activeInstance);
					activeInstance = null;
				}
				appTarget.innerHTML = '';
				document.documentElement.style.fontSize = fontScale || '100%';
				window.scrollTo(0, 0);
				globalThis.__ROUTE_HREF = new URL(pathname, window.location.origin).href;
				globalThis.__PAGE_DATA = data;
				window.history.replaceState(null, '', pathname);

				const RouteComponent = ROUTE_COMPONENTS[routeKey];
				if (!RouteComponent) {
					throw new Error('Unknown route fixture: ' + routeKey);
				}

				const pageSnippet = createRawSnippet(() => ({
					render: () => '<div data-route-leaf></div>',
					setup(target) {
						const leaf = mount(RouteComponent, {
							target,
							props: { data, form: null }
						});
						return () => {
							unmount(leaf);
						};
					}
				}));

				const rootChildren = useLearnLayout
					? createRawSnippet(() => ({
							render: () => '<div data-learn-slot></div>',
							setup(target) {
								const learn = mount(LearnLayout, {
									target,
									props: { children: pageSnippet }
								});
								return () => {
									unmount(learn);
								};
							}
						}))
					: pathname.startsWith('/groups/')
						? createRawSnippet(() => ({
								render: () => '<div data-groups-slot></div>',
								setup(target) {
									const groups = mount(GroupsLayout, {
										target,
										props: {
											data: {
												groupsNavUser: null,
												groupsNavOwnedGroups: []
											},
											children: pageSnippet
										}
									});
									return () => {
										unmount(groups);
									};
								}
							}))
						: pageSnippet;

				flushSync(() => {
					activeInstance = mount(RootLayout, {
						target: appTarget,
						props: {
							data: {
								user: data?.currentUser ?? null,
								userProfile: null,
								ownedGroups: [],
								claimedCodes: data?.claimedCodes ?? [],
								isMicrosite: false,
								turnstileEnabled:
									data?.turnstileEnabled !== undefined
										? data.turnstileEnabled !== false
										: data?.turnstile_enabled !== false
							},
							children: rootChildren
						}
					});
				});

				await tick();
				await new Promise((resolveFrame) =>
					requestAnimationFrame(() => requestAnimationFrame(resolveFrame))
				);
			};

			window.__TEST_READY = true;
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
				name: 'reflow-test-virtual-entries',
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
				input: 'virtual:reflow-harness-entry',
				output: {
					codeSplitting: false,
					entryFileNames: 'harness.js',
					assetFileNames: 'harness.[ext]'
				}
			}
		}
	});

	const outputs = Array.isArray(buildResult)
		? buildResult[0].output
		: 'output' in buildResult
			? buildResult.output
			: [];

	let harnessJs = '';
	let harnessCss = '';
	for (const item of outputs) {
		if (item.type === 'chunk' && item.fileName === 'harness.js') {
			harnessJs = item.code;
		} else if (item.type === 'asset' && item.fileName === 'harness.css') {
			harnessCss =
				typeof item.source === 'string' ? item.source : Buffer.from(item.source).toString('utf8');
		}
	}
	if (!harnessJs || !harnessCss) {
		throw new Error('Expected in-memory harness.js and harness.css build outputs');
	}

	const appHtml = `<!doctype html>
<html lang="en" class="dark" data-theme="3fp" style="font-size: 100%;">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="icon" href="data:," />
	<link rel="stylesheet" href="/__harness.css" />
</head>
<body style="margin:0">
	<div id="app"></div>
	<script type="module" src="/__harness.js"></script>
</body>
</html>`;

	const server = http.createServer((req, res) => {
		const url = new URL(req.url || '/', 'http://127.0.0.1');
		if (url.pathname === '/__harness.js') {
			res.statusCode = 200;
			res.setHeader('content-type', 'application/javascript; charset=utf-8');
			res.end(harnessJs);
			return;
		}
		if (url.pathname === '/__harness.css') {
			res.statusCode = 200;
			res.setHeader('content-type', 'text/css; charset=utf-8');
			res.end(harnessCss);
			return;
		}
		if (
			url.pathname === '/3fp-64.webp' ||
			url.pathname === '/3fp.png' ||
			url.pathname === '/logo.png' ||
			url.pathname === '/images/default-ride.webp'
		) {
			res.statusCode = 200;
			res.setHeader('content-type', 'image/svg+xml');
			res.end('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"></svg>');
			return;
		}
		res.statusCode = 200;
		res.setHeader('content-type', 'text/html; charset=utf-8');
		res.end(appHtml);
	});

	await new Promise((resolveListen) =>
		server.listen(0, '127.0.0.1', () => resolveListen(undefined))
	);
	const address = server.address();
	if (!address || typeof address === 'string') {
		throw new Error('Expected TCP server address');
	}
	sharedHarness = {
		origin: `http://127.0.0.1:${address.port}`,
		async close() {
			await new Promise((resolveClose) => server.close(() => resolveClose(undefined)));
		}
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
 * Audits a rendered page in Playwright for horizontal document overflow,
 * clipped interactive/content elements, and collapsed 0px grid tracks.
 *
 * @param {import('playwright').Page} page
 */
async function auditPageLayout(page) {
	return page.evaluate(() => {
		const docEl = document.documentElement;
		const viewportWidth = docEl.clientWidth;
		const documentScrollWidth = docEl.scrollWidth;
		const main = document.getElementById('main-content') || document.body;

		/** @type {Array<{ tag: string, text: string, reason: string, left: number, right: number, scrollWidth: number, clientWidth: number }>} */
		const clippedElements = [];
		/** @type {Array<{ tag: string, classes: string, gridTemplateColumns: string }>} */
		const zeroPxGridColumns = [];

		const allElements = Array.from(main.querySelectorAll('*'));
		for (const el of allElements) {
			if (!(el instanceof HTMLElement)) continue;
			if (el.closest('[aria-hidden="true"], .sr-only')) continue;

			const style = window.getComputedStyle(el);
			if (style.display === 'none' || style.visibility === 'hidden') continue;

			const rect = el.getBoundingClientRect();
			if (rect.width === 0 && rect.height === 0) continue;

			// Check for 0px CSS grid columns
			if (style.display === 'grid' || style.display === 'inline-grid') {
				const cols = style.gridTemplateColumns;
				if (cols && cols !== 'none') {
					const tracks = cols.match(/\d+(?:\.\d+)?px/g) || [];
					if (tracks.some((track) => Number.parseFloat(track) === 0)) {
						zeroPxGridColumns.push({
							tag: el.tagName.toLowerCase(),
							classes: el.className,
							gridTemplateColumns: cols
						});
					}
				}
			}

			// Check key content/interactive elements for viewport overflow or horizontal clipping
			const tag = el.tagName.toLowerCase();
			const isContentTarget =
				tag === 'h1' ||
				tag === 'h2' ||
				tag === 'h3' ||
				tag === 'h4' ||
				tag === 'p' ||
				tag === 'li' ||
				tag === 'label' ||
				tag === 'a' ||
				tag === 'button' ||
				tag === 'summary' ||
				tag === 'input' ||
				tag === 'select' ||
				tag === 'textarea';

			if (!isContentTarget) continue;

			// Skip offscreen honeypot inputs (aria-hidden is already filtered above, guard style left < -1000)
			if (tag === 'input' && rect.left < -1000) continue;

			// Skip elements inside an intentional horizontal scroll container (e.g. tab strip or code block)
			const scrollParent = el.parentElement?.closest('nav, pre');
			if (scrollParent) {
				const parentStyle = window.getComputedStyle(scrollParent);
				if (parentStyle.overflowX === 'auto' || parentStyle.overflowX === 'scroll') {
					continue;
				}
			}

			if (rect.left < -1.5 || rect.right > viewportWidth + 1.5) {
				clippedElements.push({
					tag,
					text: (el.textContent || '').trim().slice(0, 60),
					reason: `bounds [${Math.round(rect.left)}, ${Math.round(rect.right)}] outside [0, ${viewportWidth}]`,
					left: Math.round(rect.left),
					right: Math.round(rect.right),
					scrollWidth: el.scrollWidth,
					clientWidth: el.clientWidth
				});
				continue;
			}

			// Check if an element clips its own overflowing content without intentional ellipsis or scrolling
			const clipsHorizontally = style.overflowX === 'hidden' || style.overflowX === 'clip';
			const allowsEllipsis = style.textOverflow === 'ellipsis' || style.webkitLineClamp !== 'none';
			if (clipsHorizontally && !allowsEllipsis && el.clientWidth > 0) {
				if (el.scrollWidth > el.clientWidth + 2) {
					clippedElements.push({
						tag,
						text: (el.textContent || '').trim().slice(0, 60),
						reason: `scrollWidth (${el.scrollWidth}) > clientWidth (${el.clientWidth})`,
						left: Math.round(rect.left),
						right: Math.round(rect.right),
						scrollWidth: el.scrollWidth,
						clientWidth: el.clientWidth
					});
				}
			}
		}

		return {
			viewportWidth,
			documentScrollWidth,
			clippedElements,
			zeroPxGridColumns
		};
	});
}

test('shared shells remove global overflow-x-clip, centralize FullBleedShell & LegalClauseRow, and preserve sticky/fixed positioning', () => {
	const rootLayout = readFileSync(resolve(ROOT_DIR, 'src/routes/+layout.svelte'), 'utf8');
	assert.equal(rootLayout.includes('overflow-x-clip'), false);
	assert.equal(/id="main-content"[^>]*@container/.test(rootLayout), false);

	const fullBleedShell = readFileSync(
		resolve(ROOT_DIR, 'src/lib/components/layout/FullBleedShell.svelte'),
		'utf8'
	);
	assert.match(fullBleedShell, /-m-4\s+flex\s+min-w-0\s+flex-col/);
	assert.equal(/overflow-(?:hidden|clip|x-clip)/.test(fullBleedShell), false);
	assert.equal(fullBleedShell.includes('@container'), false);

	const legalClauseRow = readFileSync(
		resolve(ROOT_DIR, 'src/lib/components/legal/LegalClauseRow.svelte'),
		'utf8'
	);
	assert.match(
		legalClauseRow,
		/@\[50rem\]:grid-cols-\[4\.5rem_minmax\(0,18rem\)_minmax\(0,1fr\)\]/
	);

	for (const legalRoute of [
		'src/routes/privacy/+page.svelte',
		'src/routes/terms/+page.svelte',
		'src/routes/data-deletion/+page.svelte'
	]) {
		const src = readFileSync(resolve(ROOT_DIR, legalRoute), 'utf8');
		assert.match(
			src,
			/import LegalClauseRow from '#lib\/components\/legal\/LegalClauseRow\.svelte'/
		);
		assert.equal(src.includes('lg:grid-cols-[4.5rem_minmax(0,18rem)_1fr]'), false);
	}

	const learnLayout = readFileSync(resolve(ROOT_DIR, 'src/routes/learn/+layout.svelte'), 'utf8');
	assert.match(learnLayout, /<SecondarySectionNav/);
	assert.match(learnLayout, /<FullBleedShell/);
	assert.match(learnLayout, /ariaLabel="Learn secondary navigation"/);
	assert.match(learnLayout, /Return to current version/);
	assert.equal(learnLayout.includes('@container'), false);

	const learnIndexRoute = readFileSync(resolve(ROOT_DIR, 'src/routes/learn/+page.svelte'), 'utf8');
	assert.match(learnIndexRoute, /@\[52rem\]:grid-cols-\[minmax\(0,1\.35fr\)_minmax\(0,0\.65fr\)\]/);
	assert.match(learnIndexRoute, /aria-label="Topic filters"/);

	for (const seoRoute of [
		'src/routes/+page.svelte',
		'src/routes/groups/[slug]/+page.svelte',
		'src/routes/groups/[slug]/news/+page.svelte',
		'src/routes/learn/[slug]/+page.svelte'
	]) {
		const src = readFileSync(resolve(ROOT_DIR, seoRoute), 'utf8');
		assert.match(src, /import SeoHead from '#lib\/components\/seo\/SeoHead\.svelte'/);
		assert.match(src, /<SeoHead\b/);
	}

	const groupNewsRoute = readFileSync(
		resolve(ROOT_DIR, 'src/routes/groups/[slug]/news/+page.svelte'),
		'utf8'
	);
	assert.doesNotMatch(groupNewsRoute, /<BreadcrumbNav\b/);
	assert.match(groupNewsRoute, /news-hero-cover overflow-hidden/);

	const learnArticleRoute = readFileSync(
		resolve(ROOT_DIR, 'src/routes/learn/[slug]/+page.svelte'),
		'utf8'
	);
	assert.match(learnArticleRoute, /selectTopLevelLearnHeadings/);
	assert.match(
		learnArticleRoute,
		/class:article-page-root--with-toc=\{outline\.allHeadings\.length > 0\}/
	);
	assert.match(learnArticleRoute, /<LandmarkAside[^>]*ariaLabelledby="learn-toc-heading"/);
	assert.match(learnArticleRoute, /id="learn-mobile-toc-title"/);
	assert.match(learnArticleRoute, /id="learn-toc-heading"/);
});

/**
 * Creates a Playwright page isolated from external network traffic and loads the
 * pre-bundled harness once so routes can be mounted in-place without dev-server storms.
 *
 * @param {import('playwright').BrowserContext} context
 */
async function createIsolatedPage(context) {
	if (!sharedHarness) {
		throw new Error('Expected sharedHarness to be initialized');
	}
	await context.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());
	const page = await context.newPage();
	/** @type {string[]} */
	const pageErrors = [];

	page.on('pageerror', (err) => {
		pageErrors.push(String(err?.stack || err));
	});

	await page.goto(`${sharedHarness.origin}/__test/app`, { waitUntil: 'load' });
	await page.waitForFunction(() => window.__TEST_READY === true, null, { timeout: 30_000 });
	assert.deepEqual(
		pageErrors,
		[],
		`Unexpected browser errors loading harness:\n${pageErrors.join('\n')}`
	);

	/**
	 * @param {string} routeKey
	 * @param {string} fontScale
	 * @param {{ pathname?: string, useLearnLayout?: boolean, data?: Record<string, unknown> }} [override]
	 */
	const renderRoute = async (routeKey, fontScale, override) => {
		const cfg = ROUTE_FIXTURES[routeKey] || EXTRA_ROUTE_FIXTURES[routeKey];
		if (!cfg) {
			throw new Error(`Unknown route fixture: ${routeKey}`);
		}
		pageErrors.length = 0;
		await page.evaluate(
			async (payload) => {
				const fn = Reflect.get(globalThis, '__renderRoute');
				if (typeof fn !== 'function') {
					throw new Error('Missing globalThis.__renderRoute');
				}
				await fn(payload);
			},
			{
				routeKey,
				pathname: override?.pathname ?? cfg.pathname,
				useLearnLayout: override?.useLearnLayout ?? cfg.useLearnLayout,
				data: override?.data ?? cfg.data,
				fontScale
			}
		);
		assert.deepEqual(
			pageErrors,
			[],
			`Unexpected browser errors rendering ${routeKey} (${fontScale}):\n${pageErrors.join('\n')}`
		);
	};

	return { page, renderRoute };
}

test('all 14 audited routes pass 320x256 CSS pixel reflow with scrollWidth === clientWidth and zero clipped elements', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser) return;

	const context = await browser.newContext({ viewport: { width: 320, height: 256 } });
	try {
		const { page, renderRoute } = await createIsolatedPage(context);

		for (const routeKey of ALL_FOURTEEN_ROUTES) {
			await renderRoute(routeKey, '100%');

			if (routeKey === '/roadid') {
				await page.evaluate(() => {
					document.querySelectorAll('details').forEach((d) => d.setAttribute('open', ''));
				});
			}

			const report = await auditPageLayout(page);
			assert.equal(
				report.documentScrollWidth,
				report.viewportWidth,
				`Expected scrollWidth (${report.documentScrollWidth}) === clientWidth (${report.viewportWidth}) at 320x256 on ${routeKey}; clipped=${JSON.stringify(report.clippedElements)}`
			);
			assert.deepEqual(
				report.clippedElements,
				[],
				`Expected zero clipped elements at 320x256 on ${routeKey}`
			);
		}
	} finally {
		await context.close();
	}
});

test('all 14 audited routes pass 1280x800 with 200% text size, zero clipped elements, zero 0px grid columns, and targeted reflow checks', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser) return;

	const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
	try {
		const { page, renderRoute } = await createIsolatedPage(context);

		for (const routeKey of ALL_FOURTEEN_ROUTES) {
			await renderRoute(routeKey, '200%');

			if (routeKey === '/roadid') {
				await page.evaluate(() => {
					document.querySelectorAll('details').forEach((d) => d.setAttribute('open', ''));
				});
			}

			const report = await auditPageLayout(page);
			assert.ok(
				report.documentScrollWidth <= report.viewportWidth,
				`Expected no document horizontal overflow at 1280x800 @ 200% on ${routeKey}: scrollWidth=${report.documentScrollWidth}, clientWidth=${report.viewportWidth}`
			);
			assert.deepEqual(
				report.clippedElements,
				[],
				`Expected zero clipped elements at 1280x800 @ 200% on ${routeKey}`
			);
			assert.deepEqual(
				report.zeroPxGridColumns,
				[],
				`Expected zero 0px grid columns at 1280x800 @ 200% on ${routeKey}`
			);

			// Route-specific acceptance assertions
			if (routeKey === '/') {
				const homeBounds = await page.evaluate(() => {
					const missionHeading = document.getElementById('mission-heading');
					const donateLinks = Array.from(document.querySelectorAll('a[href="/donate"]'));
					const supportCta = donateLinks.find((a) =>
						(a.textContent || '').includes('Support the mission')
					);
					const fuelCta = donateLinks.find((a) =>
						(a.textContent || '').includes('Fuel the mission')
					);
					return {
						viewportWidth: document.documentElement.clientWidth,
						mission: missionHeading?.getBoundingClientRect().toJSON() ?? null,
						support: supportCta?.getBoundingClientRect().toJSON() ?? null,
						fuel: fuelCta?.getBoundingClientRect().toJSON() ?? null
					};
				});
				assert.ok(homeBounds.mission, 'Expected #mission-heading on /');
				assert.ok(homeBounds.support, 'Expected "Support the mission" CTA on /');
				assert.ok(homeBounds.fuel, 'Expected "Fuel the mission" CTA on /');
				for (const [label, box] of [
					['#mission-heading', homeBounds.mission],
					['Support the mission', homeBounds.support],
					['Fuel the mission', homeBounds.fuel]
				]) {
					assert.ok(
						box.left >= 0 && box.right <= homeBounds.viewportWidth,
						`Expected ${label} inside [0, ${homeBounds.viewportWidth}] at 200% text size, got [${box.left}, ${box.right}]`
					);
				}
			}

			if (routeKey === '/privacy' || routeKey === '/terms' || routeKey === '/data-deletion') {
				const legalCheck = await page.evaluate(() => {
					const viewportWidth = document.documentElement.clientWidth;
					const mailLinks = Array.from(
						document.querySelectorAll('a[href="mailto:hi@3fp.org"]')
					).map((el) => el.getBoundingClientRect().toJSON());
					const deletionLinks = Array.from(
						document.querySelectorAll('a[href="/data-deletion"]')
					).map((el) => el.getBoundingClientRect().toJSON());
					const firstClauseHeading = document.querySelector('#main-content section h2');
					const clauseGrid = firstClauseHeading?.parentElement;
					const gridCols = clauseGrid
						? window.getComputedStyle(clauseGrid).gridTemplateColumns
						: '';
					return {
						viewportWidth,
						mailLinks,
						deletionLinks,
						trackCount: (gridCols.match(/\d+(?:\.\d+)?px/g) || []).length
					};
				});
				assert.equal(
					legalCheck.trackCount,
					1,
					`Expected LegalClauseRow to stack to 1 column at 1280x800 @ 200% on ${routeKey}`
				);
				assert.ok(legalCheck.mailLinks.length > 0, `Expected hi@3fp.org link on ${routeKey}`);
				for (const box of [...legalCheck.mailLinks, ...legalCheck.deletionLinks]) {
					assert.ok(
						box.left >= 0 && box.right <= legalCheck.viewportWidth,
						`Expected policy link inside viewport on ${routeKey}, got [${box.left}, ${box.right}]`
					);
				}
			}

			if (routeKey === '/roadid') {
				const crashCheck = await page.evaluate(() => {
					const detailsEls = Array.from(document.querySelectorAll('#main-content details'));
					const nestedH2Count = detailsEls.reduce(
						(sum, el) => sum + el.querySelectorAll('h2').length,
						0
					);
					const crashList = detailsEls[0]?.querySelector('ul');
					const row = crashList?.parentElement;
					if (!crashList || !row) return null;
					return {
						nestedH2Count,
						ulWidth: crashList.getBoundingClientRect().width,
						rowWidth: row.getBoundingClientRect().width
					};
				});
				assert.ok(crashCheck, 'Expected CrashResponse checklist on /roadid');
				assert.equal(
					crashCheck.nestedH2Count,
					0,
					'Expected <details> on /roadid to omit duplicate <h2> headings'
				);
				assert.ok(
					Math.abs(crashCheck.ulWidth - crashCheck.rowWidth) <= 4,
					`Expected CrashResponse checklist ul (${crashCheck.ulWidth}px) to span full row width (${crashCheck.rowWidth}px) below 42rem`
				);
			}

			if (routeKey === '/roadid/3feetpls') {
				await page.getByRole('tab', { name: /Crash Response/i }).click();
				const tabReport = await auditPageLayout(page);
				assert.deepEqual(tabReport.clippedElements, []);
				assert.deepEqual(tabReport.zeroPxGridColumns, []);
				const crashTabCheck = await page.evaluate(() => {
					const activePanel = Array.from(document.querySelectorAll('[role="tabpanel"]')).find(
						(panel) => !panel.hasAttribute('hidden') && panel.getClientRects().length > 0
					);
					const crashList = activePanel?.querySelector('ul');
					const row = crashList?.parentElement;
					if (!activePanel || !crashList || !row) return null;
					return {
						panelH2Count: activePanel.querySelectorAll('h2').length,
						ulWidth: crashList.getBoundingClientRect().width,
						rowWidth: row.getBoundingClientRect().width
					};
				});
				assert.ok(crashTabCheck, 'Expected CrashResponse checklist on /roadid/3feetpls Crash tab');
				assert.equal(
					crashTabCheck.panelH2Count,
					0,
					'Expected Crash Response tabpanel to omit duplicate <h2> heading'
				);
				assert.ok(
					Math.abs(crashTabCheck.ulWidth - crashTabCheck.rowWidth) <= 4,
					`Expected CrashResponse checklist ul (${crashTabCheck.ulWidth}px) to span full row width (${crashTabCheck.rowWidth}px) on /roadid/3feetpls`
				);

				await page.getByRole('tab', { name: /Safety Tips/i }).click();
				const alertTabH2Count = await page.evaluate(() => {
					const activePanel = Array.from(document.querySelectorAll('[role="tabpanel"]')).find(
						(panel) => !panel.hasAttribute('hidden') && panel.getClientRects().length > 0
					);
					return activePanel ? activePanel.querySelectorAll('h2').length : -1;
				});
				assert.equal(
					alertTabH2Count,
					0,
					'Expected Safety Tips tabpanel to omit duplicate <h2> heading'
				);
			}

			if (routeKey === '/learn') {
				const stickyCheck = await page.evaluate(() => {
					const lib = document.getElementById('library');
					if (!lib) return null;
					const position = window.getComputedStyle(lib).position;
					let ancestor = lib.parentElement;
					let hasContainerAncestor = false;
					while (ancestor) {
						if (window.getComputedStyle(ancestor).containerType !== 'normal') {
							hasContainerAncestor = true;
							break;
						}
						ancestor = ancestor.parentElement;
					}
					return { position, hasContainerAncestor };
				});
				assert.deepEqual(stickyCheck, { position: 'sticky', hasContainerAncestor: false });
			}

			if (routeKey === '/learn/ghost-bikes') {
				const positioningCheck = await page.evaluate(() => {
					const progress = document.querySelector('.progress-bar-track');
					const toc = document.querySelector('.toc-panel');
					if (!progress || !toc) return null;
					const hasContainer = (/** @type {Element} */ node) => {
						let cur = node.parentElement;
						while (cur) {
							if (window.getComputedStyle(cur).containerType !== 'normal') return true;
							cur = cur.parentElement;
						}
						return false;
					};
					return {
						progressPosition: window.getComputedStyle(progress).position,
						progressContained: hasContainer(progress),
						tocPosition: window.getComputedStyle(toc).position,
						tocContained: hasContainer(toc)
					};
				});
				assert.deepEqual(positioningCheck, {
					progressPosition: 'fixed',
					progressContained: false,
					tocPosition: 'sticky',
					tocContained: false
				});
			}
		}
	} finally {
		await context.close();
	}
});

test('desktop 1280x800 at 100% text size preserves multi-column Lane Lines layouts', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser) return;

	const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
	try {
		const { page, renderRoute } = await createIsolatedPage(context);

		// 1. /privacy clauses keep 3-column grid at 100% desktop
		await renderRoute('/privacy', '100%');
		const privacyCols = await page.evaluate(() => {
			const row = document.querySelector('#main-content section h2')?.parentElement;
			const cols = row ? window.getComputedStyle(row).gridTemplateColumns : '';
			return (cols.match(/\d+(?:\.\d+)?px/g) || []).length;
		});
		assert.equal(privacyCols, 3, 'Expected 3-column LegalClauseRow on desktop 100%');

		// 2. /learn cards keep 3-column grid at 100% desktop
		await renderRoute('/learn', '100%');
		const learnCols = await page.evaluate(() => {
			const cardGrid = document.querySelector(
				'section[aria-labelledby="library-heading"] a'
			)?.parentElement;
			const cols = cardGrid ? window.getComputedStyle(cardGrid).gridTemplateColumns : '';
			return (cols.match(/\d+(?:\.\d+)?px/g) || []).length;
		});
		assert.equal(learnCols, 3, 'Expected 3-column Learn library grid on desktop 100%');

		// 3. /get-involved opportunities keep 2-column grid at 100% desktop
		await renderRoute('/get-involved', '100%');
		const oppCols = await page.evaluate(() => {
			const oppList = document.querySelector(
				'section[aria-labelledby="opportunities-heading"] article'
			)?.parentElement;
			const cols = oppList ? window.getComputedStyle(oppList).gridTemplateColumns : '';
			return (cols.match(/\d+(?:\.\d+)?px/g) || []).length;
		});
		assert.equal(oppCols, 2, 'Expected 2-column opportunities grid on desktop 100%');

		// 4. / action triptych keeps 3-column grid at 100% desktop
		await renderRoute('/', '100%');
		const triptychCols = await page.evaluate(() => {
			const grid = document.querySelector('nav[aria-label="Get involved"] > div');
			const cols = grid ? window.getComputedStyle(grid).gridTemplateColumns : '';
			return (cols.match(/\d+(?:\.\d+)?px/g) || []).length;
		});
		assert.equal(triptychCols, 3, 'Expected 3-column Get involved triptych on desktop 100%');
	} finally {
		await context.close();
	}
});

/**
 * Builds `/groups/[slug]/membership` fixtures covering guest free, guest paid,
 * signed-in join (custom amount), `private_request` intake, and active-member upgrade states.
 */
function buildMembershipRouteFixtures() {
	const group = {
		id: 'group-tbag',
		slug: 'tempe-bicycle-action-group',
		name: 'Tempe Bicycle Action Group',
		logo_url: SVG_LOGO
	};
	const tiers = [
		{
			id: 'tier-free',
			name: 'Community Rider',
			description: 'Free neighborhood ride updates and advocacy alerts.',
			amount_cents: 0,
			monthly_amount_cents: 0,
			annual_amount_cents: null,
			billing_type: 'one_time',
			allow_custom_amount: false,
			min_amount_cents: null,
			is_default: true,
			is_active: true
		},
		{
			id: 'tier-paid',
			name: 'Sustaining Advocate',
			description: 'Supports commuter lights, yard signs, and bike valet.',
			amount_cents: 1500,
			monthly_amount_cents: 1500,
			annual_amount_cents: 15000,
			billing_type: 'recurring',
			allow_custom_amount: false,
			min_amount_cents: null,
			is_default: false,
			is_active: true
		},
		{
			id: 'tier-custom',
			name: 'Open Road Patron',
			description: 'Choose your monthly or annual sustaining contribution.',
			amount_cents: 0,
			monthly_amount_cents: 0,
			annual_amount_cents: 0,
			billing_type: 'recurring',
			allow_custom_amount: true,
			min_amount_cents: 500,
			is_default: false,
			is_active: true
		}
	];

	const baseProgram = {
		id: 'prog-tbag',
		enabled: true,
		access_mode: 'public',
		contribution_mode: 'paid',
		cta_label: 'Join',
		default_tier_id: 'tier-free',
		policy_markdown:
			'Members agree to ride safely and follow local traffic laws. Full details at https://biketempe.example.org/membership/policy-and-conduct-guidelines.',
		policy_version: 2
	};

	const stripeConnection = {
		connected: true,
		charges_enabled: true,
		payouts_enabled: true,
		stripe_account_id: 'acct_test_123'
	};

	const customFormFields = [
		{
			id: 'field-text',
			field_type: 'text',
			label: 'Neighborhood or cross streets',
			help_text: 'Helps connect you with nearby ride marshals.',
			required: true,
			active: true
		},
		{
			id: 'field-number',
			field_type: 'number',
			label: 'Years riding in the East Valley',
			help_text: '',
			required: false,
			active: true
		},
		{
			id: 'field-date',
			field_type: 'date',
			label: 'Preferred orientation date',
			help_text: '',
			required: false,
			active: true
		},
		{
			id: 'field-email',
			field_type: 'email',
			label: 'Alternate emergency email',
			help_text: '',
			required: false,
			active: true
		},
		{
			id: 'field-phone',
			field_type: 'phone',
			label: 'Day-of-ride SMS number',
			help_text: 'Used only for route weather cancellations.',
			required: true,
			active: true
		},
		{
			id: 'field-select',
			field_type: 'select',
			label: 'Primary riding pace',
			help_text: '',
			options_json: ['Social no-drop (10-12 mph)', 'Commuter cruise (13-15 mph)'],
			required: true,
			active: true
		},
		{
			id: 'field-multiselect',
			field_type: 'multiselect',
			label: 'Volunteer interests',
			help_text: '',
			options_json: ['Bike valet crew', 'Corridor safety counts'],
			required: false,
			active: true
		},
		{
			id: 'field-checkbox',
			field_type: 'checkbox',
			label: 'Agree to no-drop ride etiquette',
			help_text: '',
			required: true,
			active: true
		},
		{
			id: 'field-textarea',
			field_type: 'textarea',
			label: 'What street safety improvements matter most to you?',
			help_text: '',
			required: false,
			active: true
		}
	];

	return {
		unclaimedHandoff: {
			pathname: '/groups/tempe-bicycle-action-group/membership',
			data: {
				group: {
					...group,
					website_url: 'https://biketempe.example.org/membership/how-to-join-and-volunteer',
					how_to_join_instructions:
						'Join rides at https://biketempe.example.org/calendar/first-friday-community-rollout or email membership@biketempe.example.org.'
				},
				is_claimed: false,
				turnstile_enabled: false,
				current_user_id: null,
				current_user_email: '',
				current_user_profile: null,
				program_data: {
					group,
					program: null,
					tiers: [],
					stripe_connection: null,
					form_fields: []
				},
				my_memberships: [],
				my_applications: [],
				my_tier_change_requests: []
			}
		},
		guestFree: {
			pathname: '/groups/tempe-bicycle-action-group/membership',
			data: {
				group,
				is_claimed: true,
				turnstile_enabled: false,
				current_user_id: null,
				current_user_email: '',
				current_user_profile: null,
				program_data: {
					group,
					program: { ...baseProgram, default_tier_id: 'tier-free' },
					tiers,
					stripe_connection: stripeConnection,
					form_fields: []
				},
				my_memberships: [],
				my_applications: [],
				my_tier_change_requests: []
			}
		},
		guestPaid: {
			pathname: '/groups/tempe-bicycle-action-group/membership?tier=tier-custom',
			data: {
				group,
				is_claimed: true,
				turnstile_enabled: false,
				current_user_id: null,
				current_user_email: '',
				current_user_profile: null,
				program_data: {
					group,
					program: { ...baseProgram, default_tier_id: 'tier-paid' },
					tiers,
					stripe_connection: stripeConnection,
					form_fields: []
				},
				my_memberships: [],
				my_applications: [],
				my_tier_change_requests: []
			}
		},
		joinCustom: {
			pathname: '/groups/tempe-bicycle-action-group/membership?tier=tier-custom',
			data: {
				group,
				is_claimed: true,
				turnstile_enabled: false,
				currentUser: { id: 'user-rider', email: 'rider@3fp.org' },
				current_user_id: 'user-rider',
				current_user_email: 'rider@3fp.org',
				current_user_profile: {
					full_name: 'Jordan Rivera',
					email: 'rider@3fp.org',
					phone: '480-555-0192'
				},
				program_data: {
					group,
					program: baseProgram,
					tiers,
					stripe_connection: stripeConnection,
					form_fields: []
				},
				my_memberships: [],
				my_applications: [],
				my_tier_change_requests: []
			}
		},
		privateRequest: {
			pathname: '/groups/tempe-bicycle-action-group/membership',
			data: {
				group,
				is_claimed: true,
				turnstile_enabled: false,
				currentUser: { id: 'user-applicant', email: 'applicant@3fp.org' },
				current_user_id: 'user-applicant',
				current_user_email: 'applicant@3fp.org',
				current_user_profile: {
					full_name: 'Samira Patel',
					email: 'applicant@3fp.org',
					phone: '480-555-0177'
				},
				program_data: {
					group,
					program: {
						...baseProgram,
						access_mode: 'private_request',
						contribution_mode: 'donation'
					},
					tiers,
					stripe_connection: stripeConnection,
					form_fields: customFormFields
				},
				my_memberships: [],
				my_applications: [],
				my_tier_change_requests: []
			}
		},
		activeMember: {
			pathname: '/groups/tempe-bicycle-action-group/membership',
			data: {
				group,
				is_claimed: true,
				turnstile_enabled: false,
				currentUser: { id: 'user-member', email: 'member@3fp.org' },
				current_user_id: 'user-member',
				current_user_email: 'member@3fp.org',
				current_user_profile: {
					full_name: 'Alex Rivera-Montgomery',
					email: 'member@3fp.org',
					phone: '480-555-0144'
				},
				has_stripe_subscription: false,
				program_data: {
					group,
					program: baseProgram,
					tiers,
					stripe_connection: stripeConnection,
					form_fields: []
				},
				my_memberships: [
					{
						id: 'mem-active-1',
						tier_id: 'tier-free',
						status: 'active',
						interval_unit: 'month',
						started_at: '2026-02-01T12:00:00Z',
						renews_at: '2026-06-01T12:00:00Z',
						cancel_at_period_end: false
					}
				],
				my_applications: [],
				my_tier_change_requests: []
			}
		}
	};
}

test('membership page contains mobile grids, sibling custom inputs, Current badges, and high-contrast custom fields at 360x800 and 375x667', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser) return;

	const fixtures = buildMembershipRouteFixtures();
	const mobileViewports = [
		{ width: 360, height: 800 },
		{ width: 375, height: 667 }
	];

	for (const viewport of mobileViewports) {
		const context = await browser.newContext({ viewport, reducedMotion: 'reduce' });
		try {
			const { page } = await createIsolatedPage(context);
			await page.bringToFront();

			/**
			 * @param {{ pathname: string, data: Record<string, unknown> }} variant
			 * @param {'dark' | 'light'} [theme]
			 */
			const mountMembershipState = async (variant, theme = 'dark') => {
				await page.evaluate(
					async ({ pathname, data, isDark }) => {
						document.documentElement.classList.toggle('dark', isDark);
						const fn = Reflect.get(globalThis, '__renderRoute');
						if (typeof fn !== 'function') {
							throw new Error('Missing globalThis.__renderRoute');
						}
						await fn({
							routeKey: '/groups/tempe-bicycle-action-group/membership',
							pathname,
							useLearnLayout: false,
							data,
							fontScale: '100%'
						});
					},
					{ pathname: variant.pathname, data: variant.data, isDark: theme === 'dark' }
				);
			};

			// 1. Unclaimed handoff, guest free, guest paid (with custom amount), and signed-in join states
			for (const [stateName, variant] of /** @type {const} */ ([
				['unclaimedHandoff', fixtures.unclaimedHandoff],
				['guestFree', fixtures.guestFree],
				['guestPaid', fixtures.guestPaid],
				['joinCustom', fixtures.joinCustom]
			])) {
				await mountMembershipState(variant, 'dark');
				const report = await auditPageLayout(page);
				assert.equal(
					report.documentScrollWidth,
					report.viewportWidth,
					`Expected scrollWidth === clientWidth for ${stateName} at ${viewport.width}x${viewport.height}; clipped=${JSON.stringify(report.clippedElements)}`
				);
				assert.deepEqual(
					report.clippedElements,
					[],
					`Expected zero clipped elements for ${stateName} at ${viewport.width}x${viewport.height}`
				);

				if (stateName === 'guestFree' || stateName === 'guestPaid') {
					const magicBtnCheck = await page.evaluate(() => {
						const btn = document.querySelector('[data-testid="guest-magic-link-submit"]');
						if (!(btn instanceof HTMLElement)) return null;
						const rect = btn.getBoundingClientRect();
						return {
							whiteSpace: window.getComputedStyle(btn).whiteSpace,
							left: rect.left,
							right: rect.right,
							viewportWidth: document.documentElement.clientWidth
						};
					});
					assert.ok(magicBtnCheck, `Expected guest magic-link button in ${stateName}`);
					assert.equal(magicBtnCheck.whiteSpace, 'normal');
					assert.ok(
						magicBtnCheck.left >= 0 && magicBtnCheck.right <= magicBtnCheck.viewportWidth,
						`Expected guest magic-link button inside viewport in ${stateName}`
					);
				}

				if (stateName === 'guestPaid' || stateName === 'joinCustom') {
					const customShellCheck = await page.evaluate(() => {
						const nestedInputs = document.querySelectorAll('button input').length;
						const customInput = document.querySelector('input.custom-input');
						const shell = customInput?.closest('.tier-card-shell');
						const siblingButton = shell?.querySelector(':scope > button.tier-card');
						const siblingWrapper = shell?.querySelector(':scope > .custom-amount-wrapper');
						const inputBox = customInput
							? window.getComputedStyle(customInput.closest('.custom-amount-input') || customInput)
							: null;
						return {
							nestedInputs,
							hasShell: Boolean(shell),
							hasSiblingButton: Boolean(siblingButton),
							hasSiblingWrapper: Boolean(siblingWrapper),
							borderRadius: inputBox?.borderRadius ?? ''
						};
					});
					assert.equal(
						customShellCheck.nestedInputs,
						0,
						`Expected zero <input> inside <button> in ${stateName}`
					);
					assert.equal(customShellCheck.hasShell, true);
					assert.equal(customShellCheck.hasSiblingButton, true);
					assert.equal(customShellCheck.hasSiblingWrapper, true);
					assert.equal(customShellCheck.borderRadius, '0px');
				}
			}

			// 2. Active-member state (both monthly & annual intervals + custom-amount upgrade tier selected)
			await mountMembershipState(fixtures.activeMember, 'dark');
			await page
				.locator('.change-tiers-section button.tier-card', { hasText: 'Open Road Patron' })
				.click();

			for (const intervalLabel of ['Monthly', 'Annual']) {
				await page
					.locator('.change-tiers-section .billing-option', { hasText: intervalLabel })
					.click();
				const activeReport = await auditPageLayout(page);
				assert.equal(
					activeReport.documentScrollWidth,
					activeReport.viewportWidth,
					`Expected scrollWidth === clientWidth for activeMember (${intervalLabel}) at ${viewport.width}x${viewport.height}`
				);
				assert.deepEqual(
					activeReport.clippedElements,
					[],
					`Expected zero clipped elements for activeMember (${intervalLabel}) at ${viewport.width}x${viewport.height}`
				);

				const activeClippingCheck = await page.evaluate(() => {
					const card = document.querySelector('.active-membership-card');
					if (!(card instanceof HTMLElement)) return null;
					const cardRect = card.getBoundingClientRect();
					const nestedInputs = card.querySelectorAll('button input').length;
					const badge = card.querySelector('.current-badge');
					const badgeInHeader = Boolean(badge?.closest('.tier-card-header'));
					const badgePos = badge ? window.getComputedStyle(badge).position : '';
					const targets = Array.from(
						card.querySelectorAll('.tier-period, .custom-suffix, .current-badge')
					);
					/** @type {string[]} */
					const clipped = [];
					for (const el of targets) {
						const rect = el.getBoundingClientRect();
						if (rect.left < cardRect.left - 0.5 || rect.right > cardRect.right + 0.5) {
							clipped.push(`${el.className}:${(el.textContent || '').trim()}`);
						}
					}
					return {
						nestedInputs,
						badgeCount: badge ? 1 : 0,
						badgeInHeader,
						badgePos,
						targetCount: targets.length,
						clipped
					};
				});
				assert.ok(activeClippingCheck, 'Expected .active-membership-card');
				assert.equal(activeClippingCheck.nestedInputs, 0);
				assert.equal(activeClippingCheck.badgeCount, 1);
				assert.equal(activeClippingCheck.badgeInHeader, true);
				assert.notEqual(activeClippingCheck.badgePos, 'absolute');
				assert.ok(activeClippingCheck.targetCount >= 3);
				assert.deepEqual(
					activeClippingCheck.clipped,
					[],
					`Expected 0px clipping of /month, /year, and Current badge at ${viewport.width}x${viewport.height}`
				);
			}

			// 3. Private-request intake custom fields across dark & light modes
			for (const theme of /** @type {const} */ (['dark', 'light'])) {
				await mountMembershipState(fixtures.privateRequest, theme);
				const privateReport = await auditPageLayout(page);
				assert.equal(
					privateReport.documentScrollWidth,
					privateReport.viewportWidth,
					`Expected scrollWidth === clientWidth for privateRequest (${theme}) at ${viewport.width}x${viewport.height}`
				);
				assert.deepEqual(privateReport.clippedElements, []);

				const customFieldAudit = await page.evaluate(() => {
					const canvas = document.createElement('canvas');
					canvas.width = 1;
					canvas.height = 1;
					const ctx = canvas.getContext('2d', { willReadFrequently: true });
					if (!ctx) throw new Error('Expected 2d canvas context');

					/**
					 * @param {string} cssColor
					 * @returns {[number, number, number]}
					 */
					const toRgb = (cssColor) => {
						ctx.clearRect(0, 0, 1, 1);
						ctx.fillStyle = '#000000';
						ctx.fillStyle = cssColor;
						ctx.fillRect(0, 0, 1, 1);
						const data = ctx.getImageData(0, 0, 1, 1).data;
						return [data[0], data[1], data[2]];
					};

					/**
					 * @param {[number, number, number]} rgb
					 */
					const luminance = ([r, g, b]) => {
						const chan = [r, g, b].map((v) => {
							const s = v / 255;
							return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
						});
						return 0.2126 * chan[0] + 0.7152 * chan[1] + 0.0722 * chan[2];
					};

					/**
					 * @param {[number, number, number]} fg
					 * @param {[number, number, number]} bg
					 */
					const contrastRatio = (fg, bg) => {
						const l1 = luminance(fg);
						const l2 = luminance(bg);
						const lighter = Math.max(l1, l2);
						const darker = Math.min(l1, l2);
						return (lighter + 0.05) / (darker + 0.05);
					};

					const probe = document.createElement('div');
					probe.style.backgroundColor = 'var(--color-surface-950)';
					probe.style.color = 'var(--color-surface-50)';
					probe.style.border = '2px solid var(--color-primary-500)';
					probe.style.outlineColor = 'var(--color-secondary-500)';
					probe.style.caretColor = 'var(--color-surface-400)';
					document.body.appendChild(probe);
					const probeStyle = window.getComputedStyle(probe);
					const expectedBg = toRgb(probeStyle.backgroundColor);
					const expectedFg = toRgb(probeStyle.color);
					const expectedFocusBorder = toRgb(probeStyle.borderTopColor);
					const expectedSecondary500 = toRgb(probeStyle.outlineColor);
					const expectedSurface400 = toRgb(probeStyle.caretColor);
					probe.remove();

					const phoneInput = document.getElementById('custom-field-field-phone');
					const phoneType = phoneInput instanceof HTMLInputElement ? phoneInput.type : '';

					const controls = Array.from(
						document.querySelectorAll(
							'.custom-field input:not([type="checkbox"]), .custom-field select, .custom-field textarea'
						)
					);
					const controlResults = controls.map((el) => {
						const style = window.getComputedStyle(el);
						const bg = toRgb(style.backgroundColor);
						const fg = toRgb(style.color);
						const placeholderColor =
							el instanceof HTMLSelectElement ||
							(el instanceof HTMLInputElement && el.type === 'date')
								? expectedSurface400
								: toRgb(window.getComputedStyle(el, '::placeholder').color);
						if (el instanceof HTMLElement) el.focus();
						const focusBorder = toRgb(window.getComputedStyle(el).borderTopColor);
						return {
							id: el.id,
							bgMatchesSurface950: bg.every((c, idx) => Math.abs(c - expectedBg[idx]) <= 2),
							fgMatchesSurface50: fg.every((c, idx) => Math.abs(c - expectedFg[idx]) <= 2),
							placeholderMatchesSurface400: placeholderColor.every(
								(c, idx) => Math.abs(c - expectedSurface400[idx]) <= 2
							),
							focusMatchesPrimary500: focusBorder.every(
								(c, idx) => Math.abs(c - expectedFocusBorder[idx]) <= 2
							),
							contrast: contrastRatio(fg, bg),
							borderWidth: style.borderTopWidth,
							borderRadius: style.borderTopLeftRadius,
							colorScheme: style.colorScheme
						};
					});

					const checkboxChecks = Array.from(
						document.querySelectorAll('.custom-field .checkbox-item')
					).map((item) => {
						const input = item.querySelector('input[type="checkbox"]');
						const el = item.querySelector('.checkbox-check');
						if (!el || !(input instanceof HTMLInputElement)) {
							throw new Error('Expected checkbox input and .checkbox-check');
						}
						const style = window.getComputedStyle(el);
						const uncheckedBg = toRgb(style.backgroundColor);
						input.click();
						const checkedBg = toRgb(window.getComputedStyle(el).backgroundColor);
						input.click();
						return {
							borderRadius: style.borderTopLeftRadius,
							bgMatchesSurface950: uncheckedBg.every(
								(c, idx) => Math.abs(c - expectedBg[idx]) <= 2
							),
							checkedMatchesSecondary500: checkedBg.every(
								(c, idx) => Math.abs(c - expectedSecondary500[idx]) <= 2
							)
						};
					});
					const checkboxLabels = Array.from(
						document.querySelectorAll('.custom-field .checkbox-item')
					).map((row) => {
						const labelSpan = row.querySelector('span:last-child');
						const rowBg = toRgb(window.getComputedStyle(row).backgroundColor);
						const labelFg = toRgb(window.getComputedStyle(labelSpan || row).color);
						return {
							contrast: contrastRatio(labelFg, rowBg),
							borderRadius: window.getComputedStyle(row).borderTopLeftRadius
						};
					});

					return {
						phoneType,
						controlCount: controlResults.length,
						controlResults,
						checkboxChecks,
						checkboxLabels
					};
				});

				assert.equal(
					customFieldAudit.phoneType,
					'tel',
					'Expected phone custom field to use type="tel"'
				);
				assert.equal(
					customFieldAudit.controlCount,
					7,
					'Expected 7 text/number/date/email/tel/select/textarea controls'
				);
				for (const ctrl of customFieldAudit.controlResults) {
					assert.equal(
						ctrl.bgMatchesSurface950,
						true,
						`Expected surface-950 background on ${ctrl.id} in ${theme} mode`
					);
					assert.equal(
						ctrl.fgMatchesSurface50,
						true,
						`Expected surface-50 text on ${ctrl.id} in ${theme} mode`
					);
					assert.equal(
						ctrl.placeholderMatchesSurface400,
						true,
						`Expected surface-400 placeholder on ${ctrl.id} in ${theme} mode`
					);
					assert.equal(
						ctrl.focusMatchesPrimary500,
						true,
						`Expected primary-500 focus border on ${ctrl.id} in ${theme} mode`
					);
					assert.ok(
						ctrl.contrast >= 15,
						`Expected >= 15:1 contrast on ${ctrl.id} in ${theme} mode, got ${ctrl.contrast.toFixed(2)}:1`
					);
					assert.equal(ctrl.borderWidth, '2px');
					assert.equal(ctrl.borderRadius, '0px');
					assert.equal(ctrl.colorScheme, 'dark');
				}
				for (const chk of customFieldAudit.checkboxChecks) {
					assert.equal(chk.borderRadius, '0px');
					assert.equal(chk.bgMatchesSurface950, true);
					assert.equal(
						chk.checkedMatchesSecondary500,
						true,
						`Expected secondary-500 violet checked fill in ${theme} mode`
					);
				}
				for (const lbl of customFieldAudit.checkboxLabels) {
					assert.equal(lbl.borderRadius, '0px');
					assert.ok(
						lbl.contrast >= 15,
						`Expected >= 15:1 checkbox label contrast in ${theme} mode`
					);
				}
			}
		} finally {
			await context.close();
		}
	}

	// Verify tablet 2-column .tiers-grid (768x1024) and desktop 2-column .membership-layout (1280x800)
	for (const [width, height, expectedLayoutCols, expectedTierCols] of /** @type {const} */ ([
		[768, 1024, 1, 2],
		[1280, 800, 2, 1]
	])) {
		const context = await browser.newContext({ viewport: { width, height } });
		try {
			const { page } = await createIsolatedPage(context);
			await page.evaluate(async ({ pathname, data }) => {
				const fn = Reflect.get(globalThis, '__renderRoute');
				if (typeof fn === 'function') {
					await fn({
						routeKey: '/groups/tempe-bicycle-action-group/membership',
						pathname,
						useLearnLayout: false,
						data,
						fontScale: '100%'
					});
				}
			}, fixtures.guestPaid);
			const gridTracks = await page.evaluate(() => {
				const layout = document.querySelector('.membership-layout');
				const tiersGrid = document.querySelector('.tiers-grid');
				const layoutCols = layout ? window.getComputedStyle(layout).gridTemplateColumns : '';
				const tierCols = tiersGrid ? window.getComputedStyle(tiersGrid).gridTemplateColumns : '';
				return {
					layoutTrackCount: (layoutCols.match(/\d+(?:\.\d+)?px/g) || []).length,
					tierTrackCount: (tierCols.match(/\d+(?:\.\d+)?px/g) || []).length
				};
			});
			assert.equal(gridTracks.layoutTrackCount, expectedLayoutCols);
			assert.equal(gridTracks.tierTrackCount, expectedTierCols);
		} finally {
			await context.close();
		}
	}
});

test('mounted Turnstile slots select compact (<300px) vs flexible (>=300px) with zero overflow, unclipped membership join card, and scrollable dvh mobile login modal', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser) return;

	const context = await browser.newContext({ viewport: { width: 320, height: 568 } });
	try {
		const { page, renderRoute } = await createIsolatedPage(context);

		const unclaimedRoadIdData = {
			...ROUTE_FIXTURES['/roadid/3feetpls'].data,
			qrData: { profile: { claimed: false, is_owner: false } }
		};
		const unclaimedGroupData = {
			...ROUTE_FIXTURES['/groups/tempe-bicycle-action-group'].data,
			is_claimed: false,
			has_owner: false,
			owners_count: 0
		};

		/**
		 * @returns {Promise<{ slotWidth: number, slotSize: string | null, interactive: string | null, iframeWidth: number, iframeHeight: number }>}
		 */
		const inspectMountedTurnstileSlot = async () => {
			await page.waitForSelector('[data-turnstile-slot][data-turnstile-interactive="true"]', {
				timeout: 5_000
			});
			return page.evaluate(() => {
				const slot = document.querySelector('[data-turnstile-slot]');
				const iframe = slot?.querySelector('[data-mock-turnstile-iframe]');
				if (!(slot instanceof HTMLElement) || !(iframe instanceof HTMLElement)) {
					throw new Error('Expected mounted Turnstile slot and mock iframe');
				}
				const slotRect = slot.getBoundingClientRect();
				const iframeRect = iframe.getBoundingClientRect();
				return {
					slotWidth: slotRect.width,
					slotSize: slot.getAttribute('data-turnstile-size'),
					interactive: slot.getAttribute('data-turnstile-interactive'),
					iframeWidth: Math.round(iframeRect.width),
					iframeHeight: Math.round(iframeRect.height)
				};
			});
		};

		// 1. 320x568: /get-involved, /auth/confirm, /roadid/[code], /groups/[slug], /groups/[slug]/membership, and mobile modal all measure <300px -> compact (150x140) with 0px overflow
		await page.setViewportSize({ width: 320, height: 568 });

		await renderRoute('/get-involved', '100%');
		await page.locator('input[name="opportunityIds"]').first().check();
		await page.locator('#fullName').fill('Jordan Rider');
		await page.locator('#email').fill('jordan@example.org');
		await page.locator('#interest-submission-form button[type="submit"]').click();
		const getInvolved320 = await inspectMountedTurnstileSlot();
		assert.ok(getInvolved320.slotWidth < 300);
		assert.equal(getInvolved320.slotSize, 'compact');
		assert.equal(getInvolved320.iframeWidth, 150);
		assert.equal(getInvolved320.iframeHeight, 140);
		const getInvolvedReport320 = await auditPageLayout(page);
		assert.equal(getInvolvedReport320.documentScrollWidth, 320);
		assert.deepEqual(getInvolvedReport320.clippedElements, []);

		await renderRoute('/auth/confirm', '100%');
		await page.locator('#resend-email').fill('jordan@example.org');
		await page.locator('#main-content form button[type="submit"]').click();
		const authConfirm320 = await inspectMountedTurnstileSlot();
		assert.ok(authConfirm320.slotWidth < 300);
		assert.equal(authConfirm320.slotSize, 'compact');
		const authConfirmReport320 = await auditPageLayout(page);
		assert.equal(authConfirmReport320.documentScrollWidth, 320);
		assert.deepEqual(authConfirmReport320.clippedElements, []);

		await renderRoute('/roadid/3feetpls', '100%', { data: unclaimedRoadIdData });
		await page.locator('#claim-email').fill('jordan@example.org');
		await page.locator('#main-content form button[type="submit"]').click();
		const roadId320 = await inspectMountedTurnstileSlot();
		assert.ok(roadId320.slotWidth < 300);
		assert.equal(roadId320.slotSize, 'compact');
		const roadIdReport320 = await auditPageLayout(page);
		assert.equal(roadIdReport320.documentScrollWidth, 320);
		assert.deepEqual(roadIdReport320.clippedElements, []);

		// 2. Across 320x568, 360x800, 375x667, and 768x1024: verify /groups/[slug]/membership, /groups/[slug] claim card, /roadid/[code], and header login modal/popover
		for (const vp of [
			{ width: 320, height: 568 },
			{ width: 360, height: 800 },
			{ width: 375, height: 667 },
			{ width: 768, height: 1024 }
		]) {
			await page.setViewportSize(vp);

			// Guest membership page: scrollWidth === clientWidth, .join-card overflow is visible, compact when <300px
			await renderRoute('/groups/tempe-bicycle-action-group/membership', '100%');
			await page.locator('#membership-contact-name').fill('Jordan Rider');
			await page.locator('#membership-contact-email').fill('jordan@example.org');
			await page.getByTestId('guest-magic-link-submit').click();
			const membershipSlot = await inspectMountedTurnstileSlot();
			const expectedMembershipSize = membershipSlot.slotWidth < 300 ? 'compact' : 'flexible';
			assert.equal(
				membershipSlot.slotSize,
				expectedMembershipSize,
				`Expected ${expectedMembershipSize} on membership at ${vp.width}x${vp.height} (slotWidth=${membershipSlot.slotWidth})`
			);
			if (vp.width === 320) {
				assert.equal(membershipSlot.slotSize, 'compact');
				assert.equal(membershipSlot.iframeWidth, 150);
				assert.equal(membershipSlot.iframeHeight, 140);
			} else {
				assert.equal(membershipSlot.slotSize, 'flexible');
				assert.equal(membershipSlot.iframeHeight, 65);
			}
			const joinCardOverflow = await page.evaluate(() => {
				const card = document.querySelector('.join-card');
				return card ? window.getComputedStyle(card).overflowX : null;
			});
			assert.equal(joinCardOverflow, 'visible');
			const membershipReport = await auditPageLayout(page);
			assert.equal(
				membershipReport.documentScrollWidth,
				vp.width,
				`Expected membership scrollWidth === ${vp.width} at ${vp.width}x${vp.height}`
			);
			assert.deepEqual(membershipReport.clippedElements, []);
			assert.deepEqual(membershipReport.zeroPxGridColumns, []);

			// Unclaimed group claim card
			await renderRoute('/groups/tempe-bicycle-action-group', '100%', {
				data: unclaimedGroupData
			});
			await page.getByRole('button', { name: 'Claim Group' }).click();
			await page.locator('#claim-email').fill('organizer@example.org');
			await page.getByRole('button', { name: 'Send Magic Link' }).click();
			const groupClaimSlot = await inspectMountedTurnstileSlot();
			assert.equal(
				groupClaimSlot.slotSize,
				groupClaimSlot.slotWidth < 300 ? 'compact' : 'flexible'
			);
			if (vp.width <= 375) {
				assert.equal(groupClaimSlot.slotSize, 'compact');
			}
			const groupClaimReport = await auditPageLayout(page);
			assert.equal(groupClaimReport.documentScrollWidth, vp.width);
			assert.deepEqual(groupClaimReport.clippedElements, []);

			// Header login modal (<768px) or w-80 desktop popover (768x1024)
			await renderRoute('/', '100%');
			await page
				.locator('header button')
				.filter({ hasText: /Log in/i })
				.first()
				.click();
			const visibleLoginEmail = page.locator('header input[type="email"]:visible');
			await visibleLoginEmail.fill('rider@3fp.org');
			await page.locator('header form:visible button[type="submit"]').click();
			const headerSlot = await inspectMountedTurnstileSlot();
			const expectedHeaderSize = headerSlot.slotWidth < 300 ? 'compact' : 'flexible';
			assert.equal(
				headerSlot.slotSize,
				expectedHeaderSize,
				`Expected ${expectedHeaderSize} in header login at ${vp.width}x${vp.height} (slotWidth=${headerSlot.slotWidth})`
			);
			if (vp.width === 320 || vp.width === 360 || vp.width === 768) {
				assert.equal(headerSlot.slotSize, 'compact');
				assert.equal(headerSlot.iframeWidth, 150);
				assert.equal(headerSlot.iframeHeight, 140);
			} else if (vp.width === 375) {
				assert.equal(headerSlot.slotSize, 'flexible');
				assert.equal(headerSlot.iframeHeight, 65);
			}
			const headerFormOverflow = await page.evaluate(() => {
				const forms = Array.from(document.querySelectorAll('header form'));
				const activeForm = forms.find(
					(el) => el instanceof HTMLElement && el.getClientRects().length > 0
				);
				if (!(activeForm instanceof HTMLElement)) return null;
				return {
					clientWidth: activeForm.clientWidth,
					scrollWidth: activeForm.scrollWidth,
					docScrollWidth: document.documentElement.scrollWidth,
					docClientWidth: document.documentElement.clientWidth
				};
			});
			assert.ok(headerFormOverflow);
			assert.ok(
				headerFormOverflow.scrollWidth <= headerFormOverflow.clientWidth + 1,
				`Expected zero horizontal overflow inside header login form at ${vp.width}x${vp.height}: ${JSON.stringify(headerFormOverflow)}`
			);
			assert.equal(headerFormOverflow.docScrollWidth, headerFormOverflow.docClientWidth);
		}

		// 3. 375x667 /roadid/[code] preserves flexible (65px height) when slot >= 300px
		await page.setViewportSize({ width: 375, height: 667 });
		await renderRoute('/roadid/3feetpls', '100%', { data: unclaimedRoadIdData });
		await page.locator('#claim-email').fill('jordan@example.org');
		await page.locator('#main-content form button[type="submit"]').click();
		const roadId375 = await inspectMountedTurnstileSlot();
		assert.ok(
			roadId375.slotWidth >= 300,
			`Expected slot >=300px on /roadid at 375px, got ${roadId375.slotWidth}`
		);
		assert.equal(roadId375.slotSize, 'flexible');
		assert.equal(roadId375.iframeHeight, 65);
		const roadIdReport375 = await auditPageLayout(page);
		assert.equal(roadIdReport375.documentScrollWidth, 375);
		assert.deepEqual(roadIdReport375.clippedElements, []);

		// 4. Membership page also passes 1280x800 @ 200% text resize with zero 0px grid tracks
		await page.setViewportSize({ width: 1280, height: 800 });
		await renderRoute('/groups/tempe-bicycle-action-group/membership', '200%');
		const membership200Report = await auditPageLayout(page);
		assert.ok(membership200Report.documentScrollWidth <= membership200Report.viewportWidth);
		assert.deepEqual(membership200Report.clippedElements, []);
		assert.deepEqual(membership200Report.zeroPxGridColumns, []);

		// 5. Short mobile viewport (360x260 simulating virtual keyboard): mobile login modal bounds height to calc(100dvh - 2rem), scrolls vertically, and scrolls interactive Turnstile into view
		await page.setViewportSize({ width: 360, height: 260 });
		await renderRoute('/', '100%');
		await page
			.locator('header button')
			.filter({ hasText: /Log in/i })
			.first()
			.click();
		await page.locator('#login-email-m').fill('rider@3fp.org');
		await page.locator('header form:visible button[type="submit"]').click();
		await inspectMountedTurnstileSlot();
		await page.waitForTimeout(50);

		const modalScrollMetrics = await page.evaluate(() => {
			const form = document.querySelector('#login-email-m')?.closest('form');
			const slot = form?.querySelector('[data-turnstile-slot]');
			const submitBtn = form?.querySelector('button[type="submit"]');
			if (
				!(form instanceof HTMLElement) ||
				!(slot instanceof HTMLElement) ||
				!(submitBtn instanceof HTMLElement)
			) {
				return null;
			}
			const style = window.getComputedStyle(form);
			const formRectBefore = form.getBoundingClientRect();
			const slotRectAfterAutoScroll = slot.getBoundingClientRect();
			const scrollTopAfterInteractive = form.scrollTop;

			form.scrollTop = form.scrollHeight;
			const submitRectAtBottom = submitBtn.getBoundingClientRect();
			const formRectAtBottom = form.getBoundingClientRect();

			return {
				overflowY: style.overflowY,
				overscrollBehaviorY: style.overscrollBehaviorY,
				formHeight: formRectBefore.height,
				maxExpectedHeight: window.innerHeight - 32,
				clientHeight: form.clientHeight,
				scrollHeight: form.scrollHeight,
				scrollTopAfterInteractive,
				slotVisibleInModal:
					slotRectAfterAutoScroll.bottom <= formRectBefore.bottom + 2 &&
					slotRectAfterAutoScroll.top >= formRectBefore.top - 2,
				submitReachableByScroll:
					submitRectAtBottom.bottom <= formRectAtBottom.bottom + 2 &&
					submitRectAtBottom.top >= formRectAtBottom.top - 2
			};
		});
		assert.ok(modalScrollMetrics, 'Expected mobile login form metrics');
		assert.equal(modalScrollMetrics.overflowY, 'auto');
		assert.equal(modalScrollMetrics.overscrollBehaviorY, 'contain');
		assert.ok(
			modalScrollMetrics.formHeight <= modalScrollMetrics.maxExpectedHeight + 1,
			`Expected modal height (${modalScrollMetrics.formHeight}) <= calc(100dvh - 2rem) (${modalScrollMetrics.maxExpectedHeight})`
		);
		assert.ok(
			modalScrollMetrics.scrollHeight > modalScrollMetrics.clientHeight,
			`Expected mobile login modal to overflow vertically when constrained (${modalScrollMetrics.scrollHeight} > ${modalScrollMetrics.clientHeight})`
		);
		assert.ok(
			modalScrollMetrics.scrollTopAfterInteractive > 0 && modalScrollMetrics.slotVisibleInModal,
			`Expected scrollIntoView({ block: 'nearest' }) to reveal interactive Turnstile inside modal: ${JSON.stringify(modalScrollMetrics)}`
		);
		assert.equal(
			modalScrollMetrics.submitReachableByScroll,
			true,
			'Expected Send Magic Link button to be reachable by scrolling modal'
		);
	} finally {
		await context.close();
	}
});

test('375x667 mobile Ride Tag scans keep medical values and tel: links above the fold, fit tabs on one row, and gate tabs on claimed codes', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser) return;

	const context = await browser.newContext({ viewport: { width: 375, height: 667 } });
	try {
		const { page, renderRoute } = await createIsolatedPage(context);

		// 1. Claimed scan (including when personal phone is omitted so Emergency Contacts supplies the tel: link, and with is_owner: true)
		await page.evaluate(
			async (payload) => {
				const fn = Reflect.get(globalThis, '__renderRoute');
				await fn(payload);
			},
			{
				routeKey: '/roadid/3feetpls',
				pathname: '/roadid/3feetpls',
				useLearnLayout: false,
				fontScale: '100%',
				data: {
					code: '3FEETPLS',
					notFound: false,
					turnstileEnabled: false,
					qrData: {
						profile: {
							claimed: true,
							is_owner: true,
							full_name: 'Alex Rivera-Montgomery',
							phone: '',
							blood_type: 'O+',
							allergies: 'Penicillin, Bee stings',
							medication: 'Albuterol inhaler (as needed)',
							emergency_contacts: [
								{
									id: 'ec-1',
									contact_name: 'Jordan Rivera-Montgomery',
									contact_relationship: 'Spouse / Primary Contact',
									contact_phone: '480-555-0123'
								}
							]
						}
					}
				}
			}
		);

		const claimedScan = await page.evaluate(() => {
			const appShell = document.querySelector('.app-shell');
			const appHeader = document.querySelector('.app-header');
			const headerButtons = Array.from(appHeader?.querySelectorAll('button') || []).map((b) =>
				(b.textContent || '').trim()
			);
			const assistantRoot = document.querySelector('.assistant-lane-root');
			const tabs = Array.from(document.querySelectorAll('[role="tab"]')).map((el) =>
				el.getBoundingClientRect().toJSON()
			);
			const codeBar = document.querySelector('#main-content header');
			const telLinks = Array.from(document.querySelectorAll('#main-content a[href^="tel:"]')).map(
				(el) => el.getBoundingClientRect().toJSON()
			);
			const bloodBadge = Array.from(document.querySelectorAll('#main-content strong')).find(
				(el) => (el.textContent || '').trim() === 'O+'
			);
			const nameStrong = Array.from(document.querySelectorAll('#main-content strong')).find((el) =>
				(el.textContent || '').includes('Alex Rivera-Montgomery')
			);
			const ownerAside = document.querySelector('aside[aria-label="Bracelet owner controls"]');
			return {
				hasAppShell: Boolean(appShell),
				hasAppHeader: Boolean(appHeader),
				hasAssistant: Boolean(assistantRoot),
				hasHeaderLogin: headerButtons.some((txt) => /log in/i.test(txt)),
				codeBarBox: codeBar?.getBoundingClientRect().toJSON() ?? null,
				tabs,
				telLinks,
				nameBox: nameStrong?.getBoundingClientRect().toJSON() ?? null,
				bloodBox: bloodBadge?.getBoundingClientRect().toJSON() ?? null,
				ownerBox: ownerAside?.getBoundingClientRect().toJSON() ?? null
			};
		});

		assert.equal(claimedScan.hasAppShell, true, 'Expected /roadid/3feetpls inside .app-shell');
		assert.equal(claimedScan.hasAppHeader, true, 'Expected .app-header on /roadid/3feetpls');
		assert.equal(claimedScan.hasAssistant, false, 'Expected LazyGlobalAssistant hidden on scan');
		assert.equal(claimedScan.hasHeaderLogin, false, 'Expected header Log in hidden on scan');
		assert.ok(claimedScan.codeBarBox && claimedScan.codeBarBox.height <= 56);
		assert.equal(claimedScan.tabs.length, 3, 'Expected 3 responder tabs on claimed scan');
		const firstTabTop = claimedScan.tabs[0].top;
		for (const tabBox of claimedScan.tabs) {
			assert.ok(
				Math.abs(tabBox.top - firstTabTop) <= 2,
				`Expected all 3 tabs on one row at 375px, got top=${tabBox.top} vs ${firstTabTop}`
			);
			assert.ok(tabBox.left >= 0 && tabBox.right <= 375);
		}
		assert.ok(
			claimedScan.nameBox && claimedScan.nameBox.bottom <= 667,
			`Expected rider name above 667px, got bottom=${claimedScan.nameBox?.bottom}`
		);
		assert.ok(
			claimedScan.bloodBox && claimedScan.bloodBox.bottom <= 667,
			`Expected blood type above 667px, got bottom=${claimedScan.bloodBox?.bottom}`
		);
		assert.ok(
			claimedScan.telLinks.length >= 1 && claimedScan.telLinks[0].bottom <= 667,
			`Expected Emergency Contacts tel: link above 667px, got bottom=${claimedScan.telLinks[0]?.bottom}`
		);
		assert.ok(
			claimedScan.ownerBox && claimedScan.ownerBox.top >= claimedScan.telLinks[0].bottom,
			'Expected isOwner banner below RoadIdResponderCard'
		);

		// 2. 404 scan keeps responder tabs visible, renders Code Not Found above 667px, and omits Retry Lookup
		await page.evaluate(
			async (payload) => {
				const fn = Reflect.get(globalThis, '__renderRoute');
				await fn(payload);
			},
			{
				routeKey: '/roadid/3feetpls',
				pathname: '/roadid/doesnotexist999',
				useLearnLayout: false,
				fontScale: '100%',
				data: {
					code: 'doesnotexist999',
					lookupStatus: 'not_found',
					notFound: true,
					retryAfterSeconds: null,
					turnstileEnabled: false,
					qrData: null
				}
			}
		);
		const notFoundScan = await page.evaluate(() => {
			const heading = Array.from(document.querySelectorAll('#main-content h2')).find((h) =>
				/Code Not Found/i.test(h.textContent || '')
			);
			const retryBtn = Array.from(document.querySelectorAll('#main-content button')).find((b) =>
				/Retry Lookup/i.test(b.textContent || '')
			);
			return {
				tabCount: document.querySelectorAll('[role="tab"]').length,
				headingBox: heading?.getBoundingClientRect().toJSON() ?? null,
				hasRetryButton: Boolean(retryBtn)
			};
		});
		assert.equal(notFoundScan.tabCount, 3, 'Expected persistent responder tabs on 404 scan');
		assert.equal(notFoundScan.hasRetryButton, false, 'Expected no Retry Lookup button on 404 scan');
		assert.ok(
			notFoundScan.headingBox && notFoundScan.headingBox.bottom <= 667,
			`Expected Code Not Found above 667px, got bottom=${notFoundScan.headingBox?.bottom}`
		);

		// 2b. Transient lookup error (rate_limited / unavailable) displays Temporarily Unavailable, Retry Lookup, and accessible Crash Response / Safety Tips tabs
		await page.evaluate(
			async (payload) => {
				Reflect.set(globalThis, '__invalidateAllCount', 0);
				Reflect.set(globalThis, '__onInvalidateAll', async () => {
					const count = Number(Reflect.get(globalThis, '__invalidateAllCount') || 0) + 1;
					Reflect.set(globalThis, '__invalidateAllCount', count);
				});
				const fn = Reflect.get(globalThis, '__renderRoute');
				await fn(payload);
			},
			{
				routeKey: '/roadid/3feetpls',
				pathname: '/roadid/3feetpls',
				useLearnLayout: false,
				fontScale: '100%',
				data: {
					code: '3feetpls',
					lookupStatus: 'rate_limited',
					notFound: false,
					retryAfterSeconds: 30,
					turnstileEnabled: false,
					qrData: null
				}
			}
		);
		const errorScan = await page.evaluate(() => {
			const heading = Array.from(document.querySelectorAll('#main-content h2')).find((h) =>
				/Temporarily Unavailable/i.test(h.textContent || '')
			);
			const retryBtn = Array.from(document.querySelectorAll('#main-content button')).find((b) =>
				/Retry Lookup/i.test(b.textContent || '')
			);
			const crashBtn = Array.from(document.querySelectorAll('#main-content button')).find((b) =>
				/Open Crash Response/i.test(b.textContent || '')
			);
			const text = document.querySelector('#main-content')?.textContent || '';
			return {
				tabCount: document.querySelectorAll('[role="tab"]').length,
				headingBox: heading?.getBoundingClientRect().toJSON() ?? null,
				retryHeight: retryBtn?.getBoundingClientRect().height ?? 0,
				crashBtnHeight: crashBtn?.getBoundingClientRect().height ?? 0,
				hasRetryHint: /30\s+seconds/i.test(text)
			};
		});
		assert.equal(errorScan.tabCount, 3, 'Expected 3 responder tabs on transient error');
		assert.ok(errorScan.headingBox, 'Expected Temporarily Unavailable heading');
		assert.ok(
			errorScan.retryHeight >= 44,
			`Expected Retry Lookup >= 44px, got ${errorScan.retryHeight}`
		);
		assert.ok(
			errorScan.crashBtnHeight >= 44,
			`Expected Open Crash Response >= 44px, got ${errorScan.crashBtnHeight}`
		);
		assert.equal(errorScan.hasRetryHint, true, 'Expected retry-after hint on rate_limited error');

		await page.getByRole('button', { name: /Retry Lookup/i }).click();
		const invalidateCount = await page.evaluate(() =>
			Number(Reflect.get(globalThis, '__invalidateAllCount') || 0)
		);
		assert.equal(invalidateCount, 1, 'Expected Retry Lookup button to invoke invalidateAll()');

		await page.getByRole('button', { name: /Open Crash Response/i }).click();
		const crashVisible = await page.evaluate(() =>
			/Stay Safe Assess Injury/i.test(document.querySelector('#main-content')?.textContent || '')
		);
		assert.equal(
			crashVisible,
			true,
			'Expected Open Crash Response to switch to Crash Response tab'
		);

		await page.getByRole('tab', { name: /Safety Tips/i }).click();
		const safetyVisible = await page.evaluate(() =>
			/EYE-CATCHING/i.test(document.querySelector('#main-content')?.textContent || '')
		);
		assert.equal(safetyVisible, true, 'Expected Safety Tips tab to be accessible on lookup error');

		// 3. Unclaimed scan omits tabs and renders Claim Your Profile above 667px
		await page.evaluate(
			async (payload) => {
				const fn = Reflect.get(globalThis, '__renderRoute');
				await fn(payload);
			},
			{
				routeKey: '/roadid/3feetpls',
				pathname: '/roadid/unclaimed99',
				useLearnLayout: false,
				fontScale: '100%',
				data: {
					code: 'unclaimed99',
					notFound: false,
					turnstileEnabled: false,
					qrData: { profile: { claimed: false } }
				}
			}
		);
		const unclaimedScan = await page.evaluate(() => {
			const heading = Array.from(document.querySelectorAll('#main-content h2')).find((h) =>
				/Claim Your Profile/i.test(h.textContent || '')
			);
			return {
				tabCount: document.querySelectorAll('[role="tab"]').length,
				headingBox: heading?.getBoundingClientRect().toJSON() ?? null
			};
		});
		assert.equal(unclaimedScan.tabCount, 0, 'Expected zero tabs on unclaimed scan');
		assert.ok(
			unclaimedScan.headingBox && unclaimedScan.headingBox.bottom <= 667,
			`Expected Claim Your Profile above 667px, got bottom=${unclaimedScan.headingBox?.bottom}`
		);

		// 4. Signed-out /roadid exposes one sign-in action targeting /profile#road-id
		await page.evaluate(
			async (payload) => {
				const fn = Reflect.get(globalThis, '__renderRoute');
				await fn(payload);
			},
			{
				routeKey: '/roadid',
				pathname: '/roadid',
				useLearnLayout: false,
				fontScale: '100%',
				data: {
					currentUser: null,
					claimedCodes: [],
					safetySummary: null
				}
			}
		);
		const signedOutLanding = await page.evaluate(() => {
			/** @type {any} */
			let capturedDetail = null;
			window.addEventListener(
				'open-login',
				(evt) => {
					capturedDetail = /** @type {CustomEvent} */ (evt).detail;
				},
				{ once: true }
			);
			const buttons = Array.from(
				/** @type {NodeListOf<HTMLButtonElement>} */ (
					document.querySelectorAll('#main-content button')
				)
			);
			buttons[0]?.click();
			return {
				buttonLabels: buttons.map((b) => (b.textContent || '').trim()),
				capturedDetail
			};
		});
		assert.equal(signedOutLanding.buttonLabels.length, 1);
		assert.equal(signedOutLanding.capturedDetail?.returnTo, '/profile#road-id');
	} finally {
		await context.close();
	}
});
