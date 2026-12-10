import assert from 'node:assert/strict';
import test from 'node:test';
import {
	deriveMicrositeCapabilities,
	isSamePageReloadHref,
	resolveMicrositeAction,
	resolveMicrositeActionHref
} from '../microsites/capabilities.js';
import { mergeGroupSiteConfig, normalizeGroupSiteConfig } from '../microsites/config.js';
import {
	buildTempeBicycleActionGroupSite,
	TBAG_FOLLOW_CALENDAR_REVISION
} from '../microsites/tempeBicycleActionGroup.js';
import { buildThreeFeetPleaseSite } from '../microsites/threeFeetPlease.js';

test('deriveMicrositeCapabilities enables email follow for claimed groups and hides empty memberships', () => {
	const capabilities = deriveMicrositeCapabilities({
		group: {
			slug: 'mesa-velo',
			name: 'Mesa Velo',
			website_url: 'https://mesavelo.example.org',
			public_contact_email: 'hello@mesavelo.example.org'
		},
		siteConfig: {
			sections: { join: true, contact: true },
			site_pages: [
				{
					id: 'home',
					is_home: true,
					blocks: [{ type: 'hero' }, { type: 'contact' }]
				}
			]
		},
		trust: { isClaimed: true, ownerCount: 2 },
		membershipProgram: { enabled: true, cta_label: 'Join Mesa Velo' },
		membershipTiers: [],
		donationEnabled: false
	});

	assert.equal(capabilities.isClaimed, true);
	assert.equal(capabilities.hasMembership, false);
	assert.equal(capabilities.hasDonation, false);
	assert.equal(capabilities.hasEmailFollow, true);
	assert.equal(capabilities.hasFollowOptions, true);
	assert.equal(capabilities.canShowFollowNav, true);
	assert.equal(capabilities.membershipCtaLabel, 'Join Mesa Velo');
	assert.equal(capabilities.canShowContactNav, true);
	assert.equal(capabilities.externalWebsiteUrl, 'https://mesavelo.example.org/');
	assert.equal(capabilities.groupProfileHref, '/groups/mesa-velo');
});

test('deriveMicrositeCapabilities hides Follow nav on unclaimed groups without active follow options', () => {
	const capabilities = deriveMicrositeCapabilities({
		group: {
			slug: '3-feet-cycling-olathe-ks',
			name: '3 Feet Cycling',
			website_url: 'https://3feetcycling.example.com',
			social_links: { instagram: 'https://instagram.com/3feetcycling' }
		},
		siteConfig: {
			sections: { join: true, contact: true },
			site_pages: [
				{
					id: 'home',
					is_home: true,
					blocks: [{ type: 'hero' }, { type: 'story' }]
				}
			]
		},
		trust: { isClaimed: false, ownerCount: 0 },
		membershipProgram: null,
		membershipTiers: [],
		donationEnabled: false
	});

	assert.equal(capabilities.isClaimed, false);
	assert.equal(capabilities.hasConfiguredEmailSignup, false);
	assert.equal(capabilities.hasEmailFollow, false);
	assert.equal(capabilities.hasMembership, false);
	assert.equal(capabilities.hasDonation, false);
	assert.equal(capabilities.hasFollowOptions, false);
	assert.equal(capabilities.canShowFollowNav, false);
	assert.equal(capabilities.canShowContactNav, false);
	assert.equal(capabilities.externalWebsiteUrl, 'https://3feetcycling.example.com/');
	assert.equal(capabilities.hasContactLinks, true);
	assert.equal(capabilities.hasContact, true);
	assert.equal(capabilities.groupProfileHref, '/groups/3-feet-cycling-olathe-ks');
});

test('deriveMicrositeCapabilities recognizes configured email_signup and calendar blocks and filters retired TBAG website', () => {
	const tbagConfig = buildTempeBicycleActionGroupSite({
		name: 'Tempe Bicycle Action Group',
		city: 'Tempe',
		state_region: 'AZ'
	});
	const capabilities = deriveMicrositeCapabilities({
		group: {
			slug: 'tempe-bicycle-action-group',
			name: 'Tempe Bicycle Action Group',
			website_url: 'https://www.biketempe.org',
			public_contact_email: 'info@biketempe.org',
			social_links: { instagram: 'https://instagram.com/biketempe' }
		},
		siteConfig: tbagConfig,
		trust: { isClaimed: false, ownerCount: 0 },
		donationEnabled: false
	});

	assert.equal(capabilities.hasConfiguredEmailSignup, true);
	assert.equal(capabilities.hasEmailFollow, true);
	assert.equal(capabilities.canShowFollowNav, true);
	assert.equal(capabilities.hasRideCalendarBlock, true);
	assert.equal(capabilities.hasRideWidget, true);
	assert.equal(capabilities.hasCalendarContent, true);
	assert.equal(capabilities.externalWebsiteUrl, '');
	assert.ok(capabilities.contactLinks.every((link) => link.key !== 'website'));
	assert.ok(capabilities.contactLinks.some((link) => link.key === 'email'));
});

