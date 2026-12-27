import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/**
 * @param {string} relativePath
 */
function readRepoFile(relativePath) {
	return fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');
}

/**
 * Extracts the opening tag for an element matching the given attribute pattern.
 *
 * @param {string} source
 * @param {string} tagName
 * @param {RegExp} attrPattern
 */
function findOpeningTag(source, tagName, attrPattern) {
	const tagRegex = new RegExp(`<${tagName}\\b[^>]*>`, 'g');
	for (const match of source.matchAll(tagRegex)) {
		if (attrPattern.test(match[0])) {
			return match[0];
		}
	}
	return null;
}

/**
 * Extracts the class list tokens from an HTML/Svelte opening tag.
 *
 * @param {string} tag
 */
function extractClasses(tag) {
	const match = tag.match(/\bclass="([^"]*)"/);
	assert.ok(match, `Expected class attribute on tag: ${tag}`);
	return new Set(match[1].trim().split(/\s+/).filter(Boolean));
}

test('admin groups health search input and clear button reserve 44px coarse-pointer target without overlap', () => {
	const source = readRepoFile('src/routes/admin/groups/health/+page.svelte');

	const searchInputTag = findOpeningTag(source, 'input', /aria-label="Search groups"/);
	assert.ok(searchInputTag, 'Expected search groups input');
	const searchInputClasses = extractClasses(searchInputTag);
	assert.ok(searchInputClasses.has('h-10'), 'Desktop search input keeps compact h-10');
	assert.ok(
		searchInputClasses.has('pointer-coarse:min-h-11'),
		'Search input expands to 44px height on coarse pointers'
	);
	assert.ok(
		searchInputClasses.has('pointer-coarse:pr-11'),
		'Search input reserves 44px right padding for clear button on coarse pointers'
	);

	const clearButtonTag = findOpeningTag(source, 'button', /aria-label="Clear group search"/);
	assert.ok(clearButtonTag, 'Expected Clear group search button');
	const clearButtonClasses = extractClasses(clearButtonTag);
	for (const cls of [
		'inline-flex',
		'items-center',
		'justify-center',
		'size-10',
		'right-0',
		'pointer-coarse:min-h-11',
		'pointer-coarse:min-w-11'
	]) {
		assert.ok(clearButtonClasses.has(cls), `Clear group search button must include ${cls}`);
	}
});

test('admin groups health external link and expand-issues toggle declare 44px coarse-pointer targets and stable aria-controls', () => {
	const source = readRepoFile('src/routes/admin/groups/health/+page.svelte');

	const externalLinkTag = findOpeningTag(
		source,
		'a',
		/aria-label="Open \{g\.group\.name\} group page"/
	);
	assert.ok(externalLinkTag, 'Expected external group page link');
	const externalLinkClasses = extractClasses(externalLinkTag);
	assert.ok(externalLinkClasses.has('size-9'), 'External link preserves compact desktop size-9');
	for (const cls of [
		'pointer-coarse:size-11',
		'pointer-coarse:min-h-11',
		'pointer-coarse:min-w-11'
	]) {
		assert.ok(externalLinkClasses.has(cls), `External group link must include ${cls}`);
	}

	const issuesListId = 'group-health-issues-{g.group.id}';
	const issuesListTag = findOpeningTag(
		source,
		'ul',
		new RegExp(`id="${issuesListId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`)
	);
	assert.ok(issuesListTag, `Expected always-mounted issues <ul> with id="${issuesListId}"`);

	const expandButtonTag = findOpeningTag(source, 'button', /aria-expanded=\{isExpanded\}/);
	assert.ok(expandButtonTag, 'Expected expand-issues disclosure button');
	assert.match(
		expandButtonTag,
		/aria-controls="group-health-issues-\{g\.group\.id\}"/,
		'Expand-issues button aria-controls must match the issues list id'
	);
	const expandButtonClasses = extractClasses(expandButtonTag);
	for (const cls of [
		'inline-flex',
		'items-center',
		'pointer-coarse:min-h-11',
		'pointer-coarse:min-w-11'
	]) {
		assert.ok(expandButtonClasses.has(cls), `Expand-issues button must include ${cls}`);
	}
});

test('admin groups outreach logo and cover Edit buttons declare 44px coarse-pointer targets', () => {
	const source = readRepoFile('src/routes/admin/groups/outreach/+page.svelte');

	for (const label of ['Edit logo', 'Edit cover']) {
		const editButtonTag = findOpeningTag(source, 'button', new RegExp(`aria-label="${label}"`));
		assert.ok(editButtonTag, `Expected ${label} button`);
		const classes = extractClasses(editButtonTag);
		assert.ok(classes.has('min-h-9'), `${label} button preserves compact desktop min-h-9`);
		assert.ok(classes.has('min-w-9'), `${label} button preserves compact desktop min-w-9`);
		assert.ok(
			classes.has('pointer-coarse:min-h-11'),
			`${label} button must include pointer-coarse:min-h-11`
		);
		assert.ok(
			classes.has('pointer-coarse:min-w-11'),
			`${label} button must include pointer-coarse:min-w-11`
		);
	}
});
