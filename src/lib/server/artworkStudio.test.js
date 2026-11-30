import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { createServer as createViteServer } from 'vite';
import { COVER_MOOD_OPTIONS, IMAGE_TONE_OPTIONS, getImageTonePreset } from '../ai/imageTones.js';
import { SOCIAL_TONE_OPTIONS, getSocialTonePreset } from '../ai/socialTones.js';
import {
	BIKE_VIBE_STYLE_ID,
	STATE_MASCOT_STYLE_ID,
	buildArtworkStyleOptions,
	inferBikeVibeIdFromContext,
	inferStateCodeFromContext,
	resolveDefaultBikeVibeId,
	resolveDefaultStateCode,
	styleRequiresBikeVibeSelection,
	styleRequiresStateSelection,
	validateArtworkStyleSelection
} from '../ai/artworkStudio.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');

const EXPECTED_PRESET_IDS = [
	'passionate_advocate',
	'rebellious',
	'playful',
	'serious_organizer',
	'wonky_teacher',
	'neighborly',
	'bold_beautiful',
	'eccentric',
	'calm_collected',
	'peaceful_mindful',
	'feisty',
	'boisterous',
	'flaming_gay'
];

test('cover mood options preserve all 13 preset IDs with clean visual-only labels and descriptions', () => {
	assert.equal(IMAGE_TONE_OPTIONS, COVER_MOOD_OPTIONS);
	assert.deepEqual(
		COVER_MOOD_OPTIONS.map((option) => option.id),
		EXPECTED_PRESET_IDS
	);

	const profanityPattern = /\b(fuck|fucking|shit|damn|bitch)\b/i;

	for (const option of COVER_MOOD_OPTIONS) {
		assert.equal(typeof option.label, 'string');
		assert.ok(option.label.trim().length > 0, `Missing label for ${option.id}`);
		assert.equal(typeof option.description, 'string');
		assert.ok(option.description.trim().length > 0, `Missing description for ${option.id}`);
		assert.equal(typeof option.imagePrompt, 'string');
		assert.ok(option.imagePrompt.trim().length > 0, `Missing imagePrompt for ${option.id}`);
		assert.equal('guidance' in option, false, `${option.id} should not expose social guidance`);
		assert.equal('example' in option, false, `${option.id} should not expose social example`);
		assert.equal(
			profanityPattern.test(`${option.label} ${option.description} ${option.imagePrompt}`),
			false,
			`${option.id} should not include profanity in cover mood options`
		);
		assert.deepEqual(getImageTonePreset(option.id), option);
	}

	assert.equal(getImageTonePreset('flaming_gay')?.label, 'Joyful Pride');
	assert.equal(getImageTonePreset('unknown_preset'), null);
});

test('social tone presets preserve verbal copywriting guidance for claimed-group social manager', () => {
	assert.deepEqual(
		SOCIAL_TONE_OPTIONS.map((option) => option.id),
		EXPECTED_PRESET_IDS
	);

	for (const option of SOCIAL_TONE_OPTIONS) {
		assert.equal(typeof option.label, 'string');
		assert.ok(option.label.trim().length > 0);
		assert.equal(typeof option.guidance, 'string');
		assert.ok(option.guidance.trim().length > 0);
		assert.equal(typeof option.example, 'string');
		assert.deepEqual(getSocialTonePreset(option.id), option);
	}

	assert.equal(getSocialTonePreset('missing_tone'), null);
});

test('artworkStudio infers state codes and bike vibes from page context', async () => {
	assert.equal(inferStateCodeFromContext({ state: 'az' }), 'AZ');
	assert.equal(inferStateCodeFromContext({ location: 'Tempe, Arizona' }), 'AZ');
	assert.equal(inferStateCodeFromContext({ startLocation: 'Downtown · Portland, OR' }), 'OR');
	assert.equal(inferStateCodeFromContext({ location: 'Somewhere Overseas' }), '');

	assert.equal(
		inferBikeVibeIdFromContext({ disciplines: ['Gravel', 'Social'] }),
		'gravel_adventure'
	);
	assert.equal(
		inferBikeVibeIdFromContext({ summary: 'Family e-bike commuter loop' }),
		'ebike_commuter'
	);
	assert.equal(
		inferBikeVibeIdFromContext({ description: 'Singletrack MTB trail session' }),
		'mountain_trail'
	);
	assert.equal(
		inferBikeVibeIdFromContext({ title: 'Late night fixed gear alley ride' }),
		'fixie_minimal'
	);
	assert.equal(inferBikeVibeIdFromContext({ name: 'Youth & Kids Bike Rodeo' }), 'kids_playbike');
	assert.equal(
		inferBikeVibeIdFromContext({ tagline: 'Fast Tuesday night criterium' }),
		'road_race'
	);
	assert.equal(inferBikeVibeIdFromContext({ title: 'Coffee meetup' }), '');

	assert.equal(
		await resolveDefaultStateCode({
			currentStateCode: 'ca',
			context: { state: 'AZ' },
			fetchImpl: async () => {
				throw new Error('Should not fetch when state already selected');
			}
		}),
		'CA'
	);

	assert.equal(
		await resolveDefaultStateCode({
			currentStateCode: '',
			context: {},
			fetchImpl: async () => ({
				ok: true,
				async json() {
					return { stateCode: 'wa' };
				}
			})
		}),
		'WA'
	);

	assert.equal(
		resolveDefaultBikeVibeId({
			currentBikeVibeId: '',
			context: { description: 'Mixed-surface gravel adventure' }
		}),
		'gravel_adventure'
	);
});

