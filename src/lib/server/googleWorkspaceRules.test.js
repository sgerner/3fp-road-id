import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { buildSignatureHtml } from '../admin/signatureBuilder.js';
import {
	confirmationMatches,
	describeWorkspaceAuthError,
	exactText,
	expectedConfirmation,
	normalizeWorkspaceAliases,
	normalizeErrorMessage,
	sameEmail
} from './googleWorkspaceRules.js';

test('exactText preserves password whitespace', () => {
	assert.equal(exactText('  correct horse  '), '  correct horse  ');
});

test('normalizes aliases returned on users and alias resources', () => {
	assert.deepEqual(normalizeWorkspaceAliases(['team@3fp.org', { alias: 'help@3fp.org' }, null]), [
		'team@3fp.org',
		'help@3fp.org'
	]);
});

test('confirmation matches case-insensitive primaryEmail phrases and rejects invalid phrases', () => {
	assert.equal(expectedConfirmation('delete', 'User@3FP.org'), 'DELETE User@3FP.org');
	assert.equal(confirmationMatches(' DELETE user@3fp.org ', 'DELETE', 'user@3fp.org'), true);
	assert.equal(confirmationMatches('DELETE User@3FP.org', 'DELETE', 'user@3fp.org'), true);
	assert.equal(confirmationMatches('delete user@3fp.org', 'DELETE', 'User@3FP.org'), true);
	assert.equal(confirmationMatches('SUSPEND rider@3fp.org', 'SUSPEND', 'Rider@3FP.org'), true);
	assert.equal(confirmationMatches('UNSUSPEND rider@3fp.org', 'UNSUSPEND', 'rider@3fp.org'), true);
	assert.equal(confirmationMatches('SIGNOUT rider@3fp.org', 'SIGNOUT', 'rider@3fp.org'), true);
	assert.equal(confirmationMatches('REMOVE team@3fp.org', 'REMOVE', 'Team@3FP.org'), true);
	assert.equal(
		confirmationMatches('DELETE 109283746510928374651', 'DELETE', 'user@3fp.org'),
		false
	);
	assert.equal(confirmationMatches('SUSPEND user@3fp.org', 'DELETE', 'user@3fp.org'), false);
	assert.equal(confirmationMatches('DELETE other@3fp.org', 'DELETE', 'user@3fp.org'), false);
	assert.equal(confirmationMatches('user@3fp.org', 'DELETE', 'user@3fp.org'), false);
	assert.equal(confirmationMatches('DELETE ', 'DELETE', ''), false);
	assert.equal(confirmationMatches('', 'DELETE', 'user@3fp.org'), false);
});

test('email comparison is case insensitive', () => {
	assert.equal(sameEmail('Admin@3FP.org', 'admin@3fp.org'), true);
});

test('describes unauthorized client errors clearly', () => {
	assert.match(
		describeWorkspaceAuthError(new Error('unauthorized_client'), '1234567890'),
		/client ID 1234567890/
	);
});

test('normalizes structured error messages', () => {
	assert.equal(normalizeErrorMessage([{ error: 1 }, 'Invalid Password']), 'Invalid Password');
});

test('signatureBuilder preserves fixed 160px logo table styles for email clients', () => {
	const html = buildSignatureHtml({
		fullName: 'Alexandra Montgomery',
		email: 'alexandra.montgomery@3fp.org',
		title: 'Regional Outreach Coordinator',
		phone: '(602) 555-0199',
		showPhone: true,
		showAddress: true,
		accent: 'primary',
		logo: 'classic'
	});
	assert.match(html, /width:160px;height:160px;border-radius:50%/);
	assert.match(html, /width="150" height="150"/);
	assert.match(html, /border-radius:20px/);
});

test('admin routes enforce mobile width bounds and accessible Workspace confirmation dialog', () => {
	const signaturePage = readFileSync(resolve('src/routes/admin/signature/+page.svelte'), 'utf8');
	assert.match(
		signaturePage,
		/grid flex-1 grid-cols-1 lg:grid-cols-\[minmax\(0,0\.92fr\)_minmax\(0,1\.08fr\)\]/
	);
	assert.match(signaturePage, /signature-preview keep-radius/);
	assert.doesNotMatch(signaturePage, /keep-radius[\s\S]*keep-radius/);

	const outreachPage = readFileSync(
		resolve('src/routes/admin/groups/outreach/+page.svelte'),
		'utf8'
	);
	assert.match(
		outreachPage,
		/grid flex-1 grid-cols-1 lg:grid-cols-\[minmax\(0,22rem\)_minmax\(0,1fr\)\]/
	);
	assert.match(
		outreachPage,
		/bg-surface-900 border-surface-800 border-t-secondary-500 min-w-0 border-t-4/
	);

	const ridesImportPage = readFileSync(
		resolve('src/routes/admin/rides/import/+page.svelte'),
		'utf8'
	);
	assert.match(
		ridesImportPage,
		/max-w-full px-1\.5 py-0\.5 font-mono text-xs break-all whitespace-normal/
	);

	const workspacePage = readFileSync(resolve('src/routes/admin/workspace/+page.svelte'), 'utf8');
	assert.equal(workspacePage.includes('window.prompt'), false);
	assert.equal(workspacePage.includes('<dialog'), true);
	assert.match(workspacePage, /\.showModal\(\)/);
	assert.match(workspacePage, /\bm-auto\b[\s\S]*?\bopen:flex\b/);
	assert.match(workspacePage, /md:max-h-\[calc\(100dvh-22rem\)\] md:overflow-y-auto/);
	assert.doesNotMatch(workspacePage, /(?<!md:)max-h-\[calc\(100dvh-22rem\)\]/);

	const workspaceServer = readFileSync(
		resolve('src/routes/admin/workspace/+page.server.js'),
		'utf8'
	);
	assert.match(workspaceServer, /const target = await getWorkspaceUser\(userKey\)/);
	assert.match(workspaceServer, /confirmationMatches\(confirmText, 'DELETE', targetEmail\)/);
	assert.match(workspaceServer, /confirmationMatches\(confirmText, action, targetEmail\)/);
	assert.match(workspaceServer, /confirmationMatches\(confirmText, 'SIGNOUT', targetEmail\)/);
});
