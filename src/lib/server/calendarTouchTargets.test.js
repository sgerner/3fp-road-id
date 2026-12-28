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
import { build as buildVite } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../..');
const MIN_TOUCH_TARGET_PX = 44;
const DESKTOP_CELL_HEIGHT_PX = 128;
const MIN_WCAG_AA_CONTRAST = 4.5;

const FUTURE_YEAR = new Date().getUTCFullYear() + 1;
const FUTURE_MONTH = '06';
const FUTURE_MONTH_PARAM = `${FUTURE_YEAR}-${FUTURE_MONTH}`;
const JUNE_HAS_TRAILING_OUT_OF_MONTH = new Date(Date.UTC(FUTURE_YEAR, 5, 30)).getUTCDay() !== 6;
const CONTRAST_MONTH_PARAM = JUNE_HAS_TRAILING_OUT_OF_MONTH
	? FUTURE_MONTH_PARAM
	: `${FUTURE_YEAR}-07`;
const OUT_OF_MONTH_EVENT_DATE = JUNE_HAS_TRAILING_OUT_OF_MONTH
	? `${FUTURE_YEAR}-07-01`
	: `${FUTURE_YEAR}-08-01`;

/** @type {{ origin: string, close: () => Promise<void> } | null} */
let calendarHarness = null;
/** @type {import('playwright').Browser | null} */
let sharedBrowser = null;

function findCachedPlaywrightShells() {
	const cacheDirs = [
		process.env.PLAYWRIGHT_BROWSERS_PATH,
		path.join(os.homedir(), '.cache/ms-playwright')
	].filter(Boolean);
	/** @type {string[]} */
	const paths = [];
	for (const baseDir of cacheDirs) {
		if (!baseDir || !fs.existsSync(baseDir)) continue;
		try {
			const entries = fs.readdirSync(baseDir).sort().reverse();
			for (const entry of entries) {
				if (entry.startsWith('chromium_headless_shell-')) {
					paths.push(
						path.join(baseDir, entry, 'chrome-headless-shell-linux64/chrome-headless-shell')
					);
				} else if (entry.startsWith('chromium-')) {
					paths.push(path.join(baseDir, entry, 'chrome-linux64/chrome'));
					paths.push(path.join(baseDir, entry, 'chrome-linux/chrome'));
				}
			}
		} catch {
			// Ignore unreadable cache dirs and fall through to system browsers.
		}
	}
	return paths;
}

/**
 * @param {{ skip: (msg?: string) => void }} t
 */
async function getSharedBrowserOrSkip(t) {
	if (sharedBrowser) return sharedBrowser;
	const launchArgs = [
		'--no-sandbox',
		'--disable-setuid-sandbox',
		'--disable-gpu',
		'--disable-dev-shm-usage',
		'--disable-extensions',
		'--disable-background-networking',
		'--disable-webgl',
		'--disable-webgl2'
	];
	try {
		sharedBrowser = await chromium.launch({
			headless: true,
			args: launchArgs
		});
		return sharedBrowser;
	} catch {
		const candidates = [
			...findCachedPlaywrightShells(),
			'/usr/bin/google-chrome',
			'/usr/bin/google-chrome-stable',
			'/usr/bin/chromium',
			'/usr/bin/chromium-browser'
		];
		const executablePath = candidates.find((candidate) => fs.existsSync(candidate));
		if (!executablePath) {
			t.skip('No Chromium or Chrome executable available for Playwright rendering test');
			return null;
		}
		sharedBrowser = await chromium.launch({
			headless: true,
			executablePath,
			args: launchArgs
		});
		return sharedBrowser;
	}
}

