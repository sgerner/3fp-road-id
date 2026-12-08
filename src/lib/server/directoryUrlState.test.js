import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { build as buildVite, createServer as createViteServer } from 'vite';
import { DIRECTORY_STATES_BY_COUNTRY, US_STATE_OPTIONS } from '#lib/geo/usStates.js';
import {
	applyGroupsUrlState,
	applyLearnUrlState,
	applyRideUrlState,
	applyVolunteerUrlState,
	countAdvancedGroupFilters,
	countOverflowGroupTypes,
	createDirectoryUrlSyncController,
	formatMonthParam,
	isFocusInsideContainer,
	isInputFocused,
	mapGroupPointWithBadge,
	parseGroupsUrlState,
	parseLearnUrlState,
	parseMonthParam,
	parseRideUrlState,
	parseVolunteerUrlState,
	resolveGroupMapBadge,
	resolveSyncedInputValue
} from '#lib/url/directoryUrlState.js';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');

/** @type {any} */
let groupsHarnessPromise = null;
/** @type {import('playwright').Browser | null} */
let sharedBrowser = null;

/**
 * @param {any} t
 */
async function getSharedChromiumOrSkip(t) {
	if (sharedBrowser) return sharedBrowser;
	const launchArgs = [
		'--no-sandbox',
		'--disable-gpu',
		'--disable-setuid-sandbox',
		'--disable-dev-shm-usage',
		'--disable-webgl',
		'--disable-webgl2',
		'--host-resolver-rules=MAP *.tile.openstreetmap.org ~NOTFOUND'
	];
	try {
		sharedBrowser = await chromium.launch({
			headless: true,
			args: launchArgs
		});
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
		sharedBrowser = await chromium.launch({
			headless: true,
			executablePath,
			args: launchArgs
		});
		return sharedBrowser;
	}
}

