import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { compile, parse } from 'svelte/compiler';
import { build as buildVite } from 'vite';
import { BIKE_VIBE_STYLE_ID, STATE_MASCOT_STYLE_ID } from '../ai/artworkStudio.js';

const repoRoot = path.resolve(import.meta.dirname, '../../..');
const componentUrl = new URL('../components/groups/GroupSocialManager.svelte', import.meta.url);
const artworkStyleFieldsUrl = new URL(
	'../components/ai/ArtworkStyleFields.svelte',
	import.meta.url
);
const source = fs.readFileSync(componentUrl, 'utf8');
const artworkStyleFieldsSource = fs.readFileSync(artworkStyleFieldsUrl, 'utf8');
const ast = parse(source, { modern: true });
const artworkAst = parse(artworkStyleFieldsSource, { modern: true });

function selectorText(rule) {
	return source.slice(rule.prelude.start, rule.prelude.end).trim();
}

function declarationsMap(rule) {
	const map = new Map();
	for (const child of rule.block?.children ?? []) {
		if (child.type === 'Declaration') {
			map.set(child.property.trim(), child.value.trim());
		}
	}
	return map;
}

function findTopLevelRules(targetSelector) {
	return (ast.css?.children ?? []).filter(
		(node) => node.type === 'Rule' && selectorText(node) === targetSelector
	);
}

function findMediaRules(mediaQuerySubstring, targetSelector) {
	const matches = [];
	for (const node of ast.css?.children ?? []) {
		if (
			node.type === 'Atrule' &&
			node.name === 'media' &&
			node.prelude.includes(mediaQuerySubstring)
		) {
			for (const child of node.block?.children ?? []) {
				if (child.type === 'Rule' && selectorText(child) === targetSelector) {
					matches.push(child);
				}
			}
		}
	}
	return matches;
}

function parseMinHeightPx(value) {
	if (!value) return 0;
	const pxMatch = value.match(/^(\d+(?:\.\d+)?)px$/);
	if (pxMatch) return Number(pxMatch[1]);
	const remMatch = value.match(/^(\d+(?:\.\d+)?)rem$/);
	if (remMatch) return Number(remMatch[1]) * 16;
	return 0;
}

function walkTemplate(node, visitor) {
	if (!node || typeof node !== 'object') return;
	visitor(node);
	for (const value of Object.values(node)) {
		if (Array.isArray(value)) {
			for (const entry of value) walkTemplate(entry, visitor);
		} else if (value && typeof value === 'object' && typeof value.type === 'string') {
			walkTemplate(value, visitor);
		}
	}
}

function getStaticClassValue(element) {
	const attr = element.attributes?.find(
		(entry) => entry.type === 'Attribute' && entry.name === 'class'
	);
	if (!attr || !Array.isArray(attr.value)) return '';
	return attr.value
		.filter((part) => part.type === 'Text')
		.map((part) => part.data)
		.join(' ');
}

test('GroupSocialManager compiles cleanly for client and server targets', () => {
	const serverCompiled = compile(source, {
		filename: 'GroupSocialManager.svelte',
		generate: 'server'
	});
	const clientCompiled = compile(source, {
		filename: 'GroupSocialManager.svelte',
		generate: 'client'
	});
	assert.ok(serverCompiled.js.code.length > 0);
	assert.ok(clientCompiled.js.code.length > 0);
});

test('mobile preview replaces the composer form below 1024px and restores cleanly', () => {
	assert.match(
		source,
		/const\s+mobilePreviewOpenEffective\s*=\s*\$derived\.by\(\s*\(\)\s*=>\s*mobilePreviewOpen\s*&&\s*composerPreviewHasImage\s*\)/
	);
	assert.match(source, /if\s*\(!composerPreviewHasImage\s*&&\s*mobilePreviewOpen\)/);

	/** @type {any} */
	let composerFormElement = null;
	/** @type {any} */
	let composerPreviewElement = null;
	walkTemplate(ast.fragment, (node) => {
		if (node.type === 'RegularElement' && getStaticClassValue(node) === 'composer-form') {
			composerFormElement = node;
		}
		if (node.type === 'RegularElement' && getStaticClassValue(node) === 'composer-preview') {
			composerPreviewElement = node;
		}
	});

	assert.ok(composerFormElement, 'expected .composer-form element');
	const mobileHiddenDirective = composerFormElement.attributes.find(
		(attr) => attr.type === 'ClassDirective' && attr.name === 'composer-form--mobile-hidden'
	);
	assert.ok(mobileHiddenDirective, 'expected class:composer-form--mobile-hidden on .composer-form');
	assert.equal(
		source.slice(mobileHiddenDirective.expression.start, mobileHiddenDirective.expression.end),
		'mobilePreviewOpenEffective'
	);

	assert.ok(composerPreviewElement, 'expected .composer-preview element');
	const mobileOpenDirective = composerPreviewElement.attributes.find(
		(attr) => attr.type === 'ClassDirective' && attr.name === 'composer-preview--mobile-open'
	);
	assert.ok(
		mobileOpenDirective,
		'expected class:composer-preview--mobile-open on .composer-preview'
	);
	assert.equal(
		source.slice(mobileOpenDirective.expression.start, mobileOpenDirective.expression.end),
		'mobilePreviewOpenEffective'
	);

	const mobileHiddenRules = findMediaRules('max-width: 1023px', '.composer-form--mobile-hidden');
	assert.equal(mobileHiddenRules.length, 1);
	assert.equal(declarationsMap(mobileHiddenRules[0]).get('display'), 'none');
	assert.equal(
		findTopLevelRules('.composer-form--mobile-hidden').length,
		0,
		'.composer-form--mobile-hidden must not hide .composer-form at >= 1024px'
	);

	const desktopHiddenRules = findMediaRules('min-width: 1024px', '.composer-form--hidden');
	assert.equal(desktopHiddenRules.length, 1);
	assert.equal(declarationsMap(desktopHiddenRules[0]).get('display'), 'none');

	const mobileOpenRules = findMediaRules('max-width: 1023px', '.composer-preview--mobile-open');
	assert.equal(mobileOpenRules.length, 1);
	const mobileOpenDecls = declarationsMap(mobileOpenRules[0]);
	assert.equal(mobileOpenDecls.get('display'), 'flex');
	assert.equal(mobileOpenDecls.get('width'), '100%');
	assert.ok(
		mobileOpenDecls.get('flex')?.startsWith('1'),
		'expected mobile preview to flex-fill body'
	);

	const showPreviewBtnRules = findTopLevelRules('.composer-mobile-preview-toggle');
	assert.equal(showPreviewBtnRules.length, 1);
	assert.ok(
		parseMinHeightPx(declarationsMap(showPreviewBtnRules[0]).get('min-height')) >= 44,
		'expected .composer-mobile-preview-toggle min-height >= 44px'
	);

	const backToEditorBtnRules = findTopLevelRules('.composer-preview-toggle--mobile');
	assert.equal(backToEditorBtnRules.length, 1);
	assert.ok(
		parseMinHeightPx(declarationsMap(backToEditorBtnRules[0]).get('min-height')) >= 44,
		'expected .composer-preview-toggle--mobile min-height >= 44px'
	);

	const baseToggleRule = findTopLevelRules('.composer-preview-toggle')[0];
	const mobileDesktopHideRule = findMediaRules(
		'max-width: 1023px',
		'.composer-preview-toggle--desktop'
	)[0];
	assert.ok(
		baseToggleRule.end < mobileDesktopHideRule.start,
		'expected .composer-preview-toggle base rule before @media (max-width: 1023px) override'
	);
});