test('resolveMicrositeActionHref routes /join#donate to /biketempe/join#donate when active and #contact when inactive', () => {
	const tbagConfig = buildTempeBicycleActionGroupSite({
		name: 'Tempe Bicycle Action Group',
		city: 'Tempe',
		state_region: 'AZ'
	});
	const takeActionPage = tbagConfig.site_pages.find((page) => page.slug === 'take-action');
	assert.ok(takeActionPage);
	const donateBlock = takeActionPage.blocks.find(
		(block) => block.button_label === 'See donation options'
	);

	const baseSite = {
		group: {
			slug: 'tempe-bicycle-action-group',
			name: 'Tempe Bicycle Action Group',
			public_contact_email: 'info@biketempe.org'
		},
		siteConfig: tbagConfig,
		basePath: '/biketempe',
		trust: { isClaimed: true, ownerCount: 1 }
	};

	const inactiveHref = resolveMicrositeActionHref(donateBlock, {
		site: { ...baseSite, donationEnabled: false },
		currentPage: takeActionPage,
		currentPathname: '/biketempe/take-action',
		basePath: '/biketempe',
		origin: 'https://3fp.org'
	});
	assert.equal(inactiveHref, '#contact');

	const activeHref = resolveMicrositeActionHref(donateBlock, {
		site: { ...baseSite, donationEnabled: true },
		currentPage: takeActionPage,
		currentPathname: '/biketempe/take-action',
		basePath: '/biketempe',
		origin: 'https://3fp.org'
	});
	assert.equal(activeHref, '/biketempe/join#donate');

	const legacyDonateHref = resolveMicrositeActionHref(
		{ type: 'call_to_action', button_url: 'https://www.biketempe.org/donate/' },
		{
			site: { ...baseSite, donationEnabled: false },
			currentPage: tbagConfig.site_pages.find((page) => page.slug === 'projects'),
			currentPathname: '/biketempe/projects',
			basePath: '/biketempe',
			origin: 'https://3fp.org'
		}
	);
	assert.equal(legacyDonateHref, '/biketempe#contact');
});

test('resolveMicrositeActionHref hides self-referential page reload buttons while preserving anchors', () => {
	const tbagConfig = buildTempeBicycleActionGroupSite({
		name: 'Tempe Bicycle Action Group',
		city: 'Tempe',
		state_region: 'AZ'
	});
	const calendarPage = tbagConfig.site_pages.find((page) => page.slug === 'calendar');
	assert.ok(calendarPage);
	const site = {
		group: {
			slug: 'tempe-bicycle-action-group',
			name: 'Tempe Bicycle Action Group',
			public_contact_email: 'info@biketempe.org'
		},
		siteConfig: tbagConfig,
		basePath: '/biketempe'
	};

	assert.equal(
		isSamePageReloadHref('/biketempe/calendar', {
			currentPathname: '/biketempe/calendar',
			origin: 'https://3fp.org'
		}),
		true
	);
	assert.equal(
		isSamePageReloadHref('#rides-widget', {
			currentPathname: '/biketempe/calendar',
			origin: 'https://3fp.org'
		}),
		false
	);

	const selfLinkHref = resolveMicrositeActionHref(
		{ type: 'call_to_action', button_url: '/calendar' },
		{
			site,
			currentPage: calendarPage,
			currentPathname: '/biketempe/calendar',
			basePath: '/biketempe',
			origin: 'https://3fp.org'
		}
	);
	assert.equal(selfLinkHref, '');

	const anchorHref = resolveMicrositeActionHref(calendarPage.blocks[0], {
		site,
		currentPage: calendarPage,
		currentPathname: '/biketempe/calendar',
		basePath: '/biketempe',
		origin: 'https://3fp.org'
	});
	assert.equal(anchorHref, '#rides-widget');
});

