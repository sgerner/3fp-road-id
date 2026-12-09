import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
	SHELLCHECK_INSTALL_MESSAGE,
	ShellcheckMissingError,
	collectRepoShellScripts,
	collectShellScripts,
	ensureShellcheckAvailable,
	runFarinChecks
} from '../../../scripts/check-farin.mjs';
import { buildFarinReleaseManifest } from '../../../scripts/build-farin-release-manifest.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const CHECK_FARIN_SCRIPT = path.join(REPO_ROOT, 'scripts/check-farin.mjs');
const DEPLOY_SCRIPT = path.join(REPO_ROOT, 'ops/farin/deploy-release.sh');
const FARIN_SHELL_SCRIPTS = [
	'ops/farin/deploy-release.sh',
	'ops/farin/install-deployer.sh',
	'ops/farin/test-deployer.sh',
	'ops/farin/verify-farin-ingress.sh',
	'ops/farin/verify-host-headers.sh'
];
const FARIN_SHELL_SCRIPT_PATHS = FARIN_SHELL_SCRIPTS.map((relPath) =>
	path.join(REPO_ROOT, relPath)
);
const AGENTS_DOC = path.join(REPO_ROOT, 'AGENTS.md');
const FARIN_README = path.join(REPO_ROOT, 'ops/farin/README.md');
const CI_WORKFLOW = path.join(REPO_ROOT, '.github/workflows/ci.yml');
const VALID_COMPOSE_YAML = fs.readFileSync(path.join(REPO_ROOT, 'ops/farin/compose.yaml'), 'utf8');
const VALID_DOCKERFILE = fs.readFileSync(path.join(REPO_ROOT, 'ops/farin/Dockerfile'), 'utf8');

/**
 * @param {string} name
 * @param {string[]} fallbacks
 */
function resolveHostBinary(name, fallbacks) {
	const probe = spawnSync('which', [name], { encoding: 'utf8' });
	if (!probe.error && probe.status === 0 && probe.stdout.trim()) {
		return probe.stdout.trim();
	}
	for (const candidate of fallbacks) {
		if (fs.existsSync(candidate)) return candidate;
	}
	return name;
}

const REAL_MV = resolveHostBinary('mv', ['/usr/bin/mv', '/bin/mv']);
const REAL_CHMOD = resolveHostBinary('chmod', ['/usr/bin/chmod', '/bin/chmod']);
const REAL_BASH = resolveHostBinary('bash', ['/usr/bin/bash', '/bin/bash']);

/**
 * @param {string[]} scriptPaths
 * @param {NodeJS.ProcessEnv} [env]
 */
function runShellcheckOrFail(scriptPaths, env = process.env) {
	try {
		ensureShellcheckAvailable(env);
	} catch (error) {
		if (error instanceof ShellcheckMissingError) {
			console.error(error.message);
			assert.fail(error.message);
		}
		throw error;
	}
	execFileSync('shellcheck', scriptPaths, { stdio: 'pipe', env });
}

/**
 * @param {string} cwd
 * @param {string[]} args
 */
function git(cwd, args) {
	return execFileSync('git', args, {
		cwd,
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe'],
		env: {
			...process.env,
			GIT_AUTHOR_NAME: 'Test Author',
			GIT_AUTHOR_EMAIL: 'test@example.com',
			GIT_COMMITTER_NAME: 'Test Author',
			GIT_COMMITTER_EMAIL: 'test@example.com'
		}
	}).trim();
}

/**
 * Creates an isolated sandbox with a remote git repo, fake docker + curl + mv binaries,
 * env files, state dir, and lock file for testing ops/farin/deploy-release.sh.
 *
 * @param {{
 *   initialDeployed?: boolean;
 *   recordInitialStateFile?: boolean;
 *   dockerBehavior?: Record<string, unknown>;
 *   curlBehavior?: Record<string, unknown>;
 *   mvBehavior?: Record<string, unknown>;
 *   chmodBehavior?: Record<string, unknown>;
 *   verifyBehavior?: Record<string, unknown>;
 *   ghBehavior?: Record<string, unknown>;
 * }} [options]
 */
