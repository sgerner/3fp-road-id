import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
	DEFAULT_MEMBERSHIP_POLICY_MARKDOWN,
	deriveMembershipFlowModel,
	formatExternalWebsiteHost,
	isFreeFixedMembershipTier,
	isFreeOnlyMembershipProgram,
	normalizeExternalHandoffContent,
	normalizeProgramContributionMode,
	resolveEffectiveMembershipPolicyMarkdown,
	safeExternalHttpUrl
} from './membershipFlowModel.js';

test('safeExternalHttpUrl and formatExternalWebsiteHost validate and format external URLs', () => {
	assert.equal(
		safeExternalHttpUrl('https://www.biketempe.org/join'),
		'https://www.biketempe.org/join'
	);
	assert.equal(safeExternalHttpUrl('http://biketempe.org'), 'http://biketempe.org/');
	assert.equal(safeExternalHttpUrl('javascript:alert(1)'), '');
	assert.equal(safeExternalHttpUrl(''), '');

	assert.equal(formatExternalWebsiteHost('https://www.biketempe.org/join'), 'biketempe.org/join');
	assert.equal(formatExternalWebsiteHost('https://club.example.org/'), 'club.example.org');
	assert.equal(formatExternalWebsiteHost(''), '');
});

test('normalizeExternalHandoffContent deduplicates boilerplate website instructions while preserving custom guidance', () => {
	const duplicateExact = normalizeExternalHandoffContent({
		externalWebsiteUrl: 'https://www.biketempe.org/',
		joinInstructions: 'Visit https://biketempe.org for membership details.'
	});
	assert.equal(duplicateExact.externalWebsiteUrl, 'https://www.biketempe.org/');
	assert.equal(duplicateExact.displayHost, 'biketempe.org');
	assert.equal(duplicateExact.uniqueInstructions, '');
	assert.equal(duplicateExact.hasExternalDestination, true);

	const duplicateDomainOnly = normalizeExternalHandoffContent({
		externalWebsiteUrl: 'https://www.biketempe.org',
		joinInstructions: 'See biketempe.org to join.'
	});
	assert.equal(duplicateDomainOnly.uniqueInstructions, '');

	const trailingBoilerplate = normalizeExternalHandoffContent({
		externalWebsiteUrl: 'https://biketempe.org',
		joinInstructions:
			'Meet us at the Saturday morning coffee roll-out to sign up in person. Visit https://biketempe.org for membership details.'
	});
	assert.equal(
		trailingBoilerplate.uniqueInstructions,
		'Meet us at the Saturday morning coffee roll-out to sign up in person.'
	);

	const distinctCustom = normalizeExternalHandoffContent({
		externalWebsiteUrl: 'https://biketempe.org',
		joinInstructions: 'Bring your helmet and $10 cash to the monthly general meeting.'
	});
	assert.equal(
		distinctCustom.uniqueInstructions,
		'Bring your helmet and $10 cash to the monthly general meeting.'
	);
});

