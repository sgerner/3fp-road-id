import assert from 'node:assert/strict';
import test from 'node:test';
import {
	applyGroupsUrlState,
	applyLearnUrlState,
	applyRideUrlState,
	applyVolunteerUrlState,
	buildRideApiSearchParams,
	countAdvancedGroupFilters,
	countOverflowGroupTypes,
	formatMonthParam,
	hasServerRideFilterParams,
	mapGroupPointWithBadge,
	parseGroupsUrlState,
	parseLearnUrlState,
	parseMonthParam,
	parseRideUrlState,
	parseVolunteerUrlState,
	resolveGroupMapBadge
} from '#lib/url/directoryUrlState.js';

test('parseRideUrlState and applyRideUrlState round-trip state and omit defaults', () => {
	const defaultMonth = parseMonthParam('2026-11');
	const customMonth = parseMonthParam('2027-02');

	const cleanUrl = applyRideUrlState('https://3fp.org/ride?q=gravel&view=calendar&page=2', {
		q: '',
		difficulty: 'all',
		needsHost: false,
		view: 'list',
		page: 1,
		monthDate: defaultMonth,
		defaultMonthDate: defaultMonth,
		monthTouched: false
	});
	assert.equal(cleanUrl.toString(), 'https://3fp.org/ride');

	const activeUrl = applyRideUrlState('https://3fp.org/ride?auth=required', {
		q: '  century  ',
		difficulty: 'Challenging',
		needsHost: true,
		view: 'calendar',
		page: 3,
		monthDate: customMonth,
		defaultMonthDate: defaultMonth,
		monthTouched: true
	});
	assert.equal(
		activeUrl.toString(),
		'https://3fp.org/ride?auth=required&q=century&difficulty=Challenging&needsHost=1&view=calendar&page=3&month=2027-02'
	);

	const parsed = parseRideUrlState(activeUrl.searchParams, {
		difficultyOptions: ['Beginner', 'Casual', 'Challenging']
	});
	assert.equal(parsed.q, 'century');
	assert.equal(parsed.difficulty, 'Challenging');
	assert.equal(parsed.needsHost, true);
	assert.equal(parsed.view, 'calendar');
	assert.equal(parsed.page, 3);
	assert.equal(parsed.month, '2027-02');
	assert.equal(formatMonthParam(parsed.monthDate), '2027-02');
});

test('buildRideApiSearchParams forwards filter params while ignoring UI-only params', () => {
	const uiOnly = new URLSearchParams('view=map&page=4&month=2027-03&auth=required');
	assert.equal(hasServerRideFilterParams(uiOnly), false);
	assert.equal(buildRideApiSearchParams(uiOnly).toString(), '');

	const withFilters = new URLSearchParams(
		'q=desert+loop&difficulty=Casual&needsHost=1&view=calendar&page=2'
	);
	assert.equal(hasServerRideFilterParams(withFilters), true);
	assert.equal(
		buildRideApiSearchParams(withFilters).toString(),
		'search=desert+loop&difficulty=Casual&needs_host=1'
	);
});

test('applyVolunteerUrlState preserves group paths and reserved params on update and clear', () => {
	const base =
		'https://3fp.org/volunteer/groups/tempe-bicycle-action-group?auth=required&returnTo=%2Fvolunteer%2Fhosted';
	const defaultMonth = parseMonthParam('2026-11');
	const nextMonth = parseMonthParam('2026-12');

	const filtered = applyVolunteerUrlState(base, {
		search: 'trail cleanup',
		location: 'Tempe, AZ',
		hostGroupId: '42',
		eventType: 'stewardship',
		view: 'calendar',
		monthDate: nextMonth,
		defaultMonthDate: defaultMonth,
		monthTouched: true
	});
	assert.equal(filtered.pathname, '/volunteer/groups/tempe-bicycle-action-group');
	assert.equal(filtered.searchParams.get('auth'), 'required');
	assert.equal(filtered.searchParams.get('returnTo'), '/volunteer/hosted');

	const restored = parseVolunteerUrlState(filtered.searchParams);
	assert.deepEqual(
		{
			search: restored.search,
			location: restored.location,
			hostGroupId: restored.hostGroupId,
			eventType: restored.eventType,
			view: restored.view,
			month: restored.month
		},
		{
			search: 'trail cleanup',
			location: 'Tempe, AZ',
			hostGroupId: '42',
			eventType: 'stewardship',
			view: 'calendar',
			month: '2026-12'
		}
	);

	const cleared = applyVolunteerUrlState(filtered, {
		search: '',
		location: '',
		hostGroupId: '',
		eventType: '',
		view: 'list',
		monthDate: defaultMonth,
		defaultMonthDate: defaultMonth,
		monthTouched: false
	});
	assert.equal(
		cleared.toString(),
		'https://3fp.org/volunteer/groups/tempe-bicycle-action-group?auth=required&returnTo=%2Fvolunteer%2Fhosted'
	);
});