function createDeployHarness(options = {}) {
	const {
		initialDeployed = true,
		recordInitialStateFile = true,
		dockerBehavior = {},
		curlBehavior = {},
		mvBehavior = {},
		chmodBehavior = {},
		verifyBehavior = {},
		ghBehavior = {}
	} = options;

	const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'farin-deploy-test-'));
	const originWorkDir = path.join(rootDir, 'origin-work');
	const originBareDir = path.join(rootDir, 'origin.git');
	const repoPath = path.join(rootDir, 'release-checkout');
	const stateDir = path.join(rootDir, 'state');
	const lockFile = path.join(rootDir, 'deploy.lock');
	const etcDir = path.join(rootDir, 'etc-3fp');
	const binDir = path.join(rootDir, 'bin');
	const mockStateFile = path.join(rootDir, 'mock-state.json');

	fs.mkdirSync(path.join(originWorkDir, 'ops/farin'), { recursive: true });
	fs.mkdirSync(stateDir, { recursive: true });
	fs.mkdirSync(etcDir, { recursive: true });
	fs.mkdirSync(binDir, { recursive: true });

	const buildEnvFile = path.join(etcDir, 'build.env');
	const productionEnvFile = path.join(etcDir, 'production.env');
	fs.writeFileSync(buildEnvFile, 'PUBLIC_URL_BASE=https://3fp.org\n');
	fs.writeFileSync(productionEnvFile, 'NODE_ENV=production\n');

	const originalScript = fs.readFileSync(DEPLOY_SCRIPT, 'utf8');

	/**
	 * Rewrites deploy-release.sh with isolated temp paths and health poll settings.
	 *
	 * @param {{
	 *   healthAttempts?: number;
	 *   healthPollSeconds?: number;
	 *   localHealthDelaySeconds?: number;
	 *   publicHealthDelaySeconds?: number;
	 *   publicVerifyDelaySeconds?: number;
	 *   lockWaitSeconds?: number;
	 * }} [scriptOptions]
	 */
	function rewriteSandboxScript(scriptOptions = {}) {
		const {
			healthAttempts = 20,
			healthPollSeconds = 2,
			localHealthDelaySeconds = 0,
			publicHealthDelaySeconds = 0,
			publicVerifyDelaySeconds = 0,
			lockWaitSeconds = 1800
		} = scriptOptions;
		/** @type {Array<[string, string]>} */
		const replacements = [
			[
				"readonly repository_url='https://github.com/sgerner/3fp-road-id.git'",
				`readonly repository_url='${originBareDir}'`
			],
			[
				"readonly repository_path='/opt/3fp-farin-release'",
				`readonly repository_path='${repoPath}'`
			],
			[
				"readonly state_directory='/var/lib/3fp-farin-release-deploy'",
				`readonly state_directory='${stateDir}'`
			],
			['exec 9>/run/lock/3fp-farin-release-deploy.lock', `exec 9>${lockFile}`],
			['/etc/3fp/build.env', buildEnvFile],
			['/etc/3fp/production.env', productionEnvFile],
			['readonly health_max_attempts=90', `readonly health_max_attempts=${healthAttempts}`],
			[
				'readonly local_health_delay_seconds=2',
				`readonly local_health_delay_seconds=${localHealthDelaySeconds}`
			],
			[
				'readonly public_health_delay_seconds=5',
				`readonly public_health_delay_seconds=${publicHealthDelaySeconds}`
			],
			[
				'readonly public_verify_delay_seconds=5',
				`readonly public_verify_delay_seconds=${publicVerifyDelaySeconds}`
			],
			['readonly lock_wait_seconds=1800', `readonly lock_wait_seconds=${lockWaitSeconds}`],
			['sleep 2', `sleep ${healthPollSeconds}`]
		];
		let rewritten = originalScript;
		for (const [target, replacement] of replacements) {
			assert.ok(rewritten.includes(target), `Expected deploy-release.sh to contain ${target}`);
			rewritten = rewritten.replaceAll(target, replacement);
		}
		return rewritten;
	}

	const verifyMockHelperPath = path.join(rootDir, 'mock-verify.mjs');
	fs.writeFileSync(
		verifyMockHelperPath,
		`import fs from 'node:fs';

const statePath = process.env.FARIN_TEST_MOCK_STATE;
const markerFile = process.env.FARIN_TEST_MARKER_FILE || '';
const tool = process.argv[2] || '';
const args = process.argv.slice(3);
const isStage1 = args.includes('--connect-url');

const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
state.calls.push({ bin: tool, args });
const vb = state.verifyBehavior || {};

let shouldFail = false;
if (tool === 'verify-host-headers') {
	if (isStage1) {
		shouldFail = Boolean(vb.failStage1Headers);
	} else {
		state.stage2HeadersCount = (state.stage2HeadersCount || 0) + 1;
		if (markerFile) {
			fs.appendFileSync(markerFile, 'stage2-headers:' + state.stage2HeadersCount + '\\n');
		}
		shouldFail =
			Boolean(vb.failStage2Headers) ||
			state.stage2HeadersCount <= Number(vb.failStage2HeadersCount || 0);
	}
} else if (tool === 'verify-farin-ingress') {
	if (isStage1) {
		shouldFail = Boolean(vb.failStage1Ingress);
	} else {
		state.stage2IngressCount = (state.stage2IngressCount || 0) + 1;
		if (markerFile) {
			fs.appendFileSync(markerFile, 'stage2-ingress:' + state.stage2IngressCount + '\\n');
		}
		shouldFail =
			Boolean(vb.failStage2Ingress) ||
			state.stage2IngressCount <= Number(vb.failStage2IngressCount || 0);
	}
}

const tmp = statePath + '.' + process.pid + '.tmp';
fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
fs.renameSync(tmp, statePath);

if (shouldFail) {
	fs.writeSync(2, 'FAIL: simulated ' + tool + (isStage1 ? ' stage1' : ' stage2') + ' failure\\n');
	process.exit(1);
}
fs.writeSync(1, '[PASS] ' + tool + ' ' + args.join(' ') + '\\n');
process.exit(0);
`,
		{ mode: 0o644 }
	);

	git(originWorkDir, ['init', '--initial-branch=main']);
	fs.writeFileSync(path.join(originWorkDir, 'ops/farin/Dockerfile'), VALID_DOCKERFILE);
	fs.writeFileSync(path.join(originWorkDir, 'ops/farin/compose.yaml'), VALID_COMPOSE_YAML);
	fs.writeFileSync(
		path.join(originWorkDir, 'package-lock.json'),
		'{"name":"3fp-road-id","lockfileVersion":3}\n'
	);
	fs.writeFileSync(
		path.join(originWorkDir, 'ops/farin/deploy-release.sh'),
		rewriteSandboxScript(),
		{
			mode: 0o755
		}
	);
	fs.writeFileSync(
		path.join(originWorkDir, 'ops/farin/verify-host-headers.sh'),
		`#!/usr/bin/env bash\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(verifyMockHelperPath)} verify-host-headers "$@"\n`,
		{ mode: 0o644 }
	);
	fs.writeFileSync(
		path.join(originWorkDir, 'ops/farin/verify-farin-ingress.sh'),
		`#!/usr/bin/env bash\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(verifyMockHelperPath)} verify-farin-ingress "$@"\n`,
		{ mode: 0o644 }
	);
	fs.writeFileSync(path.join(originWorkDir, 'VERSION'), 'v1\n');
	git(originWorkDir, ['add', '.']);
	git(originWorkDir, ['commit', '-m', 'Initial healthy release']);
	const initialCommit = git(originWorkDir, ['rev-parse', 'HEAD']);

	git(rootDir, ['clone', '--bare', '--quiet', originWorkDir, originBareDir]);

	if (initialDeployed) {
		git(rootDir, ['clone', '--quiet', originBareDir, repoPath]);
		git(repoPath, ['checkout', '--detach', '--force', initialCommit]);
		if (recordInitialStateFile) {
			fs.writeFileSync(path.join(stateDir, 'last-successful-commit'), `${initialCommit}\n`);
		}
	}

	const initialImageId = 'sha256:1111111111111111111111111111111111111111111111111111111111111111';
	const builtImageId = 'sha256:2222222222222222222222222222222222222222222222222222222222222222';

	const initialMockState = {
		calls: [],
		tags: initialDeployed ? { '3fp-road-id:farin': initialImageId } : {},
		availableImages: initialDeployed ? [initialImageId] : [],
		imageRevisions: initialDeployed ? { [initialImageId]: initialCommit } : {},
		container: initialDeployed
			? {
					exists: true,
					image: initialImageId,
					health: 'healthy'
				}
			: {
					exists: false,
					image: '',
					health: ''
				},
		candidateContainer: {
			exists: false,
			id: '',
			image: '',
			health: ''
		},
		builtImageId,
		upCount: 0,
		inspectHealthCount: 0,
		candidateInspectHealthCount: 0,
		execHealthCount: 0,
		targetExecHealthCount: 0,
		curlCount: 0,
		targetCurlCount: 0,
		syncRunCount: 0,
		stage2HeadersCount: 0,
		stage2IngressCount: 0,
		dockerBehavior: {
			failBuild: false,
			pauseDuringBuildMs: 0,
			resetUpCountOnBuild: false,
			/** @type {Record<string, string> | null} */
			imageByCommit: null,
			containerIp: '172.18.0.10',
			candidateIp: '172.18.0.20',
			failFirstUp: false,
			failCandidateUp: false,
			candidateHealthSequence: ['healthy'],
			targetHealthSequence: ['healthy'],
			rollbackHealthSequence: ['healthy'],
			failTargetExecHealth: false,
			failTargetExecCount: 0,
			failRollbackExecHealth: false,
			failSync: false,
			syncExitCode: 1,
			...dockerBehavior
		},
		curlBehavior: {
			failTargetCurl: false,
			failTargetCurlCount: 0,
			/** @type {string[]} */
			failForImages: [],
			failRollbackCurl: false,
			signalParentAfterTargetSuccess: '',
			...curlBehavior
		},
		mvBehavior: {
			failCommit: false,
			writeDestAndFailCommit: false,
			signalAfterCommitRename: '',
			pauseAfterCommitRenameMs: 0,
			...mvBehavior
		},
		chmodBehavior: {
			signalAfterStagingStateTmp: '',
			...chmodBehavior
		},
		verifyBehavior: {
			failStage1Headers: false,
			failStage1Ingress: false,
			failStage2Headers: false,
			failStage2Ingress: false,
			failStage2HeadersCount: 0,
			failStage2IngressCount: 0,
			...verifyBehavior
		},
		ghBehavior: {
			failAttestationVerify: false,
			...ghBehavior
		}
	};
	fs.writeFileSync(mockStateFile, JSON.stringify(initialMockState, null, 2));

	const fakeDockerSource = `#!/usr/bin/env node
import fs from 'node:fs';
import { text } from 'node:stream/consumers';

const statePath = process.env.FARIN_TEST_MOCK_STATE;
const markerFile = process.env.FARIN_TEST_MARKER_FILE || '';
const args = process.argv.slice(2);

function loadState() {
	return JSON.parse(fs.readFileSync(statePath, 'utf8'));
}

function saveState(state) {
	const tmp = statePath + '.' + process.pid + '.tmp';
	fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
	fs.renameSync(tmp, statePath);
}

function writeMarker(line) {
	if (markerFile) {
		fs.appendFileSync(markerFile, line + '\\n');
	}
}

const state = loadState();
state.calls.push({
	bin: 'docker',
	args,
	env: {
		PUBLIC_ENV_SHA256: process.env.PUBLIC_ENV_SHA256 ?? null,
		GIT_COMMIT: process.env.GIT_COMMIT ?? null,
		BUILD_CREATED: process.env.BUILD_CREATED ?? null,
		MANIFEST_SHA256: process.env.MANIFEST_SHA256 ?? null
	}
});

if (args[0] === 'inspect') {
	const formatIndex = args.indexOf('--format');
	const format = formatIndex >= 0 ? args[formatIndex + 1] : '';
	const target = args.at(-1) || '';
	if (state.candidateContainer?.exists && target === state.candidateContainer.id) {
		if (format.includes('supabase_default')) {
			saveState(state);
			const ip = state.dockerBehavior?.candidateIp ?? '172.18.0.20';
			fs.writeSync(1, ip + '\\n');
			process.exit(0);
		}
		state.candidateInspectHealthCount = (state.candidateInspectHealthCount || 0) + 1;
		const seq = state.dockerBehavior.candidateHealthSequence || ['healthy'];
		const idx = Math.min(state.candidateInspectHealthCount - 1, seq.length - 1);
		const status = seq[Math.max(0, idx)] || state.candidateContainer.health || 'healthy';
		state.candidateContainer.health = status;
		saveState(state);
		writeMarker('candidate-inspect-health:' + state.candidateInspectHealthCount + ':' + status);
		fs.writeSync(1, status + '\\n');
		process.exit(0);
	}
	saveState(state);
	if (target !== '3fp-web' || !state.container.exists) {
		process.exit(1);
	}
	if (format === '{{.Image}}') {
		fs.writeSync(1, state.container.image + '\\n');
		process.exit(0);
	}
	if (format.includes('org.opencontainers.image.revision')) {
		const rev = state.imageRevisions?.[state.container.image] || '';
		fs.writeSync(1, rev + '\\n');
		process.exit(0);
	}
	if (format.includes('supabase_default')) {
		const ip = state.dockerBehavior?.containerIp ?? '172.18.0.10';
		fs.writeSync(1, ip + '\\n');
		process.exit(0);
	}
	state.inspectHealthCount += 1;
	const isRollbackContainer = state.container.image !== state.builtImageId && state.upCount > 1;
	const seq = isRollbackContainer
		? state.dockerBehavior.rollbackHealthSequence
		: state.dockerBehavior.targetHealthSequence;
	const idx = Math.min(state.inspectHealthCount - 1, seq.length - 1);
	const status = seq[Math.max(0, idx)] || state.container.health || 'healthy';
	state.container.health = status;
	saveState(state);
	writeMarker('inspect-health:' + state.inspectHealthCount + ':' + status);
	fs.writeSync(1, status + '\\n');
	process.exit(0);
}

if (args[0] === 'image' && args[1] === 'inspect') {
	const target = args.at(-1) || '';
	const resolved = state.tags[target] || (state.availableImages.includes(target) ? target : '');
	saveState(state);
	if (!resolved) {
		process.exit(1);
	}
	fs.writeSync(1, resolved + '\\n');
	process.exit(0);
}

if (args[0] === 'image' && args[1] === 'tag') {
	const [, , source, target] = args;
	const resolved = state.tags[source] || (state.availableImages.includes(source) ? source : '');
	if (!resolved) {
		saveState(state);
		fs.writeSync(2, 'No such image: ' + source + '\\n');
		process.exit(1);
	}
	state.tags[target] = resolved;
	if (!state.availableImages.includes(resolved)) {
		state.availableImages.push(resolved);
	}
	saveState(state);
	process.exit(0);
}

if (args[0] === 'image' && args[1] === 'rm') {
	const target = args[2];
	if (state.tags[target]) {
		delete state.tags[target];
		saveState(state);
		process.exit(0);
	}
	const inUse =
		(state.container.exists && state.container.image === target) ||
		(state.candidateContainer?.exists && state.candidateContainer.image === target);
	const matchingTags = Object.entries(state.tags).filter(([, id]) => id === target);
	if (!state.availableImages.includes(target) || inUse || matchingTags.length > 1) {
		saveState(state);
		process.exit(1);
	}
	for (const [tagName] of matchingTags) {
		delete state.tags[tagName];
	}
	state.availableImages = state.availableImages.filter((id) => id !== target);
	saveState(state);
	process.exit(0);
}

if (args[0] === 'image' && args[1] === 'prune') {
	const pinned = new Set(Object.values(state.tags));
	if (state.container.exists && state.container.image) {
		pinned.add(state.container.image);
	}
	if (state.candidateContainer?.exists && state.candidateContainer.image) {
		pinned.add(state.candidateContainer.image);
	}
	state.availableImages = state.availableImages.filter((id) => pinned.has(id));
	saveState(state);
	process.exit(0);
}

if (
	(args[0] === 'buildx' && args[1] === 'prune') ||
	(args[0] === 'builder' && args[1] === 'prune')
) {
	saveState(state);
	process.exit(0);
}

if (args[0] === 'rm' && args[1] === '-f' && args[2] === '3fp-web') {
	state.container = { exists: false, image: '', health: '' };
	saveState(state);
	process.exit(0);
}

if (args[0] === 'rm' && args[1] === '-f' && state.candidateContainer?.exists && args[2] === state.candidateContainer.id) {
	state.candidateContainer = { exists: false, id: '', image: '', health: '' };
	saveState(state);
	process.exit(0);
}

if (args[0] === 'exec' && args[1] === '3fp-web') {
	state.execHealthCount += 1;
	const isRollbackContainer = state.container.image !== state.builtImageId && state.upCount > 1;
	if (!isRollbackContainer) {
		state.targetExecHealthCount = (state.targetExecHealthCount || 0) + 1;
	}
	const shouldFail = isRollbackContainer
		? state.dockerBehavior.failRollbackExecHealth
		: state.dockerBehavior.failTargetExecHealth ||
			state.targetExecHealthCount <= (state.dockerBehavior.failTargetExecCount || 0);
	saveState(state);
	process.exit(shouldFail ? 1 : 0);
}

if (args[0] === 'compose') {
	const fileFlagIndex = args.indexOf('-f');
	const composeFilePath = fileFlagIndex >= 0 ? args[fileFlagIndex + 1] : '';
	const composeContent = composeFilePath && fs.existsSync(composeFilePath)
		? fs.readFileSync(composeFilePath, 'utf8')
		: '';
	const subcommandIndex = args.findIndex((arg, index) =>
		index > 0 && (arg === 'build' || arg === 'up' || arg === 'ps' || arg === 'rm')
	);
	const subcommand = subcommandIndex >= 0 ? args[subcommandIndex] : '';

	if (subcommand === 'build') {
		const isCandidateBuild = args.includes('web-candidate');
		saveState(state);
		writeMarker('build-started');
		if (process.env.GIT_COMMIT) {
			writeMarker('build-started:' + process.env.GIT_COMMIT);
		}
		if (state.dockerBehavior.pauseDuringBuildMs > 0) {
			await new Promise((resolve) => setTimeout(resolve, state.dockerBehavior.pauseDuringBuildMs));
		}
		const refreshed = loadState();
		if (refreshed.dockerBehavior.failBuild || composeContent.includes('INVALID_BUILD_COMPOSE')) {
			fs.writeSync(2, 'compose build failed\\n');
			process.exit(1);
		}
		const commitImageId =
			process.env.GIT_COMMIT && refreshed.dockerBehavior.imageByCommit
				? refreshed.dockerBehavior.imageByCommit[process.env.GIT_COMMIT]
				: '';
		if (commitImageId) {
			refreshed.builtImageId = commitImageId;
		}
		if (refreshed.dockerBehavior.resetUpCountOnBuild) {
			refreshed.upCount = 0;
		}
		refreshed.tags[isCandidateBuild ? '3fp-road-id:candidate' : '3fp-road-id:farin'] = refreshed.builtImageId;
		if (process.env.GIT_COMMIT) {
			refreshed.imageRevisions = refreshed.imageRevisions || {};
			refreshed.imageRevisions[refreshed.builtImageId] = process.env.GIT_COMMIT;
		}
		if (!refreshed.availableImages.includes(refreshed.builtImageId)) {
			refreshed.availableImages.push(refreshed.builtImageId);
		}
		saveState(refreshed);
		fs.writeSync(1, isCandidateBuild ? 'Built 3fp-road-id:candidate\\n' : 'Built 3fp-road-id:farin\\n');
		process.exit(0);
	}

	if (subcommand === 'ps') {
		saveState(state);
		if (state.candidateContainer?.exists) {
			fs.writeSync(1, state.candidateContainer.id + '\\n');
		}
		process.exit(0);
	}

	if (subcommand === 'rm') {
		state.candidateContainer = { exists: false, id: '', image: '', health: '' };
		saveState(state);
		process.exit(0);
	}

	if (subcommand === 'up') {
		if (args.at(-1) === 'web-candidate') {
			if (state.dockerBehavior.failCandidateUp) {
				saveState(state);
				fs.writeSync(2, 'candidate compose up failed\\n');
				process.exit(1);
			}
			const candidateImage = state.tags['3fp-road-id:candidate'];
			if (!candidateImage) {
				saveState(state);
				fs.writeSync(2, 'missing 3fp-road-id:candidate tag\\n');
				process.exit(1);
			}
			state.candidateInspectHealthCount = 0;
			state.candidateContainer = {
				exists: true,
				id: 'farin-candidate-001',
				image: candidateImage,
				health: 'starting'
			};
			saveState(state);
			writeMarker('candidate-up-completed');
			process.exit(0);
		}
		state.upCount += 1;
		state.inspectHealthCount = 0;
		// Write to both stdout and stderr so unredirected broken pipes fail with EPIPE like real docker compose.
		fs.writeSync(1, 'compose up stdout\\n');
		fs.writeSync(2, 'compose up stderr\\n');
		if (
			composeContent.includes('BROKEN_COMPOSE') ||
			!composeContent.includes('services:') ||
			(state.upCount === 1 && state.dockerBehavior.failFirstUp)
		) {
			saveState(state);
			fs.writeSync(2, 'compose up failed\\n');
			process.exit(1);
		}
		const targetImage = state.tags['3fp-road-id:farin'];
		if (!targetImage) {
			saveState(state);
			fs.writeSync(2, 'missing 3fp-road-id:farin tag\\n');
			process.exit(1);
		}
		if (targetImage === state.builtImageId) {
			state.targetExecHealthCount = 0;
			state.targetCurlCount = 0;
		}
		state.container = {
			exists: true,
			image: targetImage,
			health: 'starting'
		};
		saveState(state);
		writeMarker('up-completed:' + state.upCount);
		process.exit(0);
	}
}

if (args[0] === 'run') {
	const stdin = args.includes('-i') ? await text(process.stdin) : '';
	state.calls[state.calls.length - 1].stdin = stdin;
	state.syncRunCount = (state.syncRunCount || 0) + 1;
	const shouldFail = Boolean(state.dockerBehavior.failSync);
	const exitCode = Number(state.dockerBehavior.syncExitCode || 1);
	saveState(state);
	if (shouldFail) {
		fs.writeSync(2, 'microsite sync failed\\n');
		process.exit(exitCode);
	}
	process.exit(0);
}

saveState(state);
fs.writeSync(2, 'Unhandled fake docker invocation: ' + args.join(' ') + '\\n');
process.exit(1);
`;

	const fakeCurlSource = `#!/usr/bin/env node
import fs from 'node:fs';

const statePath = process.env.FARIN_TEST_MOCK_STATE;
const args = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
state.calls.push({ bin: 'curl', args });
state.curlCount += 1;
const isRollbackContainer = state.container.image !== state.builtImageId && state.upCount > 1;
if (!isRollbackContainer) {
	state.targetCurlCount = (state.targetCurlCount || 0) + 1;
}
const failForImages = Array.isArray(state.curlBehavior.failForImages)
	? state.curlBehavior.failForImages
	: [];
const shouldFail = isRollbackContainer
	? state.curlBehavior.failRollbackCurl
	: state.curlBehavior.failTargetCurl ||
		failForImages.includes(state.container.image) ||
		state.targetCurlCount <= (state.curlBehavior.failTargetCurlCount || 0);
const tmp = statePath + '.' + process.pid + '.tmp';
fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
fs.renameSync(tmp, statePath);
if (shouldFail) {
	fs.writeSync(2, 'curl: (22) The requested URL returned error: 503\\n');
	process.exit(22);
}
const dumpFlagIndex = args.indexOf('--dump-header');
if (dumpFlagIndex >= 0 && args[dumpFlagIndex + 1]) {
	fs.writeFileSync(
		args[dumpFlagIndex + 1],
		'HTTP/2 200\\r\\npermissions-policy: camera=(), geolocation=(), microphone=()\\r\\n\\r\\n'
	);
}
if (!isRollbackContainer && state.curlBehavior?.signalParentAfterTargetSuccess) {
	process.kill(process.ppid, state.curlBehavior.signalParentAfterTargetSuccess);
}
process.exit(0);
`;

	const fakeMvSource = `#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const realMv = ${JSON.stringify(REAL_MV)};
const statePath = process.env.FARIN_TEST_MOCK_STATE;
const markerFile = process.env.FARIN_TEST_MARKER_FILE || '';
const stateDir = process.env.FARIN_TEST_STATE_DIR || '';
const expectedStateFile = stateDir ? path.join(stateDir, 'last-successful-commit') : '';
const args = process.argv.slice(2);
const dest = args.at(-1) || '';
const source = args.at(-2) || '';
const isCommitStateRename =
	Boolean(expectedStateFile) &&
	dest === expectedStateFile &&
	!source.includes('.rollback.');

if (statePath && isCommitStateRename && fs.existsSync(statePath)) {
	const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
	state.calls.push({ bin: 'mv', args });
	const tmp = statePath + '.' + process.pid + '.tmp';
	fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
	fs.renameSync(tmp, statePath);

	if (state.mvBehavior?.writeDestAndFailCommit) {
		const content = fs.readFileSync(source, 'utf8');
		fs.writeFileSync(dest, content);
		fs.writeSync(2, 'mv: simulated failure after partial state write\\n');
		process.exit(1);
	}
	if (state.mvBehavior?.failCommit) {
		fs.writeSync(2, 'mv: simulated rename failure\\n');
		process.exit(1);
	}

	execFileSync(realMv, args, { stdio: 'inherit' });
	if (markerFile) {
		fs.appendFileSync(markerFile, 'commit-mv-renamed\\n');
	}
	if (state.mvBehavior?.pauseAfterCommitRenameMs > 0) {
		await new Promise((resolve) => setTimeout(resolve, state.mvBehavior.pauseAfterCommitRenameMs));
	}
	if (state.mvBehavior?.signalAfterCommitRename) {
		process.kill(process.ppid, state.mvBehavior.signalAfterCommitRename);
	}
	process.exit(0);
}

execFileSync(realMv, args, { stdio: 'inherit' });
`;

	const fakeChmodSource = `#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const realChmod = ${JSON.stringify(REAL_CHMOD)};
const statePath = process.env.FARIN_TEST_MOCK_STATE;
const stateDir = process.env.FARIN_TEST_STATE_DIR || '';
const expectedPrefix = stateDir ? path.join(stateDir, 'last-successful-commit.') : '';
const args = process.argv.slice(2);
const target = args.at(-1) || '';
const isStateTmpChmod =
	Boolean(expectedPrefix) &&
	target.startsWith(expectedPrefix) &&
	!target.includes('.rollback.');

execFileSync(realChmod, args, { stdio: 'inherit' });

if (statePath && isStateTmpChmod && fs.existsSync(statePath)) {
	const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
	if (state.chmodBehavior?.signalAfterStagingStateTmp) {
		process.kill(process.ppid, state.chmodBehavior.signalAfterStagingStateTmp);
	}
}
`;

	const fakeGhSource = `#!/usr/bin/env node
import fs from 'node:fs';

const statePath = process.env.FARIN_TEST_MOCK_STATE;
const args = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
state.calls.push({ bin: 'gh', args });
const tmp = statePath + '.' + process.pid + '.tmp';
fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
fs.renameSync(tmp, statePath);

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
	fs.writeSync(2, 'unexpected gh attestation verify invocation: ' + JSON.stringify(args) + '\\n');
	process.exit(1);
}

if (state.ghBehavior?.failAttestationVerify) {
	fs.writeSync(2, 'simulated attestation verification failure\\n');
	process.exit(1);
}

fs.writeSync(1, 'Loaded digest for ' + args[2] + '\\nVerification succeeded!\\n');
process.exit(0);
`;

	const dockerBin = path.join(binDir, 'docker');
	const curlBin = path.join(binDir, 'curl');
	const mvBin = path.join(binDir, 'mv');
	const chmodBin = path.join(binDir, 'chmod');
	const ghBin = path.join(binDir, 'gh');
	fs.writeFileSync(dockerBin, fakeDockerSource, { mode: 0o755 });
	fs.writeFileSync(curlBin, fakeCurlSource, { mode: 0o755 });
	fs.writeFileSync(mvBin, fakeMvSource, { mode: 0o755 });
	fs.writeFileSync(chmodBin, fakeChmodSource, { mode: 0o755 });
	fs.writeFileSync(ghBin, fakeGhSource, { mode: 0o755 });

	/**
	 * Writes a sandboxed copy of deploy-release.sh with isolated temp paths and health poll settings.
	 *
	 * @param {{
	 *   healthAttempts?: number;
	 *   healthPollSeconds?: number;
	 *   localHealthDelaySeconds?: number;
	 *   publicHealthDelaySeconds?: number;
	 *   publicVerifyDelaySeconds?: number;
	 *   lockWaitSeconds?: number;
	 * }} [scriptOptions]
	 */
	function createSandboxScript(scriptOptions = {}) {
		const {
			healthAttempts = 3,
			healthPollSeconds = 0.05,
			localHealthDelaySeconds = 0,
			publicHealthDelaySeconds = 0,
			publicVerifyDelaySeconds = 0,
			lockWaitSeconds = 1800
		} = scriptOptions;
		const rewritten = rewriteSandboxScript({
			healthAttempts,
			healthPollSeconds,
			localHealthDelaySeconds,
			publicHealthDelaySeconds,
			publicVerifyDelaySeconds,
			lockWaitSeconds
		});
		const scriptPath = path.join(
			rootDir,
			`deploy-release-${healthAttempts}-${lockWaitSeconds}-${String(healthPollSeconds).replace('.', '_')}.sh`
		);
		fs.writeFileSync(scriptPath, rewritten, { mode: 0o755 });
		return scriptPath;
	}

	const defaultSandboxScript = createSandboxScript();

	/**
	 * Commits an update to origin and pushes it to the bare origin repository.
	 *
	 * @param {{ composeYaml?: string; version?: string }} changes
	 */
	function pushOriginCommit(changes = {}) {
		if (changes.composeYaml !== undefined) {
			fs.writeFileSync(path.join(originWorkDir, 'ops/farin/compose.yaml'), changes.composeYaml);
		}
		if (changes.version !== undefined) {
			fs.writeFileSync(path.join(originWorkDir, 'VERSION'), `${changes.version}\n`);
		}
		git(originWorkDir, ['add', '-A']);
		git(originWorkDir, ['commit', '-m', `Update ${changes.version ?? 'next'}`]);
		const sha = git(originWorkDir, ['rev-parse', 'HEAD']);
		git(originWorkDir, ['push', '--quiet', originBareDir, 'HEAD:refs/heads/main']);
		return sha;
	}

	/**
	 * @param {Record<string, string>} [extraEnv]
	 */
	function buildEnv(extraEnv = {}) {
		return {
			...process.env,
			PATH: `${binDir}:${process.env.PATH ?? ''}`,
			FARIN_TEST_STATE_DIR: stateDir,
			FARIN_TEST_MOCK_STATE: mockStateFile,
			...extraEnv
		};
	}

	/**
	 * @param {string} commit
	 */
	function manifestShaForCommit(commit) {
		return buildFarinReleaseManifest({ repoDir: originWorkDir, commit }).sha256;
	}

	/**
	 * @param {{
	 *   ref?: string;
	 *   sha: string;
	 *   manifestSha?: string;
	 *   manifestBundle?: string;
	 *   scriptPath?: string;
	 *   extraEnv?: Record<string, string>;
	 * }} params
	 */
	function runDeploy({
		ref = 'refs/heads/main',
		sha,
		manifestSha,
		manifestBundle = '{}',
		scriptPath = defaultSandboxScript,
		extraEnv = {}
	}) {
		let resolvedManifestSha = manifestSha;
		if (resolvedManifestSha === undefined) {
			try {
				resolvedManifestSha = manifestShaForCommit(sha);
			} catch {
				resolvedManifestSha = 'a'.repeat(64);
			}
		}
		return new Promise((resolve, reject) => {
			const child = spawn('bash', [scriptPath], {
				cwd: rootDir,
				env: buildEnv(extraEnv),
				stdio: ['pipe', 'pipe', 'pipe']
			});
			let stdout = '';
			let stderr = '';
			child.stdout.on('data', (chunk) => {
				stdout += chunk.toString();
			});
			child.stderr.on('data', (chunk) => {
				stderr += chunk.toString();
			});
			child.once('error', reject);
			child.stdin.end(`${ref}\n${sha}\n${resolvedManifestSha}\n${manifestBundle}\n`);
			child.once('close', (code, signal) => {
				resolve({ code, signal, stdout, stderr });
			});
		});
	}

	function readMockState() {
		return JSON.parse(fs.readFileSync(mockStateFile, 'utf8'));
	}

	/**
	 * @param {(state: Record<string, any>) => void} mutator
	 */
	function updateMockState(mutator) {
		const state = readMockState();
		mutator(state);
		fs.writeFileSync(mockStateFile, JSON.stringify(state, null, 2));
	}

	function readCheckoutHead() {
		if (!fs.existsSync(path.join(repoPath, '.git'))) {
			return null;
		}
		try {
			return git(repoPath, ['rev-parse', '--verify', 'HEAD']);
		} catch {
			return null;
		}
	}

	function readCheckoutVersion() {
		const versionFile = path.join(repoPath, 'VERSION');
		return fs.existsSync(versionFile) ? fs.readFileSync(versionFile, 'utf8').trim() : null;
	}

	function readStoredCommit() {
		const file = path.join(stateDir, 'last-successful-commit');
		return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : null;
	}

	/**
	 * @param {string} value
	 */
	function writeStoredCommit(value) {
		fs.mkdirSync(stateDir, { recursive: true });
		fs.writeFileSync(path.join(stateDir, 'last-successful-commit'), `${value}\n`);
	}

	function cleanup() {
		fs.rmSync(rootDir, { recursive: true, force: true });
	}

	return {
		rootDir,
		originWorkDir,
		originBareDir,
		repoPath,
		stateDir,
		lockFile,
		buildEnvFile,
		productionEnvFile,
		defaultSandboxScript,
		createSandboxScript,
		initialCommit,
		initialImageId,
		builtImageId,
		pushOriginCommit,
		manifestShaForCommit,
		buildEnv,
		runDeploy,
		readMockState,
		updateMockState,
		readCheckoutHead,
		readCheckoutVersion,
		readStoredCommit,
		writeStoredCommit,
		cleanup
	};
}

