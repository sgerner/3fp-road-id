import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { build as buildVite } from 'vite';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');

/** @type {import('playwright').Browser | null} */
let sharedBrowser = null;
/** @type {{ origin: string, close: () => Promise<void> } | null} */
let sharedHarness = null;

function findCachedChromiumExecutables() {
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

/**
 * @param {import('node:test').TestContext} t
 */
async function getBrowserOrSkip(t) {
	if (sharedBrowser) return sharedBrowser;
	const args = [
		'--no-sandbox',
		'--disable-setuid-sandbox',
		'--disable-gpu',
		'--disable-dev-shm-usage'
	];
	try {
		sharedBrowser = await chromium.launch({ headless: true, args });
		return sharedBrowser;
	} catch {
		const executablePath = [
			...findCachedChromiumExecutables(),
			'/usr/bin/google-chrome',
			'/usr/bin/google-chrome-stable',
			'/usr/bin/chromium',
			'/usr/bin/chromium-browser'
		].find((candidate) => existsSync(candidate));
		if (!executablePath) {
			t.skip('No Chromium executable available for Playwright test');
			return null;
		}
		sharedBrowser = await chromium.launch({ headless: true, executablePath, args });
		return sharedBrowser;
	}
}

before(async () => {
	const clientCacheDir = mkdtempSync(join(tmpdir(), 'volunteer-profile-focus-vite-'));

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
				state: {},
				error: null
			};
			export const navigating = { to: null };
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
		'$env/dynamic/public': `
			export const env = {};
		`,
		'$app/navigation': `
			export async function goto(url) {
				const next = url instanceof URL ? url.toString() : String(url);
				window.history.replaceState(window.history.state, '', next);
				globalThis.__ROUTE_HREF = window.location.href;
			}
			export function afterNavigate() {}
			export function beforeNavigate() {}
			export function onNavigate() {}
			export function replaceState(url) {
				const next = url instanceof URL ? url.toString() : String(url);
				window.history.replaceState(window.history.state, '', next);
				globalThis.__ROUTE_HREF = window.location.href;
			}
			export function pushState() {}
			export async function invalidate() {}
			export async function invalidateAll() {}
			export async function refreshAll() {}
			export async function preloadData() {}
			export async function preloadCode() {}
		`,
		'$app/forms': `
			export function enhance(form) {
				const onSubmit = (event) => event.preventDefault();
				form?.addEventListener('submit', onSubmit);
				return {
					destroy() {
						form?.removeEventListener('submit', onSubmit);
					}
				};
			}
		`,
		'virtual:signup-management-wrapper.svelte': `
			<script>
				import SignupManagement from '/src/lib/components/volunteer/manage/SignupManagement.svelte';

				let { initialProps = {} } = $props();
				let selectedStatus = $state(initialProps.selectedStatus ?? 'all');
				let selectedActivity = $state(initialProps.selectedActivity ?? 'all');
				let selectedShift = $state(initialProps.selectedShift ?? 'all');
				let searchTerm = $state(initialProps.searchTerm ?? '');
			</script>

			<SignupManagement
				{...initialProps}
				{selectedStatus}
				{selectedActivity}
				{selectedShift}
				{searchTerm}
				onStatusChange={(value) => (selectedStatus = value)}
				onActivityChange={(value) => (selectedActivity = value)}
				onShiftChange={(value) => (selectedShift = value)}
				onSearch={(value) => (searchTerm = value)}
			/>
		`,
		'virtual:toolbar-select-only-wrapper.svelte': `
			<script>
				import ManageFilterToolbar from '/src/lib/components/volunteer/manage/ManageFilterToolbar.svelte';
				import { tick } from 'svelte';

				let toolbarRef = $state(null);
				let selectedActivity = $state('opp-1');
			</script>

			<ManageFilterToolbar
				bind:this={toolbarRef}
				sticky={false}
				filters={[
					{
						id: 'activity',
						label: 'Activity',
						value: selectedActivity,
						options: [
							{ value: 'all', label: 'All activities' },
							{ value: 'opp-1', label: 'Check-In Crew' }
						],
						onChange: (value) => (selectedActivity = value)
					}
				]}
			>
				{#snippet summary()}
					{#if selectedActivity !== 'all'}
						<button
							type="button"
							onclick={async () => {
								selectedActivity = 'all';
								await tick();
								toolbarRef?.focusPrimaryControl?.();
							}}
						>
							Show All
						</button>
					{/if}
				{/snippet}
			</ManageFilterToolbar>
		`,
		'virtual:roles-step-wrapper.svelte': `
			<script>
				import RolesStep from '/src/lib/components/volunteer/RolesStep.svelte';

				let { initialOpportunities = [], blockRemoveOpportunityId = null } = $props();
				let opportunities = $state(structuredClone(initialOpportunities));

				function onRemoveOpportunity(id) {
					if (blockRemoveOpportunityId && String(id) === String(blockRemoveOpportunityId)) {
						return;
					}
					opportunities = opportunities.filter((op) => op.id !== id);
				}

				function onRemoveShift(opportunityId, shiftId) {
					opportunities = opportunities.map((op) =>
						op.id === opportunityId
							? { ...op, shifts: (op.shifts ?? []).filter((shift) => shift.id !== shiftId) }
							: op
					);
				}
			</script>

			<RolesStep
				{opportunities}
				opportunityTypeOptions={[{ value: 'coordination', label: 'Coordination' }]}
				{onRemoveOpportunity}
				{onRemoveShift}
			/>
		`,
		'virtual:signup-questions-wrapper.svelte': `
			<script>
				import SignupQuestionsSection from '/src/lib/components/volunteer/SignupQuestionsSection.svelte';

				let { initialQuestions = [], showHeader = false } = $props();
				let customQuestions = $state(structuredClone(initialQuestions));

				function onRemoveQuestion(id) {
					customQuestions = customQuestions.filter((q) => q.id !== id);
				}

				function onUpdateQuestion(id, patch) {
					customQuestions = customQuestions.map((q) => (q.id === id ? { ...q, ...patch } : q));
				}
			</script>

			<SignupQuestionsSection
				{customQuestions}
				{showHeader}
				opportunities={[{ id: 'opp-1', title: 'Course Marshal' }]}
				fieldTypeOptions={['text', 'select', 'multiselect', 'checkbox']}
				{onRemoveQuestion}
				{onUpdateQuestion}
			/>
		`,
		'virtual:communications-step-wrapper.svelte': `
			<script>
				import CommunicationsStep from '/src/lib/components/volunteer/CommunicationsStep.svelte';

				let { initialEmails = [], showSectionHeaders = true } = $props();
				let eventEmails = $state(structuredClone(initialEmails));

				function onRemoveEmail(id) {
					eventEmails = eventEmails.filter((email) => email.id !== id);
				}
			</script>

			<CommunicationsStep
				{eventEmails}
				{showSectionHeaders}
				showCustomQuestionsSection={false}
				showScheduledEmailsSection={true}
				showImmediateEmailOption={false}
				showHostNotifications={false}
				showSentHistory={false}
				manageBeforeUnload={false}
				eventDetails={{ title: 'Spring Bike Valet' }}
				emailTypeOptions={['reminder', 'thank_you', 'follow_up']}
				{onRemoveEmail}
			/>
		`,
		'virtual:volunteer-profile-focus-entry': `
			import { flushSync, mount, tick, unmount } from 'svelte';
			import '/src/app.css';
			import VolunteerGroupsPage from '/src/routes/volunteer/groups/+page.svelte';
			import VolunteerEventDetailPage from '/src/routes/volunteer/[slug]/+page.svelte';
			import ProfilePage from '/src/routes/profile/+page.svelte';
			import SignupManagementWrapper from 'virtual:signup-management-wrapper.svelte';
			import ToolbarSelectOnlyWrapper from 'virtual:toolbar-select-only-wrapper.svelte';
			import RolesStepWrapper from 'virtual:roles-step-wrapper.svelte';
			import SignupQuestionsWrapper from 'virtual:signup-questions-wrapper.svelte';
			import CommunicationsStepWrapper from 'virtual:communications-step-wrapper.svelte';

			const ROUTES = {
				'/volunteer/groups': VolunteerGroupsPage,
				'/volunteer/spring-bike-valet': VolunteerEventDetailPage,
				'/profile': ProfilePage,
				'/__test/signup-management': SignupManagementWrapper,
				'/__test/toolbar-select-only': ToolbarSelectOnlyWrapper,
				'/__test/roles-step': RolesStepWrapper,
				'/__test/signup-questions': SignupQuestionsWrapper,
				'/__test/communications-step': CommunicationsStepWrapper
			};

			let activeInstance = null;

			globalThis.__mountRoute = async ({ pathname, data = null, form = null, componentProps = null }) => {
				const Component = ROUTES[pathname];
				if (!Component) throw new Error('Unknown route: ' + pathname);
				const appTarget = document.getElementById('app');
				if (activeInstance) {
					unmount(activeInstance);
					activeInstance = null;
				}
				appTarget.innerHTML = '';
				window.scrollTo(0, 0);
				window.history.replaceState(null, '', pathname);
				globalThis.__ROUTE_HREF = new URL(pathname, window.location.origin).href;
				globalThis.__PAGE_DATA = data ?? {};

				const resolvedProps = componentProps ?? { data, form };
				activeInstance = mount(Component, {
					target: appTarget,
					props: resolvedProps
				});
				flushSync();
				await tick();
			};
			globalThis.__ROUTE_HARNESS_READY = true;
		`
	};

	const buildResult = await buildVite({
		root: ROOT_DIR,
		cacheDir: clientCacheDir,
		publicDir: false,
		configFile: false,
		logLevel: 'error',
		resolve: {
			alias: { '#lib': resolve(ROOT_DIR, 'src/lib') }
		},
		plugins: [
			{
				name: 'volunteer-profile-focus-virtuals',
				enforce: 'pre',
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
			svelte({ configFile: false, preprocess: vitePreprocess() })
		],
		build: {
			write: false,
			minify: false,
			cssCodeSplit: false,
			rollupOptions: {
				input: 'virtual:volunteer-profile-focus-entry',
				output: {
					codeSplitting: false,
					entryFileNames: 'volunteer-profile-focus-client.js',
					assetFileNames: 'volunteer-profile-focus-client.[ext]'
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

	const html = `<!doctype html>
<html lang="en" data-theme="3fp" class="dark">
	<head>
		<meta charset="utf-8" />
		<link rel="stylesheet" href="/volunteer-profile-focus-client.css" />
	</head>
	<body>
		<div id="app" class="app-shell"></div>
		<script type="module" src="/volunteer-profile-focus-client.js"></script>
	</body>
</html>`;

	const server = createHttpServer((req, res) => {
		if (req.url === '/volunteer-profile-focus-client.js') {
			res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
			res.end(jsChunk.code);
			return;
		}
		if (req.url === '/volunteer-profile-focus-client.css') {
			res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
			res.end(typeof cssAsset.source === 'string' ? cssAsset.source : Buffer.from(cssAsset.source));
			return;
		}
		res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
		res.end(html);
	});

	await new Promise((resolveListen) => {
		server.listen(0, '127.0.0.1', () => resolveListen(undefined));
	});
	const address = server.address();
	assert.ok(address && typeof address === 'object', 'Expected HTTP server address');

	sharedHarness = {
		origin: `http://127.0.0.1:${address.port}`,
		close: async () => {
			server.closeAllConnections?.();
			await new Promise((resolveClose) => server.close(() => resolveClose(undefined)));
			rmSync(clientCacheDir, { recursive: true, force: true });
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
 * @param {import('playwright').Page} page
 */
async function readActiveElementSummary(page) {
	return page.evaluate(() => {
		const el = document.activeElement;
		return {
			tagName: el?.tagName ?? null,
			id: el?.id ?? '',
			ariaLabel: el?.getAttribute('aria-label') ?? null,
			shiftRemoveId: el?.getAttribute('data-selected-shift-remove') ?? null,
			closestEmailCardId: el?.closest?.('[id^="email-card-"]')?.id ?? '',
			closestShiftStartId: el?.closest?.('.card')?.querySelector?.('input[id^="start-"]')?.id ?? '',
			closestQuestionHeadingId:
				el?.closest?.('.card')?.querySelector?.('h3[id^="question-heading-"]')?.id ?? '',
			text: (el?.textContent ?? '').replace(/\s+/g, ' ').trim(),
			isBody: el === document.body
		};
	});
}

function buildVolunteerGroupsData() {
	const futureStart = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
	const futureEnd = new Date(Date.now() + (7 * 24 + 2) * 60 * 60 * 1000).toISOString();
	return {
		groups: [
			{
				id: 'grp-1',
				slug: 'tempe-bicycle-action-group',
				name: 'Tempe Bicycle Action Group',
				tagline: 'Better biking in Tempe',
				city: 'Tempe',
				state_region: 'AZ',
				country: 'US',
				is_published: true,
				total_event_count: 1,
				events: [
					{
						id: 'evt-1',
						slug: 'tempe-bike-valet',
						title: 'Tempe Community Bike Valet',
						event_start: futureStart,
						event_end: futureEnd,
						timezone: 'America/Phoenix',
						location_name: 'Tempe Beach Park'
					}
				]
			}
		]
	};
}

function buildVolunteerEventDetailData() {
	const base = Date.now() + 7 * 24 * 60 * 60 * 1000;
	const shiftWindow = (offsetHours) => ({
		starts_at: new Date(base + offsetHours * 60 * 60 * 1000).toISOString(),
		ends_at: new Date(base + (offsetHours + 2) * 60 * 60 * 1000).toISOString()
	});

	return {
		user: {
			id: 'vol-1',
			email: 'rider@example.org',
			user_metadata: { full_name: 'Alex Rider' }
		},
		eventFinished: false,
		organizerEmail: 'organizer@example.org',
		hostGroup: null,
		event: {
			id: 'ev-slug-1',
			slug: 'spring-bike-valet',
			title: 'Spring Bike Valet',
			summary: 'Secure bike parking downtown.',
			description: 'Help welcome riders and park bicycles safely.',
			event_start: shiftWindow(0).starts_at,
			event_end: shiftWindow(8).ends_at,
			timezone: 'America/Phoenix',
			location_name: 'Tempe Beach Park',
			contact_email: 'organizer@example.org',
			status: 'published'
		},
		opportunities: [
			{
				id: 'opp-1',
				event_id: 'ev-slug-1',
				title: 'Corral Greeter',
				description: 'Check bikes in and out.',
				opportunity_type: 'coordination',
				shifts: [
					{
						id: 'shift-1',
						opportunity_id: 'opp-1',
						...shiftWindow(0),
						timezone: 'America/Phoenix',
						capacity: 6
					},
					{
						id: 'shift-2',
						opportunity_id: 'opp-1',
						...shiftWindow(2),
						timezone: 'America/Phoenix',
						capacity: 6
					},
					{
						id: 'shift-3',
						opportunity_id: 'opp-1',
						...shiftWindow(4),
						timezone: 'America/Phoenix',
						capacity: 6
					}
				]
			},
			{
				id: 'opp-2',
				event_id: 'ev-slug-1',
				title: 'Route Marshal',
				description: 'Guide riders along the entry lane.',
				opportunity_type: 'coordination',
				shifts: [
					{
						id: 'shift-4',
						opportunity_id: 'opp-2',
						...shiftWindow(6),
						timezone: 'America/Phoenix',
						capacity: 6
					}
				]
			}
		],
		customQuestions: [],
		eventSignups: [],
		userSignups: []
	};
}

function buildSignupManagementProps() {
	const startsAt = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
	const volunteers = [
		{
			id: 'sig-1',
			volunteer_name: 'Alex Rider',
			volunteer_email: 'alex@example.org',
			volunteer_phone: '480-555-0199',
			assignments: [
				{
					id: 'assign-1',
					status: 'approved',
					shiftId: 'shift-1',
					opportunityId: 'opp-1',
					shift_id: 'shift-1',
					opportunity_id: 'opp-1'
				}
			]
		},
		{
			id: 'sig-2',
			volunteer_name: 'Morgan Lee',
			volunteer_email: 'morgan@example.org',
			volunteer_phone: '480-555-0142',
			assignments: [
				{
					id: 'assign-2',
					status: 'approved',
					shiftId: 'shift-2',
					opportunityId: 'opp-2',
					shift_id: 'shift-2',
					opportunity_id: 'opp-2'
				}
			]
		}
	];
	return {
		checkInMode: true,
		volunteers,
		allVolunteers: volunteers,
		customQuestions: [],
		event: {
			id: 'ev-manage-1',
			title: 'Spring Bike Valet',
			timezone: 'America/Phoenix'
		},
		statusFilters: [
			{ value: 'all', label: 'All' },
			{ value: 'approved', label: 'Approved' }
		],
		activityFilters: [
			{ value: 'opp-1', label: 'Check-In Crew' },
			{ value: 'opp-2', label: 'Route Marshals' }
		],
		shiftFilters: [
			{ value: 'shift-1', label: 'Shift 1' },
			{ value: 'shift-2', label: 'Shift 2' }
		],
		shifts: [
			{
				id: 'shift-1',
				opportunityId: 'opp-1',
				opportunityTitle: 'Check-In Crew',
				optionLabel: '8:00 AM – 10:00 AM',
				startsAt,
				timezone: 'America/Phoenix'
			},
			{
				id: 'shift-2',
				opportunityId: 'opp-2',
				opportunityTitle: 'Route Marshals',
				optionLabel: '10:00 AM – 12:00 PM',
				startsAt,
				timezone: 'America/Phoenix'
			}
		]
	};
}

function buildProfileData() {
	return {
		currentUser: { id: 'user-1', email: 'rider@example.com' },
		profile: {
			user_id: 'user-1',
			full_name: 'Jordan Cyclist',
			email: 'rider@example.com',
			avatar_url: null
		},
		roadIdProfile: null,
		context: {
			location: 'Phoenix, AZ',
			interests: ['Advocacy', 'Bikepacking', 'Cargo bikes', 'Tracklocross'],
			recommendation_focus: ['volunteer']
		},
		emergencyContacts: [],
		linkedCodes: [],
		claimedCodes: [],
		recommendationOptions: [
			{ value: 'groups', label: 'Groups' },
			{ value: 'rides', label: 'Rides' },
			{ value: 'volunteer', label: 'Volunteer' }
		],
		interestSuggestions: ['Advocacy', 'Commuting'],
		smsPreferences: { phone: '', enabled: false }
	};
}

test('volunteer groups Clear search restores focus to #search-groups', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
	const page = await context.newPage();
	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'domcontentloaded' });
		await page.waitForFunction(() =>
			Boolean(/** @type {any} */ (globalThis).__ROUTE_HARNESS_READY)
		);
		await page.evaluate((payload) => /** @type {any} */ (globalThis).__mountRoute(payload), {
			pathname: '/volunteer/groups',
			data: buildVolunteerGroupsData()
		});

		const searchInput = page.locator('#search-groups');
		await searchInput.fill('zzzz-no-such-group');

		const clearSearchBtn = page.getByRole('button', { name: 'Clear search', exact: true });
		await clearSearchBtn.focus();
		await clearSearchBtn.click();

		const active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after Clear search on /volunteer/groups'
		);
		assert.equal(active.tagName, 'INPUT');
		assert.equal(active.id, 'search-groups');
		assert.equal(await searchInput.inputValue(), '');
	} finally {
		await context.close();
	}
});

test('VolunteerSelectedShifts restores focus to adjacent shift button, next opportunity button, and complete-signup heading', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
	const page = await context.newPage();
	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'domcontentloaded' });
		await page.waitForFunction(() =>
			Boolean(/** @type {any} */ (globalThis).__ROUTE_HARNESS_READY)
		);
		await page.evaluate((payload) => /** @type {any} */ (globalThis).__mountRoute(payload), {
			pathname: '/volunteer/spring-bike-valet',
			data: buildVolunteerEventDetailData()
		});

		// Select all 4 shifts across the 2 opportunities
		const unselectedShiftButtons = page.locator('button[aria-pressed="false"]');
		assert.equal(await unselectedShiftButtons.count(), 4);
		for (let i = 0; i < 4; i += 1) {
			await unselectedShiftButtons.first().click();
		}

		// 1. Removing first shift (shift-1) focuses next surviving shift (shift-2)
		const removeShift1 = page.locator('button[data-selected-shift-remove="shift-1"]');
		await removeShift1.focus();
		await removeShift1.click();

		let active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after removing shift-1'
		);
		assert.equal(active.tagName, 'BUTTON');
		assert.equal(active.shiftRemoveId, 'shift-2');

		// 2. Removing last shift in opp-1 (shift-3) focuses previous surviving shift (shift-2)
		const removeShift3 = page.locator('button[data-selected-shift-remove="shift-3"]');
		await removeShift3.focus();
		await removeShift3.click();

		active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after removing shift-3'
		);
		assert.equal(active.tagName, 'BUTTON');
		assert.equal(active.shiftRemoveId, 'shift-2');

		// 3. Removing last remaining shift in opp-1 (shift-2) focuses remaining shift in opp-2 (shift-4)
		const removeShift2 = page.locator('button[data-selected-shift-remove="shift-2"]');
		await removeShift2.focus();
		await removeShift2.click();

		active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after emptying opp-1'
		);
		assert.equal(active.tagName, 'BUTTON');
		assert.equal(active.shiftRemoveId, 'shift-4');

		// 4. Removing final selected shift overall (shift-4) focuses #complete-signup-heading
		const removeShift4 = page.locator('button[data-selected-shift-remove="shift-4"]');
		await removeShift4.focus();
		await removeShift4.click();

		active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after removing final shift'
		);
		assert.equal(active.id, 'complete-signup-heading');
	} finally {
		await context.close();
	}
});

