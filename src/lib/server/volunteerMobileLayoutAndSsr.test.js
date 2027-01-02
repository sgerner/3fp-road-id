import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { build as buildVite, createServer as createViteServer } from 'vite';
import { HOST_GROUP_STATUS } from '../groups/hostGroupDirectory.js';
import {
	ensureConfirmationBlock,
	mapEmailRecordToFormDetails,
	normalizeConfirmationEmailBody,
	removeConfirmationBlock
} from '../components/volunteer/form-utils.js';

const CONFIRMATION_TOKEN = '{{shift_confirmation_block}}';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');

const LANE_LINES_FILES = [
	'src/lib/components/volunteer/EventOverviewStep.svelte',
	'src/lib/components/volunteer/ScheduleStep.svelte',
	'src/lib/components/volunteer/RolesStep.svelte',
	'src/lib/components/volunteer/SignupQuestionsSection.svelte',
	'src/lib/components/volunteer/CommunicationsStep.svelte',
	'src/lib/components/volunteer/VolunteerEventForm.svelte',
	'src/lib/components/groups/HostOrganizationSelector.svelte',
	'src/lib/components/map/CoordinatePinPicker.svelte',
	'src/routes/volunteer/new/+page.svelte',
	'src/routes/volunteer/[slug]/edit/+page.svelte'
];

const CLUB_NAME_PREFIXES = [
	'Southern Tier Bicycle Club & Finger Lakes Endurance Cycling Coalition',
	'Greater Metropolitan Phoenix & East Valley Commuter Bicycle Advocacy Alliance',
	'Northern Virginia Regional Trail Stewards & Century Ride Organizers Association',
	'Cascadia Gravel & Puget Sound Safe Streets Volunteer Marshal Collective',
	'Blue Ridge Parkway Foothills Road & Mountain Bike Stewardship Guild',
	'Wasatch Front Canyon Climbers & Salt Lake Valley Adaptive Cycling Network'
];

function buildHostGroupsFixture(total = 1055) {
	const groups = [];
	for (let i = 0; i < total; i += 1) {
		const status =
			i < 4
				? HOST_GROUP_STATUS.MANAGED
				: i % 3 === 0
					? HOST_GROUP_STATUS.UNCLAIMED
					: HOST_GROUP_STATUS.EXTERNAL;
		const baseName = CLUB_NAME_PREFIXES[i % CLUB_NAME_PREFIXES.length];
		groups.push({
			id: `group-${i + 1}`,
			slug: `club-${i + 1}`,
			name: `${baseName} Chapter ${i + 1}`,
			city: i % 2 === 0 ? 'Binghamton' : 'Tempe',
			state_region: i % 2 === 0 ? 'NY' : 'AZ',
			selection_status: status
		});
	}
	return groups;
}

function buildVolunteerNewFixture() {
	const hostGroups = buildHostGroupsFixture(1055);
	return {
		hostGroups,
		eventTypes: [
			{ slug: 'ride', event_type: 'Community Ride', description: 'Group ride support' },
			{ slug: 'advocacy', event_type: 'Advocacy Action', description: 'Street safety outreach' },
			{ slug: 'festival', event_type: 'Open Streets Festival', description: 'Festival staffing' }
		],
		ownerGroupIds: hostGroups
			.filter((group) => group.selection_status === HOST_GROUP_STATUS.MANAGED)
			.map((group) => group.id),
		currentUser: {
			id: 'user-organizer-1',
			email: 'organizer@3fp.org',
			user_metadata: { full_name: 'Alex Rivera' }
		},
		isAdmin: false
	};
}

function buildVolunteerEditFixture({ missingConfirmationToken = false } = {}) {
	const base = buildVolunteerNewFixture();
	return {
		...base,
		event: {
			id: 'event-edit-1',
			slug: 'tempe-open-streets-marshal-crew',
			title: 'Tempe Open Streets Marshal Crew',
			summary: 'Corner marshals and repair tent volunteers along Mill Avenue.',
			description: 'Help welcome riders, staff intersections, and run bike safety checks.',
			event_type_slug: 'festival',
			host_group_id: 'group-1',
			event_start: '2026-05-16T15:00:00.000Z',
			event_end: '2026-05-16T20:00:00.000Z',
			timezone: 'America/Phoenix',
			location_name: 'Tempe Beach Park North Promenade',
			location_address: '80 W Rio Salado Pkwy, Tempe, AZ 85281',
			latitude: 33.4305,
			longitude: -111.9431,
			contact_email: 'volunteers@3fp.org',
			contact_phone: '(480) 555-0192',
			require_signup_approval: false,
			waitlist_enabled: true,
			max_volunteers: 40,
			status: 'draft'
		},
		opportunities: [
			{
				id: 'opp-marshal-1',
				event_id: 'event-edit-1',
				title: 'Intersection Safety Marshal',
				description: 'Guide riders and pedestrians safely across major intersections.',
				opportunity_type: 'coordination',
				requires_approval: false,
				auto_confirm_attendance: true,
				min_volunteers: 4,
				max_volunteers: 16,
				waitlist_limit: 6,
				location_name: 'Mill Ave & 5th St',
				location_notes: 'Check in at the yellow canopy 15 minutes early.',
				tags: ['marshal', 'safety'],
				shifts: [
					{
						id: 'shift-marshal-1',
						opportunity_id: 'opp-marshal-1',
						starts_at: '2026-05-16T15:00:00.000Z',
						ends_at: '2026-05-16T17:30:00.000Z',
						timezone: 'America/Phoenix',
						capacity: 8,
						location_name: 'North Crossing',
						location_address: '80 W Rio Salado Pkwy, Tempe, AZ',
						notes: 'High-visibility vests and radios provided.'
					}
				]
			}
		],
		customQuestions: [
			{
				id: 'question-shirt-1',
				event_id: 'event-edit-1',
				field_key: 'shirt_size',
				label: 'T-shirt size',
				help_text: 'Unisex safety crew tee size',
				field_type: 'select',
				is_required: true,
				options: ['Small', 'Medium', 'Large', 'XL'],
				validation_rules: {},
				opportunity_id: null,
				position: 0
			}
		],
		eventEmails: [
			{
				id: 'email-reminder-1',
				event_id: 'event-edit-1',
				email_type: 'reminder',
				send_offset_minutes: 2880,
				subject: 'Reminder: {{event_title}} is coming up!',
				body: missingConfirmationToken
					? 'Hi {{volunteer_name}},\n\nThanks for volunteering at {{event_title}}!\n\n{{shift_summary}}\n{{event_details_block}}'
					: `Hi {{volunteer_name}},\n\nThanks for volunteering at {{event_title}}!\n\n{{shift_summary}}\n{{event_details_block}}\n\n### Confirm your attendance\n${CONFIRMATION_TOKEN}`,
				require_confirmation: true,
				survey_url: '',
				last_sent_at: null
			}
		],
		activeSponsorshipRequest: null,
		returnTo: '/volunteer/tempe-open-streets-marshal-crew/edit'
	};
}

async function launchChromiumOrSkip(t) {
	const launchArgs = [
		'--no-sandbox',
		'--disable-gpu',
		'--disable-webgl',
		'--disable-dev-shm-usage',
		'--host-resolver-rules=MAP *.tile.openstreetmap.org ~NOTFOUND, MAP i.pravatar.cc ~NOTFOUND'
	];
	try {
		return await chromium.launch({
			headless: true,
			args: launchArgs
		});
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
		return chromium.launch({
			headless: true,
			executablePath,
			args: launchArgs
		});
	}
}

let sharedHarness = null;