/**
 * Waits for a marker string to appear in a file.
 *
 * @param {string} filePath
 * @param {string} substring
 * @param {number} [timeoutMs]
 */
async function waitForMarker(filePath, substring, timeoutMs = 5000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (fs.existsSync(filePath)) {
			const content = fs.readFileSync(filePath, 'utf8');
			if (content.includes(substring)) {
				return content;
			}
		}
		await new Promise((resolve) => setTimeout(resolve, 15));
	}
	throw new Error(`Timed out waiting for marker "${substring}" in ${filePath}`);
}

test('deploy-release.sh passes bash -n, shellcheck, and locks immutable production paths, traps, lock wait, and docs', () => {
	assert.deepEqual(
		collectShellScripts(path.join(REPO_ROOT, 'ops/farin')),
		FARIN_SHELL_SCRIPTS,
		'Expected all five Farin shell scripts in ops/farin.'
	);
	execFileSync(REAL_BASH, ['-n', ...FARIN_SHELL_SCRIPT_PATHS], { stdio: 'pipe' });
	runShellcheckOrFail(FARIN_SHELL_SCRIPT_PATHS);
	const scriptSource = fs.readFileSync(DEPLOY_SCRIPT, 'utf8');
	assert.doesNotMatch(scriptSource, /FARIN_DEPLOY_/);
	assert.match(scriptSource, /readonly rollback_image_name='3fp-road-id:rollback'/);
	assert.match(scriptSource, /readonly lock_wait_seconds=1800/);
	assert.doesNotMatch(scriptSource, /readonly lock_wait_seconds=60\b/);
	assert.match(
		scriptSource,
		/-- \/app\/scripts\/publish-3fp-site\.mjs --env-file - --allow-missing-group/
	);
	assert.match(scriptSource, /rollback 'Failed to sync 3-feet-please site config' 1/);
	assert.match(scriptSource, /readonly local_health_attempts=10/);
	assert.match(scriptSource, /readonly public_health_attempts=12/);
	assert.match(scriptSource, /flock -w "\$lock_wait_seconds" 9/);
	assert.match(scriptSource, /http:\/\/127\.0\.0\.1:3000\/api\/health/);
	assert.match(scriptSource, /https:\/\/3fp\.org\/api\/health/);
	assert.match(scriptSource, /trap 'on_exit' EXIT/);
	assert.match(scriptSource, /trap ':' PIPE/);
	assert.match(scriptSource, /trap 'on_signal HUP 129' HUP/);
	assert.match(scriptSource, /trap 'on_signal INT 130' INT/);
	assert.match(scriptSource, /trap 'on_signal TERM 143' TERM/);

	const agentsDoc = fs.readFileSync(AGENTS_DOC, 'utf8');
	assert.ok(!agentsDoc.includes('Merge one pull request at a time'));
	assert.match(agentsDoc, /farin-production-deploy-\$\{\{ github\.run_id \}\}/);
	assert.match(agentsDoc, /lock_wait_seconds=1800/);
	assert.match(agentsDoc, /Deployed refs\/heads\/main at/);
	assert.match(agentsDoc, /--refresh-script/);
	assert.match(agentsDoc, /ancestor of `refs\/heads\/main`/);
	assert.match(agentsDoc, /\/usr\/local\/sbin\/deploy-3fp-release/);
	assert.match(agentsDoc, /\bshellcheck\b/);
	for (const relScript of FARIN_SHELL_SCRIPTS) {
		assert.ok(agentsDoc.includes(relScript), `Expected AGENTS.md to document ${relScript}.`);
	}

	const farinReadme = fs.readFileSync(FARIN_README, 'utf8');
	assert.match(farinReadme, /farin-production-deploy-\$\{\{ github\.run_id \}\}/);
	assert.match(farinReadme, /readonly lock_wait_seconds=1800/);
	assert.match(farinReadme, /Deployed refs\/heads\/main at/);
	assert.match(farinReadme, /--refresh-script/);
	assert.match(farinReadme, /--env-file -/);
	assert.match(farinReadme, /`3-feet-please` microsite synchronization/);
	assert.match(farinReadme, /ancestor of `FETCH_HEAD`/);
	assert.match(farinReadme, /\/usr\/local\/sbin\/deploy-3fp-release/);
	assert.match(farinReadme, /\bshellcheck\b/);
	for (const relScript of FARIN_SHELL_SCRIPTS) {
		assert.ok(
			farinReadme.includes(relScript),
			`Expected ops/farin/README.md to document ${relScript}.`
		);
	}

	const ciWorkflow = fs.readFileSync(CI_WORKFLOW, 'utf8');
	assert.match(ciWorkflow, /group:\s*farin-production-deploy-\$\{\{\s*github\.run_id\s*\}\}/);
	assert.match(ciWorkflow, /cancel-in-progress:\s*false/);
	assert.match(ciWorkflow, /timeout-minutes:\s*35/);
	assert.match(ciWorkflow, /ServerAliveCountMax=65/);
	assert.match(ciWorkflow, /Deployed refs\/heads\/main at/);
});

test('deploy-release.sh preserves ref allowlisting, git check-ref-format, and 40-hex SHA checks', async () => {
	const harness = createDeployHarness();
	try {
		git(harness.originWorkDir, ['tag', 'v1.0.0', harness.initialCommit]);
		git(harness.originWorkDir, ['tag', '-a', 'v2.0.0', harness.initialCommit, '-m', 'Release v2']);
		git(harness.originWorkDir, ['push', '--quiet', harness.originBareDir, '--tags']);

		const badRef = await harness.runDeploy({
			ref: 'refs/heads/feature',
			sha: harness.initialCommit
		});
		assert.equal(badRef.code, 2);
		assert.match(badRef.stderr, /Rejected deployment ref\./);

		const lightweightTag = await harness.runDeploy({
			ref: 'refs/tags/v1.0.0',
			sha: harness.initialCommit
		});
		assert.equal(lightweightTag.code, 2);
		assert.equal(lightweightTag.stderr, 'Rejected deployment ref.\n');

		const annotatedTag = await harness.runDeploy({
			ref: 'refs/tags/v2.0.0',
			sha: harness.initialCommit
		});
		assert.equal(annotatedTag.code, 2);
		assert.equal(annotatedTag.stderr, 'Rejected deployment ref.\n');

		const invalidFormatRef = await harness.runDeploy({
			ref: 'refs/tags/bad..tag',
			sha: harness.initialCommit
		});
		assert.notEqual(invalidFormatRef.code, 0);

		const badSha = await harness.runDeploy({ ref: 'refs/heads/main', sha: 'ABC123' });
		assert.equal(badSha.code, 2);
		assert.match(badSha.stderr, /Rejected deployment commit\./);
	} finally {
		harness.cleanup();
	}
});

