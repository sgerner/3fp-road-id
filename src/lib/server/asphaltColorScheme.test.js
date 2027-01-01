import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { build as buildVite } from 'vite';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');

/**
 * @param {string} relativePath
 */
function readRepoFile(relativePath) {
	return readFileSync(resolve(ROOT_DIR, relativePath), 'utf8');
}

function findCachedChromiumShells() {
	/** @type {string[]} */
	const paths = [];
	const baseDirs = [
		process.env.PLAYWRIGHT_BROWSERS_PATH || '',
		join(homedir(), '.cache/ms-playwright'),
		'/opt/ms-playwright'
	].filter(Boolean);
	for (const baseDir of baseDirs) {
		if (!existsSync(baseDir)) continue;
		for (const entry of readdirSync(baseDir).sort().reverse()) {
			if (entry.startsWith('chromium_headless_shell-')) {
				paths.push(join(baseDir, entry, 'chrome-headless-shell-linux64/chrome-headless-shell'));
			} else if (entry.startsWith('chromium-')) {
				paths.push(join(baseDir, entry, 'chrome-linux64/chrome'));
				paths.push(join(baseDir, entry, 'chrome-linux/chrome'));
			}
		}
	}
	return paths;
}

async function launchTestChromium() {
	const args = [
		'--no-sandbox',
		'--disable-setuid-sandbox',
		'--disable-gpu',
		'--disable-dev-shm-usage'
	];
	try {
		return await chromium.launch({ headless: true, args });
	} catch {
		const executablePath = [
			...findCachedChromiumShells(),
			'/usr/bin/google-chrome',
			'/usr/bin/chromium'
		].find((candidate) => existsSync(candidate));
		if (!executablePath) return null;
		return chromium.launch({ headless: true, executablePath, args });
	}
}

