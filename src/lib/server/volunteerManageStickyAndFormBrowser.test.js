import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { build as buildVite } from 'vite';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');

function buildVolunteerManageFixture() {
	const volunteers = [
		['Marcus Vance', 'm.vance@veloclub.org', '(917) 555-0142', 'checked_in'],
		['Elena Rostova', 'elena.rostova@brooklyncrit.com', '(646) 555-0198', 'approved'],
		['Devon Kowalski', 'dkowalski@wrenchworks.io', '(212) 555-0174', 'checked_in'],
		['Priya Patel', 'priya.patel@hudsonriders.org', '(347) 555-0115', 'approved'],
		['Lucas Mendes', 'lucas.mendes@pelotonops.net', '(917) 555-0163', 'checked_in'],
		['Hannah OConnor', 'h.oconnor@nyccycling.org', '(718) 555-0189', 'approved'],
		['Tariq Al-Mansoor', 'tariq@fixedgearsquad.com', '(646) 555-0131', 'checked_in'],
		['Maya Lin', 'maya.lin@3fp.org', '(602) 555-0144', 'approved'],
		['Jordan Brooks', 'jordan.brooks@3fp.org', '(602) 555-0145', 'approved'],
		['Sofia Ramirez', 'sofia.ramirez@3fp.org', '(602) 555-0146', 'no_show'],
		['Caleb Foster', 'caleb.foster@3fp.org', '(602) 555-0147', 'approved'],
		['Nadia Hassan', 'nadia.hassan@3fp.org', '(602) 555-0148', 'approved']
	];

	return {
		event: {
			id: 'evt-spring-rodeo',
			slug: 'spring-bike-rodeo',
			title: 'Spring Bike Rodeo',
			status: 'published',
			event_start: '2026-05-16T14:00:00.000Z',
			event_end: '2026-05-16T23:00:00.000Z',
			timezone: 'America/Phoenix',
			location_name: 'Central Park Velodrome',
			location_address: '80 W Rio Salado Pkwy, Tempe, AZ 85281',
			summary: 'Corner marshals, registration desk, and neutral support for the rodeo.',
			contact_email: 'ops@3fp.org',
			contact_phone: '(602) 555-0100'
		},
		opportunities: [
			{
				id: 'opp-marshal',
				event_id: 'evt-spring-rodeo',
				title: 'Course Marshal',
				shifts: [
					{
						id: 'shift-morning',
						opportunity_id: 'opp-marshal',
						starts_at: '2026-05-16T15:00:00.000Z',
						ends_at: '2026-05-16T18:00:00.000Z',
						timezone: 'America/Phoenix',
						capacity: 12
					}
				]
			},
			{
				id: 'opp-aid',
				event_id: 'evt-spring-rodeo',
				title: 'Aid Station 1',
				shifts: [
					{
						id: 'shift-midday',
						opportunity_id: 'opp-aid',
						starts_at: '2026-05-16T18:00:00.000Z',
						ends_at: '2026-05-16T21:00:00.000Z',
						timezone: 'America/Phoenix',
						capacity: 8
					}
				]
			}
		],
		signups: volunteers.map(([name, email, phone], idx) => ({
			id: `signup-${idx + 1}`,
			event_id: 'evt-spring-rodeo',
			volunteer_name: name,
			volunteer_email: email,
			volunteer_phone: phone,
			emergency_contact_name: `Contact ${idx + 1}`,
			emergency_contact_phone: `(602) 555-02${String(idx).padStart(2, '0')}`,
			signed_up_at: '2026-05-01T12:00:00.000Z'
		})),
		signupShifts: volunteers.map(([, , , status], idx) => ({
			id: `asgn-${idx + 1}`,
			signup_id: `signup-${idx + 1}`,
			shift_id: idx < 8 ? 'shift-morning' : 'shift-midday',
			status,
			revision: 1
		})),
		signupResponses: [],
		customQuestions: [],
		eventEmails: [],
		profiles: [],
		eventHosts: [],
		groupOwners: [],
		primaryHost: null,
		hostGroup: null,
		organizerEmail: 'ops@3fp.org',
		returnTo: '/volunteer/spring-bike-rodeo/manage?checkin=1',
		user: null
	};
}