test('AI settings row wraps without hidden scrollbars and enforces 44px touch targets', () => {
	const rowRules = findTopLevelRules('.ai-settings-row');
	assert.equal(rowRules.length, 1);
	const rowDecls = declarationsMap(rowRules[0]);
	assert.equal(rowDecls.get('display'), 'flex');
	assert.equal(rowDecls.get('flex-wrap'), 'wrap');
	assert.equal(rowDecls.has('overflow-x'), false);
	assert.equal(rowDecls.has('scrollbar-width'), false);
	assert.equal(rowDecls.has('-ms-overflow-style'), false);
	assert.equal(findTopLevelRules('.ai-settings-row::-webkit-scrollbar').length, 0);

	const selectRules = findTopLevelRules('.ai-setting__select');
	assert.equal(selectRules.length, 1);
	const selectDecls = declarationsMap(selectRules[0]);
	assert.notEqual(selectDecls.get('width'), 'max-content');
	assert.equal(selectDecls.get('width'), '100%');
	assert.equal(selectDecls.get('max-width'), '100%');
	assert.equal(selectDecls.get('min-width'), '0');
	assert.ok(
		parseMinHeightPx(selectDecls.get('min-height')) >= 44,
		'expected .ai-setting__select min-height >= 44px'
	);

	const modelBtnRules = findTopLevelRules('.ai-model-toggle__btn');
	assert.equal(modelBtnRules.length, 1);
	assert.ok(
		parseMinHeightPx(declarationsMap(modelBtnRules[0]).get('min-height')) >= 44,
		'expected .ai-model-toggle__btn min-height >= 44px'
	);

	const switchRules = findTopLevelRules('.ai-switch');
	assert.equal(switchRules.length, 1);
	assert.ok(
		parseMinHeightPx(declarationsMap(switchRules[0]).get('min-height')) >= 44,
		'expected .ai-switch min-height >= 44px'
	);

	assert.match(
		source,
		/\{#if\s+!isComposerStoryTarget\(\)\}\s*<div class="ai-setting ai-setting--switch">/
	);
});

test('week calendar renders lg:hidden day cards without slicing posts and hides wide table below lg', () => {
	/** @type {any} */
	let weekIfBranch = null;
	walkTemplate(ast.fragment, (node) => {
		if (
			node.type === 'IfBlock' &&
			source.slice(node.test.start, node.test.end).trim() === "calendarView === 'week'"
		) {
			weekIfBranch = node.consequent;
		}
	});

	assert.ok(weekIfBranch, "expected {:else if calendarView === 'week'} branch");
	const weekMarkup = source.slice(weekIfBranch.start, weekIfBranch.end);

	const topDivs = weekIfBranch.nodes.filter((node) => node.type === 'RegularElement');
	assert.equal(
		topDivs.length,
		2,
		'expected mobile card list and desktop table wrapper in week view'
	);

	const mobileClasses = getStaticClassValue(topDivs[0]).split(/\s+/);
	assert.ok(mobileClasses.includes('lg:hidden'), 'expected lg:hidden on mobile week agenda');

	const desktopClasses = getStaticClassValue(topDivs[1]).split(/\s+/);
	assert.ok(desktopClasses.includes('hidden'), 'expected hidden on desktop week table wrapper');
	assert.ok(
		desktopClasses.includes('overflow-x-auto'),
		'expected overflow-x-auto on desktop week table wrapper'
	);
	assert.ok(desktopClasses.includes('lg:block'), 'expected lg:block on desktop week table wrapper');

	const mobileMarkup = source.slice(topDivs[0].start, topDivs[0].end);
	assert.match(mobileMarkup, /\{#each\s+weekDays\s+as\s+day/);
	assert.match(mobileMarkup, /\{#each\s+day\.posts\s+as\s+post\}/);
	assert.doesNotMatch(mobileMarkup, /day\.posts\.slice/);
	assert.match(mobileMarkup, /handleCalendarSlotClick\(day\.date,\s*9\)/);
	assert.match(mobileMarkup, /handleCalendarPostClick\(post\)/);
	assert.match(weekMarkup, /<table class="table min-w-\[1100px\]">/);
});

test('inline comment Reply opens textarea without automatic ai-reply requests and keeps Send Reply independent of AI', () => {
	const openInlineReplyMatch = source.match(
		/function\s+openInlineReply\s*\([^)]*\)\s*\{([\s\S]*?)\}/
	);
	assert.ok(openInlineReplyMatch, 'expected openInlineReply function');
	const openInlineReplyBody = openInlineReplyMatch[1];
	assert.match(openInlineReplyBody, /activeReplyCommentId\s*=\s*comment\.id/);
	assert.doesNotMatch(
		openInlineReplyBody,
		/generateReplyDraft|ai-reply/,
		'openInlineReply must not trigger automatic AI reply generation'
	);

	assert.match(
		source,
		/class="ai-reply-btn"[\s\S]*?onclick=\{\(\)\s*=>\s*generateReplyDraft\(comment\)\}/,
		'AI Reply button must remain the explicit trigger for generateReplyDraft'
	);
	assert.match(
		source,
		/window\.confirm\(\s*['"]Replace your current reply draft with the AI suggestion\?['"]\s*\)/
	);
	assert.match(
		source,
		/class="send-reply-btn"[\s\S]*?onclick=\{\(\)\s*=>\s*sendReply\(comment\.id\)\}/
	);
});

test('Schedule Content places core post fields above a collapsed Draft with AI disclosure and omits stacked ArtworkStudioModal', () => {
	assert.match(source, /let\s+aiDraftOpen\s*=\s*\$state\(false\)/);
	assert.equal(source.includes('ArtworkStudioModal'), false);
	assert.equal(source.includes('Create cover art'), false);
	assert.equal(source.includes('openSocialArtworkStudio'), false);
	assert.equal(source.includes('composer-dialog--studio-open'), false);

	/** @type {any} */
	let composerFormElement = null;
	walkTemplate(ast.fragment, (node) => {
		if (node.type === 'RegularElement' && getStaticClassValue(node) === 'composer-form') {
			composerFormElement = node;
		}
	});
	assert.ok(composerFormElement, 'expected .composer-form element');
	const formMarkup = source.slice(composerFormElement.start, composerFormElement.end);

	const postTypeIdx = formMarkup.indexOf('>Post Type<');
	const publishToIdx = formMarkup.indexOf('>Publish To<');
	const captionIdx = formMarkup.indexOf('>Caption<');
	const mediaIdx = formMarkup.indexOf('>Media<');
	const scheduleTimeIdx = formMarkup.indexOf('Schedule Time');
	const aiDisclosureIdx = formMarkup.indexOf('<details class="ai-draft-disclosure"');
	const draftWithAiIdx = formMarkup.indexOf('>Draft with AI<');
	const aiPanelIdx = formMarkup.indexOf('<section class="ai-draft-panel"');

	assert.ok(postTypeIdx > -1, 'expected Post Type field');
	assert.ok(publishToIdx > postTypeIdx, 'expected Publish To after Post Type');
	assert.ok(captionIdx > publishToIdx, 'expected Caption after Publish To');
	assert.ok(mediaIdx > captionIdx, 'expected Media after Caption');
	assert.ok(scheduleTimeIdx > mediaIdx, 'expected Schedule Time after Media');
	assert.ok(
		aiDisclosureIdx > scheduleTimeIdx,
		'expected collapsed AI disclosure after core post fields'
	);
	assert.ok(draftWithAiIdx > aiDisclosureIdx, 'expected Draft with AI summary inside disclosure');
	assert.ok(aiPanelIdx > draftWithAiIdx, 'expected ai-draft-panel inside Draft with AI disclosure');

	const disclosureRules = findTopLevelRules('.ai-draft-disclosure');
	assert.equal(disclosureRules.length, 1);
	assert.equal(declarationsMap(disclosureRules[0]).has('border-radius'), false);

	const summaryRules = findTopLevelRules('.ai-draft-disclosure__summary');
	assert.equal(summaryRules.length, 1);
	assert.ok(
		parseMinHeightPx(declarationsMap(summaryRules[0]).get('min-height')) >= 44,
		'expected .ai-draft-disclosure__summary min-height >= 44px'
	);

	const panelRules = findTopLevelRules('.ai-draft-panel');
	assert.equal(panelRules.length, 1);
	assert.equal(declarationsMap(panelRules[0]).has('border-radius'), false);
});

test('Month, Week, and Day calendar views render zero Open slot labels while keeping + and Add slot buttons', () => {
	assert.equal(
		source.includes('Open slot'),
		false,
		'GroupSocialManager must not render Open slot labels in any calendar view'
	);
	assert.match(
		source,
		/<span aria-hidden="true">\+<\/span><span class="sr-only"\s*>Schedule a post on \{day\.date\.toLocaleDateString\(\)\}<\/span\s*>/
	);
	assert.match(
		source,
		/Add<span class="sr-only"\s*>, schedule a post on \{day\.date\.toLocaleDateString\(\)\}<\/span\s*>/
	);
	assert.match(
		source,
		/Add<span class="sr-only"\s*>, schedule a post at \{formatHourLabel\(row\.hour\)\} on \{slot\.day\.date\.toLocaleDateString\(\)\}<\/span\s*>/
	);
	assert.match(
		source,
		/Add<span class="sr-only"\s*>, schedule a post at \{formatHourLabel\(slot\.hour\)\} on \{calendarReference\.toLocaleDateString\(\)\}<\/span\s*>/
	);
});

test('Schedule Time SVG icon is scoped globally inside input wrap and coarse-pointer 2.75rem targets cover Social Studio and ArtworkStyleFields', () => {
	assert.equal(
		findTopLevelRules('.schedule-row__icon').length,
		0,
		'unscoped .schedule-row__icon fails to match IconCalendar child <svg>'
	);

	const scopedIconRules = findTopLevelRules(
		'.schedule-row__input-wrap :global(svg.schedule-row__icon)'
	);
	assert.equal(scopedIconRules.length, 1);
	const iconDecls = declarationsMap(scopedIconRules[0]);
	assert.equal(iconDecls.get('position'), 'absolute');
	assert.equal(iconDecls.get('left'), '0.625rem');
	assert.equal(iconDecls.get('top'), '50%');
	assert.equal(iconDecls.get('transform'), 'translateY(-50%)');
	assert.equal(iconDecls.get('pointer-events'), 'none');

	const scheduleInputRules = findTopLevelRules('.schedule-row__input');
	assert.equal(scheduleInputRules.length, 1);
	assert.equal(declarationsMap(scheduleInputRules[0]).get('padding-left'), '2.125rem');
	assert.match(
		source,
		/<div class="schedule-row__input-wrap">\s*<IconCalendar class="schedule-row__icon h-4 w-4" aria-hidden="true"\s*\/>/
	);

	const coarseRules = [];
	for (const node of ast.css?.children ?? []) {
		if (
			node.type === 'Atrule' &&
			node.name === 'media' &&
			node.prelude.includes('pointer: coarse')
		) {
			for (const child of node.block?.children ?? []) {
				if (child.type === 'Rule') {
					coarseRules.push({
						selectors: selectorText(child)
							.split(',')
							.map((sel) => sel.trim()),
						decls: declarationsMap(child)
					});
				}
			}
		}
	}

	const required44SquareSelectors = [
		'.social-segmented-btn',
		'.social-date-nav-btn',
		'.social-slot-add-btn',
		'.social-calendar-post-btn',
		'.social-upcoming-caption-btn',
		'.composer-close-btn',
		'.platform-chip',
		'.composer-preview-toggle',
		'.composer-btn',
		'.ai-draft-panel__clear-btn',
		'.ai-generated-history__preview',
		'.ai-generated-history__btn',
		'.ai-generated-history__icon-btn',
		'.ai-model-toggle__btn',
		'.pagination-btn',
		'.sync-btn',
		'.permalink-link',
		'.comment-reply-trigger',
		'.ai-reply-btn',
		'.send-reply-btn',
		'.media-thumb__remove'
	];

	for (const requiredSelector of required44SquareSelectors) {
		const matched = coarseRules.find((entry) => entry.selectors.includes(requiredSelector));
		assert.ok(matched, `expected @media (pointer: coarse) rule for ${requiredSelector}`);
		assert.ok(
			parseMinHeightPx(matched.decls.get('min-width')) >= 44,
			`expected ${requiredSelector} coarse min-width >= 44px`
		);
		assert.ok(
			parseMinHeightPx(matched.decls.get('min-height')) >= 44,
			`expected ${requiredSelector} coarse min-height >= 44px`
		);
	}

	const removeCoarseRule = coarseRules.find((entry) =>
		entry.selectors.includes('.media-thumb__remove')
	);
	assert.ok(removeCoarseRule);
	assert.equal(removeCoarseRule.decls.get('top'), '0');
	assert.equal(removeCoarseRule.decls.get('right'), '0');

	const inputCoarseRule = coarseRules.find((entry) => entry.selectors.includes('.composer-input'));
	assert.ok(inputCoarseRule);
	assert.ok(
		parseMinHeightPx(inputCoarseRule.decls.get('min-height')) >= 44,
		'expected .composer-input coarse min-height >= 44px'
	);

	// Verify ArtworkStyleFields preserves fine-pointer 0.7rem while enforcing coarse-pointer 2.75rem and max-width: 100%
	/** @type {any[]} */
	const artworkTopRules = (artworkAst.css?.children ?? []).filter(
		(node) =>
			node.type === 'Rule' &&
			artworkStyleFieldsSource.slice(node.prelude.start, node.prelude.end).trim() ===
				'.artwork-compact-select'
	);
	assert.equal(artworkTopRules.length, 1);
	const artworkBaseDecls = declarationsMap(artworkTopRules[0]);
	assert.equal(artworkBaseDecls.get('font-size'), '0.7rem');
	assert.equal(artworkBaseDecls.has('min-height'), false);

	/** @type {any[]} */
	const artworkCoarseRules = [];
	for (const node of artworkAst.css?.children ?? []) {
		if (
			node.type === 'Atrule' &&
			node.name === 'media' &&
			node.prelude.includes('pointer: coarse')
		) {
			for (const child of node.block?.children ?? []) {
				if (
					child.type === 'Rule' &&
					artworkStyleFieldsSource.slice(child.prelude.start, child.prelude.end).trim() ===
						'.artwork-compact-select'
				) {
					artworkCoarseRules.push(child);
				}
			}
		}
	}
	assert.equal(artworkCoarseRules.length, 1);
	const artworkCoarseDecls = declarationsMap(artworkCoarseRules[0]);
	assert.equal(artworkCoarseDecls.get('min-height'), '2.75rem');
	assert.equal(artworkCoarseDecls.get('max-width'), '100%');
	assert.equal(artworkCoarseDecls.get('font-size'), 'max(16px, 1rem)');
});

/**
 * @param {import('node:test').TestContext} t
 */
async function launchBrowserOrSkip(t) {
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
		return await chromium.launch({ headless: true, args: launchArgs });
	} catch {
		/** @type {string[]} */
		const candidates = [];
		for (const baseDir of [
			process.env.PLAYWRIGHT_BROWSERS_PATH,
			path.join(os.homedir(), '.cache/ms-playwright'),
			'/opt/ms-playwright'
		]) {
			if (!baseDir || !fs.existsSync(baseDir)) continue;
			for (const entry of fs.readdirSync(baseDir).sort().reverse()) {
				if (entry.startsWith('chromium_headless_shell-')) {
					candidates.push(
						path.join(baseDir, entry, 'chrome-headless-shell-linux64/chrome-headless-shell')
					);
				} else if (entry.startsWith('chromium-')) {
					candidates.push(path.join(baseDir, entry, 'chrome-linux64/chrome'));
					candidates.push(path.join(baseDir, entry, 'chrome-linux/chrome'));
				}
			}
		}
		candidates.push(
			'/usr/bin/google-chrome',
			'/usr/bin/google-chrome-stable',
			'/usr/bin/chromium',
			'/usr/bin/chromium-browser'
		);
		const executablePath = candidates.find((candidate) => fs.existsSync(candidate));
		if (!executablePath) {
			t.skip('No Chromium or Chrome executable available for Playwright test');
			return null;
		}
		return chromium.launch({ headless: true, executablePath, args: launchArgs });
	}
}

test('Playwright verifies zero mobile overflow, stacked unclipped Upcoming actions, aligned Schedule Time SVG icon, and 44px coarse-pointer targets across 320px-375px viewports', async (t) => {
	const browser = await launchBrowserOrSkip(t);
	if (!browser) return;

	const svgPosterA =
		'data:image/svg+xml;utf8,' +
		encodeURIComponent(
			'<svg xmlns="http://www.w3.org/2000/svg" width="640" height="800" viewBox="0 0 640 800"><rect width="640" height="800" fill="#111827"/><rect x="48" y="64" width="544" height="320" fill="#facc15"/><circle cx="320" cy="540" r="110" fill="#38bdf8"/></svg>'
		);
	const svgPosterB =
		'data:image/svg+xml;utf8,' +
		encodeURIComponent(
			'<svg xmlns="http://www.w3.org/2000/svg" width="640" height="800" viewBox="0 0 640 800"><rect width="640" height="800" fill="#0f172a"/><rect x="64" y="96" width="512" height="608" fill="#22c55e"/></svg>'
		);

	const now = new Date();
	const todayTenAm = new Date(now);
	todayTenAm.setHours(10, 0, 0, 0);
	const tomorrowNoon = new Date(now.getTime() + 24 * 60 * 60 * 1000);
	tomorrowNoon.setHours(12, 15, 0, 0);
	const publishedYesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);
	publishedYesterday.setHours(14, 0, 0, 0);

	const slug = 'tempe-bicycle-action-group';
	const socialFixture = {
		group: {
			id: 'group-tbag',
			slug,
			name: 'Tempe Bicycle Action Group',
			city: 'Tempe',
			state_region: 'AZ',
			country: 'US',
			logo_url: svgPosterA
		},
		accounts: [
			{
				platform: 'facebook',
				status: 'active',
				account_name: 'Tempe Bicycle Action Group Official Community Page'
			},
			{
				platform: 'instagram',
				status: 'error',
				username: 'biketempe_community_advocacy',
				last_error:
					'Long-lived Instagram Graph API publishing token expired; reconnect professional account.'
			}
		],
		pending_connections: [
			{
				id: 'pending-ig-1',
				provider: 'instagram',
				options: [
					{
						option_id: 'ig-opt-1',
						label: 'Tempe Bicycle Action Group (@biketempe_official)',
						description: 'Linked via East Valley Safe Streets Coalition Business Portfolio'
					},
					{
						option_id: 'ig-opt-2',
						label: 'Tempe Tuesday Night Community Ride (@tempetuesdayroll)',
						description: 'Creator account connected to Tempe Bike Valet page'
					}
				]
			}
		]
	};

	const postsFixture = [
		{
			id: 'post-scheduled-1',
			status: 'scheduled',
			post_target: 'page',
			platforms: ['facebook', 'instagram'],
			caption:
				'Give 3 feet when passing! Join our Tuesday twilight safe-passing ride from Tempe Beach Park at 6:30 PM.',
			scheduled_for: todayTenAm.toISOString(),
			media: [
				{ url: svgPosterA, file_name: 'safe-passing-ride-1.png', mime_type: 'image/png' },
				{ url: svgPosterB, file_name: 'safe-passing-ride-2.png', mime_type: 'image/png' }
			]
		},
		{
			id: 'post-failed-4btn',
			status: 'failed',
			post_target: 'story',
			platforms: ['facebook', 'instagram'],
			caption:
				'Protected bike lane audit along Apache Blvd — meet at Mill Ave light rail station with reflective vests.',
			scheduled_for: tomorrowNoon.toISOString(),
			last_publish_error:
				'Instagram Graph container publish timed out after 30s; tap Retry or Post Now to republish.',
			media: [{ url: svgPosterB, file_name: 'apache-lane-audit.png', mime_type: 'image/png' }]
		},
		{
			id: 'post-published-readonly',
			status: 'published',
			post_target: 'page',
			platforms: ['facebook'],
			caption: 'Thank you to all 84 riders who rolled out for Bike to Work Day in Tempe!',
			scheduled_for: publishedYesterday.toISOString(),
			media: [{ url: svgPosterA, file_name: 'bike-to-work.png', mime_type: 'image/png' }]
		}
	];

	const libraryFixture = [
		{
			id: 'lib-1',
			post_target: 'page',
			caption: '3 feet is the law in Arizona — give riders room on every neighborhood street.',
			media: [{ url: svgPosterA, file_name: 'az-3ft-law.png', mime_type: 'image/png' }],
			usage: { usage_count: 2 }
		},
		{
			id: 'lib-2',
			post_target: 'story',
			caption: 'Light the ride: free front and rear bike light giveaway tonight!',
			media: [{ url: svgPosterB, file_name: 'light-giveaway.png', mime_type: 'image/png' }],
			usage: { usage_count: 0 }
		}
	];

	const commentsFixture = Array.from({ length: 3 }, (_, idx) => ({
		id: `comment-${idx + 1}`,
		platform: idx % 2 === 0 ? 'instagram' : 'facebook',
		author_name:
			idx === 0 ? 'tempe_corridor_safety_collective_organizer' : `East Valley Rider ${idx + 1}`,
		body: 'Where is the meetup spot for first-time riders bringing cargo bikes?',
		commented_at: new Date(now.getTime() - (idx + 1) * 3600_000).toISOString(),
		can_reply: true,
		post: {
			id: 'post-published-readonly',
			origin: 'group_social_post',
			caption: 'Tuesday twilight safe-passing community roll from Tempe Beach Park.',
			image_url: svgPosterA,
			permalink_url: 'https://3fp.org/tempe-ride-post'
		},
		replies:
			idx === 0
				? [
						{
							id: 'reply-1',
							body: 'Meet by the Tempe Beach Park amphitheater Arch — cargo bikes welcome!',
							status: 'sent',
							created_at: new Date(now.getTime() - 1800_000).toISOString()
						}
					]
				: []
	}));

	/** @type {Record<string, string>} */
	const virtualModules = {
		'$app/state': `
			export const page = {
				get url() {
					return new URL(globalThis.location?.href || 'http://127.0.0.1/groups/${slug}/manage/social');
				},
				data: {},
				state: {},
				error: null
			};
		`,
		'$app/env': `
			export const browser = true;
			export const dev = false;
			export const building = false;
		`,
		'$app/environment': `
			export const browser = true;
			export const dev = false;
			export const building = false;
		`,
		'$app/env/public': `
			export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
			export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder';
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
		`,
		'$env/static/public': `
			export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
			export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder';
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
		`,
		'$app/navigation': `
			export async function goto() {}
			export function afterNavigate() {}
			export function beforeNavigate() {}
			export function onNavigate() {}
			export function replaceState() {}
			export function pushState() {}
			export async function invalidate() {}
			export async function invalidateAll() {}
			export async function refreshAll() {}
		`,
		'$app/forms': `
			export function enhance() {
				return { destroy() {} };
			}
		`,
		'virtual:social-studio-entry': `
			import { flushSync, mount } from 'svelte';
			import '/src/app.css';
			import SocialManagePage from '/src/routes/groups/[slug]/manage/social/+page.svelte';

			const root = document.getElementById('app');
			root.innerHTML = '<div class="app-shell"><main id="main-content" class="mx-auto min-w-0 px-4 py-6"></main></div>';
			const main = root.querySelector('main');
			flushSync(() => {
				mount(SocialManagePage, {
					target: main,
					props: {
						data: window.__SOCIAL_PAGE_DATA
					}
				});
			});
			window.__SOCIAL_HARNESS_READY = true;
		`
	};

	const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'social-studio-mobile-vite-'));
	/** @type {any} */
	let buildResult;
	try {
		buildResult = await buildVite({
			root: repoRoot,
			cacheDir,
			configFile: false,
			logLevel: 'error',
			resolve: {
				alias: {
					'#lib': path.resolve(repoRoot, 'src/lib')
				}
			},
			plugins: [
				{
					name: 'social-studio-mobile-virtual',
					resolveId(id) {
						if (id in virtualModules) return `\0${id}`;
						return null;
					},
					load(id) {
						if (id.startsWith('\0')) {
							const key = id.slice(1);
							if (key in virtualModules) {
								return virtualModules[key];
							}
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
				assetsInlineLimit: 0,
				rollupOptions: {
					input: 'virtual:social-studio-entry',
					output: {
						codeSplitting: false,
						entryFileNames: 'bundle.js',
						assetFileNames: 'bundle[extname]'
					}
				}
			}
		});
	} finally {
		fs.rmSync(cacheDir, { recursive: true, force: true });
	}

	const outputs = Array.isArray(buildResult) ? buildResult[0].output : buildResult.output;
	const jsChunk = outputs.find(
		(/** @type {any} */ item) => item.type === 'chunk' && item.fileName === 'bundle.js'
	);
	const cssAssets = outputs.filter(
		(/** @type {any} */ item) => item.type === 'asset' && String(item.fileName).endsWith('.css')
	);
	assert.ok(jsChunk, 'expected compiled client bundle.js');

	let generatedCount = 0;
	const pageDataJson = JSON.stringify({
		group: socialFixture.group,
		can_manage_social: true,
		is_claimed: true,
		session_user_id: 'owner-1'
	});

	const server = http.createServer((req, res) => {
		const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
		if (reqUrl.pathname === '/bundle.js') {
			res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
			res.end(jsChunk.code);
			return;
		}
		if (reqUrl.pathname === '/bundle.css') {
			res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
			res.end(cssAssets.map((/** @type {any} */ asset) => String(asset.source)).join('\n'));
			return;
		}
		if (reqUrl.pathname === `/api/groups/${slug}/social`) {
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ data: socialFixture }));
			return;
		}
		if (reqUrl.pathname === `/api/groups/${slug}/social/posts`) {
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ data: postsFixture }));
			return;
		}
		if (reqUrl.pathname === `/api/groups/${slug}/social/library`) {
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ data: libraryFixture }));
			return;
		}
		if (reqUrl.pathname === `/api/groups/${slug}/social/comments`) {
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(
				JSON.stringify({
					data: {
						comments: commentsFixture,
						pagination: { offset: 0, limit: 20, total: 45 }
					}
				})
			);
			return;
		}
		if (reqUrl.pathname === `/api/groups/${slug}/social/comments/sync`) {
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ data: { summary: [{ platform: 'facebook', ok: true }] } }));
			return;
		}
		if (reqUrl.pathname === `/api/groups/${slug}/social/ai-caption`) {
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(
				JSON.stringify({
					data: {
						caption:
							'3 feet is the law in Arizona — roll with us Tuesday at 6:30 PM from Tempe Beach Park!',
						ai_prompt: 'Bold safe-passing cycling advocacy poster'
					}
				})
			);
			return;
		}
		if (reqUrl.pathname === '/api/ai/generate-image') {
			generatedCount += 1;
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(
				JSON.stringify({
					url: generatedCount % 2 === 1 ? svgPosterA : svgPosterB,
					file_name: `ai-generated-${generatedCount}.png`,
					mime_type: 'image/png',
					size_bytes: 2048
				})
			);
			return;
		}

		res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
		res.end(`<!doctype html>
<html lang="en" data-theme="3fp" class="dark">
	<head>
		<meta charset="utf-8" />
		<meta name="viewport" content="width=device-width, initial-scale=1" />
		<link rel="stylesheet" href="/bundle.css" />
	</head>
	<body>
		<div id="app"></div>
		<script>window.__SOCIAL_PAGE_DATA = ${pageDataJson};</script>
		<script type="module" src="/bundle.js"></script>
	</body>
</html>`);
	});

	await new Promise((resolveListen) => {
		server.listen(0, '127.0.0.1', () => resolveListen(undefined));
	});
	const address = server.address();
	const port = typeof address === 'object' && address ? address.port : 0;
	const origin = `http://127.0.0.1:${port}`;
	const screenshotDir = process.env.SOCIAL_STUDIO_SCREENSHOT_DIR || '';
	if (screenshotDir) {
		fs.mkdirSync(screenshotDir, { recursive: true });
	}

	try {
		const coarseContext = await browser.newContext({
			viewport: { width: 320, height: 568 },
			hasTouch: true,
			isMobile: true
		});
		await coarseContext.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());
		const page = await coarseContext.newPage();
		/** @type {string[]} */
		const pageErrors = [];
		page.on('pageerror', (err) => pageErrors.push(String(err?.stack || err)));
		page.on('dialog', (dialog) => {
			void dialog.accept();
		});

		await page.goto(`${origin}/groups/${slug}/manage/social`, { waitUntil: 'load' });
		await page.waitForFunction(() => Reflect.get(window, '__SOCIAL_HARNESS_READY') === true);
		await page.locator('button', { hasText: /Manage Connections|Hide Connections/ }).waitFor();

		/**
		 * @param {string} phaseLabel
		 * @param {string} [rootSelector]
		 */
		const assertZeroOverflowAndTargets = async (phaseLabel, rootSelector = '.social-manage') => {
			const audit = await page.evaluate((sel) => {
				const root = document.querySelector(sel);
				if (!root) throw new Error(`Missing container ${sel}`);
				const vw = window.innerWidth;
				const docScrollWidth = document.documentElement.scrollWidth;

				/** @param {Element} el */
				const isVisible = (el) => {
					if (el.classList.contains('sr-only')) return false;
					if (el.getAttribute('aria-hidden') === 'true') return false;
					let cur = /** @type {Element | null} */ (el);
					while (cur) {
						if (cur instanceof HTMLDialogElement && !cur.open) return false;
						if (cur instanceof HTMLDetailsElement && !cur.open && cur !== el) {
							const summary = cur.querySelector(':scope > summary');
							if (!summary || !summary.contains(el)) return false;
						}
						const st = getComputedStyle(cur);
						if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') {
							return false;
						}
						cur = cur.parentElement;
					}
					const r = el.getBoundingClientRect();
					return r.width > 0 && r.height > 0;
				};

				const overflowing = [...root.querySelectorAll('*')]
					.filter((el) => {
						if (!isVisible(el)) return false;
						if (el.closest('.overflow-x-auto')) return false;
						const r = el.getBoundingClientRect();
						return r.right > vw + 0.75 || r.left < -0.75;
					})
					.slice(0, 5)
					.map((el) => {
						const r = el.getBoundingClientRect();
						return {
							tag: el.tagName,
							cls: String(el.className || '').slice(0, 80),
							text: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40),
							left: Math.round(r.left * 10) / 10,
							right: Math.round(r.right * 10) / 10
						};
					});

				const interactiveSelector = [
					'button',
					'a[href]',
					'select',
					'summary',
					'[role="button"]',
					'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="file"])'
				].join(', ');

				const undersized = [...root.querySelectorAll(interactiveSelector)]
					.filter((el) => isVisible(el))
					.map((el) => {
						const target =
							el instanceof HTMLInputElement && el.closest('label.ai-switch')
								? /** @type {Element} */ (el.closest('label.ai-switch'))
								: el;
						const r = target.getBoundingClientRect();
						return {
							tag: target.tagName,
							cls: String(target.className || '').slice(0, 80),
							label:
								target.getAttribute('aria-label') ||
								(target.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40),
							width: Math.round(r.width * 10) / 10,
							height: Math.round(r.height * 10) / 10
						};
					})
					.filter((item) => item.width < 43.5 || item.height < 43.5);

				return { vw, docScrollWidth, overflowing, undersized };
			}, rootSelector);

			assert.ok(
				audit.docScrollWidth <= audit.vw,
				`Expected docScrollWidth <= ${audit.vw} in ${phaseLabel}, got ${audit.docScrollWidth}`
			);
			assert.deepEqual(
				audit.overflowing,
				[],
				`Unexpected horizontal overflow in ${phaseLabel}: ${JSON.stringify(audit.overflowing)}`
			);
			assert.deepEqual(
				audit.undersized,
				[],
				`Found coarse-pointer controls < 44px in ${phaseLabel}: ${JSON.stringify(audit.undersized)}`
			);
		};

		for (const vp of [
			{ width: 320, height: 568 },
			{ width: 360, height: 800 },
			{ width: 375, height: 667 }
		]) {
			await page.setViewportSize(vp);
			const vpTag = `${vp.width}x${vp.height}`;

			// 1. Ensure Connections panel (with pending options) is open
			const connToggle = page.locator('button', {
				hasText: /Manage Connections|Hide Connections/
			});
			if (((await connToggle.textContent()) || '').includes('Manage Connections')) {
				await connToggle.click();
			}
			await page.locator('button', { hasText: 'Use This' }).first().waitFor();
			await assertZeroOverflowAndTargets(`Month + Connections (${vpTag})`);

			// 2. Week & Day calendar views
			await page.locator('button.social-segmented-btn', { hasText: 'Week' }).click();
			await assertZeroOverflowAndTargets(`Week view (${vpTag})`);

			await page.locator('button.social-segmented-btn', { hasText: 'Day' }).click();
			await assertZeroOverflowAndTargets(`Day view (${vpTag})`);

			// 3. Content Library filter tabs & inline comment reply composer
			for (const filterLabel of ['Scheduled', 'Posted', 'Unused']) {
				await page.locator('button.social-segmented-btn', { hasText: filterLabel }).click();
			}
			const replyBtn = page.locator('button.comment-reply-trigger').first();
			if ((await replyBtn.count()) > 0 && (await replyBtn.isVisible())) {
				await replyBtn.click();
			}
			await page.locator('button.ai-reply-btn').first().waitFor();
			await assertZeroOverflowAndTargets(`Comments + inline reply (${vpTag})`);

			// 4. Upcoming cards: verify stacked mobile thumbnail + unclipped action buttons
			await page.locator('button.social-segmented-btn', { hasText: 'Upcoming' }).click();
			await page.locator('button', { hasText: 'Post Now' }).first().waitFor();
			await assertZeroOverflowAndTargets(`Upcoming view (${vpTag})`);

			const upcomingMetrics = await page.evaluate(() => {
				const postNowButtons = [...document.querySelectorAll('button')].filter(
					(btn) => (btn.textContent || '').trim() === 'Post Now'
				);
				return postNowButtons.map((postNowBtn) => {
					const card = postNowBtn.closest('.card');
					if (!card) throw new Error('Missing Upcoming .card ancestor');
					const cardRect = card.getBoundingClientRect();
					const thumb = card.querySelector('[role="button"]');
					const actionRow = postNowBtn.parentElement;
					const contentCol = actionRow?.parentElement;
					if (!thumb || !actionRow || !contentCol) {
						throw new Error('Missing Upcoming thumbnail or content column');
					}
					const thumbRect = thumb.getBoundingClientRect();
					const contentRect = contentCol.getBoundingClientRect();
					const buttons = [...actionRow.querySelectorAll('button')].map((btn) => {
						const r = btn.getBoundingClientRect();
						return {
							label: btn.getAttribute('aria-label') || (btn.textContent || '').trim(),
							left: r.left,
							right: r.right,
							width: r.width,
							height: r.height,
							scrollWidth: btn.scrollWidth,
							clientWidth: btn.clientWidth
						};
					});
					return {
						cardLeft: cardRect.left,
						cardRight: cardRect.right,
						stackedAboveContent: thumbRect.bottom <= contentRect.top + 1.5,
						buttons
					};
				});
			});

			assert.equal(upcomingMetrics.length, 2, 'expected scheduled and failed Upcoming cards');
			for (const cardMetric of upcomingMetrics) {
				assert.equal(
					cardMetric.stackedAboveContent,
					true,
					`expected Upcoming media preview stacked above content at ${vpTag}`
				);
				for (const btn of cardMetric.buttons) {
					assert.ok(
						btn.left >= cardMetric.cardLeft - 0.5 && btn.right <= cardMetric.cardRight + 0.5,
						`expected Upcoming action "${btn.label}" inside card [${cardMetric.cardLeft}, ${cardMetric.cardRight}] at ${vpTag}, got [${btn.left}, ${btn.right}]`
					);
					assert.ok(
						btn.width >= 43.5 && btn.height >= 43.5,
						`expected Upcoming action "${btn.label}" >= 44x44px at ${vpTag}, got ${btn.width}x${btn.height}`
					);
					if (btn.label === 'Post Now') {
						assert.ok(
							btn.scrollWidth <= btn.clientWidth + 1 && btn.width >= 72,
							`expected unclipped Post Now button at ${vpTag}, got width=${btn.width} clientWidth=${btn.clientWidth} scrollWidth=${btn.scrollWidth}`
						);
					}
				}
			}

			if (screenshotDir && (vp.width === 320 || vp.width === 375)) {
				await page.waitForTimeout(240);
				await page
					.locator('button[aria-label="Edit/Reschedule"]')
					.first()
					.evaluate((btn) => {
						btn.closest('.card')?.scrollIntoView({ block: 'center' });
					});
				await page.screenshot({
					path: path.join(screenshotDir, `social-studio-upcoming-${vpTag}.png`),
					fullPage: false
				});
			}

			// Cancel inline reply for next iteration cleanliness
			const cancelReplyBtn = page.locator('.reply-actions button', { hasText: 'Cancel' });
			if ((await cancelReplyBtn.count()) > 0 && (await cancelReplyBtn.isVisible())) {
				await cancelReplyBtn.click();
			}

			// 5. Open composer modal on scheduled post (2 media thumbnails), generate AI draft twice so Clear + 2 history items render, and test Schedule Time SVG + compact selects
			await page.locator('button[aria-label="Edit/Reschedule"]').first().click();
			await page.locator('dialog.composer-dialog[open]').waitFor();

			const aiDisclosure = page.locator('details.ai-draft-disclosure');
			if ((await aiDisclosure.getAttribute('open')) === null) {
				await aiDisclosure.locator('summary').click();
			}

			if ((await page.locator('.ai-draft-panel__clear-btn').count()) === 0) {
				await page.locator('#social-ai-style-select').selectOption('comic_house');
				await page.locator('.ai-draft-panel__textarea').fill('Promote Tuesday safe-passing ride');
				await page.locator('.ai-draft-panel__send-btn').click();
				await page.locator('.ai-draft-panel__clear-btn').waitFor();
				await page.locator('.ai-draft-panel__textarea').fill('Add vibrant sunset contrast');
				await page.locator('.ai-draft-panel__send-btn').click();
				await page.waitForFunction(
					() => document.querySelectorAll('.ai-generated-history__card').length >= 2
				);
			}

			// Check Schedule Time SVG icon positioning and .media-thumb__remove containment
			const composerMetrics = await page.evaluate(() => {
				const form = document.querySelector('.composer-form');
				const wrap = document.querySelector('.schedule-row__input-wrap');
				const svg = wrap?.querySelector('svg.schedule-row__icon');
				const input = wrap?.querySelector('input.schedule-row__input');
				if (!form || !wrap || !svg || !input) {
					throw new Error('Missing Schedule Time elements in composer');
				}
				const svgStyle = getComputedStyle(svg);
				const inputStyle = getComputedStyle(input);
				const svgRect = svg.getBoundingClientRect();
				const inputRect = input.getBoundingClientRect();

				const thumbs = [...document.querySelectorAll('.media-thumb')].map((thumb) => {
					const removeBtn = thumb.querySelector('.media-thumb__remove');
					if (!removeBtn) throw new Error('Missing .media-thumb__remove');
					const tr = thumb.getBoundingClientRect();
					const br = removeBtn.getBoundingClientRect();
					return {
						thumb: {
							left: tr.left,
							top: tr.top,
							right: tr.right,
							bottom: tr.bottom,
							width: tr.width,
							height: tr.height
						},
						remove: {
							left: br.left,
							top: br.top,
							right: br.right,
							bottom: br.bottom,
							width: br.width,
							height: br.height
						}
					};
				});

				return {
					formClientWidth: form.clientWidth,
					formScrollWidth: form.scrollWidth,
					svgPosition: svgStyle.position,
					svgAriaHidden: svg.getAttribute('aria-hidden'),
					inputPaddingLeft: parseFloat(inputStyle.paddingLeft),
					svgInsideInputHorizontally:
						svgRect.left >= inputRect.left && svgRect.right <= inputRect.left + 34,
					svgCenterDeltaY: Math.abs(
						svgRect.top + svgRect.height / 2 - (inputRect.top + inputRect.height / 2)
					),
					inputHeight: inputRect.height,
					thumbs
				};
			});

			assert.ok(
				composerMetrics.formScrollWidth <= composerMetrics.formClientWidth + 1,
				`expected zero horizontal overflow in .composer-form at ${vpTag}, got scrollWidth=${composerMetrics.formScrollWidth} clientWidth=${composerMetrics.formClientWidth}`
			);
			assert.equal(composerMetrics.svgPosition, 'absolute');
			assert.equal(composerMetrics.svgAriaHidden, 'true');
			assert.equal(composerMetrics.inputPaddingLeft, 34);
			assert.equal(
				composerMetrics.svgInsideInputHorizontally,
				true,
				`expected Schedule Time icon inside left gutter of input at ${vpTag}`
			);
			assert.ok(
				composerMetrics.svgCenterDeltaY <= 2,
				`expected Schedule Time icon vertically centered inside input at ${vpTag}, delta=${composerMetrics.svgCenterDeltaY}px`
			);
			assert.ok(
				composerMetrics.inputHeight >= 43.5,
				`expected Schedule Time input >= 44px on coarse pointer at ${vpTag}, got ${composerMetrics.inputHeight}px`
			);

			assert.ok(composerMetrics.thumbs.length >= 2, 'expected >= 2 media thumbnails');
			for (let i = 0; i < composerMetrics.thumbs.length; i++) {
				const { thumb, remove } = composerMetrics.thumbs[i];
				assert.ok(
					remove.width >= 43.5 && remove.height >= 43.5,
					`expected .media-thumb__remove >= 44x44px at ${vpTag}, got ${remove.width}x${remove.height}`
				);
				assert.ok(
					remove.top >= thumb.top - 0.5 &&
						remove.right <= thumb.right + 0.5 &&
						remove.left >= thumb.left - 0.5 &&
						remove.bottom <= thumb.bottom + 0.5,
					`expected .media-thumb__remove anchored inside 72x72 .media-thumb at ${vpTag}`
				);
				for (let j = i + 1; j < composerMetrics.thumbs.length; j++) {
					const otherRemove = composerMetrics.thumbs[j].remove;
					const overlaps =
						remove.left < otherRemove.right &&
						remove.right > otherRemove.left &&
						remove.top < otherRemove.bottom &&
						remove.bottom > otherRemove.top;
					assert.equal(overlaps, false, 'expected .media-thumb__remove buttons not to overlap');
				}
			}

			// Exercise conditional State and Bike theme compact selects in ArtworkStyleFields
			await page.locator('#social-ai-style-select').selectOption(STATE_MASCOT_STYLE_ID);
			await page.locator('#social-ai-style-state').waitFor();
			await assertZeroOverflowAndTargets(
				`Composer modal + State compact select (${vpTag})`,
				'dialog.composer-dialog[open]'
			);

			await page.locator('#social-ai-style-select').selectOption(BIKE_VIBE_STYLE_ID);
			await page.locator('#social-ai-style-bike').waitFor();
			await assertZeroOverflowAndTargets(
				`Composer modal + Bike compact select (${vpTag})`,
				'dialog.composer-dialog[open]'
			);

			if (screenshotDir && (vp.width === 320 || vp.width === 375)) {
				await page.locator('.schedule-row__input-wrap').scrollIntoViewIfNeeded();
				await page.screenshot({
					path: path.join(screenshotDir, `social-studio-schedule-time-${vpTag}.png`),
					fullPage: false
				});
				await page.locator('#social-ai-style-bike').scrollIntoViewIfNeeded();
				await page.screenshot({
					path: path.join(screenshotDir, `social-studio-composer-ai-${vpTag}.png`),
					fullPage: false
				});
			}

			await page.locator('button.composer-close-btn').click();
			await page.locator('dialog.composer-dialog').waitFor({ state: 'detached' });
		}

		assert.deepEqual(pageErrors, [], `Unexpected browser errors: ${pageErrors.join('\n')}`);
		await coarseContext.close();

		// Fine-pointer desktop check: compact 0.7rem ArtworkStyleFields select and horizontal Upcoming card preserved
		const fineContext = await browser.newContext({
			viewport: { width: 1280, height: 800 },
			hasTouch: false,
			isMobile: false
		});
		await fineContext.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());
		const finePage = await fineContext.newPage();
		await finePage.goto(`${origin}/groups/${slug}/manage/social`, { waitUntil: 'load' });
		await finePage.waitForFunction(() => Reflect.get(window, '__SOCIAL_HARNESS_READY') === true);
		await finePage.locator('button.social-segmented-btn', { hasText: 'Upcoming' }).click();
		await finePage.locator('button', { hasText: 'Post Now' }).first().waitFor();

		const desktopHorizontalCard = await finePage.evaluate(() => {
			const postNow = [...document.querySelectorAll('button')].find(
				(btn) => (btn.textContent || '').trim() === 'Post Now'
			);
			const card = postNow?.closest('.card');
			const thumb = card?.querySelector('[role="button"]');
			const content = postNow?.parentElement?.parentElement;
			if (!thumb || !content) return false;
			return thumb.getBoundingClientRect().right <= content.getBoundingClientRect().left + 1;
		});
		assert.equal(desktopHorizontalCard, true, 'expected side-by-side Upcoming card at >= sm:');

		await finePage.locator('button', { hasText: 'Schedule Content' }).click();
		await finePage.locator('details.ai-draft-disclosure summary').click();
		const fineSelectFontSize = await finePage.evaluate(() => {
			const sel = document.getElementById('social-ai-style-select');
			if (!sel) throw new Error('Missing #social-ai-style-select');
			return parseFloat(getComputedStyle(sel).fontSize);
		});
		assert.ok(
			fineSelectFontSize < 13,
			`expected fine-pointer .artwork-compact-select font-size < 13px, got ${fineSelectFontSize}px`
		);
		await fineContext.close();
	} finally {
		server.closeAllConnections?.();
		await new Promise((resolveClose) => server.close(() => resolveClose(undefined)));
		await browser.close();
	}
});

