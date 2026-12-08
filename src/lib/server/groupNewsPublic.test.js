import assert from 'node:assert/strict';
import test from 'node:test';
import {
	PUBLIC_GROUP_NEWS_GROUP_COLUMNS,
	PUBLIC_GROUP_NEWS_POST_COLUMNS,
	PUBLIC_GROUP_NEWS_PROFILE_COLUMNS,
	PUBLIC_GROUP_NEWS_SUMMARY_COLUMNS,
	getGroupNewsProfilesMap,
	getPublicGroupBySlug,
	getPublicGroupNewsPostBySlug,
	listPublicGroupNewsSummaries
} from './groupNewsPublic.js';

/** @param {Record<string, any>} [handlers] */
function createSupabaseStub(handlers = {}) {
	/** @type {{ table: string, operations: Record<string, any>[] }[]} */
	const queries = [];

	function createBuilder(table) {
		/** @type {{ table: string, operations: Record<string, any>[] }} */
		const record = { table, operations: [] };
		queries.push(record);
		const handler = handlers[table] ?? (() => ({ data: null, error: null }));

		const builder = {
			select(columns, options) {
				record.operations.push({ method: 'select', columns, ...(options ? { options } : {}) });
				return this;
			},
			eq(column, value) {
				record.operations.push({ method: 'eq', column, value });
				return this;
			},
			not(column, operator, value) {
				record.operations.push({ method: 'not', column, operator, value });
				return this;
			},
			in(column, values) {
				record.operations.push({ method: 'in', column, values });
				return this;
			},
			order(column, options) {
				record.operations.push({ method: 'order', column, options });
				return this;
			},
			limit(value) {
				record.operations.push({ method: 'limit', value });
				return this;
			},
			range(from, to) {
				record.operations.push({ method: 'range', from, to });
				return this;
			},
			or(filters) {
				record.operations.push({ method: 'or', filters });
				return this;
			},
			maybeSingle() {
				record.operations.push({ method: 'maybeSingle' });
				return Promise.resolve(handler(record));
			},
			then(resolve, reject) {
				return Promise.resolve(handler(record)).then(resolve, reject);
			}
		};

		return builder;
	}

	return {
		queries,
		from(table) {
			return createBuilder(table);
		}
	};
}

test('getPublicGroupBySlug enforces published predicate and public group column projection', async () => {
	const supabase = createSupabaseStub({
		groups: () => ({
			data: {
				id: 'group_tbag',
				slug: 'tempe-bicycle-action-group',
				name: 'Tempe Bicycle Action Group',
				tagline: 'Better biking in Tempe',
				description: 'Advocacy group',
				logo_url: 'https://example.org/logo.png',
				cover_photo_url: 'https://example.org/cover.png',
				is_published: true,
				internal_notes: 'should-not-leak'
			},
			error: null
		})
	});

	const group = await getPublicGroupBySlug(supabase, ' tempe-bicycle-action-group ');

	assert.equal(supabase.queries.length, 1);
	assert.equal(supabase.queries[0].table, 'groups');
	assert.deepEqual(supabase.queries[0].operations, [
		{ method: 'select', columns: PUBLIC_GROUP_NEWS_GROUP_COLUMNS },
		{ method: 'eq', column: 'slug', value: 'tempe-bicycle-action-group' },
		{ method: 'eq', column: 'is_published', value: true },
		{ method: 'maybeSingle' }
	]);
	assert.equal(PUBLIC_GROUP_NEWS_GROUP_COLUMNS.includes('*'), false);
	assert.ok(group);
	assert.equal('internal_notes' in group, false);
	assert.equal(group.slug, 'tempe-bicycle-action-group');
});

test('getPublicGroupBySlug returns null when group is unpublished', async () => {
	const supabase = createSupabaseStub({
		groups: () => ({
			data: {
				id: 'group_draft',
				slug: 'draft-group',
				name: 'Draft Group',
				is_published: false
			},
			error: null
		})
	});

	assert.equal(await getPublicGroupBySlug(supabase, 'draft-group'), null);
});

