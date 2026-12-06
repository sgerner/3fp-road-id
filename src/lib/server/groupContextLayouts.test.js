import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRawSnippet } from 'svelte';
import { compile } from 'svelte/compiler';
import { render } from 'svelte/server';
import {
	buildGroupManageHref,
	buildGroupNewsHref,
	buildGroupProfileHref,
	buildVolunteerGroupHref,
	resolveGroupsLayoutContext,
	resolveVolunteerLayoutGroupContext
} from '#lib/groups/groupContext.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/** @type {{ url: URL, data: Record<string, any> }} */
const mockPageState = {
	url: new URL('https://3fp.org/groups'),
	data: {}
};

const APP_STATE_VIRTUAL_URL = 'virtual:sveltekit-app-state';

/** @type {Record<string, any>} */
globalThis.__MOCK_PAGE_STATE__ = mockPageState;

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === '$app/state') {
			return {
				url: APP_STATE_VIRTUAL_URL,
				shortCircuit: true
			};
		}
		if (specifier.startsWith('#lib/') && !path.extname(specifier)) {
			const relPath = specifier.slice('#lib/'.length);
			for (const ext of ['.js', '.svelte']) {
				const candidate = path.join(repoRoot, 'src/lib', `${relPath}${ext}`);
				if (fs.existsSync(candidate)) {
					return {
						url: pathToFileURL(candidate).href,
						shortCircuit: true
					};
				}
			}
		}
		return nextResolve(specifier, context);
	},
	load(url, context, nextLoad) {
		if (url === APP_STATE_VIRTUAL_URL) {
			return {
				format: 'module',
				shortCircuit: true,
				source: 'export const page = globalThis.__MOCK_PAGE_STATE__;'
			};
		}
		if (url.endsWith('.svelte')) {
			const filename = fileURLToPath(url);
			const source = fs.readFileSync(filename, 'utf8');
			const compiled = compile(source, { generate: 'server', filename });
			assert.equal(compiled.warnings.length, 0, `unexpected compiler warnings in ${filename}`);
			return { format: 'module', shortCircuit: true, source: compiled.js.code };
		}
		return nextLoad(url, context);
	}
});

const { default: GroupsLayout } = await import('../../routes/groups/+layout.svelte');
const { default: VolunteerLayout } = await import('../../routes/volunteer/+layout.svelte');
const { default: GroupHeroCard } = await import('#lib/components/groups/GroupHeroCard.svelte');
const { default: SecondarySectionNav } =
	await import('#lib/components/ui/SecondarySectionNav.svelte');

/**
 * @param {string} body
 * @param {string} ariaLabel
 */
function parseNavLinks(body, ariaLabel) {
	const escaped = ariaLabel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const navMatch = body.match(
		new RegExp(`<nav\\b[^>]*aria-label="${escaped}"[^>]*>([\\s\\S]*?)<\\/nav>`)
	);
	assert.ok(navMatch, `expected <nav aria-label="${ariaLabel}">`);
	return [...navMatch[1].matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)].map(([, attrs, inner]) => ({
		href: attrs.match(/\bhref="([^"]+)"/)?.[1] ?? '',
		ariaCurrent: attrs.match(/\baria-current="([^"]*)"/)?.[1] ?? null,
		text: inner
			.replace(/<!--[\s\S]*?-->/g, '')
			.replace(/<[^>]+>/g, '')
			.trim()
	}));
}

/**
 * @param {string} body
 */
function parseAllAnchors(body) {
	return [...body.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)].map(([, attrs, inner]) => ({
		href: attrs.match(/\bhref="([^"]+)"/)?.[1] ?? '',
		target: attrs.match(/\btarget="([^"]+)"/)?.[1] ?? null,
		className: attrs.match(/\bclass="([^"]+)"/)?.[1] ?? '',
		text: inner
			.replace(/<!--[\s\S]*?-->/g, '')
			.replace(/<[^>]+>/g, '')
			.trim()
	}));
}

