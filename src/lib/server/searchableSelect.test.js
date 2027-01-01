import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { compile, parse } from 'svelte/compiler';
import {
	getComboboxAriaState,
	getComboboxStatusMessage,
	measureComboboxPlacement,
	observeComboboxViewport,
	shouldCloseComboboxOnFocusOut,
	shouldCloseComboboxOnWindowClick
} from '#lib/ui/formControlHelpers.js';

const componentUrl = new URL('../components/ui/SearchableSelect.svelte', import.meta.url);
const toggleComponentUrl = new URL('../components/ui/Toggle.svelte', import.meta.url);
const themeCssUrl = new URL('../../3fp.css', import.meta.url);
const skeletonThemeUrl = new URL(
	'../../../node_modules/@skeletonlabs/skeleton/src/base/theme.css',
	import.meta.url
);

const componentSource = fs.readFileSync(componentUrl, 'utf8');
const toggleComponentSource = fs.readFileSync(toggleComponentUrl, 'utf8');
const themeCss = fs.readFileSync(themeCssUrl, 'utf8');
const skeletonThemeCss = fs.readFileSync(skeletonThemeUrl, 'utf8');

function walkAst(node, visit) {
	if (!node || typeof node !== 'object') return;
	visit(node);
	for (const value of Object.values(node)) {
		if (Array.isArray(value)) {
			for (const entry of value) walkAst(entry, visit);
		} else if (value && typeof value === 'object') {
			walkAst(value, visit);
		}
	}
}

function getElementsByName(ast, name) {
	const matches = [];
	walkAst(ast.fragment, (node) => {
		if (node.type === 'RegularElement' && node.name === name) {
			matches.push(node);
		}
	});
	return matches;
}

function getSvelteWindow(ast) {
	let match = null;
	walkAst(ast.fragment, (node) => {
		if (node.type === 'SvelteWindow') {
			match = node;
		}
	});
	return match;
}

function getAttribute(element, attrName) {
	return element.attributes.find((attr) => attr.type === 'Attribute' && attr.name === attrName);
}

function getAttributeStaticText(element, attrName) {
	const attr = getAttribute(element, attrName);
	if (!attr || attr.value === true) return '';
	const chunks = Array.isArray(attr.value) ? attr.value : [attr.value];
	return chunks
		.map((chunk) => {
			if (chunk.type === 'Text') return chunk.data;
			if (chunk.type === 'ExpressionTag') {
				return componentSource.slice(chunk.expression.start, chunk.expression.end);
			}
			return '';
		})
		.join('');
}

function getAttributeExpressionSource(element, attrName) {
	const attr = getAttribute(element, attrName);
	if (!attr || attr.value === true) return null;
	const chunks = Array.isArray(attr.value) ? attr.value : [attr.value];
	const exprChunk = chunks.find((chunk) => chunk.type === 'ExpressionTag');
	if (!exprChunk) return null;
	return componentSource.slice(exprChunk.expression.start, exprChunk.expression.end).trim();
}

