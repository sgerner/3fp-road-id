import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { focusScrollTarget } from '#lib/client/focusTarget.js';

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
		/import\s*\{\s*focusScrollTarget\s*\}\s*from\s*['"]#lib\/client\/focusTarget\.js['"]/
	);
	assert.match(navigationSource, /\bfocusScrollTarget\b/);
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
