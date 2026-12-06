import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { loadGroupStripeConnection } from './groupStripeConnection.js';

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === '$app/env/private' || specifier === '$app/env/public') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const PUBLIC_URL_BASE = "https://3fp.org"; export const PUBLIC_SUPABASE_URL = "https://example.supabase.co"; export const PUBLIC_SUPABASE_ANON_KEY = "anon"; export const PUBLIC_STRIPE_PUBLISHABLE_KEY = "";'
			};
		}
		if (specifier.startsWith('#lib/') && !path.extname(specifier)) {
			return nextResolve(
				pathToFileURL(path.resolve('src/lib', `${specifier.slice(5)}.js`)).href,
				context
			);
		}
		return nextResolve(specifier, context);
	}
});

const {
	autoMatchFeedItems,
	buildAccountingReportCsv,
	matchFeedItemToEntry,
	postFeedItem,
	publishSnapshot,
	resolveAccountingReportWindow,
	saveSettings,
	updateTransaction
} = await import('./groupAccounting.js');
const { filterAccountingReportCsv } = await import('./groupAccountingExport.js');

function createSupabaseStub(donationAccount) {
	return {
		from(table) {
			assert.equal(table, 'donation_accounts');
			const filters = {};
			return {
				select(columns) {
					assert.equal(columns, 'stripe_account_id, charges_enabled');
					return this;
				},
				eq(column, value) {
					filters[column] = value;
					return this;
				},
				maybeSingle() {
					assert.equal(filters.group_id, 'group_1');
					return { data: donationAccount, error: null };
				}
			};
		}
	};
}

test('loadGroupStripeConnection reports a linked Stripe account', async () => {
	const connection = await loadGroupStripeConnection({
		group: { id: 'group_1' },
		serviceSupabase: createSupabaseStub({
			stripe_account_id: 'acct_123',
			charges_enabled: true
		})
	});

	assert.deepEqual(connection, {
		connected: true,
		charges_enabled: true,
		stripe_account_id: 'acct_123'
	});
});

test('loadGroupStripeConnection reports an unlinked group as disconnected', async () => {
	const connection = await loadGroupStripeConnection({
		group: { id: 'group_1' },
		serviceSupabase: createSupabaseStub(null)
	});

	assert.deepEqual(connection, {
		connected: false,
		charges_enabled: false,
		stripe_account_id: null
	});
});

const TEST_ACCOUNTS = [
	{
		id: 'acc_checking',
		code: '1000',
		name: 'Checking',
		kind: 'asset',
		normal_side: 'debit',
		display_group: 'Where money lives',
		is_archived: false,
		sort_order: 10
	},
	{
		id: 'acc_card',
		code: '2010',
		name: 'Credit Card',
		kind: 'liability',
		normal_side: 'credit',
		display_group: 'What we owe',
		is_archived: false,
		sort_order: 110
	},
	{
		id: 'acc_donations',
		code: '4000',
		name: 'Donations',
		kind: 'income',
		normal_side: 'credit',
		display_group: 'Money in',
		is_archived: false,
		sort_order: 200
	},
	{
		id: 'acc_supplies',
		code: '5010',
		name: 'Supplies',
		kind: 'expense',
		normal_side: 'debit',
		display_group: 'Money out',
		is_archived: false,
		sort_order: 310
	}
];

/**
 * @param {Record<string, any>} [options]
 */
