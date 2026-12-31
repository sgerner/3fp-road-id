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
	'src/routes/groups/new/+page.svelte',
	'src/routes/groups/[slug]/manage/accounting/+page.svelte',
	'src/routes/groups/[slug]/membership/+page.svelte',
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

test('Group creation route wires createUnsavedNavigationGuard, UnsavedNavigationDialog, cleaned-up beforeunload, and native POST submit bypass', () => {
	const source = readRepoFile('src/routes/groups/new/+page.svelte');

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
	assert.match(source, /function\s+serializeGroupDraftSnapshot\(\)/);
	assert.match(
		source,
		/createUnsavedNavigationGuard\(\{\s*isDirty:\s*\(\)\s*=>\s*isDirty\s*&&\s*!submitting,/s
	);
	assert.match(
		source,
		/beforeNavigate\(\(navigation\)\s*=>\s*\{\s*unsavedNavigationGuard\.handleBeforeNavigate\(navigation\);/s
	);
	assert.match(
		source,
		/<form[\s\S]*method="POST"[\s\S]*onsubmit=\{\(\)\s*=>\s*\{\s*submitting\s*=\s*true;\s*\}\}/
	);
	assert.match(source, /<UnsavedNavigationDialog[\s\S]*open=\{leaveConfirmOpen\}/);
	assert.doesNotMatch(source, /\b(?:window|globalThis)\.confirm\b/);
	assert.match(source, /window\.addEventListener\('beforeunload',\s*warn\)/);
	assert.match(source, /window\.removeEventListener\('beforeunload',\s*warn\)/);
});

test('Group accounting workspace wires createUnsavedNavigationGuard, tab-switch interception, UnsavedNavigationDialog, and cleaned-up beforeunload', () => {
	const source = readRepoFile('src/routes/groups/[slug]/manage/accounting/+page.svelte');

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
		/createUnsavedNavigationGuard\(\{\s*isDirty:\s*\(\)\s*=>\s*hasUnsavedChanges,/s
	);
	assert.doesNotMatch(source, /submittingFormCount/);
	assert.match(source, /if\s*\(!hasUnsavedChanges\)\s*return;/);
	assert.match(
		source,
		/function\s+setActiveTab\([\s\S]*unsavedNavigationGuard\.requestNavigation\(target,[\s\S]*if\s*\(intercepted\)\s*\{\s*return;\s*\}[\s\S]*activeTab\s*=\s*tabId;/
	);
	assert.match(
		source,
		/beforeNavigate\(\(navigation\)\s*=>\s*\{[\s\S]*unsavedNavigationGuard\.handleBeforeNavigate\(navigation\);/
	);
	for (const formKey of [
		'recordMoney',
		'transfer',
		'openingBalance',
		'createAccount',
		'mercury',
		'journal',
		'saveSettings'
	]) {
		assert.match(source, new RegExp(`markFormDirty\\('${formKey}'\\)`));
	}
	assert.match(source, /<UnsavedNavigationDialog[\s\S]*open=\{leaveConfirmOpen\}/);
	assert.doesNotMatch(source, /\b(?:window|globalThis)\.confirm\b/);
	assert.match(source, /window\.addEventListener\('beforeunload',\s*warn\)/);
	assert.match(source, /window\.removeEventListener\('beforeunload',\s*warn\)/);
});

test('Public membership route wires createUnsavedNavigationGuard, UnsavedNavigationDialog, cleaned-up beforeunload, and submit/checkout/magic-link bypasses', () => {
	const source = readRepoFile('src/routes/groups/[slug]/membership/+page.svelte');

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
	assert.match(source, /function\s+serializeMembershipDraftSnapshot\(\)/);
	assert.match(source, /selectedTierId:\s*String\(selectedTierId\s*\|\|\s*''\)/);
	assert.match(source, /selectedBillingInterval:\s*String\(selectedBillingInterval\s*\|\|\s*''\)/);
	assert.match(
		source,
		/createUnsavedNavigationGuard\(\{\s*isDirty:\s*\(\)\s*=>\s*isDraftDirty\s*&&\s*!busy\s*&&\s*!guestMagicLinkBusy\s*&&\s*!memberActionBusy,/s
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

test('createUnsavedNavigationGuard intercepts dirty accounting tab switches without mutating activeTab on cancel and allows clean pagination', async () => {
	let activeTab = 'enter';
	let dirty = true;
	let dialogOpen = false;
	/** @type {string[]} */
	const navigated = [];

	/** @type {ReturnType<typeof createUnsavedNavigationGuard>} */
	let guard;
	guard = createUnsavedNavigationGuard({
		isDirty: () => dirty,
		navigate: async (target) => {
			navigated.push(target);
			const resumedBlocked = guard.handleBeforeNavigate({
				type: 'goto',
				shallow: false,
				willUnload: false,
				from: { url: new URL('https://3fp.org/groups/tbag/manage/accounting?tab=enter') },
				to: { url: new URL(target, 'https://3fp.org') },
				cancel: () => {
					throw new Error('resumed navigation should not be cancelled');
				}
			});
			assert.equal(resumedBlocked, false);
		},
		onOpenChange: (open) => {
			dialogOpen = open;
		}
	});

	// Dirty tab switch is intercepted before activeTab changes
	const intercepted = guard.requestNavigation('/groups/tbag/manage/accounting?tab=reports', {
		onConfirm: () => {
			dirty = false;
			activeTab = 'reports';
		}
	});
	assert.equal(intercepted, true);
	assert.equal(dialogOpen, true);
	assert.equal(activeTab, 'enter');

	// Cancelling preserves activeTab and dirty draft
	guard.cancelLeave();
	assert.equal(dialogOpen, false);
	assert.equal(activeTab, 'enter');
	assert.equal(dirty, true);
	assert.deepEqual(navigated, []);

	// Confirming runs onConfirm, resets dirty state, updates activeTab, and navigates
	const interceptedAgain = guard.requestNavigation('/groups/tbag/manage/accounting?tab=reports', {
		onConfirm: () => {
			dirty = false;
			activeTab = 'reports';
		}
	});
	assert.equal(interceptedAgain, true);
	assert.equal(await guard.confirmLeave(), true);
	assert.equal(activeTab, 'reports');
	assert.equal(dirty, false);
	assert.equal(dialogOpen, false);
	assert.deepEqual(navigated, ['/groups/tbag/manage/accounting?tab=reports']);

	// Clean pagination proceeds immediately without opening the dialog
	let paginationCancelled = false;
	const paginationBlocked = guard.handleBeforeNavigate({
		type: 'goto',
		shallow: false,
		willUnload: false,
		from: { url: new URL('https://3fp.org/groups/tbag/manage/accounting?tab=banking') },
		to: {
			url: new URL('https://3fp.org/groups/tbag/manage/accounting?tab=banking&bankReviewPage=2')
		},
		cancel: () => {
			paginationCancelled = true;
		}
	});
	assert.equal(paginationBlocked, false);
	assert.equal(paginationCancelled, false);
	assert.equal(dialogOpen, false);
});
