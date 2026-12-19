import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseDocument } from 'htmlparser2';
import { createRawSnippet } from 'svelte';
import { compile } from 'svelte/compiler';
import { render } from 'svelte/server';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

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

const { default: LandmarkAside } = await import('#lib/components/ui/LandmarkAside.svelte');
const { default: BreadcrumbNav } = await import('#lib/components/ui/BreadcrumbNav.svelte');
const { default: MicrositeFooter } =
	await import('#lib/components/microsites/MicrositeFooter.svelte');
const { default: EncounterLab } = await import('#lib/components/safety-report/EncounterLab.svelte');
const safetyReport = JSON.parse(
	fs.readFileSync(path.join(repoRoot, 'src/lib/content/safetyReport.json'), 'utf8')
);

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

function getAccessibleText(node) {
	if (!node) return '';
	if (node.type === 'text') return node.data || '';
	if (node.type === 'tag') {
		if (node.attribs?.['aria-hidden'] === 'true') return '';
		if (node.name === 'br') return ' ';
		if (Array.isArray(node.children)) {
			return node.children.map(getAccessibleText).join('');
		}
	}
	return '';
}

function computeLandmarkAccessibleName(doc, el) {
	const labelledby = el.attribs?.['aria-labelledby']?.trim();
	if (labelledby) {
		const parts = labelledby
			.split(/\s+/)
			.filter(Boolean)
			.map((id) => {
				const target = findElements(doc, (candidate) => candidate.attribs?.id === id)[0];
				assert.ok(target, `expected aria-labelledby target #${id} to exist in rendered DOM`);
				return getAccessibleText(target).replace(/\s+/g, ' ').trim();
			})
			.filter(Boolean);
		return parts.join(' ');
	}
	return (el.attribs?.['aria-label'] || '').replace(/\s+/g, ' ').trim();
}

function collectSvelteFiles(dirPath, acc = []) {
	for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
		const fullPath = path.join(dirPath, entry.name);
		if (entry.isDirectory()) {
			collectSvelteFiles(fullPath, acc);
		} else if (entry.isFile() && entry.name.endsWith('.svelte')) {
			acc.push(fullPath);
		}
	}
	return acc;
}

function stripNonMarkupBlocks(source) {
	return source
		.replace(/<!--[\s\S]*?-->/g, '')
		.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
		.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');
}

function extractOpeningTags(markup, tagName) {
	const tags = [];
	const openPattern = new RegExp(`<${tagName}\\b`, 'g');
	let match;
	while ((match = openPattern.exec(markup)) !== null) {
		let idx = match.index + match[0].length;
		let braceDepth = 0;
		let quote = '';
		while (idx < markup.length) {
			const ch = markup[idx];
			if (quote) {
				if (ch === '\\') {
					idx += 2;
					continue;
				}
				if (ch === quote) quote = '';
			} else if (ch === '"' || ch === "'" || ch === '`') {
				quote = ch;
			} else if (ch === '{') {
				braceDepth += 1;
			} else if (ch === '}') {
				braceDepth = Math.max(0, braceDepth - 1);
			} else if (ch === '>' && braceDepth === 0) {
				tags.push(markup.slice(match.index, idx + 1));
				break;
			}
			idx += 1;
		}
	}
	return tags;
}

