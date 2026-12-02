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
		/<button[\s\S]*?class="btn preset-tonal-primary min-h-11 min-w-11[^"]*"/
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