function createSearchableSelectHarness(initialProps = {}) {
	/** @type {any} */
	const ast = parse(componentSource, { modern: true });
	const moduleCode = ast.module
		? componentSource.slice(ast.module.content.start, ast.module.content.end)
		: '';
	const instanceRaw = componentSource.slice(ast.instance.content.start, ast.instance.content.end);

	const svelteWindowEl = getSvelteWindow(ast);
	const rootDivEl = getElementsByName(ast, 'div')[0];
	const inputEl = getElementsByName(ast, 'input')[0];
	const optionEl = getElementsByName(ast, 'button')[0];

	const windowHandlersSource = {
		onclick: svelteWindowEl ? getAttributeExpressionSource(svelteWindowEl, 'onclick') : 'null'
	};
	const rootHandlersSource = {
		onfocusout: getAttributeExpressionSource(rootDivEl, 'onfocusout')
	};
	const inputHandlersSource = {
		onfocus: getAttributeExpressionSource(inputEl, 'onfocus'),
		onclick: getAttributeExpressionSource(inputEl, 'onclick'),
		onblur: getAttributeExpressionSource(inputEl, 'onblur') ?? 'null',
		oninput: getAttributeExpressionSource(inputEl, 'oninput'),
		onkeydown: getAttributeExpressionSource(inputEl, 'onkeydown')
	};
	const optionHandlersSource = {
		onpointerdown: getAttributeExpressionSource(optionEl, 'onpointerdown'),
		onmousedown: getAttributeExpressionSource(optionEl, 'onmousedown'),
		onclick: getAttributeExpressionSource(optionEl, 'onclick')
	};

	const derivedStatements = [];
	const baseOffset = ast.instance.content.start;
	const replacements = [];

	for (const stmt of ast.instance.content.body) {
		if (stmt.type === 'ImportDeclaration') {
			replacements.push({
				start: stmt.start - baseOffset,
				end: stmt.end - baseOffset,
				text: ''
			});
			continue;
		}
		if (stmt.type === 'ExportNamedDeclaration' && stmt.declaration) {
			replacements.push({
				start: stmt.start - baseOffset,
				end: stmt.end - baseOffset,
				text: componentSource.slice(stmt.declaration.start, stmt.declaration.end)
			});
			continue;
		}
		if (stmt.type === 'VariableDeclaration' && stmt.declarations.length === 1) {
			const declarator = stmt.declarations[0];
			if (
				declarator.id?.type === 'Identifier' &&
				declarator.init?.type === 'CallExpression' &&
				declarator.init.callee?.type === 'Identifier' &&
				declarator.init.callee.name === '$derived' &&
				declarator.init.arguments.length === 1
			) {
				const varName = declarator.id.name;
				const arg = declarator.init.arguments[0];
				const exprSource = componentSource.slice(arg.start, arg.end);
				derivedStatements.push(`${varName} = (${exprSource});`);
				replacements.push({
					start: stmt.start - baseOffset,
					end: stmt.end - baseOffset,
					text: `let ${varName};`
				});
			}
		}
	}

	let transformedInstance = instanceRaw;
	for (const replacement of replacements.sort((a, b) => b.start - a.start)) {
		transformedInstance =
			transformedInstance.slice(0, replacement.start) +
			replacement.text +
			transformedInstance.slice(replacement.end);
	}

	let nextTimerId = 1;
	const timers = new Map();
	const scrolledIds = [];
	const destroyCallbacks = [];

	/** @type {any} */
	const sandbox = {
		__props: { ...initialProps },
		tick: () => Promise.resolve(),
		onDestroy(fn) {
			if (typeof fn === 'function') destroyCallbacks.push(fn);
		},
		getComboboxAriaState,
		getComboboxStatusMessage,
		measureComboboxPlacement,
		observeComboboxViewport,
		shouldCloseComboboxOnFocusOut,
		shouldCloseComboboxOnWindowClick,
		...(initialProps.__window ? { window: initialProps.__window } : {}),
		setTimeout(fn, delay) {
			const id = nextTimerId++;
			timers.set(id, { fn, delay });
			return id;
		},
		clearTimeout(id) {
			timers.delete(id);
		},
		document: initialProps.__window?.document ?? {
			getElementById(id) {
				return {
					scrollIntoView() {
						scrolledIds.push(id);
					}
				};
			}
		}
	};

	const harnessSource = `
		${moduleCode}
		function __mount(__props) {
			const $props = () => __props;
			const $bindable = (fallback) => fallback;
			const $state = (initial) => initial;
			const __effects = [];
			const $effect = (fn) => {
				if (typeof fn === 'function') __effects.push(fn);
			};
			${transformedInstance}
			if (__props.__containerEl) containerEl = __props.__containerEl;
			if (__props.__inputEl) inputEl = __props.__inputEl;
			function __recompute() {
				${derivedStatements.join('\n')}
				for (const __runEffect of __effects) __runEffect();
				${derivedStatements.join('\n')}
			}
			__recompute();

			const __windowHandlers = {
				onclick: ${windowHandlersSource.onclick}
			};

			const __rootHandlers = {
				onfocusout: ${rootHandlersSource.onfocusout}
			};

			const __inputHandlers = {
				onfocus: ${inputHandlersSource.onfocus},
				onclick: ${inputHandlersSource.onclick},
				onblur: ${inputHandlersSource.onblur},
				oninput: ${inputHandlersSource.oninput},
				onkeydown: ${inputHandlersSource.onkeydown}
			};

			function __optionHandlers(item, index) {
				return {
					onpointerdown: ${optionHandlersSource.onpointerdown},
					onmousedown: ${optionHandlersSource.onmousedown},
					onclick: ${optionHandlersSource.onclick}
				};
			}

			return {
				hasOnBlurHandler: Boolean(__inputHandlers.onblur),
				getState() {
					__recompute();
					return {
						open,
						query,
						listboxId,
						activeIndex,
						disabled,
						openUpward,
						listboxMaxHeight,
						visibleItems,
						comboboxAria,
						statusMessage
					};
				},
				setProps(nextProps) {
					if ('items' in nextProps) items = nextProps.items;
					if ('query' in nextProps) query = nextProps.query;
					if ('disabled' in nextProps) disabled = nextProps.disabled;
					if ('maxItems' in nextProps) maxItems = nextProps.maxItems;
					__recompute();
				},
				clickWindow(target) {
					__windowHandlers.onclick?.({ target });
					__recompute();
				},
				focusOutRoot(event = {}) {
					__rootHandlers.onfocusout(event);
					__recompute();
				},
				focusInput(event = {}) {
					__inputHandlers.onfocus(event);
					__recompute();
				},
				clickInput(event = {}) {
					__inputHandlers.onclick(event);
					__recompute();
				},
				blurInput(event = {}) {
					__inputHandlers.onblur?.(event);
					__recompute();
				},
				inputValue(value) {
					__inputHandlers.oninput({ currentTarget: { value } });
					__recompute();
				},
				keydownInput(key) {
					let defaultPrevented = false;
					__inputHandlers.onkeydown({
						key,
						preventDefault() {
							defaultPrevented = true;
						}
					});
					__recompute();
					return { defaultPrevented };
				},
				pointerdownOption(index) {
					__recompute();
					const item = visibleItems[index];
					let defaultPrevented = false;
					__optionHandlers(item, index).onpointerdown({
						preventDefault() {
							defaultPrevented = true;
						}
					});
					__recompute();
					return { defaultPrevented };
				},
				mousedownOption(index) {
					__recompute();
					const item = visibleItems[index];
					let defaultPrevented = false;
					__optionHandlers(item, index).onmousedown({
						preventDefault() {
							defaultPrevented = true;
						}
					});
					__recompute();
					return { defaultPrevented };
				},
				clickOption(index) {
					__recompute();
					const item = visibleItems[index];
					__optionHandlers(item, index).onclick({});
					__recompute();
				}
			};
		}
	`;

	vm.createContext(sandbox);
	vm.runInContext(harnessSource, sandbox);
	const instance = sandbox.__mount(sandbox.__props);

	return {
		...instance,
		scrolledIds,
		pendingTimerCount: () => timers.size,
		destroy() {
			for (const fn of destroyCallbacks.splice(0)) fn();
		},
		flushTimers() {
			for (const [id, entry] of [...timers.entries()]) {
				timers.delete(id);
				entry.fn();
			}
		}
	};
}