function createAccountingAuthMock({
	settings = { currency: 'usd', public_reports_enabled: true, fiscal_year_start_month: 1 },
	accounts = TEST_ACCOUNTS,
	feedItem = null,
	feedItems = [],
	matchedFeedItems = [],
	entriesById = {},
	existingBankFeedEntry = null,
	entriesList = [],
	linesList = [],
	existingDuplicateMatch = null,
	budgets = []
} = {}) {
	/** @type {Array<Record<string, any>>} */
	const operations = [];

	const serviceSupabase = {
		/**
		 * @param {string} name
		 * @param {Record<string, any>} args
		 */
		async rpc(name, args) {
			operations.push({ action: 'rpc', name, args });
			return { data: { ok: true }, error: null };
		},
		from(table) {
			/** @type {Record<string, any>} */
			const state = {
				table,
				action: 'select',
				columns: '*',
				payload: null,
				eq: {},
				neq: {},
				in: {},
				is: {},
				not: {}
			};

			const resolveList = () => {
				if (table === 'group_accounting_accounts') return { data: accounts, error: null };
				if (table === 'group_accounting_entries') return { data: entriesList, error: null };
				if (table === 'group_accounting_lines') return { data: linesList, error: null };
				if (table === 'group_accounting_budgets') {
					operations.push({ ...state });
					return { data: budgets, error: null };
				}
				if (table === 'group_accounting_public_reports') return { data: [], error: null };
				if (table === 'group_accounting_bank_feed_items') {
					if (state.not.matched_entry_id) return { data: matchedFeedItems, error: null };
					return { data: feedItems, error: null };
				}
				return { data: [], error: null };
			};

			const resolveSingle = () => {
				if (state.action === 'update') {
					operations.push({ ...state });
					return { data: { id: state.eq.id || 'updated_1' }, error: null };
				}
				if (table === 'group_accounting_settings') return { data: settings, error: null };
				if (table === 'group_accounting_bank_feed_items') {
					if (state.eq.matched_entry_id) {
						operations.push({ ...state, action: 'duplicate_check' });
						return { data: existingDuplicateMatch, error: null };
					}
					return { data: feedItem, error: null };
				}
				if (table === 'group_accounting_entries') {
					if (state.eq.source === 'bank_feed') return { data: existingBankFeedEntry, error: null };
					return { data: entriesById[state.eq.id] ?? null, error: null };
				}
				return { data: null, error: null };
			};

			const builder = {
				select(columns = '*') {
					if (state.action === 'select') state.columns = columns;
					return builder;
				},
				upsert(payload) {
					state.action = 'upsert';
					state.payload = payload;
					operations.push({ ...state });
					return builder;
				},
				insert(payload) {
					state.action = 'insert';
					state.payload = payload;
					operations.push({ ...state });
					return builder;
				},
				update(payload) {
					state.action = 'update';
					state.payload = payload;
					return builder;
				},
				eq(column, value) {
					state.eq[column] = value;
					return builder;
				},
				neq(column, value) {
					state.neq[column] = value;
					return builder;
				},
				in(column, values) {
					state.in[column] = values;
					return builder;
				},
				is(column, value) {
					state.is[column] = value;
					return builder;
				},
				not(column, operator, value) {
					state.not[column] = { operator, value };
					return builder;
				},
				lte() {
					return builder;
				},
				like() {
					return builder;
				},
				order() {
					return builder;
				},
				range(fromRow) {
					if (fromRow > 0) return Promise.resolve({ data: [], error: null });
					return Promise.resolve(resolveList());
				},
				maybeSingle() {
					return Promise.resolve(resolveSingle());
				},
				single() {
					return Promise.resolve(resolveSingle());
				},
				then(onFulfilled, onRejected) {
					if (state.action === 'update') {
						operations.push({ ...state });
						return Promise.resolve({ data: null, error: null }).then(onFulfilled, onRejected);
					}
					if (state.action === 'insert' || state.action === 'upsert') {
						return Promise.resolve({ data: state.payload, error: null }).then(
							onFulfilled,
							onRejected
						);
					}
					return Promise.resolve(resolveList()).then(onFulfilled, onRejected);
				}
			};
			return builder;
		}
	};

	return {
		auth: {
			group: { id: 'group_1', slug: 'bike-club', name: 'Bike Club' },
			userId: 'user_1',
			serviceSupabase
		},
		operations
	};
}

function formDataFrom(entries) {
	const formData = new FormData();
	for (const [key, value] of Object.entries(entries)) {
		if (value !== undefined && value !== null) formData.set(key, String(value));
	}
	return formData;
}

