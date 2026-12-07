import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import * as learnMarkdown from '../learn/markdown.js';

const { extractMarkdownHeadings, renderLearnMarkdown } = learnMarkdown;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const wikiRoot = path.resolve(__dirname, '../../../docs/3ftwiki');

function collectMarkdownFiles(dir) {
	/** @type {string[]} */
	const results = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const fullPath = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			results.push(...collectMarkdownFiles(fullPath));
		} else if (entry.name.endsWith('.md')) {
			results.push(fullPath);
		}
	}
	return results;
}

async function readGuideFixture(relativePath) {
	const raw = await readFile(new URL(relativePath, import.meta.url), 'utf8');
	return raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim();
}

test('learn markdown module exports only active heading and rendering helpers', () => {
	assert.deepEqual(Object.keys(learnMarkdown).sort(), [
		'extractMarkdownHeadings',
		'renderLearnMarkdown'
	]);
	assert.equal('parseMarkdownDocument' in learnMarkdown, false);
	assert.equal('splitMarkdownIntoSections' in learnMarkdown, false);
});

test('article outline matches rendered headings including setext and duplicate headings', async () => {
	const markdown =
		'Overview\n========\n\n## Steps\n\n```md\n## Not a section\n```\n\n## Steps\n\n> ### Within a quote';
	const headings = extractMarkdownHeadings(markdown);
	assert.deepEqual(
		headings.map(({ id }) => id),
		['overview', 'steps', 'steps-2', 'within-a-quote']
	);
	const html = await renderLearnMarkdown(markdown);
	for (const heading of headings) assert.ok(html.includes(`id="${heading.id}"`));
	assert.ok(!html.includes('id="not-a-section"'));
});

test('article rendering removes executable HTML while retaining outline and safe links', async () => {
	const html = await renderLearnMarkdown(
		'## Hello\n\n<script>alert(1)</script>\n\n<button type="button">Injected</button>\n\n[Bad](javascript:alert)\n\n[Good](https://example.com)\n\n<img src="x" onerror="alert(1)">'
	);
	assert.ok(html.includes('id="hello"'));
	assert.ok(html.includes('href="https://example.com"'));
	assert.ok(!html.includes('<script'));
	assert.ok(!html.includes('<button'));
	assert.ok(!html.includes('javascript:'));
	assert.ok(!html.includes('onerror'));
});

test('markdown tables receive scoped th headers without data-stackable or data-label attributes', async () => {
	const markdown = [
		'| **Organization Type** | *Role* & "Scope" | `Contact` [Guide](https://example.com) |',
		'| :--- | :---: | ---: |',
		'| Neighborhood Assoc. | Safety & speeds | `info@example.com` |',
		'| Senior Center | | `555.555.5555` |'
	].join('\n');

	const html = await renderLearnMarkdown(markdown);
	assert.ok(html.includes('<table>'));
	assert.ok(!html.includes('data-stackable'));
	assert.ok(!html.includes('data-label'));
	assert.ok(html.includes('<th scope="col"><strong>Organization Type</strong></th>'));
	assert.ok(html.includes('<th scope="col"><em>Role</em> &amp; "Scope"</th>'));
	assert.ok(
		html.includes(
			'<th scope="col"><code>Contact</code> <a href="https://example.com" rel="noopener noreferrer">Guide</a></th>'
		)
	);
	assert.ok(html.includes('<td>Neighborhood Assoc.</td>'));
	assert.ok(html.includes('<td>Safety &amp; speeds</td>'));
	assert.ok(html.includes('<td><code>info@example.com</code></td>'));
});

test('headerless tables omit header scope and strip untrusted table attributes', async () => {
	const rawHeaderless = await renderLearnMarkdown(
		'<table data-stackable="true"><tbody><tr><td data-label="Fake">Alpha</td><td>Beta</td></tr></tbody></table>'
	);
	assert.ok(rawHeaderless.includes('<table>'));
	assert.ok(!rawHeaderless.includes('data-stackable'));
	assert.ok(!rawHeaderless.includes('data-label'));
	assert.ok(!rawHeaderless.includes('scope='));

	const untrustedScope = await renderLearnMarkdown(
		'<table><thead><tr><th scope="evil" onclick="alert(1)"></th><th scope="col"></th></tr></thead><tbody><tr><td>Alpha</td><td>Beta</td></tr></tbody></table>'
	);
	assert.ok(untrustedScope.includes('<table>'));
	assert.ok(!untrustedScope.includes('scope='));
	assert.ok(!untrustedScope.includes('onclick'));

	const emptyHeaderGfm = await renderLearnMarkdown('|   |   |\n| --- | --- |\n| Alpha | Beta |');
	assert.ok(emptyHeaderGfm.includes('<table>'));
	assert.ok(!emptyHeaderGfm.includes('data-stackable'));
	assert.ok(!emptyHeaderGfm.includes('data-label'));
	assert.ok(!emptyHeaderGfm.includes('scope='));
});