function parseOklchToRelativeLuminance(oklchValue) {
	const match = oklchValue.match(
		/oklch\(\s*([\d.]+)%?\s+([\d.]+)\s+(?:none|([\d.]+)(?:deg)?)\s*\)/i
	);
	assert.ok(match, `Expected valid oklch() token, got: ${oklchValue}`);

	const l = oklchValue.includes('%') ? Number(match[1]) / 100 : Number(match[1]);
	const c = Number(match[2]);
	const hRad = match[3] ? (Number(match[3]) * Math.PI) / 180 : 0;

	const a = c * Math.cos(hRad);
	const b = c * Math.sin(hRad);

	const l_ = l + 0.3963377774 * a + 0.2158037573 * b;
	const m_ = l - 0.1055613458 * a - 0.0638541728 * b;
	const s_ = l - 0.0894841775 * a - 1.291485548 * b;

	const lCube = l_ ** 3;
	const mCube = m_ ** 3;
	const sCube = s_ ** 3;

	const rLin = Math.min(
		1,
		Math.max(0, 4.0767416621 * lCube - 3.3077115913 * mCube + 0.2309699292 * sCube)
	);
	const gLin = Math.min(
		1,
		Math.max(0, -1.2684380046 * lCube + 2.6097574011 * mCube - 0.3413193965 * sCube)
	);
	const bLin = Math.min(
		1,
		Math.max(0, -0.0041960863 * lCube - 0.7034186147 * mCube + 1.707614701 * sCube)
	);

	return 0.2126 * rLin + 0.7152 * gLin + 0.0722 * bLin;
}

