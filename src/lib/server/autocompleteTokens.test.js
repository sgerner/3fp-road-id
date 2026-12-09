import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { parse } from 'svelte/compiler';
import { filterUsStateOptions, normalizeUsStateCode, resolveUsStateCode } from '../geo/usStates.js';
import { resolveComboboxBlurCommit } from '../ui/formControlHelpers.js';

function extractNodeAttributes(node, source) {
	const attrs = {};
	const binds = {};
	for (const attr of node.attributes ?? []) {
		if (attr.type === 'Attribute') {
			if (attr.value === true) {
				attrs[attr.name] = true;
			} else if (Array.isArray(attr.value)) {
				attrs[attr.name] = attr.value
					.map((chunk) =>
						chunk.type === 'Text' ? chunk.data : source.slice(chunk.start, chunk.end)
					)
					.join('');
			} else if (attr.value && typeof attr.value === 'object') {
				attrs[attr.name] = source.slice(attr.value.start, attr.value.end);
			}
		} else if (attr.type === 'BindDirective') {
			binds[attr.name] = attr.expression
				? source.slice(attr.expression.start, attr.expression.end)
				: attr.name;
		}
	}
	return { attrs, binds };
}

function parseRouteElements(relativePath) {
	const source = fs.readFileSync(new URL(`../../../${relativePath}`, import.meta.url), 'utf8');
	const ast = parse(source, { modern: true });
	const elements = [];

	function walk(node) {
		if (!node || typeof node !== 'object') return;
		if (node.type === 'RegularElement' || node.type === 'Component') {
			const { attrs, binds } = extractNodeAttributes(node, source);
			elements.push({
				kind: node.type,
				tag: node.name,
				attrs,
				binds,
				text: source.slice(node.start, node.end)
			});
		}

		for (const value of Object.values(node)) {
			if (Array.isArray(value)) {
				for (const item of value) walk(item);
			} else if (value && typeof value === 'object') {
				walk(value);
			}
		}
	}

	walk(ast.fragment);
	const inputs = elements.filter(
		(entry) =>
			(entry.kind === 'RegularElement' && entry.tag === 'input') ||
			(entry.kind === 'Component' && entry.tag === 'Combobox.Input')
	);
	return { source, elements, inputs };
}

function parseRouteInputs(relativePath) {
	const { source, inputs } = parseRouteElements(relativePath);
	return { source, inputs };
}

function findById(entries, id) {
	return entries.filter((entry) => entry.attrs.id === id);
}

function classTokens(entry) {
	return new Set(
		String(entry?.attrs.class || '')
			.split(/\s+/)
			.filter(Boolean)
	);
}

