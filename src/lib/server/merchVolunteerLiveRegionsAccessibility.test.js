import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DomUtils, parseDocument } from 'htmlparser2';
import { createRawSnippet } from 'svelte';
import { compile, compileModule, parse } from 'svelte/compiler';
import { render } from 'svelte/server';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

const TARGET_FILES = [
	'src/routes/merch/+page.svelte',
	'src/routes/merch/checkout/+page.svelte',
	'src/lib/components/admin/AdminNotice.svelte',
	'src/routes/merch/manage/+page.svelte',
	'src/routes/volunteer/[slug]/+page.svelte',
	'src/lib/components/volunteer/VolunteerEventForm.svelte',
	'src/lib/components/volunteer/manage/SignupManagement.svelte'
];

const VIRTUAL_MODULES = new Map([
	[
		'$app/state',
		"export const page = { url: new URL('https://3fp.org/'), data: {}, state: {} }; export const navigating = { to: null };"
	],
	['$app/env', 'export const browser = false; export const dev = false;'],
	[
		'$app/environment',
		'export const browser = false; export const dev = false; export const building = false;'
	],
	[
		'$app/env/public',
		"export const PUBLIC_GOOGLE_MAPS_API_KEY = ''; export const PUBLIC_STRIPE_PUBLISHABLE_KEY = ''; export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co'; export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder'; export const PUBLIC_TURNSTILE_SITE_KEY = ''; export const PUBLIC_URL_BASE = 'https://3fp.org';"
	],
	[
		'$app/navigation',
		'export const afterNavigate = () => {}; export const beforeNavigate = () => {}; export const goto = async () => {}; export const invalidate = async () => {}; export const invalidateAll = async () => {}; export const refreshAll = async () => {}; export const pushState = () => {}; export const replaceState = () => {};'
	],
	['$app/forms', 'export const enhance = () => ({ destroy() {} });'],
	['$env/dynamic/public', 'export const env = {};']
]);

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (VIRTUAL_MODULES.has(specifier)) {
			return {
				url: `virtual:merch-volunteer-live-regions:${specifier}`,
				shortCircuit: true
			};
		}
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
		if (url.startsWith('virtual:merch-volunteer-live-regions:')) {
			const key = url.slice('virtual:merch-volunteer-live-regions:'.length);
			return {
				format: 'module',
				shortCircuit: true,
				source: VIRTUAL_MODULES.get(key) ?? 'export {};'
			};
		}
		if (url.endsWith('.svelte') && url.startsWith('file://')) {
			const filename = fileURLToPath(url);
			const source = fs.readFileSync(filename, 'utf8');
			const compiled = compile(source, { generate: 'server', filename });
			return { format: 'module', shortCircuit: true, source: compiled.js.code };
		}
		if (url.endsWith('.svelte.js') && url.startsWith('file://')) {
			const filename = fileURLToPath(url);
			const source = fs.readFileSync(filename, 'utf8');
			const compiled = compileModule(source, { generate: 'server', filename });
			return { format: 'module', shortCircuit: true, source: compiled.js.code };
		}
		return nextLoad(url, context);
	}
});

const { default: AdminNotice } = await import('../components/admin/AdminNotice.svelte');
const { default: VolunteerEventForm } =
	await import('../components/volunteer/VolunteerEventForm.svelte');
const { default: SignupManagement } =
	await import('../components/volunteer/manage/SignupManagement.svelte');

/**
 * @param {any} node
 * @param {(n: any) => void} visitor
 */
function walkAst(node, visitor) {
	if (!node || typeof node !== 'object') return;
	visitor(node);
	for (const key of Object.keys(node)) {
		if (key === 'loc' || key === 'start' || key === 'end' || key === 'metadata') continue;
		const value = node[key];
		if (Array.isArray(value)) {
			for (const item of value) {
				walkAst(item, visitor);
			}
		} else if (value && typeof value === 'object' && typeof value.type === 'string') {
			walkAst(value, visitor);
		}
	}
}

