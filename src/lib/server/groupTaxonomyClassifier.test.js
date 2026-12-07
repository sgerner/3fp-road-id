import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { build as buildVite } from 'vite';
import {
	CANONICAL_TAXONOMY_DEFINITIONS,
	TAXONOMY_FACET_KEYS,
	deriveFallbackProfileSelections,
	inferTaxonomyFromGroupText,
	normalizeEnrichedCategories,
	normalizeTaxonomyCategoryList,
	normalizeTaxonomyCategoryName,
	resolveEffectiveGroupTypeNames,
	resolveTaxonomyCategoryIds
} from '#lib/groups/taxonomyClassifier.js';
import { normalizeCountryCode, normalizeRegionCode } from '#lib/server/visitorLocation.js';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');

/** @type {import('playwright').Browser | null} */
let sharedBrowser = null;

after(async () => {
	if (sharedBrowser) {
		await sharedBrowser.close().catch(() => {});
		sharedBrowser = null;
	}
});

/**
 * @param {any} t
 * @returns {Promise<import('playwright').Browser | null>}
 */
async function getSharedChromiumOrSkip(t) {
	if (sharedBrowser) return sharedBrowser;
	const launchArgs = [
		'--no-sandbox',
		'--disable-gpu',
		'--disable-setuid-sandbox',
		'--disable-dev-shm-usage'
	];
	try {
		sharedBrowser = await chromium.launch({ headless: true, args: launchArgs });
		return sharedBrowser;
	} catch {
		for (const candidate of [
			'/usr/bin/google-chrome',
			'/usr/bin/google-chrome-stable',
			'/usr/bin/chromium',
			'/usr/bin/chromium-browser'
		]) {
			if (existsSync(candidate)) {
				sharedBrowser = await chromium.launch({
					headless: true,
					executablePath: candidate,
					args: launchArgs
				});
				return sharedBrowser;
			}
		}
		t.skip('No Chromium executable available for Playwright facet tab test');
		return null;
	}
}

