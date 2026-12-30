import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DomUtils, parseDocument } from 'htmlparser2';
import { compile, compileModule } from 'svelte/compiler';
import { render } from 'svelte/server';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/** @type {{ url: URL, data: Record<string, any>, state: Record<string, any> }} */
const mockPageState = {
	url: new URL('https://3fp.org/groups'),
	data: { turnstileEnabled: false },
	state: {}
};

globalThis.__GROUP_BANNER_LIVE_REGIONS_MOCK_PAGE__ = mockPageState;

const VIRTUAL_MODULES = new Map([
	[
		'$app/state',
		'export const page = globalThis.__GROUP_BANNER_LIVE_REGIONS_MOCK_PAGE__; export const navigating = { to: null };'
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
				url: `virtual:group-banner-live-regions:${specifier}`,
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
		if (url.startsWith('virtual:group-banner-live-regions:')) {
			const key = url.slice('virtual:group-banner-live-regions:'.length);
			return {
				format: 'module',
				shortCircuit: true,
				source: VIRTUAL_MODULES.get(key) ?? 'export {};'
			};
		}
		if (url.endsWith('.svelte') && url.startsWith('file://')) {
			const filename = fileURLToPath(url);
			let source = fs.readFileSync(filename, 'utf8');
			if (filename.endsWith(path.join('groups', '[slug]', 'membership', '+page.svelte'))) {
				source = source.replace(
					"let paymentPrepareError = $state('');",
					"let paymentPrepareError = $state(globalThis.__GROUP_BANNER_LIVE_REGIONS_PAYMENT_PREPARE_ERROR__ || '');"
				);
			}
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

const { default: GroupsDirectoryPage } = await import('../../routes/groups/+page.svelte');
const { default: NewGroupPage } = await import('../../routes/groups/new/+page.svelte');
const { default: GroupProfilePage } = await import('../../routes/groups/[slug]/+page.svelte');
const { default: GroupMembershipPage } =
	await import('../../routes/groups/[slug]/membership/+page.svelte');
const { default: GroupManageMembershipPage } =
	await import('../../routes/groups/[slug]/manage/membership/+page.svelte');
const { default: GroupAccountingPage } =
	await import('../../routes/groups/[slug]/manage/accounting/+page.svelte');
const { default: RideDetailPage } = await import('../../routes/ride/[slug]/+page.svelte');
const { default: ProfilePage } = await import('../../routes/profile/+page.svelte');

/**
 * @param {any} component
 * @param {Record<string, any>} props
 */
function renderComponent(component, props) {
	return render(component, { props });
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
 * @param {string} routeLabel
 */
function assertCleanLiveRegions(doc, routeLabel) {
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
			`Expected no <a> or <button> inside [role="${region.attribs.role}"] on ${routeLabel}`
		);

		const nestedLiveRegions = DomUtils.findAll(
			(node) =>
				node.type === 'tag' && (node.attribs?.role === 'status' || node.attribs?.role === 'alert'),
			region.children || []
		);
		assert.equal(
			nestedLiveRegions.length,
			0,
			`Expected no nested live region inside [role="${region.attribs.role}"] on ${routeLabel}`
		);
	}
}

const BASE_MEMBERSHIP_DATA = {
	group: {
		id: 'group-tempe',
		slug: 'tempe-bicycle-action-group',
		name: 'Tempe Bicycle Action Group',
		website_url: 'https://biketempe.org',
		logo_url: null,
		how_to_join_instructions: null
	},
	is_claimed: true,
	program_data: {
		program: {
			id: 'program-tempe',
			group_id: 'group-tempe',
			enabled: true,
			access_mode: 'public',
			default_tier_id: 'tier-follow',
			cta_label: null,
			contribution_mode: 'donation',
			policy_markdown: null
		},
		tiers: [
			{
				id: 'tier-follow',
				name: 'Follow',
				description: 'Stay up to date with rides and advocacy updates.',
				billing_type: 'recurring',
				amount_cents: 0,
				monthly_amount_cents: 0,
				annual_amount_cents: 0,
				allow_custom_amount: false,
				is_active: true,
				sort_order: 0
			}
		],
		form_fields: [],
		stripe_connection: null
	},
	my_applications: [],
	my_memberships: [],
	my_tier_change_requests: [],
	current_user_profile: null,
	current_user_email: null,
	handoff_contact: null,
	current_user_id: null,
	has_stripe_subscription: false,
	payment_redirect: null,
	turnstile_enabled: false
};

test('/groups/[slug]/membership renders statusMessage with role="status" and statusError with role="alert"', () => {
	mockPageState.url = new URL('https://3fp.org/groups/tempe-bicycle-action-group/membership');

	const { body: successBody } = renderComponent(GroupMembershipPage, {
		data: {
			...BASE_MEMBERSHIP_DATA,
			payment_redirect: { completed: true }
		}
	});
	const successDoc = parseDocument(successBody);
	const statusBanners = findTags(
		successDoc,
		(el) =>
			el.name === 'div' &&
			el.attribs.role === 'status' &&
			/\bstatus-banner\b/.test(el.attribs.class || '') &&
			getText(el).includes('Membership activated.')
	);
	assert.equal(
		statusBanners.length,
		1,
		'Expected statusMessage banner on /groups/[slug]/membership to expose role="status"'
	);

	const { body: errorBody } = renderComponent(GroupMembershipPage, {
		data: {
			...BASE_MEMBERSHIP_DATA,
			payment_redirect: { status: 'failed', error: 'Card was declined.' }
		}
	});
	const errorDoc = parseDocument(errorBody);
	const errorBanners = findTags(
		errorDoc,
		(el) =>
			el.name === 'div' &&
			el.attribs.role === 'alert' &&
			/\bstatus-banner\b/.test(el.attribs.class || '') &&
			getText(el).includes('Card was declined.')
	);
	assert.equal(
		errorBanners.length,
		1,
		'Expected statusError banner on /groups/[slug]/membership to expose role="alert"'
	);
});

test('/groups/new renders form?.error banner with role="alert"', () => {
	mockPageState.url = new URL('https://3fp.org/groups/new');

	const { body } = renderComponent(NewGroupPage, {
		data: {
			groupsNavUser: { id: 'u-1', email: 'alex@example.com' },
			group_types: [],
			audience_focuses: [],
			riding_disciplines: [],
			skill_levels: []
		},
		form: {
			error: 'Group name is required.'
		}
	});
	const doc = parseDocument(body);
	const errorAlerts = findTags(
		doc,
		(el) =>
			el.name === 'div' &&
			el.attribs.role === 'alert' &&
			getText(el).includes('Group name is required.')
	);
	assert.equal(
		errorAlerts.length,
		1,
		'Expected form?.error banner on /groups/new to expose role="alert"'
	);
});

test('/groups renders data.error banner with role="alert"', () => {
	mockPageState.url = new URL('https://3fp.org/groups');

	const { body } = renderComponent(GroupsDirectoryPage, {
		data: {
			error: 'Unable to load groups right now.',
			groups: [],
			totalGroups: 0,
			filters: {},
			group_types: [],
			audience_focuses: [],
			riding_disciplines: [],
			skill_levels: [],
			countries: [],
			states: [],
			facets: {}
		}
	});
	const doc = parseDocument(body);
	const errorAlerts = findTags(
		doc,
		(el) =>
			el.name === 'div' &&
			el.attribs.role === 'alert' &&
			getText(el).includes('Unable to load groups right now.')
	);
	assert.equal(
		errorAlerts.length,
		1,
		'Expected data.error banner on /groups to expose role="alert"'
	);
});

const BASE_GROUP_PROFILE_DATA = {
	group: {
		id: 'group-oakland',
		slug: 'oakland-bike-east-bay-ca',
		name: 'Bike East Bay',
		description: 'Advocating for safe biking across the East Bay.',
		city: 'Oakland',
		state_region: 'CA',
		country: 'US',
		website_url: 'https://bikeeastbay.org',
		logo_url: null,
		cover_photo_url: null
	},
	is_claimed: true,
	user: null,
	turnstileEnabled: false,
	group_types: [],
	audience_focuses: [],
	riding_disciplines: [],
	skill_levels: [],
	selected: {},
	rides: [],
	volunteer_events: [],
	group_news_posts: [],
	accounting_public_reports: [],
	asset_buckets: []
};

test('/groups/[slug] scopes auth notice role="alert" to text-only elements and hides ?auth=required when signed in', () => {
	mockPageState.url = new URL('https://3fp.org/groups/oakland-bike-east-bay-ca?auth=required');
	mockPageState.data = BASE_GROUP_PROFILE_DATA;

	const { body: requiredBody } = renderComponent(GroupProfilePage, {
		data: BASE_GROUP_PROFILE_DATA
	});
	const requiredDoc = parseDocument(requiredBody);
	assertCleanLiveRegions(requiredDoc, '/groups/[slug]?auth=required');

	const requiredSections = findTags(
		requiredDoc,
		(el) => el.name === 'section' && getText(el).includes('Sign in to manage this group')
	);
	assert.equal(
		requiredSections.length,
		1,
		'Expected ?auth=required section to render on /groups/[slug]'
	);
	assert.equal(
		requiredSections[0].attribs.role,
		undefined,
		'Expected outer ?auth=required section not to carry role="alert"'
	);

	const requiredAlerts = findTags(
		requiredDoc,
		(el) =>
			el.name === 'div' &&
			el.attribs.role === 'alert' &&
			getText(el).includes('Sign in to manage this group')
	);
	assert.equal(
		requiredAlerts.length,
		1,
		'Expected text-only <div role="alert"> for ?auth=required banner on /groups/[slug]'
	);

	const signInButtons = DomUtils.findAll(
		(el) => el.type === 'tag' && el.name === 'button' && getText(el) === 'Sign in',
		requiredSections[0].children || []
	);
	assert.equal(
		signInButtons.length,
		1,
		'Expected Sign in button to remain rendered outside role="alert" inside auth notice section'
	);

	const signedInData = {
		...BASE_GROUP_PROFILE_DATA,
		user: { id: 'user-1', email: 'rider@example.com' }
	};
	mockPageState.data = signedInData;
	const { body: signedInBody } = renderComponent(GroupProfilePage, {
		data: signedInData
	});
	const signedInDoc = parseDocument(signedInBody);
	const hiddenRequiredAlerts = findTags(
		signedInDoc,
		(el) => el.name === 'section' && getText(el).includes('Sign in to manage this group')
	);
	assert.equal(
		hiddenRequiredAlerts.length,
		0,
		'Expected ?auth=required banner on /groups/[slug] to stay hidden when data.user.id is present'
	);

	mockPageState.url = new URL('https://3fp.org/groups/oakland-bike-east-bay-ca?auth=forbidden');
	const { body: forbiddenBody } = renderComponent(GroupProfilePage, {
		data: signedInData
	});
	const forbiddenDoc = parseDocument(forbiddenBody);
	assertCleanLiveRegions(forbiddenDoc, '/groups/[slug]?auth=forbidden');

	const forbiddenSections = findTags(
		forbiddenDoc,
		(el) =>
			el.name === 'section' && getText(el).includes("You don't have permission to edit this group.")
	);
	assert.equal(
		forbiddenSections.length,
		1,
		'Expected ?auth=forbidden section to render on /groups/[slug]'
	);
	assert.equal(
		forbiddenSections[0].attribs.role,
		undefined,
		'Expected outer ?auth=forbidden section not to carry role="alert"'
	);

	const forbiddenAlerts = findTags(
		forbiddenDoc,
		(el) =>
			el.name === 'div' &&
			el.attribs.role === 'alert' &&
			getText(el).includes("You don't have permission to edit this group.")
	);
	assert.equal(
		forbiddenAlerts.length,
		1,
		'Expected text-only <div role="alert"> for ?auth=forbidden banner on /groups/[slug]'
	);
});

test('/groups/[slug] renders follow success with role="status" and follow errors with role="alert"', () => {
	mockPageState.url = new URL('https://3fp.org/groups/oakland-bike-east-bay-ca?follow=success');
	mockPageState.data = BASE_GROUP_PROFILE_DATA;

	const { body: successBody } = renderComponent(GroupProfilePage, {
		data: BASE_GROUP_PROFILE_DATA
	});
	const successDoc = parseDocument(successBody);
	const successBanners = findTags(
		successDoc,
		(el) =>
			el.name === 'section' &&
			el.attribs.role === 'status' &&
			getText(el).includes("You're now following this group.")
	);
	assert.equal(
		successBanners.length,
		1,
		'Expected ?follow=success banner on /groups/[slug] to expose role="status"'
	);

	mockPageState.url = new URL('https://3fp.org/groups/oakland-bike-east-bay-ca?follow=error');
	const { body: defaultErrorBody } = renderComponent(GroupProfilePage, {
		data: BASE_GROUP_PROFILE_DATA
	});
	const defaultErrorDoc = parseDocument(defaultErrorBody);
	const defaultErrorBanners = findTags(
		defaultErrorDoc,
		(el) =>
			el.name === 'section' &&
			el.attribs.role === 'alert' &&
			getText(el).includes('Unable to complete follow.')
	);
	assert.equal(
		defaultErrorBanners.length,
		1,
		'Expected ?follow=error banner on /groups/[slug] to expose role="alert"'
	);

	mockPageState.url = new URL(
		'https://3fp.org/groups/oakland-bike-east-bay-ca?follow=error&follow_msg=Membership+tier+is+unavailable.'
	);
	const { body: customErrorBody } = renderComponent(GroupProfilePage, {
		data: BASE_GROUP_PROFILE_DATA
	});
	const customErrorDoc = parseDocument(customErrorBody);
	const customErrorBanners = findTags(
		customErrorDoc,
		(el) =>
			el.name === 'section' &&
			el.attribs.role === 'alert' &&
			getText(el).includes('Membership tier is unavailable.')
	);
	assert.equal(
		customErrorBanners.length,
		1,
		'Expected ?follow=error with follow_msg on /groups/[slug] to render inside role="alert"'
	);
});

const BASE_RIDE_DETAIL_DATA = {
	ride: {
		activity: {
			id: 'ride-1',
			slug: 'tempe-sunrise-loop',
			title: 'Tempe Sunrise Loop',
			summary: 'Friendly morning spin around Tempe Town Lake.',
			description: 'Meet near the boathouse for a steady social pace.',
			timezone: 'America/Phoenix',
			start_location_name: 'Tempe Town Lake Marina',
			start_location_address: '550 E Tempe Town Lake, Tempe, AZ',
			host_user_id: null,
			host_group_id: null
		},
		rideDetails: {
			image_urls: []
		},
		occurrences: [
			{
				id: 'occ-1',
				starts_at: '2026-12-28T14:00:00.000Z',
				ends_at: '2026-12-28T16:00:00.000Z',
				status: 'scheduled'
			}
		],
		difficultyLevels: [],
		ridingDisciplines: [],
		recurrenceRule: null
	},
	canManage: false,
	initialOccurrenceId: 'occ-1',
	isSponsorshipPreview: false,
	sponsorshipPreviewRequest: null,
	currentUser: null
};

test('/ride/[slug] scopes sponsorship preview live region to text and enforces min-h-11 on ride actions', () => {
	mockPageState.url = new URL('https://3fp.org/ride/tempe-sunrise-loop?preview=1');
	const previewData = {
		...BASE_RIDE_DETAIL_DATA,
		isSponsorshipPreview: true,
		sponsorshipPreviewRequest: {
			groupName: 'Tempe Bicycle Action Group',
			groupSlug: 'tempe-bicycle-action-group'
		}
	};
	mockPageState.data = previewData;

	const { body: previewBody } = renderComponent(RideDetailPage, {
		data: previewData
	});
	const previewDoc = parseDocument(previewBody);
	assertCleanLiveRegions(previewDoc, '/ride/[slug] (sponsorship preview)');

	const previewSections = findTags(
		previewDoc,
		(el) => el.name === 'section' && el.attribs['aria-label'] === 'Draft sponsorship preview'
	);
	assert.equal(previewSections.length, 1, 'Expected Draft sponsorship preview landmark section');
	assert.equal(
		previewSections[0].attribs.role,
		undefined,
		'Expected outer Draft sponsorship preview section not to carry role="status"'
	);

	const previewStatusBlocks = findTags(
		previewDoc,
		(el) =>
			el.name === 'div' &&
			el.attribs.role === 'status' &&
			getText(el).includes('Read-only sponsorship preview')
	);
	assert.equal(
		previewStatusBlocks.length,
		1,
		'Expected inner status div with role="status" inside Draft sponsorship preview'
	);

	const backLinks = findTags(
		previewDoc,
		(el) => el.name === 'a' && getText(el).includes('Back to sponsorship queue')
	);
	assert.equal(backLinks.length, 1, 'Expected Back to sponsorship queue link');
	assert.match(
		backLinks[0].attribs.class || '',
		/\bmin-h-11\b/,
		'Expected Back to sponsorship queue link to include min-h-11'
	);

	mockPageState.url = new URL('https://3fp.org/ride/tempe-sunrise-loop');
	mockPageState.data = BASE_RIDE_DETAIL_DATA;
	const { body: unclaimedBody } = renderComponent(RideDetailPage, {
		data: BASE_RIDE_DETAIL_DATA
	});
	const unclaimedDoc = parseDocument(unclaimedBody);
	assertCleanLiveRegions(unclaimedDoc, '/ride/[slug] (unclaimed)');

	const loginClaimButtons = findTags(
		unclaimedDoc,
		(el) => el.name === 'button' && getText(el) === 'Log in to claim this ride'
	);
	assert.equal(loginClaimButtons.length, 1, 'Expected Log in to claim this ride button');
	const loginClaimClasses = loginClaimButtons[0].attribs.class || '';
	assert.match(loginClaimClasses, /\bmin-h-11\b/, 'Expected claim button to include min-h-11');
	assert.match(
		loginClaimClasses,
		/\binline-flex\b/,
		'Expected claim button to include inline-flex'
	);
	assert.match(
		loginClaimClasses,
		/\bitems-center\b/,
		'Expected claim button to include items-center'
	);
	assert.match(
		loginClaimClasses,
		/\bjustify-center\b/,
		'Expected claim button to include justify-center'
	);
});

test('/groups/[slug] scopes already-claimed banner role="status" to text block outside Manage Group link', () => {
	mockPageState.url = new URL('https://3fp.org/groups/oakland-bike-east-bay-ca?claim=1');
	const claimedManagerData = {
		...BASE_GROUP_PROFILE_DATA,
		is_claimed: true,
		can_edit: true,
		user: { id: 'user-1', email: 'manager@example.com' }
	};
	mockPageState.data = claimedManagerData;

	const { body } = renderComponent(GroupProfilePage, {
		data: claimedManagerData
	});
	const doc = parseDocument(body);
	assertCleanLiveRegions(doc, '/groups/[slug]?claim=1');

	const claimSections = findTags(
		doc,
		(el) => el.name === 'section' && el.attribs['aria-labelledby'] === 'claim-heading'
	);
	assert.equal(claimSections.length, 1, 'Expected already-claimed section landmark');
	assert.equal(
		claimSections[0].attribs.role,
		undefined,
		'Expected outer already-claimed section not to carry role="status"'
	);

	const claimStatusBlocks = findTags(
		doc,
		(el) =>
			el.name === 'div' &&
			el.attribs.role === 'status' &&
			getText(el).includes('This group already has an owner')
	);
	assert.equal(
		claimStatusBlocks.length,
		1,
		'Expected inner status div with role="status" for already-claimed message'
	);

	const manageLinks = DomUtils.findAll(
		(el) => el.type === 'tag' && el.name === 'a' && getText(el).includes('Manage Group'),
		claimSections[0].children || []
	);
	assert.equal(
		manageLinks.length,
		1,
		'Expected Manage Group link to remain rendered inside already-claimed section'
	);
});

test('/groups/[slug]/manage/accounting separates status, alert, and receipt button with no nested live regions', () => {
	mockPageState.url = new URL('https://3fp.org/groups/oakland-bike-east-bay-ca/manage/accounting');
	const accountingData = {
		group: {
			id: 'group-oakland',
			slug: 'oakland-bike-east-bay-ca',
			name: 'Bike East Bay'
		},
		settings: {
			currency: 'usd',
			public_visibility: {}
		},
		accounts: [],
		entries: [],
		feed_items: [],
		provider_accounts: [],
		receipts: [],
		audit_events: [],
		stripe_connection: null,
		accounting_error: null
	};
	mockPageState.data = accountingData;

	const { body } = renderComponent(GroupAccountingPage, {
		data: accountingData,
		form: {
			accounting_success: true,
			accounting_warning: 'Receipt upload failed; please attach it manually.'
		}
	});
	const doc = parseDocument(body);
	assertCleanLiveRegions(doc, '/groups/[slug]/manage/accounting');

	const statusParagraphs = findTags(
		doc,
		(el) => el.name === 'p' && el.attribs.role === 'status' && getText(el) === 'Saved successfully.'
	);
	assert.equal(
		statusParagraphs.length,
		1,
		'Expected <p role="status">Saved successfully.</p> in accounting success banner'
	);

	const warningAlerts = findTags(
		doc,
		(el) =>
			el.name === 'p' &&
			el.attribs.role === 'alert' &&
			getText(el) === 'Receipt upload failed; please attach it manually.'
	);
	assert.equal(
		warningAlerts.length,
		1,
		'Expected <p role="alert"> for accounting_warning in accounting success banner'
	);

	const attachButtons = findTags(
		doc,
		(el) => el.name === 'button' && getText(el) === 'Attach receipt to saved transaction'
	);
	assert.equal(
		attachButtons.length,
		1,
		'Expected Attach receipt to saved transaction button as sibling of warning alert'
	);
	const attachBtnClasses = attachButtons[0].attribs.class || '';
	assert.match(attachBtnClasses, /\bbtn\b/, 'Expected receipt button to keep .btn class');
	assert.match(attachBtnClasses, /\bbtn-sm\b/, 'Expected receipt button to keep .btn-sm class');
});

const BASE_PROFILE_DATA = {
	currentUser: { id: 'user-profile-1', email: 'maya@3fp.org' },
	profile: {
		full_name: 'Maya Chen',
		phone: '+14805550101',
		bio: '',
		avatar_url: ''
	},
	roadIdProfile: {
		user_id: 'user-profile-1',
		full_name: 'Maya Chen',
		phone: '+14805550101',
		blood_type: 'O+',
		allergies: '',
		medication: ''
	},
	context: {
		location: '',
		interests: [],
		recommendation_focus: []
	},
	emergencyContacts: [],
	linkedCodes: [{ code: '3FP-TEST-101', created_at: '2026-12-01T00:00:00.000Z' }],
	claimedCodes: ['3FP-TEST-101'],
	claimedCode: null,
	smsPreferences: {
		phone: '+14805550101',
		status: 'active',
		ride_reminders: true,
		volunteer_reminders: false,
		admin_messages: false,
		bike_valet_messages: false
	},
	hasSmsSubscription: true,
	recommendationOptions: [],
	interestSuggestions: [],
	publicOrigin: 'https://3fp.org'
};

test('/profile scopes blocked SMS and Bracelet Linked role="status" live regions to text-only elements', () => {
	mockPageState.url = new URL('https://3fp.org/profile#sms');
	const blockedSmsData = {
		...BASE_PROFILE_DATA,
		smsPreferences: {
			...BASE_PROFILE_DATA.smsPreferences,
			status: 'blocked'
		}
	};
	mockPageState.data = blockedSmsData;

	const { body: blockedBody } = renderComponent(ProfilePage, {
		data: blockedSmsData
	});
	const blockedDoc = parseDocument(blockedBody);
	assertCleanLiveRegions(blockedDoc, '/profile#sms (blocked SMS)');

	const blockedStatusHeadings = findTags(
		blockedDoc,
		(el) =>
			el.name === 'p' &&
			el.attribs.role === 'status' &&
			getText(el) === 'SMS cannot be enabled for this number'
	);
	assert.equal(
		blockedStatusHeadings.length,
		1,
		'Expected blocked SMS status heading <p role="status"> on /profile'
	);
	assert.equal(
		blockedStatusHeadings[0].parent?.attribs?.role,
		undefined,
		'Expected outer blocked SMS card container not to carry role="status"'
	);

	const supportLinks = findTags(
		blockedDoc,
		(el) => el.name === 'a' && el.attribs.href === 'mailto:hi@3fp.org'
	);
	assert.equal(
		supportLinks.length,
		1,
		'Expected mailto:hi@3fp.org support link to remain rendered outside role="status"'
	);

	mockPageState.url = new URL('https://3fp.org/profile?claimed=3FP-TEST-101');
	const claimedData = {
		...BASE_PROFILE_DATA,
		claimedCode: '3FP-TEST-101'
	};
	mockPageState.data = claimedData;

	const { body: claimedBody } = renderComponent(ProfilePage, {
		data: claimedData
	});
	const claimedDoc = parseDocument(claimedBody);
	assertCleanLiveRegions(claimedDoc, '/profile?claimed=3FP-TEST-101 (Bracelet Linked)');

	const braceletStatusBlocks = findTags(
		claimedDoc,
		(el) =>
			el.name === 'div' &&
			el.attribs.role === 'status' &&
			getText(el).includes('Bracelet Linked') &&
			getText(el).includes('3FP-TEST-101')
	);
	assert.equal(
		braceletStatusBlocks.length,
		1,
		'Expected inner <div role="status"> for Bracelet Linked message on /profile'
	);
	assert.equal(
		braceletStatusBlocks[0].parent?.attribs?.role,
		undefined,
		'Expected outer Bracelet Linked banner container not to carry role="status"'
	);

	const previewLinks = findTags(
		claimedDoc,
		(el) =>
			el.name === 'a' &&
			el.attribs.href === '/roadid/3FP-TEST-101' &&
			getText(el).includes('Preview bracelet')
	);
	assert.equal(
		previewLinks.length,
		1,
		'Expected Preview bracelet link to remain rendered as a sibling outside role="status"'
	);
});

test('/groups/[slug]/manage/membership scopes stripe-connect-banner role="alert" to text outside Connect Stripe link', () => {
	mockPageState.url = new URL(
		'https://3fp.org/groups/tempe-bicycle-action-group/manage/membership?view=program'
	);
	const manageMembershipData = {
		slug: 'tempe-bicycle-action-group',
		program_data: {
			group: {
				id: 'group-tempe',
				slug: 'tempe-bicycle-action-group',
				name: 'Tempe Bicycle Action Group'
			},
			program: {
				id: 'program-tempe',
				group_id: 'group-tempe',
				enabled: true,
				access_mode: 'public',
				cta_label: 'Join',
				contribution_mode: 'paid',
				default_tier_id: 'tier-supporter',
				policy_markdown: null,
				policy_version: 1
			},
			tiers: [
				{
					id: 'tier-supporter',
					name: 'Supporter',
					description: 'Support local advocacy.',
					monthly_amount_cents: 1000,
					annual_amount_cents: 10000,
					allow_custom_amount: false,
					is_active: true,
					is_default: true,
					sort_order: 0
				}
			],
			form_fields: [],
			stripe_connection: {
				connected: false,
				charges_enabled: false
			}
		},
		members_data: {
			members: [],
			applications: [],
			tier_change_requests: []
		}
	};
	mockPageState.data = manageMembershipData;

	const { body } = renderComponent(GroupManageMembershipPage, {
		data: manageMembershipData
	});
	const doc = parseDocument(body);
	assertCleanLiveRegions(doc, '/groups/[slug]/manage/membership (Stripe connect warning)');

	const banners = findTags(
		doc,
		(el) => el.name === 'div' && /\bstripe-connect-banner\b/.test(el.attribs.class || '')
	);
	assert.equal(banners.length, 1, 'Expected .stripe-connect-banner container to render');
	assert.equal(
		banners[0].attribs.role,
		undefined,
		'Expected outer .stripe-connect-banner container not to carry role="alert"'
	);

	const alertWrappers = DomUtils.findAll(
		(el) =>
			el.type === 'tag' &&
			el.name === 'div' &&
			el.attribs.role === 'alert' &&
			getText(el).includes('Connect Stripe to accept paid memberships') &&
			getText(el).includes('Members cannot complete payment until Stripe is connected.'),
		banners[0].children || []
	);
	assert.equal(
		alertWrappers.length,
		1,
		'Expected text-only <div role="alert"> inside .stripe-connect-banner'
	);

	const connectLinks = DomUtils.findAll(
		(el) =>
			el.type === 'tag' &&
			el.name === 'a' &&
			/\bstripe-connect-action\b/.test(el.attribs.class || '') &&
			getText(el).includes('Connect Stripe'),
		banners[0].children || []
	);
	assert.equal(
		connectLinks.length,
		1,
		'Expected Connect Stripe link to remain rendered outside role="alert"'
	);
});

test('/groups/[slug]/membership scopes stripe-error role="alert" to .stripe-error-message outside Retry Payment Setup button', () => {
	mockPageState.url = new URL('https://3fp.org/groups/tempe-bicycle-action-group/membership');
	const paidMembershipData = {
		...BASE_MEMBERSHIP_DATA,
		current_user_id: 'user-member-1',
		current_user_email: 'member@example.com',
		current_user_profile: {
			full_name: 'Alex Rider',
			email: 'member@example.com',
			phone: '+14805550199'
		},
		program_data: {
			...BASE_MEMBERSHIP_DATA.program_data,
			program: {
				...BASE_MEMBERSHIP_DATA.program_data.program,
				default_tier_id: 'tier-supporter',
				contribution_mode: 'paid'
			},
			tiers: [
				{
					id: 'tier-supporter',
					name: 'Supporter',
					description: 'Support local rides and advocacy.',
					billing_type: 'recurring',
					amount_cents: 1000,
					monthly_amount_cents: 1000,
					annual_amount_cents: 10000,
					allow_custom_amount: false,
					is_active: true,
					sort_order: 0
				}
			],
			stripe_connection: {
				connected: true,
				charges_enabled: true
			}
		}
	};
	mockPageState.data = paidMembershipData;

	const globalScope = /** @type {any} */ (globalThis);
	globalScope.__GROUP_BANNER_LIVE_REGIONS_PAYMENT_PREPARE_ERROR__ =
		'Unable to load Stripe payment form.';
	try {
		const { body } = renderComponent(GroupMembershipPage, {
			data: paidMembershipData
		});
		const doc = parseDocument(body);
		assertCleanLiveRegions(doc, '/groups/[slug]/membership (payment prepare error)');

		const stripeErrors = findTags(
			doc,
			(el) => el.name === 'div' && (el.attribs.class || '').split(/\s+/).includes('stripe-error')
		);
		assert.equal(stripeErrors.length, 1, 'Expected .stripe-error container to render');
		assert.equal(
			stripeErrors[0].attribs.role,
			undefined,
			'Expected outer .stripe-error container not to carry role="alert"'
		);

		const errorMessages = DomUtils.findAll(
			(el) =>
				el.type === 'tag' &&
				el.name === 'div' &&
				/\bstripe-error-message\b/.test(el.attribs.class || '') &&
				el.attribs.role === 'alert' &&
				getText(el).includes('Unable to load Stripe payment form.'),
			stripeErrors[0].children || []
		);
		assert.equal(
			errorMessages.length,
			1,
			'Expected .stripe-error-message to carry role="alert" with error text'
		);

		const retryButtons = DomUtils.findAll(
			(el) => el.type === 'tag' && el.name === 'button' && getText(el) === 'Retry Payment Setup',
			stripeErrors[0].children || []
		);
		assert.equal(
			retryButtons.length,
			1,
			'Expected Retry Payment Setup button to remain rendered as a sibling outside role="alert"'
		);
	} finally {
		globalScope.__GROUP_BANNER_LIVE_REGIONS_PAYMENT_PREPARE_ERROR__ = '';
	}
});