test('ManageFilterToolbar and SignupManagement restore focus on mobile drawer close and desktop Show All', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	// Mobile drawer flows (filter change + Show All)
	const mobileContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
	const mobilePage = await mobileContext.newPage();
	try {
		await mobilePage.goto(sharedHarness.origin, { waitUntil: 'domcontentloaded' });
		await mobilePage.waitForFunction(() =>
			Boolean(/** @type {any} */ (globalThis).__ROUTE_HARNESS_READY)
		);
		await mobilePage.evaluate((payload) => /** @type {any} */ (globalThis).__mountRoute(payload), {
			pathname: '/__test/signup-management',
			componentProps: { initialProps: buildSignupManagementProps() }
		});

		const filtersToggle = mobilePage.getByRole('button', { name: /Filters/i });
		await filtersToggle.click();
		assert.equal(await filtersToggle.getAttribute('aria-expanded'), 'true');

		// 1. Selecting a filter inside the mobile drawer closes it and restores focus to Filters toggle
		const mobileActivitySelect = mobilePage.locator('[id$="-mobile-activity"]');
		await mobileActivitySelect.focus();
		await mobileActivitySelect.selectOption('opp-1');

		assert.equal(await filtersToggle.getAttribute('aria-expanded'), 'false');
		let active = await readActiveElementSummary(mobilePage);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after mobile filter change'
		);
		assert.equal(active.tagName, 'BUTTON');
		assert.match(active.text, /Filters/);

		// 2. Clicking mobile Show All inside the drawer clears filters and restores focus to Filters toggle
		await filtersToggle.click();
		assert.equal(await filtersToggle.getAttribute('aria-expanded'), 'true');
		const mobileShowAll = mobilePage
			.locator('[id$="-mobile-filters"]')
			.getByRole('button', { name: /Show All/i });
		await mobileShowAll.focus();
		await mobileShowAll.click();

		assert.equal(await filtersToggle.getAttribute('aria-expanded'), 'false');
		active = await readActiveElementSummary(mobilePage);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after mobile Show All'
		);
		assert.equal(active.tagName, 'BUTTON');
		assert.match(active.text, /Filters/);
	} finally {
		await mobileContext.close();
	}

	// Desktop Show All flows (search input primary + select fallback when no search input)
	const desktopContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
	const desktopPage = await desktopContext.newPage();
	try {
		await desktopPage.goto(sharedHarness.origin, { waitUntil: 'domcontentloaded' });
		await desktopPage.waitForFunction(() =>
			Boolean(/** @type {any} */ (globalThis).__ROUTE_HARNESS_READY)
		);
		await desktopPage.evaluate((payload) => /** @type {any} */ (globalThis).__mountRoute(payload), {
			pathname: '/__test/signup-management',
			componentProps: { initialProps: buildSignupManagementProps() }
		});

		const desktopSearch = desktopPage.locator('input[id$="-search"]:not([id$="-mobile-search"])');
		await desktopSearch.fill('Alex');
		const desktopShowAll = desktopPage.getByRole('button', { name: /Show All/i });
		await desktopShowAll.focus();
		await desktopShowAll.click();

		let active = await readActiveElementSummary(desktopPage);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after desktop Show All'
		);
		assert.equal(active.tagName, 'INPUT');
		assert.equal(active.ariaLabel, 'Search Volunteers');
		assert.equal(await desktopSearch.inputValue(), '');

		// Fallback to first visible filter select when toolbar has no search input
		await desktopPage.evaluate((payload) => /** @type {any} */ (globalThis).__mountRoute(payload), {
			pathname: '/__test/toolbar-select-only',
			componentProps: {}
		});
		const selectOnlyShowAll = desktopPage.getByRole('button', { name: 'Show All', exact: true });
		await selectOnlyShowAll.focus();
		await selectOnlyShowAll.click();

		active = await readActiveElementSummary(desktopPage);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body when falling back to first visible select'
		);
		assert.equal(active.tagName, 'SELECT');
		assert.equal(active.ariaLabel, 'Activity');
	} finally {
		await desktopContext.close();
	}
});