/**
 * @param {any} elementNode
 * @param {string} attrName
 * @returns {string | null}
 */
function getStaticAttributeValue(elementNode, attrName) {
	if (!Array.isArray(elementNode?.attributes)) return null;
	const attr = elementNode.attributes.find(
		(/** @type {any} */ candidate) => candidate.type === 'Attribute' && candidate.name === attrName
	);
	if (!attr) return null;
	if (Array.isArray(attr.value)) {
		if (attr.value.length === 1 && attr.value[0].type === 'Text') {
			return attr.value[0].data;
		}
		return attr.value
			.map((/** @type {any} */ part) => (part.type === 'Text' ? part.data : ''))
			.join('');
	}
	return null;
}

/**
 * @param {any} elementNode
 * @param {string} attrName
 * @returns {boolean}
 */
function hasDynamicRoleAttribute(elementNode, attrName) {
	if (!Array.isArray(elementNode?.attributes)) return false;
	const attr = elementNode.attributes.find(
		(/** @type {any} */ candidate) => candidate.type === 'Attribute' && candidate.name === attrName
	);
	if (!attr) return false;
	if (attr.value && !Array.isArray(attr.value) && attr.value.type === 'ExpressionTag') {
		return true;
	}
	return (
		Array.isArray(attr.value) &&
		attr.value.some((/** @type {any} */ part) => part.type === 'ExpressionTag')
	);
}

/**
 * @param {any} elementNode
 * @returns {boolean}
 */
function isLiveRegionElement(elementNode) {
	if (elementNode?.type !== 'RegularElement') return false;
	const staticRole = getStaticAttributeValue(elementNode, 'role');
	if (staticRole === 'status' || staticRole === 'alert') return true;
	return hasDynamicRoleAttribute(elementNode, 'role');
}

/**
 * @param {string} relPath
 */
function readRepoFile(relPath) {
	return fs.readFileSync(path.join(repoRoot, relPath), 'utf8');
}

/**
 * @param {any} doc
 * @param {(node: any) => boolean} predicate
 */
function findTags(doc, predicate) {
	return DomUtils.findAll((node) => node.type === 'tag' && predicate(node), doc.children);
}

/**
 * @param {any} node
 */
function getText(node) {
	return DomUtils.textContent(node).replace(/\s+/g, ' ').trim();
}

/**
 * @param {any} doc
 * @param {string} label
 */
function assertCleanRenderedLiveRegions(doc, label) {
	const liveRegions = findTags(
		doc,
		(el) => el.attribs?.role === 'status' || el.attribs?.role === 'alert'
	);
	for (const region of liveRegions) {
		const interactiveDescendants = DomUtils.findAll(
			(node) => node.type === 'tag' && (node.name === 'a' || node.name === 'button'),
			region.children || []
		);
		assert.equal(
			interactiveDescendants.length,
			0,
			`Expected no <a> or <button> inside [role="${region.attribs.role}"] in ${label}`
		);

		const nestedLiveRegions = DomUtils.findAll(
			(node) =>
				node.type === 'tag' && (node.attribs?.role === 'status' || node.attribs?.role === 'alert'),
			region.children || []
		);
		assert.equal(
			nestedLiveRegions.length,
			0,
			`Expected no nested live region inside [role="${region.attribs.role}"] in ${label}`
		);
	}
}

