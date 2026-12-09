import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildFarinReleaseManifest } from '../../../scripts/build-farin-release-manifest.mjs';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const dockerfilePath = path.join(repoRoot, 'ops/farin/Dockerfile');
const deployScriptPath = path.join(repoRoot, 'ops/farin/deploy-release.sh');
const installScriptPath = path.join(repoRoot, 'ops/farin/install-deployer.sh');
const readmePath = path.join(repoRoot, 'ops/farin/README.md');

/**
 * @typedef {{
 *   labels: Record<string, string>;
 * }} MockImage
 *
 * @typedef {{
 *   image: string;
 *   health: string;
 *   execHealthy?: boolean;
 * }} MockContainer
 *
 * @typedef {{
 *   images: Record<string, MockImage>;
 *   tags: Record<string, string>;
 *   containers: Record<string, MockContainer>;
 *   nextBuildImageId: string;
 *   nextBuildLabels?: Record<string, string>;
 *   nextBuildDanglingId?: string;
 *   nextUpFails?: boolean;
 *   nextBuildFails?: boolean;
 *   failAfterTagInBuild?: boolean;
 *   nextContainerHealth?: string;
 *   nextExecHealthy?: boolean;
 *   nextCurlHealthy?: boolean;
 *   failBuildxPrune?: boolean;
 *   failBuilderPrune?: boolean;
 *   failImagePrune?: boolean;
 *   commands: string[][];
 *   events: string[];
 * }} MockDockerState
 */

/**
 * Creates a sandboxed test harness that runs `ops/farin/deploy-release.sh`
 * against a temporary git origin and stateful mock `docker`, `curl`, and `install` binaries.
 */
