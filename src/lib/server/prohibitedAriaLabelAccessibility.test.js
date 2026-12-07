import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseDocument } from 'htmlparser2';
import { compile, parse } from 'svelte/compiler';
import { render } from 'svelte/server';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

// WAI-ARIA 1.2 roles where aria-label / aria-labelledby are prohibited (naming prohibited).
const NAMING_PROHIBITED_ROLES = new Set([
	'caption',
	'code',
	'deletion',
	'emphasis',
	'generic',
	'insertion',
	'mark',
	'none',
	'paragraph',
	'presentation',
	'strong',
	'subscript',
	'superscript',
	'suggestion',
	'time'
]);

const GENERIC_HTML_TAGS = new Set(['div', 'span']);

registerHooks({
	load(url, context, nextLoad) {
		if (url.endsWith('.svelte')) {
			const filename = fileURLToPath(url);
			const source = fs.readFileSync(filename, 'utf8');
			const compiled = compile(source, { generate: 'server', filename });
			return { format: 'module', shortCircuit: true, source: compiled.js.code };
		}
		return nextLoad(url, context);
	}
});

const { default: DesignGallery } =
	await import('#lib/components/safety-report/DesignGallery.svelte');
const { default: CampaignPlanner } =
	await import('#lib/components/safety-report/CampaignPlanner.svelte');
const { default: EncounterLab } = await import('#lib/components/safety-report/EncounterLab.svelte');
const { default: EvidenceExplorer } =
	await import('#lib/components/safety-report/EvidenceExplorer.svelte');

const safetyReport = JSON.parse(
	fs.readFileSync(path.join(repoRoot, 'src/lib/content/safetyReport.json'), 'utf8')
);

function collectSvelteFiles(dirPath, acc = []) {
	for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
		const fullPath = path.join(dirPath, entry.name);
		if (entry.isDirectory()) {
			collectSvelteFiles(fullPath, acc);
		} else if (entry.isFile() && entry.name.endsWith('.svelte')) {
			acc.push(fullPath);
		}
	}
	return acc.sort();
}

function getLineNumber(source, offset) {
	return source.slice(0, offset).split('\n').length;
}

/**
 * Extracts a static string value from a Svelte 5 AST Attribute node, or returns
 * `null` when the attribute value contains a dynamic expression.
 *
 * @param {any} attr
 * @returns {string | null}
 */
function getStaticAttributeValue(attr) {
	if (!attr) return '';
	if (attr.value === true) return '';
	if (!Array.isArray(attr.value)) {
		return null;
	}
	let text = '';
	for (const part of attr.value) {
		if (part.type !== 'Text') return null;
		text += part.data ?? part.raw ?? '';
	}
	return text.trim();
}

/**
 * Inspects a Svelte template string using `svelte/compiler`'s AST parser and returns
 * any `<div>` or `<span>` elements carrying `aria-label` or `aria-labelledby` without
 * a valid naming-permitted ARIA `role`.
 *
 * @param {string} source
 * @param {string} filename
 * @returns {Array<{ file: string, line: number, tag: string, labelAttr: string, role: string | null, reason: string }>}
 */
function findProhibitedAriaLabelViolationsInSvelte(source, filename) {
	const ast = parse(source, { modern: true, filename });
	/** @type {Array<{ file: string, line: number, tag: string, labelAttr: string, role: string | null, reason: string }>} */
	const violations = [];

	function visit(node) {
		if (!node || typeof node !== 'object') return;

		if (node.type === 'RegularElement' && GENERIC_HTML_TAGS.has(node.name)) {
			const attrs = (node.attributes || []).filter((attr) => attr.type === 'Attribute');
			const labelAttr = attrs.find(
				(attr) => attr.name === 'aria-label' || attr.name === 'aria-labelledby'
			);

			if (labelAttr) {
				const roleAttr = attrs.find((attr) => attr.name === 'role');
				const line = getLineNumber(source, node.start ?? 0);

				if (!roleAttr) {
					violations.push({
						file: filename,
						line,
						tag: node.name,
						labelAttr: labelAttr.name,
						role: null,
						reason: `<${node.name}> has ${labelAttr.name} without an explicit ARIA role`
					});
				} else {
					const staticRole = getStaticAttributeValue(roleAttr);
					if (staticRole !== null) {
						const roleTokens = staticRole.toLowerCase().split(/\s+/).filter(Boolean);
						const firstRole = roleTokens[0] || '';
						if (!firstRole) {
							violations.push({
								file: filename,
								line,
								tag: node.name,
								labelAttr: labelAttr.name,
								role: '',
								reason: `<${node.name}> has ${labelAttr.name} with an empty role attribute`
							});
						} else if (NAMING_PROHIBITED_ROLES.has(firstRole)) {
							violations.push({
								file: filename,
								line,
								tag: node.name,
								labelAttr: labelAttr.name,
								role: firstRole,
								reason: `<${node.name} role="${firstRole}"> prohibits ${labelAttr.name}`
							});
						}
					}
				}
			}
		}

		for (const key of Object.keys(node)) {
			if (key === 'loc' || key === 'start' || key === 'end') continue;
			const value = node[key];
			if (Array.isArray(value)) {
				for (const item of value) visit(item);
			} else if (value && typeof value === 'object') {
				visit(value);
			}
		}
	}

	visit(ast.fragment);
	return violations;
}

