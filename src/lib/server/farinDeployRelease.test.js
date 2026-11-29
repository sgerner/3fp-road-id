import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const repoRoot = new URL('../../../', import.meta.url);
const deployScriptPath = fs.realpathSync(new URL('ops/farin/deploy-release.sh', repoRoot));
const installScriptPath = fs.realpathSync(new URL('ops/farin/install-deployer.sh', repoRoot));
const agentsDocPath = fs.realpathSync(new URL('AGENTS.md', repoRoot));
const farinReadmePath = fs.realpathSync(new URL('ops/farin/README.md', repoRoot));
const ciWorkflowPath = fs.realpathSync(new URL('.github/workflows/ci.yml', repoRoot));

function git(cwd, args) {
	return execFileSync('git', args, {
		cwd,
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe']
	}).trim();
}

function createDeployHarness(options = {}) {
	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'farin-deploy-test-'));
	const originDir = path.join(tempDir, 'origin');
	const checkoutDir = path.join(tempDir, 'checkout');
	const stateDir = path.join(tempDir, 'state');
	const lockFile = path.join(tempDir, 'deploy.lock');
	const etcDir = path.join(tempDir, 'etc-3fp');
	const binDir = path.join(tempDir, 'bin');
	const logFile = path.join(tempDir, 'commands.log');
	const countsDir = path.join(tempDir, 'counts');
	const sandboxScriptPath = path.join(tempDir, 'deploy-release.sh');

	fs.mkdirSync(originDir, { recursive: true });
	fs.mkdirSync(etcDir, { recursive: true });
	fs.mkdirSync(binDir, { recursive: true });
	fs.mkdirSync(countsDir, { recursive: true });
	fs.writeFileSync(path.join(etcDir, 'build.env'), 'PUBLIC_URL_BASE=https://3fp.org\n');
	fs.writeFileSync(path.join(etcDir, 'production.env'), 'NODE_ENV=production\n');
	fs.writeFileSync(logFile, '');

	git(originDir, ['init', '--quiet', '-b', 'main']);
	git(originDir, ['config', 'user.email', 'test@3fp.org']);
	git(originDir, ['config', 'user.name', '3FP Deploy Test']);

	const commitVersion = (label) => {
		const opsDir = path.join(originDir, 'ops', 'farin');
		fs.mkdirSync(opsDir, { recursive: true });
		fs.writeFileSync(path.join(opsDir, 'compose.yaml'), 'services:\n  web:\n    image: test\n');
		fs.writeFileSync(path.join(originDir, 'VERSION'), `${label}\n`);
		git(originDir, ['add', '.']);
		git(originDir, ['commit', '-qm', `release ${label}`]);
		return git(originDir, ['rev-parse', 'HEAD']);
	};

	const c1 = commitVersion('v1');
	git(originDir, ['tag', 'v1.0.0', c1]);

	git(originDir, ['checkout', '-qb', 'diverged', c1]);
	const divergedCommit = commitVersion('diverged-v1');

	git(originDir, ['checkout', '-q', 'main']);
	const c2 = commitVersion('v2');
	const c3 = commitVersion('v3');
	git(originDir, ['tag', '-a', 'v2.0.0', c3, '-m', 'Release v2.0.0']);
	const annotatedTagObject = git(originDir, ['rev-parse', 'refs/tags/v2.0.0']);

	fs.writeFileSync(
		path.join(binDir, 'sleep'),
		`#!/usr/bin/env bash
printf 'sleep %s\\n' "$*" >> "$TEST_LOG_FILE"
`,
		{ mode: 0o755 }
	);

	fs.writeFileSync(
		path.join(binDir, 'docker'),
		`#!/usr/bin/env bash
set -euo pipefail
printf 'docker %s\\n' "$*" >> "$TEST_LOG_FILE"
if [[ "\${1:-}" == 'inspect' ]]; then
	if [[ "$*" == *'{{.Image}}'* ]]; then
		printf '%s\\n' "\${MOCK_PREVIOUS_IMAGE:-sha256:previmage123}"
		exit 0
	fi
	printf '%s\\n' "\${MOCK_CONTAINER_HEALTH:-healthy}"
	exit 0
fi
if [[ "\${1:-}" == 'compose' ]]; then
	if [[ "$*" == *' up -d --no-deps web'* && "\${MOCK_COMPOSE_UP_FAIL:-0}" == '1' ]]; then
		MOCK_COMPOSE_UP_FAIL=0
		exit 1
	fi
	exit 0
fi
if [[ "\${1:-}" == 'image' && "\${2:-}" == 'tag' ]]; then
	exit 0
fi
if [[ "\${1:-}" == 'exec' && "\${2:-}" == '3fp-web' ]]; then
	count_file="$TEST_COUNTS_DIR/local_health"
	count=0
	[[ -f "$count_file" ]] && count="$(cat "$count_file")"
	count=$((count + 1))
	printf '%d' "$count" > "$count_file"
	fail_count="\${MOCK_LOCAL_FAIL_COUNT:-0}"
	if ((count <= fail_count)); then
		exit 1
	fi
	exit 0
fi
exit 0
`,
		{ mode: 0o755 }
	);

	fs.writeFileSync(
		path.join(binDir, 'curl'),
		`#!/usr/bin/env bash
set -euo pipefail
printf 'curl %s\\n' "$*" >> "$TEST_LOG_FILE"
count_file="$TEST_COUNTS_DIR/public_health"
count=0
[[ -f "$count_file" ]] && count="$(cat "$count_file")"
count=$((count + 1))
printf '%d' "$count" > "$count_file"
fail_count="\${MOCK_PUBLIC_FAIL_COUNT:-0}"
if ((count <= fail_count)); then
	printf 'curl: (22) The requested URL returned error: 502\\n' >&2
	exit 22
fi
exit 0
`,
		{ mode: 0o755 }
	);

	let scriptSource = fs.readFileSync(deployScriptPath, 'utf8');
	const replacements = [
		['https://github.com/sgerner/3fp-road-id.git', originDir],
		['/opt/3fp-farin-release', checkoutDir],
		['/var/lib/3fp-farin-release-deploy', stateDir],
		['/run/lock/3fp-farin-release-deploy.lock', lockFile],
		['/etc/3fp/build.env', path.join(etcDir, 'build.env')],
		['/etc/3fp/production.env', path.join(etcDir, 'production.env')],
		['install -d -o root -g root -m 0755', 'install -d -m 0755']
	];
	for (const [needle, replacement] of replacements) {
		assert.ok(scriptSource.includes(needle), `Expected ${needle} in deploy-release.sh`);
		scriptSource = scriptSource.replaceAll(needle, replacement);
	}
	if (options.lockWaitSeconds !== undefined) {
		scriptSource = scriptSource.replace(
			'readonly lock_wait_seconds=60',
			`readonly lock_wait_seconds=${options.lockWaitSeconds}`
		);
	}
	fs.writeFileSync(sandboxScriptPath, scriptSource, { mode: 0o755 });

	const envForRun = (extraEnv = {}) => ({
		...process.env,
		PATH: `${binDir}:${process.env.PATH ?? ''}`,
		TEST_LOG_FILE: logFile,
		TEST_COUNTS_DIR: countsDir,
		...extraEnv
	});

	const runDeploy = (deployRef, expectedCommit, extraEnv = {}) => {
		fs.rmSync(countsDir, { recursive: true, force: true });
		fs.mkdirSync(countsDir, { recursive: true });
		fs.writeFileSync(logFile, '');
		const result = spawnSync('bash', [sandboxScriptPath], {
			input: `${deployRef}\n${expectedCommit}\n`,
			encoding: 'utf8',
			env: envForRun(extraEnv)
		});
		const commands = fs
			.readFileSync(logFile, 'utf8')
			.split('\n')
			.filter((line) => line.length > 0);
		return {
			status: result.status,
			stdout: result.stdout,
			stderr: result.stderr,
			commands
		};
	};

	const readStateCommit = () => {
		const stateFile = path.join(stateDir, 'last-successful-commit');
		return fs.existsSync(stateFile) ? fs.readFileSync(stateFile, 'utf8').trim() : null;
	};

	const writeStateCommit = (value) => {
		fs.mkdirSync(stateDir, { recursive: true });
		fs.writeFileSync(path.join(stateDir, 'last-successful-commit'), `${value}\n`);
	};

	const readCheckedOutCommit = () => {
		if (!fs.existsSync(path.join(checkoutDir, '.git'))) return null;
		try {
			return git(checkoutDir, ['rev-parse', '--verify', 'HEAD']);
		} catch {
			return null;
		}
	};

	const readCheckedOutVersion = () => {
		const versionFile = path.join(checkoutDir, 'VERSION');
		return fs.existsSync(versionFile) ? fs.readFileSync(versionFile, 'utf8').trim() : null;
	};

	return {
		tempDir,
		originDir,
		checkoutDir,
		stateDir,
		lockFile,
		sandboxScriptPath,
		envForRun,
		commits: { c1, c2, c3, divergedCommit, annotatedTagObject },
		runDeploy,
		readStateCommit,
		writeStateCommit,
		readCheckedOutCommit,
		readCheckedOutVersion,
		cleanup() {
			fs.rmSync(tempDir, { recursive: true, force: true });
		}
	};
}

