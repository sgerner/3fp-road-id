import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	acquireDocumentScrollLock,
	isDialogBackdropClick,
	restoreDialogFocus
} from './modalDialog.js';

/**
 * Installs a minimal mock `globalThis.document` for the duration of `fn`
 * and restores any prior global value afterward.
 *
 * @param {string} initialOverflow
 * @param {(rootStyle: { overflow: string }) => void} fn
 */
function withMockDocument(initialOverflow, fn) {
	const hadDocument = Object.prototype.hasOwnProperty.call(globalThis, 'document');
	const previousDocument = /** @type {any} */ (globalThis).document;
	const rootStyle = { overflow: initialOverflow };
	/** @type {any} */ (globalThis).document = {
		documentElement: { style: rootStyle }
	};
	try {
		fn(rootStyle);
	} finally {
		if (hadDocument) {
			/** @type {any} */ (globalThis).document = previousDocument;
		} else {
			delete (/** @type {any} */ (globalThis).document);
		}
	}
}

test('acquireDocumentScrollLock preserves prior inline overflow across single and empty initial values', () => {
	withMockDocument('clip', (rootStyle) => {
		const release = acquireDocumentScrollLock();
		assert.equal(rootStyle.overflow, 'hidden');
		release();
		assert.equal(rootStyle.overflow, 'clip');
	});

	withMockDocument('', (rootStyle) => {
		const release = acquireDocumentScrollLock();
		assert.equal(rootStyle.overflow, 'hidden');
		release();
		assert.equal(rootStyle.overflow, '');
	});
});

test('acquireDocumentScrollLock reference-counts nested locks and ignores duplicate release calls', () => {
	withMockDocument('clip', (rootStyle) => {
		const releaseParent = acquireDocumentScrollLock();
		assert.equal(rootStyle.overflow, 'hidden');

		const releaseStacked = acquireDocumentScrollLock();
		assert.equal(rootStyle.overflow, 'hidden');

		// Repeated releases from the stacked dialog must never underflow or unlock the parent.
		releaseStacked();
		releaseStacked();
		releaseStacked();
		assert.equal(rootStyle.overflow, 'hidden');

		// Releasing the parent restores the original inline overflow.
		releaseParent();
		assert.equal(rootStyle.overflow, 'clip');

		// Extra parent release calls remain safe no-ops even if inline overflow changes later.
		rootStyle.overflow = 'auto';
		releaseParent();
		assert.equal(rootStyle.overflow, 'auto');
	});
});

test('acquireDocumentScrollLock returns a safe no-op when document is unavailable', () => {
	const hadDocument = Object.prototype.hasOwnProperty.call(globalThis, 'document');
	const previousDocument = /** @type {any} */ (globalThis).document;
	delete (/** @type {any} */ (globalThis).document);
	try {
		const release = acquireDocumentScrollLock();
		assert.equal(typeof release, 'function');
		assert.doesNotThrow(() => release());
	} finally {
		if (hadDocument) {
			/** @type {any} */ (globalThis).document = previousDocument;
		}
	}
});

test('isDialogBackdropClick detects clicks outside the dialog bounding rect only when target matches currentTarget', () => {
	const dialogTarget = /** @type {any} */ ({
		getBoundingClientRect() {
			return { left: 40, right: 340, top: 80, bottom: 520, width: 300, height: 440 };
		}
	});
	const childTarget = /** @type {any} */ ({});

	// Click on a child inside the dialog
	assert.equal(
		isDialogBackdropClick({
			target: childTarget,
			currentTarget: dialogTarget,
			clientX: 10,
			clientY: 10
		}),
		false
	);

	// Click inside dialog bounds
	assert.equal(
		isDialogBackdropClick({
			target: dialogTarget,
			currentTarget: dialogTarget,
			clientX: 100,
			clientY: 200
		}),
		false
	);

	// Click right on the dialog border counts as inside
	assert.equal(
		isDialogBackdropClick({
			target: dialogTarget,
			currentTarget: dialogTarget,
			clientX: 40,
			clientY: 80
		}),
		false
	);

	// Click outside left/top/right/bottom bounds counts as backdrop click
	assert.equal(
		isDialogBackdropClick({
			target: dialogTarget,
			currentTarget: dialogTarget,
			clientX: 10,
			clientY: 200
		}),
		true
	);
	assert.equal(
		isDialogBackdropClick({
			target: dialogTarget,
			currentTarget: dialogTarget,
			clientX: 200,
			clientY: 20
		}),
		true
	);
	assert.equal(
		isDialogBackdropClick({
			target: dialogTarget,
			currentTarget: dialogTarget,
			clientX: 360,
			clientY: 200
		}),
		true
	);
	assert.equal(
		isDialogBackdropClick({
			target: dialogTarget,
			currentTarget: dialogTarget,
			clientX: 200,
			clientY: 560
		}),
		true
	);

	// Null / invalid event
	assert.equal(isDialogBackdropClick(null), false);
});

/**
 * Creates a minimal focusable mock element for `restoreDialogFocus` unit tests.
 *
 * @param {{
 *   id: string,
 *   isConnected?: boolean,
 *   disabled?: boolean,
 *   ariaDisabled?: string | null,
 *   hiddenAncestor?: boolean
 * }} options
 */
