import assert from 'node:assert/strict';
import test from 'node:test';
import { groupGroupAssetsByBucket } from '../groups/assets.js';

test('group assets honor an explicit display order before recency', () => {
	/** @type {any[]} */
	const buckets = groupGroupAssetsByBucket([
		{
			title: 'Third',
			asset_kind: 'link',
			external_url: 'https://example.org/third',
			sort_order: 1,
			updated_at: '2026-08-30T13:00:00Z'
		},
		{
			title: 'Second',
			asset_kind: 'link',
			external_url: 'https://example.org/second',
			sort_order: 0,
			updated_at: '2026-08-30T11:00:00Z'
		},
		{
			title: 'First',
			asset_kind: 'link',
			external_url: 'https://example.org/first',
			sort_order: 0,
			updated_at: '2026-08-30T12:00:00Z'
		}
	]);

	assert.deepEqual(
		buckets.find((bucket) => bucket.slug === 'links').assets.map((asset) => asset.title),
		['First', 'Second', 'Third']
	);
});

test('public asset buckets exclude unsafe legacy URLs', () => {
	/** @type {any[]} */
	const buckets = groupGroupAssetsByBucket([
		{ id: 'unsafe', asset_kind: 'link', external_url: 'javascript:alert(1)' },
		{ id: 'safe', asset_kind: 'link', external_url: 'https://example.org/resource' }
	]);

	assert.deepEqual(
		buckets.find((bucket) => bucket.slug === 'links').assets.map((asset) => asset.href),
		['https://example.org/resource']
	);
});