test('successful fast-forward deploy pins 3fp-road-id:rollback before build and records commit', async () => {
	const harness = createDeployHarness();
	try {
		const targetCommit = harness.pushOriginCommit({ version: 'v2' });
		const result = await harness.runDeploy({ sha: targetCommit });

		assert.equal(result.code, 0, `unexpected stderr: ${result.stderr}`);
		assert.match(result.stdout, new RegExp(`Deployed refs/heads/main at ${targetCommit}\\.`));
		assert.equal(harness.readCheckoutHead(), targetCommit);
		assert.equal(harness.readStoredCommit(), targetCommit);

		const state = harness.readMockState();
		assert.equal(state.container.exists, true);
		assert.equal(state.container.image, harness.builtImageId);
		assert.equal(state.tags['3fp-road-id:farin'], harness.builtImageId);
		assert.equal(state.tags['3fp-road-id:rollback'], harness.initialImageId);
		assert.ok(
			state.calls.some(
				(call) =>
					call.bin === 'docker' &&
					call.args[0] === 'image' &&
					call.args[1] === 'tag' &&
					call.args[2] === harness.initialImageId &&
					call.args[3] === '3fp-road-id:rollback'
			)
		);
		const buildCall = state.calls.find(
			(call) =>
				call.bin === 'docker' &&
				call.args[0] === 'compose' &&
				call.args.includes('--profile') &&
				call.args.includes('candidate') &&
				call.args.includes('build') &&
				call.args.at(-1) === 'web-candidate'
		);
		assert.ok(buildCall, 'Expected docker compose --profile candidate build web-candidate call');
		assert.equal(buildCall.env?.GIT_COMMIT, targetCommit);
		assert.match(buildCall.env?.BUILD_CREATED ?? '', /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
		const candidateRmIdx = state.calls.findIndex(
			(call) =>
				call.bin === 'docker' &&
				call.args[0] === 'compose' &&
				call.args.includes('rm') &&
				call.args.includes('web-candidate')
		);
		const tagFarinIdx = state.calls.findIndex(
			(call) =>
				call.bin === 'docker' &&
				call.args[0] === 'image' &&
				call.args[1] === 'tag' &&
				call.args[2] === '3fp-road-id:candidate' &&
				call.args[3] === '3fp-road-id:farin'
		);
		const webUpIdx = state.calls.findIndex(
			(call) =>
				call.bin === 'docker' &&
				call.args[0] === 'compose' &&
				call.args.includes('up') &&
				call.args.at(-1) === 'web'
		);
		assert.ok(candidateRmIdx >= 0, 'Expected web-candidate teardown before cutover');
		assert.ok(tagFarinIdx > candidateRmIdx, 'Expected :candidate -> :farin retag after teardown');
		assert.ok(webUpIdx > tagFarinIdx, 'Expected 3fp-web cutover after :farin retag');
		assert.equal(state.candidateContainer.exists, false);
		assert.equal('3fp-road-id:candidate' in state.tags, false);
	} finally {
		harness.cleanup();
	}
});

test('deploy-release.sh deploys verified ancestor commits on main, checks out expected_commit instead of branch tip, and rolls back later failures to that ancestor', async () => {
	const harness = createDeployHarness();
	try {
		const c2 = harness.pushOriginCommit({ version: 'v2' });
		const c3 = harness.pushOriginCommit({ version: 'v3' });

		const c2Result = await harness.runDeploy({ sha: c2 });
		assert.equal(c2Result.code, 0, `unexpected stderr: ${c2Result.stderr}`);
		assert.match(c2Result.stdout, new RegExp(`Deployed refs/heads/main at ${c2}\\.`));
		assert.equal(harness.readCheckoutHead(), c2);
		assert.equal(harness.readCheckoutVersion(), 'v2');
		assert.equal(harness.readStoredCommit(), c2);

		// If deploying c3 fails health verification, rollback restores c2 (not c1 or floating tip).
		const c3ImageId = 'sha256:3333333333333333333333333333333333333333333333333333333333333333';
		harness.updateMockState((state) => {
			state.builtImageId = c3ImageId;
			state.upCount = 0;
			state.curlBehavior.failTargetCurl = true;
			state.curlBehavior.failRollbackCurl = false;
		});

		const c3Failed = await harness.runDeploy({ sha: c3 });
		assert.equal(c3Failed.code, 1);
		assert.equal(harness.readCheckoutHead(), c2);
		assert.equal(harness.readCheckoutVersion(), 'v2');
		assert.equal(harness.readStoredCommit(), c2);
		assert.equal(harness.readMockState().container.image, harness.builtImageId);
	} finally {
		harness.cleanup();
	}
});

test('deploy-release.sh rejects commits that are not ancestors of refs/heads/main before checking out files', async () => {
	const harness = createDeployHarness({ initialDeployed: false });
	try {
		git(harness.originWorkDir, ['checkout', '-qb', 'diverged', harness.initialCommit]);
		fs.writeFileSync(path.join(harness.originWorkDir, 'VERSION'), 'diverged-v1\n');
		git(harness.originWorkDir, ['add', 'VERSION']);
		git(harness.originWorkDir, ['commit', '-m', 'Diverged commit']);
		const divergedCommit = git(harness.originWorkDir, ['rev-parse', 'HEAD']);
		git(harness.originWorkDir, [
			'push',
			'--quiet',
			harness.originBareDir,
			'HEAD:refs/heads/diverged'
		]);
		git(harness.originWorkDir, ['checkout', '-q', 'main']);

		const unmerged = await harness.runDeploy({ sha: divergedCommit });
		assert.equal(unmerged.code, 1);
		assert.match(unmerged.stderr, /not an ancestor of refs\/heads\/main/);
		assert.equal(harness.readCheckoutVersion(), null);
		assert.equal(harness.readStoredCommit(), null);

		const unknownSha = await harness.runDeploy({ sha: 'f'.repeat(40) });
		assert.equal(unknownSha.code, 1);
		assert.match(unknownSha.stderr, /not an ancestor of refs\/heads\/main/);
		assert.equal(harness.readCheckoutVersion(), null);
		assert.equal(harness.readStoredCommit(), null);
	} finally {
		harness.cleanup();
	}
});

test('deploy-release.sh skips superseded and already-deployed commits on main with status 0 without rebuilding', async () => {
	const harness = createDeployHarness();
	try {
		const c2 = harness.pushOriginCommit({ version: 'v2' });
		const c3 = harness.pushOriginCommit({ version: 'v3' });

		const deployC3 = await harness.runDeploy({ sha: c3 });
		assert.equal(deployC3.code, 0, deployC3.stderr);
		assert.equal(harness.readStoredCommit(), c3);

		harness.updateMockState((state) => {
			state.calls = [];
		});

		const olderAncestor = await harness.runDeploy({ sha: c2 });
		assert.equal(olderAncestor.code, 0, olderAncestor.stderr);
		assert.equal(
			olderAncestor.stdout,
			`Skipping commit ${c2}; newer commit ${c3} is already deployed.\n`
		);
		assert.equal(harness.readCheckoutHead(), c3);
		assert.equal(harness.readStoredCommit(), c3);
		assert.equal(harness.readMockState().calls.length, 0);

		const sameCommit = await harness.runDeploy({ sha: c3 });
		assert.equal(sameCommit.code, 0, sameCommit.stderr);
		assert.equal(sameCommit.stdout, `Commit ${c3} is already deployed.\n`);
		assert.equal(harness.readMockState().calls.length, 0);
	} finally {
		harness.cleanup();
	}
});

test('deploy-release.sh enforces fast-forward checks against force-rewound main, diverged stored commits, and corrupted state', async () => {
	const harness = createDeployHarness();
	try {
		const c2 = harness.pushOriginCommit({ version: 'v2' });
		const c3 = harness.pushOriginCommit({ version: 'v3' });

		const deployC3 = await harness.runDeploy({ sha: c3 });
		assert.equal(deployC3.code, 0, deployC3.stderr);

		// Force-rewinding origin/main behind last-successful-commit fails fast-forward verification.
		git(harness.originWorkDir, [
			'push',
			'--quiet',
			'--force',
			harness.originBareDir,
			`${c2}:refs/heads/main`
		]);
		const rewoundMain = await harness.runDeploy({ sha: c2 });
		assert.equal(rewoundMain.code, 1);
		assert.match(rewoundMain.stderr, /New deployment is not a fast-forward/);
		assert.equal(harness.readStoredCommit(), c3);
		assert.equal(harness.readCheckoutHead(), c3);
		git(harness.originWorkDir, [
			'push',
			'--quiet',
			'--force',
			harness.originBareDir,
			`${c3}:refs/heads/main`
		]);

		// Diverged stored commit also fails fast-forward verification.
		git(harness.originWorkDir, ['checkout', '-qb', 'diverged', harness.initialCommit]);
		fs.writeFileSync(path.join(harness.originWorkDir, 'VERSION'), 'diverged-v1\n');
		git(harness.originWorkDir, ['add', 'VERSION']);
		git(harness.originWorkDir, ['commit', '-m', 'Diverged commit']);
		const divergedCommit = git(harness.originWorkDir, ['rev-parse', 'HEAD']);
		git(harness.originWorkDir, [
			'push',
			'--quiet',
			harness.originBareDir,
			'HEAD:refs/heads/diverged'
		]);
		git(harness.originWorkDir, ['checkout', '-q', 'main']);
		git(harness.repoPath, ['fetch', '--quiet', 'origin', 'refs/heads/diverged']);

		harness.writeStoredCommit(divergedCommit);
		const divergedMain = await harness.runDeploy({ sha: c3 });
		assert.equal(divergedMain.code, 1);
		assert.match(divergedMain.stderr, /New deployment is not a fast-forward/);

		// Corrupted state file fails closed.
		harness.writeStoredCommit('corrupted-sha');
		const corrupted = await harness.runDeploy({ sha: c3 });
		assert.equal(corrupted.code, 1);
		assert.match(corrupted.stderr, /Stored deployment commit is invalid/);
	} finally {
		harness.cleanup();
	}
});

test('deploy-release.sh waits on lock teardown before acquiring lock and exits 1 when lock timeout expires', async () => {
	const harness = createDeployHarness();
	try {
		const shortLockScript = harness.createSandboxScript({ lockWaitSeconds: 1 });
		const c2 = harness.pushOriginCommit({ version: 'v2' });
		const c3 = harness.pushOriginCommit({ version: 'v3' });

		// Hold lock briefly (~250ms) to simulate previous SSH session teardown.
		const briefHolder = spawn('flock', [harness.lockFile, 'sleep', '0.25'], { stdio: 'ignore' });
		const briefHolderClosed = new Promise((resolve) => briefHolder.once('close', resolve));
		await new Promise((resolve) => setTimeout(resolve, 60));

		const queuedResult = await harness.runDeploy({ sha: c2, scriptPath: shortLockScript });
		await briefHolderClosed;

		assert.equal(queuedResult.code, 0, queuedResult.stderr);
		assert.equal(harness.readStoredCommit(), c2);

		// Hold lock past the 1s timeout.
		const longHolder = spawn('flock', [harness.lockFile, 'sleep', '2'], { stdio: 'ignore' });
		const longHolderClosed = new Promise((resolve) => longHolder.once('close', resolve));
		await new Promise((resolve) => setTimeout(resolve, 60));
		try {
			const blocked = await harness.runDeploy({ sha: c3, scriptPath: shortLockScript });
			assert.equal(blocked.code, 1);
			assert.match(blocked.stderr, /A Farin 3fp deployment is already running\./);
			assert.equal(harness.readStoredCommit(), c2);
		} finally {
			longHolder.kill('SIGTERM');
			await longHolderClosed;
		}
	} finally {
		harness.cleanup();
	}
});

test('deploy-release.sh serializes concurrent four-commit bursts under lock_wait_seconds=1800 and converges to tip', async () => {
	const harness = createDeployHarness({
		dockerBehavior: {
			pauseDuringBuildMs: 60,
			resetUpCountOnBuild: true
		}
	});
	try {
		const c2 = harness.pushOriginCommit({ version: 'v2' });
		const c3 = harness.pushOriginCommit({ version: 'v3' });
		const c4 = harness.pushOriginCommit({ version: 'v4' });
		const c5 = harness.pushOriginCommit({ version: 'v5' });
		/** @type {Record<string, string>} */
		const imageByCommit = {
			[c2]: 'sha256:' + '2'.repeat(64),
			[c3]: 'sha256:' + '3'.repeat(64),
			[c4]: 'sha256:' + '4'.repeat(64),
			[c5]: 'sha256:' + '5'.repeat(64)
		};
		harness.updateMockState((state) => {
			state.dockerBehavior.imageByCommit = imageByCommit;
		});

		const results = await Promise.all([
			harness.runDeploy({ sha: c2 }),
			harness.runDeploy({ sha: c3 }),
			harness.runDeploy({ sha: c4 }),
			harness.runDeploy({ sha: c5 })
		]);

		for (const res of results) {
			assert.equal(res.code, 0, `Expected exit 0 across 4-commit burst, got stderr: ${res.stderr}`);
			assert.doesNotMatch(res.stderr, /A Farin 3fp deployment is already running\./);
		}
		assert.match(results[3].stdout, new RegExp(`Deployed refs/heads/main at ${c5}\\.`));
		for (const [idx, sha] of /** @type {const} */ ([
			[0, c2],
			[1, c3],
			[2, c4]
		])) {
			const out = results[idx].stdout;
			const deployedExact = out.includes(`Deployed refs/heads/main at ${sha}.`);
			const skippedSuperseded = out.includes(`Skipping commit ${sha}; newer commit `);
			assert.ok(
				deployedExact || skippedSuperseded,
				`Expected burst commit ${sha} to deploy or skip cleanly, got: ${out}`
			);
		}

		assert.equal(harness.readStoredCommit(), c5);
		assert.equal(harness.readCheckoutHead(), c5);
		assert.equal(harness.readCheckoutVersion(), 'v5');
		assert.equal(harness.readMockState().container.image, imageByCommit[c5]);
	} finally {
		harness.cleanup();
	}
});

test('deploy-release.sh converges to tip and skips queued older commits without rebuilding when tests finish out of order', async () => {
	const harness = createDeployHarness({
		dockerBehavior: {
			pauseDuringBuildMs: 120,
			resetUpCountOnBuild: true
		}
	});
	try {
		const c2 = harness.pushOriginCommit({ version: 'v2' });
		const c3 = harness.pushOriginCommit({ version: 'v3' });
		const c4 = harness.pushOriginCommit({ version: 'v4' });
		const c5 = harness.pushOriginCommit({ version: 'v5' });
		const c5Image = 'sha256:' + '5'.repeat(64);
		const markerFile = path.join(harness.rootDir, 'out-of-order-markers.log');

		harness.updateMockState((state) => {
			state.dockerBehavior.imageByCommit = {
				[c2]: 'sha256:' + '2'.repeat(64),
				[c3]: 'sha256:' + '3'.repeat(64),
				[c4]: 'sha256:' + '4'.repeat(64),
				[c5]: c5Image
			};
		});

		// Faster tip c5 acquires the Farin host lock first while slower older runs queue on flock.
		const tipPromise = harness.runDeploy({
			sha: c5,
			extraEnv: { FARIN_TEST_MARKER_FILE: markerFile }
		});
		await waitForMarker(markerFile, `build-started:${c5}`);

		const [r4, r2, r3, r5] = await Promise.all([
			harness.runDeploy({ sha: c4 }),
			harness.runDeploy({ sha: c2 }),
			harness.runDeploy({ sha: c3 }),
			tipPromise
		]);

		assert.equal(r5.code, 0, r5.stderr);
		assert.match(r5.stdout, new RegExp(`Deployed refs/heads/main at ${c5}\\.`));

		for (const [res, sha] of /** @type {const} */ ([
			[r4, c4],
			[r2, c2],
			[r3, c3]
		])) {
			assert.equal(res.code, 0, res.stderr);
			assert.equal(res.stdout, `Skipping commit ${sha}; newer commit ${c5} is already deployed.\n`);
		}

		const finalState = harness.readMockState();
		const buildCalls = finalState.calls.filter(
			(/** @type {{ bin: string; args: string[] }} */ call) =>
				call.bin === 'docker' && call.args[0] === 'compose' && call.args.includes('build')
		);
		assert.equal(buildCalls.length, 1, 'Expected only tip commit c5 to run docker compose build');
		assert.equal(harness.readStoredCommit(), c5);
		assert.equal(harness.readCheckoutHead(), c5);
		assert.equal(finalState.container.image, c5Image);
	} finally {
		harness.cleanup();
	}
});

test('deploy-release.sh preserves healthy intermediate commits on last-successful-commit when a later queued commit fails health checks', async () => {
	const harness = createDeployHarness({
		dockerBehavior: {
			pauseDuringBuildMs: 90,
			resetUpCountOnBuild: true
		}
	});
	try {
		const c2 = harness.pushOriginCommit({ version: 'v2-intermediate-1' });
		const c3 = harness.pushOriginCommit({ version: 'v3-intermediate-2' });
		const c4Broken = harness.pushOriginCommit({ version: 'v4-broken-tip' });

		const c2Image = 'sha256:' + '2'.repeat(64);
		const c3Image = 'sha256:' + '3'.repeat(64);
		const c4Image = 'sha256:' + '4'.repeat(64);
		const markerFile = path.join(harness.rootDir, 'intermediate-rollback-markers.log');

		harness.updateMockState((state) => {
			state.dockerBehavior.imageByCommit = {
				[c2]: c2Image,
				[c3]: c3Image,
				[c4Broken]: c4Image
			};
			state.curlBehavior.failForImages = [c4Image];
			state.curlBehavior.failRollbackCurl = false;
		});

		// Queue c2 -> c3 -> c4Broken across active flock handoffs.
		const p2 = harness.runDeploy({
			sha: c2,
			extraEnv: { FARIN_TEST_MARKER_FILE: markerFile }
		});
		await waitForMarker(markerFile, `build-started:${c2}`);

		const p3 = harness.runDeploy({
			sha: c3,
			extraEnv: { FARIN_TEST_MARKER_FILE: markerFile }
		});
		await waitForMarker(markerFile, `build-started:${c3}`);

		const p4 = harness.runDeploy({
			sha: c4Broken,
			extraEnv: { FARIN_TEST_MARKER_FILE: markerFile }
		});

		const [res2, res3, res4] = await Promise.all([p2, p3, p4]);

		assert.equal(res2.code, 0, res2.stderr);
		assert.match(res2.stdout, new RegExp(`Deployed refs/heads/main at ${c2}\\.`));
		assert.equal(res3.code, 0, res3.stderr);
		assert.match(res3.stdout, new RegExp(`Deployed refs/heads/main at ${c3}\\.`));

		assert.equal(res4.code, 1);
		assert.match(res4.stderr, /Deployment health check failed; restoring the previous image\./);
		assert.match(
			res4.stderr,
			/Rollback succeeded; restored container passed health verification\./
		);

		assert.equal(harness.readStoredCommit(), c3);
		assert.equal(harness.readCheckoutHead(), c3);
		assert.equal(harness.readCheckoutVersion(), 'v3-intermediate-2');

		const afterRollback = harness.readMockState();
		assert.equal(afterRollback.container.image, c3Image);
		assert.equal(afterRollback.tags['3fp-road-id:farin'], c3Image);
		assert.equal(afterRollback.tags['3fp-road-id:rollback'], c2Image);
		assert.equal(afterRollback.availableImages.includes(c4Image), false);
	} finally {
		harness.cleanup();
	}
});

test('deploy-release.sh retries transient local and public /api/health failures and rolls back on persistent failure', async () => {
	const harness = createDeployHarness({
		dockerBehavior: {
			failTargetExecCount: 2
		},
		curlBehavior: {
			failTargetCurlCount: 3
		}
	});
	try {
		const c2 = harness.pushOriginCommit({ version: 'v2' });
		const c3 = harness.pushOriginCommit({ version: 'v3' });

		// Transient cutover failures on both local and public /api/health recover within retry window.
		const recovered = await harness.runDeploy({ sha: c2 });
		assert.equal(recovered.code, 0, recovered.stderr);
		assert.match(recovered.stderr, /Local health check attempt 1\/10 failed; retrying/);
		assert.match(recovered.stderr, /Public health check attempt 3\/12 failed; retrying/);
		assert.equal(harness.readStoredCommit(), c2);
		assert.equal(harness.readCheckoutHead(), c2);

		const afterRecovered = harness.readMockState();
		assert.equal(afterRecovered.execHealthCount, 3);
		assert.equal(afterRecovered.curlCount, 4);

		// Persistent public /api/health failure exhausts 12 target retries, restores c2 + previous image, and verifies rollback health.
		const c3ImageId = 'sha256:3333333333333333333333333333333333333333333333333333333333333333';
		harness.updateMockState((state) => {
			state.builtImageId = c3ImageId;
			state.upCount = 0;
			state.execHealthCount = 0;
			state.curlCount = 0;
			state.dockerBehavior.failTargetExecCount = 0;
			state.curlBehavior.failTargetCurlCount = 20;
			state.curlBehavior.failRollbackCurl = false;
		});

		const publicFailed = await harness.runDeploy({ sha: c3 });
		assert.equal(publicFailed.code, 1);
		assert.match(
			publicFailed.stderr,
			/Deployment health check failed; restoring the previous image\./
		);
		assert.match(
			publicFailed.stderr,
			/Rollback succeeded; restored container passed health verification\./
		);
		assert.equal(harness.readStoredCommit(), c2);
		assert.equal(harness.readCheckoutHead(), c2);

		const afterPublicFailed = harness.readMockState();
		assert.equal(
			afterPublicFailed.targetCurlCount,
			12,
			'Expected 12 target public health attempts'
		);
		assert.equal(afterPublicFailed.curlCount, 13, 'Expected 12 target + 1 rollback curl check');
		assert.equal(afterPublicFailed.container.image, harness.builtImageId);

		// Persistent local /api/health failure exhausts 10 target attempts and rolls back before target curl probe.
		harness.updateMockState((state) => {
			state.builtImageId = c3ImageId;
			state.upCount = 0;
			state.execHealthCount = 0;
			state.curlCount = 0;
			state.targetCurlCount = 0;
			state.dockerBehavior.failTargetExecCount = 20;
			state.curlBehavior.failTargetCurlCount = 0;
		});

		const localFailed = await harness.runDeploy({ sha: c3 });
		assert.equal(localFailed.code, 1);
		assert.equal(harness.readStoredCommit(), c2);
		assert.equal(harness.readCheckoutHead(), c2);

		const afterLocalFailed = harness.readMockState();
		assert.equal(afterLocalFailed.targetExecHealthCount, 10, 'Expected 10 target local attempts');
		assert.equal(afterLocalFailed.targetCurlCount, 0, 'Target curl must not run when local fails');
		assert.equal(afterLocalFailed.execHealthCount, 11, 'Expected 10 target + 1 rollback exec');
		assert.equal(afterLocalFailed.curlCount, 1, 'Expected 1 post-rollback curl verification');
	} finally {
		harness.cleanup();
	}
});

test('broken target compose.yaml during cutover restores previous checkout and pinned image and verifies health', async () => {
	const harness = createDeployHarness();
	try {
		// Create broken compose.yaml in target commit so rollback compose up would fail unless checkout is restored first.
		const brokenCommit = harness.pushOriginCommit({
			version: 'v2-broken-compose',
			composeYaml: `${VALID_COMPOSE_YAML}\n# BROKEN_COMPOSE\n`
		});

		const result = await harness.runDeploy({ sha: brokenCommit });

		assert.equal(result.code, 1);
		assert.match(result.stderr, /Container cutover failed; restoring the previous image\./);
		assert.match(
			result.stderr,
			new RegExp(`Restored deployment checkout to ${harness.initialCommit}\\.`)
		);
		assert.match(
			result.stderr,
			/Rollback succeeded; restored container passed health verification\./
		);

		assert.equal(harness.readCheckoutHead(), harness.initialCommit);
		assert.equal(
			fs.readFileSync(path.join(harness.repoPath, 'ops/farin/compose.yaml'), 'utf8'),
			VALID_COMPOSE_YAML
		);
		assert.equal(harness.readStoredCommit(), harness.initialCommit);

		const state = harness.readMockState();
		assert.equal(state.upCount, 2);
		assert.equal(state.container.exists, true);
		assert.equal(state.container.image, harness.initialImageId);
		assert.equal(state.tags['3fp-road-id:farin'], harness.initialImageId);
		assert.equal('3fp-road-id:rollback' in state.tags, false);
		assert.equal(state.execHealthCount, 1);
		assert.equal(state.curlCount, 1);
	} finally {
		harness.cleanup();
	}
});

test('failed post-rollback recovery probes log failure clearly and still exit non-zero', async () => {
	const harness = createDeployHarness({
		dockerBehavior: {
			failTargetExecHealth: true
		},
		curlBehavior: {
			failRollbackCurl: true
		}
	});
	try {
		const targetCommit = harness.pushOriginCommit({ version: 'v2-bad-health' });
		const result = await harness.runDeploy({ sha: targetCommit });

		assert.equal(result.code, 1);
		assert.match(result.stderr, /Deployment health check failed; restoring the previous image\./);
		assert.match(
			result.stderr,
			/Rollback health verification failed; manual intervention is required\./
		);
		assert.equal(harness.readCheckoutHead(), harness.initialCommit);
		assert.equal(harness.readStoredCommit(), harness.initialCommit);

		const state = harness.readMockState();
		assert.equal(state.container.image, harness.initialImageId);
		assert.equal('3fp-road-id:rollback' in state.tags, false);
		assert.equal(state.execHealthCount, 11);
		assert.equal(state.curlCount, 12);
	} finally {
		harness.cleanup();
	}
});

test('failed initial deploy removes unverified 3fp-web container and exits 1', async () => {
	const harness = createDeployHarness({
		initialDeployed: false,
		dockerBehavior: {
			targetHealthSequence: ['unhealthy']
		}
	});
	try {
		const result = await harness.runDeploy({ sha: harness.initialCommit });

		assert.equal(result.code, 1);
		assert.match(
			result.stderr,
			/no previous image is available, removing unverified 3fp-web container\./
		);
		assert.equal(harness.readStoredCommit(), null);

		const state = harness.readMockState();
		assert.equal(state.container.exists, false);
		assert.equal(state.availableImages.includes(harness.builtImageId), false);
		assert.ok(
			state.calls.some(
				(call) =>
					call.bin === 'docker' &&
					call.args[0] === 'rm' &&
					call.args[1] === '-f' &&
					call.args[2] === '3fp-web'
			)
		);
	} finally {
		harness.cleanup();
	}
});

test('manual bootstrap without last-successful-commit skips git checkout while restoring previous image', async () => {
	const harness = createDeployHarness({
		initialDeployed: true,
		recordInitialStateFile: false,
		curlBehavior: {
			failTargetCurl: true,
			failRollbackCurl: false
		}
	});
	try {
		const targetCommit = harness.pushOriginCommit({ version: 'v2-bootstrap-fail' });
		const result = await harness.runDeploy({ sha: targetCommit });

		assert.equal(result.code, 1);
		assert.doesNotMatch(result.stderr, /Restored deployment checkout to/);
		assert.match(
			result.stderr,
			/Rollback succeeded; restored container passed health verification\./
		);
		assert.equal(harness.readStoredCommit(), null);

		const state = harness.readMockState();
		assert.equal(state.container.exists, true);
		assert.equal(state.container.image, harness.initialImageId);
		assert.equal('3fp-road-id:rollback' in state.tags, false);
	} finally {
		harness.cleanup();
	}
});

for (const signalName of /** @type {const} */ (['SIGTERM', 'SIGHUP'])) {
	test(`${signalName} with closed stdout/stderr pipes during health polling restores previous checkout and image without EPIPE`, async () => {
		const harness = createDeployHarness({
			dockerBehavior: {
				targetHealthSequence: ['starting', 'starting', 'starting', 'starting', 'starting'],
				rollbackHealthSequence: ['healthy']
			}
		});
		try {
			const targetCommit = harness.pushOriginCommit({ version: `v2-${signalName}` });
			const markerFile = path.join(harness.rootDir, 'markers.log');
			const slowPollScript = harness.createSandboxScript({
				healthAttempts: 20,
				healthPollSeconds: 2
			});
			const child = spawn('bash', [slowPollScript], {
				cwd: harness.rootDir,
				env: harness.buildEnv({
					FARIN_TEST_MARKER_FILE: markerFile
				}),
				stdio: ['pipe', 'pipe', 'pipe']
			});
			child.stdin.end(
				`refs/heads/main\n${targetCommit}\n${harness.manifestShaForCommit(targetCommit)}\n{}\n`
			);

			await waitForMarker(markerFile, 'inspect-health:1:starting');
			// Simulate dropped SSH session: close read ends of stdout and stderr before delivering SIGHUP/SIGTERM.
			child.stdout.destroy();
			child.stderr.destroy();
			child.kill(signalName);

			const exitResult = await new Promise((resolve, reject) => {
				child.once('error', reject);
				child.once('exit', (code, signal) => resolve({ code, signal }));
			});

			assert.equal(exitResult.signal, null);
			assert.equal(exitResult.code, signalName === 'SIGHUP' ? 129 : 143);
			assert.equal(harness.readCheckoutHead(), harness.initialCommit);
			assert.equal(harness.readStoredCommit(), harness.initialCommit);

			const state = harness.readMockState();
			assert.equal(state.upCount, 2);
			assert.equal(state.container.exists, true);
			assert.equal(state.container.image, harness.initialImageId);
			assert.equal('3fp-road-id:rollback' in state.tags, false);
			assert.equal(state.execHealthCount, 1);
			assert.equal(state.curlCount, 1);
		} finally {
			harness.cleanup();
		}
	});
}

test('pre-cutover build failure reverts only git checkout and leaves running container untouched', async () => {
	const harness = createDeployHarness({
		dockerBehavior: {
			failBuild: true
		}
	});
	try {
		const targetCommit = harness.pushOriginCommit({ version: 'v2-build-failure' });
		const result = await harness.runDeploy({ sha: targetCommit });

		assert.notEqual(result.code, 0);
		assert.match(result.stderr, /Deployment exited before cutover; reverting checkout\./);
		assert.equal(harness.readCheckoutHead(), harness.initialCommit);
		assert.equal(harness.readStoredCommit(), harness.initialCommit);

		const state = harness.readMockState();
		assert.equal(state.upCount, 0);
		assert.equal(state.container.exists, true);
		assert.equal(state.container.image, harness.initialImageId);
		assert.equal(state.tags['3fp-road-id:farin'], harness.initialImageId);
		assert.equal('3fp-road-id:rollback' in state.tags, false);
	} finally {
		harness.cleanup();
	}
});

test('pre-cutover SIGHUP during image build reverts only git checkout and removes temporary rollback tag', async () => {
	const harness = createDeployHarness({
		dockerBehavior: {
			pauseDuringBuildMs: 5000
		}
	});
	try {
		const targetCommit = harness.pushOriginCommit({ version: 'v2-build-interrupted' });
		const markerFile = path.join(harness.rootDir, 'build-markers.log');
		const child = spawn('bash', [harness.defaultSandboxScript], {
			cwd: harness.rootDir,
			detached: true,
			env: harness.buildEnv({
				FARIN_TEST_MARKER_FILE: markerFile
			}),
			stdio: ['pipe', 'pipe', 'pipe']
		});
		child.stdin.end(
			`refs/heads/main\n${targetCommit}\n${harness.manifestShaForCommit(targetCommit)}\n{}\n`
		);

		await waitForMarker(markerFile, 'build-started');
		child.stdout.destroy();
		child.stderr.destroy();
		if (child.pid) {
			process.kill(-child.pid, 'SIGHUP');
		}

		const exitResult = await new Promise((resolve, reject) => {
			child.once('error', reject);
			child.once('exit', (code, signal) => resolve({ code, signal }));
		});

		assert.equal(exitResult.signal, null);
		assert.equal(exitResult.code, 129);
		assert.equal(harness.readCheckoutHead(), harness.initialCommit);
		assert.equal(harness.readStoredCommit(), harness.initialCommit);

		const state = harness.readMockState();
		assert.equal(state.upCount, 0);
		assert.equal(state.container.exists, true);
		assert.equal(state.container.image, harness.initialImageId);
		assert.equal(state.tags['3fp-road-id:farin'], harness.initialImageId);
		assert.equal('3fp-road-id:rollback' in state.tags, false);
	} finally {
		harness.cleanup();
	}
});

for (const signalName of /** @type {const} */ (['SIGHUP', 'SIGTERM', 'SIGINT'])) {
	test(`${signalName} arriving right after mv updates last-successful-commit does not trigger rollback or skew state`, async () => {
		const harness = createDeployHarness({
			mvBehavior: {
				pauseAfterCommitRenameMs: 120,
				signalAfterCommitRename: signalName
			}
		});
		try {
			const v2Commit = harness.pushOriginCommit({ version: `v2-commit-boundary-${signalName}` });
			const markerFile = path.join(harness.rootDir, `commit-boundary-${signalName}.log`);
			const child = spawn('bash', [harness.defaultSandboxScript], {
				cwd: harness.rootDir,
				env: harness.buildEnv({
					FARIN_TEST_MARKER_FILE: markerFile
				}),
				stdio: ['pipe', 'pipe', 'pipe']
			});
			child.stdin.end(
				`refs/heads/main\n${v2Commit}\n${harness.manifestShaForCommit(v2Commit)}\n{}\n`
			);

			await waitForMarker(markerFile, 'commit-mv-renamed');
			// Simulate SSH pipe closure alongside HUP/TERM/INT right after mv advances last-successful-commit.
			child.stdout.destroy();
			child.stderr.destroy();
			child.kill(signalName);

			const exitResult = await new Promise((resolve, reject) => {
				child.once('error', reject);
				child.once('exit', (code, signal) => resolve({ code, signal }));
			});

			assert.equal(exitResult.signal, null);
			assert.equal(exitResult.code, 0);
			assert.equal(harness.readCheckoutHead(), v2Commit);
			assert.equal(harness.readStoredCommit(), v2Commit);

			const afterV2State = harness.readMockState();
			assert.equal(afterV2State.upCount, 1);
			assert.equal(afterV2State.container.exists, true);
			assert.equal(afterV2State.container.image, harness.builtImageId);
			assert.equal(afterV2State.tags['3fp-road-id:farin'], harness.builtImageId);
			assert.equal(afterV2State.tags['3fp-road-id:rollback'], harness.initialImageId);

			// Verify a subsequent failed deploy rolls back to v2 and restores v1 as 3fp-road-id:rollback.
			const v3BrokenCommit = harness.pushOriginCommit({ version: `v3-broken-after-${signalName}` });
			const v3ImageId = 'sha256:3333333333333333333333333333333333333333333333333333333333333333';
			harness.updateMockState((state) => {
				state.builtImageId = v3ImageId;
				state.upCount = 0;
				state.inspectHealthCount = 0;
				state.execHealthCount = 0;
				state.curlCount = 0;
				state.mvBehavior = {
					failCommit: false,
					writeDestAndFailCommit: false,
					signalAfterCommitRename: '',
					pauseAfterCommitRenameMs: 0
				};
				state.curlBehavior.failTargetCurl = true;
				state.curlBehavior.failRollbackCurl = false;
			});

			const v3Result = await harness.runDeploy({ sha: v3BrokenCommit });
			assert.equal(v3Result.code, 1);
			assert.equal(harness.readCheckoutHead(), v2Commit);
			assert.equal(harness.readStoredCommit(), v2Commit);
			const afterV3State = harness.readMockState();
			assert.equal(afterV3State.container.image, harness.builtImageId);
			assert.equal(afterV3State.tags['3fp-road-id:farin'], harness.builtImageId);
			assert.equal(afterV3State.tags['3fp-road-id:rollback'], harness.initialImageId);
			assert.equal(afterV3State.availableImages.includes(v3ImageId), false);
		} finally {
			harness.cleanup();
		}
	});
}

test('SIGHUP arriving as verify_health finishes before state commit rolls back cleanly and preserves previous state for later deploys', async () => {
	const harness = createDeployHarness({
		curlBehavior: {
			signalParentAfterTargetSuccess: 'SIGHUP'
		}
	});
	try {
		const v2Commit = harness.pushOriginCommit({ version: 'v2-interrupted-pre-commit' });
		const v2Result = await harness.runDeploy({ sha: v2Commit });

		assert.equal(v2Result.code, 129);
		assert.equal(harness.readCheckoutHead(), harness.initialCommit);
		assert.equal(harness.readStoredCommit(), harness.initialCommit);
		assert.equal(harness.readMockState().container.image, harness.initialImageId);

		// A later failed deploy must restore v1 (initialCommit), not the rolled-back v2 commit.
		const v3BrokenCommit = harness.pushOriginCommit({ version: 'v3-broken-after-pre-commit-hup' });
		harness.updateMockState((state) => {
			state.builtImageId =
				'sha256:3333333333333333333333333333333333333333333333333333333333333333';
			state.upCount = 0;
			state.inspectHealthCount = 0;
			state.execHealthCount = 0;
			state.curlCount = 0;
			state.curlBehavior.signalParentAfterTargetSuccess = '';
			state.curlBehavior.failTargetCurl = true;
			state.curlBehavior.failRollbackCurl = false;
		});

		const v3Result = await harness.runDeploy({ sha: v3BrokenCommit });
		assert.equal(v3Result.code, 1);
		assert.equal(harness.readCheckoutHead(), harness.initialCommit);
		assert.equal(harness.readStoredCommit(), harness.initialCommit);
		assert.equal(harness.readMockState().container.image, harness.initialImageId);
	} finally {
		harness.cleanup();
	}
});

test('SIGHUP arriving right after state_tmp is staged before mv rolls back image, checkout, and temp state file consistently', async () => {
	const harness = createDeployHarness({
		chmodBehavior: {
			signalAfterStagingStateTmp: 'SIGHUP'
		}
	});
	try {
		const v2Commit = harness.pushOriginCommit({ version: 'v2-interrupted-during-state-tmp' });
		const v2Result = await harness.runDeploy({ sha: v2Commit });

		assert.equal(v2Result.code, 129);
		assert.equal(harness.readCheckoutHead(), harness.initialCommit);
		assert.equal(harness.readStoredCommit(), harness.initialCommit);
		assert.deepEqual(fs.readdirSync(harness.stateDir), ['last-successful-commit']);
		const afterRollback = harness.readMockState();
		assert.equal(afterRollback.container.image, harness.initialImageId);
		assert.equal(afterRollback.tags['3fp-road-id:farin'], harness.initialImageId);
		assert.equal('3fp-road-id:rollback' in afterRollback.tags, false);
	} finally {
		harness.cleanup();
	}
});

test('rollback restores previous last-successful-commit and cleans up temp state file if state commit fails', async () => {
	const harness = createDeployHarness({
		mvBehavior: {
			writeDestAndFailCommit: true
		}
	});
	try {
		const v2Commit = harness.pushOriginCommit({ version: 'v2-state-commit-fail' });
		const v2Result = await harness.runDeploy({ sha: v2Commit });

		assert.equal(v2Result.code, 1);
		assert.match(
			v2Result.stderr,
			/Failed to record deployed commit state; restoring the previous image\./
		);
		assert.match(
			v2Result.stderr,
			new RegExp(`Restored deployment state file to ${harness.initialCommit}\\.`)
		);
		assert.equal(harness.readCheckoutHead(), harness.initialCommit);
		assert.equal(harness.readStoredCommit(), harness.initialCommit);
		assert.deepEqual(fs.readdirSync(harness.stateDir), ['last-successful-commit']);
		assert.equal(harness.readMockState().container.image, harness.initialImageId);

		// A later failed deploy still restores initialCommit rather than v2Commit.
		const v3BrokenCommit = harness.pushOriginCommit({ version: 'v3-broken-after-state-restore' });
		harness.updateMockState((state) => {
			state.builtImageId =
				'sha256:3333333333333333333333333333333333333333333333333333333333333333';
			state.upCount = 0;
			state.inspectHealthCount = 0;
			state.execHealthCount = 0;
			state.curlCount = 0;
			state.mvBehavior.writeDestAndFailCommit = false;
			state.curlBehavior.failTargetCurl = true;
			state.curlBehavior.failRollbackCurl = false;
		});

		const v3Result = await harness.runDeploy({ sha: v3BrokenCommit });
		assert.equal(v3Result.code, 1);
		assert.equal(harness.readCheckoutHead(), harness.initialCommit);
		assert.equal(harness.readStoredCommit(), harness.initialCommit);
		assert.equal(harness.readMockState().container.image, harness.initialImageId);
	} finally {
		harness.cleanup();
	}
});

test('rollback on initial deploy removes uncommitted last-successful-commit and temp state file if state commit fails', async () => {
	const harness = createDeployHarness({
		initialDeployed: false,
		mvBehavior: {
			writeDestAndFailCommit: true
		}
	});
	try {
		const result = await harness.runDeploy({ sha: harness.initialCommit });

		assert.equal(result.code, 1);
		assert.match(result.stderr, /Removed uncommitted deployment state file\./);
		assert.equal(harness.readStoredCommit(), null);
		assert.deepEqual(fs.readdirSync(harness.stateDir), []);
		assert.equal(harness.readMockState().container.exists, false);
	} finally {
		harness.cleanup();
	}
});

test('missing shellcheck on PATH prints explicit install instructions without ENOENT in check-farin.mjs and farinDeployRelease.test.js', () => {
	const tempBin = fs.mkdtempSync(path.join(os.tmpdir(), 'farin-no-shellcheck-'));
	try {
		fs.symlinkSync(REAL_BASH, path.join(tempBin, 'bash'));
		fs.symlinkSync(process.execPath, path.join(tempBin, 'node'));

		const { NODE_TEST_CONTEXT: _ignored, ...cleanEnv } = process.env;
		const noShellcheckEnv = { ...cleanEnv, PATH: tempBin };

		const checkFarinRun = spawnSync(process.execPath, [CHECK_FARIN_SCRIPT], {
			cwd: REPO_ROOT,
			env: noShellcheckEnv,
			encoding: 'utf8'
		});
		assert.notEqual(checkFarinRun.status, 0);
		assert.match(checkFarinRun.stderr, /brew install shellcheck/);
		assert.match(checkFarinRun.stderr, /apt-get/);
		assert.doesNotMatch(checkFarinRun.stderr, /ENOENT/);

		const releaseTestRun = spawnSync(
			process.execPath,
			[
				'--test',
				'--test-name-pattern',
				'deploy-release\\.sh passes bash -n, shellcheck',
				fileURLToPath(import.meta.url)
			],
			{
				cwd: REPO_ROOT,
				env: noShellcheckEnv,
				encoding: 'utf8'
			}
		);
		assert.notEqual(releaseTestRun.status, 0);
		const combinedOutput = `${releaseTestRun.stdout}\n${releaseTestRun.stderr}`;
		assert.match(combinedOutput, /brew install shellcheck/);
		assert.match(combinedOutput, /apt-get/);
		assert.doesNotMatch(combinedOutput, /ENOENT/);
	} finally {
		fs.rmSync(tempBin, { recursive: true, force: true });
	}
});

test('check-farin.mjs requires test-deployer.sh and checks nested subdirectory .sh scripts with bash -n and shellcheck', async () => {
	const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'farin-check-scripts-'));
	try {
		const fixtureFarinDir = path.join(fixtureRoot, 'ops/farin');
		fs.cpSync(path.join(REPO_ROOT, 'ops/farin'), fixtureFarinDir, { recursive: true });

		// Missing test-deployer.sh must fail.
		fs.rmSync(path.join(fixtureFarinDir, 'test-deployer.sh'));
		await assert.rejects(
			() =>
				runFarinChecks({
					repoRoot: fixtureRoot,
					farinDir: fixtureFarinDir,
					renderScriptPath: path.join(REPO_ROOT, 'ops/farin/supabase-auth/render.mjs'),
					quiet: true,
					skipDockerBuildx: true
				}),
			/Missing ops\/farin\/test-deployer\.sh\./
		);

		// Restore test-deployer.sh and add a nested subdirectory .sh failing bash -n.
		fs.copyFileSync(
			path.join(REPO_ROOT, 'ops/farin/test-deployer.sh'),
			path.join(fixtureFarinDir, 'test-deployer.sh')
		);
		const nestedDir = path.join(fixtureFarinDir, 'supabase-auth/hooks');
		fs.mkdirSync(nestedDir, { recursive: true });
		const nestedScript = path.join(nestedDir, 'broken.sh');
		fs.writeFileSync(nestedScript, '#!/usr/bin/env bash\nif [[ ; then\n', { mode: 0o755 });
		await assert.rejects(() =>
			runFarinChecks({
				repoRoot: fixtureRoot,
				farinDir: fixtureFarinDir,
				renderScriptPath: path.join(REPO_ROOT, 'ops/farin/supabase-auth/render.mjs'),
				quiet: true,
				skipDockerBuildx: true
			})
		);

		// Valid bash syntax in nested .sh that fails shellcheck (SC2086/SC2034) must also fail.
		fs.writeFileSync(nestedScript, '#!/usr/bin/env bash\nunused_var=1\necho $unquoted_var\n', {
			mode: 0o755
		});
		await assert.rejects(() =>
			runFarinChecks({
				repoRoot: fixtureRoot,
				farinDir: fixtureFarinDir,
				renderScriptPath: path.join(REPO_ROOT, 'ops/farin/supabase-auth/render.mjs'),
				quiet: true,
				skipDockerBuildx: true
			})
		);
	} finally {
		fs.rmSync(fixtureRoot, { recursive: true, force: true });
	}
});

