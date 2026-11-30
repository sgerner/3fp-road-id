import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { scrollReveal } from '../microsites/scrollReveal.js';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');
const SCROLL_REVEAL_PATH = resolve(ROOT_DIR, 'src/lib/microsites/scrollReveal.js');
const MICROSITE_LAYOUT_PATH = resolve(ROOT_DIR, 'src/routes/[siteSlug]/+layout.svelte');
const TSCONFIG_PATH = resolve(ROOT_DIR, 'tsconfig.json');

/**
 * Creates a lightweight element stub for exercising `scrollReveal`.
 */
function createTargetStub() {
	/** @type {Set<string>} */
	const classes = new Set();
	/** @type {Map<string, string>} */
	const styles = new Map();

	return {
		classes,
		styles,
		classList: {
			/** @param {string} token */
			add(token) {
				classes.add(token);
			},
			/** @param {string} token */
			contains(token) {
				return classes.has(token);
			}
		},
		style: {
			/**
			 * @param {string} property
			 * @param {string} value
			 */
			setProperty(property, value) {
				styles.set(property, value);
			}
		}
	};
}

/**
 * Creates a fake `MediaQueryList` that fails immediately if legacy shims are called.
 *
 * @param {boolean} initialMatches
 */
function createMotionQueryStub(initialMatches = false) {
	/** @type {Array<{ type: string, listener: () => void }>} */
	const added = [];
	/** @type {Array<{ type: string, listener: () => void }>} */
	const removed = [];
	/** @type {Set<() => void>} */
	const activeChangeListeners = new Set();

	const motionQuery = {
		media: '(prefers-reduced-motion: reduce)',
		matches: initialMatches,
		/**
		 * @param {string} type
		 * @param {() => void} listener
		 */
		addEventListener(type, listener) {
			added.push({ type, listener });
			if (type === 'change') activeChangeListeners.add(listener);
		},
		/**
		 * @param {string} type
		 * @param {() => void} listener
		 */
		removeEventListener(type, listener) {
			removed.push({ type, listener });
			if (type === 'change') activeChangeListeners.delete(listener);
		},
		addListener() {
			throw new Error('Deprecated MediaQueryList.addListener should not be called');
		},
		removeListener() {
			throw new Error('Deprecated MediaQueryList.removeListener should not be called');
		}
	};

	return {
		motionQuery,
		added,
		removed,
		activeChangeListeners,
		/** @param {boolean} nextMatches */
		dispatchChange(nextMatches) {
			motionQuery.matches = nextMatches;
			for (const listener of [...activeChangeListeners]) {
				listener();
			}
		}
	};
}

/**
 * Extracts `<script>` JS content from a `.svelte` component with ambient Svelte 5 runes stubs
 * so TypeScript's `checkJs` suggestion pass inspects the script block directly.
 *
 * @param {string} svelteSource
 */
function buildVirtualSvelteScriptSource(svelteSource) {
	const match = svelteSource.match(/<script>([\s\S]*?)<\/script>/);
	assert.ok(match, 'Expected a <script> block in Svelte file');

	const runesPreamble = [
		'/** @type {<T>(value?: T) => T} */ const $state = (value) => /** @type {any} */ (value);',
		'/** @type {any} */ const $derived = Object.assign((value) => value, { by: (fn) => fn() });',
		'/** @type {() => any} */ const $props = () => ({});'
	].join('\n');

	return `${runesPreamble}\n${match[1]}`;
}

/**
 * Runs TypeScript's suggestion diagnostics (`TS6387` deprecated signature checks) on
 * `scrollReveal.js`, `[siteSlug]/+layout.svelte`, and optional virtual JS snippets.
 *
 * @param {Record<string, string>} [extraVirtualFiles]
 */
