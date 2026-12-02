import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { focusScrollTarget, isElementVisibleAndFocusable } from '#lib/client/focusTarget.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/**
 * @param {string} tagName
 * @param {{ id?: string, attrs?: Record<string, string>, open?: boolean, rectHeight?: number }} [options]
 * @returns {any}
 */
function createMockElement(tagName, { id = '', attrs = {}, open = false, rectHeight = 40 } = {}) {
	const attributes = new Map(Object.entries(attrs).map(([k, v]) => [k, String(v)]));
	if (id) attributes.set('id', id);
	const focusCalls = [];
	const scrollCalls = [];
	const children = [];

	const el = {
		tagName: String(tagName).toUpperCase(),
		nodeName: String(tagName).toUpperCase(),
		id,
		open,
		disabled: attributes.has('disabled'),
		isContentEditable: false,
		parentElement: null,
		children,
		style: {
			scrollMarginTop: ''
		},
		focusCalls,
		scrollCalls,
		appendChild(child) {
			child.parentElement = el;
			children.push(child);
			return child;
		},
		hasAttribute(name) {
			return attributes.has(name);
		},
		getAttribute(name) {
			return attributes.has(name) ? attributes.get(name) : null;
		},
		setAttribute(name, value) {
			attributes.set(name, String(value));
		},
		focus(options) {
			focusCalls.push(options);
		},
		scrollIntoView(options) {
			scrollCalls.push(options);
		},
		contains(other) {
			let cur = other;
			while (cur) {
				if (cur === el) return true;
				cur = cur.parentElement;
			}
			return false;
		},
		getBoundingClientRect() {
			return { top: 0, bottom: rectHeight, left: 0, right: 320, width: 320, height: rectHeight };
		}
	};

	return el;
}

test('focusTarget.js stays free of $app/* imports and is re-exported from navigation.js', () => {
	const focusTargetSource = fs.readFileSync(
		path.join(repoRoot, 'src/lib/client/focusTarget.js'),
		'utf8'
	);
	assert.doesNotMatch(focusTargetSource, /\$app\//);

	const navigationSource = fs.readFileSync(
		path.join(repoRoot, 'src/lib/client/navigation.js'),
		'utf8'
	);
	assert.match(
		navigationSource,
		/import\s*\{[^}]*\bfocusScrollTarget\b[^}]*\}\s*from\s*['"]#lib\/client\/focusTarget\.js['"]/
	);
	assert.match(navigationSource, /\bfocusScrollTarget\b/);
	assert.match(navigationSource, /\bisElementVisibleAndFocusable\b/);
});

test('focusScrollTarget opens ancestor <details> and focuses child <summary> when target is <details>', () => {
	const outerDetails = createMockElement('details', { id: 'outer-details', open: false });
	const targetDetails = createMockElement('details', { id: 'chapter-4', open: false });
	const summary = createMockElement('summary');
	const nestedDetails = createMockElement('details', { id: 'nested', open: false });
	const nestedSummary = createMockElement('summary');
	nestedDetails.appendChild(nestedSummary);
	targetDetails.appendChild(summary);
	targetDetails.appendChild(nestedDetails);
	outerDetails.appendChild(targetDetails);

	const doc = {
		getElementById(id) {
			return id === 'chapter-4' ? targetDetails : null;
		}
	};
	const win = {
		matchMedia: () => ({ matches: false })
	};

	const focused = focusScrollTarget('#chapter-4', { doc, win });
	assert.equal(focused, summary);
	assert.equal(outerDetails.open, true);
	assert.equal(targetDetails.open, true);
	assert.equal(nestedDetails.open, false);
	assert.equal(summary.hasAttribute('tabindex'), false);
	assert.deepEqual(summary.focusCalls, [{ preventScroll: true }]);
	assert.deepEqual(targetDetails.scrollCalls, [{ behavior: 'smooth', block: 'start' }]);
});

test('focusScrollTarget opens ancestor <details>, assigns tabindex="-1" to non-focusable targets, and respects prefers-reduced-motion', () => {
	const chapterDetails = createMockElement('details', { id: 'chapter-4', open: false });
	const heading = createMockElement('h3', { id: 'section-18' });
	chapterDetails.appendChild(heading);

	const doc = {
		getElementById(id) {
			return id === 'section-18' ? heading : null;
		}
	};
	const reducedWin = {
		matchMedia: (query) => ({ matches: query === '(prefers-reduced-motion: reduce)' })
	};

	const focused = focusScrollTarget('section-18', { doc, win: reducedWin });
	assert.equal(focused, heading);
	assert.equal(chapterDetails.open, true);
	assert.equal(heading.getAttribute('tabindex'), '-1');
	assert.deepEqual(heading.focusCalls, [{ preventScroll: true }]);
	assert.deepEqual(heading.scrollCalls, [{ behavior: 'instant', block: 'start' }]);
});