const sampleChildren = createRawSnippet(() => ({
	render: () => '<div data-slot="child">Child route content</div>'
}));

const sampleGroup = {
	id: 'group-tbag',
	slug: 'tempe-bicycle-action-group',
	name: 'Tempe Bicycle Action Group',
	tagline: 'Advocating for everyday riders in Tempe.',
	city: 'Tempe',
	state_region: 'AZ',
	country: 'USA'
};

test('groupContext path builders encode slugs and handle blank values safely', () => {
	assert.equal(
		buildGroupProfileHref('tempe-bicycle-action-group'),
		'/groups/tempe-bicycle-action-group'
	);
	assert.equal(
		buildGroupNewsHref('tempe-bicycle-action-group'),
		'/groups/tempe-bicycle-action-group/news'
	);
	assert.equal(
		buildVolunteerGroupHref('tempe-bicycle-action-group'),
		'/volunteer/groups/tempe-bicycle-action-group'
	);
	assert.equal(
		buildGroupManageHref('tempe-bicycle-action-group'),
		'/groups/tempe-bicycle-action-group/manage'
	);
	assert.equal(buildGroupProfileHref('velo club/east'), '/groups/velo%20club%2Feast');
	assert.equal(buildGroupNewsHref('velo club/east'), '/groups/velo%20club%2Feast/news');
	assert.equal(buildGroupProfileHref(''), '');
	assert.equal(buildGroupNewsHref(''), '');
	assert.equal(buildVolunteerGroupHref(null), '');
	assert.equal(buildGroupManageHref('   '), '');
});

