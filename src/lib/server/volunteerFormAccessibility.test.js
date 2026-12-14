import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseDocument } from 'htmlparser2';
import { compile } from 'svelte/compiler';
import { render } from 'svelte/server';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/**
 * @param {string} relativePath
 */
function readRepoFile(relativePath) {
	return fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');
}

/**
 * @param {string} relativePath
 */
async function loadCompiledServerComponent(relativePath) {
	const fullPath = path.join(repoRoot, relativePath);
	const source = fs.readFileSync(fullPath, 'utf8');
	const compiled = compile(source, {
		filename: fullPath,
		generate: 'server'
	});
	const svelteServerUrl = import.meta.resolve('svelte/internal/server');
	const markdownUrl = pathToFileURL(path.join(repoRoot, 'src/lib/markdown.js')).href;
	const code = compiled.js.code
		.replaceAll("'svelte/internal/server'", JSON.stringify(svelteServerUrl))
		.replaceAll("'#lib/markdown'", JSON.stringify(markdownUrl));
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	const mod = await import(dataUrl);
	return mod.default;
}

/**
 * @param {any} node
 * @param {(node: any) => boolean} predicate
 * @param {any[]} [acc]
 * @returns {any[]}
 */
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

/**
 * @param {any} node
 * @returns {string}
 */
function textContent(node) {
	if (!node) return '';
	if (node.type === 'text') return node.data || '';
	if (Array.isArray(node.children)) {
		return node.children.map(textContent).join('');
	}
	return '';
}

test('VolunteerContactFields SSR renders focus-visible outline classes on all five contact inputs without focus:outline-none', async () => {
	const ContactFields = await loadCompiledServerComponent(
		'src/lib/components/volunteer/VolunteerContactFields.svelte'
	);
	const { body } = render(ContactFields, {
		props: {
			values: {
				volunteerName: 'Alex Rider',
				volunteerEmail: 'alex@example.org',
				volunteerPhone: ''
			},
			phoneRequired: true,
			phoneError: 'Phone is required.'
		}
	});

	const doc = parseDocument(body);
	const inputs = findElements(doc, (el) => el.name === 'input');
	assert.equal(inputs.length, 5);
	for (const input of inputs) {
		const cls = input.attribs?.class || '';
		const tokens = cls.split(/\s+/);
		assert.equal(tokens.includes('focus:outline-none'), false);
		assert.equal(tokens.includes('focus-visible:outline-primary-500'), true);
		assert.equal(tokens.includes('focus-visible:outline-2'), true);
		assert.equal(tokens.includes('focus-visible:outline-offset-[-2px]'), true);
	}

	const phoneInput = inputs.find((el) => el.attribs?.autocomplete === 'tel');
	assert.ok(phoneInput);
	assert.equal(phoneInput.attribs?.['aria-invalid'], 'true');
	assert.equal(phoneInput.attribs?.['aria-describedby'], 'volunteer-contact-phone-error');
	const phoneError = findElements(
		doc,
		(el) => el.attribs?.id === 'volunteer-contact-phone-error'
	)[0];
	assert.ok(phoneError);
	assert.equal(phoneError.attribs?.role, 'alert');
});

