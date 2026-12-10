import assert from 'node:assert/strict';
import test from 'node:test';
import {
	GROUP_SOCIAL_CHANNELS,
	GROUP_SOCIAL_LABELS,
	GROUP_SOCIAL_LINK_KEYS,
	collectGroupSocialLinkInputs,
	mergePreservedGroupSocialLinks,
	normalizeGroupSocialLinks
} from '#lib/groups/socialLinks.js';

test('group form submissions preserve Mastodon and Discord and normalize Instagram posts', () => {
	const form = new FormData();
	form.set('social_mastodon', '@club@cycling.example');
	form.set('social_discord', 'community');
	form.set(
		'social_instagram_posts',
		[
			'https://instagram.com/p/one/?ref=abc',
			'https://www.instagram.com/p/one/',
			'https://unrelated.example/p/nope/',
			'https://www.instagram.com/reel/two',
			'https://www.instagram.com/tv/three',
			'https://www.instagram.com/p/four'
		].join('\n')
	);

	assert.deepEqual(
		collectGroupSocialLinkInputs((field) => form.get(`social_${field}`)),
		{
			mastodon: 'https://cycling.example/@club',
			discord: 'https://discord.gg/community',
			instagram_posts: [
				'https://www.instagram.com/p/one/',
				'https://www.instagram.com/reel/two/',
				'https://www.instagram.com/tv/three/'
			]
		}
	);
});

test('shared social link registry includes Meetup and Other Link and validates them as safe HTTP/HTTPS URLs', () => {
	assert.equal(GROUP_SOCIAL_CHANNELS.length, 13);
	assert.ok(GROUP_SOCIAL_LINK_KEYS.includes('meetup'));
	assert.ok(GROUP_SOCIAL_LINK_KEYS.includes('other'));
	assert.equal(GROUP_SOCIAL_LABELS.meetup, 'Meetup');
	assert.equal(GROUP_SOCIAL_LABELS.other, 'Other Link');

	const form = new FormData();
	form.set('social_meetup', 'https://www.meetup.com/adirondack-velo-club');
	form.set('social_other', 'groups.google.com/forum/#!forum/adkveloclub');

	assert.deepEqual(
		collectGroupSocialLinkInputs((field) => form.get(`social_${field}`)),
		{
			meetup: 'https://www.meetup.com/adirondack-velo-club',
			other: 'https://groups.google.com/forum/#!forum/adkveloclub'
		}
	);

	const rejected = normalizeGroupSocialLinks({
		meetup: 'javascript:alert(1)',
		other: 'data:text/html,<script>alert(1)</script>'
	});
	assert.deepEqual(rejected, {});

	const rejectedBareToken = normalizeGroupSocialLinks({
		meetup: 'not-a-domain',
		other: 'mailto:club@example.org'
	});
	assert.deepEqual(rejectedBareToken, {});
});

test('mergePreservedGroupSocialLinks retains unknown non-reserved keys while respecting managed and reserved keys', () => {
	const merged = mergePreservedGroupSocialLinks(
		{
			instagram: 'https://www.instagram.com/old',
			meetup: 'https://www.meetup.com/old-club',
			other: 'https://groups.google.com/forum/#!forum/adkveloclub',
			legacy_forum: 'https://forum.example.org/rides',
			cover_photo_alt: 'Should not be copied by generic merge',
			instagram_posts: ['https://www.instagram.com/p/OLD/']
		},
		{
			other: 'https://groups.google.com/forum/#!forum/adkveloclub'
		}
	);

	assert.deepEqual(merged, {
		other: 'https://groups.google.com/forum/#!forum/adkveloclub',
		legacy_forum: 'https://forum.example.org/rides'
	});
});
