import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
	buildAccountingBucketOptions,
	COMBOBOX_FLIP_THRESHOLD_PX,
	computeBoundedImageFrame,
	computeComboboxPlacement,
	getComboboxAriaState,
	getComboboxStatusMessage,
	getComboboxViewportBounds,
	getImageOutputDimensions,
	IMAGE_FRAME_PRESETS,
	isImageFramePresetUnlocked,
	measureComboboxPlacement,
	observeComboboxViewport,
	reassignAndOrderLearnArticles,
	reorderListItem,
	resolveComboboxBlurCommit,
	restoreControlFocus,
	shouldCloseComboboxOnFocusOut,
	shouldCloseComboboxOnWindowClick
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
		'src/lib/components/ui/SliderImageFramer.svelte',
		'src/lib/components/ui/SearchableSelect.svelte'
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

test('shared combobox helpers gate ARIA attributes, format external status messages, commit highlighted options, and detect external focusout', () => {
	// Closed state omits aria-controls and sets aria-expanded=false
	assert.deepEqual(
		getComboboxAriaState({
			open: false,
			optionCount: 12,
			listboxId: 'host-listbox',
			activeOptionId: 'host-option-1'
		}),
		{
			hasOptions: true,
			isListboxOpen: false,
			ariaExpanded: false,
			ariaControls: undefined,
			ariaActiveDescendant: undefined,
			showEmptyStatus: false
		}
	);

	// Empty open state ('zzzz') omits aria-controls, sets aria-expanded=false, and enables external status
	assert.deepEqual(
		getComboboxAriaState({
			open: true,
			optionCount: 0,
			listboxId: 'host-listbox',
			activeOptionId: 'host-option-1'
		}),
		{
			hasOptions: false,
			isListboxOpen: false,
			ariaExpanded: false,
			ariaControls: undefined,
			ariaActiveDescendant: undefined,
			showEmptyStatus: true
		}
	);

	// Open populated state exposes listboxId and activeOptionId
	assert.deepEqual(
		getComboboxAriaState({
			open: true,
			optionCount: 4,
			listboxId: 'state-listbox',
			activeOptionId: 'state-option-NJ'
		}),
		{
			hasOptions: true,
			isListboxOpen: true,
			ariaExpanded: true,
			ariaControls: 'state-listbox',
			ariaActiveDescendant: 'state-option-NJ',
			showEmptyStatus: false
		}
	);

	assert.equal(
		getComboboxStatusMessage({
			open: false,
			optionCount: 0,
			emptyMessage: 'No matching US states found.'
		}),
		''
	);
	assert.equal(
		getComboboxStatusMessage({
			open: true,
			optionCount: 0,
			emptyMessage: 'No matching US states found.'
		}),
		'No matching US states found.'
	);
	assert.equal(
		getComboboxStatusMessage({
			open: true,
			optionCount: 60,
			emptyMessage: 'None',
			matchCountMessage: 'Showing 60 of 120 matching (120 total)'
		}),
		'Showing 60 of 120 matching (120 total)'
	);

	// Highlighted keyboard selection commits on Tab/blur
	assert.equal(
		resolveComboboxBlurCommit({
			isOpen: true,
			highlightedValue: 'OR',
			inputValue: 'or',
			allowedValues: ['OR', 'CA', 'CO']
		}),
		'OR'
	);
	assert.equal(
		resolveComboboxBlurCommit({
			isOpen: true,
			highlightedValue: 'CO',
			hasExplicitHighlight: true,
			inputValue: 'or',
			allowedValues: ['OR', 'CA', 'CO']
		}),
		'CO'
	);
	assert.equal(
		resolveComboboxBlurCommit({
			isOpen: true,
			highlightedValue: 'NJ',
			hasExplicitHighlight: true,
			inputValue: 'new',
			allowedValues: ['NH', 'NJ', 'NM', 'NY']
		}),
		'NJ'
	);
	// Unmatched query ('zzzz') never commits a stale highlighted value
	assert.equal(
		resolveComboboxBlurCommit({
			isOpen: true,
			highlightedValue: 'OR',
			inputValue: 'zzzz',
			allowedValues: [],
			resolveInputValue: () => ''
		}),
		''
	);
	// Untouched empty input does not falsely commit first item unless arrow keys were used
	assert.equal(
		resolveComboboxBlurCommit({
			isOpen: true,
			highlightedValue: 'AL',
			hasExplicitHighlight: false,
			inputValue: '',
			allowedValues: ['AL', 'AK']
		}),
		''
	);
	assert.equal(
		resolveComboboxBlurCommit({
			isOpen: true,
			highlightedValue: 'AL',
			hasExplicitHighlight: true,
			inputValue: '',
			allowedValues: ['AL', 'AK']
		}),
		'AL'
	);

	const insideNode = { id: 'inside' };
	const outsideNode = { id: 'outside' };
	const mockContainer = {
		contains: (target) => target === insideNode
	};
	assert.equal(shouldCloseComboboxOnFocusOut(mockContainer, insideNode), false);
	assert.equal(shouldCloseComboboxOnFocusOut(mockContainer, outsideNode), true);
	assert.equal(shouldCloseComboboxOnFocusOut(mockContainer, null), false);

	assert.equal(shouldCloseComboboxOnWindowClick(mockContainer, insideNode), false);
	assert.equal(shouldCloseComboboxOnWindowClick(mockContainer, outsideNode), true);
	assert.equal(shouldCloseComboboxOnWindowClick(mockContainer, null), false);
	assert.equal(
		shouldCloseComboboxOnWindowClick(
			{
				contains() {
					throw new TypeError('Invalid target');
				}
			},
			outsideNode
		),
		false
	);
});