test('getGroupNewsProfilesMap projects only public profile display columns', async () => {
	const supabase = createSupabaseStub({
		public_profiles: () => ({
			data: [
				{
					user_id: 'user_1',
					full_name: 'Alex Rider',
					avatar_url: 'https://example.org/avatar.jpg',
					email: 'should-not-expose@example.org'
				}
			],
			error: null
		})
	});

	const map = await getGroupNewsProfilesMap(supabase, ['user_1', 'user_1', '']);
	assert.equal(supabase.queries.length, 1);
	assert.deepEqual(supabase.queries[0].operations, [
		{ method: 'select', columns: PUBLIC_GROUP_NEWS_PROFILE_COLUMNS },
		{ method: 'in', column: 'user_id', values: ['user_1'] }
	]);
	assert.deepEqual(map.get('user_1'), {
		user_id: 'user_1',
		full_name: 'Alex Rider',
		avatar_url: 'https://example.org/avatar.jpg'
	});
});

test('listPublicGroupNewsSummaries enforces published group, non-private filter, pagination, search, and summary projection without body_markdown', async () => {
	const unpublishedClient = createSupabaseStub({
		groups: () => ({ data: null, error: null }),
		group_news_posts: () => {
			assert.fail('group_news_posts should not be queried for unpublished groups');
		}
	});
	const emptyArchive = await listPublicGroupNewsSummaries(unpublishedClient, 'group_draft', {
		page: 2,
		pageSize: 24,
		search: 'bike valet'
	});
	assert.deepEqual(emptyArchive, {
		posts: [],
		totalCount: 0,
		page: 2,
		pageSize: 24,
		search: 'bike valet'
	});

	const supabase = createSupabaseStub({
		groups: () => ({
			data: { id: 'group_tbag', is_published: true },
			error: null
		}),
		group_news_posts: () => ({
			data: [
				{
					id: 'post_25',
					group_id: 'group_tbag',
					created_by_user_id: 'user_1',
					updated_by_user_id: 'user_1',
					title: 'Bike Valet Schedule',
					slug: 'bike-valet-schedule',
					summary: 'Volunteer shifts open for fall festivals.',
					body_markdown: 'Should not be projected in summary mode',
					published_at: '2026-09-12T18:00:00Z',
					created_at: '2026-09-12T17:00:00Z',
					updated_at: '2026-09-12T18:00:00Z',
					source_url: 'https://www.biketempe.org/valet',
					source_name: 'Tempe Bicycle Action Group',
					source_published_at: '2026-09-12T18:00:00Z',
					cover_image_url: null,
					is_private: false,
					internal_column: 'secret'
				},
				{
					id: 'post_private',
					group_id: 'group_tbag',
					title: 'Private Note',
					slug: 'private-note',
					published_at: '2026-09-12T19:00:00Z',
					is_private: true
				}
			],
			count: 645,
			error: null
		})
	});

	const archive = await listPublicGroupNewsSummaries(supabase, 'group_tbag', {
		page: 2,
		pageSize: 24,
		search: '  bike-valet! '
	});

	assert.equal(PUBLIC_GROUP_NEWS_SUMMARY_COLUMNS.includes('*'), false);
	assert.equal(PUBLIC_GROUP_NEWS_SUMMARY_COLUMNS.includes('body_markdown'), false);
	assert.equal(PUBLIC_GROUP_NEWS_SUMMARY_COLUMNS.includes('is_private'), false);
	assert.equal(supabase.queries.length, 2);
	assert.equal(supabase.queries[1].table, 'group_news_posts');
	assert.deepEqual(supabase.queries[1].operations, [
		{
			method: 'select',
			columns: PUBLIC_GROUP_NEWS_SUMMARY_COLUMNS,
			options: { count: 'exact' }
		},
		{ method: 'eq', column: 'group_id', value: 'group_tbag' },
		{ method: 'not', column: 'published_at', operator: 'is', value: null },
		{ method: 'eq', column: 'is_private', value: false },
		{
			method: 'order',
			column: 'published_at',
			options: { ascending: false, nullsFirst: false }
		},
		{
			method: 'order',
			column: 'created_at',
			options: { ascending: false }
		},
		{ method: 'range', from: 24, to: 47 },
		{
			method: 'or',
			filters:
				'title.ilike.%bike-valet%,summary.ilike.%bike-valet%,slug.ilike.%bike-valet%,body_markdown.ilike.%bike-valet%'
		}
	]);
	assert.equal(archive.totalCount, 645);
	assert.equal(archive.page, 2);
	assert.equal(archive.pageSize, 24);
	assert.equal(archive.search, 'bike-valet');
	assert.equal(archive.posts.length, 1);
	assert.equal(archive.posts[0].slug, 'bike-valet-schedule');
	assert.equal(archive.posts[0].preview_text, 'Volunteer shifts open for fall festivals.');
	assert.equal('body_markdown' in archive.posts[0], false);
	assert.equal('is_private' in archive.posts[0], false);
	assert.equal('internal_column' in archive.posts[0], false);
});

