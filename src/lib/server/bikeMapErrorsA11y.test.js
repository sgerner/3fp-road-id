import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseDocument } from 'htmlparser2';
import { findAll, textContent } from 'domutils';
import { compile, compileModule } from 'svelte/compiler';
import { render } from 'svelte/server';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/** @type {Array<{ city: string; state: string; url: string; topic?: string; portal?: string; phone?: string; email?: string; note?: string }>} */
const cities = JSON.parse(
	fs.readFileSync(path.join(repoRoot, 'src/routes/learn/bike-map-errors/cities.json'), 'utf8')
);

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier.startsWith('#lib/') && !path.extname(specifier)) {
			const relPath = specifier.slice('#lib/'.length);
			for (const ext of ['.js', '.ts', '.svelte', '/index.js', '/index.ts']) {
				const candidate = path.join(repoRoot, 'src/lib', `${relPath}${ext}`);
				if (fs.existsSync(candidate)) {
					return {
						url: pathToFileURL(candidate).href,
						shortCircuit: true
					};
				}
			}
		}
		if (
			(specifier.startsWith('./') || specifier.startsWith('../')) &&
			context.parentURL?.startsWith('file://')
		) {
			const parentDir = path.dirname(fileURLToPath(context.parentURL));
			if (!fs.existsSync(path.resolve(parentDir, specifier))) {
				for (const ext of ['.js', '.ts', '.svelte', '/index.js', '/index.ts']) {
					const candidate = path.resolve(parentDir, `${specifier}${ext}`);
					if (fs.existsSync(candidate)) {
						return {
							url: pathToFileURL(candidate).href,
							shortCircuit: true
						};
					}
				}
			}
		}
		return nextResolve(specifier, {
			...context,
			conditions: [...new Set([...(context.conditions || []), 'svelte'])]
		});
	},
	load(url, context, nextLoad) {
		if (url.endsWith('.json') && url.startsWith('file://')) {
			const filename = fileURLToPath(url);
			const raw = fs.readFileSync(filename, 'utf8');
			return { format: 'module', shortCircuit: true, source: `export default ${raw};` };
		}
		if (url.endsWith('.svelte.js')) {
			const filename = fileURLToPath(url);
			const source = fs.readFileSync(filename, 'utf8');
			const compiled = compileModule(source, { generate: 'server', filename });
			return { format: 'module', shortCircuit: true, source: compiled.js.code };
		}
		if (url.endsWith('.svelte')) {
			const filename = fileURLToPath(url);
			const source = fs.readFileSync(filename, 'utf8');
			const compiled = compile(source, { generate: 'server', filename });
			if (!filename.includes(`${path.sep}node_modules${path.sep}`)) {
				assert.equal(
					compiled.warnings.length,
					0,
					`unexpected compiler warnings in ${filename}: ${compiled.warnings.map((w) => w.code).join(', ')}`
				);
			}
			return { format: 'module', shortCircuit: true, source: compiled.js.code };
		}
		return nextLoad(url, context);
	}
});

const { default: CityContacts } =
	await import('../../routes/learn/bike-map-errors/CityContacts.svelte');
const { default: BikeMapErrorsPage } =
	await import('../../routes/learn/bike-map-errors/+page.svelte');