test('deriveMembershipFlowModel classifies single free tier, multi-tier, paid, custom, and private flows', () => {
	const freeTier = {
		id: 'tier_free',
		name: 'Community Member',
		amount_cents: 0,
		monthly_amount_cents: 0,
		annual_amount_cents: 0,
		allow_custom_amount: false
	};
	const paidTier = {
		id: 'tier_paid',
		name: 'Supporter',
		amount_cents: 2500,
		monthly_amount_cents: 1000,
		annual_amount_cents: 10000,
		allow_custom_amount: false
	};
	const customFreeTier = {
		id: 'tier_custom',
		name: 'Pay What You Can',
		amount_cents: 0,
		monthly_amount_cents: 0,
		annual_amount_cents: 0,
		allow_custom_amount: true
	};

	assert.equal(isFreeFixedMembershipTier(freeTier), true);
	assert.equal(isFreeFixedMembershipTier(paidTier), false);
	assert.equal(isFreeFixedMembershipTier(customFreeTier), false);

	const singleFreePublic = deriveMembershipFlowModel({
		program: { enabled: true, access_mode: 'public', contribution_mode: 'donation' },
		tiers: [freeTier]
	});
	assert.equal(singleFreePublic.isSingleFreeTier, true);
	assert.equal(singleFreePublic.isSingleFreePublicFlow, true);
	assert.equal(singleFreePublic.canAutoFollowSingleFreeTier, true);
	assert.equal(singleFreePublic.isFreeOnlyProgram, true);
	assert.equal(singleFreePublic.shouldShowTierSelection, false);
	assert.equal(singleFreePublic.shouldShowSelectionSummary, false);
	assert.equal(singleFreePublic.shouldShowChangeTier, false);

	const singleFreePrivate = deriveMembershipFlowModel({
		program: { enabled: true, access_mode: 'private_request', contribution_mode: 'donation' },
		tiers: [freeTier]
	});
	assert.equal(singleFreePrivate.isSingleFreeTier, true);
	assert.equal(singleFreePrivate.isSingleFreePublicFlow, false);
	assert.equal(singleFreePrivate.canAutoFollowSingleFreeTier, false);
	assert.equal(singleFreePrivate.shouldShowTierSelection, false);
	assert.equal(singleFreePrivate.shouldShowSelectionSummary, false);

	const multiTier = deriveMembershipFlowModel({
		program: { enabled: true, access_mode: 'public', contribution_mode: 'donation' },
		tiers: [freeTier, paidTier]
	});
	assert.equal(multiTier.isSingleFreeTier, false);
	assert.equal(multiTier.isFreeOnlyProgram, false);
	assert.equal(multiTier.shouldShowTierSelection, true);
	assert.equal(multiTier.shouldShowSelectionSummary, true);
	assert.equal(multiTier.shouldShowChangeTier, true);

	const customOnly = deriveMembershipFlowModel({
		program: { enabled: true, access_mode: 'public', contribution_mode: 'donation' },
		tiers: [customFreeTier]
	});
	assert.equal(customOnly.isSingleFreeTier, false);
	assert.equal(customOnly.isFreeOnlyProgram, false);
	assert.equal(customOnly.shouldShowTierSelection, true);
	assert.equal(customOnly.shouldShowSelectionSummary, true);

	assert.equal(normalizeProgramContributionMode('paid'), 'paid');
	assert.equal(normalizeProgramContributionMode('required_fee'), 'paid');
	assert.equal(normalizeProgramContributionMode('donation'), 'donation');
	assert.equal(isFreeOnlyMembershipProgram({ contribution_mode: 'donation' }, [freeTier]), true);
	assert.equal(isFreeOnlyMembershipProgram({ contribution_mode: 'paid' }, [freeTier]), false);
	assert.equal(isFreeOnlyMembershipProgram({ contribution_mode: 'donation' }, []), false);
});

test('resolveEffectiveMembershipPolicyMarkdown suppresses unmodified default policy on free-only programs only', () => {
	const freeTier = {
		id: 'tier_free',
		amount_cents: 0,
		monthly_amount_cents: 0,
		annual_amount_cents: 0,
		allow_custom_amount: false
	};
	const paidTier = {
		id: 'tier_paid',
		amount_cents: 2500,
		monthly_amount_cents: 0,
		annual_amount_cents: 0,
		allow_custom_amount: false
	};

	// Free-only program with unmodified default policy at version 1 -> suppressed
	assert.equal(
		resolveEffectiveMembershipPolicyMarkdown(
			{
				contribution_mode: 'donation',
				policy_markdown: DEFAULT_MEMBERSHIP_POLICY_MARKDOWN,
				policy_version: 1
			},
			[freeTier]
		),
		''
	);

	// Free-only program with custom policy text -> preserved
	assert.equal(
		resolveEffectiveMembershipPolicyMarkdown(
			{
				contribution_mode: 'donation',
				policy_markdown: '## Club Code of Conduct\nRide safely and respect all road users.',
				policy_version: 1
			},
			[freeTier]
		),
		'## Club Code of Conduct\nRide safely and respect all road users.'
	);

	// Free-only program with policy_version > 1 -> preserved
	assert.equal(
		resolveEffectiveMembershipPolicyMarkdown(
			{
				contribution_mode: 'donation',
				policy_markdown: DEFAULT_MEMBERSHIP_POLICY_MARKDOWN,
				policy_version: 2
			},
			[freeTier]
		),
		DEFAULT_MEMBERSHIP_POLICY_MARKDOWN
	);

	// Paid program with default policy -> preserved
	assert.equal(
		resolveEffectiveMembershipPolicyMarkdown(
			{
				contribution_mode: 'donation',
				policy_markdown: DEFAULT_MEMBERSHIP_POLICY_MARKDOWN,
				policy_version: 1
			},
			[paidTier]
		),
		DEFAULT_MEMBERSHIP_POLICY_MARKDOWN
	);
});