test('profile custom interest chip removal restores focus to adjacent chip or custom interest input', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
	const page = await context.newPage();
	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'domcontentloaded' });
		await page.waitForFunction(() =>
			Boolean(/** @type {any} */ (globalThis).__ROUTE_HARNESS_READY)
		);
		await page.evaluate((payload) => /** @type {any} */ (globalThis).__mountRoute(payload), {
			pathname: '/profile',
			data: buildProfileData()
		});

		// 1. Removing first custom chip ("Bikepacking") focuses next chip ("Cargo bikes")
		const removeFirst = page.getByRole('button', { name: 'Remove custom interest Bikepacking' });
		await removeFirst.focus();
		await removeFirst.click();

		let active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after removing first custom interest'
		);
		assert.equal(active.tagName, 'BUTTON');
		assert.equal(active.ariaLabel, 'Remove custom interest Cargo bikes');

		// 2. Removing last custom chip ("Tracklocross") focuses previous chip ("Cargo bikes")
		const removeLast = page.getByRole('button', { name: 'Remove custom interest Tracklocross' });
		await removeLast.focus();
		await removeLast.click();

		active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after removing last custom interest'
		);
		assert.equal(active.tagName, 'BUTTON');
		assert.equal(active.ariaLabel, 'Remove custom interest Cargo bikes');

		// 3. Removing final custom chip ("Cargo bikes") focuses the Custom interest input
		const removeFinal = page.getByRole('button', { name: 'Remove custom interest Cargo bikes' });
		await removeFinal.focus();
		await removeFinal.click();

		active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after removing final custom interest'
		);
		assert.equal(active.tagName, 'INPUT');
		assert.equal(active.ariaLabel, 'Custom interest');
	} finally {
		await context.close();
	}
});