function collectDeprecatedDiagnostics(extraVirtualFiles = {}) {
	const configFile = ts.readConfigFile(TSCONFIG_PATH, ts.sys.readFile);
	assert.equal(configFile.error, undefined);
	const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, ROOT_DIR);

	const layoutVirtualPath = resolve(
		ROOT_DIR,
		'src/routes/[siteSlug]/__microsite_layout_motion_check.js'
	);
	/** @type {Map<string, string>} */
	const virtualFiles = new Map([
		[layoutVirtualPath, buildVirtualSvelteScriptSource(readFileSync(MICROSITE_LAYOUT_PATH, 'utf8'))]
	]);
	for (const [virtualPath, content] of Object.entries(extraVirtualFiles)) {
		virtualFiles.set(virtualPath, content);
	}

	const host = ts.createCompilerHost(parsed.options);
	const origFileExists = host.fileExists.bind(host);
	const origReadFile = host.readFile.bind(host);
	const origGetSourceFile = host.getSourceFile.bind(host);

	host.fileExists = (fileName) => virtualFiles.has(fileName) || origFileExists(fileName);
	host.readFile = (fileName) => virtualFiles.get(fileName) ?? origReadFile(fileName);
	host.getSourceFile = (fileName, languageVersion, onError, shouldCreateNewSourceFile) => {
		const virtualContent = virtualFiles.get(fileName);
		if (virtualContent !== undefined) {
			return ts.createSourceFile(fileName, virtualContent, languageVersion, true, ts.ScriptKind.JS);
		}
		return origGetSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile);
	};

	const targetFiles = [SCROLL_REVEAL_PATH, layoutVirtualPath, ...Object.keys(extraVirtualFiles)];
	const program = ts.createProgram(targetFiles, parsed.options, host);

	/** @type {Array<{ code: number, rawMessageText: any }>} */
	const rawDiags = [];
	/** @type {Record<string, Array<{ code: number, message: string }>>} */
	const result = {};
	for (const filePath of targetFiles) {
		const sourceFile = program.getSourceFile(filePath);
		assert.ok(sourceFile, `Expected source file for ${filePath}`);
		/** @type {ts.DiagnosticWithLocation[]} */
		const suggestionDiagnostics = /** @type {any} */ (program).getSuggestionDiagnostics(sourceFile);
		rawDiags.length = 0;
		for (const diag of suggestionDiagnostics) {
			if (diag.code === 6387) {
				rawDiags.push({ code: diag.code, rawMessageText: diag.messageText });
			}
		}
		result[filePath] = rawDiags.map((diag) => ({
			code: diag.code,
			message: ts.flattenDiagnosticMessageText(diag.rawMessageText, '\n')
		}));
	}

	return { result, layoutVirtualPath };
}

test('scrollReveal returns an empty object during SSR when window is undefined', (t) => {
	const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window');
	const previousWindow = globalThis.window;
	t.after(() => {
		if (hadWindow) {
			globalThis.window = previousWindow;
		} else {
			delete (/** @type {any} */ (globalThis).window);
		}
	});

	delete (/** @type {any} */ (globalThis).window);
	const action = scrollReveal(/** @type {any} */ ({}));
	assert.deepEqual(action, {});
});

test('scrollReveal subscribes via addEventListener, updates targets on motionQuery.matches changes, and cleans up on destroy', (t) => {
	const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window');
	const previousWindow = globalThis.window;
	const hadIntersectionObserver = Object.prototype.hasOwnProperty.call(
		globalThis,
		'IntersectionObserver'
	);
	const previousIntersectionObserver = globalThis.IntersectionObserver;
	const hadMutationObserver = Object.prototype.hasOwnProperty.call(globalThis, 'MutationObserver');
	const previousMutationObserver = globalThis.MutationObserver;
	t.after(() => {
		if (hadWindow) {
			globalThis.window = previousWindow;
		} else {
			delete (/** @type {any} */ (globalThis).window);
		}
		if (hadIntersectionObserver) {
			globalThis.IntersectionObserver = previousIntersectionObserver;
		} else {
			delete (/** @type {any} */ (globalThis).IntersectionObserver);
		}
		if (hadMutationObserver) {
			globalThis.MutationObserver = previousMutationObserver;
		} else {
			delete (/** @type {any} */ (globalThis).MutationObserver);
		}
	});

	const { motionQuery, added, removed, activeChangeListeners, dispatchChange } =
		createMotionQueryStub(false);

	/** @type {string[]} */
	const mediaQueries = [];
	/** @type {Set<any>} */
	const currentlyObserved = new Set();
	let intersectionDisconnected = 0;
	let mutationDisconnected = 0;

	class MockIntersectionObserver {
		/**
		 * @param {(entries: any[]) => void} callback
		 * @param {Record<string, any>} options
		 */
		constructor(callback, options) {
			this.callback = callback;
			this.options = options;
		}
		/** @param {any} target */
		observe(target) {
			currentlyObserved.add(target);
		}
		/** @param {any} target */
		unobserve(target) {
			currentlyObserved.delete(target);
		}
		disconnect() {
			intersectionDisconnected += 1;
			currentlyObserved.clear();
		}
	}

	class MockMutationObserver {
		/** @param {() => void} callback */
		constructor(callback) {
			this.callback = callback;
		}
		observe() {}
		disconnect() {
			mutationDisconnected += 1;
		}
	}

	const firstTarget = createTargetStub();
	const secondTarget = createTargetStub();
	/** @type {ReturnType<typeof createTargetStub>[]} */
	const targets = [firstTarget, secondTarget];
	const rootNode = {
		querySelectorAll() {
			return targets;
		}
	};

	/** @type {any} */ (globalThis).IntersectionObserver = MockIntersectionObserver;
	/** @type {any} */ (globalThis).MutationObserver = MockMutationObserver;
	/** @type {any} */ (globalThis).window = {
		/** @param {string} query */
		matchMedia(query) {
			mediaQueries.push(query);
			return motionQuery;
		},
		IntersectionObserver: MockIntersectionObserver,
		MutationObserver: MockMutationObserver
	};

	const handle = scrollReveal(/** @type {any} */ (rootNode));
	assert.equal(typeof handle.destroy, 'function');
	assert.deepEqual(mediaQueries, ['(prefers-reduced-motion: reduce)']);
	assert.equal(added.length, 1);
	assert.equal(added[0].type, 'change');
	assert.equal(typeof added[0].listener, 'function');
	assert.equal(activeChangeListeners.size, 1);

	// With reduced motion off initially, targets are staged and observed, not immediately revealed
	assert.equal(firstTarget.classes.has('microsite-scroll-reveal'), true);
	assert.equal(firstTarget.classes.has('is-visible'), false);
	assert.equal(firstTarget.styles.get('--microsite-reveal-delay'), '0ms');
	assert.equal(secondTarget.styles.get('--microsite-reveal-delay'), '45ms');
	assert.equal(currentlyObserved.size, 2);

	// Switching reduced motion ON reveals all targets and unobserves them
	dispatchChange(true);
	assert.equal(firstTarget.classes.has('is-visible'), true);
	assert.equal(secondTarget.classes.has('is-visible'), true);
	assert.equal(currentlyObserved.size, 0);

	// Switching reduced motion back OFF registers newly added targets without duplicating prior ones
	const thirdTarget = createTargetStub();
	targets.push(thirdTarget);
	dispatchChange(false);
	assert.equal(thirdTarget.classes.has('microsite-scroll-reveal'), true);
	assert.equal(thirdTarget.classes.has('is-visible'), false);
	assert.equal(thirdTarget.styles.get('--microsite-reveal-delay'), '90ms');
	assert.equal(currentlyObserved.has(thirdTarget), true);
	assert.equal(currentlyObserved.size, 1);

	// Destroying disconnects observers and removes the exact same change listener
	handle.destroy?.();
	assert.equal(intersectionDisconnected, 1);
	assert.equal(mutationDisconnected, 1);
	assert.equal(removed.length, 1);
	assert.equal(removed[0].type, 'change');
	assert.equal(removed[0].listener, added[0].listener);
	assert.equal(activeChangeListeners.size, 0);
});

