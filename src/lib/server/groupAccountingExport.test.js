import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { printAccountingReport, retainedActivityCents } from '#lib/groups/accountingReportPrint.js';
import { filterAccountingReportCsv } from './groupAccountingExport.js';
import { parseCsvRows } from './groupAccountingRules.js';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');
const ACCOUNTING_PRINT_HELPER_PATH = resolve(ROOT_DIR, 'src/lib/groups/accountingReportPrint.js');
const ACCOUNTING_PAGE_PATH = resolve(
	ROOT_DIR,
	'src/routes/groups/[slug]/manage/accounting/+page.svelte'
);
const TSCONFIG_PATH = resolve(ROOT_DIR, 'tsconfig.json');

/**
 * Creates a fake `MediaQueryList` that throws if deprecated `addListener`/`removeListener` are called.
 */
function createPrintMediaStub() {
	/** @type {Set<(event: { matches: boolean }) => void>} */
	const changeListeners = new Set();

	const mediaQuery = {
		media: 'print',
		matches: false,
		/**
		 * @param {string} type
		 * @param {(event: { matches: boolean }) => void} listener
		 */
		addEventListener(type, listener) {
			if (type === 'change') changeListeners.add(listener);
		},
		/**
		 * @param {string} type
		 * @param {(event: { matches: boolean }) => void} listener
		 */
		removeEventListener(type, listener) {
			if (type === 'change') changeListeners.delete(listener);
		},
		addListener() {
			throw new Error('Deprecated MediaQueryList.addListener should not be called');
		},
		removeListener() {
			throw new Error('Deprecated MediaQueryList.removeListener should not be called');
		}
	};

	return {
		mediaQuery,
		changeListeners,
		/** @param {boolean} matches */
		dispatchChange(matches) {
			mediaQuery.matches = matches;
			for (const listener of [...changeListeners]) {
				listener({ matches });
			}
		}
	};
}

/**
 * Creates lightweight `window`, `document`, and `iframe` stubs for testing `printAccountingReport`.
 *
 * @param {{
 *   initialTitle?: string,
 *   missingContentWindow?: boolean,
 *   throwOnPrint?: boolean
 * }} [config]
 */