test('RolesStep restores focus on shift and role removals across non-empty and empty states', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
	const page = await context.newPage();
	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'domcontentloaded' });
		await page.waitForFunction(() =>
			Boolean(/** @type {any} */ (globalThis).__ROUTE_HARNESS_READY)
		);

		const initialOpportunities = [
			{
				id: 'opp-1',
				title: 'Corral Greeter',
				opportunityType: 'coordination',
				description: '',
				shifts: [
					{ id: 'shift-1', startsAt: '', endsAt: '', capacity: '', notes: '' },
					{ id: 'shift-2', startsAt: '', endsAt: '', capacity: '', notes: '' },
					{ id: 'shift-3', startsAt: '', endsAt: '', capacity: '', notes: '' }
				]
			},
			{
				id: 'opp-2',
				title: 'Route Marshal',
				opportunityType: 'coordination',
				description: '',
				shifts: []
			},
			{
				id: 'opp-3',
				title: 'Sweep Rider',
				opportunityType: 'coordination',
				description: '',
				shifts: []
			}
		];

		await page.evaluate((payload) => /** @type {any} */ (globalThis).__mountRoute(payload), {
			pathname: '/__test/roles-step',
			componentProps: { initialOpportunities }
		});

		// 1. Removing first shift (shift-1) focuses next surviving shift (shift-2)
		const removeShift1 = page
			.locator('.card', { has: page.locator('#start-shift-1') })
			.getByRole('button', { name: 'Remove shift', exact: true });
		await removeShift1.focus();
		await removeShift1.click();

		let active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after removing shift-1'
		);
		assert.equal(active.tagName, 'BUTTON');
		assert.equal(active.ariaLabel, 'Remove shift');
		assert.equal(active.closestShiftStartId, 'start-shift-2');

		// 2. Removing last shift (shift-3) focuses previous surviving shift (shift-2)
		const removeShift3 = page
			.locator('.card', { has: page.locator('#start-shift-3') })
			.getByRole('button', { name: 'Remove shift', exact: true });
		await removeShift3.focus();
		await removeShift3.click();

		active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after removing shift-3'
		);
		assert.equal(active.tagName, 'BUTTON');
		assert.equal(active.ariaLabel, 'Remove shift');
		assert.equal(active.closestShiftStartId, 'start-shift-2');

		// 3. Removing final shift (shift-2) focuses "Add another shift"
		const removeShift2 = page
			.locator('.card', { has: page.locator('#start-shift-2') })
			.getByRole('button', { name: 'Remove shift', exact: true });
		await removeShift2.focus();
		await removeShift2.click();

		active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after removing final shift'
		);
		assert.equal(active.tagName, 'BUTTON');
		assert.equal(active.text, 'Add another shift');

		// 4. Removing first role (Corral Greeter) focuses next surviving role (Route Marshal)
		const removeRole1 = page.getByRole('button', {
			name: 'Remove role Corral Greeter',
			exact: true
		});
		await removeRole1.focus();
		await removeRole1.click();

		active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after removing role 1'
		);
		assert.equal(active.tagName, 'BUTTON');
		assert.equal(active.ariaLabel, 'Remove role Route Marshal');

		// 5. Removing last role (Sweep Rider) focuses previous surviving role (Route Marshal)
		const removeRole3 = page.getByRole('button', { name: 'Remove role Sweep Rider', exact: true });
		await removeRole3.focus();
		await removeRole3.click();

		active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after removing last role'
		);
		assert.equal(active.tagName, 'BUTTON');
		assert.equal(active.ariaLabel, 'Remove role Route Marshal');

		// 6. Removing final role (Route Marshal) focuses "Add role"
		const removeRole2 = page.getByRole('button', {
			name: 'Remove role Route Marshal',
			exact: true
		});
		await removeRole2.focus();
		await removeRole2.click();

		active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after removing final role'
		);
		assert.equal(active.tagName, 'BUTTON');
		assert.equal(active.text, 'Add role');

		// 7. When parent does not remove the role, skip focus transfer
		await page.evaluate((payload) => /** @type {any} */ (globalThis).__mountRoute(payload), {
			pathname: '/__test/roles-step',
			componentProps: { initialOpportunities, blockRemoveOpportunityId: 'opp-1' }
		});
		const blockedRemoveRole1 = page.getByRole('button', {
			name: 'Remove role Corral Greeter',
			exact: true
		});
		await blockedRemoveRole1.focus();
		await blockedRemoveRole1.click();

		active = await readActiveElementSummary(page);
		assert.equal(active.ariaLabel, 'Remove role Corral Greeter');
	} finally {
		await context.close();
	}
});