test('tables nested inside list items preserve list structure and receive scoped column headers', async () => {
	const markdown = [
		'1. **Summary Table of Document Relevance Scores:**',
		'',
		'   | Document Type | Overall Relevance Score (Average) | Summary of Relevance (Brief) |',
		'   | :--- | :--- | :--- |',
		'   | General/Comprehensive Plan | [Average Score] | [Brief Summary] |'
	].join('\n');

	const html = await renderLearnMarkdown(markdown);
	assert.match(html, /<ol>\s*<li>[\s\S]*<table>/);
	assert.ok(!html.includes('data-stackable'));
	assert.ok(!html.includes('data-label'));
	assert.ok(html.includes('<th scope="col">Document Type</th>'));
	assert.ok(html.includes('<th scope="col">Overall Relevance Score (Average)</th>'));
	assert.ok(html.includes('<th scope="col">Summary of Relevance (Brief)</th>'));
	assert.ok(html.includes('<td>General/Comprehensive Plan</td>'));
});

test('real Learn guide tables emit scoped headers across all wiki tables and preserve template blocks', async () => {
	const policyAuditHtml = await renderLearnMarkdown(
		await readGuideFixture('../../../docs/3ftwiki/policies/complete-streets/policy-audit.md')
	);
	assert.ok(policyAuditHtml.includes('<table>'));
	assert.ok(!policyAuditHtml.includes('data-stackable'));
	assert.ok(!policyAuditHtml.includes('data-label'));
	assert.ok(policyAuditHtml.includes('<th scope="col">Document Type</th>'));
	assert.ok(policyAuditHtml.includes('<th scope="col">Relevant Document Names (Example)</th>'));
	assert.ok(policyAuditHtml.includes('<th scope="col">Overall Relevance Score (Average)</th>'));
	assert.ok(policyAuditHtml.includes('<th scope="col">Summary of Relevance (Brief)</th>'));

	const partnershipsHtml = await renderLearnMarkdown(
		await readGuideFixture('../../../docs/3ftwiki/outreach/partnerships.md')
	);
	assert.ok(partnershipsHtml.includes('<th scope="col">'));
	assert.ok(!partnershipsHtml.includes('data-label='));

	const advocacyMeetingHtml = await renderLearnMarkdown(
		await readGuideFixture('../../../docs/3ftwiki/community/advocacy-meeting.md')
	);
	assert.ok(
		advocacyMeetingHtml.includes(
			'<th scope="col">I can help with: (circle) Testimony / Data Collection / Outreach / Other</th>'
		)
	);

	const tragedyGuideHtml = await renderLearnMarkdown(
		await readGuideFixture('../../../docs/3ftwiki/policies/tragedy-action-guide.md')
	);
	assert.ok(tragedyGuideHtml.includes('<pre><code>Subject: Urgent Safety Improvements Needed'));

	let totalTables = 0;
	for (const filePath of collectMarkdownFiles(wikiRoot)) {
		const raw = fs.readFileSync(filePath, 'utf8');
		const body = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim();
		const rendered = await renderLearnMarkdown(body);
		const tables = rendered.match(/<table\b[\s\S]*?<\/table>/gi) ?? [];
		for (const tableHtml of tables) {
			totalTables += 1;
			assert.ok(
				tableHtml.includes('<th scope="col">'),
				`expected <th scope="col"> in table from ${path.relative(wikiRoot, filePath)}`
			);
			assert.doesNotMatch(
				tableHtml,
				/<th(?:\s+(?!scope="(?:col|row)")[^>]*)?>/i,
				`found unscoped <th> in ${path.relative(wikiRoot, filePath)}`
			);
		}
	}
	assert.ok(totalTables >= 20, `expected at least 20 wiki tables, found ${totalTables}`);
});

test('Wiki.js callout and links-list directives emit zero literal braces and preserve data-callout', async () => {
	const markdown = [
		'> **Info Callout**',
		'> Helpful context for advocates.',
		'{.is-info}',
		'',
		'> Warning inside blockquote',
		'> {.is-warning}',
		'',
		'> Success callout text {.is-success}',
		'',
		'> Danger callout text',
		'{.is-danger}',
		'',
		'- [First resource](https://example.com/a)',
		'- [Second resource](https://example.com/b)',
		'{.links-list}',
		'',
		'Inline code `{.is-info}` and fenced blocks remain untouched:',
		'',
		'```md',
		'> Example syntax',
		'{.is-warning}',
		'```'
	].join('\n');

	const html = await renderLearnMarkdown(markdown);
	assert.ok(html.includes('<blockquote data-callout="info">'));
	assert.ok(html.includes('<blockquote data-callout="warning">'));
	assert.ok(html.includes('<blockquote data-callout="success">'));
	assert.ok(html.includes('<blockquote data-callout="danger">'));

	const withoutCode = html.replace(
		/<pre\b[^>]*>[\s\S]*?<\/pre>|<code\b[^>]*>[\s\S]*?<\/code>/gi,
		''
	);
	assert.ok(!withoutCode.includes('{'));
	assert.ok(!withoutCode.includes('}'));
	assert.ok(!withoutCode.includes('.is-'));
	assert.ok(!withoutCode.includes('.links-list'));
	assert.ok(html.includes('<code>{.is-info}</code>'));
});