test('defines all 27 canonical taxonomy options and normalizes shorthand aliases across all 4 facets', () => {
	assert.equal(CANONICAL_TAXONOMY_DEFINITIONS.group_types.length, 5);
	assert.equal(CANONICAL_TAXONOMY_DEFINITIONS.riding_disciplines.length, 11);
	assert.equal(CANONICAL_TAXONOMY_DEFINITIONS.audience_focuses.length, 7);
	assert.equal(CANONICAL_TAXONOMY_DEFINITIONS.skill_levels.length, 4);

	const totalOptions = TAXONOMY_FACET_KEYS.reduce(
		(sum, key) => sum + CANONICAL_TAXONOMY_DEFINITIONS[key].length,
		0
	);
	assert.equal(totalOptions, 27);

	// Shorthand alias normalization (AI enrichment & user inputs)
	assert.equal(normalizeTaxonomyCategoryName('group_types', 'Team'), 'Racing');
	assert.equal(normalizeTaxonomyCategoryName('group_types', 'Club'), 'Social');
	assert.equal(normalizeTaxonomyCategoryName('group_types', 'Advocacy Organization'), 'Advocacy');
	assert.equal(normalizeTaxonomyCategoryName('group_types', 'Bike Co-op'), 'Bike Mechanic');
	assert.equal(normalizeTaxonomyCategoryName('group_types', 'Randonneuring'), 'Touring');

	assert.equal(normalizeTaxonomyCategoryName('riding_disciplines', 'Road'), 'Road Cycling');
	assert.equal(normalizeTaxonomyCategoryName('riding_disciplines', 'MTB'), 'Mountain Biking (MTB)');
	assert.equal(normalizeTaxonomyCategoryName('riding_disciplines', 'Gravel'), 'Gravel Riding');
	assert.equal(normalizeTaxonomyCategoryName('riding_disciplines', 'Track'), 'Track Cycling');
	assert.equal(normalizeTaxonomyCategoryName('riding_disciplines', 'ebikes'), 'E-bike');
	assert.equal(
		normalizeTaxonomyCategoryName('riding_disciplines', 'Kid Friendly'),
		'Family/Kid-Friendly'
	);

	assert.equal(normalizeTaxonomyCategoryName('audience_focuses', 'Women'), 'Women-Only');
	assert.equal(normalizeTaxonomyCategoryName('audience_focuses', 'Beginners'), 'Beginner Friendly');
	assert.equal(normalizeTaxonomyCategoryName('audience_focuses', 'No-Drop'), 'No-Drop Rides');
	assert.equal(normalizeTaxonomyCategoryName('audience_focuses', 'LGBTQIA+'), 'LGBTQ+');

	assert.equal(normalizeTaxonomyCategoryName('skill_levels', 'Casual'), 'Beginner');
	assert.equal(normalizeTaxonomyCategoryName('skill_levels', 'Moderate'), 'Intermediate');
	assert.equal(normalizeTaxonomyCategoryName('skill_levels', 'Race pace'), 'Advanced');
	assert.equal(normalizeTaxonomyCategoryName('skill_levels', 'All Skill Levels'), 'All Levels');

	const normalizedEnriched = normalizeEnrichedCategories({
		group_types: ['Team', 'Club', 'Advocacy'],
		audience_focuses: ['Women', 'Beginners', 'No-Drop'],
		riding_disciplines: ['MTB', 'Road', 'Gravel', 'Track'],
		skill_levels: ['Beginner', 'All Skill Levels']
	});
	assert.deepEqual(normalizedEnriched, {
		group_types: ['Racing', 'Social', 'Advocacy'],
		audience_focuses: ['Women-Only', 'Beginner Friendly', 'No-Drop Rides'],
		riding_disciplines: ['Mountain Biking (MTB)', 'Road Cycling', 'Gravel Riding', 'Track Cycling'],
		skill_levels: ['Beginner', 'All Levels']
	});

	// Resolves canonical IDs across all 4 facets for form checkbox binding
	const groupTypesCatalog = CANONICAL_TAXONOMY_DEFINITIONS.group_types.map((d, i) => ({
		id: i + 1,
		name: d.name
	}));
	const skillsCatalog = CANONICAL_TAXONOMY_DEFINITIONS.skill_levels.map((d, i) => ({
		id: i + 10,
		name: d.name
	}));
	assert.deepEqual(
		resolveTaxonomyCategoryIds('group_types', ['Team', 'Advocacy'], groupTypesCatalog),
		[1, 2]
	);
	assert.deepEqual(
		resolveTaxonomyCategoryIds('skill_levels', ['Casual', 'All Abilities'], skillsCatalog),
		[10, 13]
	);
	assert.deepEqual(
		normalizeTaxonomyCategoryList('group_types', ['Team', 'Racing'], groupTypesCatalog),
		['Racing']
	);
});