test('shared combobox placement helpers handle downward open, upward flip, visualViewport.offsetTop pan, .app-header, and #volunteer-form-action-bar without fixed height floors', () => {
	assert.equal(COMBOBOX_FLIP_THRESHOLD_PX, 160);

	// 1. Downward open with ample space below clears #volunteer-form-action-bar and caps at mobile 224px / desktop 320px
	const downwardMobile = computeComboboxPlacement({
		anchorRect: { top: 140, bottom: 188 },
		viewportWidth: 375,
		viewportHeight: 667,
		headerRect: { top: 0, bottom: 73, height: 73 },
		bottomBarRect: { top: 605, bottom: 667, height: 62 },
		menuGap: 4
	});
	assert.equal(downwardMobile.openUpward, false);
	assert.equal(downwardMobile.maxHeight, 224);
	assert.equal(downwardMobile.showFooter, true);
	assert.ok(188 + 4 + downwardMobile.maxHeight <= 605);

	const downwardDesktop = computeComboboxPlacement({
		anchorRect: { top: 160, bottom: 204 },
		viewportWidth: 1280,
		viewportHeight: 800,
		headerRect: { top: 0, bottom: 73, height: 73 },
		menuGap: 4
	});
	assert.equal(downwardDesktop.openUpward, false);
	assert.equal(downwardDesktop.maxHeight, 320);
	assert.equal(downwardDesktop.showFooter, true);

	// 2. Upward flip at 375x360 when spaceBelow < 160 and spaceAbove > spaceBelow, clearing .app-header with 0px overlap
	const upward375x360 = computeComboboxPlacement({
		anchorRect: { top: 260, bottom: 304 },
		viewportWidth: 375,
		viewportHeight: 360,
		headerRect: { top: 0, bottom: 73, height: 73 },
		preferredMaxHeight: 224,
		menuGap: 8
	});
	assert.equal(upward375x360.openUpward, true);
	assert.equal(upward375x360.maxHeight, 171);
	assert.equal(upward375x360.showFooter, true);
	assert.ok(260 - 8 - upward375x360.maxHeight >= 73, 'Upward listbox must clear .app-header');

	// 3. Tight vertical band between .app-header and #volunteer-form-action-bar at 375x360 clamps without a 96px/120px floor and hides footer < 160px
	const tightUpward = computeComboboxPlacement({
		anchorRect: { top: 190, bottom: 238 },
		viewportWidth: 375,
		viewportHeight: 360,
		headerRect: { top: 0, bottom: 77, height: 77 },
		bottomBarRect: { top: 298, bottom: 360, height: 62 },
		menuGap: 4
	});
	assert.equal(tightUpward.openUpward, true);
	assert.equal(tightUpward.maxHeight, 101);
	assert.ok(tightUpward.maxHeight < 120, 'Must not enforce a 120px upward floor');
	assert.equal(tightUpward.showFooter, false);
	assert.ok(190 - 4 - tightUpward.maxHeight >= 77, 'Must not overlap .app-header');

	const tightDownward = computeComboboxPlacement({
		anchorRect: { top: 96, bottom: 144 },
		viewportWidth: 375,
		viewportHeight: 360,
		headerRect: { top: 0, bottom: 77, height: 77 },
		bottomBarRect: { top: 236, bottom: 360, height: 124 },
		menuGap: 4
	});
	assert.equal(tightDownward.openUpward, false);
	assert.equal(tightDownward.maxHeight, 80);
	assert.ok(tightDownward.maxHeight < 96, 'Must not enforce a 96px downward floor');
	assert.equal(tightDownward.showFooter, false);
	assert.ok(
		144 + 4 + tightDownward.maxHeight <= 236,
		'Must not overlap #volunteer-form-action-bar'
	);

	// 4. iOS Safari visualViewport keyboard shrink (height: 350) and offsetTop pan
	const iosKeyboardNoPan = computeComboboxPlacement({
		anchorRect: { top: 250, bottom: 298 },
		viewportWidth: 375,
		viewportHeight: 667,
		visualViewport: { width: 375, height: 350, offsetTop: 0, offsetLeft: 0 },
		headerRect: { top: 0, bottom: 77, height: 77 },
		bottomBarRect: { top: 605, bottom: 667, height: 62 },
		menuGap: 4
	});
	assert.equal(iosKeyboardNoPan.openUpward, true);
	assert.equal(iosKeyboardNoPan.maxHeight, 161);
	assert.ok(250 - 4 - iosKeyboardNoPan.maxHeight >= 77);
	assert.ok(250 - 4 <= 350);

	const iosKeyboardPanned = computeComboboxPlacement({
		anchorRect: { top: 430, bottom: 478 },
		viewportWidth: 375,
		viewportHeight: 667,
		visualViewport: { width: 375, height: 350, offsetTop: 180, offsetLeft: 0 },
		headerRect: { top: 0, bottom: 77, height: 77 },
		bottomBarRect: { top: 605, bottom: 667, height: 62 },
		menuGap: 4
	});
	assert.equal(iosKeyboardPanned.openUpward, true);
	assert.equal(iosKeyboardPanned.maxHeight, 224);
	const pannedListboxTop = 430 - 4 - iosKeyboardPanned.maxHeight;
	const pannedListboxBottom = 430 - 4;
	assert.ok(pannedListboxTop >= 180, 'Upward listbox must stay inside panned visualViewport top');
	assert.ok(pannedListboxBottom <= 530, 'Upward listbox must stay above iOS keyboard');

	// Partial header intersection when visualViewport.offsetTop < headerRect.bottom
	const partialHeaderBounds = getComboboxViewportBounds({
		viewportWidth: 375,
		viewportHeight: 667,
		visualViewport: { width: 375, height: 350, offsetTop: 30, offsetLeft: 0 },
		headerRect: { top: 0, bottom: 73, height: 73 }
	});
	assert.equal(partialHeaderBounds.unobstructedTop, 73);
	assert.equal(partialHeaderBounds.viewportBottom, 380);

	// 5. measureComboboxPlacement + observeComboboxViewport wire DOM selectors and window + visualViewport events
	const mockHeader = { getBoundingClientRect: () => ({ top: 0, bottom: 73, height: 73 }) };
	const mockActionBar = { getBoundingClientRect: () => ({ top: 298, bottom: 360, height: 62 }) };
	const winListeners = new Map();
	const vvListeners = new Map();
	const mockWindow = {
		innerWidth: 375,
		innerHeight: 360,
		document: {
			querySelector(selector) {
				if (selector === '.app-header') return mockHeader;
				if (selector === '#volunteer-form-action-bar') return mockActionBar;
				return null;
			}
		},
		visualViewport: {
			width: 375,
			height: 360,
			offsetTop: 0,
			offsetLeft: 0,
			addEventListener(type, fn) {
				vvListeners.set(type, fn);
			},
			removeEventListener(type, fn) {
				if (vvListeners.get(type) === fn) vvListeners.delete(type);
			}
		},
		addEventListener(type, fn) {
			winListeners.set(type, fn);
		},
		removeEventListener(type, fn) {
			if (winListeners.get(type) === fn) winListeners.delete(type);
		}
	};
	const measured = measureComboboxPlacement(
		{
			ownerDocument: /** @type {any} */ (mockWindow.document),
			getBoundingClientRect: () => ({ top: 240, bottom: 288 })
		},
		{ targetWindow: /** @type {any} */ (mockWindow), menuGap: 4 }
	);
	assert.equal(measured.openUpward, true);
	assert.equal(measured.maxHeight, 155);
	assert.equal(measured.showFooter, false);

	let updates = 0;
	const stopObserving = observeComboboxViewport(() => {
		updates += 1;
	}, /** @type {any} */ (mockWindow));
	assert.equal(winListeners.size, 2);
	assert.equal(vvListeners.size, 2);
	winListeners.get('resize')();
	winListeners.get('scroll')();
	vvListeners.get('resize')();
	vvListeners.get('scroll')();
	assert.equal(updates, 4);
	stopObserving();
	assert.equal(winListeners.size, 0);
	assert.equal(vvListeners.size, 0);
});