function contrastRatio(lumA, lumB) {
	const lighter = Math.max(lumA, lumB);
	const darker = Math.min(lumA, lumB);
	return (lighter + 0.05) / (darker + 0.05);
}

function getThemeCustomProperty(css, propName) {
	const escaped = propName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const match = css.match(new RegExp(`${escaped}\\s*:\\s*([^;]+);`));
	assert.ok(match, `Missing custom property ${propName}`);
	return match[1].trim();
}

test('SearchableSelect and Toggle compile cleanly in Svelte 5 runes mode for client and server targets', () => {
	for (const [filename, source] of [
		['SearchableSelect.svelte', componentSource],
		['Toggle.svelte', toggleComponentSource]
	]) {
		const clientResult = compile(source, {
			filename,
			generate: 'client'
		});
		const serverResult = compile(source, {
			filename,
			generate: 'server'
		});
		assert.ok(clientResult.js.code.length > 0, `${filename} client output should be non-empty`);
		assert.ok(serverResult.js.code.length > 0, `${filename} server output should be non-empty`);
		assert.deepEqual(clientResult.warnings, [], `${filename} client warnings should be empty`);
		assert.deepEqual(serverResult.warnings, [], `${filename} server warnings should be empty`);
		assert.equal(
			clientResult.metadata.runes,
			true,
			`${filename} client should compile in runes mode`
		);
		assert.equal(
			serverResult.metadata.runes,
			true,
			`${filename} server should compile in runes mode`
		);
	}
});

test('SearchableSelect reopens listbox on tap/click and typing while input remains focused', () => {
	const items = [
		{ id: 'checking', label: 'Operating Checking', group: 'Cash' },
		{ id: 'dues', label: 'Membership Dues', group: 'Income' }
	];
	const queries = [];
	const selections = [];

	const harness = createSearchableSelectHarness({
		items,
		onQueryChange: (value) => queries.push(value),
		onSelect: (item) => selections.push(item)
	});

	assert.equal(harness.getState().open, false);

	// Initial focus opens listbox and initializes listboxId.
	harness.focusInput();
	assert.equal(harness.getState().open, true);
	assert.match(harness.getState().listboxId, /^searchable-select-\d+$/);

	// Selecting an option keeps input focused via pointerdown/mousedown preventDefault and closes on click.
	assert.equal(harness.pointerdownOption(0).defaultPrevented, true);
	assert.equal(harness.mousedownOption(0).defaultPrevented, true);
	assert.equal(harness.getState().open, true);
	assert.equal(selections.length, 0);

	harness.clickOption(0);
	assert.equal(harness.getState().open, false);
	assert.equal(harness.getState().query, 'Operating Checking');
	assert.deepEqual(selections, [items[0]]);

	// Re-tapping the still-focused input fires onclick without onfocus and reopens the listbox.
	harness.clickInput();
	assert.equal(harness.getState().open, true);

	// Choosing again closes the listbox; clearing search input ('') via oninput reopens unfiltered options.
	harness.clickOption(1);
	assert.equal(harness.getState().open, false);
	assert.equal(harness.getState().query, 'Membership Dues');

	harness.inputValue('');
	assert.equal(harness.getState().open, true);
	assert.equal(harness.getState().query, '');
	assert.equal(queries.at(-1), '');
});

