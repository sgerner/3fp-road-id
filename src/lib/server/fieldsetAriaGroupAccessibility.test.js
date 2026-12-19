import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'svelte/compiler';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

const REMEDIATED_FILES = [
	'src/routes/merch/checkout/+page.svelte',
	'src/routes/groups/new/+page.svelte',
	'src/routes/groups/[slug]/manage/email/+page.svelte',
	'src/lib/components/volunteer/VolunteerQuestionFields.svelte',
	'src/routes/groups/[slug]/manage/accounting/+page.svelte',
	'src/lib/components/volunteer/CommunicationsStep.svelte'
];

// Pre-existing files outside this task's scope that still contain ungrouped radio/checkbox
// controls. Tracked by exact count so no new violations can be introduced anywhere in src/,
// and any remediated file prompts removing its entry here.
/** @type {Readonly<Record<string, number>>} */
const LEGACY_UNGROUPED_BASELINE = Object.freeze({
	'src/lib/components/accounting/ReconciliationWorkspace.svelte': 4,
	'src/lib/components/ride/RideEditor.svelte': 1,
	'src/lib/components/sms/SmsInlineSection.svelte': 1,
	'src/routes/admin/rides/import/+page.svelte': 1,
	'src/routes/groups/[slug]/manage/membership/+page.svelte': 4,
	'src/routes/groups/[slug]/manage/presence/+page.svelte': 6,
	'src/routes/merch/manage/+page.svelte': 1
});

/**
 * @param {string} dirPath
 * @param {string[]} [acc]
 * @returns {string[]}
 */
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

/**
 * @param {string} source
 * @param {number} offset
 * @returns {number}
 */
function getLineNumber(source, offset) {
	return source.slice(0, offset).split('\n').length;
}

/**
 * Extracts a static string value from a Svelte 5 AST Attribute node.
 * Returns `undefined` if attribute is absent, `null` if dynamic.
 *
 * @param {any} node
 * @param {string} name
 * @returns {string | null | undefined}
 */
function getStaticAttributeValue(node, name) {
	const attr = (node.attributes || []).find(
		(item) => item.type === 'Attribute' && item.name === name
	);
	if (!attr) return undefined;
	if (attr.value === true) return '';
	if (!Array.isArray(attr.value)) return null;
	let text = '';
	for (const part of attr.value) {
		if (part.type !== 'Text') return null;
		text += part.data ?? part.raw ?? '';
	}
	return text.trim();
}

/**
 * Checks whether an element has a non-empty `aria-label` or `aria-labelledby` attribute
 * (either static non-empty text or a dynamic expression).
 *
 * @param {any} node
 * @returns {boolean}
 */
function hasAriaName(node) {
	for (const attrName of ['aria-label', 'aria-labelledby']) {
		const val = getStaticAttributeValue(node, attrName);
		if (val === null) return true;
		if (typeof val === 'string' && val.length > 0) return true;
	}
	return false;
}

/**
 * Checks whether a node contains any non-whitespace text or dynamic expression.
 *
 * @param {any} node
 * @returns {boolean}
 */
function hasAccessibleContent(node) {
	if (!node || typeof node !== 'object') return false;
	if (node.type === 'Text') return Boolean((node.data ?? '').trim());
	if (node.type === 'ExpressionTag' || node.type === 'HtmlTag') return true;
	const children = node.fragment?.nodes || node.nodes || [];
	for (const child of children) {
		if (hasAccessibleContent(child)) return true;
	}
	return false;
}

/**
 * Checks whether a `<fieldset>` element exposes a programmatic name via a `<legend>`
 * direct child with content, or via `aria-label` / `aria-labelledby`.
 *
 * @param {any} fieldsetNode
 * @returns {boolean}
 */
function isNamedFieldset(fieldsetNode) {
	if (hasAriaName(fieldsetNode)) return true;
	const children = fieldsetNode.fragment?.nodes || [];
	return children.some(
		(child) =>
			child.type === 'RegularElement' && child.name === 'legend' && hasAccessibleContent(child)
	);
}

/**
 * Returns true if any ancestor is a named `<fieldset>` or a named ARIA group matching
 * the allowed roles (`radiogroup` for radios; `group` or `radiogroup` for checkboxes).
 *
 * @param {any[]} ancestors
 * @param {Set<string>} allowedRoles
 * @returns {boolean}
 */
