import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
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

	// CoverMediaField sets explicit light foregrounds on dark containers and scopes controls
	assert.match(
		coverFieldSource,
		/\.cover-media-field\s*\{[\s\S]*?color:\s*var\(--color-surface-50\);/,
		'.cover-media-field must set color: var(--color-surface-50)'
	);
	assert.match(
		coverFieldSource,
		/\.cover-media-dropzone\s*\{[\s\S]*?color:\s*var\(--color-surface-50\);/,
		'.cover-media-dropzone must set color: var(--color-surface-50)'
	);
	assert.match(
		coverFieldSource,
		/\.cover-media-muted\s*\{\s*color:\s*var\(--color-surface-300\);\s*\}/,
		'CoverMediaField secondary text must use --color-surface-300'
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