before(async () => {
	const virtualModules = {
		'$app/env': `
			export const browser = typeof window !== 'undefined';
			export const dev = true;
			export const building = false;
		`,
		'$app/env/public': `
			export const PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
			export const PUBLIC_SUPABASE_ANON_KEY = 'anon-key';
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
			export const PUBLIC_URL_BASE = 'http://127.0.0.1';
			export const PUBLIC_MAPTILER_API_KEY = '';
		`,
		'$app/navigation': `
			export const goto = async () => {};
			export const beforeNavigate = () => {};
			export const afterNavigate = () => {};
			export const replaceState = () => {};
			export const refreshAll = async () => {};
		`,
		'$app/state': `
			export const page = {
				get url() {
					return new URL(globalThis.location?.href ?? 'http://127.0.0.1/');
				}
			};
		`,
		'virtual:volunteer-new-harness': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import VolunteerNewPage from '/src/routes/volunteer/new/+page.svelte';
			mount(VolunteerNewPage, {
				target: document.getElementById('app'),
				props: { data: window.__FIXTURE_DATA }
			});
			window.__TEST_READY = true;
		`,
		'virtual:volunteer-edit-harness': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import VolunteerEditPage from '/src/routes/volunteer/[slug]/edit/+page.svelte';
			mount(VolunteerEditPage, {
				target: document.getElementById('app'),
				props: { data: window.__FIXTURE_DATA }
			});
			window.__TEST_READY = true;
		`,
		'virtual:volunteer-manage-harness': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import VolunteerManagePage from '/src/routes/volunteer/[slug]/manage/+page.svelte';
			mount(VolunteerManagePage, {
				target: document.getElementById('app'),
				props: { data: window.__FIXTURE_DATA }
			});
			window.__TEST_READY = true;
		`,
		'virtual:shared-controls-harness': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import HostOrganizationSelector from '/src/lib/components/groups/HostOrganizationSelector.svelte';
			import CoordinatePinPicker from '/src/lib/components/map/CoordinatePinPicker.svelte';
			mount(HostOrganizationSelector, {
				target: document.getElementById('ride-selector-mount'),
				props: {
					hostGroups: window.__FIXTURE_DATA.hostGroups,
					allowUnclaimedCreation: false,
					inputId: 'ride-host-group',
					label: 'Host organization'
				}
			});
			mount(CoordinatePinPicker, {
				target: document.getElementById('presence-map-mount'),
				props: {
					regionLabel: 'Group meeting point map',
					latitude: 33.4255,
					longitude: -111.94,
					searchInputId: 'presence-map-search',
					latitudeInputId: 'presence-lat',
					longitudeInputId: 'presence-lng'
				}
			});
			window.__TEST_READY = true;
		`,
		'virtual:ride-widget-harness': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import RideWidgetPage from '/src/routes/ride/widget/+page.svelte';
			mount(RideWidgetPage, {
				target: document.getElementById('app'),
				props: { data: window.__FIXTURE_DATA }
			});
			window.__TEST_READY = true;
		`,
		'virtual:merch-checkout-harness': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import MerchCheckoutPage from '/src/routes/merch/checkout/+page.svelte';
			mount(MerchCheckoutPage, {
				target: document.getElementById('app'),
				props: { data: window.__FIXTURE_DATA }
			});
			window.__TEST_READY = true;
		`,
		'virtual:toggle-callsites-harness': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import HostNotificationSettings from '/src/lib/components/volunteer/HostNotificationSettings.svelte';
			import SignaturePage from '/src/routes/admin/signature/+page.svelte';
			let notifyValue = { register: true, cancel: false };
			window.__HOST_NOTIFY_VALUE = notifyValue;
			const hostMount = document.getElementById('host-notify-mount');
			let hostInstance = null;
			const renderHost = () => {
				if (hostInstance) hostMount.innerHTML = '';
				hostInstance = mount(HostNotificationSettings, {
					target: hostMount,
					props: {
						value: notifyValue,
						onChange: (next) => {
							notifyValue = next;
							window.__HOST_NOTIFY_VALUE = next;
						}
					}
				});
			};
			renderHost();
			mount(SignaturePage, {
				target: document.getElementById('signature-mount'),
				props: { data: {} }
			});
			window.__TEST_READY = true;
		`
	};

	const viteCacheDir = mkdtempSync(join(tmpdir(), 'vite-volunteer-mobile-test-'));
	const fixtures = new Map();
	let nextFixtureId = 1;
	const registerFixture = (payload) => {
		const id = String(nextFixtureId++);
		fixtures.set(id, payload);
		return id;
	};

	/** @type {import('vite').ViteDevServer | null} */
	let vite = null;
	let manageHarnessJs = '';
	let manageHarnessCss = '';

	const virtualPlugin = {
		name: 'volunteer-test-virtual-entries',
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
	};

	const server = http.createServer(async (req, res) => {
		try {
			if (!vite) {
				res.statusCode = 503;
				res.end('Vite server initializing');
				return;
			}
			const url = new URL(req.url || '/', 'http://127.0.0.1');
			if (url.pathname === '/ride/widget/frame') {
				res.statusCode = 200;
				res.setHeader('content-type', 'text/html; charset=utf-8');
				res.end('<!doctype html><title>Widget Frame Preview</title><div>Preview</div>');
				return;
			}
			if (url.pathname === '/api/merch/quote') {
				res.statusCode = 200;
				res.setHeader('content-type', 'application/json');
				res.end(
					JSON.stringify({
						ok: true,
						quote: {
							subtotalCents: 4500,
							shippingCents: 649,
							taxCents: 0,
							donationCents: 0,
							totalCents: 5149,
							requiresAddress: true,
							printful: {
								options: [
									{
										id: 'STANDARD',
										name: 'Flat Rate (Standard)',
										rateCents: 649,
										minDeliveryDays: 4,
										maxDeliveryDays: 7
									}
								],
								selectedOptionId: 'STANDARD'
							}
						}
					})
				);
				return;
			}
			if (url.pathname.startsWith('/api/')) {
				res.statusCode = 200;
				res.setHeader('content-type', 'application/json');
				res.end(JSON.stringify({ data: {} }));
				return;
			}
			if (url.pathname === '/__test/manage-harness.js') {
				res.statusCode = 200;
				res.setHeader('content-type', 'application/javascript; charset=utf-8');
				res.end(manageHarnessJs);
				return;
			}
			if (url.pathname === '/__test/manage-harness.css') {
				res.statusCode = 200;
				res.setHeader('content-type', 'text/css; charset=utf-8');
				res.end(manageHarnessCss);
				return;
			}
			if (url.pathname === '/__test/volunteer-manage') {
				const id = url.searchParams.get('id') || '';
				const fixtureData = fixtures.get(id) || {};
				const serialized = JSON.stringify(fixtureData).replace(/</g, '\\u003c');
				res.statusCode = 200;
				res.setHeader('content-type', 'text/html; charset=utf-8');
				res.end(`<!doctype html>
<html lang="en" data-theme="3fp" data-mode="dark">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="icon" href="data:," />
	<link rel="stylesheet" href="/__test/manage-harness.css" />
</head>
<body style="margin:0">
	<div id="app"></div>
	<script>window.__FIXTURE_DATA = ${serialized};</script>
	<script type="module" src="/__test/manage-harness.js"></script>
</body>
</html>`);
				return;
			}
			if (url.pathname.startsWith('/__test/')) {
				const id = url.searchParams.get('id') || '';
				const fixtureData = fixtures.get(id) || {};
				const serialized = JSON.stringify(fixtureData).replace(/</g, '\\u003c');
				const entryMap = {
					'/__test/volunteer-new': 'virtual:volunteer-new-harness',
					'/__test/volunteer-edit': 'virtual:volunteer-edit-harness',
					'/__test/shared-controls': 'virtual:shared-controls-harness',
					'/__test/ride-widget': 'virtual:ride-widget-harness',
					'/__test/merch-checkout': 'virtual:merch-checkout-harness',
					'/__test/toggle-callsites': 'virtual:toggle-callsites-harness'
				};
				const entry = entryMap[url.pathname];
				const bodyMarkup =
					url.pathname === '/__test/shared-controls'
						? `<div id="ride-selector-mount" class="mb-6"></div><div id="presence-map-mount"></div>`
						: url.pathname === '/__test/toggle-callsites'
							? `<div id="host-notify-mount" class="mb-6"></div><div id="signature-mount"></div>`
							: `<div id="app"></div>`;

				const rawHtml = `<!doctype html>
<html lang="en" data-theme="3fp" data-mode="dark">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="icon" href="data:," />
	<style>
		.app-header {
			--header-ground: light-dark(var(--color-surface-50), var(--color-surface-950));
			background: linear-gradient(
				110deg,
				color-mix(in oklab, var(--color-primary-500) 28%, var(--header-ground)) 0%,
				color-mix(in oklab, var(--color-tertiary-500) 24%, var(--header-ground)) 52%,
				color-mix(in oklab, var(--color-secondary-500) 42%, var(--header-ground)) 100%
			);
		}
	</style>
</head>
<body style="margin:0">
	<div class="app-shell min-h-dvh">
		<header class="app-header border-b-primary-500/25 sticky top-0 z-[60] border-b">
			<div class="flex items-center justify-between gap-2 p-4 sm:gap-4">
				<div class="flex min-w-0 items-center gap-2">
					<button
						type="button"
						class="border-surface-950-50/10 text-surface-950-50 inline-flex items-center justify-center border p-2 md:hidden pointer-coarse:min-h-11 pointer-coarse:min-w-11"
						aria-label="Menu"
					>
						<span class="block h-5 w-5">≡</span>
					</button>
					<a
						href="/"
						aria-label="3 Feet Please"
						class="text-surface-950-50 flex min-w-0 items-center justify-center gap-2 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
					>
						<span class="block size-9 shrink-0 bg-primary-500/20"></span>
					</a>
				</div>
				<div class="flex shrink-0 items-center gap-2">
					<button
						type="button"
						class="border-surface-500/30 bg-surface-100-900/65 flex items-center justify-center border px-2 py-1 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
						aria-label="Open profile menu"
					>
						AR
					</button>
				</div>
			</div>
		</header>
		<main id="main-content" tabindex="-1" class="min-w-0 overflow-x-clip p-4">
			${bodyMarkup}
		</main>
	</div>
	<script>window.__FIXTURE_DATA = ${serialized};</script>
	<script type="module" src="/@id/__x00__${entry}"></script>
</body>
</html>`;

				const html = await vite.transformIndexHtml(url.pathname, rawHtml);
				res.statusCode = 200;
				res.setHeader('content-type', 'text/html; charset=utf-8');
				res.end(html);
				return;
			}

			vite.middlewares(req, res);
		} catch (err) {
			res.statusCode = 500;
			res.end(String(err?.stack || err));
		}
	});

	await new Promise((resolveListen) =>
		server.listen(0, '127.0.0.1', () => resolveListen(undefined))
	);
	const address = server.address();
	if (!address || typeof address === 'string') {
		throw new Error('Expected TCP server address');
	}

	const manageClientCacheDir = mkdtempSync(join(tmpdir(), 'vite-volunteer-manage-client-'));
	try {
		const manageBuildResult = await buildVite({
			root: ROOT_DIR,
			cacheDir: manageClientCacheDir,
			configFile: false,
			logLevel: 'error',
			resolve: {
				alias: {
					'#lib': resolve(ROOT_DIR, 'src/lib')
				}
			},
			plugins: [virtualPlugin, svelte({ preprocess: vitePreprocess() }), tailwindcss()],
			build: {
				write: false,
				minify: false,
				cssCodeSplit: false,
				rollupOptions: {
					input: 'virtual:volunteer-manage-harness',
					output: {
						codeSplitting: false,
						entryFileNames: 'manage-harness.js',
						assetFileNames: 'manage-harness.[ext]'
					}
				}
			}
		});
		const outputs = Array.isArray(manageBuildResult)
			? manageBuildResult[0].output
			: 'output' in manageBuildResult
				? manageBuildResult.output
				: [];
		for (const item of outputs) {
			if (item.type === 'chunk' && item.fileName === 'manage-harness.js') {
				manageHarnessJs = item.code;
			} else if (item.type === 'asset' && item.fileName === 'manage-harness.css') {
				manageHarnessCss =
					typeof item.source === 'string' ? item.source : Buffer.from(item.source).toString('utf8');
			}
		}
		if (!manageHarnessJs || !manageHarnessCss) {
			throw new Error('Expected in-memory manage-harness.js and manage-harness.css outputs');
		}
	} finally {
		rmSync(manageClientCacheDir, { recursive: true, force: true });
	}

	vite = await createViteServer({
		root: ROOT_DIR,
		configFile: false,
		appType: 'custom',
		cacheDir: viteCacheDir,
		logLevel: 'error',
		resolve: {
			alias: {
				'#lib': resolve(ROOT_DIR, 'src/lib')
			}
		},
		optimizeDeps: {
			entries: [
				'src/routes/volunteer/new/+page.svelte',
				'src/routes/volunteer/[slug]/edit/+page.svelte',
				'src/routes/ride/widget/+page.svelte',
				'src/routes/merch/checkout/+page.svelte',
				'src/lib/components/groups/HostOrganizationSelector.svelte',
				'src/lib/components/map/CoordinatePinPicker.svelte'
			],
			include: ['leaflet', 'leaflet.markercluster', 'marked', 'sanitize-html']
		},
		plugins: [virtualPlugin, svelte({ preprocess: vitePreprocess() }), tailwindcss()],
		server: { middlewareMode: true, hmr: { server }, watch: null }
	});

	sharedHarness = {
		vite,
		origin: `http://127.0.0.1:${address.port}`,
		registerFixture,
		async close() {
			await vite?.close();
			await new Promise((resolveClose) => server.close(resolveClose));
			rmSync(viteCacheDir, { recursive: true, force: true });
		}
	};
});

after(async () => {
	if (sharedHarness) {
		await sharedHarness.close();
		sharedHarness = null;
	}
});

test('form-utils normalizes reminder confirmation blocks deterministically at read time', () => {
	const rawBody = 'Hi {{volunteer_name}},\n\nSee you soon!\n\n{{shift_summary}}';

	const normalizedReminder = mapEmailRecordToFormDetails({
		id: 'email-1',
		email_type: 'reminder',
		require_confirmation: true,
		subject: 'Upcoming shift',
		body: rawBody
	});
	assert.ok(
		normalizedReminder.body.includes(CONFIRMATION_TOKEN),
		'expected reminder with requireConfirmation=true to include {{shift_confirmation_block}}'
	);

	const alreadyPresent = mapEmailRecordToFormDetails({
		id: 'email-2',
		email_type: 'reminder',
		require_confirmation: true,
		subject: 'Upcoming shift',
		body: normalizedReminder.body
	});
	assert.equal(
		alreadyPresent.body,
		normalizedReminder.body,
		'expected normalization to be idempotent when token is already present'
	);

	const unconfirmedReminder = mapEmailRecordToFormDetails({
		id: 'email-3',
		email_type: 'reminder',
		require_confirmation: false,
		subject: 'Upcoming shift',
		body: rawBody
	});
	assert.equal(unconfirmedReminder.body, rawBody);

	const thankYouMessage = mapEmailRecordToFormDetails({
		id: 'email-4',
		email_type: 'thankyou',
		require_confirmation: true,
		subject: 'Thank you!',
		body: rawBody
	});
	assert.equal(thankYouMessage.body, rawBody);

	const stripped = removeConfirmationBlock(normalizedReminder.body);
	assert.ok(!stripped.includes(CONFIRMATION_TOKEN));
	assert.equal(ensureConfirmationBlock(stripped), normalizedReminder.body);
	assert.equal(
		normalizeConfirmationEmailBody(rawBody, { emailType: 'reminder', requireConfirmation: true }),
		normalizedReminder.body
	);
});

test('volunteer form, host organization selector, and coordinate pin picker follow Lane Lines square edges', () => {
	for (const relativePath of LANE_LINES_FILES) {
		const source = readFileSync(resolve(ROOT_DIR, relativePath), 'utf8');
		assert.ok(
			!/\brounded(?:-[a-z0-9[\]]+)?\b/.test(source),
			`expected zero rounded-* classes in ${relativePath}`
		);
		assert.ok(
			!source.includes('backdrop-blur'),
			`expected zero backdrop-blur classes in ${relativePath}`
		);
	}
});

