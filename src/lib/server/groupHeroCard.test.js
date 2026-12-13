import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { compile } from 'svelte/compiler';

const groupHeroCardPath = fileURLToPath(
	new URL('../components/groups/GroupHeroCard.svelte', import.meta.url)
);
const volunteerGroupPagePath = fileURLToPath(
	new URL('../../routes/volunteer/groups/[slug]/+page.svelte', import.meta.url)
);

test('GroupHeroCard compiles cleanly for client and server targets', async () => {
	const source = await readFile(groupHeroCardPath, 'utf8');
	const clientCompiled = compile(source, {
		filename: groupHeroCardPath,
		generate: 'client'
	});
	const serverCompiled = compile(source, {
		filename: groupHeroCardPath,
		generate: 'server'
	});

	assert.equal(clientCompiled.warnings.length, 0);
	assert.equal(serverCompiled.warnings.length, 0);
});

test('GroupHeroCard removes legacy overlay, rounded corners, orbs, gradients, and pulse CSS', async () => {
	const source = await readFile(groupHeroCardPath, 'utf8');

	assert.doesNotMatch(source, /aspect-\[16\/9\]/);
	assert.doesNotMatch(source, /aspect-\[21\/9\]/);
	assert.doesNotMatch(source, /\brounded-[^\s"']+/);
	assert.doesNotMatch(source, /app-orb/);
	assert.doesNotMatch(source, /cta-pulse/);
	assert.doesNotMatch(source, /logo-ring/);
	assert.doesNotMatch(source, /bg-gradient-/);
	assert.doesNotMatch(source, /drop-shadow/);
	assert.doesNotMatch(source, /<style[\s>]/);
});

test('GroupHeroCard uses the split Lane Lines hero grid, wrap-anywhere heading, and reduced-motion transitions', async () => {
	const source = await readFile(groupHeroCardPath, 'utf8');

	assert.match(source, /grid\s+grid-cols-1\s+lg:grid-cols-\[minmax\(0,1\.15fr\)_minmax\(0,1fr\)\]/);
	assert.match(source, /bg-primary-500/);
	assert.match(source, /bg-surface-950/);
	assert.match(source, /bg-secondary-500/);
	assert.match(source, /bg-tertiary-500/);
	assert.match(source, />3FT</);
	assert.match(source, /<h1[\s\S]*?min-w-0[\s\S]*?wrap-anywhere[\s\S]*?>/);
	assert.match(source, /motion-safe:transition/);
});

test('GroupHeroCard preserves CTA branches, _self mail/phone links, and accessible mobile contact icons', async () => {
	const source = await readFile(groupHeroCardPath, 'utf8');

	for (const propName of ['group', 'canEdit', 'primaryCta', 'membershipCta', 'contactLinks']) {
		assert.match(source, new RegExp(`\\b${propName}\\b`));
	}

	assert.match(source, /\/groups\/\$\{group\?\.slug \?\? ''\}\/manage/);
	assert.match(source, /Manage Group/);
	assert.match(source, /primaryCta\.key !== 'custom'/);
	assert.match(source, /\^https\?:\/i\.test\(primaryCta\.href\)/);
	assert.match(
		source,
		/primaryCta\?\.key === 'email' \|\| primaryCta\?\.key === 'phone'\s*\?\s*'_self'\s*:\s*isExternalPrimaryCta\s*\?\s*'_blank'\s*:\s*undefined/
	);
	assert.match(source, /isExternalPrimaryCta \? 'noopener noreferrer' : undefined/);
	assert.match(source, /membershipCta\.href/);
	assert.match(source, /membershipCta\.onClick/);
	assert.match(source, /aria-label=\{getContactLabel\(c\)\}/);
	assert.match(source, /\bmin-h-11\b/);
	assert.match(source, /\bmin-w-11\b/);
	assert.match(source, /c\.key === 'email' \|\| c\.key === 'phone' \? '_self' : '_blank'/);
});

test('volunteer group route renders GroupHeroCard in a full-bleed wrapper with contactLinks', async () => {
	const source = await readFile(volunteerGroupPagePath, 'utf8');

	assert.match(source, /<FullBleedShell\b/);
	assert.doesNotMatch(source, /class="-mx-4 -mt-4 mb-4"/);
	assert.doesNotMatch(source, /max-w-7xl/);
	assert.match(
		source,
		/<GroupHeroCard\s+\{group\}\s+canEdit=\{false\}\s+\{contactLinks\}\s+\{primaryCta\}\s+profileHref=""\s*\/>/
	);
});

test('GroupHeroCard derives rectangular Group Profile link to /groups/[slug] with or without primaryCta', async () => {
	const source = await readFile(groupHeroCardPath, 'utf8');

	assert.match(source, /buildGroupProfileHref\(group\?\.slug\)/);
	assert.match(
		source,
		/Boolean\(canEdit \|\| primaryCta \|\| resolvedProfileHref \|\| membershipCta\)/
	);
	assert.match(source, /<span>Group Profile<\/span>/);
	assert.doesNotMatch(source, /\bbackdrop-blur\b/);
});

test('GroupHeroCard deduplicates covers and guards logo and cover images with watchImageError', async () => {
	const source = await readFile(groupHeroCardPath, 'utf8');

	assert.match(source, /resolveDistinctGroupCoverUrl\(group\)/);
	assert.match(source, /watchImageError/);
	assert.match(source, /markImageFailed\(logoImage\)/);
	assert.match(source, /markImageFailed\(coverImage\)/);
	assert.match(source, /<IconUsers\b/);
});

test('group media helpers suppress duplicate logos, favicons, and rank active distinct covers first', async () => {
	const {
		isFaviconMediaUrl,
		isRetiredSupabaseStorageUrl,
		normalizeMediaUrl,
		rankGroupsForCoverDiscovery,
		resolveDistinctGroupCoverUrl
	} = await import('../groups/media.js');

	assert.equal(
		normalizeMediaUrl('http://Example.COM/assets/logo.png/#top'),
		'https://example.com/assets/logo.png'
	);
	assert.equal(isFaviconMediaUrl('https://club.org/favicon.ico'), true);
	assert.equal(isFaviconMediaUrl('https://club.org/apple-touch-icon-180x180.png'), true);
	assert.equal(isFaviconMediaUrl('https://club.org/photos/group-ride.jpg'), false);

	assert.equal(
		isRetiredSupabaseStorageUrl(
			'https://vhrvkhrvdtzgpagcmkzd.supabase.co/storage/v1/object/public/group-assets/cover.jpg'
		),
		true
	);
	assert.equal(
		isRetiredSupabaseStorageUrl(
			'https://supabase.3fp.org/storage/v1/object/public/group-assets/cover.jpg'
		),
		false
	);

	// Duplicate logo URL (even across http vs https / trailing slash) is suppressed
	assert.equal(
		resolveDistinctGroupCoverUrl({
			cover_photo_url: 'http://bikeeastbay.org/logo.png/',
			logo_url: 'https://BikeEastBay.org/logo.png'
		}),
		''
	);
	// Favicon cover is suppressed
	assert.equal(
		resolveDistinctGroupCoverUrl({
			cover_photo_url: 'https://club.org/favicon.ico',
			logo_url: 'https://club.org/logo.png'
		}),
		''
	);
	// Distinct photo cover is preserved
	assert.equal(
		resolveDistinctGroupCoverUrl({
			cover_photo_url: 'https://club.org/photos/trail.jpg',
			logo_url: 'https://club.org/logo.png'
		}),
		'https://club.org/photos/trail.jpg'
	);

	const ranked = rankGroupsForCoverDiscovery([
		{
			slug: 'dup-logo',
			cover_photo_url: 'https://club.org/logo.png',
			logo_url: 'https://club.org/logo.png'
		},
		{
			slug: 'retired-cover',
			cover_photo_url:
				'https://vhrvkhrvdtzgpagcmkzd.supabase.co/storage/v1/object/public/group-assets/cover.jpg',
			logo_url: 'https://club.org/logo.png'
		},
		{
			slug: 'active-cover',
			cover_photo_url: 'https://images.club.org/trail.jpg',
			logo_url: 'https://images.club.org/logo.png'
		}
	]);
	assert.deepEqual(
		ranked.map((g) => g.slug),
		['active-cover', 'retired-cover', 'dup-logo']
	);
});