test('merch checkout personal and shipping inputs expose Technique H98 autocomplete tokens and normalize state autofill', () => {
	const { source, elements, inputs } = parseRouteElements('src/routes/merch/checkout/+page.svelte');

	assert.equal(findById(inputs, 'customer_name')[0]?.attrs.autocomplete, 'name');
	assert.equal(findById(inputs, 'customer_email')[0]?.attrs.autocomplete, 'email');
	assert.equal(findById(inputs, 'customer_phone')[0]?.attrs.type, 'tel');
	assert.equal(findById(inputs, 'customer_phone')[0]?.attrs.autocomplete, 'tel');

	assert.equal(findById(inputs, 'line1')[0]?.attrs.autocomplete, 'shipping address-line1');
	assert.equal(findById(inputs, 'line2')[0]?.attrs.autocomplete, 'shipping address-line2');
	assert.equal(findById(inputs, 'city')[0]?.attrs.autocomplete, 'shipping address-level2');
	assert.equal(findById(inputs, 'postal')[0]?.attrs.autocomplete, 'shipping postal-code');

	const stateCombobox = elements.find((entry) => entry.tag === 'Combobox');
	assert.ok(stateCombobox?.attrs.inputValue, 'Combobox should bind controlled inputValue');
	assert.equal(stateCombobox?.attrs.allowCustomValue, true);

	const stateInput = findById(inputs, 'state')[0];
	assert.equal(stateInput?.tag, 'Combobox.Input');
	assert.equal(stateInput?.attrs.autocomplete, 'shipping address-level1');
	assert.ok(
		stateInput?.attrs.required,
		'#state Combobox.Input should enforce required={needsAddress}'
	);
	assert.ok(stateInput?.attrs['aria-invalid'], '#state Combobox.Input should expose aria-invalid');
	assert.ok(stateInput?.attrs.oninput, '#state Combobox.Input should handle native input events');
	assert.ok(stateInput?.attrs.onchange, '#state Combobox.Input should handle native change events');
	assert.ok(stateInput?.attrs.onblur, '#state Combobox.Input should commit prefixes on blur');

	const readonlyInputs = inputs.filter((entry) => entry.attrs.readonly !== undefined);
	assert.equal(readonlyInputs.length, 0, 'readonly sr-only state proxy input should be removed');

	const stateTrigger = elements.find((entry) => entry.tag === 'Combobox.Trigger');
	assert.ok(stateTrigger, 'Combobox.Trigger should be rendered for #state');
	const triggerClasses = classTokens(stateTrigger);
	assert.ok(triggerClasses.has('min-h-11') && triggerClasses.has('min-w-11'));

	const stateItem = elements.find((entry) => entry.tag === 'Combobox.Item');
	assert.ok(
		classTokens(stateItem).has('min-h-11'),
		'Combobox.Item rows should be at least 44px tall'
	);
	assert.match(source, /No matching US states found\./);

	assert.match(source, /normalizeUsStateCode/);
	assert.match(source, /resolveUsStateCode/);
	assert.equal(normalizeUsStateCode('OR'), 'OR');
	assert.equal(normalizeUsStateCode('Oregon'), 'OR');

	assert.equal(resolveUsStateCode('Al', { commit: false }), '');
	assert.equal(resolveUsStateCode('Al', { commit: true }), 'AL');
	assert.equal(resolveUsStateCode('Alas', { commit: false }), '');
	assert.equal(resolveUsStateCode('Alas', { commit: true }), 'AK');
	assert.equal(resolveUsStateCode('', { commit: false }), '');
	assert.equal(resolveUsStateCode('', { commit: true }), '');
	assert.equal(resolveUsStateCode('Ontario', { commit: false }), '');
	assert.equal(resolveUsStateCode('Ontario', { commit: true }), '');
	assert.equal(resolveUsStateCode('New', { commit: true }), '');
	assert.equal(resolveUsStateCode('Ala', { commit: true }), '');
});

