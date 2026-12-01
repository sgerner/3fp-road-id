import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
	buildAccountingBucketOptions,
	computeBoundedImageFrame,
	getImageOutputDimensions,
	IMAGE_FRAME_PRESETS,
	isImageFramePresetUnlocked,
	reassignAndOrderLearnArticles,
	reorderListItem
} from '#lib/ui/formControlHelpers.js';

function collectFiles(dir, suffix = '') {
	const results = [];
	for (const entry of readdirSync(dir)) {
		const full = join(dir, entry);
		const st = statSync(full);
		if (st.isDirectory()) {
			results.push(...collectFiles(full, suffix));
		} else if (!suffix || full.endsWith(suffix)) {
			results.push(full);
		}
	}
	return results;
}

test('reorderListItem moves items deterministically and clamps target positions', () => {
	const items = ['a', 'b', 'c', 'd'];
	assert.deepEqual(reorderListItem(items, 2, 0), ['c', 'a', 'b', 'd']);
	assert.deepEqual(reorderListItem(items, 0, 99), ['b', 'c', 'd', 'a']);
	assert.deepEqual(reorderListItem(items, 3, -5), ['d', 'a', 'b', 'c']);
	assert.deepEqual(items, ['a', 'b', 'c', 'd']);
});

test('reassignAndOrderLearnArticles updates within-section and cross-section positions cleanly', () => {
	const subcategories = [
		{ slug: 'basics', name: 'Basics', sort_order: 0 },
		{ slug: 'laws', name: 'Laws', sort_order: 1 }
	];
	const articles = [
		{ id: 'art-1', title: 'Intro', subcategory_slug: null, sort_order: 0 },
		{ id: 'art-2', title: 'Helmets', subcategory_slug: 'basics', sort_order: 0 },
		{ id: 'art-3', title: 'Lights', subcategory_slug: 'basics', sort_order: 1 },
		{ id: 'art-4', title: 'Signals', subcategory_slug: 'laws', sort_order: 0 }
	];

	// Move 'Lights' to position 1 (index 0) within 'basics'
	const withinMove = reassignAndOrderLearnArticles(articles, subcategories, {
		articleId: 'art-3',
		targetIndex: 0
	});
	assert.equal(withinMove.position, 1);
	assert.equal(withinMove.sectionCount, 2);
	assert.deepEqual(
		withinMove.payload.filter((item) => item.subcategory_slug === 'basics'),
		[
			{ id: 'art-3', sort_order: 0, subcategory_slug: 'basics' },
			{ id: 'art-2', sort_order: 1, subcategory_slug: 'basics' }
		]
	);

	// Move 'Intro' from uncategorized to 'laws' at position 1 (index 0)
	const crossMove = reassignAndOrderLearnArticles(withinMove.articles, subcategories, {
		articleId: 'art-1',
		targetSubcategorySlug: 'laws',
		targetIndex: 0
	});
	assert.equal(crossMove.position, 1);
	assert.equal(crossMove.sectionCount, 2);
	assert.equal(crossMove.sectionSlug, 'laws');
	assert.deepEqual(
		crossMove.payload.filter((item) => item.subcategory_slug === 'laws'),
		[
			{ id: 'art-1', sort_order: 0, subcategory_slug: 'laws' },
			{ id: 'art-4', sort_order: 1, subcategory_slug: 'laws' }
		]
	);
	assert.equal(crossMove.payload.filter((item) => item.subcategory_slug === null).length, 0);
});

test('buildAccountingBucketOptions preserves existing buckets and includes canonical fallbacks', () => {
	const options = buildAccountingBucketOptions(
		'expense',
		[{ displayGroup: 'Money out' }, { displayGroup: 'Event Operations' }],
		'Money out'
	);
	assert.deepEqual(options, ['Money out', 'Event Operations', 'Other']);
});

