import assert from 'node:assert/strict';
import { test } from 'node:test';
import { acquireDocumentScrollLock, isDialogBackdropClick } from './modalDialog.js';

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