async function startCalendarHarness() {
	const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), '3fp-calendar-touch-vite-'));
	const futureYear = FUTURE_YEAR;
	const futureMonth = FUTURE_MONTH;
	const futureMonthParam = FUTURE_MONTH_PARAM;
	const outOfMonthEventDate = OUT_OF_MONTH_EVENT_DATE;

	/** @type {Record<string, string>} */
	const virtualModules = {
		'virtual:app-env': `
			export const browser = true;
			export const dev = false;
			export const building = false;
			export const version = 'test';
		`,
		'virtual:app-navigation': `
			export function afterNavigate() {}
			export function beforeNavigate() {}
			export async function goto() {}
			export function replaceState() {}
		`,
		'virtual:app-state': `
			export const navigating = { to: null, from: null, type: null };
			export const page = {
				get url() {
					return new URL(window.location.href);
				}
			};
		`,
		'virtual:StubDirectoryMapExplorer.svelte': `
			<div data-testid="stub-map-explorer"></div>
		`,
		'virtual:RideCalendarHarness.svelte': `
			<script>
				import RidePage from '/src/routes/ride/+page.svelte';

				const calendarEvents = [
					{
						id: 'ride-1',
						occurrenceId: 'occ-1',
						slug: 'tempe-coffee-spin',
						title: 'Tempe Coffee Spin With Extra Long Community Route Title That Must Truncate',
						nextOccurrenceStart: '${futureYear}-${futureMonth}-15T15:30:00Z',
						nextOccurrenceEnd: '${futureYear}-${futureMonth}-15T17:30:00Z',
						timezone: 'America/Phoenix',
						difficultyLevels: [{ name: 'Casual' }],
						group: { id: 'g-1', slug: 'tempe-bag', name: 'Tempe BAG', city: 'Tempe', state_region: 'AZ' }
					},
					{
						id: 'ride-2',
						occurrenceId: 'occ-2',
						slug: 'canal-path-cruiser',
						title: 'Western Canal Path Cruiser Across Downtown Tempe And Scottsdale',
						nextOccurrenceStart: '${futureYear}-${futureMonth}-15T18:30:00Z',
						nextOccurrenceEnd: '${futureYear}-${futureMonth}-15T20:00:00Z',
						timezone: 'America/Phoenix',
						difficultyLevels: [{ name: 'Beginner' }],
						group: { id: 'g-1', slug: 'tempe-bag', name: 'Tempe BAG', city: 'Tempe', state_region: 'AZ' }
					},
					{
						id: 'ride-3',
						occurrenceId: 'occ-3',
						slug: 'papago-sunset-loop',
						title: 'Papago Sunset Loop Fast Group Roll',
						nextOccurrenceStart: '${futureYear}-${futureMonth}-15T21:30:00Z',
						nextOccurrenceEnd: '${futureYear}-${futureMonth}-15T23:00:00Z',
						timezone: 'America/Phoenix',
						difficultyLevels: [{ name: 'Challenging' }],
						group: { id: 'g-1', slug: 'tempe-bag', name: 'Tempe BAG', city: 'Tempe', state_region: 'AZ' }
					},
					{
						id: 'ride-4',
						occurrenceId: 'occ-4',
						slug: 'mill-ave-night-roll',
						title: 'Mill Avenue Night Roll',
						nextOccurrenceStart: '${futureYear}-${futureMonth}-15T23:00:00Z',
						nextOccurrenceEnd: '${futureYear}-${futureMonth}-16T00:30:00Z',
						timezone: 'America/Phoenix',
						difficultyLevels: [{ name: 'Casual' }],
						group: { id: 'g-1', slug: 'tempe-bag', name: 'Tempe BAG', city: 'Tempe', state_region: 'AZ' }
					},
					{
						id: 'ride-5',
						occurrenceId: 'occ-5',
						slug: 'rio-salado-morning',
						title: 'Rio Salado Morning Spin',
						nextOccurrenceStart: '${futureYear}-${futureMonth}-16T16:00:00Z',
						nextOccurrenceEnd: '${futureYear}-${futureMonth}-16T17:30:00Z',
						timezone: 'America/Phoenix',
						difficultyLevels: [{ name: 'Casual' }],
						group: { id: 'g-1', slug: 'tempe-bag', name: 'Tempe BAG', city: 'Tempe', state_region: 'AZ' }
					},
					{
						id: 'ride-out-of-month',
						occurrenceId: 'occ-out-of-month',
						slug: 'next-month-sunrise-roll',
						title: 'Next Month Sunrise Roll',
						nextOccurrenceStart: '${outOfMonthEventDate}T15:30:00Z',
						nextOccurrenceEnd: '${outOfMonthEventDate}T17:00:00Z',
						timezone: 'America/Phoenix',
						difficultyLevels: [{ name: 'Casual' }],
						group: { id: 'g-1', slug: 'tempe-bag', name: 'Tempe BAG', city: 'Tempe', state_region: 'AZ' }
					}
				];

				const data = {
					rides: calendarEvents,
					calendarEvents,
					mapPoints: [],
					totalRides: calendarEvents.length,
					browsableRides: calendarEvents.length,
					safetyCeiling: 1000,
					defaultMonth: '${futureMonthParam}',
					activeMonth: '${futureMonthParam}',
					difficultyOptions: ['Beginner', 'Casual', 'Challenging', 'Expert'],
					filters: {
						view: 'calendar'
					}
				};
			</script>

			<div class="app-shell bg-surface-950 text-surface-50 min-h-screen">
				<main class="mx-auto max-w-6xl px-4 py-6">
					<RidePage {data} />
				</main>
			</div>
		`,
		'virtual:VolunteerCalendarHarness.svelte': `
			<script>
				import VolunteerEventsExplorer from '#lib/components/volunteer/VolunteerEventsExplorer.svelte';

				const eventsData = [
					{
						id: 'vol-1',
						slug: 'tempe-bike-valet-morning',
						title: 'Tempe Farmers Market Bike Valet With Extra Long Volunteer Shift Title',
						event_start: '${futureYear}-${futureMonth}-15T15:30:00Z',
						event_end: '${futureYear}-${futureMonth}-15T18:00:00Z',
						timezone: 'America/Phoenix',
						status: 'published',
						location_name: 'Tempe Beach Park',
						city: 'Tempe',
						state_region: 'AZ'
					},
					{
						id: 'vol-2',
						slug: 'helmet-fit-clinic-midday',
						title: 'Community Youth Helmet Fit Clinic And Safety Check Station',
						event_start: '${futureYear}-${futureMonth}-15T18:30:00Z',
						event_end: '${futureYear}-${futureMonth}-15T20:30:00Z',
						timezone: 'America/Phoenix',
						status: 'published',
						location_name: 'Kiwanis Park',
						city: 'Tempe',
						state_region: 'AZ'
					},
					{
						id: 'vol-3',
						slug: 'light-giveaway-dusk',
						title: 'Evening Bike Light Giveaway And Visibility Outreach',
						event_start: '${futureYear}-${futureMonth}-15T21:30:00Z',
						event_end: '${futureYear}-${futureMonth}-15T23:00:00Z',
						timezone: 'America/Phoenix',
						status: 'published',
						location_name: 'Mill Ave',
						city: 'Tempe',
						state_region: 'AZ'
					},
					{
						id: 'vol-4',
						slug: 'route-marshal-night',
						title: 'Downtown Route Marshal Shift',
						event_start: '${futureYear}-${futureMonth}-15T23:00:00Z',
						event_end: '${futureYear}-${futureMonth}-16T01:00:00Z',
						timezone: 'America/Phoenix',
						status: 'published',
						location_name: 'Downtown Tempe',
						city: 'Tempe',
						state_region: 'AZ'
					},
					{
						id: 'vol-5',
						slug: 'trail-cleanup-wednesday',
						title: 'Canal Path Cleanup Crew',
						event_start: '${futureYear}-${futureMonth}-16T16:00:00Z',
						event_end: '${futureYear}-${futureMonth}-16T18:00:00Z',
						timezone: 'America/Phoenix',
						status: 'published',
						location_name: 'Western Canal',
						city: 'Tempe',
						state_region: 'AZ'
					},
					{
						id: 'vol-out-of-month',
						slug: 'next-month-bike-valet',
						title: 'Next Month Community Bike Valet',
						event_start: '${outOfMonthEventDate}T15:30:00Z',
						event_end: '${outOfMonthEventDate}T18:00:00Z',
						timezone: 'America/Phoenix',
						status: 'published',
						location_name: 'Tempe Beach Park',
						city: 'Tempe',
						state_region: 'AZ'
					}
				];
			</script>

			<div class="app-shell bg-surface-950 text-surface-50 min-h-screen">
				<main class="mx-auto max-w-6xl px-4 py-6">
					<VolunteerEventsExplorer {eventsData} />
				</main>
			</div>
		`,
		'virtual:calendar-harness-entry': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import RideCalendarHarness from 'virtual:RideCalendarHarness.svelte';
			import VolunteerCalendarHarness from 'virtual:VolunteerCalendarHarness.svelte';

			document.documentElement.dataset.theme = '3fp';
			document.documentElement.classList.add('dark');

			const target = document.getElementById('app');
			if (window.location.pathname === '/volunteer') {
				mount(VolunteerCalendarHarness, { target });
			} else {
				mount(RideCalendarHarness, { target });
			}
			window.__CALENDAR_READY = true;
		`
	};

	/** @type {(req: http.IncomingMessage, res: http.ServerResponse) => void} */
	let requestListener = (_req, res) => {
		res.statusCode = 503;
		res.end('Harness starting');
	};
	const server = http.createServer((req, res) => requestListener(req, res));

	let cleanedUp = false;
	const cleanupResources = async () => {
		if (cleanedUp) return;
		cleanedUp = true;
		server.closeAllConnections?.();
		if (server.listening) {
			await new Promise((resolveClose) => server.close(() => resolveClose(undefined)));
		}
		fs.rmSync(viteCacheDir, { recursive: true, force: true });
	};

	try {
		await new Promise((resolveListen, rejectListen) => {
			server.once('error', rejectListen);
			server.listen(0, '127.0.0.1', () => {
				server.removeListener('error', rejectListen);
				resolveListen(undefined);
			});
		});
		const address = server.address();
		if (!address || typeof address === 'string') {
			throw new Error('Expected TCP server address');
		}

		const buildResult = await buildVite({
			root: REPO_ROOT,
			cacheDir: viteCacheDir,
			publicDir: false,
			configFile: false,
			logLevel: 'error',
			resolve: {
				alias: {
					'#lib': path.resolve(REPO_ROOT, 'src/lib')
				}
			},
			plugins: [
				{
					name: 'calendar-touch-virtual-harness',
					enforce: 'pre',
					resolveId(id) {
						if (id === '$app/env') return '\0virtual:app-env';
						if (id === '$app/navigation') return '\0virtual:app-navigation';
						if (id === '$app/state') return '\0virtual:app-state';
						if (
							id === '#lib/components/map/DirectoryMapExplorer.svelte' ||
							id.endsWith('/src/lib/components/map/DirectoryMapExplorer.svelte')
						) {
							return '\0virtual:StubDirectoryMapExplorer.svelte';
						}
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
				svelte({ configFile: false, preprocess: vitePreprocess() }),
				tailwindcss()
			],
			build: {
				write: false,
				minify: false,
				cssCodeSplit: false,
				rollupOptions: {
					input: 'virtual:calendar-harness-entry',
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
			throw new Error('Expected in-memory harness.js and harness.css outputs');
		}

		const rawHtml = `<!doctype html>
<html lang="en" data-theme="3fp" class="dark">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<title>Calendar Touch Targets Harness</title>
	<link rel="stylesheet" href="/__harness/harness.css" />
</head>
<body>
	<div id="app"></div>
	<script type="module" src="/__harness/harness.js"></script>
</body>
</html>`;

		requestListener = (req, res) => {
			const reqUrl = new URL(req.url || '/', `http://127.0.0.1:${address.port}`);
			if (reqUrl.pathname === '/__harness/harness.js') {
				res.statusCode = 200;
				res.setHeader('content-type', 'text/javascript; charset=utf-8');
				res.end(harnessJs);
				return;
			}
			if (reqUrl.pathname === '/__harness/harness.css') {
				res.statusCode = 200;
				res.setHeader('content-type', 'text/css; charset=utf-8');
				res.end(harnessCss);
				return;
			}
			res.statusCode = 200;
			res.setHeader('content-type', 'text/html; charset=utf-8');
			res.end(rawHtml);
		};

		return {
			origin: `http://127.0.0.1:${address.port}`,
			close: cleanupResources
		};
	} catch (error) {
		await cleanupResources();
		throw error;
	}
}