test('all seven merch and volunteer Svelte files keep interactive controls out of role="status" and role="alert" elements', () => {
	for (const relPath of TARGET_FILES) {
		const source = readRepoFile(relPath);
		const ast = parse(source, { modern: true });

		/** @type {any[]} */
		const liveRegions = [];
		walkAst(ast.fragment, (node) => {
			if (isLiveRegionElement(node)) {
				liveRegions.push(node);
			}
		});

		assert.ok(
			liveRegions.length > 0 || relPath === 'src/routes/merch/manage/+page.svelte',
			`Expected live region elements in ${relPath}`
		);

		for (const region of liveRegions) {
			/** @type {string[]} */
			const violations = [];
			walkAst(region.fragment, (descendant) => {
				if (
					descendant.type === 'RegularElement' &&
					(descendant.name === 'a' || descendant.name === 'button')
				) {
					violations.push(`<${descendant.name}>`);
				}
				if (descendant.type === 'Component' && descendant.name === 'ManageActionButton') {
					violations.push(`<${descendant.name}>`);
				}
				if (isLiveRegionElement(descendant)) {
					violations.push(`nested live region <${descendant.name}>`);
				}
			});

			assert.deepEqual(
				violations,
				[],
				`Found interactive or nested live-region descendants inside <${region.name} role="..."> in ${relPath}: ${violations.join(', ')}`
			);
		}
	}
});

test('merch storefront, checkout, manage, and volunteer templates scope their specific live regions accurately', () => {
	// 1. src/routes/merch/+page.svelte: Print fulfillment status section
	const merchAst = parse(readRepoFile('src/routes/merch/+page.svelte'), { modern: true });
	/** @type {any[]} */
	const printFulfillmentSections = [];
	walkAst(merchAst.fragment, (node) => {
		if (
			node.type === 'RegularElement' &&
			node.name === 'section' &&
			getStaticAttributeValue(node, 'aria-label') === 'Print fulfillment status'
		) {
			printFulfillmentSections.push(node);
		}
	});
	assert.equal(printFulfillmentSections.length, 1, 'Expected Print fulfillment status section');
	assert.equal(
		getStaticAttributeValue(printFulfillmentSections[0], 'role'),
		null,
		'Expected Print fulfillment status <section> not to carry role="status"'
	);
	let merchSectionStatusCount = 0;
	let merchDonateLinkCount = 0;
	walkAst(printFulfillmentSections[0].fragment, (node) => {
		if (
			node.type === 'RegularElement' &&
			node.name === 'div' &&
			getStaticAttributeValue(node, 'role') === 'status'
		) {
			merchSectionStatusCount += 1;
		}
		if (
			node.type === 'RegularElement' &&
			node.name === 'a' &&
			getStaticAttributeValue(node, 'href') === '/donate'
		) {
			merchDonateLinkCount += 1;
		}
	});
	assert.equal(merchSectionStatusCount, 1, 'Expected inner role="status" div in merch banner');
	assert.equal(merchDonateLinkCount, 1, 'Expected Donate link inside Print fulfillment section');

	// 2. src/routes/merch/checkout/+page.svelte: both quoteError spans have role="alert"
	const checkoutSource = readRepoFile('src/routes/merch/checkout/+page.svelte');
	const quoteErrorAlertSpans = checkoutSource.match(
		/<span class="min-w-0 flex-1" role="alert">\{quoteError\}<\/span>/g
	);
	assert.equal(
		quoteErrorAlertSpans?.length ?? 0,
		2,
		'Expected both mobile and order-summary quoteError spans to carry role="alert"'
	);

	// 3. src/routes/merch/manage/+page.svelte: Printful Reconnection Required uses AdminNotice actions snippet
	const merchManageAst = parse(readRepoFile('src/routes/merch/manage/+page.svelte'), {
		modern: true
	});
	/** @type {any[]} */
	const reconnectNotices = [];
	walkAst(merchManageAst.fragment, (node) => {
		if (
			node.type === 'Component' &&
			node.name === 'AdminNotice' &&
			getStaticAttributeValue(node, 'title') === 'Printful Reconnection Required'
		) {
			reconnectNotices.push(node);
		}
	});
	assert.equal(reconnectNotices.length, 1, 'Expected Printful Reconnection Required AdminNotice');
	/** @type {any[]} */
	const actionsSnippets = [];
	walkAst(reconnectNotices[0].fragment, (node) => {
		if (node.type === 'SnippetBlock' && node.expression?.name === 'actions') {
			actionsSnippets.push(node);
		}
	});
	assert.equal(
		actionsSnippets.length,
		1,
		'Expected Printful Reconnection Required AdminNotice to define {#snippet actions()}'
	);
	let reconnectLinkInActions = false;
	walkAst(actionsSnippets[0].body, (node) => {
		if (
			node.type === 'RegularElement' &&
			node.name === 'a' &&
			getStaticAttributeValue(node, 'href') === '/api/merch/partners/printful/start?recipient=main'
		) {
			reconnectLinkInActions = true;
		}
	});
	assert.equal(
		reconnectLinkInActions,
		true,
		'Expected Reconnect Printful link inside AdminNotice actions snippet'
	);

	// 4. src/routes/volunteer/[slug]/+page.svelte: Draft sponsorship preview + bulkSubmit.emailWarning
	const volunteerSlugSource = readRepoFile('src/routes/volunteer/[slug]/+page.svelte');
	const volunteerSlugAst = parse(volunteerSlugSource, { modern: true });
	/** @type {any[]} */
	const previewSections = [];
	walkAst(volunteerSlugAst.fragment, (node) => {
		if (
			node.type === 'RegularElement' &&
			node.name === 'section' &&
			getStaticAttributeValue(node, 'aria-label') === 'Draft sponsorship preview'
		) {
			previewSections.push(node);
		}
	});
	assert.equal(previewSections.length, 1, 'Expected Draft sponsorship preview section');
	assert.equal(
		getStaticAttributeValue(previewSections[0], 'role'),
		null,
		'Expected Draft sponsorship preview <section> not to carry role="status"'
	);
	assert.match(
		volunteerSlugSource,
		/<p class="m-0" role="status">\{bulkSubmit\.emailWarning\}<\/p>/,
		'Expected bulkSubmit.emailWarning to be wrapped in its own role="status" text element'
	);
});