test('deploy scripts pass bash syntax validation and preserve production paths and documentation', () => {
	execFileSync('bash', ['-n', deployScriptPath]);
	execFileSync('bash', ['-n', installScriptPath]);

	const deployScript = fs.readFileSync(deployScriptPath, 'utf8');
	assert.match(deployScript, /readonly lock_wait_seconds=60/);
	assert.match(deployScript, /flock -w "\$lock_wait_seconds" 9/);
	assert.match(deployScript, /http:\/\/127\.0\.0\.1:3000\/api\/health/);
	assert.match(deployScript, /https:\/\/3fp\.org\/api\/health/);

	const agentsDoc = fs.readFileSync(agentsDocPath, 'utf8');
	assert.ok(!agentsDoc.includes('Merge one pull request at a time'));
	assert.match(agentsDoc, /ancestor of `refs\/heads\/main`/);
	assert.match(agentsDoc, /\/usr\/local\/sbin\/deploy-3fp-release/);
	assert.match(agentsDoc, /ops\/farin\/install-deployer\.sh/);

	const farinReadme = fs.readFileSync(farinReadmePath, 'utf8');
	assert.match(farinReadme, /ancestor of `FETCH_HEAD`/);
	assert.match(farinReadme, /\/usr\/local\/sbin\/deploy-3fp-release/);
	assert.match(farinReadme, /ops\/farin\/install-deployer\.sh/);

	const ciWorkflow = fs.readFileSync(ciWorkflowPath, 'utf8');
	assert.match(ciWorkflow, /group:\s*farin-production-deploy/);
	assert.match(ciWorkflow, /cancel-in-progress:\s*false/);
});

