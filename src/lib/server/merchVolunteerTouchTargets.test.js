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
 * Scans Svelte markup for `<tagName ...>body</tagName>` elements whose inner
 * body matches `bodyPattern`, handling nested `{...}` expressions (such as
 * arrow functions containing `>`) inside opening-tag attributes.
 *
 * @param {string} source
 * @param {string} tagName
 * @param {RegExp} bodyPattern
 */
function findOpeningTagsByBody(source, tagName, bodyPattern) {
	const matches = [];
	const openToken = `<${tagName}`;
	const closeToken = `</${tagName}>`;
	let cursor = 0;

	while (cursor < source.length) {
		const start = source.indexOf(openToken, cursor);
		if (start === -1) break;

		const nextChar = source[start + openToken.length];
		if (!nextChar || !/[\s>]/.test(nextChar)) {
			cursor = start + openToken.length;
			continue;
		}

		let i = start + openToken.length;
		let braceDepth = 0;
		let quote = null;
		let openEnd = -1;

		while (i < source.length) {
			const ch = source[i];
			if (quote) {
				if (ch === '\\') {
					i += 2;
					continue;
				}
				if (ch === quote) quote = null;
			} else if (ch === '"' || ch === "'" || ch === '`') {
				quote = ch;
			} else if (ch === '{') {
				braceDepth += 1;
			} else if (ch === '}') {
				braceDepth = Math.max(0, braceDepth - 1);
			} else if (ch === '>' && braceDepth === 0) {
				openEnd = i;
				break;
			}
			i += 1;
		}

		if (openEnd === -1) break;

		const closeStart = source.indexOf(closeToken, openEnd + 1);
		if (closeStart === -1) break;

		const body = source.slice(openEnd + 1, closeStart);
		if (bodyPattern.test(body)) {
			matches.push(source.slice(start, openEnd + 1));
		}

		cursor = closeStart + closeToken.length;
	}

	return matches;
}

/**
 * Extracts the static class tokens from an HTML/Svelte opening tag, ignoring
 * dynamic `{...}` expressions inside the class attribute.
 *
 * @param {string} tag
 */
function extractClasses(tag) {
	const match = tag.match(/\bclass="([^"]*)"/);
	assert.ok(match, `Expected class attribute on tag: ${tag}`);
	const staticPart = match[1].replace(/\{[\s\S]*?\}/g, ' ');
	return new Set(staticPart.trim().split(/\s+/).filter(Boolean));
}

test('merch checkout paused-banner links declare 44px coarse-pointer min-height', () => {
	const source = readRepoFile('src/routes/merch/checkout/+page.svelte');

	const browseLinks = findOpeningTagsByBody(source, 'a', /^\s*Browse the shop\s*$/);
	assert.equal(
		browseLinks.length,
		2,
		'Expected top and summary paused-banner Browse the shop links'
	);
	for (const tag of browseLinks) {
		const classes = extractClasses(tag);
		for (const cls of ['flex', 'items-center', 'justify-center', 'pointer-coarse:min-h-11']) {
			assert.ok(classes.has(cls), `Paused-banner Browse the shop link must include ${cls}`);
		}
	}

	const donateLinks = findOpeningTagsByBody(source, 'a', /^\s*Donate to street safety\s*$/);
	assert.equal(
		donateLinks.length,
		2,
		'Expected top and summary paused-banner Donate to street safety links'
	);
	for (const tag of donateLinks) {
		const classes = extractClasses(tag);
		for (const cls of ['flex', 'items-center', 'justify-center', 'pointer-coarse:min-h-11']) {
			assert.ok(classes.has(cls), `Paused-banner Donate to street safety link must include ${cls}`);
		}
	}
});

test('merch checkout donation preset buttons declare 44px coarse-pointer touch targets', () => {
	const source = readRepoFile('src/routes/merch/checkout/+page.svelte');

	const noThanksButtons = findOpeningTagsByBody(source, 'button', /^\s*No thanks\s*$/);
	assert.equal(noThanksButtons.length, 1, 'Expected No thanks donation button');
	const noThanksClasses = extractClasses(noThanksButtons[0]);
	for (const cls of ['pointer-coarse:min-h-11', 'pointer-coarse:min-w-11']) {
		assert.ok(noThanksClasses.has(cls), `No thanks button must include ${cls}`);
	}

	const presetButtons = findOpeningTagsByBody(source, 'button', /^\s*\$\{preset\}\s*$/);
	assert.equal(presetButtons.length, 1, 'Expected donation preset template button');
	const presetClasses = extractClasses(presetButtons[0]);
	for (const cls of ['pointer-coarse:min-h-11', 'pointer-coarse:min-w-11']) {
		assert.ok(presetClasses.has(cls), `Donation preset button must include ${cls}`);
	}
});

test('volunteer signup profile-conflict button keeps min-h-9 on fine pointers and expands to 44px on coarse pointers', () => {
	const source = readRepoFile('src/lib/components/volunteer/manage/SignupManagement.svelte');

	const conflictButtons = findOpeningTagsByBody(source, 'button', /^\s*Use profile details\s*$/);
	assert.equal(conflictButtons.length, 1, 'Expected Use profile details conflict button');
	const classes = extractClasses(conflictButtons[0]);
	assert.ok(classes.has('min-h-9'), 'Use profile details button preserves compact desktop min-h-9');
	for (const cls of ['pointer-coarse:min-h-11', 'pointer-coarse:min-w-11']) {
		assert.ok(classes.has(cls), `Use profile details button must include ${cls}`);
	}
});
