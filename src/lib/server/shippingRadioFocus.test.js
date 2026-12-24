import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { parse } from 'svelte/compiler';

/**
 * @param {any} node
 * @param {string} source
 * @returns {Record<string, string | boolean>}
 */
function extractAttributes(node, source) {
	/** @type {Record<string, string | boolean>} */
	const attrs = {};
	for (const attr of node.attributes ?? []) {
		if (attr.type === 'Attribute') {
			if (attr.value === true) {
				attrs[attr.name] = true;
			} else if (Array.isArray(attr.value)) {
				attrs[attr.name] = attr.value
					.map((/** @type {any} */ chunk) =>
						chunk.type === 'Text' ? chunk.data : source.slice(chunk.start, chunk.end)
					)
					.join('');
			} else if (attr.value && typeof attr.value === 'object') {
				attrs[attr.name] = source.slice(attr.value.start, attr.value.end);
			}
		}
	}
	return attrs;
}

/**
 * @param {any} node
 * @param {string} source
 * @param {(entry: { node: any, attrs: Record<string, string | boolean> }) => boolean} predicate
 * @returns {Array<{ node: any, attrs: Record<string, string | boolean> }>}
 */
function findElements(node, source, predicate) {
	/** @type {Array<{ node: any, attrs: Record<string, string | boolean> }>} */
	const matches = [];

	/** @param {any} current */
	function walk(current) {
		if (!current || typeof current !== 'object') return;
		if (current.type === 'RegularElement') {
			const attrs = extractAttributes(current, source);
			const entry = { node: current, attrs };
			if (predicate(entry)) {
				matches.push(entry);
			}
		}

		for (const value of Object.values(current)) {
			if (Array.isArray(value)) {
				for (const item of value) walk(item);
			} else if (value && typeof value === 'object') {
				walk(value);
			}
		}
	}

	walk(node);
	return matches;
}

/**
 * @param {string | boolean | undefined} classAttr
 * @returns {Set<string>}
 */
function parseClassTokens(classAttr) {
	return new Set(
		String(classAttr || '')
			.split(/\s+/)
			.filter(Boolean)
	);
}

test('merch checkout shipping radio label applies focus-visible outline and stacking classes', () => {
	const source = fs.readFileSync(
		new URL('../../routes/merch/checkout/+page.svelte', import.meta.url),
		'utf8'
	);
	const ast = parse(source, { modern: true });

	const shippingLabels = findElements(ast.fragment, source, ({ node }) => {
		if (node.name !== 'label') return false;
		const radios = findElements(
			node.fragment,
			source,
			({ node: child, attrs }) =>
				child.name === 'input' &&
				attrs.type === 'radio' &&
				attrs.name === 'printful_shipping_option'
		);
		return radios.length > 0;
	});

	assert.equal(
		shippingLabels.length,
		1,
		'Expected a single <label> template wrapping input[name="printful_shipping_option"]'
	);

	const labelEntry = shippingLabels[0];
	assert.ok(labelEntry, 'Expected shipping option label element');

	const shippingRadio = findElements(
		labelEntry.node.fragment,
		source,
		({ node: child, attrs }) =>
			child.name === 'input' && attrs.type === 'radio' && attrs.name === 'printful_shipping_option'
	)[0];
	assert.ok(shippingRadio, 'Expected radio input inside shipping option label');
	assert.ok(
		parseClassTokens(shippingRadio.attrs.class).has('sr-only'),
		'Expected shipping radio input to remain visually hidden with sr-only'
	);

	const labelClasses = parseClassTokens(labelEntry.attrs.class);
	assert.ok(
		labelClasses.has('has-[:focus-visible]:outline-2'),
		'Shipping radio label must include has-[:focus-visible]:outline-2'
	);
	assert.ok(
		labelClasses.has('has-[:focus-visible]:outline-offset-2'),
		'Shipping radio label must include has-[:focus-visible]:outline-offset-2'
	);

	const hasExplicitOutlineColor = [...labelClasses].some((token) =>
		/^has-\[:focus-visible\]:outline-(?!\d+$|offset-|none$|dashed$|dotted$|double$|hidden$).+/.test(
			token
		)
	);
	assert.ok(
		hasExplicitOutlineColor,
		'Shipping radio label must include an explicit has-[:focus-visible]:outline-<color> class'
	);
	assert.ok(
		labelClasses.has('has-[:focus-visible]:outline-primary-500'),
		'Shipping radio label should use has-[:focus-visible]:outline-primary-500 on the dark checkout surface'
	);
	assert.ok(
		labelClasses.has('has-[:focus-visible]:relative'),
		'Shipping radio label must include has-[:focus-visible]:relative so the outline stacks cleanly'
	);
	assert.ok(
		labelClasses.has('has-[:focus-visible]:z-10'),
		'Shipping radio label must include has-[:focus-visible]:z-10 so adjacent rows do not clip the outline'
	);
});