test('check-farin.mjs validates Supabase Auth template generation, Compose schema, GOTRUE_MAILER_TEMPLATES_* parity, and healthcheck targets', async () => {
	const tempFixture = fs.mkdtempSync(path.join(os.tmpdir(), 'farin-auth-fixture-'));
	try {
		const validOverride = fs.readFileSync(
			path.join(REPO_ROOT, 'ops/farin/supabase-auth/docker-compose.override.yml'),
			'utf8'
		);

		// 1. Throwing render.mjs fails.
		const throwingRender = path.join(tempFixture, 'render-throw.mjs');
		fs.writeFileSync(throwingRender, "throw new Error('render boom');\n");
		await assert.rejects(() =>
			runFarinChecks({
				renderScriptPath: throwingRender,
				quiet: true,
				skipDockerBuildx: true
			})
		);

		// 2. Omitting a mapped template (e.g. recovery.html) fails parity check.
		const partialRender = path.join(tempFixture, 'render-partial.mjs');
		fs.writeFileSync(
			partialRender,
			[
				"import { mkdirSync, writeFileSync } from 'node:fs';",
				"import { join } from 'node:path';",
				'const out = process.argv[2];',
				'mkdirSync(out, { recursive: true });',
				"for (const f of ['sign-in', 'confirmation', 'invite', 'email-change', 'reauthentication']) {",
				"\twriteFileSync(join(out, `${f}.html`), '<!DOCTYPE html><html><body>ok</body></html>\\n');",
				'}'
			].join('\n')
		);
		await assert.rejects(
			() =>
				runFarinChecks({
					renderScriptPath: partialRender,
					quiet: true,
					skipDockerBuildx: true
				}),
			/Rendered Supabase Auth HTML filenames must match GOTRUE_MAILER_TEMPLATES_\* URLs/
		);

		// 3. Invalid Compose schema field fails docker compose config --quiet.
		const invalidSchemaOverride = path.join(tempFixture, 'invalid-schema.override.yml');
		fs.writeFileSync(
			invalidSchemaOverride,
			`${validOverride}\n  broken-extra:\n    unknown_compose_property: true\n`
		);
		await assert.rejects(() =>
			runFarinChecks({
				supabaseAuthOverridePath: invalidSchemaOverride,
				quiet: true,
				skipDockerBuildx: true
			})
		);

		// 4. Broken healthcheck target (non-existent HTML file or wrong port) fails.
		const brokenHealthTargetOverride = path.join(tempFixture, 'broken-health.override.yml');
		fs.writeFileSync(
			brokenHealthTargetOverride,
			validOverride.replace(
				'http://127.0.0.1:8080/sign-in.html',
				'http://127.0.0.1:8080/nonexistent.html'
			)
		);
		await assert.rejects(
			() =>
				runFarinChecks({
					supabaseAuthOverridePath: brokenHealthTargetOverride,
					quiet: true,
					skipDockerBuildx: true
				}),
			/healthcheck target nonexistent\.html is not rendered/
		);

		const brokenHealthPortOverride = path.join(tempFixture, 'broken-health-port.override.yml');
		fs.writeFileSync(
			brokenHealthPortOverride,
			validOverride.replace(
				'http://127.0.0.1:8080/sign-in.html',
				'http://127.0.0.1:9090/sign-in.html'
			)
		);
		await assert.rejects(
			() =>
				runFarinChecks({
					supabaseAuthOverridePath: brokenHealthPortOverride,
					quiet: true,
					skipDockerBuildx: true
				}),
			/healthcheck port must match --listen :8080/
		);

		// 5. Mutable image tag without @sha256 digest fails provenance check.
		const mutableImageOverride = path.join(tempFixture, 'mutable-image.override.yml');
		fs.writeFileSync(
			mutableImageOverride,
			validOverride.replace(/image:\s+caddy:[^\n]+/, 'image: farin-caddy-cloudflare:2.11.4')
		);
		await assert.rejects(
			() =>
				runFarinChecks({
					supabaseAuthOverridePath: mutableImageOverride,
					quiet: true,
					skipDockerBuildx: true
				}),
			/must pin an @sha256:<64-hex> image digest or declare a tracked build: Dockerfile/
		);

		// 6. build: Dockerfile with pinned # syntax= and FROM @sha256 passes; unpinned FROM fails.
		const pinnedBuildDir = path.join(tempFixture, 'pinned-build');
		fs.mkdirSync(pinnedBuildDir, { recursive: true });
		fs.writeFileSync(
			path.join(pinnedBuildDir, 'Dockerfile'),
			[
				'# syntax=docker/dockerfile:1.7@sha256:a57df69d0ea827fb7266491f2813635de6f17269be881f696fbfdf2d83dda33e',
				'FROM caddy:2.11.4-alpine@sha256:6aeddd44c3078b0f9a35206472a11420648a79c184603ef95957d0a20044cb2b',
				''
			].join('\n')
		);
		const pinnedBuildOverride = path.join(tempFixture, 'pinned-build.override.yml');
		fs.writeFileSync(
			pinnedBuildOverride,
			validOverride.replace(
				/image:\s+caddy:[^\n]+/,
				`build:\n      context: ${JSON.stringify(pinnedBuildDir)}\n      dockerfile: Dockerfile`
			)
		);
		await runFarinChecks({
			supabaseAuthOverridePath: pinnedBuildOverride,
			quiet: true,
			skipDockerBuildx: true
		});

		fs.writeFileSync(
			path.join(pinnedBuildDir, 'Dockerfile'),
			[
				'# syntax=docker/dockerfile:1.7@sha256:a57df69d0ea827fb7266491f2813635de6f17269be881f696fbfdf2d83dda33e',
				'FROM caddy:2.11.4-alpine',
				''
			].join('\n')
		);
		await assert.rejects(
			() =>
				runFarinChecks({
					supabaseAuthOverridePath: pinnedBuildOverride,
					quiet: true,
					skipDockerBuildx: true
				}),
			/Every FROM instruction in service "auth-email-templates" build Dockerfile must pin an @sha256:<64-hex> digest/
		);
	} finally {
		fs.rmSync(tempFixture, { recursive: true, force: true });
	}
});

