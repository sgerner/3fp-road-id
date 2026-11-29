import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const DEPLOY_SCRIPT = path.join(REPO_ROOT, 'ops/farin/deploy-release.sh');
const INSTALL_SCRIPT = path.join(REPO_ROOT, 'ops/farin/install-deployer.sh');
const VALID_COMPOSE_YAML = fs.readFileSync(path.join(REPO_ROOT, 'ops/farin/compose.yaml'), 'utf8');
const REAL_MV = execFileSync('which', ['mv'], { encoding: 'utf8' }).trim();
const REAL_CHMOD = execFileSync('which', ['chmod'], { encoding: 'utf8' }).trim();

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
 * }} [options]
 */
function createDeployHarness(options = {}) {
	const {
		initialDeployed = true,
		recordInitialStateFile = true,
		dockerBehavior = {},
		curlBehavior = {},
		mvBehavior = {},
		chmodBehavior = {}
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
	 * @param {{ healthAttempts?: number; healthPollSeconds?: number }} [scriptOptions]
	 */
	function rewriteSandboxScript(scriptOptions = {}) {
		const { healthAttempts = 20, healthPollSeconds = 2 } = scriptOptions;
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
			['sleep 2', `sleep ${healthPollSeconds}`]
		];
		let rewritten = originalScript;
		for (const [target, replacement] of replacements) {
			assert.ok(rewritten.includes(target), `Expected deploy-release.sh to contain ${target}`);
			rewritten = rewritten.replaceAll(target, replacement);
		}
		return rewritten;
	}

	git(originWorkDir, ['init', '--initial-branch=main']);
	fs.writeFileSync(path.join(originWorkDir, 'ops/farin/compose.yaml'), VALID_COMPOSE_YAML);
	fs.writeFileSync(
		path.join(originWorkDir, 'ops/farin/deploy-release.sh'),
		rewriteSandboxScript(),
		{
			mode: 0o755
		}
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
		builtImageId,
		upCount: 0,
		inspectHealthCount: 0,
		execHealthCount: 0,
		curlCount: 0,
		dockerBehavior: {
			failBuild: false,
			pauseDuringBuildMs: 0,
			failFirstUp: false,
			targetHealthSequence: ['healthy'],
			rollbackHealthSequence: ['healthy'],
			failTargetExecHealth: false,
			failRollbackExecHealth: false,
			...dockerBehavior
		},
		curlBehavior: {
			failTargetCurl: false,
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
		}
	};
	fs.writeFileSync(mockStateFile, JSON.stringify(initialMockState, null, 2));

	const fakeDockerSource = `#!/usr/bin/env node
import fs from 'node:fs';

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
state.calls.push({ bin: 'docker', args });

if (args[0] === 'inspect') {
	const formatIndex = args.indexOf('--format');
	const format = formatIndex >= 0 ? args[formatIndex + 1] : '';
	saveState(state);
	if (!state.container.exists) {
		process.exit(1);
	}
	if (format === '{{.Image}}') {
		fs.writeSync(1, state.container.image + '\\n');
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
	const inUse = state.container.exists && state.container.image === target;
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

if (args[0] === 'exec' && args[1] === '3fp-web') {
	state.execHealthCount += 1;
	const isRollbackContainer = state.container.image !== state.builtImageId && state.upCount > 1;
	const shouldFail = isRollbackContainer
		? state.dockerBehavior.failRollbackExecHealth
		: state.dockerBehavior.failTargetExecHealth;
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
		index > 0 && (arg === 'build' || arg === 'up')
	);
	const subcommand = subcommandIndex >= 0 ? args[subcommandIndex] : '';

	if (subcommand === 'build') {
		saveState(state);
		writeMarker('build-started');
		if (state.dockerBehavior.pauseDuringBuildMs > 0) {
			await new Promise((resolve) => setTimeout(resolve, state.dockerBehavior.pauseDuringBuildMs));
		}
		const refreshed = loadState();
		if (refreshed.dockerBehavior.failBuild || composeContent.includes('INVALID_BUILD_COMPOSE')) {
			fs.writeSync(2, 'compose build failed\\n');
			process.exit(1);
		}
		refreshed.tags['3fp-road-id:farin'] = refreshed.builtImageId;
		if (!refreshed.availableImages.includes(refreshed.builtImageId)) {
			refreshed.availableImages.push(refreshed.builtImageId);
		}
		saveState(refreshed);
		fs.writeSync(1, 'Built 3fp-road-id:farin\\n');
		process.exit(0);
	}

	if (subcommand === 'up') {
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
const shouldFail = isRollbackContainer
	? state.curlBehavior.failRollbackCurl
	: state.curlBehavior.failTargetCurl;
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

	const dockerBin = path.join(binDir, 'docker');
	const curlBin = path.join(binDir, 'curl');
	const mvBin = path.join(binDir, 'mv');
	const chmodBin = path.join(binDir, 'chmod');
	fs.writeFileSync(dockerBin, fakeDockerSource, { mode: 0o755 });
	fs.writeFileSync(curlBin, fakeCurlSource, { mode: 0o755 });
	fs.writeFileSync(mvBin, fakeMvSource, { mode: 0o755 });
	fs.writeFileSync(chmodBin, fakeChmodSource, { mode: 0o755 });

	/**
	 * Writes a sandboxed copy of deploy-release.sh with isolated temp paths and health poll settings.
	 *
	 * @param {{ healthAttempts?: number; healthPollSeconds?: number }} [scriptOptions]
	 */
	function createSandboxScript(scriptOptions = {}) {
		const { healthAttempts = 3, healthPollSeconds = 0.05 } = scriptOptions;
		const rewritten = rewriteSandboxScript({ healthAttempts, healthPollSeconds });
		const scriptPath = path.join(
			rootDir,
			`deploy-release-${healthAttempts}-${String(healthPollSeconds).replace('.', '_')}.sh`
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
	 * @param {{ ref?: string; sha: string; extraEnv?: Record<string, string> }} params
	 */
	function runDeploy({ ref = 'refs/heads/main', sha, extraEnv = {} }) {
		return new Promise((resolve, reject) => {
			const child = spawn('bash', [defaultSandboxScript], {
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
			child.stdin.end(`${ref}\n${sha}\n`);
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
		return git(repoPath, ['rev-parse', 'HEAD']);
	}

	function readStoredCommit() {
		const file = path.join(stateDir, 'last-successful-commit');
		return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : null;
	}

	function cleanup() {
		fs.rmSync(rootDir, { recursive: true, force: true });
	}

	return {
		rootDir,
		repoPath,
		stateDir,
		defaultSandboxScript,
		createSandboxScript,
		initialCommit,
		initialImageId,
		builtImageId,
		pushOriginCommit,
		buildEnv,
		runDeploy,
		readMockState,
		updateMockState,
		readCheckoutHead,
		readStoredCommit,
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

test('deploy-release.sh passes bash -n, shellcheck, and locks immutable production paths and traps', () => {
	execFileSync('bash', ['-n', DEPLOY_SCRIPT, INSTALL_SCRIPT], { stdio: 'pipe' });
	execFileSync('shellcheck', [DEPLOY_SCRIPT, INSTALL_SCRIPT], { stdio: 'pipe' });
	const scriptSource = fs.readFileSync(DEPLOY_SCRIPT, 'utf8');
	assert.doesNotMatch(scriptSource, /FARIN_DEPLOY_/);
	assert.match(scriptSource, /readonly rollback_image_name='3fp-road-id:rollback'/);
	assert.match(scriptSource, /trap 'on_exit' EXIT/);
	assert.match(scriptSource, /trap ':' PIPE/);
	assert.match(scriptSource, /trap 'on_signal HUP 129' HUP/);
	assert.match(scriptSource, /trap 'on_signal INT 130' INT/);
	assert.match(scriptSource, /trap 'on_signal TERM 143' TERM/);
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
		assert.equal(state.execHealthCount, 2);
		assert.equal(state.curlCount, 1);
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
			child.stdin.end(`refs/heads/main\n${targetCommit}\n`);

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
		child.stdin.end(`refs/heads/main\n${targetCommit}\n`);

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
			child.stdin.end(`refs/heads/main\n${v2Commit}\n`);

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