test('getPublicGroupNewsPostBySlug enforces published group, non-private published post, and public columns', async () => {
	const unpublishedClient = createSupabaseStub({
		groups: () => ({ data: null, error: null }),
		group_news_posts: () => {
			assert.fail('group_news_posts should not be queried for unpublished groups');
		}
	});
	assert.equal(
		await getPublicGroupNewsPostBySlug(unpublishedClient, 'group_draft', 'post-1'),
		null
	);

	const privatePostClient = createSupabaseStub({
		groups: () => ({ data: { id: 'group_tbag', is_published: true }, error: null }),
		group_news_posts: () => ({
			data: {
				id: 'post_private',
				group_id: 'group_tbag',
				title: 'Private Update',
				slug: 'private-update',
				body_markdown: 'Members only',
				published_at: '2026-10-05T18:00:00Z',
				is_private: true
			},
			error: null
		})
	});
	assert.equal(
		await getPublicGroupNewsPostBySlug(privatePostClient, 'group_tbag', 'private-update'),
		null
	);

	const publishedClient = createSupabaseStub({
		groups: () => ({ data: { id: 'group_tbag', is_published: true }, error: null }),
		group_news_posts: () => ({
			data: {
				id: 'post_99',
				group_id: 'group_tbag',
				created_by_user_id: 'user_1',
				updated_by_user_id: 'user_1',
				title: 'Mill Avenue Bike Lanes',
				slug: 'mill-avenue-bike-lanes',
				summary: null,
				body_markdown: 'Protected **lanes** open next week.',
				published_at: '2026-08-01T12:00:00Z',
				created_at: '2026-08-01T11:00:00Z',
				updated_at: '2026-08-01T12:00:00Z',
				source_url: null,
				source_name: null,
				source_published_at: null,
				cover_image_url: null,
				is_private: false,
				secret_flag: true
			},
			error: null
		})
	});

	const post = await getPublicGroupNewsPostBySlug(
		publishedClient,
		'group_tbag',
		' mill-avenue-bike-lanes '
	);
	assert.ok(post);
	assert.deepEqual(publishedClient.queries[1].operations, [
		{ method: 'select', columns: PUBLIC_GROUP_NEWS_POST_COLUMNS },
		{ method: 'eq', column: 'group_id', value: 'group_tbag' },
		{ method: 'eq', column: 'slug', value: 'mill-avenue-bike-lanes' },
		{ method: 'not', column: 'published_at', operator: 'is', value: null },
		{ method: 'eq', column: 'is_private', value: false },
		{ method: 'maybeSingle' }
	]);
	assert.equal(post.slug, 'mill-avenue-bike-lanes');
	assert.equal(post.is_published, true);
	assert.equal('is_private' in post, false);
	assert.equal('secret_flag' in post, false);
	assert.equal(post.preview_text, 'Protected lanes open next week.');
});