before(async () => {
	calendarHarness = await startCalendarHarness();
});

after(async () => {
	if (sharedBrowser) {
		await sharedBrowser.close();
		sharedBrowser = null;
	}
	if (calendarHarness) {
		await calendarHarness.close();
		calendarHarness = null;
	}
});

/**
 * @param {import('playwright').Page} page
 * @param {string} routePath
 */
async function openCalendarRoute(page, routePath) {
	assert.ok(calendarHarness, 'Expected calendar harness to be running');
	await page.goto(`${calendarHarness.origin}${routePath}`, { waitUntil: 'domcontentloaded' });
	await page.waitForFunction(() => /** @type {any} */ (window).__CALENDAR_READY === true, null, {
		timeout: 15000
	});
	await page.waitForSelector('table tbody td a', { timeout: 15000 });
}

test('coarse-pointer tablet calendars (/ride and /volunteer) expand day cells, enforce 44px links without clipping, and avoid horizontal overflow', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser) return;

	const futureMonthParam = `${new Date().getUTCFullYear() + 1}-06`;
	const routes = [
		{ name: 'ride', path: `/ride?view=calendar&month=${futureMonthParam}` },
		{ name: 'volunteer', path: '/volunteer?view=calendar' }
	];
	const viewports = [
		{ name: 'tablet-640x900', width: 640, height: 900 },
		{ name: 'tablet-768x1024', width: 768, height: 1024 }
	];

	for (const route of routes) {
		for (const vp of viewports) {
			const context = await browser.newContext({
				viewport: { width: vp.width, height: vp.height },
				hasTouch: true,
				isMobile: true
			});
			const page = await context.newPage();

			try {
				await openCalendarRoute(page, route.path);
				await page.waitForSelector('table tbody td button[aria-haspopup="dialog"]', {
					timeout: 15000
				});

				const metrics = await page.evaluate(() => {
					const table = document.querySelector('table');
					const overflowBtn = document.querySelector(
						'table tbody td button[aria-haspopup="dialog"]'
					);
					const fourItemCell = overflowBtn?.parentElement;
					const linkList = fourItemCell?.querySelector(':scope > div:nth-child(2)');
					if (
						!(table instanceof HTMLElement) ||
						!(overflowBtn instanceof HTMLElement) ||
						!(fourItemCell instanceof HTMLElement) ||
						!(linkList instanceof HTMLElement)
					) {
						return null;
					}

					const tableRect = table.getBoundingClientRect();
					const cellRect = fourItemCell.getBoundingClientRect();
					const btnRect = overflowBtn.getBoundingClientRect();
					const allLinks = Array.from(
						table.querySelectorAll('tbody td > div > div:nth-child(2) > a')
					).map((el) => {
						const rect = el.getBoundingClientRect();
						return {
							text: (el.textContent || '').trim(),
							height: rect.height,
							width: rect.width
						};
					});
					const fourItemLinks = Array.from(linkList.querySelectorAll(':scope > a')).map((el) => {
						const rect = el.getBoundingClientRect();
						return {
							text: (el.textContent || '').trim(),
							height: rect.height,
							bottom: rect.bottom,
							right: rect.right,
							overflowX: getComputedStyle(el).overflowX
						};
					});

					return {
						coarsePointer: window.matchMedia('(pointer: coarse)').matches,
						innerWidth: window.innerWidth,
						docScrollWidth: document.documentElement.scrollWidth,
						tableRight: tableRect.right,
						cellHeight: cellRect.height,
						cellRight: cellRect.right,
						cellBottom: cellRect.bottom,
						cellScrollHeight: fourItemCell.scrollHeight,
						cellClientHeight: fourItemCell.clientHeight,
						listOverflowY: getComputedStyle(linkList).overflowY,
						listScrollHeight: linkList.scrollHeight,
						listClientHeight: linkList.clientHeight,
						btnWidth: btnRect.width,
						btnHeight: btnRect.height,
						btnBottom: btnRect.bottom,
						allLinks,
						fourItemLinks
					};
				});

				const label = `${route.name}@${vp.name}`;
				assert.ok(metrics, `[${label}] expected calendar table metrics`);
				assert.equal(metrics.coarsePointer, true, `[${label}] expected coarse pointer media query`);
				assert.ok(
					metrics.docScrollWidth <= metrics.innerWidth + 1,
					`[${label}] document overflows horizontally: ${metrics.docScrollWidth}px > ${metrics.innerWidth}px`
				);
				assert.ok(
					metrics.tableRight <= metrics.innerWidth + 1,
					`[${label}] calendar table overflows viewport: ${metrics.tableRight}px > ${metrics.innerWidth}px`
				);
				assert.ok(metrics.allLinks.length >= 4, `[${label}] expected at least 4 rendered links`);
				for (const link of metrics.allLinks) {
					assert.ok(
						link.height >= MIN_TOUCH_TARGET_PX - 0.5,
						`[${label}] calendar link "${link.text}" height ${link.height}px < ${MIN_TOUCH_TARGET_PX}px`
					);
				}

				assert.equal(
					metrics.fourItemLinks.length,
					3,
					`[${label}] expected 3 visible links in 4-item day cell`
				);
				assert.ok(
					metrics.cellHeight > DESKTOP_CELL_HEIGHT_PX,
					`[${label}] expected 4-item coarse-pointer cell to expand beyond ${DESKTOP_CELL_HEIGHT_PX}px, got ${metrics.cellHeight}px`
				);
				assert.equal(
					metrics.listOverflowY,
					'visible',
					`[${label}] expected coarse-pointer link list overflow-y: visible`
				);
				assert.ok(
					metrics.cellScrollHeight <= metrics.cellClientHeight + 1 &&
						metrics.listScrollHeight <= metrics.listClientHeight + 1,
					`[${label}] 4-item cell or link list clips content: ${JSON.stringify({
						cellScrollHeight: metrics.cellScrollHeight,
						cellClientHeight: metrics.cellClientHeight,
						listScrollHeight: metrics.listScrollHeight,
						listClientHeight: metrics.listClientHeight
					})}`
				);
				for (const link of metrics.fourItemLinks) {
					assert.ok(
						link.bottom <= metrics.cellBottom + 1,
						`[${label}] link "${link.text}" clips past cell bottom (${link.bottom} > ${metrics.cellBottom})`
					);
					assert.ok(
						link.right <= metrics.cellRight + 1 && link.overflowX === 'hidden',
						`[${label}] link "${link.text}" overflows cell horizontally (right=${link.right}, cellRight=${metrics.cellRight}, overflowX=${link.overflowX})`
					);
				}
				assert.ok(
					metrics.btnHeight >= MIN_TOUCH_TARGET_PX - 0.5 &&
						metrics.btnWidth >= MIN_TOUCH_TARGET_PX - 0.5,
					`[${label}] overflow button below 44x44px: ${metrics.btnWidth}x${metrics.btnHeight}`
				);
				assert.ok(
					metrics.btnBottom <= metrics.cellBottom + 1,
					`[${label}] overflow button clips past cell bottom (${metrics.btnBottom} > ${metrics.cellBottom})`
				);

				// Verify CalendarDayOverflow dialog still opens cleanly and shows all 4 items
				await page.locator('table tbody td button[aria-haspopup="dialog"]').first().click();
				await page.waitForSelector('dialog[open] li a', { timeout: 5000 });
				const dialogLinkCount = await page.locator('dialog[open] li a').count();
				assert.equal(dialogLinkCount, 4, `[${label}] expected 4 links inside overflow dialog`);
			} finally {
				await context.close();
			}
		}
	}
});