async function launchChromiumOrSkip(t) {
	const launchArgs = [
		'--no-sandbox',
		'--disable-gpu',
		'--disable-webgl',
		'--disable-dev-shm-usage'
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

let httpServer = null;
let baseUrl = '';
let manageHarnessJs = '';
let manageHarnessCss = '';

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
		'virtual:volunteer-manage-harness': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import VolunteerManagePage from '/src/routes/volunteer/[slug]/manage/+page.svelte';
			mount(VolunteerManagePage, {
				target: document.getElementById('app'),
				props: { data: window.__FIXTURE_DATA }
			});
			window.__TEST_READY = true;
		`
	};

	const virtualPlugin = {
		name: 'volunteer-manage-sticky-and-form-virtual-modules',
		resolveId(id) {
			if (Object.hasOwn(virtualModules, id)) {
				return `\0${id}`;
			}
			return null;
		},
		load(id) {
			if (id.startsWith('\0')) {
				const key = id.slice(1);
				if (Object.hasOwn(virtualModules, key)) {
					return virtualModules[key];
				}
			}
			return null;
		}
	};

	const cacheDir = mkdtempSync(join(tmpdir(), 'vite-volunteer-manage-sticky-'));
	try {
		const buildResult = await buildVite({
			root: ROOT_DIR,
			cacheDir,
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
		const outputs = Array.isArray(buildResult)
			? buildResult[0].output
			: 'output' in buildResult
				? buildResult.output
				: [];
		for (const item of outputs) {
			if (item.type === 'chunk' && item.fileName === 'manage-harness.js') {
				manageHarnessJs = item.code;
			} else if (item.type === 'asset' && item.fileName === 'manage-harness.css') {
				manageHarnessCss =
					typeof item.source === 'string' ? item.source : Buffer.from(item.source).toString('utf8');
			}
		}
	} finally {
		rmSync(cacheDir, { recursive: true, force: true });
	}

	httpServer = http.createServer((req, res) => {
		const reqPath = new URL(req.url || '/', 'http://127.0.0.1').pathname;
		if (reqPath === '/__test/manage-harness.js') {
			res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
			res.end(manageHarnessJs);
			return;
		}
		if (reqPath === '/__test/manage-harness.css') {
			res.setHeader('Content-Type', 'text/css; charset=utf-8');
			res.end(manageHarnessCss);
			return;
		}
		if (reqPath === '/__volunteer-manage-harness') {
			res.setHeader('Content-Type', 'text/html; charset=utf-8');
			res.end(`<!doctype html>
<html lang="en" data-theme="3fp" data-mode="dark" class="dark">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<title>Volunteer Manage Harness</title>
	<link rel="stylesheet" href="/__test/manage-harness.css" />
</head>
<body class="bg-surface-950 text-surface-50 m-0">
	<div id="shell" style="--app-header-height: 73px; min-height: 220vh;">
		<header
			data-test-app-header
			style="position: sticky; top: 0; z-index: 60; height: 73px; display: flex; align-items: center; padding: 0 16px; background: #18181b; border-bottom: 1px solid #3f3f46; font-weight: 800; letter-spacing: 0.08em; text-transform: uppercase;"
		>
			3 Feet Please · Volunteer Ops
		</header>
		<main id="app"></main>
	</div>
	<script type="module" src="/__test/manage-harness.js"></script>
</body>
</html>`);
			return;
		}
		res.statusCode = 404;
		res.end('Not found');
	});

	await new Promise((resolveListen) =>
		httpServer.listen(0, '127.0.0.1', () => resolveListen(undefined))
	);
	const address = httpServer.address();
	const port = typeof address === 'object' && address ? address.port : 0;
	baseUrl = `http://127.0.0.1:${port}`;
});

after(async () => {
	if (httpServer) {
		await new Promise((resolveClose) => httpServer.close(() => resolveClose(undefined)));
		httpServer = null;
	}
});