test('membership pages preserve contact stability, single-tier collapse, split handoff, and studio safeguards', () => {
	const root = path.resolve(import.meta.dirname, '..', '..');
	const membershipPage = fs.readFileSync(
		path.join(root, 'routes/groups/[slug]/membership/+page.svelte'),
		'utf8'
	);
	const joinPage = fs.readFileSync(path.join(root, 'routes/[siteSlug]/join/+page.svelte'), 'utf8');
	const studioPage = fs.readFileSync(
		path.join(root, 'routes/groups/[slug]/manage/membership/+page.svelte'),
		'utf8'
	);

	// 1. buildPaymentSignature must not include full_name, email, or phone
	const sigMatch = membershipPage.match(/function buildPaymentSignature\(\)\s*\{[\s\S]*?\n\t\}/);
	assert.ok(sigMatch, 'buildPaymentSignature should exist');
	assert.equal(sigMatch[0].includes('contactFullName'), false);
	assert.equal(sigMatch[0].includes('contactEmail'), false);
	assert.equal(sigMatch[0].includes('contactPhone'), false);

	// 2. finalize-payment-intent passes final profile details
	assert.ok(
		membershipPage.includes('/membership/finalize-payment-intent') &&
			membershipPage.includes('profile: buildProfilePayload()'),
		'finalize-payment-intent must send final contact profile'
	);

	// 3. Free-tier cancellation wording & accurate global profile backfill hint
	assert.ok(membershipPage.includes('Cancel this membership?'));
	assert.ok(
		membershipPage.includes('Blank global profile fields may be filled in') &&
			membershipPage.includes('without overwriting existing global profile details')
	);

	// 4. Split handoff layout and OFFICIAL WEBSITE row
	assert.ok(membershipPage.includes('handoff-primary-card'));
	assert.ok(membershipPage.includes('handoff-claim-sidebar'));
	assert.ok(membershipPage.includes('handoff-official-website-row'));

	// 5. Required custom application field markers and validation
	assert.ok(
		membershipPage.includes("aria-required={field.required === true ? 'true' : undefined}")
	);
	assert.ok(membershipPage.includes('validateRequiredApplicationFields'));

	// 6. Microsite join page streamlines single free tier with auto_follow=1
	assert.ok(joinPage.includes('name="auto_follow" value="1"'));
	assert.ok(joinPage.includes('deriveMembershipFlowModel'));
	assert.ok(joinPage.includes('resolveEffectiveMembershipPolicyMarkdown'));

	// 7. Studio tracks pending newField draft and collapses Custom Questions in public mode
	assert.ok(studioPage.includes('hasPendingNewFieldDraft'));
	assert.ok(studioPage.includes("program.access_mode === 'public'"));
	assert.ok(
		studioPage.includes(
			'Custom questions are only asked when access mode is set to Private (review required).'
		)
	);

	// 8. Inline Stripe setup surfaces errors with role="alert", retry button, and fallback prepare ordering
	const prepareMatch = membershipPage.match(
		/async function prepareInlinePaymentElement\([\s\S]*?\n\t\}/
	);
	assert.ok(prepareMatch, 'prepareInlinePaymentElement should exist');
	assert.ok(
		membershipPage.includes("let paymentPrepareError = $state('');"),
		'paymentPrepareError reactive state should be declared'
	);
	assert.ok(
		prepareMatch[0].includes('paymentPrepareError = errorMessage;'),
		'prepareInlinePaymentElement catch block should store error in paymentPrepareError even when quiet'
	);

	const inlinePaymentMatch = membershipPage.match(
		/\{#snippet inlineStripePaymentSection[\s\S]*?\{\/snippet\}/
	);
	assert.ok(inlinePaymentMatch, 'inlineStripePaymentSection snippet should exist');
	assert.ok(
		inlinePaymentMatch[0].includes('role="alert"') &&
			inlinePaymentMatch[0].includes('{paymentPrepareError}'),
		'inlineStripePaymentSection should render paymentPrepareError inside a role="alert" container'
	);
	assert.ok(
		inlinePaymentMatch[0].includes('disabled={preparingPayment}') &&
			inlinePaymentMatch[0].includes('prepareInlinePaymentElement({ quiet: false })'),
		'inlineStripePaymentSection should render a retry button disabled while preparingPayment'
	);

	const submitMatch = membershipPage.match(
		/async function submitInlinePayment\(\)\s*\{[\s\S]*?\n\t\}/
	);
	assert.ok(submitMatch, 'submitInlinePayment should exist');
	const prepareGuardIndex = submitMatch[0].indexOf(
		'!paymentFormReady || preparedPaymentSignature !== buildPaymentSignature()'
	);
	const completeGuardIndex = submitMatch[0].indexOf('if (!paymentFormComplete)');
	assert.ok(prepareGuardIndex !== -1, 'submitInlinePayment should check payment form readiness');
	assert.ok(completeGuardIndex !== -1, 'submitInlinePayment should check paymentFormComplete');
	assert.ok(
		prepareGuardIndex < completeGuardIndex,
		'submitInlinePayment should check readiness before !paymentFormComplete'
	);
});
