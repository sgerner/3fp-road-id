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
import { BIKE_VIBE_STYLE_ID, STATE_MASCOT_STYLE_ID } from '../ai/imageStyles.js';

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

function selectorList(rule) {
	return selectorText(rule)
		.split(',')
		.map((sel) => sel.trim())
		.filter(Boolean);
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

function mergedDeclarations(rules) {
	const map = new Map();
	for (const rule of rules) {
		for (const [prop, value] of declarationsMap(rule).entries()) {
			map.set(prop, value);
		}
	}
	return map;
}

function findTopLevelRules(targetSelector) {
	return (ast.css?.children ?? []).filter(
		(node) => node.type === 'Rule' && selectorList(node).includes(targetSelector)
	);
}

function findExactTopLevelGroupRules(expectedSelectors) {
	return (ast.css?.children ?? []).filter((node) => {
		if (node.type !== 'Rule') return false;
		const selectors = selectorList(node);
		return (
			selectors.length === expectedSelectors.length &&
			expectedSelectors.every((sel, idx) => selectors[idx] === sel)
		);
	});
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
	assert.ok(selectRules.length >= 1);
	const selectDecls = mergedDeclarations(selectRules);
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
	assert.match(mobileMarkup, /\{@render\s+calendarSlotAddButton\(\s*day\.date,\s*9/);
	assert.match(mobileMarkup, /\{@render\s+calendarPostButton\(\s*post,\s*40/);
	assert.match(
		weekMarkup,
		/<ResponsiveTableScroll label="Weekly social post schedule">[\s\S]*?<table class="table min-w-\[1100px\]" aria-label="Weekly social post schedule">/
	);
	assert.match(weekMarkup, /<th scope="col" class="w-24">Time<\/th>/);
	assert.match(weekMarkup, /<th scope="col">\s*\{formatCalendarDayHeading\(day\.date\)\}/);
	assert.match(
		weekMarkup,
		/<th scope="row" class="text-left text-xs font-semibold whitespace-nowrap">/
	);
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
		/class="ai-reply-btn"[\s\S]*?onclick=\{\(event\)\s*=>\s*generateReplyDraft\(comment,\s*event\)\}/,
		'AI Reply button must remain the explicit trigger for generateReplyDraft'
	);
	assert.match(
		source,
		/requestConfirmDecision\(\{[\s\S]*?description:\s*['"]Replace your current reply draft with the AI suggestion\?['"]/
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

test('Month, Week, and Day calendar views consolidate slot/post snippets, day headings, and grouped control CSS without Open slot labels', () => {
	assert.equal(
		source.includes('Open slot'),
		false,
		'GroupSocialManager must not render Open slot labels in any calendar view'
	);

	// Shared date-heading formatter used across all 3 calendar day-heading locations
	assert.match(source, /function\s+formatCalendarDayHeading\(date\)/);
	assert.equal(
		(source.match(/formatCalendarDayHeading\(day\.date\)/g) ?? []).length,
		3,
		'expected formatCalendarDayHeading(day.date) across mobile month, mobile week, and desktop week headings'
	);

	// Single slot-add and post-button snippets rendered across all 5 calendar branches
	/** @type {any[]} */
	const calendarSnippets = [];
	walkTemplate(ast.fragment, (node) => {
		if (
			node.type === 'SnippetBlock' &&
			(node.expression?.name === 'calendarSlotAddButton' ||
				node.expression?.name === 'calendarPostButton')
		) {
			calendarSnippets.push(node);
		}
	});
	const slotSnippet = calendarSnippets.find(
		(node) => node.expression?.name === 'calendarSlotAddButton'
	);
	const postSnippet = calendarSnippets.find(
		(node) => node.expression?.name === 'calendarPostButton'
	);
	assert.equal(calendarSnippets.length, 2, 'expected single slot-add and post-button snippets');
	assert.ok(slotSnippet, 'expected calendarSlotAddButton snippet');
	assert.ok(postSnippet, 'expected calendarPostButton snippet');

	const slotSnippetSource = source.slice(slotSnippet.start, slotSnippet.end);
	assert.match(slotSnippetSource, /social-slot-add-btn/);
	assert.match(slotSnippetSource, /handleCalendarSlotClick\(date,\s*hour\)/);
	assert.match(
		slotSnippetSource,
		/<span aria-hidden="true">\+<\/span><span class="sr-only"\s*>Schedule a post on \{date\.toLocaleDateString\(\)\}<\/span\s*>/
	);
	assert.match(
		slotSnippetSource,
		/Add<span class="sr-only"\s*>, schedule a post\{includeTime \? ` at \$\{formatHourLabel\(hour\)\}` : ''\} on \{date\.toLocaleDateString\(\)\}<\/span\s*>/
	);

	const postSnippetSource = source.slice(postSnippet.start, postSnippet.end);
	assert.match(postSnippetSource, /social-calendar-post-btn/);
	assert.match(postSnippetSource, /event\.stopPropagation\(\)/);
	assert.match(postSnippetSource, /handleCalendarPostClick\(post\)/);
	assert.match(postSnippetSource, /captionPreview\(\s*post\.caption,\s*captionLimit\s*\)/);

	assert.equal(
		(source.match(/\{@render\s+calendarSlotAddButton\(/g) ?? []).length,
		5,
		'expected calendarSlotAddButton rendered in all 5 calendar branches'
	);
	assert.equal(
		(source.match(/\{@render\s+calendarPostButton\(/g) ?? []).length,
		5,
		'expected calendarPostButton rendered in all 5 calendar branches'
	);

	// Month desktop cells preserve min-h-0 flex-1 overflow-y-auto inside h-28 containers
	assert.match(source, /class="mt-1 min-h-0 flex-1 space-y-1 overflow-y-auto"/);

	// Grouped control CSS selectors for composer inputs, AI chips, and AI selects
	assert.equal(
		findExactTopLevelGroupRules(['.composer-input', '.composer-textarea']).length,
		1,
		'expected grouped .composer-input, .composer-textarea base rule'
	);
	assert.equal(
		findExactTopLevelGroupRules(['.composer-input:focus', '.composer-textarea:focus']).length,
		1,
		'expected grouped .composer-input:focus, .composer-textarea:focus rule'
	);

	assert.equal(
		findExactTopLevelGroupRules(['.ai-model-chip', '.ai-style-item']).length,
		1,
		'expected grouped .ai-model-chip, .ai-style-item base rule'
	);
	assert.equal(
		findExactTopLevelGroupRules([
			'.ai-model-chip:hover:not(:disabled)',
			'.ai-style-item:hover:not(:disabled)'
		]).length,
		1,
		'expected grouped .ai-model-chip / .ai-style-item hover rule'
	);
	assert.equal(
		findExactTopLevelGroupRules(['.ai-model-chip--selected', '.ai-style-item--selected']).length,
		1,
		'expected grouped .ai-model-chip--selected / .ai-style-item--selected rule'
	);
	assert.equal(
		findExactTopLevelGroupRules([
			'.ai-model-chip--selected:hover:not(:disabled)',
			'.ai-style-item--selected:hover:not(:disabled)'
		]).length,
		1,
		'expected grouped selected hover rule for AI chips'
	);
	assert.equal(
		findExactTopLevelGroupRules(['.ai-model-chip:disabled', '.ai-style-item:disabled']).length,
		1,
		'expected grouped disabled rule for AI chips'
	);

	const selectGroupBase = findExactTopLevelGroupRules([
		'.ai-setting__select',
		'.ai-select',
		'.ai-conditional-field__select'
	]);
	assert.equal(selectGroupBase.length, 1, 'expected grouped base rule for AI selects');
	assert.match(
		declarationsMap(selectGroupBase[0]).get('background-image') || '',
		/data:image\/svg\+xml/,
		'expected shared SVG chevron on grouped AI select rule'
	);
	assert.equal(
		findExactTopLevelGroupRules([
			'.ai-setting__select:hover:not(:disabled)',
			'.ai-select:hover:not(:disabled)',
			'.ai-conditional-field__select:hover:not(:disabled)'
		]).length,
		1,
		'expected grouped hover rule for AI selects'
	);
	assert.equal(
		findExactTopLevelGroupRules([
			'.ai-setting__select:focus',
			'.ai-select:focus',
			'.ai-conditional-field__select:focus'
		]).length,
		1,
		'expected grouped focus rule for AI selects'
	);
	assert.equal(
		findExactTopLevelGroupRules([
			'.ai-setting__select:disabled',
			'.ai-select:disabled',
			'.ai-conditional-field__select:disabled'
		]).length,
		1,
		'expected grouped disabled rule for AI selects'
	);

	const settingFocusDecls = mergedDeclarations(findTopLevelRules('.ai-setting__select:focus'));
	assert.match(
		settingFocusDecls.get('box-shadow') || '',
		/^0 0 0 2px\b/,
		'expected .ai-setting__select:focus to preserve 2px focus ring'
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
					const thumb = card.querySelector('button.social-upcoming-thumb-btn');
					const captionBtn = card.querySelector('button.social-upcoming-caption-btn');
					const roleButtons = card.querySelectorAll('[role="button"]').length;
					const actionRow = postNowBtn.parentElement;
					const contentCol = actionRow?.parentElement;
					if (!thumb || !captionBtn || !actionRow || !contentCol) {
						throw new Error('Missing Upcoming thumbnail, caption button, or content column');
					}
					const thumbRect = thumb.getBoundingClientRect();
					const thumbStyle = getComputedStyle(thumb);
					const thumbImg = thumb.querySelector('img');
					const srOnlyPlatforms = [...card.querySelectorAll('.sr-only')]
						.map((el) => (el.textContent || '').trim())
						.filter((text) => text === 'Facebook' || text === 'Instagram');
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
						roleButtons,
						thumbType: thumb.getAttribute('type'),
						thumbAriaLabel: thumb.getAttribute('aria-label') || '',
						thumbPadding: [
							thumbStyle.paddingTop,
							thumbStyle.paddingRight,
							thumbStyle.paddingBottom,
							thumbStyle.paddingLeft
						],
						thumbImgAlt: thumbImg ? thumbImg.getAttribute('alt') : null,
						captionType: captionBtn.getAttribute('type'),
						srOnlyPlatforms,
						buttons
					};
				});
			});

			assert.equal(upcomingMetrics.length, 2, 'expected scheduled and failed Upcoming cards');
			assert.notEqual(
				upcomingMetrics[0].thumbAriaLabel,
				upcomingMetrics[1].thumbAriaLabel,
				`expected distinct post-specific thumbnail labels at ${vpTag}`
			);
			for (const cardMetric of upcomingMetrics) {
				assert.equal(
					cardMetric.roleButtons,
					0,
					`expected zero role="button" elements in Upcoming card at ${vpTag}`
				);
				assert.equal(
					cardMetric.thumbType,
					'button',
					`expected native thumbnail button at ${vpTag}`
				);
				assert.equal(
					cardMetric.captionType,
					'button',
					`expected native caption button at ${vpTag}`
				);
				assert.deepEqual(
					cardMetric.thumbPadding,
					['0px', '0px', '0px', '0px'],
					`expected reset padding on thumbnail button at ${vpTag}`
				);
				assert.equal(
					cardMetric.thumbImgAlt,
					'',
					`expected decorative alt="" on thumbnail image at ${vpTag}`
				);
				assert.match(
					cardMetric.thumbAriaLabel,
					/^Open (Page|Story) post: .+/,
					`expected descriptive thumbnail aria-label at ${vpTag}, got "${cardMetric.thumbAriaLabel}"`
				);
				assert.deepEqual(
					cardMetric.srOnlyPlatforms,
					['Facebook', 'Instagram'],
					`expected sr-only platform labels in Upcoming card at ${vpTag}`
				);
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
				await page.waitForFunction(() =>
					Boolean(document.querySelector('dialog.confirm-dialog[open]'))
				);
				await page
					.locator('dialog.confirm-dialog[open] button', { hasText: 'Replace caption' })
					.click();
				await page.locator('.ai-draft-panel__clear-btn').waitFor();
				await page.locator('.ai-draft-panel__textarea').fill('Add vibrant sunset contrast');
				await page.locator('.ai-draft-panel__send-btn').click();
				await page.waitForFunction(
					() =>
						Boolean(document.querySelector('dialog.confirm-dialog[open]')) ||
						document.querySelectorAll('.ai-generated-history__card').length >= 2
				);
				if (await page.locator('dialog.confirm-dialog[open]').isVisible()) {
					await page
						.locator('dialog.confirm-dialog[open] button', { hasText: 'Replace caption' })
						.click();
				}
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
			await page.waitForFunction(
				() =>
					Boolean(document.querySelector('dialog.confirm-dialog[open]')) ||
					!document.querySelector('dialog.composer-dialog')
			);
			if (await page.locator('dialog.confirm-dialog[open]').isVisible()) {
				await page
					.locator('dialog.confirm-dialog[open] button', { hasText: 'Discard changes' })
					.click();
			}
			await page.locator('dialog.composer-dialog').waitFor({ state: 'detached' });
		}

		// Coarse-pointer landscape phone (667x375 -> sm:block month grid) and tablet (1024x768 -> lg:block week table)
		for (const vp of [
			{ width: 667, height: 375 },
			{ width: 1024, height: 768 }
		]) {
			await page.setViewportSize(vp);
			const vpTag = `${vp.width}x${vp.height}`;

			await page.locator('button.social-segmented-btn', { hasText: 'Month' }).click();
			await page.waitForTimeout(240);
			await assertZeroOverflowAndTargets(`Month grid coarse (${vpTag})`);
			const monthBtnCounts = await page.evaluate(() => ({
				slotAdd: [...document.querySelectorAll('.social-slot-add-btn')].filter(
					(el) => el.getBoundingClientRect().width > 0
				).length,
				postBtn: [...document.querySelectorAll('.social-calendar-post-btn')].filter(
					(el) => el.getBoundingClientRect().width > 0
				).length
			}));
			assert.ok(
				monthBtnCounts.slotAdd > 0 && monthBtnCounts.postBtn > 0,
				`expected visible .social-slot-add-btn and .social-calendar-post-btn in Month (${vpTag}), got ${JSON.stringify(monthBtnCounts)}`
			);
			if (screenshotDir) {
				await page.screenshot({
					path: path.join(screenshotDir, `social-studio-month-coarse-${vpTag}.png`),
					fullPage: false
				});
			}

			await page.locator('button.social-segmented-btn', { hasText: 'Week' }).click();
			await page.waitForTimeout(240);
			await assertZeroOverflowAndTargets(`Week view coarse (${vpTag})`);
			const weekBtnCounts = await page.evaluate(() => ({
				slotAdd: [...document.querySelectorAll('.social-slot-add-btn')].filter(
					(el) => el.getBoundingClientRect().width > 0
				).length,
				postBtn: [...document.querySelectorAll('.social-calendar-post-btn')].filter(
					(el) => el.getBoundingClientRect().width > 0
				).length
			}));
			assert.ok(
				weekBtnCounts.slotAdd > 0 && weekBtnCounts.postBtn > 0,
				`expected visible .social-slot-add-btn and .social-calendar-post-btn in Week (${vpTag}), got ${JSON.stringify(weekBtnCounts)}`
			);
			if (screenshotDir) {
				await page.screenshot({
					path: path.join(screenshotDir, `social-studio-week-coarse-${vpTag}.png`),
					fullPage: false
				});
			}

			await page.locator('button.social-segmented-btn', { hasText: 'Day' }).click();
			await page.waitForTimeout(240);
			await assertZeroOverflowAndTargets(`Day view coarse (${vpTag})`);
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
			const thumb = card?.querySelector('button.social-upcoming-thumb-btn');
			const content = postNow?.parentElement?.parentElement;
			if (!thumb || !content) return false;
			return thumb.getBoundingClientRect().right <= content.getBoundingClientRect().left + 1;
		});
		assert.equal(desktopHorizontalCard, true, 'expected side-by-side Upcoming card at >= sm:');

		// Keyboard activation: pressing Space on thumbnail and caption native buttons opens composer without scrolling
		for (const triggerSelector of [
			'button.social-upcoming-thumb-btn',
			'button.social-upcoming-caption-btn'
		]) {
			await finePage.evaluate((sel) => {
				window.scrollTo(0, 0);
				const el = document.querySelector(sel);
				if (!(el instanceof HTMLElement)) throw new Error(`Missing ${sel}`);
				el.focus({ preventScroll: true });
				Reflect.set(window, '__spaceScrollMaxY', window.scrollY);
				const onScroll = () => {
					const prev = Number(Reflect.get(window, '__spaceScrollMaxY') || 0);
					Reflect.set(window, '__spaceScrollMaxY', Math.max(prev, window.scrollY));
				};
				Reflect.set(window, '__spaceScrollListener', onScroll);
				window.addEventListener('scroll', onScroll);
			}, triggerSelector);
			await finePage.keyboard.press('Space');
			await finePage.locator('dialog.composer-dialog[open]').waitFor();
			const { scrollYAfter, maxScrollY } = await finePage.evaluate(() => {
				const onScroll = Reflect.get(window, '__spaceScrollListener');
				if (typeof onScroll === 'function') {
					window.removeEventListener('scroll', onScroll);
				}
				return {
					scrollYAfter: window.scrollY,
					maxScrollY: Number(Reflect.get(window, '__spaceScrollMaxY') || 0)
				};
			});
			assert.equal(
				maxScrollY,
				0,
				`expected Space activation on ${triggerSelector} not to scroll the page`
			);
			assert.equal(
				scrollYAfter,
				0,
				`expected scrollY to remain 0 after Space activation on ${triggerSelector}`
			);
			await finePage.locator('button.composer-close-btn').click();
			await finePage.locator('dialog.composer-dialog').waitFor({ state: 'detached' });
		}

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
		await finePage.locator('button.composer-close-btn').click();
		await finePage.locator('dialog.composer-dialog').waitFor({ state: 'detached' });
		if (screenshotDir) {
			await finePage.screenshot({
				path: path.join(screenshotDir, 'social-studio-desktop-1280x800.png'),
				fullPage: true
			});
		}
		await fineContext.close();
	} finally {
		server.closeAllConnections?.();
		await new Promise((resolveClose) => server.close(() => resolveClose(undefined)));
		await browser.close();
	}
});

test('Social Studio tracks editingPostId for PATCH edits, exposes All library filter and Save/Delete, consolidates Sync & Refresh, and deduplicates comment chrome', () => {
	assert.match(source, /let\s+editingPostId\s*=\s*\$state\(''\)/);
	assert.match(
		source,
		/editingPostId\s*=\s*sourcePost\?\.id\s*\?\s*String\(sourcePost\.id\)\s*:\s*''/
	);
	assert.match(source, /method:\s*isEditing\s*\?\s*'PATCH'\s*:\s*'POST'/);
	assert.match(source, /if\s*\(intent\s*===\s*'save_draft'\s*&&\s*savedPost\?\.id\)/);
	assert.match(source, /Published Post Details/);
	assert.match(source, /Publishing Post Details/);
	assert.match(source, /requestPostActionConfirmation\(post,\s*'cancel'\)/);
	assert.match(source, /runPostAction\(postId,\s*'cancel'\)/);
	assert.match(source, /Save to Library/);
	assert.match(source, /aria-label="Delete library item"/);
	assert.match(source, /contentLibraryFilter\s*=\s*'all'/);
	assert.match(source, /Sync & Refresh/);
	assert.equal(source.includes('Refresh Posts'), false);
	assert.equal(source.includes('Refresh Library'), false);
	assert.equal(source.includes('>Sync Comments<'), false);
	assert.equal(source.includes('Can Reply'), false);
	assert.equal(source.includes('reply-disabled-notice'), false);
	assert.equal(source.includes('meta-dot'), false);
});

test('Upcoming card triggers use native buttons with descriptive names and sr-only platform labels', () => {
	/** @type {any[]} */
	const roleButtonNodes = [];
	/** @type {any[]} */
	const thumbButtons = [];
	/** @type {any[]} */
	const captionButtons = [];

	walkTemplate(ast.fragment, (node) => {
		if (node.type !== 'RegularElement') return;
		const roleAttr = node.attributes?.find(
			(attr) => attr.type === 'Attribute' && attr.name === 'role'
		);
		if (
			roleAttr &&
			Array.isArray(roleAttr.value) &&
			roleAttr.value.some((part) => part.type === 'Text' && part.data.trim() === 'button')
		) {
			roleButtonNodes.push(node);
		}
		const classes = getStaticClassValue(node).split(/\s+/).filter(Boolean);
		if (classes.includes('social-upcoming-thumb-btn')) {
			thumbButtons.push(node);
		}
		if (classes.includes('social-upcoming-caption-btn')) {
			captionButtons.push(node);
		}
	});

	assert.equal(
		roleButtonNodes.length,
		0,
		'expected zero custom role="button" elements in GroupSocialManager.svelte'
	);
	assert.equal(thumbButtons.length, 1, 'expected one .social-upcoming-thumb-btn element');
	assert.equal(captionButtons.length, 1, 'expected one .social-upcoming-caption-btn element');

	for (const [label, btn] of [
		['thumbnail', thumbButtons[0]],
		['caption', captionButtons[0]]
	]) {
		assert.equal(btn.name, 'button', `expected ${label} trigger to be a native <button>`);
		const typeAttr = btn.attributes?.find(
			(attr) => attr.type === 'Attribute' && attr.name === 'type'
		);
		assert.ok(
			typeAttr &&
				Array.isArray(typeAttr.value) &&
				typeAttr.value.some((part) => part.type === 'Text' && part.data === 'button'),
			`expected ${label} button to have type="button"`
		);
		const onkeydownAttr = btn.attributes?.find(
			(attr) => attr.type === 'Attribute' && attr.name === 'onkeydown'
		);
		assert.equal(
			onkeydownAttr,
			undefined,
			`expected ${label} native button to omit custom onkeydown handler`
		);
	}

	const thumbAriaAttr = thumbButtons[0].attributes?.find(
		(attr) => attr.type === 'Attribute' && attr.name === 'aria-label'
	);
	assert.ok(thumbAriaAttr, 'expected thumbnail button to define aria-label');
	const thumbAriaSource = source.slice(thumbAriaAttr.start, thumbAriaAttr.end);
	assert.match(thumbAriaSource, /postTargetLabel\(post\?\.post_target\)/);
	assert.match(thumbAriaSource, /captionPreview\(post\.caption,\s*80\)/);

	/** @type {any[]} */
	const thumbImages = [];
	/** @type {any[]} */
	const thumbFallbackIcons = [];
	walkTemplate(thumbButtons[0], (node) => {
		if (node.type === 'RegularElement' && node.name === 'img') {
			thumbImages.push(node);
		}
		if (node.type === 'Component' && node.name === 'IconImage') {
			thumbFallbackIcons.push(node);
		}
	});
	assert.equal(thumbImages.length, 1, 'expected one preview <img> inside thumbnail button');
	const imgAltAttr = thumbImages[0].attributes?.find(
		(attr) => attr.type === 'Attribute' && attr.name === 'alt'
	);
	assert.ok(
		imgAltAttr &&
			Array.isArray(imgAltAttr.value) &&
			(imgAltAttr.value.length === 0 ||
				(imgAltAttr.value.length === 1 &&
					imgAltAttr.value[0].type === 'Text' &&
					imgAltAttr.value[0].data === '')),
		'expected decorative alt="" on thumbnail preview image'
	);
	assert.equal(
		thumbFallbackIcons.length,
		1,
		'expected one IconImage fallback inside thumbnail button'
	);
	const iconAriaHiddenAttr = thumbFallbackIcons[0].attributes?.find(
		(attr) => attr.type === 'Attribute' && attr.name === 'aria-hidden'
	);
	assert.ok(
		iconAriaHiddenAttr &&
			Array.isArray(iconAriaHiddenAttr.value) &&
			iconAriaHiddenAttr.value.some((part) => part.type === 'Text' && part.data === 'true'),
		'expected aria-hidden="true" on fallback IconImage'
	);

	assert.match(
		source,
		/\{#each post\.platforms as platform\}[\s\S]*?<BrandInstagram[\s\S]*?<BrandFacebook[\s\S]*?<span class="sr-only">\{platformLabel\(platform\)\}<\/span>/
	);
});

test('Social Studio gates header controls, auto comment sync, and publishing workspace behind active social connections', () => {
	assert.match(
		source,
		/\{#if\s+canManageSocial\s*&&\s*socialConnectionsResolved\s*&&\s*hasConnectedAccounts\}/
	);
	assert.match(source, /if\s*\(hasConnectedAccounts\s*&&\s*!autoCommentSyncStarted\)/);
	assert.match(
		source,
		/\{#if\s+socialConnectionsResolved\s*&&\s*!hasConnectedAccounts\s*&&\s*hasSavedDisconnectedContent\}/
	);
	assert.match(
		source,
		/\{#if\s+canManageSocial\s*&&\s*socialConnectionsResolved\s*&&\s*hasConnectedAccounts\}/
	);
});

test('Playwright verifies disconnected focused setup view, saved-items disclosure, and post-connect Manage Connections toggle with zero overflow', async (t) => {
	const browser = await launchBrowserOrSkip(t);
	if (!browser) return;

	const svgPoster =
		'data:image/svg+xml;utf8,' +
		encodeURIComponent(
			'<svg xmlns="http://www.w3.org/2000/svg" width="640" height="800" viewBox="0 0 640 800"><rect width="640" height="800" fill="#0f172a"/><rect x="64" y="96" width="512" height="608" fill="#2dd4bf"/></svg>'
		);

	const slug = 'tempe-bicycle-action-group';
	const groupFixture = {
		id: 'group-tbag',
		slug,
		name: 'Tempe Bicycle Action Group',
		city: 'Tempe',
		state_region: 'AZ',
		country: 'US',
		logo_url: svgPoster
	};

	/** @type {{ accounts: any[], pending_connections: any[], posts: any[], library: any[], syncCalls: number }} */
	const state = {
		accounts: [],
		pending_connections: [],
		posts: [],
		library: [],
		syncCalls: 0
	};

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
		'virtual:social-studio-setup-entry': `
			import { flushSync, mount } from 'svelte';
			import '/src/app.css';
			import SocialManagePage from '/src/routes/groups/[slug]/manage/social/+page.svelte';

			const root = document.getElementById('app');
			root.innerHTML = '<div class="app-shell"><main id="main-content" class="mx-auto min-w-0 max-w-6xl px-4 py-6"></main></div>';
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

	const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'social-studio-setup-vite-'));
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
					name: 'social-studio-setup-virtual',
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
					input: 'virtual:social-studio-setup-entry',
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

	const pageDataJson = JSON.stringify({
		group: groupFixture,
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
			res.end(
				JSON.stringify({
					data: {
						group: groupFixture,
						accounts: state.accounts,
						pending_connections: state.pending_connections
					}
				})
			);
			return;
		}
		if (reqUrl.pathname === `/api/groups/${slug}/social/posts`) {
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ data: state.posts }));
			return;
		}
		if (reqUrl.pathname === `/api/groups/${slug}/social/library`) {
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ data: state.library }));
			return;
		}
		if (reqUrl.pathname === `/api/groups/${slug}/social/comments`) {
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(
				JSON.stringify({
					data: {
						comments: [],
						pagination: { offset: 0, limit: 20, total: 0 }
					}
				})
			);
			return;
		}
		if (reqUrl.pathname === `/api/groups/${slug}/social/comments/sync`) {
			state.syncCalls += 1;
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ data: { summary: [{ platform: 'instagram', ok: true }] } }));
			return;
		}
		if (
			reqUrl.pathname === `/api/groups/${slug}/social/connect/instagram/select` &&
			req.method === 'POST'
		) {
			state.accounts = [
				{
					platform: 'instagram',
					status: 'active',
					username: 'biketempe_official',
					account_name: 'Tempe Bicycle Action Group'
				}
			];
			state.pending_connections = [];
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ data: { connected: true } }));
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
		const context = await browser.newContext({
			viewport: { width: 1280, height: 800 },
			hasTouch: false,
			isMobile: false
		});
		await context.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());
		const page = await context.newPage();
		/** @type {string[]} */
		const pageErrors = [];
		page.on('pageerror', (err) => pageErrors.push(String(err?.stack || err)));

		const assertZeroOverflow = async (label) => {
			const overflow = await page.evaluate(
				() => document.documentElement.scrollWidth - window.innerWidth
			);
			assert.ok(overflow <= 0, `expected zero horizontal overflow in ${label}, got ${overflow}px`);
		};

		// 1. Clean first-time disconnected setup
		await page.goto(`${origin}/groups/${slug}/manage/social`, { waitUntil: 'load' });
		await page.waitForFunction(() => Reflect.get(window, '__SOCIAL_HARNESS_READY') === true);
		await page.getByRole('heading', { name: 'Connect your social accounts' }).waitFor();

		assert.equal(await page.getByRole('button', { name: 'Hide Connections' }).count(), 0);
		assert.equal(await page.getByRole('button', { name: 'Manage Connections' }).count(), 0);
		assert.equal(await page.getByRole('button', { name: 'Sync & Refresh' }).count(), 0);
		assert.equal(await page.getByRole('heading', { name: 'Content Calendar' }).count(), 0);
		assert.equal(await page.getByRole('heading', { name: 'Content Library' }).count(), 0);
		assert.equal(await page.getByRole('heading', { name: 'Comments' }).count(), 0);
		assert.equal(await page.getByRole('button', { name: 'Schedule Content' }).count(), 0);
		assert.equal(await page.getByRole('button', { name: 'Sync Comments Now' }).count(), 0);
		assert.equal(await page.locator('details.saved-items-disclosure').count(), 0);
		assert.equal(await page.getByRole('link', { name: 'Connect' }).count(), 2);
		assert.equal(state.syncCalls, 0, 'expected no automatic comment sync when disconnected');
		await assertZeroOverflow('disconnected desktop 1280x800');
		if (screenshotDir) {
			await page.waitForTimeout(400);
			await page.screenshot({
				path: path.join(screenshotDir, 'social-studio-disconnected-desktop.png'),
				fullPage: true
			});
		}

		for (const vp of [
			{ width: 320, height: 568 },
			{ width: 375, height: 812 }
		]) {
			await page.setViewportSize(vp);
			await assertZeroOverflow(`disconnected mobile ${vp.width}x${vp.height}`);
		}

		// 2. Disconnected with expired/errored account, pending picker, and saved posts/library items
		state.accounts = [
			{
				platform: 'instagram',
				status: 'error',
				username: 'biketempe_community_advocacy',
				last_error: 'Instagram token expired; reconnect your professional account.'
			}
		];
		state.pending_connections = [
			{
				id: 'pending-ig-1',
				provider: 'instagram',
				options: [
					{
						option_id: 'ig-opt-1',
						label: 'Tempe Bicycle Action Group (@biketempe_official)',
						description: 'Linked via East Valley Safe Streets Coalition'
					}
				]
			}
		];
		state.posts = [
			{
				id: 'draft-1',
				status: 'draft',
				post_target: 'page',
				caption: 'Saved twilight safe-passing ride draft awaiting reconnection.',
				created_at: new Date().toISOString(),
				media: [{ url: svgPoster, file_name: 'draft.png', mime_type: 'image/png' }]
			}
		];
		state.library = [
			{
				id: 'lib-saved-1',
				post_target: 'story',
				caption: 'Saved bike light giveaway story template.',
				media: [{ url: svgPoster, file_name: 'story.png', mime_type: 'image/png' }],
				usage: { usage_count: 1 }
			}
		];

		await page.setViewportSize({ width: 375, height: 812 });
		await page.goto(`${origin}/groups/${slug}/manage/social`, { waitUntil: 'load' });
		await page.waitForFunction(() => Reflect.get(window, '__SOCIAL_HARNESS_READY') === true);
		await page.getByText('Instagram token expired; reconnect your professional account.').waitFor();

		assert.equal(await page.getByRole('button', { name: 'Hide Connections' }).count(), 0);
		assert.equal(await page.getByRole('button', { name: 'Manage Connections' }).count(), 0);
		assert.equal(await page.getByRole('button', { name: 'Sync & Refresh' }).count(), 0);
		assert.equal(await page.getByRole('heading', { name: 'Content Calendar' }).count(), 0);
		assert.equal(await page.getByRole('heading', { name: 'Content Library' }).count(), 0);
		assert.equal(await page.getByRole('heading', { name: 'Comments' }).count(), 0);
		assert.equal(await page.getByRole('link', { name: 'Reconnect' }).count(), 1);
		assert.equal(await page.getByRole('button', { name: 'Use This' }).count(), 1);

		const disclosure = page.locator('details.saved-items-disclosure');
		assert.equal(await disclosure.count(), 1);
		assert.equal(
			await disclosure.evaluate((el) => /** @type {HTMLDetailsElement} */ (el).open),
			false,
			'expected saved-items disclosure to be collapsed by default'
		);
		await disclosure.locator('summary').click();
		assert.equal(
			await disclosure.evaluate((el) => /** @type {HTMLDetailsElement} */ (el).open),
			true
		);
		await page.getByText('Saved twilight safe-passing ride draft awaiting reconnection.').waitFor();
		await page.getByText('Saved bike light giveaway story template.').waitFor();
		assert.equal(await page.getByRole('button', { name: 'Post Now' }).count(), 0);
		assert.equal(await page.getByRole('button', { name: 'Use in Composer' }).count(), 0);
		assert.equal(await page.getByRole('button', { name: 'Schedule Content' }).count(), 0);
		assert.equal(await page.getByRole('button', { name: 'Sync Comments Now' }).count(), 0);
		await assertZeroOverflow('disconnected saved-items mobile 375x812');
		if (screenshotDir) {
			await page.screenshot({
				path: path.join(screenshotDir, 'social-studio-disconnected-saved-mobile.png'),
				fullPage: true
			});
		}

		// 3. Connect first account via Use This -> workspace unlocks and Manage Connections toggle works
		await page.setViewportSize({ width: 1280, height: 800 });
		await page.getByRole('button', { name: 'Use This' }).click();
		await page.getByRole('heading', { name: 'Content Calendar' }).waitFor();
		await page.getByRole('heading', { name: 'Content Library' }).waitFor();
		await page.getByRole('heading', { name: 'Comments', exact: true }).waitFor();
		await page.getByRole('button', { name: 'Sync & Refresh' }).waitFor();
		assert.equal(await page.getByRole('button', { name: 'Sync & Refresh' }).count(), 1);
		assert.ok(state.syncCalls >= 1, 'expected automatic comment sync after first account connects');
		const connectionsToggle = page.locator('button', {
			hasText: /^(Manage Connections|Hide Connections)$/
		});
		assert.equal(
			await page.getByRole('button', { name: 'Manage Connections' }).count(),
			1,
			'expected connections panel to start collapsed after first account connects'
		);
		assert.equal(await connectionsToggle.getAttribute('aria-expanded'), 'false');
		assert.equal(await connectionsToggle.getAttribute('aria-controls'), null);
		assert.equal(await page.locator('#social-connections-panel').count(), 0);
		assert.equal(
			await page.getByRole('heading', { name: 'Connect your social accounts' }).count(),
			0
		);

		// Toggle open -> Hide Connections
		await page.getByRole('button', { name: 'Manage Connections' }).click();
		await page.getByRole('heading', { name: 'Connect your social accounts' }).waitFor();
		assert.equal(await page.getByRole('button', { name: 'Hide Connections' }).count(), 1);
		assert.equal(await connectionsToggle.getAttribute('aria-expanded'), 'true');
		assert.equal(await connectionsToggle.getAttribute('aria-controls'), 'social-connections-panel');
		assert.equal(await page.locator('section#social-connections-panel').count(), 1);
		await assertZeroOverflow('connected toggle open desktop 1280x800');
		if (screenshotDir) {
			await page.waitForTimeout(400);
			await page.screenshot({
				path: path.join(screenshotDir, 'social-studio-connected-toggle-desktop.png'),
				fullPage: true
			});
		}

		// Toggle closed -> Manage Connections
		await page.getByRole('button', { name: 'Hide Connections' }).click();
		await page.getByRole('button', { name: 'Manage Connections' }).waitFor();
		assert.equal(await connectionsToggle.getAttribute('aria-expanded'), 'false');
		assert.equal(await connectionsToggle.getAttribute('aria-controls'), null);
		assert.equal(await page.locator('#social-connections-panel').count(), 0);
		assert.equal(
			await page.getByRole('heading', { name: 'Connect your social accounts' }).count(),
			0
		);

		// 4. Desktop and mobile composer preview toggles expose aria-expanded and aria-controls
		await page.getByRole('button', { name: 'Use in Composer' }).first().click();
		const desktopPreviewToggle = page.locator('.composer-preview-toggle--desktop');
		await desktopPreviewToggle.waitFor({ state: 'visible' });

		const initialDesktopPreview = await page.evaluate(() => {
			const button = document.querySelector('.composer-preview-toggle--desktop');
			const controlsId = button?.getAttribute('aria-controls') || '';
			const panel = controlsId ? document.getElementById(controlsId) : null;
			return {
				ariaExpanded: button?.getAttribute('aria-expanded'),
				ariaControls: controlsId,
				ariaLabel: button?.getAttribute('aria-label'),
				panelMatchesComposerPreview: Boolean(panel?.classList.contains('composer-preview')),
				isExpandedClass: Boolean(panel?.classList.contains('composer-preview--expanded'))
			};
		});
		assert.equal(initialDesktopPreview.ariaExpanded, 'false');
		assert.equal(initialDesktopPreview.ariaControls, 'social-composer-preview-panel');
		assert.equal(initialDesktopPreview.ariaLabel, null);
		assert.equal(initialDesktopPreview.panelMatchesComposerPreview, true);
		assert.equal(initialDesktopPreview.isExpandedClass, false);

		await desktopPreviewToggle.click();
		assert.equal(await desktopPreviewToggle.getAttribute('aria-expanded'), 'true');
		assert.equal(
			await desktopPreviewToggle.getAttribute('aria-controls'),
			'social-composer-preview-panel'
		);
		assert.equal(
			await page.locator('#social-composer-preview-panel.composer-preview--expanded').count(),
			1
		);

		await desktopPreviewToggle.click();
		assert.equal(await desktopPreviewToggle.getAttribute('aria-expanded'), 'false');
		assert.equal(
			await page.locator('#social-composer-preview-panel.composer-preview--expanded').count(),
			0
		);

		await page.setViewportSize({ width: 390, height: 844 });
		const mobilePreviewToggle = page.locator('.composer-mobile-preview-toggle');
		await mobilePreviewToggle.waitFor({ state: 'visible' });

		const initialMobilePreview = await page.evaluate(() => {
			const button = document.querySelector('.composer-mobile-preview-toggle');
			const controlsId = button?.getAttribute('aria-controls') || '';
			const panel = controlsId ? document.getElementById(controlsId) : null;
			return {
				ariaExpanded: button?.getAttribute('aria-expanded'),
				ariaControls: controlsId,
				ariaLabel: button?.getAttribute('aria-label'),
				panelMatchesComposerPreview: Boolean(panel?.classList.contains('composer-preview'))
			};
		});
		assert.equal(initialMobilePreview.ariaExpanded, 'false');
		assert.equal(initialMobilePreview.ariaControls, 'social-composer-preview-panel');
		assert.equal(initialMobilePreview.ariaLabel, null);
		assert.equal(initialMobilePreview.panelMatchesComposerPreview, true);

		await mobilePreviewToggle.click();
		const backToEditorButton = page.locator('.composer-preview-toggle--mobile');
		await backToEditorButton.waitFor({ state: 'visible' });
		assert.equal(
			await page.locator('#social-composer-preview-panel.composer-preview--mobile-open').count(),
			1
		);

		await backToEditorButton.click();
		await mobilePreviewToggle.waitFor({ state: 'visible' });
		assert.equal(await mobilePreviewToggle.getAttribute('aria-expanded'), 'false');
		assert.equal(
			await mobilePreviewToggle.getAttribute('aria-controls'),
			'social-composer-preview-panel'
		);

		assert.deepEqual(pageErrors, [], `Unexpected browser errors: ${pageErrors.join('\n')}`);
		await context.close();
	} finally {
		server.closeAllConnections?.();
		await new Promise((resolveClose) => server.close(() => resolveClose(undefined)));
		await browser.close();
	}
});

test('Playwright verifies confirmation dialogs guard all seven destructive and live-publishing Social Studio actions', async (t) => {
	const browser = await launchBrowserOrSkip(t);
	if (!browser) return;

	const svgPoster =
		'data:image/svg+xml;utf8,' +
		encodeURIComponent(
			'<svg xmlns="http://www.w3.org/2000/svg" width="640" height="800" viewBox="0 0 640 800"><rect width="640" height="800" fill="#0f172a"/><rect x="64" y="96" width="512" height="608" fill="#2dd4bf"/></svg>'
		);

	const slug = 'tempe-bicycle-action-group';
	const groupFixture = {
		id: 'group-tbag',
		slug,
		name: 'Tempe Bicycle Action Group',
		city: 'Tempe',
		state_region: 'AZ',
		country: 'US',
		logo_url: svgPoster
	};

	const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
	tomorrow.setHours(10, 0, 0, 0);

	/** @type {{ accounts: any[], posts: any[], library: any[], mutations: Array<{ method: string, path: string, body?: any }> }} */
	const state = {
		accounts: [
			{
				platform: 'facebook',
				status: 'active',
				account_name: 'Tempe Bicycle Action Group Page'
			}
		],
		posts: [
			{
				id: 'post-invalid-ig',
				status: 'draft',
				post_target: 'page',
				platforms: ['instagram'],
				caption: 'Instagram draft missing required image',
				media: [],
				created_at: new Date().toISOString()
			},
			{
				id: 'post-failed',
				status: 'failed',
				post_target: 'page',
				platforms: ['facebook'],
				caption: 'Failed ride announcement to retry.',
				media: [],
				created_at: new Date().toISOString()
			},
			{
				id: 'post-sched-1',
				status: 'scheduled',
				post_target: 'page',
				platforms: ['facebook'],
				caption: 'Saturday morning community group ride along Rio Salado.',
				scheduled_for: tomorrow.toISOString(),
				media: [{ url: svgPoster, file_name: 'ride.png', mime_type: 'image/png' }],
				created_at: new Date().toISOString()
			},
			{
				id: 'post-sched-cancel',
				status: 'scheduled',
				post_target: 'page',
				platforms: ['facebook'],
				caption: 'Bike light clinic reminder scheduled for Thursday evening.',
				scheduled_for: tomorrow.toISOString(),
				media: [{ url: svgPoster, file_name: 'lights.png', mime_type: 'image/png' }],
				created_at: new Date().toISOString()
			},
			{
				id: 'post-draft-del',
				status: 'draft',
				post_target: 'page',
				platforms: ['facebook'],
				caption: 'Old draft to delete permanently.',
				media: [],
				created_at: new Date().toISOString()
			}
		],
		library: [
			{
				id: 'lib-item-1',
				post_target: 'page',
				caption: 'Reusable 3 Feet Please safe passing graphic.',
				media: [{ url: svgPoster, file_name: 'safe-passing.png', mime_type: 'image/png' }],
				usage: { usage_count: 2, posted: true }
			}
		],
		mutations: []
	};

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
		'virtual:social-studio-confirm-entry': `
			import { flushSync, mount } from 'svelte';
			import '/src/app.css';
			import SocialManagePage from '/src/routes/groups/[slug]/manage/social/+page.svelte';

			const root = document.getElementById('app');
			root.innerHTML = '<div class="app-shell"><main id="main-content" class="mx-auto min-w-0 max-w-6xl px-4 py-6"></main></div>';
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

	const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'social-studio-confirm-vite-'));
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
					name: 'social-studio-confirm-virtual',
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
					input: 'virtual:social-studio-confirm-entry',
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

	const pageDataJson = JSON.stringify({
		group: groupFixture,
		can_manage_social: true,
		is_claimed: true,
		session_user_id: 'owner-1'
	});

	/**
	 * @param {http.IncomingMessage} req
	 */
	const readJsonBody = (req) =>
		new Promise((resolveBody) => {
			let raw = '';
			req.on('data', (chunk) => {
				raw += String(chunk);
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
		const method = req.method || 'GET';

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
		if (reqUrl.pathname === `/api/groups/${slug}/social` && method === 'GET') {
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(
				JSON.stringify({
					data: { group: groupFixture, accounts: state.accounts, pending_connections: [] }
				})
			);
			return;
		}
		if (reqUrl.pathname === `/api/groups/${slug}/social/accounts/facebook` && method === 'DELETE') {
			state.mutations.push({ method, path: reqUrl.pathname });
			state.accounts = [{ platform: 'facebook', status: 'revoked' }];
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ data: { disconnected: true } }));
			return;
		}
		if (reqUrl.pathname === `/api/groups/${slug}/social/posts` && method === 'GET') {
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ data: state.posts }));
			return;
		}
		if (reqUrl.pathname === `/api/groups/${slug}/social/posts` && method === 'POST') {
			const body = await readJsonBody(req);
			state.mutations.push({ method, path: reqUrl.pathname, body });
			const created = {
				id: 'post-created-live',
				status: 'published',
				post_target: body?.post_target || 'page',
				platforms: body?.platforms || ['facebook'],
				caption: body?.caption || '',
				media: body?.media || [],
				created_at: new Date().toISOString()
			};
			state.posts = [created, ...state.posts];
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ data: created }));
			return;
		}
		const publishMatch = reqUrl.pathname.match(
			new RegExp(`^/api/groups/${slug}/social/posts/([^/]+)/(?:publish|retry)$`)
		);
		if (publishMatch && method === 'POST') {
			const postId = publishMatch[1];
			state.mutations.push({ method, path: reqUrl.pathname });
			state.posts = state.posts.map((post) =>
				post.id === postId ? { ...post, status: 'published' } : post
			);
			const updated = state.posts.find((post) => post.id === postId);
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ data: updated }));
			return;
		}
		const cancelMatch = reqUrl.pathname.match(
			new RegExp(`^/api/groups/${slug}/social/posts/([^/]+)/cancel$`)
		);
		if (cancelMatch && method === 'POST') {
			const postId = cancelMatch[1];
			state.mutations.push({ method, path: reqUrl.pathname });
			state.posts = state.posts.map((post) =>
				post.id === postId ? { ...post, status: 'cancelled' } : post
			);
			const updated = state.posts.find((post) => post.id === postId);
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ data: updated }));
			return;
		}
		const deletePostMatch = reqUrl.pathname.match(
			new RegExp(`^/api/groups/${slug}/social/posts/([^/]+)$`)
		);
		if (deletePostMatch && method === 'DELETE') {
			const postId = deletePostMatch[1];
			state.mutations.push({ method, path: reqUrl.pathname });
			state.posts = state.posts.filter((post) => post.id !== postId);
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ data: { deleted: true } }));
			return;
		}
		if (reqUrl.pathname === `/api/groups/${slug}/social/library` && method === 'GET') {
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ data: state.library }));
			return;
		}
		const deleteLibMatch = reqUrl.pathname.match(
			new RegExp(`^/api/groups/${slug}/social/library/([^/]+)$`)
		);
		if (deleteLibMatch && method === 'DELETE') {
			const itemId = deleteLibMatch[1];
			state.mutations.push({ method, path: reqUrl.pathname });
			state.library = state.library.filter((entry) => entry.id !== itemId);
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ data: { deleted: true } }));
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
	const screenshotDir = process.env.SOCIAL_STUDIO_CONFIRM_SCREENSHOT_DIR || '';
	if (screenshotDir) {
		fs.mkdirSync(screenshotDir, { recursive: true });
	}

	try {
		const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
		await context.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());
		const page = await context.newPage();
		/** @type {string[]} */
		const pageErrors = [];
		page.on('pageerror', (err) => pageErrors.push(String(err?.stack || err)));

		await page.goto(`${origin}/groups/${slug}/manage/social`, { waitUntil: 'load' });
		await page.waitForFunction(() => Reflect.get(window, '__SOCIAL_HARNESS_READY') === true);
		await page.getByRole('heading', { name: 'Content Calendar' }).waitFor();

		// Switch to Upcoming cards view
		await page.getByRole('button', { name: 'Upcoming' }).click();
		await page.getByText('Saturday morning community group ride along Rio Salado.').waitFor();

		const confirmDialog = page.locator('dialog.confirm-dialog[open]');

		// 1. Card-level Post Now: validation runs BEFORE opening confirmation dialog
		const invalidCard = page
			.locator('.card', { hasText: 'Instagram draft missing required image' })
			.last();
		await invalidCard.getByRole('button', { name: 'Post Now' }).click();
		assert.equal(
			await confirmDialog.count(),
			0,
			'invalid post must show validation error without opening confirmation dialog'
		);
		await page
			.getByText('This post includes Instagram but has no media. Add an image before posting.')
			.waitFor();
		assert.equal(state.mutations.length, 0);

		// Valid card Post Now -> dialog shows networks, post type, caption preview; Cancel sends no request
		const schedCard = page
			.locator('.card', { hasText: 'Saturday morning community group ride along Rio Salado.' })
			.last();
		await schedCard.getByRole('button', { name: 'Post Now' }).click();
		await confirmDialog.waitFor();
		const publishDialogText = (await confirmDialog.textContent()) || '';
		assert.match(publishDialogText, /Publish post now\?/);
		assert.match(publishDialogText, /Facebook/);
		assert.match(publishDialogText, /Page/);
		assert.match(publishDialogText, /Saturday morning community group ride/);
		assert.match(publishDialogText, /cannot be undone/i);

		await confirmDialog.getByRole('button', { name: 'Cancel' }).click();
		await confirmDialog.waitFor({ state: 'hidden' });
		assert.equal(state.mutations.length, 0);

		// Confirm card Post Now -> sends publish request
		await schedCard.getByRole('button', { name: 'Post Now' }).click();
		await confirmDialog.waitFor();
		await confirmDialog.getByRole('button', { name: 'Post Now' }).click();
		await confirmDialog.waitFor({ state: 'hidden' });
		assert.ok(
			state.mutations.some(
				(entry) =>
					entry.method === 'POST' &&
					entry.path === `/api/groups/${slug}/social/posts/post-sched-1/publish`
			)
		);

		const retryButton = page
			.locator('.card', { hasText: 'Failed ride announcement to retry.' })
			.last()
			.getByRole('button', { name: 'Retry', exact: true });
		const retryPath = `/api/groups/${slug}/social/posts/post-failed/retry`;
		await retryButton.click();
		await confirmDialog.waitFor();
		assert.match((await confirmDialog.textContent()) || '', /Retry publishing this post/);
		await confirmDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
		await confirmDialog.waitFor({ state: 'hidden' });
		assert.equal(state.mutations.filter((entry) => entry.path === retryPath).length, 0);

		await retryButton.click();
		await confirmDialog.getByRole('button', { name: 'Retry Publishing' }).click();
		await confirmDialog.waitFor({ state: 'hidden' });
		assert.equal(state.mutations.filter((entry) => entry.path === retryPath).length, 1);

		// 2. Scheduled post Cancel -> opens dialog stating it stops scheduled publish
		const cancelCard = page
			.locator('.card', { hasText: 'Bike light clinic reminder scheduled for Thursday evening.' })
			.last();
		await cancelCard.getByRole('button', { name: 'Cancel' }).click();
		await confirmDialog.waitFor();
		const cancelDialogText = (await confirmDialog.textContent()) || '';
		assert.match(cancelDialogText, /Cancel scheduled post\?/);
		assert.match(cancelDialogText, /stops the scheduled publish/i);
		await confirmDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
		await confirmDialog.waitFor({ state: 'hidden' });
		assert.equal(
			state.mutations.some((entry) => entry.path.endsWith('/post-sched-cancel/cancel')),
			false
		);

		await cancelCard.getByRole('button', { name: 'Cancel' }).click();
		await confirmDialog.waitFor();
		await confirmDialog.getByRole('button', { name: 'Cancel Scheduled Post' }).click();
		await confirmDialog.waitFor({ state: 'hidden' });
		assert.ok(
			state.mutations.some(
				(entry) =>
					entry.method === 'POST' &&
					entry.path === `/api/groups/${slug}/social/posts/post-sched-cancel/cancel`
			)
		);

		// 3. Post Delete -> opens dialog stating permanent deletion
		const deleteCard = page
			.locator('.card', { hasText: 'Old draft to delete permanently.' })
			.last();
		await deleteCard.getByRole('button', { name: 'Delete', exact: true }).click();
		await confirmDialog.waitFor();
		assert.match((await confirmDialog.textContent()) || '', /permanently deletes the post/i);
		await confirmDialog.getByRole('button', { name: 'Cancel' }).click();
		await confirmDialog.waitFor({ state: 'hidden' });
		assert.equal(
			state.mutations.some((entry) => entry.path.endsWith('/posts/post-draft-del')),
			false
		);

		await deleteCard.getByRole('button', { name: 'Delete', exact: true }).click();
		await confirmDialog.waitFor();
		await confirmDialog.getByRole('button', { name: 'Delete Post' }).click();
		await confirmDialog.waitFor({ state: 'hidden' });
		assert.ok(
			state.mutations.some(
				(entry) =>
					entry.method === 'DELETE' &&
					entry.path === `/api/groups/${slug}/social/posts/post-draft-del`
			)
		);

		// 4. Content Library Delete -> opens dialog stating permanent deletion
		const libCard = page
			.locator('.card', { hasText: 'Reusable 3 Feet Please safe passing graphic.' })
			.last();
		await libCard.getByRole('button', { name: 'Delete library item' }).click();
		await confirmDialog.waitFor();
		assert.match(
			(await confirmDialog.textContent()) || '',
			/permanently deletes the item from your Content Library/i
		);
		await confirmDialog.getByRole('button', { name: 'Cancel' }).click();
		await confirmDialog.waitFor({ state: 'hidden' });
		assert.equal(
			state.mutations.some((entry) => entry.path.endsWith('/library/lib-item-1')),
			false
		);

		await libCard.getByRole('button', { name: 'Delete library item' }).click();
		await confirmDialog.waitFor();
		await confirmDialog.getByRole('button', { name: 'Delete Item' }).click();
		await confirmDialog.waitFor({ state: 'hidden' });
		assert.ok(
			state.mutations.some(
				(entry) =>
					entry.method === 'DELETE' &&
					entry.path === `/api/groups/${slug}/social/library/lib-item-1`
			)
		);

		// 5. Composer Post Now -> validates first, stacks above composer, Escape preserves edits & focus
		await page.getByRole('button', { name: 'Schedule Content' }).click();
		const composerDialog = page.locator('dialog.composer-dialog[open]');
		await composerDialog.waitFor();

		const captionTextarea = composerDialog.locator('textarea.composer-textarea').first();
		await captionTextarea.fill('Live update from our Tempe bike lane ribbon cutting!');

		// Unselect Facebook to trigger validation failure before confirm dialog
		await composerDialog.locator('button.platform-chip', { hasText: 'Facebook' }).click();
		await composerDialog.getByRole('button', { name: 'Post Now' }).click();
		assert.equal(
			await confirmDialog.count(),
			0,
			'composer validation must block confirmation dialog when no networks are selected'
		);

		// Re-select Facebook -> Post Now opens confirmation dialog on top of composer
		await composerDialog.locator('button.platform-chip', { hasText: 'Facebook' }).click();
		await composerDialog.getByRole('button', { name: 'Post Now' }).click();
		await confirmDialog.waitFor();
		assert.equal(await composerDialog.count(), 1, 'composer dialog must remain open underneath');
		assert.match(
			(await confirmDialog.textContent()) || '',
			/Live update from our Tempe bike lane ribbon cutting!/
		);

		if (screenshotDir) {
			await page.screenshot({
				path: path.join(screenshotDir, 'social-studio-composer-post-now-confirm.png')
			});
		}

		// Escape cancels ONLY confirmation dialog, keeping composer open with unsaved edits intact
		await page.keyboard.press('Escape');
		await confirmDialog.waitFor({ state: 'hidden' });
		assert.equal(await composerDialog.count(), 1);
		assert.equal(
			await captionTextarea.inputValue(),
			'Live update from our Tempe bike lane ribbon cutting!'
		);
		assert.equal(
			state.mutations.some(
				(entry) => entry.method === 'POST' && entry.path === `/api/groups/${slug}/social/posts`
			),
			false
		);

		// Confirm composer Post Now -> sends publish_now request and closes composer
		await composerDialog.getByRole('button', { name: 'Post Now' }).click();
		await confirmDialog.waitFor();
		await confirmDialog.getByRole('button', { name: 'Post Now' }).click();
		await confirmDialog.waitFor({ state: 'hidden' });
		await composerDialog.waitFor({ state: 'hidden' });
		assert.ok(
			state.mutations.some(
				(entry) =>
					entry.method === 'POST' &&
					entry.path === `/api/groups/${slug}/social/posts` &&
					entry.body?.intent === 'publish_now'
			)
		);

		// 6. Account Disconnect -> separated from Reconnect, shows last-account workspace lockout warning
		await page.getByRole('button', { name: 'Manage Connections' }).click();
		await page.getByRole('heading', { name: 'Connect your social accounts' }).waitFor();

		const fbCard = page.locator('.card', { hasText: 'Tempe Bicycle Action Group Page' }).last();
		const reconnectBox = await fbCard.getByRole('link', { name: 'Reconnect' }).boundingBox();
		const disconnectBox = await fbCard.getByRole('button', { name: 'Disconnect' }).boundingBox();
		assert.ok(reconnectBox && disconnectBox, 'expected Reconnect and Disconnect bounding boxes');
		assert.ok(
			disconnectBox.x - (reconnectBox.x + reconnectBox.width) >= 16,
			`expected Disconnect to be visually separated from Reconnect (gap=${disconnectBox.x - (reconnectBox.x + reconnectBox.width)}px)`
		);

		await fbCard.getByRole('button', { name: 'Disconnect' }).click();
		await confirmDialog.waitFor();
		const disconnectDialogText = (await confirmDialog.textContent()) || '';
		assert.match(disconnectDialogText, /Disconnect Facebook\?/);
		assert.match(disconnectDialogText, /Tempe Bicycle Action Group Page/);
		assert.match(
			disconnectDialogText,
			/last active social account[\s\S]*hide the publishing workspace/i
		);

		if (screenshotDir) {
			await page.screenshot({
				path: path.join(screenshotDir, 'social-studio-disconnect-confirm.png')
			});
		}

		// Cancel leaves account connected and sends no DELETE
		await confirmDialog.getByRole('button', { name: 'Cancel' }).click();
		await confirmDialog.waitFor({ state: 'hidden' });
		assert.equal(
			state.mutations.some((entry) => entry.path.endsWith('/accounts/facebook')),
			false
		);
		assert.equal(await page.getByRole('heading', { name: 'Content Calendar' }).count(), 1);

		// Confirm disconnects account and hides workspace
		await fbCard.getByRole('button', { name: 'Disconnect' }).click();
		await confirmDialog.waitFor();
		await confirmDialog.getByRole('button', { name: 'Disconnect' }).click();
		await confirmDialog.waitFor({ state: 'hidden' });
		assert.ok(
			state.mutations.some(
				(entry) =>
					entry.method === 'DELETE' && entry.path === `/api/groups/${slug}/social/accounts/facebook`
			)
		);
		assert.equal(await page.getByRole('heading', { name: 'Content Calendar' }).count(), 0);

		assert.deepEqual(pageErrors, [], `Unexpected browser errors: ${pageErrors.join('\n')}`);
		await context.close();
	} finally {
		server.closeAllConnections?.();
		await new Promise((resolveClose) => server.close(() => resolveClose(undefined)));
		await browser.close();
	}
});