test('check-farin.mjs lints non-Farin .sh scripts across the repository and workflow Bash/action guards', async () => {
	const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'farin-ci-guardrails-'));
	try {
		const fixtureFarinDir = path.join(fixtureRoot, 'ops/farin');
		fs.cpSync(path.join(REPO_ROOT, 'ops/farin'), fixtureFarinDir, { recursive: true });

		const runFixtureChecks = () =>
			runFarinChecks({
				repoRoot: fixtureRoot,
				farinDir: fixtureFarinDir,
				renderScriptPath: path.join(REPO_ROOT, 'ops/farin/supabase-auth/render.mjs'),
				quiet: true,
				skipDockerBuildx: true
			});

		// 1. Non-Farin .sh script failing bash -n and shellcheck must fail (filesystem fallback without .git).
		const extraScriptsDir = path.join(fixtureRoot, 'scripts');
		fs.mkdirSync(extraScriptsDir, { recursive: true });
		const extraScriptPath = path.join(extraScriptsDir, 'helper.sh');
		fs.writeFileSync(extraScriptPath, '#!/usr/bin/env bash\nif [[ ; then\n', { mode: 0o755 });
		await assert.rejects(runFixtureChecks);

		fs.writeFileSync(extraScriptPath, '#!/usr/bin/env bash\nunused_var=1\necho $unquoted_var\n', {
			mode: 0o755
		});
		await assert.rejects(runFixtureChecks);

		fs.writeFileSync(
			extraScriptPath,
			'#!/usr/bin/env bash\nset -euo pipefail\nprintf "%s\\n" "ok"\n',
			{ mode: 0o755 }
		);

		// 2. Valid workflow with quote-aware ${{ ... }} expressions, apostrophes in comments,
		//    pinned external/docker actions, local ./ action, and persist-credentials: false passes.
		const workflowsDir = path.join(fixtureRoot, '.github/workflows');
		fs.mkdirSync(workflowsDir, { recursive: true });
		const workflowPath = path.join(workflowsDir, 'sample.yml');
		const validWorkflow = [
			'name: Sample',
			'on:',
			'  pull_request:',
			'jobs:',
			'  check:',
			'    runs-on: ubuntu-latest',
			'    steps:',
			'      - uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803 # v6.1.0',
			'        with:',
			'          persist-credentials: false',
			'      - uses: ./.github/actions/local-helper',
			'      - uses: docker://alpine:3.20@sha256:6aeddd44c3078b0f9a35206472a11420648a79c184603ef95957d0a20044cb2b',
			'      - name: Quote-aware expressions',
			'        run: |',
			"          # Don't let apostrophes in comments break quote tracking",
			'          if [ "${{ github.ref }}" = "refs/heads/main" ]; then',
			"            printf '%s\\n' '${{ github.sha }}'",
			'          fi',
			'      - run: printf "%s\\n" ${{ github.actor }}',
			''
		].join('\n');
		fs.writeFileSync(workflowPath, validWorkflow);
		await runFixtureChecks();

		// 3. Broken Bash syntax in workflow run: fails bash -n.
		fs.writeFileSync(
			workflowPath,
			validWorkflow.replace(
				'      - run: printf "%s\\n" ${{ github.actor }}',
				'      - run: if [[ ; then'
			)
		);
		await assert.rejects(runFixtureChecks, /bash -n failed for \.github\/workflows\/sample\.yml/);

		// 4. ShellCheck violation in workflow run: fails shellcheck -s bash.
		fs.writeFileSync(
			workflowPath,
			validWorkflow.replace(
				'      - run: printf "%s\\n" ${{ github.actor }}',
				'      - name: Bad shellcheck\n        run: |\n          unused_var=1\n          echo $unquoted_var'
			)
		);
		await assert.rejects(
			runFixtureChecks,
			/shellcheck -s bash failed for \.github\/workflows\/sample\.yml/
		);

		// 5. Unclosed ${{ expression in workflow run: is rejected.
		fs.writeFileSync(
			workflowPath,
			validWorkflow.replace(
				'      - run: printf "%s\\n" ${{ github.actor }}',
				'      - run: echo "${{ github.actor"'
			)
		);
		await assert.rejects(runFixtureChecks, /Unclosed GitHub Actions expression/);

		// 6. Unpinned external action is rejected.
		fs.writeFileSync(
			workflowPath,
			validWorkflow.replace(
				'actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803',
				'actions/checkout@v6'
			)
		);
		await assert.rejects(
			runFixtureChecks,
			/external action "actions\/checkout@v6" must pin a 40-character hexadecimal commit SHA/
		);

		// 7. Unpinned docker:// action is rejected.
		fs.writeFileSync(
			workflowPath,
			validWorkflow.replace(
				'docker://alpine:3.20@sha256:6aeddd44c3078b0f9a35206472a11420648a79c184603ef95957d0a20044cb2b',
				'docker://alpine:3.20'
			)
		);
		await assert.rejects(
			runFixtureChecks,
			/docker:\/\/ action "docker:\/\/alpine:3\.20" must pin an @sha256:<64-hex> digest/
		);

		// 8. actions/checkout missing persist-credentials: false is rejected.
		fs.writeFileSync(
			workflowPath,
			validWorkflow.replace('        with:\n          persist-credentials: false\n', '')
		);
		await assert.rejects(
			runFixtureChecks,
			/actions\/checkout step must set "persist-credentials: false" under with:/
		);

		// 9. Tracked non-Farin .sh script in a git repo is discovered via git ls-files.
		fs.writeFileSync(workflowPath, validWorkflow);
		execFileSync('git', ['init', '-b', 'main'], { cwd: fixtureRoot, stdio: 'pipe' });
		execFileSync('git', ['config', 'user.email', 'test@example.com'], {
			cwd: fixtureRoot,
			stdio: 'pipe'
		});
		execFileSync('git', ['config', 'user.name', 'Test User'], {
			cwd: fixtureRoot,
			stdio: 'pipe'
		});
		fs.writeFileSync(extraScriptPath, '#!/usr/bin/env bash\necho $unquoted_tracked\n', {
			mode: 0o755
		});
		execFileSync('git', ['add', '.'], { cwd: fixtureRoot, stdio: 'pipe' });
		await assert.rejects(runFixtureChecks);

		// 10. Real repository discovery includes tracked .githooks/ POSIX hooks.
		const realRepoScripts = collectRepoShellScripts(REPO_ROOT);
		assert.ok(
			realRepoScripts.includes('.githooks/pre-commit'),
			'Expected collectRepoShellScripts(REPO_ROOT) to include .githooks/pre-commit'
		);
		assert.ok(
			realRepoScripts.includes('.githooks/pre-push'),
			'Expected collectRepoShellScripts(REPO_ROOT) to include .githooks/pre-push'
		);

		// 11. Tracked .githooks/ POSIX scripts are discovered (ignoring non-shell files) and
		//     validated with sh -n and shellcheck.
		fs.writeFileSync(
			extraScriptPath,
			'#!/usr/bin/env bash\nset -euo pipefail\nprintf "%s\\n" "ok"\n',
			{ mode: 0o755 }
		);
		const gitHooksDir = path.join(fixtureRoot, '.githooks');
		fs.mkdirSync(gitHooksDir, { recursive: true });
		const posixHookPath = path.join(gitHooksDir, 'pre-commit');
		const envShHookPath = path.join(gitHooksDir, 'pre-push');
		const hookReadmePath = path.join(gitHooksDir, 'README.md');
		fs.writeFileSync(hookReadmePath, '# Hooks\n');
		fs.writeFileSync(posixHookPath, '#!/bin/sh\nset -eu\nprintf "%s\\n" "ok"\n', { mode: 0o755 });
		fs.writeFileSync(envShHookPath, '#!/usr/bin/env sh\nset -eu\nprintf "%s\\n" "ok"\n', {
			mode: 0o755
		});
		execFileSync('git', ['add', '.'], { cwd: fixtureRoot, stdio: 'pipe' });

		const discoveredTracked = collectRepoShellScripts(fixtureRoot);
		assert.ok(discoveredTracked.includes('.githooks/pre-commit'));
		assert.ok(discoveredTracked.includes('.githooks/pre-push'));
		assert.equal(discoveredTracked.includes('.githooks/README.md'), false);
		await runFixtureChecks();

		// POSIX syntax error in #!/bin/sh hook fails sh -n.
		fs.writeFileSync(posixHookPath, '#!/bin/sh\nif [ ; then\n', { mode: 0o755 });
		await assert.rejects(runFixtureChecks);

		// ShellCheck violation in #!/bin/sh hook fails shellcheck.
		fs.writeFileSync(posixHookPath, '#!/bin/sh\nunused_var=1\necho $unquoted_posix\n', {
			mode: 0o755
		});
		await assert.rejects(runFixtureChecks);

		// Restore #!/bin/sh hook and verify #!/usr/bin/env sh syntax error also fails sh -n.
		fs.writeFileSync(posixHookPath, '#!/bin/sh\nset -eu\nprintf "%s\\n" "ok"\n', { mode: 0o755 });
		fs.writeFileSync(envShHookPath, '#!/usr/bin/env sh\nif ; then\n', { mode: 0o755 });
		await assert.rejects(runFixtureChecks);

		// Filesystem fallback (without .git) also discovers .githooks/ POSIX scripts and ignores non-shell files.
		fs.writeFileSync(envShHookPath, '#!/usr/bin/env sh\nset -eu\nprintf "%s\\n" "ok"\n', {
			mode: 0o755
		});
		fs.rmSync(path.join(fixtureRoot, '.git'), { recursive: true, force: true });
		const discoveredFs = collectRepoShellScripts(fixtureRoot);
		assert.ok(discoveredFs.includes('.githooks/pre-commit'));
		assert.ok(discoveredFs.includes('.githooks/pre-push'));
		assert.equal(discoveredFs.includes('.githooks/README.md'), false);
		await runFixtureChecks();
	} finally {
		fs.rmSync(fixtureRoot, { recursive: true, force: true });
	}
});