test('desktop fine-pointer calendars (/ride and /volunteer) preserve fixed 128px h-32 cells and compact links', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser) return;

	const futureMonthParam = `${new Date().getUTCFullYear() + 1}-06`;
	const routes = [
		{ name: 'ride', path: `/ride?view=calendar&month=${futureMonthParam}` },
		{ name: 'volunteer', path: '/volunteer?view=calendar' }
	];

	for (const route of routes) {
		const context = await browser.newContext({
			viewport: { width: 1280, height: 900 },
			hasTouch: false,
			isMobile: false
		});
		const page = await context.newPage();

		try {
			await openCalendarRoute(page, route.path);
			await page.waitForSelector('table tbody td button[aria-haspopup="dialog"]', {
				timeout: 15000
			});

			const metrics = await page.evaluate(() => {
				const table = document.querySelector('table');
				const overflowBtn = document.querySelector('table tbody td button[aria-haspopup="dialog"]');
				const fourItemCell = overflowBtn?.parentElement;
				const firstLink = fourItemCell?.querySelector('a');
				const linkList = fourItemCell?.querySelector(':scope > div:nth-child(2)');
				if (
					!(table instanceof HTMLElement) ||
					!(fourItemCell instanceof HTMLElement) ||
					!(firstLink instanceof HTMLElement) ||
					!(linkList instanceof HTMLElement)
				) {
					return null;
				}
				return {
					coarsePointer: window.matchMedia('(pointer: coarse)').matches,
					cellHeight: fourItemCell.getBoundingClientRect().height,
					linkHeight: firstLink.getBoundingClientRect().height,
					listOverflowY: getComputedStyle(linkList).overflowY,
					docScrollWidth: document.documentElement.scrollWidth,
					innerWidth: window.innerWidth
				};
			});

			assert.ok(metrics, `[${route.name}@desktop] expected desktop calendar metrics`);
			assert.equal(metrics.coarsePointer, false, `[${route.name}@desktop] expected fine pointer`);
			assert.equal(
				Math.round(metrics.cellHeight),
				DESKTOP_CELL_HEIGHT_PX,
				`[${route.name}@desktop] expected desktop day cell to stay ${DESKTOP_CELL_HEIGHT_PX}px (h-32), got ${metrics.cellHeight}px`
			);
			assert.ok(
				metrics.linkHeight > 0 && metrics.linkHeight < MIN_TOUCH_TARGET_PX,
				`[${route.name}@desktop] expected desktop calendar link to stay compact (<44px), got ${metrics.linkHeight}px`
			);
			assert.equal(
				metrics.listOverflowY,
				'auto',
				`[${route.name}@desktop] expected desktop link list to preserve overflow-y: auto`
			);
			assert.ok(
				metrics.docScrollWidth <= metrics.innerWidth + 1,
				`[${route.name}@desktop] unexpected horizontal overflow`
			);
		} finally {
			await context.close();
		}
	}
});