test('Groups layout omits Volunteer Opportunities when zero upcoming events exist and renders it when upcoming events exist across profile, subpages, donate, and loaded reports', () => {
	const routeCases = [
		{
			pathname: '/groups/tempe-bicycle-action-group',
			pageData: { group: sampleGroup, volunteer_events: [] },
			expectedActiveHref: '/groups/tempe-bicycle-action-group'
		},
		{
			pathname: '/groups/tempe-bicycle-action-group/membership',
			pageData: { group: sampleGroup },
			expectedActiveHref: null
		},
		{
			pathname: '/groups/tempe-bicycle-action-group/news',
			pageData: { group: sampleGroup, can_edit: false },
			expectedActiveHref: '/groups/tempe-bicycle-action-group/news'
		},
		{
			pathname: '/groups/tempe-bicycle-action-group/assets',
			pageData: { group: sampleGroup, can_edit: false },
			expectedActiveHref: null
		},
		{
			pathname: '/groups/tempe-bicycle-action-group/donate',
			pageData: {
				recipient: {
					type: 'group',
					label: sampleGroup.name,
					group: { id: sampleGroup.id, slug: sampleGroup.slug, name: sampleGroup.name }
				},
				showManageMain: false,
				isAdmin: false
			},
			expectedActiveHref: null
		},
		{
			pathname: '/groups/tempe-bicycle-action-group/social',
			pageData: {
				group: sampleGroup,
				is_claimed: true,
				is_social_manager: false,
				can_manage_social: false,
				is_admin: false
			},
			expectedActiveHref: null
		},
		{
			pathname: '/groups/tempe-bicycle-action-group/reports/2026-q3',
			pageData: { group: sampleGroup, report: { slug: '2026-q3', title: 'Q3 Report' } },
			expectedActiveHref: null
		}
	];

	for (const routeCase of routeCases) {
		mockPageState.url = new URL(`https://3fp.org${routeCase.pathname}`);
		mockPageState.data = routeCase.pageData;

		const zeroEventRender = render(GroupsLayout, {
			props: {
				data: {
					groupsNavUser: null,
					groupsNavOwnedGroups: [],
					groupsNavVolunteerGroupId: sampleGroup.id,
					groupsNavVolunteerSlug: sampleGroup.slug,
					groupsNavHasUpcomingVolunteerEvents: false,
					isAdmin: false,
					ownedGroups: []
				},
				children: sampleChildren
			}
		});

		const isNewsPathname = routeCase.pathname === '/groups/tempe-bicycle-action-group/news';
		const zeroEventLinks = parseNavLinks(zeroEventRender.body, 'Groups secondary navigation');
		assert.deepEqual(
			zeroEventLinks.map((item) => ({
				href: item.href,
				text: item.text,
				ariaCurrent: item.ariaCurrent
			})),
			[
				{ href: '/groups', text: 'Browse Groups', ariaCurrent: null },
				{ href: '/groups/new', text: 'Add Group', ariaCurrent: null },
				{
					href: '/groups/tempe-bicycle-action-group',
					text: 'Tempe Bicycle Action Group',
					ariaCurrent:
						routeCase.expectedActiveHref === '/groups/tempe-bicycle-action-group' ? 'page' : null
				},
				...(isNewsPathname
					? [
							{
								href: '/groups/tempe-bicycle-action-group/news',
								text: 'Updates',
								ariaCurrent:
									routeCase.expectedActiveHref === '/groups/tempe-bicycle-action-group/news'
										? 'page'
										: null
							}
						]
					: [])
			],
			`expected Updates and Volunteer Opportunities omitted on zero-post zero-event ${routeCase.pathname}`
		);

		const upcomingRender = render(GroupsLayout, {
			props: {
				data: {
					groupsNavUser: null,
					groupsNavOwnedGroups: [],
					groupsNavVolunteerGroupId: sampleGroup.id,
					groupsNavVolunteerSlug: sampleGroup.slug,
					groupsNavHasUpcomingVolunteerEvents: true,
					groupsNavNewsGroupId: sampleGroup.id,
					groupsNavNewsSlug: sampleGroup.slug,
					groupsNavHasPublishedNews: true,
					isAdmin: false,
					ownedGroups: []
				},
				children: sampleChildren
			}
		});

		const upcomingLinks = parseNavLinks(upcomingRender.body, 'Groups secondary navigation');
		assert.deepEqual(
			upcomingLinks.map((item) => ({
				href: item.href,
				text: item.text,
				ariaCurrent: item.ariaCurrent
			})),
			[
				{ href: '/groups', text: 'Browse Groups', ariaCurrent: null },
				{ href: '/groups/new', text: 'Add Group', ariaCurrent: null },
				{
					href: '/groups/tempe-bicycle-action-group',
					text: 'Tempe Bicycle Action Group',
					ariaCurrent:
						routeCase.expectedActiveHref === '/groups/tempe-bicycle-action-group' ? 'page' : null
				},
				{
					href: '/groups/tempe-bicycle-action-group/news',
					text: 'Updates',
					ariaCurrent:
						routeCase.expectedActiveHref === '/groups/tempe-bicycle-action-group/news'
							? 'page'
							: null
				},
				{
					href: '/volunteer/groups/tempe-bicycle-action-group',
					text: 'Volunteer Opportunities',
					ariaCurrent: null
				}
			],
			`expected Volunteer Opportunities rendered on upcoming-event ${routeCase.pathname}`
		);
	}
});

test('Groups layout omits group links on directory routes and when report group lookup fails', () => {
	const nonGroupCases = [
		{ pathname: '/groups', pageData: { groups: [] }, activeHref: '/groups' },
		{
			pathname: '/groups/tempe-bicycle-action-group/reports/missing',
			pageData: { error: 'Group not found.' },
			activeHref: null
		},
		{
			pathname: '/groups/tempe-bicycle-action-group/donate',
			pageData: { loadError: 'Unable to load donation recipient.', recipient: null },
			activeHref: null
		}
	];

	for (const testCase of nonGroupCases) {
		mockPageState.url = new URL(`https://3fp.org${testCase.pathname}`);
		mockPageState.data = testCase.pageData;

		const { body } = render(GroupsLayout, {
			props: {
				data: { groupsNavUser: null, groupsNavOwnedGroups: [] },
				children: sampleChildren
			}
		});

		const links = parseNavLinks(body, 'Groups secondary navigation');
		assert.deepEqual(
			links.map((item) => ({ href: item.href, ariaCurrent: item.ariaCurrent })),
			[
				{ href: '/groups', ariaCurrent: testCase.activeHref === '/groups' ? 'page' : null },
				{ href: '/groups/new', ariaCurrent: null }
			]
		);
	}
});

