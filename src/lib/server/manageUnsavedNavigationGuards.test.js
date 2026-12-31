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

const GUARDED_MANAGE_FILES = [
	'src/routes/merch/manage/+page.svelte',
	'src/routes/volunteer/[slug]/manage/+page.svelte',
	'src/lib/components/volunteer/CommunicationsStep.svelte'
];

test('guarded management routes and CommunicationsStep compile cleanly for client and server targets', () => {
	for (const relPath of GUARDED_MANAGE_FILES) {
		const source = readRepoFile(relPath);
		const filename = path.basename(relPath);
		const clientCompiled = compile(source, { filename, generate: 'client' });
		const serverCompiled = compile(source, { filename, generate: 'server' });
		assert.ok(clientCompiled.js.code.length > 0, `${relPath} should compile for client`);
		assert.ok(serverCompiled.js.code.length > 0, `${relPath} should compile for server`);
	}
});

test('Merch Manager wires dirty tracking, modal/tab/accordion guards, createUnsavedNavigationGuard, UnsavedNavigationDialog, and cleaned-up beforeunload', () => {
	const source = readRepoFile('src/routes/merch/manage/+page.svelte');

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
	assert.match(source, /markFormDirty\('printful'\)/);
	assert.match(source, /markFormDirty\('tax'\)/);
	assert.match(source, /markFormDirty\(`fulfillment:\$\{method\.id\}`\)/);
	assert.match(source, /markFormDirty\(`shippingRule:\$\{method\.id\}`\)/);
	assert.match(source, /markFormDirty\('createFulfillment'\)/);
	assert.match(source, /markFormDirty\('createProduct'\)/);
	assert.match(source, /markFormDirty\('modalProduct'\)/);
	assert.match(source, /markFormDirty\(`modalVariant:\$\{variant\.id\}`\)/);
	assert.match(source, /markFormDirty\('modalNewVariant'\)/);
	assert.match(source, /function\s+beginSavingDirtyForm\(key\)/);
	assert.match(source, /function\s+endSavingDirtyForm\(key\)/);
	assert.match(
		source,
		/function\s+isUnsavedForm\(key\)[\s\S]*?dirtyForms\[key\][\s\S]*?savingDirtyForms\[key\]/
	);
	assert.match(source, /function\s+requestManageTab\(/);
	assert.match(source, /function\s+toggleSettingsAccordion\(/);
	assert.match(source, /function\s+handleProductDialogCancel\(event\)/);
	assert.match(source, /oncancel=\{handleProductDialogCancel\}/);
	assert.match(
		source,
		/createUnsavedNavigationGuard\(\{\s*isDirty:\s*\(\)\s*=>\s*hasUnsavedChanges,/s
	);
	assert.doesNotMatch(source, /\b(?:isSaving|savingFormCount)\b/);
	assert.match(
		source,
		/beforeNavigate\(\(navigation\)\s*=>\s*\{\s*unsavedNavigationGuard\.handleBeforeNavigate\(navigation\);/s
	);
	assert.match(source, /<UnsavedNavigationDialog[\s\S]*open=\{leaveConfirmOpen\}/);
	assert.doesNotMatch(source, /\b(?:window|globalThis)\.confirm\b/);
	assert.match(source, /window\.addEventListener\('beforeunload',\s*warn\)/);
	assert.match(source, /window\.removeEventListener\('beforeunload',\s*warn\)/);
});

test('Volunteer Event Management and CommunicationsStep wire unified dirty tracking, section switch confirmation, UnsavedNavigationDialog, and single beforeunload', () => {
	const pageSource = readRepoFile('src/routes/volunteer/[slug]/manage/+page.svelte');
	const commsSource = readRepoFile('src/lib/components/volunteer/CommunicationsStep.svelte');

	// CommunicationsStep exposes immediateDraftDirty and disables duplicate beforeunload when parent manages it
	assert.match(commsSource, /onImmediateDraftDirtyChange\s*=\s*null/);
	assert.match(commsSource, /manageBeforeUnload\s*=\s*true/);
	assert.match(commsSource, /onImmediateDraftDirtyChange\?\.\(immediateDraftDirty\)/);
	assert.match(
		commsSource,
		/if\s*\(!manageBeforeUnload\s*\|\|\s*typeof window === 'undefined'\)\s*return;/
	);

	// Volunteer manage page wires SMS + immediate draft dirty state, section switch guard, navigation guard, and unified beforeunload
	assert.match(
		pageSource,
		/import\s*\{[^}]*\bbeforeNavigate\b[^}]*\bgoto\b[^}]*\}\s*from\s*'\$app\/navigation'/
	);
	assert.match(
		pageSource,
		/import\s*\{[^}]*\bcreateUnsavedNavigationGuard\b[^}]*\}\s*from\s*'#lib\/client\/navigation'/
	);
	assert.match(
		pageSource,
		/import\s+UnsavedNavigationDialog\s+from\s+'#lib\/components\/ui\/UnsavedNavigationDialog\.svelte'/
	);
	assert.match(pageSource, /const\s+manageSmsDirty\s*=\s*\$derived\(/);
	assert.match(pageSource, /const\s+hasUnsavedCommunicationsChanges\s*=\s*\$derived\(/);
	assert.match(pageSource, /manageBeforeUnload=\{false\}/);
	assert.match(pageSource, /onImmediateDraftDirtyChange=/);
	assert.match(pageSource, /function\s+setActiveSection\(id,\s*options\s*=\s*\{\}\)/);
	assert.match(pageSource, /discardCommunicationsConfirmOpen\s*=\s*true/);
	assert.match(
		pageSource,
		/createUnsavedNavigationGuard\(\{\s*isDirty:\s*\(\)\s*=>\s*hasUnsavedCommunicationsChanges,/s
	);
	assert.match(pageSource, /const\s+manageSmsDirty\s*=\s*\$derived\(\s*!manageSmsSaving\s*&&/);
	assert.doesNotMatch(pageSource, /hasUnsavedCommunicationsChanges\s*&&\s*!manageSmsSaving/);
	assert.match(
		pageSource,
		/beforeNavigate\(\(navigation\)\s*=>\s*\{\s*unsavedNavigationGuard\.handleBeforeNavigate\(navigation\);/s
	);
	assert.match(pageSource, /<UnsavedNavigationDialog[\s\S]*open=\{leaveConfirmOpen\}/);
	assert.doesNotMatch(pageSource, /\b(?:window|globalThis)\.confirm\b/);
	assert.match(pageSource, /window\.addEventListener\('beforeunload',\s*warn\)/);
	assert.match(pageSource, /window\.removeEventListener\('beforeunload',\s*warn\)/);
});

test('createUnsavedNavigationGuard intercepts dirty exits on Merch Manager and Volunteer Event Management routes, recovers on cancel, and resumes on confirm', async () => {
	const routes = [
		{
			from: 'https://3fp.org/merch/manage?tab=settings',
			to: 'https://3fp.org/merch',
			expectedTarget: '/merch'
		},
		{
			from: 'https://3fp.org/volunteer/spring-bike-rodeo/manage',
			to: 'https://3fp.org/volunteer',
			expectedTarget: '/volunteer'
		}
	];

	for (const route of routes) {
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

		// Dirty navigation is intercepted and cancelled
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

		// Cancel recovery closes dialog and does not navigate
		guard.cancelLeave();
		assert.equal(dialogOpen, false);
		assert.equal(guard.getPendingTarget(), null);
		assert.deepEqual(navigated, []);

		// Second attempt followed by confirm resumes navigation cleanly
		cancelled = false;
		const blockedAgain = guard.handleBeforeNavigate({
			type: 'link',
			shallow: false,
			willUnload: false,
			from: { url: new URL(route.from) },
			to: { url: new URL(route.to) },
			cancel: () => {
				cancelled = true;
			}
		});
		assert.equal(blockedAgain, true);
		assert.equal(dialogOpen, true);

		cancelled = false;
		assert.equal(await guard.confirmLeave(), true);
		assert.deepEqual(navigated, [route.expectedTarget]);
		assert.equal(dialogOpen, false);
		assert.equal(cancelled, false);

		// Clean transition bypasses dialog completely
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