async function getGroupsHarness() {
	if (groupsHarnessPromise) return groupsHarnessPromise;
	groupsHarnessPromise = (async () => {
		/** @type {Record<string, string>} */
		const virtualModules = {
			'virtual:KitState.svelte': `
				<script module>
					let currentUrl = $state(new URL(globalThis.location?.href ?? 'http://127.0.0.1/groups'));
					/** @type {any} */
					let currentNavigatingTo = $state(null);
					/** @type {Record<string, any>} */
					let currentPageData = $state({});

					export const page = {
						get url() {
							return currentUrl;
						},
						get data() {
							return currentPageData;
						}
					};

					export const navigating = {
						get to() {
							return currentNavigatingTo;
						}
					};

					/** @param {string | URL} nextUrl */
					export function __setCurrentUrl(nextUrl) {
						currentUrl = new URL(String(nextUrl), globalThis.location?.origin ?? 'http://127.0.0.1');
					}

					/** @param {Record<string, any>} nextData */
					export function __setCurrentPageData(nextData) {
						currentPageData = nextData ?? {};
					}

					/** @param {any} target */
					export function __setNavigatingTo(target) {
						currentNavigatingTo = target;
					}
				</script>
			`,
			'$app/state': `
				export { navigating, page } from 'virtual:KitState.svelte';
			`,
			'$app/env': `
				export const browser = typeof window !== 'undefined';
				export const dev = false;
				export const building = false;
			`,
			'$app/env/public': `
				export const PUBLIC_GOOGLE_MAPS_API_KEY = '';
				export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
				export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder';
				export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
				export const PUBLIC_TURNSTILE_SITE_KEY = '';
				export const PUBLIC_URL_BASE = 'https://3fp.org';
			`,
			'$app/navigation': `
				import { __setCurrentUrl, __setNavigatingTo } from 'virtual:KitState.svelte';

				const beforeCbs = new Set();
				const afterCbs = new Set();

				export function beforeNavigate(cb) {
					beforeCbs.add(cb);
				}

				export function afterNavigate(cb) {
					afterCbs.add(cb);
				}

				if (typeof window !== 'undefined') {
					window.__GOTO_CALLS = [];
					window.addEventListener('popstate', () => {
						const nav = { type: 'popstate', to: { url: new URL(window.location.href) } };
						for (const cb of beforeCbs) cb(nav);
						__setCurrentUrl(window.location.href);
						window.__SYNC_GROUPS_DATA?.(new URL(window.location.href));
						window.__SYNC_RIDE_DATA?.(new URL(window.location.href));
						for (const cb of afterCbs) cb(nav);
					});
				}

				export async function goto(target, opts = {}) {
					const nextUrl = new URL(String(target), window.location.href);
					window.__GOTO_CALLS.push({
						target: \`\${nextUrl.pathname}\${nextUrl.search}\`,
						opts
					});
					const nav = { type: 'goto', to: { url: nextUrl } };
					for (const cb of beforeCbs) cb(nav);
					await Promise.resolve();
					__setNavigatingTo({ url: nextUrl });
					if (window.__NAV_GATE) {
						await window.__NAV_GATE;
					}
					if (opts.replace) {
						history.replaceState(history.state, '', nextUrl);
					} else {
						history.pushState({}, '', nextUrl);
					}
					__setCurrentUrl(nextUrl);
					window.__SYNC_GROUPS_DATA?.(nextUrl);
					window.__SYNC_RIDE_DATA?.(nextUrl);
					__setNavigatingTo(null);
					for (const cb of afterCbs) cb(nav);
				}
			`,
			'virtual:GroupsHarnessShell.svelte': `
				<script>
					import GroupsPage from '/src/routes/groups/+page.svelte';
					import { parseGroupsUrlState } from '/src/lib/url/directoryUrlState.js';

					const LIMIT = 24;
					const ALL_GROUPS = Array.from({ length: 60 }, (_, idx) => {
						const num = idx + 1;
						return {
							id: \`group-\${num}\`,
							slug: \`desert-peloton-\${num}\`,
							name: \`Desert Peloton Club \${String(num).padStart(2, '0')}\`,
							tagline: 'Weekly no-drop road and gravel rides across central Arizona.',
							city: 'Tempe',
							state_region: idx === 59 ? 'New York' : 'AZ',
							country: 'US',
							cover_photo_url: '',
							logo_url: '',
							latitude: 33.4255,
							longitude: -111.94
						};
					});

					const GROUP_TYPES = [
						{ id: 1, name: 'Cycling Club' },
						{ id: 2, name: 'Advocacy Organization' },
						{ id: 3, name: 'Social Group' }
					];

					function buildDataForUrl(urlInput) {
						const parsed = parseGroupsUrlState(new URL(urlInput).searchParams);
						const filtered = ALL_GROUPS.filter((g) => {
							if (parsed.country && g.country !== parsed.country) return false;
							if (
								parsed.state_region &&
								g.state_region.toLowerCase() !== parsed.state_region.toLowerCase()
							) {
								return false;
							}
							if (parsed.q && !g.name.toLowerCase().includes(parsed.q.toLowerCase())) return false;
							return true;
						});
						const offset = (parsed.page - 1) * LIMIT;
						return {
							groups: filtered.slice(offset, offset + LIMIT),
							totalGroups: filtered.length,
							directoryTotalGroups: ALL_GROUPS.length,
							regionCount: 1,
							mapPoints: [],
							group_types: GROUP_TYPES,
							skill_levels: [{ id: 1, name: 'Casual' }],
							audience_focuses: [{ id: 1, name: 'Beginners' }],
							riding_disciplines: [{ id: 1, name: 'Road' }],
							group_types_map: {},
							proximityActive: false,
							proximityLabel: '',
							filters: {
								...parsed,
								limit: LIMIT
							}
						};
					}

					let data = $state(buildDataForUrl(window.location.href));
					window.__SYNC_GROUPS_DATA = (nextUrl) => {
						data = buildDataForUrl(nextUrl);
					};
				</script>

				<GroupsPage {data} />
			`,
			'virtual:RideHarnessShell.svelte': `
				<script>
					import RideLayout from '/src/routes/ride/+layout.svelte';
					import RidePage from '/src/routes/ride/+page.svelte';
					import { parseRideUrlState } from '/src/lib/url/directoryUrlState.js';
					import { __setCurrentPageData, __setCurrentUrl } from 'virtual:KitState.svelte';

					let { ssrUrl = '' } = $props();

					const LIMIT = 24;
					const DIFFICULTY_OPTIONS = [
						'Beginner',
						'Casual',
						'Challenging',
						'Expert',
						'Uncategorized'
					];
					const CUSTOM_PHOTO_CHALLENGING =
						'data:image/svg+xml;utf8,' +
						encodeURIComponent(
							'<svg xmlns="http://www.w3.org/2000/svg" width="800" height="500"><rect width="800" height="500" fill="#171717"/><rect x="0" y="380" width="800" height="120" fill="#ffd600"/><text x="48" y="210" fill="#fafafa" font-family="sans-serif" font-size="44" font-weight="900">SONORAN DAWN CLIMB</text></svg>'
						);
					const CUSTOM_PHOTO_CASUAL =
						'data:image/svg+xml;utf8,' +
						encodeURIComponent(
							'<svg xmlns="http://www.w3.org/2000/svg" width="800" height="500"><rect width="800" height="500" fill="#1f1638"/><rect x="0" y="380" width="800" height="120" fill="#f50057"/><text x="48" y="210" fill="#fafafa" font-family="sans-serif" font-size="44" font-weight="900">CANAL COFFEE ROLL</text></svg>'
						);

					const ALL_RIDES = Array.from({ length: 964 }, (_, idx) => {
						const num = idx + 1;
						const isCasual = idx === 1 || idx === 4;
						const diffName = isCasual
							? 'Casual'
							: idx % 5 === 0
								? 'Uncategorized'
								: idx % 2 === 0
									? 'Challenging'
									: 'Beginner';
						const discName = idx % 4 === 0 ? 'Uncategorized' : idx % 3 === 0 ? 'Gravel' : 'Road';
						const isClub1 = idx % 3 === 0;
						const start = new Date(Date.UTC(2026, 11, (idx % 20) + 2, 15, 30, 0));
						const end = new Date(start.getTime() + 2 * 3600_000);
						const customImg =
							idx === 2
								? [CUSTOM_PHOTO_CHALLENGING]
								: idx === 4
									? [CUSTOM_PHOTO_CASUAL]
									: [];
						return {
							id: \`ride-\${num}\`,
							slug: \`desert-ride-\${num}\`,
							title:
								idx === 1
									? 'Tempe Gravel Social'
									: idx === 2
										? 'Sonoran Dawn Climb'
										: idx === 4
											? 'Canal Coffee Roll'
											: \`Community Peloton \${String(num).padStart(3, '0')}\`,
							summary: 'Steady group ride welcoming local riders with mid-route water regroup.',
							timezone: 'America/Phoenix',
							hostUserId: idx === 5 ? null : \`user-\${num}\`,
							hostGroupId: isClub1 ? 'group-1' : null,
							startLocationName: isClub1 ? 'Tempe Beach Park' : 'Papago Park Ramada',
							startLocationAddress: isClub1
								? '80 W Rio Salado Pkwy, Tempe, AZ'
								: '625 N Galvin Pkwy, Phoenix, AZ',
							country: 'US',
							state_region: idx === 502 ? 'New Jersey' : 'AZ',
							city: idx === 502 ? 'Long Beach' : isClub1 ? 'Tempe' : 'Phoenix',
							lat: 33.4255 + (idx % 8) * 0.012,
							lng: -111.94 - (idx % 8) * 0.012,
							nextOccurrenceStart: start.toISOString(),
							nextOccurrenceEnd: end.toISOString(),
							recurrenceEnabled: idx % 4 === 0,
							group: isClub1
								? {
										id: 'group-1',
										slug: 'spokes-club-1',
										name: 'Spokes Club 1',
										city: 'Tempe',
										state_region: 'AZ',
										country: 'US'
									}
								: null,
							imageUrls: customImg,
							hasDefaultOnly: idx === 0,
							rideDetails: {
								participant_visibility: idx === 3 ? 'private' : 'public',
								estimated_distance_miles: 24,
								estimated_duration_minutes: 95,
								elevation_gain_feet: idx % 2 === 0 ? 640 : null
							},
							difficultyLevels: [{ id: idx + 1, name: diffName, slug: diffName.toLowerCase() }],
							ridingDisciplines: [{ id: idx + 1, name: discName, slug: discName.toLowerCase() }]
						};
					});

					function buildRideDataForUrl(urlInput) {
						const fallbackOrigin =
							typeof window !== 'undefined' ? window.location.origin : 'https://3fp.org';
						const urlObj = new URL(urlInput || 'https://3fp.org/ride', fallbackOrigin);
						const parsed = parseRideUrlState(urlObj.searchParams, {
							difficultyOptions: DIFFICULTY_OPTIONS
						});
						const filtered = ALL_RIDES.filter((r) => {
							if (
								parsed.difficulty !== 'all' &&
								r.difficultyLevels[0]?.name.toLowerCase() !== parsed.difficulty.toLowerCase()
							) {
								return false;
							}
							if (parsed.needsHost && (r.hostUserId || r.hostGroupId)) return false;
							if (parsed.host_group_id && r.hostGroupId !== parsed.host_group_id) return false;
							if (parsed.country && r.country !== parsed.country) return false;
							if (
								parsed.state_region &&
								r.state_region.toLowerCase() !== parsed.state_region.toLowerCase()
							) {
								return false;
							}
							if (parsed.city && r.city.toLowerCase() !== parsed.city.toLowerCase()) {
								return false;
							}
							if (parsed.q) {
								const hay = \`\${r.title} \${r.summary} \${r.startLocationName} \${r.ridingDisciplines[0]?.name ?? ''}\`.toLowerCase();
								if (!hay.includes(parsed.q.toLowerCase())) return false;
							}
							return true;
						});

						const defaultMonth = '2026-12';
						const activeMonth = parsed.month || defaultMonth;
						const totalPages = Math.max(1, Math.ceil(filtered.length / LIMIT));
						const clampedPage = Math.min(Math.max(1, parsed.page), totalPages);
						const offset = (clampedPage - 1) * LIMIT;

						const featuredCandidate = filtered.find((r) => r.imageUrls.length > 0) ?? null;
						const featuredRide = featuredCandidate
							? {
									id: featuredCandidate.id,
									title: featuredCandidate.title,
									slug: featuredCandidate.slug,
									timezone: featuredCandidate.timezone,
									startLocationName: featuredCandidate.startLocationName,
									nextOccurrenceStart: featuredCandidate.nextOccurrenceStart,
									nextOccurrenceEnd: featuredCandidate.nextOccurrenceEnd,
									imageUrls: featuredCandidate.imageUrls,
									group: featuredCandidate.group
								}
							: null;

						const pageRides =
							parsed.view === 'list'
								? filtered.slice(offset, offset + LIMIT).map(({ lat, lng, country, state_region, city, hasDefaultOnly, ...card }) => card)
								: [];

						const calendarEvents =
							parsed.view === 'calendar'
								? activeMonth === '2026-12'
									? filtered.slice(0, 18).map((r) => ({
											id: r.id,
											occurrenceId: \`\${r.id}-dec\`,
											slug: r.slug,
											title: r.title,
											timezone: r.timezone,
											nextOccurrenceStart: r.nextOccurrenceStart,
											nextOccurrenceEnd: r.nextOccurrenceEnd
										}))
									: activeMonth === '2027-01'
										? filtered.slice(0, 4).map((r, i) => ({
												id: r.id,
												occurrenceId: \`\${r.id}-jan\`,
												slug: r.slug,
												title: \`January Series: \${r.title}\`,
												timezone: r.timezone,
												nextOccurrenceStart: new Date(Date.UTC(2027, 0, 10 + i, 16, 0, 0)).toISOString(),
												nextOccurrenceEnd: new Date(Date.UTC(2027, 0, 10 + i, 18, 0, 0)).toISOString()
											}))
										: []
								: [];

						const mapPoints =
							parsed.view === 'map'
								? filtered.slice(0, 30).map((r) => ({
										id: r.id,
										slug: r.slug,
										title: r.title,
										timezone: r.timezone,
										startLocationName: r.startLocationName,
										startLatitude: r.lat,
										startLongitude: r.lng,
										nextOccurrenceStart: r.nextOccurrenceStart,
										nextOccurrenceEnd: r.nextOccurrenceEnd,
										groupName: r.group?.name ?? '',
										badge:
											r.difficultyLevels[0]?.name !== 'Uncategorized'
												? r.difficultyLevels[0]?.name ?? ''
												: ''
									}))
								: [];

						const nextData = {
							rides: pageRides,
							calendarEvents,
							mapPoints,
							featuredRide,
							difficultyOptions: DIFFICULTY_OPTIONS,
							activeHostGroup:
								parsed.host_group_id === 'group-1'
									? {
											id: 'group-1',
											slug: 'spokes-club-1',
											name: 'Spokes Club 1',
											city: 'Tempe',
											state_region: 'AZ',
											country: 'US'
										}
									: null,
							totalRides:
								urlObj.searchParams.get('__testCeilingMode') === 'exact-truncated'
									? 2500
									: urlObj.searchParams.get('__testCeilingMode') === 'lower-bound'
										? 12
										: urlObj.searchParams.get('__testCeilingMode') === 'zero-lower-bound'
											? 0
											: filtered.length,
							browsableRides:
								urlObj.searchParams.get('__testCeilingMode') === 'exact-truncated'
									? 2000
									: urlObj.searchParams.get('__testCeilingMode') === 'lower-bound'
										? 12
										: urlObj.searchParams.get('__testCeilingMode') === 'zero-lower-bound'
											? 0
											: filtered.length,
							resultsTruncated: Boolean(urlObj.searchParams.get('__testCeilingMode')),
							totalRidesIsLowerBound:
								urlObj.searchParams.get('__testCeilingMode') === 'lower-bound' ||
								urlObj.searchParams.get('__testCeilingMode') === 'zero-lower-bound',
							safetyCeiling: 2000,
							...(urlObj.searchParams.get('__testCeilingMode') === 'zero-lower-bound'
								? { rides: [] }
								: {}),
							filters: {
								q: parsed.q,
								difficulty: parsed.difficulty,
								needsHost: parsed.needsHost,
								host_group_id: parsed.host_group_id,
								country: parsed.country,
								state_region: parsed.state_region,
								city: parsed.city,
								sort: parsed.sort || 'date',
								view: parsed.view,
								page: clampedPage,
								limit: LIMIT,
								month: activeMonth
							},
							activeMonth,
							defaultMonth,
							proximityActive: false,
							proximityFallback: false,
							proximityLabel: '',
							proximitySource: null,
							visitorHasLocalScope: true,
							currentUser: { id: 'rider-test-1' }
						};
						__setCurrentUrl(urlObj);
						__setCurrentPageData(nextData);
						return nextData;
					}

					const initialHref =
						ssrUrl || (typeof window !== 'undefined' ? window.location.href : 'https://3fp.org/ride');
					let data = $state(buildRideDataForUrl(initialHref));
					if (typeof window !== 'undefined') {
						window.__SYNC_RIDE_DATA = (nextUrl) => {
							data = buildRideDataForUrl(nextUrl);
						};
						window.__GET_RIDE_DATA = () => data;
					}
				</script>

				<RideLayout>
					<RidePage {data} />
				</RideLayout>
			`,
			'virtual:directory-harness-entry': `
				import { mount } from 'svelte';
				import '/src/app.css';
				import GroupsHarnessShell from 'virtual:GroupsHarnessShell.svelte';
				import RideHarnessShell from 'virtual:RideHarnessShell.svelte';

				const ShellComponent =
					window.location.pathname === '/ride' ? RideHarnessShell : GroupsHarnessShell;
				mount(ShellComponent, {
					target: document.getElementById('app')
				});
				window.__TEST_READY = true;
			`
		};

		const virtualPlugin = {
			name: 'groups-directory-test-virtual-entries',
			/** @param {string} id */
			resolveId(id) {
				if (id in virtualModules) return `\0${id}`;
				return null;
			},
			/** @param {string} id */
			load(id) {
				if (id.startsWith('\0')) {
					const key = id.slice(1);
					if (key in virtualModules) return virtualModules[key];
				}
				return null;
			}
		};

		const buildCacheDir = mkdtempSync(join(tmpdir(), 'vite-directory-build-'));
		let buildResult;
		try {
			buildResult = await buildVite({
				root: ROOT_DIR,
				cacheDir: buildCacheDir,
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
						input: 'virtual:directory-harness-entry',
						output: {
							codeSplitting: false,
							entryFileNames: 'harness.js',
							assetFileNames: 'harness.[ext]'
						}
					}
				}
			});
		} finally {
			rmSync(buildCacheDir, { recursive: true, force: true });
		}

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

		const ssrCacheDir = mkdtempSync(join(tmpdir(), 'vite-directory-url-ssr-'));
		const viteSsr = await createViteServer({
			root: ROOT_DIR,
			cacheDir: ssrCacheDir,
			configFile: false,
			appType: 'custom',
			logLevel: 'error',
			resolve: {
				alias: {
					'#lib': resolve(ROOT_DIR, 'src/lib')
				}
			},
			optimizeDeps: {
				noDiscovery: true,
				include: []
			},
			plugins: [virtualPlugin, svelte({ preprocess: vitePreprocess() }), tailwindcss()],
			server: { middlewareMode: true, hmr: false, ws: false, watch: null }
		});

		const appHtml = `<!doctype html>
<html lang="en" data-theme="3fp" class="dark">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="icon" href="data:," />
	<link rel="stylesheet" href="/__harness.css" />
</head>
<body style="margin:0">
	<div class="min-h-dvh app-shell" style="--app-header-height: 64px">
		<header style="position:sticky;top:0;z-index:60;height:64px;background:#0a0a0a"></header>
		<main style="padding:1rem" id="app"></main>
	</div>
	<script type="module" src="/__harness.js"></script>
</body>
</html>`;

		const server = http.createServer(async (req, res) => {
			try {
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
				if (url.pathname === '/ride/ssr') {
					const [{ render }, { default: RideHarnessShell }, kitState] = await Promise.all([
						viteSsr.ssrLoadModule('svelte/server'),
						viteSsr.ssrLoadModule('virtual:RideHarnessShell.svelte'),
						viteSsr.ssrLoadModule('virtual:KitState.svelte')
					]);
					const ssrTargetUrl = new URL(`/ride${url.search}`, 'https://3fp.org');
					kitState.__setCurrentUrl(ssrTargetUrl);
					const rendered = render(RideHarnessShell, {
						props: { ssrUrl: ssrTargetUrl.toString() }
					});
					const pageDataPayload = kitState.page.data;
					const ssrHtml = `<!doctype html>
<html lang="en" data-theme="3fp" class="dark">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="stylesheet" href="/_app/immutable/assets/0.css" />
	${rendered.head}
</head>
<body>
	<div class="min-h-dvh app-shell">
		<main id="app">${rendered.body}</main>
	</div>
	<script>window.__SVELTEKIT_DATA__ = ${JSON.stringify(pageDataPayload)};</script>
</body>
</html>`;
					res.statusCode = 200;
					res.setHeader('content-type', 'text/html; charset=utf-8');
					res.end(ssrHtml);
					return;
				}
				if (url.pathname.startsWith('/api/rides')) {
					res.statusCode = 500;
					res.end('Unexpected /api/rides client refetch');
					return;
				}
				if (url.pathname === '/groups' || url.pathname === '/ride') {
					res.statusCode = 200;
					res.setHeader('content-type', 'text/html; charset=utf-8');
					res.end(appHtml);
					return;
				}
				res.statusCode = 404;
				res.end('Not found');
			} catch (err) {
				res.statusCode = 500;
				res.end(err instanceof Error ? err.stack : String(err));
			}
		});

		await new Promise((resolveListen) =>
			server.listen(0, '127.0.0.1', () => resolveListen(undefined))
		);
		const address = server.address();
		if (!address || typeof address === 'string') {
			throw new Error('Expected TCP server address');
		}

		return {
			baseUrl: `http://127.0.0.1:${address.port}`,
			async close() {
				await viteSsr.close();
				server.closeAllConnections?.();
				await new Promise((resolveClose) => server.close(() => resolveClose(undefined)));
				rmSync(ssrCacheDir, { recursive: true, force: true });
			}
		};
	})();
	return groupsHarnessPromise;
}

after(async () => {
	if (sharedBrowser) {
		await sharedBrowser.close();
		sharedBrowser = null;
	}
	if (groupsHarnessPromise) {
		const harness = await groupsHarnessPromise;
		await harness.close();
		groupsHarnessPromise = null;
	}
});

