import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

// The root entry costs about 380 MB of heap, enough to push the web container to its limit.
test('server code imports @vercel/sdk by subpath only', () => {
	const offenders = readdirSync('src', { recursive: true, encoding: 'utf8' })
		.filter((file) => file.endsWith('.js') && !file.endsWith('.test.js'))
		.filter((file) =>
			/(from\s*|import\(\s*)['"]@vercel\/sdk['"]/.test(readFileSync(path.join('src', file), 'utf8'))
		);
	assert.deepEqual(offenders, []);
});