test('VolunteerQuestionFields SSR wires focus-visible outlines, ARIA error alerts, and single checkbox label bindings', async () => {
	const QuestionFields = await loadCompiledServerComponent(
		'src/lib/components/volunteer/VolunteerQuestionFields.svelte'
	);
	const questions = [
		{ id: 'q1', label: 'T-shirt size', field_type: 'text', is_required: true },
		{ id: 'q2', label: 'Years riding', field_type: 'number', is_required: false },
		{
			id: 'q3',
			label: 'Preferred shift role',
			field_type: 'select',
			is_required: true,
			options: ['Greeter', 'Mechanic']
		},
		{ id: 'q4', label: 'Special notes', field_type: 'textarea', is_required: true },
		{
			id: 'q5',
			label: 'Liability waiver',
			field_type: 'checkbox',
			is_required: true,
			help_text: 'Read the waiver carefully.'
		},
		{
			id: 'q6',
			label: 'Bring a spare tube',
			field_type: 'checkbox',
			is_required: false
		},
		{
			id: 'q7',
			label: 'Tools available',
			field_type: 'multiselect',
			is_required: true,
			options: ['Floor pump', 'Hex keys']
		}
	];
	const errors = {
		q1: 'Enter a size.',
		q2: 'Enter a number.',
		q3: 'Select a role.',
		q4: 'Add notes.',
		q5: 'Waiver confirmation required.',
		q7: 'Pick at least one tool.'
	};

	const { body } = render(QuestionFields, {
		props: { questions, values: {}, errors }
	});
	const doc = parseDocument(body);

	// Text, number, select, textarea controls use focus-visible outline utilities and no focus:outline-none
	for (const id of [
		'question-input-q1',
		'question-input-q2',
		'question-input-q3',
		'question-input-q4'
	]) {
		const control = findElements(doc, (el) => el.attribs?.id === id)[0];
		assert.ok(control, `Expected control #${id}`);
		const cls = control.attribs?.class || '';
		const tokens = cls.split(/\s+/);
		assert.equal(tokens.includes('focus:outline-none'), false);
		assert.equal(tokens.includes('focus-visible:outline-primary-500'), true);
		assert.equal(tokens.includes('focus-visible:outline-2'), true);
		assert.equal(tokens.includes('focus-visible:outline-offset-[-2px]'), true);
	}

	// Invalid single-field controls link aria-invalid and aria-describedby to role="alert" error messages
	for (const qId of ['q1', 'q2', 'q3', 'q4', 'q5']) {
		const control = findElements(doc, (el) => el.attribs?.id === `question-input-${qId}`)[0];
		assert.ok(control, `Expected control for ${qId}`);
		assert.equal(control.attribs?.['aria-invalid'], 'true');
		assert.equal(control.attribs?.['aria-describedby'], `question-error-${qId}`);
		const errorEl = findElements(doc, (el) => el.attribs?.id === `question-error-${qId}`)[0];
		assert.ok(errorEl, `Expected error element for ${qId}`);
		assert.equal(errorEl.attribs?.role, 'alert');
	}

	// Valid control without error omits aria-invalid and aria-describedby
	const validCheckbox = findElements(doc, (el) => el.attribs?.id === 'question-input-q6')[0];
	assert.ok(validCheckbox);
	assert.equal(validCheckbox.attribs?.['aria-invalid'], undefined);
	assert.equal(validCheckbox.attribs?.['aria-describedby'], undefined);

	// Checkbox questions do not render a duplicate <label for="question-input-..."> and link prompt + agreement via aria-labelledby
	for (const [qId, expectedPrompt, expectedAgreement] of [
		['q5', 'Liability waiver', 'I agree'],
		['q6', 'Bring a spare tube', 'Yes']
	]) {
		const duplicateLabels = findElements(
			doc,
			(el) => el.name === 'label' && el.attribs?.for === `question-input-${qId}`
		);
		assert.equal(
			duplicateLabels.length,
			0,
			`Expected no duplicate <label for="question-input-${qId}"> for checkbox question`
		);

		const checkbox = findElements(doc, (el) => el.attribs?.id === `question-input-${qId}`)[0];
		assert.ok(checkbox);
		assert.equal(
			checkbox.attribs?.['aria-labelledby'],
			`question-prompt-${qId} question-agreement-${qId}`
		);

		const promptEl = findElements(doc, (el) => el.attribs?.id === `question-prompt-${qId}`)[0];
		assert.ok(promptEl);
		assert.equal(promptEl.name, 'p');
		assert.match(textContent(promptEl), new RegExp(expectedPrompt));

		const agreementEl = findElements(
			doc,
			(el) => el.attribs?.id === `question-agreement-${qId}`
		)[0];
		assert.ok(agreementEl);
		assert.equal(textContent(agreementEl).trim(), expectedAgreement);
	}

	// Multiselect fieldset links aria-describedby and checkboxes expose aria-invalid and aria-describedby pointing to role="alert"
	const fieldset = findElements(
		doc,
		(el) => el.name === 'fieldset' && el.attribs?.id === 'question-input-q7'
	)[0];
	assert.ok(fieldset);
	assert.equal(fieldset.attribs?.['aria-invalid'], undefined);
	assert.equal(fieldset.attribs?.['aria-describedby'], 'question-error-q7');
	const multiCheckboxes = findElements(
		fieldset,
		(el) => el.name === 'input' && el.attribs?.type === 'checkbox'
	);
	assert.equal(multiCheckboxes.length, 2);
	for (const cb of multiCheckboxes) {
		assert.equal(cb.attribs?.['aria-invalid'], 'true');
		assert.equal(cb.attribs?.['aria-describedby'], 'question-error-q7');
	}
	const multiError = findElements(doc, (el) => el.attribs?.id === 'question-error-q7')[0];
	assert.ok(multiError);
	assert.equal(multiError.attribs?.role, 'alert');
});

test('volunteer event page banners and organizer inquiry errors expose role=alert, role=status, aria-invalid, and aria-describedby', () => {
	const source = readRepoFile('src/routes/volunteer/[slug]/+page.svelte');

	assert.match(
		source,
		/\{#if bulkSubmit\.error\}\s*<p[\s\S]*?role="alert"[\s\S]*?\{bulkSubmit\.error\}/
	);
	assert.match(
		source,
		/\{#if questionStatus\.success\}\s*<div[\s\S]*?role="status"[\s\S]*?\{questionStatus\.success\}/
	);
	assert.match(
		source,
		/\{#if !questionStatus\.success && questionStatus\.error\}\s*<p[\s\S]*?role="alert"[\s\S]*?\{questionStatus\.error\}/
	);

	for (const [field, errorId] of [
		['replyTo', 'organizer-question-reply-to-error'],
		['subject', 'organizer-question-subject-error'],
		['message', 'organizer-question-message-error']
	]) {
		assert.match(
			source,
			new RegExp(
				`aria-invalid=\\{Boolean\\(questionErrors\\.${field}\\) \\|\\| undefined\\}[\\s\\S]{0,200}aria-describedby=\\{questionErrors\\.${field}[\\s\\S]{0,80}'${errorId}'`
			),
			`Expected organizer inquiry ${field} control to wire aria-invalid and aria-describedby="${errorId}"`
		);
		assert.match(
			source,
			new RegExp(
				`\\{#if questionErrors\\.${field}\\}[\\s\\S]{0,120}id="${errorId}"[\\s\\S]{0,80}role="alert"[\\s\\S]{0,160}\\{questionErrors\\.${field}\\}`
			),
			`Expected organizer inquiry ${field} error span to render id="${errorId}" and role="alert"`
		);
	}
});