test('parseRideUrlState and applyRideUrlState round-trip state and omit defaults', () => {
	const defaultMonth = parseMonthParam('2026-11');
	const customMonth = parseMonthParam('2027-02');

	const cleanUrl = applyRideUrlState('https://3fp.org/ride?q=gravel&view=calendar&page=2', {
		q: '',
		difficulty: 'all',
		needsHost: false,
		view: 'list',
		page: 1,
		monthDate: defaultMonth,
		defaultMonthDate: defaultMonth,
		monthTouched: false
	});
	assert.equal(cleanUrl.toString(), 'https://3fp.org/ride');

	const activeUrl = applyRideUrlState('https://3fp.org/ride?auth=required', {
		q: '  century  ',
		difficulty: 'Challenging',
		needsHost: true,
		view: 'calendar',
		page: 3,
		monthDate: customMonth,
		defaultMonthDate: defaultMonth,
		monthTouched: true
	});
	assert.equal(
		activeUrl.toString(),
		'https://3fp.org/ride?auth=required&q=century&difficulty=Challenging&needsHost=1&view=calendar&page=3&month=2027-02'
	);

	const parsed = parseRideUrlState(activeUrl.searchParams, {
		difficultyOptions: ['Beginner', 'Casual', 'Challenging']
	});
	assert.equal(parsed.q, 'century');
	assert.equal(parsed.difficulty, 'Challenging');
	assert.equal(parsed.needsHost, true);
	assert.equal(parsed.view, 'calendar');
	assert.equal(parsed.page, 3);
	assert.equal(parsed.month, '2027-02');
	assert.equal(formatMonthParam(parsed.monthDate), '2027-02');

	// Preserves host_group_id, country, state_region, city, sort, and view during search updates
	const clubShareUrl =
		'https://3fp.org/ride?host_group_id=club-1&country=us&state_region=AZ&city=Tempe&sort=name&view=map';
	const clubState = parseRideUrlState(new URL(clubShareUrl).searchParams);
	assert.equal(clubState.host_group_id, 'club-1');
	assert.equal(clubState.country, 'US');
	assert.equal(clubState.state_region, 'AZ');
	assert.equal(clubState.city, 'Tempe');
	assert.equal(clubState.sort, 'name');
	assert.equal(clubState.view, 'map');

	const refinedClubUrl = applyRideUrlState(clubShareUrl, {
		...clubState,
		q: 'gravel',
		page: 1
	});
	assert.equal(
		refinedClubUrl.toString(),
		'https://3fp.org/ride?host_group_id=club-1&country=US&state_region=AZ&city=Tempe&sort=name&view=map&q=gravel'
	);

	// Resetting filters clears host_group_id, location, and search while keeping view=map or view=calendar
	const resetMapUrl = applyRideUrlState(refinedClubUrl, {
		view: clubState.view
	});
	assert.equal(resetMapUrl.toString(), 'https://3fp.org/ride?view=map');

	const resetCalendarUrl = applyRideUrlState(
		'https://3fp.org/ride?q=climb&difficulty=Casual&host_group_id=club-1&country=US&view=calendar',
		{
			view: 'calendar'
		}
	);
	assert.equal(resetCalendarUrl.toString(), 'https://3fp.org/ride?view=calendar');
});

test('applyVolunteerUrlState preserves group paths and reserved params on update and clear', () => {
	const base =
		'https://3fp.org/volunteer/groups/tempe-bicycle-action-group?auth=required&returnTo=%2Fvolunteer%2Fhosted';
	const defaultMonth = parseMonthParam('2026-11');
	const nextMonth = parseMonthParam('2026-12');

	const filtered = applyVolunteerUrlState(base, {
		search: 'trail cleanup',
		location: 'Tempe, AZ',
		hostGroupId: '42',
		eventType: 'stewardship',
		view: 'calendar',
		monthDate: nextMonth,
		defaultMonthDate: defaultMonth,
		monthTouched: true
	});
	assert.equal(filtered.pathname, '/volunteer/groups/tempe-bicycle-action-group');
	assert.equal(filtered.searchParams.get('auth'), 'required');
	assert.equal(filtered.searchParams.get('returnTo'), '/volunteer/hosted');

	const restored = parseVolunteerUrlState(filtered.searchParams);
	assert.deepEqual(
		{
			search: restored.search,
			location: restored.location,
			hostGroupId: restored.hostGroupId,
			eventType: restored.eventType,
			view: restored.view,
			month: restored.month
		},
		{
			search: 'trail cleanup',
			location: 'Tempe, AZ',
			hostGroupId: '42',
			eventType: 'stewardship',
			view: 'calendar',
			month: '2026-12'
		}
	);

	const cleared = applyVolunteerUrlState(filtered, {
		search: '',
		location: '',
		hostGroupId: '',
		eventType: '',
		view: 'list',
		monthDate: defaultMonth,
		defaultMonthDate: defaultMonth,
		monthTouched: false
	});
	assert.equal(
		cleared.toString(),
		'https://3fp.org/volunteer/groups/tempe-bicycle-action-group?auth=required&returnTo=%2Fvolunteer%2Fhosted'
	);
});

test('parseLearnUrlState and applyLearnUrlState sync q, category, and visibleCount while preserving auth=required', () => {
	const base = 'https://3fp.org/learn?auth=required&returnTo=%2Flearn%2Fnew';
	const expanded = applyLearnUrlState(base, {
		search: 'commute',
		category: 'Safety',
		visibleCount: 36,
		pageSize: 12
	});
	assert.equal(
		expanded.toString(),
		'https://3fp.org/learn?auth=required&returnTo=%2Flearn%2Fnew&q=commute&category=Safety&page=3'
	);

	const restored = parseLearnUrlState(expanded.searchParams, {
		pageSize: 12,
		categoryPairs: [['Safety', 'safety']]
	});
	assert.deepEqual(restored, {
		search: 'commute',
		category: 'Safety',
		page: 3,
		visibleCount: 36
	});

	const cleared = applyLearnUrlState(expanded, {
		search: '',
		category: 'all',
		visibleCount: 12,
		pageSize: 12
	});
	assert.equal(cleared.toString(), base);
});

test('parseGroupsUrlState and applyGroupsUrlState round-trip filters, view=map, sort, and page while preserving auth and returnTo', () => {
	const base = 'https://3fp.org/groups?auth=required&returnTo=%2Fgroups%2Fnew';

	const filtered = applyGroupsUrlState(base, {
		q: '  gravel club  ',
		country: 'us',
		state_region: 'AZ',
		group_type_ids: [1, 7, 7],
		skill_level_ids: [2],
		audience_focus_ids: [3, 4],
		riding_discipline_ids: [5],
		sort: 'name',
		view: 'map',
		page: 2
	});

	assert.equal(
		filtered.toString(),
		'https://3fp.org/groups?auth=required&returnTo=%2Fgroups%2Fnew&q=gravel+club&country=US&state_region=AZ&sort=name&group_type_ids=1&group_type_ids=7&skill_level_ids=2&audience_focus_ids=3&audience_focus_ids=4&riding_discipline_ids=5&view=map&page=2'
	);

	const restored = parseGroupsUrlState(filtered.searchParams);
	assert.deepEqual(restored, {
		q: 'gravel club',
		country: 'US',
		state_region: 'AZ',
		group_type_ids: [1, 7],
		skill_level_ids: [2],
		audience_focus_ids: [3, 4],
		riding_discipline_ids: [5],
		sort: 'name',
		view: 'map',
		page: 2
	});

	const unsupportedView = applyGroupsUrlState(filtered, {
		q: '',
		country: '',
		state_region: '',
		group_type_ids: [],
		skill_level_ids: [],
		audience_focus_ids: [],
		riding_discipline_ids: [],
		sort: '',
		view: 'calendar',
		page: 1
	});
	assert.equal(unsupportedView.toString(), base);
	assert.equal(parseGroupsUrlState('view=calendar&page=0').view, 'list');
	assert.equal(parseGroupsUrlState('view=calendar&page=0').page, 1);
});

