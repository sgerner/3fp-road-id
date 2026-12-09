import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import {
	STAGED_RUNTIME_TARGETS,
	isDockerIgnored,
	withStagedNodeRuntime
} from '../../../scripts/with-staged-node-runtime.mjs';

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
 * Extract the ordered destination targets from `COPY` / `ADD` instructions in the `runtime` stage.
 * @param {string} source
 * @returns {string[]}
 */
function extractRuntimeCopyTargets(source) {
	const stages = parseStages(source);
	const runtimeStage = stages.get('runtime');
	assert.ok(runtimeStage, 'Expected a runtime stage in ops/farin/Dockerfile');
	return runtimeStage.lines
		.filter((line) => /^(?:COPY|ADD)\s+/i.test(line))
		.map((line) => {
			assert.match(
				line,
				/^COPY\s+(?:--\S+\s+)*--from=build\b/i,
				`Expected runtime COPY instruction to use --from=build: "${line}"`
			);
			const tokens = line.trim().split(/\s+/);
			return tokens.at(-1) ?? '';
		});
}

test('ops/farin/Dockerfile copies explicit build inputs, caches npm, and prunes devDependencies', () => {
	const stages = parseStages(dockerfile);
	const stageNames = Array.from(stages.keys());
	assert.deepEqual(
		stageNames,
		['npm_seed', 'npm_manifest', 'build', 'runtime'],
		'Expected npm_seed, npm_manifest, build, and runtime stages in order with runtime last'
	);

	const npmSeedStage = stages.get('npm_seed');
	const npmManifestStage = stages.get('npm_manifest');
	const buildStage = stages.get('build');
	const runtimeStage = stages.get('runtime');
	assert.ok(npmSeedStage, 'Expected an npm_seed stage in ops/farin/Dockerfile');
	assert.ok(npmManifestStage, 'Expected an npm_manifest stage in ops/farin/Dockerfile');
	assert.ok(buildStage, 'Expected a build stage in ops/farin/Dockerfile');
	assert.ok(runtimeStage, 'Expected a runtime stage in ops/farin/Dockerfile');

	assert.equal(buildStage.image, 'node:24-bookworm-slim');
	assert.match(buildStage.digest, /^sha256:[0-9a-f]{64}$/);
	for (const [name, stage] of stages.entries()) {
		assert.equal(
			stage.image,
			buildStage.image,
			`Expected ${name} stage to use ${buildStage.image}`
		);
		assert.equal(
			stage.digest,
			buildStage.digest,
			`Expected ${name} stage to pin identical SHA-256 digest`
		);
		assert.ok(
			stage.lines.includes('LABEL org.3fp.service="web"'),
			`Expected ${name} stage to declare LABEL org.3fp.service="web"`
		);
	}

	assert.ok(
		npmManifestStage.lines.some((line) =>
			/^COPY\s+package\.json\s+\.\/package\.json\.raw$/.test(line)
		),
		'Expected npm_manifest stage to copy package.json for normalization'
	);
	assert.ok(
		npmManifestStage.lines.some(
			(line) =>
				line.startsWith('RUN node -e ') &&
				line.includes('"prepare"') &&
				line.includes('package.json')
		),
		'Expected npm_manifest stage to strip non-lifecycle scripts while keeping prepare'
	);

	const buildLines = buildStage.lines;
	assert.ok(
		!buildLines.some((line) => /^ARG\s+(?:GIT_COMMIT|BUILD_CREATED|MANIFEST_SHA256)\b/i.test(line)),
		'Build stage must not declare commit/timestamp/manifest ARGs that would bust npm ci or npm run build cache'
	);

	const copyNormalizedManifestIndex = buildLines.findIndex(
		(line) => line === 'COPY --from=npm_manifest /manifest/package.json ./package.json'
	);
	const copyLockAndNpmrcIndex = buildLines.findIndex(
		(line) =>
			line.startsWith('COPY ') && line.includes('package-lock.json') && line.includes('.npmrc')
	);
	const npmCiIndex = buildLines.findIndex(
		(line) =>
			line.startsWith('RUN ') &&
			line.includes('--mount=type=cache,target=/root/.npm') &&
			line.includes(
				'--mount=type=bind,from=npm_seed,source=_cacache,target=/tmp/npm-seed,readonly'
			) &&
			/\bnpm ci\b/.test(line)
	);
	assert.ok(
		copyNormalizedManifestIndex !== -1,
		'Expected normalized package.json COPY --from=npm_manifest in build'
	);
	assert.ok(copyLockAndNpmrcIndex !== -1, 'Expected package-lock.json and .npmrc COPY in build');
	assert.ok(
		npmCiIndex > copyNormalizedManifestIndex && npmCiIndex > copyLockAndNpmrcIndex,
		'Expected cached npm ci with npm_seed mount after normalized manifest and lockfile COPY'
	);
	assert.ok(
		!buildLines[npmCiIndex].includes('--ignore-scripts'),
		'Keep lifecycle scripts enabled during npm ci for @google/genai and protobufjs'
	);

	assert.ok(
		!buildLines.some((line) => /^(?:COPY|ADD)\s+\.\s+\./i.test(line)),
		'Must not copy entire build context with COPY . .'
	);
	const copyFullManifestAndConfigsIndex = buildLines.findIndex(
		(line) =>
			line.startsWith('COPY ') &&
			!line.includes('--from=') &&
			line.includes('package.json') &&
			line.includes('tsconfig.json') &&
			line.includes('vite.config.ts')
	);
	assert.ok(
		copyFullManifestAndConfigsIndex > npmCiIndex,
		'Expected unmodified package.json alongside tsconfig.json and vite.config.ts COPY after npm ci'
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

	const publicEnvShaArgIndex = buildLines.findIndex(
		(line) => line === 'ARG PUBLIC_ENV_SHA256=unknown'
	);
	assert.ok(
		publicEnvShaArgIndex > envNodeProdIndex,
		'ARG PUBLIC_ENV_SHA256=unknown must appear after ENV NODE_ENV=production so npm ci stays cached'
	);

	const buildRunIndex = buildLines.findIndex(
		(line) =>
			line.startsWith('RUN ') &&
			line.includes('--mount=type=secret,id=production_env,target=/app/.env,required=true') &&
			line.includes('npm run build')
	);
	assert.ok(
		buildRunIndex > publicEnvShaArgIndex && buildRunIndex > copyFullManifestAndConfigsIndex,
		'Expected secret-mounted npm run build after unmodified package.json COPY and ARG PUBLIC_ENV_SHA256=unknown'
	);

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

test('ops/farin/Dockerfile npm_manifest stage strips non-lifecycle scripts while preserving prepare and dependencies', async () => {
	const stages = parseStages(dockerfile);
	const npmManifestStage = stages.get('npm_manifest');
	assert.ok(npmManifestStage, 'Expected npm_manifest stage');
	const runLine = npmManifestStage.lines.find((line) => line.startsWith("RUN node -e '"));
	assert.ok(runLine, 'Expected node -e normalization command in npm_manifest stage');
	const scriptMatch = runLine.match(/^RUN node -e '([\s\S]+)'$/);
	assert.ok(scriptMatch, 'Expected single-quoted node -e script in npm_manifest stage');
	const normalizeScript = scriptMatch[1];

	const realPackageJson = JSON.parse(
		fs.readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')
	);
	const mutatedPackageJson = structuredClone(realPackageJson);
	mutatedPackageJson.scripts.dev = 'vite dev --host 0.0.0.0';
	mutatedPackageJson.scripts['custom:probe'] = 'echo cache-check';

	const tempDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), '3fp-npm-manifest-'));
	try {
		/** @param {Record<string, unknown>} manifest */
		const runNormalizer = async (manifest) => {
			await fsPromises.writeFile(
				path.join(tempDir, 'package.json.raw'),
				JSON.stringify(manifest, null, '\t') + '\n',
				'utf8'
			);
			const result = spawnSync(process.execPath, ['-e', normalizeScript], {
				cwd: tempDir,
				encoding: 'utf8'
			});
			assert.equal(result.status, 0, result.stderr);
			return fsPromises.readFile(path.join(tempDir, 'package.json'), 'utf8');
		};

		const normalizedOriginal = await runNormalizer(realPackageJson);
		const normalizedMutated = await runNormalizer(mutatedPackageJson);
		assert.equal(
			normalizedMutated,
			normalizedOriginal,
			'Editing non-lifecycle scripts must produce byte-identical normalized package.json'
		);

		const parsed = JSON.parse(normalizedOriginal);
		assert.deepEqual(Object.keys(parsed.scripts), ['prepare']);
		assert.equal(parsed.scripts.prepare, realPackageJson.scripts.prepare);
		assert.deepEqual(parsed.dependencies, realPackageJson.dependencies);
		assert.deepEqual(parsed.devDependencies, realPackageJson.devDependencies);
		assert.deepEqual(parsed.overrides, realPackageJson.overrides);
		assert.deepEqual(parsed.engines, realPackageJson.engines);
		assert.equal(parsed.type, realPackageJson.type);
	} finally {
		await fsPromises.rm(tempDir, { recursive: true, force: true });
	}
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
	assert.deepEqual(
		extractRuntimeCopyTargets(dockerfile),
		STAGED_RUNTIME_TARGETS,
		'Expected ops/farin/Dockerfile runtime COPY targets to match STAGED_RUNTIME_TARGETS in scripts/with-staged-node-runtime.mjs'
	);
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
	const manifestShaArgIndex = runtimeLines.indexOf('ARG MANIFEST_SHA256=unknown');
	assert.ok(
		gitCommitArgIndex > lastCopyIndex,
		'Expected ARG GIT_COMMIT=unknown after COPY --from=build to preserve cached layers'
	);
	assert.ok(
		buildCreatedArgIndex > lastCopyIndex,
		'Expected ARG BUILD_CREATED=unknown after COPY --from=build to preserve cached layers'
	);
	assert.ok(
		manifestShaArgIndex > lastCopyIndex,
		'Expected ARG MANIFEST_SHA256=unknown after COPY --from=build to preserve cached layers'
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
		'org.opencontainers.image.base.digest': runtimeStage.digest,
		'org.3fp.release.manifest_sha256': '${MANIFEST_SHA256}'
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

	assert.match(composeYaml, /^\s+PUBLIC_ENV_SHA256:\s*\$\{PUBLIC_ENV_SHA256:-unknown\}$/m);
	assert.match(composeYaml, /^\s+GIT_COMMIT:\s*\$\{GIT_COMMIT:-unknown\}$/m);
	assert.match(composeYaml, /^\s+BUILD_CREATED:\s*\$\{BUILD_CREATED:-unknown\}$/m);
	assert.match(composeYaml, /^\s+MANIFEST_SHA256:\s*\$\{MANIFEST_SHA256:-unknown\}$/m);
	assert.match(
		composeYaml,
		/^\s+env_file:\s*\n\s+-\s+\/etc\/3fp\/build\.env\s*\n\s+-\s+\/etc\/3fp\/production\.env$/m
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

test('runtime COPY target parity check fails if ops/farin/Dockerfile changes COPY targets without updating staging runner', () => {
	const addedTargetDockerfile = dockerfile.replace(
		'COPY --from=build --chown=root:root /app/docs/3ftwiki ./docs/3ftwiki',
		[
			'COPY --from=build --chown=root:root /app/docs/3ftwiki ./docs/3ftwiki',
			'COPY --from=build --chown=node:node /app/config ./config'
		].join('\n')
	);
	assert.throws(() => {
		assert.deepEqual(extractRuntimeCopyTargets(addedTargetDockerfile), STAGED_RUNTIME_TARGETS);
	});

	const removedTargetDockerfile = dockerfile.replace(
		'COPY --from=build --chown=root:root /app/docs/3ftwiki ./docs/3ftwiki\n',
		''
	);
	assert.throws(() => {
		assert.deepEqual(extractRuntimeCopyTargets(removedTargetDockerfile), STAGED_RUNTIME_TARGETS);
	});
});

test('withStagedNodeRuntime stages pruned node_modules, filtered read-only docs/3ftwiki, mode 0555 root, and restores write permissions on cleanup', async () => {
	const fixtureRoot = await fsPromises.mkdtemp(path.join(os.tmpdir(), '3fp-stage-fixture-'));
	try {
		await fsPromises.mkdir(path.join(fixtureRoot, 'build'), { recursive: true });
		await fsPromises.mkdir(path.join(fixtureRoot, 'node_modules/prod-pkg'), { recursive: true });
		await fsPromises.mkdir(path.join(fixtureRoot, 'node_modules/dev-only-pkg'), {
			recursive: true
		});
		await fsPromises.mkdir(path.join(fixtureRoot, 'node_modules/.vite'), { recursive: true });
		await fsPromises.mkdir(path.join(fixtureRoot, 'docs/3ftwiki/education'), { recursive: true });

		await fsPromises.writeFile(path.join(fixtureRoot, '.dockerignore'), dockerignore, 'utf8');
		await fsPromises.writeFile(
			path.join(fixtureRoot, 'uncopied-checkout-secret.txt'),
			'checkout-only',
			'utf8'
		);
		await fsPromises.writeFile(
			path.join(fixtureRoot, 'package.json'),
			JSON.stringify(
				{
					name: 'farin-stage-fixture',
					private: true,
					version: '1.0.0',
					type: 'module',
					dependencies: {
						'prod-pkg': '1.0.0'
					},
					devDependencies: {
						'dev-only-pkg': '1.0.0'
					}
				},
				null,
				2
			)
		);
		await fsPromises.writeFile(
			path.join(fixtureRoot, 'package-lock.json'),
			JSON.stringify(
				{
					name: 'farin-stage-fixture',
					version: '1.0.0',
					lockfileVersion: 3,
					requires: true,
					packages: {
						'': {
							name: 'farin-stage-fixture',
							version: '1.0.0',
							dependencies: {
								'prod-pkg': '1.0.0'
							},
							devDependencies: {
								'dev-only-pkg': '1.0.0'
							}
						},
						'node_modules/prod-pkg': {
							version: '1.0.0'
						},
						'node_modules/dev-only-pkg': {
							version: '1.0.0',
							dev: true
						}
					}
				},
				null,
				2
			)
		);
		await fsPromises.writeFile(
			path.join(fixtureRoot, 'node_modules/prod-pkg/package.json'),
			JSON.stringify({ name: 'prod-pkg', version: '1.0.0', main: 'index.js' })
		);
		await fsPromises.writeFile(
			path.join(fixtureRoot, 'node_modules/prod-pkg/index.js'),
			'module.exports = "prod-ok";\n'
		);
		await fsPromises.writeFile(
			path.join(fixtureRoot, 'node_modules/dev-only-pkg/package.json'),
			JSON.stringify({ name: 'dev-only-pkg', version: '1.0.0', main: 'index.js' })
		);
		await fsPromises.writeFile(
			path.join(fixtureRoot, 'node_modules/dev-only-pkg/index.js'),
			'module.exports = "dev-leak";\n'
		);
		await fsPromises.writeFile(
			path.join(fixtureRoot, 'node_modules/.vite/deps.json'),
			'{"cached":true}\n'
		);
		await fsPromises.writeFile(
			path.join(fixtureRoot, 'docs/3ftwiki/manual.pdf'),
			'%PDF-1.4\n',
			'utf8'
		);
		await fsPromises.writeFile(
			path.join(fixtureRoot, 'docs/3ftwiki/education/crash_response.png'),
			'png-bytes',
			'utf8'
		);
		await fsPromises.writeFile(
			path.join(fixtureRoot, 'docs/3ftwiki/index.md'),
			'# Wiki index\n',
			'utf8'
		);
		await fsPromises.writeFile(
			path.join(fixtureRoot, 'docs/3ftwiki/home.html'),
			'<html></html>\n',
			'utf8'
		);
		await fsPromises.writeFile(
			path.join(fixtureRoot, 'docs/3ftwiki/alt-text-manifest.json'),
			'{}\n',
			'utf8'
		);
		await fsPromises.writeFile(
			path.join(fixtureRoot, 'build/index.js'),
			[
				"import fs from 'node:fs';",
				"import { createRequire } from 'node:module';",
				"import path from 'node:path';",
				'const require = createRequire(import.meta.url);',
				'const mode = process.argv[2] || "verify";',
				'if (mode === "require-dev") { require("dev-only-pkg"); }',
				'if (mode === "read-uncopied") { fs.readFileSync(path.join(process.cwd(), "uncopied-checkout-secret.txt"), "utf8"); }',
				'if (mode === "write-cwd") { fs.writeFileSync(path.join(process.cwd(), "illegal.txt"), "x"); }',
				'const prodValue = require("prod-pkg");',
				'const pdfHeader = fs.readFileSync(path.join(process.cwd(), "docs/3ftwiki/manual.pdf"), "utf8").trim();',
				'console.log(JSON.stringify({ cwd: process.cwd(), prodValue, pdfHeader }));'
			].join('\n'),
			'utf8'
		);

		let capturedStagedRoot = '';
		await withStagedNodeRuntime(
			async (stagedRoot) => {
				capturedStagedRoot = stagedRoot;
				assert.equal(fs.statSync(stagedRoot).mode & 0o777, 0o555);
				assert.equal(fs.existsSync(path.join(stagedRoot, 'docs/3ftwiki/manual.pdf')), true);
				assert.equal(
					fs.existsSync(path.join(stagedRoot, 'docs/3ftwiki/education/crash_response.png')),
					true
				);
				assert.equal(fs.existsSync(path.join(stagedRoot, 'docs/3ftwiki/index.md')), false);
				assert.equal(fs.existsSync(path.join(stagedRoot, 'docs/3ftwiki/home.html')), false);
				assert.equal(
					fs.existsSync(path.join(stagedRoot, 'docs/3ftwiki/alt-text-manifest.json')),
					false
				);
				assert.equal(fs.existsSync(path.join(stagedRoot, 'node_modules/.vite')), false);

				const stagedRequire = createRequire(
					pathToFileURL(path.join(stagedRoot, 'build/index.js')).href
				);
				assert.equal(stagedRequire('prod-pkg'), 'prod-ok');
				assert.throws(() => stagedRequire.resolve('dev-only-pkg'), /Cannot find module/);

				// Writes to mode 0555 staged root and read-only docs/3ftwiki fail with EACCES when unprivileged.
				if (typeof process.getuid === 'function' && process.getuid() !== 0) {
					await assert.rejects(
						() => fsPromises.writeFile(path.join(stagedRoot, 'write-probe.txt'), 'nope'),
						{ code: 'EACCES' }
					);
					await assert.rejects(
						() =>
							fsPromises.writeFile(path.join(stagedRoot, 'docs/3ftwiki/write-probe.txt'), 'nope'),
						{ code: 'EACCES' }
					);
				}

				const okRun = spawnSync(process.execPath, ['build/index.js', 'verify'], {
					cwd: stagedRoot,
					encoding: 'utf8'
				});
				assert.equal(okRun.status, 0, okRun.stderr);
				assert.deepEqual(JSON.parse(okRun.stdout.trim()), {
					cwd: stagedRoot,
					prodValue: 'prod-ok',
					pdfHeader: '%PDF-1.4'
				});

				const devRun = spawnSync(process.execPath, ['build/index.js', 'require-dev'], {
					cwd: stagedRoot,
					encoding: 'utf8'
				});
				assert.notEqual(devRun.status, 0);
				assert.match(devRun.stderr, /Cannot find module 'dev-only-pkg'/);

				const uncopiedRun = spawnSync(process.execPath, ['build/index.js', 'read-uncopied'], {
					cwd: stagedRoot,
					encoding: 'utf8'
				});
				assert.notEqual(uncopiedRun.status, 0);
				assert.match(uncopiedRun.stderr, /ENOENT/);
			},
			{ repoRoot: fixtureRoot }
		);

		assert.equal(fs.existsSync(capturedStagedRoot), false);
		// Checkout node_modules and .vite cache remain untouched.
		assert.equal(fs.existsSync(path.join(fixtureRoot, 'node_modules/dev-only-pkg/index.js')), true);
		assert.equal(fs.existsSync(path.join(fixtureRoot, 'node_modules/.vite/deps.json')), true);

		// Throwing inside the callback still restores write permissions and removes the staged directory cleanly.
		let failedStagedRoot = '';
		await assert.rejects(
			() =>
				withStagedNodeRuntime(
					async (stagedRoot) => {
						failedStagedRoot = stagedRoot;
						throw new Error('simulated smoke failure');
					},
					{ repoRoot: fixtureRoot }
				),
			/simulated smoke failure/
		);
		assert.ok(failedStagedRoot);
		assert.equal(fs.existsSync(failedStagedRoot), false);
	} finally {
		await fsPromises.rm(fixtureRoot, { recursive: true, force: true });
	}
});
