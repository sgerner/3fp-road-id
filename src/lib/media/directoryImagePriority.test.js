import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (path) => fs.readFileSync(new URL(path, import.meta.url), 'utf8');

test('directory heroes hidden on phones are not downloaded there', () => {
	for (const page of ['ride', 'groups']) {
		const source = read(`../../routes/${page}/+page.svelte`);
		assert.match(
			source,
			/<source\s+media="\(min-width: 64rem\)"\s+srcset=[^]*?<img\s+src=\{LAZY_IMAGE_PLACEHOLDER\}/,
			page
		);
	}
});

test('the first directory card image is not lazy loaded', () => {
	assert.match(read('../../routes/ride/+page.svelte'), /loading=\{i === 0 \? 'eager' : 'lazy'\}/);
	assert.match(
		read('../../routes/groups/+page.svelte'),
		/loading=\{index === 0 \? 'eager' : 'lazy'\}/
	);
});

test('the home hero preload selects the same candidate as the image', () => {
	const source = read('../../routes/+page.svelte');
	const preload = source.match(/imagesizes="([^"]+)"/)?.[1];
	assert.ok(preload);
	assert.equal(source.match(/\ssizes="([^"]+)"/)?.[1], preload);
});