test('groupNewsPublic loaders strip retired *.supabase.co media URLs while preserving valid supabase.3fp.org and third-party URLs', async () => {
	const retiredCover = 'https://oldproj.supabase.co/storage/v1/object/public/group-media/cover.jpg';
	const retiredLogo = 'https://oldproj.supabase.co/storage/v1/object/public/group-media/logo.png';
	const valid3fpUrl = 'https://supabase.3fp.org/storage/v1/object/public/group-media/hero.jpg';
	const thirdPartyUrl = 'https://cdn.example.org/images/ride-banner.jpg';

	const retiredGroupClient = createSupabaseStub({
		groups: () => ({
			data: {
				id: 'group_retired',
				slug: 'tempe-bicycle-action-group',
				name: 'Tempe Bicycle Action Group',
				tagline: 'Better biking',
				description: 'Advocacy',
				logo_url: retiredLogo,
				cover_photo_url: retiredCover,
				is_published: true
			},
			error: null
		})
	});
	const sanitizedRetiredGroup = await getPublicGroupBySlug(
		retiredGroupClient,
		'tempe-bicycle-action-group'
	);
	assert.ok(sanitizedRetiredGroup);
	assert.equal(sanitizedRetiredGroup.cover_photo_url, null);
	assert.equal(sanitizedRetiredGroup.logo_url, null);

	const validGroupClient = createSupabaseStub({
		groups: () => ({
			data: {
				id: 'group_valid',
				slug: 'phoenix-riders',
				name: 'Phoenix Riders',
				logo_url: thirdPartyUrl,
				cover_photo_url: valid3fpUrl,
				is_published: true
			},
			error: null
		})
	});
	const sanitizedValidGroup = await getPublicGroupBySlug(validGroupClient, 'phoenix-riders');
	assert.ok(sanitizedValidGroup);
	assert.equal(sanitizedValidGroup.cover_photo_url, valid3fpUrl);
	assert.equal(sanitizedValidGroup.logo_url, thirdPartyUrl);

	const summariesClient = createSupabaseStub({
		groups: () => ({ data: { id: 'group_tbag', is_published: true }, error: null }),
		group_news_posts: () => ({
			data: [
				{
					id: 'post_retired',
					group_id: 'group_tbag',
					title: 'Retired Cover Post',
					slug: 'retired-cover-post',
					summary: 'Summary text',
					published_at: '2026-09-12T18:00:00Z',
					created_at: '2026-09-12T17:00:00Z',
					updated_at: '2026-09-12T18:00:00Z',
					cover_image_url: retiredCover,
					is_private: false
				},
				{
					id: 'post_3fp',
					group_id: 'group_tbag',
					title: 'Valid 3FP Cover Post',
					slug: 'valid-3fp-cover-post',
					summary: 'Summary text',
					published_at: '2026-09-11T18:00:00Z',
					created_at: '2026-09-11T17:00:00Z',
					updated_at: '2026-09-11T18:00:00Z',
					cover_image_url: valid3fpUrl,
					is_private: false
				},
				{
					id: 'post_third_party',
					group_id: 'group_tbag',
					title: 'Third Party Cover Post',
					slug: 'third-party-cover-post',
					summary: 'Summary text',
					published_at: '2026-09-10T18:00:00Z',
					created_at: '2026-09-10T17:00:00Z',
					updated_at: '2026-09-10T18:00:00Z',
					cover_image_url: thirdPartyUrl,
					is_private: false
				}
			],
			count: 3,
			error: null
		})
	});
	const archive = await listPublicGroupNewsSummaries(summariesClient, 'group_tbag');
	assert.equal(archive.posts.length, 3);
	assert.equal(archive.posts[0].cover_image_url, null);
	assert.equal(archive.posts[1].cover_image_url, valid3fpUrl);
	assert.equal(archive.posts[2].cover_image_url, thirdPartyUrl);

	const retiredPostClient = createSupabaseStub({
		groups: () => ({ data: { id: 'group_tbag', is_published: true }, error: null }),
		group_news_posts: () => ({
			data: {
				id: 'post_retired',
				group_id: 'group_tbag',
				title: 'Retired Cover Post',
				slug: 'retired-cover-post',
				body_markdown: 'Body text',
				published_at: '2026-09-12T18:00:00Z',
				cover_image_url: retiredCover,
				is_private: false
			},
			error: null
		})
	});
	const retiredPost = await getPublicGroupNewsPostBySlug(
		retiredPostClient,
		'group_tbag',
		'retired-cover-post'
	);
	assert.ok(retiredPost);
	assert.equal(retiredPost.cover_image_url, null);

	const validPostClient = createSupabaseStub({
		groups: () => ({ data: { id: 'group_tbag', is_published: true }, error: null }),
		group_news_posts: () => ({
			data: {
				id: 'post_valid',
				group_id: 'group_tbag',
				title: 'Valid Cover Post',
				slug: 'valid-cover-post',
				body_markdown: 'Body text',
				published_at: '2026-09-12T18:00:00Z',
				cover_image_url: valid3fpUrl,
				is_private: false
			},
			error: null
		})
	});
	const validPost = await getPublicGroupNewsPostBySlug(
		validPostClient,
		'group_tbag',
		'valid-cover-post'
	);
	assert.ok(validPost);
	assert.equal(validPost.cover_image_url, valid3fpUrl);
});