test('SignupQuestionsSection restores focus on option chip and question removals across header/footer modes', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
	const page = await context.newPage();
	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'domcontentloaded' });
		await page.waitForFunction(() =>
			Boolean(/** @type {any} */ (globalThis).__ROUTE_HARNESS_READY)
		);

		const initialQuestions = [
			{
				id: 'q-1',
				label: 'T-shirt size',
				fieldType: 'select',
				isRequired: false,
				helpText: '',
				optionsRaw: 'Small\nMedium\nLarge',
				optionDraft: '',
				opportunityId: ''
			},
			{
				id: 'q-2',
				label: 'Emergency contact',
				fieldType: 'text',
				isRequired: false,
				helpText: '',
				optionsRaw: '',
				optionDraft: '',
				opportunityId: ''
			},
			{
				id: 'q-3',
				label: 'Dietary notes',
				fieldType: 'text',
				isRequired: false,
				helpText: '',
				optionsRaw: '',
				optionDraft: '',
				opportunityId: ''
			}
		];

		await page.evaluate((payload) => /** @type {any} */ (globalThis).__mountRoute(payload), {
			pathname: '/__test/signup-questions',
			componentProps: { initialQuestions, showHeader: false }
		});

		// 1. Removing first option chip (Small) focuses next option chip (Medium)
		const removeSmall = page.getByRole('button', { name: 'Remove option Small', exact: true });
		await removeSmall.focus();
		await removeSmall.click();

		let active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after removing Small'
		);
		assert.equal(active.tagName, 'BUTTON');
		assert.equal(active.ariaLabel, 'Remove option Medium');

		// 2. Removing last option chip (Large) focuses previous option chip (Medium)
		const removeLarge = page.getByRole('button', { name: 'Remove option Large', exact: true });
		await removeLarge.focus();
		await removeLarge.click();

		active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after removing Large'
		);
		assert.equal(active.tagName, 'BUTTON');
		assert.equal(active.ariaLabel, 'Remove option Medium');

		// 3. Removing final option chip (Medium) focuses #question-option-draft-q-1
		const removeMedium = page.getByRole('button', { name: 'Remove option Medium', exact: true });
		await removeMedium.focus();
		await removeMedium.click();

		active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after removing final option'
		);
		assert.equal(active.tagName, 'INPUT');
		assert.equal(active.id, 'question-option-draft-q-1');

		// 4. Removing first question (q-1) focuses next surviving question (q-2)
		const removeQ1 = page
			.locator('.card', { has: page.locator('#question-heading-q-1') })
			.getByRole('button', { name: /Remove question/i });
		await removeQ1.focus();
		await removeQ1.click();

		active = await readActiveElementSummary(page);
		assert.equal(active.isBody, false, 'Focus should not drop to document.body after removing q-1');
		assert.equal(active.tagName, 'BUTTON');
		assert.equal(active.closestQuestionHeadingId, 'question-heading-q-2');

		// 5. Removing last question (q-3) focuses previous surviving question (q-2)
		const removeQ3 = page
			.locator('.card', { has: page.locator('#question-heading-q-3') })
			.getByRole('button', { name: /Remove question/i });
		await removeQ3.focus();
		await removeQ3.click();

		active = await readActiveElementSummary(page);
		assert.equal(active.isBody, false, 'Focus should not drop to document.body after removing q-3');
		assert.equal(active.tagName, 'BUTTON');
		assert.equal(active.closestQuestionHeadingId, 'question-heading-q-2');

		// 6. Removing final question (q-2) with showHeader=false focuses footer "Add question"
		const removeQ2 = page
			.locator('.card', { has: page.locator('#question-heading-q-2') })
			.getByRole('button', { name: /Remove question/i });
		await removeQ2.focus();
		await removeQ2.click();

		active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after removing final question'
		);
		assert.equal(active.tagName, 'BUTTON');
		assert.equal(active.text, 'Add question');

		// 7. Removing final question with showHeader=true focuses header "Add question"
		await page.evaluate((payload) => /** @type {any} */ (globalThis).__mountRoute(payload), {
			pathname: '/__test/signup-questions',
			componentProps: { initialQuestions: [initialQuestions[1]], showHeader: true }
		});
		const removeOnlyQ = page
			.locator('.card', { has: page.locator('#question-heading-q-2') })
			.getByRole('button', { name: /Remove question/i });
		await removeOnlyQ.focus();
		await removeOnlyQ.click();

		active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after removing final question with showHeader=true'
		);
		assert.equal(active.tagName, 'BUTTON');
		assert.equal(active.text, 'Add question');
	} finally {
		await context.close();
	}
});