test('getImageOutputDimensions and computeBoundedImageFrame preserve 800x800 logo and 1600x900 cover geometry', () => {
	const logoDims = getImageOutputDimensions('logo');
	const coverDims = getImageOutputDimensions('cover');
	assert.equal(logoDims.width, 800);
	assert.equal(logoDims.height, 800);
	assert.equal(coverDims.width, 1600);
	assert.equal(coverDims.height, 900);
	assert.equal(IMAGE_FRAME_PRESETS.length, 9);

	// 1600x1200 image in a 1600x900 cover frame at 100% zoom:
	// Top preset (panY = -100) aligns top edge (drawY = 0)
	const topCover = computeBoundedImageFrame({
		naturalWidth: 1600,
		naturalHeight: 1200,
		frameWidth: coverDims.width,
		frameHeight: coverDims.height,
		zoom: 1,
		panX: 0,
		panY: -100
	});
	assert.equal(topCover.drawWidth, 1600);
	assert.equal(topCover.drawHeight, 1200);
	assert.equal(topCover.drawX, 0);
	assert.equal(topCover.drawY, 0);

	// Bottom preset (panY = 100) aligns bottom edge (drawY + drawHeight = 900)
	const bottomCover = computeBoundedImageFrame({
		naturalWidth: 1600,
		naturalHeight: 1200,
		frameWidth: coverDims.width,
		frameHeight: coverDims.height,
		zoom: 1,
		panX: 0,
		panY: 100
	});
	assert.equal(bottomCover.drawY + bottomCover.drawHeight, 900);

	// Out-of-bounds zoom and pan clamp safely without exposing gaps
	const clampedLogo = computeBoundedImageFrame({
		naturalWidth: 1200,
		naturalHeight: 800,
		frameWidth: logoDims.width,
		frameHeight: logoDims.height,
		zoom: 99,
		panX: 500,
		panY: -500,
		minZoom: 1,
		maxZoom: 3
	});
	assert.equal(clampedLogo.zoom, 3);
	assert.equal(clampedLogo.panX, 100);
	assert.equal(clampedLogo.panY, -100);
	assert.ok(clampedLogo.drawX <= 0);
	assert.ok(clampedLogo.drawX + clampedLogo.drawWidth >= logoDims.width);
	assert.ok(clampedLogo.drawY <= 0);
	assert.ok(clampedLogo.drawY + clampedLogo.drawHeight >= logoDims.height);
});