test('calendars (/ride and /volunteer) render out-of-month cells at full opacity and meet WCAG 2.1 AA 4.50:1 contrast', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser) return;

	const routes = [
		{ name: 'ride', path: `/ride?view=calendar&month=${CONTRAST_MONTH_PARAM}` },
		{ name: 'volunteer', path: `/volunteer?view=calendar&month=${CONTRAST_MONTH_PARAM}` }
	];

	for (const route of routes) {
		const desktopContext = await browser.newContext({
			viewport: { width: 1280, height: 900 },
			hasTouch: false,
			isMobile: false
		});
		const desktopPage = await desktopContext.newPage();

		try {
			await openCalendarRoute(desktopPage, route.path);

			const report = await desktopPage.evaluate(() => {
				const canvas = document.createElement('canvas');
				canvas.width = 1;
				canvas.height = 1;
				const ctx = canvas.getContext('2d', { willReadFrequently: true });
				if (!ctx) return null;
				const context2d = ctx;

				/** @param {string} colorStr */
				function parseColor(colorStr) {
					context2d.clearRect(0, 0, 1, 1);
					context2d.fillStyle = 'rgba(0, 0, 0, 0)';
					context2d.fillStyle = colorStr;
					context2d.fillRect(0, 0, 1, 1);
					const [r, g, b, a] = context2d.getImageData(0, 0, 1, 1).data;
					return { r, g, b, a: a / 255 };
				}

				/**
				 * @param {{ r: number, g: number, b: number, a: number }} fg
				 * @param {{ r: number, g: number, b: number, a: number }} bg
				 */
				function compositeOver(fg, bg) {
					const outA = fg.a + bg.a * (1 - fg.a);
					if (outA <= 0) return { r: 0, g: 0, b: 0, a: 0 };
					return {
						r: (fg.r * fg.a + bg.r * bg.a * (1 - fg.a)) / outA,
						g: (fg.g * fg.a + bg.g * bg.a * (1 - fg.a)) / outA,
						b: (fg.b * fg.a + bg.b * bg.a * (1 - fg.a)) / outA,
						a: outA
					};
				}

				/** @param {number} channel */
				function toLinear(channel) {
					const s = channel / 255;
					return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
				}

				/** @param {{ r: number, g: number, b: number }} rgb */
				function relativeLuminance(rgb) {
					return 0.2126 * toLinear(rgb.r) + 0.7152 * toLinear(rgb.g) + 0.0722 * toLinear(rgb.b);
				}

				/** @param {Element} el */
				function measureElement(el) {
					const style = getComputedStyle(el);
					const fgSelf = parseColor(style.color);
					const bgSelf = parseColor(style.backgroundColor);
					const selfOpacity = Number.parseFloat(style.opacity);

					let textPixel = compositeOver(fgSelf, bgSelf);
					let bgPixel = bgSelf;
					textPixel = { ...textPixel, a: textPixel.a * selfOpacity };
					bgPixel = { ...bgPixel, a: bgPixel.a * selfOpacity };

					let effectiveOpacity = selfOpacity;
					let cur = el.parentElement;
					while (cur) {
						const curStyle = getComputedStyle(cur);
						const curBg = parseColor(curStyle.backgroundColor);
						const curOpacity = Number.parseFloat(curStyle.opacity);
						effectiveOpacity *= curOpacity;
						textPixel = compositeOver(textPixel, curBg);
						bgPixel = compositeOver(bgPixel, curBg);
						textPixel = { ...textPixel, a: textPixel.a * curOpacity };
						bgPixel = { ...bgPixel, a: bgPixel.a * curOpacity };
						cur = cur.parentElement;
					}

					const rootFallback = { r: 17, g: 17, b: 17, a: 1 };
					const finalFg = compositeOver(textPixel, rootFallback);
					const finalBg = compositeOver(bgPixel, rootFallback);
					const l1 = relativeLuminance(finalFg);
					const l2 = relativeLuminance(finalBg);
					const contrast = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);

					return {
						text: (el.textContent || '').trim(),
						opacity: selfOpacity,
						effectiveOpacity,
						backgroundColor: style.backgroundColor,
						contrast
					};
				}

				const allCells = Array.from(document.querySelectorAll('table tbody td'));
				const inMonthCells = allCells.filter((td) => td.classList.contains('bg-surface-950'));
				const outOfMonthCells = allCells.filter((td) => td.classList.contains('bg-surface-900'));

				const outOfMonthCellStats = outOfMonthCells.map((td) => {
					const style = getComputedStyle(td);
					const dateNumber = td.querySelector('div > div:first-child');
					const links = Array.from(td.querySelectorAll('a'));
					const noRides = Array.from(td.querySelectorAll('p')).find(
						(p) => (p.textContent || '').trim() === 'No rides'
					);
					return {
						opacity: Number.parseFloat(style.opacity),
						backgroundColor: style.backgroundColor,
						dateNumber: dateNumber ? measureElement(dateNumber) : null,
						links: links.map((a) => measureElement(a)),
						noRides: noRides ? measureElement(noRides) : null
					};
				});

				const inMonthBg = inMonthCells[0]
					? getComputedStyle(inMonthCells[0]).backgroundColor
					: null;
				const inMonthLinks = inMonthCells.flatMap((td) =>
					Array.from(td.querySelectorAll('a')).map((a) => measureElement(a))
				);
				const inMonthNoRides = inMonthCells
					.flatMap((td) => Array.from(td.querySelectorAll('p')))
					.filter((p) => (p.textContent || '').trim() === 'No rides')
					.map((p) => measureElement(p));

				const heroMetricLabels = Array.from(document.querySelectorAll('span'))
					.filter((span) => /^\d{2}\s*\/\s*Metric$/i.test((span.textContent || '').trim()))
					.map((span) => measureElement(span));

				return {
					inMonthCount: inMonthCells.length,
					outOfMonthCount: outOfMonthCells.length,
					inMonthBg,
					outOfMonthCellStats,
					inMonthLinks,
					inMonthNoRides,
					heroMetricLabels
				};
			});

			const label = `${route.name}@desktop`;
			assert.ok(report, `[${label}] expected contrast report`);
			assert.ok(report.inMonthCount > 0, `[${label}] expected in-month cells`);
			assert.ok(report.outOfMonthCount > 0, `[${label}] expected out-of-month cells`);

			let outOfMonthLinkCount = 0;
			let outOfMonthNoRidesCount = 0;
			for (const cell of report.outOfMonthCellStats) {
				assert.equal(
					cell.opacity,
					1,
					`[${label}] out-of-month <td> must render at full opacity, got ${cell.opacity}`
				);
				assert.notEqual(
					cell.backgroundColor,
					report.inMonthBg,
					`[${label}] out-of-month <td> should remain visually distinct from in-month <td>`
				);
				assert.ok(cell.dateNumber, `[${label}] expected date number in out-of-month cell`);
				assert.equal(
					cell.dateNumber.effectiveOpacity,
					1,
					`[${label}] out-of-month date number must have effective opacity 1`
				);
				assert.ok(
					cell.dateNumber.contrast >= MIN_WCAG_AA_CONTRAST,
					`[${label}] out-of-month date number contrast ${cell.dateNumber.contrast.toFixed(2)}:1 < ${MIN_WCAG_AA_CONTRAST}:1`
				);
				for (const link of cell.links) {
					outOfMonthLinkCount += 1;
					assert.equal(
						link.effectiveOpacity,
						1,
						`[${label}] out-of-month event link "${link.text}" must have effective opacity 1`
					);
					assert.ok(
						link.contrast >= MIN_WCAG_AA_CONTRAST,
						`[${label}] out-of-month event link "${link.text}" contrast ${link.contrast.toFixed(2)}:1 < ${MIN_WCAG_AA_CONTRAST}:1`
					);
				}
				if (cell.noRides) {
					outOfMonthNoRidesCount += 1;
					assert.equal(
						cell.noRides.effectiveOpacity,
						1,
						`[${label}] out-of-month "No rides" label must have effective opacity 1`
					);
					assert.ok(
						cell.noRides.contrast >= MIN_WCAG_AA_CONTRAST,
						`[${label}] out-of-month "No rides" contrast ${cell.noRides.contrast.toFixed(2)}:1 < ${MIN_WCAG_AA_CONTRAST}:1`
					);
				}
			}

			assert.ok(
				outOfMonthLinkCount >= 1,
				`[${label}] expected at least one rendered event link in an out-of-month cell`
			);
			assert.ok(report.inMonthLinks.length >= 1, `[${label}] expected in-month event links`);
			for (const link of report.inMonthLinks) {
				assert.ok(
					link.contrast >= MIN_WCAG_AA_CONTRAST,
					`[${label}] in-month event link "${link.text}" contrast ${link.contrast.toFixed(2)}:1 < ${MIN_WCAG_AA_CONTRAST}:1`
				);
			}

			if (route.name === 'ride') {
				assert.ok(
					report.inMonthNoRides.length >= 1,
					`[${label}] expected in-month "No rides" labels`
				);
				assert.ok(
					outOfMonthNoRidesCount >= 1,
					`[${label}] expected out-of-month "No rides" labels`
				);
				for (const item of report.inMonthNoRides) {
					assert.equal(
						item.effectiveOpacity,
						1,
						`[${label}] in-month "No rides" label must have effective opacity 1`
					);
					assert.ok(
						item.contrast >= MIN_WCAG_AA_CONTRAST,
						`[${label}] in-month "No rides" contrast ${item.contrast.toFixed(2)}:1 < ${MIN_WCAG_AA_CONTRAST}:1`
					);
				}
			}

			if (route.name === 'volunteer') {
				assert.ok(
					report.heroMetricLabels.length >= 1,
					`[${label}] expected volunteer hero metric labels`
				);
				for (const metricLabel of report.heroMetricLabels) {
					assert.equal(
						metricLabel.effectiveOpacity,
						1,
						`[${label}] hero metric label "${metricLabel.text}" must have effective opacity 1`
					);
					assert.ok(
						metricLabel.contrast >= MIN_WCAG_AA_CONTRAST,
						`[${label}] hero metric label "${metricLabel.text}" contrast ${metricLabel.contrast.toFixed(2)}:1 < ${MIN_WCAG_AA_CONTRAST}:1`
					);
				}
			}
		} finally {
			await desktopContext.close();
		}
	}
});