test('postFeedItem enforces provider guards and confirms pre-matched entries with optimistic status filters', async () => {
	const baseItem = {
		id: 'feed_1',
		amount_cents: 2500,
		currency: 'usd',
		status: 'matched',
		matched_entry_id: 'entry_1',
		account_id: null,
		suggested_account_id: 'acc_donations',
		provider_status: 'posted',
		provider_correction_pending: false
	};
	const postedEntry = {
		id: 'entry_1',
		entry_date: '2026-08-05',
		amount_cents: 2500,
		currency: 'usd',
		status: 'posted',
		lines: [
			{ account_id: 'acc_checking', debit_cents: 2500, credit_cents: 0 },
			{ account_id: 'acc_donations', debit_cents: 0, credit_cents: 2500 }
		]
	};

	for (const blockedPatch of [
		{ provider_correction_pending: true },
		{ provider_status: 'pending' },
		{ provider_status: 'reversed' }
	]) {
		const { auth } = createAccountingAuthMock({
			feedItem: { ...baseItem, ...blockedPatch }
		});
		await assert.rejects(
			() => postFeedItem(auth, formDataFrom({ feedItemId: 'feed_1' })),
			/Review the provider status or correction before posting this activity\./
		);
	}

	const unposted = createAccountingAuthMock({
		feedItem: baseItem,
		entriesById: { entry_1: { ...postedEntry, status: 'void' } }
	});
	await assert.rejects(
		() => postFeedItem(unposted.auth, formDataFrom({ feedItemId: 'feed_1' })),
		/The matched transaction is no longer available\. Choose another match\./
	);

	const badAmount = createAccountingAuthMock({
		feedItem: baseItem,
		entriesById: { entry_1: { ...postedEntry, amount_cents: 3000 } }
	});
	await assert.rejects(
		() => postFeedItem(badAmount.auth, formDataFrom({ feedItemId: 'feed_1' })),
		/Matched transactions must have the same amount\./
	);

	const badCurrency = createAccountingAuthMock({
		feedItem: baseItem,
		entriesById: { entry_1: { ...postedEntry, currency: 'eur' } }
	});
	await assert.rejects(
		() => postFeedItem(badCurrency.auth, formDataFrom({ feedItemId: 'feed_1' })),
		/Matched transactions must use the same currency\./
	);

	const badCategory = createAccountingAuthMock({
		feedItem: baseItem,
		entriesById: { entry_1: postedEntry }
	});
	await assert.rejects(
		() =>
			postFeedItem(
				badCategory.auth,
				formDataFrom({ feedItemId: 'feed_1', categoryAccountId: 'acc_missing' })
			),
		/Choose a valid category\./
	);

	const valid = createAccountingAuthMock({
		feedItem: baseItem,
		entriesById: { entry_1: postedEntry }
	});
	await postFeedItem(valid.auth, formDataFrom({ feedItemId: 'feed_1' }));
	const feedUpdate = valid.operations.find(
		(op) => op.table === 'group_accounting_bank_feed_items' && op.action === 'update'
	);
	assert.ok(feedUpdate);
	assert.deepEqual(feedUpdate.payload, {
		status: 'posted',
		account_id: 'acc_checking',
		suggested_account_id: 'acc_donations'
	});
	assert.deepEqual(feedUpdate.in.status, ['needs_review', 'matched']);
	assert.equal(
		valid.operations.some((op) => op.table === 'group_accounting_audit_events'),
		false
	);
});

test('postFeedItem links an existing bank_feed entry with caller-specific errors and without status filter', async () => {
	const feedItem = {
		id: 'feed_2',
		amount_cents: -1800,
		currency: 'usd',
		status: 'needs_review',
		matched_entry_id: null,
		account_id: 'acc_checking',
		provider_status: 'posted',
		provider_correction_pending: false
	};
	const existingEntry = {
		id: 'entry_existing',
		entry_date: '2026-08-06',
		amount_cents: 1800,
		currency: 'usd',
		status: 'posted',
		lines: [
			{ account_id: 'acc_supplies', debit_cents: 1800, credit_cents: 0 },
			{ account_id: 'acc_checking', debit_cents: 0, credit_cents: 1800 }
		]
	};
	const form = () =>
		formDataFrom({
			feedItemId: 'feed_2',
			accountId: 'acc_checking',
			categoryAccountId: 'acc_supplies'
		});

	const unposted = createAccountingAuthMock({
		feedItem,
		existingBankFeedEntry: { ...existingEntry, status: 'draft' }
	});
	await assert.rejects(
		() => postFeedItem(unposted.auth, form()),
		/existing transaction is not posted/
	);

	const wrongAmount = createAccountingAuthMock({
		feedItem,
		existingBankFeedEntry: { ...existingEntry, amount_cents: 1900 }
	});
	await assert.rejects(
		() => postFeedItem(wrongAmount.auth, form()),
		/existing transaction has a different amount/
	);

	const wrongCurrency = createAccountingAuthMock({
		feedItem,
		existingBankFeedEntry: { ...existingEntry, currency: 'cad' }
	});
	await assert.rejects(
		() => postFeedItem(wrongCurrency.auth, form()),
		/existing transaction uses a different currency/
	);

	const valid = createAccountingAuthMock({
		feedItem,
		existingBankFeedEntry: existingEntry
	});
	await postFeedItem(valid.auth, form());
	const feedUpdate = valid.operations.find(
		(op) => op.table === 'group_accounting_bank_feed_items' && op.action === 'update'
	);
	assert.ok(feedUpdate);
	assert.deepEqual(feedUpdate.payload, {
		status: 'posted',
		matched_entry_id: 'entry_existing',
		account_id: 'acc_checking',
		suggested_account_id: 'acc_supplies'
	});
	assert.equal(feedUpdate.in.status, undefined);
});

