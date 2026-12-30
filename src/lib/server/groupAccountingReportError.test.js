import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compile } from 'svelte/compiler';
import { render } from 'svelte/server';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/** @type {{ serviceClient: any }} */
const harness = {
	serviceClient: null
};

/** @type {any} */ (globalThis).__GROUP_REPORT_ERROR_HARNESS__ = harness;

/** @type {Record<string, string>} */
const VIRTUAL_MODULES = {
	'virtual:test-group-report-supabase':
		'export const createServiceSupabaseClient = () => globalThis.__GROUP_REPORT_ERROR_HARNESS__.serviceClient;'
};

registerHooks({
	resolve(specifier, context, nextResolve) {
		const normalized = specifier.endsWith('.js') ? specifier.slice(0, -3) : specifier;
		if (normalized === '#lib/server/supabaseClient') {
			return { shortCircuit: true, url: 'virtual:test-group-report-supabase' };
		}
		if (specifier.startsWith('#lib/') && !path.extname(specifier)) {
			return nextResolve(
				pathToFileURL(path.join(repoRoot, 'src/lib', `${specifier.slice(5)}.js`)).href,
				context
			);
		}
		return nextResolve(specifier, context);
	},
	load(url, context, nextLoad) {
		if (Object.hasOwn(VIRTUAL_MODULES, url)) {
			return { format: 'module', shortCircuit: true, source: VIRTUAL_MODULES[url] };
		}
		if (url.startsWith('file://') && url.endsWith('.svelte')) {
			const filename = fileURLToPath(url);
			const source = readFileSync(filename, 'utf8');
			const compiled = compile(source, { filename, generate: 'server' });
			return { format: 'module', shortCircuit: true, source: compiled.js.code };
		}
		return nextLoad(url, context);
	}
});

const { load } = await import('../../routes/groups/[slug]/reports/[reportSlug]/+page.server.js');
const { default: GroupReportPage } =
	await import('../../routes/groups/[slug]/reports/[reportSlug]/+page.svelte');

/**
 * @param {{
 *   groupResult?: { data: any, error?: any },
 *   reportResult?: { data: any, error?: any }
 * }} options
 */
function createMockSupabase({
	groupResult = { data: null, error: null },
	reportResult = { data: null, error: null }
}) {
	return {
		/** @param {string} table */
		from(table) {
			const result = table === 'groups' ? groupResult : reportResult;
			const builder = {
				select() {
					return builder;
				},
				eq() {
					return builder;
				},
				maybeSingle: async () => result
			};
			return builder;
		}
	};
}

/**
 * @param {string} html
 * @returns {Array<{ href: string, text: string }>}
 */