test('deploy-release.sh preserves ref allowlisting, git check-ref-format, and 40-hex SHA checks', () => {
	const harness = createDeployHarness();
	try {
		const badRef = harness.runDeploy('refs/heads/feature', harness.commits.c1);
		assert.equal(badRef.status, 2);
		assert.match(badRef.stderr, /Rejected deployment ref\./);

		const invalidFormatRef = harness.runDeploy('refs/tags/bad..tag', harness.commits.c1);
		assert.notEqual(invalidFormatRef.status, 0);

		const badSha = harness.runDeploy('refs/heads/main', 'ABC123');
		assert.equal(badSha.status, 2);
		assert.match(badSha.stderr, /Rejected deployment commit\./);
	} finally {
		harness.cleanup();
	}
});

test('deploy-release.sh deploys verified ancestor commits on main and checks out expected_commit instead of branch tip', () => {
	const harness = createDeployHarness();
	try {
		harness.writeStateCommit(harness.commits.c1);

		const result = harness.runDeploy('refs/heads/main', harness.commits.c2);
		assert.equal(result.status, 0, result.stderr);
		assert.match(result.stdout, new RegExp(`Deployed refs/heads/main at ${harness.commits.c2}\\.`));
		assert.equal(harness.readCheckedOutCommit(), harness.commits.c2);
		assert.equal(harness.readCheckedOutVersion(), 'v2');
		assert.equal(harness.readStateCommit(), harness.commits.c2);
		assert.ok(result.commands.some((cmd) => cmd.includes('compose') && cmd.endsWith('build web')));
	} finally {
		harness.cleanup();
	}
});

test('deploy-release.sh rejects commits that are not ancestors of refs/heads/main before checking out files', () => {
	const harness = createDeployHarness();
	try {
		const unmerged = harness.runDeploy('refs/heads/main', harness.commits.divergedCommit);
		assert.equal(unmerged.status, 1);
		assert.match(unmerged.stderr, /not an ancestor of refs\/heads\/main/);
		assert.equal(harness.readCheckedOutVersion(), null);
		assert.equal(harness.readStateCommit(), null);

		const unknownSha = harness.runDeploy('refs/heads/main', 'f'.repeat(40));
		assert.equal(unknownSha.status, 1);
		assert.match(unknownSha.stderr, /not an ancestor of refs\/heads\/main/);
		assert.equal(harness.readCheckedOutVersion(), null);
	} finally {
		harness.cleanup();
	}
});