test('AdminNotice.svelte renders actions outside its live region and preserves layout when actions is omitted', () => {
	const messageSnippet = createRawSnippet(() => ({
		render: () => '<span>Printful authorization has expired.</span>'
	}));
	const actionsSnippet = createRawSnippet(() => ({
		render: () =>
			'<a href="/api/merch/partners/printful/start?recipient=main">Reconnect Printful</a>'
	}));

	/** @type {Array<{ tone: string, expectedRole: string }>} */
	const toneCases = [
		{ tone: 'error', expectedRole: 'alert' },
		{ tone: 'warning', expectedRole: 'status' },
		{ tone: 'success', expectedRole: 'status' }
	];

	for (const { tone, expectedRole } of toneCases) {
		const { body } = render(AdminNotice, {
			props: {
				tone,
				title: 'Printful Reconnection Required',
				children: messageSnippet,
				actions: actionsSnippet
			}
		});
		const doc = parseDocument(body);
		assertCleanRenderedLiveRegions(doc, `AdminNotice(tone=${tone}, with actions)`);

		const liveRegions = findTags(doc, (el) => el.attribs?.role === expectedRole);
		assert.equal(
			liveRegions.length,
			1,
			`Expected one [role="${expectedRole}"] inside AdminNotice(tone=${tone})`
		);
		assert.match(getText(liveRegions[0]), /Printful Reconnection Required/);
		assert.match(getText(liveRegions[0]), /Printful authorization has expired\./);

		const links = findTags(
			doc,
			(el) => el.name === 'a' && getText(el).includes('Reconnect Printful')
		);
		assert.equal(links.length, 1, 'Expected Reconnect Printful link rendered outside live region');
	}

	// Verify callers that omit `actions` continue to work identically
	const { body: plainBody } = render(AdminNotice, {
		props: {
			tone: 'warning',
			title: 'Data Warning',
			children: messageSnippet
		}
	});
	const plainDoc = parseDocument(plainBody);
	assertCleanRenderedLiveRegions(plainDoc, 'AdminNotice(without actions)');
	const statusRegions = findTags(plainDoc, (el) => el.attribs?.role === 'status');
	assert.equal(statusRegions.length, 1, 'Expected role="status" when actions is omitted');
	assert.match(getText(statusRegions[0]), /Data Warning/);
	assert.equal(
		findTags(plainDoc, (el) => el.name === 'a' || el.name === 'button').length,
		0,
		'Expected no interactive elements when actions is omitted'
	);
});