test('focusScrollTarget preserves native focusability and explicit tabindex attributes without overwriting them', () => {
	const pathwayBtn = createMockElement('button', { id: 'pathway-passing' });
	const panelDiv = createMockElement('div', { id: 'panel-evidence', attrs: { tabindex: '-1' } });
	const customZero = createMockElement('div', { id: 'custom-stop', attrs: { tabindex: '0' } });

	const win = { matchMedia: () => ({ matches: true }) };

	focusScrollTarget(pathwayBtn, { win });
	assert.equal(pathwayBtn.hasAttribute('tabindex'), false);
	assert.deepEqual(pathwayBtn.focusCalls, [{ preventScroll: true }]);

	focusScrollTarget(panelDiv, { win });
	assert.equal(panelDiv.getAttribute('tabindex'), '-1');
	assert.deepEqual(panelDiv.focusCalls, [{ preventScroll: true }]);

	focusScrollTarget(customZero, { win });
	assert.equal(customZero.getAttribute('tabindex'), '0');
	assert.deepEqual(customZero.focusCalls, [{ preventScroll: true }]);
});

test('focusScrollTarget raises scroll-margin-top when target lacks clearance for sticky headers and handles missing targets', () => {
	const appHeader = createMockElement('header', { rectHeight: 73 });
	const modeBar = createMockElement('div', { rectHeight: 59 });
	const unmarginedHeading = createMockElement('h2', { id: 'campaign-planner-title' });
	const marginedSection = createMockElement('section', { id: 'r42-chart' });

	const styles = new Map([
		[appHeader, { display: 'flex', visibility: 'visible', position: 'sticky', top: '0px' }],
		[modeBar, { display: 'grid', visibility: 'visible', position: 'sticky', top: '73px' }],
		[unmarginedHeading, { scrollMarginTop: '0px' }],
		[marginedSection, { scrollMarginTop: '144px' }]
	]);

	const doc = {
		querySelectorAll: () => [appHeader, modeBar],
		getElementById: (id) =>
			id === 'campaign-planner-title'
				? unmarginedHeading
				: id === 'r42-chart'
					? marginedSection
					: null
	};
	const win = {
		innerHeight: 800,
		getComputedStyle: (el) => styles.get(el) ?? null,
		matchMedia: () => ({ matches: true })
	};

	focusScrollTarget('campaign-planner-title', { doc, win });
	assert.equal(unmarginedHeading.style.scrollMarginTop, '144px');
	assert.equal(unmarginedHeading.getAttribute('tabindex'), '-1');

	focusScrollTarget('r42-chart', { doc, win });
	assert.equal(marginedSection.style.scrollMarginTop, '');
	assert.equal(marginedSection.getAttribute('tabindex'), '-1');

	assert.equal(focusScrollTarget('does-not-exist', { doc, win }), null);
	assert.equal(focusScrollTarget('', { doc, win }), null);
	assert.equal(focusScrollTarget('#road-id', { doc: undefined, win: undefined }), null);
});