test('/groups mobile 375x667 renders 16px+ filter inputs, keeps single-row <nav aria-label="Group pages">, pushes paging history, and scrolls cards below sticky header', async (t) => {
	const browser = await getSharedChromiumOrSkip(t);
	if (!browser) return;

	const harness = await getGroupsHarness();
	const context = await browser.newContext({
		viewport: { width: 375, height: 667 },
		isMobile: true,
		hasTouch: true
	});
	try {
		const page = await context.newPage();

		await page.goto(`${harness.baseUrl}/groups`, { waitUntil: 'load' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));
		await page.click('button[aria-controls="groups-filter-accordion"]');

		// 1. Mobile 375x667 filter inputs render at >= 16px without horizontal overflow across themes
		const mobileTypography = await page.evaluate(() => {
			const searchInput = /** @type {HTMLElement} */ (
				document.querySelector('input[aria-label="Search groups"]')
			);
			const countrySelect = /** @type {HTMLElement} */ (
				document.querySelector('select[aria-label="Country"]')
			);
			const regionInput = /** @type {HTMLElement} */ (
				document.querySelector('input[aria-label="State or region"]')
			);
			const threeFpSizes = {
				search: parseFloat(getComputedStyle(searchInput).fontSize),
				country: parseFloat(getComputedStyle(countrySelect).fontSize),
				regionInput: parseFloat(getComputedStyle(regionInput).fontSize),
				scrollWidth: document.documentElement.scrollWidth
			};

			document.documentElement.dataset.theme = 'cerberus';
			const unscaledSizes = {
				search: parseFloat(getComputedStyle(searchInput).fontSize),
				country: parseFloat(getComputedStyle(countrySelect).fontSize),
				regionInput: parseFloat(getComputedStyle(regionInput).fontSize)
			};
			document.documentElement.dataset.theme = '3fp';

			return { threeFpSizes, unscaledSizes };
		});

		assert.ok(
			mobileTypography.threeFpSizes.search >= 16,
			`expected Search input >= 16px on 3fp mobile, got ${mobileTypography.threeFpSizes.search}px`
		);
		assert.ok(
			mobileTypography.threeFpSizes.country >= 16,
			`expected Country select >= 16px on 3fp mobile, got ${mobileTypography.threeFpSizes.country}px`
		);
		assert.ok(
			mobileTypography.threeFpSizes.regionInput >= 16,
			`expected State/Region input >= 16px on 3fp mobile, got ${mobileTypography.threeFpSizes.regionInput}px`
		);
		assert.ok(
			mobileTypography.threeFpSizes.scrollWidth <= 375,
			`expected zero horizontal overflow at 375px, got scrollWidth=${mobileTypography.threeFpSizes.scrollWidth}`
		);
		assert.ok(mobileTypography.unscaledSizes.search >= 16);
		assert.ok(mobileTypography.unscaledSizes.country >= 16);
		assert.ok(mobileTypography.unscaledSizes.regionInput >= 16);

		// Selecting Country="US" swaps region control to <select> (>= 16px) and replaces URL in place
		const initialHistoryLength = await page.evaluate(() => window.history.length);
		await page.selectOption('select[aria-label="Country"]', 'US');
		await page.waitForFunction(
			() => new URL(window.location.href).searchParams.get('country') === 'US'
		);
		const regionSelectMetrics = await page.evaluate(() => {
			const regionSelect = /** @type {HTMLElement} */ (
				document.querySelector('select[aria-label="State or region"]')
			);
			const calls = /** @type {any[]} */ (/** @type {any} */ (window).__GOTO_CALLS);
			return {
				fontSize: parseFloat(getComputedStyle(regionSelect).fontSize),
				scrollWidth: document.documentElement.scrollWidth,
				historyLength: window.history.length,
				lastGoto: calls[calls.length - 1]
			};
		});
		assert.ok(regionSelectMetrics.fontSize >= 16);
		assert.ok(regionSelectMetrics.scrollWidth <= 375);
		assert.equal(regionSelectMetrics.historyLength, initialHistoryLength);
		assert.deepEqual(regionSelectMetrics.lastGoto, {
			target: '/groups?country=US',
			opts: { replace: true, reset: false }
		});

		// Reset country back to "" and verify duplicate Enter on unchanged URL skips goto
		await page.selectOption('select[aria-label="Country"]', '');
		await page.waitForFunction(() => !new URL(window.location.href).searchParams.has('country'));
		const gotoCountBeforeNoop = await page.evaluate(
			() => /** @type {any} */ (window).__GOTO_CALLS.length
		);
		await page.focus('input[aria-label="Search groups"]');
		await page.keyboard.press('Enter');
		const gotoCountAfterNoop = await page.evaluate(
			() => /** @type {any} */ (window).__GOTO_CALLS.length
		);
		assert.equal(gotoCountAfterNoop, gotoCountBeforeNoop);

		// 2. Single-row <nav aria-label="Group pages"> alignment on 375x667 (idle and navigating)
		const idlePaginationLayout = await page.evaluate(() => {
			const nav = document.querySelector('nav[aria-label="Group pages"]');
			if (!nav) return null;
			const prev = /** @type {HTMLElement} */ (nav.querySelector('button:first-of-type'));
			const status = /** @type {HTMLElement} */ (nav.querySelector('[aria-current="page"]'));
			const next = /** @type {HTMLElement} */ (nav.querySelector('button:last-of-type'));
			const prevRect = prev.getBoundingClientRect();
			const statusRect = status.getBoundingClientRect();
			const nextRect = next.getBoundingClientRect();
			return {
				prevTop: prevRect.top,
				statusTop: statusRect.top,
				nextTop: nextRect.top,
				prevHeight: prevRect.height,
				statusHeight: statusRect.height,
				nextHeight: nextRect.height,
				barLeft: prevRect.left,
				barRight: nextRect.right,
				statusText: status.textContent?.replace(/\s+/g, ' ').trim(),
				prevHtmlDisabled: /** @type {HTMLButtonElement} */ (prev).disabled,
				nextHtmlDisabled: /** @type {HTMLButtonElement} */ (next).disabled,
				prevAriaDisabled: prev.getAttribute('aria-disabled'),
				nextAriaDisabled: next.getAttribute('aria-disabled')
			};
		});
		assert.ok(idlePaginationLayout, 'expected <nav aria-label="Group pages"> to exist');
		assert.equal(idlePaginationLayout.statusText, 'Page 1 of 3');
		assert.equal(idlePaginationLayout.prevHtmlDisabled, false);
		assert.equal(idlePaginationLayout.nextHtmlDisabled, false);
		assert.equal(idlePaginationLayout.prevAriaDisabled, 'true');
		assert.equal(idlePaginationLayout.nextAriaDisabled, 'false');
		assert.ok(Math.abs(idlePaginationLayout.prevTop - idlePaginationLayout.statusTop) <= 1);
		assert.ok(Math.abs(idlePaginationLayout.prevTop - idlePaginationLayout.nextTop) <= 1);
		assert.ok(idlePaginationLayout.prevHeight >= 44);
		assert.ok(idlePaginationLayout.statusHeight >= 44);
		assert.ok(idlePaginationLayout.nextHeight >= 44);
		assert.ok(idlePaginationLayout.barLeft >= 23, `barLeft=${idlePaginationLayout.barLeft}`);
		assert.ok(idlePaginationLayout.barRight <= 352, `barRight=${idlePaginationLayout.barRight}`);

		// 3. Paging pushes history, keeps single-row bar and button focus during loading spinner, skips scroll while focused inside <nav>, and scrolls cards below sticky header on search submit
		await page.evaluate(() => {
			const orig = Element.prototype.scrollIntoView;
			/** @type {any} */ (window).__SCROLL_CALLS = [];
			Element.prototype.scrollIntoView = function (arg) {
				const opts = typeof arg === 'object' && arg ? arg : {};
				/** @type {any} */ (window).__SCROLL_CALLS.push({
					behavior: opts.behavior,
					block: opts.block
				});
				orig.call(this, { behavior: 'instant', block: opts.block || 'start' });
			};

			const nav = /** @type {HTMLElement} */ (
				document.querySelector('nav[aria-label="Group pages"]')
			);
			window.scrollTo(0, nav.offsetTop - 200);

			/** @type {any} */ (window).__NAV_GATE = new Promise((resolveGate) => {
				/** @type {any} */ (window).__RELEASE_NAV_GATE = resolveGate;
			});
		});

		const scrollBeforePageTurn = await page.evaluate(() => window.scrollY);
		assert.ok(scrollBeforePageTurn > 1000, `expected deep scrollY, got ${scrollBeforePageTurn}`);

		await page.click('nav[aria-label="Group pages"] button:has-text("Next")');
		await page.waitForSelector('nav[aria-label="Group pages"] [aria-current="page"] svg');

		const loadingPaginationLayout = await page.evaluate(() => {
			const nav = /** @type {HTMLElement} */ (
				document.querySelector('nav[aria-label="Group pages"]')
			);
			const prevEl = /** @type {HTMLButtonElement} */ (nav.querySelector('button:first-of-type'));
			const statusEl = /** @type {HTMLElement} */ (nav.querySelector('[aria-current="page"]'));
			const nextEl = /** @type {HTMLButtonElement} */ (nav.querySelector('button:last-of-type'));
			const prevRect = prevEl.getBoundingClientRect();
			const statusRect = statusEl.getBoundingClientRect();
			const nextRect = nextEl.getBoundingClientRect();
			return {
				sameRow:
					Math.abs(prevRect.top - statusRect.top) <= 1 &&
					Math.abs(prevRect.top - nextRect.top) <= 1,
				barRight: nextRect.right,
				scrollWidth: document.documentElement.scrollWidth,
				scrollCallsWhileLoading: /** @type {any} */ (window).__SCROLL_CALLS.length,
				nextFocusedWhileLoading: document.activeElement === nextEl,
				nextAriaDisabledWhileLoading: nextEl.getAttribute('aria-disabled')
			};
		});
		assert.equal(loadingPaginationLayout.sameRow, true);
		assert.ok(loadingPaginationLayout.barRight <= 352);
		assert.ok(loadingPaginationLayout.scrollWidth <= 375);
		assert.equal(loadingPaginationLayout.scrollCallsWhileLoading, 0);
		assert.equal(loadingPaginationLayout.nextFocusedWhileLoading, true);
		assert.equal(loadingPaginationLayout.nextAriaDisabledWhileLoading, 'true');

		await page.evaluate(() => {
			const release = /** @type {any} */ (window).__RELEASE_NAV_GATE;
			/** @type {any} */ (window).__NAV_GATE = null;
			release();
		});

		await page.waitForFunction(
			() =>
				window.location.search === '?page=2' &&
				document
					.querySelector('nav[aria-label="Group pages"] [aria-current="page"]')
					?.textContent?.includes('Page 2 of 3')
		);
		await page.waitForTimeout(30);

		const page2Metrics = await page.evaluate(() => {
			const calls = /** @type {any[]} */ (/** @type {any} */ (window).__GOTO_CALLS);
			const scrollCalls = /** @type {any[]} */ (/** @type {any} */ (window).__SCROLL_CALLS);
			const nav = /** @type {HTMLElement} */ (
				document.querySelector('nav[aria-label="Group pages"]')
			);
			const nextEl = /** @type {HTMLButtonElement} */ (nav.querySelector('button:last-of-type'));
			const status = /** @type {HTMLElement} */ (nav.querySelector('[aria-current="page"]'));
			const firstHeading = document.querySelector('#group-list h3')?.textContent?.trim();
			return {
				href: window.location.pathname + window.location.search,
				historyLength: window.history.length,
				lastGoto: calls[calls.length - 1],
				scrollCallsCount: scrollCalls.length,
				nextFocusedAfterNav: document.activeElement === nextEl,
				statusText: status.textContent?.replace(/\s+/g, ' ').trim(),
				firstHeading
			};
		});

		assert.equal(page2Metrics.href, '/groups?page=2');
		assert.equal(page2Metrics.historyLength, initialHistoryLength + 1);
		assert.deepEqual(page2Metrics.lastGoto, {
			target: '/groups?page=2',
			opts: { replace: false, reset: false }
		});
		assert.equal(
			page2Metrics.scrollCallsCount,
			0,
			'expected scrollToGroupCards() to be skipped while focus remains inside <nav aria-label="Group pages">'
		);
		assert.equal(page2Metrics.nextFocusedAfterNav, true);
		assert.equal(page2Metrics.statusText, 'Page 2 of 3');
		assert.equal(page2Metrics.firstHeading, 'Desert Peloton Club 25');

		// Advance to Page 3, then verify Browser Back (popstate) restores Page 2 without scrolling
		await page.click('nav[aria-label="Group pages"] button:has-text("Next")');
		await page.waitForFunction(
			() =>
				window.location.search === '?page=3' &&
				document
					.querySelector('nav[aria-label="Group pages"] [aria-current="page"]')
					?.textContent?.includes('Page 3 of 3')
		);
		await page.waitForTimeout(30);
		const page3State = await page.evaluate(() => {
			const nextEl = /** @type {HTMLButtonElement} */ (
				document.querySelector('nav[aria-label="Group pages"] button:last-of-type')
			);
			return {
				href: window.location.pathname + window.location.search,
				historyLength: window.history.length,
				nextHtmlDisabled: nextEl.disabled,
				nextAriaDisabled: nextEl.getAttribute('aria-disabled'),
				nextFocused: document.activeElement === nextEl,
				scrollCallsCount: /** @type {any} */ (window).__SCROLL_CALLS.length
			};
		});
		assert.equal(page3State.href, '/groups?page=3');
		assert.equal(page3State.historyLength, initialHistoryLength + 2);
		assert.equal(page3State.nextHtmlDisabled, false);
		assert.equal(page3State.nextAriaDisabled, 'true');
		assert.equal(page3State.nextFocused, true);
		assert.equal(page3State.scrollCallsCount, 0);

		await page.goBack();
		await page.waitForFunction(
			() =>
				window.location.search === '?page=2' &&
				document
					.querySelector('nav[aria-label="Group pages"] [aria-current="page"]')
					?.textContent?.includes('Page 2 of 3')
		);
		await page.waitForTimeout(40);
		const afterBackScrollCount = await page.evaluate(
			() => /** @type {any} */ (window).__SCROLL_CALLS.length
		);
		assert.equal(
			afterBackScrollCount,
			0,
			'expected popstate Back navigation not to call scrollToGroupCards()'
		);

		// 4. Outside pagination <nav>, Run group search scrolls groupCardsEl below 64px sticky header (smooth default, instant under reduced motion)
		await page.click('button[aria-label="Run group search"]');
		await page.waitForFunction(() => /** @type {any} */ (window).__SCROLL_CALLS.length === 1);
		const searchScrollMetrics = await page.evaluate(() => {
			const scrollCalls = /** @type {any[]} */ (/** @type {any} */ (window).__SCROLL_CALLS);
			const cardsWrapper = /** @type {HTMLElement} */ (
				document.querySelector('#group-list .scroll-mt-\\[var\\(--app-header-height\\)\\]') ||
					document.querySelectorAll('#group-list > div')[1]
			);
			return {
				href: window.location.pathname + window.location.search,
				lastScroll: scrollCalls[scrollCalls.length - 1],
				cardsTop: cardsWrapper.getBoundingClientRect().top
			};
		});
		assert.equal(searchScrollMetrics.href, '/groups');
		assert.deepEqual(searchScrollMetrics.lastScroll, { behavior: 'smooth', block: 'start' });
		assert.ok(
			Math.abs(searchScrollMetrics.cardsTop - 64) <= 2,
			`expected groupCardsEl top near 64px header height, got ${searchScrollMetrics.cardsTop}`
		);

		await page.emulateMedia({ reducedMotion: 'reduce' });
		await page.click('button[aria-label="Run group search"]');
		await page.waitForFunction(() => /** @type {any} */ (window).__SCROLL_CALLS.length === 2);
		const reducedMotionScroll = await page.evaluate(() => {
			const scrollCalls = /** @type {any[]} */ (/** @type {any} */ (window).__SCROLL_CALLS);
			return {
				href: window.location.pathname + window.location.search,
				lastScroll: scrollCalls[scrollCalls.length - 1]
			};
		});
		assert.equal(reducedMotionScroll.href, '/groups');
		assert.deepEqual(reducedMotionScroll.lastScroll, {
			behavior: 'instant',
			block: 'start'
		});

		// 5. Out-of-range ?page=9 clamps to totalPages (3) on Previous, and sm: viewport restores compact toolbar text
		await page.goto(`${harness.baseUrl}/groups?page=9`, { waitUntil: 'load' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));
		await page.click('nav[aria-label="Group pages"] button:has-text("Previous")');
		await page.waitForFunction(() => window.location.search === '?page=3');
		assert.equal(
			await page.textContent('nav[aria-label="Group pages"] [aria-current="page"]'),
			' Page 3 of 3'
		);

		await page.setViewportSize({ width: 1024, height: 768 });
		const coarseTabletTypography = await page.evaluate(() => {
			const searchInput = /** @type {HTMLElement} */ (
				document.querySelector('input[aria-label="Search groups"]')
			);
			const countrySelect = /** @type {HTMLElement} */ (
				document.querySelector('select[aria-label="Country"]')
			);
			return {
				search: parseFloat(getComputedStyle(searchInput).fontSize),
				country: parseFloat(getComputedStyle(countrySelect).fontSize)
			};
		});
		assert.ok(coarseTabletTypography.search >= 16);
		assert.ok(coarseTabletTypography.country >= 16);

		const desktopContext = await browser.newContext({ viewport: { width: 1024, height: 768 } });
		try {
			const desktopPage = await desktopContext.newPage();
			await desktopPage.goto(`${harness.baseUrl}/groups`, { waitUntil: 'load' });
			await desktopPage.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));
			const desktopTypography = await desktopPage.evaluate(() => {
				const searchInput = /** @type {HTMLElement} */ (
					document.querySelector('input[aria-label="Search groups"]')
				);
				const countrySelect = /** @type {HTMLElement} */ (
					document.querySelector('select[aria-label="Country"]')
				);
				return {
					search: parseFloat(getComputedStyle(searchInput).fontSize),
					country: parseFloat(getComputedStyle(countrySelect).fontSize)
				};
			});
			assert.ok(desktopTypography.search < 16 && desktopTypography.search > 14);
			assert.ok(desktopTypography.country < 14 && desktopTypography.country > 12);
		} finally {
			await desktopContext.close();
		}
	} finally {
		await context.close();
	}
});

test('countOverflowGroupTypes and countAdvancedGroupFilters count selected group_types.slice(6) chips accurately', () => {
	const groupTypes = [
		{ id: 1, name: 'Advocacy Organization' },
		{ id: 2, name: 'Bicycle Co-op' },
		{ id: 3, name: 'Collegiate Team' },
		{ id: 4, name: 'Community Ride' },
		{ id: 5, name: 'Cycling Club' },
		{ id: 6, name: 'Mountain Bike Chapter' },
		{ id: 7, name: 'Racing Team' },
		{ id: 8, name: 'Social Group' }
	];

	assert.equal(countOverflowGroupTypes(groupTypes, [1, 5]), 0);
	assert.equal(countOverflowGroupTypes(groupTypes, [7]), 1);
	assert.equal(countOverflowGroupTypes(groupTypes, [2, 7, 8]), 2);

	assert.equal(
		countAdvancedGroupFilters({
			groupTypes,
			group_type_ids: [1, 3],
			skill_level_ids: [],
			audience_focus_ids: [],
			riding_discipline_ids: []
		}),
		0
	);

	assert.equal(
		countAdvancedGroupFilters({
			groupTypes,
			group_type_ids: [2, 7],
			skill_level_ids: [1],
			audience_focus_ids: [4],
			riding_discipline_ids: [2, 5]
		}),
		5
	);
});

