import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const dockerfile = fs.readFileSync(
	new URL('../../../ops/farin/Dockerfile', import.meta.url),
	'utf8'
);
const dockerignore = fs.readFileSync(new URL('../../../.dockerignore', import.meta.url), 'utf8');

/**
 * Split Dockerfile text into named build stages and normalize continuations.
 * @param {string} source
 */
function parseStages(source) {
	const normalized = source.replace(/\\\r?\n\s*/g, ' ');
	/** @type {Map<string, string[]>} */
	const stages = new Map();
	let current = '';

	for (const rawLine of normalized.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith('#')) continue;
		const fromMatch = line.match(/^FROM\s+\S+\s+AS\s+(\S+)$/i);
		if (fromMatch) {
			current = fromMatch[1];
			stages.set(current, []);
			continue;
		}
		if (current) {
			stages.get(current)?.push(line);
		}
	}
	return stages;
}

/**
 * Convert a single .dockerignore glob pattern into a RegExp matching a normalized relative path.
 * @param {string} pattern
 */
function globToRegExp(pattern) {
	const cleaned = pattern.replace(/^\/+|\/+$/g, '');
	let regex = '^';
	for (let i = 0; i < cleaned.length; i += 1) {
		const ch = cleaned[i];
		if (ch === '*') {
			if (cleaned[i + 1] === '*') {
				if (cleaned[i + 2] === '/') {
					regex += '(?:.+/)?';
					i += 2;
				} else {
					regex += '.*';
					i += 1;
				}
			} else {
				regex += '[^/]*';
			}
		} else if (ch === '?') {
			regex += '[^/]';
		} else if ('\\.^$+()[]{}|'.includes(ch)) {
			regex += `\\${ch}`;
		} else {
			regex += ch;
		}
	}
	regex += '(?:$|/)';
	return new RegExp(regex);
}

/**
 * Evaluate whether a repository-relative path is ignored by .dockerignore rules,
 * honoring BuildKit parent-directory pruning and `!` negations.
 * @param {string[]} rawLines
 * @param {string} relativePath
 */
function isDockerIgnored(rawLines, relativePath) {
	const rules = rawLines
		.map((line) => line.trim())
		.filter((line) => line.length > 0 && !line.startsWith('#'))
		.map((line) => {
			const negated = line.startsWith('!');
			const body = (negated ? line.slice(1) : line).trim();
			return { negated, regex: globToRegExp(body) };
		});

	const segments = relativePath.replace(/^\/+|\/+$/g, '').split('/');
	let prefix = '';
	for (let idx = 0; idx < segments.length; idx += 1) {
		prefix = prefix ? `${prefix}/${segments[idx]}` : segments[idx];
		let ignored = false;
		for (const rule of rules) {
			if (rule.regex.test(prefix)) {
				ignored = !rule.negated;
			}
		}
		// BuildKit does not descend into an ignored parent directory to apply child negations.
		if (ignored && idx < segments.length - 1) {
			return true;
		}
		if (idx === segments.length - 1) {
			return ignored;
		}
	}
	return false;
}

test('ops/farin/Dockerfile copies explicit build inputs, caches npm, and prunes devDependencies', () => {
	const stages = parseStages(dockerfile);
	const buildLines = stages.get('build');
	assert.ok(buildLines, 'Expected a build stage in ops/farin/Dockerfile');

	const copyManifestIndex = buildLines.findIndex(
		(line) =>
			line.startsWith('COPY ') &&
			line.includes('package.json') &&
			line.includes('package-lock.json') &&
			line.includes('.npmrc')
	);
	const npmCiIndex = buildLines.findIndex(
		(line) =>
			line.startsWith('RUN ') &&
			line.includes('--mount=type=cache,target=/root/.npm') &&
			/\bnpm ci\b/.test(line)
	);
	assert.ok(
		copyManifestIndex !== -1,
		'Expected package.json, package-lock.json, and .npmrc COPY in build'
	);
	assert.ok(npmCiIndex > copyManifestIndex, 'Expected cached npm ci after manifest COPY');
	assert.ok(
		!buildLines[npmCiIndex].includes('--ignore-scripts'),
		'Keep lifecycle scripts enabled during npm ci for @google/genai and protobufjs'
	);

	assert.ok(
		!buildLines.some((line) => /^(?:COPY|ADD)\s+\.\s+\./i.test(line)),
		'Must not copy entire build context with COPY . .'
	);
	assert.ok(
		buildLines.some(
			(line) =>
				line.startsWith('COPY ') &&
				line.includes('tsconfig.json') &&
				line.includes('vite.config.ts')
		),
		'Expected explicit tsconfig.json and vite.config.ts COPY'
	);
	assert.ok(
		buildLines.some((line) => /^COPY\s+src\s+\.\/src$/.test(line)),
		'Expected explicit COPY src ./src'
	);
	assert.ok(
		buildLines.some((line) => /^COPY\s+static\s+\.\/static$/.test(line)),
		'Expected explicit COPY static ./static in build stage'
	);

	const envNodeProdIndex = buildLines.findIndex((line) => line === 'ENV NODE_ENV=production');
	assert.ok(
		envNodeProdIndex > npmCiIndex,
		'NODE_ENV=production must be set after npm ci so devDependencies install for vite build'
	);

	const buildRunIndex = buildLines.findIndex(
		(line) =>
			line.startsWith('RUN ') &&
			line.includes('--mount=type=secret,id=production_env,target=/app/.env,required=true') &&
			line.includes('npm run build')
	);
	assert.ok(buildRunIndex > envNodeProdIndex, 'Expected secret-mounted npm run build');

	const pruneIndex = buildLines.findIndex(
		(line) => line.startsWith('RUN ') && line.includes('npm prune --omit=dev --no-audit --no-fund')
	);
	const removeViteCacheIndex = buildLines.findIndex(
		(line) => line.startsWith('RUN ') && line.includes('node_modules/.vite')
	);
	const chmodWikiIndex = buildLines.findIndex(
		(line) => line.startsWith('RUN ') && line.includes('chmod -R a-w,a+rX ./docs/3ftwiki')
	);
	assert.ok(
		buildLines.some((line) => /^COPY\s+docs\/3ftwiki\s+\.\/docs\/3ftwiki$/.test(line)),
		'Expected explicit COPY docs/3ftwiki ./docs/3ftwiki in build stage'
	);
	assert.ok(pruneIndex >= buildRunIndex, 'Expected npm prune --omit=dev after npm run build');
	assert.ok(
		removeViteCacheIndex >= buildRunIndex,
		'Expected node_modules/.vite cleanup after npm run build'
	);
	assert.ok(
		chmodWikiIndex >= buildRunIndex,
		'Expected read-only chmod on docs/3ftwiki in build stage'
	);
});