test('CommunicationsStep restores focus on scheduled email removals including sent-card edge cases', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
	const page = await context.newPage();
	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'domcontentloaded' });
		await page.waitForFunction(() =>
			Boolean(/** @type {any} */ (globalThis).__ROUTE_HARNESS_READY)
		);

		const initialEmails = [
			{
				id: 'email-1',
				emailType: 'reminder',
				sendOffsetMinutes: 1440,
				subject: 'Day before reminder',
				body: 'See you tomorrow.',
				requireConfirmation: false,
				lastSentAt: null
			},
			{
				id: 'email-sent',
				emailType: 'reminder',
				sendOffsetMinutes: 720,
				subject: 'Already sent reminder',
				body: 'Already sent.',
				requireConfirmation: false,
				lastSentAt: '2026-01-01T12:00:00.000Z'
			},
			{
				id: 'email-2',
				emailType: 'reminder',
				sendOffsetMinutes: 240,
				subject: 'Morning reminder',
				body: 'Doors open soon.',
				requireConfirmation: false,
				lastSentAt: null
			},
			{
				id: 'email-3',
				emailType: 'thank_you',
				sendOffsetMinutes: -720,
				subject: 'Thanks for volunteering',
				body: 'Thank you!',
				requireConfirmation: false,
				lastSentAt: null
			}
		];

		// With showSectionHeaders=true
		await page.evaluate((payload) => /** @type {any} */ (globalThis).__mountRoute(payload), {
			pathname: '/__test/communications-step',
			componentProps: { initialEmails, showSectionHeaders: true }
		});

		// 1. Removing email-1 skips email-sent (no Remove button) and focuses email-2 Remove button
		const removeEmail1 = page
			.locator('#email-card-email-1')
			.getByRole('button', { name: 'Remove', exact: true });
		await removeEmail1.focus();
		await removeEmail1.click();

		let active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after removing email-1'
		);
		assert.equal(active.tagName, 'BUTTON');
		assert.equal(active.text, 'Remove');
		assert.equal(active.closestEmailCardId, 'email-card-email-2');

		// 2. Removing last unsent email (email-3) focuses previous removable email (email-2)
		const removeEmail3 = page
			.locator('#email-card-email-3')
			.getByRole('button', { name: 'Remove', exact: true });
		await removeEmail3.focus();
		await removeEmail3.click();

		active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after removing email-3'
		);
		assert.equal(active.tagName, 'BUTTON');
		assert.equal(active.text, 'Remove');
		assert.equal(active.closestEmailCardId, 'email-card-email-2');

		// 3. Removing final removable email (email-2) while email-sent remains focuses header "Add email"
		const removeEmail2 = page
			.locator('#email-card-email-2')
			.getByRole('button', { name: 'Remove', exact: true });
		await removeEmail2.focus();
		await removeEmail2.click();

		active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after removing final removable email'
		);
		assert.equal(active.tagName, 'BUTTON');
		assert.equal(active.text, 'Add email');

		// 4. With showSectionHeaders=false, removing final email focuses footer "Add scheduled email"
		await page.evaluate((payload) => /** @type {any} */ (globalThis).__mountRoute(payload), {
			pathname: '/__test/communications-step',
			componentProps: { initialEmails: [initialEmails[0]], showSectionHeaders: false }
		});
		const removeOnlyEmail = page
			.locator('#email-card-email-1')
			.getByRole('button', { name: 'Remove', exact: true });
		await removeOnlyEmail.focus();
		await removeOnlyEmail.click();

		active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after removing final email with showSectionHeaders=false'
		);
		assert.equal(active.tagName, 'BUTTON');
		assert.equal(active.text, 'Add scheduled email');
	} finally {
		await context.close();
	}
});