test('mapGroupPointWithBadge and resolveGroupMapBadge populate badge from embedded group_x_group_types', () => {
	const groupTypes = [
		{ id: 1, name: 'Advocacy Organization' },
		{ id: 5, name: 'Cycling Club' },
		{ id: 7, name: 'Racing Team' }
	];

	const embeddedPoint = {
		id: 'group-101',
		slug: 'desert-flyers',
		name: 'Desert Flyers',
		latitude: 33.4255,
		longitude: -111.94,
		city: 'Tempe',
		state_region: 'AZ',
		country: 'US',
		group_x_group_types: [{ group_type_id: 99 }, { group_type_id: 5 }, { group_type_id: 7 }]
	};

	const mapped = mapGroupPointWithBadge(embeddedPoint, groupTypes);
	assert.equal(mapped.badge, 'Cycling Club');
	assert.equal('group_x_group_types' in mapped, false);
	assert.equal(mapped.slug, 'desert-flyers');

	const fallbackPoint = {
		id: 'group-202',
		slug: 'canyon-riders',
		name: 'Canyon Riders',
		latitude: 35.1983,
		longitude: -111.6513
	};
	assert.equal(
		resolveGroupMapBadge(fallbackPoint, groupTypes, { 'group-202': ['Advocacy Organization'] }),
		'Advocacy Organization'
	);
	assert.equal(resolveGroupMapBadge(fallbackPoint, groupTypes, {}), '');

	const canonicalGroupTypes = [
		{ id: 1, name: 'Racing' },
		{ id: 2, name: 'Advocacy' },
		{ id: 5, name: 'Social' }
	];
	const socialOnlyAdvocacyPoint = {
		id: 'group-beb',
		slug: 'oakland-bike-east-bay',
		name: '(Oakland) Bike East Bay',
		tagline: 'Bicycle advocacy organization',
		latitude: 37.8044,
		longitude: -122.2712,
		group_x_group_types: [{ group_type_id: 5 }]
	};
	assert.equal(
		mapGroupPointWithBadge(socialOnlyAdvocacyPoint, canonicalGroupTypes).badge,
		'Advocacy'
	);
});

test('/ride renders 24 cards under 180 KB HTML, keeps all difficulty chips on Casual, preserves host_group_id and calendar/map views on Clear filters, and enforces single CTA, single count, and 44px map targets with zero /api/rides fetches', async (t) => {
	const browser = await getSharedChromiumOrSkip(t);
	if (!browser) return;

	const harness = await getGroupsHarness();
	/** @type {string[]} */
	const apiRideRequests = [];
	const context = await browser.newContext({
		viewport: { width: 1280, height: 800 }
	});
	try {
		const page = await context.newPage();
		page.on('request', (req) => {
			if (req.url().includes('/api/rides')) {
				apiRideRequests.push(req.url());
			}
		});

		// 1. Verify true SSR HTML document + serialized page data for /ride (964 total rides, 24 summary cards) is well under 180 KB
		const ssrRes = await fetch(`${harness.baseUrl}/ride/ssr`);
		assert.equal(ssrRes.status, 200);
		const ssrHtmlText = await ssrRes.text();
		const ssrHtmlBytes = Buffer.byteLength(ssrHtmlText, 'utf8');
		assert.ok(
			ssrHtmlBytes < 180_000,
			`expected SSR /ride HTML document + serialized data under 180 KB, got ${ssrHtmlBytes} bytes`
		);

		// Verify beyond-ceiling UI counts & pagination clamp to browsableRides (84 pages for 2,000 retained out of 2,500)
		const exactTruncatedSsr = await (
			await fetch(`${harness.baseUrl}/ride/ssr?__testCeilingMode=exact-truncated`)
		).text();
		assert.match(exactTruncatedSsr, /2,500 upcoming rides · first 2,000 shown/i);
		assert.match(exactTruncatedSsr, /Page 1 of 84/i);
		assert.doesNotMatch(exactTruncatedSsr, /Page 1 of 105/i);

		const lowerBoundSsr = await (
			await fetch(`${harness.baseUrl}/ride/ssr?__testCeilingMode=lower-bound`)
		).text();
		assert.match(lowerBoundSsr, /12\+ upcoming rides/i);

		const zeroLowerBoundSsr = await (
			await fetch(`${harness.baseUrl}/ride/ssr?__testCeilingMode=zero-lower-bound`)
		).text();
		assert.match(zeroLowerBoundSsr, /0\+ upcoming rides · first 2,000 scanned/i);
		assert.match(zeroLowerBoundSsr, /No matches in the first 2,000 rides scanned/i);

		// Hydrate /ride in Chromium and verify single CTA, single count, zero default tags, custom-photo Next up
		await page.goto(`${harness.baseUrl}/ride`, { waitUntil: 'load' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));

		const initialAudit = await page.evaluate(() => {
			const appMarkupBytes = new TextEncoder().encode(
				document.getElementById('app')?.innerHTML ?? ''
			).length;
			const createLinks = Array.from(document.querySelectorAll('a[href="/ride/new"]')).map((el) =>
				(el.textContent || '').trim()
			);
			const browseLinks = Array.from(
				document.querySelectorAll('a[href="/ride"], a[href="#ride-list"]')
			).map((el) => (el.textContent || '').trim());
			const bodyText = document.body.innerText || '';
			const cards = Array.from(document.querySelectorAll('#ride-list article'));
			const heroLink = /** @type {HTMLAnchorElement | null} */ (
				document.querySelector(
					'section[aria-labelledby="ride-hero-heading"] a[href^="/ride/desert-ride-"]'
				)
			);
			const heroImg = /** @type {HTMLImageElement | null} */ (
				document.querySelector('section[aria-labelledby="ride-hero-heading"] img')
			);
			const countMatches = bodyText.match(/upcoming rides?/gi) ?? [];
			const privateCardHasBadge = cards.some((card) =>
				(card.textContent || '').includes('Private RSVP list')
			);
			const anyPublicRsvpBadge = cards.some((card) =>
				(card.textContent || '').includes('Public RSVP list')
			);
			const anyUncategorizedOnCards = cards.some((card) =>
				(card.textContent || '').toLowerCase().includes('uncategorized')
			);
			const anyDefaultRideImg = Array.from(document.querySelectorAll('img')).some((img) =>
				(img.getAttribute('src') || '').includes('default-ride.webp')
			);
			return {
				appMarkupBytes,
				cardCount: cards.length,
				createLinks,
				browseLinks,
				heroTitle: heroLink?.innerText ?? '',
				heroHasCustomImg: Boolean(heroImg && !heroImg.src.includes('default-ride.webp')),
				countMatchesCount: countMatches.length,
				privateCardHasBadge,
				anyPublicRsvpBadge,
				anyUncategorizedOnCards,
				anyDefaultRideImg
			};
		});

		assert.ok(
			initialAudit.appMarkupBytes < 180_000,
			`expected hydrated #app markup under 180 KB, got ${initialAudit.appMarkupBytes} bytes`
		);
		assert.equal(initialAudit.cardCount, 24);
		assert.deepEqual(initialAudit.createLinks, ['Create ride']);
		assert.deepEqual(initialAudit.browseLinks, []);
		assert.match(initialAudit.heroTitle, /Sonoran Dawn Climb/i);
		assert.equal(initialAudit.heroHasCustomImg, true);
		assert.equal(initialAudit.countMatchesCount, 1);
		assert.equal(initialAudit.privateCardHasBadge, true);
		assert.equal(initialAudit.anyPublicRsvpBadge, false);
		assert.equal(initialAudit.anyUncategorizedOnCards, false);
		assert.equal(initialAudit.anyDefaultRideImg, false);

		// 2. Open /ride?difficulty=Casual directly -> all 5 canonical difficulty chips visible immediately + Next up scopes to Casual custom-photo ride
		await page.goto(`${harness.baseUrl}/ride?difficulty=Casual`, { waitUntil: 'load' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));

		const casualAudit = await page.evaluate(() => {
			const toolbar = document.querySelector('section[aria-label="Search and filter rides"]');
			const chipLabels = Array.from(toolbar?.querySelectorAll('button') ?? []).map((b) =>
				(b.textContent || '').trim()
			);
			const heroText =
				document.querySelector('section[aria-labelledby="ride-hero-heading"]')?.textContent ?? '';
			const cards = document.querySelectorAll('#ride-list article').length;
			return { chipLabels, heroText, cards };
		});
		for (const level of [
			'All levels',
			'Beginner',
			'Casual',
			'Challenging',
			'Expert',
			'Uncategorized'
		]) {
			assert.ok(
				casualAudit.chipLabels.includes(level),
				`expected difficulty chip "${level}" on /ride?difficulty=Casual, got ${casualAudit.chipLabels.join(', ')}`
			);
		}
		assert.equal(casualAudit.cards, 2);
		assert.match(casualAudit.heroText, /Canal Coffee Roll/);
		assert.equal(casualAudit.heroText.includes('Sonoran Dawn Climb'), false);

		// 3. Visitor opens club ride link (/ride?host_group_id=group-1), refines by keyword, and clears filters in Calendar and Map views
		await page.goto(`${harness.baseUrl}/ride?host_group_id=group-1`, { waitUntil: 'load' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));

		const clubBannerText = await page.textContent('[aria-label="Active club filter"]');
		assert.match(clubBannerText ?? '', /Riding with\s+Spokes Club 1/i);

		await page.fill('input[aria-label="Search rides"]', 'Peloton');
		await page.press('input[aria-label="Search rides"]', 'Enter');
		await page.waitForFunction(() => window.location.search.includes('q=Peloton'));
		assert.match(await page.evaluate(() => window.location.search), /host_group_id=group-1/);

		// Switch to Calendar view, advance month, then Clear filters -> stays in Calendar view and clears club + search
		await page.click('[aria-label="View mode"] button:has-text("Calendar")');
		await page.waitForFunction(() => window.location.search.includes('view=calendar'));
		await page.click('#ride-list button:has-text("Next")');
		await page.waitForFunction(() => window.location.search.includes('month=2027-01'));
		assert.match((await page.textContent('#ride-list')) ?? '', /January Series:/);

		await page.click(
			'section[aria-label="Search and filter rides"] button:has-text("Clear filters")'
		);
		await page.waitForFunction(() => window.location.search === '?view=calendar');
		assert.equal(await page.locator('[aria-label="Active club filter"]').count(), 0);
		assert.equal(
			await page.getAttribute(
				'[aria-label="View mode"] button:has-text("Calendar")',
				'aria-pressed'
			),
			'true'
		);

		// Switch to Map view with a difficulty filter, then Clear filters -> stays in Map view
		await page.click('[aria-label="View mode"] button:has-text("Map")');
		await page.waitForFunction(() => window.location.search.includes('view=map'));
		await page.click('section[aria-label="Search and filter rides"] button:has-text("Casual")');
		await page.waitForFunction(
			() =>
				window.location.search.includes('view=map') &&
				window.location.search.includes('difficulty=Casual')
		);
		await page.waitForSelector('.map-pin-btn, .map-cluster-btn');

		await page.click(
			'section[aria-label="Search and filter rides"] button:has-text("Clear filters")'
		);
		await page.waitForFunction(() => window.location.search === '?view=map');
		assert.equal(
			await page.getAttribute('[aria-label="View mode"] button:has-text("Map")', 'aria-pressed'),
			'true'
		);

		// 4. Mobile 375x667 viewport renders 16px+ filter inputs and zero /api/rides requests occurred throughout
		await page.setViewportSize({ width: 375, height: 667 });
		await page.click('[aria-label="View mode"] button:has-text("List")');
		await page.waitForFunction(() => window.location.search === '');
		await page.click('button[aria-controls="ride-filter-accordion"]');
		const mobileInputs = await page.evaluate(() => {
			const selectors = [
				'input[aria-label="Search rides"]',
				'select[aria-label="Country"]',
				'input[aria-label="State or region"], select[aria-label="State or region"]',
				'input[aria-label="City"]'
			];
			return selectors.map((sel) => {
				const el = /** @type {HTMLElement} */ (document.querySelector(sel));
				const rect = el.getBoundingClientRect();
				return {
					sel,
					fontSize: parseFloat(getComputedStyle(el).fontSize),
					height: Math.round(rect.height)
				};
			});
		});
		for (const item of mobileInputs) {
			assert.ok(
				item.fontSize >= 16,
				`expected >=16px mobile input font on ${item.sel}, got ${item.fontSize}`
			);
			assert.ok(
				item.height >= 44,
				`expected >=44px mobile input height on ${item.sel}, got ${item.height}`
			);
		}
	} finally {
		await context.close();
	}

	// 5. Coarse-pointer touch context verifies >= 44x44px map targets (#237) without holding two contexts open simultaneously
	const touchContext = await browser.newContext({
		viewport: { width: 390, height: 844 },
		hasTouch: true,
		isMobile: true
	});
	try {
		const touchPage = await touchContext.newPage();
		touchPage.on('request', (req) => {
			if (req.url().includes('/api/rides')) {
				apiRideRequests.push(req.url());
			}
		});
		await touchPage.goto(`${harness.baseUrl}/ride?view=map&difficulty=Casual`, {
			waitUntil: 'load'
		});
		await touchPage.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));
		await touchPage.waitForSelector('.map-pin-btn, .map-cluster-btn');

		const mapTouchAudit = await touchPage.evaluate(() => {
			const targets = Array.from(
				document.querySelectorAll('.map-pin-btn, .map-cluster-btn, .leaflet-control-zoom a')
			);
			return targets.map((el) => {
				const rect = el.getBoundingClientRect();
				return {
					label: el.getAttribute('aria-label') || el.textContent?.trim() || el.tagName,
					width: Math.round(rect.width),
					height: Math.round(rect.height)
				};
			});
		});
		assert.ok(mapTouchAudit.length >= 3, 'expected map pins and zoom controls to mount');
		for (const target of mapTouchAudit) {
			assert.ok(
				target.width >= 44 && target.height >= 44,
				`expected >=44x44px map touch target for "${target.label}", got ${target.width}x${target.height}`
			);
		}
	} finally {
		await touchContext.close();
	}

	assert.deepEqual(apiRideRequests, []);
});