test('Fixed dark asphalt containers declare color-scheme: dark while adaptive layouts and sibling sections stay unscoped', () => {
	const merchManage = readRepoFile('src/routes/merch/manage/+page.svelte');
	const merchCheckout = readRepoFile('src/routes/merch/checkout/+page.svelte');
	const merchLayout = readRepoFile('src/routes/merch/+layout.svelte');
	const profilePage = readRepoFile('src/routes/profile/+page.svelte');
	const volunteerExplorer = readRepoFile(
		'src/lib/components/volunteer/VolunteerEventsExplorer.svelte'
	);
	const volunteerShifts = readRepoFile('src/routes/volunteer/shifts/+page.svelte');
	const volunteerLayout = readRepoFile('src/routes/volunteer/+layout.svelte');
	const manageFilterToolbar = readRepoFile(
		'src/lib/components/volunteer/manage/ManageFilterToolbar.svelte'
	);
	const signupManagement = readRepoFile(
		'src/lib/components/volunteer/manage/SignupManagement.svelte'
	);
	const volunteerManagePage = readRepoFile('src/routes/volunteer/[slug]/manage/+page.svelte');
	const ridePage = readRepoFile('src/routes/ride/+page.svelte');
	const rideWidgetFrame = readRepoFile('src/routes/ride/widget/frame/+page.svelte');
	const learnLayout = readRepoFile('src/routes/learn/+layout.svelte');
	const learnAuthoringForm = readRepoFile('src/lib/components/learn/LearnAuthoringForm.svelte');
	const positionAssignmentBar = readRepoFile('src/lib/components/ui/PositionAssignmentBar.svelte');
	const volunteerQuestionFields = readRepoFile(
		'src/lib/components/volunteer/VolunteerQuestionFields.svelte'
	);

	// Merch manage: .manage-page matches .admin-shell with color-scheme: dark
	assert.match(merchManage, /\.manage-page\s*\{[^}]*color-scheme:\s*dark;/s);

	// Merch checkout: Fulfillment Method section has [color-scheme:dark], Order Notes and layout do not
	assert.match(
		merchCheckout,
		/<section\s+class="[^"]*\[color-scheme:dark\][^"]*"\s+aria-labelledby="step-fulfillment"/s
	);
	const notesSectionMatch = merchCheckout.match(
		/<section\s+class="([^"]*bg-surface-100-900[^"]*)"\s*>\s*<label[^>]*for="notes"/s
	);
	assert.ok(notesSectionMatch, 'Expected adaptive Order Notes section wrapping #notes');
	assert.doesNotMatch(notesSectionMatch[1], /color-scheme/);
	assert.doesNotMatch(merchLayout, /color-scheme/);

	// Profile: .roadid-screen-workspace has [color-scheme:dark], print sheet remains outside without it
	assert.match(
		profilePage,
		/<div\s+class="roadid-screen-workspace[^"]*\[color-scheme:dark\][^"]*"/s
	);
	const printSheetMatch = profilePage.match(/<div\s+class="([^"]*roadid-qr-print-only[^"]*)"/s);
	assert.ok(printSheetMatch, 'Expected .roadid-qr-print-only container');
	assert.doesNotMatch(printSheetMatch[1], /color-scheme/);

	// Volunteer explorer: fixed dark filter section has [color-scheme:dark]
	assert.match(
		volunteerExplorer,
		/<section\s+class="bg-surface-900[^"]*\[color-scheme:dark\][^"]*"\s+aria-label="Filter volunteer opportunities"/s
	);

	// Volunteer shifts: fixed dark body container and dark cancel dialog both have [color-scheme:dark]
	assert.match(
		volunteerShifts,
		/<div\s+class="bg-surface-950 text-surface-50[^"]*\[color-scheme:dark\][^"]*"/s
	);
	assert.match(
		volunteerShifts,
		/<dialog[\s\S]*?aria-labelledby="cancel-shift-dialog-title"[\s\S]*?class="[^"]*\[color-scheme:dark\][^"]*"/s
	);

	// Volunteer manage components: toolbar and printable roster have [color-scheme:dark]
	assert.match(
		manageFilterToolbar,
		/data-manage-filter-toolbar\s+class=\{`[^"]*\[color-scheme:dark\][^`]*`\}/s
	);
	assert.match(
		signupManagement,
		/<section\s+aria-labelledby=\{sectionHeadingId\}\s+class="printable-roster[^"]*\[color-scheme:dark\][^"]*"/s
	);

	// Volunteer layout and adaptive manage communications section must NOT declare color-scheme: dark
	assert.doesNotMatch(volunteerLayout, /color-scheme/);
	const commsSectionMatch = volunteerManagePage.match(
		/<section\s+id="section-communications"[^>]*>/s
	);
	assert.ok(commsSectionMatch, 'Expected #section-communications in volunteer manage page');
	assert.doesNotMatch(commsSectionMatch[0], /color-scheme/);

	// Rides directory: fixed dark discovery toolbar declares [color-scheme:dark]
	assert.match(
		ridePage,
		/<section\s+class="bg-surface-900[^"]*\[color-scheme:dark\][^"]*"\s+aria-label="Search and filter rides"/s
	);

	// Ride Widget frame: .ride-widget-shell declares color-scheme: light and .theme-dark overrides to dark
	assert.match(rideWidgetFrame, /\.ride-widget-shell\s*\{[^}]*color-scheme:\s*light;/s);
	assert.match(rideWidgetFrame, /\.ride-widget-shell\.theme-dark\s*\{[^}]*color-scheme:\s*dark;/s);

	// Learn layout: FullBleedShell declares [color-scheme:dark], while isResearchReport stays outside it
	assert.match(
		learnLayout,
		/\{#if isResearchReport\}\s*\{@render children\(\)\}\s*\{:else\}[\s\S]*?<FullBleedShell[^>]*class="[^"]*\[color-scheme:dark\][^"]*"/s
	);

	// LearnAuthoringForm: dark metadata section declares [color-scheme:dark] independently of layout
	assert.match(
		learnAuthoringForm,
		/<section\s+class="[^"]*bg-surface-950[^"]*\[color-scheme:dark\][^"]*"\s+aria-label="Article metadata and draft"/s
	);

	// PositionAssignmentBar: root dark reorder bar declares [color-scheme:dark]
	assert.match(
		positionAssignmentBar,
		/<div\s+class="bg-surface-900[^"]*\[color-scheme:dark\][^"]*"\s+role="group"/s
	);

	// VolunteerQuestionFields: root container declares [color-scheme:dark]
	assert.match(volunteerQuestionFields, /<div\s+class="flex flex-col gap-5 \[color-scheme:dark\]"/);
});

test('Computed color-scheme resolves to dark in light mode on fixed asphalt containers while adaptive siblings stay light', async (t) => {
	const browser = await launchTestChromium();
	if (!browser) {
		t.skip('No Chromium executable available');
		return;
	}

	const clientCacheDir = mkdtempSync(join(tmpdir(), 'vite-asphalt-color-scheme-test-'));
	/** @type {Record<string, string>} */
	const virtualModules = {
		'$app/state': `
			export const page = {
				get url() {
					return new URL(globalThis.__ROUTE_HREF || 'http://127.0.0.1/volunteer');
				},
				get params() {
					return {};
				},
				get data() {
					return {};
				},
				error: null
			};
			export const navigating = {
				to: null,
				from: null,
				type: null,
				delta: null
			};
		`,
		'$app/env': `
			export const browser = true;
			export const dev = false;
			export const building = false;
		`,
		'$app/environment': `
			export const browser = true;
			export const dev = false;
			export const building = false;
		`,
		'$app/env/public': `
			export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
			export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder-anon-key';
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
		`,
		'$env/static/public': `
			export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
			export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder-anon-key';
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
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
		'virtual:AsphaltColorSchemeHarness.svelte': `
			<script>
				import '/src/app.css';
				import { merchCart } from '#lib/merch/cart';
				import MerchManagePage from '/src/routes/merch/manage/+page.svelte';
				import MerchCheckoutPage from '/src/routes/merch/checkout/+page.svelte';
				import ProfilePage from '/src/routes/profile/+page.svelte';
				import VolunteerEventsExplorer from '/src/lib/components/volunteer/VolunteerEventsExplorer.svelte';
				import VolunteerShiftsPage from '/src/routes/volunteer/shifts/+page.svelte';
				import ManageFilterToolbar from '/src/lib/components/volunteer/manage/ManageFilterToolbar.svelte';
				import SignupManagement from '/src/lib/components/volunteer/manage/SignupManagement.svelte';
				import VolunteerManagePage from '/src/routes/volunteer/[slug]/manage/+page.svelte';
				import RidePage from '/src/routes/ride/+page.svelte';
				import RideWidgetFramePage from '/src/routes/ride/widget/frame/+page.svelte';
				import LearnLayout from '/src/routes/learn/+layout.svelte';
				import LearnAuthoringForm from '/src/lib/components/learn/LearnAuthoringForm.svelte';
				import PositionAssignmentBar from '/src/lib/components/ui/PositionAssignmentBar.svelte';
				import VolunteerQuestionFields from '/src/lib/components/volunteer/VolunteerQuestionFields.svelte';

				merchCart.set([
					{
						variantId: 'var-tee-m',
						productName: '3 Feet Please Jersey',
						productImageUrl: '',
						variantName: '3 Feet Please Jersey / Medium',
						optionValues: { Size: 'Medium' },
						partnerProvider: 'manual',
						priceCents: 4500,
						quantity: 1
					}
				]);

				const merchManageData = {
					tab: 'settings',
					section: 'tax',
					store: {
						id: 'store-main',
						name: '3 Feet Please Merch',
						slug: 'main',
						is_active: true,
						sales_enabled: true
					},
					orders: [],
					products: [],
					fulfillmentMethods: [],
					taxSettings: null
				};

				const merchCheckoutData = {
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
						}
					],
					taxConfigured: true
				};

				const profileData = {
					currentUser: { id: 'rider-1', email: 'rider@example.com' },
					profile: { user_id: 'rider-1', full_name: 'Alex Rider' },
					roadIdProfile: {
						user_id: 'rider-1',
						full_name: 'Alex Rider',
						blood_type: 'O+',
						allergies: '',
						medication: '',
						emergency_contacts: []
					},
					claimedCodes: ['3feetpls'],
					publicOrigin: 'https://3fp.org',
					recommendationOptions: [],
					interestSuggestions: [],
					context: { location: '', interests: [], recommendation_focus: [] }
				};

				const futureStart = '2027-06-15T15:00:00.000Z';
				const futureEnd = '2027-06-15T18:00:00.000Z';

				const volunteerExplorerEvents = [
					{
						id: 'evt-1',
						slug: 'tempe-bike-valet',
						title: 'Tempe Bike Valet',
						summary: 'Secure bike parking for community market.',
						event_start: futureStart,
						event_end: futureEnd,
						timezone: 'America/Phoenix',
						event_type_slug: 'valet',
						host_group_id: 'grp-1',
						city: 'Tempe',
						state: 'AZ',
						status: 'published'
					}
				];

				const volunteerShiftsData = {
					user: { id: 'vol-1', email: 'vol@example.com' },
					confirmWindowHours: 48,
					upcomingEvents: [
						{
							event: {
								id: 'evt-1',
								slug: 'tempe-bike-valet',
								title: 'Tempe Bike Valet',
								timezone: 'America/Phoenix',
								event_start: futureStart,
								event_end: futureEnd,
								location_name: 'Tempe Beach Park'
							},
							availableShifts: [
								{
									shift: {
										id: 'shift-2',
										starts_at: '2027-06-15T18:00:00.000Z',
										ends_at: '2027-06-15T20:00:00.000Z',
										timezone: 'America/Phoenix'
									},
									opportunity: { id: 'opp-1', title: 'Check-In Crew' },
									remaining: 3
								}
							],
							assignments: [
								{
									id: 'assign-1',
									statusLabel: 'Approved',
									assignment: { id: 'assign-1', status: 'approved' },
									canConfirm: false,
									canCancel: true,
									canReschedule: true,
									opportunity: { id: 'opp-1', title: 'Check-In Crew' },
									shift: {
										id: 'shift-1',
										starts_at: futureStart,
										ends_at: futureEnd,
										timezone: 'America/Phoenix'
									}
								}
							]
						}
					],
					pastEvents: []
				};

				const volunteerManageData = {
					user: { id: 'org-1', email: 'org@example.com' },
					event: {
						id: 'evt-1',
						slug: 'tempe-bike-valet',
						title: 'Tempe Bike Valet',
						status: 'published',
						timezone: 'America/Phoenix',
						event_start: futureStart,
						event_end: futureEnd
					},
					opportunities: [{ id: 'opp-1', title: 'Check-In Crew', opportunity_type: 'coordination' }],
					shifts: [
						{
							id: 'shift-1',
							opportunity_id: 'opp-1',
							starts_at: futureStart,
							ends_at: futureEnd,
							timezone: 'America/Phoenix',
							capacity: 5
						}
					],
					signups: [],
					assignments: [],
					customQuestions: [],
					profiles: [],
					emailLogs: [],
					communications: [],
					smsPreferences: null
				};

				const ridePageData = {
					rides: [],
					totalRides: 0,
					totalPages: 1,
					defaultMonth: '2027-06',
					activeMonth: '2027-06',
					difficultyOptions: ['Beginner', 'Casual', 'Challenging'],
					hostGroups: [],
					filters: {
						q: '',
						difficulty: 'all',
						needsHost: false,
						host_group_id: '',
						country: 'US',
						state_region: 'AZ',
						city: '',
						sort: '',
						view: 'list',
						page: 1
					}
				};

				const rideWidgetLightData = {
					rides: [],
					config: {
						theme: 'light',
						density: 'comfortable',
						defaultTab: 'list',
						showUserFilters: true,
						showHeader: true,
						showAddButton: false,
						difficultyColors: false
					}
				};

				const rideWidgetDarkData = {
					rides: [],
					config: {
						theme: 'dark',
						density: 'comfortable',
						defaultTab: 'list',
						showUserFilters: true,
						showHeader: true,
						showAddButton: false,
						difficultyColors: false
					}
				};

				const learnAuthoringData = {
					article: null,
					categories: [
						{ slug: 'safety', name: 'Safety' },
						{ slug: 'advocacy', name: 'Advocacy' }
					],
					subcategories: [
						{ slug: 'passing-laws', name: 'Passing Laws', category_slug: 'safety' }
					],
					initialValues: {
						title: 'Safe Passing Basics',
						summary: 'Key facts for passing cyclists safely.',
						categoryName: 'Safety',
						subcategorySlug: 'passing-laws',
						bodyMarkdown: ''
					},
					articleAssets: [],
					recentAssets: [],
					learnMediaAvailable: false
				};

				const volunteerQuestions = [
					{
						id: 'q-shirt',
						label: 'T-Shirt Size',
						field_type: 'select',
						is_required: true,
						options: ['Small', 'Medium', 'Large']
					}
				];
			</script>

			<div class="app-shell">
				<main class="space-y-8 p-6">
					<div id="fixture-merch-manage">
						<MerchManagePage data={merchManageData} form={null} />
					</div>

					<div id="fixture-merch-checkout">
						<MerchCheckoutPage data={merchCheckoutData} />
					</div>

					<div id="fixture-profile">
						<ProfilePage data={profileData} />
					</div>

					<div id="fixture-volunteer-explorer">
						<VolunteerEventsExplorer
							eventsData={volunteerExplorerEvents}
							hostGroupsData={[{ id: 'grp-1', name: 'Tempe Bicycle Action Group' }]}
							eventTypesData={[{ slug: 'valet', event_type: 'Bike Valet' }]}
							showHero={false}
						/>
					</div>

					<div id="fixture-volunteer-shifts">
						<VolunteerShiftsPage data={volunteerShiftsData} form={null} />
					</div>

					<div id="fixture-manage-toolbar">
						<ManageFilterToolbar
							pills={[
								{ value: 'all', label: 'All' },
								{ value: 'approved', label: 'Approved' }
							]}
							selectedPill="all"
							onPillChange={() => {}}
							filters={[
								{
									id: 'activity',
									label: 'Activity',
									value: 'all',
									options: [
										{ value: 'all', label: 'All activities' },
										{ value: 'opp-1', label: 'Check-In Crew' }
									],
									onChange: () => {}
								}
							]}
						/>
					</div>

					<div id="fixture-signup-management">
						<SignupManagement
							volunteers={[
								{
									id: 'sig-1',
									volunteer_name: 'Alex Rider',
									volunteer_email: 'alex@example.com',
									volunteer_phone: '480-555-0199',
									assignments: [
										{
											id: 'assign-1',
											status: 'approved',
											shift_id: 'shift-1',
											opportunity_id: 'opp-1'
										}
									]
								}
							]}
							allVolunteers={[]}
							customQuestions={[]}
							event={volunteerManageData.event}
							statusFilters={[
								{ value: 'all', label: 'All' },
								{ value: 'approved', label: 'Approved' }
							]}
							activityFilters={[{ value: 'opp-1', label: 'Check-In Crew' }]}
							shiftFilters={[{ value: 'shift-1', label: 'Shift 1' }]}
							shifts={[
								{
									id: 'shift-1',
									opportunityId: 'opp-1',
									opportunityTitle: 'Check-In Crew',
									optionLabel: '3:00 PM – 6:00 PM'
								},
								{
									id: 'shift-2',
									opportunityId: 'opp-1',
									opportunityTitle: 'Check-In Crew',
									optionLabel: '6:00 PM – 8:00 PM'
								}
							]}
							profiles={[]}
							eventId="evt-1"
							selectedStatus="all"
							selectedActivity="all"
							selectedShift="all"
							searchTerm=""
						/>
					</div>

					<div id="fixture-volunteer-manage">
						<VolunteerManagePage data={volunteerManageData} />
					</div>

					<div id="fixture-ride-directory">
						<RidePage data={ridePageData} />
					</div>

					<div id="fixture-ride-widget-light">
						<RideWidgetFramePage data={rideWidgetLightData} />
					</div>

					<div id="fixture-ride-widget-dark">
						<RideWidgetFramePage data={rideWidgetDarkData} />
					</div>

					<div id="fixture-learn-layout">
						<LearnLayout data={{ user: null }}>
							{#snippet children()}
								<div data-learn-layout-child class="p-4">Learn content</div>
							{/snippet}
						</LearnLayout>
					</div>

					<div id="fixture-learn-authoring">
						<LearnAuthoringForm data={learnAuthoringData} form={null} />
					</div>

					<div id="fixture-position-bar">
						<PositionAssignmentBar
							itemLabel="Bike Valet"
							index={0}
							count={3}
							groups={[
								{ value: 'setup', label: 'Setup' },
								{ value: 'checkin', label: 'Check-In' }
							]}
							groupValue="setup"
						/>
					</div>

					<div id="fixture-volunteer-questions">
						<VolunteerQuestionFields
							questions={volunteerQuestions}
							values={{ 'q-shirt': 'Medium' }}
							errors={{}}
						/>
					</div>
				</main>
			</div>
		`,
		'virtual:asphalt-color-scheme-entry': `
			import { mount } from 'svelte';
			import Harness from 'virtual:AsphaltColorSchemeHarness.svelte';
			mount(Harness, {
				target: document.getElementById('app')
			});
			window.__ASPHALT_HARNESS_MOUNTED = true;
		`
	};

	/** @type {import('node:http').Server | null} */
	let server = null;
	try {
		const buildResult = await buildVite({
			root: ROOT_DIR,
			cacheDir: clientCacheDir,
			publicDir: false,
			configFile: false,
			logLevel: 'error',
			resolve: {
				alias: {
					'#lib': resolve(ROOT_DIR, 'src/lib'),
					$lib: resolve(ROOT_DIR, 'src/lib')
				}
			},
			plugins: [
				{
					name: 'asphalt-color-scheme-virtuals',
					resolveId(id) {
						return id in virtualModules ? `\0${id}` : null;
					},
					load(id) {
						return id.startsWith('\0') && id.slice(1) in virtualModules
							? virtualModules[id.slice(1)]
							: null;
					}
				},
				tailwindcss(),
				svelte({ preprocess: vitePreprocess() })
			],
			build: {
				write: false,
				minify: false,
				cssCodeSplit: false,
				rollupOptions: {
					input: 'virtual:asphalt-color-scheme-entry',
					output: {
						codeSplitting: false,
						entryFileNames: 'asphalt-color-scheme.js',
						assetFileNames: 'asphalt-color-scheme.[ext]'
					}
				}
			}
		});

		const outputs = Array.isArray(buildResult)
			? buildResult.flatMap((entry) => ('output' in entry ? entry.output : []))
			: 'output' in buildResult
				? buildResult.output
				: [];
		const jsChunk = outputs.find((item) => item.type === 'chunk');
		const cssAsset = outputs.find(
			(item) =>
				item.type === 'asset' && typeof item.fileName === 'string' && item.fileName.endsWith('.css')
		);
		assert.ok(jsChunk, 'Expected compiled JS chunk');
		assert.ok(cssAsset && cssAsset.type === 'asset', 'Expected compiled CSS asset');

		server = createHttpServer((req, res) => {
			const url = new URL(req.url || '/', 'http://127.0.0.1');
			if (url.pathname === '/') {
				res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
				res.end(
					`<!doctype html><html data-theme="3fp"><head><link rel="stylesheet" href="/asphalt-color-scheme.css" /><style>*, *::before, *::after { transition: none !important; animation: none !important; }</style></head><body><div id="app"></div><script type="module" src="/asphalt-color-scheme.js"></script></body></html>`
				);
				return;
			}
			if (url.pathname === '/asphalt-color-scheme.js') {
				res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
				res.end(jsChunk.code);
				return;
			}
			if (url.pathname === '/asphalt-color-scheme.css') {
				res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
				res.end(cssAsset.source);
				return;
			}
			res.writeHead(404);
			res.end();
		});

		await new Promise((resolvePromise) => {
			server?.listen(0, '127.0.0.1', () => resolvePromise(undefined));
		});
		const address = server.address();
		const port = typeof address === 'object' && address ? address.port : 0;

		const page = await browser.newPage({ viewport: { width: 1280, height: 1200 } });
		await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded' });
		await page.waitForFunction(() => Reflect.get(window, '__ASPHALT_HARNESS_MOUNTED') === true);

		// Open the volunteer manage Communications tab so #section-communications mounts in DOM
		const commsTab = page.locator('#fixture-volunteer-manage nav button', {
			hasText: 'Communications'
		});
		await commsTab.click();
		await page.locator('#section-communications').waitFor({ state: 'attached' });

		// Open the reschedule panel in volunteer shifts so the reschedule <select> mounts in DOM
		const rescheduleBtn = page.locator('#fixture-volunteer-shifts button', {
			hasText: 'Reschedule'
		});
		await rescheduleBtn.click();
		await page.locator('#fixture-volunteer-shifts select').waitFor({ state: 'attached' });

		// Switch both Ride Widget Date selects to "custom" so Start/End <input type="date"> mount in DOM
		await page.locator('#fixture-ride-widget-light select').selectOption('custom');
		await page.locator('#fixture-ride-widget-light input[type="date"]').first().waitFor({
			state: 'attached'
		});
		await page.locator('#fixture-ride-widget-dark select').selectOption('custom');
		await page.locator('#fixture-ride-widget-dark input[type="date"]').first().waitFor({
			state: 'attached'
		});

		// Enter keyboard modality so programmatic focus on [tabindex='-1'] triggers :focus-visible
		await page.keyboard.press('Tab');

		// Ensure we are in light mode (no .dark class on html)
		const results = await page.evaluate(() => {
			const htmlScheme = getComputedStyle(document.documentElement).colorScheme;

			/** @param {string} selector */
			const schemeOf = (selector) => {
				const el = document.querySelector(selector);
				if (!el) return `MISSING:${selector}`;
				return getComputedStyle(el).colorScheme;
			};

			// Check [tabindex='-1']:focus-visible outline resolution inside .roadid-screen-workspace vs light root
			const workspace = document.querySelector('#fixture-profile .roadid-screen-workspace');
			const darkFocusTarget = document.createElement('div');
			darkFocusTarget.setAttribute('tabindex', '-1');
			darkFocusTarget.textContent = 'Focus target';
			workspace?.appendChild(darkFocusTarget);
			darkFocusTarget.focus();

			const probeStyle = document.createElement('div');
			probeStyle.style.color = 'var(--color-primary-500)';
			document.body.appendChild(probeStyle);
			const primary500Color = getComputedStyle(probeStyle).color;
			probeStyle.remove();

			const darkFocusOutlineColor = getComputedStyle(darkFocusTarget).outlineColor;
			const darkFocusScheme = getComputedStyle(darkFocusTarget).colorScheme;
			darkFocusTarget.remove();

			return {
				htmlHasDarkClass: document.documentElement.classList.contains('dark'),
				htmlScheme,
				merchManagePage: schemeOf('#fixture-merch-manage .manage-page'),
				merchManageSelect: schemeOf('#fixture-merch-manage .manage-page select'),
				merchCheckoutFulfillmentSection: schemeOf(
					'#fixture-merch-checkout section[aria-labelledby="step-fulfillment"]'
				),
				merchCheckoutManualMethod: schemeOf('#fixture-merch-checkout #manual_method'),
				merchCheckoutNotesSection: (() => {
					const notes = document.querySelector('#fixture-merch-checkout #notes');
					const section = notes?.closest('section');
					return section ? getComputedStyle(section).colorScheme : 'MISSING:notes-section';
				})(),
				merchCheckoutNotesTextarea: schemeOf('#fixture-merch-checkout #notes'),
				profileWorkspace: schemeOf('#fixture-profile .roadid-screen-workspace'),
				profileBloodType: schemeOf('#fixture-profile #blood_type'),
				volunteerExplorerFilterSection: schemeOf(
					'#fixture-volunteer-explorer section[aria-label="Filter volunteer opportunities"]'
				),
				volunteerExplorerHostSelect: schemeOf(
					'#fixture-volunteer-explorer select[aria-label="Filter by host group"]'
				),
				volunteerExplorerTypeSelect: schemeOf(
					'#fixture-volunteer-explorer select[aria-label="Filter by event type"]'
				),
				volunteerShiftsBody: schemeOf('#fixture-volunteer-shifts > div > div.bg-surface-950'),
				volunteerShiftsRescheduleSelect: schemeOf('#fixture-volunteer-shifts select'),
				volunteerShiftsDialog: schemeOf('#fixture-volunteer-shifts dialog'),
				manageFilterToolbar: schemeOf('#fixture-manage-toolbar [data-manage-filter-toolbar]'),
				manageFilterToolbarSelect: schemeOf(
					'#fixture-manage-toolbar [data-manage-filter-toolbar] select'
				),
				signupManagementRoster: schemeOf('#fixture-signup-management .printable-roster'),
				signupManagementSelect: schemeOf('#fixture-signup-management .printable-roster select'),
				volunteerManageCommunicationsSection: schemeOf(
					'#fixture-volunteer-manage #section-communications'
				),
				rideToolbarSection: schemeOf(
					'#fixture-ride-directory section[aria-label="Search and filter rides"]'
				),
				rideCountrySelect: schemeOf('#fixture-ride-directory select[aria-label="Country"]'),
				rideStateSelect: schemeOf('#fixture-ride-directory select[aria-label="State or region"]'),
				rideWidgetLightShell: schemeOf('#fixture-ride-widget-light .ride-widget-shell'),
				rideWidgetLightDateSelect: schemeOf('#fixture-ride-widget-light select'),
				rideWidgetLightDateInput: schemeOf('#fixture-ride-widget-light input[type="date"]'),
				rideWidgetDarkShell: schemeOf('#fixture-ride-widget-dark .ride-widget-shell.theme-dark'),
				rideWidgetDarkDateSelect: schemeOf('#fixture-ride-widget-dark select'),
				rideWidgetDarkDateInput: schemeOf('#fixture-ride-widget-dark input[type="date"]'),
				learnLayoutChild: schemeOf('#fixture-learn-layout [data-learn-layout-child]'),
				learnAuthoringSection: schemeOf(
					'#fixture-learn-authoring section[aria-label="Article metadata and draft"]'
				),
				learnAuthoringCategorySelect: schemeOf(
					'#fixture-learn-authoring select[name="categoryName"]'
				),
				learnAuthoringSubcategorySelect: schemeOf(
					'#fixture-learn-authoring select[name="subcategorySlug"]'
				),
				positionBarRoot: schemeOf('#fixture-position-bar [role="group"]'),
				positionBarPositionSelect: schemeOf(
					'#fixture-position-bar select[aria-label="Position for Bike Valet"]'
				),
				positionBarSectionSelect: schemeOf(
					'#fixture-position-bar select[aria-label="Section for Bike Valet"]'
				),
				volunteerQuestionsRoot: schemeOf('#fixture-volunteer-questions > div'),
				volunteerQuestionsSelect: schemeOf('#fixture-volunteer-questions select'),
				darkFocusScheme,
				darkFocusOutlineColor,
				primary500Color
			};
		});

		// Verify light Ride Widget stays color-scheme: light even inside a dark-mode host page
		const darkHostWidgetResults = await page.evaluate(() => {
			document.documentElement.classList.add('dark');
			try {
				const htmlScheme = getComputedStyle(document.documentElement).colorScheme;
				/** @param {string} selector */
				const schemeOf = (selector) => {
					const el = document.querySelector(selector);
					if (!el) return `MISSING:${selector}`;
					return getComputedStyle(el).colorScheme;
				};
				return {
					htmlScheme,
					rideWidgetLightShell: schemeOf('#fixture-ride-widget-light .ride-widget-shell'),
					rideWidgetLightDateSelect: schemeOf('#fixture-ride-widget-light select'),
					rideWidgetLightDateInput: schemeOf('#fixture-ride-widget-light input[type="date"]')
				};
			} finally {
				document.documentElement.classList.remove('dark');
			}
		});

		assert.equal(results.htmlHasDarkClass, false, 'Test must run in light mode');
		assert.equal(results.htmlScheme, 'light', 'html root must remain color-scheme: light');

		// Fixed dark asphalt containers & controls must resolve to dark in light mode
		assert.equal(results.merchManagePage, 'dark');
		assert.equal(results.merchManageSelect, 'dark');
		assert.equal(results.merchCheckoutFulfillmentSection, 'dark');
		assert.equal(results.merchCheckoutManualMethod, 'dark');
		assert.equal(results.profileWorkspace, 'dark');
		assert.equal(results.profileBloodType, 'dark');
		assert.equal(results.volunteerExplorerFilterSection, 'dark');
		assert.equal(results.volunteerExplorerHostSelect, 'dark');
		assert.equal(results.volunteerExplorerTypeSelect, 'dark');
		assert.equal(results.volunteerShiftsBody, 'dark');
		assert.equal(results.volunteerShiftsRescheduleSelect, 'dark');
		assert.equal(results.volunteerShiftsDialog, 'dark');
		assert.equal(results.manageFilterToolbar, 'dark');
		assert.equal(results.manageFilterToolbarSelect, 'dark');
		assert.equal(results.signupManagementRoster, 'dark');
		assert.equal(results.signupManagementSelect, 'dark');
		assert.equal(results.rideToolbarSection, 'dark');
		assert.equal(results.rideCountrySelect, 'dark');
		assert.equal(results.rideStateSelect, 'dark');
		assert.equal(results.rideWidgetDarkShell, 'dark');
		assert.equal(results.rideWidgetDarkDateSelect, 'dark');
		assert.equal(results.rideWidgetDarkDateInput, 'dark');
		assert.equal(results.learnLayoutChild, 'dark');
		assert.equal(results.learnAuthoringSection, 'dark');
		assert.equal(results.learnAuthoringCategorySelect, 'dark');
		assert.equal(results.learnAuthoringSubcategorySelect, 'dark');
		assert.equal(results.positionBarRoot, 'dark');
		assert.equal(results.positionBarPositionSelect, 'dark');
		assert.equal(results.positionBarSectionSelect, 'dark');
		assert.equal(results.volunteerQuestionsRoot, 'dark');
		assert.equal(results.volunteerQuestionsSelect, 'dark');

		// Light Ride Widget must resolve to light in both light-mode and dark-mode host pages
		assert.equal(results.rideWidgetLightShell, 'light');
		assert.equal(results.rideWidgetLightDateSelect, 'light');
		assert.equal(results.rideWidgetLightDateInput, 'light');
		assert.equal(darkHostWidgetResults.htmlScheme, 'dark');
		assert.equal(darkHostWidgetResults.rideWidgetLightShell, 'light');
		assert.equal(darkHostWidgetResults.rideWidgetLightDateSelect, 'light');
		assert.equal(darkHostWidgetResults.rideWidgetLightDateInput, 'light');

		// Programmatic [tabindex='-1'] focus target inside dark asphalt inherits dark scheme and primary-500 outline
		assert.equal(results.darkFocusScheme, 'dark');
		assert.equal(
			results.darkFocusOutlineColor,
			results.primary500Color,
			`Expected light-dark() focus outline on dark asphalt to resolve to --color-primary-500 (${results.primary500Color}), got ${results.darkFocusOutlineColor}`
		);

		// Adaptive sibling sections must stay light in light mode
		assert.equal(results.merchCheckoutNotesSection, 'light');
		assert.equal(results.merchCheckoutNotesTextarea, 'light');
		assert.equal(results.volunteerManageCommunicationsSection, 'light');

		const screenshotDir = process.env.ASPHALT_COLOR_SCHEME_SCREENSHOT_DIR;
		if (screenshotDir) {
			mkdirSync(screenshotDir, { recursive: true });
			await page.locator('#fixture-merch-checkout').scrollIntoViewIfNeeded();
			await page.locator('#fixture-merch-checkout').screenshot({
				path: join(screenshotDir, 'merch-checkout-light-mode.png')
			});
			await page.locator('#fixture-volunteer-explorer').scrollIntoViewIfNeeded();
			await page.locator('#fixture-volunteer-explorer').screenshot({
				path: join(screenshotDir, 'volunteer-explorer-light-mode.png')
			});
			await page
				.locator('#fixture-ride-directory section[aria-label="Search and filter rides"]')
				.scrollIntoViewIfNeeded();
			await page
				.locator('#fixture-ride-directory section[aria-label="Search and filter rides"]')
				.screenshot({
					path: join(screenshotDir, 'ride-toolbar-light-mode.png')
				});
			await page.locator('#fixture-ride-widget-dark .widget-shell-header').scrollIntoViewIfNeeded();
			await page.locator('#fixture-ride-widget-dark .widget-shell-header').screenshot({
				path: join(screenshotDir, 'ride-widget-dark-light-mode.png')
			});
			await page
				.locator('#fixture-ride-widget-light .widget-shell-header')
				.scrollIntoViewIfNeeded();
			await page.locator('#fixture-ride-widget-light .widget-shell-header').screenshot({
				path: join(screenshotDir, 'ride-widget-light-light-mode.png')
			});
			await page.locator('#fixture-position-bar').scrollIntoViewIfNeeded();
			await page.locator('#fixture-position-bar').screenshot({
				path: join(screenshotDir, 'position-assignment-bar-light-mode.png')
			});
			await page.locator('#fixture-volunteer-questions').scrollIntoViewIfNeeded();
			await page.locator('#fixture-volunteer-questions').screenshot({
				path: join(screenshotDir, 'volunteer-question-fields-light-mode.png')
			});
		}
	} finally {
		if (server) {
			server.closeAllConnections?.();
			await new Promise((resolvePromise) => server?.close(resolvePromise));
		}
		await browser.close();
		rmSync(clientCacheDir, { recursive: true, force: true });
	}
});
