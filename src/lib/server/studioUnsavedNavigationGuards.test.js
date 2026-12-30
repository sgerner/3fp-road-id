import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { compile } from 'svelte/compiler';
import { createUnsavedNavigationGuard } from '#lib/client/navigationCore.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');

/**
 * @param {string} relPath
 */
function readRepoFile(relPath) {
	return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

const STUDIO_FILES = [
	'src/lib/components/ui/UnsavedNavigationDialog.svelte',
	'src/routes/profile/+page.svelte',
	'src/routes/groups/[slug]/manage/membership/+page.svelte',
	'src/routes/groups/[slug]/manage/presence/+page.svelte',
	'src/routes/groups/[slug]/manage/email/+page.svelte',
	'src/lib/components/ride/RideEditor.svelte',
	'src/lib/components/groups/GroupNewsEditorForm.svelte',
	'src/routes/groups/[slug]/manage/news/+page.svelte',
	'src/lib/components/groups/GroupSocialManager.svelte',
	'src/lib/components/learn/LearnAuthoringForm.svelte'
];

test('all guarded studio, profile, and dialog files compile cleanly for client and server targets', () => {
	for (const relPath of STUDIO_FILES) {
		const source = readRepoFile(relPath);
		const filename = path.basename(relPath);
		const clientCompiled = compile(source, { filename, generate: 'client' });
		const serverCompiled = compile(source, { filename, generate: 'server' });
		assert.ok(clientCompiled.js.code.length > 0, `${relPath} should compile for client`);
		assert.ok(serverCompiled.js.code.length > 0, `${relPath} should compile for server`);
	}
});

test('Membership Studio wires createUnsavedNavigationGuard, UnsavedNavigationDialog, and cleaned-up beforeunload', () => {
	const source = readRepoFile('src/routes/groups/[slug]/manage/membership/+page.svelte');

	assert.match(source, /import\s*\{[^}]*\bonMount\b[^}]*\}\s*from\s*'svelte'/);
	assert.match(
		source,
		/import\s*\{[^}]*\bbeforeNavigate\b[^}]*\bgoto\b[^}]*\}\s*from\s*'\$app\/navigation'/
	);
	assert.match(
		source,
		/import\s*\{[^}]*\bcreateUnsavedNavigationGuard\b[^}]*\}\s*from\s*'#lib\/client\/navigation'/
	);
	assert.match(
		source,
		/import\s+UnsavedNavigationDialog\s+from\s+'#lib\/components\/ui\/UnsavedNavigationDialog\.svelte'/
	);
	assert.match(
		source,
		/createUnsavedNavigationGuard\(\{\s*isDirty:\s*\(\)\s*=>\s*isProgramDirty\s*&&\s*!savingProgram\s*&&\s*!busy,/s
	);
	assert.match(
		source,
		/beforeNavigate\(\(navigation\)\s*=>\s*\{\s*unsavedNavigationGuard\.handleBeforeNavigate\(navigation\);/s
	);
	assert.match(source, /<UnsavedNavigationDialog[\s\S]*open=\{leaveConfirmOpen\}/);
	assert.doesNotMatch(source, /\b(?:window|globalThis)\.confirm\b/);
	assert.match(source, /window\.addEventListener\('beforeunload',\s*warn\)/);
	assert.match(source, /window\.removeEventListener\('beforeunload',\s*warn\)/);
});

test('Public Presence Studio and Email Studio wire createUnsavedNavigationGuard, UnsavedNavigationDialog, and beforeunload', () => {
	const presenceSource = readRepoFile('src/routes/groups/[slug]/manage/presence/+page.svelte');
	assert.match(
		presenceSource,
		/import\s*\{[^}]*\bbeforeNavigate\b[^}]*\bgoto\b[^}]*\}\s*from\s*'\$app\/navigation'/
	);
	assert.match(
		presenceSource,
		/import\s*\{[^}]*\bcreateUnsavedNavigationGuard\b[^}]*\}\s*from\s*'#lib\/client\/navigation'/
	);
	assert.match(
		presenceSource,
		/createUnsavedNavigationGuard\(\{\s*isDirty:\s*\(\)\s*=>\s*dirty\s*&&\s*!submitting,/s
	);
	assert.match(presenceSource, /<UnsavedNavigationDialog[\s\S]*open=\{leaveConfirmOpen\}/);
	assert.doesNotMatch(presenceSource, /\b(?:window|globalThis)\.confirm\b/);
	assert.match(presenceSource, /window\.addEventListener\('beforeunload',\s*warn\)/);
	assert.match(presenceSource, /window\.removeEventListener\('beforeunload',\s*warn\)/);

	const emailSource = readRepoFile('src/routes/groups/[slug]/manage/email/+page.svelte');
	assert.match(
		emailSource,
		/import\s*\{[^}]*\bbeforeNavigate\b[^}]*\bgoto\b[^}]*\}\s*from\s*'\$app\/navigation'/
	);
	assert.match(
		emailSource,
		/import\s*\{[^}]*\bcreateUnsavedNavigationGuard\b[^}]*\}\s*from\s*'#lib\/client\/navigation'/
	);
	assert.match(
		emailSource,
		/createUnsavedNavigationGuard\(\{\s*isDirty:\s*\(\)\s*=>\s*dirty\s*&&\s*!busy,/s
	);
	assert.match(emailSource, /<UnsavedNavigationDialog[\s\S]*open=\{leaveConfirmOpen\}/);
	assert.doesNotMatch(emailSource, /\b(?:window|globalThis)\.confirm\b/);
	assert.match(emailSource, /window\.addEventListener\('beforeunload',\s*warn\)/);
	assert.match(emailSource, /window\.removeEventListener\('beforeunload',\s*warn\)/);
});