test('/ride and /groups preserve spaces and in-flight keystrokes across all five directory inputs while resetting on Clear filters, Country select, in-flight delete, and Browser Back', async (t) => {
	const browser = await getSharedChromiumOrSkip(t);
	if (!browser) return;

	const harness = await getGroupsHarness();
	const context = await browser.newContext({
		viewport: { width: 375, height: 667 },
		isMobile: true,
		hasTouch: true
	});

	/**
	 * @param {import('playwright').Page} page
	 */
	async function armNavGate(page) {
		await page.evaluate(() => {
			/** @type {any} */ (window).__GOTO_CALLS = [];
			/** @type {any} */ (window).__NAV_GATE = new Promise((resolveGate) => {
				/** @type {any} */ (window).__RELEASE_NAV_GATE = resolveGate;
			});
		});
	}

	/**
	 * @param {import('playwright').Page} page
	 */
	async function releaseNavGate(page) {
		await page.evaluate(() => {
			const release = /** @type {any} */ (window).__RELEASE_NAV_GATE;
			/** @type {any} */ (window).__NAV_GATE = null;
			release?.();
		});
	}

	try {
		const page = await context.newPage();

		// =========================================================================
		// PART 1: /ride — Search rides, State or region, and City
		// =========================================================================
		await page.goto(`${harness.baseUrl}/ride`, { waitUntil: 'load' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));

		// 1a. Paused multi-word typing on Search rides ('sonoran ' -> pause -> blur/focus -> 'dawn')
		await page.focus('input[aria-label="Search rides"]');
		await page.keyboard.type('sonoran ');
		await page.waitForFunction(() => window.location.search === '?q=sonoran');
		assert.equal(await page.inputValue('input[aria-label="Search rides"]'), 'sonoran ');

		// Blurring after sync still keeps the trailing space because trimmed text matches non-empty server q
		await page.evaluate(() => {
			/** @type {HTMLInputElement | null} */ (
				document.querySelector('input[aria-label="Search rides"]')
			)?.blur();
		});
		assert.equal(await page.inputValue('input[aria-label="Search rides"]'), 'sonoran ');

		await page.focus('input[aria-label="Search rides"]');
		await page.evaluate(() => {
			const el = /** @type {HTMLInputElement} */ (
				document.querySelector('input[aria-label="Search rides"]')
			);
			el.setSelectionRange(el.value.length, el.value.length);
		});
		await page.keyboard.type('dawn');
		await page.waitForFunction(() => window.location.search === '?q=sonoran+dawn');
		assert.equal(await page.inputValue('input[aria-label="Search rides"]'), 'sonoran dawn');
		assert.equal(await page.locator('#ride-list article').count(), 1);

		await page.click(
			'section[aria-label="Search and filter rides"] button:has-text("Clear filters")'
		);
		await page.waitForFunction(() => window.location.search === '');
		assert.equal(await page.inputValue('input[aria-label="Search rides"]'), '');
		assert.equal(await page.locator('#ride-list article').count(), 24);

		// 1b. Paused multi-word typing on State or region ('new ' -> pause -> 'jersey') + Country select reset
		await page.click('button[aria-controls="ride-filter-accordion"]');
		await page.focus('input[aria-label="State or region"]');
		await page.keyboard.type('new ');
		await page.waitForFunction(() => window.location.search === '?state_region=new');
		assert.equal(await page.inputValue('input[aria-label="State or region"]'), 'new ');

		await page.keyboard.type('jersey');
		await page.waitForFunction(() => window.location.search === '?state_region=new+jersey');
		assert.equal(await page.inputValue('input[aria-label="State or region"]'), 'new jersey');
		assert.equal(await page.locator('#ride-list article').count(), 1);

		// Switching Country to 'US' swaps State or region to <select> and resets stateRegion
		await page.selectOption('select[aria-label="Country"]', 'US');
		await page.waitForFunction(() => window.location.search === '?country=US');
		assert.equal(await page.inputValue('select[aria-label="State or region"]'), '');
		await page.selectOption('select[aria-label="Country"]', '');
		await page.waitForFunction(() => window.location.search === '');
		assert.equal(await page.inputValue('input[aria-label="State or region"]'), '');

		// 1c. Paused multi-word typing on City ('long ' -> pause -> 'beach')
		await page.focus('input[aria-label="City"]');
		await page.keyboard.type('long ');
		await page.waitForFunction(() => window.location.search === '?city=long');
		assert.equal(await page.inputValue('input[aria-label="City"]'), 'long ');

		await page.keyboard.type('beach');
		await page.waitForFunction(() => window.location.search === '?city=long+beach');
		assert.equal(await page.inputValue('input[aria-label="City"]'), 'long beach');
		assert.equal(await page.locator('#ride-list article').count(), 1);

		await page.click(
			'section[aria-label="Search and filter rides"] button:has-text("Clear filters")'
		);
		await page.waitForFunction(() => window.location.search === '?sort=date');
		assert.equal(await page.inputValue('input[aria-label="City"]'), '');

		await page.goto(`${harness.baseUrl}/ride`, { waitUntil: 'load' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));
		await page.click('button[aria-controls="ride-filter-accordion"]');

		// 1d. In-flight __NAV_GATE races across all three /ride inputs (duplicate goto skip + pending timer survival)
		const rideRaceCases = [
			{
				selector: 'input[aria-label="Search rides"]',
				firstWord: 'sonoran',
				secondWord: 'dawn',
				firstTarget: '/ride?q=sonoran',
				finalSearch: '?q=sonoran+dawn',
				finalValue: 'sonoran dawn',
				clearedSearch: ''
			},
			{
				selector: 'input[aria-label="State or region"]',
				firstWord: 'new',
				secondWord: 'jersey',
				firstTarget: '/ride?state_region=new',
				finalSearch: '?state_region=new+jersey',
				finalValue: 'new jersey',
				clearedSearch: '?sort=date'
			},
			{
				selector: 'input[aria-label="City"]',
				firstWord: 'long',
				secondWord: 'beach',
				firstTarget: '/ride?sort=date&city=long',
				finalSearch: '?sort=date&city=long+beach',
				finalValue: 'long beach',
				clearedSearch: '?sort=date'
			}
		];

		for (const raceCase of rideRaceCases) {
			await armNavGate(page);
			await page.focus(raceCase.selector);
			await page.keyboard.type(raceCase.firstWord);
			await page.waitForFunction(() => /** @type {any} */ (window).__GOTO_CALLS.length === 1);
			assert.equal(
				await page.evaluate(() => /** @type {any} */ (window).__GOTO_CALLS[0].target),
				raceCase.firstTarget
			);

			// Typing trailing space while first goto is in flight should NOT trigger duplicate goto after 280ms
			await page.keyboard.type(' ');
			await page.waitForTimeout(340);
			assert.equal(
				await page.evaluate(() => /** @type {any} */ (window).__GOTO_CALLS.length),
				1,
				`expected no duplicate goto for trailing space on ${raceCase.selector}`
			);
			assert.equal(await page.inputValue(raceCase.selector), `${raceCase.firstWord} `);

			// Type second word and release __NAV_GATE while second debounce timer is still ticking
			await page.keyboard.type(raceCase.secondWord);
			await page.waitForTimeout(40);
			await releaseNavGate(page);

			await page.waitForFunction(
				(expectedSearch) => window.location.search === expectedSearch,
				raceCase.finalSearch
			);
			assert.equal(await page.inputValue(raceCase.selector), raceCase.finalValue);
			assert.equal(await page.locator('#ride-list article').count(), 1);

			await page.click(
				'section[aria-label="Search and filter rides"] button:has-text("Clear filters")'
			);
			await page.waitForFunction(
				(expectedCleared) => window.location.search === expectedCleared,
				raceCase.clearedSearch
			);
			assert.equal(await page.inputValue(raceCase.selector), '');
		}

		await page.goto(`${harness.baseUrl}/ride`, { waitUntil: 'load' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));

		// 1e. Deleting entire query while earlier goto is in flight compares against activeGotoTarget and loads /ride
		await armNavGate(page);
		await page.focus('input[aria-label="Search rides"]');
		await page.keyboard.type('sonoran');
		await page.waitForFunction(() => /** @type {any} */ (window).__GOTO_CALLS.length === 1);
		assert.equal(await page.evaluate(() => window.location.search), '');

		await page.fill('input[aria-label="Search rides"]', '');
		await page.waitForFunction(() => /** @type {any} */ (window).__GOTO_CALLS.length === 2);
		assert.deepEqual(
			await page.evaluate(() =>
				/** @type {any[]} */ (/** @type {any} */ (window).__GOTO_CALLS).map((c) => c.target)
			),
			['/ride?q=sonoran', '/ride']
		);
		await releaseNavGate(page);
		await page.waitForFunction(
			() =>
				window.location.search === '' &&
				document.querySelectorAll('#ride-list article').length === 24
		);
		assert.equal(await page.inputValue('input[aria-label="Search rides"]'), '');

		// 1f. Browser Back (popstate) resets all /ride inputs even while an input retains focus
		await page.click('nav[aria-label="Ride pages"] button:has-text("Next")');
		await page.waitForFunction(() => window.location.search === '?page=2');
		await page.click('button[aria-controls="ride-filter-accordion"]');
		await page.focus('input[aria-label="State or region"]');
		await page.keyboard.type('new ');
		await page.waitForFunction(() => window.location.search === '?state_region=new');
		await page.focus('input[aria-label="City"]');
		await page.keyboard.type('long ');
		await page.waitForFunction(() => window.location.search === '?state_region=new&city=long');
		await page.focus('input[aria-label="Search rides"]');
		await page.keyboard.type('sonoran ');
		await page.waitForFunction(() => {
			const sp = new URL(window.location.href).searchParams;
			return (
				sp.get('q') === 'sonoran' && sp.get('state_region') === 'new' && sp.get('city') === 'long'
			);
		});
		assert.equal(
			await page.evaluate(
				() => document.activeElement === document.querySelector('input[aria-label="Search rides"]')
			),
			true
		);

		await page.goBack();
		await page.waitForFunction(() => window.location.search === '');
		assert.equal(await page.inputValue('input[aria-label="Search rides"]'), '');
		assert.equal(await page.inputValue('input[aria-label="State or region"]'), '');
		assert.equal(await page.inputValue('input[aria-label="City"]'), '');

		// =========================================================================
		// PART 2: /groups — Search groups and State or region
		// =========================================================================
		await page.goto(`${harness.baseUrl}/groups`, { waitUntil: 'load' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));

		// 2a. Paused multi-word typing on Search groups ('desert ' -> pause -> blur/focus -> 'peloton')
		await page.focus('input[aria-label="Search groups"]');
		await page.keyboard.type('desert ');
		await page.waitForFunction(() => window.location.search === '?q=desert');
		assert.equal(await page.inputValue('input[aria-label="Search groups"]'), 'desert ');

		await page.evaluate(() => {
			/** @type {HTMLInputElement | null} */ (
				document.querySelector('input[aria-label="Search groups"]')
			)?.blur();
		});
		assert.equal(await page.inputValue('input[aria-label="Search groups"]'), 'desert ');

		await page.focus('input[aria-label="Search groups"]');
		await page.evaluate(() => {
			const el = /** @type {HTMLInputElement} */ (
				document.querySelector('input[aria-label="Search groups"]')
			);
			el.setSelectionRange(el.value.length, el.value.length);
		});
		await page.keyboard.type('peloton');
		await page.waitForFunction(() => window.location.search === '?q=desert+peloton');
		assert.equal(await page.inputValue('input[aria-label="Search groups"]'), 'desert peloton');
		assert.equal(await page.locator('#group-list h3').count(), 24);

		await page.click('section[aria-label="Directory filters"] button:has-text("Clear (1)")');
		await page.waitForFunction(() => window.location.search === '');
		assert.equal(await page.inputValue('input[aria-label="Search groups"]'), '');

		// 2b. Paused multi-word typing on State or region ('new ' -> pause -> 'york') + Country select reset
		await page.click('button[aria-controls="groups-filter-accordion"]');
		await page.focus('input[aria-label="State or region"]');
		await page.keyboard.type('new ');
		await page.waitForFunction(() => window.location.search === '?state_region=new');
		assert.equal(await page.inputValue('input[aria-label="State or region"]'), 'new ');

		await page.keyboard.type('york');
		await page.waitForFunction(() => window.location.search === '?state_region=new+york');
		assert.equal(await page.inputValue('input[aria-label="State or region"]'), 'new york');
		assert.equal(await page.locator('#group-list a[href^="/groups/desert-peloton-"]').count(), 1);

		await page.selectOption('select[aria-label="Country"]', 'US');
		await page.waitForFunction(() => window.location.search === '?country=US');
		assert.equal(await page.inputValue('select[aria-label="State or region"]'), '');
		assert.equal(
			await page.locator('select[aria-label="State or region"] option[value="PR"]').count(),
			1,
			'expected /groups US region select to include PR'
		);
		assert.equal(
			await page
				.locator('select[aria-label="Country"]')
				.evaluate((el) => el.classList.contains('border-surface-500')),
			true,
			'expected /groups Country select to use border-surface-500'
		);
		assert.equal(
			await page
				.locator('select[aria-label="State or region"]')
				.evaluate((el) => el.classList.contains('border-surface-500')),
			true,
			'expected /groups State or region select to use border-surface-500'
		);
		await page.selectOption('select[aria-label="State or region"]', 'PR');
		await page.waitForFunction(() => window.location.search === '?country=US&state_region=PR');
		await page.selectOption('select[aria-label="Country"]', '');
		await page.waitForFunction(() => window.location.search === '');
		assert.equal(await page.inputValue('input[aria-label="State or region"]'), '');
		assert.equal(
			await page
				.locator('input[aria-label="State or region"]')
				.evaluate((el) => el.classList.contains('border-surface-500')),
			true,
			'expected /groups State or region text input to use border-surface-500'
		);

		// Pressing Enter on /groups State or region text input flushes immediately without waiting for debounce
		await armNavGate(page);
		await page.focus('input[aria-label="State or region"]');
		await page.keyboard.type('new york');
		await page.keyboard.press('Enter');
		await page.waitForFunction(() => /** @type {any} */ (window).__GOTO_CALLS.length === 1, null, {
			timeout: 200
		});
		assert.equal(
			await page.evaluate(() => /** @type {any} */ (window).__GOTO_CALLS[0].target),
			'/groups?state_region=new+york'
		);
		await releaseNavGate(page);
		await page.waitForFunction(() => window.location.search === '?state_region=new+york');
		await page.click('section[aria-label="Directory filters"] button:has-text("Clear (1)")');
		await page.waitForFunction(() => window.location.search === '?sort=name');
		await page.goto(`${harness.baseUrl}/groups`, { waitUntil: 'load' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));
		await page.click('button[aria-controls="groups-filter-accordion"]');

		// 2c. In-flight __NAV_GATE races across both /groups inputs
		const groupsRaceCases = [
			{
				selector: 'input[aria-label="Search groups"]',
				firstWord: 'desert',
				secondWord: 'peloton',
				firstTarget: '/groups?q=desert',
				finalSearch: '?q=desert+peloton',
				finalValue: 'desert peloton',
				expectedCards: 24,
				clearedSearch: ''
			},
			{
				selector: 'input[aria-label="State or region"]',
				firstWord: 'new',
				secondWord: 'york',
				firstTarget: '/groups?state_region=new',
				finalSearch: '?state_region=new+york',
				finalValue: 'new york',
				expectedCards: 1,
				clearedSearch: '?sort=name'
			}
		];

		for (const raceCase of groupsRaceCases) {
			await armNavGate(page);
			await page.focus(raceCase.selector);
			await page.keyboard.type(raceCase.firstWord);
			await page.waitForFunction(() => /** @type {any} */ (window).__GOTO_CALLS.length === 1);
			assert.equal(
				await page.evaluate(() => /** @type {any} */ (window).__GOTO_CALLS[0].target),
				raceCase.firstTarget
			);

			await page.keyboard.type(' ');
			await page.waitForTimeout(360);
			assert.equal(
				await page.evaluate(() => /** @type {any} */ (window).__GOTO_CALLS.length),
				1,
				`expected no duplicate goto for trailing space on ${raceCase.selector}`
			);
			assert.equal(await page.inputValue(raceCase.selector), `${raceCase.firstWord} `);

			await page.keyboard.type(raceCase.secondWord);
			await page.waitForTimeout(40);
			await releaseNavGate(page);

			await page.waitForFunction(
				(expectedSearch) => window.location.search === expectedSearch,
				raceCase.finalSearch
			);
			assert.equal(await page.inputValue(raceCase.selector), raceCase.finalValue);
			assert.equal(
				await page.locator('#group-list a[href^="/groups/desert-peloton-"]').count(),
				raceCase.expectedCards
			);

			await page.click('section[aria-label="Directory filters"] button:has-text("Clear (1)")');
			await page.waitForFunction(
				(expectedCleared) => window.location.search === expectedCleared,
				raceCase.clearedSearch
			);
			assert.equal(await page.inputValue(raceCase.selector), '');
		}

		await page.goto(`${harness.baseUrl}/groups`, { waitUntil: 'load' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));

		// 2d. Deleting entire query while earlier goto is in flight on /groups loads unfiltered /groups
		await armNavGate(page);
		await page.focus('input[aria-label="Search groups"]');
		await page.keyboard.type('desert');
		await page.waitForFunction(() => /** @type {any} */ (window).__GOTO_CALLS.length === 1);
		assert.equal(await page.evaluate(() => window.location.search), '');

		await page.fill('input[aria-label="Search groups"]', '');
		await page.waitForFunction(() => /** @type {any} */ (window).__GOTO_CALLS.length === 2);
		assert.deepEqual(
			await page.evaluate(() =>
				/** @type {any[]} */ (/** @type {any} */ (window).__GOTO_CALLS).map((c) => c.target)
			),
			['/groups?q=desert', '/groups']
		);
		await releaseNavGate(page);
		await page.waitForFunction(
			() =>
				window.location.search === '' &&
				document.querySelectorAll('#group-list a[href^="/groups/desert-peloton-"]').length === 24
		);
		assert.equal(await page.inputValue('input[aria-label="Search groups"]'), '');

		// 2e. Browser Back (popstate) resets /groups inputs even while focused
		await page.click('nav[aria-label="Group pages"] button:has-text("Next")');
		await page.waitForFunction(() => window.location.search === '?page=2');
		await page.click('button[aria-controls="groups-filter-accordion"]');
		await page.focus('input[aria-label="State or region"]');
		await page.keyboard.type('new ');
		await page.waitForFunction(() => window.location.search === '?state_region=new');
		await page.focus('input[aria-label="Search groups"]');
		await page.keyboard.type('desert ');
		await page.waitForFunction(() => {
			const sp = new URL(window.location.href).searchParams;
			return sp.get('q') === 'desert' && sp.get('state_region') === 'new';
		});
		assert.equal(
			await page.evaluate(
				() => document.activeElement === document.querySelector('input[aria-label="Search groups"]')
			),
			true
		);

		await page.goBack();
		await page.waitForFunction(() => window.location.search === '');
		assert.equal(await page.inputValue('input[aria-label="Search groups"]'), '');
		assert.equal(await page.inputValue('input[aria-label="State or region"]'), '');
	} finally {
		await context.close();
	}
});

