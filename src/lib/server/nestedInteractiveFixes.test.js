import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseDocument } from 'htmlparser2';
import { compile } from 'svelte/compiler';
import { render } from 'svelte/server';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

async function loadCompiledServerComponent(relativePath) {
	const fullPath = path.join(repoRoot, relativePath);
	const source = fs.readFileSync(fullPath, 'utf8');
	const compiled = compile(source, {
		filename: fullPath,
		generate: 'server'
	});
	// Data URLs need absolute imports for both Svelte and shared application helpers.
	const code = compiled.js.code.replace(
		/from '((?:svelte|#lib)\/[^']+)'/g,
		(_, specifier) => `from '${import.meta.resolve(specifier)}'`
	);
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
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

test('AutoLinkText default mode renders Markdown links and bare URLs as <a> elements', async () => {
	const AutoLinkText = await loadCompiledServerComponent(
		'src/lib/components/ui/AutoLinkText.svelte'
	);

	const { body } = render(AutoLinkText, {
		props: {
			text: 'Read [TBAG Bylaws](/bylaws) or visit https://3fp.org/rides. Also see www.example.org!',
			className: 'summary-copy'
		}
	});

	const doc = parseDocument(body);
	const anchors = findElements(doc, (el) => el.name === 'a');
	assert.equal(anchors.length, 3);
	assert.deepEqual(
		anchors.map((a) => ({ href: a.attribs.href, text: getTextContent(a).trim() })),
		[
			{ href: '/bylaws', text: 'TBAG Bylaws' },
			{ href: 'https://3fp.org/rides', text: 'https://3fp.org/rides' },
			{ href: 'https://www.example.org', text: 'www.example.org' }
		]
	);
});

test('AutoLinkText leaves unsafe destinations as text and preserves safe links', async () => {
	const AutoLinkText = await loadCompiledServerComponent(
		'src/lib/components/ui/AutoLinkText.svelte'
	);
	const rejected =
		'[Invalid](/\\host) [Other](//host) [Login](https://user@host) https://user@host';
	const { body } = render(AutoLinkText, {
		props: {
			text: `${rejected} WWW.example.org! [Menu](/café?q=tea%20time) [Email](mailto:test@example.org) [Call](tel:123)`
		}
	});
	const doc = parseDocument(body);
	assert.ok(getTextContent(doc).includes(rejected));
	assert.deepEqual(
		findElements(doc, (el) => el.name === 'a').map((a) => a.attribs.href),
		['https://WWW.example.org', '/caf%C3%A9?q=tea%20time', 'mailto:test@example.org', 'tel:123']
	);
	const invalidBase = render(AutoLinkText, {
		props: { text: '[Join](/join)', basePath: '//host' }
	});
	assert.doesNotMatch(invalidBase.body, /<a /);
});

test('AutoLinkText plainText mode formats Markdown links and bare URLs as non-interactive spans without <a> tags', async () => {
	const AutoLinkText = await loadCompiledServerComponent(
		'src/lib/components/ui/AutoLinkText.svelte'
	);

	const { body } = render(AutoLinkText, {
		props: {
			text: 'Proposed [TBAG Bylaw Change](/bylaws) — details at https://3fp.org/tempe-bicycle-action-group/updates, or www.biketempe.org.',
			plainText: true,
			className: 'preview-copy'
		}
	});

	const doc = parseDocument(body);
	const anchors = findElements(doc, (el) => el.name === 'a');
	assert.equal(anchors.length, 0);

	const spans = findElements(doc, (el) => el.name === 'span');
	assert.ok(spans.length >= 4, 'renders outer wrapper span plus inner plain-text spans for links');
	assert.equal(
		getTextContent(doc).replace(/\s+/g, ' ').trim(),
		'Proposed TBAG Bylaw Change — details at https://3fp.org/tempe-bicycle-action-group/updates, or www.biketempe.org.'
	);
});

test('Asset link row with plainText AutoLinkText keeps a single intact <a> element', async () => {
	const AutoLinkText = await loadCompiledServerComponent(
		'src/lib/components/ui/AutoLinkText.svelte'
	);

	const descriptionHtml = render(AutoLinkText, {
		props: {
			text: 'Official [Tempe Bike Count](https://3fp.org/count) mirror at https://example.com/archive.',
			plainText: true,
			className: 'resource-subtext block line-clamp-2 text-sm'
		}
	}).body;

	const rowHtml = `<a href="https://3fp.org/resource" class="resource-row link-row"><div class="min-w-0 flex-1"><h3 class="resource-title">Bike Count</h3>${descriptionHtml}</div></a>`;
	const doc = parseDocument(rowHtml);
	const anchors = findElements(doc, (el) => el.name === 'a');
	assert.equal(anchors.length, 1);
	assert.equal(anchors[0].attribs.href, 'https://3fp.org/resource');
	assert.match(
		getTextContent(anchors[0]),
		/Official Tempe Bike Count mirror at https:\/\/example\.com\/archive\./
	);
});

test('Target route and volunteer management templates enforce isolated interactive controls', () => {
	const updatesSource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/[siteSlug]/updates/+page.svelte'),
		'utf8'
	);
	const archiveViewSource = fs.readFileSync(
		path.join(repoRoot, 'src/lib/components/groups/GroupNewsArchiveView.svelte'),
		'utf8'
	);
	assert.match(updatesSource, /<GroupNewsArchiveView[\s\S]*?variant="microsite"/);
	assert.match(
		archiveViewSource,
		/<AutoLinkText[\s\S]*?text=\{post\.preview_text\}[\s\S]*?plainText/
	);
	assert.match(archiveViewSource, /\{@html detail\.bodyHtml\}/);

	const assetsSource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/[siteSlug]/assets/+page.svelte'),
		'utf8'
	);
	assert.match(assetsSource, /<AutoLinkText[\s\S]*?text=\{asset\.description\}[\s\S]*?plainText/);

	const rideSource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/ride/[slug]/+page.svelte'),
		'utf8'
	);
	assert.match(
		rideSource,
		/renderLinkifiedText\(\s*selectedOccurrence\?\.start_location_name \|\| activity\?\.start_location_name\s*\)/
	);
	assert.match(
		rideSource,
		/formatPlainLocationText\(\s*occurrence\.start_location_name \|\| activity\?\.start_location_name\s*\)/
	);
	// Occurrence <button> block must not inject renderLinkifiedText HTML
	const occurrencesSection = rideSource.slice(rideSource.indexOf('id="occurrences-heading"'));
	assert.doesNotMatch(occurrencesSection, /renderLinkifiedText/);

	const signupSource = fs.readFileSync(
		path.join(repoRoot, 'src/lib/components/volunteer/manage/SignupManagement.svelte'),
		'utf8'
	);
	assert.doesNotMatch(signupSource, /role="button"/);
	assert.doesNotMatch(signupSource, /<svelte:window\s+onclick=\{closeMenus\}/);
	assert.doesNotMatch(signupSource, /stopPropagation/);
	assert.match(signupSource, /aria-expanded=\{isExpanded\}/);
	assert.doesNotMatch(signupSource, /aria-label=\{detailsAriaLabel\}/);
	assert.match(signupSource, /class="sr-only">\{detailsSrSuffix\}<\/span>/);
	assert.match(signupSource, /min-h-\[44px\]\s+min-w-\[44px\]/);
});
