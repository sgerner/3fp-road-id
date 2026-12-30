import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseDocument } from 'htmlparser2';
import { compile, parse } from 'svelte/compiler';
import { createRawSnippet } from 'svelte';
import { render } from 'svelte/server';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function readRepoFile(relativePath) {
	return fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');
}

/** @type {Map<string, string>} */
const compiledDataUrlCache = new Map();

function compileSvelteToDataUrl(relativePath, stubImports = {}) {
	const cacheKey = `${relativePath}::${JSON.stringify(stubImports)}`;
	const cached = compiledDataUrlCache.get(cacheKey);
	if (cached) {
		return cached;
	}
	const fullPath = path.join(repoRoot, relativePath);
	const source = fs.readFileSync(fullPath, 'utf8');
	const compiled = compile(source, {
		filename: fullPath,
		generate: 'server'
	});

	const svelteServerUrl = import.meta.resolve('svelte/internal/server');
	let code = compiled.js.code.replaceAll(
		"'svelte/internal/server'",
		JSON.stringify(svelteServerUrl)
	);

	for (const [specifier, replacementUrl] of Object.entries(stubImports)) {
		code = code.replaceAll(`'${specifier}'`, JSON.stringify(replacementUrl));
		code = code.replaceAll(`"${specifier}"`, JSON.stringify(replacementUrl));
	}

	const dataUrl = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	compiledDataUrlCache.set(cacheKey, dataUrl);
	return dataUrl;
}

async function loadCompiledServerComponent(relativePath, stubImports = {}) {
	const dataUrl = compileSvelteToDataUrl(relativePath, stubImports);
	const mod = await import(dataUrl);
	return mod.default;
}

function findElements(node, predicate, acc = []) {
	if (!node) return acc;
	if (node.type === 'tag' && predicate(node)) {
		acc.push(node);
	}
	if (Array.isArray(node.children)) {
		for (const child of node.children) {
			findElements(child, predicate, acc);
		}
	}
	return acc;
}

function getTextContent(node) {
	if (!node) return '';
	if (node.type === 'text') return node.data || '';
	if (Array.isArray(node.children)) {
		return node.children.map(getTextContent).join('');
	}
	return '';
}

function walkTemplate(node, visitor) {
	if (!node || typeof node !== 'object') return;
	visitor(node);
	for (const value of Object.values(node)) {
		if (Array.isArray(value)) {
			for (const entry of value) walkTemplate(entry, visitor);
		} else if (value && typeof value === 'object' && typeof value.type === 'string') {
			walkTemplate(value, visitor);
		}
	}
}

test('FileUploadTrigger renders a rectangular focus-visible button and inert file input across button, dropzone, form, and external modes', async () => {
	const triggerSource = readRepoFile('src/lib/components/ui/FileUploadTrigger.svelte');

	const clientCompiled = compile(triggerSource, {
		filename: 'FileUploadTrigger.svelte',
		generate: 'client'
	});
	assert.ok(clientCompiled.js.code.length > 0);
	assert.doesNotMatch(
		triggerSource,
		/\brounded-/,
		'FileUploadTrigger must have zero rounded-* classes'
	);
	assert.doesNotMatch(
		triggerSource,
		/border-radius/i,
		'FileUploadTrigger must have zero border-radius rules'
	);
	assert.doesNotMatch(
		triggerSource,
		/\bbackdrop-blur\b/,
		'FileUploadTrigger must have zero backdrop-blur classes'
	);

	const FileUploadTrigger = await loadCompiledServerComponent(
		'src/lib/components/ui/FileUploadTrigger.svelte'
	);

	// 1. Compact button presentation
	const buttonHtml = render(FileUploadTrigger, {
		props: {
			inputId: 'gallery-upload-input',
			accept: 'image/png,image/jpeg',
			multiple: true,
			class: 'btn btn-sm preset-outlined-primary-500 min-h-11 gap-2',
			children: createRawSnippet(() => ({
				render: () => '<span>Add gallery photos</span>'
			}))
		}
	}).body;

	const buttonDoc = parseDocument(buttonHtml);
	const buttons = findElements(buttonDoc, (el) => el.name === 'button');
	const inputs = findElements(buttonDoc, (el) => el.name === 'input');
	assert.equal(buttons.length, 1);
	assert.equal(inputs.length, 1);

	assert.equal(buttons[0].attribs.type, 'button');
	assert.match(buttons[0].attribs.class, /\bfocus-visible:outline-2\b/);
	assert.match(buttons[0].attribs.class, /\bfocus-visible:outline-offset-2\b/);
	assert.match(
		buttons[0].attribs.class,
		/focus-visible:outline-\[color:var\(--control-border-focus\)\]/
	);
	assert.equal(getTextContent(buttons[0]).trim(), 'Add gallery photos');

	assert.equal(inputs[0].attribs.id, 'gallery-upload-input');
	assert.equal(inputs[0].attribs.type, 'file');
	assert.equal(inputs[0].attribs.tabindex, '-1');
	assert.equal(inputs[0].attribs['aria-hidden'], 'true');
	assert.ok('multiple' in inputs[0].attribs);

	// 2. Dropzone + multipart form mode: input stays enabled even when trigger button is disabled
	const dropzoneHtml = render(FileUploadTrigger, {
		props: {
			variant: 'dropzone',
			name: 'files',
			multiple: true,
			disabled: true,
			children: createRawSnippet(() => ({
				render: () => '<span>Drop files here or click to upload</span>'
			}))
		}
	}).body;

	const dropzoneDoc = parseDocument(dropzoneHtml);
	const dzButton = findElements(dropzoneDoc, (el) => el.name === 'button')[0];
	const dzInput = findElements(dropzoneDoc, (el) => el.name === 'input')[0];
	assert.equal(dzButton.attribs.type, 'button');
	assert.match(dzButton.attribs.class, /\bw-full\b/);
	assert.match(dzButton.attribs.class, /\bborder-dashed\b/);
	assert.match(dzButton.attribs.class, /\bfocus-visible:outline-2\b/);
	assert.match(
		dzButton.attribs.class,
		/focus-visible:outline-\[color:var\(--control-border-focus\)\]/
	);
	assert.ok('disabled' in dzButton.attribs, 'button itself reflects disabled state');
	assert.equal(dzInput.attribs.name, 'files');
	assert.equal(dzInput.attribs.tabindex, '-1');
	assert.equal(dzInput.attribs['aria-hidden'], 'true');
	assert.equal(
		'disabled' in dzInput.attribs,
		false,
		'named multipart form input stays enabled inside <form>'
	);

	// 3. External input ID mode (e.g. Presence Studio sponsor cards) omits duplicate internal input
	const externalHtml = render(FileUploadTrigger, {
		props: {
			externalInputId: 'sponsor-file-sponsor-0',
			ariaLabel: 'Choose file for partner 1 logo',
			class: 'btn preset-tonal-surface w-fit',
			children: createRawSnippet(() => ({
				render: () => '<span>Choose file</span>'
			}))
		}
	}).body;

	const externalDoc = parseDocument(externalHtml);
	assert.equal(findElements(externalDoc, (el) => el.name === 'input').length, 0);
	const extButton = findElements(externalDoc, (el) => el.name === 'button')[0];
	assert.equal(extButton.attribs['aria-label'], 'Choose file for partner 1 logo');
	assert.ok(extButton.attribs['aria-label'].startsWith(getTextContent(extButton).trim()));
});