test('Calendar view and Content library filter segmented toggles expose role="group" and aria-pressed bindings, and composer panel carries dark class', () => {
	/**
	 * @param {any} element
	 * @param {string} name
	 */
	function getAttr(element, name) {
		return element.attributes?.find((entry) => entry.type === 'Attribute' && entry.name === name);
	}

	/**
	 * @param {any} attr
	 */
	function getStaticAttrText(attr) {
		if (!attr || !Array.isArray(attr.value)) return '';
		return attr.value
			.filter((part) => part.type === 'Text')
			.map((part) => part.data)
			.join('')
			.trim();
	}

	/**
	 * @param {any} attr
	 */
	function getExpressionAttrText(attr) {
		if (!attr) return '';
		if (attr.value && !Array.isArray(attr.value) && attr.value.type === 'ExpressionTag') {
			return source.slice(attr.value.expression.start, attr.value.expression.end).trim();
		}
		if (Array.isArray(attr.value)) {
			const exprTag = attr.value.find((part) => part.type === 'ExpressionTag');
			if (exprTag) {
				return source.slice(exprTag.expression.start, exprTag.expression.end).trim();
			}
		}
		return '';
	}

	/** @type {Map<string, any>} */
	const toggleGroups = new Map();
	/** @type {any} */
	let composerPanelElement = null;

	walkTemplate(ast.fragment, (node) => {
		if (node.type !== 'RegularElement') return;
		const role = getStaticAttrText(getAttr(node, 'role'));
		const ariaLabel = getStaticAttrText(getAttr(node, 'aria-label'));
		if (
			role === 'group' &&
			(ariaLabel === 'Calendar view' || ariaLabel === 'Content library filter')
		) {
			toggleGroups.set(ariaLabel, node);
		}
		const classes = getStaticClassValue(node).split(/\s+/).filter(Boolean);
		if (classes.includes('composer-panel')) {
			composerPanelElement = node;
		}
	});

	assert.ok(composerPanelElement, 'expected .composer-panel element');
	assert.ok(
		getStaticClassValue(composerPanelElement).split(/\s+/).includes('dark'),
		'expected .composer-panel to include dark class so dark: contrast tokens match its always-dark surface in light mode'
	);

	const expectedGroups = [
		{
			label: 'Calendar view',
			buttons: [
				{ text: 'Month', expr: "calendarView === 'month'" },
				{ text: 'Week', expr: "calendarView === 'week'" },
				{ text: 'Day', expr: "calendarView === 'day'" },
				{ text: 'Upcoming', expr: "calendarView === 'upcoming'" }
			]
		},
		{
			label: 'Content library filter',
			buttons: [
				{ text: 'All', expr: "contentLibraryFilter === 'all'" },
				{ text: 'Unused', expr: "contentLibraryFilter === 'unused'" },
				{ text: 'Scheduled', expr: "contentLibraryFilter === 'scheduled'" },
				{ text: 'Posted', expr: "contentLibraryFilter === 'posted'" }
			]
		}
	];

	for (const expected of expectedGroups) {
		const groupNode = toggleGroups.get(expected.label);
		assert.ok(groupNode, `expected role="group" container with aria-label="${expected.label}"`);
		/** @type {any[]} */
		const buttons = [];
		walkTemplate(groupNode.fragment, (child) => {
			if (child.type === 'RegularElement' && child.name === 'button') {
				buttons.push(child);
			}
		});
		assert.equal(
			buttons.length,
			expected.buttons.length,
			`expected ${expected.buttons.length} buttons inside "${expected.label}" group`
		);
		expected.buttons.forEach((btnSpec, idx) => {
			const buttonNode = buttons[idx];
			const buttonText = source.slice(buttonNode.start, buttonNode.end);
			assert.ok(
				buttonText.includes(btnSpec.text),
				`expected button ${idx} in "${expected.label}" to contain "${btnSpec.text}"`
			);
			const pressedExpr = getExpressionAttrText(getAttr(buttonNode, 'aria-pressed'));
			assert.equal(
				pressedExpr,
				btnSpec.expr,
				`expected "${btnSpec.text}" button to bind aria-pressed={${btnSpec.expr}}`
			);
		});
	}
});