function createPrintDomEnvironment(config = {}) {
	const parentMedia = createPrintMediaStub();
	/** @type {Set<() => void>} */
	const windowAfterPrintListeners = new Set();
	/** @type {Array<ReturnType<typeof createIframeStub>>} */
	const createdIframes = [];
	/** @type {Array<any>} */
	const appendedNodes = [];

	/** @param {number} index */
	function createIframeStub(index) {
		/** @type {Map<string, string>} */
		const attributes = new Map();
		/** @type {Set<() => void>} */
		const loadListeners = new Set();
		/** @type {Set<() => void>} */
		const frameAfterPrintListeners = new Set();
		const frameMedia = createPrintMediaStub();
		/** @type {Record<string, string>} */
		const style = {};
		let printCalls = 0;
		let focusCalls = 0;

		const contentWindow = config.missingContentWindow
			? null
			: {
					focus() {
						focusCalls += 1;
					},
					print() {
						printCalls += 1;
						if (config.throwOnPrint) {
							throw new Error('Print dialog blocked');
						}
					},
					/**
					 * @param {string} type
					 * @param {() => void} listener
					 */
					addEventListener(type, listener) {
						if (type === 'afterprint') frameAfterPrintListeners.add(listener);
					},
					/**
					 * @param {string} type
					 * @param {() => void} listener
					 */
					removeEventListener(type, listener) {
						if (type === 'afterprint') frameAfterPrintListeners.delete(listener);
					},
					/** @param {string} query */
					matchMedia(query) {
						assert.equal(query, 'print');
						return frameMedia.mediaQuery;
					}
				};

		/** @type {any} */
		const iframe = {
			id: `iframe-${index}`,
			tagName: 'IFRAME',
			srcdoc: '',
			style,
			attributes,
			parentNode: /** @type {any} */ (null),
			contentWindow,
			/**
			 * @param {string} name
			 * @param {string} value
			 */
			setAttribute(name, value) {
				attributes.set(name, String(value));
			},
			/** @param {string} name */
			getAttribute(name) {
				return attributes.get(name) ?? null;
			},
			/** @param {string} name */
			hasAttribute(name) {
				return attributes.has(name);
			},
			/**
			 * @param {string} type
			 * @param {() => void} listener
			 */
			addEventListener(type, listener) {
				if (type === 'load') loadListeners.add(listener);
			},
			/**
			 * @param {string} type
			 * @param {() => void} listener
			 */
			removeEventListener(type, listener) {
				if (type === 'load') loadListeners.delete(listener);
			},
			remove() {
				if (iframe.parentNode) {
					iframe.parentNode.removeChild(iframe);
				}
			}
		};

		return {
			iframe,
			loadListeners,
			frameAfterPrintListeners,
			frameMedia,
			get printCalls() {
				return printCalls;
			},
			get focusCalls() {
				return focusCalls;
			},
			dispatchLoad() {
				for (const listener of [...loadListeners]) {
					listener();
				}
			},
			dispatchFrameAfterPrint() {
				for (const listener of [...frameAfterPrintListeners]) {
					listener();
				}
			}
		};
	}

	const body = {
		children: appendedNodes,
		/** @param {any} node */
		appendChild(node) {
			node.parentNode = body;
			appendedNodes.push(node);
			return node;
		},
		/** @param {any} node */
		removeChild(node) {
			const idx = appendedNodes.indexOf(node);
			if (idx !== -1) {
				appendedNodes.splice(idx, 1);
				node.parentNode = null;
			}
			return node;
		}
	};

	const mockDocument = {
		title: config.initialTitle ?? 'Accounting | Bike Club',
		body,
		/** @param {string} tagName */
		createElement(tagName) {
			assert.equal(tagName, 'iframe');
			const stub = createIframeStub(createdIframes.length);
			createdIframes.push(stub);
			return stub.iframe;
		},
		write() {
			throw new Error('Deprecated Document.write should never be called');
		}
	};

	const mockWindow = {
		document: mockDocument,
		open() {
			throw new Error('window.open should never be called for accounting report printing');
		},
		/**
		 * @param {string} type
		 * @param {() => void} listener
		 */
		addEventListener(type, listener) {
			if (type === 'afterprint') windowAfterPrintListeners.add(listener);
		},
		/**
		 * @param {string} type
		 * @param {() => void} listener
		 */
		removeEventListener(type, listener) {
			if (type === 'afterprint') windowAfterPrintListeners.delete(listener);
		},
		/** @param {string} query */
		matchMedia(query) {
			assert.equal(query, 'print');
			return parentMedia.mediaQuery;
		}
	};

	return {
		mockWindow,
		mockDocument,
		parentMedia,
		windowAfterPrintListeners,
		createdIframes,
		appendedNodes,
		dispatchWindowAfterPrint() {
			for (const listener of [...windowAfterPrintListeners]) {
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
		'/** @type {() => any} */ const $props = () => ({});',
		'/** @type {any} */ const $effect = Object.assign((fn) => { fn(); }, { pre: (fn) => { fn(); } });'
	].join('\n');

	return `${runesPreamble}\n${match[1]}`;
}

/**
 * Runs TypeScript's suggestion diagnostics (`TS6387` deprecated signature checks) on
 * `accountingReportPrint.js`, `groups/[slug]/manage/accounting/+page.svelte`, and virtual controls.
 *
 * @param {Record<string, string>} [extraVirtualFiles]
 */
function collectDeprecatedDiagnostics(extraVirtualFiles = {}) {
	const configFile = ts.readConfigFile(TSCONFIG_PATH, ts.sys.readFile);
	assert.equal(configFile.error, undefined);
	const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, ROOT_DIR);

	const accountingPageVirtualPath = resolve(
		ROOT_DIR,
		'src/routes/groups/[slug]/manage/accounting/__accounting_page_print_check.js'
	);
	/** @type {Map<string, string>} */
	const virtualFiles = new Map([
		[
			accountingPageVirtualPath,
			buildVirtualSvelteScriptSource(readFileSync(ACCOUNTING_PAGE_PATH, 'utf8'))
		]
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

	const targetFiles = [
		ACCOUNTING_PRINT_HELPER_PATH,
		accountingPageVirtualPath,
		...Object.keys(extraVirtualFiles)
	];
	const program = ts.createProgram(targetFiles, parsed.options, host);

	/** @type {Record<string, Array<{ code: number, message: string }>>} */
	const result = {};
	for (const filePath of targetFiles) {
		const sourceFile = program.getSourceFile(filePath);
		assert.ok(sourceFile, `Expected source file for ${filePath}`);
		/** @type {ts.DiagnosticWithLocation[]} */
		const suggestionDiagnostics = /** @type {any} */ (program).getSuggestionDiagnostics(sourceFile);
		result[filePath] = suggestionDiagnostics
			.filter((diag) => diag.code === 6387)
			.map((diag) => ({
				code: diag.code,
				message: ts.flattenDiagnosticMessageText(diag.messageText, '\n')
			}));
	}

	return { result, accountingPageVirtualPath };
}

test('report export filtering understands quoted sections, commas, and multiline account names', () => {
	const csv =
		'Report,Dates\nsection,kind,name,amount\n"summary","income","Money in",100\n"summary","position","Assets",200\n"income",income,"Event, proceeds\nsecond line",100\n"asset",asset,"Bank",200';
	const pl = parseCsvRows(filterAccountingReportCsv(csv, 'pl'));
	assert.deepEqual(pl.slice(2), [
		['summary', 'income', 'Money in', '100'],
		['income', 'income', 'Event, proceeds\nsecond line', '100']
	]);
	const bs = parseCsvRows(filterAccountingReportCsv(csv, 'bs'));
	assert.deepEqual(bs.slice(2), [
		['summary', 'position', 'Assets', '200'],
		['asset', 'asset', 'Bank', '200']
	]);
});

/**
 * Mounts `printAccountingReport` against an isolated mock DOM and returns the rendered `iframe.srcdoc`.
 *
 * @param {Parameters<typeof printAccountingReport>[0]} options
 */
function renderPrintedReportHtml(options) {
	const env = createPrintDomEnvironment();
	const teardown = printAccountingReport({
		...options,
		window: env.mockWindow,
		document: env.mockDocument
	});
	assert.equal(env.createdIframes.length, 1);
	const html = env.createdIframes[0].iframe.srcdoc;
	teardown();
	return html;
}

test('printAccountingReport renders Profit & Loss rows, totals, escaped HTML, and zero script tags', () => {
	const html = renderPrintedReportHtml({
		type: 'pl',
		groupName: 'Desert <Riders> & "Friends"',
		reportPeriodLabel: "FY '26 <Custom>",
		formatDate: (value) => `FMT(${value})`,
		report: {
			from: '2026-01-01',
			to: '2026-06-30',
			totals: {
				income_cents: 125050,
				expense_cents: 150075,
				net_cents: -25025
			},
			income: [{ code: '4000<x>', name: 'Membership & "Dues"', period_balance_cents: 125050 }],
			expenses: [{ code: '5100', name: "Supplies 'A'", period_balance_cents: 150075 }]
		}
	});

	assert.doesNotMatch(html, /<script\b/i);
	assert.match(html, /@page\s*\{\s*size:\s*letter;\s*margin:\s*1in;\s*\}/);
	assert.match(html, /@media print\s*\{/);
	assert.match(
		html,
		/<title>Desert &lt;Riders&gt; &amp; &quot;Friends&quot; - Profit &amp; Loss Statement<\/title>/
	);
	assert.match(html, /<h1 class="report-title">Profit &amp; Loss Statement<\/h1>/);
	assert.match(
		html,
		/<div class="period">FY &#39;26 &lt;Custom&gt; &middot; FMT\(2026-01-01\) – FMT\(2026-06-30\)<\/div>/
	);
	assert.match(
		html,
		/<th scope="row" class="code-name">4000&lt;x&gt; &middot; Membership &amp; &quot;Dues&quot;<\/th>/
	);
	assert.match(html, /<td class="amount positive">\$1,250\.50<\/td>/);
	assert.match(html, /<th scope="row" class="code-name">5100 &middot; Supplies &#39;A&#39;<\/th>/);
	assert.match(html, /<td class="amount negative">\$1,500\.75<\/td>/);
	assert.match(html, /<span>Money In<\/span>\s*<span class="total">\$1,250\.50<\/span>/);
	assert.match(html, /<span>Money Out<\/span>\s*<span class="total">\$1,500\.75<\/span>/);
	assert.match(
		html,
		/<div class="grand-total-row">\s*<span>Net Activity<\/span>\s*<span class="negative">\s*-\$250\.25\s*<\/span>\s*<\/div>/
	);

	const emptyPlHtml = renderPrintedReportHtml({
		type: 'pl',
		report: {
			totals: { income_cents: 0, expense_cents: 0, net_cents: 0 },
			income: [],
			expenses: []
		}
	});
	assert.doesNotMatch(emptyPlHtml, /<script\b/i);
	assert.match(emptyPlHtml, /<title>Organization - Profit &amp; Loss Statement<\/title>/);
	assert.match(emptyPlHtml, /No income recorded\./);
	assert.match(emptyPlHtml, /No expenses recorded\./);
	assert.match(
		emptyPlHtml,
		/<div class="grand-total-row">\s*<span>Net Activity<\/span>\s*<span class="positive">\s*\$0\.00\s*<\/span>\s*<\/div>/
	);
});

test('printAccountingReport renders Balance Sheet sections, retainedActivityCents rows, and empty states', () => {
	const reportWithRetained = {
		totals: {
			assets_cents: 500000,
			liabilities_cents: 120000,
			equity_cents: 380000
		},
		assets: [{ code: '1000', name: 'Checking <Main>', balance_cents: 500000 }],
		liabilities: [{ code: '2000', name: 'Credit & Card', balance_cents: 120000 }],
		equity: [{ code: '3000', name: 'Opening Equity', balance_cents: 300000 }]
	};
	assert.equal(retainedActivityCents(reportWithRetained), 80000);

	const bsHtml = renderPrintedReportHtml({
		type: 'bs',
		groupName: 'Tempe Bike Action',
		reportPeriodLabel: 'This fiscal year',
		report: reportWithRetained
	});

	assert.doesNotMatch(bsHtml, /<script\b/i);
	assert.match(bsHtml, /<title>Tempe Bike Action - Balance Sheet<\/title>/);
	assert.match(
		bsHtml,
		/<span>What We Have \(Assets\)<\/span>\s*<span class="total">\$5,000\.00<\/span>/
	);
	assert.match(
		bsHtml,
		/<span>What We Owe \(Liabilities\)<\/span>\s*<span class="total">\$1,200\.00<\/span>/
	);
	assert.match(bsHtml, /<span>Equity<\/span>\s*<span class="total">\$3,800\.00<\/span>/);
	assert.match(bsHtml, /1000 &middot; Checking &lt;Main&gt;/);
	assert.match(bsHtml, /2000 &middot; Credit &amp; Card/);
	assert.match(
		bsHtml,
		/<tr><th scope="row" class="code-name">Retained activity<\/th><td class="amount">\$800\.00<\/td><\/tr>/
	);
	assert.match(
		bsHtml,
		/<div class="grand-total-row">\s*<span>Net Position<\/span>\s*<span class="positive">\s*\$3,800\.00\s*<\/span>\s*<\/div>/
	);

	const emptyBsHtml = renderPrintedReportHtml({
		type: 'bs',
		report: {
			totals: { assets_cents: 1000, liabilities_cents: 2500, equity_cents: 0 },
			assets: [],
			liabilities: [],
			equity: []
		}
	});
	assert.doesNotMatch(emptyBsHtml, /<script\b/i);
	assert.match(emptyBsHtml, /No assets recorded\./);
	assert.match(emptyBsHtml, /No liabilities recorded\./);
	assert.match(emptyBsHtml, /No equity accounts recorded\./);
	assert.doesNotMatch(emptyBsHtml, /Retained activity/);
	assert.match(
		emptyBsHtml,
		/<div class="grand-total-row">\s*<span>Net Position<\/span>\s*<span class="negative">\s*-\$15\.00\s*<\/span>\s*<\/div>/
	);
});

test('printAccountingReport mounts an unsandboxed hidden srcdoc iframe, prints on load, and cleans up on afterprint', (t) => {
	const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window');
	const previousWindow = globalThis.window;
	const hadDocument = Object.prototype.hasOwnProperty.call(globalThis, 'document');
	const previousDocument = globalThis.document;
	t.after(() => {
		if (hadWindow) globalThis.window = previousWindow;
		else delete (/** @type {any} */ (globalThis).window);
		if (hadDocument) globalThis.document = previousDocument;
		else delete (/** @type {any} */ (globalThis).document);
	});

	const env = createPrintDomEnvironment({
		initialTitle: 'Accounting | Tempe Bicycle Action Group'
	});
	/** @type {any} */ (globalThis).window = env.mockWindow;
	/** @type {any} */ (globalThis).document = env.mockDocument;

	const teardown = printAccountingReport({
		type: 'pl',
		groupName: 'Tempe Bicycle Action Group',
		reportPeriodLabel: 'This fiscal year',
		report: { totals: { income_cents: 5000, expense_cents: 1000, net_cents: 4000 } }
	});

	assert.equal(typeof teardown, 'function');
	assert.equal(env.createdIframes.length, 1);
	assert.equal(env.appendedNodes.length, 1);

	const [frameStub] = env.createdIframes;
	assert.equal(frameStub.iframe.getAttribute('aria-hidden'), 'true');
	assert.equal(frameStub.iframe.getAttribute('tabindex'), '-1');
	assert.equal(frameStub.iframe.hasAttribute('sandbox'), false);
	assert.equal(frameStub.iframe.style.opacity, '0');
	assert.equal(frameStub.iframe.style.width, '0');
	assert.equal(frameStub.iframe.style.height, '0');
	assert.notEqual(frameStub.iframe.style.display, 'none');
	assert.match(frameStub.iframe.srcdoc, /Profit &amp; Loss Statement/);
	assert.doesNotMatch(frameStub.iframe.srcdoc, /<script\b/i);

	// Before iframe load fires, document.title and print() remain untouched
	assert.equal(env.mockDocument.title, 'Accounting | Tempe Bicycle Action Group');
	assert.equal(frameStub.printCalls, 0);

	// Firing load updates document.title, registers print lifecycle listeners, and prints
	frameStub.dispatchLoad();
	assert.equal(env.mockDocument.title, 'Tempe Bicycle Action Group - Profit & Loss Statement');
	assert.equal(frameStub.focusCalls, 1);
	assert.equal(frameStub.printCalls, 1);
	assert.equal(env.windowAfterPrintListeners.size, 1);
	assert.equal(env.parentMedia.changeListeners.size, 1);

	// Firing afterprint removes the iframe, detaches listeners, and restores document.title
	env.dispatchWindowAfterPrint();
	assert.equal(env.appendedNodes.length, 0);
	assert.equal(env.mockDocument.title, 'Accounting | Tempe Bicycle Action Group');
	assert.equal(env.windowAfterPrintListeners.size, 0);
	assert.equal(env.parentMedia.changeListeners.size, 0);
	assert.equal(frameStub.frameAfterPrintListeners.size, 0);
	assert.equal(frameStub.frameMedia.changeListeners.size, 0);
});

test('printAccountingReport cleans up via matchMedia("print"), onDestroy teardown, rapid clicks, and missing/throwing fallbacks', (t) => {
	const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window');
	const previousWindow = globalThis.window;
	const hadDocument = Object.prototype.hasOwnProperty.call(globalThis, 'document');
	const previousDocument = globalThis.document;
	t.after(() => {
		if (hadWindow) globalThis.window = previousWindow;
		else delete (/** @type {any} */ (globalThis).window);
		if (hadDocument) globalThis.document = previousDocument;
		else delete (/** @type {any} */ (globalThis).document);
	});

	// 1. SSR / missing-window fallback is a safe no-op
	delete (/** @type {any} */ (globalThis).window);
	delete (/** @type {any} */ (globalThis).document);
	const noopTeardown = printAccountingReport({ type: 'bs', report: {} });
	assert.equal(typeof noopTeardown, 'function');
	noopTeardown();

	// 2. Rapid clicks tear down the previous iframe and preserve the original page title
	const env = createPrintDomEnvironment({ initialTitle: 'Accounting | Original Title' });
	/** @type {any} */ (globalThis).window = env.mockWindow;
	/** @type {any} */ (globalThis).document = env.mockDocument;

	printAccountingReport({
		type: 'pl',
		groupName: 'Club One',
		report: {}
	});
	env.createdIframes[0].dispatchLoad();
	assert.equal(env.mockDocument.title, 'Club One - Profit & Loss Statement');
	assert.equal(env.appendedNodes.length, 1);

	const secondTeardown = printAccountingReport({
		type: 'bs',
		groupName: 'Club One',
		report: {}
	});
	assert.equal(env.appendedNodes.length, 1);
	assert.equal(env.appendedNodes[0], env.createdIframes[1].iframe);
	assert.equal(env.mockDocument.title, 'Accounting | Original Title');

	// matchMedia('print') exiting print mode cleans up and restores original title
	env.createdIframes[1].dispatchLoad();
	assert.equal(env.mockDocument.title, 'Club One - Balance Sheet');
	env.parentMedia.dispatchChange(false);
	assert.equal(env.appendedNodes.length, 0);
	assert.equal(env.mockDocument.title, 'Accounting | Original Title');

	// Idempotent second call from onDestroy leaves title untouched
	env.mockDocument.title = 'Navigated Away Title';
	secondTeardown();
	assert.equal(env.mockDocument.title, 'Navigated Away Title');

	// 3. onDestroy teardown while print dialog is still open restores title and removes iframe
	const destroyTeardown = printAccountingReport({
		type: 'bs',
		groupName: 'Club Two',
		report: {}
	});
	env.createdIframes[2].dispatchLoad();
	assert.equal(env.mockDocument.title, 'Club Two - Balance Sheet');
	destroyTeardown();
	assert.equal(env.appendedNodes.length, 0);
	assert.equal(env.mockDocument.title, 'Navigated Away Title');

	// 4. Missing contentWindow tears down immediately on load
	const missingCwEnv = createPrintDomEnvironment({
		initialTitle: 'Accounting | Missing CW',
		missingContentWindow: true
	});
	printAccountingReport({
		type: 'pl',
		groupName: 'Club Three',
		report: {},
		window: missingCwEnv.mockWindow,
		document: missingCwEnv.mockDocument
	});
	assert.equal(missingCwEnv.appendedNodes.length, 1);
	missingCwEnv.createdIframes[0].dispatchLoad();
	assert.equal(missingCwEnv.appendedNodes.length, 0);
	assert.equal(missingCwEnv.mockDocument.title, 'Accounting | Missing CW');

	// 5. Throwing contentWindow.print() tears down immediately and restores title
	const throwingEnv = createPrintDomEnvironment({
		initialTitle: 'Accounting | Throwing Print',
		throwOnPrint: true
	});
	printAccountingReport({
		type: 'bs',
		groupName: 'Club Four',
		report: {},
		window: throwingEnv.mockWindow,
		document: throwingEnv.mockDocument
	});
	throwingEnv.createdIframes[0].dispatchLoad();
	assert.equal(throwingEnv.createdIframes[0].printCalls, 1);
	assert.equal(throwingEnv.appendedNodes.length, 0);
	assert.equal(throwingEnv.mockDocument.title, 'Accounting | Throwing Print');
	assert.equal(throwingEnv.windowAfterPrintListeners.size, 0);
});

test('printAccountingReport emits caption, thead, th scope="col", and th scope="row" across all 5 statement tables', () => {
	const plEnv = createPrintDomEnvironment({ initialTitle: 'Accounting | P&L' });
	const plTeardown = printAccountingReport({
		type: 'pl',
		groupName: 'Tempe Bicycle Action Group',
		reportPeriodLabel: 'FY 2026',
		window: plEnv.mockWindow,
		document: plEnv.mockDocument,
		report: {
			totals: { income_cents: 12500, expense_cents: 4200, net_cents: 8300 },
			income: [{ code: '4000', name: 'Membership Dues', period_balance_cents: 12500 }],
			expenses: [{ code: '5100', name: 'Event Permits', period_balance_cents: 4200 }]
		}
	});
	const plHtml = plEnv.createdIframes[0].iframe.srcdoc;
	plTeardown();

	const plTables = plHtml.match(/<table\b[\s\S]*?<\/table>/gi) ?? [];
	assert.equal(plTables.length, 2, 'expected 2 statement tables in Profit & Loss report');
	for (const [index, expectedCaption] of ['Money In', 'Money Out'].entries()) {
		const tableHtml = plTables[index];
		assert.ok(
			tableHtml.includes(`<caption class="sr-only">${expectedCaption}</caption>`),
			`expected sr-only caption "${expectedCaption}" in P&L table ${index + 1}`
		);
		assert.match(tableHtml, /<thead>[\s\S]*<th scope="col">Account<\/th>/);
		assert.match(tableHtml, /<thead>[\s\S]*<th scope="col" class="amount">Amount<\/th>/);
		assert.match(tableHtml, /<tbody>[\s\S]*<th scope="row" class="code-name">/);
	}
	assert.ok(
		plHtml.includes('<th scope="row" class="code-name">4000 &middot; Membership Dues</th>')
	);
	assert.ok(plHtml.includes('<th scope="row" class="code-name">5100 &middot; Event Permits</th>'));

	const bsEnv = createPrintDomEnvironment({ initialTitle: 'Accounting | BS' });
	const bsTeardown = printAccountingReport({
		type: 'bs',
		groupName: 'Tempe Bicycle Action Group',
		reportPeriodLabel: 'FY 2026',
		window: bsEnv.mockWindow,
		document: bsEnv.mockDocument,
		report: {
			totals: { assets_cents: 50000, liabilities_cents: 10000, equity_cents: 40000 },
			assets: [{ code: '1000', name: 'Operating Checking', balance_cents: 50000 }],
			liabilities: [{ code: '2000', name: 'Accounts Payable', balance_cents: 10000 }],
			equity: [{ code: '3000', name: 'Unrestricted Net Assets', balance_cents: 32000 }]
		}
	});
	const bsHtml = bsEnv.createdIframes[0].iframe.srcdoc;
	bsTeardown();

	const bsTables = bsHtml.match(/<table\b[\s\S]*?<\/table>/gi) ?? [];
	assert.equal(bsTables.length, 3, 'expected 3 statement tables in Balance Sheet report');
	for (const [index, expectedCaption] of [
		'What We Have (Assets)',
		'What We Owe (Liabilities)',
		'Equity'
	].entries()) {
		const tableHtml = bsTables[index];
		assert.ok(
			tableHtml.includes(`<caption class="sr-only">${expectedCaption}</caption>`),
			`expected sr-only caption "${expectedCaption}" in Balance Sheet table ${index + 1}`
		);
		assert.match(tableHtml, /<thead>[\s\S]*<th scope="col">Account<\/th>/);
		assert.match(tableHtml, /<thead>[\s\S]*<th scope="col" class="amount">Amount<\/th>/);
		assert.match(tableHtml, /<tbody>[\s\S]*<th scope="row" class="code-name">/);
	}
	assert.ok(
		bsHtml.includes('<th scope="row" class="code-name">1000 &middot; Operating Checking</th>')
	);
	assert.ok(
		bsHtml.includes('<th scope="row" class="code-name">2000 &middot; Accounts Payable</th>')
	);
	assert.ok(
		bsHtml.includes('<th scope="row" class="code-name">3000 &middot; Unrestricted Net Assets</th>')
	);
	assert.ok(bsHtml.includes('<th scope="row" class="code-name">Retained activity</th>'));
});

test('accounting report print modules forbid document.write/window.open and emit zero TS6387 diagnostics', () => {
	const helperSource = readFileSync(ACCOUNTING_PRINT_HELPER_PATH, 'utf8');
	const pageSource = readFileSync(ACCOUNTING_PAGE_PATH, 'utf8');

	for (const [label, source] of [
		['accountingReportPrint.js', helperSource],
		['groups/[slug]/manage/accounting/+page.svelte', pageSource]
	]) {
		assert.doesNotMatch(source, /document\.write\s*\(/, `${label} must not call document.write`);
		assert.doesNotMatch(source, /window\.open\s*\(/, `${label} must not call window.open`);
		assert.doesNotMatch(source, /\.\s*addListener\s*\(/, `${label} must not call addListener`);
		assert.doesNotMatch(
			source,
			/\.\s*removeListener\s*\(/,
			`${label} must not call removeListener`
		);
	}

	assert.doesNotMatch(helperSource, /setTimeout\s*\(/);
	assert.doesNotMatch(helperSource, /\bsandbox\b/);
	assert.doesNotMatch(helperSource, /display\s*:\s*['"]?none/);
	assert.match(helperSource, /setAttribute\(\s*'aria-hidden'\s*,\s*'true'\s*\)/);
	assert.match(helperSource, /setAttribute\(\s*'tabindex'\s*,\s*'-1'\s*\)/);
	assert.match(helperSource, /\.srcdoc\s*=/);
	assert.match(helperSource, /addEventListener\?\.\(\s*'afterprint'\s*,\s*handleAfterPrint\s*\)/);
	assert.match(helperSource, /matchMedia\(\s*'print'\s*\)/);

	assert.match(pageSource, /printAccountingReport\(/);
	assert.match(pageSource, /onDestroy\(\(\)\s*=>\s*\{[\s\S]*?teardownReportPrint\?\.\(\)/);
	assert.match(pageSource, /onclick=\{\(\)\s*=>\s*printReport\('pl'\)\}/);
	assert.match(pageSource, /onclick=\{\(\)\s*=>\s*printReport\('bs'\)\}/);

	const controlVirtualPath = resolve(
		ROOT_DIR,
		'src/lib/groups/__deprecated_document_write_control_check.js'
	);
	const { result, accountingPageVirtualPath } = collectDeprecatedDiagnostics({
		[controlVirtualPath]: [
			"const popup = window.open('', '_blank');",
			'if (popup) {',
			"  popup.document.write('<!DOCTYPE html><title>Deprecated</title>');",
			'}'
		].join('\n')
	});

	assert.deepEqual(result[ACCOUNTING_PRINT_HELPER_PATH], []);
	assert.deepEqual(result[accountingPageVirtualPath], []);
	assert.equal(result[controlVirtualPath].length, 1);
	assert.match(result[controlVirtualPath][0].message, /deprecated/i);
});