test('CoverMediaField enforces Lane Lines square corners and delegates both upload button and dropzone to FileUploadTrigger', () => {
	const coverSource = readRepoFile('src/lib/components/ai/CoverMediaField.svelte');
	const ast = parse(coverSource, { modern: true });

	assert.doesNotMatch(
		coverSource,
		/\brounded-/,
		'CoverMediaField must have zero rounded-* classes'
	);
	assert.doesNotMatch(
		coverSource,
		/border-radius/i,
		'CoverMediaField must have zero border-radius declarations'
	);
	assert.doesNotMatch(
		coverSource,
		/role="button"/,
		'CoverMediaField must not use non-native role="button" dropzone'
	);

	const triggerNodes = [];
	const fileInputs = [];
	walkTemplate(ast.fragment, (node) => {
		if (node.type === 'Component' && node.name === 'FileUploadTrigger') {
			triggerNodes.push(node);
		}
		if (node.type === 'RegularElement' && node.name === 'input') {
			const typeAttr = node.attributes.find((a) => a.type === 'Attribute' && a.name === 'type');
			if (typeAttr && coverSource.slice(typeAttr.start, typeAttr.end).includes('file')) {
				fileInputs.push(node);
			}
		}
	});

	assert.equal(
		triggerNodes.length,
		2,
		'CoverMediaField mounts FileUploadTrigger for compact button and dropzone'
	);
	assert.equal(
		fileInputs.length,
		0,
		'CoverMediaField delegates file input rendering to FileUploadTrigger'
	);
});