test('merch checkout state combobox mounts Combobox.Label, hides empty listbox content, announces external status, and ranks exact state matches ahead of prefixes and substrings', () => {
	const { source, elements } = parseRouteElements('src/routes/merch/checkout/+page.svelte');

	const stateLabel = elements.find((entry) => entry.tag === 'Combobox.Label');
	assert.ok(stateLabel, 'Expected <Combobox.Label> inside checkout state Combobox');
	assert.equal(stateLabel.attrs.id, 'state-label');
	assert.equal(stateLabel.attrs.for, 'state');

	const stateContent = elements.find((entry) => entry.tag === 'Combobox.Content');
	assert.ok(stateContent, 'Expected <Combobox.Content> for state options');
	assert.ok(
		stateContent.attrs.hidden,
		'Expected <Combobox.Content> to set hidden when zero states match'
	);
	assert.ok(
		!stateContent.text.includes('role="status"'),
		'Expected zero role="status" elements nested inside <Combobox.Content>'
	);
	assert.ok(
		!stateContent.text.includes('<li'),
		'Expected zero raw <li> status fallbacks inside <Combobox.Content>'
	);

	const externalStatus = elements.find(
		(entry) => entry.attrs.id === 'state-status' && entry.attrs.role === 'status'
	);
	assert.ok(externalStatus, 'Expected external role="status" live region for unmatched states');
	assert.equal(externalStatus.attrs['aria-live'], 'polite');

	// Ranked US state matching
	const orMatches = filterUsStateOptions('or').map((entry) => entry.code);
	assert.equal(orMatches[0], 'OR', 'Exact code match OR should rank first for "or"');
	assert.ok(orMatches.includes('CO'), 'Substring match CO should remain in filtered results');

	const newMatches = filterUsStateOptions('new').map((entry) => entry.code);
	assert.deepEqual(newMatches, ['NH', 'NJ', 'NM', 'NY']);

	assert.equal(filterUsStateOptions('kansas')[0]?.code, 'KS');
	assert.equal(filterUsStateOptions('virginia')[0]?.code, 'VA');
	assert.deepEqual(filterUsStateOptions('zzzz'), []);

	// Blur / Tab commit logic for 'or' -> 'OR', 'new' + ArrowDown -> 'NJ', and 'or' + ArrowDown to 'CO' -> 'CO'
	assert.equal(
		resolveComboboxBlurCommit({
			isOpen: true,
			highlightedValue: orMatches[0],
			inputValue: 'or',
			allowedValues: orMatches,
			resolveInputValue: (val) => resolveUsStateCode(val, { commit: true })
		}),
		'OR'
	);
	assert.equal(
		resolveComboboxBlurCommit({
			isOpen: true,
			highlightedValue: newMatches[1],
			hasExplicitHighlight: true,
			inputValue: 'new',
			allowedValues: newMatches,
			resolveInputValue: (val) => resolveUsStateCode(val, { commit: true })
		}),
		'NJ'
	);
	assert.equal(
		resolveComboboxBlurCommit({
			isOpen: true,
			highlightedValue: 'CO',
			hasExplicitHighlight: true,
			inputValue: 'or',
			allowedValues: orMatches,
			resolveInputValue: (val) => resolveUsStateCode(val, { commit: true })
		}),
		'CO'
	);
	assert.equal(resolveUsStateCode('or', { commit: true, highlightedCode: 'CO' }), 'CO');
	assert.equal(resolveUsStateCode('new', { commit: true, highlightedCode: 'NJ' }), 'NJ');
	assert.equal(resolveUsStateCode('or', { commit: true, highlightedCode: 'OR' }), 'OR');
	assert.equal(resolveUsStateCode('zzzz', { commit: true, highlightedCode: 'OR' }), '');
	assert.match(source, /commitStateOnComboboxExit/);
});