test('LandmarkAside enforces a non-empty ariaLabel or ariaLabelledby and renders a complementary landmark', () => {
	const children = createRawSnippet(() => ({
		render: () => '<h2 id="sidebar-heading">Send review</h2><p>Checklist ready</p>'
	}));

	const byLabel = render(LandmarkAside, {
		props: {
			ariaLabel: 'Ride map and participants',
			class: 'sidebar-shell',
			children
		}
	});
	const docByLabel = parseDocument(byLabel.body);
	const asideByLabel = findElements(docByLabel, (el) => el.name === 'aside');
	assert.equal(asideByLabel.length, 1);
	assert.equal(asideByLabel[0].attribs['aria-label'], 'Ride map and participants');
	assert.equal(asideByLabel[0].attribs['aria-labelledby'], undefined);
	assert.match(asideByLabel[0].attribs.class, /\bsidebar-shell\b/);

	const byHeading = render(LandmarkAside, {
		props: {
			ariaLabelledby: 'sidebar-heading',
			'aria-live': 'polite',
			tabindex: -1,
			children
		}
	});
	const docByHeading = parseDocument(byHeading.body);
	const asideByHeading = findElements(docByHeading, (el) => el.name === 'aside');
	assert.equal(asideByHeading.length, 1);
	assert.equal(asideByHeading[0].attribs['aria-labelledby'], 'sidebar-heading');
	assert.equal(asideByHeading[0].attribs['aria-label'], undefined);
	assert.equal(asideByHeading[0].attribs['aria-live'], 'polite');
	assert.equal(asideByHeading[0].attribs.tabindex, '-1');
	assert.equal(computeLandmarkAccessibleName(docByHeading, asideByHeading[0]), 'Send review');

	assert.throws(
		() =>
			render(LandmarkAside, { props: /** @type {any} */ ({ ariaLabel: '   ', children }) }).body,
		/LandmarkAside requires a non-empty ariaLabel or ariaLabelledby prop/
	);
	assert.throws(
		() => render(LandmarkAside, { props: /** @type {any} */ ({ children }) }).body,
		/LandmarkAside requires a non-empty ariaLabel or ariaLabelledby prop/
	);
});

test('BreadcrumbNav standardizes aria-label="Breadcrumb" and rejects blank labels', () => {
	const defaultItems = render(BreadcrumbNav, {
		props: {
			items: [
				{ label: 'Groups', href: '/groups' },
				{ label: 'Bike Tempe', href: '/groups/bike-tempe' },
				{ label: 'Updates', current: true }
			]
		}
	});
	const docDefault = parseDocument(defaultItems.body);
	const navs = findElements(docDefault, (el) => el.name === 'nav');
	assert.equal(navs.length, 1);
	assert.equal(navs[0].attribs['aria-label'], 'Breadcrumb');

	const currentSpan = findElements(
		docDefault,
		(el) => el.name === 'span' && el.attribs?.['aria-current'] === 'page'
	);
	assert.equal(currentSpan.length, 1);
	assert.equal(getAccessibleText(currentSpan[0]), 'Updates');

	const customChildren = createRawSnippet(() => ({
		render: () => '<a href="/groups/bike-tempe">Back to Bike Tempe</a>'
	}));
	const customNav = render(BreadcrumbNav, {
		props: {
			ariaLabel: 'Group report trail',
			class: 'flex items-center gap-2 text-sm',
			children: customChildren
		}
	});
	const docCustom = parseDocument(customNav.body);
	const renderedCustomNav = findElements(docCustom, (el) => el.name === 'nav')[0];
	assert.equal(renderedCustomNav.attribs['aria-label'], 'Group report trail');

	assert.throws(
		() => render(BreadcrumbNav, { props: { ariaLabel: '   ', children: customChildren } }).body,
		/BreadcrumbNav requires a non-empty ariaLabel prop/
	);
});

test('Expanded safety report chapters render EncounterLab regions with unique accessible names and unique DOM IDs', () => {
	const labChapters = safetyReport.sections.filter(
		(section) => section.id === 'chapter-4' || section.id === 'chapter-5'
	);
	assert.equal(labChapters.length, 2);

	const combinedHtml = labChapters
		.map(
			(section) =>
				render(EncounterLab, {
					props: {
						instanceId: section.id,
						contextLabel: section.title
							.replace(/^\d+\.\s*/, '')
							.split(':')[0]
							.trim(),
						initialMode: section.id === 'chapter-5' ? 'door' : 'passing'
					}
				}).body
		)
		.join('\n');

	const doc = parseDocument(combinedHtml);
	const sections = findElements(doc, (el) => el.name === 'section');
	assert.equal(sections.length, 2);

	const names = sections.map((section) => computeLandmarkAccessibleName(doc, section));
	assert.deepEqual(names, [
		'Encounter lab · Passing and lane position See the decision in the street.',
		'Encounter lab · Doors, junctions and large vehicles See the decision in the street.'
	]);
	assert.equal(
		new Set(names).size,
		2,
		'expected unique region names across chapter-4 and chapter-5'
	);

	const allIds = findElements(doc, (el) => Boolean(el.attribs?.id)).map((el) => el.attribs.id);
	assert.equal(
		new Set(allIds).size,
		allIds.length,
		'expected zero duplicate DOM IDs when both EncounterLab chapters expand simultaneously'
	);
});