test('computeBoundedImageFrame and isImageFramePresetUnlocked gate locked axes at 100% zoom and unlock above 100%', () => {
	const logoDims = getImageOutputDimensions('logo');
	const coverDims = getImageOutputDimensions('cover');

	// 1:1 image in 1:1 logo frame at 100% zoom locks both pan axes and zeroes effective pan
	const lockedSquareLogo = computeBoundedImageFrame({
		naturalWidth: 800,
		naturalHeight: 800,
		frameWidth: logoDims.width,
		frameHeight: logoDims.height,
		zoom: 1,
		panX: -100,
		panY: 100
	});
	assert.equal(lockedSquareLogo.canPanX, false);
	assert.equal(lockedSquareLogo.canPanY, false);
	assert.equal(lockedSquareLogo.maxOffsetX, 0);
	assert.equal(lockedSquareLogo.maxOffsetY, 0);
	assert.equal(lockedSquareLogo.effectivePanX, 0);
	assert.equal(lockedSquareLogo.effectivePanY, 0);
	assert.equal(lockedSquareLogo.drawX, 0);
	assert.equal(lockedSquareLogo.drawY, 0);
	assert.deepEqual(
		IMAGE_FRAME_PRESETS.filter((preset) => isImageFramePresetUnlocked(preset, lockedSquareLogo)),
		[]
	);

	// Increasing zoom above 100% unlocks both axes and all nine presets immediately
	const zoomedSquareLogo = computeBoundedImageFrame({
		naturalWidth: 800,
		naturalHeight: 800,
		frameWidth: logoDims.width,
		frameHeight: logoDims.height,
		zoom: 1.2,
		panX: -50,
		panY: 75
	});
	assert.equal(zoomedSquareLogo.canPanX, true);
	assert.equal(zoomedSquareLogo.canPanY, true);
	assert.equal(zoomedSquareLogo.effectivePanX, -50);
	assert.equal(zoomedSquareLogo.effectivePanY, 75);
	assert.equal(
		IMAGE_FRAME_PRESETS.filter((preset) => isImageFramePresetUnlocked(preset, zoomedSquareLogo))
			.length,
		9
	);

	// 4:3 image in 16:9 cover frame at 100% zoom locks X and unlocks Y (Top, Center, Bottom)
	const verticalOnlyCover = computeBoundedImageFrame({
		naturalWidth: 1600,
		naturalHeight: 1200,
		frameWidth: coverDims.width,
		frameHeight: coverDims.height,
		zoom: 1,
		panX: 80,
		panY: -100
	});
	assert.equal(verticalOnlyCover.canPanX, false);
	assert.equal(verticalOnlyCover.canPanY, true);
	assert.equal(verticalOnlyCover.effectivePanX, 0);
	assert.equal(verticalOnlyCover.effectivePanY, -100);
	assert.deepEqual(
		IMAGE_FRAME_PRESETS.filter((preset) =>
			isImageFramePresetUnlocked(preset, verticalOnlyCover)
		).map((preset) => preset.id),
		['top', 'center', 'bottom']
	);

	// 3:2 image in 1:1 logo frame at 100% zoom unlocks X and locks Y (Left, Center, Right)
	const horizontalOnlyLogo = computeBoundedImageFrame({
		naturalWidth: 1200,
		naturalHeight: 800,
		frameWidth: logoDims.width,
		frameHeight: logoDims.height,
		zoom: 1,
		panX: 100,
		panY: -80
	});
	assert.equal(horizontalOnlyLogo.canPanX, true);
	assert.equal(horizontalOnlyLogo.canPanY, false);
	assert.equal(horizontalOnlyLogo.effectivePanX, 100);
	assert.equal(horizontalOnlyLogo.effectivePanY, 0);
	assert.deepEqual(
		IMAGE_FRAME_PRESETS.filter((preset) =>
			isImageFramePresetUnlocked(preset, horizontalOnlyLogo)
		).map((preset) => preset.id),
		['left', 'center', 'right']
	);

	// Missing/unloaded dimensions lock both axes safely
	const emptyFrame = computeBoundedImageFrame({
		naturalWidth: 0,
		naturalHeight: 0,
		frameWidth: logoDims.width,
		frameHeight: logoDims.height,
		zoom: 1,
		panX: 50,
		panY: -50
	});
	assert.equal(emptyFrame.canPanX, false);
	assert.equal(emptyFrame.canPanY, false);
	assert.equal(emptyFrame.effectivePanX, 0);
	assert.equal(emptyFrame.effectivePanY, 0);
});