test('normalizeGroupSiteConfig upgrades legacy Bike Tempe calendar and take-action pages to the live preset revision', () => {
	const legacyConfig = {
		site_variant: 'tbag',
		ride_widget_enabled: false,
		ride_widget_host_scope: 'group_only',
		ride_widget_config: {},
		site_pages: [
			{
				id: 'home',
				title: 'Home',
				is_home: true,
				blocks: [{ type: 'hero', title: 'Better streets for Tempe.' }, { type: 'contact' }]
			},
			{
				id: 'take-action',
				title: 'Take Action',
				slug: 'take-action',
				blocks: [
					{
						type: 'hero',
						title: 'Old take action hero',
						button_label: 'Donate',
						button_url: 'https://www.biketempe.org/donate/'
					}
				]
			},
			{
				id: 'calendar',
				title: 'Calendar',
				slug: 'calendar',
				blocks: [
					{
						type: 'hero',
						title: 'Find a good time to show up.',
						button_label: 'Open the calendar',
						button_url: '/calendar'
					},
					{
						type: 'text',
						title: 'Rides, meetings, and volunteer shifts'
					}
				]
			}
		]
	};

	const upgraded = normalizeGroupSiteConfig(legacyConfig, {
		group: {
			name: 'Tempe Bicycle Action Group',
			slug: 'tempe-bicycle-action-group',
			city: 'Tempe',
			state_region: 'AZ'
		}
	});

	assert.equal(upgraded.ride_widget_enabled, true);
	assert.equal(upgraded.ride_widget_host_scope, 'all');
	assert.equal(upgraded.ride_widget_config.city, 'Tempe');
	assert.equal(upgraded.ride_widget_config.defaultTab, 'calendar');

	const upgradedCalendar = upgraded.site_pages.find((page) => page.slug === 'calendar');
	assert.ok(upgradedCalendar);
	assert.equal(upgradedCalendar.source_revision, TBAG_FOLLOW_CALENDAR_REVISION);
	assert.equal(upgradedCalendar.blocks[0].button_url, '#rides-widget');
	assert.ok(upgradedCalendar.blocks.some((block) => block.type === 'ride_calendar'));
	assert.ok(upgradedCalendar.blocks.some((block) => block.type === 'events'));
	assert.ok(upgradedCalendar.blocks.every((block) => block.button_url !== '/calendar'));

	const upgradedTakeAction = upgraded.site_pages.find((page) => page.slug === 'take-action');
	assert.ok(upgradedTakeAction);
	assert.equal(upgradedTakeAction.source_revision, TBAG_FOLLOW_CALENDAR_REVISION);
	assert.ok(upgradedTakeAction.blocks.some((block) => block.type === 'email_signup'));
	assert.ok(upgradedTakeAction.blocks.some((block) => block.type === 'contact'));
	assert.equal(
		upgradedTakeAction.blocks.find((block) => block.button_label === 'See donation options')
			?.button_url,
		'/join#donate'
	);

	// Custom edits saved on the current revision are preserved
	const editedConfig = structuredClone(upgraded);
	const editedCalendar = editedConfig.site_pages.find((page) => page.slug === 'calendar');
	assert.ok(editedCalendar);
	editedCalendar.blocks[0].title = 'Custom Tempe Ride Week';
	const preserved = normalizeGroupSiteConfig(editedConfig, {
		group: {
			name: 'Tempe Bicycle Action Group',
			slug: 'tempe-bicycle-action-group',
			city: 'Tempe',
			state_region: 'AZ'
		}
	});
	const preservedCalendar = preserved.site_pages.find((page) => page.slug === 'calendar');
	assert.ok(preservedCalendar);
	assert.equal(preservedCalendar.blocks[0].title, 'Custom Tempe Ride Week');

	const merged = mergeGroupSiteConfig(buildTempeBicycleActionGroupSite(null), upgraded);
	assert.equal(merged.site_variant, 'tbag');
	assert.equal(merged.ride_widget_enabled, true);
});

test('deriveMicrositeCapabilities enables Request Membership CTA and /join routing for private_request programs with active tiers', () => {
	const site = {
		group: {
			slug: 'canyon-velo',
			name: 'Canyon Velo'
		},
		siteConfig: {
			sections: { join: true },
			site_pages: [{ id: 'home', is_home: true, blocks: [{ type: 'hero' }] }]
		},
		basePath: '/canyonvelo',
		trust: { isClaimed: true, ownerCount: 1 },
		membershipProgram: {
			id: 'prog-private',
			enabled: true,
			access_mode: 'private_request',
			cta_label: null,
			policy_markdown: null
		},
		membershipTiers: [{ id: 'tier-1', name: 'Club Member', annual_amount_cents: 5000 }],
		donationEnabled: false
	};

	const capabilities = deriveMicrositeCapabilities(site);
	assert.equal(capabilities.hasMembership, true);
	assert.equal(capabilities.canShowFollowNav, true);
	assert.equal(capabilities.membershipCtaLabel, 'Request Membership');

	const joinHref = resolveMicrositeActionHref(
		{ type: 'call_to_action', button_url: '/join#membership' },
		{
			site,
			currentPage: site.siteConfig.site_pages[0],
			currentPathname: '/canyonvelo',
			basePath: '/canyonvelo',
			origin: 'https://3fp.org'
		}
	);
	assert.equal(joinHref, '/canyonvelo/join#membership');
});