test('matchFeedItemToEntry rejects duplicates, updates feed status optimistically, and records match audit events', async () => {
	const feedItem = {
		id: 'feed_3',
		amount_cents: -4200,
		currency: 'usd',
		status: 'needs_review',
		account_id: null
	};
	const entry = {
		id: 'entry_3',
		entry_date: '2026-08-07',
		amount_cents: 4200,
		currency: 'usd',
		status: 'posted',
		lines: [
			{ account_id: 'acc_supplies', debit_cents: 4200, credit_cents: 0 },
			{ account_id: 'acc_card', debit_cents: 0, credit_cents: 4200 }
		]
	};
	const form = () => formDataFrom({ feedItemId: 'feed_3', entryId: 'entry_3' });

	const unposted = createAccountingAuthMock({
		feedItem,
		entriesById: { entry_3: { ...entry, status: 'void' } }
	});
	await assert.rejects(
		() => matchFeedItemToEntry(unposted.auth, form()),
		/Only posted transactions can be matched\./
	);

	const duplicate = createAccountingAuthMock({
		feedItem,
		entriesById: { entry_3: entry },
		existingDuplicateMatch: { id: 'feed_other' }
	});
	await assert.rejects(
		() => matchFeedItemToEntry(duplicate.auth, form()),
		/already matched to another bank import/
	);

	const valid = createAccountingAuthMock({
		feedItem,
		entriesById: { entry_3: entry }
	});
	await matchFeedItemToEntry(valid.auth, form());

	const duplicateCheck = valid.operations.find((op) => op.action === 'duplicate_check');
	assert.ok(duplicateCheck);
	assert.equal(duplicateCheck.eq.matched_entry_id, 'entry_3');
	assert.equal(duplicateCheck.eq.account_id, 'acc_card');
	assert.equal(duplicateCheck.neq.id, 'feed_3');
	assert.deepEqual(duplicateCheck.in.status, ['matched', 'posted']);

	const feedUpdate = valid.operations.find(
		(op) => op.table === 'group_accounting_bank_feed_items' && op.action === 'update'
	);
	assert.ok(feedUpdate);
	assert.deepEqual(feedUpdate.payload, {
		status: 'posted',
		matched_entry_id: 'entry_3',
		account_id: 'acc_card',
		match_confidence: 1,
		match_reason: 'Matched manually during bank review'
	});
	assert.deepEqual(feedUpdate.in.status, ['needs_review', 'matched']);

	const auditInsert = valid.operations.find(
		(op) => op.table === 'group_accounting_audit_events' && op.action === 'insert'
	);
	assert.ok(auditInsert);
	assert.equal(auditInsert.payload.event_type, 'match');
	assert.equal(auditInsert.payload.entity_type, 'bank_feed_item');
	assert.equal(auditInsert.payload.entity_id, 'feed_3');
	assert.deepEqual(auditInsert.payload.after_json, { matched_entry_id: 'entry_3' });
});