test('SSR CityContacts gives every primary and secondary contact link across all 120 cities a unique, voice-control-friendly city-scoped aria-label', () => {
	assert.equal(cities.length, 120, 'expected 120 cities in cities.json');

	const html = render(CityContacts, {
		props: { expanded: true }
	}).body;
	const doc = parseDocument(html);

	const items = findAll((el) => el.type === 'tag' && el.name === 'li', doc.children);
	assert.equal(items.length, cities.length, 'expected all 120 city entries to render');

	/** @type {string[]} */
	const allLabels = [];
	let portalCount = 0;
	let phone311Count = 0;
	let directPhoneCount = 0;
	let emailCount = 0;

	for (let i = 0; i < cities.length; i += 1) {
		const entry = cities[i];
		const item = items[i];
		const citySuffix = `for ${entry.city}, ${entry.state}`;
		const anchors = findAll((el) => el.type === 'tag' && el.name === 'a', item.children);

		const expectedLinkCount =
			1 + (entry.portal ? 1 : 0) + (entry.phone ? 1 : 0) + (entry.email ? 1 : 0);
		assert.equal(
			anchors.length,
			expectedLinkCount,
			`expected ${expectedLinkCount} links for ${entry.city}, ${entry.state}`
		);

		for (const anchor of anchors) {
			const visibleText = textContent(anchor).replace(/\s+/g, ' ').trim();
			const ariaLabel = anchor.attribs?.['aria-label'] ?? '';
			assert.ok(
				ariaLabel.length > 0,
				`missing aria-label on "${visibleText}" for ${entry.city}, ${entry.state}`
			);
			assert.ok(
				ariaLabel.startsWith(visibleText),
				`aria-label "${ariaLabel}" should start with visible text "${visibleText}"`
			);
			assert.equal(
				ariaLabel,
				`${visibleText} ${citySuffix}`,
				`expected city-scoped aria-label for ${entry.city}, ${entry.state}`
			);
			allLabels.push(ariaLabel);
		}

		if (entry.portal) {
			portalCount += 1;
			const portalAnchor = anchors.find((a) => a.attribs?.href === entry.portal);
			assert.ok(portalAnchor, `expected portal link for ${entry.city}, ${entry.state}`);
			assert.equal(portalAnchor.attribs['aria-label'], `Request portal ${citySuffix}`);
		}

		if (entry.phone) {
			const expectedVisible = entry.phone === '311' ? 'Call 311 locally' : `Call ${entry.phone}`;
			const phoneAnchor = anchors.find((a) => a.attribs?.href?.startsWith('tel:'));
			assert.ok(phoneAnchor, `expected phone link for ${entry.city}, ${entry.state}`);
			assert.equal(phoneAnchor.attribs['aria-label'], `${expectedVisible} ${citySuffix}`);
			if (entry.phone === '311') {
				phone311Count += 1;
			} else {
				directPhoneCount += 1;
			}
		}

		if (entry.email) {
			emailCount += 1;
			const emailAnchor = anchors.find((a) => a.attribs?.href === `mailto:${entry.email}`);
			assert.ok(emailAnchor, `expected email link for ${entry.city}, ${entry.state}`);
			assert.equal(emailAnchor.attribs['aria-label'], `${entry.email} ${citySuffix}`);
		}
	}

	assert.equal(portalCount, 1);
	assert.equal(phone311Count, 29);
	assert.equal(directPhoneCount, 27);
	assert.equal(emailCount, 1);
	assert.equal(allLabels.length, 178);
	assert.equal(
		new Set(allLabels).size,
		allLabels.length,
		'every city contact link label must be unique'
	);

	// Verify default unexpanded render preserves the 5-city limit and expand button
	const collapsedDoc = parseDocument(render(CityContacts).body);
	const collapsedItems = findAll(
		(el) => el.type === 'tag' && el.name === 'li',
		collapsedDoc.children
	);
	assert.equal(collapsedItems.length, 5);
	const expandButton = findAll(
		(el) => el.type === 'tag' && el.name === 'button' && el.attribs?.['aria-expanded'] === 'false',
		collapsedDoc.children
	)[0];
	assert.ok(expandButton, 'expected Show all cities button in collapsed state');
	assert.equal(textContent(expandButton).trim(), `Show all ${cities.length} cities`);
});

