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
 * Extracts all opening tags for an element matching the given attribute pattern.
 *
 * @param {string} source
 * @param {string} tagName
 * @param {RegExp} attrPattern
 */
function findOpeningTags(source, tagName, attrPattern) {
	const tagRegex = new RegExp(`<${tagName}\\b[^>]*>`, 'g');
	/** @type {string[]} */
	const matches = [];
	for (const match of source.matchAll(tagRegex)) {
		if (attrPattern.test(match[0])) {
			matches.push(match[0]);
		}
	}
	return matches;
}

/**
 * Extracts the first opening tag for an element matching the given attribute pattern.
 *
 * @param {string} source
 * @param {string} tagName
 * @param {RegExp} attrPattern
 */
function findOpeningTag(source, tagName, attrPattern) {
	return findOpeningTags(source, tagName, attrPattern)[0] ?? null;
}

/**
 * Extracts the class list tokens from an HTML/Svelte opening tag (supporting static strings
 * and template-literal class attributes).
 *
 * @param {string} tag
 */
function extractClasses(tag) {
	const staticMatch = tag.match(/\bclass="([^"]*)"/);
	if (staticMatch) {
		return new Set(staticMatch[1].trim().split(/\s+/).filter(Boolean));
	}
	const templateMatch = tag.match(/\bclass=\{`([^`]*)`(?:\.trim\(\))?\}/);
	assert.ok(templateMatch, `Expected class attribute on tag: ${tag}`);
	const cleaned = templateMatch[1].replace(/\$\{[^}]*\}/g, ' ');
	return new Set(cleaned.trim().split(/\s+/).filter(Boolean));
}

test('group profile financial snapshot and past report links declare 44px coarse-pointer targets', () => {
	const source = readRepoFile('src/routes/groups/[slug]/+page.svelte');

	const latestSnapshotLink = findOpeningTag(source, 'a', /latestAccountingReport\.slug/);
	assert.ok(latestSnapshotLink, 'Expected published financial snapshot link');
	const latestClasses = extractClasses(latestSnapshotLink);
	for (const cls of ['inline-flex', 'items-center', 'pointer-coarse:min-h-11']) {
		assert.ok(latestClasses.has(cls), `Financial snapshot link must include ${cls}`);
	}

	const pastReportLink = findOpeningTag(
		source,
		'a',
		/aria-label="Open financial snapshot: \{report\.title\}"/
	);
	assert.ok(pastReportLink, 'Expected past financial report link');
	const pastClasses = extractClasses(pastReportLink);
	for (const cls of ['inline-flex', 'items-center', 'pointer-coarse:min-h-11']) {
		assert.ok(pastClasses.has(cls), `Past report link must include ${cls}`);
	}
});

test('GroupAssetShowcase bucket View all links declare 44px coarse-pointer height and width', () => {
	const source = readRepoFile('src/lib/components/groups/GroupAssetShowcase.svelte');

	const viewAllLink = findOpeningTag(source, 'a', /href=\{bucketHref\(bucket\.slug\)\}/);
	assert.ok(viewAllLink, 'Expected bucket View all link');
	const classes = extractClasses(viewAllLink);
	for (const cls of [
		'inline-flex',
		'items-center',
		'pointer-coarse:min-h-11',
		'pointer-coarse:min-w-11'
	]) {
		assert.ok(classes.has(cls), `Bucket View all link must include ${cls}`);
	}
});

test('GroupAssetManager external open links for links, photos, and files declare 44px coarse-pointer targets without overlapping deleteAssetForm', () => {
	const source = readRepoFile('src/lib/components/groups/GroupAssetManager.svelte');

	const assetOpenLinks = findOpeningTags(source, 'a', /href=\{asset\.href\}/);
	// 4 anchors use href={asset.href}: links open anchor, photos open anchor,
	// files thumbnail anchor (already h-11 w-11), and files title open anchor.
	assert.equal(
		assetOpenLinks.length,
		4,
		'Expected 4 asset.href anchors (links, photos, file thumbnail, and files)'
	);

	const textOpenLinks = assetOpenLinks.filter((tag) => {
		const classes = extractClasses(tag);
		return classes.has('inline-flex');
	});
	assert.equal(
		textOpenLinks.length,
		3,
		'Expected 3 inline-flex external open anchors (links, photos, and files)'
	);

	for (const [index, linkTag] of textOpenLinks.entries()) {
		const classes = extractClasses(linkTag);
		for (const cls of [
			'inline-flex',
			'items-center',
			'pointer-coarse:min-h-11',
			'pointer-coarse:min-w-11'
		]) {
			assert.ok(
				classes.has(cls),
				`GroupAssetManager external open link #${index + 1} must include ${cls}`
			);
		}
	}

	const deleteFormTag = findOpeningTag(source, 'form', /action="\?\/deleteAsset"/);
	assert.ok(deleteFormTag, 'Expected deleteAssetForm');
	const deleteFormClasses = extractClasses(deleteFormTag);
	assert.ok(
		deleteFormClasses.has('shrink-0'),
		'deleteAssetForm must remain shrink-0 so adjacent open links do not overlap it'
	);
});

test('group accounting receipt viewer and published snapshot Public links declare 44px coarse-pointer targets', () => {
	const source = readRepoFile('src/routes/groups/[slug]/manage/accounting/+page.svelte');

	const receiptLink = findOpeningTag(source, 'a', /href=\{receiptViewHref\(receipt\.id\)\}/);
	assert.ok(receiptLink, 'Expected receipt viewer link in receiptLinks snippet');
	const receiptClasses = extractClasses(receiptLink);
	for (const cls of ['inline-flex', 'items-center', 'pointer-coarse:min-h-11']) {
		assert.ok(receiptClasses.has(cls), `Receipt viewer link must include ${cls}`);
	}

	const publicSnapshotLink = findOpeningTag(
		source,
		'a',
		/href=\{`\/groups\/\$\{data\.group\?\.slug\}\/reports\/\$\{snapshot\.slug\}`\}/
	);
	assert.ok(publicSnapshotLink, 'Expected published snapshot Public link');
	const publicClasses = extractClasses(publicSnapshotLink);
	for (const cls of ['inline-flex', 'items-center', 'pointer-coarse:min-h-11']) {
		assert.ok(publicClasses.has(cls), `Published snapshot Public link must include ${cls}`);
	}
});

test('group presence live Directory and Website header links declare 44px coarse-pointer targets', () => {
	const source = readRepoFile('src/routes/groups/[slug]/manage/presence/+page.svelte');

	const directoryLink = findOpeningTag(source, 'a', /href=\{data\.directoryUrl\}/);
	assert.ok(directoryLink, 'Expected live Directory header link');
	const directoryClasses = extractClasses(directoryLink);
	for (const cls of ['inline-flex', 'items-center', 'pointer-coarse:min-h-11']) {
		assert.ok(directoryClasses.has(cls), `Live Directory link must include ${cls}`);
	}

	const websiteLink = findOpeningTag(source, 'a', /href=\{data\.liveUrl\}/);
	assert.ok(websiteLink, 'Expected live Website header link');
	const websiteClasses = extractClasses(websiteLink);
	for (const cls of ['inline-flex', 'items-center', 'pointer-coarse:min-h-11']) {
		assert.ok(websiteClasses.has(cls), `Live Website link must include ${cls}`);
	}
});