test('blockquote data-callout sanitization allows only info, warning, success, and danger', async () => {
	const html = await renderLearnMarkdown(
		[
			'<blockquote data-callout="info"><p>Allowed</p></blockquote>',
			'<blockquote data-callout="xss" onclick="alert(1)"><p>Blocked value</p></blockquote>',
			'<blockquote data-callout="primary"><p>Unknown variant</p></blockquote>'
		].join('\n\n')
	);

	assert.ok(html.includes('<blockquote data-callout="info"><p>Allowed</p></blockquote>'));
	assert.ok(html.includes('<blockquote><p>Blocked value</p></blockquote>'));
	assert.ok(html.includes('<blockquote><p>Unknown variant</p></blockquote>'));
	assert.ok(!html.includes('data-callout="xss"'));
	assert.ok(!html.includes('data-callout="primary"'));
	assert.ok(!html.includes('<blockquote data-callout>'));
	assert.ok(!html.includes('onclick'));
});

test('markdown link normalization rewrites NN-slug.md, bare emails, and legacy editor URLs', async () => {
	const markdown = [
		'- [Write Questionnaire](04-how-to-write-an-effective-candidate-questionnaire.md)',
		'- [Email Stevie](stevie@biketempe.org)',
		'- [Create New Guide](https://learn.3feetplease.org/e/en/new-page)'
	].join('\n');

	const html = await renderLearnMarkdown(markdown);
	assert.ok(html.includes('href="/learn/how-to-write-an-effective-candidate-questionnaire"'));
	assert.ok(html.includes('href="mailto:stevie@biketempe.org"'));
	assert.ok(html.includes('href="/learn/new"'));
});

test('markdown images route supabase.3fp.org storage URLs through /api/media/image and omit retired *.supabase.co URLs', async () => {
	const markdown = [
		'![Active chart](https://supabase.3fp.org/storage/v1/object/public/learn-media/chart.png)',
		'',
		'![Retired chart](https://vhrvkhrvdtzgpagcmkzd.supabase.co/storage/v1/object/public/learn-media/chart.png)',
		'',
		'![Local default](/images/default-ride.webp)',
		'',
		'![Unproxied HTTP](http://club.example.org/diagram.jpg)'
	].join('\n');

	const html = await renderLearnMarkdown(markdown);
	assert.ok(
		html.includes(
			'src="/api/media/image?src=https%3A%2F%2Fsupabase.3fp.org%2Fstorage%2Fv1%2Fobject%2Fpublic%2Flearn-media%2Fchart.png&amp;width=1200&amp;quality=70"'
		)
	);
	assert.ok(!html.includes('vhrvkhrvdtzgpagcmkzd.supabase.co'));
	assert.ok(!html.includes('src=""'));
	assert.ok(html.includes('src="/images/default-ride.webp"'));
	assert.ok(html.includes('src="https://club.example.org/diagram.jpg"'));
});

test('imported 3ftwiki guides render without directive leaks or broken .md/email/editor links', async () => {
	const settingGoalsHtml = await renderLearnMarkdown(
		await readGuideFixture('../../../docs/3ftwiki/policies/elections/setting-goals.md')
	);
	assert.ok(
		settingGoalsHtml.includes('href="/learn/how-to-write-an-effective-candidate-questionnaire"')
	);
	assert.ok(!settingGoalsHtml.includes('.md"'));
	assert.ok(!settingGoalsHtml.includes('{.is-'));
	assert.ok(!settingGoalsHtml.includes('{.links-list}'));

	const winterGamesHtml = await renderLearnMarkdown(
		await readGuideFixture('../../../docs/3ftwiki/stories/tbag-winter-games.md')
	);
	assert.ok(winterGamesHtml.includes('href="mailto:stevie@biketempe.org"'));
	assert.ok(!winterGamesHtml.includes('href="stevie@biketempe.org"'));

	const caseStudyTemplateHtml = await renderLearnMarkdown(
		await readGuideFixture('../../../docs/3ftwiki/story-template.md')
	);
	assert.ok(caseStudyTemplateHtml.includes('href="/learn/new"'));
	assert.ok(!caseStudyTemplateHtml.includes('learn.3feetplease.org/e/'));
	assert.ok(!caseStudyTemplateHtml.includes('{.is-'));

	const allGuideFiles = collectMarkdownFiles(wikiRoot);
	assert.ok(allGuideFiles.length >= 60);
	for (const filePath of allGuideFiles) {
		const raw = fs.readFileSync(filePath, 'utf8');
		const body = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim();
		const html = await renderLearnMarkdown(body);
		const withoutCode = html.replace(
			/<pre\b[^>]*>[\s\S]*?<\/pre>|<code\b[^>]*>[\s\S]*?<\/code>/gi,
			''
		);
		assert.ok(
			!/\{\s*\.(?:is-(?:info|warning|success|danger)|links-list)\b/i.test(withoutCode),
			`Expected zero leaked Wiki.js directives in ${path.relative(wikiRoot, filePath)}`
		);
	}
});