test('Playwright verifies segmented toggle aria-pressed states and >= 4.5:1 contrast across light and dark themes', async (t) => {
	const browser = await launchBrowserOrSkip(t);
	if (!browser) return;

	const svgPoster =
		'data:image/svg+xml;utf8,' +
		encodeURIComponent(
			'<svg xmlns="http://www.w3.org/2000/svg" width="640" height="800" viewBox="0 0 640 800"><rect width="640" height="800" fill="#0f172a"/><rect x="64" y="96" width="512" height="608" fill="#2dd4bf"/></svg>'
		);

	const slug = 'tempe-bicycle-action-group';
	const groupFixture = {
		id: 'group-tbag',
		slug,
		name: 'Tempe Bicycle Action Group',
		city: 'Tempe',
		state_region: 'AZ',
		country: 'US',
		logo_url: svgPoster
	};

	const todayNineAm = new Date();
	todayNineAm.setHours(9, 0, 0, 0);

	const state = {
		connected: true,
		allowSyncComments: false,
		comments: /** @type {any[]} */ ([]),
		posts: [
			{
				id: 'post-publishing-story',
				status: 'publishing',
				post_target: 'story',
				platforms: ['instagram'],
				caption: 'Publishing now: morning Tempe bike lane story update.',
				scheduled_for: todayNineAm.toISOString(),
				media: [{ url: svgPoster, file_name: 'story.png', mime_type: 'image/png' }],
				created_at: todayNineAm.toISOString()
			},
			{
				id: 'post-draft-page',
				status: 'draft',
				post_target: 'page',
				platforms: ['facebook'],
				caption: 'Saved page post draft for contrast verification.',
				media: [{ url: svgPoster, file_name: 'page.png', mime_type: 'image/png' }],
				created_at: todayNineAm.toISOString()
			}
		],
		library: [
			{
				id: 'lib-story-1',
				post_target: 'story',
				caption: 'Story library graphic for contrast check.',
				media: [{ url: svgPoster, file_name: 'lib-story.png', mime_type: 'image/png' }],
				usage: { usage_count: 0 }
			},
			{
				id: 'lib-page-1',
				post_target: 'page',
				caption: 'Page library graphic for contrast check.',
				media: [{ url: svgPoster, file_name: 'lib-page.png', mime_type: 'image/png' }],
				usage: { usage_count: 1, scheduled: true }
			}
		]
	};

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
		'virtual:social-studio-contrast-entry': `
			import { flushSync, mount } from 'svelte';
			import '/src/app.css';
			import SocialManagePage from '/src/routes/groups/[slug]/manage/social/+page.svelte';

			const root = document.getElementById('app');
			root.innerHTML = '<div class="app-shell"><main id="main-content" class="mx-auto min-w-0 max-w-6xl px-4 py-6"></main></div>';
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

	const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'social-studio-contrast-vite-'));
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
					name: 'social-studio-contrast-virtual',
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
					input: 'virtual:social-studio-contrast-entry',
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

	const pageDataJson = JSON.stringify({
		group: groupFixture,
		can_manage_social: true,
		is_claimed: true,
		session_user_id: 'owner-1'
	});

	const server = http.createServer(async (req, res) => {
		const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
		const method = req.method || 'GET';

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
		if (reqUrl.pathname === `/api/groups/${slug}/social` && method === 'GET') {
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(
				JSON.stringify({
					data: {
						group: groupFixture,
						accounts: state.connected
							? [
									{
										platform: 'facebook',
										status: 'active',
										account_name: 'Tempe Bicycle Action Group Page'
									},
									{
										platform: 'instagram',
										status: 'active',
										username: 'biketempe'
									}
								]
							: [],
						pending_connections: []
					}
				})
			);
			return;
		}
		if (reqUrl.pathname === `/api/groups/${slug}/social/posts` && method === 'GET') {
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ data: state.posts }));
			return;
		}
		if (reqUrl.pathname === `/api/groups/${slug}/social/library` && method === 'GET') {
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ data: state.library }));
			return;
		}
		if (reqUrl.pathname === `/api/groups/${slug}/social/comments` && method === 'GET') {
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(
				JSON.stringify({
					data: {
						comments: state.comments,
						pagination: { offset: 0, limit: 20, total: state.comments.length }
					}
				})
			);
			return;
		}
		if (reqUrl.pathname === `/api/groups/${slug}/social/comments/sync` && method === 'POST') {
			if (state.allowSyncComments) {
				state.comments = [
					{
						id: 'comment-1',
						platform: 'facebook',
						post_id: 'post-publishing-story',
						author_name: 'Rider One',
						body: 'See you at the Saturday ride!',
						commented_at: todayNineAm.toISOString(),
						replies: []
					},
					{
						id: 'comment-2',
						platform: 'instagram',
						post_id: 'post-publishing-story',
						author_name: 'Rider Two',
						body: 'Bringing lights and snacks.',
						commented_at: todayNineAm.toISOString(),
						replies: []
					}
				];
			}
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ data: { summary: [] } }));
			return;
		}

		res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
		res.end(`<!doctype html>
<html lang="en" data-theme="3fp">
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
	const screenshotDir = process.env.SOCIAL_STUDIO_CONTRAST_SCREENSHOT_DIR || '';
	if (screenshotDir) {
		fs.mkdirSync(screenshotDir, { recursive: true });
	}

	try {
		const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
		const page = await context.newPage();
		/** @type {string[]} */
		const pageErrors = [];
		page.on('pageerror', (err) => pageErrors.push(err.message));

		/**
		 * Measures WCAG 2.1 contrast ratio for an element's foreground color against
		 * the composited stack of its own and ancestor background colors.
		 * @param {import('playwright').Locator} locator
		 * @param {string} label
		 */
		async function assertContrastAtLeast45(locator, label) {
			const metrics = await locator.evaluate((el) => {
				const canvas = document.createElement('canvas');
				canvas.width = 1;
				canvas.height = 1;
				const ctx = canvas.getContext('2d', { willReadFrequently: true });
				if (!ctx) throw new Error('Could not acquire 2d canvas context');

				const toRgba = (cssColor) => {
					ctx.clearRect(0, 0, 1, 1);
					ctx.fillStyle = 'rgba(0, 0, 0, 0)';
					ctx.fillStyle = cssColor;
					ctx.fillRect(0, 0, 1, 1);
					const data = ctx.getImageData(0, 0, 1, 1).data;
					return [data[0], data[1], data[2], data[3] / 255];
				};

				const compositeOver = (fg, bg) => {
					const a = fg[3];
					return [
						fg[0] * a + bg[0] * (1 - a),
						fg[1] * a + bg[1] * (1 - a),
						fg[2] * a + bg[2] * (1 - a),
						1
					];
				};

				const linearize = (channel) => {
					const s = channel / 255;
					return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
				};

				const contrastRatio = (fg, bg) => {
					const lumFg =
						0.2126 * linearize(fg[0]) + 0.7152 * linearize(fg[1]) + 0.0722 * linearize(fg[2]);
					const lumBg =
						0.2126 * linearize(bg[0]) + 0.7152 * linearize(bg[1]) + 0.0722 * linearize(bg[2]);
					const lighter = Math.max(lumFg, lumBg);
					const darker = Math.min(lumFg, lumBg);
					return (lighter + 0.05) / (darker + 0.05);
				};

				/** @type {Element[]} */
				const chain = [];
				/** @type {Element | null} */
				let current = el;
				while (current) {
					chain.push(current);
					current = current.parentElement;
				}
				chain.reverse();

				let bgRgba = toRgba(getComputedStyle(document.documentElement).backgroundColor);
				if (bgRgba[3] < 0.01) {
					bgRgba = document.documentElement.classList.contains('dark')
						? [18, 18, 18, 1]
						: [255, 255, 255, 1];
				}
				for (const node of chain) {
					const nodeBg = toRgba(getComputedStyle(node).backgroundColor);
					if (nodeBg[3] > 0.001) {
						bgRgba = compositeOver(nodeBg, bgRgba);
					}
				}

				const fgColor = getComputedStyle(el).color;
				const fgRgba = compositeOver(toRgba(fgColor), bgRgba);
				return {
					color: fgColor,
					bgRgba: bgRgba.slice(0, 3).map((v) => Math.round(v)),
					fgRgba: fgRgba.slice(0, 3).map((v) => Math.round(v)),
					ratio: contrastRatio(fgRgba, bgRgba)
				};
			});

			assert.ok(
				metrics.ratio >= 4.5,
				`Expected ${label} contrast >= 4.5:1, got ${metrics.ratio.toFixed(2)}:1 (fg rgb(${metrics.fgRgba.join(',')}) on bg rgb(${metrics.bgRgba.join(',')}))`
			);
		}

		await page.goto(`${origin}/groups/${slug}/manage/social`, { waitUntil: 'domcontentloaded' });
		await page.waitForFunction(() => Reflect.get(window, '__SOCIAL_HARNESS_READY') === true);
		await page.getByRole('heading', { name: 'Content Calendar' }).waitFor();

		// Verify Calendar view segmented toggle group and aria-pressed transitions
		const calendarGroup = page.getByRole('group', { name: 'Calendar view' });
		const calendarNames = ['Month', 'Week', 'Day', 'Upcoming'];
		for (const activeName of calendarNames) {
			await calendarGroup.getByRole('button', { name: activeName, exact: true }).click();
			for (const name of calendarNames) {
				const btn = calendarGroup.getByRole('button', { name, exact: true });
				assert.equal(
					await btn.getAttribute('aria-pressed'),
					name === activeName ? 'true' : 'false',
					`Calendar view "${name}" aria-pressed after selecting "${activeName}"`
				);
			}
		}
		await calendarGroup.getByRole('button', { name: 'Month', exact: true }).click();

		// Verify Content library filter segmented toggle group and aria-pressed transitions
		const libraryGroup = page.getByRole('group', { name: 'Content library filter' });
		const libraryNames = ['All', 'Unused', 'Scheduled', 'Posted'];
		for (const activeName of libraryNames) {
			await libraryGroup.getByRole('button', { name: activeName, exact: true }).click();
			for (const name of libraryNames) {
				const btn = libraryGroup.getByRole('button', { name, exact: true });
				assert.equal(
					await btn.getAttribute('aria-pressed'),
					name === activeName ? 'true' : 'false',
					`Content library filter "${name}" aria-pressed after selecting "${activeName}"`
				);
			}
		}
		await libraryGroup.getByRole('button', { name: 'All', exact: true }).click();

		/**
		 * Finish all finite CSS transitions and keyframe animations so computed styles
		 * and screenshots reflect settled states.
		 */
		async function finishFiniteAnimations() {
			await page.evaluate(async () => {
				await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
				for (const animation of document.getAnimations()) {
					const timing = animation.effect?.getComputedTiming?.();
					if (animation instanceof CSSTransition || (timing && Number.isFinite(timing.endTime))) {
						animation.finish();
					}
				}
				await new Promise((r) => requestAnimationFrame(r));
			});
		}

		/**
		 * @param {'light' | 'dark'} mode
		 */
		async function setTheme(mode) {
			await page.evaluate((nextMode) => {
				document.documentElement.classList.toggle('dark', nextMode === 'dark');
			}, mode);
			await finishFiniteAnimations();
		}

		// Verify contrast in light and dark themes across all connected workspace elements
		for (const theme of /** @type {const} */ (['light', 'dark'])) {
			await setTheme(theme);

			// Publishing status pill in Month calendar
			const publishingPill = page
				.locator('button.social-calendar-post-btn', { hasText: 'Publishing now:' })
				.filter({ visible: true })
				.first();
			await publishingPill.waitFor();
			await assertContrastAtLeast45(publishingPill, `${theme} publishing status pill`);

			// Content Library Story & Page badges (bg-surface-50-950)
			const storyLibBadge = page
				.locator('.card', { hasText: 'Story library graphic for contrast check.' })
				.locator('span', { hasText: /^Story$/ })
				.first();
			await assertContrastAtLeast45(storyLibBadge, `${theme} library Story badge`);

			const pageLibBadge = page
				.locator('.card', { hasText: 'Page library graphic for contrast check.' })
				.locator('span', { hasText: /^Page$/ })
				.first();
			await assertContrastAtLeast45(pageLibBadge, `${theme} library Page badge`);

			// Comments header empty status copy and .comments-empty icon, heading & copy
			const commentsHeaderCopy = page.locator('.comments-header p').first();
			await assertContrastAtLeast45(commentsHeaderCopy, `${theme} comments header empty copy`);

			const commentsEmptyIcon = page.locator('.comments-empty .empty-icon svg').first();
			await assertContrastAtLeast45(commentsEmptyIcon, `${theme} comments empty icon`);

			const commentsEmptyHeading = page.locator('.comments-empty h4').first();
			await assertContrastAtLeast45(commentsEmptyHeading, `${theme} comments empty heading`);

			const commentsEmptyCopy = page.locator('.comments-empty p').first();
			await assertContrastAtLeast45(commentsEmptyCopy, `${theme} comments empty copy`);

			if (screenshotDir) {
				await finishFiniteAnimations();
				await page.screenshot({
					path: path.join(screenshotDir, `social-studio-contrast-${theme}.png`),
					fullPage: true
				});
			}

			// Open composer modal to verify active Post Type toggle & preview header badges
			await page.getByRole('button', { name: 'Schedule Content' }).click();
			const composerDialog = page.locator('dialog.composer-dialog[open]');
			await composerDialog.waitFor();

			const postTypeGroup = composerDialog.getByRole('group', { name: 'Post Type' });
			const pageToggle = postTypeGroup.getByRole('button', { name: 'Page', exact: true });
			const storyToggle = postTypeGroup.getByRole('button', { name: 'Story', exact: true });

			await pageToggle.click();
			await finishFiniteAnimations();
			assert.equal(await pageToggle.getAttribute('aria-pressed'), 'true');
			await assertContrastAtLeast45(pageToggle, `${theme} active Post Type Page toggle`);
			const previewPageBadge = composerDialog
				.locator('.composer-preview__header span', { hasText: /^Page$/ })
				.first();
			await assertContrastAtLeast45(previewPageBadge, `${theme} composer preview Page badge`);

			await storyToggle.click();
			await finishFiniteAnimations();
			assert.equal(await storyToggle.getAttribute('aria-pressed'), 'true');
			await assertContrastAtLeast45(storyToggle, `${theme} active Post Type Story toggle`);
			const previewStoryBadge = composerDialog
				.locator('.composer-preview__header span', { hasText: /^Story$/ })
				.first();
			await assertContrastAtLeast45(previewStoryBadge, `${theme} composer preview Story badge`);

			if (screenshotDir) {
				await page.screenshot({
					path: path.join(screenshotDir, `social-studio-composer-contrast-${theme}.png`)
				});
			}

			await pageToggle.click();
			await composerDialog.locator('button.composer-close-btn').click();
			await composerDialog.waitFor({ state: 'hidden' });
		}

		// Sync comments to populate comments header page-range spans and verify in both themes
		state.allowSyncComments = true;
		await page.getByRole('button', { name: 'Sync Comments Now' }).click();
		await page.locator('.comments-header p', { hasText: 'Showing' }).waitFor();
		for (const theme of /** @type {const} */ (['light', 'dark'])) {
			await setTheme(theme);

			const commentsHeaderCopy = page.locator('.comments-header p').first();
			await assertContrastAtLeast45(commentsHeaderCopy, `${theme} comments header populated copy`);
			const rangeSpans = commentsHeaderCopy.locator('span');
			assert.equal(await rangeSpans.count(), 2, 'expected two page-range spans in Comments header');
			await assertContrastAtLeast45(rangeSpans.nth(0), `${theme} comments header range span`);
			await assertContrastAtLeast45(rangeSpans.nth(1), `${theme} comments header total span`);
		}

		// Disconnected view: verify saved posts & saved library items badges on bg-surface-100-900
		state.connected = false;
		await page.goto(`${origin}/groups/${slug}/manage/social`, { waitUntil: 'domcontentloaded' });
		await page.waitForFunction(() => Reflect.get(window, '__SOCIAL_HARNESS_READY') === true);
		const savedDetails = page.locator('details', { hasText: 'Saved posts' }).first();
		await savedDetails.locator('summary').click();

		for (const theme of /** @type {const} */ (['light', 'dark'])) {
			await setTheme(theme);

			const savedPostStoryBadge = savedDetails
				.locator('.card', { hasText: 'Publishing now: morning Tempe bike lane story update.' })
				.locator('span', { hasText: /^Story$/ })
				.first();
			await assertContrastAtLeast45(savedPostStoryBadge, `${theme} saved post Story badge`);

			const savedPostPageBadge = savedDetails
				.locator('.card', { hasText: 'Saved page post draft for contrast verification.' })
				.locator('span', { hasText: /^Page$/ })
				.first();
			await assertContrastAtLeast45(savedPostPageBadge, `${theme} saved post Page badge`);

			const savedLibStoryBadge = savedDetails
				.locator('.card', { hasText: 'Story library graphic for contrast check.' })
				.locator('span', { hasText: /^Story$/ })
				.first();
			await assertContrastAtLeast45(savedLibStoryBadge, `${theme} saved library Story badge`);

			const savedLibPageBadge = savedDetails
				.locator('.card', { hasText: 'Page library graphic for contrast check.' })
				.locator('span', { hasText: /^Page$/ })
				.first();
			await assertContrastAtLeast45(savedLibPageBadge, `${theme} saved library Page badge`);
		}

		assert.deepEqual(pageErrors, [], `Unexpected browser errors: ${pageErrors.join('\n')}`);
		await context.close();
	} finally {
		server.closeAllConnections?.();
		await new Promise((resolveClose) => server.close(() => resolveClose(undefined)));
		await browser.close();
	}
});

test('saved-items disclosure summary styles adapt to light mode and keep dark values', () => {
	const declarations = (selector) => mergedDeclarations(findTopLevelRules(selector));
	const flat = (value) => value?.replace(/\s+/g, ' ');

	assert.equal(
		flat(declarations('.saved-items-disclosure__summary:hover').get('background')),
		'light-dark( var(--color-surface-200), color-mix(in oklab, var(--color-surface-800) 65%, transparent) )'
	);
	assert.equal(
		declarations('.saved-items-disclosure[open] .saved-items-disclosure__summary').get(
			'border-bottom'
		),
		'1px solid light-dark(var(--color-surface-300), var(--color-surface-700))'
	);
	assert.equal(
		declarations('.saved-items-disclosure__meta').get('color'),
		'light-dark(var(--color-surface-700), var(--color-surface-400))'
	);
});