test('DIRECTORY_STATES_BY_COUNTRY derives US codes from US_STATE_OPTIONS including PR alongside CA and AU', () => {
	assert.deepEqual(
		DIRECTORY_STATES_BY_COUNTRY.US,
		US_STATE_OPTIONS.map((entry) => entry.code)
	);
	assert.equal(DIRECTORY_STATES_BY_COUNTRY.US.includes('DC'), true);
	assert.equal(DIRECTORY_STATES_BY_COUNTRY.US.includes('PR'), true);
	assert.equal(DIRECTORY_STATES_BY_COUNTRY.CA.includes('ON'), true);
	assert.equal(DIRECTORY_STATES_BY_COUNTRY.AU.includes('NSW'), true);
});

test('headless directory focus helpers handle Node environments without DOM globals', () => {
	assert.equal(isInputFocused(null), false);
	assert.equal(isFocusInsideContainer(null), false);
	assert.equal(resolveSyncedInputValue('desert ', 'desert', null, false), 'desert ');
	assert.equal(resolveSyncedInputValue('desert ', 'desert', null, true), 'desert');
	assert.equal(resolveSyncedInputValue('desert ', '', null, false), '');
});

test('createDirectoryUrlSyncController chains active goto targets, deduplicates baselines, and resets on non-goto navigation', async () => {
	let currentHref = 'https://3fp.org/groups';
	/** @type {Array<{ target: string; options: { replace: boolean; reset: false }; resolve: () => void }>} */
	const gotoCalls = [];
	/** @type {Array<{ cb: () => void; delay: number; cleared: boolean }>} */
	const timers = [];

	const controller = createDirectoryUrlSyncController({
		goto: (target, options) =>
			new Promise((resolve) => {
				gotoCalls.push({ target, options, resolve: () => resolve(undefined) });
			}),
		getHref: () => currentHref,
		setTimeoutFn: /** @type {any} */ (
			(cb, delay) => {
				const handle = { cb, delay, cleared: false };
				timers.push(handle);
				return handle;
			}
		),
		clearTimeoutFn: /** @type {any} */ (
			(handle) => {
				if (handle && typeof handle === 'object') handle.cleared = true;
			}
		)
	});

	assert.equal(controller.canSyncFromServer(), true);

	let scheduledCount = 0;
	controller.scheduleApply(() => {
		scheduledCount += 1;
	});
	assert.equal(controller.canSyncFromServer(), false);
	assert.equal(timers.length, 1);
	assert.equal(timers[0].delay, 280);

	// Canceling clears the pending debounce timer and re-enables server sync
	controller.cancelPendingApply();
	assert.equal(timers[0].cleared, true);
	assert.equal(controller.canSyncFromServer(), true);
	assert.equal(scheduledCount, 0);

	// First navigation sets activeGotoTarget and blocks server sync while in flight
	let firstSettled = 0;
	const firstStarted = controller.navigate(
		(baseUrl) => applyGroupsUrlState(baseUrl, { q: 'desert' }),
		{
			replace: true,
			onSettled: () => {
				firstSettled += 1;
			}
		}
	);
	assert.equal(firstStarted, true);
	assert.equal(controller.canSyncFromServer(), false);
	assert.equal(gotoCalls.length, 1);
	assert.deepEqual(gotoCalls[0].options, { replace: true, reset: false });
	assert.equal(gotoCalls[0].target, '/groups?q=desert');

	// Duplicate target while first goto is in flight is skipped
	const dupStarted = controller.navigate((baseUrl) =>
		applyGroupsUrlState(baseUrl, { q: 'desert ' })
	);
	assert.equal(dupStarted, false);
	assert.equal(gotoCalls.length, 1);

	// Second navigation chains from activeGotoTarget and supersedes token
	let secondSettled = 0;
	const secondStarted = controller.navigate(
		(baseUrl) => {
			assert.equal(baseUrl.search, '?q=desert');
			return applyGroupsUrlState(baseUrl, { q: 'desert peloton' });
		},
		{
			replace: false,
			onSettled: () => {
				secondSettled += 1;
			}
		}
	);
	assert.equal(secondStarted, true);
	assert.equal(gotoCalls.length, 2);
	assert.equal(gotoCalls[1].target, '/groups?q=desert+peloton');
	assert.deepEqual(gotoCalls[1].options, { replace: false, reset: false });

	// Resolving the stale first goto must not clear activeGotoTarget
	gotoCalls[0].resolve();
	await Promise.resolve();
	assert.equal(firstSettled, 1);
	assert.equal(controller.canSyncFromServer(), false);

	// Resolving the latest goto clears activeGotoTarget
	currentHref = 'https://3fp.org/groups?q=desert+peloton';
	gotoCalls[1].resolve();
	await Promise.resolve();
	assert.equal(secondSettled, 1);
	assert.equal(controller.canSyncFromServer(), true);

	// Non-goto navigation cancels pending timers and clears active goto
	controller.scheduleApply(() => {
		scheduledCount += 1;
	});
	let beforeNonGoto = 0;
	let afterNonGoto = 0;
	controller.handleBeforeNavigate({ type: 'popstate' }, () => {
		beforeNonGoto += 1;
	});
	assert.equal(beforeNonGoto, 1);
	assert.equal(controller.canSyncFromServer(), true);
	controller.handleAfterNavigate({ type: 'popstate' }, () => {
		afterNonGoto += 1;
	});
	assert.equal(afterNonGoto, 1);

	controller.destroy();
});