function hasNamedGroupAncestor(ancestors, allowedRoles) {
	for (let i = ancestors.length - 1; i >= 0; i -= 1) {
		const ancestor = ancestors[i];
		if (ancestor.type !== 'RegularElement') continue;
		if (ancestor.name === 'fieldset' && isNamedFieldset(ancestor)) {
			return true;
		}
		const role = getStaticAttributeValue(ancestor, 'role');
		if (role && allowedRoles.has(role.toLowerCase()) && hasAriaName(ancestor)) {
			return true;
		}
	}
	return false;
}

/**
 * Returns true when an `{#each}` block renders a single `<label>` element as its body
 * (option-list pattern), distinguishing checkbox option lists from card/row layouts.
 *
 * @param {any} eachNode
 * @returns {boolean}
 */
function isOptionLabelEachBlock(eachNode) {
	const meaningfulNodes = (eachNode.body?.nodes || []).filter(
		(child) =>
			!(child.type === 'Text' && !(child.data ?? '').trim()) &&
			child.type !== 'ConstTag' &&
			child.type !== 'Comment'
	);
	return (
		meaningfulNodes.length === 1 &&
		meaningfulNodes[0].type === 'RegularElement' &&
		meaningfulNodes[0].name === 'label'
	);
}

/**
 * Checks whether a `<label>` element directly contains a non-switch `<input type="checkbox">`.
 *
 * @param {any} labelNode
 * @returns {boolean}
 */
function labelContainsCheckbox(labelNode) {
	const children = labelNode.fragment?.nodes || [];
	return children.some(
		(child) =>
			child.type === 'RegularElement' &&
			child.name === 'input' &&
			getStaticAttributeValue(child, 'type') === 'checkbox' &&
			getStaticAttributeValue(child, 'role') !== 'switch'
	);
}

/**
 * Parses a Svelte template with `svelte/compiler` `parse()` and reports ungrouped radio
 * inputs and multi-checkbox groups (`{#each}` option lists or sibling checkbox labels).
 *
 * @param {string} source
 * @param {string} filename
 * @returns {Array<{ file: string, line: number, kind: string, reason: string }>}
 */
function findUngroupedRadioAndCheckboxViolations(source, filename) {
	const ast = parse(source, { modern: true, filename });
	/** @type {Array<{ file: string, line: number, kind: string, reason: string }>} */
	const violations = [];
	const RADIO_ROLES = new Set(['radiogroup']);
	const CHECKBOX_ROLES = new Set(['group', 'radiogroup']);

	/**
	 * @param {any} node
	 * @param {any[]} ancestors
	 */
	function visit(node, ancestors) {
		if (!node || typeof node !== 'object') return;

		if (node.type === 'RegularElement' && node.name === 'input') {
			const inputType = getStaticAttributeValue(node, 'type');
			const role = getStaticAttributeValue(node, 'role');
			if (role !== 'switch') {
				const line = getLineNumber(source, node.start ?? 0);
				if (inputType === 'radio' && !hasNamedGroupAncestor(ancestors, RADIO_ROLES)) {
					violations.push({
						file: filename,
						line,
						kind: 'radio',
						reason:
							'<input type="radio"> must have a named <fieldset> or role="radiogroup" ancestor'
					});
				} else if (inputType === 'checkbox' && !hasNamedGroupAncestor(ancestors, CHECKBOX_ROLES)) {
					const nearestEach = [...ancestors].reverse().find((item) => item.type === 'EachBlock');
					if (nearestEach && isOptionLabelEachBlock(nearestEach)) {
						violations.push({
							file: filename,
							line,
							kind: 'each-checkbox',
							reason:
								'{#each} checkbox option list must have a named <fieldset> or role="group" ancestor'
						});
					}
				}
			}
		}

		if (node.type === 'RegularElement' && node.name !== 'fieldset') {
			const directLabels = (node.fragment?.nodes || []).filter(
				(child) => child.type === 'RegularElement' && child.name === 'label'
			);
			const checkboxLabels = directLabels.filter(labelContainsCheckbox);
			if (
				checkboxLabels.length >= 2 &&
				!hasNamedGroupAncestor([...ancestors, node], CHECKBOX_ROLES)
			) {
				violations.push({
					file: filename,
					line: getLineNumber(source, node.start ?? 0),
					kind: 'sibling-checkboxes',
					reason: `Container with ${checkboxLabels.length} sibling checkboxes must have a named <fieldset> or role="group" ancestor`
				});
			}
		}

		const nextAncestors = node.type ? [...ancestors, node] : ancestors;
		for (const key of Object.keys(node)) {
			if (key === 'loc' || key === 'start' || key === 'end') continue;
			const value = node[key];
			if (Array.isArray(value)) {
				for (const item of value) visit(item, nextAncestors);
			} else if (value && typeof value === 'object') {
				visit(value, nextAncestors);
			}
		}
	}

	visit(ast.fragment, []);
	return violations;
}