test('parseLearnUrlState and applyLearnUrlState sync q, category, and visibleCount while preserving auth=required', () => {
	const base = 'https://3fp.org/learn?auth=required&returnTo=%2Flearn%2Fnew';
	const expanded = applyLearnUrlState(base, {
		search: 'commute',
		category: 'Safety',
		visibleCount: 36,
		pageSize: 12
	});
	assert.equal(
		expanded.toString(),
		'https://3fp.org/learn?auth=required&returnTo=%2Flearn%2Fnew&q=commute&category=Safety&page=3'
	);

	const restored = parseLearnUrlState(expanded.searchParams, {
		pageSize: 12,
		categoryPairs: [['Safety', 'safety']]
	});
	assert.deepEqual(restored, {
		search: 'commute',
		category: 'Safety',
		page: 3,
		visibleCount: 36
	});

	const cleared = applyLearnUrlState(expanded, {
		search: '',
		category: 'all',
		visibleCount: 12,
		pageSize: 12
	});
	assert.equal(cleared.toString(), base);
});

test('parseGroupsUrlState and applyGroupsUrlState round-trip filters, view=map, sort, and page while preserving auth and returnTo', () => {
	const base = 'https://3fp.org/groups?auth=required&returnTo=%2Fgroups%2Fnew';

	const filtered = applyGroupsUrlState(base, {
		q: '  gravel club  ',
		country: 'us',
		state_region: 'AZ',
		group_type_ids: [1, 7, 7],
		skill_level_ids: [2],
		audience_focus_ids: [3, 4],
		riding_discipline_ids: [5],
		sort: 'name',
		view: 'map',
		page: 2
	});

	assert.equal(
		filtered.toString(),
		'https://3fp.org/groups?auth=required&returnTo=%2Fgroups%2Fnew&q=gravel+club&country=US&state_region=AZ&sort=name&group_type_ids=1&group_type_ids=7&skill_level_ids=2&audience_focus_ids=3&audience_focus_ids=4&riding_discipline_ids=5&view=map&page=2'
	);

	const restored = parseGroupsUrlState(filtered.searchParams);
	assert.deepEqual(restored, {
		q: 'gravel club',
		country: 'US',
		state_region: 'AZ',
		group_type_ids: [1, 7],
		skill_level_ids: [2],
		audience_focus_ids: [3, 4],
		riding_discipline_ids: [5],
		sort: 'name',
		view: 'map',
		page: 2
	});

	const unsupportedView = applyGroupsUrlState(filtered, {
		q: '',
		country: '',
		state_region: '',
		group_type_ids: [],
		skill_level_ids: [],
		audience_focus_ids: [],
		riding_discipline_ids: [],
		sort: '',
		view: 'calendar',
		page: 1
	});
	assert.equal(unsupportedView.toString(), base);
	assert.equal(parseGroupsUrlState('view=calendar&page=0').view, 'list');
	assert.equal(parseGroupsUrlState('view=calendar&page=0').page, 1);
});

test('countOverflowGroupTypes and countAdvancedGroupFilters count selected group_types.slice(6) chips accurately', () => {
	const groupTypes = [
		{ id: 1, name: 'Advocacy Organization' },
		{ id: 2, name: 'Bicycle Co-op' },
		{ id: 3, name: 'Collegiate Team' },
		{ id: 4, name: 'Community Ride' },
		{ id: 5, name: 'Cycling Club' },
		{ id: 6, name: 'Mountain Bike Chapter' },
		{ id: 7, name: 'Racing Team' },
		{ id: 8, name: 'Social Group' }
	];

	assert.equal(countOverflowGroupTypes(groupTypes, [1, 5]), 0);
	assert.equal(countOverflowGroupTypes(groupTypes, [7]), 1);
	assert.equal(countOverflowGroupTypes(groupTypes, [2, 7, 8]), 2);

	assert.equal(
		countAdvancedGroupFilters({
			groupTypes,
			group_type_ids: [1, 3],
			skill_level_ids: [],
			audience_focus_ids: [],
			riding_discipline_ids: []
		}),
		0
	);

	assert.equal(
		countAdvancedGroupFilters({
			groupTypes,
			group_type_ids: [2, 7],
			skill_level_ids: [1],
			audience_focus_ids: [4],
			riding_discipline_ids: [2, 5]
		}),
		5
	);
});

test('mapGroupPointWithBadge and resolveGroupMapBadge populate badge from embedded group_x_group_types', () => {
	const groupTypes = [
		{ id: 1, name: 'Advocacy Organization' },
		{ id: 5, name: 'Cycling Club' },
		{ id: 7, name: 'Racing Team' }
	];

	const embeddedPoint = {
		id: 'group-101',
		slug: 'desert-flyers',
		name: 'Desert Flyers',
		latitude: 33.4255,
		longitude: -111.94,
		city: 'Tempe',
		state_region: 'AZ',
		country: 'US',
		group_x_group_types: [{ group_type_id: 99 }, { group_type_id: 5 }, { group_type_id: 7 }]
	};

	const mapped = mapGroupPointWithBadge(embeddedPoint, groupTypes);
	assert.equal(mapped.badge, 'Cycling Club');
	assert.equal('group_x_group_types' in mapped, false);
	assert.equal(mapped.slug, 'desert-flyers');

	const fallbackPoint = {
		id: 'group-202',
		slug: 'canyon-riders',
		name: 'Canyon Riders',
		latitude: 35.1983,
		longitude: -111.6513
	};
	assert.equal(
		resolveGroupMapBadge(fallbackPoint, groupTypes, { 'group-202': ['Advocacy Organization'] }),
		'Advocacy Organization'
	);
	assert.equal(resolveGroupMapBadge(fallbackPoint, groupTypes, {}), '');
});