test('SearchableSelect keeps options open on null-relatedTarget focusout (virtual keyboard dismissal) while closing on option click, outside click, external focusout, Tab, and Escape', () => {
	const items = [
		{ id: 'supplies', label: 'Event Supplies' },
		{ id: 'grants', label: 'Safety Grants' }
	];
	const selected = [];
	const insideNode = { id: 'inside' };
	const outsideNode = { id: 'outside' };
	const container = { contains: (target) => target === insideNode };

	const harness = createSearchableSelectHarness({
		items,
		__containerEl: container,
		onSelect: (item) => selected.push(item.id)
	});

	assert.equal(harness.hasOnBlurHandler, false, 'Expected onblur closeTimer to be removed');

	// Lowering mobile virtual keyboard fires blur/focusout with relatedTarget === null: options stay open with zero timers.
	harness.focusInput();
	harness.blurInput();
	harness.focusOutRoot({ currentTarget: container, relatedTarget: null });
	assert.equal(harness.pendingTimerCount(), 0);
	harness.flushTimers();
	assert.equal(harness.getState().open, true);

	// Full pointer + mouse + click sequence selects once and closes.
	assert.equal(harness.pointerdownOption(0).defaultPrevented, true);
	assert.equal(harness.mousedownOption(0).defaultPrevented, true);
	assert.deepEqual(selected, []);

	harness.clickOption(0);
	assert.deepEqual(selected, ['supplies']);
	assert.equal(harness.getState().open, false);

	// Screen reader (VoiceOver / TalkBack) synthetic .click() after null-relatedTarget blur selects once.
	harness.clickInput();
	assert.equal(harness.getState().open, true);
	harness.focusOutRoot({ currentTarget: container, relatedTarget: null });
	assert.equal(harness.getState().open, true);

	harness.clickOption(1);
	assert.deepEqual(selected, ['supplies', 'grants']);
	assert.equal(harness.getState().open, false);

	// Inside click keeps menu open; outside window click closes menu.
	harness.clickInput();
	assert.equal(harness.getState().open, true);
	harness.clickWindow(insideNode);
	assert.equal(harness.getState().open, true);
	harness.clickWindow(outsideNode);
	assert.equal(harness.getState().open, false);

	// External focusout closes menu.
	harness.clickInput();
	assert.equal(harness.getState().open, true);
	harness.focusOutRoot({ currentTarget: container, relatedTarget: outsideNode });
	assert.equal(harness.getState().open, false);

	// Tab and Escape close menu.
	harness.clickInput();
	assert.equal(harness.getState().open, true);
	assert.equal(harness.keydownInput('Tab').defaultPrevented, false);
	assert.equal(harness.getState().open, false);

	harness.clickInput();
	assert.equal(harness.getState().open, true);
	assert.equal(harness.keydownInput('Escape').defaultPrevented, true);
	assert.equal(harness.getState().open, false);
});

test('SearchableSelect applies z-50 visual-viewport placement, flips upward when space below is tight, and cleans up viewport listeners', () => {
	const ast = parse(componentSource, { modern: true });
	const listboxEl = getElementsByName(ast, 'div').find(
		(el) => getAttributeStaticText(el, 'role') === 'listbox'
	);
	const listboxClassText = getAttributeStaticText(listboxEl, 'class');
	assert.match(listboxClassText, /\bz-50\b/);
	assert.doesNotMatch(listboxClassText, /\bz-10\b/);
	assert.match(listboxClassText, /\bbottom-full\b/);

	const vvListeners = new Map();
	let anchorRect = { top: 260, bottom: 304 };
	const mockDoc = {
		querySelector(sel) {
			if (sel === '.app-header') {
				return { getBoundingClientRect: () => ({ top: 0, bottom: 73, height: 73 }) };
			}
			return null;
		},
		getElementById() {
			return null;
		}
	};
	const mockWindow = {
		innerWidth: 375,
		innerHeight: 360,
		document: mockDoc,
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
		addEventListener() {},
		removeEventListener() {}
	};

	const harness = createSearchableSelectHarness({
		items: [{ id: 'club-1', label: 'Bicycle Coalition' }],
		__window: mockWindow,
		__inputEl: {
			ownerDocument: mockDoc,
			getBoundingClientRect: () => anchorRect
		}
	});

	harness.focusInput();
	assert.equal(harness.getState().open, true);
	assert.equal(harness.getState().openUpward, true);
	assert.equal(harness.getState().listboxMaxHeight, 171);
	assert.equal(vvListeners.size, 2);

	// Scrolling input near top flips downward on visualViewport scroll event
	anchorRect = { top: 100, bottom: 144 };
	vvListeners.get('scroll')();
	assert.equal(harness.getState().openUpward, false);
	assert.equal(harness.getState().listboxMaxHeight, 200);

	harness.destroy();
	assert.equal(vvListeners.size, 0);
});

