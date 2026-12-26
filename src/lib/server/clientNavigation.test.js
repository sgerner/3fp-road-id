import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {
	buildClientGotoOptions,
	buildDeferredFormUpdateOptions,
	buildShallowQueryUrl,
	buildShallowReplaceGotoOptions,
	createClientNavigationHelpers,
	createUnsavedNavigationGuard,
	isNonShallowNavigation,
	isSamePathnameNavigation
} from '#lib/client/navigationCore.js';

test('SvelteKit 3 option builders emit non-deprecated option keys', () => {
	const formDefault = buildDeferredFormUpdateOptions();
	assert.deepEqual(formDefault, { reset: false, refreshAll: false });
	assert.equal('invalidateAll' in formDefault, false);

	const formReset = buildDeferredFormUpdateOptions({ reset: true });
	assert.deepEqual(formReset, { reset: true, refreshAll: false });

	const formNoNavigate = buildDeferredFormUpdateOptions({ reset: false, navigate: false });
	assert.deepEqual(formNoNavigate, { reset: false, refreshAll: false, navigate: false });
	assert.equal('invalidateAll' in formNoNavigate, false);

	const shallowOpts = buildShallowReplaceGotoOptions({ modal: 'compose' });
	assert.deepEqual(shallowOpts, {
		state: { modal: 'compose' },
		shallow: true,
		replace: true
	});
	assert.equal('replaceState' in shallowOpts, false);

	const gotoOpts = buildClientGotoOptions({ refreshAll: true, replace: true });
	assert.deepEqual(gotoOpts, { refreshAll: true, replace: true });
	assert.equal('invalidateAll' in gotoOpts, false);
	assert.equal('replaceState' in gotoOpts, false);
});

test('completeFormUpdate preserves update -> onSuccess -> refreshAll callback ordering and skips refresh on failure', async () => {
	const events = [];
	const helpers = createClientNavigationHelpers({
		goto: async () => {
			events.push('goto');
		},
		refreshAll: async () => {
			events.push('refreshAll');
		}
	});

	const didComplete = await helpers.completeFormUpdate(
		async (opts) => {
			events.push(['update', opts]);
		},
		{ type: 'success', data: { ok: true } },
		{
			onSuccess: async () => {
				events.push('onSuccess');
			}
		}
	);

	assert.equal(didComplete, true);
	assert.deepEqual(events, [
		['update', { reset: false, refreshAll: false }],
		'onSuccess',
		'refreshAll'
	]);

	events.length = 0;
	const failedResult = { type: 'success', data: { accounting_error: 'Unbalanced journal' } };
	const succeeded = failedResult.type === 'success' && !failedResult.data?.accounting_error;
	const didCompleteIdempotentFailure = await helpers.completeFormUpdate(
		async (opts) => {
			events.push(['update', opts]);
		},
		failedResult,
		{
			reset: succeeded,
			succeeded,
			onSuccess: () => {
				events.push('rotateRequestId');
			}
		}
	);

	assert.equal(didCompleteIdempotentFailure, false);
	assert.deepEqual(events, [['update', { reset: false, refreshAll: false }]]);

	events.length = 0;
	const didCompleteWithoutUpdateFn = await helpers.completeFormUpdate(
		null,
		{ type: 'success' },
		{
			reset: true,
			onSuccess: () => {
				events.push('rotated');
			}
		}
	);
	assert.equal(didCompleteWithoutUpdateFn, true);
	assert.deepEqual(events, ['rotated', 'refreshAll']);

	events.length = 0;
	await helpers.applyFormUpdate(
		async (opts) => {
			events.push(['apply', opts]);
		},
		{ reset: false, navigate: false }
	);
	assert.deepEqual(events, [['apply', { reset: false, refreshAll: false, navigate: false }]]);
});

test('replaceShallowQueryParam updates query parameters in place via shallow goto and no-ops without href', async () => {
	const calls = [];
	const helpers = createClientNavigationHelpers({
		goto: async (url, opts) => {
			calls.push({ url: url.toString(), opts });
		},
		refreshAll: async () => {},
		getHref: () => 'https://3fp.org/groups/tbag/manage/email?foo=1'
	});

	await helpers.replaceShallowQueryParam('view', 'review');
	assert.deepEqual(calls, [
		{
			url: 'https://3fp.org/groups/tbag/manage/email?foo=1&view=review',
			opts: { state: {}, shallow: true, replace: true }
		}
	]);

	const cleared = buildShallowQueryUrl(
		'https://3fp.org/groups/tbag/manage/site?view=appearance&editor=1',
		'view',
		null
	);
	assert.equal(cleared.toString(), 'https://3fp.org/groups/tbag/manage/site?editor=1');

	const ssrHelpers = createClientNavigationHelpers({
		goto: async () => {
			throw new Error('should not navigate without href');
		},
		refreshAll: async () => {},
		getHref: () => undefined
	});
	assert.equal(ssrHelpers.replaceShallowQueryParam('view', 'compose'), undefined);
});

