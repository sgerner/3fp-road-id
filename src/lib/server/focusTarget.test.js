import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
	focusScrollTarget,
	isElementVisibleAndFocusable,
	observeFocusEviction
} from '#lib/client/focusTarget.js';
import { rankContainerFocusFallbacks } from '#lib/ui/formControlHelpers.js';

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
	assert.match(navigationSource, /\bobserveFocusEviction\b/);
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

/**
 * Helper to create an interactive mock document + MutationObserver for `observeFocusEviction` tests.
 */
function createObserverTestEnv() {
	const body = createMockElement('body');
	body.isConnected = true;

	/** @type {Map<string, Set<(event: any) => void>>} */
	const listeners = new Map();
	/** @type {Array<() => void>} */
	const microtasks = [];
	/** @type {{ callback: (() => void) | null, observedTarget: any, observedOptions: any, disconnected: boolean }} */
	const observerState = {
		callback: null,
		observedTarget: null,
		observedOptions: null,
		disconnected: false
	};

	class MockMutationObserver {
		/** @param {() => void} cb */
		constructor(cb) {
			observerState.callback = cb;
			observerState.disconnected = false;
		}
		/**
		 * @param {any} target
		 * @param {any} opts
		 */
		observe(target, opts) {
			observerState.observedTarget = target;
			observerState.observedOptions = opts;
		}
		disconnect() {
			observerState.disconnected = true;
		}
	}

	/** @type {any} */
	const doc = {
		body,
		documentElement: createMockElement('html'),
		activeElement: body,
		/**
		 * @param {string} type
		 * @param {(event: any) => void} fn
		 */
		addEventListener(type, fn) {
			if (!listeners.has(type)) listeners.set(type, new Set());
			listeners.get(type)?.add(fn);
		},
		/**
		 * @param {string} type
		 * @param {(event: any) => void} fn
		 */
		removeEventListener(type, fn) {
			listeners.get(type)?.delete(fn);
		},
		/**
		 * @param {string} type
		 * @param {any} event
		 */
		dispatch(type, event = {}) {
			for (const fn of listeners.get(type) ?? []) {
				fn(event);
			}
		},
		/** @param {string} selector */
		querySelector(selector) {
			const cleanId = selector.startsWith('#') ? selector.slice(1) : '';
			/** @type {any[]} */
			const stack = [...body.children];
			while (stack.length) {
				const node = stack.shift();
				if (cleanId && node.id === cleanId) return node;
				if (node.children?.length) stack.push(...node.children);
			}
			return null;
		},
		/** @param {string} id */
		getElementById(id) {
			return doc.querySelector(`#${id}`);
		}
	};

	/**
	 * Wire focus() on a mock element to update doc.activeElement and emit focusin.
	 * @param {any} el
	 */
	function wireElement(el) {
		el.isConnected = true;
		el.querySelector = (selector) => {
			const cleanId = selector.startsWith('#') ? selector.slice(1) : '';
			/** @type {any[]} */
			const stack = [...el.children];
			while (stack.length) {
				const node = stack.shift();
				if (cleanId && node.id === cleanId) return node;
				if (node.children?.length) stack.push(...node.children);
			}
			return null;
		};
		const origFocus = el.focus;
		el.focus = (opts) => {
			origFocus(opts);
			doc.activeElement = el;
			doc.dispatch('focusin', { target: el });
		};
		return el;
	}

	/**
	 * @param {any} parent
	 * @param {any} child
	 */
	function detach(parent, child) {
		const idx = parent.children.indexOf(child);
		if (idx !== -1) parent.children.splice(idx, 1);
		child.parentElement = null;
		child.isConnected = false;
		if (doc.activeElement === child) {
			doc.activeElement = body;
		}
	}

	function triggerMutation() {
		observerState.callback?.();
		while (microtasks.length) {
			const fn = microtasks.shift();
			fn?.();
		}
	}

	const win = {
		getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
		matchMedia: () => ({ matches: true })
	};

	return {
		body,
		doc,
		win,
		observerState,
		MockMutationObserver,
		scheduleMicrotask: (/** @type {() => void} */ cb) => microtasks.push(cb),
		wireElement,
		detach,
		triggerMutation,
		listeners
	};
}