function createDeployHarness() {
	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'farin-deploy-retention-'));
	const originRepo = path.join(tempDir, 'origin.git');
	const workTree = path.join(tempDir, 'worktree');
	const checkoutDir = path.join(tempDir, 'opt-3fp-farin-release');
	const stateDir = path.join(tempDir, 'var-lib-3fp-farin-release-deploy');
	const lockFile = path.join(tempDir, '3fp-farin-release-deploy.lock');
	const etcDir = path.join(tempDir, 'etc-3fp');
	const binDir = path.join(tempDir, 'bin');
	const mockStatePath = path.join(tempDir, 'mock-docker-state.json');
	const sandboxedScriptPath = path.join(tempDir, 'deploy-release.sh');

	fs.mkdirSync(workTree, { recursive: true });
	fs.mkdirSync(etcDir, { recursive: true });
	fs.mkdirSync(binDir, { recursive: true });
	fs.writeFileSync(path.join(etcDir, 'build.env'), 'PUBLIC_URL_BASE=https://3fp.org\n');
	fs.writeFileSync(path.join(etcDir, 'production.env'), 'NODE_ENV=production\n');

	execFileSync('git', ['init', '--quiet', '--bare', '--initial-branch=main', originRepo]);
	execFileSync('git', ['init', '--quiet', '--initial-branch=main', workTree]);
	execFileSync('git', ['-C', workTree, 'config', 'user.email', 'ci@3fp.org']);
	execFileSync('git', ['-C', workTree, 'config', 'user.name', '3FP CI']);
	execFileSync('git', ['-C', workTree, 'remote', 'add', 'origin', originRepo]);

	fs.mkdirSync(path.join(workTree, 'ops/farin'), { recursive: true });
	fs.copyFileSync(
		path.join(repoRoot, 'ops/farin/Dockerfile'),
		path.join(workTree, 'ops/farin/Dockerfile')
	);
	fs.copyFileSync(
		path.join(repoRoot, 'ops/farin/compose.yaml'),
		path.join(workTree, 'ops/farin/compose.yaml')
	);
	fs.writeFileSync(
		path.join(workTree, 'package-lock.json'),
		'{"name":"3fp-road-id","lockfileVersion":3}\n'
	);

	const originalScript = fs.readFileSync(deployScriptPath, 'utf8');
	/** @type {Array<[string, string]>} */
	const replacements = [
		[
			"readonly repository_url='https://github.com/sgerner/3fp-road-id.git'",
			`readonly repository_url='${originRepo}'`
		],
		[
			"readonly repository_path='/opt/3fp-farin-release'",
			`readonly repository_path='${checkoutDir}'`
		],
		[
			"readonly state_directory='/var/lib/3fp-farin-release-deploy'",
			`readonly state_directory='${stateDir}'`
		],
		['exec 9>/run/lock/3fp-farin-release-deploy.lock', `exec 9>${lockFile}`],
		['/etc/3fp/build.env', path.join(etcDir, 'build.env')],
		['/etc/3fp/production.env', path.join(etcDir, 'production.env')],
		['readonly local_health_delay_seconds=2', 'readonly local_health_delay_seconds=0'],
		['readonly public_health_delay_seconds=5', 'readonly public_health_delay_seconds=0'],
		['readonly public_verify_delay_seconds=5', 'readonly public_verify_delay_seconds=0'],
		['sleep 2', 'sleep "${FARIN_MOCK_POLL_SLEEP:-0}"']
	];
	let rewrittenScript = originalScript;
	for (const [target, replacement] of replacements) {
		assert.ok(rewrittenScript.includes(target), `Expected deploy-release.sh to contain ${target}`);
		rewrittenScript = rewrittenScript.replaceAll(target, replacement);
	}
	fs.writeFileSync(sandboxedScriptPath, rewrittenScript, { mode: 0o755 });
	fs.writeFileSync(path.join(workTree, 'ops/farin/deploy-release.sh'), rewrittenScript, {
		mode: 0o644
	});
	fs.writeFileSync(
		path.join(workTree, 'ops/farin/verify-host-headers.sh'),
		`#!/usr/bin/env bash
set -Eeuo pipefail
if [[ "$*" != *'--connect-url'* && "\${FARIN_MOCK_FAIL_STAGE2_HEADERS:-0}" == '1' ]]; then
	printf 'FAIL: simulated stage 2 header check failure\\n' >&2
	exit 1
fi
exit 0
`,
		{ mode: 0o644 }
	);
	fs.writeFileSync(
		path.join(workTree, 'ops/farin/verify-farin-ingress.sh'),
		`#!/usr/bin/env bash
set -Eeuo pipefail
if [[ "$*" != *'--connect-url'* && "\${FARIN_MOCK_FAIL_STAGE2_INGRESS:-0}" == '1' ]]; then
	printf 'FAIL: simulated stage 2 ingress check failure\\n' >&2
	exit 1
fi
exit 0
`,
		{ mode: 0o644 }
	);

	/**
	 * @param {string} label
	 * @returns {string}
	 */
	const addCommit = (label) => {
		fs.writeFileSync(path.join(workTree, 'RELEASE.txt'), `${label}\n`);
		execFileSync('git', ['-C', workTree, 'add', '.']);
		execFileSync('git', ['-C', workTree, 'commit', '--quiet', '-m', label]);
		execFileSync('git', ['-C', workTree, 'push', '--quiet', 'origin', 'HEAD:refs/heads/main']);
		return execFileSync('git', ['-C', workTree, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
	};

	const nodeBin = process.execPath;
	const mockHelperPath = path.join(tempDir, 'mock-cli.mjs');
	fs.writeFileSync(
		mockHelperPath,
		`import fs from 'node:fs';
import path from 'node:path';

const stateFile = process.env.MOCK_DOCKER_STATE_FILE;
const stateDir = process.env.MOCK_STATE_DIR;
const tool = process.argv[2];
const args = process.argv.slice(3);

const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const save = () => fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
const stateCommitted = () =>
	fs.existsSync(path.join(stateDir, 'last-successful-commit'))
		? fs.readFileSync(path.join(stateDir, 'last-successful-commit'), 'utf8').trim()
		: '';

if (tool === 'install') {
	const dirArg = args[args.length - 1];
	fs.mkdirSync(dirArg, { recursive: true });
	state.events.push('install:' + dirArg);
	save();
	process.exit(0);
}

if (tool === 'curl') {
	const dumpIdx = args.indexOf('--dump-header');
	if (dumpIdx >= 0 && args[dumpIdx + 1] && state.nextCurlHealthy !== false) {
		fs.writeFileSync(
			args[dumpIdx + 1],
			'HTTP/2 200\\r\\npermissions-policy: camera=(), geolocation=(), microphone=()\\r\\n\\r\\n'
		);
	}
	state.events.push('curl:' + args[args.length - 1]);
	save();
	process.exit(state.nextCurlHealthy === false ? 22 : 0);
}

if (tool === 'gh') {
	if (
		args[0] !== 'attestation' ||
		args[1] !== 'verify' ||
		!args[2] ||
		!fs.existsSync(args[2]) ||
		args[3] !== '--bundle' ||
		// The real gh rejects bundle files that do not end in .json or .jsonl.
		!/\\.jsonl?$/.test(args[4] ?? '') ||
		!fs.existsSync(args[4]) ||
		fs.readFileSync(args[4], 'utf8').trim() !== '{}' ||
		args[args.indexOf('--repo') + 1] !== 'sgerner/3fp-road-id' ||
		args[args.indexOf('--source-ref') + 1] !== 'refs/heads/main' ||
		!/^[0-9a-f]{40}$/.test(args[args.indexOf('--source-digest') + 1] ?? '') ||
		args[args.indexOf('--signer-workflow') + 1] !== 'sgerner/3fp-road-id/.github/workflows/ci.yml' ||
		args.length !== 13
	) {
		process.exit(1);
	}
	process.exit(0);
}

if (tool !== 'docker') {
	process.exit(2);
}

state.commands.push(args);
state.events.push('docker:' + args.join(' ') + '@state=' + stateCommitted());

if (args[0] === 'inspect') {
	const target = args[args.length - 1];
	const formatIdx = args.indexOf('--format');
	const fmt = formatIdx >= 0 ? args[formatIdx + 1] : '';
	const container = state.containers[target];
	if (!container) {
		save();
		process.exit(1);
	}
	if (fmt.includes('{{.Image}}')) {
		process.stdout.write(container.image + '\\n');
	} else if (fmt.includes('org.opencontainers.image.revision')) {
		const rev = state.images[container.image]?.labels?.['org.opencontainers.image.revision'] || '';
		process.stdout.write(rev + '\\n');
	} else if (fmt.includes('supabase_default')) {
		process.stdout.write((target === 'farin-web-candidate' ? '172.18.0.20' : '172.18.0.10') + '\\n');
	} else if (fmt.includes('.State.Health')) {
		if (target === '3fp-web' && process.env.MOCK_HEALTH_POLL_MARKER) {
			fs.writeFileSync(process.env.MOCK_HEALTH_POLL_MARKER, '1');
		}
		process.stdout.write(container.health + '\\n');
	}
	save();
	process.exit(0);
}

if (args[0] === 'image' && args[1] === 'inspect') {
	const target = args[args.length - 1];
	const imageId = state.tags[target] || (state.images[target] ? target : '');
	if (!imageId || !state.images[imageId]) {
		save();
		process.exit(1);
	}
	process.stdout.write(imageId + '\\n');
	save();
	process.exit(0);
}

if (args[0] === 'image' && args[1] === 'tag') {
	const [source, targetTag] = [args[2], args[3]];
	const resolved = state.tags[source] || source;
	if (!state.images[resolved]) {
		save();
		process.exit(1);
	}
	state.tags[targetTag] = resolved;
	save();
	process.exit(0);
}

if (args[0] === 'image' && args[1] === 'rm') {
	const target = args[2];
	if (state.tags[target]) {
		delete state.tags[target];
		save();
		process.exit(0);
	}
	const inUseByContainer = Object.values(state.containers).some((c) => c.image === target);
	const tagRefs = Object.entries(state.tags).filter(([, id]) => id === target);
	if (!state.images[target] || inUseByContainer || tagRefs.length > 1) {
		save();
		process.exit(1);
	}
	for (const [tagName] of tagRefs) {
		delete state.tags[tagName];
	}
	delete state.images[target];
	save();
	process.exit(0);
}

if (args[0] === 'image' && args[1] === 'prune') {
	if (state.failImagePrune) {
		save();
		process.exit(1);
	}
	const pruneAll = args.includes('-a') || args.includes('--all');
	const filterIdx = args.indexOf('--filter');
	const filterArg = filterIdx >= 0 ? args[filterIdx + 1] : '';
	let reqKey = '';
	let reqVal = '';
	if (filterArg.startsWith('label=')) {
		const rest = filterArg.slice('label='.length);
		const eq = rest.indexOf('=');
		reqKey = eq >= 0 ? rest.slice(0, eq) : rest;
		reqVal = eq >= 0 ? rest.slice(eq + 1) : '';
	}
	const taggedIds = new Set(Object.values(state.tags));
	const runningIds = new Set(Object.values(state.containers).map((c) => c.image));
	for (const [id, img] of Object.entries(state.images)) {
		if (runningIds.has(id)) continue;
		if (!pruneAll && taggedIds.has(id)) continue;
		if (reqKey && img.labels?.[reqKey] !== reqVal) continue;
		for (const [tagName, taggedId] of Object.entries(state.tags)) {
			if (taggedId === id) delete state.tags[tagName];
		}
		delete state.images[id];
	}
	save();
	process.exit(0);
}

if (args[0] === 'buildx' && args[1] === 'prune') {
	save();
	process.exit(state.failBuildxPrune ? 1 : 0);
}

if (args[0] === 'builder' && args[1] === 'prune') {
	save();
	process.exit(state.failBuilderPrune ? 1 : 0);
}

if (args[0] === 'rm' && args[1] === '-f' && args[2]) {
	delete state.containers[args[2]];
	save();
	process.exit(0);
}

if (args[0] === 'compose') {
	if (args.includes('build') && (args.includes('web') || args.includes('web-candidate'))) {
		const isCandidate = args.includes('web-candidate');
		if (state.nextBuildDanglingId) {
			state.images[state.nextBuildDanglingId] = {
				labels: state.nextBuildLabels || { 'org.3fp.service': 'web' }
			};
		}
		if (state.nextBuildFails) {
			save();
			process.exit(1);
		}
		state.images[state.nextBuildImageId] = {
			labels: {
				...(state.nextBuildLabels || { 'org.3fp.service': 'web' }),
				...(process.env.GIT_COMMIT
					? { 'org.opencontainers.image.revision': process.env.GIT_COMMIT }
					: {})
			}
		};
		state.tags[isCandidate ? '3fp-road-id:candidate' : '3fp-road-id:farin'] = state.nextBuildImageId;
		save();
		if (state.failAfterTagInBuild) {
			process.exit(1);
		}
		process.exit(0);
	}
	if (args.includes('ps') && args.includes('web-candidate')) {
		if (state.containers['farin-web-candidate']) {
			process.stdout.write('farin-web-candidate\\n');
		}
		save();
		process.exit(0);
	}
	if (args.includes('rm') && args.includes('web-candidate')) {
		delete state.containers['farin-web-candidate'];
		save();
		process.exit(0);
	}
	if (args.includes('up') && args.includes('web-candidate')) {
		const candidateImage = state.tags['3fp-road-id:candidate'];
		state.containers['farin-web-candidate'] = {
			image: candidateImage,
			health: state.nextCandidateHealth || 'healthy',
			execHealthy: true
		};
		save();
		process.exit(0);
	}
	if (args.includes('up') && args.includes('web')) {
		if (state.nextUpFails) {
			state.nextUpFails = false;
			save();
			process.exit(1);
		}
		const targetImage = state.tags['3fp-road-id:farin'];
		const isRollbackRestore =
			state.containers['3fp-web'] &&
			state.containers['3fp-web'].image === state.nextBuildImageId &&
			targetImage !== state.nextBuildImageId;
		state.containers['3fp-web'] = {
			image: targetImage,
			health: isRollbackRestore ? 'healthy' : state.nextContainerHealth || 'healthy',
			execHealthy: isRollbackRestore ? true : state.nextExecHealthy !== false
		};
		save();
		process.exit(0);
	}
}

if (args[0] === 'exec' && args[1] === '3fp-web') {
	const ok = state.containers['3fp-web']?.execHealthy !== false;
	save();
	process.exit(ok ? 0 : 1);
}

save();
process.exit(2);
`
	);

	for (const tool of ['docker', 'curl', 'install', 'gh']) {
		const wrapperPath = path.join(binDir, tool);
		fs.writeFileSync(
			wrapperPath,
			`#!/usr/bin/env bash\nexec "${nodeBin}" "${mockHelperPath}" "${tool}" "$@"\n`,
			{ mode: 0o755 }
		);
	}

	/**
	 * @param {string} commitSha
	 */
	const manifestShaForCommit = (commitSha) =>
		buildFarinReleaseManifest({ repoDir: workTree, commit: commitSha }).sha256;

	/**
	 * @param {MockDockerState} state
	 */
	const writeState = (state) => {
		fs.writeFileSync(mockStatePath, JSON.stringify(state, null, 2));
	};

	/**
	 * @returns {MockDockerState}
	 */
	const readState = () => JSON.parse(fs.readFileSync(mockStatePath, 'utf8'));

	/**
	 * @param {string} deployRef
	 * @param {string} commitSha
	 * @param {Record<string, string>} [extraEnv]
	 */
	const runDeploy = (deployRef, commitSha, extraEnv = {}) => {
		const manifestSha = manifestShaForCommit(commitSha);
		return spawnSync('bash', [sandboxedScriptPath], {
			input: `${deployRef}\n${commitSha}\n${manifestSha}\n{}\n`,
			encoding: 'utf8',
			env: {
				...process.env,
				PATH: `${binDir}:${process.env.PATH ?? ''}`,
				MOCK_DOCKER_STATE_FILE: mockStatePath,
				MOCK_STATE_DIR: stateDir,
				...extraEnv
			}
		});
	};

	const readLastSuccessfulCommit = () => {
		const file = path.join(stateDir, 'last-successful-commit');
		return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : null;
	};

	const cleanup = () => {
		fs.rmSync(tempDir, { recursive: true, force: true });
	};

	return {
		tempDir,
		sandboxedScriptPath,
		binDir,
		mockStatePath,
		addCommit,
		manifestShaForCommit,
		writeState,
		readState,
		runDeploy,
		readLastSuccessfulCommit,
		stateDir,
		cleanup
	};
}

test('Farin shell scripts pass bash -n syntax validation', () => {
	execFileSync('bash', ['-n', deployScriptPath]);
	execFileSync('bash', ['-n', installScriptPath]);
});

test('ops/farin/Dockerfile labels all stages with org.3fp.service="web" while preserving build/runtime commands', () => {
	const dockerfile = fs.readFileSync(dockerfilePath, 'utf8');
	const stages = dockerfile.split(/^FROM\s+/m).slice(1);
	assert.equal(
		stages.length,
		4,
		'Expected npm_seed, npm_manifest, build, and runtime stages in ops/farin/Dockerfile'
	);

	const npmSeedStage = stages.find((stage) => /^[^\n]+\s+AS\s+npm_seed\b/m.test(stage));
	const npmManifestStage = stages.find((stage) => /^[^\n]+\s+AS\s+npm_manifest\b/m.test(stage));
	const buildStage = stages.find((stage) => /^[^\n]+\s+AS\s+build\b/m.test(stage));
	const runtimeStage = stages.find((stage) => /^[^\n]+\s+AS\s+runtime\b/m.test(stage));
	assert.ok(npmSeedStage, 'Expected npm_seed stage');
	assert.ok(npmManifestStage, 'Expected npm_manifest stage');
	assert.ok(buildStage, 'Expected build stage');
	assert.ok(runtimeStage, 'Expected runtime stage');

	assert.match(npmSeedStage, /^LABEL\s+org\.3fp\.service="web"$/m);
	assert.match(npmManifestStage, /^LABEL\s+org\.3fp\.service="web"$/m);
	assert.match(buildStage, /^LABEL\s+org\.3fp\.service="web"$/m);
	assert.match(runtimeStage, /^LABEL\s+org\.3fp\.service="web"$/m);

	assert.match(
		buildStage,
		/^COPY --from=npm_manifest \/manifest\/package\.json \.\/package\.json$/m
	);
	assert.match(buildStage, /^COPY package-lock\.json \.npmrc \.\/$/m);
	assert.match(buildStage, /--mount=type=cache,target=\/root\/\.npm/);
	assert.match(
		buildStage,
		/--mount=type=bind,from=npm_seed,source=_cacache,target=\/tmp\/npm-seed,readonly/
	);
	assert.match(buildStage, /\bnpm ci\b/);
	assert.match(buildStage, /^COPY package\.json tsconfig\.json vite\.config\.ts \.\/$/m);
	assert.match(
		buildStage,
		/^RUN --mount=type=secret,id=production_env,target=\/app\/\.env,required=true npm run build$/m
	);
	assert.match(runtimeStage, /^COPY --from=build --chown=node:node \/app\/build \.\/build$/m);
	assert.doesNotMatch(
		runtimeStage,
		/^COPY --from=build --chown=node:node \/app\/static \.\/static$/m
	);
	assert.match(
		runtimeStage,
		/^COPY --from=build --chown=node:node \/app\/node_modules \.\/node_modules$/m
	);
	assert.match(
		runtimeStage,
		/^COPY --from=build --chown=node:node \/app\/package\.json \.\/package\.json$/m
	);
	assert.match(runtimeStage, /^USER node$/m);
	assert.match(runtimeStage, /^CMD \["node", "build\/index\.js"\]$/m);
});

test('ops/farin/deploy-release.sh and ops/farin/README.md enforce scoped prune flags and document host refresh', () => {
	const deployScript = fs.readFileSync(deployScriptPath, 'utf8');
	assert.match(
		deployScript,
		/docker image prune --force --filter label=org\.3fp\.service=web \|\| true/
	);
	assert.doesNotMatch(deployScript, /docker image prune[^\n]*(-a\b|--all\b)/);
	assert.match(deployScript, /docker buildx prune --force --max-used-space=4gb/);
	assert.match(deployScript, /docker builder prune --force --keep-storage=4gb \|\| true/);
	assert.doesNotMatch(deployScript, /docker (?:buildx|builder) prune[^\n]*(-a\b|--all\b)/);

	const readme = fs.readFileSync(readmePath, 'utf8');
	assert.match(readme, /3fp-road-id:rollback/);
	assert.match(readme, /label=org\.3fp\.service=web/);
	assert.match(readme, /4gb/);
	assert.match(readme, /\/usr\/local\/sbin\/deploy-3fp-release/);
	assert.match(readme, /install-deployer\.sh/);
});

test('deploy-release.sh pins 3fp-road-id:rollback, retires prior rollback images after state write, and preserves shared host images', () => {
	const harness = createDeployHarness();
	try {
		const commit1 = harness.addCommit('initial deployed commit');
		const commit2 = harness.addCommit('first labeled deploy');

		fs.mkdirSync(harness.stateDir, { recursive: true });
		fs.writeFileSync(path.join(harness.stateDir, 'last-successful-commit'), `${commit1}\n`);

		const preLabelImage = 'sha256:' + '1'.repeat(64);
		const build2Image = 'sha256:' + '2'.repeat(64);
		const build2DanglingStage = 'sha256:' + 'a'.repeat(64);
		const build3Image = 'sha256:' + '3'.repeat(64);
		const build3DanglingStage = 'sha256:' + 'b'.repeat(64);
		const unlabeledDanglingHostImage = 'sha256:' + 'c'.repeat(64);
		const caddyImage = 'sha256:' + 'd'.repeat(64);
		const supabaseImage = 'sha256:' + 'e'.repeat(64);

		harness.writeState({
			images: {
				[preLabelImage]: { labels: {} },
				[unlabeledDanglingHostImage]: { labels: {} },
				[caddyImage]: { labels: { 'org.opencontainers.image.title': 'caddy' } },
				[supabaseImage]: { labels: { 'org.opencontainers.image.title': 'supabase-postgres' } }
			},
			tags: {
				'3fp-road-id:farin': preLabelImage,
				'wazi2-caddy:latest': caddyImage,
				'supabase/postgres:15': supabaseImage
			},
			containers: {
				'3fp-web': { image: preLabelImage, health: 'healthy', execHealthy: true },
				'wazi2-caddy': { image: caddyImage, health: 'healthy', execHealthy: true }
			},
			nextBuildImageId: build2Image,
			nextBuildDanglingId: build2DanglingStage,
			commands: [],
			events: []
		});

		const firstDeploy = harness.runDeploy('refs/heads/main', commit2);
		assert.equal(firstDeploy.status, 0, firstDeploy.stderr);
		assert.equal(harness.readLastSuccessfulCommit(), commit2);

		const afterFirst = harness.readState();
		assert.equal(afterFirst.tags['3fp-road-id:farin'], build2Image);
		assert.equal(afterFirst.tags['3fp-road-id:rollback'], preLabelImage);
		assert.ok(afterFirst.images[preLabelImage], 'Pre-label rollback image must stay pinned');
		assert.equal(
			afterFirst.images[build2DanglingStage],
			undefined,
			'Labeled dangling build stage image should be pruned'
		);
		assert.ok(
			afterFirst.images[unlabeledDanglingHostImage],
			'Unlabeled host dangling image must not be pruned'
		);
		assert.ok(afterFirst.images[caddyImage], 'Shared host Caddy image must remain intact');
		assert.ok(afterFirst.images[supabaseImage], 'Shared host Supabase image must remain intact');

		const tagRollbackIdx = afterFirst.commands.findIndex(
			(cmd) =>
				cmd[0] === 'image' &&
				cmd[1] === 'tag' &&
				cmd[2] === preLabelImage &&
				cmd[3] === '3fp-road-id:rollback'
		);
		const buildIdx = afterFirst.commands.findIndex(
			(cmd) => cmd[0] === 'compose' && cmd.includes('build') && cmd.includes('web-candidate')
		);
		assert.ok(
			tagRollbackIdx >= 0 && tagRollbackIdx < buildIdx,
			'Rollback tag must be pinned before build'
		);
		assert.equal(
			afterFirst.tags['3fp-road-id:candidate'],
			undefined,
			'Candidate tag must be cleaned up after promoting to 3fp-road-id:farin'
		);
		assert.equal(
			afterFirst.containers['farin-web-candidate'],
			undefined,
			'Candidate container must be stopped and removed before cutover'
		);
		assert.ok(
			afterFirst.events.includes(
				`docker:image prune --force --filter label=org.3fp.service=web@state=${commit2}`
			),
			'Image prune must run after last-successful-commit is updated'
		);
		assert.ok(
			afterFirst.events.includes(
				`docker:buildx prune --force --max-used-space=4gb@state=${commit2}`
			),
			'Buildx cache prune must run after last-successful-commit is updated'
		);

		const commit3 = harness.addCommit('second labeled deploy');
		harness.writeState({
			...afterFirst,
			nextBuildImageId: build3Image,
			nextBuildDanglingId: build3DanglingStage,
			commands: [],
			events: []
		});

		const secondDeploy = harness.runDeploy('refs/heads/main', commit3);
		assert.equal(secondDeploy.status, 0, secondDeploy.stderr);
		assert.equal(harness.readLastSuccessfulCommit(), commit3);

		const afterSecond = harness.readState();
		assert.equal(afterSecond.tags['3fp-road-id:farin'], build3Image);
		assert.equal(afterSecond.tags['3fp-road-id:rollback'], build2Image);
		assert.equal(
			afterSecond.images[preLabelImage],
			undefined,
			'Retired pre-label rollback image must be removed via docker image rm after two deploys'
		);
		assert.equal(afterSecond.images[build3DanglingStage], undefined);
		assert.ok(afterSecond.images[build2Image]);
		assert.ok(afterSecond.images[build3Image]);
		assert.ok(afterSecond.images[unlabeledDanglingHostImage]);
		assert.ok(
			afterSecond.events.includes(`docker:image rm ${preLabelImage}@state=${commit3}`),
			'Retired rollback image removal must happen after last-successful-commit is written'
		);
	} finally {
		harness.cleanup();
	}
});

test('deploy-release.sh rollback() restores farin and prior rollback tags, deletes failed image, and falls back to builder prune', () => {
	const harness = createDeployHarness();
	try {
		const commit1 = harness.addCommit('commit 1');
		const commit2 = harness.addCommit('commit 2');
		const commit3Broken = harness.addCommit('commit 3 broken health');

		fs.mkdirSync(harness.stateDir, { recursive: true });
		fs.writeFileSync(path.join(harness.stateDir, 'last-successful-commit'), `${commit2}\n`);

		const rollbackImage = 'sha256:' + '1'.repeat(64);
		const activeImage = 'sha256:' + '2'.repeat(64);
		const failedBuildImage = 'sha256:' + '9'.repeat(64);
		const failedDanglingStage = 'sha256:' + 'f'.repeat(64);

		harness.writeState({
			images: {
				[rollbackImage]: { labels: { 'org.3fp.service': 'web' } },
				[activeImage]: { labels: { 'org.3fp.service': 'web' } }
			},
			tags: {
				'3fp-road-id:rollback': rollbackImage,
				'3fp-road-id:farin': activeImage
			},
			containers: {
				'3fp-web': { image: activeImage, health: 'healthy', execHealthy: true }
			},
			nextBuildImageId: failedBuildImage,
			nextBuildDanglingId: failedDanglingStage,
			nextContainerHealth: 'unhealthy',
			failBuildxPrune: true,
			commands: [],
			events: []
		});

		const failedDeploy = harness.runDeploy('refs/heads/main', commit3Broken);
		assert.equal(failedDeploy.status, 1, 'Failed deploy must still exit with status 1');
		assert.match(
			failedDeploy.stderr,
			/Deployment health check failed; restoring the previous image\./
		);
		assert.equal(
			harness.readLastSuccessfulCommit(),
			commit2,
			'last-successful-commit must remain on commit2 after rollback'
		);

		const afterRollback = harness.readState();
		assert.equal(afterRollback.containers['3fp-web'].image, activeImage);
		assert.equal(afterRollback.tags['3fp-road-id:farin'], activeImage);
		assert.equal(afterRollback.tags['3fp-road-id:rollback'], rollbackImage);
		assert.equal(
			afterRollback.images[failedBuildImage],
			undefined,
			'Failed build image must be deleted during rollback'
		);
		assert.equal(
			afterRollback.images[failedDanglingStage],
			undefined,
			'Dangling build stage image must be pruned during rollback'
		);
		assert.ok(afterRollback.images[activeImage]);
		assert.ok(afterRollback.images[rollbackImage]);
		assert.ok(
			afterRollback.commands.some(
				(cmd) =>
					cmd[0] === 'builder' &&
					cmd[1] === 'prune' &&
					cmd.includes('--force') &&
					cmd.includes('--keep-storage=4gb')
			),
			'Expected docker builder prune --force --keep-storage=4gb fallback when buildx prune fails'
		);
	} finally {
		harness.cleanup();
	}
});

test('deploy-release.sh guards shared rollback/active image IDs and ignores non-fatal cleanup warnings', () => {
	const harness = createDeployHarness();
	try {
		const commit1 = harness.addCommit('commit 1');
		const commit2 = harness.addCommit('commit 2');

		fs.mkdirSync(harness.stateDir, { recursive: true });
		fs.writeFileSync(path.join(harness.stateDir, 'last-successful-commit'), `${commit1}\n`);

		const sharedImage = 'sha256:' + '4'.repeat(64);
		const nextImage = 'sha256:' + '5'.repeat(64);

		harness.writeState({
			images: {
				[sharedImage]: { labels: { 'org.3fp.service': 'web' } }
			},
			tags: {
				'3fp-road-id:farin': sharedImage,
				'3fp-road-id:rollback': sharedImage
			},
			containers: {
				'3fp-web': { image: sharedImage, health: 'healthy', execHealthy: true }
			},
			nextBuildImageId: nextImage,
			failImagePrune: true,
			failBuildxPrune: true,
			failBuilderPrune: true,
			commands: [],
			events: []
		});

		const healthyWithWarnings = harness.runDeploy('refs/heads/main', commit2);
		assert.equal(healthyWithWarnings.status, 0, 'Cleanup warnings must not fail a healthy deploy');
		const stateAfterHealthy = harness.readState();
		assert.equal(stateAfterHealthy.tags['3fp-road-id:farin'], nextImage);
		assert.equal(stateAfterHealthy.tags['3fp-road-id:rollback'], sharedImage);
		assert.ok(
			stateAfterHealthy.images[sharedImage],
			'Shared prior_rollback_image == previous_image must not be deleted'
		);

		const commit3NoOp = harness.addCommit('commit 3 docs only');
		harness.writeState({
			...stateAfterHealthy,
			nextBuildImageId: nextImage,
			nextCurlHealthy: false,
			commands: [],
			events: []
		});

		const rollbackSameDigestWithWarnings = harness.runDeploy('refs/heads/main', commit3NoOp);
		assert.equal(
			rollbackSameDigestWithWarnings.status,
			1,
			'Cleanup warnings must not mask exit 1 in rollback()'
		);
		const stateAfterRollback = harness.readState();
		assert.equal(stateAfterRollback.tags['3fp-road-id:farin'], nextImage);
		assert.equal(stateAfterRollback.tags['3fp-road-id:rollback'], sharedImage);
		assert.ok(
			stateAfterRollback.images[nextImage],
			'Active image must not be deleted if failed_image equals previous_image'
		);
		assert.ok(stateAfterRollback.images[sharedImage]);
	} finally {
		harness.cleanup();
	}
});

test('deploy-release.sh interruption-safe post-checkout rollback restores farin and rollback tags, deletes unverified images, and prunes labeled artifacts', async () => {
	const harness = createDeployHarness();
	try {
		const commit1 = harness.addCommit('commit 1');
		const commit2 = harness.addCommit('commit 2');
		const commit3Interrupted = harness.addCommit('commit 3 interrupted');

		fs.mkdirSync(harness.stateDir, { recursive: true });
		fs.writeFileSync(path.join(harness.stateDir, 'last-successful-commit'), `${commit2}\n`);

		const rollbackImage = 'sha256:' + '6'.repeat(64);
		const activeImage = 'sha256:' + '7'.repeat(64);
		const interruptedBuildImage = 'sha256:' + '8'.repeat(64);
		const interruptedDanglingStage = 'sha256:' + 'a'.repeat(64);

		// 1. Pre-cutover failure after build tagged 3fp-road-id:farin restores both :farin and :rollback and deletes unverified image.
		harness.writeState({
			images: {
				[rollbackImage]: { labels: { 'org.3fp.service': 'web' } },
				[activeImage]: { labels: { 'org.3fp.service': 'web' } }
			},
			tags: {
				'3fp-road-id:rollback': rollbackImage,
				'3fp-road-id:farin': activeImage
			},
			containers: {
				'3fp-web': { image: activeImage, health: 'healthy', execHealthy: true }
			},
			nextBuildImageId: interruptedBuildImage,
			nextBuildDanglingId: interruptedDanglingStage,
			failAfterTagInBuild: true,
			commands: [],
			events: []
		});

		const preCutoverAbort = harness.runDeploy('refs/heads/main', commit3Interrupted);
		assert.equal(preCutoverAbort.status, 1);
		assert.equal(harness.readLastSuccessfulCommit(), commit2);
		const afterPreCutover = harness.readState();
		assert.equal(afterPreCutover.containers['3fp-web'].image, activeImage);
		assert.equal(afterPreCutover.tags['3fp-road-id:farin'], activeImage);
		assert.equal(afterPreCutover.tags['3fp-road-id:rollback'], rollbackImage);
		assert.equal(afterPreCutover.images[interruptedBuildImage], undefined);
		assert.equal(afterPreCutover.images[interruptedDanglingStage], undefined);

		// 2. SIGTERM during post-checkout container health polling restores 3fp-web, :farin, and :rollback, deletes interrupted image, and prunes artifacts.
		const pollMarker = path.join(harness.tempDir, 'health-poll-seen');
		harness.writeState({
			images: {
				[rollbackImage]: { labels: { 'org.3fp.service': 'web' } },
				[activeImage]: { labels: { 'org.3fp.service': 'web' } }
			},
			tags: {
				'3fp-road-id:rollback': rollbackImage,
				'3fp-road-id:farin': activeImage
			},
			containers: {
				'3fp-web': { image: activeImage, health: 'healthy', execHealthy: true }
			},
			nextBuildImageId: interruptedBuildImage,
			nextBuildDanglingId: interruptedDanglingStage,
			nextContainerHealth: 'starting',
			commands: [],
			events: []
		});

		const child = spawn('bash', [harness.sandboxedScriptPath], {
			stdio: ['pipe', 'pipe', 'pipe'],
			env: {
				...process.env,
				PATH: `${harness.binDir}:${process.env.PATH ?? ''}`,
				MOCK_DOCKER_STATE_FILE: harness.mockStatePath,
				MOCK_STATE_DIR: harness.stateDir,
				MOCK_HEALTH_POLL_MARKER: pollMarker,
				FARIN_MOCK_POLL_SLEEP: '0.05'
			}
		});
		let stderr = '';
		child.stderr.setEncoding('utf8');
		child.stderr.on('data', (chunk) => {
			stderr += chunk;
		});
		child.stdin.end(
			`refs/heads/main\n${commit3Interrupted}\n${harness.manifestShaForCommit(commit3Interrupted)}\n{}\n`
		);

		const deadline = Date.now() + 5000;
		while (!fs.existsSync(pollMarker)) {
			if (Date.now() > deadline) {
				child.kill('SIGKILL');
				assert.fail('Timed out waiting for post-checkout health polling to begin');
			}
			await new Promise((resolve) => setTimeout(resolve, 20));
		}

		child.kill('SIGTERM');
		const exitCode = await new Promise((resolve, reject) => {
			child.on('error', reject);
			child.on('close', (code) => resolve(code));
		});

		assert.equal(exitCode, 143, `Expected SIGTERM rollback exit 143, stderr: ${stderr}`);
		assert.match(stderr, /Deployment interrupted by SIGTERM; restoring the previous image\./);
		assert.equal(harness.readLastSuccessfulCommit(), commit2);

		const afterSigterm = harness.readState();
		assert.equal(afterSigterm.containers['3fp-web'].image, activeImage);
		assert.equal(afterSigterm.tags['3fp-road-id:farin'], activeImage);
		assert.equal(afterSigterm.tags['3fp-road-id:rollback'], rollbackImage);
		assert.equal(afterSigterm.images[interruptedBuildImage], undefined);
		assert.equal(afterSigterm.images[interruptedDanglingStage], undefined);
		assert.ok(afterSigterm.images[activeImage]);
		assert.ok(afterSigterm.images[rollbackImage]);
	} finally {
		harness.cleanup();
	}
});

test('deploy-release.sh preserves prior_rollback_image and 3fp-road-id:rollback on Stage 2 failure and retry', () => {
	const harness = createDeployHarness();
	try {
		const commit1 = harness.addCommit('commit 1');
		const commit2 = harness.addCommit('commit 2');
		const commit3 = harness.addCommit('commit 3 stage 2 failure');

		fs.mkdirSync(harness.stateDir, { recursive: true });
		fs.writeFileSync(path.join(harness.stateDir, 'last-successful-commit'), `${commit2}\n`);

		const priorRollbackImage = 'sha256:' + '1'.repeat(64);
		const committedActiveImage = 'sha256:' + '2'.repeat(64);
		const unpromotedBuildImage = 'sha256:' + '3'.repeat(64);
		const retryBuildImage = 'sha256:' + '4'.repeat(64);

		harness.writeState({
			images: {
				[priorRollbackImage]: {
					labels: { 'org.3fp.service': 'web', 'org.opencontainers.image.revision': commit1 }
				},
				[committedActiveImage]: {
					labels: { 'org.3fp.service': 'web', 'org.opencontainers.image.revision': commit2 }
				}
			},
			tags: {
				'3fp-road-id:rollback': priorRollbackImage,
				'3fp-road-id:farin': committedActiveImage
			},
			containers: {
				'3fp-web': { image: committedActiveImage, health: 'healthy', execHealthy: true }
			},
			nextBuildImageId: unpromotedBuildImage,
			commands: [],
			events: []
		});

		// First attempt passes Stage 1 but fails Stage 2: leaves 3fp-web running, preserves state and both rollback images.
		const stage2Fail = harness.runDeploy('refs/heads/main', commit3, {
			FARIN_MOCK_FAIL_STAGE2_INGRESS: '1'
		});
		assert.equal(stage2Fail.status, 1);
		assert.equal(harness.readLastSuccessfulCommit(), commit2);
		const afterStage2Fail = harness.readState();
		assert.equal(afterStage2Fail.containers['3fp-web'].image, unpromotedBuildImage);
		assert.equal(afterStage2Fail.tags['3fp-road-id:farin'], unpromotedBuildImage);
		assert.equal(afterStage2Fail.tags['3fp-road-id:rollback'], committedActiveImage);
		assert.ok(
			afterStage2Fail.images[committedActiveImage],
			'Committed rollback image must remain present after Stage 2 failure'
		);
		assert.ok(
			afterStage2Fail.images[priorRollbackImage],
			'prior_rollback_image must not be deleted on Stage 2 failure'
		);

		// Retry after external proxy fix: preserves committedActiveImage as 3fp-road-id:rollback (not unpromotedBuildImage).
		harness.writeState({
			...afterStage2Fail,
			nextBuildImageId: retryBuildImage,
			commands: [],
			events: []
		});
		const retrySuccess = harness.runDeploy('refs/heads/main', commit3);
		assert.equal(retrySuccess.status, 0, retrySuccess.stderr);
		assert.equal(harness.readLastSuccessfulCommit(), commit3);
		const afterRetry = harness.readState();
		assert.equal(afterRetry.containers['3fp-web'].image, retryBuildImage);
		assert.equal(afterRetry.tags['3fp-road-id:farin'], retryBuildImage);
		assert.equal(
			afterRetry.tags['3fp-road-id:rollback'],
			committedActiveImage,
			'Retry must keep committed image on 3fp-road-id:rollback instead of unpromoted build'
		);
		assert.ok(afterRetry.images[committedActiveImage]);
		assert.equal(
			afterRetry.images[unpromotedBuildImage],
			undefined,
			'Dangling unpromoted build should be pruned after successful promotion'
		);
	} finally {
		harness.cleanup();
	}
});