test('Groups layout renders Manage Group for owners and platform admins despite /news can_edit:false and /donate isAdmin:false, and marks /manage/* active', () => {
	// 1. Group owner on /news (where loader sets can_edit: false) and /donate (where loader sets isAdmin: false)
	for (const [pathname, pageData] of /** @type {Array<[string, Record<string, any>]>} */ ([
		['/groups/tempe-bicycle-action-group/news', { group: sampleGroup, can_edit: false }],
		[
			'/groups/tempe-bicycle-action-group/donate',
			{ recipient: { group: sampleGroup }, isAdmin: false }
		],
		[
			'/groups/tempe-bicycle-action-group/manage/accounting',
			{ group: sampleGroup, is_owner: true, is_admin: false }
		]
	])) {
		mockPageState.url = new URL(`https://3fp.org${pathname}`);
		mockPageState.data = pageData;

		const { body } = render(GroupsLayout, {
			props: {
				data: {
					user: { id: 'owner-1' },
					isAdmin: false,
					groupsNavUser: { id: 'owner-1' },
					groupsNavOwnedGroups: [
						{ id: sampleGroup.id, slug: sampleGroup.slug, name: sampleGroup.name },
						{ id: 'group-2', slug: 'phx-spokes', name: 'Phoenix Spokes' }
					]
				},
				children: sampleChildren
			}
		});

		const links = parseNavLinks(body, 'Groups secondary navigation');
		const manageLink = links.find(
			(item) => item.href === '/groups/tempe-bicycle-action-group/manage'
		);
		assert.ok(manageLink, `expected Manage Group link for owner on ${pathname}`);
		assert.equal(manageLink.text, 'Manage Group');
		assert.equal(
			manageLink.ariaCurrent,
			pathname.startsWith('/groups/tempe-bicycle-action-group/manage') ? 'page' : null
		);
		// Owned section excludes current group and keeps other owned groups
		assert.ok(links.some((item) => item.href === '/groups/phx-spokes/manage'));
	}

	// 2. Platform admin (not in ownedGroups) on /news and /donate
	for (const [pathname, pageData] of /** @type {Array<[string, Record<string, any>]>} */ ([
		['/groups/tempe-bicycle-action-group/news', { group: sampleGroup, can_edit: false }],
		[
			'/groups/tempe-bicycle-action-group/donate',
			{ recipient: { group: sampleGroup }, isAdmin: false }
		],
		['/groups/tempe-bicycle-action-group/membership', { group: sampleGroup }]
	])) {
		mockPageState.url = new URL(`https://3fp.org${pathname}`);
		mockPageState.data = pageData;

		const { body } = render(GroupsLayout, {
			props: {
				data: {
					user: { id: 'admin-1' },
					isAdmin: true,
					ownedGroups: [],
					groupsNavUser: { id: 'admin-1' },
					groupsNavOwnedGroups: []
				},
				children: sampleChildren
			}
		});

		const links = parseNavLinks(body, 'Groups secondary navigation');
		assert.ok(
			links.some(
				(item) =>
					item.href === '/groups/tempe-bicycle-action-group/manage' && item.text === 'Manage Group'
			),
			`expected Manage Group link for platform admin on ${pathname}`
		);
	}
});