/**
 * Extracts normalized static text content from an AST node.
 *
 * @param {any} node
 * @returns {string}
 */
function extractStaticText(node) {
	if (!node || typeof node !== 'object') return '';
	if (node.type === 'Text') return node.data ?? '';
	const children = node.fragment?.nodes || node.nodes || [];
	return children.map(extractStaticText).join('').replace(/\s+/g, ' ').trim();
}

/**
 * Collects all `RegularElement` nodes matching a predicate from a parsed Svelte AST.
 *
 * @param {any} root
 * @param {(node: any) => boolean} predicate
 * @returns {any[]}
 */
function collectElements(root, predicate) {
	/** @type {any[]} */
	const matches = [];
	/** @param {any} node */
	function visit(node) {
		if (!node || typeof node !== 'object') return;
		if (node.type === 'RegularElement' && predicate(node)) {
			matches.push(node);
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
	visit(root);
	return matches;
}

test('AST guardrail flags ungrouped radio and multi-checkbox fixtures while allowing named groups and standalone checkboxes', () => {
	const ungroupedRadio = findUngroupedRadioAndCheckboxViolations(
		`<div>
			<label><input type="radio" name="speed" value="fast" /> Fast</label>
			<label><input type="radio" name="speed" value="slow" /> Slow</label>
		</div>`,
		'fixture-ungrouped-radio.svelte'
	);
	assert.equal(ungroupedRadio.length, 2);
	assert.equal(ungroupedRadio[0].kind, 'radio');
	assert.equal(ungroupedRadio[0].line, 2);

	const unnamedFieldset = findUngroupedRadioAndCheckboxViolations(
		`<fieldset>
			<label><input type="radio" name="tier" value="a" /> A</label>
		</fieldset>`,
		'fixture-unnamed-fieldset.svelte'
	);
	assert.equal(unnamedFieldset.length, 1);

	const unnamedRoleGroup = findUngroupedRadioAndCheckboxViolations(
		`<div role="radiogroup">
			<label><input type="radio" name="tier" value="a" /> A</label>
		</div>`,
		'fixture-unnamed-radiogroup.svelte'
	);
	assert.equal(unnamedRoleGroup.length, 1);

	const ungroupedEachCheckboxes = findUngroupedRadioAndCheckboxViolations(
		`<script>let options = ['A', 'B'];</script>
		<div>
			{#each options as option}
				<label><input type="checkbox" value={option} /> {option}</label>
			{/each}
		</div>`,
		'fixture-ungrouped-each-checkbox.svelte'
	);
	assert.equal(ungroupedEachCheckboxes.length, 1);
	assert.equal(ungroupedEachCheckboxes[0].kind, 'each-checkbox');
	assert.equal(ungroupedEachCheckboxes[0].line, 4);

	const ungroupedSiblingCheckboxes = findUngroupedRadioAndCheckboxViolations(
		`<div>
			<label><input type="checkbox" name="a" /> Option A</label>
			<label><input type="checkbox" name="b" /> Option B</label>
		</div>`,
		'fixture-ungrouped-sibling-checkbox.svelte'
	);
	assert.equal(ungroupedSiblingCheckboxes.length, 1);
	assert.equal(ungroupedSiblingCheckboxes[0].kind, 'sibling-checkboxes');
	assert.equal(ungroupedSiblingCheckboxes[0].line, 1);

	const validFixtures = findUngroupedRadioAndCheckboxViolations(
		`<script>let options = ['A', 'B']; let cards = [{ id: 1, title: 'One' }];</script>
		<h2 id="ship-heading">Shipping</h2>
		<div role="radiogroup" aria-labelledby="ship-heading">
			<label><input type="radio" name="ship" value="1" /> Standard</label>
		</div>
		<fieldset>
			<legend>Interests</legend>
			{#each options as option}
				<label><input type="checkbox" value={option} /> {option}</label>
			{/each}
		</fieldset>
		<div role="group" aria-label="Visibility">
			<label><input type="checkbox" name="a" /> A</label>
			<label><input type="checkbox" name="b" /> B</label>
		</div>
		<!-- Standalone consent checkbox must not trigger false positives -->
		<label><input type="checkbox" name="consent" /> I agree to the terms</label>
		<!-- Role switch toggles must not trigger false positives -->
		<div>
			<label><input type="checkbox" role="switch" /> Ride reminders</label>
			<label><input type="checkbox" role="switch" /> Shift reminders</label>
		</div>
		<!-- Single checkbox inside card layout must not trigger false positives -->
		{#each cards as card}
			<article>
				<h3>{card.title}</h3>
				<label><input type="checkbox" value={card.id} /> Select</label>
			</article>
		{/each}`,
		'fixture-valid.svelte'
	);
	assert.deepEqual(validFixtures, []);
});

test('All five remediated forms expose programmatic fieldset/legend or ARIA radiogroup semantics with zero AST violations', () => {
	for (const relPath of REMEDIATED_FILES) {
		const source = fs.readFileSync(path.join(repoRoot, relPath), 'utf8');
		const violations = findUngroupedRadioAndCheckboxViolations(source, relPath);
		assert.deepEqual(
			violations,
			[],
			`Expected zero ungrouped radio/checkbox violations in ${relPath}:\n${violations
				.map((v) => `  - ${v.file}:${v.line}: ${v.reason}`)
				.join('\n')}`
		);
	}

	// 1. Checkout shipping radios: role="radiogroup" aria-labelledby="step-shipping-speed"
	const checkoutPath = 'src/routes/merch/checkout/+page.svelte';
	const checkoutAst = parse(fs.readFileSync(path.join(repoRoot, checkoutPath), 'utf8'), {
		modern: true,
		filename: checkoutPath
	});
	const shippingHeading = collectElements(
		checkoutAst.fragment,
		(el) => el.name === 'h2' && getStaticAttributeValue(el, 'id') === 'step-shipping-speed'
	);
	assert.equal(shippingHeading.length, 1, 'Expected <h2 id="step-shipping-speed">');
	const shippingRadioGroups = collectElements(
		checkoutAst.fragment,
		(el) =>
			getStaticAttributeValue(el, 'role') === 'radiogroup' &&
			getStaticAttributeValue(el, 'aria-labelledby') === 'step-shipping-speed'
	);
	assert.equal(
		shippingRadioGroups.length,
		1,
		'Expected role="radiogroup" aria-labelledby="step-shipping-speed" in checkout page'
	);

	// 2. groups/new taxonomy columns: four named fieldsets with legends
	const groupsNewPath = 'src/routes/groups/new/+page.svelte';
	const groupsNewAst = parse(fs.readFileSync(path.join(repoRoot, groupsNewPath), 'utf8'), {
		modern: true,
		filename: groupsNewPath
	});
	const groupsNewLegends = collectElements(groupsNewAst.fragment, (el) => el.name === 'legend').map(
		extractStaticText
	);
	assert.deepEqual(groupsNewLegends, [
		'Group Types',
		'Audience Focus',
		'Riding Disciplines',
		'Skill Levels'
	]);

	// 3. manage/email Send to audience checkboxes: fieldset + legend + aria-describedby
	const emailPath = 'src/routes/groups/[slug]/manage/email/+page.svelte';
	const emailAst = parse(fs.readFileSync(path.join(repoRoot, emailPath), 'utf8'), {
		modern: true,
		filename: emailPath
	});
	const sendToFieldsets = collectElements(emailAst.fragment, (el) => {
		if (el.name !== 'fieldset') return false;
		const legend = (el.fragment?.nodes || []).find(
			(child) => child.type === 'RegularElement' && child.name === 'legend'
		);
		return legend && extractStaticText(legend) === 'Send to';
	});
	assert.equal(sendToFieldsets.length, 1, 'Expected <fieldset><legend>Send to</legend>');
	const describedById = getStaticAttributeValue(sendToFieldsets[0], 'aria-describedby');
	assert.ok(describedById, 'Expected Send to <fieldset> to link summary text via aria-describedby');
	const summaryTargets = collectElements(
		emailAst.fragment,
		(el) => getStaticAttributeValue(el, 'id') === describedById
	);
	assert.equal(summaryTargets.length, 1, `Expected summary target #${describedById} to exist`);

	// 4. VolunteerQuestionFields multiselect: fieldset + legend, no <label for> targeting a <div>
	const volunteerPath = 'src/lib/components/volunteer/VolunteerQuestionFields.svelte';
	const volunteerAst = parse(fs.readFileSync(path.join(repoRoot, volunteerPath), 'utf8'), {
		modern: true,
		filename: volunteerPath
	});
	const volunteerFieldsets = collectElements(
		volunteerAst.fragment,
		(el) => el.name === 'fieldset' && isNamedFieldset(el)
	);
	assert.equal(
		volunteerFieldsets.length,
		1,
		'Expected multiselect branch in VolunteerQuestionFields.svelte to render a named <fieldset>'
	);
	const divsWithQuestionId = collectElements(
		volunteerAst.fragment,
		(el) =>
			el.name === 'div' &&
			(el.attributes || []).some((attr) => attr.type === 'Attribute' && attr.name === 'id')
	);
	assert.equal(
		divsWithQuestionId.length,
		0,
		'VolunteerQuestionFields.svelte must not assign questionInputId to a <div> targeted by <label for>'
	);

	// 5. manage/accounting: Snapshot Visibility Settings & Visible Reports by Default
	const accountingPath = 'src/routes/groups/[slug]/manage/accounting/+page.svelte';
	const accountingAst = parse(fs.readFileSync(path.join(repoRoot, accountingPath), 'utf8'), {
		modern: true,
		filename: accountingPath
	});
	const accountingLegends = collectElements(
		accountingAst.fragment,
		(el) => el.name === 'legend'
	).map(extractStaticText);
	assert.ok(
		accountingLegends.includes('Snapshot Visibility Settings'),
		'Expected <legend>Snapshot Visibility Settings</legend>'
	);
	assert.ok(
		accountingLegends.includes('Visible Reports by Default'),
		'Expected <legend>Visible Reports by Default</legend>'
	);

	// 6. CommunicationsStep Target Statuses: fieldset + legend
	const commsPath = 'src/lib/components/volunteer/CommunicationsStep.svelte';
	const commsAst = parse(fs.readFileSync(path.join(repoRoot, commsPath), 'utf8'), {
		modern: true,
		filename: commsPath
	});
	const targetStatusFieldsets = collectElements(commsAst.fragment, (el) => {
		if (el.name !== 'fieldset') return false;
		const legend = (el.fragment?.nodes || []).find(
			(child) => child.type === 'RegularElement' && child.name === 'legend'
		);
		return legend && extractStaticText(legend) === 'Target Statuses';
	});
	assert.equal(
		targetStatusFieldsets.length,
		1,
		'Expected CommunicationsStep.svelte to wrap Target Statuses pills in <fieldset><legend>Target Statuses</legend>'
	);
});

test('Repo-wide Svelte AST scan blocks new ungrouped radio or multi-checkbox blocks across src/', () => {
	const svelteFiles = collectSvelteFiles(path.join(repoRoot, 'src'));
	assert.ok(svelteFiles.length > 0, 'Expected to discover .svelte files under src/');

	/** @type {Array<{ file: string, line: number, kind: string, reason: string }>} */
	const unexpectedViolations = [];
	/** @type {Map<string, number>} */
	const observedLegacyCounts = new Map();

	for (const filePath of svelteFiles) {
		const relPath = path.relative(repoRoot, filePath).split(path.sep).join('/');
		const source = fs.readFileSync(filePath, 'utf8');
		const violations = findUngroupedRadioAndCheckboxViolations(source, relPath);
		const baselineCount = LEGACY_UNGROUPED_BASELINE[relPath];

		if (typeof baselineCount === 'number') {
			observedLegacyCounts.set(relPath, violations.length);
			if (violations.length > baselineCount) {
				unexpectedViolations.push(...violations);
			}
		} else if (violations.length > 0) {
			unexpectedViolations.push(...violations);
		}
	}

	assert.deepEqual(
		unexpectedViolations,
		[],
		`Found ungrouped radio or multi-checkbox blocks:\n${unexpectedViolations
			.map((v) => `  - ${v.file}:${v.line}: [${v.kind}] ${v.reason}`)
			.join('\n')}`
	);

	for (const [relPath, expectedCount] of Object.entries(LEGACY_UNGROUPED_BASELINE)) {
		const actualCount = observedLegacyCounts.get(relPath) ?? 0;
		assert.equal(
			actualCount,
			expectedCount,
			`Legacy baseline mismatch for ${relPath}: expected ${expectedCount}, found ${actualCount}. Update LEGACY_UNGROUPED_BASELINE if fixed.`
		);
	}
});