test('VolunteerEventForm.svelte scopes sponsorshipWarning role="alert" away from Retry sponsorship request button', () => {
	for (const sponsorshipRetrying of [false, true]) {
		const { body } = render(VolunteerEventForm, {
			props: {
				eventDetails: {
					title: 'Bike Lane Cleanup',
					summary: '',
					description: '',
					eventTypeSlug: '',
					status: 'draft',
					timezone: 'America/Phoenix',
					eventStart: '',
					eventEnd: '',
					locationName: '',
					locationAddress: '',
					contactEmail: '',
					contactPhone: '',
					maxVolunteers: ''
				},
				sponsorshipGroupId: 'group-1',
				sponsorshipWarning: 'Sponsorship endpoint timed out.',
				sponsorshipRetrying,
				onRetrySponsorship: () => {}
			}
		});
		const doc = parseDocument(body);
		assertCleanRenderedLiveRegions(
			doc,
			`VolunteerEventForm(sponsorshipRetrying=${sponsorshipRetrying})`
		);

		const alertRegions = findTags(
			doc,
			(el) =>
				el.attribs?.role === 'alert' &&
				getText(el).includes('Event saved under personal hosting') &&
				getText(el).includes('Sponsorship endpoint timed out.')
		);
		assert.equal(
			alertRegions.length,
			1,
			'Expected text-only role="alert" container for sponsorshipWarning'
		);

		const expectedButtonText = sponsorshipRetrying ? 'Retrying…' : 'Retry sponsorship request';
		const retryButtons = findTags(
			doc,
			(el) => el.name === 'button' && getText(el).includes(expectedButtonText)
		);
		assert.equal(
			retryButtons.length,
			1,
			`Expected "${expectedButtonText}" button outside role="alert"`
		);
	}
});

test('SignupManagement.svelte scopes statusEmailFailures role="alert" to each row text container outside Retry Email and Dismiss buttons', () => {
	const { body } = render(SignupManagement, {
		props: {
			statusEmailFailures: [
				{
					id: 'fail-1',
					volunteerName: 'Alex Rider',
					volunteerEmail: 'alex@example.com',
					error: 'SMTP timeout',
					shiftLabel: 'Morning Check-in',
					retrying: false
				},
				{
					id: 'fail-2',
					volunteerName: 'Sam Cyclist',
					volunteerEmail: 'sam@example.com',
					error: 'Mailbox unavailable',
					shiftLabel: 'Afternoon Marshal',
					retrying: true
				}
			],
			onRetryStatusEmail: () => {},
			onDismissStatusEmail: () => {}
		}
	});
	const doc = parseDocument(body);
	assertCleanRenderedLiveRegions(doc, 'SignupManagement(statusEmailFailures)');

	const alertRows = findTags(
		doc,
		(el) =>
			el.name === 'div' &&
			el.attribs?.role === 'alert' &&
			getText(el).includes('Status saved, but email to')
	);
	assert.equal(alertRows.length, 2, 'Expected one text-only role="alert" div per failure row');
	assert.match(getText(alertRows[0]), /Alex Rider/);
	assert.match(getText(alertRows[1]), /Sam Cyclist/);

	const retryButtons = findTags(
		doc,
		(el) => el.name === 'button' && getText(el).includes('Retry status email to')
	);
	const dismissButtons = findTags(
		doc,
		(el) =>
			el.name === 'button' &&
			getText(el).includes('Dismiss') &&
			getText(el).includes('email failure for')
	);
	assert.equal(retryButtons.length, 2, 'Expected Retry Email buttons outside role="alert"');
	assert.equal(dismissButtons.length, 2, 'Expected Dismiss buttons outside role="alert"');
});