test('Root layout renders .app-rail as a non-landmark <div> around <nav aria-label="Primary">, promotes rail and mobile footers to <footer>, and preserves print selectors', () => {
	const layoutSource = fs.readFileSync(path.join(repoRoot, 'src/routes/+layout.svelte'), 'utf8');
	const layoutMarkup = stripNonMarkupBlocks(layoutSource);

	assert.doesNotMatch(layoutMarkup, /<aside\b[^>]*class="[^"]*\bapp-rail\b/);
	assert.match(layoutMarkup, /<div\s+class="app-rail hidden md:block">/);
	assert.match(layoutMarkup, /<nav\s+aria-label="Primary"\s+class="app-rail__nav/);
	assert.doesNotMatch(layoutMarkup, /<div\b[^>]*class="[^"]*\bapp-rail__footer\b/);
	assert.match(
		layoutMarkup,
		/<footer\s+class="app-rail__footer mt-auto flex w-full flex-col items-center">/
	);
	assert.doesNotMatch(layoutMarkup, /<div\b[^>]*class="[^"]*\bmobile-menu-footer\b/);
	assert.match(layoutMarkup, /<footer\s+class="mobile-menu-footer mt-2 space-y-1">/);

	const rootFooterTags = extractOpeningTags(layoutMarkup, 'footer');
	assert.equal(rootFooterTags.length, 2);

	const profileSource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/profile/+page.svelte'),
		'utf8'
	);
	assert.match(profileSource, /:global\(body\.printing-roadid-qr\s+\.app-rail\)/);

	const safetyReportPageSource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/learn/safer-cycling-better-messages/+page.svelte'),
		'utf8'
	);
	assert.match(safetyReportPageSource, /:global\(body:has\(\.report-page\)\s+\.app-rail\)/);
});