test('deriveMicrositeCapabilities omits groupProfileHref when group.is_published === false while keeping published profile links', () => {
	const unpublishedBrand = deriveMicrositeCapabilities({
		group: {
			slug: '3-feet-please',
			name: '3 Feet Please',
			is_published: false,
			website_url: 'https://3fp.org',
			public_contact_email: 'hello@3fp.org'
		},
		siteConfig: {
			sections: { join: true, contact: true },
			site_pages: [{ id: 'home', is_home: true, blocks: [{ type: 'hero' }] }]
		},
		trust: { isClaimed: true, ownerCount: 1 },
		membershipProgram: null,
		membershipTiers: [],
		donationEnabled: false
	});

	assert.equal(unpublishedBrand.groupProfileHref, '');
	assert.equal(unpublishedBrand.hasContactLinks, true);
	assert.equal(unpublishedBrand.hasContact, true);

	const unpublishedNoLinks = deriveMicrositeCapabilities({
		group: {
			slug: 'unpublished-draft-club',
			name: 'Unpublished Draft Club',
			is_published: false
		},
		siteConfig: {
			sections: { join: true, contact: true },
			site_pages: [{ id: 'home', is_home: true, blocks: [{ type: 'hero' }] }]
		},
		trust: { isClaimed: false, ownerCount: 0 },
		membershipProgram: null,
		membershipTiers: [],
		donationEnabled: false
	});

	assert.equal(unpublishedNoLinks.groupProfileHref, '');
	assert.equal(unpublishedNoLinks.hasContact, false);

	const explicitlyPublished = deriveMicrositeCapabilities({
		group: {
			slug: 'tempe-bicycle-action-group',
			name: 'Tempe Bicycle Action Group',
			is_published: true
		},
		siteConfig: {
			sections: { join: true, contact: true },
			site_pages: [{ id: 'home', is_home: true, blocks: [{ type: 'hero' }] }]
		},
		trust: { isClaimed: true, ownerCount: 1 },
		membershipProgram: { enabled: true, default_tier_id: 'tier-follower' },
		membershipTiers: [
			{
				id: 'tier-follower',
				name: 'Follower',
				billing_type: 'one_time',
				amount_cents: 0,
				is_active: true
			}
		],
		donationEnabled: false
	});

	assert.equal(explicitlyPublished.groupProfileHref, '/groups/tempe-bicycle-action-group');
	assert.equal(explicitlyPublished.hasMembership, true);
	assert.equal(explicitlyPublished.hasContact, true);

	const unclaimedWithBackfilledFollowerTier = deriveMicrositeCapabilities({
		group: {
			slug: '3-feet-cycling-olathe-ks',
			name: '3 Feet Cycling',
			website_url: 'https://3feetcycling.com',
			how_to_join_instructions: 'Annual club dues are $25 via https://3feetcycling.com/join',
			is_published: true
		},
		siteConfig: {
			sections: { join: true, contact: true },
			site_pages: [{ id: 'home', is_home: true, blocks: [{ type: 'hero' }] }]
		},
		trust: { isClaimed: false, ownerCount: 0 },
		membershipProgram: { enabled: true, default_tier_id: 'tier-follower', cta_label: 'Follow' },
		membershipTiers: [
			{
				id: 'tier-follower',
				name: 'Follower',
				billing_type: 'one_time',
				amount_cents: 0,
				is_active: true
			}
		],
		donationEnabled: false
	});

	assert.equal(unclaimedWithBackfilledFollowerTier.isClaimed, false);
	assert.equal(unclaimedWithBackfilledFollowerTier.hasMembership, false);
	assert.equal(unclaimedWithBackfilledFollowerTier.hasFollowOptions, false);
	assert.equal(unclaimedWithBackfilledFollowerTier.canShowFollowNav, false);
	assert.equal(
		unclaimedWithBackfilledFollowerTier.groupProfileHref,
		'/groups/3-feet-cycling-olathe-ks'
	);
});