test('RideEditor, GroupAssetManager, GroupSocialManager, and ReconciliationWorkspace replace hidden/sr-only uploaders with FileUploadTrigger', () => {
	const targetSpecs = [
		{
			file: 'src/lib/components/ride/RideEditor.svelte',
			expectedTriggerCount: 1,
			mustInclude: ['Add gallery photos', 'onSelectFiles={uploadImages}']
		},
		{
			file: 'src/lib/components/groups/GroupAssetManager.svelte',
			expectedTriggerCount: 1,
			mustInclude: ['variant="dropzone"', 'name="files"', 'resetOnSelect={false}']
		},
		{
			file: 'src/lib/components/groups/GroupSocialManager.svelte',
			expectedTriggerCount: 2,
			mustInclude: [
				'inputId="composer-media-input"',
				'inputId="library-upload-input"',
				'Upload Images'
			]
		},
		{
			file: 'src/lib/components/accounting/ReconciliationWorkspace.svelte',
			expectedTriggerCount: 1,
			mustInclude: [
				'inputId="reconciliation-statement-file"',
				'name="statementFile"',
				'resetOnSelect={false}',
				'Choose statement'
			]
		}
	];

	for (const spec of targetSpecs) {
		const source = readRepoFile(spec.file);
		const ast = parse(source, { modern: true });

		// Verify clean client + server compilation
		assert.ok(compile(source, { filename: spec.file, generate: 'server' }).js.code.length > 0);
		assert.ok(compile(source, { filename: spec.file, generate: 'client' }).js.code.length > 0);

		const triggers = [];
		const rawFileInputs = [];
		walkTemplate(ast.fragment, (node) => {
			if (node.type === 'Component' && node.name === 'FileUploadTrigger') {
				triggers.push(node);
			}
			if (node.type === 'RegularElement' && node.name === 'input') {
				const snippet = source.slice(node.start, node.end);
				if (/type=["']file["']/.test(snippet)) {
					rawFileInputs.push(snippet);
				}
			}
		});

		assert.equal(
			triggers.length,
			spec.expectedTriggerCount,
			`Expected ${spec.expectedTriggerCount} FileUploadTrigger instance(s) in ${spec.file}`
		);
		assert.equal(
			rawFileInputs.length,
			0,
			`Expected zero raw <input type="file"> elements in ${spec.file}`
		);

		for (const token of spec.mustInclude) {
			assert.ok(source.includes(token), `Expected ${spec.file} to include ${token}`);
		}
	}
});

test('Public Presence Studio keeps inert #sponsor-file-* inputs in #presence-studio-form and focuses uniquely named partner buttons', async () => {
	const presenceSource = readRepoFile('src/routes/groups/[slug]/manage/presence/+page.svelte');
	const formStart = presenceSource.indexOf('id="presence-studio-form"');
	const formEnd = presenceSource.indexOf('</form>', formStart);
	assert.ok(
		formStart > 0 && formEnd > formStart,
		'Expected #presence-studio-form in presence page'
	);

	const studioFormMarkup = presenceSource.slice(formStart, formEnd);
	assert.match(
		studioFormMarkup,
		/id=\{`sponsor-file-\$\{sponsor\._editorId\}`\}[\s\S]*?type="file"[\s\S]*?name=\{`sponsor_logo_file_\$\{index\}`\}[\s\S]*?tabindex="-1"[\s\S]*?aria-hidden="true"/,
		'Expected #sponsor-file-* inputs inside #presence-studio-form to have tabindex="-1" and aria-hidden="true"'
	);

	// Verify #presence-studio-form stays outside conditional activeView branches so staged files survive tab switches
	const activeViewBranchStart = presenceSource.indexOf("activeView === 'profile'");
	assert.ok(
		formEnd < activeViewBranchStart,
		'#presence-studio-form must stay mounted outside conditional activeView branches'
	);

	// Render GroupSitePartnerEditor with multiple partners and verify unique SC 2.5.3 accessible names
	const iconStubCode = `export default function IconStub() {}`;
	const iconStubUrl = `data:text/javascript;base64,${Buffer.from(iconStubCode, 'utf8').toString('base64')}`;
	const triggerDataUrl = compileSvelteToDataUrl('src/lib/components/ui/FileUploadTrigger.svelte');

	const GroupSitePartnerEditor = await loadCompiledServerComponent(
		'src/lib/components/groups/GroupSitePartnerEditor.svelte',
		{
			'@lucide/svelte/icons/image': iconStubUrl,
			'@lucide/svelte/icons/plus': iconStubUrl,
			'@lucide/svelte/icons/trash': iconStubUrl,
			'#lib/components/ui/FileUploadTrigger.svelte': triggerDataUrl
		}
	);

	const { body } = render(GroupSitePartnerEditor, {
		props: {
			sponsors: [
				{ _editorId: 'sponsor-0', name: 'Sonoran Cycles', text: '', logo: '', url: '' },
				{ _editorId: 'sponsor-1', name: '', text: '', logo: '', url: '' },
				{ _editorId: 'sponsor-2', name: '', text: '', logo: '', url: '' }
			],
			fileNames: {
				'sponsor-0': 'sonoran-logo.png'
			}
		}
	});

	const doc = parseDocument(body);
	const chooseButtons = findElements(
		doc,
		(el) => el.name === 'button' && getTextContent(el).trim() === 'Choose file'
	);
	assert.equal(chooseButtons.length, 3, 'Expected one Choose file button per partner card');

	const ariaLabels = chooseButtons.map((btn) => btn.attribs['aria-label']);
	assert.deepEqual(ariaLabels, [
		'Choose file for partner 1 (Sonoran Cycles) logo',
		'Choose file for partner 2 logo',
		'Choose file for partner 3 logo'
	]);
	assert.equal(new Set(ariaLabels).size, 3, 'Each partner upload button has a unique name');
	for (const btn of chooseButtons) {
		assert.equal(btn.attribs.type, 'button');
		assert.match(btn.attribs.class, /\bfocus-visible:outline-2\b/);
		assert.match(
			btn.attribs.class,
			/focus-visible:outline-\[color:var\(--control-border-focus\)\]/
		);
		assert.ok(
			btn.attribs['aria-label'].startsWith('Choose file'),
			'Accessible name starts with visible label text (SC 2.5.3)'
		);
	}
	assert.match(getTextContent(doc), /sonoran-logo\.png/);
});
