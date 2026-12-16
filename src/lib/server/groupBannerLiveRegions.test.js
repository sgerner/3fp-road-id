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

const { default: GroupsDirectoryPage } = await import('../../routes/groups/+page.svelte');
const { default: NewGroupPage } = await import('../../routes/groups/new/+page.svelte');
const { default: GroupProfilePage } = await import('../../routes/groups/[slug]/+page.svelte');
const { default: GroupMembershipPage } =
	await import('../../routes/groups/[slug]/membership/+page.svelte');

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

test('/groups/[slug] renders auth notice banners with role="alert" and hides ?auth=required when signed in', () => {
	mockPageState.url = new URL('https://3fp.org/groups/oakland-bike-east-bay-ca?auth=required');
	mockPageState.data = BASE_GROUP_PROFILE_DATA;

	const { body: requiredBody } = renderComponent(GroupProfilePage, {
		data: BASE_GROUP_PROFILE_DATA
	});
	const requiredDoc = parseDocument(requiredBody);
	const requiredAlerts = findTags(
		requiredDoc,
		(el) =>
			el.name === 'section' &&
			el.attribs.role === 'alert' &&
			getText(el).includes('Sign in to manage this group')
	);
	assert.equal(
		requiredAlerts.length,
		1,
		'Expected ?auth=required banner on /groups/[slug] to expose role="alert"'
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
	const forbiddenAlerts = findTags(
		forbiddenDoc,
		(el) =>
			el.name === 'section' &&
			el.attribs.role === 'alert' &&
			getText(el).includes("You don't have permission to edit this group.")
	);
	assert.equal(
		forbiddenAlerts.length,
		1,
		'Expected ?auth=forbidden banner on /groups/[slug] to expose role="alert"'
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