test('resolveMicrositeActionHref rewrites explicit unpublished /groups/[slug]/news links to microsite /updates and preserves platform paths', () => {
	const unpublishedSite = {
		basePath: '/3feetplease',
		group: {
			slug: '3-feet-please',
			name: '3 Feet Please',
			is_published: false,
			website_url: 'https://3fp.org',
			public_contact_email: 'hi@3fp.org'
		},
		siteConfig: {
			site_pages: [
				{
					id: 'home',
					is_home: true,
					slug: '',
					blocks: [{ type: 'hero' }]
				},
				{
					id: 'page-get-involved',
					slug: 'get-involved',
					blocks: [{ type: 'hero' }, { type: 'volunteer' }]
				},
				{
					id: 'page-volunteer',
					slug: 'volunteer',
					blocks: [{ type: 'hero' }]
				}
			]
		},
		trust: { isClaimed: true, ownerCount: 1 },
		donationEnabled: true
	};
	const unpublishedCaps = deriveMicrositeCapabilities(unpublishedSite);

	assert.equal(
		resolveMicrositeActionHref(
			{ type: 'call_to_action', button_url: '/groups/3-feet-please/news?open=launch' },
			{
				site: unpublishedSite,
				capabilities: unpublishedCaps,
				currentPathname: '/3feetplease',
				basePath: '/3feetplease'
			}
		),
		'/3feetplease/updates?open=launch'
	);

	assert.equal(
		resolveMicrositeActionHref(
			{ type: 'updates' },
			{
				site: unpublishedSite,
				capabilities: unpublishedCaps,
				currentPathname: '/3feetplease',
				basePath: '/3feetplease'
			}
		),
		'/3feetplease/updates'
	);

	// Host-mounted unpublished microsite (basePath: '')
	assert.equal(
		resolveMicrositeActionHref(
			{ type: 'call_to_action', button_url: '/groups/3-feet-please/news' },
			{
				site: { ...unpublishedSite, basePath: '' },
				capabilities: unpublishedCaps,
				currentPathname: '/get-involved',
				basePath: ''
			}
		),
		'/updates'
	);

	// Platform global path '/volunteer' is never rewritten as a microsite child page
	assert.equal(
		resolveMicrositeActionHref(
			{ type: 'call_to_action', button_url: '/volunteer' },
			{
				site: unpublishedSite,
				capabilities: unpublishedCaps,
				currentPathname: '/3feetplease/get-involved',
				basePath: '/3feetplease'
			}
		),
		'/volunteer'
	);
});