test('non-zero microsite sync exit rolls back prior image, rollback tag, git checkout, and last-successful-commit before state commit', async () => {
	const priorRollbackImageId =
		'sha256:0000000000000000000000000000000000000000000000000000000000000000';
	const harness = createDeployHarness({
		dockerBehavior: {
			failSync: true,
			syncExitCode: 1
		}
	});
	try {
		harness.updateMockState((state) => {
			state.availableImages.push(priorRollbackImageId);
			state.tags['3fp-road-id:rollback'] = priorRollbackImageId;
		});

		fs.mkdirSync(path.join(harness.originWorkDir, 'scripts'), { recursive: true });
		fs.writeFileSync(
			path.join(harness.originWorkDir, 'scripts/publish-3fp-site.mjs'),
			'// sync entrypoint\n'
		);
		fs.writeFileSync(
			harness.buildEnvFile,
			'PUBLIC_URL_BASE="https://3fp.org"\nPUBLIC_SUPABASE_URL="https://supabase.3fp.org"'
		);
		fs.writeFileSync(
			harness.productionEnvFile,
			'NODE_ENV=production\nexport SUPABASE_SERVICE_ROLE_KEY="role-secret" # prod\n'
		);

		const v2Commit = harness.pushOriginCommit({ version: 'v2-sync-fail' });
		const failedResult = await harness.runDeploy({ sha: v2Commit });

		assert.equal(failedResult.code, 1);
		assert.match(
			failedResult.stderr,
			/Failed to sync 3-feet-please site config; restoring the previous image\./
		);
		assert.match(
			failedResult.stderr,
			new RegExp(`Restored deployment checkout to ${harness.initialCommit}\\.`)
		);
		assert.match(
			failedResult.stderr,
			/Rollback succeeded; restored container passed health verification\./
		);
		assert.doesNotMatch(failedResult.stderr, /Warning: failed to sync/);

		assert.equal(harness.readCheckoutHead(), harness.initialCommit);
		assert.equal(harness.readCheckoutVersion(), 'v1');
		assert.equal(harness.readStoredCommit(), harness.initialCommit);

		const afterRollback = harness.readMockState();
		assert.equal(afterRollback.syncRunCount, 1);
		assert.equal(afterRollback.upCount, 2);
		assert.equal(afterRollback.container.exists, true);
		assert.equal(afterRollback.container.image, harness.initialImageId);
		assert.equal(afterRollback.tags['3fp-road-id:farin'], harness.initialImageId);
		assert.equal(afterRollback.tags['3fp-road-id:rollback'], priorRollbackImageId);
		assert.equal(afterRollback.availableImages.includes(harness.builtImageId), false);

		const syncCall = afterRollback.calls.find(
			(call) => call.bin === 'docker' && call.args[0] === 'run'
		);
		assert.ok(syncCall, 'Expected docker run call for microsite sync');
		assert.ok(syncCall.args.includes('-i'));
		assert.ok(syncCall.args.includes('--env-file'));
		assert.ok(syncCall.args.includes('-'));
		assert.equal(
			syncCall.stdin,
			[
				'PUBLIC_URL_BASE="https://3fp.org"',
				'PUBLIC_SUPABASE_URL="https://supabase.3fp.org"',
				'NODE_ENV=production',
				'export SUPABASE_SERVICE_ROLE_KEY="role-secret" # prod',
				''
			].join('\n')
		);

		// Retrying the same commit once sync recovers must NOT skip; it deploys and records v2Commit.
		harness.updateMockState((state) => {
			state.upCount = 0;
			state.dockerBehavior.failSync = false;
		});

		const retryResult = await harness.runDeploy({ sha: v2Commit });
		assert.equal(retryResult.code, 0, retryResult.stderr);
		assert.equal(harness.readCheckoutHead(), v2Commit);
		assert.equal(harness.readStoredCommit(), v2Commit);
		assert.equal(harness.readMockState().container.image, harness.builtImageId);
	} finally {
		harness.cleanup();
	}
});

test('empty quoted SUPABASE_SERVICE_ROLE_KEY skips microsite sync container and initial-deploy sync failure removes unverified container', async () => {
	const harness = createDeployHarness({
		initialDeployed: false,
		dockerBehavior: {
			failSync: true
		}
	});
	try {
		fs.mkdirSync(path.join(harness.originWorkDir, 'scripts'), { recursive: true });
		fs.writeFileSync(
			path.join(harness.originWorkDir, 'scripts/publish-3fp-site.mjs'),
			'// sync entrypoint\n'
		);
		const v2Commit = harness.pushOriginCommit({ version: 'v2-initial-sync' });

		// Empty quoted values ("" and '') skip sync even when failSync is true.
		fs.writeFileSync(
			harness.productionEnvFile,
			'NODE_ENV=production\nexport SUPABASE_SERVICE_ROLE_KEY=""\n'
		);
		const skippedDoubleQuote = await harness.runDeploy({ sha: harness.initialCommit });
		assert.equal(skippedDoubleQuote.code, 0, skippedDoubleQuote.stderr);
		assert.equal(harness.readMockState().syncRunCount, 0);

		fs.writeFileSync(
			harness.productionEnvFile,
			"NODE_ENV=production\nSUPABASE_SERVICE_ROLE_KEY='' # empty\n"
		);
		const skippedSingleQuote = await harness.runDeploy({ sha: v2Commit });
		assert.equal(skippedSingleQuote.code, 0, skippedSingleQuote.stderr);
		assert.equal(harness.readMockState().syncRunCount, 0);
	} finally {
		harness.cleanup();
	}

	const initialFailHarness = createDeployHarness({
		initialDeployed: false,
		dockerBehavior: {
			failSync: true
		}
	});
	try {
		fs.mkdirSync(path.join(initialFailHarness.originWorkDir, 'scripts'), { recursive: true });
		fs.writeFileSync(
			path.join(initialFailHarness.originWorkDir, 'scripts/publish-3fp-site.mjs'),
			'// sync entrypoint\n'
		);
		fs.writeFileSync(
			initialFailHarness.productionEnvFile,
			"NODE_ENV=production\nexport SUPABASE_SERVICE_ROLE_KEY='non-empty-secret'\n"
		);
		const v2Commit = initialFailHarness.pushOriginCommit({ version: 'v2-initial-sync-fail' });

		const failedInitial = await initialFailHarness.runDeploy({ sha: v2Commit });
		assert.equal(failedInitial.code, 1);
		assert.match(
			failedInitial.stderr,
			/Failed to sync 3-feet-please site config; no previous image is available, removing unverified 3fp-web container\./
		);
		assert.equal(initialFailHarness.readStoredCommit(), null);
		assert.equal(initialFailHarness.readMockState().container.exists, false);
	} finally {
		initialFailHarness.cleanup();
	}
});

test('deploy-release.sh migrates legacy TURNSTILE_* keys to production.env with mode 0600, preserves non-empty production values, and computes PUBLIC_ENV_SHA256 from PUBLIC_* lines only', async () => {
	const harness = createDeployHarness();
	try {
		fs.writeFileSync(
			harness.buildEnvFile,
			[
				'PUBLIC_URL_BASE=https://3fp.org',
				'PUBLIC_TURNSTILE_SITE_KEY=1x00000000000000000000AA',
				'TURNSTILE_ENABLED=true',
				'TURNSTILE_SECRET_KEY=canary-turnstile-secret-from-build-env',
				''
			].join('\n'),
			{ mode: 0o600 }
		);
		fs.writeFileSync(harness.productionEnvFile, 'NODE_ENV=production\n', { mode: 0o600 });

		const v2Commit = harness.pushOriginCommit({ version: 'v2-turnstile-migrate' });
		const firstDeploy = await harness.runDeploy({ sha: v2Commit });
		assert.equal(firstDeploy.code, 0, firstDeploy.stderr);

		const migratedBuildEnv = fs.readFileSync(harness.buildEnvFile, 'utf8');
		const migratedProdEnv = fs.readFileSync(harness.productionEnvFile, 'utf8');
		assert.equal(migratedBuildEnv.includes('TURNSTILE_ENABLED'), false);
		assert.equal(migratedBuildEnv.includes('TURNSTILE_SECRET_KEY'), false);
		assert.equal(migratedBuildEnv.includes('PUBLIC_URL_BASE=https://3fp.org'), true);
		assert.equal(migratedProdEnv.includes('TURNSTILE_ENABLED=true'), true);
		assert.equal(
			migratedProdEnv.includes('TURNSTILE_SECRET_KEY=canary-turnstile-secret-from-build-env'),
			true
		);
		assert.equal(fs.statSync(harness.buildEnvFile).mode & 0o777, 0o600);
		assert.equal(fs.statSync(harness.productionEnvFile).mode & 0o777, 0o600);

		const firstBuildCall = harness
			.readMockState()
			.calls.find(
				(/** @type {any} */ call) =>
					call.bin === 'docker' &&
					Array.isArray(call.args) &&
					call.args.includes('compose') &&
					call.args.includes('build')
			);
		assert.ok(firstBuildCall, 'Expected docker compose build call');
		const firstPublicSha = firstBuildCall.env?.PUBLIC_ENV_SHA256;
		assert.match(
			String(firstPublicSha || ''),
			/^[0-9a-f]{64}$/,
			'Expected 64-hex PUBLIC_ENV_SHA256 build arg'
		);

		// Re-introducing TURNSTILE_* in build.env with different values must NOT overwrite non-empty production.env entries,
		// and non-PUBLIC lines must NOT change PUBLIC_ENV_SHA256.
		fs.writeFileSync(
			harness.buildEnvFile,
			[
				'PUBLIC_URL_BASE=https://3fp.org',
				'PUBLIC_TURNSTILE_SITE_KEY=1x00000000000000000000AA',
				'TURNSTILE_ENABLED=false',
				'TURNSTILE_SECRET_KEY=should-not-overwrite-existing-prod-secret',
				'UNRELATED_NON_PUBLIC_NOTE=ignored-in-digest',
				''
			].join('\n'),
			{ mode: 0o600 }
		);
		const v3Commit = harness.pushOriginCommit({ version: 'v3-preserve-prod-turnstile' });
		const secondDeploy = await harness.runDeploy({ sha: v3Commit });
		assert.equal(secondDeploy.code, 0, secondDeploy.stderr);

		const prodAfterSecond = fs.readFileSync(harness.productionEnvFile, 'utf8');
		const buildAfterSecond = fs.readFileSync(harness.buildEnvFile, 'utf8');
		assert.equal(buildAfterSecond.includes('TURNSTILE_ENABLED'), false);
		assert.equal(buildAfterSecond.includes('TURNSTILE_SECRET_KEY'), false);
		assert.equal(prodAfterSecond.includes('TURNSTILE_ENABLED=true'), true);
		assert.equal(
			prodAfterSecond.includes('TURNSTILE_SECRET_KEY=canary-turnstile-secret-from-build-env'),
			true
		);
		assert.equal(prodAfterSecond.includes('should-not-overwrite-existing-prod-secret'), false);

		const buildCallsAfterSecond = harness
			.readMockState()
			.calls.filter(
				(/** @type {any} */ call) =>
					call.bin === 'docker' &&
					Array.isArray(call.args) &&
					call.args.includes('compose') &&
					call.args.includes('build')
			);
		const secondPublicSha = buildCallsAfterSecond.at(-1)?.env?.PUBLIC_ENV_SHA256;
		assert.equal(
			secondPublicSha,
			firstPublicSha,
			'Expected PUBLIC_ENV_SHA256 to remain identical when only non-PUBLIC lines change'
		);

		// Editing a PUBLIC_* value in build.env MUST change PUBLIC_ENV_SHA256.
		fs.writeFileSync(
			harness.buildEnvFile,
			[
				'PUBLIC_URL_BASE=https://3fp.org',
				'PUBLIC_TURNSTILE_SITE_KEY=2x00000000000000000000AB',
				''
			].join('\n'),
			{ mode: 0o600 }
		);
		const v4Commit = harness.pushOriginCommit({ version: 'v4-public-env-changed' });
		const thirdDeploy = await harness.runDeploy({ sha: v4Commit });
		assert.equal(thirdDeploy.code, 0, thirdDeploy.stderr);

		const buildCallsAfterThird = harness
			.readMockState()
			.calls.filter(
				(/** @type {any} */ call) =>
					call.bin === 'docker' &&
					Array.isArray(call.args) &&
					call.args.includes('compose') &&
					call.args.includes('build')
			);
		const thirdPublicSha = buildCallsAfterThird.at(-1)?.env?.PUBLIC_ENV_SHA256;
		assert.match(String(thirdPublicSha || ''), /^[0-9a-f]{64}$/);
		assert.notEqual(
			thirdPublicSha,
			firstPublicSha,
			'Expected editing a PUBLIC_* value in build.env to invalidate PUBLIC_ENV_SHA256'
		);
	} finally {
		harness.cleanup();
	}
});