test('saveSettings, publishSnapshot, and autoMatchFeedItems share visibility checkbox parsing and provider guards', async () => {
	const settingsRun = createAccountingAuthMock();
	await saveSettings(
		settingsRun.auth,
		formDataFrom({
			fiscalYearStartMonth: '7',
			publicReportsEnabled: 'on',
			showActivity: 'on',
			showBudgets: 'on',
			showCash: 'on'
		})
	);
	const settingsUpdate = settingsRun.operations.find(
		(op) => op.table === 'group_accounting_settings' && op.action === 'update'
	);
	assert.ok(settingsUpdate);
	assert.deepEqual(settingsUpdate.payload, {
		public_reports_enabled: true,
		fiscal_year_start_month: 7,
		public_visibility: {
			activity: true,
			position: false,
			budgets: true,
			cash: true,
			notes: false
		}
	});

	const snapshotRun = createAccountingAuthMock({
		budgets: [{ id: 'b1', account_id: 'acc_donations', year: 2026, amount_cents: 10000 }]
	});
	await publishSnapshot(
		snapshotRun.auth,
		formDataFrom({
			from: '2026-01-01',
			to: '2026-06-30',
			title: 'Midyear Snapshot',
			notes: 'Hidden internal note',
			showPosition: 'on',
			showBudgets: 'on'
		})
	);
	const reportInsert = snapshotRun.operations.find(
		(op) => op.table === 'group_accounting_public_reports' && op.action === 'insert'
	);
	assert.ok(reportInsert);
	assert.deepEqual(reportInsert.payload.visibility, {
		activity: false,
		position: true,
		budgets: true,
		cash: false,
		notes: false
	});
	assert.equal(reportInsert.payload.notes, null);

	const autoMatchRun = createAccountingAuthMock({
		feedItems: [
			{
				id: 'feed_pending',
				transaction_date: '2026-08-05',
				description: 'Bike tubes',
				amount_cents: -1500,
				currency: 'usd',
				account_id: 'acc_checking',
				provider_status: 'pending',
				provider_correction_pending: false
			},
			{
				id: 'feed_correction',
				transaction_date: '2026-08-05',
				description: 'Bike tubes',
				amount_cents: -1500,
				currency: 'usd',
				account_id: 'acc_checking',
				provider_status: 'posted',
				provider_correction_pending: true
			},
			{
				id: 'feed_settled',
				transaction_date: '2026-08-05',
				description: 'Bike tubes',
				amount_cents: -1500,
				currency: 'usd',
				account_id: 'acc_checking',
				provider_status: 'posted',
				provider_correction_pending: false
			}
		],
		entriesList: [
			{
				id: 'entry_settled',
				entry_date: '2026-08-05',
				description: 'Bike tubes',
				amount_cents: 1500,
				currency: 'usd',
				lines: [
					{
						account_id: 'acc_checking',
						debit_cents: 0,
						credit_cents: 1500,
						account: { kind: 'asset' }
					}
				]
			}
		]
	});
	const matchedCount = await autoMatchFeedItems(autoMatchRun.auth);
	assert.equal(matchedCount, 1);
	const autoUpdates = autoMatchRun.operations.filter(
		(op) => op.table === 'group_accounting_bank_feed_items' && op.action === 'update'
	);
	assert.equal(autoUpdates.length, 1);
	assert.equal(autoUpdates[0].eq.id, 'feed_settled');
});

