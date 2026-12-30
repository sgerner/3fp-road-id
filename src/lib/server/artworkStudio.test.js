import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import ts from 'typescript';
import { build as buildVite } from 'vite';
import { COVER_MOOD_OPTIONS, getImageTonePreset } from '../ai/imageTones.js';
import { SOCIAL_TONE_OPTIONS } from '../ai/socialTones.js';
import { BIKE_VIBE_STYLE_ID, STATE_MASCOT_STYLE_ID } from '../ai/imageStyles.js';
import {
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
	}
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
	assert.equal(
		socialManagerSource.includes('ArtworkStudioModal'),
		false,
		'GroupSocialManager must not import or stack ArtworkStudioModal'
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
		/:global\(\.artwork-mode-tab\)\s*\{[\s\S]*?min-height:\s*2\.75rem;/,
		'.artwork-mode-tab must set min-height: 2.75rem (44px)'
	);
	assert.match(
		studioSource,
		/@media\s*\(pointer:\s*coarse\)\s*\{[\s\S]*?:global\(\.artwork-mode-tab\)\s*\{[\s\S]*?min-height:\s*2\.75rem;/,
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
		/\.cover-media-field\s+:global\(\.cover-media-dropzone\)\s*\{[\s\S]*?position:\s*relative;[\s\S]*?border:\s*2px\s+dashed\s+var\(--color-surface-400\);[\s\S]*?color:\s*var\(--color-surface-50\);/,
		'.cover-media-dropzone must preserve position: relative, >=3:1 surface-400 border, and surface-50 foreground'
	);
	assert.match(
		coverFieldSource,
		/\.cover-media-muted\s*\{\s*color:\s*var\(--color-surface-300\);\s*\}/,
		'CoverMediaField secondary text must use --color-surface-300'
	);
	assert.match(
		coverFieldSource,
		/hover:bg-error-500\s+hover:text-surface-950[\s\S]*?border-white\/25[\s\S]*?focus-visible:outline-2[\s\S]*?focus-visible:outline-\[color:var\(--control-border-focus\)\]/,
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
	assert.match(
		coverFieldSource,
		/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\.cover-media-field\s+:global\(:is\(\.btn,\s*\.btn-icon,\s*\.cover-media-dropzone\)\)\s*\{\s*transition:\s*none;\s*\}/,
		'CoverMediaField must disable button and dropzone transitions under prefers-reduced-motion: reduce'
	);
});

const SAMPLE_COVER_DATA_URL =
	'data:image/svg+xml;utf8,' +
	encodeURIComponent(
		'<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360"><rect width="640" height="360" fill="#1e1b4b"/><circle cx="480" cy="110" r="56" fill="#fde047"/></svg>'
	);

const SAMPLE_STORY_CANDIDATE_1_URL =
	'data:image/svg+xml;utf8,' +
	encodeURIComponent(
		'<svg xmlns="http://www.w3.org/2000/svg" width="540" height="960" viewBox="0 0 540 960"><rect width="540" height="960" fill="#312e81"/><circle cx="270" cy="280" r="110" fill="#fde047"/><rect x="70" y="620" width="400" height="180" fill="#ec4899"/></svg>'
	);

const SAMPLE_STORY_CANDIDATE_2_URL =
	'data:image/svg+xml;utf8,' +
	encodeURIComponent(
		'<svg xmlns="http://www.w3.org/2000/svg" width="540" height="960" viewBox="0 0 540 960"><rect width="540" height="960" fill="#064e3b"/><circle cx="270" cy="340" r="120" fill="#34d399"/><rect x="90" y="640" width="360" height="160" fill="#fde047"/></svg>'
	);

/** @type {{ origin: string; close: () => Promise<void> } | null} */
let coverMediaHarness = null;

/**
 * @param {{
 *   buildViteImpl?: typeof buildVite;
 *   onResourcesAllocated?: (info: { server: http.Server; viteCacheDir: string }) => void;
 * }} [options]
 */
async function startArtworkViteHarness(options = {}) {
	const runViteBuild = options.buildViteImpl ?? buildVite;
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
		'virtual:ArtworkStudioHarness.svelte': `
			<script>
				import { flushSync, onMount } from 'svelte';
				import ArtworkStudioModal from '/src/lib/components/ai/ArtworkStudioModal.svelte';

				window.__STUDIO_EVENTS = {
					appliedPayloads: [],
					closeCount: 0
				};

				let parentDialogEl = $state(null);
				let studioTriggerEl = $state(null);
				let studioOpen = $state(false);
				let candidates = $state([]);
				let aspectRatio = $state('9:16');
				let defaultStyleId = $state('comic_house');
				let currentImageUrl = $state('');
				let contextData = $state({ title: 'Sunset Social Roll' });
				let failNextApplyMessage = $state('');

				onMount(() => {
					if (parentDialogEl && !parentDialogEl.open) {
						parentDialogEl.showModal();
					}
				});

				window.__SET_STUDIO_HARNESS = (next = {}) => {
					flushSync(() => {
						if ('theme' in next) {
							document.documentElement.classList.toggle('dark', next.theme === 'dark');
						}
						if ('aspectRatio' in next) aspectRatio = next.aspectRatio;
						if ('defaultStyleId' in next) defaultStyleId = next.defaultStyleId;
						if ('currentImageUrl' in next) currentImageUrl = next.currentImageUrl || '';
						if ('contextData' in next) contextData = next.contextData ?? {};
						if ('failNextApplyMessage' in next) {
							failNextApplyMessage = next.failNextApplyMessage || '';
						}
						if (next.resetCandidates) {
							candidates = [];
						}
						if (next.resetEvents) {
							window.__STUDIO_EVENTS = {
								appliedPayloads: [],
								closeCount: 0
							};
						}
						if (next.ensureParentOpen && parentDialogEl && !parentDialogEl.open) {
							parentDialogEl.showModal();
						}
						if ('studioOpen' in next) {
							studioOpen = Boolean(next.studioOpen);
						}
					});
				};

				async function handleApply(payload) {
					if (failNextApplyMessage) {
						const message = failNextApplyMessage;
						failNextApplyMessage = '';
						throw new Error(message);
					}
					window.__STUDIO_EVENTS.appliedPayloads.push(payload);
					currentImageUrl = payload.url || '';
				}

				function handleClose() {
					window.__STUDIO_EVENTS.closeCount += 1;
				}
			</script>

			<div class="app-shell min-h-screen p-4">
				<main class="mx-auto max-w-3xl">
					<dialog
						bind:this={parentDialogEl}
						id="parent-social-composer"
						aria-labelledby="parent-composer-heading"
						style="z-index: 50; margin: auto; padding: 1.25rem; background: var(--color-surface-900); color: var(--color-surface-50); border: 1px solid var(--color-surface-700);"
					>
						<div class="space-y-3">
							<h1 id="parent-composer-heading" class="text-surface-50! m-0 text-base font-bold">
								Compose social post
							</h1>
							<p class="m-0 text-xs">
								Parent modal remains open beneath the stacked artwork studio.
							</p>
							<button
								bind:this={studioTriggerEl}
								id="open-stacked-studio"
								type="button"
								class="btn preset-tonal-surface"
								onclick={() => (studioOpen = true)}
							>
								Create post artwork
							</button>
						</div>
					</dialog>

					<ArtworkStudioModal
						bind:open={studioOpen}
						bind:candidates
						target="group"
						storageBucket="group-social-media"
						heading="Create post artwork"
						description="Generate textless social visuals, compare candidates from this session, and apply the one you want."
						helperText="Square, portrait, or story artwork stays textless."
						{aspectRatio}
						{defaultStyleId}
						{currentImageUrl}
						returnFocusEl={studioTriggerEl}
						stacked={true}
						buildContext={() => contextData}
						onApply={handleApply}
						onClose={handleClose}
					/>
				</main>
			</div>
		`,
		'virtual:artwork-harness-entry': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import CoverMediaHarness from 'virtual:CoverMediaHarness.svelte';
			import ArtworkStudioHarness from 'virtual:ArtworkStudioHarness.svelte';

			document.documentElement.dataset.theme = '3fp';
			document.documentElement.classList.remove('dark');

			const target = document.getElementById('app');
			if (window.location.pathname === '/__test/artwork-studio') {
				mount(ArtworkStudioHarness, { target });
				window.__STUDIO_TEST_READY = true;
			} else {
				mount(CoverMediaHarness, { target });
				window.__TEST_READY = true;
			}
		`
	};

	/** @type {(req: http.IncomingMessage, res: http.ServerResponse) => void} */
	let requestListener = (_req, res) => {
		res.statusCode = 503;
		res.end('Harness starting');
	};
	const server = http.createServer((req, res) => requestListener(req, res));
	options.onResourcesAllocated?.({ server, viteCacheDir });

	let cleanedUp = false;
	const cleanupResources = async () => {
		if (cleanedUp) return;
		cleanedUp = true;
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

		const buildResult = await runViteBuild({
			root: repoRoot,
			cacheDir: viteCacheDir,
			publicDir: false,
			configFile: false,
			logLevel: 'error',
			resolve: {
				alias: {
					'#lib': path.resolve(repoRoot, 'src/lib')
				}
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
			build: {
				write: false,
				minify: false,
				cssCodeSplit: false,
				rollupOptions: {
					input: 'virtual:artwork-harness-entry',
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

		const rawHtml = `<!doctype html>
<html lang="en" data-theme="3fp">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="icon" href="data:," />
	<style>${harnessCss.replace(/<\/style/gi, '<\\/style')}</style>
</head>
<body>
	<div id="app"></div>
	<script type="module" src="/__harness/harness.js"></script>
</body>
</html>`;

		requestListener = (req, res) => {
			const url = new URL(req.url || '/', 'http://127.0.0.1');
			if (url.pathname === '/__test/cover-media' || url.pathname === '/__test/artwork-studio') {
				res.statusCode = 200;
				res.setHeader('content-type', 'text/html; charset=utf-8');
				res.end(rawHtml);
				return;
			}
			if (url.pathname === '/__harness/harness.js') {
				res.statusCode = 200;
				res.setHeader('content-type', 'application/javascript; charset=utf-8');
				res.end(harnessJs);
				return;
			}
			if (url.pathname === '/__harness/harness.css') {
				res.statusCode = 200;
				res.setHeader('content-type', 'text/css; charset=utf-8');
				res.end(harnessCss);
				return;
			}
			res.statusCode = 404;
			res.end('Not found');
		};

		return {
			origin: `http://127.0.0.1:${address.port}`,
			close: cleanupResources
		};
	} catch (initError) {
		await cleanupResources();
		throw initError;
	}
}

async function ensureCoverMediaHarness() {
	if (coverMediaHarness) return coverMediaHarness;
	coverMediaHarness = await startArtworkViteHarness();
	return coverMediaHarness;
}

test('startArtworkViteHarness closes listening server and removes cache dir when Vite initialization rejects', async () => {
	/** @type {http.Server | null} */
	let allocatedServer = null;
	let allocatedCacheDir = '';

	await assert.rejects(
		() =>
			startArtworkViteHarness({
				onResourcesAllocated({ server, viteCacheDir }) {
					allocatedServer = server;
					allocatedCacheDir = viteCacheDir;
				},
				buildViteImpl: async () => {
					assert.equal(
						allocatedServer?.listening,
						true,
						'HTTP server should be listening before Vite initializes'
					);
					assert.equal(
						fs.existsSync(allocatedCacheDir),
						true,
						'Temporary Vite cache directory should exist before rejection'
					);
					throw new Error('Simulated Vite initialization failure');
				}
			}),
		/Simulated Vite initialization failure/
	);

	assert.ok(allocatedServer, 'Expected HTTP server instance to have been allocated');
	assert.equal(
		/** @type {http.Server} */ (allocatedServer).listening,
		false,
		'Listening HTTP server must be closed on Vite initialization failure'
	);
	assert.equal(
		fs.existsSync(allocatedCacheDir),
		false,
		'Temporary Vite cache directory must be removed on Vite initialization failure'
	);
});

/** @type {import('playwright').Browser | null} */
let sharedBrowser = null;

after(async () => {
	if (sharedBrowser) {
		await sharedBrowser.close().catch(() => {});
		sharedBrowser = null;
	}
	if (coverMediaHarness) {
		await coverMediaHarness.close();
		coverMediaHarness = null;
	}
});

/**
 * @param {any} t
 */
async function getSharedChromiumOrSkip(t) {
	if (sharedBrowser && sharedBrowser.isConnected()) return sharedBrowser;
	const launchArgs = [
		'--no-sandbox',
		'--disable-setuid-sandbox',
		'--disable-gpu',
		'--disable-dev-shm-usage',
		'--disable-webgl',
		'--disable-webgl2'
	];
	try {
		sharedBrowser = await chromium.launch({ headless: true, args: launchArgs });
		return sharedBrowser;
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
		sharedBrowser = await chromium.launch({ headless: true, executablePath, args: launchArgs });
		return sharedBrowser;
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
	const browser = await getSharedChromiumOrSkip(t);
	if (!browser) return;

	const harness = await ensureCoverMediaHarness();
	const context = await browser.newContext({
		viewport: { width: 960, height: 760 },
		colorScheme: 'light',
		reducedMotion: 'reduce'
	});
	try {
		const page = await context.newPage();
		// Pre-enable CDP Page.setInterceptFileChooserDialog before keyboard interactions
		page.on('filechooser', () => {});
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
					),
					dropzoneInnerBorder: w.__measureContrast(
						'.cover-media-dropzone',
						'.cover-media-dropzone',
						'borderTopColor'
					)
				};
			});

			for (const [key, ratio] of Object.entries(emptyMetrics)) {
				const minRatio = key === 'dropzoneBorder' || key === 'dropzoneInnerBorder' ? 3 : 4.5;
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
});