test('SearchableSelect preserves keyboard navigation and blocks mutations when disabled', () => {
	const items = [
		{ id: 'a', label: 'Alpha' },
		{ id: 'b', label: 'Beta' }
	];
	const queries = [];
	const selected = [];

	const harness = createSearchableSelectHarness({
		items,
		onQueryChange: (value) => queries.push(value),
		onSelect: (item) => selected.push(item.id)
	});

	assert.equal(harness.keydownInput('ArrowDown').defaultPrevented, true);
	assert.equal(harness.getState().open, true);
	assert.equal(harness.getState().activeIndex, 0);

	assert.equal(harness.keydownInput('ArrowDown').defaultPrevented, true);
	assert.equal(harness.getState().activeIndex, 1);

	assert.equal(harness.keydownInput('Enter').defaultPrevented, true);
	assert.equal(harness.getState().open, false);
	assert.deepEqual(selected, ['b']);

	assert.equal(harness.keydownInput('ArrowUp').defaultPrevented, true);
	assert.equal(harness.getState().open, true);
	assert.equal(harness.getState().activeIndex, 1);

	assert.equal(harness.keydownInput('Escape').defaultPrevented, true);
	assert.equal(harness.getState().open, false);
	assert.equal(harness.getState().activeIndex, -1);

	// Disabled combobox ignores focus, click, input, keydown, and option selection.
	const queryCountBeforeDisable = queries.length;
	harness.setProps({ disabled: true });
	harness.focusInput();
	harness.clickInput();
	harness.inputValue('Blocked');
	harness.keydownInput('ArrowDown');
	harness.clickOption(0);

	assert.equal(harness.getState().open, false);
	assert.equal(harness.getState().query, 'Beta');
	assert.equal(queries.length, queryCountBeforeDisable);
	assert.deepEqual(selected, ['b']);
});

test('SearchableSelect enforces >=44px mobile tap targets and >=16px input text under 3fp scaling', () => {
	const ast = parse(componentSource, { modern: true });
	const inputEl = getElementsByName(ast, 'input')[0];
	const optionEl = getElementsByName(ast, 'button')[0];

	const inputClasses = getAttributeStaticText(inputEl, 'class').split(/\s+/);
	const optionClasses = getAttributeStaticText(optionEl, 'class').split(/\s+/);

	assert.ok(inputClasses.includes('min-h-11'), 'Expected min-h-11 on combobox input');
	assert.ok(inputClasses.includes('py-2'), 'Expected py-2 on combobox input');
	assert.ok(inputClasses.includes('text-base'), 'Expected text-base on combobox input');
	assert.ok(!inputClasses.includes('py-1.5'), 'Expected py-1.5 to be removed from combobox input');
	assert.ok(
		!inputClasses.includes('text-sm'),
		'Expected text-sm to be removed from combobox input'
	);
	assert.ok(optionClasses.includes('min-h-11'), 'Expected min-h-11 on listbox option button');

	const textScaling = Number(getThemeCustomProperty(themeCss, '--text-scaling'));
	const spacingRem = parseFloat(getThemeCustomProperty(themeCss, '--spacing'));
	const rootFontPx = 16;

	const minTapTargetPx = 11 * spacingRem * rootFontPx;
	const inputFontSizePx = 1 * textScaling * rootFontPx;

	assert.equal(minTapTargetPx, 44);
	assert.ok(
		inputFontSizePx >= 16,
		`Expected input font size >= 16px, got ${inputFontSizePx.toFixed(3)}px`
	);
});

