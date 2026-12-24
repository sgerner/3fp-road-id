import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { compile } from 'svelte/compiler';
import { guardUnsavedNavigation } from '#lib/client/navigationCore.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');

/**
 * @param {string} relPath
 */
function readRepoFile(relPath) {
	return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

const STUDIO_FILES = [
	'src/routes/groups/[slug]/manage/membership/+page.svelte',
	'src/lib/components/ride/RideEditor.svelte',
	'src/lib/components/groups/GroupNewsEditorForm.svelte',
	'src/routes/groups/[slug]/manage/news/+page.svelte',
	'src/lib/components/groups/GroupSocialManager.svelte'
];

test('all four guarded studio files compile cleanly for client and server targets', () => {
	for (const relPath of STUDIO_FILES) {
		const source = readRepoFile(relPath);
		const filename = path.basename(relPath);
		const clientCompiled = compile(source, { filename, generate: 'client' });
		const serverCompiled = compile(source, { filename, generate: 'server' });
		assert.ok(clientCompiled.js.code.length > 0, `${relPath} should compile for client`);
		assert.ok(serverCompiled.js.code.length > 0, `${relPath} should compile for server`);
	}
});

test('Membership Studio wires beforeNavigate and cleaned-up beforeunload using isProgramDirty && !savingProgram && !busy', () => {
	const source = readRepoFile('src/routes/groups/[slug]/manage/membership/+page.svelte');

	assert.match(source, /import\s*\{[^}]*\bonMount\b[^}]*\}\s*from\s*'svelte'/);
	assert.match(source, /import\s*\{[^}]*\bbeforeNavigate\b[^}]*\}\s*from\s*'\$app\/navigation'/);
	assert.match(
		source,
		/import\s*\{[^}]*\bguardUnsavedNavigation\b[^}]*\}\s*from\s*'#lib\/client\/navigation'/
	);
	assert.match(
		source,
		/beforeNavigate\(\(navigation\)\s*=>\s*\{\s*guardUnsavedNavigation\(navigation,\s*\{\s*shouldWarn:\s*isProgramDirty\s*&&\s*!savingProgram\s*&&\s*!busy,/s
	);
	assert.match(source, /window\.addEventListener\('beforeunload',\s*warn\)/);
	assert.match(source, /window\.removeEventListener\('beforeunload',\s*warn\)/);
});

test('RideEditor tracks savedRideFingerprint alongside occurrence and organizer email drafts and cleans up beforeunload', () => {
	const source = readRepoFile('src/lib/components/ride/RideEditor.svelte');

	assert.match(source, /import\s*\{[^}]*\bbeforeNavigate\b[^}]*\}\s*from\s*'\$app\/navigation'/);
	assert.match(
		source,
		/import\s*\{[^}]*\bguardUnsavedNavigation\b[^}]*\}\s*from\s*'#lib\/client\/navigation'/
	);
	assert.match(source, /let\s+savedRideFingerprint\s*=\s*\$state\(''\)/);
	assert.match(
		source,
		/const\s+isRideDetailsDirty\s*=\s*\$derived\(\s*Boolean\(savedRideFingerprint\)\s*&&\s*rideDraftFingerprint\(buildPayload\(\)\)\s*!==\s*savedRideFingerprint\s*\)/s
	);
	assert.match(
		source,
		/const\s+isOccurrenceDraftDirty\s*=\s*\$derived\(\s*hasUnsavedOccurrenceDraft\(/s
	);
	assert.match(
		source,
		/const\s+isOrganizerEmailDirty\s*=\s*\$derived\(\s*hasUnsavedOrganizerEmailDraft\(/s
	);
	assert.match(
		source,
		/const\s+hasUnsavedRideChanges\s*=\s*\$derived\(\s*isRideDetailsDirty\s*\|\|\s*isOccurrenceDraftDirty\s*\|\|\s*isOrganizerEmailDirty\s*\)/s
	);
	assert.match(
		source,
		/beforeNavigate\(\(navigation\)\s*=>\s*\{\s*guardUnsavedNavigation\(navigation,\s*\{\s*shouldWarn:\s*hasUnsavedRideChanges\s*&&\s*!isRideSaving,/s
	);
	// Baseline is initialized on hydration and refreshed after save
	assert.ok(
		(source.match(/savedRideFingerprint\s*=\s*rideDraftFingerprint\(buildPayload\(\)\)/g) || [])
			.length >= 3,
		'savedRideFingerprint should be set on init, auto-timezone sync, and post-save'
	);
	assert.match(source, /window\.addEventListener\('beforeunload',\s*warn\)/);
	assert.match(source, /window\.removeEventListener\('beforeunload',\s*warn\)/);
});

test('Updates Studio derives dirty state in GroupNewsEditorForm and guards navigation, unload, and post switching without double prompting', () => {
	const formSource = readRepoFile('src/lib/components/groups/GroupNewsEditorForm.svelte');
	const pageSource = readRepoFile('src/routes/groups/[slug]/manage/news/+page.svelte');

	// GroupNewsEditorForm dirty derivation, post-save reset, and parent callback
	assert.match(formSource, /\bonDirtyChange\s*=\s*null/);
	assert.match(formSource, /let\s+savedDraftSnapshot\s*=\s*\$state\(/);
	assert.match(formSource, /const\s+isDirty\s*=\s*\$derived\(/);
	assert.match(formSource, /onDirtyChange\?\.\(isDirty\s*&&\s*!isSubmitting\)/);
	assert.match(
		formSource,
		/function\s+handleResetDraft\(event\)[\s\S]*resetConfirmOpen\s*=\s*true;/
	);
	assert.match(formSource, /<ConfirmDialog[\s\S]*bind:open=\{resetConfirmOpen\}/);
	assert.doesNotMatch(formSource, /\bwindow\.confirm\(/);

	// Updates Studio page route, unload, and click guards
	assert.match(pageSource, /import\s*\{[^}]*\bonMount\b[^}]*\}\s*from\s*'svelte'/);
	assert.match(
		pageSource,
		/import\s*\{[^}]*\bbeforeNavigate\b[^}]*\}\s*from\s*'\$app\/navigation'/
	);
	assert.match(
		pageSource,
		/import\s*\{[^}]*\bguardUnsavedNavigation\b[^}]*\}\s*from\s*'#lib\/client\/navigation\.js'/
	);
	assert.match(pageSource, /function\s+handlePostSwitchClick\(event\)/);
	assert.match(pageSource, /class="btn-new"[\s\S]*onclick=\{handlePostSwitchClick\}/);
	assert.match(pageSource, /class="post-card-link"[\s\S]*onclick=\{handlePostSwitchClick\}/);
	assert.match(
		pageSource,
		/onDirtyChange=\{\(dirty\)\s*=>\s*\{\s*editorDirty\s*=\s*Boolean\(dirty\);/
	);
	assert.match(
		pageSource,
		/beforeNavigate\(\(navigation\)\s*=>\s*\{[\s\S]*guardUnsavedNavigation\(/
	);
	assert.match(pageSource, /window\.addEventListener\('beforeunload',\s*warn\)/);
	assert.match(pageSource, /window\.removeEventListener\('beforeunload',\s*warn\)/);
});

test('Social Media Studio tracks composer dirty state, guards closeComposerModal and native dialog oncancel, and wires navigation/unload guards', () => {
	const source = readRepoFile('src/lib/components/groups/GroupSocialManager.svelte');

	assert.match(source, /import\s*\{[^}]*\bbeforeNavigate\b[^}]*\}\s*from\s*'\$app\/navigation'/);
	assert.match(
		source,
		/import\s*\{[^}]*\bguardUnsavedNavigation\b[^}]*\}\s*from\s*'#lib\/client\/navigation'/
	);
	assert.match(source, /let\s+savedComposerSnapshot\s*=\s*\$state\(''\)/);
	assert.match(
		source,
		/const\s+isComposerDirty\s*=\s*\$derived\(\s*composerModalOpen\s*&&\s*!composerReadOnly\s*&&\s*Boolean\(savedComposerSnapshot\)\s*&&\s*serializeComposerSnapshot\(\)\s*!==\s*savedComposerSnapshot\s*\)/s
	);
	assert.match(
		source,
		/function\s+closeComposerModal\(options\s*=\s*\{\}\)[\s\S]*openConfirmDialog\(/
	);
	assert.doesNotMatch(source, /\bwindow\.confirm\(/);
	assert.match(
		source,
		/function\s+handleComposerDialogCancel\(event\)\s*\{\s*event\.preventDefault\(\);\s*closeComposerModal\(\);\s*\}/s
	);
	assert.match(source, /oncancel=\{handleComposerDialogCancel\}/);
	assert.match(source, /onclose=\{\(\)\s*=>\s*closeComposerModal\(\{\s*force:\s*true\s*\}\)\}/);
	assert.match(source, /closeComposerModal\(\{\s*force:\s*true\s*\}\)/);
	assert.match(
		source,
		/beforeNavigate\(\(navigation\)\s*=>\s*\{\s*guardUnsavedNavigation\(navigation,\s*\{\s*shouldWarn:\s*isComposerDirty\s*&&\s*!submittingIntent,/s
	);
	assert.match(source, /window\.addEventListener\('beforeunload',\s*warn\)/);
	assert.match(source, /window\.removeEventListener\('beforeunload',\s*warn\)/);
});

test('guardUnsavedNavigation cancels cross-studio navigation when dirty and allows clean or shallow transitions', () => {
	const studioRoutes = [
		{
			from: 'https://3fp.org/groups/tbag/manage/membership?view=program',
			to: 'https://3fp.org/groups/tbag/manage/accounting',
			message: 'Leave Membership Studio without saving your changes?'
		},
		{
			from: 'https://3fp.org/ride/saturday-coffee/manage',
			to: 'https://3fp.org/ride',
			message: 'Leave Ride Editor without saving your changes?'
		},
		{
			from: 'https://3fp.org/groups/tbag/manage/news?edit=spring-update',
			to: 'https://3fp.org/groups/tbag/manage/email',
			message: 'Leave Updates Studio without saving your changes?'
		},
		{
			from: 'https://3fp.org/groups/tbag/manage/social',
			to: 'https://3fp.org/groups/tbag/manage/presence',
			message: 'Leave Social Media Studio without saving your post?'
		}
	];

	for (const route of studioRoutes) {
		let cancelled = false;
		let promptedMessage = '';
		const blocked = guardUnsavedNavigation(
			{
				shallow: false,
				willUnload: false,
				from: { url: new URL(route.from) },
				to: { url: new URL(route.to) },
				cancel: () => {
					cancelled = true;
				}
			},
			{
				shouldWarn: true,
				message: route.message,
				confirmFn: (msg) => {
					promptedMessage = String(msg ?? '');
					return false;
				}
			}
		);
		assert.equal(blocked, true);
		assert.equal(cancelled, true);
		assert.equal(promptedMessage, route.message);

		// Clean or saving state allows navigation without prompting
		let cleanPrompted = false;
		let cleanCancelled = false;
		const cleanBlocked = guardUnsavedNavigation(
			{
				shallow: false,
				willUnload: false,
				from: { url: new URL(route.from) },
				to: { url: new URL(route.to) },
				cancel: () => {
					cleanCancelled = true;
				}
			},
			{
				shouldWarn: false,
				message: route.message,
				confirmFn: () => {
					cleanPrompted = true;
					return false;
				}
			}
		);
		assert.equal(cleanBlocked, false);
		assert.equal(cleanPrompted, false);
		assert.equal(cleanCancelled, false);
	}
});