test('desktop check-in toolbar stacks directly below sticky management header on scroll and resize, and resets offset on mobile', async (t) => {
	const browser = await launchChromiumOrSkip(t);
	if (!browser) return;

	try {
		const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
		const page = await context.newPage();
		const fixture = buildVolunteerManageFixture();

		await page.addInitScript((data) => {
			/** @type {any} */ (window).__FIXTURE_DATA = data;
		}, fixture);

		await page.goto(`${baseUrl}/__volunteer-manage-harness`, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => /** @type {any} */ (window).__TEST_READY === true);
		await page.waitForSelector('[data-manage-sticky-header]');
		await page.waitForSelector('[data-manage-filter-toolbar]');

		// Scroll down the roster at 1280x800
		await page.evaluate(() => window.scrollTo(0, 600));
		await page.waitForTimeout(150);

		const desktopMetrics = await page.evaluate(() => {
			const shell = document.querySelector('[data-manage-page-shell]');
			const header = document.querySelector('[data-manage-sticky-header]');
			const toolbar = document.querySelector('[data-manage-filter-toolbar]');
			const appHeader = document.querySelector('[data-test-app-header]');
			if (!shell || !header || !toolbar || !appHeader) return null;
			return {
				cssVar: getComputedStyle(shell).getPropertyValue('--manage-header-height').trim(),
				appHeaderBottom: appHeader.getBoundingClientRect().bottom,
				headerTop: header.getBoundingClientRect().top,
				headerBottom: header.getBoundingClientRect().bottom,
				headerHeight: header.getBoundingClientRect().height,
				toolbarTop: toolbar.getBoundingClientRect().top,
				toolbarBottom: toolbar.getBoundingClientRect().bottom
			};
		});

		assert.ok(desktopMetrics, 'Expected management shell, sticky header, and filter toolbar');
		assert.ok(
			Number.parseInt(desktopMetrics.cssVar, 10) >= Math.floor(desktopMetrics.headerHeight),
			`Expected --manage-header-height (${desktopMetrics.cssVar}) to match header height (${desktopMetrics.headerHeight})`
		);
		assert.ok(
			desktopMetrics.toolbarTop >= desktopMetrics.headerBottom - 0.5,
			`Toolbar top (${desktopMetrics.toolbarTop}) must not overlap sticky header bottom (${desktopMetrics.headerBottom})`
		);
		assert.ok(
			Math.abs(desktopMetrics.toolbarTop - desktopMetrics.headerBottom) <= 1.5,
			`Toolbar top (${desktopMetrics.toolbarTop}) should sit directly below header bottom (${desktopMetrics.headerBottom}) without a gap`
		);

		if (process.env.CAPTURE_VOLUNTEER_MANAGE_SCREENSHOTS === '1') {
			await page.screenshot({
				path: '/tmp/volunteer-manage-desktop-checkin-scrolled.png',
				fullPage: false
			});
		}

		// Resize to a narrower desktop width where summary metadata wraps taller
		await page.setViewportSize({ width: 1030, height: 800 });
		await page.evaluate(() => window.scrollTo(0, 650));
		await page.waitForTimeout(200);

		const resizedMetrics = await page.evaluate(() => {
			const shell = document.querySelector('[data-manage-page-shell]');
			const header = document.querySelector('[data-manage-sticky-header]');
			const toolbar = document.querySelector('[data-manage-filter-toolbar]');
			if (!shell || !header || !toolbar) return null;
			return {
				cssVar: getComputedStyle(shell).getPropertyValue('--manage-header-height').trim(),
				headerBottom: header.getBoundingClientRect().bottom,
				headerHeight: header.getBoundingClientRect().height,
				toolbarTop: toolbar.getBoundingClientRect().top
			};
		});

		assert.ok(resizedMetrics);
		assert.ok(
			resizedMetrics.toolbarTop >= resizedMetrics.headerBottom - 0.5,
			`After desktop resize, toolbar top (${resizedMetrics.toolbarTop}) must not overlap header bottom (${resizedMetrics.headerBottom})`
		);
		assert.ok(
			Math.abs(resizedMetrics.toolbarTop - resizedMetrics.headerBottom) <= 1.5,
			`After desktop resize, toolbar top (${resizedMetrics.toolbarTop}) should track header bottom (${resizedMetrics.headerBottom})`
		);

		// Below desktop breakpoint (< 1024px), --manage-header-height resets to 0px and toolbar pins at app header height
		await page.setViewportSize({ width: 390, height: 844 });
		await page.evaluate(() => window.scrollTo(0, 700));
		await page.waitForTimeout(200);

		const mobileMetrics = await page.evaluate(() => {
			const shell = document.querySelector('[data-manage-page-shell]');
			const toolbar = document.querySelector('[data-manage-filter-toolbar]');
			const appHeader = document.querySelector('[data-test-app-header]');
			if (!shell || !toolbar || !appHeader) return null;
			return {
				cssVar: getComputedStyle(shell).getPropertyValue('--manage-header-height').trim(),
				appHeaderBottom: appHeader.getBoundingClientRect().bottom,
				toolbarTop: toolbar.getBoundingClientRect().top
			};
		});

		assert.ok(mobileMetrics);
		assert.equal(mobileMetrics.cssVar, '0px', 'Below 1024px, --manage-header-height must be 0px');
		assert.ok(
			Math.abs(mobileMetrics.toolbarTop - mobileMetrics.appHeaderBottom) <= 1.5,
			`On mobile, sticky toolbar top (${mobileMetrics.toolbarTop}) should remain pinned below app header (${mobileMetrics.appHeaderBottom})`
		);

		await context.close();
	} finally {
		await browser.close();
	}
});

