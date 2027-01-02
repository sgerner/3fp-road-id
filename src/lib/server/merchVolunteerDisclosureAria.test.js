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
 * Finds opening tags matching `<tagName ...>` (including self-closing Svelte
 * components) where the element body or opening tag matches `predicate`.
 * Handles nested `{...}` expressions containing `>` inside attributes.
 *
 * @param {string} source
 * @param {string} tagName
 */
function findElements(source, tagName) {
	const results = [];
	const openToken = `<${tagName}`;
	const closeToken = `</${tagName}>`;
	let cursor = 0;

	while (cursor < source.length) {
		const start = source.indexOf(openToken, cursor);
		if (start === -1) break;

		const nextChar = source[start + openToken.length];
		if (!nextChar || !/[\s>/]/.test(nextChar)) {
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

		const openingTag = source.slice(start, openEnd + 1);
		const isSelfClosing = openingTag.endsWith('/>');
		if (isSelfClosing) {
			results.push({ openingTag, body: '', start, end: openEnd + 1 });
			cursor = openEnd + 1;
			continue;
		}

		const closeStart = source.indexOf(closeToken, openEnd + 1);
		if (closeStart === -1) break;

		const body = source.slice(openEnd + 1, closeStart);
		results.push({ openingTag, body, start, end: closeStart + closeToken.length });
		cursor = openEnd + 1;
	}

	return results;
}

/**
 * Extracts a quoted or `{...}` attribute value expression from an opening tag.
 *
 * @param {string} openingTag
 * @param {string} attrName
 */
function getAttrValue(openingTag, attrName) {
	const escaped = attrName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const match = openingTag.match(new RegExp(`\\b${escaped}=(?:"([^"]*)"|\\{([^}]+)\\})`));
	if (!match) return null;
	return (match[1] ?? match[2] ?? '').trim();
}

test('merch settings accordions bind aria-expanded, aria-controls, and matching panel ids', () => {
	const source = readRepoFile('src/routes/merch/manage/+page.svelte');
	const buttons = findElements(source, 'button');

	const expectedAccordions = [
		{
			label: '01 Printful',
			expandedExpr: 'settingsPrintfulOpen',
			panelId: 'settings-printful-panel'
		},
		{
			label: '02 Sales Tax Settings',
			expandedExpr: 'settingsTaxOpen',
			panelId: 'settings-tax-panel'
		},
		{
			label: '03 Fulfillment Methods',
			expandedExpr: 'settingsFulfillmentOpen',
			panelId: 'settings-fulfillment-panel'
		}
	];

	for (const { label, expandedExpr, panelId } of expectedAccordions) {
		const matchingButtons = buttons.filter((btn) => btn.body.includes(label));
		assert.equal(matchingButtons.length, 1, `Expected one toggle button for ${label}`);

		const tag = matchingButtons[0].openingTag;
		assert.equal(
			getAttrValue(tag, 'aria-expanded'),
			expandedExpr,
			`${label} toggle must bind aria-expanded={${expandedExpr}}`
		);
		assert.equal(
			getAttrValue(tag, 'aria-controls')?.replace(/\s+/g, ' '),
			`${expandedExpr} ? '${panelId}' : undefined`,
			`${label} toggle must conditionally bind aria-controls={${expandedExpr} ? '${panelId}' : undefined}`
		);

		const panelPattern = new RegExp(
			`\\{#if ${expandedExpr}\\}\\s*<div\\b[^>]*\\bid="${panelId}"`,
			'm'
		);
		assert.match(
			source,
			panelPattern,
			`${label} expanded panel <div> must declare id="${panelId}"`
		);
	}
});

test('Email Studio setup toggles bind conditional aria-controls and matching panel ids', () => {
	const source = readRepoFile('src/routes/groups/[slug]/manage/email/+page.svelte');
	const buttons = findElements(source, 'button');

	const expectedToggles = [
		{ label: 'Template:', panelKey: 'template', panelId: 'email-setup-panel-template' },
		{ label: 'Audience:', panelKey: 'audience', panelId: 'email-setup-panel-audience' },
		{ label: 'From:', panelKey: 'sender', panelId: 'email-setup-panel-sender' },
		{ label: 'Colors:', panelKey: 'colors', panelId: 'email-setup-panel-colors' }
	];

	for (const { label, panelKey, panelId } of expectedToggles) {
		const matchingButtons = buttons.filter(
			(btn) =>
				btn.body.includes(label) && btn.openingTag.includes(`toggleSetupPanel('${panelKey}')`)
		);
		assert.equal(matchingButtons.length, 1, `Expected one setup toggle button for ${label}`);

		const tag = matchingButtons[0].openingTag;
		const expandedExpr = `openSetupPanel === '${panelKey}'`;
		assert.equal(
			getAttrValue(tag, 'aria-expanded')?.replace(/\s+/g, ' '),
			expandedExpr,
			`${label} toggle must bind aria-expanded={${expandedExpr}}`
		);
		assert.equal(
			getAttrValue(tag, 'aria-controls')?.replace(/\s+/g, ' '),
			`${expandedExpr} ? '${panelId}' : undefined`,
			`${label} toggle must conditionally bind aria-controls`
		);

		const panelPattern = new RegExp(
			`\\{#if openSetupPanel === '${panelKey}'\\}\\s*<div\\b[^>]*\\bid="${panelId}"`,
			'm'
		);
		assert.match(
			source,
			panelPattern,
			`${label} expanded panel <div> must declare id="${panelId}"`
		);
	}
});

test('Learn article Version history toggle binds conditional aria-controls and matching panel id', () => {
	const source = readRepoFile('src/routes/learn/[slug]/+page.svelte');
	const buttons = findElements(source, 'button').filter((btn) =>
		btn.body.includes('Version history')
	);
	assert.equal(buttons.length, 1, 'Expected one Version history toggle button');

	const tag = buttons[0].openingTag;
	assert.equal(
		getAttrValue(tag, 'aria-expanded'),
		'showVersionHistory',
		'Version history toggle must bind aria-expanded={showVersionHistory}'
	);
	assert.equal(
		getAttrValue(tag, 'aria-controls')?.replace(/\s+/g, ' '),
		"showVersionHistory ? 'learn-version-history' : undefined",
		'Version history toggle must conditionally bind aria-controls'
	);
	assert.match(
		source,
		/\{#if showVersionHistory\}\s*<div\b[^>]*\bid="learn-version-history"/m,
		'Version history expanded panel <div> must declare id="learn-version-history"'
	);
});

test('RolesStep advanced role settings toggle binds aria-controls and matching panel id keyed by opportunity.id', () => {
	const source = readRepoFile('src/lib/components/volunteer/RolesStep.svelte');
	const buttons = findElements(source, 'button').filter((btn) =>
		btn.body.includes('Show advanced role settings')
	);
	assert.equal(buttons.length, 1, 'Expected one advanced role settings toggle button');

	const tag = buttons[0].openingTag;
	assert.equal(
		getAttrValue(tag, 'aria-expanded'),
		'Boolean(expandedSettings[opportunity.id])',
		'Advanced role settings toggle must bind aria-expanded'
	);

	const controlsExpr = getAttrValue(tag, 'aria-controls');
	assert.ok(controlsExpr, 'Advanced role settings toggle must bind aria-controls');
	assert.ok(
		controlsExpr.includes('opportunity.id'),
		'Advanced role settings aria-controls must be keyed by opportunity.id'
	);

	const escapedExpr = controlsExpr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	assert.match(
		source,
		new RegExp(
			`\\{#if expandedSettings\\[opportunity\\.id\\]\\}\\s*<div\\b[^>]*\\bid=\\{${escapedExpr}\\}`
		),
		'Advanced role settings panel <div> must declare matching id keyed by opportunity.id'
	);
});

test('EventSummary mobile Details toggle uses $props.id() for aria-controls and matching panel id', () => {
	const source = readRepoFile('src/lib/components/volunteer/manage/EventSummary.svelte');
	assert.match(
		source,
		/\$props\.id\(\)/,
		'EventSummary must generate an instance-scoped ID with $props.id()'
	);

	const buttons = findElements(source, 'button').filter((btn) =>
		btn.body.includes('<span>Details</span>')
	);
	assert.equal(buttons.length, 1, 'Expected one mobile Details toggle button');

	const tag = buttons[0].openingTag;
	assert.equal(
		getAttrValue(tag, 'aria-expanded'),
		'detailsExpanded',
		'Details toggle must bind aria-expanded={detailsExpanded}'
	);

	const controlsExpr = getAttrValue(tag, 'aria-controls');
	assert.ok(controlsExpr, 'Details toggle must bind aria-controls');

	const escapedExpr = controlsExpr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	assert.match(
		source,
		new RegExp(`\\{#if detailsExpanded\\}\\s*<div\\b[^>]*\\bid=\\{${escapedExpr}\\}`),
		'Mobile details panel <div> must declare matching id'
	);
});

test('ManageContactRow Emergency Contact toggle uses $props.id() for aria-controls and matching panel id', () => {
	const source = readRepoFile('src/lib/components/volunteer/manage/ManageContactRow.svelte');
	assert.match(
		source,
		/\$props\.id\(\)/,
		'ManageContactRow must generate an instance-scoped ID with $props.id()'
	);

	const buttons = findElements(source, 'button').filter((btn) =>
		btn.body.includes('Emergency Contact')
	);
	assert.equal(buttons.length, 1, 'Expected one Emergency Contact toggle button');

	const tag = buttons[0].openingTag;
	assert.equal(
		getAttrValue(tag, 'aria-expanded'),
		'isEmergencyOpen',
		'Emergency Contact toggle must bind aria-expanded={isEmergencyOpen}'
	);

	const controlsExpr = getAttrValue(tag, 'aria-controls');
	assert.ok(controlsExpr, 'Emergency Contact toggle must bind aria-controls');

	const escapedExpr = controlsExpr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	assert.match(
		source,
		new RegExp(`\\{#if isEmergencyOpen\\}\\s*<div\\b[^>]*\\bid=\\{${escapedExpr}\\}`),
		'Emergency Contact panel <div> must declare matching id'
	);
});

test('ManageActionButton supports optional ariaExpanded and ariaControls while keeping aria-pressed for selected', () => {
	const source = readRepoFile('src/lib/components/volunteer/manage/ManageActionButton.svelte');

	assert.match(source, /\bariaExpanded\?:\s*boolean;/, 'Props must declare optional ariaExpanded');
	assert.match(source, /\bariaControls\?:\s*string;/, 'Props must declare optional ariaControls');

	const buttons = findElements(source, 'button');
	assert.equal(buttons.length, 1, 'Expected one <button> element in ManageActionButton');
	const tag = buttons[0].openingTag;
	assert.equal(
		getAttrValue(tag, 'aria-pressed'),
		'selected',
		'Button must keep aria-pressed={selected}'
	);
	assert.equal(
		getAttrValue(tag, 'aria-expanded'),
		'ariaExpanded',
		'Button must bind aria-expanded={ariaExpanded}'
	);
	assert.equal(
		getAttrValue(tag, 'aria-controls'),
		'ariaControls',
		'Button must bind aria-controls={ariaControls}'
	);
});

test('SignupManagement Add Volunteer trigger uses ariaExpanded and ariaControls without selected and matches drawer id', () => {
	const source = readRepoFile('src/lib/components/volunteer/manage/SignupManagement.svelte');

	const actionButtons = findElements(source, 'ManageActionButton').filter((el) =>
		el.openingTag.includes('Add Volunteer')
	);
	assert.equal(actionButtons.length, 1, 'Expected one Add Volunteer ManageActionButton trigger');

	const tag = actionButtons[0].openingTag;
	assert.equal(
		getAttrValue(tag, 'ariaExpanded'),
		'addVolunteer',
		'Add Volunteer trigger must pass ariaExpanded={addVolunteer}'
	);
	assert.equal(
		getAttrValue(tag, 'selected'),
		null,
		'Add Volunteer trigger must not pass selected (which emits aria-pressed)'
	);

	const controlsExpr = getAttrValue(tag, 'ariaControls');
	assert.ok(controlsExpr, 'Add Volunteer trigger must pass ariaControls');
	assert.match(
		source,
		new RegExp(`const\\s+${controlsExpr}\\s*=\\s*\`\\$\\{uid\\}-`),
		'Add Volunteer drawer ID must be derived from uid ($props.id())'
	);

	const escapedExpr = controlsExpr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	assert.match(
		source,
		new RegExp(`\\{#if addVolunteer && !checkInMode\\}\\s*<div\\b[^>]*\\bid=\\{${escapedExpr}\\}`),
		'Add Volunteer drawer <div> must declare matching id'
	);
});