test('SearchableSelect uses paired surface tokens exceeding WCAG AA contrast in light and dark modes', () => {
	const ast = parse(componentSource, { modern: true });
	const divs = getElementsByName(ast, 'div');
	const listboxEl = divs.find((el) => getAttributeStaticText(el, 'role') === 'listbox');
	const emptyEl = divs.find((el) => getAttributeStaticText(el, 'role') === 'status');
	const optionEl = getElementsByName(ast, 'button')[0];
	const spans = getElementsByName(ast, 'span');
	const metaSpan = spans[1];

	assert.ok(listboxEl, 'Expected [role="listbox"] container');
	assert.ok(emptyEl, 'Expected [role="status"] empty state');

	const listboxClasses = getAttributeStaticText(listboxEl, 'class').split(/\s+/);
	const optionClassText = getAttributeStaticText(optionEl, 'class');
	const metaClasses = getAttributeStaticText(metaSpan, 'class').split(/\s+/);
	const emptyClasses = getAttributeStaticText(emptyEl, 'class').split(/\s+/);

	assert.ok(listboxClasses.includes('bg-surface-50-950'));
	assert.ok(listboxClasses.includes('text-surface-950-50'));
	assert.ok(listboxClasses.includes('border-surface-300-700'));
	assert.ok(!listboxClasses.includes('bg-surface-950/95'));
	assert.ok(!listboxClasses.includes('border-surface-500/10'));
	assert.ok(!listboxClasses.includes('backdrop-blur'));

	assert.match(optionClassText, /\bhover:bg-surface-200-800\b/);
	assert.match(optionClassText, /\bbg-surface-200-800\b/);
	assert.doesNotMatch(optionClassText, /bg-surface-500\/10/);

	assert.ok(metaClasses.includes('text-surface-700-300'));
	assert.ok(!metaClasses.includes('text-surface-500'));
	assert.ok(emptyClasses.includes('text-surface-700-300'));
	assert.ok(!emptyClasses.includes('text-surface-500'));

	// Verify Skeleton paired surface tokens exist in @skeletonlabs/skeleton theme.css
	for (const pairedToken of [
		'--color-surface-50-950',
		'--color-surface-950-50',
		'--color-surface-300-700',
		'--color-surface-700-300',
		'--color-surface-200-800'
	]) {
		assert.ok(getThemeCustomProperty(skeletonThemeCss, pairedToken));
	}

	const surfaceLum = {
		50: parseOklchToRelativeLuminance(getThemeCustomProperty(themeCss, '--color-surface-50')),
		200: parseOklchToRelativeLuminance(getThemeCustomProperty(themeCss, '--color-surface-200')),
		300: parseOklchToRelativeLuminance(getThemeCustomProperty(themeCss, '--color-surface-300')),
		700: parseOklchToRelativeLuminance(getThemeCustomProperty(themeCss, '--color-surface-700')),
		800: parseOklchToRelativeLuminance(getThemeCustomProperty(themeCss, '--color-surface-800')),
		950: parseOklchToRelativeLuminance(getThemeCustomProperty(themeCss, '--color-surface-950'))
	};

	// Light mode: bg-surface-50, active bg-surface-200, label text-surface-950, meta/empty text-surface-700
	const lightLabelContrast = contrastRatio(surfaceLum[950], surfaceLum[50]);
	const lightMetaContrast = contrastRatio(surfaceLum[700], surfaceLum[50]);
	const lightActiveLabelContrast = contrastRatio(surfaceLum[950], surfaceLum[200]);
	const lightActiveMetaContrast = contrastRatio(surfaceLum[700], surfaceLum[200]);

	assert.ok(Math.abs(lightLabelContrast - 18.88) < 0.05, `Got ${lightLabelContrast}`);
	assert.ok(Math.abs(lightMetaContrast - 9.74) < 0.05, `Got ${lightMetaContrast}`);
	assert.ok(lightActiveLabelContrast >= 4.5, `Got ${lightActiveLabelContrast}`);
	assert.ok(lightActiveMetaContrast >= 4.5, `Got ${lightActiveMetaContrast}`);

	// Dark mode: bg-surface-950, active bg-surface-800, label text-surface-50, meta/empty text-surface-300
	const darkLabelContrast = contrastRatio(surfaceLum[50], surfaceLum[950]);
	const darkMetaContrast = contrastRatio(surfaceLum[300], surfaceLum[950]);
	const darkActiveLabelContrast = contrastRatio(surfaceLum[50], surfaceLum[800]);
	const darkActiveMetaContrast = contrastRatio(surfaceLum[300], surfaceLum[800]);

	assert.ok(Math.abs(darkLabelContrast - 18.88) < 0.05, `Got ${darkLabelContrast}`);
	assert.ok(darkMetaContrast >= 4.5, `Got ${darkMetaContrast}`);
	assert.ok(darkActiveLabelContrast >= 4.5, `Got ${darkActiveLabelContrast}`);
	assert.ok(darkActiveMetaContrast >= 4.5, `Got ${darkActiveMetaContrast}`);
});