test('resolveMicrositeAction and resolveMicrositeActionHref resolve volunteer fallback tiers and labels while guarding non-volunteer links', () => {
	const volunteerBlock = {
		type: 'volunteer',
		eyebrow: 'Volunteer',
		title: 'Put your skills behind safer streets',
		button_label: 'See volunteer opportunities'
	};

	// 1. 3 Feet Please /3feetplease/get-involved (unpublished group with contact email + contact block) -> #contact
	const threeFeetConfig = buildThreeFeetPleaseSite();
	const getInvolvedPage = threeFeetConfig.site_pages.find((page) => page.slug === 'get-involved');
	assert.ok(getInvolvedPage);
	const threeFeetVolunteerBlock = getInvolvedPage.blocks.find(
		(block) => block.type === 'volunteer'
	);
	assert.ok(threeFeetVolunteerBlock);
	assert.deepEqual(
		resolveMicrositeAction(threeFeetVolunteerBlock, {
			site: {
				group: {
					slug: '3-feet-please',
					name: '3 Feet Please',
					is_published: false,
					public_contact_email: 'hi@3fp.org'
				},
				siteConfig: threeFeetConfig,
				volunteerEvents: [{ id: 'vol-1', slug: 'video-editing', title: 'Video editing' }],
				basePath: '/3feetplease'
			},
			currentPage: getInvolvedPage,
			currentPathname: '/3feetplease/get-involved',
			basePath: '/3feetplease',
			origin: 'https://3fp.org'
		}),
		{
			href: '#contact',
			label: 'Contact us to volunteer'
		}
	);

	// 2. TBAG /biketempe/take-action with zero active volunteer shifts -> #contact
	const tbagConfig = buildTempeBicycleActionGroupSite({
		name: 'Tempe Bicycle Action Group',
		city: 'Tempe',
		state_region: 'AZ'
	});
	const takeActionPage = tbagConfig.site_pages.find((page) => page.slug === 'take-action');
	assert.ok(takeActionPage);
	const tbagVolunteerBlock = takeActionPage.blocks.find((block) => block.type === 'volunteer');
	assert.ok(tbagVolunteerBlock);
	assert.deepEqual(
		resolveMicrositeAction(tbagVolunteerBlock, {
			site: {
				group: {
					slug: 'tempe-bicycle-action-group',
					name: 'Tempe Bicycle Action Group',
					is_published: true,
					public_contact_email: 'info@biketempe.org'
				},
				siteConfig: tbagConfig,
				volunteerEvents: [],
				basePath: '/biketempe',
				trust: { isClaimed: true, ownerCount: 1 }
			},
			currentPage: takeActionPage,
			currentPathname: '/biketempe/take-action',
			basePath: '/biketempe',
			origin: 'https://3fp.org'
		}),
		{
			href: '#contact',
			label: 'Contact us to volunteer'
		}
	);

	// 3. Published group with zero volunteer shifts and no contact block falls back to /join#contact
	assert.deepEqual(
		resolveMicrositeAction(volunteerBlock, {
			site: {
				group: { slug: 'mesa-velo', name: 'Mesa Velo', is_published: true },
				siteConfig: { site_pages: [{ id: 'home', is_home: true, blocks: [{ type: 'hero' }] }] },
				volunteerEvents: [],
				basePath: '/mesavelo'
			},
			currentPathname: '/mesavelo',
			basePath: '/mesavelo',
			origin: 'https://3fp.org'
		}),
		{
			href: '/mesavelo/join#contact',
			label: 'Contact us to volunteer'
		}
	);

	// 4. Unpublished group with no contact info and an enabled email_signup block on the page -> #email-signup
	const emailSignupPage = {
		id: 'involved',
		slug: 'get-involved',
		blocks: [
			{ type: 'hero' },
			volunteerBlock,
			{ type: 'email_signup', enabled: true, title: 'Updates' }
		]
	};
	assert.deepEqual(
		resolveMicrositeAction(volunteerBlock, {
			site: {
				group: { slug: 'draft-group', name: 'Draft Group', is_published: false },
				siteConfig: { site_pages: [emailSignupPage] },
				volunteerEvents: [],
				basePath: '/draftgroup'
			},
			currentPage: emailSignupPage,
			currentPathname: '/draftgroup/get-involved',
			basePath: '/draftgroup',
			origin: 'https://3fp.org'
		}),
		{
			href: '#email-signup',
			label: 'Sign up for volunteer updates'
		}
	);

	// 5. Unpublished group with no contact info, disabled email_signup on page, but hasFollowOptions -> /join
	const disabledEmailSignupPage = {
		id: 'involved',
		slug: 'get-involved',
		blocks: [
			{ type: 'hero' },
			volunteerBlock,
			{ type: 'email_signup', enabled: false, title: 'Updates' }
		]
	};
	assert.deepEqual(
		resolveMicrositeAction(volunteerBlock, {
			site: {
				group: { slug: 'draft-group', name: 'Draft Group', is_published: false },
				siteConfig: { site_pages: [disabledEmailSignupPage] },
				volunteerEvents: [],
				trust: { isClaimed: true, ownerCount: 1 },
				basePath: '/draftgroup'
			},
			currentPage: disabledEmailSignupPage,
			currentPathname: '/draftgroup/get-involved',
			basePath: '/draftgroup',
			origin: 'https://3fp.org'
		}),
		{
			href: '/draftgroup/join',
			label: 'Sign up for volunteer updates'
		}
	);

	// 6. Unpublished group with no contact info, no contact block, and no follow options -> /volunteer
	assert.deepEqual(
		resolveMicrositeAction(volunteerBlock, {
			site: {
				group: { slug: '3-feet-please', name: '3 Feet Please', is_published: false },
				siteConfig: { site_pages: [{ id: 'home', is_home: true, blocks: [{ type: 'hero' }] }] },
				volunteerEvents: [{ id: 'vol-1', slug: 'video-editing', title: 'Video editing' }],
				basePath: '/3feetplease'
			},
			currentPathname: '/3feetplease/get-involved',
			basePath: '/3feetplease',
			origin: 'https://3fp.org'
		}),
		{
			href: '/volunteer',
			label: 'Browse volunteer opportunities'
		}
	);

	// 7. Already on /join with no contact and no on-page email_signup falls through to /volunteer (no self-reload)
	assert.deepEqual(
		resolveMicrositeAction(volunteerBlock, {
			site: {
				group: { slug: 'draft-group', name: 'Draft Group', is_published: false },
				siteConfig: { site_pages: [{ id: 'home', is_home: true, blocks: [{ type: 'hero' }] }] },
				volunteerEvents: [],
				trust: { isClaimed: true, ownerCount: 1 },
				basePath: '/draftgroup'
			},
			currentPathname: '/draftgroup/join',
			basePath: '/draftgroup',
			origin: 'https://3fp.org'
		}),
		{
			href: '/volunteer',
			label: 'Browse volunteer opportunities'
		}
	);

	// 8. Custom button_label on volunteer block is preserved during fallback
	assert.deepEqual(
		resolveMicrositeAction(
			{
				...volunteerBlock,
				button_label: 'Join our volunteer crew'
			},
			{
				site: {
					group: {
						slug: '3-feet-please',
						name: '3 Feet Please',
						is_published: false,
						public_contact_email: 'hi@3fp.org'
					},
					siteConfig: threeFeetConfig,
					volunteerEvents: [],
					basePath: '/3feetplease'
				},
				currentPage: getInvolvedPage,
				currentPathname: '/3feetplease/get-involved',
				basePath: '/3feetplease',
				origin: 'https://3fp.org'
			}
		),
		{
			href: '#contact',
			label: 'Join our volunteer crew'
		}
	);

	// 9. Explicit /volunteer/groups/<slug> on a volunteer block routes through fallback when unavailable
	assert.deepEqual(
		resolveMicrositeAction(
			{
				type: 'volunteer',
				button_label: 'See volunteer opportunities',
				button_url: '/volunteer/groups/tempe-bicycle-action-group'
			},
			{
				site: {
					group: {
						slug: 'tempe-bicycle-action-group',
						name: 'Tempe Bicycle Action Group',
						is_published: true,
						public_contact_email: 'info@biketempe.org'
					},
					siteConfig: tbagConfig,
					volunteerEvents: [],
					basePath: '/biketempe'
				},
				currentPage: takeActionPage,
				currentPathname: '/biketempe/take-action',
				basePath: '/biketempe',
				origin: 'https://3fp.org'
			}
		),
		{
			href: '#contact',
			label: 'Contact us to volunteer'
		}
	);

	// 10. Explicit /volunteer/groups/<slug> on non-volunteer call_to_action block still returns '' when unavailable
	assert.equal(
		resolveMicrositeActionHref(
			{
				type: 'call_to_action',
				button_label: 'Volunteer',
				button_url: '/volunteer/groups/mesa-velo'
			},
			{
				site: {
					group: { slug: 'mesa-velo', name: 'Mesa Velo', is_published: true },
					siteConfig: { site_pages: [{ id: 'home', is_home: true, blocks: [{ type: 'hero' }] }] },
					volunteerEvents: [],
					basePath: '/mesavelo'
				},
				currentPathname: '/mesavelo',
				basePath: '/mesavelo',
				origin: 'https://3fp.org'
			}
		),
		''
	);

	// 11. Published group with >=1 volunteer shift -> /volunteer/groups/<slug> with original label
	assert.deepEqual(
		resolveMicrositeAction(volunteerBlock, {
			site: {
				group: { slug: 'mesa-velo', name: 'Mesa Velo', is_published: true },
				siteConfig: { site_pages: [{ id: 'home', is_home: true, blocks: [{ type: 'hero' }] }] },
				volunteerEvents: [{ id: 'vol-1', slug: 'bike-valet', title: 'Bike Valet' }],
				basePath: '/mesavelo'
			},
			currentPathname: '/mesavelo',
			basePath: '/mesavelo',
			origin: 'https://3fp.org'
		}),
		{
			href: '/volunteer/groups/mesa-velo',
			label: 'See volunteer opportunities'
		}
	);

	// 12. Custom button_url on volunteer block is preserved even without active shifts
	const customVolunteerBlock = {
		type: 'volunteer',
		button_label: 'Join the email list',
		button_url: '/join'
	};
	assert.deepEqual(
		resolveMicrositeAction(customVolunteerBlock, {
			site: {
				group: {
					slug: 'tempe-bicycle-action-group',
					name: 'Tempe Bicycle Action Group',
					is_published: true,
					public_contact_email: 'info@biketempe.org'
				},
				siteConfig: tbagConfig,
				volunteerEvents: [],
				basePath: '/biketempe',
				trust: { isClaimed: true, ownerCount: 1 }
			},
			currentPage: takeActionPage,
			currentPathname: '/biketempe/take-action',
			basePath: '/biketempe',
			origin: 'https://3fp.org'
		}),
		{
			href: '/biketempe/join',
			label: 'Join the email list'
		}
	);
});