test('HostOrganizationSelector names its listbox, excludes options from Tab order, gates aria-controls, and keeps status outside role="listbox"', () => {
	const hostMarkup = readFileSync(
		'src/lib/components/groups/HostOrganizationSelector.svelte',
		'utf8'
	);

	assert.match(hostMarkup, /<label[^>]*\bid="\{inputId\}-label"[^>]*\bfor=\{inputId\}/);
	assert.match(hostMarkup, /aria-expanded=\{comboboxAria\.ariaExpanded\}/);
	assert.match(hostMarkup, /aria-controls=\{comboboxAria\.ariaControls\}/);
	assert.match(hostMarkup, /\{#if comboboxAria\.isListboxOpen\}/);
	assert.match(
		hostMarkup,
		/<div[\s\S]*?\bid=\{listboxId\}[\s\S]*?\brole="listbox"[\s\S]*?\baria-labelledby="\{inputId\}-label"/
	);
	assert.match(hostMarkup, /role="option"[\s\S]*?tabindex="-1"/);
	assert.doesNotMatch(
		hostMarkup,
		/<button[^>]*tabindex="-1"[^>]*aria-label="(?:Clear search query|Toggle organization directory)"/
	);
	assert.match(hostMarkup, /onfocusout=\{handleComboboxFocusOut\}/);
	assert.match(hostMarkup, /event\.key === 'Tab'/);

	// Extract the <div id={listboxId} role="listbox"> block and verify no non-option divs live inside it
	const listboxStart = hostMarkup.indexOf('role="listbox"');
	const eachCloseIdx = hostMarkup.indexOf('{/each}', listboxStart);
	const listboxCloseIdx = hostMarkup.indexOf('</div>', eachCloseIdx);
	const listboxBody = hostMarkup.slice(listboxStart, listboxCloseIdx);
	assert.ok(!listboxBody.includes('No organizations match'), 'Empty state must not sit in listbox');
	assert.ok(!listboxBody.includes('hostMatchCountMessage'), 'Match count must not sit in listbox');
	assert.ok(!listboxBody.includes('role="status"'), 'Status region must be outside listbox');
	assert.match(hostMarkup.slice(listboxCloseIdx), /role="status"[\s\S]*?aria-live="polite"/);
	assert.match(hostMarkup, /\{#if showListboxFooter\}/);
	assert.match(hostMarkup, /z-\[65\]/);

	const checkoutMarkup = readFileSync('src/routes/merch/checkout/+page.svelte', 'utf8');
	assert.match(checkoutMarkup, /<Combobox\.Content[\s\S]*?z-\[65\]/);
	assert.match(checkoutMarkup, /positioning=\{stateComboboxPositioning\}/);
});

test('restoreControlFocus focuses requested control and falls back to enabled sibling or position select at boundaries', async () => {
	let focusedId = '';
	const makeControl = (id, disabled = false) => ({
		id,
		disabled,
		focus() {
			focusedId = id;
		}
	});

	const controls = new Map();
	const mockRoot = {
		querySelector(selector) {
			const match = selector.match(/^\[data-focus-key="(.+)"\]$/);
			if (!match) return null;
			return controls.get(match[1]) || null;
		}
	};

	let waited = false;
	const wait = async () => {
		waited = true;
	};

	// 1. Direct focus when requested control is enabled
	controls.set('item-1-up', makeControl('up', false));
	controls.set('item-1-down', makeControl('down', false));
	controls.set('item-1-pos', makeControl('pos', false));
	await restoreControlFocus('item-1-up', { wait, root: mockRoot });
	assert.equal(waited, true);
	assert.equal(focusedId, 'up');

	// 2. Top boundary: -up becomes disabled -> falls back to enabled -down
	controls.set('item-1-up', makeControl('up', true));
	controls.set('item-1-down', makeControl('down', false));
	focusedId = '';
	await restoreControlFocus('item-1-up', { root: mockRoot });
	assert.equal(focusedId, 'down');

	// 3. Bottom boundary: -down becomes disabled -> falls back to enabled -up
	controls.set('item-1-up', makeControl('up', false));
	controls.set('item-1-down', makeControl('down', true));
	focusedId = '';
	await restoreControlFocus('item-1-down', { root: mockRoot });
	assert.equal(focusedId, 'up');

	// 4. Both step buttons disabled -> falls back to enabled -pos select
	controls.set('item-1-up', makeControl('up', true));
	controls.set('item-1-down', makeControl('down', true));
	controls.set('item-1-pos', makeControl('pos', false));
	focusedId = '';
	await restoreControlFocus('item-1-up', { root: mockRoot });
	assert.equal(focusedId, 'pos');

	// 5. All controls disabled -> does not focus a disabled element
	controls.set('item-1-pos', makeControl('pos', true));
	focusedId = '';
	const result = await restoreControlFocus('item-1-up', { root: mockRoot });
	assert.equal(result, null);
	assert.equal(focusedId, '');
});

test('group editors adopt PositionAssignmentBar, palette Insert position, keyed menu rows, and email canvas focus rings', () => {
	const positionBarMarkup = readFileSync(
		'src/lib/components/ui/PositionAssignmentBar.svelte',
		'utf8'
	);
	const emailCanvasMarkup = readFileSync(
		'src/lib/components/groups/GroupEmailCanvas.svelte',
		'utf8'
	);
	const siteEditorMarkup = readFileSync(
		'src/lib/components/groups/GroupSiteBlockEditor.svelte',
		'utf8'
	);
	const presenceMarkup = readFileSync(
		'src/routes/groups/[slug]/manage/presence/+page.svelte',
		'utf8'
	);

	assert.match(positionBarMarkup, /minIndex\s*=\s*0/);
	assert.match(emailCanvasMarkup, /Insert position/);
	assert.match(emailCanvasMarkup, /focus-visible:ring-4\b/);
	assert.match(emailCanvasMarkup, /focus-visible:ring-inset\b/);
	assert.match(emailCanvasMarkup, /focus-visible:outline-2\b/);
	assert.match(emailCanvasMarkup, /focus-visible:-outline-offset-2\b/);
	assert.doesNotMatch(emailCanvasMarkup, /Add or drop at top/);
	assert.match(emailCanvasMarkup, /<PositionAssignmentBar/);
	assert.match(siteEditorMarkup, /Insert position/);
	assert.match(siteEditorMarkup, /minIndex=\{1\}/);
	assert.doesNotMatch(siteEditorMarkup, /precise drag placement is desktop-only/i);
	assert.doesNotMatch(siteEditorMarkup, /Drag to choose exactly where it goes/i);
	assert.match(presenceMarkup, /\{#each navigationItems as item, index \(item\.id\)\}/);
	assert.match(presenceMarkup, /<PositionAssignmentBar[\s\S]*?minIndex=\{1\}/);
});