test('stacked ArtworkStudioModal keeps keyboard focus and feedback unclipped across compact and short viewports through validation, failures, generation, selection, apply, and focus return', async (t) => {
	const browser = await getSharedChromiumOrSkip(t);
	if (!browser) return;

	const viewportMatrix = [
		{
			label: 'compact-mobile-375x667',
			viewport: { width: 375, height: 667 },
			hasTouch: true,
			aspectRatio: '9:16',
			expectCompactChrome: true
		},
		{
			label: 'short-two-column-960x420',
			viewport: { width: 960, height: 420 },
			hasTouch: false,
			aspectRatio: '16:9',
			expectCompactChrome: false
		},
		{
			label: 'compact-short-375x440',
			viewport: { width: 375, height: 440 },
			hasTouch: true,
			aspectRatio: '9:16',
			expectCompactChrome: true
		}
	];

	const harness = await ensureCoverMediaHarness();

	for (const spec of viewportMatrix) {
		const context = await browser.newContext({
			viewport: spec.viewport,
			hasTouch: spec.hasTouch,
			isMobile: spec.hasTouch,
			colorScheme: 'light',
			reducedMotion: 'reduce'
		});

		try {
			const page = await context.newPage();
			/** @type {string[]} */
			const pageErrors = [];
			page.on('pageerror', (err) => pageErrors.push(String(err?.stack || err)));
			await page.route(/^https?:\/\/fonts\.(googleapis|gstatic)\.com\//i, (route) => route.abort());
			await page.route('**/api/location/region', async (route) => {
				await route.fulfill({
					status: 200,
					contentType: 'application/json',
					body: JSON.stringify({ stateCode: '' })
				});
			});

			/** @type {'fail-500' | 'candidate-1' | 'candidate-2'} */
			let apiMode = 'candidate-1';
			/** @type {any[]} */
			const generateRequests = [];
			await page.route('**/api/ai/generate-image', async (route) => {
				const postData = route.request().postDataJSON();
				generateRequests.push(postData);
				if (apiMode === 'fail-500') {
					await route.fulfill({
						status: 500,
						contentType: 'application/json',
						body: JSON.stringify({ error: 'Image provider temporarily unavailable.' })
					});
					return;
				}
				if (apiMode === 'candidate-1') {
					await route.fulfill({
						status: 200,
						contentType: 'application/json',
						body: JSON.stringify({
							url: SAMPLE_STORY_CANDIDATE_1_URL,
							alt_text: 'Night riders crossing illuminated steel bridge',
							alt_generated: true,
							assetId: 'asset-story-1'
						})
					});
					return;
				}
				await route.fulfill({
					status: 200,
					contentType: 'application/json',
					body: JSON.stringify({
						url: SAMPLE_STORY_CANDIDATE_2_URL,
						alt_text: '',
						alt_generated: false,
						assetId: 'asset-story-2'
					})
				});
			});

			await page.addInitScript(CONTRAST_INIT_SCRIPT);
			await page.addInitScript(`
					window.__inspectStudioVisibility = (selector = null, containerSelector = '.artwork-studio-body') => {
						const el = selector ? document.querySelector(selector) : document.activeElement;
						const container = containerSelector ? document.querySelector(containerSelector) : null;
						const panel = document.querySelector('.artwork-studio-panel');
						if (!(el instanceof HTMLElement)) {
							return { found: false, activeTag: document.activeElement?.tagName || null };
						}
						const rect = el.getBoundingClientRect();
						const cs = getComputedStyle(el);
						const containerRect = container ? container.getBoundingClientRect() : null;
						const panelRect = panel ? panel.getBoundingClientRect() : null;
						const tol = 1.5;
						const inViewport =
							rect.width > 0 &&
							rect.height > 0 &&
							rect.top >= -tol &&
							rect.left >= -tol &&
							rect.bottom <= window.innerHeight + tol &&
							rect.right <= window.innerWidth + tol;
						const inContainer = containerRect
							? rect.top >= containerRect.top - tol &&
								rect.bottom <= containerRect.bottom + tol &&
								rect.left >= containerRect.left - tol &&
								rect.right <= containerRect.right + tol
							: true;
						const inPanel = panelRect
							? rect.top >= panelRect.top - tol &&
								rect.bottom <= panelRect.bottom + tol &&
								rect.left >= panelRect.left - tol &&
								rect.right <= panelRect.right + tol
							: true;
						return {
							found: true,
							id: el.id || '',
							tag: el.tagName,
							text: (el.textContent || '').trim(),
							ariaLabel: el.getAttribute('aria-label') || '',
							disabled: el.hasAttribute('disabled'),
							outlineStyle: cs.outlineStyle,
							outlineWidthPx: parseFloat(cs.outlineWidth || '0'),
							inViewport,
							inContainer,
							inPanel,
							rect: {
								top: Math.round(rect.top),
								bottom: Math.round(rect.bottom),
								height: Math.round(rect.height)
							},
							containerRect: containerRect
								? {
										top: Math.round(containerRect.top),
										bottom: Math.round(containerRect.bottom),
										height: Math.round(containerRect.height)
									}
								: null
						};
					};
				`);

			await page.goto(`${harness.origin}/__test/artwork-studio`, {
				waitUntil: 'domcontentloaded'
			});
			await page.waitForFunction(
				() => Boolean(/** @type {any} */ (window).__STUDIO_TEST_READY),
				null,
				{ timeout: 30000 }
			);

			await page.evaluate(
				(nextSpec) =>
					/** @type {any} */ (window).__SET_STUDIO_HARNESS({
						theme: 'light',
						aspectRatio: nextSpec.aspectRatio,
						defaultStyleId: 'comic_house',
						contextData: { title: 'Sunset Social Roll' },
						resetCandidates: true,
						resetEvents: true,
						ensureParentOpen: true,
						studioOpen: false
					}),
				spec
			);

			// 1. Open stacked studio from the parent modal trigger via keyboard and verify stacked dialog + contrast + initial focus
			await page.focus('#open-stacked-studio');
			await page.keyboard.press('Enter');
			await page.waitForSelector('dialog.artwork-studio-dialog--stacked[open]');

			const openMetrics = await page.evaluate(() => {
				const w = /** @type {any} */ (window);
				const dialog = /** @type {HTMLDialogElement | null} */ (
					document.querySelector('dialog.artwork-studio-dialog--stacked')
				);
				const parentDialog = /** @type {HTMLDialogElement | null} */ (
					document.getElementById('parent-social-composer')
				);
				const descId = dialog?.getAttribute('aria-describedby') || '';
				const descEl = descId ? document.getElementById(descId) : null;
				const footerHelper = document.querySelector('.artwork-studio-footer > p');
				const backdropBg = dialog ? getComputedStyle(dialog, '::backdrop').backgroundColor : '';
				const tabs = Array.from(document.querySelectorAll('.artwork-mode-tab'));
				return {
					parentOpen: Boolean(parentDialog?.open),
					stackedZ: Number(dialog ? getComputedStyle(dialog).zIndex : 0),
					parentZ: Number(parentDialog ? getComputedStyle(parentDialog).zIndex : 0),
					backdropBg,
					descExistsInDom: Boolean(descEl),
					descDisplay: descEl ? getComputedStyle(descEl).display : '',
					footerHelperDisplay: footerHelper ? getComputedStyle(footerHelper).display : '',
					minTabHeight: Math.min(...tabs.map((tab) => tab.getBoundingClientRect().height)),
					headingContrast: w.__measureContrast(
						'.artwork-studio-header h2',
						'.artwork-studio-panel'
					),
					placeholderTextContrast: w.__measureContrast(
						'.artwork-studio-preview-placeholder',
						'.artwork-studio-preview-placeholder'
					),
					placeholderBorderContrast: w.__measureContrast(
						'.artwork-studio-preview-placeholder',
						'.artwork-studio-panel',
						'borderTopColor'
					),
					focusInfo: w.__inspectStudioVisibility(null, '.artwork-studio-body')
				};
			});

			assert.equal(openMetrics.parentOpen, true, `${spec.label}: parent dialog stays open`);
			assert.equal(openMetrics.stackedZ, 120, `${spec.label}: stacked z-index is 120`);
			assert.ok(openMetrics.stackedZ > openMetrics.parentZ);
			assert.match(openMetrics.backdropBg, /0\.9/);
			assert.equal(openMetrics.descExistsInDom, true);
			assert.equal(
				openMetrics.descDisplay,
				spec.expectCompactChrome ? 'none' : 'block',
				`${spec.label}: header helper visibility`
			);
			assert.equal(
				openMetrics.footerHelperDisplay,
				spec.expectCompactChrome ? 'none' : 'block',
				`${spec.label}: footer helper visibility`
			);
			assert.ok(
				openMetrics.minTabHeight >= 44,
				`${spec.label}: mode tab height ${openMetrics.minTabHeight}px < 44px`
			);
			assert.ok(openMetrics.headingContrast >= 4.5);
			assert.ok(openMetrics.placeholderTextContrast >= 4.5);
			assert.ok(
				openMetrics.placeholderBorderContrast >= 3,
				`${spec.label}: stage placeholder border contrast ${openMetrics.placeholderBorderContrast}:1 < 3:1`
			);
			assert.equal(openMetrics.focusInfo.tag, 'BUTTON');
			assert.match(openMetrics.focusInfo.text, /Generate candidate/);
			assert.equal(
				openMetrics.focusInfo.inViewport,
				true,
				`${spec.label}: initial focus in viewport`
			);
			assert.equal(openMetrics.focusInfo.inContainer, true, `${spec.label}: initial focus in body`);

			// 2. Conditional validation failure: state_mascot missing state, then bike_vibe missing bike vibe
			await page.click('.artwork-studio-controls button:has-text("Customize options")');
			const afterSwitchFocus = await page.evaluate(() =>
				/** @type {any} */ (window).__inspectStudioVisibility(null, '.artwork-studio-body')
			);
			assert.equal(afterSwitchFocus.inContainer, true);
			assert.equal(afterSwitchFocus.inViewport, true);

			await page.selectOption('[id$="-adv-select"]', STATE_MASCOT_STYLE_ID);
			await page.waitForSelector('[id$="-adv-state"]');
			await page.click('.artwork-studio-controls button:has-text("Generate candidate")');
			await page.waitForSelector('.artwork-studio-controls [role="alert"]');

			const stateValidationCheck = await page.evaluate(() => {
				const w = /** @type {any} */ (window);
				return {
					focus: w.__inspectStudioVisibility(null, '.artwork-studio-body'),
					alert: w.__inspectStudioVisibility(
						'.artwork-studio-controls [role="alert"]',
						'.artwork-studio-body'
					),
					alertContrast: w.__measureContrast('.artwork-studio-controls [role="alert"]')
				};
			});
			assert.equal(stateValidationCheck.focus.tag, 'SELECT');
			assert.match(stateValidationCheck.focus.id, /-adv-state$/);
			assert.equal(
				stateValidationCheck.focus.inContainer,
				true,
				`${spec.label}: state validation select must not be clipped in modal body (${JSON.stringify(stateValidationCheck.focus)})`
			);
			assert.equal(stateValidationCheck.focus.inViewport, true);
			assert.match(stateValidationCheck.alert.text, /Select a state or territory/i);
			assert.equal(
				stateValidationCheck.alert.inContainer,
				true,
				`${spec.label}: state validation alert must remain visible next to select (${JSON.stringify(stateValidationCheck.alert)})`
			);
			assert.ok(stateValidationCheck.alertContrast >= 4.5);

			// Bike vibe conditional validation failure triggered from Quick mode
			await page.selectOption('[id$="-adv-select"]', BIKE_VIBE_STYLE_ID);
			await page.click('[role="tab"]:has-text("Quick generate")');
			await page.click('.artwork-studio-controls button:has-text("Generate candidate")');
			await page.waitForSelector('[id$="-adv-bike"]');

			const bikeValidationCheck = await page.evaluate(() => {
				const w = /** @type {any} */ (window);
				return {
					focus: w.__inspectStudioVisibility(null, '.artwork-studio-body'),
					alert: w.__inspectStudioVisibility(
						'.artwork-studio-controls [role="alert"]',
						'.artwork-studio-body'
					)
				};
			});
			assert.equal(bikeValidationCheck.focus.tag, 'SELECT');
			assert.match(bikeValidationCheck.focus.id, /-adv-bike$/);
			assert.equal(
				bikeValidationCheck.focus.inContainer,
				true,
				`${spec.label}: bike validation select must not be clipped in modal body`
			);
			assert.equal(bikeValidationCheck.focus.inViewport, true);
			assert.match(bikeValidationCheck.alert.text, /Select a bike type or vibe/i);
			assert.equal(bikeValidationCheck.alert.inContainer, true);

			// 3. Request / generation API failure in Advanced mode (button at bottom of controls!) and Quick mode
			await page.selectOption('[id$="-adv-bike"]', 'gravel_adventure');
			apiMode = 'fail-500';
			const advGenerateBtn = page.locator(
				'.artwork-studio-controls button:has-text("Generate candidate")'
			);
			await advGenerateBtn.scrollIntoViewIfNeeded();
			await advGenerateBtn.focus();
			await page.keyboard.press('Enter');
			await page.waitForFunction(() =>
				Boolean(
					document
						.querySelector('.artwork-studio-controls [role="alert"]')
						?.textContent?.includes('temporarily unavailable')
				)
			);

			const advFailureCheck = await page.evaluate(() => {
				const w = /** @type {any} */ (window);
				return {
					focus: w.__inspectStudioVisibility(null, '.artwork-studio-body'),
					alert: w.__inspectStudioVisibility(
						'.artwork-studio-controls [role="alert"]',
						'.artwork-studio-body'
					)
				};
			});
			assert.equal(advFailureCheck.focus.tag, 'BUTTON');
			assert.match(advFailureCheck.focus.text, /Generate candidate/);
			assert.equal(advFailureCheck.focus.disabled, false);
			assert.equal(
				advFailureCheck.focus.inContainer,
				true,
				`${spec.label}: Advanced generate button must not be clipped after API error (${JSON.stringify(advFailureCheck.focus)})`
			);
			assert.equal(advFailureCheck.focus.inViewport, true);
			assert.ok(
				advFailureCheck.focus.outlineWidthPx >= 2,
				`${spec.label}: expected >= 2px focus-visible outline on restored button`
			);
			assert.equal(
				advFailureCheck.alert.inContainer,
				true,
				`${spec.label}: API error alert must remain visible next to Advanced generate button`
			);

			// Also verify Quick mode API failure
			await page.click('[role="tab"]:has-text("Quick generate")');
			const quickGenBtn = page.locator(
				'.artwork-studio-controls button:has-text("Generate candidate")'
			);
			await quickGenBtn.focus();
			await page.keyboard.press('Enter');
			await page.waitForSelector('.artwork-studio-controls [role="alert"]');
			const quickFailureCheck = await page.evaluate(() => {
				const w = /** @type {any} */ (window);
				return {
					focus: w.__inspectStudioVisibility(null, '.artwork-studio-body'),
					alert: w.__inspectStudioVisibility(
						'.artwork-studio-controls [role="alert"]',
						'.artwork-studio-body'
					)
				};
			});
			assert.equal(quickFailureCheck.focus.tag, 'BUTTON');
			assert.equal(quickFailureCheck.focus.inContainer, true);
			assert.equal(quickFailureCheck.alert.inContainer, true);

			// 4. Generation success (Candidate 1, then Candidate 2): stage preview visible & focused alt input unclipped
			apiMode = 'candidate-1';
			await page.keyboard.press('Enter');
			await page.waitForSelector('[id$="-candidate-alt"]');

			const gen1Check = await page.evaluate(() => {
				const w = /** @type {any} */ (window);
				return {
					focus: w.__inspectStudioVisibility(null, '.artwork-studio-body'),
					preview: w.__inspectStudioVisibility(
						'.artwork-studio-preview-media',
						'.artwork-studio-body'
					),
					altValue:
						/** @type {HTMLInputElement | null} */ (
							document.querySelector('[id$="-candidate-alt"]')
						)?.value || ''
				};
			});
			assert.equal(gen1Check.focus.tag, 'INPUT');
			assert.match(gen1Check.focus.id, /-candidate-alt$/);
			assert.equal(
				gen1Check.focus.inContainer,
				true,
				`${spec.label}: focused candidate alt input must be unclipped in modal body (${JSON.stringify(gen1Check.focus)})`
			);
			assert.equal(gen1Check.focus.inViewport, true);
			assert.equal(gen1Check.altValue, 'Night riders crossing illuminated steel bridge');
			assert.equal(
				gen1Check.preview.inViewport,
				true,
				`${spec.label}: generated preview image must remain visible in viewport`
			);

			// Generate Candidate 2 (with normal motion enabled as well to verify smooth scroll target!)
			await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'no-preference' });
			await page.evaluate(() =>
				/** @type {any} */ (window).__SET_STUDIO_HARNESS({ theme: 'dark' })
			);
			apiMode = 'candidate-2';
			await page.click('[role="tab"]:has-text("Style, mood & prompt")');
			await page.selectOption('[id$="-adv-select"]', 'comic_house');
			const genAnotherBtn = page.locator(
				'.artwork-studio-controls button:has-text("Generate another")'
			);
			await genAnotherBtn.scrollIntoViewIfNeeded();
			await genAnotherBtn.click();
			await page.waitForFunction(
				() => document.querySelectorAll('.artwork-candidate-thumb').length === 2
			);
			await page.waitForFunction(() => {
				const w = /** @type {any} */ (window);
				const info = w.__inspectStudioVisibility(null, '.artwork-studio-body');
				return info.id.endsWith('-candidate-alt') && info.inContainer && info.inViewport;
			});
			await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
			await page.evaluate(() =>
				/** @type {any} */ (window).__SET_STUDIO_HARNESS({ theme: 'light' })
			);

			// 5. Candidate thumbnail selection & alt editing
			const secondThumb = page.locator('.artwork-candidate-thumb').nth(1);
			await secondThumb.scrollIntoViewIfNeeded();
			await secondThumb.focus();
			await page.keyboard.press('Enter');

			const selectionCheck = await page.evaluate((expectedUrl) => {
				const w = /** @type {any} */ (window);
				const thumbs = Array.from(document.querySelectorAll('.artwork-candidate-thumb'));
				const img = /** @type {HTMLImageElement | null} */ (
					document.querySelector('.artwork-studio-preview-media')
				);
				const altInput = /** @type {HTMLInputElement | null} */ (
					document.querySelector('[id$="-candidate-alt"]')
				);
				return {
					focus: w.__inspectStudioVisibility(null, '.artwork-studio-body'),
					pressedStates: thumbs.map((btn) => btn.getAttribute('aria-pressed')),
					previewSrc: img?.getAttribute('src') || '',
					expectedUrl,
					altValue: altInput?.value || ''
				};
			}, SAMPLE_STORY_CANDIDATE_1_URL);

			assert.deepEqual(selectionCheck.pressedStates, ['false', 'true']);
			assert.equal(selectionCheck.previewSrc, selectionCheck.expectedUrl);
			assert.equal(selectionCheck.altValue, 'Night riders crossing illuminated steel bridge');
			assert.equal(selectionCheck.focus.inContainer, true);
			assert.equal(selectionCheck.focus.inViewport, true);

			// Edit candidate alt text
			const altLocator = page.locator('[id$="-candidate-alt"]');
			await altLocator.fill('Cyclists crossing neon bridge over river at twilight');

			// 6. Apply failure: error feedback stays visible right beside Apply artwork in footer while focus returns to Apply artwork
			await page.evaluate(() =>
				/** @type {any} */ (window).__SET_STUDIO_HARNESS({
					failNextApplyMessage: 'Unable to attach post artwork right now.'
				})
			);
			const applyBtn = page.locator('.artwork-studio-footer button:has-text("Apply artwork")');
			await applyBtn.focus();
			await page.keyboard.press('Enter');
			await page.waitForSelector('.artwork-studio-footer [role="alert"]');

			const applyFailureCheck = await page.evaluate(() => {
				const w = /** @type {any} */ (window);
				const dialog = /** @type {HTMLDialogElement | null} */ (
					document.querySelector('dialog.artwork-studio-dialog--stacked')
				);
				return {
					dialogOpen: Boolean(dialog?.open),
					controlAlertsCount: document.querySelectorAll('.artwork-studio-controls [role="alert"]')
						.length,
					focus: w.__inspectStudioVisibility(null, '.artwork-studio-footer'),
					footerAlert: w.__inspectStudioVisibility(
						'.artwork-studio-footer [role="alert"]',
						'.artwork-studio-footer'
					),
					footerAlertContrast: w.__measureContrast('.artwork-studio-footer [role="alert"]')
				};
			});
			assert.equal(applyFailureCheck.dialogOpen, true);
			assert.equal(
				applyFailureCheck.controlAlertsCount,
				0,
				`${spec.label}: apply error must not render hidden inside scrolled controls`
			);
			assert.equal(applyFailureCheck.focus.tag, 'BUTTON');
			assert.match(applyFailureCheck.focus.text, /Apply artwork/);
			assert.equal(applyFailureCheck.focus.disabled, false);
			assert.equal(
				applyFailureCheck.focus.inPanel,
				true,
				`${spec.label}: Apply artwork button must remain visible in panel`
			);
			assert.equal(applyFailureCheck.focus.inViewport, true);
			assert.match(applyFailureCheck.footerAlert.text, /Unable to attach post artwork right now/);
			assert.equal(
				applyFailureCheck.footerAlert.inPanel,
				true,
				`${spec.label}: Apply error alert must remain visible in footer`
			);
			assert.equal(applyFailureCheck.footerAlert.inViewport, true);
			assert.ok(applyFailureCheck.footerAlertContrast >= 4.5);

			// 7. Apply success + Escape dismissal: payload applied, stacked dialog closes, parent dialog stays open, focus returns to trigger
			await page.keyboard.press('Enter');
			await page.waitForFunction(
				() => !document.querySelector('dialog.artwork-studio-dialog--stacked')?.hasAttribute('open')
			);

			const afterApplyState = await page.evaluate(() => {
				const w = /** @type {any} */ (window);
				const parentDialog = /** @type {HTMLDialogElement | null} */ (
					document.getElementById('parent-social-composer')
				);
				const active = document.activeElement;
				return {
					parentOpen: Boolean(parentDialog?.open),
					activeId: active?.id || '',
					triggerVisibility: w.__inspectStudioVisibility(
						'#open-stacked-studio',
						'#parent-social-composer'
					),
					events: w.__STUDIO_EVENTS
				};
			});
			assert.equal(afterApplyState.parentOpen, true);
			assert.equal(
				afterApplyState.activeId,
				'open-stacked-studio',
				`${spec.label}: focus must return to parent modal trigger after Apply`
			);
			assert.equal(afterApplyState.triggerVisibility.inViewport, true);
			assert.equal(afterApplyState.events.closeCount, 1);
			assert.equal(afterApplyState.events.appliedPayloads.length, 1);
			assert.equal(afterApplyState.events.appliedPayloads[0].assetId, 'asset-story-1');
			assert.equal(
				afterApplyState.events.appliedPayloads[0].altText,
				'Cyclists crossing neon bridge over river at twilight'
			);
			assert.ok(generateRequests.length >= 2);

			// Reopen and verify Cancel button closes only stacked dialog and restores focus to trigger
			await page.keyboard.press('Enter');
			await page.waitForSelector('dialog.artwork-studio-dialog--stacked[open]');
			await page.click('.artwork-studio-footer button:has-text("Cancel")');
			await page.waitForFunction(
				() => !document.querySelector('dialog.artwork-studio-dialog--stacked')?.hasAttribute('open')
			);
			const afterCancelState = await page.evaluate(() => ({
				parentOpen: Boolean(
					/** @type {HTMLDialogElement | null} */ (
						document.getElementById('parent-social-composer')
					)?.open
				),
				activeId: document.activeElement?.id || '',
				closeCount: /** @type {any} */ (window).__STUDIO_EVENTS.closeCount
			}));
			assert.equal(afterCancelState.parentOpen, true);
			assert.equal(afterCancelState.activeId, 'open-stacked-studio');
			assert.equal(afterCancelState.closeCount, 2);

			// Reopen and verify Escape closes only stacked dialog and restores focus to trigger
			await page.keyboard.press('Enter');
			await page.waitForSelector('dialog.artwork-studio-dialog--stacked[open]');
			await page.keyboard.press('Escape');
			await page.waitForFunction(
				() => !document.querySelector('dialog.artwork-studio-dialog--stacked')?.hasAttribute('open')
			);
			const afterEscapeState = await page.evaluate(() => ({
				parentOpen: Boolean(
					/** @type {HTMLDialogElement | null} */ (
						document.getElementById('parent-social-composer')
					)?.open
				),
				activeId: document.activeElement?.id || '',
				closeCount: /** @type {any} */ (window).__STUDIO_EVENTS.closeCount
			}));
			assert.equal(afterEscapeState.parentOpen, true);
			assert.equal(afterEscapeState.activeId, 'open-stacked-studio');
			assert.equal(afterEscapeState.closeCount, 3);
			assert.deepEqual(pageErrors, [], `${spec.label}: unexpected page errors`);
		} finally {
			await context.close();
		}
	}
});

