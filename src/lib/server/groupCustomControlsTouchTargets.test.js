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
 * Extracts the opening tag for an element matching the given attribute pattern,
 * handling Svelte attribute expressions that contain `>` (e.g. arrow functions).
 *
 * @param {string} source
 * @param {string} tagName
 * @param {RegExp} attrPattern
 */
function findOpeningTag(source, tagName, attrPattern) {
	const startRegex = new RegExp(`<${tagName}(?=[\\s/>])`, 'g');
	for (const match of source.matchAll(startRegex)) {
		const start = match.index;
		if (start === undefined) continue;
		let braceDepth = 0;
		/** @type {string | null} */
		let quote = null;
		let end = -1;
		for (let i = start + tagName.length + 1; i < source.length; i++) {
			const ch = source[i];
			if (quote) {
				if (ch === '\\') {
					i++;
				} else if (ch === quote) {
					quote = null;
				}
				continue;
			}
			if (ch === '"' || ch === "'" || ch === '`') {
				quote = ch;
			} else if (ch === '{') {
				braceDepth++;
			} else if (ch === '}') {
				if (braceDepth > 0) braceDepth--;
			} else if (ch === '>' && braceDepth === 0) {
				end = i + 1;
				break;
			}
		}
		if (end !== -1) {
			const tag = source.slice(start, end);
			if (attrPattern.test(tag)) {
				return tag;
			}
		}
	}
	return null;
}

/**
 * Extracts the static class list tokens from an HTML/Svelte opening tag.
 *
 * @param {string} tag
 */
function extractClasses(tag) {
	const match = tag.match(/\bclass="([^"]*)"/);
	assert.ok(match, `Expected class attribute on tag: ${tag}`);
	const staticClasses = match[1].replace(/\{[^}]*\}/g, ' ');
	return new Set(staticClasses.trim().split(/\s+/).filter(Boolean));
}

/**
 * Extracts the style block content from a Svelte component file.
 *
 * @param {string} source
 */
function extractStyleBlock(source) {
	const match = source.match(/<style\b[^>]*>([\s\S]*?)<\/style>/);
	assert.ok(match, 'Expected a <style> block in component');
	return match[1];
}

test('membership studio .checkbox-label and .btn-text expand to 44px on coarse pointers after base rules', () => {
	const source = readRepoFile('src/routes/groups/[slug]/manage/membership/+page.svelte');

	const deleteTierTag = findOpeningTag(source, 'button', /onclick=\{\(event\) => deleteTier\(/);
	assert.ok(deleteTierTag, 'Expected Delete Tier button');
	const deleteTierClasses = extractClasses(deleteTierTag);
	assert.ok(deleteTierClasses.has('btn-text'), 'Delete Tier button uses .btn-text');

	const deleteFieldTag = findOpeningTag(source, 'button', /onclick=\{\(event\) => deleteField\(/);
	assert.ok(deleteFieldTag, 'Expected Delete Question button');
	const deleteFieldClasses = extractClasses(deleteFieldTag);
	assert.ok(deleteFieldClasses.has('btn-text'), 'Delete Question button uses .btn-text');

	const style = extractStyleBlock(source);

	const checkboxBaseMatch = style.match(/\.checkbox-label\s*\{[^}]*min-height:\s*2\.25rem;[^}]*\}/);
	assert.ok(
		checkboxBaseMatch && checkboxBaseMatch.index !== undefined,
		'Expected .checkbox-label base rule preserving compact desktop min-height: 2.25rem'
	);

	const btnTextBaseMatch = style.match(
		/\.btn-text\s*\{[^}]*min-width:\s*2\.5rem;[^}]*min-height:\s*2\.5rem;[^}]*\}/
	);
	assert.ok(
		btnTextBaseMatch && btnTextBaseMatch.index !== undefined,
		'Expected .btn-text base rule preserving compact desktop 2.5rem sizing'
	);

	const afterBaseRules = style.slice(
		Math.max(
			checkboxBaseMatch.index + checkboxBaseMatch[0].length,
			btnTextBaseMatch.index + btnTextBaseMatch[0].length
		)
	);

	const coarseBlocks = [
		...afterBaseRules.matchAll(/@media\s*\(pointer:\s*coarse\)\s*\{([\s\S]*?)\n\t\}/g)
	];
	assert.ok(
		coarseBlocks.length > 0,
		'Expected a @media (pointer: coarse) block placed after .checkbox-label and .btn-text base rules'
	);

	const postBaseCoarseCss = coarseBlocks.map((m) => m[1]).join('\n');
	assert.match(
		postBaseCoarseCss,
		/\.checkbox-label\s*\{[^}]*min-height:\s*2\.75rem;[^}]*\}/,
		'Coarse-pointer override must set .checkbox-label min-height to 2.75rem (44px)'
	);
	assert.match(
		postBaseCoarseCss,
		/\.btn-text\s*\{[^}]*min-width:\s*2\.75rem;[^}]*min-height:\s*2\.75rem;[^}]*\}/,
		'Coarse-pointer override must set .btn-text min-width and min-height to 2.75rem (44px)'
	);
});

test('GroupAssetShowcase lightbox mode toggle expands to 44px on coarse pointers beside Close button', () => {
	const source = readRepoFile('src/lib/components/groups/GroupAssetShowcase.svelte');

	const modeToggleTag = findOpeningTag(
		source,
		'button',
		/photoLightboxMode\s*=\s*photoLightboxMode\s*===\s*'grid'/
	);
	assert.ok(modeToggleTag, 'Expected lightbox Grid/Large mode toggle button');
	const modeToggleClasses = extractClasses(modeToggleTag);
	assert.ok(modeToggleClasses.has('py-1.5'), 'Mode toggle preserves compact desktop py-1.5');
	assert.ok(
		modeToggleClasses.has('pointer-coarse:min-h-11'),
		'Mode toggle must include pointer-coarse:min-h-11'
	);
	assert.ok(
		modeToggleClasses.has('pointer-coarse:min-w-11'),
		'Mode toggle must include pointer-coarse:min-w-11'
	);

	const closeButtonTag = findOpeningTag(source, 'button', /aria-label="Close lightbox"/);
	assert.ok(closeButtonTag, 'Expected Close lightbox button');
	const closeButtonClasses = extractClasses(closeButtonTag);
	assert.ok(
		closeButtonClasses.has('pointer-coarse:min-h-11'),
		'Adjacent Close button declares pointer-coarse:min-h-11'
	);
});

test('new group Autofill from Links button expands to 44px on coarse pointers matching Undo autofill', () => {
	const source = readRepoFile('src/routes/groups/new/+page.svelte');

	const autofillTag = findOpeningTag(source, 'button', /onclick=\{suggestFromAI\}/);
	assert.ok(autofillTag, 'Expected Autofill from Links button');
	const autofillClasses = extractClasses(autofillTag);
	assert.ok(autofillClasses.has('px-4'), 'Autofill from Links preserves desktop px-4');
	assert.ok(autofillClasses.has('py-2.5'), 'Autofill from Links preserves desktop py-2.5');
	assert.ok(
		autofillClasses.has('pointer-coarse:min-h-11'),
		'Autofill from Links must include pointer-coarse:min-h-11'
	);

	const undoTag = findOpeningTag(source, 'button', /onclick=\{undoAutofill\}/);
	assert.ok(undoTag, 'Expected Undo autofill button');
	const undoClasses = extractClasses(undoTag);
	assert.ok(
		undoClasses.has('pointer-coarse:min-h-11'),
		'Undo autofill button declares pointer-coarse:min-h-11'
	);
});