test('deriveMicrositeCapabilities derives claimGroupHref and canAccessJoinPage with flagship, unpublished, and custom-domain guards', () => {
	const unclaimedPublished = deriveMicrositeCapabilities({
		group: {
			slug: 'reston-bike-club-reston-va',
			name: 'Reston Bike Club',
			is_published: true
		},
		siteConfig: {
			sections: { join: true, contact: true },
			site_pages: [{ id: 'home', is_home: true, blocks: [{ type: 'hero' }] }]
		},
		trust: { isClaimed: false, ownerCount: 0 }
	});
	assert.equal(unclaimedPublished.canShowFollowNav, false);
	assert.equal(unclaimedPublished.canAccessJoinPage, true);
	assert.equal(unclaimedPublished.groupProfileHref, '/groups/reston-bike-club-reston-va');
	assert.equal(
		unclaimedPublished.claimGroupHref,
		'/groups/reston-bike-club-reston-va?claim=1#claim-heading'
	);

	// Custom domain (host-mounted) resolves /groups/* links against canonical https://3fp.org
	const hostMountedUnclaimed = deriveMicrositeCapabilities({
		group: {
			slug: 'reston-bike-club-reston-va',
			name: 'Reston Bike Club',
			is_published: true
		},
		siteConfig: {
			sections: { join: true, contact: true },
			site_pages: [{ id: 'home', is_home: true, blocks: [{ type: 'hero' }] }]
		},
		trust: { isClaimed: false, ownerCount: 0 },
		isHostMounted: true
	});
	assert.equal(
		hostMountedUnclaimed.groupProfileHref,
		'https://3fp.org/groups/reston-bike-club-reston-va'
	);
	assert.equal(
		hostMountedUnclaimed.claimGroupHref,
		'https://3fp.org/groups/reston-bike-club-reston-va?claim=1#claim-heading'
	);

	// Claimed club omits claimGroupHref
	const claimedPublished = deriveMicrositeCapabilities({
		group: {
			slug: 'mesa-velo',
			name: 'Mesa Velo',
			is_published: true
		},
		siteConfig: {
			sections: { join: true },
			site_pages: [{ id: 'home', is_home: true, blocks: [{ type: 'hero' }] }]
		},
		trust: { isClaimed: true, ownerCount: 1 }
	});
	assert.equal(claimedPublished.claimGroupHref, '');
	assert.equal(claimedPublished.canAccessJoinPage, true);

	// Unpublished club with no contact links omits claimGroupHref and blocks /join
	const unpublishedNoContact = deriveMicrositeCapabilities({
		group: {
			slug: 'draft-club',
			name: 'Draft Club',
			is_published: false
		},
		siteConfig: {
			sections: { join: true },
			site_pages: [{ id: 'home', is_home: true, blocks: [{ type: 'hero' }] }]
		},
		trust: { isClaimed: false, ownerCount: 0 }
	});
	assert.equal(unpublishedNoContact.claimGroupHref, '');
	assert.equal(unpublishedNoContact.canAccessJoinPage, false);

	// sections.join === false blocks /join even when contact/profile exists
	const joinDisabled = deriveMicrositeCapabilities({
		group: {
			slug: 'reston-bike-club-reston-va',
			name: 'Reston Bike Club',
			is_published: true
		},
		siteConfig: {
			sections: { join: false },
			site_pages: [{ id: 'home', is_home: true, blocks: [{ type: 'hero' }] }]
		},
		trust: { isClaimed: false, ownerCount: 0 }
	});
	assert.equal(joinDisabled.canAccessJoinPage, false);

	// Flagship sites (3-feet-please and tbag) never expose claimGroupHref
	const flagshipThreeFeet = deriveMicrositeCapabilities({
		group: {
			slug: '3-feet-please',
			name: '3 Feet Please',
			is_published: true
		},
		siteConfig: {
			sections: { join: true },
			site_pages: [{ id: 'home', is_home: true, blocks: [{ type: 'hero' }] }]
		},
		trust: { isClaimed: false, ownerCount: 0 }
	});
	assert.equal(flagshipThreeFeet.claimGroupHref, '');

	const flagshipTbag = deriveMicrositeCapabilities({
		group: {
			slug: 'tempe-bicycle-action-group',
			name: 'Tempe Bicycle Action Group',
			is_published: true
		},
		siteConfig: {
			site_variant: 'tbag',
			sections: { join: true },
			site_pages: [{ id: 'home', is_home: true, blocks: [{ type: 'hero' }] }]
		},
		trust: { isClaimed: false, ownerCount: 0 }
	});
	assert.equal(flagshipTbag.claimGroupHref, '');
});

test('deriveMicrositeCapabilities fallback contact extraction includes meetup and other social links and filters unsafe schemes', () => {
	const capabilities = deriveMicrositeCapabilities({
		group: {
			slug: 'adirondack-velo-club-ny',
			name: 'Adirondack Velo Club',
			website_url: null,
			public_contact_email: null,
			public_phone_number: null,
			is_published: true,
			social_links: {
				meetup: 'https://www.meetup.com/adirondack-velo-club',
				other: 'https://groups.google.com/forum/#!forum/adkveloclub',
				instagram: 'javascript:alert(1)'
			}
		},
		siteConfig: {
			sections: { join: true, contact: true },
			site_pages: [
				{
					id: 'home',
					is_home: true,
					blocks: [{ type: 'hero' }, { type: 'contact' }]
				}
			]
		},
		trust: { isClaimed: false, ownerCount: 0 }
	});

	assert.equal(capabilities.hasContactLinks, true);
	assert.equal(capabilities.canShowContactNav, true);
	assert.deepEqual(capabilities.contactLinks, [
		{ key: 'meetup', href: 'https://www.meetup.com/adirondack-velo-club' },
		{ key: 'other', href: 'https://groups.google.com/forum/#!forum/adkveloclub' }
	]);
});