test('SSR /learn/bike-map-errors groups scenario switcher buttons and sets explicit ARIA table roles', () => {
	const html = render(BikeMapErrorsPage).body;
	const doc = parseDocument(html);

	// 1. Scenario switcher group container and pressed buttons
	const switcherGroups = findAll(
		(el) =>
			el.type === 'tag' &&
			el.attribs?.role === 'group' &&
			el.attribs?.['aria-label'] === 'Map error examples',
		doc.children
	);
	assert.equal(switcherGroups.length, 1, 'expected one Map error examples group container');

	const switcherButtons = findAll(
		(el) => el.type === 'tag' && el.name === 'button',
		switcherGroups[0].children
	);
	assert.deepEqual(
		switcherButtons.map((btn) => textContent(btn).trim()),
		['Missing lane', 'Wrong lane type', 'Temporary closure']
	);
	assert.deepEqual(
		switcherButtons.map((btn) => btn.attribs?.['aria-pressed']),
		['true', 'false', 'false']
	);

	// 2. Explicit ARIA table roles preserved for mobile display: block layout
	const tables = findAll((el) => el.type === 'tag' && el.name === 'table', doc.children);
	assert.equal(tables.length, 1, 'expected one reporting table');
	const table = tables[0];
	assert.equal(table.attribs?.role, 'table');

	const theads = findAll((el) => el.type === 'tag' && el.name === 'thead', table.children);
	const tbodies = findAll((el) => el.type === 'tag' && el.name === 'tbody', table.children);
	assert.equal(theads.length, 1);
	assert.equal(tbodies.length, 1);
	assert.equal(theads[0].attribs?.role, 'rowgroup');
	assert.equal(tbodies[0].attribs?.role, 'rowgroup');

	const rows = findAll((el) => el.type === 'tag' && el.name === 'tr', table.children);
	assert.equal(rows.length, 8, 'expected 1 header row and 7 body rows');
	for (const row of rows) {
		assert.equal(row.attribs?.role, 'row');
	}

	const colHeaders = findAll(
		(el) => el.type === 'tag' && el.name === 'th' && el.attribs?.scope === 'col',
		theads[0].children
	);
	assert.equal(colHeaders.length, 2);
	for (const th of colHeaders) {
		assert.equal(th.attribs?.role, 'columnheader');
	}

	const rowHeaders = findAll(
		(el) => el.type === 'tag' && el.name === 'th' && el.attribs?.scope === 'row',
		tbodies[0].children
	);
	assert.equal(rowHeaders.length, 7);
	for (const th of rowHeaders) {
		assert.equal(th.attribs?.role, 'rowheader');
	}

	const cells = findAll((el) => el.type === 'tag' && el.name === 'td', tbodies[0].children);
	assert.equal(cells.length, 7);
	for (const td of cells) {
		assert.equal(td.attribs?.role, 'cell');
	}
});

test('SSR /learn/bike-map-errors and CityContacts enforce 44px touch targets on primary controls', () => {
	/** @param {string | undefined} classAttr */
	const classSet = (classAttr) => new Set((classAttr ?? '').trim().split(/\s+/).filter(Boolean));
	const requiredClasses = ['inline-flex', 'min-h-11', 'items-center'];

	const pageDoc = parseDocument(render(BikeMapErrorsPage).body);

	const learnLink = findAll(
		(el) => el.type === 'tag' && el.name === 'a' && el.attribs?.href === '/learn',
		pageDoc.children
	)[0];
	assert.ok(learnLink, 'expected Learn library link a[href="/learn"]');
	const learnClasses = classSet(learnLink.attribs?.class);
	for (const cls of requiredClasses) {
		assert.ok(learnClasses.has(cls), `expected a[href="/learn"] to include class "${cls}"`);
	}

	const reportLink = findAll(
		(el) => el.type === 'tag' && el.name === 'a' && el.attribs?.href === '#report',
		pageDoc.children
	)[0];
	assert.ok(reportLink, 'expected Report template jump link a[href="#report"]');
	const reportClasses = classSet(reportLink.attribs?.class);
	for (const cls of requiredClasses) {
		assert.ok(reportClasses.has(cls), `expected a[href="#report"] to include class "${cls}"`);
	}

	for (const expanded of [false, true]) {
		const cityDoc = parseDocument(render(CityContacts, { props: { expanded } }).body);
		const toggleButton = findAll(
			(el) =>
				el.type === 'tag' &&
				el.name === 'button' &&
				el.attribs?.['aria-expanded'] === `${expanded}`,
			cityDoc.children
		)[0];
		assert.ok(
			toggleButton,
			`expected city toggle button[aria-expanded="${expanded}"] in CityContacts`
		);
		const toggleClasses = classSet(toggleButton.attribs?.class);
		for (const cls of requiredClasses) {
			assert.ok(
				toggleClasses.has(cls),
				`expected button[aria-expanded="${expanded}"] to include class "${cls}"`
			);
		}
	}
});
