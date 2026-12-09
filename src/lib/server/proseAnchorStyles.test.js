import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { build as buildVite } from 'vite';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');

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

test('scoped prose anchor rules and data-prose-links attributes are wired cleanly', () => {
	const appCss = readFileSync(resolve(ROOT_DIR, 'src/app.css'), 'utf8');
	const ridePage = readFileSync(resolve(ROOT_DIR, 'src/routes/ride/[slug]/+page.svelte'), 'utf8');
	const questionFields = readFileSync(
		resolve(ROOT_DIR, 'src/lib/components/volunteer/VolunteerQuestionFields.svelte'),
		'utf8'
	);
	const communicationsStep = readFileSync(
		resolve(ROOT_DIR, 'src/lib/components/volunteer/CommunicationsStep.svelte'),
		'utf8'
	);

	assert.match(
		appCss,
		/\.app-shell main a:is\(\.btn,\s*\.chip,\s*\.badge,\s*\.no-underline\):hover/
	);
	assert.doesNotMatch(appCss, /\.app-shell main a:hover\s*\{/);
	assert.match(appCss, /:is\(\.linkified-url,\s*\[data-prose-links\] a\)/);
	assert.match(appCss, /content:\s*' \\2197\\FE0E' \/ ''/);
	assert.doesNotMatch(ridePage, /:global\(\.linkified-url\)/);
	assert.match(questionFields, /data-prose-links[\s\S]*?renderMarkdown\(question\.help_text\)/);
	assert.equal((communicationsStep.match(/\bdata-prose-links\b/g) || []).length, 2);
});

test('computed styles underline .linkified-url and [data-prose-links] anchors across ride and volunteer views in light and dark themes', async (t) => {
	const browser = await launchTestChromium();
	if (!browser) {
		t.skip('No Chromium executable available');
		return;
	}

	const clientCacheDir = mkdtempSync(join(tmpdir(), 'vite-prose-anchors-test-'));
	/** @type {Record<string, string>} */
	const clientVirtuals = {
		'$app/state': `
			export const page = {
				url: new URL('https://3fp.org/ride/hawes-ride'),
				params: { slug: 'hawes-ride' },
				data: {}
			};
		`,
		'$app/env': `export const browser = true; export const dev = false;`,
		'$app/env/public': `
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
			export const PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';
			export const PUBLIC_SUPABASE_URL = 'http://127.0.0.1:9';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
		`,
		'$app/environment': `export const browser = true; export const dev = false; export const building = false; export const version = 'test';`,
		'$app/navigation': `
			export const goto = async () => {};
			export const invalidate = async () => {};
			export const invalidateAll = async () => {};
			export const refreshAll = async () => {};
			export const replaceState = () => {};
		`,
		'virtual:ProseLinksHarness.svelte': `
			<script>
				import '/src/app.css';
				import RidePage from '/src/routes/ride/[slug]/+page.svelte';
				import VolunteerQuestionFields from '/src/lib/components/volunteer/VolunteerQuestionFields.svelte';
				import CommunicationsStep from '/src/lib/components/volunteer/CommunicationsStep.svelte';
				import { setAssistantContext } from '/src/lib/ai/assistantContext.svelte.js';

				let { rideData, questions, eventEmails } = $props();
				const assistantContext = setAssistantContext();
				assistantContext.setPathname('/ride/hawes-ride');
			</script>

			<div class="app-shell">
				<main>
					<section id="ride-fixture">
						<RidePage data={rideData} />
					</section>

					<section id="volunteer-questions-fixture" class="bg-surface-900 text-surface-50 p-6">
						<VolunteerQuestionFields {questions} values={{}} errors={{}} onChange={() => {}} />
					</section>

					<section id="communications-fixture" class="bg-surface-50-950 text-surface-900-100 p-6">
						<CommunicationsStep
							eventDetails={{ title: 'Hawes Trail Day' }}
							opportunities={[]}
							{eventEmails}
							showCustomQuestionsSection={false}
							showScheduledEmailsSection={true}
							showSentHistory={true}
							showAiComposer={false}
						/>
					</section>

					<section id="control-anchors-fixture" class="flex gap-4 p-6">
						<a href="#btn" class="btn preset-filled-primary-500">Button Link</a>
						<a href="#chip" class="chip preset-tonal-primary">Chip Link</a>
						<a href="#badge" class="badge preset-tonal-secondary">Badge Link</a>
						<a href="#plain" class="no-underline">No Underline Link</a>
					</section>
				</main>
			</div>
		`,
		'virtual:prose-links-entry': `
			import { mount } from 'svelte';
			import Harness from 'virtual:ProseLinksHarness.svelte';
			mount(Harness, {
				target: document.getElementById('app'),
				props: window.__PROSE_LINKS_DATA
			});
			window.__PROSE_LINKS_MOUNTED = true;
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
				alias: { '#lib': resolve(ROOT_DIR, 'src/lib') }
			},
			plugins: [
				{
					name: 'prose-links-virtuals',
					resolveId(id) {
						return id in clientVirtuals ? `\0${id}` : null;
					},
					load(id) {
						return id.startsWith('\0') && id.slice(1) in clientVirtuals
							? clientVirtuals[id.slice(1)]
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
					input: 'virtual:prose-links-entry',
					output: {
						codeSplitting: false,
						entryFileNames: 'prose-links-client.js',
						assetFileNames: 'prose-links-client.[ext]'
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

		const futureStart = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
		const futureEnd = new Date(
			Date.now() + 7 * 24 * 60 * 60 * 1000 + 2 * 3600 * 1000
		).toISOString();
		const harnessData = {
			rideData: {
				ride: {
					activity: {
						id: 'act-hawes',
						slug: 'hawes-ride',
						title: 'Hawes Ride',
						summary: 'Meet at the trailhead; route map at https://trailforks.com/region/hawes/.',
						description:
							'Flowy desert singletrack with regroups. Check trail status at https://www.hawestrailalliance.com/trails/status/before-riding-with-very-long-slug-segment-for-wrap-check before rolling.',
						timezone: 'America/Phoenix',
						starts_at: futureStart,
						ends_at: futureEnd,
						start_location_name: 'Bush Highway Trailhead',
						start_location_address: '4500 N Bush Hwy, Mesa, AZ',
						start_latitude: 33.5419,
						start_longitude: -111.6749,
						source_event_id: null,
						host_user_id: null,
						host_group_id: null,
						group: null
					},
					rideDetails: {
						estimated_distance_miles: 14,
						estimated_duration_minutes: 95,
						elevation_gain_feet: 1100,
						is_no_drop: true,
						pace_notes: 'Intermediate climbs, regroup at junctions.',
						surface_types: ['Singletrack'],
						bike_suitability: ['Mountain'],
						accessibility_notes: null,
						participant_visibility: 'public',
						image_urls: []
					},
					difficultyLevels: [{ name: 'Intermediate' }],
					ridingDisciplines: [{ name: 'MTB' }],
					recurrenceRule: null,
					occurrences: [
						{
							id: 'occ-hawes-1',
							status: 'scheduled',
							starts_at: futureStart,
							ends_at: futureEnd,
							timezone: 'America/Phoenix',
							start_location_name: 'Bush Highway Trailhead',
							start_location_address: '4500 N Bush Hwy, Mesa, AZ',
							start_latitude: 33.5419,
							start_longitude: -111.6749,
							rsvps: []
						}
					]
				},
				currentUser: null,
				canManage: false
			},
			questions: [
				{
					id: 'q-waiver',
					label: 'Safety Briefing',
					field_type: 'checkbox',
					is_required: true,
					help_text:
						'Read the [volunteer safety handbook](https://3fp.org/learn/volunteer-safety) before arriving.'
				}
			],
			eventEmails: [
				{
					id: 'sent-1',
					email_type: 'reminder',
					subject: 'Trailhead logistics',
					body: 'Parking details are posted at [Hawes Map](https://3fp.org/ride/hawes-ride).',
					lastSentAt: futureStart
				},
				{
					id: 'sched-1',
					email_type: 'reminder',
					subject: 'Morning check-in',
					body: 'Review the [shift checklist](https://3fp.org/volunteer/checklist) ahead of time.',
					send_offset_minutes: 60
				}
			]
		};

		server = createHttpServer((req, res) => {
			const url = new URL(req.url || '/', 'http://127.0.0.1');
			if (url.pathname === '/') {
				res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
				res.end(
					`<!doctype html><html data-theme="3fp"><head><link rel="stylesheet" href="/prose-links-client.css" /></head><body><div id="app"></div><script>window.__PROSE_LINKS_DATA = ${JSON.stringify(harnessData)};</script><script type="module" src="/prose-links-client.js"></script></body></html>`
				);
				return;
			}
			if (url.pathname === '/prose-links-client.js') {
				res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
				res.end(jsChunk.code);
				return;
			}
			if (url.pathname === '/prose-links-client.css') {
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

		const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
		await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded' });
		await page.waitForFunction(() => Reflect.get(window, '__PROSE_LINKS_MOUNTED') === true);

		// Expand Sent History accordion so Sent History Body markdown link is mounted
		await page.getByRole('button', { name: /Trailhead logistics/i }).click();
		await page.waitForSelector('#communications-fixture [data-prose-links] a');

		/**
		 * @param {string} selector
		 * @param {{ interactive?: boolean }} [options]
		 */
		async function readLinkMetrics(selector, { interactive = true } = {}) {
			const locator = page.locator(selector).first();
			const rest = await locator.evaluate((el) => {
				const style = getComputedStyle(el);
				const afterStyle = getComputedStyle(el, '::after');
				return {
					line: style.textDecorationLine,
					thickness: style.textDecorationThickness,
					offset: style.textUnderlineOffset,
					overflowWrap: style.overflowWrap,
					afterContent: afterStyle.content,
					color: style.color,
					parentColor: el.parentElement ? getComputedStyle(el.parentElement).color : '',
					pointerEvents: style.pointerEvents,
					tabIndex: el instanceof HTMLElement ? el.tabIndex : null
				};
			});

			if (!interactive) {
				return { rest, hover: rest, focus: rest };
			}

			await locator.hover();
			const hover = await locator.evaluate((el) => {
				const style = getComputedStyle(el);
				return {
					line: style.textDecorationLine,
					thickness: style.textDecorationThickness
				};
			});

			await locator.focus();
			const focus = await locator.evaluate((el) => {
				const style = getComputedStyle(el);
				return {
					line: style.textDecorationLine,
					thickness: style.textDecorationThickness
				};
			});

			return { rest, hover, focus };
		}

		// 1. Ride hero & About this ride .linkified-url anchors
		const heroLink = await readLinkMetrics('#ride-fixture a.linkified-url[href*="trailforks.com"]');
		assert.equal(heroLink.rest.line, 'underline');
		assert.equal(heroLink.rest.thickness, '2px');
		assert.equal(heroLink.rest.offset, '3px');
		assert.equal(heroLink.rest.overflowWrap, 'anywhere');
		assert.match(heroLink.rest.afterContent, /\u2197/);
		assert.equal(heroLink.rest.color, heroLink.rest.parentColor);
		assert.equal(heroLink.hover.line, 'underline');
		assert.equal(heroLink.hover.thickness, '3px');
		assert.equal(heroLink.focus.line, 'underline');
		assert.equal(heroLink.focus.thickness, '3px');

		const aboutLink = await readLinkMetrics(
			'#ride-fixture a.linkified-url[href*="hawestrailalliance.com"]'
		);
		assert.equal(aboutLink.rest.line, 'underline');
		assert.equal(aboutLink.rest.thickness, '2px');
		assert.equal(aboutLink.rest.offset, '3px');
		assert.equal(aboutLink.rest.overflowWrap, 'anywhere');
		assert.match(aboutLink.rest.afterContent, /\u2197/);
		assert.equal(aboutLink.rest.color, aboutLink.rest.parentColor);
		assert.equal(aboutLink.hover.line, 'underline');
		assert.equal(aboutLink.hover.thickness, '3px');

		// 2. VolunteerQuestionFields and CommunicationsStep links in light and dark themes
		for (const theme of ['light', 'dark']) {
			await page.mouse.move(0, 0);
			await page.evaluate((mode) => {
				if (document.activeElement instanceof HTMLElement) {
					document.activeElement.blur();
				}
				document.documentElement.classList.toggle('dark', mode === 'dark');
			}, theme);

			const qLink = await readLinkMetrics('#volunteer-questions-fixture [data-prose-links] a');
			assert.equal(qLink.rest.line, 'underline', `Question link should underline in ${theme}`);
			assert.equal(qLink.rest.thickness, '2px');
			assert.equal(qLink.hover.line, 'underline');
			assert.equal(qLink.hover.thickness, '3px');
			assert.match(qLink.rest.afterContent, /\u2197/);

			const historyLink = await readLinkMetrics(
				'#communications-fixture [data-prose-links] a[href*="hawes-ride"]',
				{ interactive: false }
			);
			assert.equal(
				historyLink.rest.line,
				'underline',
				`Sent history link should underline in ${theme}`
			);
			assert.equal(historyLink.rest.thickness, '2px');
			assert.equal(historyLink.rest.pointerEvents, 'none');
			assert.equal(historyLink.rest.tabIndex, -1);
			assert.match(historyLink.rest.afterContent, /\u2197/);

			const previewLink = await readLinkMetrics(
				'#communications-fixture [data-prose-links] a[href*="checklist"]',
				{ interactive: false }
			);
			assert.equal(
				previewLink.rest.line,
				'underline',
				`Body preview link should underline in ${theme}`
			);
			assert.equal(previewLink.rest.thickness, '2px');
			assert.equal(previewLink.rest.pointerEvents, 'none');
			assert.equal(previewLink.rest.tabIndex, -1);
			assert.match(previewLink.rest.afterContent, /\u2197/);

			const screenshotDir = process.env.PROSE_ANCHOR_SCREENSHOT_DIR;
			if (screenshotDir) {
				if (theme === 'light') {
					await page
						.locator('#ride-fixture')
						.screenshot({ path: join(screenshotDir, 'ride-prose-links.png') });
				}
				await page
					.locator('#volunteer-questions-fixture')
					.screenshot({ path: join(screenshotDir, `volunteer-questions-${theme}.png`) });
				await page
					.locator('#communications-fixture')
					.screenshot({ path: join(screenshotDir, `volunteer-communications-${theme}.png`) });
			}
		}

		// 3. Control anchors (.btn, .chip, .badge, .no-underline) keep text-decoration: none on hover
		for (const controlSelector of [
			'#control-anchors-fixture a.btn',
			'#control-anchors-fixture a.chip',
			'#control-anchors-fixture a.badge',
			'#control-anchors-fixture a.no-underline'
		]) {
			const control = page.locator(controlSelector);
			await control.hover();
			const hoverLine = await control.evaluate((el) => getComputedStyle(el).textDecorationLine);
			assert.equal(hoverLine, 'none', `${controlSelector} should not underline on hover`);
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