test('SliderImageFramer and modal consumers pin preview above scrollable controls and enforce 44px coarse-pointer targets', () => {
	const framerMarkup = readFileSync('src/lib/components/ui/SliderImageFramer.svelte', 'utf8');
	const presenceMarkup = readFileSync(
		'src/routes/groups/[slug]/manage/presence/+page.svelte',
		'utf8'
	);
	const outreachMarkup = readFileSync('src/routes/admin/groups/outreach/+page.svelte', 'utf8');

	// Pinned shrink-0 preview stage precedes overflow-y-auto controls pane, and sliders precede presets
	const framerTemplate = framerMarkup.slice(framerMarkup.indexOf('</script>'));
	const previewIdx = framerTemplate.indexOf('shrink-0 border-2');
	const scrollPaneIdx = framerTemplate.indexOf('overflow-y-auto');
	const horizontalLabelIdx = framerTemplate.indexOf('Horizontal');
	const presetsLabelIdx = framerTemplate.indexOf('Alignment presets');
	const childrenRenderIdx = framerTemplate.indexOf('{@render children()}');
	assert.ok(
		previewIdx !== -1 && scrollPaneIdx > previewIdx,
		'Expected shrink-0 preview above overflow-y-auto pane'
	);
	assert.ok(
		horizontalLabelIdx > scrollPaneIdx && presetsLabelIdx > horizontalLabelIdx,
		'Expected sliders inside scroll pane before alignment presets'
	);
	assert.ok(
		childrenRenderIdx > presetsLabelIdx,
		'Expected optional children snippet after presets inside scroll pane'
	);
	assert.ok(framerMarkup.includes('grid-cols-3 gap-2'), 'Expected gap-2 preset spacing');
	assert.ok(
		framerMarkup.includes('max-w-36') && framerMarkup.includes('max-w-64'),
		'Expected mobile preview bound below sm'
	);
	assert.ok(
		framerMarkup.includes('pointer-coarse:h-11') &&
			framerMarkup.includes('pointer-coarse:min-h-11') &&
			framerMarkup.includes('pointer-coarse:min-w-11'),
		'Expected 44px pointer-coarse target classes in SliderImageFramer'
	);

	// Presence crop dialog delegates scrolling to SliderImageFramer and enforces 44px coarse-pointer buttons
	const presenceDialogSlice = presenceMarkup.slice(
		presenceMarkup.indexOf('id="presence-crop-heading"') - 300
	);
	assert.ok(
		presenceDialogSlice.includes('min-h-0 flex-1 flex-col overflow-hidden') &&
			!presenceDialogSlice.includes('overflow-y-auto'),
		'Expected presence crop modal to replace outer overflow-y-auto with overflow-hidden containment'
	);
	assert.ok(
		presenceDialogSlice.includes('pointer-coarse:min-h-11') &&
			presenceDialogSlice.includes('pointer-coarse:min-w-11'),
		'Expected 44px pointer-coarse buttons in presence crop modal'
	);

	// Outreach image dialog uses max-h-[92dvh], nests source inputs inside SliderImageFramer, and enforces 44px coarse-pointer controls
	const outreachDialogSlice = outreachMarkup.slice(
		outreachMarkup.indexOf('bind:this={imageDialogEl}') - 30
	);
	assert.ok(
		outreachDialogSlice.includes('max-h-[92dvh]'),
		'Expected outreach image modal to use max-h-[92dvh]'
	);
	assert.ok(
		outreachDialogSlice.includes('min-h-0 flex-1 flex-col overflow-hidden') &&
			!outreachDialogSlice.includes('overflow-y-auto'),
		'Expected outreach image modal to delegate scrolling to SliderImageFramer'
	);
	const framerOpenIdx = outreachDialogSlice.indexOf('<SliderImageFramer');
	const imageSourceIdx = outreachDialogSlice.indexOf('aria-label="Image source"');
	const framerCloseIdx = outreachDialogSlice.indexOf('</SliderImageFramer>');
	assert.ok(
		framerOpenIdx !== -1 && imageSourceIdx > framerOpenIdx && framerCloseIdx > imageSourceIdx,
		'Expected URL and upload controls rendered inside SliderImageFramer'
	);
	assert.ok(
		outreachDialogSlice.includes('pointer-coarse:min-h-11') &&
			outreachDialogSlice.includes('pointer-coarse:min-w-11'),
		'Expected 44px pointer-coarse controls in outreach image modal'
	);
});

test('repository removes svelte-dnd-action, setPointerCapture drag handlers, and rounded/blur classes in shared controls', () => {
	const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
	assert.equal(pkg.dependencies?.['svelte-dnd-action'], undefined);
	assert.equal(pkg.devDependencies?.['svelte-dnd-action'], undefined);

	for (const file of collectFiles('src')) {
		if (file.endsWith('formNativeControls.test.js')) continue;
		const content = readFileSync(file, 'utf8');
		assert.ok(
			!content.includes('svelte-dnd-action'),
			`Expected ${file} not to reference svelte-dnd-action`
		);
		assert.ok(
			!/\b(dndzone|dragHandleZone|dragHandle)\b/.test(content),
			`Expected ${file} not to import or use dndzone/dragHandleZone/dragHandle`
		);
		assert.ok(
			!content.includes('setPointerCapture'),
			`Expected ${file} not to use setPointerCapture`
		);
	}

	for (const sharedControl of [
		'src/lib/components/ui/PositionAssignmentBar.svelte',
		'src/lib/components/ui/SliderImageFramer.svelte'
	]) {
		const markup = readFileSync(sharedControl, 'utf8');
		assert.ok(
			!/\brounded-/.test(markup),
			`Expected ${sharedControl} to have zero rounded-* classes`
		);
		assert.ok(
			!/\bbackdrop-blur\b/.test(markup),
			`Expected ${sharedControl} to have zero backdrop-blur classes`
		);
	}
});
