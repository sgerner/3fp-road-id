import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix, resolve } from 'node:path';

const repoRoot = resolve('.');
const farinDir = resolve('ops/farin');
const dockerfilePath = join(farinDir, 'Dockerfile');
const composePath = join(farinDir, 'compose.yaml');
const requiredShellScripts = ['ops/farin/deploy-release.sh', 'ops/farin/install-deployer.sh'];

assert.ok(existsSync(dockerfilePath), 'Missing ops/farin/Dockerfile.');
assert.ok(existsSync(composePath), 'Missing ops/farin/compose.yaml.');

const shellScripts = readdirSync(farinDir, { withFileTypes: true })
	.filter((entry) => entry.isFile() && entry.name.endsWith('.sh'))
	.map((entry) => posix.join('ops/farin', entry.name))
	.sort();

for (const requiredScript of requiredShellScripts) {
	assert.ok(shellScripts.includes(requiredScript), `Missing ${requiredScript}.`);
}

execFileSync('bash', ['-n', ...shellScripts], {
	cwd: repoRoot,
	stdio: 'inherit'
});

execFileSync('shellcheck', shellScripts, {
	cwd: repoRoot,
	stdio: 'inherit'
});

const tempDir = await mkdtemp(join(tmpdir(), '3fp-farin-check-'));
try {
	const secretEnvPath = join(tempDir, 'production_env');
	const runtimeEnvPath = join(tempDir, 'production.env');
	const composeOverridePath = join(tempDir, 'compose.override.yaml');

	await writeFile(secretEnvPath, '', { mode: 0o600 });
	await chmod(secretEnvPath, 0o600);
	await writeFile(runtimeEnvPath, '', { mode: 0o600 });
	await chmod(runtimeEnvPath, 0o600);

	execFileSync(
		'docker',
		[
			'buildx',
			'build',
			'--check',
			'--file',
			dockerfilePath,
			'--secret',
			`id=production_env,src=${secretEnvPath}`,
			repoRoot
		],
		{
			cwd: repoRoot,
			stdio: 'inherit'
		}
	);

	const composeOverride = [
		'services:',
		'  web:',
		'    env_file: !override',
		`      - ${JSON.stringify(runtimeEnvPath)}`,
		'secrets:',
		'  production_env:',
		`    file: ${JSON.stringify(secretEnvPath)}`,
		''
	].join('\n');
	await writeFile(composeOverridePath, composeOverride, { mode: 0o600 });

	execFileSync(
		'docker',
		[
			'compose',
			'--project-directory',
			farinDir,
			'-f',
			composePath,
			'-f',
			composeOverridePath,
			'config',
			'--quiet'
		],
		{
			cwd: repoRoot,
			stdio: 'inherit'
		}
	);

	console.log('Farin shell scripts, Dockerfile, and Compose manifest passed validation.');
} finally {
	await rm(tempDir, { recursive: true, force: true });
}