test('derives runtime badges for Social-only clubs while strictly preserving explicit non-Social owner tags', () => {
	const catalogTypes = CANONICAL_TAXONOMY_DEFINITIONS.group_types.map((d, i) => ({
		id: i + 1,
		name: d.name
	}));

	const bikeEastBay = {
		id: 'group-beb',
		name: '(Oakland) Bike East Bay',
		tagline: 'Bicycle advocacy organization',
		description: null
	};
	assert.deepEqual(resolveEffectiveGroupTypeNames(bikeEastBay, ['Social'], catalogTypes), [
		'Advocacy'
	]);

	// Generic social club with no specific type cues keeps Social
	const coffeeClub = {
		id: 'group-coffee',
		name: 'Sunday Morning Coffee Riders',
		tagline: 'Casual weekly rides for coffee and donuts',
		description: 'Friendly social ride every Sunday.'
	};
	assert.deepEqual(resolveEffectiveGroupTypeNames(coffeeClub, ['Social'], catalogTypes), [
		'Social'
	]);

	// Explicit non-Social owner tag is NEVER overridden even when text mentions advocacy/mechanic
	const claimedOwnerClub = {
		id: 'group-owner',
		name: 'Metro Coalition Velo',
		tagline: 'Bicycle advocacy and repair collective',
		description: 'Safe streets advocacy and bike kitchen.'
	};
	assert.deepEqual(resolveEffectiveGroupTypeNames(claimedOwnerClub, ['Touring'], catalogTypes), [
		'Touring'
	]);

	// Alphanumeric MTB name (207MTB) and skill_levels_description inference
	const maineMtb = {
		id: 'group-207mtb',
		name: '207MTB - Maine Mountain Biking! (207MTB)',
		tagline: 'Cycling club',
		description: 'All skill levels welcome on singletrack rides.',
		skill_levels_description: 'Beginner and intermediate paces'
	};
	const inferred = inferTaxonomyFromGroupText(maineMtb);
	assert.ok(inferred.riding_disciplines.includes('Mountain Biking (MTB)'));
	assert.ok(inferred.skill_levels.includes('Beginner'));
	assert.ok(inferred.skill_levels.includes('Intermediate'));
	assert.ok(inferred.skill_levels.includes('All Levels'));

	// Profile snapshot selection fallback respects claimed owner precedence
	const taxonomyCatalog = {
		groupTypes: catalogTypes,
		audienceFocuses: CANONICAL_TAXONOMY_DEFINITIONS.audience_focuses.map((d, i) => ({
			id: i + 1,
			name: d.name
		})),
		ridingDisciplines: CANONICAL_TAXONOMY_DEFINITIONS.riding_disciplines.map((d, i) => ({
			id: i + 1,
			name: d.name
		})),
		skillLevels: CANONICAL_TAXONOMY_DEFINITIONS.skill_levels.map((d, i) => ({
			id: i + 1,
			name: d.name
		}))
	};

	const unclaimedDerived = deriveFallbackProfileSelections({
		group: maineMtb,
		taxonomyCatalog,
		explicitSelected: {
			group_type_ids: [5], // Social
			audience_focus_ids: [],
			riding_discipline_ids: [],
			skill_level_ids: []
		},
		isClaimed: false
	});
	assert.deepEqual(unclaimedDerived.group_type_ids, [5]);
	assert.ok(unclaimedDerived.riding_discipline_ids.includes(2)); // Mountain Biking (MTB)
	assert.ok(unclaimedDerived.skill_level_ids.includes(1)); // Beginner
	assert.ok(unclaimedDerived.skill_level_ids.includes(4)); // All Levels

	const claimedExplicitPreserved = deriveFallbackProfileSelections({
		group: bikeEastBay,
		taxonomyCatalog,
		explicitSelected: {
			group_type_ids: [1], // Racing explicitly chosen by owner
			audience_focus_ids: [4],
			riding_discipline_ids: [1],
			skill_level_ids: [3]
		},
		isClaimed: true
	});
	assert.deepEqual(claimedExplicitPreserved, {
		group_type_ids: [1],
		audience_focus_ids: [4],
		riding_discipline_ids: [1],
		skill_level_ids: [3]
	});
});

test('normalizeRegionCode merges AZ and Arizona into 50 distinct US regions', () => {
	const rawStates = [
		'AL',
		'AK',
		'AZ',
		'Arizona',
		'AR',
		'CA',
		'CO',
		'CT',
		'DE',
		'FL',
		'GA',
		'HI',
		'ID',
		'IL',
		'IN',
		'IA',
		'KS',
		'KY',
		'LA',
		'ME',
		'MD',
		'MA',
		'MI',
		'MN',
		'MS',
		'MO',
		'MT',
		'NE',
		'NV',
		'NH',
		'NJ',
		'NM',
		'NY',
		'NC',
		'ND',
		'OH',
		'OK',
		'OR',
		'PA',
		'RI',
		'SC',
		'SD',
		'TN',
		'TX',
		'UT',
		'VT',
		'VA',
		'WA',
		'WV',
		'WI',
		'DC' // 49 states + DC + duplicate 'Arizona' = 51 raw strings -> 50 normalized regions
	];
	assert.equal(new Set(rawStates).size, 51);

	const normalizedRegions = new Set(
		rawStates.map((st) => {
			const country = normalizeCountryCode('United States');
			const region = normalizeRegionCode(country, st);
			return `${country}::${region}`;
		})
	);
	assert.equal(normalizedRegions.size, 50);
	assert.equal(normalizedRegions.has('US::AZ'), true);
	assert.equal(normalizedRegions.has('US::Arizona'), false);
});

test('AI enrichment endpoint schema and category normalizers include skill_levels and canonical labels', () => {
	const serverSource = readFileSync(
		resolve(ROOT_DIR, 'src/routes/api/ai/enrich-group/+server.js'),
		'utf8'
	);
	assert.match(
		serverSource,
		/required:\s*\[\s*'group_types',\s*'audience_focuses',\s*'riding_disciplines',\s*'skill_levels'\s*\]/
	);
	assert.match(
		serverSource,
		/skill_levels:\s*\{\s*type:\s*'array',\s*items:\s*\{\s*type:\s*'string'\s*\}\s*\}/
	);

	const newGroupSource = readFileSync(
		resolve(ROOT_DIR, 'src/routes/groups/new/+page.svelte'),
		'utf8'
	);
	assert.match(newGroupSource, /'skill_level_ids'/);
	assert.match(newGroupSource, /resolveTaxonomyCategoryIds/);

	const presenceSource = readFileSync(
		resolve(ROOT_DIR, 'src/routes/groups/[slug]/manage/presence/+page.svelte'),
		'utf8'
	);
	assert.match(presenceSource, /profileDraft\.skill_level_ids\s*=\s*mergeEnrichedCategoryIds/);
});