test('artworkStudio validates conditional style options and builds API payloads', () => {
	assert.equal(styleRequiresStateSelection(STATE_MASCOT_STYLE_ID), true);
	assert.equal(styleRequiresStateSelection('comic_house'), false);
	assert.equal(styleRequiresBikeVibeSelection(BIKE_VIBE_STYLE_ID), true);
	assert.equal(styleRequiresBikeVibeSelection('comic_house'), false);

	assert.equal(
		validateArtworkStyleSelection({ styleId: STATE_MASCOT_STYLE_ID, stateCode: '' }),
		'Select a state or territory for this style.'
	);
	assert.equal(
		validateArtworkStyleSelection({ styleId: STATE_MASCOT_STYLE_ID, stateCode: 'CO' }),
		''
	);
	assert.equal(
		validateArtworkStyleSelection({ styleId: BIKE_VIBE_STYLE_ID, bikeVibeId: '' }),
		'Select a bike type or vibe for this style.'
	);
	assert.equal(
		validateArtworkStyleSelection({ styleId: BIKE_VIBE_STYLE_ID, bikeVibeId: 'gravel_adventure' }),
		''
	);

	assert.deepEqual(
		buildArtworkStyleOptions({
			styleId: STATE_MASCOT_STYLE_ID,
			stateCode: 'az',
			bikeVibeId: 'road_race'
		}),
		{
			stateCode: 'AZ',
			stateName: 'Arizona'
		}
	);

	const bikePayload = buildArtworkStyleOptions({
		styleId: BIKE_VIBE_STYLE_ID,
		stateCode: 'AZ',
		bikeVibeId: 'gravel_adventure'
	});
	assert.equal(bikePayload.bikeVibeId, 'gravel_adventure');
	assert.equal(bikePayload.bikeVibeLabel, 'Gravel Adventure Bike');
	assert.ok(bikePayload.bikeVibePrompt.includes('gravel'));
	assert.equal('stateCode' in bikePayload, false);
});