test('Groups layout hides Manage Group from non-owner social managers on /social and /groups/[slug]', () => {
	for (const [pathname, pageData] of /** @type {Array<[string, Record<string, any>]>} */ ([
		[
			'/groups/tempe-bicycle-action-group/social',
			{
				group: sampleGroup,
				is_claimed: true,
				is_social_manager: true,
				can_manage_social: true,
				is_admin: false,
				session_user_id: 'social-mgr-1'
			}
		],
		[
			'/groups/tempe-bicycle-action-group',
			{
				group: sampleGroup,
				is_claimed: true,
				is_owner: false,
				is_social_manager: true,
				can_manage_social: true,
				can_edit: false,
				session_user_id: 'social-mgr-1'
			}
		]
	])) {
		const ctx = resolveGroupsLayoutContext({
			layoutData: {
				user: { id: 'social-mgr-1' },
				isAdmin: false,
				ownedGroups: [],
				groupsNavOwnedGroups: []
			},
			pageData,
			pathname
		});
		assert.equal(ctx.currentGroupCanEdit, false);

		mockPageState.url = new URL(`https://3fp.org${pathname}`);
		mockPageState.data = pageData;

		const { body } = render(GroupsLayout, {
			props: {
				data: {
					user: { id: 'social-mgr-1' },
					isAdmin: false,
					ownedGroups: [],
					groupsNavUser: { id: 'social-mgr-1' },
					groupsNavOwnedGroups: []
				},
				children: sampleChildren
			}
		});

		const links = parseNavLinks(body, 'Groups secondary navigation');
		assert.equal(
			links.some((item) => item.href === '/groups/tempe-bicycle-action-group/manage'),
			false,
			`Manage Group must stay hidden for non-owner social manager on ${pathname}`
		);
		assert.equal(
			links.some((item) => item.href === '/groups/tempe-bicycle-action-group'),
			true
		);
		assert.equal(
			links.some((item) => item.href === '/volunteer/groups/tempe-bicycle-action-group'),
			false
		);
	}
});

test('Volunteer layout appends /groups/[slug] link on /volunteer/groups/[slug] and omits it on other volunteer routes', () => {
	mockPageState.url = new URL('https://3fp.org/volunteer/groups/tempe-bicycle-action-group');
	mockPageState.data = { group: sampleGroup, events: [] };

	const groupVolunteerRender = render(VolunteerLayout, {
		props: {
			data: { volunteerNavUser: null },
			children: sampleChildren
		}
	});
	const groupVolunteerLinks = parseNavLinks(
		groupVolunteerRender.body,
		'Volunteer secondary navigation'
	);
	assert.deepEqual(
		groupVolunteerLinks.map((item) => ({ href: item.href, text: item.text })),
		[
			{ href: '/volunteer', text: 'Volunteer' },
			{ href: '/volunteer/groups', text: 'By Group' },
			{ href: '/volunteer/shifts', text: 'My Shifts' },
			{ href: '/groups/tempe-bicycle-action-group', text: 'Group Profile' }
		]
	);

	// Event detail route (/volunteer/[slug]) loads hostGroup, not group -> must not render group link
	mockPageState.url = new URL('https://3fp.org/volunteer/canal-cleanup');
	mockPageState.data = {
		event: { slug: 'canal-cleanup', title: 'Canal Cleanup' },
		hostGroup: sampleGroup
	};
	const eventRender = render(VolunteerLayout, {
		props: {
			data: { volunteerNavUser: null },
			children: sampleChildren
		}
	});
	const eventLinks = parseNavLinks(eventRender.body, 'Volunteer secondary navigation');
	assert.equal(
		eventLinks.some((item) => item.href.startsWith('/groups/')),
		false
	);

	// /volunteer/groups directory must not render an active group link
	const dirCtx = resolveVolunteerLayoutGroupContext({
		layoutData: {},
		pageData: { group: sampleGroup },
		pathname: '/volunteer/groups'
	});
	assert.equal(dirCtx.groupProfileHref, '');
});