test('scrollReveal reveals immediately and still cleans up change listener when optional observers are absent', (t) => {
	const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window');
	const previousWindow = globalThis.window;
	t.after(() => {
		if (hadWindow) {
			globalThis.window = previousWindow;
		} else {
			delete (/** @type {any} */ (globalThis).window);
		}
	});

	const { motionQuery, added, removed, activeChangeListeners } = createMotionQueryStub(false);
	const target = createTargetStub();
	const rootNode = {
		querySelectorAll() {
			return [target];
		}
	};

	/** @type {any} */ (globalThis).window = {
		matchMedia() {
			return motionQuery;
		}
	};

	const handle = scrollReveal(/** @type {any} */ (rootNode));
	assert.equal(target.classes.has('microsite-scroll-reveal'), true);
	assert.equal(target.classes.has('is-visible'), true);
	assert.equal(added.length, 1);
	assert.equal(activeChangeListeners.size, 1);

	handle.destroy?.();
	assert.equal(removed.length, 1);
	assert.equal(removed[0].listener, added[0].listener);
	assert.equal(activeChangeListeners.size, 0);
});

test('microsite motion modules use direct EventTarget listeners with zero TS6387 diagnostics', () => {
	const scrollRevealSource = readFileSync(SCROLL_REVEAL_PATH, 'utf8');
	const layoutSource = readFileSync(MICROSITE_LAYOUT_PATH, 'utf8');

	for (const [label, source] of [
		['scrollReveal.js', scrollRevealSource],
		['[siteSlug]/+layout.svelte', layoutSource]
	]) {
		assert.doesNotMatch(source, /\.\s*addListener\s*\(/, `${label} must not call addListener`);
		assert.doesNotMatch(
			source,
			/\.\s*removeListener\s*\(/,
			`${label} must not call removeListener`
		);
		assert.match(
			source,
			/motionQuery\.addEventListener\(\s*'change'\s*,\s*handleMotionPreferenceChange\s*\)/,
			`${label} must register change listener directly`
		);
		assert.match(
			source,
			/motionQuery\.removeEventListener\(\s*'change'\s*,\s*handleMotionPreferenceChange\s*\)/,
			`${label} must remove change listener directly`
		);
	}

	assert.doesNotMatch(
		layoutSource,
		/\/\*\*\s*@type\s*\{any\}\s*\*\/\s*\r?\n\s*const\s+handleMotionPreferenceChange\b/,
		'[siteSlug]/+layout.svelte must not cast handleMotionPreferenceChange to any'
	);

	const controlVirtualPath = resolve(ROOT_DIR, 'src/lib/microsites/__deprecated_control_check.js');
	const { result, layoutVirtualPath } = collectDeprecatedDiagnostics({
		[controlVirtualPath]: [
			"const mq = window.matchMedia('(prefers-reduced-motion: reduce)');",
			'const fn = () => {};',
			'mq.addListener(fn);',
			'mq.removeListener(fn);'
		].join('\n')
	});

	assert.deepEqual(result[SCROLL_REVEAL_PATH], []);
	assert.deepEqual(result[layoutVirtualPath], []);
	assert.equal(result[controlVirtualPath].length, 2);
});