function findHtmlElements(node, predicate, acc = []) {
	if (!node) return acc;
	if (node.type === 'tag' && predicate(node)) {
		acc.push(node);
	}
	if (Array.isArray(node.children)) {
		for (const child of node.children) {
			findHtmlElements(child, predicate, acc);
		}
	}
	return acc;
}

function findProhibitedAriaLabelViolationsInHtml(html) {
	const doc = parseDocument(html);
	const labeledGenericTags = findHtmlElements(
		doc,
		(el) =>
			GENERIC_HTML_TAGS.has(el.name) &&
			(typeof el.attribs?.['aria-label'] === 'string' ||
				typeof el.attribs?.['aria-labelledby'] === 'string')
	);

	return labeledGenericTags.filter((el) => {
		const rawRole = (el.attribs?.role || '').trim().toLowerCase();
		const firstRole = rawRole.split(/\s+/).filter(Boolean)[0] || '';
		return !firstRole || NAMING_PROHIBITED_ROLES.has(firstRole);
	});
}

test('AST guardrail rejects simulated unroled and naming-prohibited <div>/<span> fixtures while permitting valid semantic roles', () => {
	const unroledDivViolations = findProhibitedAriaLabelViolationsInSvelte(
		'<div class="controls" aria-label="Filter items"><button type="button">All</button></div>',
		'fixture-div.svelte'
	);
	assert.equal(unroledDivViolations.length, 1);
	assert.equal(unroledDivViolations[0].tag, 'div');
	assert.equal(unroledDivViolations[0].labelAttr, 'aria-label');

	const unroledSpanViolations = findProhibitedAriaLabelViolationsInSvelte(
		'<h2 id="title">Status</h2><span aria-labelledby="title">Active</span>',
		'fixture-span.svelte'
	);
	assert.equal(unroledSpanViolations.length, 1);
	assert.equal(unroledSpanViolations[0].tag, 'span');
	assert.equal(unroledSpanViolations[0].labelAttr, 'aria-labelledby');

	const presentationViolations = findProhibitedAriaLabelViolationsInSvelte(
		'<div role="presentation" aria-label="Decorative"></div><span role="generic" aria-label="Generic"></span>',
		'fixture-prohibited-roles.svelte'
	);
	assert.equal(presentationViolations.length, 2);

	const validViolations = findProhibitedAriaLabelViolationsInSvelte(
		`<script>let ariaLabel = 'Actions';</script>
		<div role="group" aria-label="Filter items"><button type="button">All</button></div>
		<div role="region" aria-label="Preview"></div>
		<div role="img" aria-label="Palette"><span aria-hidden="true"></span></div>
		<div role={ariaLabel ? 'group' : undefined} aria-label={ariaLabel}></div>`,
		'fixture-valid.svelte'
	);
	assert.deepEqual(validViolations, []);
});

test('All Svelte templates in src/ forbid aria-label and aria-labelledby on unroled or naming-prohibited <div> and <span> elements', () => {
	const svelteFiles = collectSvelteFiles(path.join(repoRoot, 'src'));
	assert.ok(svelteFiles.length > 0, 'Expected to discover .svelte templates under src/');

	const violations = [];
	for (const filePath of svelteFiles) {
		const relPath = path.relative(repoRoot, filePath);
		const source = fs.readFileSync(filePath, 'utf8');
		violations.push(...findProhibitedAriaLabelViolationsInSvelte(source, relPath));
	}

	assert.deepEqual(
		violations,
		[],
		`Found prohibited aria-label/aria-labelledby on generic elements:\n${violations
			.map((v) => `  - ${v.file}:${v.line}: ${v.reason}`)
			.join('\n')}`
	);
});