test('GroupHeroCard renders rectangular Group Profile button to /groups/[slug] both with and without primaryCta', () => {
	// With primaryCta
	const withPrimary = render(GroupHeroCard, {
		props: {
			group: sampleGroup,
			canEdit: false,
			primaryCta: { key: 'website', href: 'https://biketempe.org', label: 'Website' },
			contactLinks: [{ key: 'website', href: 'https://biketempe.org' }]
		}
	});
	const withPrimaryAnchors = parseAllAnchors(withPrimary.body);
	const profileWithPrimary = withPrimaryAnchors.find(
		(a) => a.href === '/groups/tempe-bicycle-action-group' && a.text === 'Group Profile'
	);
	assert.ok(profileWithPrimary, 'expected Group Profile link alongside primaryCta');
	assert.match(profileWithPrimary.className, /(?:^|\s)border-\[3px\](?:\s|$)/);
	assert.match(profileWithPrimary.className, /\bmotion-safe:transition\b/);
	assert.doesNotMatch(profileWithPrimary.className, /\brounded-/);
	assert.ok(
		withPrimaryAnchors.some((a) => a.href === 'https://biketempe.org' && a.text === 'Website')
	);

	// Without primaryCta
	const withoutPrimary = render(GroupHeroCard, {
		props: {
			group: sampleGroup,
			canEdit: false,
			primaryCta: null,
			contactLinks: []
		}
	});
	const withoutPrimaryAnchors = parseAllAnchors(withoutPrimary.body);
	const profileWithoutPrimary = withoutPrimaryAnchors.find(
		(a) => a.href === '/groups/tempe-bicycle-action-group' && a.text === 'Group Profile'
	);
	assert.ok(profileWithoutPrimary, 'expected Group Profile link when primaryCta is null');
	assert.match(profileWithoutPrimary.className, /\bbg-surface-950\b/);
	assert.match(profileWithoutPrimary.className, /\btext-primary-500\b/);
	assert.match(profileWithoutPrimary.className, /\bmotion-safe:transition\b/);
	assert.doesNotMatch(profileWithoutPrimary.className, /\brounded-/);
});

test('SecondarySectionNav uses square corners, WCAG AA border-surface-500, and motion-safe:transition', () => {
	const navRender = render(SecondarySectionNav, {
		props: {
			title: 'Groups',
			ariaLabel: 'Groups secondary navigation',
			pathname: '/groups',
			sections: [
				{
					label: '',
					items: [
						{ label: 'Browse Groups', href: '/groups' },
						{ label: 'Tempe Bicycle Action Group', href: '/groups/tempe-bicycle-action-group' }
					]
				}
			]
		}
	});
	assert.match(navRender.body, /\bmotion-safe:transition\b/);
	assert.match(navRender.body, /\bborder-surface-500\b/);
	assert.doesNotMatch(navRender.body, /\bborder-surface-700\b/);
	assert.doesNotMatch(navRender.body, /\brounded-/);
	assert.doesNotMatch(navRender.body, /\bbackdrop-blur\b/);
});

test('resolveGroupsLayoutContext exposes isManageRoute and Groups layout applies max-md:hidden only on /groups/[slug]/manage routes', () => {
	const publicCtx = resolveGroupsLayoutContext({
		layoutData: { groupsNavOwnedGroups: [sampleGroup] },
		pageData: { group: sampleGroup },
		pathname: '/groups/tempe-bicycle-action-group/news'
	});
	assert.equal(publicCtx.isManageRoute, false);

	const rootManageCtx = resolveGroupsLayoutContext({
		layoutData: { groupsNavOwnedGroups: [sampleGroup] },
		pageData: { group: sampleGroup },
		pathname: '/groups/tempe-bicycle-action-group/manage'
	});
	assert.equal(rootManageCtx.isManageRoute, true);

	const nestedManageCtx = resolveGroupsLayoutContext({
		layoutData: { groupsNavOwnedGroups: [sampleGroup] },
		pageData: { group: sampleGroup },
		pathname: '/groups/tempe-bicycle-action-group/manage/accounting'
	});
	assert.equal(nestedManageCtx.isManageRoute, true);

	mockPageState.url = new URL('https://3fp.org/groups/tempe-bicycle-action-group/news');
	mockPageState.data = { group: sampleGroup };
	const publicRender = render(GroupsLayout, {
		props: {
			data: { groupsNavOwnedGroups: [sampleGroup] },
			children: sampleChildren
		}
	});
	const publicNavTag = publicRender.body.match(
		/<nav\b[^>]*aria-label="Groups secondary navigation"[^>]*>/
	)?.[0];
	assert.ok(publicNavTag);
	assert.doesNotMatch(publicNavTag, /\bmax-md:hidden\b/);

	mockPageState.url = new URL(
		'https://3fp.org/groups/tempe-bicycle-action-group/manage/accounting'
	);
	mockPageState.data = { group: sampleGroup, is_owner: true };
	const manageRender = render(GroupsLayout, {
		props: {
			data: { groupsNavOwnedGroups: [sampleGroup] },
			children: sampleChildren
		}
	});
	const manageNavTag = manageRender.body.match(
		/<nav\b[^>]*aria-label="Groups secondary navigation"[^>]*>/
	)?.[0];
	assert.ok(manageNavTag);
	assert.match(manageNavTag, /\bmax-md:hidden\b/);
	const manageLinks = parseNavLinks(manageRender.body, 'Groups secondary navigation');
	assert.ok(
		manageLinks.some(
			(item) =>
				item.href === '/groups/tempe-bicycle-action-group/manage' && item.ariaCurrent === 'page'
		)
	);
});