test('SearchableSelect gates aria-controls, hides empty listbox, updates external role="status", and closes on Tab or external focusout', () => {
	const ast = parse(componentSource, { modern: true });
	const divs = getElementsByName(ast, 'div');
	const listboxEl = divs.find((el) => getAttributeStaticText(el, 'role') === 'listbox');
	let nestedStatusInListbox = false;
	walkAst(listboxEl, (node) => {
		if (
			node !== listboxEl &&
			node.type === 'RegularElement' &&
			getAttributeStaticText(node, 'role') === 'status'
		) {
			nestedStatusInListbox = true;
		}
	});
	assert.equal(nestedStatusInListbox, false, 'Expected role="status" outside role="listbox"');

	const items = [
		{ id: 'checking', label: 'Operating Checking' },
		{ id: 'dues', label: 'Membership Dues' }
	];
	const harness = createSearchableSelectHarness({
		items,
		emptyMessage: 'No matching accounts.'
	});

	// Closed state omits aria-controls and sets aria-expanded=false
	assert.equal(harness.getState().comboboxAria.ariaExpanded, false);
	assert.equal(harness.getState().comboboxAria.ariaControls, undefined);
	assert.equal(harness.getState().statusMessage, '');

	// Open with options exposes listboxId and aria-expanded=true
	harness.focusInput();
	assert.equal(harness.getState().comboboxAria.isListboxOpen, true);
	assert.equal(harness.getState().comboboxAria.ariaExpanded, true);
	assert.equal(harness.getState().comboboxAria.ariaControls, harness.getState().listboxId);
	assert.equal(harness.getState().statusMessage, '');

	// Zero matches ('zzzz') hides listbox, omits aria-controls, sets aria-expanded=false, and announces emptyMessage
	harness.inputValue('zzzz');
	harness.setProps({ items: [] });
	assert.equal(harness.getState().open, true);
	assert.equal(harness.getState().comboboxAria.isListboxOpen, false);
	assert.equal(harness.getState().comboboxAria.ariaExpanded, false);
	assert.equal(harness.getState().comboboxAria.ariaControls, undefined);
	assert.equal(harness.getState().comboboxAria.showEmptyStatus, true);
	assert.equal(harness.getState().statusMessage, 'No matching accounts.');

	// Tab closes open popup immediately without preventing default sequential focus
	harness.setProps({ items });
	harness.keydownInput('ArrowDown');
	assert.equal(harness.getState().open, true);
	assert.equal(harness.getState().activeIndex, 0);
	const tabResult = harness.keydownInput('Tab');
	assert.equal(tabResult.defaultPrevented, false);
	assert.equal(harness.getState().open, false);
	assert.equal(harness.getState().activeIndex, -1);

	// External focusout closes open popup while internal focus keeps it open
	harness.focusInput();
	const insideNode = {};
	const outsideNode = {};
	const container = { contains: (target) => target === insideNode };
	harness.focusOutRoot({ currentTarget: container, relatedTarget: insideNode });
	assert.equal(harness.getState().open, true);
	harness.focusOutRoot({ currentTarget: container, relatedTarget: outsideNode });
	assert.equal(harness.getState().open, false);
});
