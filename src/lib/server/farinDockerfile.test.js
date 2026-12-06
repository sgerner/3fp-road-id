import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const dockerfile = fs.readFileSync(
	new URL('../../../ops/farin/Dockerfile', import.meta.url),
	'utf8'
);
const composeYaml = fs.readFileSync(
	new URL('../../../ops/farin/compose.yaml', import.meta.url),
	'utf8'
);
const dockerignore = fs.readFileSync(new URL('../../../.dockerignore', import.meta.url), 'utf8');

/**
 * Split Dockerfile text into syntax directive and named build stages, normalizing continuations
 * and asserting that every FROM instruction pins an @sha256:<64-hex> digest.
 * @param {string} source
 */
function parseStages(source) {
	const rawLines = source.split(/\r?\n/);
	const syntaxLine = rawLines[0]?.trim() ?? '';
	assert.match(
		syntaxLine,
		/^#\s*syntax=docker\/dockerfile:1\.7@sha256:[0-9a-f]{64}$/,
		'Expected # syntax=docker/dockerfile:1.7@sha256:<64-hex> on line 1 of ops/farin/Dockerfile'
	);

	const normalized = rawLines
		.filter((line) => !line.trim().startsWith('#'))
		.join('\n')
		.replace(/\\\r?\n\s*/g, ' ');
	/** @type {Map<string, { image: string; digest: string; lines: string[] }>} */
	const stages = new Map();
	let current = '';

	for (const rawLine of normalized.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;
		if (/^FROM\b/i.test(line)) {
			const fromMatch = line.match(/^FROM\s+([^\s@]+)@(sha256:[0-9a-f]{64})\s+AS\s+(\S+)$/i);
			assert.ok(
				fromMatch,
				`Expected FROM instruction to pin @sha256:<64-hex> and name stage: "${line}"`
			);
			const [, image, digest, stageName] = fromMatch;
			current = stageName;
			stages.set(current, { image, digest, lines: [] });
			continue;
		}
		if (current) {
			stages.get(current)?.lines.push(line);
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
	const buildStage = stages.get('build');
	const runtimeStage = stages.get('runtime');
	assert.ok(buildStage, 'Expected a build stage in ops/farin/Dockerfile');
	assert.ok(runtimeStage, 'Expected a runtime stage in ops/farin/Dockerfile');
	assert.equal(buildStage.image, 'node:24-bookworm-slim');
	assert.equal(runtimeStage.image, buildStage.image);
	assert.match(buildStage.digest, /^sha256:[0-9a-f]{64}$/);
	assert.equal(
		runtimeStage.digest,
		buildStage.digest,
		'Expected build and runtime stages to pin identical SHA-256 digests'
	);

	const buildLines = buildStage.lines;
	assert.ok(
		!buildLines.some((line) => /^ARG\s+(?:GIT_COMMIT|BUILD_CREATED)\b/i.test(line)),
		'Build stage must not declare commit/timestamp ARGs that would bust npm ci or npm run build cache'
	);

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
	const runtimeStage = stages.get('runtime');
	assert.ok(runtimeStage, 'Expected a runtime stage in ops/farin/Dockerfile');
	const runtimeLines = runtimeStage.lines;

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

	const lastCopyIndex = runtimeLines.reduce(
		(lastIdx, line, idx) => (/^COPY\s+.*--from=build\b/i.test(line) ? idx : lastIdx),
		-1
	);
	const gitCommitArgIndex = runtimeLines.indexOf('ARG GIT_COMMIT=unknown');
	const buildCreatedArgIndex = runtimeLines.indexOf('ARG BUILD_CREATED=unknown');
	assert.ok(
		gitCommitArgIndex > lastCopyIndex,
		'Expected ARG GIT_COMMIT=unknown after COPY --from=build to preserve cached layers'
	);
	assert.ok(
		buildCreatedArgIndex > lastCopyIndex,
		'Expected ARG BUILD_CREATED=unknown after COPY --from=build to preserve cached layers'
	);

	/** @type {Map<string, { value: string; index: number }>} */
	const runtimeLabels = new Map();
	runtimeLines.forEach((line, index) => {
		if (!/^LABEL\s+/i.test(line)) return;
		const body = line.replace(/^LABEL\s+/i, '');
		for (const match of body.matchAll(/([a-z0-9._-]+)=(?:"([^"]*)"|(\S+))/gi)) {
			runtimeLabels.set(match[1], { value: match[2] ?? match[3] ?? '', index });
		}
	});

	assert.equal(runtimeLabels.get('org.3fp.service')?.value, 'web');
	const expectedOciLabels = {
		'org.opencontainers.image.source': 'https://github.com/sgerner/3fp-road-id',
		'org.opencontainers.image.revision': '${GIT_COMMIT}',
		'org.opencontainers.image.created': '${BUILD_CREATED}',
		'org.opencontainers.image.base.name': 'docker.io/library/node:24-bookworm-slim',
		'org.opencontainers.image.base.digest': runtimeStage.digest
	};
	for (const [key, expectedValue] of Object.entries(expectedOciLabels)) {
		const entry = runtimeLabels.get(key);
		assert.ok(entry, `Expected runtime stage to declare LABEL ${key}`);
		assert.ok(
			entry.index > lastCopyIndex,
			`Expected LABEL ${key} to appear after COPY --from=build`
		);
		assert.equal(entry.value, expectedValue);
	}

	assert.match(composeYaml, /^\s+GIT_COMMIT:\s*\$\{GIT_COMMIT:-unknown\}$/m);
	assert.match(composeYaml, /^\s+BUILD_CREATED:\s*\$\{BUILD_CREATED:-unknown\}$/m);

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