test('emergency ID custom allergy, custom medication, and emergency contact removal restore focus', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
	const page = await context.newPage();
	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'domcontentloaded' });
		await page.waitForFunction(() =>
			Boolean(/** @type {any} */ (globalThis).__ROUTE_HARNESS_READY)
		);
		await page.evaluate((payload) => /** @type {any} */ (globalThis).__mountRoute(payload), {
			pathname: '/profile',
			data: {
				...buildProfileData(),
				roadIdProfile: {
					full_name: 'Jordan Cyclist',
					phone: '480-555-0199',
					blood_type: 'O+',
					allergies: 'Bee stings, Ragweed, Strawberries',
					medication: 'Eliquis 5mg, Metformin, Lisinopril'
				},
				emergencyContacts: [
					{
						id: 'contact-1',
						contact_name: 'Alex Rivera',
						contact_phone: '480-555-0101',
						contact_relationship: 'Partner'
					},
					{
						id: 'contact-2',
						contact_name: 'Sam Patel',
						contact_phone: '480-555-0102',
						contact_relationship: 'Sibling'
					},
					{
						id: null,
						contact_name: 'Taylor Brooks',
						contact_phone: '480-555-0103',
						contact_relationship: 'Friend'
					}
				]
			}
		});

		await page.getByRole('tab', { name: /Emergency ID/i }).click();

		// 1. Custom allergies: first -> next, last -> previous, final -> input
		const removeFirstAllergy = page.getByRole('button', {
			name: 'Remove custom allergy Bee stings'
		});
		await removeFirstAllergy.focus();
		await removeFirstAllergy.click();

		let active = await readActiveElementSummary(page);
		assert.equal(active.isBody, false);
		assert.equal(active.tagName, 'BUTTON');
		assert.equal(active.ariaLabel, 'Remove custom allergy Ragweed');

		const removeLastAllergy = page.getByRole('button', {
			name: 'Remove custom allergy Strawberries'
		});
		await removeLastAllergy.focus();
		await removeLastAllergy.click();

		active = await readActiveElementSummary(page);
		assert.equal(active.isBody, false);
		assert.equal(active.tagName, 'BUTTON');
		assert.equal(active.ariaLabel, 'Remove custom allergy Ragweed');

		const removeFinalAllergy = page.getByRole('button', {
			name: 'Remove custom allergy Ragweed'
		});
		await removeFinalAllergy.focus();
		await removeFinalAllergy.click();

		active = await readActiveElementSummary(page);
		assert.equal(active.isBody, false);
		assert.equal(active.tagName, 'INPUT');
		assert.equal(active.ariaLabel, 'Custom allergy');

		// 2. Custom medications: first -> next, last -> previous, final -> input
		const removeFirstMed = page.getByRole('button', {
			name: 'Remove custom medication Eliquis 5mg'
		});
		await removeFirstMed.focus();
		await removeFirstMed.click();

		active = await readActiveElementSummary(page);
		assert.equal(active.isBody, false);
		assert.equal(active.tagName, 'BUTTON');
		assert.equal(active.ariaLabel, 'Remove custom medication Metformin');

		const removeLastMed = page.getByRole('button', {
			name: 'Remove custom medication Lisinopril'
		});
		await removeLastMed.focus();
		await removeLastMed.click();

		active = await readActiveElementSummary(page);
		assert.equal(active.isBody, false);
		assert.equal(active.tagName, 'BUTTON');
		assert.equal(active.ariaLabel, 'Remove custom medication Metformin');

		const removeFinalMed = page.getByRole('button', {
			name: 'Remove custom medication Metformin'
		});
		await removeFinalMed.focus();
		await removeFinalMed.click();

		active = await readActiveElementSummary(page);
		assert.equal(active.isBody, false);
		assert.equal(active.tagName, 'INPUT');
		assert.equal(active.ariaLabel, 'Custom medication');

		// 3. Emergency contacts: first -> next, last -> previous, final -> #new-emergency-contact-name
		const removeFirstContact = page.getByRole('button', {
			name: 'Remove emergency contact Alex Rivera'
		});
		await removeFirstContact.focus();
		await removeFirstContact.click();

		active = await readActiveElementSummary(page);
		assert.equal(active.isBody, false);
		assert.equal(active.tagName, 'BUTTON');
		assert.equal(active.ariaLabel, 'Remove emergency contact Sam Patel');

		const removeLastContact = page.getByRole('button', {
			name: 'Remove emergency contact Taylor Brooks'
		});
		await removeLastContact.focus();
		await removeLastContact.click();

		active = await readActiveElementSummary(page);
		assert.equal(active.isBody, false);
		assert.equal(active.tagName, 'BUTTON');
		assert.equal(active.ariaLabel, 'Remove emergency contact Sam Patel');

		const removeFinalContact = page.getByRole('button', {
			name: 'Remove emergency contact Sam Patel'
		});
		await removeFinalContact.focus();
		await removeFinalContact.click();

		active = await readActiveElementSummary(page);
		assert.equal(active.isBody, false);
		assert.equal(active.tagName, 'INPUT');
		assert.equal(active.id, 'new-emergency-contact-name');
	} finally {
		await context.close();
	}
});