test('merch checkout and confirmation controls enforce mobile font sizes, 44x44px coarse targets, and CTA contrast', () => {
	const checkout = parseRouteElements('src/routes/merch/checkout/+page.svelte');
	const checkoutControlIds = [
		'customer_name',
		'customer_email',
		'customer_phone',
		'manual_method',
		'line1',
		'line2',
		'city',
		'state',
		'postal',
		'country',
		'donation',
		'notes'
	];

	for (const id of checkoutControlIds) {
		const control = findById(checkout.elements, id)[0];
		assert.ok(control, `expected checkout control #${id}`);
		const tokens = classTokens(control);
		assert.ok(tokens.has('text-base'), `#${id} should use text-base on mobile to prevent iOS zoom`);
		assert.ok(tokens.has('sm:text-sm'), `#${id} should preserve sm:text-sm on larger screens`);
		assert.ok(!tokens.has('text-sm'), `#${id} should not set unprefixed text-sm`);
	}

	const viewSummaryLink = checkout.elements.find(
		(entry) => entry.tag === 'a' && entry.attrs.href === '#checkout-summary'
	);
	const summaryTokens = classTokens(viewSummaryLink);
	for (const requiredClass of [
		'inline-flex',
		'min-h-6',
		'items-center',
		'pointer-coarse:min-h-11',
		'pointer-coarse:min-w-11'
	]) {
		assert.ok(
			summaryTokens.has(requiredClass),
			`View summary link should include ${requiredClass}`
		);
	}

	const cartButtons = checkout.elements.filter(
		(entry) =>
			entry.tag === 'button' &&
			/Decrease quantity|Increase quantity|Remove /.test(String(entry.attrs['aria-label'] || ''))
	);
	assert.equal(cartButtons.length, 3);
	for (const button of cartButtons) {
		const tokens = classTokens(button);
		for (const requiredClass of [
			'pointer-coarse:h-11',
			'pointer-coarse:min-h-11',
			'pointer-coarse:w-11',
			'pointer-coarse:min-w-11'
		]) {
			assert.ok(tokens.has(requiredClass), `cart button should include ${requiredClass}`);
		}
	}

	const confirmation = parseRouteElements('src/routes/merch/confirmation/+page.svelte');
	const checkStatusButton = confirmation.elements.find(
		(entry) => entry.tag === 'button' && entry.text.includes('Check order status')
	);
	assert.ok(checkStatusButton, 'expected Check order status button on confirmation route');
	const ctaTokens = classTokens(checkStatusButton);
	assert.ok(ctaTokens.has('bg-surface-950'));
	assert.ok(ctaTokens.has('text-primary-500'));
	assert.ok(ctaTokens.has('hover:bg-surface-50'));
	assert.ok(ctaTokens.has('hover:text-surface-950'));
	assert.ok(!ctaTokens.has('text-secondary-500'));
});

test('donate, profile, layout, and auth confirmation routes expose personal autocomplete tokens and preserve honeypots', () => {
	const donate = parseRouteInputs('src/routes/donate/+page.svelte');
	assert.equal(findById(donate.inputs, 'donor_name')[0]?.attrs.autocomplete, 'name');
	assert.equal(findById(donate.inputs, 'donor_email')[0]?.attrs.autocomplete, 'email');

	const profile = parseRouteInputs('src/routes/profile/+page.svelte');
	const fullNameInput = profile.inputs.find((entry) => entry.binds.value === 'fullName');
	assert.equal(fullNameInput?.attrs.autocomplete, 'name');

	const layout = parseRouteInputs('src/routes/+layout.svelte');
	assert.equal(findById(layout.inputs, 'login-email-m')[0]?.attrs.autocomplete, 'email');
	assert.equal(findById(layout.inputs, 'login-email')[0]?.attrs.autocomplete, 'email');
	const layoutHoneypots = layout.inputs.filter((entry) => entry.attrs.name === 'website');
	assert.equal(layoutHoneypots.length, 2);
	assert.ok(layoutHoneypots.every((entry) => entry.attrs.autocomplete === 'off'));

	const authConfirm = parseRouteInputs('src/routes/auth/confirm/+page.svelte');
	assert.equal(findById(authConfirm.inputs, 'resend-email')[0]?.attrs.autocomplete, 'email');
	const confirmHoneypots = authConfirm.inputs.filter((entry) => entry.attrs.name === 'website');
	assert.equal(confirmHoneypots.length, 1);
	assert.equal(confirmHoneypots[0]?.attrs.autocomplete, 'off');
});

test('Ride Tag login forms expose email autocomplete and keep honeypots disabled', () => {
	const roadId = parseRouteInputs('src/routes/roadid/[code]/+page.svelte');

	const emailInputs = roadId.inputs.filter((entry) => entry.attrs.type === 'email');
	assert.equal(emailInputs.length, 2);
	assert.ok(emailInputs.every((entry) => entry.attrs.autocomplete === 'email'));

	const roadIdHoneypots = roadId.inputs.filter((entry) => entry.attrs.name === 'website');
	assert.equal(roadIdHoneypots.length, 2);
	assert.ok(roadIdHoneypots.every((entry) => entry.attrs.autocomplete === 'off'));
});