test('SSR rendering /volunteer/[slug]/edit with missing confirmation token schedules zero timers and performs zero relative fetches', async () => {
	const { render } = await sharedHarness.vite.ssrLoadModule('svelte/server');
	const { default: VolunteerEditPage } = await sharedHarness.vite.ssrLoadModule(
		'/src/routes/volunteer/[slug]/edit/+page.svelte'
	);

	const fixture = buildVolunteerEditFixture({ missingConfirmationToken: true });

	const originalSetTimeout = globalThis.setTimeout;
	const originalSetInterval = globalThis.setInterval;
	const originalFetch = globalThis.fetch;

	let scheduledTimers = 0;
	let fetchCalls = 0;

	const g = /** @type {any} */ (globalThis);
	g.setTimeout = /** @param {any[]} args */ (...args) => {
		scheduledTimers += 1;
		return /** @type {any} */ (originalSetTimeout)(...args);
	};
	g.setInterval = /** @param {any[]} args */ (...args) => {
		scheduledTimers += 1;
		return /** @type {any} */ (originalSetInterval)(...args);
	};
	g.fetch = /** @param {any} input @param {any} [init] */ async (input, init) => {
		fetchCalls += 1;
		if (typeof input === 'string' && input.startsWith('/')) {
			const err = Object.assign(
				new Error(`Cannot use relative URL (${input}) with global fetch during SSR`),
				{ code: 'fetch_relative_url' }
			);
			throw err;
		}
		return originalFetch(input, init);
	};

	let rendered;
	try {
		rendered = render(VolunteerEditPage, { props: { data: fixture } });
	} finally {
		globalThis.setTimeout = originalSetTimeout;
		globalThis.setInterval = originalSetInterval;
	}

	try {
		assert.equal(scheduledTimers, 0, 'expected zero timers scheduled during SSR render');
		assert.equal(fetchCalls, 0, 'expected zero fetch calls during SSR render');
		assert.ok(
			rendered.body.includes(CONFIRMATION_TOKEN),
			'expected SSR output to contain normalized {{shift_confirmation_block}}'
		);

		await new Promise((resolveWait) => originalSetTimeout(resolveWait, 700));
		assert.equal(
			fetchCalls,
			0,
			'expected zero delayed autosave fetch calls after 600ms debounce window'
		);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test('375x667 mobile layout, listbox stacking, sticky chrome budget, and >=16px/44px inputs pass on /volunteer/new and /volunteer/[slug]/edit', async (t) => {
	const browser = await launchChromiumOrSkip(t);
	if (!browser) return;

	const screenshotDir = process.env.SAVE_VOLUNTEER_SCREENSHOTS || '';
	if (screenshotDir) {
		mkdirSync(screenshotDir, { recursive: true });
	}

	try {
		const navigateReady = async (context, currentPage, url) => {
			let page = currentPage;
			let lastError = null;
			for (let attempt = 0; attempt < 3; attempt += 1) {
				if (!page || page.isClosed()) {
					page = await context.newPage();
				}
				let sawOutdatedOptimizeDep = false;
				const onResponse = (res) => {
					if (res.status() === 504) {
						sawOutdatedOptimizeDep = true;
					}
				};
				page.on('response', onResponse);
				try {
					for (let navAttempt = 0; navAttempt < 3; navAttempt += 1) {
						sawOutdatedOptimizeDep = false;
						await page.goto(url, { waitUntil: 'networkidle' });
						if (sawOutdatedOptimizeDep) {
							await sharedHarness.vite.waitForRequestsIdle?.();
							continue;
						}
						await page.waitForFunction(() => window.__TEST_READY === true, null, {
							timeout: 15_000
						});
						page.off('response', onResponse);
						return page;
					}
					await page.waitForFunction(() => window.__TEST_READY === true, null, {
						timeout: 15_000
					});
					page.off('response', onResponse);
					return page;
				} catch (err) {
					lastError = err;
					page.off('response', onResponse);
					await page.close().catch(() => {});
					page = null;
				}
			}
			throw lastError;
		};

		const mobileContext = await browser.newContext({
			viewport: { width: 375, height: 667 },
			hasTouch: true,
			isMobile: true
		});

		// ── 1. /volunteer/new at 375x667 ──
		const newFixtureId = sharedHarness.registerFixture(buildVolunteerNewFixture());
		let mobilePage = await navigateReady(
			mobileContext,
			null,
			`${sharedHarness.origin}/__test/volunteer-new?id=${newFixtureId}`
		);
		const newPage = mobilePage;

		// Expand optional sections & role advanced settings so every input is rendered and visible
		await newPage.evaluate(() => {
			document.querySelectorAll('details').forEach((details) => {
				details.open = true;
			});
		});
		if ((await newPage.locator('button:has-text("Advanced")').count()) === 0) {
			await newPage.getByRole('button', { name: 'Add role' }).click();
		}
		await newPage.locator('button:has-text("Advanced")').first().click();

		// Open HostOrganizationSelector listbox and verify 60 options, stacked badges, 0 truncated names, and zero action-bar overlap
		const hostInput = newPage.locator('#volunteer-host-organization');
		await hostInput.scrollIntoViewIfNeeded();
		await hostInput.click();
		const listbox = newPage.locator('#volunteer-host-organization-listbox');
		await listbox.waitFor({ state: 'visible' });

		if (screenshotDir) {
			await newPage.screenshot({
				path: resolve(screenshotDir, 'volunteer-new-host-listbox-375x667.png')
			});
		}

		const listboxAudit = await newPage.evaluate(() => {
			const lb = document.getElementById('volunteer-host-organization-listbox');
			const actionBar = document.getElementById('volunteer-form-action-bar');
			const header = document.querySelector('.app-header');
			if (!lb || !actionBar || !header) {
				throw new Error('Missing listbox, action bar, or header element');
			}
			const lbRect = lb.getBoundingClientRect();
			const actionRect = actionBar.getBoundingClientRect();
			const headerRect = header.getBoundingClientRect();
			const options = Array.from(lb.querySelectorAll('[role="option"]'));

			let truncatedNames = 0;
			let unstackedBadges = 0;
			let multilineNames = 0;

			for (const opt of options) {
				const nameEl = opt.querySelector(
					':scope > div:first-child > div:first-child > span:first-child'
				);
				const badgeRow = opt.querySelector(':scope > div:nth-child(2)');
				if (!nameEl || !badgeRow) continue;

				if (nameEl.scrollWidth > nameEl.clientWidth + 1) {
					truncatedNames += 1;
				}
				const nameRect = nameEl.getBoundingClientRect();
				const badgeRect = badgeRow.getBoundingClientRect();
				if (nameRect.height > 28) {
					multilineNames += 1;
				}
				if (badgeRect.top < nameRect.bottom - 1.5) {
					unstackedBadges += 1;
				}
			}

			return {
				optionCount: options.length,
				truncatedNames,
				unstackedBadges,
				multilineNames,
				overlapsActionBar: lbRect.bottom > actionRect.top + 0.5 && lbRect.top < actionRect.bottom,
				overlapsHeader: lbRect.top < headerRect.bottom - 0.5 && lbRect.bottom > headerRect.top,
				lbBottom: lbRect.bottom,
				actionTop: actionRect.top
			};
		});

		assert.equal(listboxAudit.optionCount, 60, 'expected 60 visible host organization options');
		assert.equal(listboxAudit.truncatedNames, 0, 'expected 0 truncated club names out of 60');
		assert.equal(
			listboxAudit.unstackedBadges,
			0,
			'expected all 60 options to stack badges below club names on mobile'
		);
		assert.ok(
			listboxAudit.multilineNames > 0,
			'expected long cycling club names to wrap onto multiple lines'
		);
		assert.equal(
			listboxAudit.overlapsActionBar,
			false,
			`expected listbox (${listboxAudit.lbBottom}px) not to overlap #volunteer-form-action-bar (${listboxAudit.actionTop}px)`
		);
		assert.equal(listboxAudit.overlapsHeader, false, 'expected listbox not to overlap .app-header');

		// Select an external group so the sponsorship note textarea is rendered for input metrics
		await newPage.locator('#volunteer-host-organization-listbox [role="option"]').nth(4).click();
		await newPage.locator('#volunteer-host-organization-sponsorship-note').waitFor({
			state: 'visible'
		});

		if (screenshotDir) {
			await newPage.locator('#volunteer-location-latitude').scrollIntoViewIfNeeded();
			await newPage.waitForTimeout(150);
			await newPage.screenshot({
				path: resolve(screenshotDir, 'volunteer-new-schedule-map-375x667.png')
			});
		}

		const collectMobileMetrics = async (page) =>
			page.evaluate(() => {
				const viewportWidth = window.innerWidth;
				const viewportHeight = window.innerHeight;
				const docScrollWidth = document.documentElement.scrollWidth;

				const header = document.querySelector('.app-header');
				const actionBar = document.getElementById('volunteer-form-action-bar');
				if (!header || !actionBar) {
					throw new Error('Missing header or action bar element');
				}
				const headerRect = header.getBoundingClientRect();
				const actionRect = actionBar.getBoundingClientRect();
				const statusNote = document.getElementById('volunteer-form-status-note');
				const statusStyle = statusNote ? getComputedStyle(statusNote) : null;

				const clippedControls = [];
				const controlSelector =
					'#main-content input, #main-content select, #main-content textarea, #main-content button, #main-content [role="switch"], #main-content .leaflet-container';
				for (const el of document.querySelectorAll(controlSelector)) {
					const style = getComputedStyle(el);
					if (style.display === 'none' || style.visibility === 'hidden') continue;
					const rect = el.getBoundingClientRect();
					if (rect.width === 0 && rect.height === 0) continue;
					if (rect.left < -0.5 || rect.right > viewportWidth + 0.5) {
						clippedControls.push({
							tag: el.tagName,
							id: el.id || null,
							text: (el.textContent || '').trim().slice(0, 40),
							left: Math.round(rect.left * 10) / 10,
							right: Math.round(rect.right * 10) / 10
						});
					}
				}

				const undersizedInputs = [];
				const fieldSelector =
					'#main-content input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"]), #main-content select, #main-content textarea';
				let checkedInputCount = 0;
				for (const el of document.querySelectorAll(fieldSelector)) {
					const style = getComputedStyle(el);
					if (style.display === 'none' || style.visibility === 'hidden') continue;
					const rect = el.getBoundingClientRect();
					if (rect.width === 0 && rect.height === 0) continue;
					checkedInputCount += 1;
					const fontSize = parseFloat(style.fontSize);
					if (fontSize < 16 || rect.height < 43.5) {
						undersizedInputs.push({
							tag: el.tagName,
							id: el.id || null,
							fontSize,
							height: Math.round(rect.height * 10) / 10
						});
					}
				}

				return {
					viewportWidth,
					viewportHeight,
					docScrollWidth,
					stickyCoverageRatio: (headerRect.height + actionRect.height) / viewportHeight,
					headerHeight: headerRect.height,
					actionBarHeight: actionRect.height,
					statusNotePosition: statusStyle?.position ?? null,
					statusNoteDisplay: statusStyle?.display ?? null,
					clippedControls,
					checkedInputCount,
					undersizedInputs
				};
			});

		const newMetrics = await collectMobileMetrics(newPage);
		assert.ok(
			newMetrics.docScrollWidth <= 375,
			`expected document scrollWidth <= 375 on /volunteer/new, got ${newMetrics.docScrollWidth}`
		);
		assert.deepEqual(
			newMetrics.clippedControls,
			[],
			`expected zero horizontally clipped controls on /volunteer/new`
		);
		assert.ok(
			newMetrics.stickyCoverageRatio < 0.25,
			`expected sticky chrome < 25% on /volunteer/new, got ${(newMetrics.stickyCoverageRatio * 100).toFixed(1)}% (${newMetrics.headerHeight} + ${newMetrics.actionBarHeight}px)`
		);
		assert.equal(newMetrics.statusNotePosition, 'static');
		assert.notEqual(newMetrics.statusNoteDisplay, 'none');
		assert.deepEqual(
			newMetrics.undersizedInputs,
			[],
			'expected all mobile inputs/selects/textareas on /volunteer/new to have >=16px font-size and >=44px height'
		);

		// ── 2. /volunteer/[slug]/edit at 375x667 ──
		const editFixtureId = sharedHarness.registerFixture(
			buildVolunteerEditFixture({ missingConfirmationToken: true })
		);
		mobilePage = await navigateReady(
			mobileContext,
			mobilePage,
			`${sharedHarness.origin}/__test/volunteer-edit?id=${editFixtureId}`
		);
		const editPage = mobilePage;

		await editPage.evaluate(() => {
			document.querySelectorAll('details').forEach((details) => {
				details.open = true;
			});
		});
		await editPage.locator('button:has-text("Advanced")').first().click();

		// Explicitly verify all 10 target inputs across HostOrganizationSelector (2), CoordinatePinPicker (3), and RolesStep (5)
		await editPage.locator('#volunteer-host-organization').click();
		await editPage.locator('#volunteer-host-organization-listbox [role="option"]').nth(4).click();
		await editPage.locator('#volunteer-host-organization-sponsorship-note').waitFor({
			state: 'visible'
		});

		const tenTargetIds = [
			'volunteer-host-organization',
			'volunteer-host-organization-sponsorship-note',
			'volunteer-location-map-search',
			'volunteer-location-latitude',
			'volunteer-location-longitude',
			'type-opp-marshal-1',
			'start-shift-marshal-1',
			'end-shift-marshal-1',
			'cap-shift-marshal-1',
			'notes-shift-marshal-1'
		];

		const targetInputAudit = await editPage.evaluate((ids) => {
			return ids.map((id) => {
				const el = document.getElementById(id);
				if (!el) return { id, missing: true, fontSize: 0, height: 0, right: 0 };
				const style = getComputedStyle(el);
				const rect = el.getBoundingClientRect();
				return {
					id,
					missing: false,
					fontSize: parseFloat(style.fontSize),
					height: rect.height,
					right: rect.right
				};
			});
		}, tenTargetIds);

		for (const item of targetInputAudit) {
			assert.equal(item.missing, false, `expected #${item.id} to exist on /volunteer/[slug]/edit`);
			assert.ok(
				item.fontSize >= 16,
				`expected #${item.id} fontSize >= 16px at 375x667, got ${item.fontSize}px`
			);
			assert.ok(
				item.height >= 43.5,
				`expected #${item.id} height >= 44px on coarse pointer, got ${item.height}px`
			);
			assert.ok(
				item.right <= 375.5,
				`expected #${item.id} right edge <= 375px, got ${item.right}px`
			);
		}

		const editMetrics = await collectMobileMetrics(editPage);
		assert.ok(
			editMetrics.docScrollWidth <= 375,
			`expected document scrollWidth <= 375 on /volunteer/[slug]/edit, got ${editMetrics.docScrollWidth}`
		);
		assert.deepEqual(
			editMetrics.clippedControls,
			[],
			'expected zero horizontally clipped controls on /volunteer/[slug]/edit'
		);
		assert.ok(
			editMetrics.stickyCoverageRatio < 0.25,
			`expected sticky chrome < 25% on /volunteer/[slug]/edit, got ${(editMetrics.stickyCoverageRatio * 100).toFixed(1)}%`
		);
		assert.deepEqual(
			editMetrics.undersizedInputs,
			[],
			'expected all mobile inputs/selects/textareas on /volunteer/[slug]/edit to have >=16px font-size and >=44px height'
		);

		if (screenshotDir) {
			await editPage.locator('#title-opp-marshal-1').scrollIntoViewIfNeeded();
			await editPage.waitForTimeout(150);
			await editPage.screenshot({
				path: resolve(screenshotDir, 'volunteer-edit-roles-actionbar-375x667.png')
			});
		}

		// Verify CommunicationsStep confirmation Toggle still adds/removes {{shift_confirmation_block}} interactively
		const emailBody = editPage.locator('#email-body-email-reminder-1');
		assert.ok((await emailBody.inputValue()).includes(CONFIRMATION_TOKEN));
		const confirmToggle = editPage.locator(
			'label:has(input[name="email-confirm-toggle-email-reminder-1"])'
		);
		await confirmToggle.scrollIntoViewIfNeeded();
		await confirmToggle.click();
		assert.ok(
			!(await emailBody.inputValue()).includes(CONFIRMATION_TOKEN),
			'expected toggling confirmation off to remove {{shift_confirmation_block}}'
		);
		await confirmToggle.click();
		assert.ok(
			(await emailBody.inputValue()).includes(CONFIRMATION_TOKEN),
			'expected toggling confirmation back on to append {{shift_confirmation_block}}'
		);

		// ── 3. Shared RideEditor & Presence map consumer check at 375x667 ──
		mobilePage = await navigateReady(
			mobileContext,
			mobilePage,
			`${sharedHarness.origin}/__test/shared-controls?id=${newFixtureId}`
		);
		const sharedPage = mobilePage;
		await sharedPage.locator('#ride-host-group').click();
		await sharedPage.locator('#ride-host-group-listbox').waitFor({ state: 'visible' });

		const sharedAudit = await sharedPage.evaluate(() => {
			const unclaimedAction = document.getElementById('ride-host-group-listbox-create-unclaimed');
			const ids = ['ride-host-group', 'presence-map-search', 'presence-lat', 'presence-lng'];
			return {
				hasUnclaimedAction: Boolean(unclaimedAction),
				docScrollWidth: document.documentElement.scrollWidth,
				fields: ids.map((id) => {
					const el = document.getElementById(id);
					if (!el) throw new Error(`Missing #${id}`);
					const rect = el.getBoundingClientRect();
					return {
						id,
						fontSize: parseFloat(getComputedStyle(el).fontSize),
						height: rect.height,
						right: rect.right
					};
				})
			};
		});
		assert.equal(
			sharedAudit.hasUnclaimedAction,
			false,
			'expected RideEditor allowUnclaimedCreation=false to omit inline group creation option'
		);
		assert.ok(sharedAudit.docScrollWidth <= 375);
		for (const field of sharedAudit.fields) {
			assert.ok(field.fontSize >= 16);
			assert.ok(field.height >= 43.5);
			assert.ok(field.right <= 375.5);
		}

		await mobileContext.close();

		// ── 4. Desktop 1280x800 check: compact sm:text-sm & horizontal option badges preserved ──
		const desktopContext = await browser.newContext({
			viewport: { width: 1280, height: 800 }
		});
		const desktopPage = await navigateReady(
			desktopContext,
			null,
			`${sharedHarness.origin}/__test/volunteer-edit?id=${editFixtureId}`
		);
		await desktopPage.locator('#volunteer-host-organization').click();
		await desktopPage.locator('#volunteer-host-organization-listbox').waitFor({ state: 'visible' });

		const desktopAudit = await desktopPage.evaluate(() => {
			const firstOption = document.querySelector(
				'#volunteer-host-organization-listbox [role="option"]'
			);
			const roleSelect = document.getElementById('type-opp-marshal-1');
			const latInput = document.getElementById('volunteer-location-latitude');
			if (!firstOption || !roleSelect || !latInput) {
				throw new Error('Missing desktop option or control elements');
			}
			const textCol = firstOption.querySelector(':scope > div:first-child');
			const badgeCol = firstOption.querySelector(':scope > div:nth-child(2)');
			if (!textCol || !badgeCol) {
				throw new Error('Missing option child columns');
			}
			const roleSelectSize = parseFloat(getComputedStyle(roleSelect).fontSize);
			const latSize = parseFloat(getComputedStyle(latInput).fontSize);
			return {
				badgeRightOfText:
					badgeCol.getBoundingClientRect().left >= textCol.getBoundingClientRect().right - 2,
				roleSelectSize,
				latSize
			};
		});
		assert.equal(
			desktopAudit.badgeRightOfText,
			true,
			'expected desktop HostOrganizationSelector options to keep badges aligned to the right'
		);
		assert.ok(
			desktopAudit.roleSelectSize < 16 && desktopAudit.latSize < 16,
			'expected desktop sm:text-sm controls to preserve compact <16px typography'
		);

		const organizationInput = desktopPage.locator('#volunteer-host-organization');
		const organizationToggle = desktopPage.getByRole('button', {
			name: 'Toggle organization directory'
		});
		const organizationListbox = desktopPage.locator('#volunteer-host-organization-listbox');
		await organizationInput.press('Tab');
		assert.equal(
			await organizationToggle.evaluate((node) => node === document.activeElement),
			true
		);
		await organizationToggle.press('Enter');
		await organizationListbox.waitFor({ state: 'visible' });
		assert.equal(await organizationInput.evaluate((node) => node === document.activeElement), true);
		const firstOption = await organizationInput.getAttribute('aria-activedescendant');
		await organizationInput.press('ArrowDown');
		assert.notEqual(await organizationInput.getAttribute('aria-activedescendant'), firstOption);
		await organizationListbox.getByRole('option').first().click();
		await organizationListbox.waitFor({ state: 'hidden' });
		assert.equal(await organizationInput.evaluate((node) => node === document.activeElement), true);

		await desktopContext.close();
	} finally {
		await browser.close();
	}
});

test('Volunteer manage Communications tab preserves inactive-email filtering, aborts deferred AI generation on partial send, and skips earlier recipients across reload after scheduled history-write failure', async (t) => {
	assert.ok(sharedHarness, 'expected shared Vite harness to be initialized');

	const browser = await launchChromiumOrSkip(t);
	if (!browser) return;

	try {
		const editFixture = buildVolunteerEditFixture();
		const reloadReminderId = '11111111-1111-4111-8111-111111111111';
		const aliceSignupId = '22222222-2222-4222-8222-222222222221';
		const bobSignupId = '22222222-2222-4222-8222-222222222222';
		const manageFixture = {
			event: {
				...editFixture.event,
				id: '33333333-3333-4333-8333-333333333333',
				status: 'published',
				register_notifications: true,
				cancel_notifications: true
			},
			opportunities: editFixture.opportunities,
			signups: [
				{
					id: aliceSignupId,
					event_id: '33333333-3333-4333-8333-333333333333',
					opportunity_id: 'opp-marshal-1',
					volunteer_name: 'Alice Cyclist',
					volunteer_email: 'alice@example.org',
					volunteer_phone: '480-555-0101'
				},
				{
					id: bobSignupId,
					event_id: '33333333-3333-4333-8333-333333333333',
					opportunity_id: 'opp-marshal-1',
					volunteer_name: 'Bob Marshal',
					volunteer_email: 'bob@example.org',
					volunteer_phone: '480-555-0102'
				}
			],
			signupShifts: [
				{
					id: 'assign-alice',
					signup_id: aliceSignupId,
					shift_id: 'shift-marshal-1',
					status: 'approved',
					revision: 1
				},
				{
					id: 'assign-bob',
					signup_id: bobSignupId,
					shift_id: 'shift-marshal-1',
					status: 'approved',
					revision: 1
				}
			],
			signupResponses: [],
			customQuestions: editFixture.customQuestions,
			eventEmails: [
				...editFixture.eventEmails,
				{
					id: reloadReminderId,
					event_id: '33333333-3333-4333-8333-333333333333',
					email_type: 'reminder',
					is_active: true,
					send_offset_minutes: 720,
					subject: 'Reload safety reminder',
					body: 'Check brakes before rollout.',
					last_sent_at: null
				},
				{
					id: '22222222-2222-4222-8222-222222222222',
					event_id: '33333333-3333-4333-8333-333333333333',
					email_type: 'reminder',
					is_active: true,
					send_offset_minutes: 360,
					subject: 'Ambiguous second-tab reminder',
					body: 'Verify route marshals before launch.',
					last_sent_at: null
				},
				{
					id: 'email-inactive-snake',
					event_id: '33333333-3333-4333-8333-333333333333',
					email_type: 'custom',
					is_active: false,
					send_offset_minutes: 0,
					subject: 'Hidden inactive snake_case row',
					body: 'Must not show in Scheduled Emails',
					last_sent_at: null
				},
				{
					id: 'email-inactive-camel',
					event_id: '33333333-3333-4333-8333-333333333333',
					emailType: 'custom',
					isActive: false,
					sendOffsetMinutes: 0,
					subject: 'Hidden inactive camelCase row',
					body: 'Must not show in Scheduled Emails',
					lastSentAt: null
				}
			],
			profiles: [],
			eventHosts: [],
			groupOwners: [],
			hostGroup: { id: 'group-1', name: 'Tempe Bike Crew', slug: 'tempe-bike-crew' },
			organizerEmail: 'organizer@3fp.org',
			session: { user: editFixture.currentUser },
			user: editFixture.currentUser
		};
		const manageFixtureId = sharedHarness.registerFixture(manageFixture);

		const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
		const page = await context.newPage();

		/** @type {Array<{ to: string, subject: string, tags?: any[] }>} */
		const deliveredEmails = [];
		/** @type {Set<string>} */
		const serverDeliveredScheduledKeys = new Set();
		/** @type {any[]} */
		const createdHistoryRows = [];
		/** @type {Array<{ id: string, payload: any }>} */
		const updatedHistoryRows = [];
		let failSecondRecipientMessage = 'Upstream SMTP rate limit on bob@example.org';
		let failScheduledHistoryUpdate = false;
		let aiRequestAborted = false;
		/** @type {(body: Record<string, any>) => Promise<void>} */
		let fulfillDeferredAi = async () => {};
		/** @type {() => void} */
		let notifyAiStarted = () => {};
		const aiStartedPromise = new Promise((resolve) => {
			notifyAiStarted = () => resolve(true);
		});

		page.on('requestfailed', (request) => {
			if (request.url().includes('/api/ai/volunteer-event-writer')) {
				aiRequestAborted = true;
			}
		});

		await page.route('**/api/ai/volunteer-event-writer', async (route) => {
			notifyAiStarted();
			await new Promise((resolve) => {
				fulfillDeferredAi = async (responsePayload) => {
					try {
						await route.fulfill({
							status: 200,
							contentType: 'application/json',
							body: JSON.stringify(responsePayload)
						});
					} catch {
						// Expected when browser AbortController aborts the in-flight AI request.
					}
					resolve(true);
				};
			});
		});

		await context.route('**/api/v1/email', async (route) => {
			const payload = JSON.parse(route.request().postData() || '{}');
			const templateTag = payload.tags?.find(
				(/** @type {any} */ tag) => tag.Name === 'volunteer_email_template_id'
			)?.Value;
			const signupTag = payload.tags?.find(
				(/** @type {any} */ tag) => tag.Name === 'volunteer_signup_id'
			)?.Value;
			const deliveryKey = templateTag && signupTag ? `${templateTag}:${signupTag}` : '';
			if (templateTag === '22222222-2222-4222-8222-222222222222') {
				await route.fulfill({
					status: 409,
					contentType: 'application/json',
					body: JSON.stringify({
						error:
							'Prior email delivery outcome for this recipient could not be confirmed; automatic resend is blocked to prevent duplicate email.',
						code: 'DELIVERY_OUTCOME_AMBIGUOUS'
					})
				});
				return;
			}
			if (deliveryKey && serverDeliveredScheduledKeys.has(deliveryKey)) {
				await route.fulfill({
					status: 200,
					contentType: 'application/json',
					body: JSON.stringify({ ok: true, alreadyDelivered: true })
				});
				return;
			}
			if (payload.to === 'bob@example.org' && failSecondRecipientMessage) {
				await route.fulfill({
					status: 502,
					contentType: 'application/json',
					body: JSON.stringify({ error: failSecondRecipientMessage })
				});
				return;
			}
			if (deliveryKey) {
				serverDeliveredScheduledKeys.add(deliveryKey);
			}
			deliveredEmails.push({
				to: payload.to,
				subject: payload.subject,
				tags: payload.tags
			});
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ ok: true })
			});
		});

		await context.route('**/api/v1/volunteer-event-emails**', async (route) => {
			const method = route.request().method();
			const reqUrl = new URL(route.request().url());
			const pathParts = reqUrl.pathname.split('/').filter(Boolean);
			const targetId = decodeURIComponent(pathParts[pathParts.length - 1] || '');
			const payload = JSON.parse(route.request().postData() || '{}');
			if (method === 'POST') {
				const row = { id: `created-history-${createdHistoryRows.length + 1}`, ...payload };
				createdHistoryRows.push(row);
				manageFixture.eventEmails = [row, ...manageFixture.eventEmails];
				await route.fulfill({
					status: 201,
					contentType: 'application/json',
					body: JSON.stringify({ data: row })
				});
				return;
			}
			if (method === 'PUT' && failScheduledHistoryUpdate) {
				await route.fulfill({
					status: 500,
					contentType: 'application/json',
					body: JSON.stringify({ error: 'Database write timeout updating last_sent_at' })
				});
				return;
			}
			updatedHistoryRows.push({ id: targetId, payload });
			manageFixture.eventEmails = manageFixture.eventEmails.map((row) =>
				String(row.id) === targetId ? { ...row, ...payload } : row
			);
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					data: { id: targetId || 'email-reminder-1', ...payload }
				})
			});
		});

		await page.goto(`${sharedHarness.origin}/__test/volunteer-manage?id=${manageFixtureId}`, {
			waitUntil: 'load'
		});
		await page.waitForFunction(() => window.__TEST_READY === true);

		// Open Communications tab
		await page.getByRole('button', { name: 'Communications' }).click();
		await page.locator('#immediate-email-subject').waitFor({ state: 'visible' });

		// 1. Verify inactive-email filtering preserves active reminders and hides inactive rows
		assert.equal(await page.locator('#email-card-email-reminder-1').count(), 1);
		assert.equal(await page.locator(`#email-card-${reloadReminderId}`).count(), 1);
		assert.equal(await page.locator('#email-card-email-inactive-snake').count(), 0);
		assert.equal(await page.locator('#email-card-email-inactive-camel').count(), 0);

		// 2. Deferred AI generation + immediate partial delivery:
		//    Start AI generation (left pending), populate draft, click Send email now -> Alice succeeds, Bob fails.
		//    Pending AI request must be aborted/invalidated so late resolution cannot repopulate the cleared composer.
		await page.getByRole('button', { name: 'Compose with AI' }).first().click();
		const immediateAiPrompt = page.locator('#immediate-email-ai-prompt');
		await immediateAiPrompt.waitFor({ state: 'visible' });
		await immediateAiPrompt.fill('Draft urgent hydration station relocation notice');
		await page.getByRole('button', { name: 'Generate email' }).first().click();
		await page.getByRole('button', { name: 'Composing…' }).first().waitFor({ state: 'visible' });
		await aiStartedPromise;

		await page.locator('#immediate-email-subject').fill('Hydration tent moved north');
		await page.locator('#immediate-email-body').fill('Meet at the North Promenade canopy.');

		/**
		 * @param {import('playwright').Page} targetPage
		 * @param {string} confirmLabel
		 */
		const confirmBroadcastDialog = async (targetPage, confirmLabel) => {
			await targetPage.waitForFunction(() =>
				Boolean(document.querySelector('dialog.confirm-dialog[open]'))
			);
			await targetPage
				.locator('dialog.confirm-dialog[open] button', { hasText: confirmLabel })
				.click();
		};

		const immediateSendButton = page.getByRole('button', { name: 'Send email now' }).first();
		await immediateSendButton.click();
		await confirmBroadcastDialog(page, 'Send email');

		await page
			.locator('p:not(.sr-only)', { hasText: 'Email sent to 1 volunteer.' })
			.waitFor({ state: 'visible' });
		await page.getByText(failSecondRecipientMessage).waitFor({ state: 'visible' });
		await page
			.getByText(/Some recipients already received this email\./)
			.waitFor({ state: 'visible' });

		// Settle the deferred AI response after partial send cleared the composer
		await fulfillDeferredAi({
			draft: {
				subject: 'Late AI repopulated subject',
				body: 'Late AI repopulated body'
			}
		});
		await page.waitForTimeout(80);

		assert.equal(aiRequestAborted, true, 'pending AI fetch was aborted when partial send cleared');
		assert.deepEqual(
			deliveredEmails.map(({ to, subject }) => ({ to, subject })),
			[{ to: 'alice@example.org', subject: 'Hydration tent moved north' }]
		);
		assert.equal(createdHistoryRows.length, 1);
		assert.equal(createdHistoryRows[0].is_active, false);
		assert.equal(
			await page.locator('#immediate-email-subject').inputValue(),
			'',
			'late AI generation must not repopulate cleared immediate subject'
		);
		assert.equal(
			await page.locator('#immediate-email-body').inputValue(),
			'',
			'late AI generation must not repopulate cleared immediate body'
		);
		await immediateAiPrompt.waitFor({ state: 'hidden' });
		assert.equal(
			await immediateAiPrompt.count(),
			0,
			'AI composer drawer closes on partial delivery'
		);
		// Partial-delivery feedback remains intact after late AI settlement
		await page
			.locator('p:not(.sr-only)', { hasText: 'Email sent to 1 volunteer.' })
			.waitFor({ state: 'visible' });

		// Reopen immediate AI composer to confirm prompt + loading state were reset
		await page.getByRole('button', { name: 'Compose with AI' }).first().click();
		assert.equal(await page.locator('#immediate-email-ai-prompt').inputValue(), '');
		await page.getByRole('button', { name: 'Close composer' }).first().click();

		// Sent History records the broadcast without leaking inactive custom record into Scheduled Emails
		assert.equal(await page.getByText('Sent History').count(), 1);
		assert.equal(await page.locator('[id^="email-card-created-history-"]').count(), 0);

		// Clicking "Send email now" again does NOT resend to Alice because the sent draft was cleared
		await immediateSendButton.click();
		await page.getByText('Subject is required before sending.').waitFor({ state: 'visible' });
		assert.equal(deliveredEmails.length, 1, 'retry must not resend cleared immediate draft');

		// 3. Scheduled partial delivery + history update failure: reconciles scheduled draft out of Scheduled Emails
		failSecondRecipientMessage = 'Gateway timeout on second approved volunteer';
		failScheduledHistoryUpdate = true;

		await page
			.locator('#email-card-email-reminder-1')
			.getByRole('button', { name: 'Compose with AI' })
			.click();
		await page.locator('#email-ai-prompt-email-reminder-1').fill('Friendly reminder tone');

		await page
			.locator('#email-card-email-reminder-1')
			.getByRole('button', { name: 'Send immediately' })
			.click();
		await confirmBroadcastDialog(page, 'Send immediately');

		await page
			.locator('p:not(.sr-only)', { hasText: 'Email sent to 1 approved volunteer.' })
			.waitFor({ state: 'visible' });
		await page.getByText(failSecondRecipientMessage).waitFor({ state: 'visible' });
		await page
			.getByText(/The email was delivered to recipients, but Sent History could not be updated\./)
			.waitFor({ state: 'visible' });

		assert.equal(deliveredEmails.length, 2, 'Alice received the first scheduled reminder once');
		assert.equal(
			await page.locator('#email-card-email-reminder-1').count(),
			0,
			'reconciled scheduled draft moves out of Scheduled Emails so Send immediately cannot resend to Alice'
		);

		// 4. Scheduled send with full delivery success (Alice + Bob) and history-write failure across page.reload():
		//    Retry after reload must NOT resend to Alice or Bob, while completing the last_sent_at history write.
		failSecondRecipientMessage = '';
		failScheduledHistoryUpdate = true;

		await page
			.locator(`#email-card-${reloadReminderId}`)
			.getByRole('button', { name: 'Send immediately' })
			.click();
		await confirmBroadcastDialog(page, 'Send immediately');

		await page
			.locator('p:not(.sr-only)', { hasText: 'Email sent to 2 approved volunteers.' })
			.waitFor({ state: 'visible' });
		assert.equal(
			deliveredEmails.filter((item) => item.subject === 'Reload safety reminder').length,
			2,
			'both approved volunteers received Reload safety reminder once before reload'
		);
		assert.equal(await page.locator(`#email-card-${reloadReminderId}`).count(), 0);

		const sessionLedgerSnapshot = await page.evaluate(() => {
			const entries = [];
			for (let i = 0; i < window.sessionStorage.length; i += 1) {
				const key = window.sessionStorage.key(i);
				if (key) entries.push({ key, value: window.sessionStorage.getItem(key) || '' });
			}
			return entries;
		});
		assert.equal(
			sessionLedgerSnapshot.some((entry) =>
				entry.key.includes('11111111-1111-4111-8111-111111111111')
			),
			true
		);
		assert.equal(
			sessionLedgerSnapshot.some(
				(entry) => entry.value.includes('@') || entry.value.toLowerCase().includes('alice')
			),
			false,
			'sessionStorage scheduled ledger must not contain volunteer PII'
		);

		// Reload page while DB still has last_sent_at: null for reloadReminderId, then allow PUT to succeed
		failScheduledHistoryUpdate = false;
		await page.reload({ waitUntil: 'load' });
		await page.waitForFunction(() => window.__TEST_READY === true);
		await page.getByRole('button', { name: 'Communications' }).click();
		await page.locator(`#email-card-${reloadReminderId}`).waitFor({ state: 'visible' });

		const deliveredCountBeforeRetry = deliveredEmails.length;
		await page
			.locator(`#email-card-${reloadReminderId}`)
			.getByRole('button', { name: 'Send immediately' })
			.click();
		await confirmBroadcastDialog(page, 'Send immediately');

		await page
			.locator('p:not(.sr-only)', {
				hasText: 'Sent History updated without resending to 2 approved volunteers.'
			})
			.waitFor({ state: 'visible' });

		assert.equal(
			deliveredEmails.length,
			deliveredCountBeforeRetry,
			'retry across reload must not resend to earlier recipients'
		);
		assert.equal(
			updatedHistoryRows.some(
				(entry) => entry.id === reloadReminderId && Boolean(entry.payload?.last_sent_at)
			),
			true,
			'retry across reload completes last_sent_at history write'
		);
		assert.equal(
			await page.locator(`#email-card-${reloadReminderId}`).count(),
			0,
			'reconciled scheduled reminder moves to Sent History after reload retry'
		);

		// 5. Open a second browser tab (fresh sessionStorage) where an expired unconfirmed delivery
		//    claim failed closed on the server (409 DELIVERY_OUTCOME_AMBIGUOUS): must block resend
		//    and surface the fail-closed error message.
		const ambiguousReminderId = '22222222-2222-4222-8222-222222222222';
		const secondTab = await context.newPage();
		await secondTab.goto(`${sharedHarness.origin}/__test/volunteer-manage?id=${manageFixtureId}`, {
			waitUntil: 'load'
		});
		await secondTab.waitForFunction(() => window.__TEST_READY === true);
		await secondTab.getByRole('button', { name: 'Communications' }).click();
		await secondTab.locator(`#email-card-${ambiguousReminderId}`).waitFor({ state: 'visible' });
		await secondTab
			.locator(`#email-card-${ambiguousReminderId}`)
			.getByRole('button', { name: 'Send immediately' })
			.click();
		await confirmBroadcastDialog(secondTab, 'Send immediately');
		await secondTab
			.getByText(/Prior email delivery outcome for this recipient could not be confirmed/)
			.waitFor({ state: 'visible' });
		assert.equal(
			deliveredEmails.length,
			deliveredCountBeforeRetry,
			'second tab must not resend an expired ambiguous scheduled email claim'
		);
		await secondTab.close();

		await context.close();
	} finally {
		await browser.close();
	}
});

