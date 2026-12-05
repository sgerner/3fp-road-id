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

test('legacy group-assets rows fall back to metadata.source_url and mark unrecoverable files unavailable', () => {
	/** @type {any[]} */
	const buckets = groupGroupAssetsByBucket([
		{
			id: 'tbag-pdf-legacy',
			title: 'Tempe Bike Map',
			asset_kind: 'file',
			bucket_id: 'group-assets',
			mime_type: 'application/pdf',
			file_name: 'Tempe-Bike-Map.pdf',
			file_url:
				'https://vhrvkhrvdtzgpagcmkzd.supabase.co/storage/v1/object/public/group-assets/groups/tbag/files/map.pdf',
			metadata: {
				bucket: 'files',
				source_url: 'https://www.biketempe.org/wp-content/uploads/2023/12/Tempe-Bike-Map.pdf'
			}
		},
		{
			id: 'tbag-pdf-farin-empty',
			title: 'Club Bylaws',
			asset_kind: 'file',
			bucket_id: 'group-assets',
			mime_type: 'application/pdf',
			file_name: 'Bylaws.pdf',
			file_url:
				'https://supabase.3fp.org/storage/v1/object/public/group-assets/groups/tbag/files/bylaws.pdf',
			metadata: {
				bucket: 'files',
				source_url: 'https://www.biketempe.org/wp-content/uploads/2020/01/Bylaws.pdf'
			}
		},
		{
			id: 'unrecoverable-pdf',
			title: 'Legacy Waiver Without Source',
			asset_kind: 'file',
			bucket_id: 'group-assets',
			mime_type: 'application/pdf',
			file_name: 'waiver.pdf',
			file_url:
				'https://supabase.3fp.org/storage/v1/object/public/group-assets/groups/other/files/waiver.pdf',
			metadata: { bucket: 'files' }
		},
		{
			id: 'unrecoverable-photo',
			title: 'Dead Storage Photo',
			asset_kind: 'file',
			bucket_id: 'group-assets',
			mime_type: 'image/jpeg',
			file_url:
				'https://vhrvkhrvdtzgpagcmkzd.supabase.co/storage/v1/object/public/group-assets/groups/other/photos/dead.jpg',
			metadata: { bucket: 'photos' }
		}
	]);

	const filesBucket = buckets.find((bucket) => bucket.slug === 'files');
	assert.ok(filesBucket);
	assert.deepEqual(
		filesBucket.document_assets.map((asset) => ({
			id: asset.id,
			href: asset.href,
			isUnavailable: asset.isUnavailable
		})),
		[
			{
				id: 'tbag-pdf-legacy',
				href: 'https://www.biketempe.org/wp-content/uploads/2023/12/Tempe-Bike-Map.pdf',
				isUnavailable: false
			},
			{
				id: 'tbag-pdf-farin-empty',
				href: 'https://www.biketempe.org/wp-content/uploads/2020/01/Bylaws.pdf',
				isUnavailable: false
			},
			{
				id: 'unrecoverable-pdf',
				href: '',
				isUnavailable: true
			}
		]
	);

	const photosBucket = buckets.find((bucket) => bucket.slug === 'photos');
	assert.equal(photosBucket, undefined);
});