test('manual volunteer drawer preserves typed contact fields during email edits and clears only untouched profile fields', async (t) => {
	const browser = await launchChromiumOrSkip(t);
	if (!browser) return;

	try {
		const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
		const page = await context.newPage();
		const fixture = buildVolunteerManageFixture();
		fixture.returnTo = '/volunteer/spring-bike-rodeo/manage';

		const profilesByQuery = {
			'jane@veloclub.org': [
				{
					id: 'prof-jane',
					user_id: 'user-jane',
					email: 'jane@veloclub.org',
					full_name: 'Jane Profile',
					phone: '(480) 555-0111',
					emergency_contact_name: 'Morgan Profile',
					emergency_contact_phone: '(480) 555-0122'
				}
			]
		};

		await page.route('**/api/v1/volunteer-event-hosts*', async (route) => {
			const reqUrl = new URL(route.request().url());
			const lookup = (reqUrl.searchParams.get('lookup_email') || '').trim().toLowerCase();
			const matches = Object.entries(profilesByQuery)
				.filter(([email]) => email.includes(lookup))
				.flatMap(([, rows]) => rows);
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ data: matches })
			});
		});

		await page.addInitScript((data) => {
			/** @type {any} */ (window).__FIXTURE_DATA = data;
		}, fixture);

		await page.goto(`${baseUrl}/__volunteer-manage-harness`, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => /** @type {any} */ (window).__TEST_READY === true);

		// Open Add a volunteer drawer
		await page.getByRole('button', { name: /Add Volunteer/i }).click();
		await page.waitForSelector('#add-email');

		// 1. Type Full name and Phone BEFORE typing Email
		await page.fill('#add-name', 'Alex Manual');
		await page.fill('#add-phone', '(602) 555-0199');
		await page.fill('#add-email', 'alex.typo@exmple.org');

		assert.equal(await page.inputValue('#add-name'), 'Alex Manual');
		assert.equal(await page.inputValue('#add-phone'), '(602) 555-0199');

		// 2. Fix a typo in Email — manually typed fields remain intact
		await page.fill('#add-email', 'alex@example.org');
		assert.equal(await page.inputValue('#add-name'), 'Alex Manual');
		assert.equal(await page.inputValue('#add-phone'), '(602) 555-0199');

		// 3. Type matching email prefix, leave Phone blank, keep Name manual, and pick suggestion
		await page.fill('#add-phone', '');
		await page.fill('#add-email', 'jane@veloclub.org');
		await page.waitForTimeout(350);

		const suggestionButton = page.getByRole('button', { name: /Jane Profile/i });
		await suggestionButton.waitFor({ state: 'visible' });
		await suggestionButton.click();

		// Blank phone was populated from profile; manual name was preserved; inline action appears
		assert.equal(await page.inputValue('#add-name'), 'Alex Manual');
		assert.equal(await page.inputValue('#add-phone'), '(480) 555-0111');
		const useProfileBtn = page.getByRole('button', { name: 'Use profile details' });
		await useProfileBtn.waitFor({ state: 'visible' });

		if (process.env.CAPTURE_VOLUNTEER_MANAGE_SCREENSHOTS === '1') {
			await useProfileBtn.scrollIntoViewIfNeeded();
			await page.waitForTimeout(100);
			await page.screenshot({
				path: '/tmp/volunteer-manage-add-drawer-preserved.png',
				fullPage: false
			});
		}

		// 4. Changing email away from selectedProfile clears untouched profile phone, keeps manual name
		await page.fill('#add-email', 'other@veloclub.org');
		assert.equal(await page.inputValue('#add-name'), 'Alex Manual');
		assert.equal(await page.inputValue('#add-phone'), '');

		// 5. Re-select Jane and click "Use profile details" to explicitly overwrite manual name
		await page.fill('#add-email', 'jane@veloclub.org');
		await page.waitForTimeout(350);
		await page.getByRole('button', { name: /Jane Profile/i }).click();
		await page.getByRole('button', { name: 'Use profile details' }).click();
		assert.equal(await page.inputValue('#add-name'), 'Jane Profile');
		assert.equal(await page.inputValue('#add-phone'), '(480) 555-0111');

		await context.close();
	} finally {
		await browser.close();
	}
});