test('authoring forms and CoverMediaField defer AI catalogs until studio modal dynamic import', () => {
	const removedPanelPath = path.join(repoRoot, 'src/lib/components/ai/ImageGeneratorPanel.svelte');
	assert.equal(
		fs.existsSync(removedPanelPath),
		false,
		'ImageGeneratorPanel.svelte must be removed'
	);

	const coverFieldSource = fs.readFileSync(
		path.join(repoRoot, 'src/lib/components/ai/CoverMediaField.svelte'),
		'utf8'
	);
	assert.match(
		coverFieldSource,
		/import\(\s*['"]#lib\/components\/ai\/ArtworkStudioModal\.svelte['"]\s*\)/,
		'CoverMediaField must dynamically import ArtworkStudioModal.svelte'
	);

	const deferredCatalogPattern =
		/^\s*import\s+[^;]*from\s+['"](?:#lib|\.\.?\/)[^'"]*(?:imageStyles|imageTones|socialTones|bikeVibes|usStates|artworkStudio|ArtworkStudioModal)/m;

	const authoringFiles = [
		'src/lib/components/ai/CoverMediaField.svelte',
		'src/routes/groups/new/+page.svelte',
		'src/lib/components/ride/RideEditor.svelte',
		'src/lib/components/learn/LearnAuthoringForm.svelte',
		'src/routes/groups/[slug]/manage/presence/+page.svelte'
	];

	for (const relPath of authoringFiles) {
		const content = fs.readFileSync(path.join(repoRoot, relPath), 'utf8');
		assert.equal(
			deferredCatalogPattern.test(content),
			false,
			`${relPath} must not statically import AI style/mood/state/bike catalogs or ArtworkStudioModal`
		);
		assert.equal(
			content.includes('ImageGeneratorPanel'),
			false,
			`${relPath} must not reference ImageGeneratorPanel`
		);
	}

	const studioSource = fs.readFileSync(
		path.join(repoRoot, 'src/lib/components/ai/ArtworkStudioModal.svelte'),
		'utf8'
	);
	assert.equal(
		studioSource.includes('socialTones'),
		false,
		'ArtworkStudioModal must not import socialTones'
	);

	const socialManagerSource = fs.readFileSync(
		path.join(repoRoot, 'src/lib/components/groups/GroupSocialManager.svelte'),
		'utf8'
	);
	assert.match(socialManagerSource, /socialTones/);
	assert.match(
		socialManagerSource,
		/import\(\s*['"]#lib\/components\/ai\/ArtworkStudioModal\.svelte['"]\s*\)/
	);
});

test('ArtworkStudioModal reveals generated mobile candidates, retains focus, sizes mode tabs, and styles stacked dialogs', () => {
	const studioSource = fs.readFileSync(
		path.join(repoRoot, 'src/lib/components/ai/ArtworkStudioModal.svelte'),
		'utf8'
	);

	// Stage reveal after generateCandidate() gated on <900px and prefers-reduced-motion
	assert.match(
		studioSource,
		/window\.matchMedia\(\s*['"]\(prefers-reduced-motion:\s*reduce\)['"]\s*\)/,
		'ArtworkStudioModal must gate smooth scrolling with prefers-reduced-motion'
	);
	assert.match(
		studioSource,
		/!window\.matchMedia\(\s*['"]\(min-width:\s*900px\)['"]\s*\)\.matches/,
		'ArtworkStudioModal must scroll stage into view below 900px'
	);
	assert.match(
		studioSource,
		/bodyEl\.scrollTo\(\s*\{[\s\S]*?behavior:\s*prefersReducedMotion\(\)\s*\?\s*['"]auto['"]\s*:\s*['"]smooth['"]/,
		'ArtworkStudioModal must scroll .artwork-studio-body to reveal .artwork-studio-stage'
	);
	assert.match(
		studioSource,
		/candidateAltInputEl\?\.focus\?\.\(\s*\{\s*preventScroll:\s*true\s*\}\s*\)/,
		'ArtworkStudioModal must focus the candidate alt input without overriding stage alignment'
	);
	assert.match(
		studioSource,
		/restoreControlsFocusAfterFailure\(\s*previousTriggerEl,\s*validationFailed\s*\)/,
		'ArtworkStudioModal must restore keyboard focus inside controls when validation or generation fails'
	);

	// Compact mobile chrome below 640px
	assert.match(
		studioSource,
		/<p[\s\S]*?id=\{descId\}[\s\S]*?\bhidden\b[\s\S]*?\bsm:block\b/,
		'Header description copy must be hidden below 640px while preserving descId in DOM'
	);
	assert.match(
		studioSource,
		/<footer class="artwork-studio-footer">[\s\S]*?<p class="[^"]*\bhidden\b[^"]*\bsm:block\b/,
		'Footer helper copy must be hidden below 640px'
	);

	// 44px (2.75rem) mode tabs and coarse-pointer sizing
	assert.match(
		studioSource,
		/\.artwork-mode-tab\s*\{[\s\S]*?min-height:\s*2\.75rem;/,
		'.artwork-mode-tab must set min-height: 2.75rem (44px)'
	);
	assert.match(
		studioSource,
		/@media\s*\(pointer:\s*coarse\)\s*\{[\s\S]*?\.artwork-mode-tab\s*\{[\s\S]*?min-height:\s*2\.75rem;/,
		'.artwork-mode-tab must enforce 2.75rem min-height on coarse pointers'
	);

	// Stacked dialog rules for social authoring
	assert.match(
		studioSource,
		/\.artwork-studio-dialog--stacked\s*\{[\s\S]*?z-index:\s*120;/,
		'.artwork-studio-dialog--stacked must define an elevated z-index'
	);
	assert.match(
		studioSource,
		/\.artwork-studio-dialog--stacked::backdrop\s*\{[\s\S]*?background:\s*rgb\(0 0 0 \/ 90%\);/,
		'.artwork-studio-dialog--stacked::backdrop must define dark backdrop styling'
	);
});

test('CoverMediaField and ArtworkStudioModal enforce WCAG AA light-mode contrast on dark asphalt surfaces', () => {
	const studioSource = fs.readFileSync(
		path.join(repoRoot, 'src/lib/components/ai/ArtworkStudioModal.svelte'),
		'utf8'
	);
	const coverFieldSource = fs.readFileSync(
		path.join(repoRoot, 'src/lib/components/ai/CoverMediaField.svelte'),
		'utf8'
	);

	// Modal heading overrides .app-shell h2 light-mode surface-950 rule
	assert.match(
		studioSource,
		/<h2[^>]*class="(?:[^"]*\s)?text-surface-50!(?:\s[^"]*)?"/,
		'ArtworkStudioModal <h2> must include text-surface-50! for light-mode contrast'
	);
	assert.match(
		studioSource,
		/\.artwork-studio-muted\s*\{\s*color:\s*var\(--color-surface-300\);\s*\}/,
		'ArtworkStudioModal secondary text must use --color-surface-300'
	);
	assert.match(
		studioSource,
		/\.artwork-studio-dialog\s+:global\(:is\(\.input,\s*\.select,\s*\.textarea\)\)\s*\{[\s\S]*?background-color:\s*var\(--color-surface-950\);[\s\S]*?color:\s*var\(--color-surface-50\);/,
		'ArtworkStudioModal must scope dark-asphalt form control colors'
	);
	assert.match(
		studioSource,
		/\.artwork-studio-dialog[\s\S]*?:global\(:is\(\.btn,\s*\.btn-icon\):is\(\.preset-tonal-surface,\s*\[class\*='preset-outlined'\]\)\)\s*\{[\s\S]*?color:\s*var\(--color-surface-50\);/,
		'ArtworkStudioModal must scope dark-asphalt secondary button colors'
	);

	// CoverMediaField sets explicit light foregrounds on dark containers, preserves #192/#199 markup, and scopes controls
	assert.match(
		coverFieldSource,
		/\.cover-media-field\s*\{[\s\S]*?color:\s*var\(--color-surface-50\);/,
		'.cover-media-field must set color: var(--color-surface-50)'
	);
	assert.match(
		coverFieldSource,
		/\.cover-media-field\s+:global\(\.cover-media-dropzone\)\s*\{[\s\S]*?position:\s*relative;[\s\S]*?border:\s*2px\s+dashed\s+var\(--color-surface-500\);[\s\S]*?color:\s*var\(--color-surface-50\);/,
		'.cover-media-dropzone must preserve position: relative, surface-500 border, and surface-50 foreground'
	);
	assert.match(
		coverFieldSource,
		/\.cover-media-muted\s*\{\s*color:\s*var\(--color-surface-300\);\s*\}/,
		'CoverMediaField secondary text must use --color-surface-300'
	);
	assert.match(
		coverFieldSource,
		/hover:bg-error-500\s+hover:text-surface-950\s+focus-visible:outline-primary-500[\s\S]*?border-white\/25[\s\S]*?focus-visible:outline-2/,
		'CoverMediaField remove button must preserve both WCAG AA hover contrast and focus-visible outline'
	);
	assert.match(
		coverFieldSource,
		/<span class="sr-only">,\s*\{label\}\s*\(\{uploadButtonLabel\}\)<\/span>/,
		'CoverMediaField dropzone must preserve #199 sr-only context suffix'
	);
	assert.match(
		coverFieldSource,
		/\.cover-media-field\s+:global\(:is\(\.input,\s*\.select,\s*\.textarea\)\)\s*\{[\s\S]*?background-color:\s*var\(--color-surface-950\);[\s\S]*?color:\s*var\(--color-surface-50\);/,
		'CoverMediaField must scope dark-asphalt form control colors'
	);
	assert.match(
		coverFieldSource,
		/\.cover-media-field[\s\S]*?:global\(:is\(\.btn,\s*\.btn-icon\):is\(\.preset-tonal-surface,\s*\[class\*='preset-outlined'\]\)\)\s*\{[\s\S]*?color:\s*var\(--color-surface-50\);/,
		'CoverMediaField must scope dark-asphalt secondary button colors'
	);
});

const SAMPLE_COVER_DATA_URL =
	'data:image/svg+xml;utf8,' +
	encodeURIComponent(
		'<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360"><rect width="640" height="360" fill="#1e1b4b"/><circle cx="480" cy="110" r="56" fill="#fde047"/></svg>'
	);

/** @type {{ origin: string; close: () => Promise<void> } | null} */
let coverMediaHarness = null;

async function ensureCoverMediaHarness() {
	if (coverMediaHarness) return coverMediaHarness;

	const cacheParent = path.join(repoRoot, '.cache');
	fs.mkdirSync(cacheParent, { recursive: true });
	const viteCacheDir = fs.mkdtempSync(path.join(cacheParent, 'cover-media-vite-'));
	const virtualModules = {
		'virtual:CoverMediaHarness.svelte': `
			<script>
				import { flushSync } from 'svelte';
				import CoverMediaField from '/src/lib/components/ai/CoverMediaField.svelte';

				window.__EVENTS = {
					selectedBatches: [],
					removedCount: 0,
					altChanges: []
				};

				let shell = $state(true);
				let multiple = $state(false);
				let imageUrl = $state('');
				let imageAlt = $state('');
				let error = $state('');

				window.__SET_HARNESS = (next = {}) => {
					flushSync(() => {
						if ('theme' in next) {
							document.documentElement.classList.toggle('dark', next.theme === 'dark');
						}
						if ('shell' in next) shell = Boolean(next.shell);
						if ('multiple' in next) multiple = Boolean(next.multiple);
						if ('withImage' in next) {
							imageUrl = next.withImage ? ${JSON.stringify(SAMPLE_COVER_DATA_URL)} : '';
							imageAlt = next.withImage ? 'Cyclists riding along canal path at dusk' : '';
						}
						if ('error' in next) error = next.error || '';
						if (next.resetEvents) {
							window.__EVENTS = {
								selectedBatches: [],
								removedCount: 0,
								altChanges: []
							};
						}
					});
				};

				function handleSelectFiles(files) {
					window.__EVENTS.selectedBatches.push(files.map((f) => f.name));
					imageUrl = ${JSON.stringify(SAMPLE_COVER_DATA_URL)};
				}

				function handleRemove() {
					window.__EVENTS.removedCount += 1;
					imageUrl = '';
				}

				function handleAltChange(sanitized) {
					window.__EVENTS.altChanges.push(sanitized);
				}
			</script>

			<div class={shell ? 'app-shell min-h-screen p-4' : 'p-4'}>
				<main class={shell ? 'mx-auto max-w-3xl' : ''}>
					<section class={shell ? 'card preset-tonal-surface p-5' : ''}>
						<CoverMediaField
							label="Group cover photo"
							description="Upload a banner photo directly, or open the studio to create an illustrated cover."
							helperNote="PNG, JPG, WebP, or GIF · 16:9 recommended"
							{multiple}
							{imageUrl}
							bind:imageAlt
							showAltField={true}
							{error}
							onSelectFiles={handleSelectFiles}
							onRemove={handleRemove}
							onAltChange={handleAltChange}
						/>
					</section>
				</main>
			</div>
		`,
		'virtual:cover-media-harness': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import CoverMediaHarness from 'virtual:CoverMediaHarness.svelte';

			document.documentElement.dataset.theme = '3fp';
			document.documentElement.classList.remove('dark');

			mount(CoverMediaHarness, {
				target: document.getElementById('app')
			});

			window.__TEST_READY = true;
		`
	};

	/** @type {(req: http.IncomingMessage, res: http.ServerResponse) => void} */
	let requestListener = (_req, res) => {
		res.statusCode = 503;
		res.end('Harness starting');
	};
	const server = http.createServer((req, res) => requestListener(req, res));
	await new Promise((resolveListen) =>
		server.listen(0, '127.0.0.1', () => resolveListen(undefined))
	);
	const address = server.address();
	if (!address || typeof address === 'string') {
		throw new Error('Expected TCP server address');
	}

	const vite = await createViteServer({
		root: repoRoot,
		cacheDir: viteCacheDir,
		publicDir: path.resolve(repoRoot, 'static'),
		configFile: false,
		appType: 'custom',
		logLevel: 'error',
		resolve: {
			alias: {
				'#lib': path.resolve(repoRoot, 'src/lib')
			}
		},
		optimizeDeps: {
			entries: ['src/lib/components/ai/CoverMediaField.svelte']
		},
		plugins: [
			{
				name: 'cover-media-virtual-harness',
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
		server: { middlewareMode: true, hmr: false, ws: false, watch: null }
	});

	requestListener = async (req, res) => {
		try {
			const url = new URL(req.url || '/', 'http://127.0.0.1');
			if (url.pathname === '/__test/cover-media') {
				const rawHtml = `<!doctype html>
<html lang="en" data-theme="3fp">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="icon" href="data:," />
</head>
<body>
	<div id="app"></div>
	<script type="module" src="/@id/__x00__virtual:cover-media-harness"></script>
</body>
</html>`;
				const html = await vite.transformIndexHtml(req.url || '/__test/cover-media', rawHtml);
				res.statusCode = 200;
				res.setHeader('content-type', 'text/html; charset=utf-8');
				res.end(html);
				return;
			}
			vite.middlewares(req, res);
		} catch (err) {
			res.statusCode = 500;
			res.end(String(err instanceof Error ? err.stack : err));
		}
	};

	coverMediaHarness = {
		origin: `http://127.0.0.1:${address.port}`,
		async close() {
			await vite.close();
			await new Promise((resolveClose) => server.close(() => resolveClose(undefined)));
			fs.rmSync(viteCacheDir, { recursive: true, force: true });
		}
	};
	return coverMediaHarness;
}

after(async () => {
	if (coverMediaHarness) {
		await coverMediaHarness.close();
		coverMediaHarness = null;
	}
});

/**
 * @param {any} t
 */
async function launchChromiumOrSkip(t) {
	const launchArgs = ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'];
	try {
		return await chromium.launch({ headless: true, args: launchArgs });
	} catch {
		const pwCacheDir = path.join(process.env.HOME || '/root', '.cache', 'ms-playwright');
		const cachedFullBrowsers = fs.existsSync(pwCacheDir)
			? fs
					.readdirSync(pwCacheDir)
					.filter((entry) => entry.startsWith('chromium-'))
					.map((entry) => path.join(pwCacheDir, entry, 'chrome-linux64', 'chrome'))
			: [];
		const cachedShells = fs.existsSync(pwCacheDir)
			? fs
					.readdirSync(pwCacheDir)
					.filter((entry) => entry.startsWith('chromium_headless_shell-'))
					.map((entry) =>
						path.join(pwCacheDir, entry, 'chrome-headless-shell-linux64', 'chrome-headless-shell')
					)
			: [];
		const candidates = [
			'/usr/bin/google-chrome',
			'/usr/bin/google-chrome-stable',
			'/usr/bin/chromium',
			'/usr/bin/chromium-browser',
			...cachedFullBrowsers,
			...cachedShells
		];
		const executablePath = candidates.find((candidate) => fs.existsSync(candidate));
		if (!executablePath) {
			t.skip('No Chromium or Chrome executable available for Playwright rendering test');
			return null;
		}
		return chromium.launch({ headless: true, executablePath, args: launchArgs });
	}
}

const CONTRAST_INIT_SCRIPT = `
	window.__measureContrast = (fgSelector, bgSelector, colorProp = 'color') => {
		const canvas = document.createElement('canvas');
		canvas.width = 1;
		canvas.height = 1;
		const ctx = canvas.getContext('2d');
		const parseRgba = (str) => {
			ctx.clearRect(0, 0, 1, 1);
			ctx.fillStyle = str;
			ctx.fillRect(0, 0, 1, 1);
			const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
			return [r / 255, g / 255, b / 255, a / 255];
		};
		const blend = (fg, bg) => {
			const a = fg[3] + bg[3] * (1 - fg[3]);
			if (a === 0) return [1, 1, 1, 0];
			return [
				(fg[0] * fg[3] + bg[0] * bg[3] * (1 - fg[3])) / a,
				(fg[1] * fg[3] + bg[1] * bg[3] * (1 - fg[3])) / a,
				(fg[2] * fg[3] + bg[2] * bg[3] * (1 - fg[3])) / a,
				a
			];
		};
		const effectiveBg = (el) => {
			const chain = [];
			let cur = el;
			while (cur && cur !== document.documentElement) {
				chain.unshift(parseRgba(getComputedStyle(cur).backgroundColor));
				cur = cur.parentElement;
			}
			const rootBg = parseRgba(getComputedStyle(document.documentElement).backgroundColor);
			let acc = rootBg[3] > 0 ? blend(rootBg, [1, 1, 1, 1]) : [1, 1, 1, 1];
			for (const layer of chain) {
				acc = blend(layer, acc);
			}
			return acc;
		};
		const lum = ([r, g, b]) => {
			const f = (c) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
			return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
		};
		const fgEl = typeof fgSelector === 'string' ? document.querySelector(fgSelector) : fgSelector;
		const bgEl = bgSelector
			? typeof bgSelector === 'string'
				? document.querySelector(bgSelector)
				: bgSelector
			: fgEl;
		const bg = effectiveBg(bgEl);
		const fgRaw = parseRgba(getComputedStyle(fgEl)[colorProp]);
		const fg = blend(fgRaw, bg);
		const l1 = Math.max(lum(fg), lum(bg));
		const l2 = Math.min(lum(fg), lum(bg));
		return Number(((l1 + 0.05) / (l2 + 0.05)).toFixed(2));
	};
`;

test('reconciled CoverMediaField preserves WCAG AA contrast, SC 2.5.3 accessible names, focus-visible outlines, and FileUploadTrigger behavior', async (t) => {
	const browser = await launchChromiumOrSkip(t);
	if (!browser) return;

	try {
		const harness = await ensureCoverMediaHarness();
		const context = await browser.newContext({
			viewport: { width: 960, height: 760 },
			colorScheme: 'light',
			reducedMotion: 'reduce'
		});
		try {
			const page = await context.newPage();
			await page.route(/^https?:\/\/fonts\.(googleapis|gstatic)\.com\//i, (route) => route.abort());
			await page.addInitScript(CONTRAST_INIT_SCRIPT);
			await page.goto(`${harness.origin}/__test/cover-media`, { waitUntil: 'domcontentloaded' });
			await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY), null, {
				timeout: 30000
			});

			// 1. Verify WCAG AA contrast in light and dark modes, Lane Lines square corners, and SC 2.5.3 dropzone accessible name
			for (const theme of /** @type {const} */ (['light', 'dark'])) {
				await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
				await page.evaluate(
					(nextTheme) =>
						/** @type {any} */ (window).__SET_HARNESS({
							theme: nextTheme,
							shell: true,
							withImage: false,
							error: ''
						}),
					theme
				);

				const emptyMetrics = await page.evaluate(() => {
					const w = /** @type {any} */ (window);
					return {
						label: w.__measureContrast('.cover-media-field .label', '.cover-media-field'),
						aspectBadge: w.__measureContrast(
							'.cover-media-field span.cover-media-muted',
							'.cover-media-field'
						),
						description: w.__measureContrast(
							'.cover-media-field p.cover-media-muted',
							'.cover-media-field'
						),
						uploadBtn: w.__measureContrast('.cover-media-field button.preset-filled-primary-500'),
						studioBtn: w.__measureContrast('.cover-media-field button.preset-tonal-surface'),
						dropzoneTitle: w.__measureContrast(
							'.cover-media-dropzone span.font-medium',
							'.cover-media-dropzone'
						),
						dropzoneHelper: w.__measureContrast(
							'.cover-media-dropzone span.cover-media-muted',
							'.cover-media-dropzone'
						),
						dropzoneBorder: w.__measureContrast(
							'.cover-media-dropzone',
							'.cover-media-field',
							'borderTopColor'
						)
					};
				});

				for (const [key, ratio] of Object.entries(emptyMetrics)) {
					const minRatio = key === 'dropzoneBorder' ? 2.8 : 4.5;
					assert.ok(
						ratio >= minRatio,
						`${theme}-mode CoverMediaField ${key} contrast ${ratio}:1 < ${minRatio}:1`
					);
				}

				// Verify #199 dropzone accessible name begins with visible label and ends with sr-only context
				const dropzoneLocator = page.getByRole('button', {
					name: /^Drop a cover image here or browse a local file[\s\S]*Group cover photo \(Upload photo\)$/i
				});
				assert.equal(await dropzoneLocator.count(), 1);

				// Verify Lane Lines square corners outside .app-shell main as well
				await page.evaluate(() => /** @type {any} */ (window).__SET_HARNESS({ shell: false }));
				const standaloneRadius = await page.evaluate(() => {
					const dz = document.querySelector('.cover-media-dropzone');
					const field = document.querySelector('.cover-media-field');
					return {
						dropzoneRadius: dz ? getComputedStyle(dz).borderRadius : '',
						fieldRadius: field ? getComputedStyle(field).borderRadius : ''
					};
				});
				assert.equal(standaloneRadius.dropzoneRadius, '0px');
				assert.equal(standaloneRadius.fieldRadius, '0px');

				// Verify preview + remove button (resting & hover) + alt input + warning alert contrast
				await page.mouse.move(0, 0);
				await page.evaluate(() =>
					/** @type {any} */ (window).__SET_HARNESS({
						shell: true,
						withImage: true,
						error: 'Cover file exceeds 10 MB.'
					})
				);

				const removeSelector = '.cover-media-preview-actions button';
				const restingPreviewMetrics = await page.evaluate((sel) => {
					const w = /** @type {any} */ (window);
					return {
						removeBtn: w.__measureContrast(sel),
						altInput: w.__measureContrast('.cover-media-field input.input'),
						altCounter: w.__measureContrast(
							'.cover-media-field label + span.cover-media-muted',
							'.cover-media-field'
						),
						alert: w.__measureContrast('.cover-media-field [role="alert"]')
					};
				}, removeSelector);

				for (const [key, ratio] of Object.entries(restingPreviewMetrics)) {
					assert.ok(
						ratio >= 4.5,
						`${theme}-mode CoverMediaField preview ${key} contrast ${ratio}:1 < 4.5:1`
					);
				}

				await page.hover(removeSelector);
				const removeHoverContrast = await page.evaluate(
					(sel) => /** @type {any} */ (window).__measureContrast(sel),
					removeSelector
				);
				assert.ok(
					removeHoverContrast >= 4.5,
					`${theme}-mode Remove cover hover contrast ${removeHoverContrast}:1 < 4.5:1`
				);
			}

			// 2. Verify keyboard Tab order, :focus-visible outlines, Enter/Space activation, file picker selection, and drag-and-drop
			await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
			await page.evaluate(() =>
				/** @type {any} */ (window).__SET_HARNESS({
					theme: 'light',
					shell: true,
					withImage: false,
					error: '',
					resetEvents: true
				})
			);
			await page.mouse.click(1, 1);

			// Tab 1: Upload photo button
			await page.keyboard.press('Tab');
			const tab1 = await page.evaluate(() => {
				const el = document.activeElement;
				const cs = el ? getComputedStyle(el) : null;
				return {
					tag: el?.tagName,
					text: el?.textContent?.trim(),
					outlineStyle: cs?.outlineStyle,
					outlineWidthPx: parseFloat(cs?.outlineWidth || '0')
				};
			});
			assert.equal(tab1.tag, 'BUTTON');
			assert.equal(tab1.text, 'Upload photo');
			assert.equal(tab1.outlineStyle, 'solid');
			assert.ok(
				tab1.outlineWidthPx >= 2,
				`Expected >= 2px outline on Upload photo, got ${tab1.outlineWidthPx}px`
			);

			// Tab 2: Create cover art button
			await page.keyboard.press('Tab');
			const tab2 = await page.evaluate(() => {
				const el = document.activeElement;
				const cs = el ? getComputedStyle(el) : null;
				return {
					tag: el?.tagName,
					text: el?.textContent?.trim(),
					outlineStyle: cs?.outlineStyle,
					outlineWidthPx: parseFloat(cs?.outlineWidth || '0')
				};
			});
			assert.equal(tab2.tag, 'BUTTON');
			assert.equal(tab2.text, 'Create cover art');
			assert.equal(tab2.outlineStyle, 'solid');
			assert.ok(
				tab2.outlineWidthPx >= 2,
				`Expected >= 2px outline on Create cover art, got ${tab2.outlineWidthPx}px`
			);

			// Tab 3: Dropzone button (inert <input type="file"> must be skipped)
			await page.keyboard.press('Tab');
			const tab3 = await page.evaluate(() => {
				const el = document.activeElement;
				const cs = el ? getComputedStyle(el) : null;
				return {
					tag: el?.tagName,
					isDropzone: el?.classList.contains('cover-media-dropzone'),
					outlineStyle: cs?.outlineStyle,
					outlineWidthPx: parseFloat(cs?.outlineWidth || '0')
				};
			});
			assert.equal(tab3.tag, 'BUTTON');
			assert.equal(tab3.isDropzone, true);
			assert.equal(tab3.outlineStyle, 'solid');
			assert.ok(
				tab3.outlineWidthPx >= 2,
				`Expected >= 2px outline on dropzone, got ${tab3.outlineWidthPx}px`
			);

			// Pressing Enter on focused dropzone opens the shared file chooser and selects a file
			const [dropzoneChooser] = await Promise.all([
				page.waitForEvent('filechooser'),
				page.keyboard.press('Enter')
			]);
			await dropzoneChooser.setFiles({
				name: 'dropzone-picked.png',
				mimeType: 'image/png',
				buffer: Buffer.from(
					'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
					'base64'
				)
			});

			await page.waitForSelector('.cover-media-preview-frame img');
			const afterPickerState = await page.evaluate(() => ({
				batches: /** @type {any} */ (window).__EVENTS.selectedBatches,
				inputValue:
					/** @type {HTMLInputElement | null} */ (
						document.querySelector('.cover-media-field input[type="file"]')
					)?.value ?? null
			}));
			assert.deepEqual(afterPickerState.batches, [['dropzone-picked.png']]);
			assert.equal(
				afterPickerState.inputValue,
				'',
				'Shared file input resets after selection so re-selecting the same file works'
			);

			// Verify preview-state Tab order: Replace photo -> Create cover art -> Remove cover -> Alt text input
			await page.evaluate(() =>
				/** @type {any} */ (window).__SET_HARNESS({
					theme: 'light',
					shell: true,
					withImage: true,
					error: '',
					resetEvents: true
				})
			);
			await page.mouse.click(1, 1);
			await page.keyboard.press('Tab'); // Replace photo
			const replaceFocus = await page.evaluate(() => document.activeElement?.textContent?.trim());
			assert.equal(replaceFocus, 'Replace photo');

			await page.keyboard.press('Tab'); // Create cover art
			await page.keyboard.press('Tab'); // Remove cover
			const removeFocus = await page.evaluate(() => {
				const el = document.activeElement;
				const cs = el ? getComputedStyle(el) : null;
				return {
					text: el?.textContent?.trim(),
					outlineStyle: cs?.outlineStyle,
					outlineWidthPx: parseFloat(cs?.outlineWidth || '0')
				};
			});
			assert.equal(removeFocus.text, 'Remove cover');
			assert.equal(removeFocus.outlineStyle, 'solid');
			assert.ok(
				removeFocus.outlineWidthPx >= 2,
				`Expected >= 2px outline on Remove cover, got ${removeFocus.outlineWidthPx}px`
			);

			await page.keyboard.press('Tab'); // Cover image alt text input
			const altFocus = await page.evaluate(() => {
				const el = document.activeElement;
				const cs = el ? getComputedStyle(el) : null;
				return {
					tag: el?.tagName,
					type: el?.getAttribute('type'),
					outlineStyle: cs?.outlineStyle,
					outlineWidthPx: parseFloat(cs?.outlineWidth || '0')
				};
			});
			assert.equal(altFocus.tag, 'INPUT');
			assert.equal(altFocus.type, 'text');
			assert.equal(altFocus.outlineStyle, 'solid');
			assert.ok(
				altFocus.outlineWidthPx >= 2,
				`Expected >= 2px outline on alt text input, got ${altFocus.outlineWidthPx}px`
			);

			// Drag-and-drop onto preview frame replaces image (clamping multiple files to 1 when multiple=false)
			await page.evaluate(() => {
				const frame = document.querySelector('.cover-media-preview-frame');
				if (!frame) throw new Error('Missing preview frame');
				const dt = new DataTransfer();
				dt.items.add(new File(['a'], 'preview-drop-1.png', { type: 'image/png' }));
				dt.items.add(new File(['b'], 'preview-drop-2.png', { type: 'image/png' }));
				frame.dispatchEvent(
					new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt })
				);
			});
			const previewDragActive = await page.evaluate(() =>
				document
					.querySelector('.cover-media-preview-frame')
					?.classList.contains('cover-media-preview-frame--drag')
			);
			assert.equal(previewDragActive, true);

			await page.evaluate(() => {
				const frame = document.querySelector('.cover-media-preview-frame');
				const dt = new DataTransfer();
				dt.items.add(new File(['a'], 'preview-drop-1.png', { type: 'image/png' }));
				dt.items.add(new File(['b'], 'preview-drop-2.png', { type: 'image/png' }));
				frame?.dispatchEvent(
					new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt })
				);
			});
			await page.waitForFunction(
				() => /** @type {any} */ (window).__EVENTS.selectedBatches.length === 1
			);

			// Remove cover returns to empty dropzone, then test dragover/dragleave/drop + Upload button picker
			await page.click('.cover-media-preview-actions button');
			await page.waitForSelector('.cover-media-dropzone');

			await page.evaluate(() => {
				const dz = document.querySelector('.cover-media-dropzone');
				const dt = new DataTransfer();
				dt.items.add(new File(['c'], 'empty-drop-1.png', { type: 'image/png' }));
				dt.items.add(new File(['d'], 'empty-drop-2.png', { type: 'image/png' }));
				dz?.dispatchEvent(
					new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt })
				);
			});
			const dzDragState = await page.evaluate(() => {
				const dz = document.querySelector('.cover-media-dropzone');
				return {
					attr: dz?.getAttribute('data-drag-active'),
					hasClass: dz?.classList.contains('cover-media-dropzone--drag')
				};
			});
			assert.equal(dzDragState.attr, 'true');
			assert.equal(dzDragState.hasClass, true);

			await page.evaluate(() => {
				const dz = document.querySelector('.cover-media-dropzone');
				dz?.dispatchEvent(new DragEvent('dragleave', { bubbles: true, cancelable: true }));
			});
			const dzAfterLeave = await page.evaluate(() =>
				document.querySelector('.cover-media-dropzone')?.getAttribute('data-drag-active')
			);
			assert.equal(dzAfterLeave, null);

			await page.evaluate(() => {
				const dz = document.querySelector('.cover-media-dropzone');
				const dt = new DataTransfer();
				dt.items.add(new File(['c'], 'empty-drop-1.png', { type: 'image/png' }));
				dt.items.add(new File(['d'], 'empty-drop-2.png', { type: 'image/png' }));
				dz?.dispatchEvent(
					new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt })
				);
			});
			await page.waitForSelector('.cover-media-preview-frame img');

			// Also verify compact Upload/Replace button opens the shared file chooser via Space key
			await page.focus('.cover-media-field button.preset-filled-primary-500');
			const [buttonChooser] = await Promise.all([
				page.waitForEvent('filechooser'),
				page.keyboard.press('Space')
			]);
			await buttonChooser.setFiles({
				name: 'replace-picked.png',
				mimeType: 'image/png',
				buffer: Buffer.from(
					'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
					'base64'
				)
			});
			await page.waitForFunction(
				() => /** @type {any} */ (window).__EVENTS.selectedBatches.length === 3
			);

			const finalEvents = await page.evaluate(() => /** @type {any} */ (window).__EVENTS);
			assert.equal(finalEvents.removedCount, 1);
			assert.deepEqual(finalEvents.selectedBatches, [
				['preview-drop-1.png'],
				['empty-drop-1.png'],
				['replace-picked.png']
			]);
		} finally {
			await context.close();
		}
	} finally {
		await browser.close();
	}
});