test('updateTransaction allows category-to-category edits and rejects cash-to-category or direction swaps', async () => {
	const accounts = [
		...TEST_ACCOUNTS,
		{
			id: 'acc_travel',
			code: '5020',
			name: 'Travel',
			kind: 'expense',
			normal_side: 'debit',
			display_group: 'Money out',
			is_archived: false,
			sort_order: 320
		}
	];
	const expenseEntry = {
		id: 'entry_exp_1',
		entry_date: '2026-08-10',
		entry_type: 'expense',
		status: 'posted',
		locked_at: null
	};
	const expenseLines = [
		{ id: 'line_cat', account_id: 'acc_supplies', debit_cents: 4200, credit_cents: 0 },
		{ id: 'line_cash', account_id: 'acc_checking', debit_cents: 0, credit_cents: 4200 }
	];

	const swapped = createAccountingAuthMock({
		accounts,
		entriesById: { entry_exp_1: expenseEntry },
		linesList: expenseLines
	});
	await assert.rejects(
		() =>
			updateTransaction(
				swapped.auth,
				formDataFrom({
					entryId: 'entry_exp_1',
					entryDate: '2026-08-10',
					description: 'Inverted edit attempt',
					lineAccountsJson: JSON.stringify([
						{ lineId: 'line_cat', accountId: 'acc_checking' },
						{ lineId: 'line_cash', accountId: 'acc_supplies' }
					])
				})
			),
		/Cannot swap payment and category account roles/
	);

	const directionFlip = createAccountingAuthMock({
		accounts,
		entriesById: { entry_exp_1: expenseEntry },
		linesList: expenseLines
	});
	await assert.rejects(
		() =>
			updateTransaction(
				directionFlip.auth,
				formDataFrom({
					entryId: 'entry_exp_1',
					entryDate: '2026-08-10',
					description: 'Flip expense to income',
					lineAccountsJson: JSON.stringify([
						{ lineId: 'line_cat', accountId: 'acc_donations' },
						{ lineId: 'line_cash', accountId: 'acc_checking' }
					])
				})
			),
		/Cannot swap payment and category account roles/
	);

	const validRecat = createAccountingAuthMock({
		accounts,
		entriesById: { entry_exp_1: expenseEntry },
		linesList: expenseLines
	});
	await updateTransaction(
		validRecat.auth,
		formDataFrom({
			entryId: 'entry_exp_1',
			entryDate: '2026-08-10',
			description: 'Recategorized to travel',
			lineAccountsJson: JSON.stringify([
				{ lineId: 'line_cat', accountId: 'acc_travel' },
				{ lineId: 'line_cash', accountId: 'acc_checking' }
			])
		})
	);
	const rpcCall = validRecat.operations.find((op) => op.action === 'rpc');
	assert.ok(rpcCall);
	assert.equal(rpcCall.name, 'group_accounting_update_transaction');
});

test('resolveAccountingReportWindow preserves period=all, publishSnapshot uses fiscal year budgets, and CSV Balance Sheet emits Retained activity', async () => {
	const allWindow = resolveAccountingReportWindow(
		new URL('https://3fp.org/groups/bike-club/manage/accounting?period=all'),
		new Date('2026-08-15T12:00:00Z'),
		7
	);
	assert.equal(allWindow.period, 'all');
	assert.equal(allWindow.label, 'All time');
	assert.equal(allWindow.to, '2026-08-15');

	const fiscalSnapshot = createAccountingAuthMock({
		settings: { currency: 'usd', public_reports_enabled: true, fiscal_year_start_month: 7 },
		budgets: [{ id: 'b_fy25', account_id: 'acc_donations', year: 2025, amount_cents: 50000 }]
	});
	await publishSnapshot(
		fiscalSnapshot.auth,
		formDataFrom({
			from: '2026-01-01',
			to: '2026-06-30',
			title: 'Second Half FY25',
			showBudgets: 'on'
		})
	);
	const budgetSelect = fiscalSnapshot.operations.find(
		(op) => op.table === 'group_accounting_budgets' && op.action === 'select'
	);
	assert.ok(budgetSelect);
	assert.equal(budgetSelect.eq.year, 2025);

	const csvRun = createAccountingAuthMock({
		entriesList: [
			{
				id: 'entry_inc',
				entry_date: '2026-02-10',
				status: 'posted',
				description: 'Spring dues',
				entry_type: 'income'
			}
		],
		linesList: [
			{ entry_id: 'entry_inc', account_id: 'acc_checking', debit_cents: 12500, credit_cents: 0 },
			{ entry_id: 'entry_inc', account_id: 'acc_donations', debit_cents: 0, credit_cents: 12500 }
		]
	});
	const rawCsv = await buildAccountingReportCsv(csvRun.auth, {
		period: 'all',
		label: 'All time',
		from: '1900-01-01',
		to: '2026-08-15'
	});
	assert.match(rawCsv, /report_period,All time,2026-02-10,2026-08-15/);
	assert.match(rawCsv, /equity,equity,,Retained activity,Equity,12500,12500/);
	const bsCsv = filterAccountingReportCsv(rawCsv, 'bs');
	assert.match(bsCsv, /"equity","equity","","Retained activity","Equity","12500","12500"/);
	const plCsv = filterAccountingReportCsv(rawCsv, 'pl');
	assert.doesNotMatch(plCsv, /Retained activity/);
});