test('Stage 1 candidate health or header/ingress regression aborts before cutover, cleans up web-candidate, and leaves 3fp-web untouched', async () => {
	for (const failureMode of ['unhealthy', 'headers', 'ingress', 'missing-ip']) {
		const harness = createDeployHarness({
			dockerBehavior: {
				candidateIp: failureMode === 'missing-ip' ? '' : '172.18.0.42',
				candidateHealthSequence: failureMode === 'unhealthy' ? ['unhealthy'] : ['healthy']
			},
			verifyBehavior: {
				failStage1Headers: failureMode === 'headers',
				failStage1Ingress: failureMode === 'ingress'
			}
		});
		try {
			fs.mkdirSync(path.join(harness.originWorkDir, 'scripts'), { recursive: true });
			fs.writeFileSync(
				path.join(harness.originWorkDir, 'scripts/publish-3fp-site.mjs'),
				'// sync entrypoint\n'
			);
			fs.writeFileSync(
				harness.productionEnvFile,
				"NODE_ENV=production\nSUPABASE_SERVICE_ROLE_KEY='non-empty'\n"
			);
			const v2Commit = harness.pushOriginCommit({ version: `v2-stage1-${failureMode}` });
			const result = await harness.runDeploy({ sha: v2Commit });

			assert.equal(result.code, 1, `Expected Stage 1 ${failureMode} failure to exit 1`);
			if (failureMode === 'unhealthy') {
				assert.match(
					result.stderr,
					/Candidate container health check failed; aborting before cutover\./
				);
			} else {
				assert.match(
					result.stderr,
					/Candidate route and ingress verification failed; aborting before cutover\./
				);
			}
			assert.equal(harness.readStoredCommit(), harness.initialCommit);
			assert.equal(harness.readCheckoutHead(), harness.initialCommit);

			const state = harness.readMockState();
			assert.equal(
				state.upCount,
				0,
				'3fp-web must not be recreated when candidate pre-verification fails'
			);
			assert.equal(
				state.candidateContainer.exists,
				false,
				'web-candidate must be removed on abort'
			);
			assert.equal(
				'3fp-road-id:candidate' in state.tags,
				false,
				'candidate image tag must be removed on abort'
			);
			assert.equal(
				state.availableImages.includes(harness.builtImageId),
				false,
				'unverified candidate image must be deleted on abort'
			);
			assert.equal(state.syncRunCount, 0, 'Microsite sync must not run when Stage 1 fails');
			assert.equal(state.container.image, harness.initialImageId);
			assert.equal(state.tags['3fp-road-id:farin'], harness.initialImageId);
			assert.equal(state.stage2HeadersCount, 0, 'Stage 2 must not run when Stage 1 fails');
			assert.equal(state.stage2IngressCount, 0, 'Stage 2 must not run when Stage 1 fails');
			if (failureMode !== 'missing-ip' && failureMode !== 'unhealthy') {
				const stage1HeaderCall = state.calls.find(
					(call) => call.bin === 'verify-host-headers' && call.args.includes('--connect-url')
				);
				assert.ok(stage1HeaderCall, 'Expected Stage 1 verify-host-headers call');
				assert.ok(stage1HeaderCall.args.includes('http://172.18.0.42:3000'));
				assert.ok(stage1HeaderCall.args.includes('3fp.org,www.3fp.org'));
				assert.ok(stage1HeaderCall.args.includes('https'));
			}
			if (failureMode === 'ingress') {
				const stage1IngressCall = state.calls.find(
					(call) => call.bin === 'verify-farin-ingress' && call.args.includes('--connect-url')
				);
				assert.ok(stage1IngressCall, 'Expected Stage 1 verify-farin-ingress call');
				assert.ok(stage1IngressCall.args.includes('--check-container'));
				assert.ok(stage1IngressCall.args.includes('farin-candidate-001'));
				assert.ok(stage1IngressCall.args.includes('--skip-header-matrix'));
				assert.ok(!stage1IngressCall.args.includes('--verify-rate-limit'));
			}
		} finally {
			harness.cleanup();
		}
	}
});

test('Stage 2 public failure leaves 3fp-web running without advancing state and retry preserves committed rollback lineage', async () => {
	const harness = createDeployHarness({
		verifyBehavior: {
			failStage2Ingress: true
		}
	});
	try {
		const v2Commit = harness.pushOriginCommit({ version: 'v2-stage2-fail' });
		const firstAttempt = await harness.runDeploy({ sha: v2Commit });

		assert.equal(firstAttempt.code, 1);
		assert.match(
			firstAttempt.stderr,
			/Public Farin ingress verification failed after 5 attempts\. Leaving 3fp-web running without rollback or advancing last-successful-commit/
		);
		assert.equal(harness.readStoredCommit(), harness.initialCommit);

		const afterFail = harness.readMockState();
		assert.equal(afterFail.container.image, harness.builtImageId);
		assert.equal(afterFail.tags['3fp-road-id:farin'], harness.builtImageId);
		assert.equal(afterFail.tags['3fp-road-id:rollback'], harness.initialImageId);
		assert.equal(afterFail.stage2IngressCount, 5);

		// Retry after external proxy fix with a new build digest: must keep initialImageId on 3fp-road-id:rollback.
		const retryImageId = 'sha256:3333333333333333333333333333333333333333333333333333333333333333';
		harness.updateMockState((state) => {
			state.builtImageId = retryImageId;
			state.verifyBehavior.failStage2Ingress = false;
			state.stage2HeadersCount = 0;
			state.stage2IngressCount = 0;
		});

		const retryAttempt = await harness.runDeploy({ sha: v2Commit });
		assert.equal(retryAttempt.code, 0, retryAttempt.stderr);
		assert.match(retryAttempt.stdout, new RegExp(`Deployed refs/heads/main at ${v2Commit}\\.`));
		assert.equal(harness.readStoredCommit(), v2Commit);

		const afterRetry = harness.readMockState();
		assert.equal(afterRetry.container.image, retryImageId);
		assert.equal(afterRetry.tags['3fp-road-id:farin'], retryImageId);
		assert.equal(
			afterRetry.tags['3fp-road-id:rollback'],
			harness.initialImageId,
			'Retry after Stage 2 failure must keep committed image on 3fp-road-id:rollback'
		);
		const stage2IngressCall = afterRetry.calls.find(
			(call) => call.bin === 'verify-farin-ingress' && call.args.includes('--origin-ip')
		);
		assert.ok(stage2IngressCall, 'Expected Stage 2 verify-farin-ingress call');
		assert.ok(stage2IngressCall.args.includes('https://3fp.org'));
		assert.ok(stage2IngressCall.args.includes('https://www.3fp.org'));
		assert.ok(stage2IngressCall.args.includes('45.142.194.24'));
		assert.ok(stage2IngressCall.args.includes('--skip-header-matrix'));
		assert.ok(!stage2IngressCall.args.includes('--verify-rate-limit'));
	} finally {
		harness.cleanup();
	}
});

test('Retry after Stage 2 failure aborts Stage 1 regressions on web-candidate without touching 3fp-web and rolls back post-cutover failures to committed 3fp-road-id:rollback', async () => {
	const harness = createDeployHarness({
		verifyBehavior: {
			failStage2Headers: true
		}
	});
	try {
		const v2Commit = harness.pushOriginCommit({ version: 'v2-stage2-fail' });
		const firstAttempt = await harness.runDeploy({ sha: v2Commit });
		assert.equal(firstAttempt.code, 1);
		assert.equal(harness.readStoredCommit(), harness.initialCommit);
		assert.equal(harness.readMockState().container.image, harness.builtImageId);
		assert.equal(harness.readMockState().tags['3fp-road-id:rollback'], harness.initialImageId);

		// A follow-up commit v3 regresses in Stage 1: aborts on web-candidate without touching 3fp-web and keeps initialImageId on :rollback.
		const v3Commit = harness.pushOriginCommit({ version: 'v3-stage1-regression' });
		const v3ImageId = 'sha256:4444444444444444444444444444444444444444444444444444444444444444';
		harness.updateMockState((state) => {
			state.builtImageId = v3ImageId;
			state.verifyBehavior.failStage2Headers = false;
			state.verifyBehavior.failStage1Headers = true;
		});

		const v3Attempt = await harness.runDeploy({ sha: v3Commit });
		assert.equal(v3Attempt.code, 1);
		assert.equal(harness.readStoredCommit(), harness.initialCommit);
		assert.equal(harness.readCheckoutHead(), harness.initialCommit);
		const afterCandidateAbort = harness.readMockState();
		assert.equal(afterCandidateAbort.container.image, harness.builtImageId);
		assert.equal(afterCandidateAbort.tags['3fp-road-id:rollback'], harness.initialImageId);
		assert.equal(afterCandidateAbort.candidateContainer.exists, false);

		// If v3 passes Stage 1 but fails post-cutover health check, rollback must restore committed initialImageId (not v2's unpromoted build).
		harness.updateMockState((state) => {
			state.builtImageId = v3ImageId;
			state.verifyBehavior.failStage1Headers = false;
			state.dockerBehavior.failTargetExecHealth = true;
		});
		const v3CutoverFail = await harness.runDeploy({ sha: v3Commit });
		assert.equal(v3CutoverFail.code, 1);
		assert.equal(harness.readStoredCommit(), harness.initialCommit);
		assert.equal(harness.readCheckoutHead(), harness.initialCommit);
		const afterRollback = harness.readMockState();
		assert.equal(afterRollback.container.image, harness.initialImageId);
		assert.equal(afterRollback.tags['3fp-road-id:farin'], harness.initialImageId);
		assert.equal(afterRollback.tags['3fp-road-id:rollback'], harness.initialImageId);
	} finally {
		harness.cleanup();
	}
});

test('SIGTERM during Stage 2 retry sleep interrupts health_sleep_pid and rolls back cleanly', async () => {
	const harness = createDeployHarness({
		verifyBehavior: {
			failStage2Headers: true
		}
	});
	try {
		const slowStage2Script = harness.createSandboxScript({
			publicVerifyDelaySeconds: 10
		});
		fs.writeFileSync(
			path.join(harness.originWorkDir, 'ops/farin/deploy-release.sh'),
			fs.readFileSync(slowStage2Script, 'utf8'),
			{ mode: 0o755 }
		);
		const v2Commit = harness.pushOriginCommit({ version: 'v2-stage2-signal' });
		const markerFile = path.join(harness.rootDir, 'stage2-marker.log');

		const child = spawn('bash', [slowStage2Script], {
			cwd: harness.rootDir,
			env: harness.buildEnv({ FARIN_TEST_MARKER_FILE: markerFile }),
			stdio: ['pipe', 'pipe', 'pipe']
		});
		let stderr = '';
		child.stderr.on('data', (chunk) => {
			stderr += chunk.toString();
		});
		child.stdin.end(
			`refs/heads/main\n${v2Commit}\n${harness.manifestShaForCommit(v2Commit)}\n{}\n`
		);

		await waitForMarker(markerFile, 'stage2-headers:1');
		await new Promise((resolve) => setTimeout(resolve, 50));
		child.kill('SIGTERM');

		const exitCode = await new Promise((resolve, reject) => {
			child.once('error', reject);
			child.once('close', (code) => resolve(code));
		});
		assert.equal(exitCode, 143, `Expected SIGTERM exit 143, stderr: ${stderr}`);
		assert.match(stderr, /Deployment interrupted by SIGTERM; restoring the previous image\./);
		assert.equal(harness.readStoredCommit(), harness.initialCommit);
		assert.equal(harness.readCheckoutHead(), harness.initialCommit);
		const state = harness.readMockState();
		assert.equal(state.container.image, harness.initialImageId);
		assert.equal(state.tags['3fp-road-id:farin'], harness.initialImageId);
	} finally {
		harness.cleanup();
	}
});

test('deploy passes verified MANIFEST_SHA256 to docker compose build web and verifies attestation before checkout', async () => {
	const harness = createDeployHarness();
	try {
		const targetCommit = harness.pushOriginCommit({ version: 'v2-attested' });
		const expectedManifestSha = harness.manifestShaForCommit(targetCommit);
		const result = await harness.runDeploy({ sha: targetCommit, manifestSha: expectedManifestSha });

		assert.equal(result.code, 0, result.stderr);
		assert.match(result.stdout, new RegExp(`Deployed refs/heads/main at ${targetCommit}\\.`));

		const state = harness.readMockState();
		const ghCalls = state.calls.filter((call) => call.bin === 'gh');
		assert.equal(ghCalls.length, 1);
		assert.deepEqual(ghCalls[0].args.slice(0, 2), ['attestation', 'verify']);
		assert.deepEqual(ghCalls[0].args.slice(5), [
			'--repo',
			'sgerner/3fp-road-id',
			'--signer-workflow',
			'sgerner/3fp-road-id/.github/workflows/ci.yml',
			'--source-ref',
			'refs/heads/main',
			'--source-digest',
			targetCommit
		]);
		assert.equal(fs.existsSync(ghCalls[0].args[4]), false, 'The temporary bundle was removed');

		const buildCall = state.calls.find(
			(call) =>
				call.bin === 'docker' &&
				call.args.includes('compose') &&
				call.args.includes('build') &&
				call.args.includes('web-candidate')
		);
		assert.ok(buildCall, 'Expected docker compose build web-candidate call');
		assert.equal(buildCall.env.MANIFEST_SHA256, expectedManifestSha);
	} finally {
		harness.cleanup();
	}
});

test('gatekeeper fails fast when its revision differs from the target commit and allows post-checkout-only changes', async () => {
	const harness = createDeployHarness();
	try {
		const scriptFile = path.join(harness.originWorkDir, 'ops/farin/deploy-release.sh');
		const original = fs.readFileSync(scriptFile, 'utf8');
		assert.match(original, /^readonly gatekeeper_revision=1$/m);

		// Changing only post-checkout code keeps the revision and still deploys.
		fs.writeFileSync(
			scriptFile,
			original.replace(
				'run_post_checkout() {\n',
				'run_post_checkout() {\n\t: post-checkout-only change\n'
			)
		);
		const postCheckoutOnly = harness.pushOriginCommit({ version: 'v2-post-checkout' });
		const deployed = await harness.runDeploy({ sha: postCheckoutOnly });
		assert.equal(deployed.code, 0, deployed.stderr);
		assert.equal(harness.readStoredCommit(), postCheckoutOnly);

		// Bumping the revision makes the installed (old) gatekeeper refuse before touching anything.
		const bumped = fs
			.readFileSync(scriptFile, 'utf8')
			.replace('readonly gatekeeper_revision=1', 'readonly gatekeeper_revision=2');
		fs.writeFileSync(scriptFile, bumped);
		const staleCommit = harness.pushOriginCommit({ version: 'v3-gatekeeper' });
		const upCountBefore = harness.readMockState().upCount;
		const stale = await harness.runDeploy({ sha: staleCommit });
		assert.equal(stale.code, 3);
		assert.match(
			stale.stderr,
			/Stale Farin gatekeeper: .* is revision 1 but commit .* requires revision 2\./
		);
		assert.match(stale.stderr, /Nothing was deployed\./);
		assert.match(
			stale.stderr,
			/sudo \/opt\/3fp-farin-release\/ops\/farin\/install-deployer\.sh --refresh-script \S+deploy-release\.next\.sh/
		);
		assert.equal(harness.readCheckoutHead(), postCheckoutOnly);
		assert.equal(harness.readStoredCommit(), postCheckoutOnly);
		assert.equal(harness.readMockState().upCount, upCountBefore);
		assert.equal(
			fs.readFileSync(path.join(harness.stateDir, 'deploy-release.next.sh'), 'utf8'),
			bumped,
			'staged refresh script must be the target commit file'
		);

		// A refreshed gatekeeper (the staged script) deploys the commit.
		const refreshed = harness.createSandboxScript({ healthPollSeconds: 0.06 });
		fs.writeFileSync(
			refreshed,
			fs
				.readFileSync(refreshed, 'utf8')
				.replace('readonly gatekeeper_revision=1', 'readonly gatekeeper_revision=2')
		);
		const refreshedDeploy = await harness.runDeploy({ sha: staleCommit, scriptPath: refreshed });
		assert.equal(refreshedDeploy.code, 0, refreshedDeploy.stderr);
		assert.equal(harness.readStoredCommit(), staleCommit);
	} finally {
		harness.cleanup();
	}
});

test('gatekeeper rejects manifest digest mismatch and failed attestation before checkout or container changes', async () => {
	const harness = createDeployHarness({
		ghBehavior: {
			failAttestationVerify: true
		}
	});
	try {
		const targetCommit = harness.pushOriginCommit({ version: 'v2-unattested' });
		for (const manifestBundle of ['', 'x'.repeat(65537)]) {
			const rejectedBundle = await harness.runDeploy({ sha: targetCommit, manifestBundle });
			assert.equal(rejectedBundle.code, 2);
			assert.match(rejectedBundle.stderr, /Rejected deployment attestation bundle/);
		}

		const invalidDigest = await harness.runDeploy({
			sha: targetCommit,
			manifestSha: 'not-a-sha256'
		});
		assert.equal(invalidDigest.code, 2);
		assert.match(invalidDigest.stderr, /Rejected deployment manifest digest\./);

		const mismatch = await harness.runDeploy({
			sha: targetCommit,
			manifestSha: '0'.repeat(64)
		});
		assert.equal(mismatch.code, 1);
		assert.match(mismatch.stderr, /Release manifest digest mismatch/i);

		const unattested = await harness.runDeploy({
			sha: targetCommit,
			manifestSha: harness.manifestShaForCommit(targetCommit)
		});
		assert.equal(unattested.code, 1);
		assert.match(unattested.stderr, /attestation verification failed/i);

		assert.equal(harness.readCheckoutHead(), harness.initialCommit);
		assert.equal(harness.readStoredCommit(), harness.initialCommit);
		const state = harness.readMockState();
		assert.equal(state.upCount, 0);
		assert.equal(
			state.calls.some((call) => call.bin === 'docker'),
			false,
			'Docker must not be invoked when manifest verification fails'
		);
	} finally {
		harness.cleanup();
	}
});