test('deploy-release.sh skips superseded and already-deployed commits on main with status 0 without rebuilding', () => {
	const harness = createDeployHarness();
	try {
		const initial = harness.runDeploy('refs/heads/main', harness.commits.c3);
		assert.equal(initial.status, 0, initial.stderr);
		assert.equal(harness.readStateCommit(), harness.commits.c3);

		const olderAncestor = harness.runDeploy('refs/heads/main', harness.commits.c2);
		assert.equal(olderAncestor.status, 0, olderAncestor.stderr);
		assert.match(olderAncestor.stdout, /Skipping commit/);
		assert.equal(harness.readCheckedOutCommit(), harness.commits.c3);
		assert.equal(harness.readStateCommit(), harness.commits.c3);
		assert.equal(olderAncestor.commands.length, 0);

		const sameCommit = harness.runDeploy('refs/heads/main', harness.commits.c3);
		assert.equal(sameCommit.status, 0, sameCommit.stderr);
		assert.equal(sameCommit.stdout, `Commit ${harness.commits.c3} is already deployed.\n`);
		assert.equal(sameCommit.commands.length, 0);
	} finally {
		harness.cleanup();
	}
});

test('deploy-release.sh rejects release tags with status 2 and enforces fast-forward checks against rewinds, diverged histories, and corrupted state', () => {
	const harness = createDeployHarness();
	try {
		const initial = harness.runDeploy('refs/heads/main', harness.commits.c3);
		assert.equal(initial.status, 0, initial.stderr);
		assert.equal(harness.readStateCommit(), harness.commits.c3);

		const annotatedTagAttempt = harness.runDeploy('refs/tags/v2.0.0', harness.commits.c3);
		assert.equal(annotatedTagAttempt.status, 2);
		assert.equal(annotatedTagAttempt.stderr, 'Rejected deployment ref.\n');

		const lightweightTagAttempt = harness.runDeploy('refs/tags/v1.0.0', harness.commits.c1);
		assert.equal(lightweightTagAttempt.status, 2);
		assert.equal(lightweightTagAttempt.stderr, 'Rejected deployment ref.\n');

		// Force-rewinding origin/main behind last-successful-commit fails fast-forward verification
		git(harness.originDir, ['checkout', '-q', '-B', 'main', harness.commits.c2]);
		const rewoundMain = harness.runDeploy('refs/heads/main', harness.commits.c2);
		assert.equal(rewoundMain.status, 1);
		assert.match(rewoundMain.stderr, /New deployment is not a fast-forward/);
		assert.equal(harness.readStateCommit(), harness.commits.c3);
		assert.equal(harness.readCheckedOutCommit(), harness.commits.c3);
		git(harness.originDir, ['checkout', '-q', '-B', 'main', harness.commits.c3]);

		// Diverged stored commit on main also fails fast-forward verification
		git(harness.checkoutDir, ['fetch', '--quiet', 'origin', 'refs/heads/diverged']);
		harness.writeStateCommit(harness.commits.divergedCommit);
		const divergedMain = harness.runDeploy('refs/heads/main', harness.commits.c3);
		assert.equal(divergedMain.status, 1);
		assert.match(divergedMain.stderr, /New deployment is not a fast-forward/);

		// Corrupted state file fails closed
		harness.writeStateCommit('corrupted-sha');
		const corrupted = harness.runDeploy('refs/heads/main', harness.commits.c3);
		assert.equal(corrupted.status, 1);
		assert.match(corrupted.stderr, /Stored deployment commit is invalid/);
	} finally {
		harness.cleanup();
	}
});