test('SSR output for safety-report components and LiveStatusRegion exposes valid semantic roles with zero prohibited aria-label nodes', () => {
	const galleryHtml = render(DesignGallery, { props: { report: safetyReport } }).body;
	assert.deepEqual(findProhibitedAriaLabelViolationsInHtml(galleryHtml), []);
	const galleryDoc = parseDocument(galleryHtml);
	const controls = findHtmlElements(
		galleryDoc,
		(el) => el.name === 'div' && (el.attribs?.class || '').split(/\s+/).includes('controls')
	);
	assert.equal(controls.length, 1);
	assert.equal(controls[0].attribs?.role, 'group');
	assert.equal(controls[0].attribs?.['aria-label'], 'Filter template sets');

	const pageSteppers = findHtmlElements(
		galleryDoc,
		(el) => el.name === 'div' && (el.attribs?.class || '').split(/\s+/).includes('page-stepper')
	);
	assert.ok(pageSteppers.length > 0, 'Expected multi-page design sets to render .page-stepper');
	for (const stepper of pageSteppers) {
		assert.equal(stepper.attribs?.role, 'group');
		assert.match(stepper.attribs?.['aria-label'] || '', /^Pages in /);
	}

	const plannerHtml = render(CampaignPlanner, { props: { report: safetyReport } }).body;
	assert.deepEqual(findProhibitedAriaLabelViolationsInHtml(plannerHtml), []);
	const plannerDoc = parseDocument(plannerHtml);
	const bundleGrid = findHtmlElements(
		plannerDoc,
		(el) => el.name === 'div' && (el.attribs?.class || '').split(/\s+/).includes('bundle-grid')
	);
	const pathList = findHtmlElements(
		plannerDoc,
		(el) => el.name === 'div' && (el.attribs?.class || '').split(/\s+/).includes('path-list')
	);
	assert.equal(bundleGrid[0]?.attribs?.role, 'group');
	assert.equal(pathList[0]?.attribs?.role, 'group');

	const encounterHtml = render(EncounterLab, { props: { initialMode: 'door' } }).body;
	assert.deepEqual(findProhibitedAriaLabelViolationsInHtml(encounterHtml), []);
	const encounterDoc = parseDocument(encounterHtml);
	const modeList = findHtmlElements(
		encounterDoc,
		(el) => el.name === 'div' && (el.attribs?.class || '').split(/\s+/).includes('mode-list')
	);
	assert.equal(modeList[0]?.attribs?.role, 'group');

	const evidenceHtml = render(EvidenceExplorer, { props: { report: safetyReport } }).body;
	assert.deepEqual(findProhibitedAriaLabelViolationsInHtml(evidenceHtml), []);
	const evidenceDoc = parseDocument(evidenceHtml);
	const citingChapters = findHtmlElements(
		evidenceDoc,
		(el) => el.name === 'div' && (el.attribs?.class || '').split(/\s+/).includes('citing-chapters')
	);
	assert.ok(citingChapters.length > 0, 'Expected multi-chapter studies to render .citing-chapters');
	for (const group of citingChapters) {
		assert.equal(group.attribs?.role, 'group');
		assert.match(group.attribs?.['aria-label'] || '', /^All chapters citing /);
	}

	const groupNewsEditorSource = fs.readFileSync(
		path.join(repoRoot, 'src/lib/components/groups/GroupNewsEditorForm.svelte'),
		'utf8'
	);
	assert.match(
		groupNewsEditorSource,
		/import LiveStatusRegion from '#lib\/components\/ui\/LiveStatusRegion\.svelte'/
	);
	assert.match(
		groupNewsEditorSource,
		/<LiveStatusRegion\s+message=\{aiLoading \? 'Generating draft' : ''\}\s+busy=\{aiLoading\}\s*\/>/
	);
	assert.match(groupNewsEditorSource, /<div class="typing-indicator" aria-hidden="true">/);
});