test('Inline comboboxes enforce visual-viewport placement, upward flip, header/action-bar clearance, and null-relatedTarget keyboard persistence across /ride/widget, /volunteer/new, and /merch/checkout', async (t) => {
	assert.ok(sharedHarness, 'expected shared Vite harness to be initialized');

	const browser = await launchChromiumOrSkip(t);
	if (!browser) return;

	const screenshotDir = process.env.SAVE_VOLUNTEER_SCREENSHOTS || '';
	if (screenshotDir) {
		mkdirSync(screenshotDir, { recursive: true });
	}

	const navigateReady = async (context, currentPage, url) => {
		let page = currentPage;
		let lastError = null;
		for (let attempt = 0; attempt < 3; attempt += 1) {
			if (!page || page.isClosed()) {
				page = await context.newPage();
			}
			let sawOutdatedOptimizeDep = false;
			const onResponse = (res) => {
				if (res.status() === 504) sawOutdatedOptimizeDep = true;
			};
			page.on('response', onResponse);
			try {
				for (let navAttempt = 0; navAttempt < 3; navAttempt += 1) {
					sawOutdatedOptimizeDep = false;
					await page.goto(url, { waitUntil: 'networkidle' });
					if (sawOutdatedOptimizeDep) {
						await sharedHarness.vite.waitForRequestsIdle?.();
						continue;
					}
					await page.waitForFunction(() => window.__TEST_READY === true, null, {
						timeout: 15_000
					});
					page.off('response', onResponse);
					return page;
				}
				await page.waitForFunction(() => window.__TEST_READY === true, null, {
					timeout: 15_000
				});
				page.off('response', onResponse);
				return page;
			} catch (err) {
				lastError = err;
				page.off('response', onResponse);
				await page.close().catch(() => {});
				page = null;
			}
		}
		throw lastError;
	};

	try {
		const context360 = await browser.newContext({
			viewport: { width: 375, height: 360 },
			hasTouch: true,
			isMobile: true
		});

		// ── 1. /ride/widget at 375x360: SearchableSelect flips upward with 0px hidden and stays open >=120ms after blur ──
		const hostGroups = buildHostGroupsFixture(1055);
		const widgetOrgs = hostGroups.map((group, idx) => ({
			id: group.id,
			slug: group.slug,
			name: group.name,
			city: group.city,
			state: group.state_region,
			rideCount: idx < 5 ? 3 : 0
		}));
		const widgetFixtureId = sharedHarness.registerFixture({
			organizations: widgetOrgs,
			activeOrganizations: widgetOrgs.slice(0, 5),
			preselectedOrganization: null,
			legacyWidRetired: false,
			totalUpcomingRides: 15,
			origin: sharedHarness.origin
		});

		let page = await navigateReady(
			context360,
			null,
			`${sharedHarness.origin}/__test/ride-widget?id=${widgetFixtureId}`
		);

		const orgInput = page.getByRole('combobox', { name: /Organization/i });
		await orgInput.waitFor({ state: 'visible' });
		await page.evaluate(() => {
			const input = document.querySelector('input[role="combobox"]');
			if (!input) throw new Error('Missing Organization combobox input');
			const rect = input.getBoundingClientRect();
			// Position input near bottom of 375x360 keyboard-reduced viewport (~50px space below)
			window.scrollBy(0, rect.bottom - 310);
		});

		await orgInput.focus();
		const widgetListbox = page.locator('[role="listbox"]');
		await widgetListbox.waitFor({ state: 'visible' });

		if (screenshotDir) {
			await page.screenshot({
				path: resolve(screenshotDir, 'ride-widget-combobox-375x360.png')
			});
		}

		const widgetAudit = await page.evaluate(() => {
			const input = document.querySelector('input[role="combobox"]');
			const lb = document.querySelector('[role="listbox"]');
			const header = document.querySelector('.app-header');
			if (!input || !lb || !header) throw new Error('Missing widget combobox elements');
			const inRect = input.getBoundingClientRect();
			const lbRect = lb.getBoundingClientRect();
			const headerRect = header.getBoundingClientRect();
			const vvTop = window.visualViewport?.offsetTop ?? 0;
			const vvBottom = vvTop + (window.visualViewport?.height ?? window.innerHeight);
			const hiddenTop = Math.max(0, vvTop - lbRect.top);
			const hiddenBottom = Math.max(0, lbRect.bottom - vvBottom);
			const headerOverlap = Math.max(
				0,
				Math.min(lbRect.bottom, headerRect.bottom) - Math.max(lbRect.top, headerRect.top)
			);
			return {
				flippedUpward: lbRect.bottom <= inRect.top + 0.5,
				zIndex: getComputedStyle(lb).zIndex,
				hiddenPx: Math.round((hiddenTop + hiddenBottom) * 100) / 100,
				headerOverlapPx: Math.round(headerOverlap * 100) / 100,
				optionCount: lb.querySelectorAll('[role="option"]').length
			};
		});

		assert.equal(
			widgetAudit.flippedUpward,
			true,
			'expected SearchableSelect to flip upward at 375x360'
		);
		assert.equal(widgetAudit.zIndex, '50', 'expected SearchableSelect listbox to stack at z-50');
		assert.equal(
			widgetAudit.hiddenPx,
			0,
			'expected 0px of SearchableSelect listbox hidden outside visualViewport'
		);
		assert.equal(
			widgetAudit.headerOverlapPx,
			0,
			'expected 0px overlap between SearchableSelect and .app-header'
		);
		assert.equal(
			widgetAudit.optionCount,
			80,
			'expected maxItems=80 options rendered on /ride/widget'
		);

		// Lowering virtual keyboard fires blur/focusout with relatedTarget === null: must stay open >120ms
		await page.evaluate(() => {
			const input = /** @type {HTMLInputElement | null} */ (
				document.querySelector('input[role="combobox"]')
			);
			input?.blur();
		});
		await page.waitForTimeout(150);
		assert.equal(
			await widgetListbox.isVisible(),
			true,
			'expected SearchableSelect listbox to remain open >=120ms after null-relatedTarget blur'
		);

		// Tapping outside dismisses the open listbox cleanly
		await page.locator('h1').first().click();
		await widgetListbox.waitFor({ state: 'hidden' });

		// ── 2. /volunteer/new at 375x360 & iOS Safari visualViewport.height=350px ──
		const volunteerFixtureId = sharedHarness.registerFixture(buildVolunteerNewFixture());
		page = await navigateReady(
			context360,
			page,
			`${sharedHarness.origin}/__test/volunteer-new?id=${volunteerFixtureId}`
		);

		const volHostInput = page.locator('#volunteer-host-organization');
		await volHostInput.waitFor({ state: 'visible' });
		await page.evaluate(() => {
			const input = document.getElementById('volunteer-host-organization');
			if (!input) throw new Error('Missing #volunteer-host-organization');
			const rect = input.getBoundingClientRect();
			// Position combobox just above #volunteer-form-action-bar so it flips upward into tight space
			window.scrollBy(0, rect.bottom - 290);
		});
		await volHostInput.click();
		const volListbox = page.locator('#volunteer-host-organization-listbox');
		await volListbox.waitFor({ state: 'visible' });

		if (screenshotDir) {
			await page.screenshot({
				path: resolve(screenshotDir, 'volunteer-new-host-combobox-375x360.png')
			});
		}

		const vol360Audit = await page.evaluate(() => {
			const lb = document.getElementById('volunteer-host-organization-listbox');
			const wrapper = lb?.parentElement;
			const header = document.querySelector('.app-header');
			const actionBar = document.getElementById('volunteer-form-action-bar');
			if (!lb || !wrapper || !header || !actionBar) {
				throw new Error('Missing volunteer combobox, header, or action bar');
			}
			const wRect = wrapper.getBoundingClientRect();
			const hRect = header.getBoundingClientRect();
			const aRect = actionBar.getBoundingClientRect();
			const vvTop = window.visualViewport?.offsetTop ?? 0;
			const vvBottom = vvTop + (window.visualViewport?.height ?? window.innerHeight);
			const hiddenPx = Math.max(0, vvTop - wRect.top) + Math.max(0, wRect.bottom - vvBottom);
			const headerOverlapPx = Math.max(
				0,
				Math.min(wRect.bottom, hRect.bottom) - Math.max(wRect.top, hRect.top)
			);
			const actionOverlapPx = Math.max(
				0,
				Math.min(wRect.bottom, aRect.bottom) - Math.max(wRect.top, aRect.top)
			);
			const footerTextVisible = (wrapper.textContent || '').includes('Showing 60 of');
			return {
				zIndex: getComputedStyle(wrapper).zIndex,
				maxHeight: parseFloat(getComputedStyle(wrapper).maxHeight),
				hiddenPx: Math.round(hiddenPx * 100) / 100,
				headerOverlapPx: Math.round(headerOverlapPx * 100) / 100,
				actionOverlapPx: Math.round(actionOverlapPx * 100) / 100,
				footerTextVisible,
				optionCount: lb.querySelectorAll('[role="option"]').length
			};
		});

		assert.equal(vol360Audit.zIndex, '65', 'expected HostOrganizationSelector dropdown at z-[65]');
		assert.equal(vol360Audit.hiddenPx, 0, 'expected 0px hidden at 375x360 on /volunteer/new');
		assert.equal(
			vol360Audit.headerOverlapPx,
			0,
			'expected 0px overlap with .app-header at 375x360'
		);
		assert.equal(
			vol360Audit.actionOverlapPx,
			0,
			'expected 0px overlap with #volunteer-form-action-bar at 375x360'
		);
		assert.ok(
			vol360Audit.maxHeight < 160,
			`expected clamped maxHeight < 160px, got ${vol360Audit.maxHeight}px`
		);
		assert.equal(
			vol360Audit.footerTextVisible,
			false,
			'expected match-count footer to hide when clamped maxHeight < 160px'
		);
		assert.equal(vol360Audit.optionCount, 60, 'expected all 60 directory options preserved');

		// ── 3. /merch/checkout at 375x360: upward #state combobox clears .app-header and AL - Alabama is tappable ──
		const cartSeed = [
			{
				variantId: 'var-jersey-m',
				productName: '3FP Jersey',
				productImageUrl: '',
				variantName: 'Medium',
				optionValues: { size: 'M' },
				partnerProvider: 'printful',
				priceCents: 4500,
				quantity: 1
			}
		];
		await context360.addInitScript(
			([key, value]) => window.localStorage.setItem(key, value),
			['3fp_merch_cart_main', JSON.stringify(cartSeed)]
		);
		const checkoutFixtureId = sharedHarness.registerFixture({
			loadError: '',
			canceled: false,
			store: { id: 'store-main', slug: 'main', name: '3 Feet Please Merch' },
			taxSettings: { mode: 'none', flat_rate_bps: 0, notes: '' },
			fulfillmentMethods: [],
			canCheckout: true,
			publishableKey: 'pub-test-placeholder',
			connectedAccountId: 'acct_connected_123',
			user: null
		});

		page = await navigateReady(
			context360,
			page,
			`${sharedHarness.origin}/__test/merch-checkout?id=${checkoutFixtureId}`
		);

		const stateInput = page.locator('#state');
		await stateInput.waitFor({ state: 'visible' });
		await page.evaluate(() => {
			const control = document.getElementById('state-control');
			if (!control) throw new Error('Missing #state-control');
			const rect = control.getBoundingClientRect();
			// Scroll #state near bottom edge of 375x360 viewport (340px bottom, mirroring live mobile audit)
			window.scrollBy(0, rect.bottom - 340);
		});

		await stateInput.click();
		const stateContent = page.locator('[data-scope="combobox"][data-part="content"]');
		await stateContent.waitFor({ state: 'visible' });
		const alOption = page.locator('#state-option-AL');
		await alOption.waitFor({ state: 'visible' });

		if (screenshotDir) {
			await page.screenshot({
				path: resolve(screenshotDir, 'merch-checkout-state-combobox-375x360.png')
			});
		}

		const checkoutAudit = await page.evaluate(() => {
			const control = document.getElementById('state-control');
			const content = document.querySelector('[data-scope="combobox"][data-part="content"]');
			const al = document.getElementById('state-option-AL');
			const header = document.querySelector('.app-header');
			if (!control || !content || !al || !header) {
				throw new Error('Missing checkout combobox elements');
			}
			const ctrlRect = control.getBoundingClientRect();
			const contentRect = content.getBoundingClientRect();
			const alRect = al.getBoundingClientRect();
			const headerRect = header.getBoundingClientRect();
			const headerOverlapPx = Math.max(
				0,
				Math.min(contentRect.bottom, headerRect.bottom) - Math.max(contentRect.top, headerRect.top)
			);
			const hitX = Math.round(alRect.left + alRect.width / 2);
			const hitY = Math.round(alRect.top + alRect.height / 2);
			const hitEl = document.elementFromPoint(hitX, hitY);
			return {
				zIndex: getComputedStyle(content).zIndex,
				flippedUpward: contentRect.bottom <= ctrlRect.top + 1,
				matchesControlWidth: Math.abs(contentRect.width - ctrlRect.width) <= 2,
				headerOverlapPx: Math.round(headerOverlapPx * 100) / 100,
				alBelowHeader: alRect.top >= headerRect.bottom - 0.5,
				alHitTargetMatches: Boolean(hitEl && al.contains(hitEl)),
				hitX,
				hitY
			};
		});

		assert.equal(checkoutAudit.zIndex, '65', 'expected /merch/checkout Combobox.Content at z-[65]');
		assert.equal(
			checkoutAudit.flippedUpward,
			true,
			'expected /merch/checkout #state menu to flip upward'
		);
		assert.equal(
			checkoutAudit.matchesControlWidth,
			true,
			'expected /merch/checkout Combobox.Content to match full #state-control width'
		);
		assert.equal(
			checkoutAudit.headerOverlapPx,
			0,
			'expected 0px overlap between upward #state menu and .app-header'
		);
		assert.equal(
			checkoutAudit.alBelowHeader,
			true,
			'expected AL - Alabama option to sit cleanly below .app-header'
		);
		assert.equal(
			checkoutAudit.alHitTargetMatches,
			true,
			'expected touch hit-testing at AL - Alabama center to hit the option rather than .app-header'
		);

		await page.touchscreen.tap(checkoutAudit.hitX, checkoutAudit.hitY);
		await stateContent.waitFor({ state: 'hidden' });
		assert.equal(await stateInput.inputValue(), 'AL', 'expected tapping AL - Alabama to commit AL');

		await context360.close();

		// ── 4. Simulated iOS Safari keyboard (layout 375x812, visualViewport.height = 350px) on /volunteer/new ──
		const iosContext = await browser.newContext({
			viewport: { width: 375, height: 812 },
			hasTouch: true,
			isMobile: true
		});
		await iosContext.addInitScript(() => {
			const listeners = new Map();
			const vvState = {
				width: 375,
				height: 350,
				offsetTop: 0,
				offsetLeft: 0,
				pageTop: 0,
				pageLeft: 0,
				scale: 1,
				addEventListener(type, fn) {
					if (!listeners.has(type)) listeners.set(type, new Set());
					listeners.get(type).add(fn);
				},
				removeEventListener(type, fn) {
					listeners.get(type)?.delete(fn);
				}
			};
			Object.defineProperty(window, 'visualViewport', {
				configurable: true,
				get: () => vvState
			});
			/** @type {any} */ (window).__setMockVisualViewport = (patch) => {
				Object.assign(vvState, patch);
				for (const fn of listeners.get('resize') ?? []) fn(new Event('resize'));
				for (const fn of listeners.get('scroll') ?? []) fn(new Event('scroll'));
			};
		});

		const iosPage = await navigateReady(
			iosContext,
			null,
			`${sharedHarness.origin}/__test/volunteer-new?id=${volunteerFixtureId}`
		);
		const iosHostInput = iosPage.locator('#volunteer-host-organization');
		await iosHostInput.waitFor({ state: 'visible' });
		await iosPage.evaluate(() => {
			const input = document.getElementById('volunteer-host-organization');
			if (!input) throw new Error('Missing #volunteer-host-organization');
			const rect = input.getBoundingClientRect();
			// Position input inside the 350px visual viewport near the keyboard top (bottom ~310px)
			window.scrollBy(0, rect.bottom - 310);
		});
		await iosHostInput.click();
		const iosListbox = iosPage.locator('#volunteer-host-organization-listbox');
		await iosListbox.waitFor({ state: 'visible' });

		if (screenshotDir) {
			await iosPage.screenshot({
				path: resolve(screenshotDir, 'volunteer-new-ios-keyboard-375x812-vv350.png')
			});
		}

		const iosAudit = await iosPage.evaluate(() => {
			const lb = document.getElementById('volunteer-host-organization-listbox');
			const wrapper = lb?.parentElement;
			const header = document.querySelector('.app-header');
			const actionBar = document.getElementById('volunteer-form-action-bar');
			if (!lb || !wrapper || !header || !actionBar || !window.visualViewport) {
				throw new Error('Missing iOS volunteer elements');
			}
			const wRect = wrapper.getBoundingClientRect();
			const hRect = header.getBoundingClientRect();
			const aRect = actionBar.getBoundingClientRect();
			const vvTop = window.visualViewport.offsetTop;
			const vvBottom = vvTop + window.visualViewport.height;
			const hiddenBehindKeyboardPx = Math.max(0, wRect.bottom - vvBottom);
			const hiddenAboveViewportPx = Math.max(0, vvTop - wRect.top);
			const headerOverlapPx = Math.max(
				0,
				Math.min(wRect.bottom, hRect.bottom) - Math.max(wRect.top, hRect.top)
			);
			const actionOverlapPx =
				aRect.top < vvBottom
					? Math.max(0, Math.min(wRect.bottom, aRect.bottom) - Math.max(wRect.top, aRect.top))
					: 0;
			return {
				hiddenBehindKeyboardPx: Math.round(hiddenBehindKeyboardPx * 100) / 100,
				hiddenAboveViewportPx: Math.round(hiddenAboveViewportPx * 100) / 100,
				headerOverlapPx: Math.round(headerOverlapPx * 100) / 100,
				actionOverlapPx: Math.round(actionOverlapPx * 100) / 100
			};
		});

		assert.equal(
			iosAudit.hiddenBehindKeyboardPx,
			0,
			'expected 0px of HostOrganizationSelector hidden behind iOS Safari 350px visualViewport keyboard'
		);
		assert.equal(iosAudit.hiddenAboveViewportPx, 0);
		assert.equal(
			iosAudit.headerOverlapPx,
			0,
			'expected 0px overlap with .app-header under iOS keyboard'
		);
		assert.equal(
			iosAudit.actionOverlapPx,
			0,
			'expected 0px overlap with #volunteer-form-action-bar under iOS keyboard'
		);

		await iosContext.close();
	} finally {
		await browser.close();
	}
});