test('rankContainerFocusFallbacks prioritizes paired input/select in search and filter containers', () => {
	const searchInput = createMockElement('input', {
		id: 'ride-search',
		attrs: { type: 'search', 'aria-label': 'Search rides' }
	});
	const countrySelect = createMockElement('select', {
		id: 'ride-country',
		attrs: { 'aria-label': 'Country' }
	});
	const submitBtn = createMockElement('button', {
		id: 'run-search',
		attrs: { 'aria-label': 'Run ride search' }
	});

	const inputCandidates = [submitBtn, countrySelect, searchInput];
	const ranked = rankContainerFocusFallbacks(inputCandidates, {
		containerTag: 'DIV',
		containerClass: 'search-bar',
		triggerTag: 'BUTTON',
		triggerLabel: 'Clear search',
		siblingIndex: 1
	});

	assert.equal(ranked[0], searchInput);
	assert.equal(ranked[1], countrySelect);
	assert.equal(ranked[2], submitBtn);
	// Must not mutate caller array
	assert.deepEqual(inputCandidates, [submitBtn, countrySelect, searchInput]);
});

test('rankContainerFocusFallbacks prioritizes surviving same-index button in list containers', () => {
	const row0Remove = createMockElement('button', {
		id: 'rm-0',
		attrs: { 'aria-label': 'Remove Jersey' }
	});
	const row1Remove = createMockElement('button', {
		id: 'rm-1',
		attrs: { 'aria-label': 'Remove Cap' }
	});
	const row2Remove = createMockElement('button', {
		id: 'rm-2',
		attrs: { 'aria-label': 'Remove Socks' }
	});

	// Removing middle row at siblingIndex 1 -> surviving slot 1 (row1Remove) ranks first
	const rankedMiddle = rankContainerFocusFallbacks([row0Remove, row1Remove, row2Remove], {
		containerTag: 'UL',
		triggerTag: 'BUTTON',
		triggerLabel: 'Remove Bottle',
		siblingIndex: 1
	});
	assert.equal(rankedMiddle[0], row1Remove);

	// Removing last row at siblingIndex 5 (out of bounds for 2 survivors) -> clamps to last survivor
	const rankedLast = rankContainerFocusFallbacks([row0Remove, row1Remove], {
		containerTag: 'UL',
		triggerTag: 'BUTTON',
		triggerLabel: 'Remove Socks',
		siblingIndex: 5
	});
	assert.equal(rankedLast[0], row1Remove);
});

test('observeFocusEviction recovers focus on DOM unmount and disabled toggle with scroll: false', () => {
	const env = createObserverTestEnv();
	const searchWrap = env.wireElement(createMockElement('div'));
	searchWrap.className = 'search-input-wrap';
	const searchInput = env.wireElement(
		createMockElement('input', { id: 'q', attrs: { type: 'search' } })
	);
	const clearBtn = env.wireElement(
		createMockElement('button', { id: 'clear', attrs: { 'aria-label': 'Clear search' } })
	);
	const submitBtn = env.wireElement(
		createMockElement('button', { id: 'submit', attrs: { 'aria-label': 'Run search' } })
	);
	searchWrap.appendChild(searchInput);
	searchWrap.appendChild(clearBtn);
	searchWrap.appendChild(submitBtn);
	env.body.appendChild(searchWrap);

	const cleanup = observeFocusEviction(env.doc, {
		win: env.win,
		MutationObserverImpl: env.MockMutationObserver,
		scheduleMicrotask: env.scheduleMicrotask
	});

	assert.equal(env.observerState.observedTarget, env.body);
	assert.deepEqual(env.observerState.observedOptions, {
		childList: true,
		subtree: true,
		attributes: true,
		attributeFilter: ['disabled', 'hidden', 'inert']
	});

	// 1. Unmount active clear button -> recovers to paired search input with preventScroll: true and no scrollIntoView
	clearBtn.focus();
	env.doc.dispatch('keydown', { key: 'Enter' });
	env.detach(searchWrap, clearBtn);
	env.triggerMutation();

	assert.equal(env.doc.activeElement, searchInput);
	assert.deepEqual(searchInput.focusCalls, [{ preventScroll: true }]);
	assert.deepEqual(searchInput.scrollCalls, []);

	// 2. Self-disabling "Add option" button -> recovers to paired draft input
	const draftRow = env.wireElement(createMockElement('div'));
	const draftInput = env.wireElement(
		createMockElement('input', { id: 'draft', attrs: { type: 'text' } })
	);
	const addBtn = env.wireElement(
		createMockElement('button', { id: 'add-opt', attrs: { 'aria-label': 'Add option' } })
	);
	draftRow.appendChild(draftInput);
	draftRow.appendChild(addBtn);
	env.body.appendChild(draftRow);

	addBtn.focus();
	addBtn.disabled = true;
	addBtn.setAttribute('disabled', '');
	env.doc.activeElement = env.body;
	env.triggerMutation();

	assert.equal(env.doc.activeElement, draftInput);
	assert.deepEqual(draftInput.focusCalls, [{ preventScroll: true }]);
	assert.deepEqual(draftInput.scrollCalls, []);

	cleanup();
	assert.equal(env.observerState.disconnected, true);
	assert.equal(env.listeners.get('focusin')?.size ?? 0, 0);
	assert.equal(env.listeners.get('keydown')?.size ?? 0, 0);
	assert.equal(env.listeners.get('pointerdown')?.size ?? 0, 0);
});