test('deploy-release.sh waits on lock teardown before acquiring lock and exits 1 when lock timeout expires', async () => {
	const harness = createDeployHarness({ lockWaitSeconds: 1 });
	try {
		// Hold lock briefly (~250ms) to simulate previous SSH session teardown
		const briefHolder = spawn('flock', [harness.lockFile, 'sleep', '0.25'], { stdio: 'ignore' });
		const briefHolderClosed = new Promise((resolve) => briefHolder.once('close', resolve));
		await new Promise((resolve) => setTimeout(resolve, 60));

		const queuedResult = await new Promise((resolve, reject) => {
			const child = spawn('bash', [harness.sandboxScriptPath], {
				env: harness.envForRun()
			});
			let stdout = '';
			let stderr = '';
			child.stdout.on('data', (chunk) => {
				stdout += chunk.toString();
			});
			child.stderr.on('data', (chunk) => {
				stderr += chunk.toString();
			});
			child.on('error', reject);
			child.once('close', (status) => resolve({ status, stdout, stderr }));
			child.stdin.end(`refs/heads/main\n${harness.commits.c1}\n`);
		});
		await briefHolderClosed;

		assert.equal(queuedResult.status, 0, queuedResult.stderr);
		assert.equal(harness.readStateCommit(), harness.commits.c1);

		// Hold lock past the 1s timeout
		const longHolder = spawn('flock', [harness.lockFile, 'sleep', '2'], { stdio: 'ignore' });
		const longHolderClosed = new Promise((resolve) => longHolder.once('close', resolve));
		await new Promise((resolve) => setTimeout(resolve, 60));
		try {
			const blocked = harness.runDeploy('refs/heads/main', harness.commits.c2);
			assert.equal(blocked.status, 1);
			assert.match(blocked.stderr, /A Farin 3fp deployment is already running\./);
			assert.equal(harness.readStateCommit(), harness.commits.c1);
		} finally {
			longHolder.kill('SIGTERM');
			await longHolderClosed;
		}
	} finally {
		harness.cleanup();
	}
});

test('deploy-release.sh retries transient local and public /api/health failures and rolls back on persistent failure', () => {
	const harness = createDeployHarness();
	try {
		harness.writeStateCommit(harness.commits.c1);

		// Transient cutover failures on both local and public /api/health recover within retry window
		const recovered = harness.runDeploy('refs/heads/main', harness.commits.c2, {
			MOCK_LOCAL_FAIL_COUNT: '2',
			MOCK_PUBLIC_FAIL_COUNT: '3'
		});
		assert.equal(recovered.status, 0, recovered.stderr);
		assert.match(recovered.stderr, /Local health check attempt 1\/10 failed; retrying/);
		assert.match(recovered.stderr, /Public health check attempt 3\/12 failed; retrying/);
		assert.equal(harness.readStateCommit(), harness.commits.c2);
		assert.ok(
			recovered.commands.includes('docker image tag sha256:previmage123 3fp-road-id:rollback')
		);
		assert.ok(
			!recovered.commands.some(
				(cmd) => cmd.startsWith('docker image tag ') && cmd.endsWith(' 3fp-road-id:farin')
			)
		);

		// Persistent public /api/health failure exhausts retries, restores previous_image, preserves state_file
		const publicFailed = harness.runDeploy('refs/heads/main', harness.commits.c3, {
			MOCK_PREVIOUS_IMAGE: 'sha256:goodv2image',
			MOCK_PUBLIC_FAIL_COUNT: '20'
		});
		assert.equal(publicFailed.status, 1);
		assert.match(
			publicFailed.stderr,
			/Deployment health check failed; restoring the previous image\./
		);
		assert.equal(harness.readStateCommit(), harness.commits.c2);
		assert.equal(
			publicFailed.commands.filter((cmd) => cmd.startsWith('curl ')).length,
			12,
			'Expected 12 public health check attempts'
		);
		assert.ok(
			publicFailed.commands.includes('docker image tag sha256:goodv2image 3fp-road-id:farin')
		);

		// Persistent local /api/health failure also rolls back before hitting public probe
		const localFailed = harness.runDeploy('refs/heads/main', harness.commits.c3, {
			MOCK_PREVIOUS_IMAGE: 'sha256:goodv2image',
			MOCK_LOCAL_FAIL_COUNT: '20'
		});
		assert.equal(localFailed.status, 1);
		assert.equal(harness.readStateCommit(), harness.commits.c2);
		assert.equal(
			localFailed.commands.filter((cmd) => cmd.startsWith('docker exec 3fp-web')).length,
			10,
			'Expected 10 local health check attempts'
		);
		assert.equal(
			localFailed.commands.filter((cmd) => cmd.startsWith('curl ')).length,
			0,
			'Should roll back before public check when local check fails'
		);
	} finally {
		harness.cleanup();
	}
});