test('Volunteer manage groups interleaved concurrent shifts without each_key_duplicate, keeps mobile Check-In sticky chrome under 25% with collapsible drawer, and contains non-interactive email previews at 320px-375px', async (t) => {
	assert.ok(sharedHarness, 'expected shared Vite harness to be initialized');

	const browser = await launchChromiumOrSkip(t);
	if (!browser) return;

	const screenshotDir = process.env.VOLUNTEER_MOBILE_SCREENSHOT_DIR || '';
	if (screenshotDir) {
		mkdirSync(screenshotDir, { recursive: true });
	}

	try {
		const editFixture = buildVolunteerEditFixture();
		const sharedStartsAt = '2026-05-16T15:00:00.000Z';
		const sharedEndsAt = '2026-05-16T18:00:00.000Z';
		const manageFixture = {
			event: {
				...editFixture.event,
				id: '44444444-4444-4444-8444-444444444444',
				title: 'Rob Dollar Bike Rodeo',
				status: 'published',
				register_notifications: true,
				cancel_notifications: true
			},
			opportunities: [
				{
					id: 'opp-rodeo-course',
					event_id: '44444444-4444-4444-8444-444444444444',
					title: 'Bike Rodeo Course',
					opportunity_type: 'coordination',
					shifts: [
						{
							id: 'shift-course-a',
							opportunity_id: 'opp-rodeo-course',
							starts_at: sharedStartsAt,
							ends_at: sharedEndsAt,
							timezone: 'America/Phoenix',
							capacity: 6
						}
					]
				},
				{
					id: 'opp-helmet-fit',
					event_id: '44444444-4444-4444-8444-444444444444',
					title: 'Helmet Fitting Station',
					opportunity_type: 'coordination',
					shifts: [
						{
							id: 'shift-helmet-a',
							opportunity_id: 'opp-helmet-fit',
							starts_at: sharedStartsAt,
							ends_at: sharedEndsAt,
							timezone: 'America/Phoenix',
							capacity: 4
						}
					]
				}
			],
			// Interleaved arrival order across concurrent shifts + a multi-shift volunteer
			signups: [
				{
					id: 'signup-1',
					event_id: '44444444-4444-4444-8444-444444444444',
					opportunity_id: 'opp-rodeo-course',
					volunteer_name: 'Ana Course',
					volunteer_email: 'ana@example.org',
					volunteer_phone: '480-555-0111',
					created_at: '2026-05-01T10:00:00.000Z'
				},
				{
					id: 'signup-2',
					event_id: '44444444-4444-4444-8444-444444444444',
					opportunity_id: 'opp-helmet-fit',
					volunteer_name: 'Ben Helmet',
					volunteer_email: 'ben@example.org',
					volunteer_phone: '480-555-0112',
					created_at: '2026-05-01T10:05:00.000Z'
				},
				{
					id: 'signup-3',
					event_id: '44444444-4444-4444-8444-444444444444',
					opportunity_id: 'opp-rodeo-course',
					volunteer_name: 'Cara Both',
					volunteer_email: 'cara@example.org',
					volunteer_phone: '480-555-0113',
					created_at: '2026-05-01T10:10:00.000Z'
				},
				{
					id: 'signup-4',
					event_id: '44444444-4444-4444-8444-444444444444',
					opportunity_id: 'opp-helmet-fit',
					volunteer_name: 'Devon Helmet',
					volunteer_email: 'devon@example.org',
					volunteer_phone: '480-555-0114',
					created_at: '2026-05-01T10:15:00.000Z'
				}
			],
			signupShifts: [
				{
					id: 'assign-1',
					signup_id: 'signup-1',
					shift_id: 'shift-course-a',
					status: 'approved',
					revision: 1
				},
				{
					id: 'assign-2',
					signup_id: 'signup-2',
					shift_id: 'shift-helmet-a',
					status: 'checked_in',
					revision: 1
				},
				{
					id: 'assign-3a',
					signup_id: 'signup-3',
					shift_id: 'shift-course-a',
					status: 'approved',
					revision: 1
				},
				{
					id: 'assign-3b',
					signup_id: 'signup-3',
					shift_id: 'shift-helmet-a',
					status: 'approved',
					revision: 1
				},
				{
					id: 'assign-4',
					signup_id: 'signup-4',
					shift_id: 'shift-helmet-a',
					status: 'approved',
					revision: 1
				}
			],
			signupResponses: [],
			customQuestions: editFixture.customQuestions,
			eventEmails: [
				{
					id: 'email-scheduled-confirm',
					event_id: '44444444-4444-4444-8444-444444444444',
					email_type: 'reminder',
					is_active: true,
					send_offset_minutes: 1440,
					require_confirmation: true,
					subject: 'Reminder: {{event_title}}',
					body: `Hi {{volunteer_name}},\n\nPlease review your shift details.\n\n${CONFIRMATION_TOKEN}`,
					last_sent_at: null
				},
				{
					id: 'email-sent-history-1',
					event_id: '44444444-4444-4444-8444-444444444444',
					email_type: 'custom',
					is_active: false,
					send_offset_minutes: 0,
					subject: 'Tent setup instructions',
					body: `Check the tent map and confirm your shift:\n\n${CONFIRMATION_TOKEN}`,
					last_sent_at: '2026-05-10T16:00:00.000Z'
				}
			],
			profiles: [],
			eventHosts: [],
			groupOwners: [],
			hostGroup: { id: 'group-1', name: 'Tempe Bike Crew', slug: 'tempe-bike-crew' },
			organizerEmail: 'organizer@3fp.org',
			session: { user: editFixture.currentUser },
			user: editFixture.currentUser
		};
		const manageFixtureId = sharedHarness.registerFixture(manageFixture);

		const mobileContext = await browser.newContext({
			viewport: { width: 375, height: 667 },
			hasTouch: true,
			isMobile: true
		});
		const page = await mobileContext.newPage();
		/** @type {string[]} */
		const pageErrors = [];
		page.on('pageerror', (err) => {
			pageErrors.push(String(err?.message || err));
		});

		await page.goto(`${sharedHarness.origin}/__test/volunteer-manage?id=${manageFixtureId}`, {
			waitUntil: 'domcontentloaded'
		});
		await page.waitForFunction(() => Reflect.get(window, '__TEST_READY') === true, {
			timeout: 20_000
		});

		// 1. Zero each_key_duplicate errors & exactly 2 unique shift headers rendered in stable order
		assert.deepEqual(
			pageErrors.filter((msg) => /each_key_duplicate/i.test(msg)),
			[],
			`expected zero each_key_duplicate errors on mount, got: ${pageErrors.join('; ')}`
		);
		const shiftHeaders = await page.evaluate(() => {
			return Array.from(document.querySelectorAll('#section-volunteers h3')).map((h) =>
				(h.textContent || '').replace(/\s+/g, ' ').trim()
			);
		});
		assert.equal(
			shiftHeaders.length,
			2,
			`expected 2 unique shift headers, got ${shiftHeaders.length}`
		);

		// 2. Enable Check-In Mode and verify compact mobile sticky chrome (<25% of 667px with 77px header)
		await page.getByRole('button', { name: /^Check-In/i }).click();
		await page.waitForSelector('[data-manage-filter-toolbar]');

		// Match live 3fp.org 77px .app-header height
		await page.evaluate(() => {
			const existing = document.querySelector('.app-header');
			const header = existing instanceof HTMLElement ? existing : document.createElement('header');
			if (!(existing instanceof HTMLElement)) {
				header.className = 'app-header sticky top-0 z-60 bg-surface-950';
				document.body.prepend(header);
			}
			header.style.height = '77px';
			document.documentElement.style.setProperty('--app-header-height', '77px');
		});

		const collapsedCheckInAudit = await page.evaluate(() => {
			const header = document.querySelector('.app-header');
			const toolbar = document.querySelector('[data-manage-filter-toolbar]');
			const searchInput = toolbar?.querySelector('input[id$="-mobile-search"]');
			const filterToggle = Array.from(toolbar?.querySelectorAll('button') ?? []).find((btn) =>
				/Filters/i.test(btn.textContent || '')
			);
			if (!header || !toolbar || !searchInput || !filterToggle) {
				throw new Error(
					`Missing Check-In Mode header/toolbar controls: header=${Boolean(header)} toolbar=${Boolean(toolbar)} search=${Boolean(searchInput)} toggle=${Boolean(filterToggle)}`
				);
			}
			const headerRect = header.getBoundingClientRect();
			const toolbarRect = toolbar.getBoundingClientRect();
			const searchRect = searchInput.getBoundingClientRect();
			const toggleRect = filterToggle.getBoundingClientRect();
			const searchStyle = getComputedStyle(searchInput);
			const totalStickyHeight = headerRect.height + toolbarRect.height;
			return {
				docScrollWidth: document.documentElement.scrollWidth,
				headerHeight: headerRect.height,
				toolbarHeight: toolbarRect.height,
				stickyCoverageRatio: totalStickyHeight / window.innerHeight,
				visibleSpaceWith260pxKeyboard: window.innerHeight - 260 - totalStickyHeight,
				searchFontSize: parseFloat(searchStyle.fontSize),
				searchHeight: searchRect.height,
				toggleHeight: toggleRect.height,
				drawerExpanded: filterToggle.getAttribute('aria-expanded')
			};
		});

		assert.ok(
			collapsedCheckInAudit.docScrollWidth <= 375,
			`expected docScrollWidth <= 375 in Check-In Mode, got ${collapsedCheckInAudit.docScrollWidth}`
		);
		assert.ok(
			collapsedCheckInAudit.stickyCoverageRatio < 0.25,
			`expected collapsed Check-In sticky chrome < 25% of 667px, got ${(collapsedCheckInAudit.stickyCoverageRatio * 100).toFixed(1)}% (${collapsedCheckInAudit.headerHeight} + ${collapsedCheckInAudit.toolbarHeight}px)`
		);
		assert.ok(
			collapsedCheckInAudit.visibleSpaceWith260pxKeyboard >= 150,
			`expected visible roster space below sticky bar with 260px keyboard, got ${collapsedCheckInAudit.visibleSpaceWith260pxKeyboard}px`
		);
		assert.ok(
			collapsedCheckInAudit.searchFontSize >= 16,
			`expected Check-In mobile search fontSize >= 16px, got ${collapsedCheckInAudit.searchFontSize}px`
		);
		assert.ok(
			collapsedCheckInAudit.searchHeight >= 43.5,
			`expected Check-In mobile search height >= 44px, got ${collapsedCheckInAudit.searchHeight}px`
		);
		assert.ok(
			collapsedCheckInAudit.toggleHeight >= 43.5,
			`expected Check-In mobile Filters toggle height >= 44px, got ${collapsedCheckInAudit.toggleHeight}px`
		);
		assert.equal(collapsedCheckInAudit.drawerExpanded, 'false');

		if (screenshotDir) {
			await page.evaluate(() => {
				const toolbar = document.querySelector('[data-manage-filter-toolbar]');
				if (toolbar) {
					const top = toolbar.getBoundingClientRect().top + window.scrollY - 77;
					window.scrollTo(0, Math.max(0, top));
				}
			});
			await page.screenshot({
				path: resolve(screenshotDir, 'checkin-mobile-collapsed-375x667.png')
			});
		}

		// 3. Expand mobile filter drawer, verify Activity, Active Shift, Show All >= 44px & >=16px selects, and verify auto-close on selection
		const filtersToggle = page.locator('[data-manage-filter-toolbar] button:has-text("Filters")');
		await filtersToggle.click();
		assert.equal(await filtersToggle.getAttribute('aria-expanded'), 'true');

		const drawerAudit = await page.evaluate(() => {
			const toolbar = document.querySelector('[data-manage-filter-toolbar]');
			const drawer = toolbar?.querySelector('[id$="-mobile-filters"]');
			if (!drawer) throw new Error('Missing mobile filter drawer');
			const activitySelect = drawer.querySelector('select[aria-label="Activity"]');
			const shiftSelect = drawer.querySelector('select[aria-label="Active Shift"]');
			const showAllBtn = Array.from(drawer.querySelectorAll('button')).find((b) =>
				/Show All/i.test(b.textContent || '')
			);
			if (!activitySelect || !shiftSelect || !showAllBtn) {
				throw new Error(
					'Expected Activity, Active Shift, and Show All inside mobile filter drawer'
				);
			}
			return {
				activityHeight: activitySelect.getBoundingClientRect().height,
				activityFontSize: parseFloat(getComputedStyle(activitySelect).fontSize),
				shiftHeight: shiftSelect.getBoundingClientRect().height,
				shiftFontSize: parseFloat(getComputedStyle(shiftSelect).fontSize),
				showAllHeight: showAllBtn.getBoundingClientRect().height
			};
		});
		assert.ok(
			drawerAudit.activityHeight >= 43.5,
			`Activity select height ${drawerAudit.activityHeight}px`
		);
		assert.ok(
			drawerAudit.activityFontSize >= 16,
			`Activity select fontSize ${drawerAudit.activityFontSize}px`
		);
		assert.ok(
			drawerAudit.shiftHeight >= 43.5,
			`Active Shift select height ${drawerAudit.shiftHeight}px`
		);
		assert.ok(
			drawerAudit.shiftFontSize >= 16,
			`Active Shift select fontSize ${drawerAudit.shiftFontSize}px`
		);
		assert.ok(
			drawerAudit.showAllHeight >= 43.5,
			`Show All button height ${drawerAudit.showAllHeight}px`
		);

		if (screenshotDir) {
			await page.screenshot({
				path: resolve(screenshotDir, 'checkin-mobile-drawer-open-375x667.png')
			});
		}

		// Selecting an Active Shift closes the mobile drawer
		await page
			.locator(
				'[data-manage-filter-toolbar] [id$="-mobile-filters"] select[aria-label="Active Shift"]'
			)
			.selectOption('shift-helmet-a');
		assert.equal(await filtersToggle.getAttribute('aria-expanded'), 'false');

		// 4. Switch to Communications tab and verify Immediate, Scheduled, and Sent History previews at 375px and 320px
		await page.getByRole('button', { name: 'Communications' }).click();
		await page.waitForSelector('#section-communications');

		// Populate Immediate email body with confirmation block so #immediate-email-preview mounts
		await page.locator('#immediate-email-body').fill(`Bring water.\n\n${CONFIRMATION_TOKEN}`);
		await page.waitForSelector('#immediate-email-preview');

		// Open Sent History preview
		await page.getByRole('button', { name: /Tent setup instructions/i }).click();
		await page.waitForSelector('#section-communications [data-prose-links]');

		for (const vp of [
			{ width: 375, height: 667 },
			{ width: 320, height: 568 }
		]) {
			await page.setViewportSize(vp);
			const previewAudit = await page.evaluate(() => {
				const section = document.getElementById('section-communications');
				if (!section) throw new Error('Missing #section-communications');
				const cards = Array.from(
					section.querySelectorAll(
						'#immediate-email-preview, #email-preview-email-scheduled-confirm, li'
					)
				);
				const overflowingCards = cards
					.map((el) => ({
						id: el.id || el.tagName,
						scrollWidth: el.scrollWidth,
						clientWidth: el.clientWidth,
						overflow:
							el.id === 'immediate-email-preview' || el.id.startsWith('email-preview-')
								? 0
								: Math.max(0, el.scrollWidth - el.clientWidth)
					}))
					.filter((item) => item.overflow > 1);

				const previewBoxes = Array.from(section.querySelectorAll('[data-prose-links]'));
				const boxChecks = previewBoxes.map((box) => {
					const style = getComputedStyle(box);
					const links = Array.from(box.querySelectorAll('a'));
					return {
						id: box.id || 'sent-history',
						hasKeepRadius: box.classList.contains('keep-radius'),
						overflowX: style.overflowX,
						linkCount: links.length,
						allLinksInert: links.every(
							(a) => getComputedStyle(a).pointerEvents === 'none' && a.tabIndex === -1
						),
						textLength: (box.textContent || '').trim().length
					};
				});

				return {
					docScrollWidth: document.documentElement.scrollWidth,
					viewportWidth: window.innerWidth,
					overflowingCards,
					boxChecks
				};
			});

			assert.ok(
				previewAudit.docScrollWidth <= vp.width + 0.5,
				`expected 0px horizontal overflow in Communications at ${vp.width}px, got scrollWidth=${previewAudit.docScrollWidth}`
			);
			assert.deepEqual(
				previewAudit.overflowingCards,
				[],
				`expected zero overflowing cards in Communications at ${vp.width}px`
			);
			assert.ok(
				previewAudit.boxChecks.length >= 3,
				`expected Immediate, Scheduled, and Sent History preview boxes, got ${previewAudit.boxChecks.length}`
			);
			for (const box of previewAudit.boxChecks) {
				assert.equal(box.hasKeepRadius, true, `expected .keep-radius on ${box.id}`);
				assert.equal(box.overflowX, 'auto', `expected overflow-x: auto on ${box.id}`);
				assert.ok(box.linkCount >= 2, `expected confirmation links inside ${box.id}`);
				assert.equal(
					box.allLinksInert,
					true,
					`expected pointer-events: none and tabIndex -1 on all links in ${box.id}`
				);
				assert.ok(box.textLength > 10, `expected readable text inside ${box.id}`);
			}

			// Verify tapping on the coordinates of a preview Cancel link does not trigger navigation
			const beforeUrl = page.url();
			const cancelBox = await page
				.locator('#email-preview-email-scheduled-confirm a[href*="cancel"]')
				.first()
				.boundingBox();
			assert.ok(cancelBox, 'expected Cancel link bounding box in scheduled preview');
			await page.mouse.click(cancelBox.x + cancelBox.width / 2, cancelBox.y + cancelBox.height / 2);
			assert.equal(page.url(), beforeUrl, 'tapping preview Cancel link must not navigate');

			if (screenshotDir && vp.width === 320) {
				await page
					.locator('#email-card-email-scheduled-confirm')
					.screenshot({ path: resolve(screenshotDir, 'communications-preview-320.png') });
			}
		}

		await mobileContext.close();
	} finally {
		await browser.close();
	}
});