test('observeFocusEviction respects intentional focus transfers, data-focus-fallback, open/closed dialogs, and shouldSkip', () => {
	const env = createObserverTestEnv();

	// 1. Intentional focus transfer: handler moves focus to customTarget before microtask runs
	const bar = env.wireElement(createMockElement('div'));
	const trigger = env.wireElement(createMockElement('button', { id: 'trigger' }));
	const sibling = env.wireElement(createMockElement('button', { id: 'sibling' }));
	const intentionalTarget = env.wireElement(createMockElement('button', { id: 'intentional' }));
	bar.appendChild(trigger);
	bar.appendChild(sibling);
	env.body.appendChild(bar);
	env.body.appendChild(intentionalTarget);

	let skipFlag = false;
	const cleanup = observeFocusEviction(env.doc, {
		win: env.win,
		shouldSkip: () => skipFlag,
		MutationObserverImpl: env.MockMutationObserver,
		scheduleMicrotask: env.scheduleMicrotask
	});

	trigger.focus();
	env.detach(bar, trigger);
	intentionalTarget.focus();
	env.triggerMutation();
	assert.equal(env.doc.activeElement, intentionalTarget);
	assert.equal(sibling.focusCalls.length, 0);

	// 2. Explicit data-focus-fallback="#custom-heading" on trigger
	const customHeading = env.wireElement(createMockElement('h2', { id: 'custom-heading' }));
	const customBtn = env.wireElement(
		createMockElement('button', {
			id: 'custom-btn',
			attrs: { 'data-focus-fallback': '#custom-heading' }
		})
	);
	bar.appendChild(customBtn);
	env.body.appendChild(customHeading);

	customBtn.focus();
	env.detach(bar, customBtn);
	env.triggerMutation();
	assert.equal(env.doc.activeElement, customHeading);
	assert.equal(customHeading.getAttribute('tabindex'), '-1');

	// 3. Open <dialog> containment (WCAG F85): never escape to outside controls, even if data-focus-fallback points outside
	const dialog = env.wireElement(
		createMockElement('dialog', { id: 'mobile-cart-dialog', open: true, attrs: { open: '' } })
	);
	const closeCartBtn = env.wireElement(
		createMockElement('button', { id: 'close-cart', attrs: { 'aria-label': 'Close cart' } })
	);
	const removeCartItemBtn = env.wireElement(
		createMockElement('button', {
			id: 'remove-item',
			attrs: { 'aria-label': 'Remove item', 'data-focus-fallback': '#intentional' }
		})
	);
	dialog.appendChild(closeCartBtn);
	dialog.appendChild(removeCartItemBtn);
	env.body.appendChild(dialog);

	removeCartItemBtn.focus();
	env.detach(dialog, removeCartItemBtn);
	env.triggerMutation();
	assert.equal(env.doc.activeElement, closeCartBtn);

	// 4. Closed <dialog>: observer skips recovery so dialog onclose / handleDayModalClose can restore focus
	const focusCallsBeforeClose = intentionalTarget.focusCalls.length;
	closeCartBtn.focus();
	dialog.open = false;
	dialog.hasAttribute = (name) => name !== 'open' && false;
	env.doc.activeElement = env.body;
	env.triggerMutation();
	assert.equal(env.doc.activeElement, env.body);
	assert.equal(intentionalTarget.focusCalls.length, focusCallsBeforeClose);

	// 5. shouldSkip() returning true (non-shallow navigation) skips recovery
	const navBtn = env.wireElement(createMockElement('button', { id: 'nav-btn' }));
	bar.appendChild(navBtn);
	navBtn.focus();
	skipFlag = true;
	env.detach(bar, navBtn);
	env.triggerMutation();
	assert.equal(env.doc.activeElement, env.body);

	cleanup();
});