test('/groups renders Lane Lines square facet tabs, hides zero-match chips, preserves active selections across tabs, displays 50 Regions, and badges Card 1 Bike East Bay as ADVOCACY', async (t) => {
	const browser = await getSharedChromiumOrSkip(t);
	if (!browser) return;

	const tempOutDir = mkdtempSync(join(tmpdir(), '3fp-groups-facets-'));

	/** @type {Record<string, string>} */
	const virtualModules = {
		'virtual:KitState.svelte': `
			<script module>
				let currentUrl = $state(new URL(globalThis.location?.href ?? 'http://127.0.0.1/groups'));
				let currentNavigatingTo = $state(null);

				export const page = {
					get url() {
						return currentUrl;
					},
					data: {}
				};

				export const navigating = {
					get to() {
						return currentNavigatingTo;
					}
				};

				export function __setCurrentUrl(nextUrl) {
					currentUrl = new URL(String(nextUrl), globalThis.location?.origin ?? 'http://127.0.0.1');
				}
			</script>
		`,
		'$app/state': `export { navigating, page } from 'virtual:KitState.svelte';`,
		'$app/env': `export const browser = typeof window !== 'undefined'; export const dev = false; export const building = false;`,
		'$app/environment': `export const browser = typeof window !== 'undefined'; export const dev = false; export const building = false;`,
		'$app/env/public': `
			export const PUBLIC_GOOGLE_MAPS_API_KEY = '';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
			export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder';
			export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
		`,
		'$env/static/public': `
			export const PUBLIC_GOOGLE_MAPS_API_KEY = '';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
			export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder';
			export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
		`,
		'$app/navigation': `
			import { __setCurrentUrl } from 'virtual:KitState.svelte';
			export function beforeNavigate() {}
			export function afterNavigate() {}
			export async function goto(target, opts = {}) {
				const nextUrl = new URL(String(target), window.location.href);
				if (opts.replace) history.replaceState(history.state, '', nextUrl);
				else history.pushState({}, '', nextUrl);
				__setCurrentUrl(nextUrl);
				window.__SYNC_GROUPS_DATA?.(nextUrl);
			}
		`,
		'virtual:GroupsFacetHarness.svelte': `
			<script>
				import GroupsPage from '/src/routes/groups/+page.svelte';
				import { parseGroupsUrlState } from '/src/lib/url/directoryUrlState.js';
				import { __setCurrentUrl } from 'virtual:KitState.svelte';

				const GROUP_TYPES = [
					{ id: 2, name: 'Advocacy' },
					{ id: 3, name: 'Bike Mechanic' },
					{ id: 1, name: 'Racing' },
					{ id: 5, name: 'Social' },
					{ id: 4, name: 'Touring' }
				];
				const RIDING_DISCIPLINES = [
					{ id: 11, name: 'Adaptive Cycling' },
					{ id: 3, name: 'Gravel Riding' },
					{ id: 2, name: 'Mountain Biking (MTB)' },
					{ id: 1, name: 'Road Cycling' }
				];
				const AUDIENCE_FOCUSES = [
					{ id: 6, name: 'Beginner Friendly' },
					{ id: 5, name: 'Seniors' },
					{ id: 2, name: 'Women-Only' }
				];
				const SKILL_LEVELS = [
					{ id: 4, name: 'All Levels' },
					{ id: 1, name: 'Beginner' },
					{ id: 2, name: 'Intermediate' }
				];
				const FACET_COUNTS = {
					group_types: { 1: 89, 2: 387, 3: 0, 4: 31, 5: 1053 },
					riding_disciplines: { 1: 186, 2: 199, 3: 14, 11: 0 },
					audience_focuses: { 2: 25, 5: 0, 6: 39 },
					skill_levels: { 1: 41, 2: 0, 4: 57 }
				};
				const CLUBS = [
					{
						id: 'club-beb',
						slug: 'oakland-bike-east-bay',
						name: '(Oakland) Bike East Bay',
						tagline: 'Bicycle advocacy organization',
						city: 'Oakland',
						state_region: 'CA',
						country: 'US',
						cover_photo_url: '',
						logo_url: '',
						latitude: 37.8044,
						longitude: -122.2712
					},
					{
						id: 'club-207mtb',
						slug: '207mtb',
						name: '207MTB - Maine Mountain Biking!',
						tagline: 'Maine singletrack riders',
						city: 'Portland',
						state_region: 'ME',
						country: 'US',
						cover_photo_url: '',
						logo_url: '',
						latitude: 43.6591,
						longitude: -70.2568
					}
				];

				function buildData(urlInput) {
					const urlObj = new URL(urlInput, window.location.origin);
					const parsed = parseGroupsUrlState(urlObj.searchParams);
					__setCurrentUrl(urlObj);
					return {
						groups: CLUBS,
						totalGroups: CLUBS.length,
						directoryTotalGroups: 1055,
						regionCount: 50,
						facet_counts: FACET_COUNTS,
						mapPoints: [],
						group_types: GROUP_TYPES,
						riding_disciplines: RIDING_DISCIPLINES,
						audience_focuses: AUDIENCE_FOCUSES,
						skill_levels: SKILL_LEVELS,
						group_types_map: {
							'club-beb': ['Advocacy'],
							'club-207mtb': ['Social']
						},
						proximityActive: false,
						proximityLabel: '',
						filters: { ...parsed, limit: 24 }
					};
				}

				let data = $state(buildData(window.location.href));
				window.__SYNC_GROUPS_DATA = (nextUrl) => {
					data = buildData(nextUrl);
				};
			</script>

			<GroupsPage {data} />
		`,
		'virtual:entry.js': `
			import '/src/app.css';
			import { mount } from 'svelte';
			import Harness from 'virtual:GroupsFacetHarness.svelte';
			mount(Harness, { target: document.getElementById('app') });
			window.__READY = true;
		`
	};

	/** @type {import('http').Server | null} */
	let server = null;
	try {
		await buildVite({
			configFile: false,
			root: ROOT_DIR,
			logLevel: 'silent',
			resolve: {
				alias: [
					{ find: /^#lib\/(.*)$/, replacement: `${resolve(ROOT_DIR, 'src/lib')}/$1` },
					{ find: /^\$lib\/(.*)$/, replacement: `${resolve(ROOT_DIR, 'src/lib')}/$1` }
				]
			},
			plugins: [
				{
					name: 'virtual-groups-facet-harness',
					enforce: 'pre',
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
				tailwindcss(),
				svelte({
					preprocess: vitePreprocess(),
					compilerOptions: { runes: true }
				}),
				{
					name: 'virtual-html-index',
					generateBundle() {
						this.emitFile({
							type: 'asset',
							fileName: 'entry-map.json',
							source: JSON.stringify({ ok: true })
						});
					}
				}
			],
			build: {
				outDir: tempOutDir,
				emptyOutDir: true,
				rollupOptions: {
					input: 'virtual:entry.js',
					output: {
						entryFileNames: 'entry.js',
						chunkFileNames: 'chunk-[name].js',
						assetFileNames: 'asset-[name][extname]'
					}
				}
			}
		});

		const cssFile = readdirSync(tempOutDir).find((f) => f.endsWith('.css'));
		const cssAsset = cssFile ? `/${cssFile}` : '';
		server = http.createServer((req, res) => {
			const reqPath = (req.url || '/').split('?')[0];
			const candidate = join(tempOutDir, reqPath.replace(/^\/+/, ''));
			if (reqPath !== '/' && reqPath !== '/groups' && existsSync(candidate)) {
				const ext = candidate.endsWith('.js')
					? 'text/javascript'
					: candidate.endsWith('.css')
						? 'text/css'
						: 'application/octet-stream';
				res.writeHead(200, { 'content-type': ext });
				res.end(readFileSync(candidate));
				return;
			}
			res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
			res.end(
				`<!doctype html><html><head>${cssAsset ? `<link rel="stylesheet" href="${cssAsset}">` : ''}</head><body><div id="app"></div><script type="module" src="/entry.js"></script></body></html>`
			);
		});

		await new Promise((resolveListen) =>
			server?.listen(0, '127.0.0.1', () => resolveListen(undefined))
		);
		const addr = /** @type {import('net').AddressInfo} */ (server.address());
		const baseUrl = `http://127.0.0.1:${addr.port}`;

		const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
		try {
			const page = await context.newPage();
			await page.goto(`${baseUrl}/groups?sort=name`, { waitUntil: 'load' });
			await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__READY));

			const initialAudit = await page.evaluate(() => {
				const statsItems = Array.from(
					document.querySelectorAll('dl[aria-label="Directory statistics"] div')
				).map((div) => ({
					value: div.querySelector('dd')?.textContent?.trim(),
					label: div.querySelector('dt')?.textContent?.trim()
				}));

				const tabs = Array.from(
					document.querySelectorAll(
						'[role="tablist"][aria-label="Category filter facets"] [role="tab"]'
					)
				).map((tab) => {
					const style = getComputedStyle(tab);
					return {
						label: tab.textContent?.trim(),
						selected: tab.getAttribute('aria-selected'),
						borderRadius: style.borderTopLeftRadius,
						borderBottomWidth: style.borderBottomWidth
					};
				});

				const moreFiltersExists = Array.from(document.querySelectorAll('button')).some((b) =>
					(b.textContent || '').includes('More Filters')
				);

				const typePanelChips = Array.from(
					document.querySelectorAll('[role="tabpanel"] button')
				).map((b) => (b.textContent || '').trim());

				const firstCard = document.querySelector(
					'#group-list a[href="/groups/oakland-bike-east-bay"]'
				);
				const firstCardText = firstCard?.textContent || '';

				return {
					statsItems,
					tabs,
					moreFiltersExists,
					typePanelChips,
					firstCardText
				};
			});

			// 50 normalized regions
			assert.deepEqual(
				initialAudit.statsItems.find((s) => s.label === 'Regions'),
				{ value: '50', label: 'Regions' }
			);

			// More Filters drawer removed; 4 Lane Lines square tabs rendered with 0px border-radius & 4px underline
			assert.equal(initialAudit.moreFiltersExists, false);
			assert.deepEqual(
				initialAudit.tabs.map((tab) => tab.label),
				['Type', 'Disciplines', 'Audience', 'Skills']
			);
			assert.equal(initialAudit.tabs[0].selected, 'true');
			assert.equal(initialAudit.tabs[0].borderRadius, '0px');
			assert.equal(initialAudit.tabs[0].borderBottomWidth, '4px');

			// Zero-match `Bike Mechanic` (count: 0) is hidden on Type tab; populated chips shown
			assert.deepEqual(initialAudit.typePanelChips, [
				'All Types',
				'Advocacy',
				'Racing',
				'Social',
				'Touring'
			]);

			// Card 1 (Oakland) Bike East Bay displays ADVOCACY instead of SOCIAL
			assert.match(initialAudit.firstCardText, /Advocacy/i);
			assert.doesNotMatch(initialAudit.firstCardText, /\bSocial\b/i);

			// Click `Advocacy` chip, wait for 300ms debounce URL apply, then switch to `Disciplines` tab
			await page.click('[role="tabpanel"] button:has-text("Advocacy")');
			await page.waitForFunction(() => window.location.search.includes('group_type_ids=2'));

			await page.click('[role="tab"]:has-text("Disciplines")');
			const disciplinesAudit = await page.evaluate(() => {
				const panelChips = Array.from(document.querySelectorAll('[role="tabpanel"] button')).map(
					(b) => (b.textContent || '').trim()
				);
				const activeStripChips = Array.from(
					document.querySelectorAll('[aria-label="Active category filters"] button')
				).map((b) => (b.textContent || '').trim());
				return { panelChips, activeStripChips };
			});

			// Zero-match `Adaptive Cycling` (count: 0) is hidden; MTB, Gravel, Road are shown
			assert.deepEqual(disciplinesAudit.panelChips, [
				'All Disciplines',
				'Gravel Riding',
				'Mountain Biking (MTB)',
				'Road Cycling'
			]);
			// Active selection `Type: Advocacy` stays visible across tab switches!
			assert.deepEqual(disciplinesAudit.activeStripChips, ['Type: Advocacy']);
		} finally {
			await context.close();
		}
	} finally {
		if (server) {
			await new Promise((r) => server?.close(r));
		}
		rmSync(tempOutDir, { recursive: true, force: true });
	}
});