test('MicrositeFooter renders semantic <footer class="site-footer"> with scoped tokens, callouts, and blurbs while microsite layout hoists it outside <main>', () => {
	const footerSource = fs.readFileSync(
		path.join(repoRoot, 'src/lib/components/microsites/MicrositeFooter.svelte'),
		'utf8'
	);
	assert.match(footerSource, /--panel-border:/);
	assert.match(footerSource, /--advocacy-lime:/);
	assert.match(
		footerSource,
		/\.site-footer\s+:global\(\.footer-blurb\)\s*\{[\s\S]*?overflow-wrap:\s*anywhere/
	);
	assert.match(
		footerSource,
		/\.site-footer\s+:global\(\.footer-link\)\s*\{[\s\S]*?overflow-wrap:\s*anywhere/
	);
	assert.match(footerSource, /\.footer-powered\s*\{[\s\S]*?overflow-wrap:\s*anywhere/);

	const longFooterUrl =
		'https://biketempe.example.org/archive/corridorsafetyauditandneighborhoodbikecountarchivereportsummary';
	const tbagRendered = render(MicrositeFooter, {
		props: {
			site: {
				group: { name: 'Tempe Bicycle Action Group', slug: 'tempe-bicycle-action-group' },
				siteConfig: {
					site_title: 'Bike Tempe',
					site_variant: 'tbag',
					footer_blurb: `Advocating for safer streets in Tempe at ${longFooterUrl}.`
				}
			}
		}
	});
	const tbagDoc = parseDocument(tbagRendered.body);
	const tbagFooters = findElements(tbagDoc, (el) => el.name === 'footer');
	assert.equal(tbagFooters.length, 1);
	assert.equal(tbagFooters[0].attribs.class?.includes('site-footer'), true);
	const tbagBlurbSpan = findElements(
		tbagDoc,
		(el) => el.name === 'span' && Boolean(el.attribs?.class?.includes('footer-blurb'))
	);
	assert.equal(tbagBlurbSpan.length, 1);
	assert.match(tbagBlurbSpan[0].attribs.class, /\bwrap-anywhere\b/);
	const tbagBlurbLink = findElements(
		tbagDoc,
		(el) => el.name === 'a' && Boolean(el.attribs?.class?.includes('footer-link'))
	);
	assert.equal(tbagBlurbLink.length, 1);
	assert.equal(tbagBlurbLink[0].attribs.href, longFooterUrl);
	assert.match(tbagBlurbLink[0].attribs.class, /\bwrap-anywhere\b/);
	assert.match(
		getAccessibleText(tbagFooters[0]),
		/Part of a bigger movement[\s\S]*Bring local action into the 3fp\.org community\./
	);
	assert.ok(
		getAccessibleText(tbagFooters[0]).includes(
			`Advocating for safer streets in Tempe at ${longFooterUrl}.`
		)
	);
	assert.match(getAccessibleText(tbagFooters[0]), /Bike Tempe is part of the 3fp\.org community\./);
	assert.equal(getAccessibleText(tbagFooters[0]).includes('Explore the community'), false);

	const advocacyRendered = render(MicrositeFooter, {
		props: {
			site: {
				group: { name: '3 Feet Please', slug: '3-feet-please' },
				siteConfig: { site_title: '3 Feet Please' }
			}
		}
	});
	const advocacyDoc = parseDocument(advocacyRendered.body);
	const advocacyFooters = findElements(advocacyDoc, (el) => el.name === 'footer');
	assert.equal(advocacyFooters.length, 1);
	assert.match(
		getAccessibleText(advocacyFooters[0]),
		/The community hub[\s\S]*Find your people, rides, and practical support on 3fp\.org\./
	);
	assert.equal(getAccessibleText(advocacyFooters[0]).includes('Explore the community'), false);

	const clubRendered = render(MicrositeFooter, {
		props: {
			site: {
				group: { name: 'Desert Gravel Collective', slug: 'desert-gravel' },
				siteConfig: { site_title: 'Desert Gravel Collective', footer_blurb: '' }
			}
		}
	});
	const clubDoc = parseDocument(clubRendered.body);
	const clubFooters = findElements(clubDoc, (el) => el.name === 'footer');
	assert.equal(clubFooters.length, 1);
	assert.equal(
		findElements(clubDoc, (el) => Boolean(el.attribs?.class?.includes('footer-claim-bridge')))
			.length,
		1
	);
	assert.match(
		getAccessibleText(clubFooters[0]),
		/Desert Gravel Collective is part of the 3fp\.org community\.\s*View directory profile\s*Claim this group/
	);

	const claimedClubRendered = render(MicrositeFooter, {
		props: {
			site: {
				group: { name: 'Desert Gravel Collective', slug: 'desert-gravel' },
				siteConfig: { site_title: 'Desert Gravel Collective', footer_blurb: '' },
				trust: { isClaimed: true, ownerCount: 1 }
			}
		}
	});
	const claimedClubDoc = parseDocument(claimedClubRendered.body);
	const claimedClubFooters = findElements(claimedClubDoc, (el) => el.name === 'footer');
	assert.equal(claimedClubFooters.length, 1);
	assert.equal(
		findElements(claimedClubDoc, (el) =>
			Boolean(el.attribs?.class?.includes('footer-community-bridge'))
		).length,
		0
	);
	assert.match(
		getAccessibleText(claimedClubFooters[0]),
		/Desert Gravel Collective is part of the 3fp\.org community\.\s*View directory profile/
	);

	const micrositeLayoutMarkup = stripNonMarkupBlocks(
		fs.readFileSync(path.join(repoRoot, 'src/routes/[siteSlug]/+layout.svelte'), 'utf8')
	);
	assert.match(micrositeLayoutMarkup, /<\/main>\s*<MicrositeFooter\s+\{site\}\s*\/>/);

	for (const micrositeRoute of [
		'src/routes/[siteSlug]/+page.svelte',
		'src/routes/[siteSlug]/[pageSlug]/+page.svelte',
		'src/routes/[siteSlug]/updates/+page.svelte',
		'src/routes/[siteSlug]/join/+page.svelte',
		'src/routes/[siteSlug]/gallery/+page.svelte',
		'src/routes/[siteSlug]/assets/+page.svelte'
	]) {
		const routeMarkup = stripNonMarkupBlocks(
			fs.readFileSync(path.join(repoRoot, micrositeRoute), 'utf8')
		);
		assert.equal(
			extractOpeningTags(routeMarkup, 'footer').length,
			0,
			`expected ${micrositeRoute} to rely on hoisted MicrositeFooter outside <main>`
		);
	}
});

test('All <aside> and <nav> landmarks across routes and components expose non-empty accessible names and resolve static ariaLabelledby targets', () => {
	const svelteFiles = [
		...collectSvelteFiles(path.join(repoRoot, 'src/routes')),
		...collectSvelteFiles(path.join(repoRoot, 'src/lib/components'))
	];

	const primitiveDefinitions = new Set([
		path.join(repoRoot, 'src/lib/components/ui/LandmarkAside.svelte'),
		path.join(repoRoot, 'src/lib/components/ui/BreadcrumbNav.svelte'),
		path.join(repoRoot, 'src/lib/components/ui/SecondarySectionNav.svelte')
	]);

	let landmarkAsideUsages = 0;
	let breadcrumbNavUsages = 0;

	for (const filePath of svelteFiles) {
		const relPath = path.relative(repoRoot, filePath);
		const rawSource = fs.readFileSync(filePath, 'utf8');
		const markup = stripNonMarkupBlocks(rawSource);

		if (!primitiveDefinitions.has(filePath)) {
			for (const tag of extractOpeningTags(markup, 'aside')) {
				assert.match(
					tag,
					/\baria-(label|labelledby)\s*=\s*(?:"[^"\s][^"]*"|'[^'\s][^']*'|`[^`]+`|\{[^}]+\})/,
					`unlabeled <aside> in ${relPath}: ${tag}`
				);
			}

			for (const tag of extractOpeningTags(markup, 'nav')) {
				assert.match(
					tag,
					/\baria-(label|labelledby)\s*=\s*(?:"[^"\s][^"]*"|'[^'\s][^']*'|`[^`]+`|\{[^}]+\})/,
					`unlabeled <nav> in ${relPath}: ${tag}`
				);
			}
		}

		for (const tag of extractOpeningTags(markup, 'LandmarkAside')) {
			landmarkAsideUsages += 1;
			assert.match(
				tag,
				/\b(ariaLabel|ariaLabelledby)\s*=\s*(?:"[^"\s][^"]*"|'[^'\s][^']*'|`[^`]+`|\{[^}]+\})/,
				`LandmarkAside missing ariaLabel/ariaLabelledby in ${relPath}: ${tag}`
			);

			const staticLabelMatch = tag.match(/\bariaLabel\s*=\s*"([^"]*)"/);
			if (staticLabelMatch) {
				assert.doesNotMatch(
					staticLabelMatch[1],
					/\b(sidebar|navigation|complementary)\b/i,
					`LandmarkAside ariaLabel should omit role words in ${relPath}: "${staticLabelMatch[1]}"`
				);
			}

			const staticLabelledbyMatch = tag.match(/\bariaLabelledby\s*=\s*"([^"]*)"/);
			if (staticLabelledbyMatch) {
				const ids = staticLabelledbyMatch[1].trim().split(/\s+/).filter(Boolean);
				assert.ok(ids.length > 0, `empty ariaLabelledby in ${relPath}`);
				for (const id of ids) {
					const escapedId = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
					assert.match(
						markup,
						new RegExp(`\\b(?:id|titleId)\\s*=\\s*["']${escapedId}["']`),
						`LandmarkAside ariaLabelledby target "${id}" not found in ${relPath}`
					);
				}
			}
		}

		for (const tag of extractOpeningTags(markup, 'BreadcrumbNav')) {
			breadcrumbNavUsages += 1;
			const staticLabelMatch = tag.match(/\bariaLabel\s*=\s*"([^"]*)"/);
			if (staticLabelMatch) {
				assert.ok(
					staticLabelMatch[1].trim().length > 0,
					`blank BreadcrumbNav ariaLabel in ${relPath}`
				);
				assert.doesNotMatch(
					staticLabelMatch[1],
					/\b(sidebar|navigation|complementary)\b/i,
					`BreadcrumbNav ariaLabel should omit role words in ${relPath}: "${staticLabelMatch[1]}"`
				);
			}
		}
	}

	assert.ok(
		landmarkAsideUsages >= 11,
		`expected >= 11 LandmarkAside adoptions, saw ${landmarkAsideUsages}`
	);
	assert.ok(
		breadcrumbNavUsages >= 4,
		`expected >= 4 BreadcrumbNav adoptions, saw ${breadcrumbNavUsages}`
	);

	// Verify /learn/[slug] mobile TOC, desktop TOC, and desktop aside have distinct accessible names.
	const learnArticleMarkup = stripNonMarkupBlocks(
		fs.readFileSync(path.join(repoRoot, 'src/routes/learn/[slug]/+page.svelte'), 'utf8')
	);
	assert.match(learnArticleMarkup, /<nav\s+aria-labelledby="learn-mobile-toc-title"/);
	assert.match(
		learnArticleMarkup,
		/<nav\s+class="toc-sidebar-nav"\s+aria-label="Table of contents">/
	);
	assert.match(
		learnArticleMarkup,
		/<LandmarkAside\s+class="hidden xl:block"\s+ariaLabelledby="learn-toc-heading">/
	);

	// Verify microsite desktop <nav aria-label="Primary"> and mobile <BreadcrumbNav ariaLabel="Primary">
	// stay viewport-exclusive and pair distinctly with <nav aria-label="Updates archive pages">.
	const micrositeLayoutMarkup = stripNonMarkupBlocks(
		fs.readFileSync(path.join(repoRoot, 'src/routes/[siteSlug]/+layout.svelte'), 'utf8')
	);
	assert.match(
		micrositeLayoutMarkup,
		/<nav\s+aria-label="Primary"\s+class="hidden min-w-0[^"]*\blg:flex\b/
	);
	assert.doesNotMatch(micrositeLayoutMarkup, /<div\b[^>]*class="[^"]*\bmicrosite-mobile-menu\b/);
	assert.match(
		micrositeLayoutMarkup,
		/<div\b[^>]*\sclass="mx-auto max-w-7xl px-4 pb-4 lg:hidden"[^>]*>\s*<BreadcrumbNav\b[^>]*\sariaLabel="Primary"[^>]*\sclass="microsite-mobile-menu space-y-1 rounded-2xl p-2\.5"/
	);
	const micrositeUpdatesMarkup = stripNonMarkupBlocks(
		fs.readFileSync(path.join(repoRoot, 'src/routes/[siteSlug]/updates/+page.svelte'), 'utf8')
	);
	const archiveViewMarkup = stripNonMarkupBlocks(
		fs.readFileSync(
			path.join(repoRoot, 'src/lib/components/groups/GroupNewsArchiveView.svelte'),
			'utf8'
		)
	);
	assert.match(micrositeUpdatesMarkup, /<GroupNewsArchiveView[\s\S]*?\bvariant="microsite"/);
	assert.match(archiveViewMarkup, /<nav[\s\S]*?\baria-label="Updates archive pages"/);

	// Verify /groups pagination renders <nav aria-label="Group pages"> distinctly alongside root <nav aria-label="Primary">.
	const groupsPageMarkup = stripNonMarkupBlocks(
		fs.readFileSync(path.join(repoRoot, 'src/routes/groups/+page.svelte'), 'utf8')
	);
	const groupsNavTags = extractOpeningTags(groupsPageMarkup, 'nav');
	assert.equal(groupsNavTags.length, 1);
	assert.match(groupsNavTags[0], /\baria-label="Group pages"/);
	assert.doesNotMatch(groupsNavTags[0], /\b(?:navigation|sidebar)\b/i);
	assert.match(groupsPageMarkup, /\baria-current="page"/);

	// Verify /ride/widget/frame places toolbar, legend, and filters inside <header> before a single <main id="main-content">.
	const widgetFrameMarkup = stripNonMarkupBlocks(
		fs.readFileSync(path.join(repoRoot, 'src/routes/ride/widget/frame/+page.svelte'), 'utf8')
	);
	const widgetMainTags = extractOpeningTags(widgetFrameMarkup, 'main');
	assert.equal(widgetMainTags.length, 1);
	assert.match(
		widgetMainTags[0],
		/<main\s+id="main-content"\s+tabindex=\{-1\}\s+class="widget-body">/
	);
	const headerEndIdx = widgetFrameMarkup.indexOf('</header>');
	const mainStartIdx = widgetFrameMarkup.indexOf('<main');
	assert.ok(headerEndIdx > 0 && mainStartIdx > headerEndIdx, 'expected <header> before <main>');
	assert.ok(
		widgetFrameMarkup.indexOf('class="widget-header"') < headerEndIdx &&
			widgetFrameMarkup.indexOf('class="legend"') < headerEndIdx &&
			widgetFrameMarkup.indexOf('class="widget-filters"') < headerEndIdx,
		'expected .widget-header, .legend, and .widget-filters inside <header>'
	);
});