test('scoped AI modules report zero TS6133 unused-local diagnostics', () => {
	const tsconfigPath = path.join(repoRoot, 'tsconfig.json');
	const scopedModules = [
		'src/lib/server/assistantPageContext.js',
		'src/lib/server/assistantCore.js',
		'src/lib/ai/imageTones.js',
		'src/lib/ai/socialTones.js',
		'src/lib/ai/artworkStudio.js',
		'src/lib/server/safetyReportAiCore.js'
	];

	const configFile = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
	assert.equal(configFile.error, undefined, 'Expected tsconfig.json to parse without errors');

	const rawConfig = fs.existsSync(path.join(repoRoot, '.svelte-kit/tsconfig.json'))
		? configFile.config
		: { ...configFile.config, extends: undefined };
	const parsedConfig = ts.parseJsonConfigFileContent(
		rawConfig,
		ts.sys,
		repoRoot,
		{
			allowJs: true,
			checkJs: true,
			noUnusedLocals: true,
			noEmit: true
		},
		tsconfigPath
	);

	const resolvedModules = scopedModules.map((relativePath) => path.join(repoRoot, relativePath));
	const virtualProbePath = path.join(
		repoRoot,
		'src/lib/server/__ts6133_ai_unused_local_probe__.js'
	);
	const virtualProbeSource =
		'function unusedLocalProbe() {\n\treturn 1;\n}\nexport const ok = 1;\n';

	const baseHost = ts.createCompilerHost(parsedConfig.options, true);
	/** @type {ts.CompilerHost} */
	const host = {
		...baseHost,
		fileExists(fileName) {
			if (path.resolve(fileName) === virtualProbePath) return true;
			return baseHost.fileExists(fileName);
		},
		readFile(fileName) {
			if (path.resolve(fileName) === virtualProbePath) return virtualProbeSource;
			return baseHost.readFile(fileName);
		},
		getSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile) {
			if (path.resolve(fileName) === virtualProbePath) {
				return ts.createSourceFile(
					fileName,
					virtualProbeSource,
					languageVersion,
					true,
					ts.ScriptKind.JS
				);
			}
			return baseHost.getSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile);
		}
	};

	const program = ts.createProgram({
		rootNames: [...resolvedModules, virtualProbePath],
		options: parsedConfig.options,
		host
	});

	const probeFile = program.getSourceFile(virtualProbePath);
	assert.ok(probeFile, 'Expected virtual probe source file in TypeScript program');
	const probeTs6133 = program
		.getSemanticDiagnostics(probeFile)
		.filter((diagnostic) => diagnostic.code === 6133);
	assert.equal(probeTs6133.length, 1, 'Expected TS6133 harness to detect unused local function');

	/** @type {string[]} */
	const unusedLocalDiagnostics = [];
	for (const relativePath of scopedModules) {
		const absolutePath = path.join(repoRoot, relativePath);
		const sourceFile = program.getSourceFile(absolutePath);
		assert.ok(sourceFile, `Expected ${relativePath} to be loaded by TypeScript`);

		for (const diagnostic of program.getSemanticDiagnostics(sourceFile)) {
			if (diagnostic.code !== 6133) continue;
			const position = sourceFile.getLineAndCharacterOfPosition(diagnostic.start ?? 0);
			const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n');
			unusedLocalDiagnostics.push(
				`${relativePath}:${position.line + 1}:${position.character + 1} TS6133: ${message}`
			);
		}
	}

	assert.deepEqual(unusedLocalDiagnostics, []);
});