test('published edit mode wraps #volunteer-form-action-bar cleanly at 320px and 390px and tapping visible Toggle labels flips switches with >=44px coarse-pointer targets', async (t) => {
	const browser = await launchChromiumOrSkip(t);
	if (!browser) return;

	const screenshotDir = process.env.SAVE_VOLUNTEER_SCREENSHOTS || '';
	if (screenshotDir) {
		mkdirSync(screenshotDir, { recursive: true });
	}

	try {
		const publishedFixture = buildVolunteerEditFixture();
		publishedFixture.event.status = 'published';
		const publishedFixtureId = sharedHarness.registerFixture(publishedFixture);

		for (const vp of [
			{ width: 320, height: 667 },
			{ width: 390, height: 844 }
		]) {
			const context = await browser.newContext({
				viewport: vp,
				hasTouch: true,
				isMobile: true
			});
			const page = await context.newPage();
			await page.goto(`${sharedHarness.origin}/__test/volunteer-edit?id=${publishedFixtureId}`, {
				waitUntil: 'networkidle'
			});
			await page.waitForFunction(() => window.__TEST_READY === true, null, { timeout: 15_000 });

			// Expand <details> sections so SignupQuestionsSection and CommunicationsStep toggles are visible
			await page.evaluate(() => {
				document.querySelectorAll('details').forEach((details) => {
					details.open = true;
				});
			});

			const actionBarAudit = await page.evaluate(() => {
				const bar = document.getElementById('volunteer-form-action-bar');
				if (!bar) throw new Error('Missing #volunteer-form-action-bar');
				const buttons = Array.from(bar.querySelectorAll('button')).map((btn) => {
					const rect = btn.getBoundingClientRect();
					const style = getComputedStyle(btn);
					return {
						text: (btn.textContent || '').trim(),
						height: rect.height,
						left: rect.left,
						right: rect.right,
						scrollWidth: btn.scrollWidth,
						clientWidth: btn.clientWidth,
						whiteSpace: style.whiteSpace
					};
				});
				return {
					viewportWidth: window.innerWidth,
					docScrollWidth: document.documentElement.scrollWidth,
					barHeight: bar.getBoundingClientRect().height,
					buttons
				};
			});

			assert.ok(
				actionBarAudit.docScrollWidth <= vp.width + 0.5,
				`Expected zero horizontal overflow at ${vp.width}px in published edit mode, got scrollWidth=${actionBarAudit.docScrollWidth}`
			);
			assert.equal(actionBarAudit.buttons.length, 2);
			assert.deepEqual(
				actionBarAudit.buttons.map((b) => b.text),
				['Unpublish to draft', 'Save changes']
			);
			for (const btn of actionBarAudit.buttons) {
				assert.ok(
					btn.height >= 43.5,
					`Expected "${btn.text}" height >= 44px at ${vp.width}px, got ${btn.height}px`
				);
				assert.ok(
					btn.left >= -0.5 && btn.right <= vp.width + 0.5,
					`Expected "${btn.text}" inside ${vp.width}px viewport, got [${btn.left}, ${btn.right}]`
				);
				assert.ok(
					btn.scrollWidth <= btn.clientWidth + 1,
					`Expected "${btn.text}" not to clip horizontally at ${vp.width}px (scrollWidth=${btn.scrollWidth}, clientWidth=${btn.clientWidth})`
				);
				assert.equal(btn.whiteSpace, 'normal');
			}

			// Verify SignupQuestionsSection and CommunicationsStep Toggle labels measure >=44px and toggle on visible label click
			const requiredLabel = page.locator('#question-required-label-question-shirt-1');
			await requiredLabel.scrollIntoViewIfNeeded();
			const requiredInput = page.locator('input[name="question-required-question-shirt-1"]');
			const requiredWrapperHeight = await requiredInput.evaluate(
				(el) => el.closest('label')?.getBoundingClientRect().height ?? 0
			);
			assert.ok(
				requiredWrapperHeight >= 43.5,
				`Expected Required Toggle label height >= 44px at ${vp.width}px, got ${requiredWrapperHeight}px`
			);
			const initialRequired = await requiredInput.isChecked();
			await requiredLabel.click();
			assert.equal(
				await requiredInput.isChecked(),
				!initialRequired,
				`Clicking visible "Required" label text must flip switch at ${vp.width}px`
			);
			await requiredLabel.click();
			assert.equal(await requiredInput.isChecked(), initialRequired);

			const confirmLabel = page.locator('#email-confirm-label-email-reminder-1');
			await confirmLabel.scrollIntoViewIfNeeded();
			const confirmInput = page.locator('input[name="email-confirm-toggle-email-reminder-1"]');
			const confirmWrapperHeight = await confirmInput.evaluate(
				(el) => el.closest('label')?.getBoundingClientRect().height ?? 0
			);
			assert.ok(
				confirmWrapperHeight >= 43.5,
				`Expected confirmation Toggle label height >= 44px at ${vp.width}px, got ${confirmWrapperHeight}px`
			);
			const initialConfirm = await confirmInput.isChecked();
			await confirmLabel.click();
			assert.equal(
				await confirmInput.isChecked(),
				!initialConfirm,
				`Clicking visible "Require attendance confirmation" label text must flip switch at ${vp.width}px`
			);
			await confirmLabel.click();
			assert.equal(await confirmInput.isChecked(), initialConfirm);

			if (screenshotDir) {
				await requiredLabel.scrollIntoViewIfNeeded();
				await page.waitForTimeout(100);
				await page.screenshot({
					path: resolve(screenshotDir, `volunteer-published-edit-${vp.width}px.png`)
				});
			}

			await context.close();
		}

		// Verify HostNotificationSettings and admin/signature Toggle labels flip switches on visible label click with >=44px targets
		const callsitesFixtureId = sharedHarness.registerFixture({});
		const callsitesContext = await browser.newContext({
			viewport: { width: 390, height: 844 },
			hasTouch: true,
			isMobile: true
		});
		const callsitesPage = await callsitesContext.newPage();
		await callsitesPage.goto(
			`${sharedHarness.origin}/__test/toggle-callsites?id=${callsitesFixtureId}`,
			{ waitUntil: 'networkidle' }
		);
		await callsitesPage.waitForFunction(() => window.__TEST_READY === true, null, {
			timeout: 15_000
		});

		for (const check of [
			{
				labelSelector: '#host-notify-register-label',
				inputSelector: 'input[name="host-register"]'
			},
			{
				labelSelector: '#host-notify-cancel-label',
				inputSelector: 'input[name="host-cancel"]'
			},
			{
				labelSelector: '#signature-show-phone-label',
				inputSelector: 'input[aria-labelledby="signature-show-phone-label"]'
			},
			{
				labelSelector: '#signature-show-address-label',
				inputSelector: 'input[aria-labelledby="signature-show-address-label"]'
			}
		]) {
			const labelEl = callsitesPage.locator(check.labelSelector);
			const inputEl = callsitesPage.locator(check.inputSelector);
			await labelEl.scrollIntoViewIfNeeded();
			const wrapperHeight = await inputEl.evaluate(
				(el) => el.closest('label')?.getBoundingClientRect().height ?? 0
			);
			assert.ok(
				wrapperHeight >= 43.5,
				`Expected ${check.labelSelector} Toggle label height >= 44px on coarse pointer, got ${wrapperHeight}px`
			);
			const beforeChecked = await inputEl.isChecked();
			await labelEl.click();
			assert.equal(
				await inputEl.isChecked(),
				!beforeChecked,
				`Expected clicking ${check.labelSelector} to toggle ${check.inputSelector}`
			);
		}

		await callsitesContext.close();
	} finally {
		await browser.close();
	}
});