test('navigationCore does not default any navigation guard to globalThis.confirm or window.confirm', () => {
	const coreSource = fs.readFileSync(
		new URL('../client/navigationCore.js', import.meta.url),
		'utf8'
	);
	assert.doesNotMatch(coreSource, /\bglobalThis\.confirm\b/);
	assert.doesNotMatch(coreSource, /\bwindow\.confirm\(/);
});

test('createUnsavedNavigationGuard skips shallow, willUnload, clean, and same-pathname jumps while cancelling and resuming dirty exits', async () => {
	assert.equal(isNonShallowNavigation({ shallow: true }), false);
	assert.equal(isNonShallowNavigation({ shallow: false }), true);
	assert.equal(
		isSamePathnameNavigation({
			from: { url: new URL('https://3fp.org/profile#profile') },
			to: { url: new URL('https://3fp.org/profile#road-id') }
		}),
		true
	);

	let dirty = false;
	let dialogOpen = false;
	let cancelCount = 0;
	let shouldFailNavigate = false;
	/** @type {string[]} */
	const navigatedTargets = [];
	/** @type {number[]} */
	const traversedDeltas = [];

	/**
	 * @param {{
	 *   type?: string;
	 *   delta?: number | null;
	 *   shallow?: boolean;
	 *   willUnload?: boolean;
	 *   from?: string;
	 *   to?: string | null;
	 * }} [overrides]
	 */
	const createNavigation = ({
		type = 'link',
		delta = null,
		shallow = false,
		willUnload = false,
		from = 'https://3fp.org/profile#road-id',
		to = 'https://3fp.org/roadid/qr-9x4m2k7p'
	} = {}) => ({
		type,
		delta,
		shallow,
		willUnload,
		from: { url: new URL(from) },
		to: to === null ? null : { url: new URL(to) },
		cancel: () => {
			cancelCount += 1;
		}
	});

	/** @type {ReturnType<typeof createUnsavedNavigationGuard>} */
	let guard;
	guard = createUnsavedNavigationGuard({
		isDirty: () => dirty,
		skipSamePathname: true,
		navigate: async (target) => {
			navigatedTargets.push(target);
			if (shouldFailNavigate) {
				throw new Error('navigation failed');
			}
			const resumedCancelled = guard.handleBeforeNavigate(
				createNavigation({ type: 'goto', to: `https://3fp.org${target}` })
			);
			assert.equal(resumedCancelled, false);
		},
		traverseHistory: (delta) => {
			traversedDeltas.push(delta);
		},
		onOpenChange: (open) => {
			dialogOpen = open;
		}
	});

	// Clean navigation never prompts or cancels
	assert.equal(guard.handleBeforeNavigate(createNavigation()), false);
	assert.equal(cancelCount, 0);
	assert.equal(dialogOpen, false);

	// Dirty state skips shallow, willUnload, same-pathname hash, and same-pathname query when skipSamePathname is true
	dirty = true;
	assert.equal(guard.handleBeforeNavigate(createNavigation({ shallow: true })), false);
	assert.equal(guard.handleBeforeNavigate(createNavigation({ willUnload: true })), false);
	assert.equal(
		guard.handleBeforeNavigate(
			createNavigation({
				from: 'https://3fp.org/profile#profile',
				to: 'https://3fp.org/profile#road-id'
			})
		),
		false
	);
	assert.equal(
		guard.handleBeforeNavigate(
			createNavigation({
				from: 'https://3fp.org/profile?claimed=BAND0001#road-id',
				to: 'https://3fp.org/profile#sms'
			})
		),
		false
	);
	assert.equal(cancelCount, 0);
	assert.equal(dialogOpen, false);

	// Cross-route exit cancels and opens dialog
	assert.equal(guard.handleBeforeNavigate(createNavigation()), true);
	assert.equal(cancelCount, 1);
	assert.equal(dialogOpen, true);
	assert.equal(guard.getPendingTarget(), '/roadid/qr-9x4m2k7p');

	// Cancelling keeps user on page without navigating
	guard.cancelLeave();
	assert.equal(dialogOpen, false);
	assert.equal(guard.getPendingTarget(), null);
	assert.equal(await guard.confirmLeave(), false);
	assert.deepEqual(navigatedTargets, []);

	// Confirming resumes navigation via goto once without double-prompting
	assert.equal(guard.handleBeforeNavigate(createNavigation()), true);
	assert.equal(cancelCount, 2);
	assert.equal(await guard.confirmLeave(), true);
	assert.deepEqual(navigatedTargets, ['/roadid/qr-9x4m2k7p']);
	assert.equal(dialogOpen, false);
	assert.equal(cancelCount, 2);

	// Failed navigation resets bypass state in finally so subsequent exits remain guarded
	assert.equal(guard.handleBeforeNavigate(createNavigation({ to: 'https://3fp.org/ride' })), true);
	shouldFailNavigate = true;
	await assert.rejects(() => guard.confirmLeave(), /navigation failed/);
	assert.equal(dialogOpen, false);
	assert.equal(guard.getPendingTarget(), null);
	shouldFailNavigate = false;
	assert.equal(
		guard.handleBeforeNavigate(createNavigation({ to: 'https://3fp.org/groups' })),
		true
	);
	guard.cancelLeave();

	// Popstate history traversal cancels and resumes via traverseHistory(delta) with one-shot bypass
	assert.equal(
		guard.handleBeforeNavigate(
			createNavigation({
				type: 'popstate',
				delta: -1,
				to: 'https://3fp.org/groups'
			})
		),
		true
	);
	assert.equal(await guard.confirmLeave(), true);
	assert.deepEqual(traversedDeltas, [-1]);
	assert.equal(
		guard.handleBeforeNavigate(
			createNavigation({
				type: 'popstate',
				delta: -1,
				to: 'https://3fp.org/groups'
			})
		),
		false
	);
});

test('createUnsavedNavigationGuard supports requestNavigation for same-pathname query switches with onConfirm callback', async () => {
	let dirty = true;
	let dialogOpen = false;
	let clickCancelled = false;
	let confirmedCallbackCount = 0;
	/** @type {string[]} */
	const navigatedTargets = [];

	/** @type {ReturnType<typeof createUnsavedNavigationGuard>} */
	let guard;
	guard = createUnsavedNavigationGuard({
		isDirty: () => dirty,
		navigate: async (target) => {
			navigatedTargets.push(target);
			const reentrantCancelled = guard.handleBeforeNavigate({
				type: 'goto',
				shallow: false,
				willUnload: false,
				from: { url: new URL('https://3fp.org/groups/tbag/manage/news') },
				to: { url: new URL(`https://3fp.org${target}`) },
				cancel: () => {
					throw new Error('resumed post switch must not be cancelled');
				}
			});
			assert.equal(reentrantCancelled, false);
		},
		onOpenChange: (open) => {
			dialogOpen = open;
		}
	});

	const intercepted = guard.requestNavigation(
		'/groups/tbag/manage/news?edit=spring-rollout#update-title-field',
		{
			cancel: () => {
				clickCancelled = true;
			},
			onConfirm: () => {
				confirmedCallbackCount += 1;
			}
		}
	);
	assert.equal(intercepted, true);
	assert.equal(clickCancelled, true);
	assert.equal(dialogOpen, true);
	assert.equal(confirmedCallbackCount, 0);

	assert.equal(await guard.confirmLeave(), true);
	assert.equal(confirmedCallbackCount, 1);
	assert.deepEqual(navigatedTargets, [
		'/groups/tbag/manage/news?edit=spring-rollout#update-title-field'
	]);
	assert.equal(dialogOpen, false);

	// Clean state does not intercept requestNavigation
	dirty = false;
	assert.equal(
		guard.requestNavigation('/groups/tbag/manage/news', {
			cancel: () => {
				throw new Error('clean click must not be cancelled');
			}
		}),
		false
	);
});

test('post-mutation and location-replacement helpers map refreshAll and replace consistently', async () => {
	const calls = [];
	const helpers = createClientNavigationHelpers({
		goto: async (url, opts) => {
			calls.push({ url, opts });
		},
		refreshAll: async () => {
			calls.push({ refreshAll: true });
		}
	});

	await helpers.navigateAfterMutation('/ride/friday-social', { replace: false });
	await helpers.navigateAfterMutation('/ride/friday-social/manage');
	await helpers.replaceClientLocation('/groups/tbag/manage/edit');
	await helpers.refreshPageData();

	assert.deepEqual(calls, [
		{ url: '/ride/friday-social', opts: { refreshAll: true, replace: false } },
		{ url: '/ride/friday-social/manage', opts: { refreshAll: true, replace: true } },
		{ url: '/groups/tbag/manage/edit', opts: { refreshAll: false, replace: true } },
		{ refreshAll: true }
	]);
});