test('ops/farin/Dockerfile runtime stage ships build, pruned node_modules, package.json, and read-only docs/3ftwiki', () => {
	const stages = parseStages(dockerfile);
	const runtimeLines = stages.get('runtime');
	assert.ok(runtimeLines, 'Expected a runtime stage in ops/farin/Dockerfile');

	const runtimeCopies = runtimeLines.filter((line) => /^(?:COPY|ADD)\s+/i.test(line));
	assert.deepEqual(runtimeCopies, [
		'COPY --from=build --chown=node:node /app/build ./build',
		'COPY --from=build --chown=node:node /app/node_modules ./node_modules',
		'COPY --from=build --chown=node:node /app/package.json ./package.json',
		'COPY --from=build --chown=root:root /app/docs/3ftwiki ./docs/3ftwiki'
	]);
	assert.ok(
		!runtimeLines.some((line) => line.includes('/app/static') || line.includes('./static')),
		'Runtime stage must not copy ./static because adapter-node emits client assets into build/client'
	);
	assert.ok(runtimeLines.includes('USER node'));
	assert.ok(runtimeLines.includes('CMD ["node", "build/index.js"]'));
});

test('.dockerignore excludes non-build paths while preserving ops/farin/Dockerfile, docs/3ftwiki archives, and build inputs', () => {
	const lines = dockerignore.split(/\r?\n/);
	const trimmed = new Set(lines.map((line) => line.trim()));

	for (const requiredEntry of [
		'docs/*',
		'!docs/3ftwiki/',
		'docs/3ftwiki/**/*.md',
		'docs/3ftwiki/**/*.html',
		'docs/3ftwiki/**/*.json',
		'supabase',
		'scripts',
		'.github',
		'.vscode',
		'ops/*',
		'!ops/farin/',
		'!ops/farin/Dockerfile',
		'**/*.test.js'
	]) {
		assert.ok(trimmed.has(requiredEntry), `Expected .dockerignore to contain ${requiredEntry}`);
	}

	for (const ignoredPath of [
		'docs/design-language.md',
		'docs/3ftwiki/index.md',
		'docs/3ftwiki/home.html',
		'docs/3ftwiki/alt-text-manifest.json',
		'supabase/config.toml',
		'supabase/migrations/20261124041500_learn_search_reclassify_and_report_guard.sql',
		'scripts/test-db.mjs',
		'.github/workflows/ci.yml',
		'.vscode/settings.json',
		'AGENTS.md',
		'README.md',
		'eslint.config.js',
		'.prettierrc',
		'.prettierignore',
		'ops/farin/README.md',
		'ops/farin/compose.yaml',
		'ops/farin/deploy-release.sh',
		'src/lib/server/safetyReportAssets.test.js',
		'src/lib/server/farinDockerfile.test.js',
		'src/lib/security/turnstile.test.js'
	]) {
		assert.equal(
			isDockerIgnored(lines, ignoredPath),
			true,
			`Expected ${ignoredPath} to be excluded from Docker build context`
		);
	}

	for (const includedPath of [
		'ops/farin/Dockerfile',
		'package.json',
		'package-lock.json',
		'.npmrc',
		'tsconfig.json',
		'vite.config.ts',
		'src/app.html',
		'src/hooks.server.js',
		'src/routes/api/health/+server.js',
		'static/favicon.ico',
		'docs/3ftwiki/nycc.ride_.leader.training.manual.final_.jul12_3.pdf',
		'docs/3ftwiki/education/crash_response.png'
	]) {
		assert.equal(
			isDockerIgnored(lines, includedPath),
			false,
			`Expected ${includedPath} to remain readable in Docker build context`
		);
	}
});