test('Playwright verifies in-place PATCH edits, repeated Draft saves, library POST, read-only publishing modal, and Cancel/Delete recovery controls', async (t) => {
	const browser = await launchBrowserOrSkip(t);
	if (!browser) return;

	const svgPoster =
		'data:image/svg+xml;utf8,' +
		encodeURIComponent(
			'<svg xmlns="http://www.w3.org/2000/svg" width="640" height="640" viewBox="0 0 640 640"><rect width="640" height="640" fill="#121316"/><rect x="48" y="48" width="544" height="544" fill="#1f1f23" stroke="#f4e600" stroke-width="12"/><text x="320" y="340" fill="#f4e600" font-size="64" font-family="sans-serif" text-anchor="middle" font-weight="bold">3 FEET PLEASE</text></svg>'
		);

	const slug = 'tempe-bicycle-action-group';
	const futureScheduled = new Date(Date.now() + 4 * 60 * 60 * 1000);
	futureScheduled.setMinutes(30, 0, 0);
	const futureScheduledIso = futureScheduled.toISOString();

	const socialFixture = {
		group: {
			id: 'group-tbag',
			slug,
			name: 'Tempe Bicycle Action Group',
			city: 'Tempe',
			state_region: 'AZ',
			country: 'US',
			logo_url: svgPoster
		},
		accounts: [
			{
				platform: 'facebook',
				status: 'active',
				account_name: 'Tempe Bicycle Action Group'
			},
			{
				platform: 'instagram',
				status: 'active',
				username: 'biketempe_official'
			}
		],
		pending_connections: []
	};

	/** @type {Array<Record<string, any>>} */
	let postsState = [
		{
			id: 'post-scheduled-1',
			status: 'scheduled',
			post_target: 'page',
			platforms: ['facebook', 'instagram'],
			caption:
				'Give 3 feet when passing! Join our Tuesday twilight safe-passing ride from Tempe Beach Park at 6:30 PM.',
			scheduled_for: futureScheduledIso,
			media: [{ url: svgPoster, file_name: 'twilight-ride.png', mime_type: 'image/png' }],
			updated_at: new Date().toISOString()
		},
		{
			id: 'post-failed-1',
			status: 'failed',
			post_target: 'story',
			platforms: ['instagram'],
			caption: 'Protected bike lane audit along Apache Blvd.',
			scheduled_for: futureScheduledIso,
			last_publish_error:
				'Instagram Graph container publish timed out after 30s. Edit, retry, or delete this post.',
			media: [{ url: svgPoster, file_name: 'apache-audit.png', mime_type: 'image/png' }],
			updated_at: new Date().toISOString()
		},
		{
			id: 'post-publishing-1',
			status: 'publishing',
			post_target: 'page',
			platforms: ['facebook'],
			caption: 'Currently publishing weekend group roll announcement.',
			scheduled_for: futureScheduledIso,
			media: [{ url: svgPoster, file_name: 'weekend-roll.png', mime_type: 'image/png' }],
			updated_at: new Date().toISOString()
		}
	];

	const libraryFixture = [
		{
			id: 'lib-template-1',
			post_target: 'page',
			caption: '3 feet is the law in Arizona — give riders room on every street.',
			media: [{ url: svgPoster, file_name: 'az-law.png', mime_type: 'image/png' }],
			usage: { usage_count: 0 }
		}
	];

	/** @type {Array<{ method: string, pathname: string, body: any }>} */
	const recordedRequests = [];
	let createdCounter = 0;

	/** @type {Record<string, string>} */
	const virtualModules = {
		'$app/state': `
			export const page = {
				get url() {
					return new URL(globalThis.location?.href || 'http://127.0.0.1/groups/${slug}/manage/social');
				},
				data: {},
				state: {},
				error: null
			};
		`,
		'$app/env':
			'export const browser = true; export const dev = false; export const building = false;',
		'$app/environment':
			'export const browser = true; export const dev = false; export const building = false;',
		'$app/env/public':
			"export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co'; export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder'; export const PUBLIC_TURNSTILE_SITE_KEY = ''; export const PUBLIC_STRIPE_PUBLISHABLE_KEY = ''; export const PUBLIC_URL_BASE = 'https://3fp.org';",
		'$env/static/public':
			"export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co'; export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder'; export const PUBLIC_TURNSTILE_SITE_KEY = ''; export const PUBLIC_STRIPE_PUBLISHABLE_KEY = ''; export const PUBLIC_URL_BASE = 'https://3fp.org';",
		'$app/navigation':
			'export async function goto() {} export function afterNavigate() {} export function beforeNavigate() {} export function onNavigate() {} export function replaceState() {} export function pushState() {} export async function invalidate() {} export async function invalidateAll() {} export async function refreshAll() {}',
		'$app/forms': 'export function enhance() { return { destroy() {} }; }',
		'virtual:social-edit-entry': `
			import { flushSync, mount } from 'svelte';
			import '/src/app.css';
			import SocialManagePage from '/src/routes/groups/[slug]/manage/social/+page.svelte';

			const root = document.getElementById('app');
			root.innerHTML = '<div class="app-shell"><main id="main-content" class="mx-auto min-w-0 px-4 py-6"></main></div>';
			const main = root.querySelector('main');
			flushSync(() => {
				mount(SocialManagePage, {
					target: main,
					props: { data: window.__SOCIAL_PAGE_DATA }
				});
			});
			window.__SOCIAL_HARNESS_READY = true;
		`
	};

	const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'social-studio-edit-vite-'));
	/** @type {any} */
	let buildResult;
	try {
		buildResult = await buildVite({
			root: repoRoot,
			cacheDir,
			configFile: false,
			logLevel: 'error',
			resolve: { alias: { '#lib': path.resolve(repoRoot, 'src/lib') } },
			plugins: [
				{
					name: 'social-studio-edit-virtual',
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
				assetsInlineLimit: 0,
				rollupOptions: {
					input: 'virtual:social-edit-entry',
					output: {
						codeSplitting: false,
						entryFileNames: 'bundle.js',
						assetFileNames: 'bundle[extname]'
					}
				}
			}
		});
	} finally {
		fs.rmSync(cacheDir, { recursive: true, force: true });
	}

	const outputs = Array.isArray(buildResult) ? buildResult[0].output : buildResult.output;
	const jsChunk = outputs.find(
		(/** @type {any} */ item) => item.type === 'chunk' && item.fileName === 'bundle.js'
	);
	const cssAssets = outputs.filter(
		(/** @type {any} */ item) => item.type === 'asset' && String(item.fileName).endsWith('.css')
	);

	const pageDataJson = JSON.stringify({
		group: socialFixture.group,
		can_manage_social: true,
		is_claimed: true,
		session_user_id: 'owner-1'
	});

	const readJsonBody = (/** @type {import('node:http').IncomingMessage} */ req) =>
		new Promise((resolveBody) => {
			let raw = '';
			req.on('data', (chunk) => {
				raw += chunk;
			});
			req.on('end', () => {
				try {
					resolveBody(raw ? JSON.parse(raw) : {});
				} catch {
					resolveBody({});
				}
			});
		});

	const server = http.createServer(async (req, res) => {
		const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
		const method = (req.method || 'GET').toUpperCase();

		if (reqUrl.pathname === '/bundle.js') {
			res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
			res.end(jsChunk.code);
			return;
		}
		if (reqUrl.pathname === '/bundle.css') {
			res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
			res.end(cssAssets.map((/** @type {any} */ asset) => String(asset.source)).join('\n'));
			return;
		}
		if (reqUrl.pathname === `/api/groups/${slug}/social`) {
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ data: socialFixture }));
			return;
		}
		if (reqUrl.pathname === `/api/groups/${slug}/social/library`) {
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ data: libraryFixture }));
			return;
		}
		if (reqUrl.pathname === `/api/groups/${slug}/social/comments`) {
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(
				JSON.stringify({ data: { comments: [], pagination: { offset: 0, limit: 20, total: 0 } } })
			);
			return;
		}
		if (reqUrl.pathname === `/api/groups/${slug}/social/comments/sync`) {
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ data: { summary: [] } }));
			return;
		}

		if (reqUrl.pathname === `/api/groups/${slug}/social/posts`) {
			if (method === 'GET') {
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ data: postsState }));
				return;
			}
			if (method === 'POST') {
				const body = /** @type {Record<string, any>} */ (await readJsonBody(req));
				recordedRequests.push({ method, pathname: reqUrl.pathname, body });
				createdCounter += 1;
				const created = {
					id: `post-new-${createdCounter}`,
					status: body.intent === 'schedule' ? 'scheduled' : 'draft',
					post_target: body.post_target || 'page',
					platforms: body.platforms || [],
					caption: body.caption || '',
					media: body.media || [],
					scheduled_for: body.scheduled_for || null,
					updated_at: new Date().toISOString()
				};
				postsState = [created, ...postsState];
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ data: created }));
				return;
			}
		}

		const cancelMatch = reqUrl.pathname.match(
			new RegExp(`^/api/groups/${slug}/social/posts/([^/]+)/cancel$`)
		);
		if (cancelMatch && method === 'POST') {
			const postId = cancelMatch[1];
			recordedRequests.push({ method, pathname: reqUrl.pathname, body: null });
			postsState = postsState.map((post) =>
				post.id === postId ? { ...post, status: 'cancelled', last_publish_error: null } : post
			);
			const updated = postsState.find((post) => post.id === postId) || null;
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ data: updated }));
			return;
		}

		const postMatch = reqUrl.pathname.match(
			new RegExp(`^/api/groups/${slug}/social/posts/([^/]+)$`)
		);
		if (postMatch) {
			const postId = postMatch[1];
			if (method === 'PATCH') {
				const body = /** @type {Record<string, any>} */ (await readJsonBody(req));
				recordedRequests.push({ method, pathname: reqUrl.pathname, body });
				postsState = postsState.map((post) =>
					post.id === postId
						? {
								...post,
								status: body.intent === 'schedule' ? 'scheduled' : 'draft',
								post_target: body.post_target || post.post_target,
								platforms: body.platforms ?? post.platforms,
								caption: body.caption ?? post.caption,
								media: body.media ?? post.media,
								scheduled_for: body.intent === 'schedule' ? body.scheduled_for : null,
								last_publish_error: null,
								updated_at: new Date().toISOString()
							}
						: post
				);
				const updated = postsState.find((post) => post.id === postId) || null;
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ data: updated }));
				return;
			}
			if (method === 'DELETE') {
				recordedRequests.push({ method, pathname: reqUrl.pathname, body: null });
				const removed = postsState.find((post) => post.id === postId) || null;
				postsState = postsState.filter((post) => post.id !== postId);
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ data: removed, deleted: true }));
				return;
			}
		}

		res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
		res.end(`<!doctype html>
<html lang="en" data-theme="3fp" class="dark">
	<head>
		<meta charset="utf-8" />
		<meta name="viewport" content="width=device-width, initial-scale=1" />
		<link rel="stylesheet" href="/bundle.css" />
	</head>
	<body>
		<div id="app"></div>
		<script>window.__SOCIAL_PAGE_DATA = ${pageDataJson};</script>
		<script type="module" src="/bundle.js"></script>
	</body>
</html>`);
	});

	await new Promise((resolveListen) => {
		server.listen(0, '127.0.0.1', () => resolveListen(undefined));
	});
	const address = server.address();
	const port = typeof address === 'object' && address ? address.port : 0;
	const origin = `http://127.0.0.1:${port}`;
	const screenshotDir = process.env.SOCIAL_STUDIO_EDIT_SCREENSHOT_DIR || '';
	if (screenshotDir) {
		fs.mkdirSync(screenshotDir, { recursive: true });
	}

	try {
		const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
		await context.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());
		const page = await context.newPage();

		await page.goto(`${origin}/groups/${slug}/manage/social`, { waitUntil: 'load' });
		await page.waitForFunction(() => Reflect.get(window, '__SOCIAL_HARNESS_READY') === true);

		// Switch to Upcoming view
		await page.locator('button.social-segmented-btn', { hasText: 'Upcoming' }).click();
		await page.locator('button[aria-label="Cancel"]').first().waitFor();

		if (screenshotDir) {
			await page.waitForTimeout(200);
			await page.screenshot({
				path: path.join(screenshotDir, 'social-upcoming-recovery.png'),
				fullPage: false
			});
		}

		// 1. Edit existing scheduled post -> opens Edit Content modal and sends PATCH
		await page.locator('button[aria-label="Edit/Reschedule"]').first().click();
		await page.locator('dialog.composer-dialog[open]').waitFor();
		assert.equal(
			(await page.locator('#social-composer-title').textContent())?.trim(),
			'Edit Content'
		);

		if (screenshotDir) {
			await page.waitForTimeout(200);
			await page.screenshot({
				path: path.join(screenshotDir, 'social-edit-content-modal.png'),
				fullPage: false
			});
		}

		await page.locator('#composer-caption').fill('Updated twilight ride caption in place!');
		await page.locator('dialog.composer-dialog button', { hasText: 'Update Schedule' }).click();
		await page.locator('dialog.composer-dialog').waitFor({ state: 'detached' });

		assert.equal(recordedRequests.length, 1);
		assert.equal(recordedRequests[0].method, 'PATCH');
		assert.equal(recordedRequests[0].pathname, `/api/groups/${slug}/social/posts/post-scheduled-1`);
		assert.equal(recordedRequests[0].body.caption, 'Updated twilight ride caption in place!');
		assert.equal(postsState.length, 3, 'editing in place must not create duplicate rows');

		// 2. Cancel scheduled post -> calls /cancel, stays visible as Cancelled with Delete button
		await page.locator('button[aria-label="Cancel"]').first().click();
		await page.locator('span', { hasText: 'Cancelled' }).first().waitFor();
		assert.equal(recordedRequests[1].method, 'POST');
		assert.equal(
			recordedRequests[1].pathname,
			`/api/groups/${slug}/social/posts/post-scheduled-1/cancel`
		);
		assert.equal(await page.locator('button[aria-label="Cancel"]').count(), 0);

		// 3. Delete failed post -> calls DELETE and removes card
		const failedCard = page.locator('.space-y-3 > .card', {
			hasText: 'Protected bike lane audit'
		});
		await failedCard.locator('button[aria-label="Delete"]').click();
		await failedCard.waitFor({ state: 'detached' });
		assert.equal(recordedRequests[2].method, 'DELETE');
		assert.equal(recordedRequests[2].pathname, `/api/groups/${slug}/social/posts/post-failed-1`);

		// 4. Opening a publishing post opens read-only details modal
		const publishingCard = page.locator('.space-y-3 > .card', {
			hasText: 'Currently publishing'
		});
		assert.equal(await publishingCard.locator('button[aria-label="Edit/Reschedule"]').count(), 0);
		await publishingCard.locator('.social-upcoming-caption-btn').click();
		await page.locator('dialog.composer-dialog[open]').waitFor();
		assert.equal(
			(await page.locator('#social-composer-title').textContent())?.trim(),
			'Publishing Post Details'
		);
		assert.equal(await page.locator('#composer-caption').isDisabled(), true);
		await page.locator('dialog.composer-dialog button', { hasText: 'Close' }).click();
		await page.locator('dialog.composer-dialog').waitFor({ state: 'detached' });

		// 5. Repeated Draft saves: first save POSTs, second save PATCHes the returned id
		await page.locator('button', { hasText: 'Schedule Content' }).click();
		await page.locator('dialog.composer-dialog[open]').waitFor();
		assert.equal(
			(await page.locator('#social-composer-title').textContent())?.trim(),
			'Schedule Content'
		);
		// Deselect Instagram so a text-only Facebook draft passes client validation
		await page
			.locator('dialog.composer-dialog button.platform-chip', { hasText: 'Instagram' })
			.click();
		await page.locator('#composer-caption').fill('First draft save');
		await page.locator('dialog.composer-dialog button', { hasText: /^Draft$/ }).click();
		await page.locator('dialog.composer-dialog button', { hasText: 'Save Draft' }).waitFor();
		assert.equal(recordedRequests[3].method, 'POST');
		assert.equal(recordedRequests[3].pathname, `/api/groups/${slug}/social/posts`);

		await page.locator('#composer-caption').fill('Second draft save in place');
		await page.locator('dialog.composer-dialog button', { hasText: 'Save Draft' }).click();
		await page.waitForFunction(() =>
			document.querySelector('.composer-feedback--success')?.textContent?.includes('Draft saved.')
		);
		// Wait briefly for the PATCH request to be recorded
		await page.waitForTimeout(100);
		assert.equal(recordedRequests[4].method, 'PATCH');
		assert.equal(recordedRequests[4].pathname, `/api/groups/${slug}/social/posts/post-new-1`);
		assert.equal(recordedRequests[4].body.caption, 'Second draft save in place');

		await page.locator('button.composer-close-btn').click();
		await page.locator('dialog.composer-dialog').waitFor({ state: 'detached' });

		// 6. Applying a Content Library template opens a NEW post (POST, not PATCH)
		await page.locator('button', { hasText: 'Use in Composer' }).first().click();
		await page.locator('dialog.composer-dialog[open]').waitFor();
		assert.equal(
			(await page.locator('#social-composer-title').textContent())?.trim(),
			'Schedule Content'
		);
		await page.locator('dialog.composer-dialog button', { hasText: /^Draft$/ }).click();
		await page.locator('dialog.composer-dialog button', { hasText: 'Save Draft' }).waitFor();
		assert.equal(recordedRequests[5].method, 'POST');
		assert.equal(recordedRequests[5].pathname, `/api/groups/${slug}/social/posts`);

		await context.close();
	} finally {
		server.closeAllConnections?.();
		await new Promise((resolveClose) => server.close(() => resolveClose(undefined)));
		await browser.close();
	}
});