function createMockFocusable({
	id,
	isConnected = true,
	disabled = false,
	ariaDisabled = null,
	hiddenAncestor = false
}) {
	/** @type {Array<Record<string, unknown> | undefined>} */
	const focusCalls = [];
	return /** @type {any} */ ({
		id,
		isConnected,
		disabled,
		focusCalls,
		hasAttribute(name) {
			return name === 'disabled' ? disabled : false;
		},
		getAttribute(name) {
			return name === 'aria-disabled' ? ariaDisabled : null;
		},
		closest() {
			return hiddenAncestor ? {} : null;
		},
		focus(opts) {
			focusCalls.push(opts);
		}
	});
}

test('restoreDialogFocus focuses the connected and enabled trigger element with preventScroll', () => {
	const trigger = createMockFocusable({ id: 'trigger-btn' });
	const fallback = createMockFocusable({ id: 'fallback-btn' });

	const focused = restoreDialogFocus(trigger, fallback);
	assert.equal(focused, trigger);
	assert.deepEqual(trigger.focusCalls, [{ preventScroll: true }]);
	assert.deepEqual(fallback.focusCalls, []);
});

test('restoreDialogFocus falls back when trigger is disconnected, disabled, aria-disabled, or hidden', () => {
	const disconnectedTrigger = createMockFocusable({ id: 'removed-btn', isConnected: false });
	const fallbackEl = createMockFocusable({ id: 'reactivate-btn' });
	assert.equal(restoreDialogFocus(disconnectedTrigger, fallbackEl), fallbackEl);
	assert.deepEqual(disconnectedTrigger.focusCalls, []);
	assert.deepEqual(fallbackEl.focusCalls, [{ preventScroll: true }]);

	const disabledTrigger = createMockFocusable({ id: 'disabled-btn', disabled: true });
	const ariaDisabledFallback = createMockFocusable({
		id: 'aria-disabled-btn',
		ariaDisabled: 'true'
	});
	const hiddenFallback = createMockFocusable({ id: 'hidden-btn', hiddenAncestor: true });
	const finalFallback = createMockFocusable({ id: 'heading-fallback' });

	const focused = restoreDialogFocus(disabledTrigger, [
		ariaDisabledFallback,
		hiddenFallback,
		() => finalFallback
	]);
	assert.equal(focused, finalFallback);
	assert.deepEqual(finalFallback.focusCalls, [{ preventScroll: true }]);
});

test('restoreDialogFocus resolves selector fallbacks via document.querySelector and returns null when none match', () => {
	const hadDocument = Object.prototype.hasOwnProperty.call(globalThis, 'document');
	const previousDocument = /** @type {any} */ (globalThis).document;
	const rowFallback = createMockFocusable({ id: 'shift-42' });
	/** @type {any} */ (globalThis).document = {
		querySelector(selector) {
			return selector === '#shift-42' ? rowFallback : null;
		}
	};
	try {
		const disconnectedTrigger = createMockFocusable({ id: 'cancel-btn', isConnected: false });
		const focused = restoreDialogFocus(disconnectedTrigger, [
			'#shift-42 form[action="?/uncancel"] button[type="submit"]',
			'#shift-42'
		]);
		assert.equal(focused, rowFallback);
		assert.deepEqual(rowFallback.focusCalls, [{ preventScroll: true }]);

		assert.equal(restoreDialogFocus(disconnectedTrigger, '#missing-element'), null);
	} finally {
		if (hadDocument) {
			/** @type {any} */ (globalThis).document = previousDocument;
		} else {
			delete (/** @type {any} */ (globalThis).document);
		}
	}
});

test('acquireDocumentScrollLock retains lock when an overlay releases early before an unrelated dialog closes', () => {
	withMockDocument('auto', (rootStyle) => {
		const releaseUnrelatedDialog = acquireDocumentScrollLock();
		const releaseAssistant = acquireDocumentScrollLock();
		assert.equal(rootStyle.overflow, 'hidden');

		// Assistant closes and releases its own handle early (e.g. before a same-page anchor jump)
		releaseAssistant();
		// Duplicate cleanup release from $effect teardown is an idempotent no-op
		releaseAssistant();
		assert.equal(
			rootStyle.overflow,
			'hidden',
			'unrelated dialog must keep documentElement scroll locked'
		);

		releaseUnrelatedDialog();
		assert.equal(rootStyle.overflow, 'auto');
	});
});

test('restoreDialogFocus skips null primary trigger (e.g. CSS-hidden mobile menu button) and focuses selector fallback', () => {
	const hadDocument = Object.prototype.hasOwnProperty.call(globalThis, 'document');
	const previousDocument = /** @type {any} */ (globalThis).document;
	const mainContent = createMockFocusable({ id: 'main-content' });
	/** @type {any} */ (globalThis).document = {
		querySelector(selector) {
			return selector === '#main-content' ? mainContent : null;
		}
	};
	try {
		const focused = restoreDialogFocus(null, '#main-content');
		assert.equal(focused, mainContent);
		assert.deepEqual(mainContent.focusCalls, [{ preventScroll: true }]);
	} finally {
		if (hadDocument) {
			/** @type {any} */ (globalThis).document = previousDocument;
		} else {
			delete (/** @type {any} */ (globalThis).document);
		}
	}
});