test('Groups and Volunteer layouts omit broken public links for unpublished groups while preserving Manage Group for editors', () => {
	const unpublishedGroup = {
		...sampleGroup,
		slug: 'unpublished-draft-club',
		name: 'Unpublished Draft Club',
		is_published: false
	};

	const publicCtx = resolveGroupsLayoutContext({
		layoutData: {
			isAdmin: false,
			ownedGroups: [],
			groupsNavVolunteerGroupId: unpublishedGroup.id,
			groupsNavVolunteerSlug: unpublishedGroup.slug,
			groupsNavHasUpcomingVolunteerEvents: true
		},
		pageData: { group: unpublishedGroup, hasUpcomingVolunteerEvents: true },
		pathname: '/groups/unpublished-draft-club/reports/2026-q1'
	});
	assert.equal(publicCtx.groupProfileHref, '');
	assert.equal(publicCtx.groupNewsHref, '');
	assert.equal(publicCtx.volunteerGroupHref, '');
	assert.equal(publicCtx.hasUpcomingVolunteerEvents, true);
	assert.equal(publicCtx.currentGroupCanEdit, false);

	mockPageState.url = new URL('https://3fp.org/groups/unpublished-draft-club/reports/2026-q1');
	mockPageState.data = { group: unpublishedGroup, report: { slug: '2026-q1' } };
	const publicRender = render(GroupsLayout, {
		props: {
			data: {
				groupsNavUser: null,
				groupsNavOwnedGroups: [],
				isAdmin: false,
				ownedGroups: []
			},
			children: sampleChildren
		}
	});
	const publicLinks = parseNavLinks(publicRender.body, 'Groups secondary navigation');
	assert.deepEqual(
		publicLinks.map((item) => item.href),
		['/groups', '/groups/new']
	);

	// Manager on /groups/unpublished-draft-club/manage sees Manage Group, but zero broken public links
	mockPageState.url = new URL('https://3fp.org/groups/unpublished-draft-club/manage');
	mockPageState.data = { group: unpublishedGroup, is_owner: true };
	const ownerRender = render(GroupsLayout, {
		props: {
			data: {
				groupsNavUser: { id: 'owner-1' },
				groupsNavOwnedGroups: [unpublishedGroup],
				isAdmin: false,
				ownedGroups: [unpublishedGroup]
			},
			children: sampleChildren
		}
	});
	const ownerLinks = parseNavLinks(ownerRender.body, 'Groups secondary navigation');
	assert.deepEqual(
		ownerLinks.map((item) => item.href),
		['/groups', '/groups/new', '/groups/unpublished-draft-club/manage']
	);

	const volunteerUnpublishedCtx = resolveVolunteerLayoutGroupContext({
		layoutData: {},
		pageData: { group: unpublishedGroup },
		pathname: '/volunteer/groups/unpublished-draft-club'
	});
	assert.equal(volunteerUnpublishedCtx.groupProfileHref, '');
});
