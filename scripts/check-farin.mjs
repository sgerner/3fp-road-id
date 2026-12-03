import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix, resolve } from 'node:path';

const repoRoot = resolve('.');
const farinDir = resolve('ops/farin');
const dockerfilePath = join(farinDir, 'Dockerfile');
const composePath = join(farinDir, 'compose.yaml');
const caddyFragmentPath = join(farinDir, 'Caddyfile.fragment');
const requiredShellScripts = [
	'ops/farin/deploy-release.sh',
	'ops/farin/install-deployer.sh',
	'ops/farin/verify-farin-ingress.sh',
	'ops/farin/verify-host-headers.sh'
];

assert.ok(existsSync(dockerfilePath), 'Missing ops/farin/Dockerfile.');
assert.ok(existsSync(composePath), 'Missing ops/farin/compose.yaml.');
assert.ok(existsSync(caddyFragmentPath), 'Missing ops/farin/Caddyfile.fragment.');

const caddyFragment = readFileSync(caddyFragmentPath, 'utf8');
assert.match(
	caddyFragment,
	/^3fp\.org,\s*www\.3fp\.org\s*\{/m,
	'ops/farin/Caddyfile.fragment must declare the 3fp.org, www.3fp.org site block.'
);
assert.match(
	caddyFragment,
	/\bimport\s+access_log\b/,
	'ops/farin/Caddyfile.fragment must import access_log.'
);
assert.match(
	caddyFragment,
	/dns\s+cloudflare\s+\{env\.CLOUDFLARE_3FP_API_TOKEN\}/,
	'ops/farin/Caddyfile.fragment must configure Cloudflare DNS-01 TLS.'
);
assert.match(
	caddyFragment,
	/\breverse_proxy\s+3fp-web:3000\b/,
	'ops/farin/Caddyfile.fragment must reverse_proxy 3fp-web:3000.'
);
assert.doesNotMatch(
	caddyFragment,
	/import\s+security_headers/,
	'ops/farin/Caddyfile.fragment must omit import security_headers so SvelteKit owns security headers.'
);
assert.doesNotMatch(
	caddyFragment,
	/@widget_frame|X-Frame-Options|frame-ancestors/i,
	'ops/farin/Caddyfile.fragment must omit proxy framing matchers/headers so SvelteKit owns route framing.'
);
let braceDepth = 0;
for (const ch of caddyFragment.replace(/\{env\.[^}]+\}/g, '')) {
	if (ch === '{') braceDepth += 1;
	if (ch === '}') braceDepth -= 1;
	assert.ok(braceDepth >= 0, 'Unbalanced closing brace in ops/farin/Caddyfile.fragment.');
}
assert.equal(braceDepth, 0, 'Unbalanced braces in ops/farin/Caddyfile.fragment.');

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
