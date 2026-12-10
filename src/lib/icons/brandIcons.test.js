import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseDocument } from 'htmlparser2';
import { siBluesky } from 'simple-icons';
import { compile } from 'svelte/compiler';
import { render } from 'svelte/server';

const iconsDir = path.dirname(fileURLToPath(import.meta.url));
const svelteServerUrl = import.meta.resolve('svelte/internal/server');
const simpleIconsUrl = import.meta.resolve('simple-icons');

/**
 * @param {string} filename
 * @param {Record<string, string>} [extraReplacements]
 */
function compileServerModuleToDataUrl(filename, extraReplacements = {}) {
	const fullPath = path.join(iconsDir, filename);
	const source = fs.readFileSync(fullPath, 'utf8');
	const compiled = compile(source, {
		filename: fullPath,
		generate: 'server'
	});
	assert.deepEqual(
		compiled.warnings,
		[],
		`Expected zero Svelte server compiler warnings for ${filename}`
	);

	let code = compiled.js.code
		.replaceAll("'svelte/internal/server'", JSON.stringify(svelteServerUrl))
		.replaceAll("'simple-icons'", JSON.stringify(simpleIconsUrl));

	for (const [specifier, resolvedUrl] of Object.entries(extraReplacements)) {
		code = code.replaceAll(`'${specifier}'`, JSON.stringify(resolvedUrl));
		code = code.replaceAll(`"${specifier}"`, JSON.stringify(resolvedUrl));
	}

	return `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
}

/**
 * @param {string} filename
 * @param {Record<string, string>} [extraReplacements]
 */
async function loadServerComponent(filename, extraReplacements = {}) {
	const dataUrl = compileServerModuleToDataUrl(filename, extraReplacements);
	const mod = await import(dataUrl);
	return mod.default;
}

/**
 * @param {string} html
 */
function parseRootSvg(html) {
	const doc = parseDocument(html);
	const svg = doc.children.find((node) => node.type === 'tag' && node.name === 'svg');
	assert.ok(svg && svg.type === 'tag', `Expected an <svg> element in rendered markup: ${html}`);
	return svg;
}

test('all 11 brand icon components compile cleanly in Svelte 5 runes mode without warnings', () => {
	const svelteFiles = fs
		.readdirSync(iconsDir)
		.filter((name) => name.endsWith('.svelte'))
		.sort();

	assert.equal(svelteFiles.length, 11);

	for (const filename of svelteFiles) {
		const fullPath = path.join(iconsDir, filename);
		const source = fs.readFileSync(fullPath, 'utf8');
		assert.doesNotMatch(source, /\bexport\s+let\b/, `${filename} should not use export let`);
		assert.match(source, /\$props\(/, `${filename} should declare props with $props()`);

		for (const generate of /** @type {const} */ (['client', 'server'])) {
			const compiled = compile(source, {
				filename: fullPath,
				generate,
				runes: true
			});
			assert.deepEqual(
				compiled.warnings,
				[],
				`Expected zero ${generate} compiler warnings for ${filename}`
			);
		}
	}
});

test('BrandIcon merges class and className and resolves ariaLabel fallbacks', async () => {
	const BrandIcon = await loadServerComponent('BrandIcon.svelte');

	const defaultFallback = parseRootSvg(
		render(BrandIcon, {
			props: {
				path: 'M0 0h24v24H0z',
				title: 'Example Brand',
				class: 'h-4 w-4'
			}
		}).body
	);
	assert.equal(defaultFallback.attribs.class, 'h-4 w-4');
	assert.equal(defaultFallback.attribs.role, 'img');
	assert.equal(defaultFallback.attribs['aria-label'], 'Example Brand');
	const pathNode = defaultFallback.children.find(
		(node) => node.type === 'tag' && node.name === 'path'
	);
	assert.ok(pathNode && pathNode.type === 'tag');
	assert.equal(pathNode.attribs.d, 'M0 0h24v24H0z');

	const mergedClasses = parseRootSvg(
		render(BrandIcon, {
			props: {
				path: 'M1 1h22v22H1z',
				title: 'Example Brand',
				className: 'text-primary',
				class: 'h-5 w-5',
				ariaLabel: 'Custom Brand Label'
			}
		}).body
	);
	assert.equal(mergedClasses.attribs.class, 'text-primary h-5 w-5');
	assert.equal(mergedClasses.attribs['aria-label'], 'Custom Brand Label');

	const explicitEmptyAriaLabel = parseRootSvg(
		render(BrandIcon, {
			props: {
				path: 'M1 1h22v22H1z',
				title: 'Example Brand',
				ariaLabel: ''
			}
		}).body
	);
	assert.equal(explicitEmptyAriaLabel.attribs.class, undefined);
	assert.equal(explicitEmptyAriaLabel.attribs['aria-label'], '');

	const emptyTitleOmitsAriaLabel = parseRootSvg(
		render(BrandIcon, {
			props: {
				path: 'M1 1h22v22H1z'
			}
		}).body
	);
	assert.equal(emptyTitleOmitsAriaLabel.attribs.class, undefined);
	assert.equal('aria-label' in emptyTitleOmitsAriaLabel.attribs, false);
});

test('BrandBluesky forwards class and className to BrandIcon with simple-icons metadata', async () => {
	const brandIconUrl = compileServerModuleToDataUrl('BrandIcon.svelte');
	const BrandBluesky = await loadServerComponent('BrandBluesky.svelte', {
		'./BrandIcon.svelte': brandIconUrl
	});

	const bothClasses = parseRootSvg(
		render(BrandBluesky, {
			props: {
				className: 'shrink-0',
				class: 'h-4 w-4'
			}
		}).body
	);
	assert.equal(bothClasses.attribs.class, 'shrink-0 h-4 w-4');
	assert.equal(bothClasses.attribs.role, 'img');
	assert.equal(bothClasses.attribs['aria-label'], siBluesky.title);
	const pathNode = bothClasses.children.find((node) => node.type === 'tag' && node.name === 'path');
	assert.ok(pathNode && pathNode.type === 'tag');
	assert.equal(pathNode.attribs.d, siBluesky.path);

	const noClasses = parseRootSvg(render(BrandBluesky, { props: {} }).body);
	assert.equal(noClasses.attribs.class, undefined);
});

test('BrandFacebook preserves inline SVG attributes and merges class and className', async () => {
	const BrandFacebook = await loadServerComponent('BrandFacebook.svelte');

	const bothClasses = parseRootSvg(
		render(BrandFacebook, {
			props: {
				className: 'shrink-0',
				class: 'h-4 w-4'
			}
		}).body
	);
	assert.equal(bothClasses.attribs['aria-hidden'], 'true');
	assert.equal(bothClasses.attribs.class, 'lucide-icon lucide lucide-facebook shrink-0 h-4 w-4');

	const classOnly = parseRootSvg(
		render(BrandFacebook, {
			props: {
				class: 'h-5 w-5'
			}
		}).body
	);
	assert.equal(classOnly.attribs.class, 'lucide-icon lucide lucide-facebook h-5 w-5');

	const noClasses = parseRootSvg(render(BrandFacebook, { props: {} }).body);
	assert.equal(noClasses.attribs.class, 'lucide-icon lucide lucide-facebook ');
});