test('emergency ID inline bracelet unlink open, cancel, error, and confirm restore focus', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
	const page = await context.newPage();
	try {
		/** @type {Array<{ code: string, created_at: string }>} */
		let serverCodes = [
			{ code: 'WRIST-101', created_at: '2026-01-01T00:00:00Z' },
			{ code: 'qr-abc123', created_at: '2026-01-02T00:00:00Z' },
			{ code: 'WRIST-202', created_at: '2026-01-03T00:00:00Z' }
		];
		let failNextDelete = true;

		await page.route('**/api/v1/road-id-profile/codes/*', async (route) => {
			if (route.request().method() !== 'DELETE') {
				await route.continue();
				return;
			}
			const url = new URL(route.request().url());
			const code = decodeURIComponent(url.pathname.split('/').pop() || '');
			if (failNextDelete) {
				failNextDelete = false;
				await route.fulfill({
					status: 500,
					contentType: 'application/json',
					body: JSON.stringify({ error: 'Unable to unlink right now.' })
				});
				return;
			}
			serverCodes = serverCodes.filter((item) => item.code !== code);
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					deleted: code.startsWith('qr-'),
					codes: serverCodes
				})
			});
		});

		await page.goto(sharedHarness.origin, { waitUntil: 'domcontentloaded' });
		await page.waitForFunction(() =>
			Boolean(/** @type {any} */ (globalThis).__ROUTE_HARNESS_READY)
		);
		await page.evaluate((payload) => /** @type {any} */ (globalThis).__mountRoute(payload), {
			pathname: '/profile',
			data: {
				...buildProfileData(),
				linkedCodes: serverCodes
			}
		});

		await page.getByRole('tab', { name: /Emergency ID/i }).click();

		// 1. Opening inline confirmation focuses Cancel
		const firstUnlink = page.getByRole('button', { name: 'Unlink bracelet WRIST-101' });
		await firstUnlink.focus();
		await firstUnlink.click();

		let active = await readActiveElementSummary(page);
		assert.equal(active.isBody, false);
		assert.equal(active.tagName, 'BUTTON');
		assert.equal(active.text, 'Cancel');

		// 2. Canceling inline confirmation restores focus to Unlink
		const cancelBtn = page.getByRole('button', { name: 'Cancel', exact: true });
		await cancelBtn.click();

		active = await readActiveElementSummary(page);
		assert.equal(active.isBody, false);
		assert.equal(active.tagName, 'BUTTON');
		assert.equal(active.ariaLabel, 'Unlink bracelet WRIST-101');

		// 3. Re-open confirmation and trigger failed DELETE -> restores focus to Cancel
		await firstUnlink.click();
		const confirmBtn = page.getByRole('button', { name: 'Confirm Unlink', exact: true });
		await confirmBtn.focus();
		await confirmBtn.click();
		await page.getByRole('alert').filter({ hasText: 'Unable to unlink right now.' }).waitFor();

		active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after failed bracelet unlink'
		);
		assert.equal(active.tagName, 'BUTTON');
		assert.equal(active.text, 'Cancel');

		// 4. Confirm unlink first bracelet (WRIST-101) -> focuses next row's Unlink (qr-abc123)
		await confirmBtn.focus();
		await confirmBtn.click();
		await page.getByRole('status').filter({ hasText: 'Bracelet WRIST-101 unlinked.' }).waitFor();

		active = await readActiveElementSummary(page);
		assert.equal(active.isBody, false);
		assert.equal(active.tagName, 'BUTTON');
		assert.equal(active.ariaLabel, 'Unlink digital QR code qr-abc123');

		// 5. Confirm unlink last bracelet (WRIST-202) -> focuses previous row's Unlink (qr-abc123)
		const lastUnlink = page.getByRole('button', { name: 'Unlink bracelet WRIST-202' });
		await lastUnlink.focus();
		await lastUnlink.click();
		await page.getByRole('button', { name: 'Confirm Unlink', exact: true }).click();
		await page.getByRole('status').filter({ hasText: 'Bracelet WRIST-202 unlinked.' }).waitFor();

		active = await readActiveElementSummary(page);
		assert.equal(active.isBody, false);
		assert.equal(active.tagName, 'BUTTON');
		assert.equal(active.ariaLabel, 'Unlink digital QR code qr-abc123');

		// 6. A user who moves on while the DELETE is pending keeps their focus
		serverCodes = [...serverCodes, { code: 'WRIST-303', created_at: '2026-01-04T00:00:00Z' }];
		await page.evaluate((payload) => /** @type {any} */ (globalThis).__mountRoute(payload), {
			pathname: '/profile',
			data: { ...buildProfileData(), linkedCodes: serverCodes }
		});
		await page.getByRole('tab', { name: /Emergency ID/i }).click();
		let releaseDelete = () => {};
		const deleteHeld = new Promise((resolveHeld) => {
			releaseDelete = () => resolveHeld(undefined);
		});
		await page.route(
			'**/api/v1/road-id-profile/codes/WRIST-303',
			async (route) => {
				await deleteHeld;
				await route.fallback();
			},
			{ times: 1 }
		);
		await page.getByRole('button', { name: 'Unlink bracelet WRIST-303' }).click();
		await page.getByRole('button', { name: 'Confirm Unlink', exact: true }).click();
		await page.getByRole('tab', { name: /Emergency ID/i }).focus();
		releaseDelete();
		await page.getByRole('status').filter({ hasText: 'Bracelet WRIST-303 unlinked.' }).waitFor();

		active = await readActiveElementSummary(page);
		assert.equal(active.tagName, 'BUTTON');
		assert.match(active.text, /Emergency ID/i);

		// 7. Confirm unlink final code (qr-abc123) -> focuses #claim-bracelet-code
		const finalUnlink = page.getByRole('button', { name: 'Unlink digital QR code qr-abc123' });
		await finalUnlink.click();
		await page.getByRole('button', { name: 'Confirm Unlink', exact: true }).click();
		await page
			.getByRole('status')
			.filter({ hasText: 'Digital QR code qr-abc123 permanently deleted.' })
			.waitFor();

		active = await readActiveElementSummary(page);
		assert.equal(active.isBody, false);
		assert.equal(active.tagName, 'INPUT');
		assert.equal(active.id, 'claim-bracelet-code');
	} finally {
		await context.close();
	}
});