test('/ride and /groups compact mobile hero and inline filter accordion surface first card within 1.0 viewport height and auto-scroll on mobile facet toggles while preserving desktop layout', async (t) => {
	const browser = await getSharedChromiumOrSkip(t);
	if (!browser) return;

	const harness = await getGroupsHarness();

	for (const vp of [
		{ width: 375, height: 667 },
		{ width: 360, height: 800 }
	]) {
		const context = await browser.newContext({
			viewport: vp,
			isMobile: true,
			hasTouch: true
		});
		try {
			const page = await context.newPage();

			// /ride collapsed mobile fold check
			await page.goto(`${harness.baseUrl}/ride`, { waitUntil: 'load' });
			await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));
			const rideFold = await page.evaluate(() => {
				const toggle = /** @type {HTMLButtonElement} */ (
					document.querySelector('button[aria-controls="ride-filter-accordion"]')
				);
				const accordion = /** @type {HTMLElement} */ (
					document.getElementById('ride-filter-accordion')
				);
				const firstCard = /** @type {HTMLElement} */ (document.querySelector('#ride-list article'));
				const nextUpLink = document.querySelector('a[href="/ride/sonoran-dawn-ride"]');
				const nextUpContainer = nextUpLink?.parentElement;
				return {
					ariaExpanded: toggle?.getAttribute('aria-expanded'),
					toggleHeight: Math.round(toggle?.getBoundingClientRect().height || 0),
					accordionVisible: Boolean(accordion && getComputedStyle(accordion).display !== 'none'),
					firstCardTop: Math.round(firstCard?.getBoundingClientRect().top || 9999),
					nextUpHidden: Boolean(
						!nextUpContainer || getComputedStyle(nextUpContainer).display === 'none'
					),
					scrollWidth: document.documentElement.scrollWidth
				};
			});
			assert.equal(rideFold.ariaExpanded, 'false');
			assert.ok(
				rideFold.toggleHeight >= 44,
				`expected >=44px Filters button on /ride ${vp.width}x${vp.height}`
			);
			assert.equal(rideFold.accordionVisible, false);
			assert.equal(rideFold.nextUpHidden, true);
			assert.ok(
				rideFold.firstCardTop < vp.height,
				`expected /ride first card above fold (<${vp.height}px) on ${vp.width}x${vp.height}, got ${rideFold.firstCardTop}px`
			);
			assert.ok(
				rideFold.scrollWidth <= vp.width,
				`expected zero horizontal overflow on /ride ${vp.width}x${vp.height}, got ${rideFold.scrollWidth}`
			);

			// /groups collapsed mobile fold check
			await page.goto(`${harness.baseUrl}/groups`, { waitUntil: 'load' });
			await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));
			const groupsFold = await page.evaluate(() => {
				const toggle = /** @type {HTMLButtonElement} */ (
					document.querySelector('button[aria-controls="groups-filter-accordion"]')
				);
				const accordion = /** @type {HTMLElement} */ (
					document.getElementById('groups-filter-accordion')
				);
				const firstCard = /** @type {HTMLElement} */ (
					document.querySelector('#group-list a[href^="/groups/"]')
				);
				return {
					ariaExpanded: toggle?.getAttribute('aria-expanded'),
					toggleHeight: Math.round(toggle?.getBoundingClientRect().height || 0),
					accordionVisible: Boolean(accordion && getComputedStyle(accordion).display !== 'none'),
					firstCardTop: Math.round(firstCard?.getBoundingClientRect().top || 9999),
					scrollWidth: document.documentElement.scrollWidth
				};
			});
			assert.equal(groupsFold.ariaExpanded, 'false');
			assert.ok(
				groupsFold.toggleHeight >= 44,
				`expected >=44px Filters button on /groups ${vp.width}x${vp.height}`
			);
			assert.equal(groupsFold.accordionVisible, false);
			assert.ok(
				groupsFold.firstCardTop < vp.height,
				`expected /groups first card above fold (<${vp.height}px) on ${vp.width}x${vp.height}, got ${groupsFold.firstCardTop}px`
			);
			assert.ok(
				groupsFold.scrollWidth <= vp.width,
				`expected zero horizontal overflow on /groups ${vp.width}x${vp.height}, got ${groupsFold.scrollWidth}`
			);
		} finally {
			await context.close();
		}
	}

	// Mobile facet auto-scroll + LiveStatusRegion + badge checks at 320x568 and 375x667
	for (const vp of [
		{ width: 320, height: 568 },
		{ width: 375, height: 667 }
	]) {
		const context = await browser.newContext({
			viewport: vp,
			isMobile: true,
			hasTouch: true
		});
		try {
			const page = await context.newPage();

			// /ride: expand Filters -> tap Casual -> scrolls to #ride-list + updates badge + LiveStatusRegion
			await page.goto(`${harness.baseUrl}/ride`, { waitUntil: 'load' });
			await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));
			await page.evaluate(() => {
				const orig = Element.prototype.scrollIntoView;
				/** @type {any} */ (window).__SCROLL_CALLS = [];
				Element.prototype.scrollIntoView = function (arg) {
					const opts = typeof arg === 'object' && arg ? arg : {};
					/** @type {any} */ (window).__SCROLL_CALLS.push({
						behavior: opts.behavior,
						block: opts.block
					});
					orig.call(this, { behavior: 'instant', block: opts.block || 'start' });
				};
			});
			await page.click('button[aria-controls="ride-filter-accordion"]');
			assert.equal(
				await page.getAttribute('button[aria-controls="ride-filter-accordion"]', 'aria-expanded'),
				'true'
			);
			await page.click('#ride-filter-accordion button:has-text("Casual")');
			await page.waitForFunction(() => window.location.search.includes('difficulty=Casual'));
			await page.waitForFunction(() => /** @type {any} */ (window).__SCROLL_CALLS.length >= 1);
			await page.waitForFunction(() =>
				(document.querySelector('[role="status"]')?.textContent || '').includes('matching ride')
			);
			const rideScrollAudit = await page.evaluate(() => {
				const calls = /** @type {any[]} */ (/** @type {any} */ (window).__SCROLL_CALLS);
				const toggleText =
					document.querySelector('button[aria-controls="ride-filter-accordion"]')?.textContent ||
					'';
				const rideListTop = Math.round(
					document.getElementById('ride-list')?.getBoundingClientRect().top || 9999
				);
				return {
					lastScroll: calls[calls.length - 1],
					toggleText: toggleText.replace(/\s+/g, ' ').trim(),
					rideListTop,
					scrollWidth: document.documentElement.scrollWidth
				};
			});
			assert.deepEqual(rideScrollAudit.lastScroll, { behavior: 'smooth', block: 'start' });
			assert.match(rideScrollAudit.toggleText, /Filters\s+1/);
			assert.ok(
				Math.abs(rideScrollAudit.rideListTop - 64) <= 4,
				`expected #ride-list top near 64px header on ${vp.width}x${vp.height}, got ${rideScrollAudit.rideListTop}px`
			);
			assert.ok(rideScrollAudit.scrollWidth <= vp.width);

			// /groups: expand Filters -> tap Advocacy Organization -> scrolls to groupCardsEl + updates badge + LiveStatusRegion
			await page.goto(`${harness.baseUrl}/groups`, { waitUntil: 'load' });
			await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));
			await page.evaluate(() => {
				const orig = Element.prototype.scrollIntoView;
				/** @type {any} */ (window).__SCROLL_CALLS = [];
				Element.prototype.scrollIntoView = function (arg) {
					const opts = typeof arg === 'object' && arg ? arg : {};
					/** @type {any} */ (window).__SCROLL_CALLS.push({
						behavior: opts.behavior,
						block: opts.block
					});
					orig.call(this, { behavior: 'instant', block: opts.block || 'start' });
				};
			});
			await page.click('button[aria-controls="groups-filter-accordion"]');
			assert.equal(
				await page.getAttribute('button[aria-controls="groups-filter-accordion"]', 'aria-expanded'),
				'true'
			);
			await page.click('#groups-filter-accordion button:has-text("Advocacy Organization")');
			await page.waitForFunction(() => window.location.search.includes('group_type_ids=2'));
			await page.waitForFunction(() => /** @type {any} */ (window).__SCROLL_CALLS.length >= 1);
			await page.waitForFunction(() =>
				(document.querySelector('[role="status"]')?.textContent || '').includes('group')
			);
			const groupsScrollAudit = await page.evaluate(() => {
				const calls = /** @type {any[]} */ (/** @type {any} */ (window).__SCROLL_CALLS);
				const toggleText =
					document.querySelector('button[aria-controls="groups-filter-accordion"]')?.textContent ||
					'';
				const cardsWrapper = /** @type {HTMLElement} */ (
					document.querySelector('#group-list .scroll-mt-\\[var\\(--app-header-height\\)\\]')
				);
				return {
					lastScroll: calls[calls.length - 1],
					toggleText: toggleText.replace(/\s+/g, ' ').trim(),
					cardsTop: Math.round(cardsWrapper?.getBoundingClientRect().top || 9999),
					scrollWidth: document.documentElement.scrollWidth
				};
			});
			assert.deepEqual(groupsScrollAudit.lastScroll, { behavior: 'smooth', block: 'start' });
			assert.match(groupsScrollAudit.toggleText, /Filters\s+1/);
			assert.ok(
				Math.abs(groupsScrollAudit.cardsTop - 64) <= 4,
				`expected groupCardsEl top near 64px header on ${vp.width}x${vp.height}, got ${groupsScrollAudit.cardsTop}px`
			);
			assert.ok(groupsScrollAudit.scrollWidth <= vp.width);
		} finally {
			await context.close();
		}
	}

	// Desktop 1280x800: Filters toggle hidden, secondary controls open by default, facet chip does NOT auto-scroll
	const desktopContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
	try {
		const page = await desktopContext.newPage();
		await page.goto(`${harness.baseUrl}/ride`, { waitUntil: 'load' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));
		await page.evaluate(() => {
			const orig = Element.prototype.scrollIntoView;
			/** @type {any} */ (window).__SCROLL_CALLS = [];
			Element.prototype.scrollIntoView = function (arg) {
				const opts = typeof arg === 'object' && arg ? arg : {};
				/** @type {any} */ (window).__SCROLL_CALLS.push({
					behavior: opts.behavior,
					block: opts.block
				});
				orig.call(this, { behavior: 'instant', block: opts.block || 'start' });
			};
		});
		const desktopRide = await page.evaluate(() => {
			const toggle = document.querySelector('button[aria-controls="ride-filter-accordion"]');
			const country = document.querySelector('select[aria-label="Country"]');
			return {
				toggleVisible: Boolean(
					toggle?.parentElement && getComputedStyle(toggle.parentElement).display !== 'none'
				),
				countryVisible: Boolean(country && country.getBoundingClientRect().height >= 40)
			};
		});
		assert.equal(desktopRide.toggleVisible, false);
		assert.equal(desktopRide.countryVisible, true);
		await page.click('#ride-filter-accordion button:has-text("Casual")');
		await page.waitForFunction(() => window.location.search.includes('difficulty=Casual'));
		await page.waitForTimeout(50);
		assert.equal(
			await page.evaluate(() => /** @type {any} */ (window).__SCROLL_CALLS.length),
			0,
			'expected desktop /ride difficulty click not to auto-scroll'
		);

		await page.goto(`${harness.baseUrl}/groups`, { waitUntil: 'load' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));
		await page.evaluate(() => {
			const orig = Element.prototype.scrollIntoView;
			/** @type {any} */ (window).__SCROLL_CALLS = [];
			Element.prototype.scrollIntoView = function (arg) {
				const opts = typeof arg === 'object' && arg ? arg : {};
				/** @type {any} */ (window).__SCROLL_CALLS.push({
					behavior: opts.behavior,
					block: opts.block
				});
				orig.call(this, { behavior: 'instant', block: opts.block || 'start' });
			};
		});
		const desktopGroups = await page.evaluate(() => {
			const toggle = document.querySelector('button[aria-controls="groups-filter-accordion"]');
			const country = document.querySelector('select[aria-label="Country"]');
			return {
				toggleVisible: Boolean(
					toggle?.parentElement && getComputedStyle(toggle.parentElement).display !== 'none'
				),
				countryVisible: Boolean(country && country.getBoundingClientRect().height >= 36)
			};
		});
		assert.equal(desktopGroups.toggleVisible, false);
		assert.equal(desktopGroups.countryVisible, true);
		await page.click('#groups-filter-accordion button:has-text("Advocacy Organization")');
		await page.waitForFunction(() => window.location.search.includes('group_type_ids=2'));
		await page.waitForTimeout(50);
		assert.equal(
			await page.evaluate(() => /** @type {any} */ (window).__SCROLL_CALLS.length),
			0,
			'expected desktop /groups facet click not to auto-scroll'
		);
	} finally {
		await desktopContext.close();
	}
});