function parseAnchors(html) {
	return Array.from(html.matchAll(/<a\b[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g)).map(
		([, href, inner]) => ({
			href,
			text: inner
				.replace(/<[^>]+>/g, ' ')
				.replace(/\s+/g, ' ')
				.trim()
		})
	);
}

/**
 * @param {string} html
 */
function extractAlertBlocks(html) {
	return Array.from(html.matchAll(/<div\b[^>]*role="alert"[^>]*>([\s\S]*?)<\/div>/g)).map(
		([, inner]) => inner
	);
}

const samplePublishedGroup = {
	id: 'grp-1',
	slug: 'tempe-bicycle-action-group',
	name: 'Tempe Bicycle Action Group',
	logo_url: null,
	is_published: true
};

test('report loader preserves group when report query errors or report is missing', async () => {
	// Missing supabase client -> error only
	harness.serviceClient = null;
	const unavailable = await load(
		/** @type {any} */ ({ params: { slug: samplePublishedGroup.slug, reportSlug: '2026-q1' } })
	);
	assert.deepEqual(unavailable, { error: 'Reports are unavailable.' });

	// Missing group -> error only
	harness.serviceClient = createMockSupabase({ groupResult: { data: null, error: null } });
	const missingGroup = await load(
		/** @type {any} */ ({ params: { slug: 'unknown-group', reportSlug: '2026-q1' } })
	);
	assert.deepEqual(missingGroup, { error: 'Group not found.' });

	// Report query error -> preserves group
	harness.serviceClient = createMockSupabase({
		groupResult: { data: samplePublishedGroup, error: null },
		reportResult: { data: null, error: { message: 'Database read timeout' } }
	});
	const queryError = await load(
		/** @type {any} */ ({ params: { slug: samplePublishedGroup.slug, reportSlug: '2026-q1' } })
	);
	assert.deepEqual(queryError, {
		group: samplePublishedGroup,
		error: 'Database read timeout'
	});

	// Report not found -> preserves group
	harness.serviceClient = createMockSupabase({
		groupResult: { data: samplePublishedGroup, error: null },
		reportResult: { data: null, error: null }
	});
	const missingReport = await load(
		/** @type {any} */ ({ params: { slug: samplePublishedGroup.slug, reportSlug: 'missing' } })
	);
	assert.deepEqual(missingReport, {
		group: samplePublishedGroup,
		error: 'Report not found.'
	});
});

test('report errors omit unpublished group metadata', async () => {
	const group = { ...samplePublishedGroup, is_published: false };
	for (const error of [null, { message: 'Database read timeout' }]) {
		harness.serviceClient = createMockSupabase({
			groupResult: { data: group },
			reportResult: { data: null, error }
		});
		const result = await load(
			/** @type {any} */ ({ params: { slug: group.slug, reportSlug: 'missing' } })
		);
		assert.deepEqual(result, { error: error?.message ?? 'Report not found.' });
	}
});

test('report error SSR renders single h1, text-only role="alert", and group back link when group is published', () => {
	const { body } = render(GroupReportPage, {
		props: {
			data: /** @type {any} */ ({
				group: samplePublishedGroup,
				error: 'Report not found.'
			})
		}
	});

	const h1Matches = Array.from(body.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/g));
	assert.equal(h1Matches.length, 1, 'expected exactly one <h1> on error page');
	assert.equal(h1Matches[0][1].trim(), 'Report Unavailable');
	assert.doesNotMatch(body, /<h3\b[^>]*>Report Unavailable<\/h3>/);

	const alertBlocks = extractAlertBlocks(body);
	assert.equal(alertBlocks.length, 1, 'expected a single role="alert" message container');
	assert.match(alertBlocks[0], /Report Unavailable/);
	assert.match(alertBlocks[0], /Report not found\./);
	assert.doesNotMatch(alertBlocks[0], /<a\b/i, 'role="alert" must not wrap navigation links');

	const navMatch = body.match(/<nav\b[^>]*aria-label="Breadcrumb"[^>]*>([\s\S]*?)<\/nav>/);
	assert.ok(navMatch, 'expected BreadcrumbNav on error page');
	const navAnchors = parseAnchors(navMatch[1]);
	assert.deepEqual(navAnchors, [
		{
			href: `/groups/${samplePublishedGroup.slug}`,
			text: `Back to ${samplePublishedGroup.name}`
		}
	]);
});

test('report error SSR falls back to /groups when group is missing or unpublished', () => {
	const fallbackCases = [
		{
			label: 'missing group',
			data: { error: 'Group not found.' }
		},
		{
			label: 'unavailable reports',
			data: { error: 'Reports are unavailable.' }
		},
		{
			label: 'unpublished group',
			data: {
				group: {
					...samplePublishedGroup,
					slug: 'private-club',
					name: 'Private Club',
					is_published: false
				},
				error: 'Report not found.'
			}
		}
	];

	for (const testCase of fallbackCases) {
		const { body } = render(GroupReportPage, {
			props: { data: /** @type {any} */ (testCase.data) }
		});

		const h1Matches = Array.from(body.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/g));
		assert.equal(h1Matches.length, 1, `expected exactly one <h1> for ${testCase.label}`);
		assert.equal(h1Matches[0][1].trim(), 'Report Unavailable');

		const alertBlocks = extractAlertBlocks(body);
		assert.equal(alertBlocks.length, 1, `expected text-only role="alert" for ${testCase.label}`);
		assert.doesNotMatch(
			alertBlocks[0],
			/<a\b/i,
			`role="alert" must not wrap links for ${testCase.label}`
		);

		const navMatch = body.match(/<nav\b[^>]*aria-label="Breadcrumb"[^>]*>([\s\S]*?)<\/nav>/);
		assert.ok(navMatch, `expected BreadcrumbNav for ${testCase.label}`);
		const navAnchors = parseAnchors(navMatch[1]);
		assert.deepEqual(navAnchors, [{ href: '/groups', text: 'Browse groups' }]);
		assert.doesNotMatch(
			body,
			/href="\/groups\/private-club"/,
			`must not link to unpublished group for ${testCase.label}`
		);
	}
});