test('isElementVisibleAndFocusable rejects hidden, inert, disabled, detached, and overflow-clipped triggers', () => {
	const calendarTable = createMockElement('div');
	const dayCell = createMockElement('div');
	const triggerBtn = createMockElement('button');
	dayCell.appendChild(triggerBtn);
	calendarTable.appendChild(dayCell);

	const styles = new Map([
		[calendarTable, { display: 'flex', visibility: 'visible', opacity: '1' }],
		[
			dayCell,
			{
				display: 'flex',
				visibility: 'visible',
				opacity: '1',
				overflowX: 'hidden',
				overflowY: 'hidden'
			}
		],
		[triggerBtn, { display: 'inline-flex', visibility: 'visible', opacity: '1' }]
	]);
	const win = {
		getComputedStyle: (el) => styles.get(el) ?? null
	};

	dayCell.getBoundingClientRect = () => ({
		top: 0,
		bottom: 96,
		left: 0,
		right: 88,
		width: 88,
		height: 96
	});
	triggerBtn.getBoundingClientRect = () => ({
		top: 70,
		bottom: 92,
		left: 4,
		right: 84,
		width: 80,
		height: 22
	});

	assert.equal(isElementVisibleAndFocusable(triggerBtn, { win }), true);

	// 1. Ancestor hidden via @media (max-width: 599px) display: none
	styles.set(calendarTable, { display: 'none', visibility: 'visible', opacity: '1' });
	assert.equal(isElementVisibleAndFocusable(triggerBtn, { win }), false);
	styles.set(calendarTable, { display: 'flex', visibility: 'visible', opacity: '1' });

	// 2. Clipped out of .day-cell overflow: hidden under text zoom (including >50% partial clip)
	triggerBtn.getBoundingClientRect = () => ({
		top: 90,
		bottom: 112,
		left: 4,
		right: 84,
		width: 80,
		height: 22
	});
	assert.equal(isElementVisibleAndFocusable(triggerBtn, { win }), false);
	triggerBtn.getBoundingClientRect = () => ({
		top: 95,
		bottom: 125,
		left: 4,
		right: 84,
		width: 80,
		height: 30
	});
	assert.equal(isElementVisibleAndFocusable(triggerBtn, { win }), false);
	triggerBtn.getBoundingClientRect = () => ({
		top: 70,
		bottom: 92,
		left: 4,
		right: 84,
		width: 80,
		height: 22
	});

	// 3. Disabled, inert ancestor, detached element, and non-focusable div without tabindex
	triggerBtn.disabled = true;
	assert.equal(isElementVisibleAndFocusable(triggerBtn, { win }), false);
	triggerBtn.disabled = false;

	calendarTable.inert = true;
	assert.equal(isElementVisibleAndFocusable(triggerBtn, { win }), false);
	calendarTable.inert = false;

	triggerBtn.isConnected = false;
	assert.equal(isElementVisibleAndFocusable(triggerBtn, { win }), false);
	triggerBtn.isConnected = true;

	const plainDiv = createMockElement('div');
	assert.equal(isElementVisibleAndFocusable(plainDiv, { win }), false);
	plainDiv.setAttribute('tabindex', '-1');
	assert.equal(isElementVisibleAndFocusable(plainDiv, { win }), true);
});

test('focusScrollTarget clears fixed parent microsite headers for same-origin iframes and ignores cross-origin errors', () => {
	const micrositeNav = createMockElement('header', { rectHeight: 76 });
	const iframeEl = createMockElement('iframe', { rectHeight: 580 });
	iframeEl.getBoundingClientRect = () => ({
		top: 4,
		bottom: 584,
		left: 0,
		right: 360,
		width: 360,
		height: 580
	});

	const parentScrollCalls = [];
	const parentStyles = new Map([
		[micrositeNav, { display: 'block', visibility: 'visible', position: 'fixed', top: '0px' }]
	]);
	const parentWin = {
		innerHeight: 300,
		getComputedStyle: (el) => parentStyles.get(el) ?? null,
		scrollBy(opts) {
			parentScrollCalls.push(opts);
		}
	};
	parentWin.document = {
		querySelectorAll: () => [micrositeNav]
	};

	const calendarWrap = createMockElement('div', {
		id: 'calendar-wrap',
		attrs: { tabindex: '-1' },
		rectHeight: 320
	});
	calendarWrap.getBoundingClientRect = () => ({
		top: 12,
		bottom: 332,
		left: 12,
		right: 348,
		width: 336,
		height: 320
	});

	const childDoc = {
		querySelectorAll: () => [],
		getElementById: () => calendarWrap
	};
	const childWin = {
		innerHeight: 580,
		frameElement: iframeEl,
		parent: parentWin,
		getComputedStyle: () => ({ scrollMarginTop: '12px' }),
		matchMedia: () => ({ matches: false })
	};

	focusScrollTarget(calendarWrap, { doc: childDoc, win: childWin, behavior: 'instant' });
	// targetTopInParent = 4 + 12 = 16; desiredMinTop = 76 + 12 = 88 -> scrollBy -72px
	assert.deepEqual(parentScrollCalls, [{ top: -72, behavior: 'instant' }]);

	// Cross-origin parent access throwing SecurityError must not throw
	const crossOriginWin = {
		innerHeight: 580,
		get frameElement() {
			throw new Error('SecurityError: Blocked a frame from accessing a cross-origin frame.');
		},
		getComputedStyle: () => ({ scrollMarginTop: '12px' }),
		matchMedia: () => ({ matches: true })
	};
	assert.doesNotThrow(() => {
		focusScrollTarget(calendarWrap, { doc: childDoc, win: crossOriginWin });
	});
});
