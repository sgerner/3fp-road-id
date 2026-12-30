import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseDocument } from 'htmlparser2';
import { compile } from 'svelte/compiler';
import { render } from 'svelte/server';
import { GET as confirmReminderGet } from '../../routes/volunteer/shifts/[signupShiftId]/confirm/+server.js';
import { GET as cancelReminderGet } from '../../routes/volunteer/shifts/[signupShiftId]/cancel/+server.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function readRepoFile(relativePath) {
	return fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');
}

async function loadCompiledServerComponent(relativePath) {
	const fullPath = path.join(repoRoot, relativePath);
	const source = fs.readFileSync(fullPath, 'utf8');
	const compiled = compile(source, {
		filename: fullPath,
		generate: 'server'
	});
	const svelteServerUrl = import.meta.resolve('svelte/internal/server');
	const code = compiled.js.code.replaceAll(
		"'svelte/internal/server'",
		JSON.stringify(svelteServerUrl)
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

test('volunteer event page mounts mobile sticky bar with 44px actions, reduced-motion scroll, bottom spacing, and Lane Lines compliance', () => {
	const source = readRepoFile('src/routes/volunteer/[slug]/+page.svelte');

	assert.match(
		source,
		/<BreadcrumbNav[\s\S]*?min-h-11 min-w-11[\s\S]*?href="\/volunteer"[\s\S]*?<\/BreadcrumbNav>/
	);
	assert.match(source, /data-testid="sticky-volunteer-signup-bar"/);
	assert.match(
		source,
		/showStickyVolunteerBar && !eventFinished && !bulkSubmit\.success && !isSponsorshipPreview[\s\S]*?pb-\[calc\(5\.5rem\+env\(safe-area-inset-bottom\)\)\] md:pb-0/
	);
	assert.match(
		source,
		/\{#if showStickyVolunteerBar && !eventFinished && !bulkSubmit\.success && !isSponsorshipPreview\}[\s\S]*?data-testid="sticky-volunteer-signup-bar"/
	);
	assert.match(source, /min-h-11 min-w-11[\s\S]{0,240}Back to sponsorship queue/);
	assert.match(source, /\(prefers-reduced-motion: reduce\)/);
	assert.match(source, /getElementById\('complete-signup-heading'\)/);
	assert.match(source, /id="complete-signup-heading"[\s\S]*?scroll-mt-24/);

	const stickyMarkup = source.slice(source.indexOf('data-testid="sticky-volunteer-signup-bar"'));
	assert.match(stickyMarkup, /md:hidden/);
	assert.match(stickyMarkup, /min-h-11/);
	assert.match(stickyMarkup, /onclick=\{scrollToCompleteSignup\}/);
	assert.match(stickyMarkup, /Saved shifts unchecked/);
	assert.match(stickyMarkup, /Update my shifts/);
	assert.match(stickyMarkup, /open-login/);

	assert.equal(source.includes('<dialog'), false);
	assert.equal(/\brounded-/.test(source), false);
	assert.equal(/\bbackdrop-blur\b/.test(source), false);
});

test('volunteer contact, question, inline SMS, inquiry, and reschedule inputs use text-base (>=16px) and 44px controls', async () => {
	const contactSource = readRepoFile('src/lib/components/volunteer/VolunteerContactFields.svelte');
	const questionSource = readRepoFile(
		'src/lib/components/volunteer/VolunteerQuestionFields.svelte'
	);
	const selectedShiftsSource = readRepoFile(
		'src/lib/components/volunteer/VolunteerSelectedShifts.svelte'
	);
	const smsInlineSource = readRepoFile('src/lib/components/sms/SmsInlineSection.svelte');
	const secondaryNavSource = readRepoFile('src/lib/components/ui/SecondarySectionNav.svelte');
	const shareButtonSource = readRepoFile('src/lib/components/ui/ShareButton.svelte');
	const volunteerEventSource = readRepoFile('src/routes/volunteer/[slug]/+page.svelte');
	const volunteerShiftsSource = readRepoFile('src/routes/volunteer/shifts/+page.svelte');

	assert.equal(/\btext-sm\b/.test(contactSource), false);
	assert.match(contactSource, /\bmin-h-11\b[\s\S]*?\btext-base\b/);

	assert.equal(/\btext-sm\b/.test(questionSource), false);
	assert.match(questionSource, /\bmin-h-11\b[\s\S]*?\btext-base\b/);
	assert.match(questionSource, /checkbox h-6 w-6 shrink-0/);

	assert.match(selectedShiftsSource, /min-h-11 min-w-11[\s\S]*?Remove/);

	const [, phoneClassSection = ''] = smsInlineSource.split('const phoneInputClass');
	const [phoneClassBody = ''] = phoneClassSection.split('const requiredBadgeClass');
	assert.equal(/\btext-sm\b/.test(phoneClassBody), false);
	assert.match(phoneClassBody, /\bmin-h-11\b/);
	assert.match(phoneClassBody, /\btext-base\b/);
	assert.equal(/\brounded-/.test(smsInlineSource), false);

	assert.match(secondaryNavSource, /inline-flex min-h-11 min-w-11/);
	assert.equal(secondaryNavSource.includes('pointer-coarse:min-h-11'), false);

	assert.match(
		shareButtonSource,
		/<button[\s\S]*?class="btn preset-tonal-primary[^"]*\bmin-h-11 min-w-11\b[^"]*"/
	);

	const inquirySection = volunteerEventSource.slice(
		volunteerEventSource.indexOf('Have a question?')
	);
	assert.doesNotMatch(inquirySection, /<(input|textarea)[^>]*\btext-sm\b/);
	assert.match(inquirySection, /<input[\s\S]*?\bmin-h-11\b[\s\S]*?\btext-base\b/);
	assert.match(inquirySection, /<textarea[\s\S]*?\btext-base\b/);

	assert.match(volunteerShiftsSource, /flex flex-wrap gap-3/);
	for (const label of ['Re-activate', 'Confirm', 'Cancel', 'Reschedule', 'Update shift']) {
		const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
		assert.match(
			volunteerShiftsSource,
			new RegExp(`min-h-11[\\s\\S]{0,360}${escaped}`),
			`Expected ${label} control in volunteer/shifts to enforce min-h-11`
		);
	}
	assert.match(
		volunteerShiftsSource,
		/<select[\s\S]*?id=\{`reschedule-\$\{record\.id\}`\}[\s\S]*?\bmin-h-11\b[\s\S]*?\btext-base\b/
	);

	const ContactFields = await loadCompiledServerComponent(
		'src/lib/components/volunteer/VolunteerContactFields.svelte'
	);
	const { body: contactHtml } = render(ContactFields, {
		props: {
			values: {
				volunteerName: 'Alex Rider',
				volunteerEmail: 'alex@example.org',
				volunteerPhone: '4805550123'
			},
			phoneRequired: true
		}
	});
	const contactDoc = parseDocument(contactHtml);
	const contactInputs = findElements(contactDoc, (el) => el.name === 'input');
	assert.equal(contactInputs.length, 5);
	for (const input of contactInputs) {
		assert.match(input.attribs.class || '', /\btext-base\b/);
		assert.match(input.attribs.class || '', /\bmin-h-11\b/);
	}

	const SecondaryNav = await loadCompiledServerComponent(
		'src/lib/components/ui/SecondarySectionNav.svelte'
	);
	const { body: navHtml } = render(SecondaryNav, {
		props: {
			title: 'Volunteer',
			ariaLabel: 'Volunteer secondary navigation',
			pathname: '/volunteer/shifts',
			sections: [
				{
					label: '',
					items: [
						{ label: 'Volunteer', href: '/volunteer' },
						{ label: 'My Shifts', href: '/volunteer/shifts', tone: 'primary' }
					]
				}
			]
		}
	});
	const navDoc = parseDocument(navHtml);
	const navLinks = findElements(navDoc, (el) => el.name === 'a');
	assert.equal(navLinks.length, 2);
	for (const link of navLinks) {
		assert.match(link.attribs.class || '', /\bmin-h-11\b/);
		assert.match(link.attribs.class || '', /\bmin-w-11\b/);
	}
});

test('48-hour shift reminder confirm and cancel endpoints preserve HTTP 303 review redirects', async () => {
	const mockEvent = /** @type {any} */ ({ params: { signupShiftId: 'shift-42' } });
	await assert.rejects(
		async () => confirmReminderGet(mockEvent),
		(err) => {
			assert.equal(/** @type {any} */ (err)?.status, 303);
			assert.equal(
				/** @type {any} */ (err)?.location,
				'/volunteer/shifts?shift=shift-42&notice=review_confirm'
			);
			return true;
		}
	);

	await assert.rejects(
		async () => cancelReminderGet(mockEvent),
		(err) => {
			assert.equal(/** @type {any} */ (err)?.status, 303);
			assert.equal(
				/** @type {any} */ (err)?.location,
				'/volunteer/shifts?shift=shift-42&notice=review_cancel'
			);
			return true;
		}
	);
});

test('PositionAssignmentBar, Toggle, all four Toggle call sites, and VolunteerEventForm action bar enforce mobile touch floors, tappable labels, and wrapping actions', async () => {
	const positionBarSource = readRepoFile('src/lib/components/ui/PositionAssignmentBar.svelte');
	const toggleSource = readRepoFile('src/lib/components/ui/Toggle.svelte');
	const signupQuestionsSource = readRepoFile(
		'src/lib/components/volunteer/SignupQuestionsSection.svelte'
	);
	const communicationsSource = readRepoFile(
		'src/lib/components/volunteer/CommunicationsStep.svelte'
	);
	const hostNotificationsSource = readRepoFile(
		'src/lib/components/volunteer/HostNotificationSettings.svelte'
	);
	const signatureSource = readRepoFile('src/routes/admin/signature/+page.svelte');
	const volunteerFormSource = readRepoFile(
		'src/lib/components/volunteer/VolunteerEventForm.svelte'
	);

	// 1. PositionAssignmentBar removes fixed h-9 lock and enforces coarse-pointer 44px floors
	assert.equal(
		/(?<!-)\bh-9\b/.test(positionBarSource),
		false,
		'Expected PositionAssignmentBar to remove fixed h-9 height lock'
	);
	assert.equal(
		(positionBarSource.match(/\bpointer-coarse:min-h-11\b/g) || []).length,
		4,
		'Expected Position, Section, Move up, and Move down controls to have pointer-coarse:min-h-11'
	);
	assert.equal(
		(positionBarSource.match(/\bpointer-coarse:min-w-11\b/g) || []).length,
		2,
		'Expected Move up and Move down buttons to have pointer-coarse:min-w-11'
	);
	assert.equal(
		(positionBarSource.match(/\bmin-h-9\b/g) || []).length,
		4,
		'Expected PositionAssignmentBar controls to preserve min-h-9 (36px) on fine pointers'
	);

	// 2. Toggle enforces coarse-pointer 44px touch target and relative 44x24px track
	assert.match(toggleSource, /pointer-coarse:min-h-11/);
	assert.match(toggleSource, /pointer-coarse:min-w-11/);
	assert.match(toggleSource, /\brelative\b[\s\S]*?\bh-6 w-11\b/);

	const ToggleComponent = await loadCompiledServerComponent('src/lib/components/ui/Toggle.svelte');
	const { body: toggleHtml } = render(ToggleComponent, {
		props: {
			name: 'sample-toggle',
			label: 'Require attendance confirmation',
			checked: true
		}
	});
	const toggleDoc = parseDocument(toggleHtml);
	const labels = findElements(toggleDoc, (el) => el.name === 'label');
	assert.equal(labels.length, 1);
	assert.match(labels[0].attribs.class || '', /\bpointer-coarse:min-h-11\b/);
	assert.match(labels[0].attribs.class || '', /\bpointer-coarse:min-w-11\b/);
	const switchInputs = findElements(labels[0], (el) => el.name === 'input');
	assert.equal(switchInputs.length, 1);
	assert.equal(switchInputs[0].attribs.role, 'switch');
	assert.equal(switchInputs[0].attribs['aria-label'], undefined);
	assert.ok(toggleHtml.includes('Require attendance confirmation'));

	// 3. All four Toggle call sites nest their visible label inside <Toggle>...</Toggle>
	assert.match(
		signupQuestionsSource,
		/<Toggle[\s\S]*?name=\{`question-required-\$\{question\.id\}`\}[\s\S]*?>[\s\S]*?question-required-label-\$\{question\.id\}[\s\S]*?Required[\s\S]*?<\/Toggle>/
	);
	assert.match(
		communicationsSource,
		/<Toggle[\s\S]*?name=\{`email-confirm-toggle-\$\{email\.id\}`\}[\s\S]*?>[\s\S]*?email-confirm-label-\$\{email\.id\}[\s\S]*?Require attendance confirmation[\s\S]*?<\/Toggle>/
	);
	assert.match(
		hostNotificationsSource,
		/<Toggle[\s\S]*?name="host-register"[\s\S]*?>[\s\S]*?host-notify-register-label[\s\S]*?New sign-up[\s\S]*?<\/Toggle>/
	);
	assert.match(
		hostNotificationsSource,
		/<Toggle[\s\S]*?name="host-cancel"[\s\S]*?>[\s\S]*?host-notify-cancel-label[\s\S]*?Cancellation[\s\S]*?<\/Toggle>/
	);
	assert.match(
		signatureSource,
		/<Toggle[\s\S]*?ariaLabelledby="signature-show-phone-label"[\s\S]*?>[\s\S]*?signature-show-phone-label[\s\S]*?Phone[\s\S]*?<\/Toggle>/
	);
	assert.match(
		signatureSource,
		/<Toggle[\s\S]*?ariaLabelledby="signature-show-address-label"[\s\S]*?>[\s\S]*?signature-show-address-label[\s\S]*?Address[\s\S]*?<\/Toggle>/
	);

	// 4. VolunteerEventForm sticky action bar enables flex-wrap below sm: and wraps button text
	const actionBarMarkup = volunteerFormSource.slice(
		volunteerFormSource.indexOf('id="volunteer-form-action-bar"')
	);
	assert.match(
		actionBarMarkup,
		/class="flex w-full min-w-0 flex-wrap items-stretch gap-1\.5 sm:w-auto/
	);
	assert.equal(
		/\bwhitespace-nowrap\b/.test(actionBarMarkup),
		false,
		'Expected #volunteer-form-action-bar to remove whitespace-nowrap on paired buttons'
	);
	assert.equal(
		(actionBarMarkup.match(/\bwhitespace-normal\b/g) || []).length,
		6,
		'Expected all six lifecycle buttons in #volunteer-form-action-bar to use whitespace-normal'
	);
	assert.equal(
		(actionBarMarkup.match(/\btext-center\b/g) || []).length,
		6,
		'Expected all six lifecycle buttons in #volunteer-form-action-bar to use text-center'
	);
});