test('RideEditor tracks savedRideFingerprint alongside occurrence and organizer email drafts and wires UnsavedNavigationDialog', () => {
	const source = readRepoFile('src/lib/components/ride/RideEditor.svelte');

	assert.match(
		source,
		/import\s*\{[^}]*\bbeforeNavigate\b[^}]*\bgoto\b[^}]*\}\s*from\s*'\$app\/navigation'/
	);
	assert.match(
		source,
		/import\s*\{[^}]*\bcreateUnsavedNavigationGuard\b[^}]*\}\s*from\s*'#lib\/client\/navigation'/
	);
	assert.match(
		source,
		/import\s+UnsavedNavigationDialog\s+from\s+'#lib\/components\/ui\/UnsavedNavigationDialog\.svelte'/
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
		/createUnsavedNavigationGuard\(\{\s*isDirty:\s*\(\)\s*=>\s*hasUnsavedRideChanges\s*&&\s*!isRideSaving,/s
	);
	assert.match(
		source,
		/beforeNavigate\(\(navigation\)\s*=>\s*\{\s*unsavedNavigationGuard\.handleBeforeNavigate\(navigation\);/s
	);
	assert.match(source, /<UnsavedNavigationDialog[\s\S]*open=\{leaveConfirmOpen\}/);
	assert.doesNotMatch(source, /\b(?:window|globalThis)\.confirm\b/);
	// Baseline is initialized on hydration and refreshed after save
	assert.ok(
		(source.match(/savedRideFingerprint\s*=\s*rideDraftFingerprint\(buildPayload\(\)\)/g) || [])
			.length >= 3,
		'savedRideFingerprint should be set on init, auto-timezone sync, and post-save'
	);
	assert.match(source, /window\.addEventListener\('beforeunload',\s*warn\)/);
	assert.match(source, /window\.removeEventListener\('beforeunload',\s*warn\)/);
});

test('Updates Studio derives dirty state in GroupNewsEditorForm and guards navigation, unload, and post switching via ConfirmDialog', () => {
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
		/import\s*\{[^}]*\bbeforeNavigate\b[^}]*\bgoto\b[^}]*\}\s*from\s*'\$app\/navigation'/
	);
	assert.match(
		pageSource,
		/import\s*\{[^}]*\bcreateUnsavedNavigationGuard\b[^}]*\}\s*from\s*'#lib\/client\/navigation\.js'/
	);
	assert.match(
		pageSource,
		/import\s+UnsavedNavigationDialog\s+from\s+'#lib\/components\/ui\/UnsavedNavigationDialog\.svelte'/
	);
	assert.match(pageSource, /function\s+handlePostSwitchClick\(event\)/);
	assert.match(pageSource, /unsavedNavigationGuard\.requestNavigation\(/);
	assert.match(pageSource, /class="btn-new"[\s\S]*onclick=\{handlePostSwitchClick\}/);
	assert.match(pageSource, /class="post-card-link"[\s\S]*onclick=\{handlePostSwitchClick\}/);
	assert.match(
		pageSource,
		/onDirtyChange=\{\(dirty\)\s*=>\s*\{\s*editorDirty\s*=\s*Boolean\(dirty\);/
	);
	assert.match(
		pageSource,
		/beforeNavigate\(\(navigation\)\s*=>\s*\{[\s\S]*unsavedNavigationGuard\.handleBeforeNavigate\(navigation\);/
	);
	assert.match(pageSource, /<UnsavedNavigationDialog[\s\S]*open=\{leaveConfirmOpen\}/);
	assert.doesNotMatch(pageSource, /\b(?:window|globalThis)\.confirm\b/);
	assert.match(pageSource, /window\.addEventListener\('beforeunload',\s*warn\)/);
	assert.match(pageSource, /window\.removeEventListener\('beforeunload',\s*warn\)/);
});

test('Social Media Studio tracks composer dirty state, guards closeComposerModal and native dialog oncancel, and wires UnsavedNavigationDialog', () => {
	const source = readRepoFile('src/lib/components/groups/GroupSocialManager.svelte');

	assert.match(
		source,
		/import\s*\{[^}]*\bbeforeNavigate\b[^}]*\bgoto\b[^}]*\}\s*from\s*'\$app\/navigation'/
	);
	assert.match(
		source,
		/import\s*\{[^}]*\bcreateUnsavedNavigationGuard\b[^}]*\}\s*from\s*'#lib\/client\/navigation'/
	);
	assert.match(
		source,
		/import\s+UnsavedNavigationDialog\s+from\s+'#lib\/components\/ui\/UnsavedNavigationDialog\.svelte'/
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
	assert.doesNotMatch(source, /\b(?:window|globalThis)\.confirm\b/);
	assert.match(
		source,
		/function\s+handleComposerDialogCancel\(event\)\s*\{\s*event\.preventDefault\(\);\s*closeComposerModal\(\);\s*\}/s
	);
	assert.match(source, /oncancel=\{handleComposerDialogCancel\}/);
	assert.match(source, /onclose=\{\(\)\s*=>\s*closeComposerModal\(\{\s*force:\s*true\s*\}\)\}/);
	assert.match(source, /closeComposerModal\(\{\s*force:\s*true\s*\}\)/);
	assert.match(
		source,
		/createUnsavedNavigationGuard\(\{\s*isDirty:\s*\(\)\s*=>\s*isComposerDirty\s*&&\s*!submittingIntent,/s
	);
	assert.match(
		source,
		/beforeNavigate\(\(navigation\)\s*=>\s*\{\s*unsavedNavigationGuard\.handleBeforeNavigate\(navigation\);/s
	);
	assert.match(source, /<UnsavedNavigationDialog[\s\S]*open=\{leaveConfirmOpen\}/);
	assert.match(source, /window\.addEventListener\('beforeunload',\s*warn\)/);
	assert.match(source, /window\.removeEventListener\('beforeunload',\s*warn\)/);
});

test('LearnAuthoringForm tracks dirty draft snapshots and wires createUnsavedNavigationGuard, UnsavedNavigationDialog, and cleaned-up beforeunload', () => {
	const source = readRepoFile('src/lib/components/learn/LearnAuthoringForm.svelte');

	assert.match(source, /import\s*\{[^}]*\bonMount\b[^}]*\}\s*from\s*'svelte'/);
	assert.match(
		source,
		/import\s*\{[^}]*\bbeforeNavigate\b[^}]*\bgoto\b[^}]*\}\s*from\s*'\$app\/navigation'/
	);
	assert.match(
		source,
		/import\s*\{[^}]*\bcreateUnsavedNavigationGuard\b[^}]*\}\s*from\s*'#lib\/client\/navigation'/
	);
	assert.match(
		source,
		/import\s+UnsavedNavigationDialog\s+from\s+'#lib\/components\/ui\/UnsavedNavigationDialog\.svelte'/
	);
	assert.match(source, /let\s+titleValue\s*=\s*\$state\(/);
	assert.match(source, /let\s+slugValue\s*=\s*\$state\(/);
	assert.match(source, /bind:value=\{titleValue\}/);
	assert.match(source, /bind:value=\{slugValue\}/);
	assert.match(source, /let\s+savedDraftSnapshot\s*=\s*\$state\(/);
	assert.match(
		source,
		/const\s+isDirty\s*=\s*\$derived\(\s*currentDraftSnapshot\s*!==\s*savedDraftSnapshot\s*\)/
	);
	assert.match(
		source,
		/createUnsavedNavigationGuard\(\{\s*isDirty:\s*\(\)\s*=>\s*isDirty\s*&&\s*!saving,/s
	);
	assert.match(
		source,
		/beforeNavigate\(\(navigation\)\s*=>\s*\{\s*unsavedNavigationGuard\.handleBeforeNavigate\(navigation\);/s
	);
	assert.match(source, /<UnsavedNavigationDialog[\s\S]*open=\{leaveConfirmOpen\}/);
	assert.doesNotMatch(source, /\b(?:window|globalThis)\.confirm\b/);
	assert.match(source, /window\.addEventListener\('beforeunload',\s*warn\)/);
	assert.match(source, /window\.removeEventListener\('beforeunload',\s*warn\)/);
});

test('createUnsavedNavigationGuard cancels cross-studio navigation when dirty, resumes on confirm, and allows clean or shallow transitions', async () => {
	const studioRoutes = [
		{
			from: 'https://3fp.org/groups/tbag/manage/membership?view=program',
			to: 'https://3fp.org/groups/tbag/manage/accounting',
			expectedTarget: '/groups/tbag/manage/accounting'
		},
		{
			from: 'https://3fp.org/ride/saturday-coffee/manage',
			to: 'https://3fp.org/ride',
			expectedTarget: '/ride'
		},
		{
			from: 'https://3fp.org/groups/tbag/manage/news?edit=spring-update',
			to: 'https://3fp.org/groups/tbag/manage/email',
			expectedTarget: '/groups/tbag/manage/email'
		},
		{
			from: 'https://3fp.org/groups/tbag/manage/social',
			to: 'https://3fp.org/groups/tbag/manage/presence',
			expectedTarget: '/groups/tbag/manage/presence'
		},
		{
			from: 'https://3fp.org/learn/new',
			to: 'https://3fp.org/learn',
			expectedTarget: '/learn'
		},
		{
			from: 'https://3fp.org/learn/safe-passing-guide/edit',
			to: 'https://3fp.org/learn/safe-passing-guide',
			expectedTarget: '/learn/safe-passing-guide'
		}
	];

	for (const route of studioRoutes) {
		let dirty = true;
		let dialogOpen = false;
		let cancelled = false;
		/** @type {string[]} */
		const navigated = [];

		/** @type {ReturnType<typeof createUnsavedNavigationGuard>} */
		let guard;
		guard = createUnsavedNavigationGuard({
			isDirty: () => dirty,
			navigate: async (target) => {
				navigated.push(target);
				const resumedCancelled = guard.handleBeforeNavigate({
					type: 'goto',
					shallow: false,
					willUnload: false,
					from: { url: new URL(route.from) },
					to: { url: new URL(route.to) },
					cancel: () => {
						cancelled = true;
					}
				});
				assert.equal(resumedCancelled, false);
			},
			onOpenChange: (open) => {
				dialogOpen = open;
			}
		});

		const blocked = guard.handleBeforeNavigate({
			type: 'link',
			shallow: false,
			willUnload: false,
			from: { url: new URL(route.from) },
			to: { url: new URL(route.to) },
			cancel: () => {
				cancelled = true;
			}
		});
		assert.equal(blocked, true);
		assert.equal(cancelled, true);
		assert.equal(dialogOpen, true);
		assert.equal(guard.getPendingTarget(), route.expectedTarget);

		cancelled = false;
		assert.equal(await guard.confirmLeave(), true);
		assert.deepEqual(navigated, [route.expectedTarget]);
		assert.equal(dialogOpen, false);
		assert.equal(cancelled, false);

		// Clean or saving state allows navigation without opening dialog
		dirty = false;
		let cleanCancelled = false;
		const cleanBlocked = guard.handleBeforeNavigate({
			type: 'link',
			shallow: false,
			willUnload: false,
			from: { url: new URL(route.from) },
			to: { url: new URL(route.to) },
			cancel: () => {
				cleanCancelled = true;
			}
		});
		assert.equal(cleanBlocked, false);
		assert.equal(dialogOpen, false);
		assert.equal(cleanCancelled, false);
	}
});
