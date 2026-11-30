import assert from 'node:assert/strict';
import test from 'node:test';
import {
	buildGroupNewsPath,
	buildGroupPath,
	buildGroupRedirectLocation,
	buildVolunteerGroupPath,
	cleanGroupSlug
} from './groupRouting.js';

test('cleanGroupSlug trims valid slugs and returns empty strings for nullish or blank inputs', () => {
	assert.equal(cleanGroupSlug('reston-bike-club-reston-va'), 'reston-bike-club-reston-va');
	assert.equal(cleanGroupSlug('  reston-bike-club-reston-va  '), 'reston-bike-club-reston-va');
	assert.equal(cleanGroupSlug(''), '');
	assert.equal(cleanGroupSlug('   '), '');
	assert.equal(cleanGroupSlug(null), '');
	assert.equal(cleanGroupSlug(undefined), '');
});

test('group path helpers preserve hyphenated slugs', () => {
	const slug = 'reston-bike-club-reston-va';

	assert.equal(buildGroupPath(slug), '/groups/reston-bike-club-reston-va');
	assert.equal(buildGroupNewsPath(slug), '/groups/reston-bike-club-reston-va/news');
	assert.equal(buildVolunteerGroupPath(slug), '/volunteer/groups/reston-bike-club-reston-va');
});

test('group path helpers URL-encode reserved characters and return empty strings for blank slugs', () => {
	assert.equal(buildGroupPath('velo club/east'), '/groups/velo%20club%2Feast');
	assert.equal(buildGroupNewsPath('  velo club/east  '), '/groups/velo%20club%2Feast/news');
	assert.equal(buildVolunteerGroupPath('velo club/east'), '/volunteer/groups/velo%20club%2Feast');
	assert.equal(buildGroupPath(''), '');
	assert.equal(buildGroupPath('   '), '');
	assert.equal(buildGroupNewsPath(null), '');
	assert.equal(buildVolunteerGroupPath(undefined), '');
});

test('buildGroupRedirectLocation handles query strings, bare question marks, encoded slugs, and blank slugs', () => {
	assert.equal(
		buildGroupRedirectLocation('reston-bike-club-reston-va'),
		'/groups/reston-bike-club-reston-va'
	);
	assert.equal(
		buildGroupRedirectLocation('reston-bike-club-reston-va', ''),
		'/groups/reston-bike-club-reston-va'
	);
	assert.equal(
		buildGroupRedirectLocation('reston-bike-club-reston-va', '?'),
		'/groups/reston-bike-club-reston-va'
	);
	assert.equal(
		buildGroupRedirectLocation('reston-bike-club-reston-va', ' ? '),
		'/groups/reston-bike-club-reston-va'
	);
	assert.equal(
		buildGroupRedirectLocation('reston-bike-club-reston-va', 'auto_follow=1'),
		'/groups/reston-bike-club-reston-va?auto_follow=1'
	);
	assert.equal(
		buildGroupRedirectLocation(
			'reston-bike-club-reston-va',
			'?auto_follow=1&auto_follow_tier=tier_free'
		),
		'/groups/reston-bike-club-reston-va?auto_follow=1&auto_follow_tier=tier_free'
	);
	assert.equal(
		buildGroupRedirectLocation('velo club/east', 'auto_follow=1'),
		'/groups/velo%20club%2Feast?auto_follow=1'
	);
	assert.equal(buildGroupRedirectLocation('', '?auto_follow=1'), '');
	assert.equal(buildGroupRedirectLocation('   ', 'auto_follow=1'), '');
	assert.equal(buildGroupRedirectLocation(null, '?auto_follow=1'), '');
	assert.equal(buildGroupRedirectLocation(undefined, '?auto_follow=1'), '');
});
