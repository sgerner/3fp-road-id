<script>
	import IconArrowDownLeft from '@lucide/svelte/icons/arrow-down-left';
	import IconArrowRightLeft from '@lucide/svelte/icons/arrow-right-left';
	import IconArrowUpRight from '@lucide/svelte/icons/arrow-up-right';
	import IconBadgeDollarSign from '@lucide/svelte/icons/badge-dollar-sign';
	import IconBanknote from '@lucide/svelte/icons/banknote';
	import IconBookOpen from '@lucide/svelte/icons/book-open';
	import IconChartColumn from '@lucide/svelte/icons/chart-column';
	import IconCheckCircle2 from '@lucide/svelte/icons/circle-check';
	import IconCreditCard from '@lucide/svelte/icons/credit-card';
	import IconCog from '@lucide/svelte/icons/cog';
	import IconChevronDown from '@lucide/svelte/icons/chevron-down';
	import IconExternalLink from '@lucide/svelte/icons/external-link';
	import IconFileText from '@lucide/svelte/icons/file-text';
	import IconLandmark from '@lucide/svelte/icons/landmark';
	import IconListChecks from '@lucide/svelte/icons/list-checks';
	import IconPencil from '@lucide/svelte/icons/pencil';
	import IconPlus from '@lucide/svelte/icons/plus';
	import IconPrinter from '@lucide/svelte/icons/printer';
	import IconReceipt from '@lucide/svelte/icons/receipt';
	import IconRefreshCw from '@lucide/svelte/icons/refresh-cw';
	import IconScale from '@lucide/svelte/icons/scale';
	import IconSearch from '@lucide/svelte/icons/search';
	import IconUpload from '@lucide/svelte/icons/upload';
	import IconWalletCards from '@lucide/svelte/icons/wallet-cards';
	import { enhance } from '$app/forms';
	import { beforeNavigate, goto } from '$app/navigation';
	import { page } from '$app/state';
	import { onDestroy, onMount, tick } from 'svelte';
	import { slide } from 'svelte/transition';
	import { loadStripe } from '@stripe/stripe-js';
	import {
		completeFormUpdate,
		createUnsavedNavigationGuard,
		refreshPageData
	} from '#lib/client/navigation';
	import ActionSelectForm from '#lib/components/ui/ActionSelectForm.svelte';
	import ConfirmDialog from '#lib/components/ui/ConfirmDialog.svelte';
	import UnsavedNavigationDialog from '#lib/components/ui/UnsavedNavigationDialog.svelte';
	import {
		acquireDocumentScrollLock,
		isDialogBackdropClick,
		restoreDialogFocus
	} from '#lib/components/ui/modalDialog.js';
	import ResponsiveTableScroll from '#lib/components/ui/ResponsiveTableScroll.svelte';
	import SearchableSelect from '#lib/components/ui/SearchableSelect.svelte';
	import { buildAccountingBucketOptions } from '#lib/ui/formControlHelpers';
	import ReconciliationWorkspace from '#lib/components/accounting/ReconciliationWorkspace.svelte';
	import ManageActionRow from '#lib/components/groups/ManageActionRow.svelte';
	import ManageCardHeader from '#lib/components/groups/ManageCardHeader.svelte';
	import {
		printAccountingReport,
		retainedActivityCents
	} from '#lib/groups/accountingReportPrint.js';

	let { data, form } = $props();
	let activeTab = $state('overview');
	let moneyFlow = $state('expense');
	let financialConnectionsBusy = $state(false);
	let financialConnectionsMessage = $state('');
	let reportPeriodKey = $state('this_year');
	let reportFrom = $state('');
	let reportTo = $state('');
	let reportSyncSignature = $state('');
	let journalLines = $state([
		{ account_id: '', debit: '', credit: '', description: '' },
		{ account_id: '', debit: '', credit: '', description: '' }
	]);

	const accounts = $derived(Array.isArray(data.accounts) ? data.accounts : []);
	const groupSlug = $derived(data.group?.slug || '');
	const currency = $derived(data.settings?.currency || 'usd');
	const cashAccounts = $derived(
		accounts.filter(
			(account) => ['asset', 'liability'].includes(account.kind) && !account.is_archived
		)
	);
	const incomeAccounts = $derived(
		accounts.filter((account) => account.kind === 'income' && !account.is_archived)
	);
	const expenseAccounts = $derived(
		accounts.filter((account) => account.kind === 'expense' && !account.is_archived)
	);
	const budgetAccounts = $derived([...expenseAccounts, ...incomeAccounts]);
	const currentCategories = $derived(moneyFlow === 'income' ? incomeAccounts : expenseAccounts);
	const recentEntries = $derived(Array.isArray(data.entries) ? data.entries : []);
	const feedItems = $derived(Array.isArray(data.feed_items) ? data.feed_items : []);
	const reviewableFeedItems = $derived(
		feedItems.filter((item) => ['needs_review', 'matched'].includes(item.status))
	);
	const bankReviewTotal = $derived(Number(data.bank_review_total ?? reviewableFeedItems.length));
	const bankReviewPage = $derived(Number(data.bank_review_page ?? 1));
	const bankReviewPageSize = $derived(Number(data.bank_review_page_size ?? 50));
	const bankReviewTotalPages = $derived(Number(data.bank_review_total_pages ?? 0));
	const bankReviewRangeStart = $derived(
		bankReviewTotal > 0 ? (bankReviewPage - 1) * bankReviewPageSize + 1 : 0
	);
	const bankReviewRangeEnd = $derived(
		bankReviewTotal > 0
			? Math.min(bankReviewRangeStart + reviewableFeedItems.length - 1, bankReviewTotal)
			: 0
	);
	const bankReviewHasPrev = $derived(bankReviewPage > 1);
	const bankReviewHasNext = $derived(bankReviewPage < bankReviewTotalPages);
	const providerAccounts = $derived(
		Array.isArray(data.provider_accounts) ? data.provider_accounts : []
	);
	const bankFeedAccounts = $derived(
		providerAccounts.filter((account) => account.is_enabled !== false)
	);
	const mappedBankFeedAccounts = $derived(bankFeedAccounts.filter((account) => account.account_id));
	const receipts = $derived(Array.isArray(data.receipts) ? data.receipts : []);
	const auditEvents = $derived(Array.isArray(data.audit_events) ? data.audit_events : []);
	const receiptsTotal = $derived(Number(data.receipts_total ?? receipts.length));
	const receiptsPage = $derived(Number(data.receipts_page ?? 1));
	const receiptsPageSize = $derived(Number(data.history_page_size ?? 25));
	const receiptsTotalPages = $derived(
		Number(data.receipts_total_pages ?? Math.max(1, Math.ceil(receiptsTotal / receiptsPageSize)))
	);
	const auditTotal = $derived(Number(data.audit_total ?? auditEvents.length));
	const auditPage = $derived(Number(data.audit_page ?? 1));
	const auditPageSize = $derived(Number(data.history_page_size ?? 25));
	const auditTotalPages = $derived(
		Number(data.audit_total_pages ?? Math.max(1, Math.ceil(auditTotal / auditPageSize)))
	);
	const visibility = $derived(
		/** @type {Record<string, any>} */ (data.settings?.public_visibility ?? {})
	);
	const stripeConnection = $derived(data.stripe_connection || null);
	const stripeConnected = $derived(Boolean(stripeConnection?.connected));
	const stripeConnectUrl = $derived(
		groupSlug
			? `/api/donations/connect/start?recipient=group&group=${encodeURIComponent(groupSlug)}`
			: '#'
	);
	let reviewSelections = $state({});
	let activeReviewCategoryItemId = $state('');
	let postingFeedItemIds = $state({});
	let receiptUploadFeedItemId = $state('');
	let receiptUploadEntryId = $state('');
	let uploadingReceiptTarget = $state('');
	let syncedTabUrl = $state('');
	let syncAllBusy = $state(false);
	/** @type {Record<string, string>} */
	let requestIds = $state({});
	let requestIdsReady = $state(false);
	let mercuryEditMode = $state(false);
	/** @type {HTMLButtonElement | null} */
	let mercuryEditButton = $state(null);
	/** @type {HTMLInputElement | null} */
	let mercuryApiKeyInput = $state(null);
	let transactionSearch = $state('');
	let transactionViewMode = $state('recent');
	let transactionPeriodKey = $state('all');
	let transactionFrom = $state('');
	let transactionTo = $state('');
	let transactionAccountId = $state('all');
	let transactionSource = $state('all');
	let receiptSearch = $state('');
	let auditSearch = $state('');
	let csvImportAccountId = $state('');
	let editingTransactionId = $state('');
	/** @type {Record<string, boolean>} */
	let savingTransactionIds = $state({});
	/** @type {{ entryDate: string; description: string; memo: string; lineAccounts: Array<{ lineId: string; accountId: string; query: string }> }} */
	let editingTransactionDraft = $state({
		entryDate: '',
		description: '',
		memo: '',
		lineAccounts: []
	});
	const report = $derived(
		data.report ?? {
			from: reportFrom,
			to: reportTo,
			totals: {},
			monthly: [],
			income: [],
			expenses: [],
			assets: [],
			liabilities: [],
			equity: []
		}
	);
	const accountKinds = ['asset', 'income', 'expense', 'liability', 'equity'];
	let accountGroups = $state(groupAccountsByKind([]));
	let editingGroupKey = $state('');
	let editingGroupValue = $state('');
	/** @type {HTMLInputElement | null} */
	let groupLabelInput = $state(null);
	let bucketAnnouncement = $state('');
	const reportPeriodOptions = [
		{ value: 'all', label: 'All time' },
		{ value: 'this_month', label: 'This month' },
		{ value: 'last_month', label: 'Last month' },
		{ value: 'this_quarter', label: 'This quarter' },
		{ value: 'last_quarter', label: 'Last quarter' },
		{ value: 'this_year', label: 'This fiscal year' },
		{ value: 'last_year', label: 'Last fiscal year' },
		{ value: 'custom', label: 'Custom range' }
	];
	const reportPeriodLabel = $derived(
		data.report_period_label ??
			reportPeriodOptions.find((option) => option.value === reportPeriodKey)?.label ??
			'Reporting period'
	);
	const reportDateRangeInvalid = $derived(
		reportPeriodKey === 'custom' && Boolean(reportFrom && reportTo) && reportFrom > reportTo
	);
	const transactionPeriodOptions = reportPeriodOptions;
	const mercuryConnection = $derived(
		(Array.isArray(data.connections) ? data.connections : []).find(
			(connection) => connection.provider === 'mercury'
		)
	);
	const healthConnections = $derived(
		(Array.isArray(data.connections) ? data.connections : []).filter(
			(connection) => !['manual', 'mercury'].includes(connection.provider)
		)
	);
	const mercuryConnected = $derived(Boolean(data.settings?.mercury_connected));
	const mercuryScheduleActive = $derived(
		mercuryConnected &&
			data.settings?.mercury_sync_enabled === true &&
			mercuryConnection?.status !== 'disabled'
	);
	let showConnections = $state(false);
	/** @type {HTMLDialogElement | null} */
	let syncDetailsDialog = $state(null);
	/** @type {Record<string, any> | null} */
	let selectedSyncRun = $state(null);
	/** @type {HTMLElement | null} */
	let syncDetailsReturnFocusEl = null;
	/** @type {(() => void) | null} */
	let releaseSyncDetailsScrollLock = null;

	function lockSyncDetailsScroll() {
		if (!releaseSyncDetailsScrollLock) {
			releaseSyncDetailsScrollLock = acquireDocumentScrollLock();
		}
	}

	function unlockSyncDetailsScroll() {
		releaseSyncDetailsScrollLock?.();
		releaseSyncDetailsScrollLock = null;
	}
	const transactionEntries = $derived(Array.isArray(data.entries) ? data.entries : []);
	const ledgerPageSize = $derived(Number(data.history_page_size ?? 25));
	const ledgerTotal = $derived(Number(data.entries_total ?? transactionEntries.length));
	const ledgerPage = $derived(Number(data.entries_page ?? 1));
	const ledgerTotalPages = $derived(
		Number(data.entries_total_pages ?? Math.max(1, Math.ceil(ledgerTotal / ledgerPageSize)))
	);
	const ledgerRangeStart = $derived(ledgerTotal ? (ledgerPage - 1) * ledgerPageSize + 1 : 0);
	const ledgerRangeEnd = $derived(Math.min(ledgerPage * ledgerPageSize, ledgerTotal));
	const ledgerFiltersActive = $derived(
		Boolean(
			transactionSearch ||
			transactionAccountId !== 'all' ||
			transactionSource !== 'all' ||
			transactionPeriodKey !== 'all'
		)
	);
	const receiptAttachableEntries = $derived(
		transactionEntries.filter((entry) => entry.status === 'posted').slice(0, 100)
	);
	const transactionAccountOptions = $derived(accounts.filter((account) => !account.is_archived));
	const transactionSourceOptions = $derived(
		[
			...new Set([
				'manual',
				'opening_balance',
				'mercury',
				'stripe',
				'bank_csv',
				'reversal',
				...transactionEntries.map((entry) => canonicalTransactionSource(entry))
			])
		].sort()
	);
	const transactionPeriodLabel = $derived(
		transactionPeriodOptions.find((option) => option.value === transactionPeriodKey)?.label ??
			'Transactions'
	);
	const transactionDateRangeInvalid = $derived(
		transactionPeriodKey === 'custom' &&
			(!transactionFrom || !transactionTo || transactionFrom > transactionTo)
	);
	const transactionDisplayEntries = $derived(transactionEntries);
	const setupProgress = $derived(/** @type {Record<string, any>} */ (data.setup_progress ?? {}));
	const mappingComplete = $derived(
		typeof setupProgress.mapping_complete === 'boolean'
			? setupProgress.mapping_complete
			: bankFeedAccounts.length > 0 &&
					Number(setupProgress.mapped_feed_accounts || 0) >= bankFeedAccounts.length
	);
	const syncRuns = $derived(Array.isArray(data.sync_runs) ? data.sync_runs : []);
	const providerCorrectionItems = $derived(
		Array.isArray(data.provider_correction_items) ? data.provider_correction_items : []
	);
	const setupSteps = $derived([
		{
			label: 'Review your account buckets',
			detail: 'Check the bank, income, and expense accounts you will use.',
			done: Boolean(setupProgress.has_accounts),
			tab: 'accounts',
			action: setupProgress.has_accounts ? 'Review buckets' : 'Add buckets'
		},
		{
			label: 'Map connected bank accounts',
			detail: 'Connect imported activity to the matching ledger account.',
			done: mappingComplete,
			tab: 'banking',
			action: setupProgress.mapping_complete ? 'Review mappings' : 'Map accounts'
		},
		{
			label: 'Enter opening balances',
			detail: 'Set the starting balance for each account you are tracking.',
			done: Boolean(setupProgress.has_opening_balances),
			tab: 'enter',
			action: setupProgress.has_opening_balances ? 'Review balances' : 'Set balances'
		},
		{
			label: 'Import bank activity',
			detail: 'Sync a connected provider or upload a bank CSV to bring in transactions.',
			done: Boolean(setupProgress.has_imported_activity),
			tab: 'banking',
			action: setupProgress.has_imported_activity ? 'Review activity' : 'Import activity'
		},
		{
			label: 'Reconcile a statement',
			detail: 'Compare a statement balance and mark its cleared activity.',
			done: Boolean(setupProgress.has_reconciliation),
			tab: 'banking',
			action: setupProgress.has_reconciliation ? 'View reconciliation' : 'Reconcile'
		}
	]);
	const setupComplete = $derived(setupSteps.every((step) => step.done));
	const tabs = [
		{ id: 'overview', label: 'Overview', icon: IconChartColumn },
		{ id: 'enter', label: 'Add Activity', icon: IconPlus },
		{ id: 'accounts', label: 'Buckets', icon: IconWalletCards },
		{ id: 'budgets', label: 'Budgets', icon: IconBadgeDollarSign },
		{ id: 'reports', label: 'Reports', icon: IconFileText },
		{ id: 'transactions', label: 'Transactions', icon: IconArrowRightLeft },
		{ id: 'banking', label: 'Bank Feeds', icon: IconLandmark },
		{ id: 'advanced', label: 'Advanced', icon: IconBookOpen },
		{ id: 'settings', label: 'Settings', icon: IconCog }
	];
	const tabIds = new Set(tabs.map((tab) => tab.id));

	/** @type {Record<string, boolean>} */
	let dirtyForms = $state({});
	let leaveConfirmOpen = $state(false);
	/** @type {'leave' | 'switch'} */
	let leaveConfirmMode = $state('leave');

	const hasUnsavedJournalLines = $derived(
		journalLines.length !== 2 ||
			journalLines.some(
				(line) =>
					Boolean(line.account_id) ||
					Boolean(String(line.debit ?? '').trim()) ||
					Boolean(String(line.credit ?? '').trim()) ||
					Boolean(String(line.description ?? '').trim())
			)
	);
	const hasUnsavedChanges = $derived(
		Object.values(dirtyForms).some(Boolean) || hasUnsavedJournalLines
	);

	/**
	 * @param {string} formKey
	 */
	function markFormDirty(formKey) {
		if (dirtyForms[formKey]) return;
		dirtyForms = { ...dirtyForms, [formKey]: true };
	}

	/**
	 * @param {string} formKey
	 */
	function clearDirtyForm(formKey) {
		if (!dirtyForms[formKey]) return;
		const next = { ...dirtyForms };
		delete next[formKey];
		dirtyForms = next;
	}

	function resetJournalLines() {
		journalLines = [
			{ account_id: '', debit: '', credit: '', description: '' },
			{ account_id: '', debit: '', credit: '', description: '' }
		];
	}

	function clearAllDirtyForms() {
		dirtyForms = {};
		resetJournalLines();
	}

	const unsavedNavigationGuard = createUnsavedNavigationGuard({
		isDirty: () => hasUnsavedChanges,
		navigate: (target) => goto(target, { reset: false }),
		onOpenChange: (open) => {
			leaveConfirmOpen = open;
			if (!open) {
				leaveConfirmMode = 'leave';
			}
		}
	});

	beforeNavigate((navigation) => {
		leaveConfirmMode = 'leave';
		unsavedNavigationGuard.handleBeforeNavigate(navigation);
	});

	function setActiveTab(tabId, { replaceState = false } = {}) {
		if (!tabIds.has(tabId)) return;
		const url = new URL(page.url.href);
		if (tabId === 'overview') {
			url.searchParams.delete('tab');
		} else {
			url.searchParams.set('tab', tabId);
		}
		const target = `${url.pathname}${url.search}`;
		if (tabId !== activeTab) {
			leaveConfirmMode = 'switch';
			const intercepted = unsavedNavigationGuard.requestNavigation(target, {
				onConfirm: () => {
					clearAllDirtyForms();
					activeTab = tabId;
				}
			});
			if (intercepted) {
				return;
			}
			leaveConfirmMode = 'leave';
		}
		activeTab = tabId;
		goto(target, {
			replaceState,
			reset: false
		});
	}

	function setBankReviewPage(pageNumber) {
		const nextPage = Math.max(1, Number.parseInt(String(pageNumber), 10) || 1);
		const url = new URL(page.url.href);
		if (nextPage === 1) {
			url.searchParams.delete('bankReviewPage');
		} else {
			url.searchParams.set('bankReviewPage', String(nextPage));
		}
		goto(`${url.pathname}${url.search}`, {
			reset: false
		});
	}

	function setHistoryPage(key, pageNumber) {
		const nextPage = Math.max(1, Number.parseInt(String(pageNumber), 10) || 1);
		const url = new URL(page.url.href);
		url.searchParams.set('tab', 'settings');
		if (nextPage === 1) url.searchParams.delete(key);
		else url.searchParams.set(key, String(nextPage));
		void goto(`${url.pathname}${url.search}`, { reset: false });
	}

	function localDateParam(date) {
		if (!date || Number.isNaN(date.getTime())) return '';
		return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
	}

	async function applyLedgerFilters(nextPage = 1) {
		if (transactionDateRangeInvalid) return;
		const bounds = resolveTransactionPeriodBounds();
		const url = new URL(page.url.href);
		url.searchParams.set('tab', 'transactions');
		const setOrDelete = (key, value) => {
			if (value) url.searchParams.set(key, value);
			else url.searchParams.delete(key);
		};
		setOrDelete('ledger_q', transactionSearch.trim());
		setOrDelete('ledger_account', transactionAccountId === 'all' ? '' : transactionAccountId);
		setOrDelete('ledger_source', transactionSource === 'all' ? '' : transactionSource);
		setOrDelete('ledger_from', localDateParam(bounds.from));
		setOrDelete('ledger_to', localDateParam(bounds.to));
		if (nextPage <= 1) url.searchParams.delete('ledger_page');
		else url.searchParams.set('ledger_page', String(nextPage));
		activeTab = 'transactions';
		await goto(`${url.pathname}${url.search}`, { reset: false });
	}

	function showRecentTransactions() {
		transactionSearch = '';
		transactionAccountId = 'all';
		transactionSource = 'all';
		transactionPeriodKey = 'all';
		transactionFrom = '';
		transactionTo = '';
		transactionViewMode = 'recent';
		void applyLedgerFilters(1);
	}

	async function applyHistoryFilters(kind, nextPage = 1) {
		const url = new URL(page.url.href);
		url.searchParams.set('tab', 'settings');
		const isReceipt = kind === 'receipt';
		const queryKey = isReceipt ? 'receipt_q' : 'audit_q';
		const pageKey = isReceipt ? 'receipt_page' : 'audit_page';
		const query = (isReceipt ? receiptSearch : auditSearch).trim();
		if (query) url.searchParams.set(queryKey, query);
		else url.searchParams.delete(queryKey);
		if (nextPage <= 1) url.searchParams.delete(pageKey);
		else url.searchParams.set(pageKey, String(nextPage));
		await goto(`${url.pathname}${url.search}`, { reset: false });
	}

	$effect(() => {
		const href = page.url.href;
		if (href === syncedTabUrl) return;
		syncedTabUrl = href;
		const tab = page.url.searchParams.get('tab');
		activeTab = tab && tabIds.has(tab) ? tab : data.report_filter_active ? 'reports' : 'overview';
	});

	$effect(() => {
		const search = page.url.searchParams;
		transactionSearch = search.get('ledger_q') || '';
		transactionAccountId = search.get('ledger_account') || 'all';
		transactionSource = search.get('ledger_source') || 'all';
		const from = search.get('ledger_from') || '';
		const to = search.get('ledger_to') || '';
		transactionFrom = from;
		transactionTo = to;
		transactionPeriodKey = from || to ? 'custom' : 'all';
		receiptSearch = search.get('receipt_q') || '';
		auditSearch = search.get('audit_q') || '';
	});

	function formatCents(cents) {
		const numericCents = Number(cents);
		if (!Number.isFinite(numericCents)) return '—';
		const amount = numericCents / 100;
		try {
			return new Intl.NumberFormat('en-US', {
				style: 'currency',
				currency: currency.toUpperCase()
			}).format(amount);
		} catch {
			return `${String(currency || 'USD').toUpperCase()} ${amount.toFixed(2)}`;
		}
	}

	function currencySymbol(code = currency) {
		try {
			return (
				new Intl.NumberFormat('en-US', {
					style: 'currency',
					currency: String(code || 'usd').toUpperCase(),
					minimumFractionDigits: 0,
					maximumFractionDigits: 0
				})
					.formatToParts(0)
					.find((part) => part.type === 'currency')?.value || String(code || 'USD').toUpperCase()
			);
		} catch {
			return String(code || 'USD').toUpperCase();
		}
	}

	function formatDate(value) {
		if (!value) return '';
		const date = new Date(`${String(value).slice(0, 10)}T12:00:00`);
		if (Number.isNaN(date.getTime())) return '—';
		return date.toLocaleDateString(undefined, {
			month: 'short',
			day: 'numeric',
			year: 'numeric'
		});
	}

	function formatTimestamp(value) {
		if (!value) return 'Never';
		const date = new Date(value);
		if (Number.isNaN(date.getTime())) return 'Unknown';
		return date.toLocaleString(undefined, {
			month: 'short',
			day: 'numeric',
			year: 'numeric',
			hour: 'numeric',
			minute: '2-digit'
		});
	}

	function connectionFreshness(connection) {
		const value = connection?.last_sync_success_at || connection?.last_synced_at;
		if (!value) return 'No successful sync yet';
		const age = Date.now() - new Date(value).getTime();
		if (!Number.isFinite(age)) return 'Freshness unknown';
		if (age < 24 * 60 * 60 * 1000) return 'Fresh · synced within 24 hours';
		if (age < 72 * 60 * 60 * 1000) return 'Aging · last sync within 3 days';
		return 'Stale · sync is more than 3 days old';
	}

	function syncStatusLabel(connection) {
		const status = connection?.sync_status || 'idle';
		return (
			{
				idle: 'Not synced yet',
				running: 'Sync running',
				pending: 'Provider refresh pending',
				succeeded: 'Last sync succeeded',
				partial: 'Sync incomplete · review provider details',
				failed: 'Last sync failed'
			}[status] || status.replaceAll('_', ' ')
		);
	}

	async function openSyncDetails(run) {
		syncDetailsReturnFocusEl =
			typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
				? document.activeElement
				: null;
		selectedSyncRun = run;
		await tick();
		if (syncDetailsDialog && !syncDetailsDialog.open) {
			lockSyncDetailsScroll();
			try {
				syncDetailsDialog.showModal();
			} catch (error) {
				unlockSyncDetailsScroll();
				throw error;
			}
			if (!syncDetailsDialog.open) {
				unlockSyncDetailsScroll();
			}
		}
	}

	function closeSyncDetails() {
		unlockSyncDetailsScroll();
		if (syncDetailsDialog?.open) {
			syncDetailsDialog.close();
		} else {
			handleSyncDetailsClose();
		}
	}

	function handleSyncDetailsClose() {
		unlockSyncDetailsScroll();
		selectedSyncRun = null;
		const triggerEl = syncDetailsReturnFocusEl;
		syncDetailsReturnFocusEl = null;
		void tick().then(() => {
			restoreDialogFocus(triggerEl, [
				'button[aria-haspopup="dialog"]',
				'[role="tab"][aria-selected="true"]',
				'main button'
			]);
		});
	}

	function providerCorrectionRows(correction) {
		const provider = correction?.provider || correction?.observed || {};
		const current = correction?.current || correction?.recorded || {};
		const candidates = [
			['Description', provider.description, current.description],
			[
				'Date',
				provider.transaction_date || provider.date,
				current.transaction_date || current.date
			],
			['Amount', provider.amount_cents, current.amount_cents],
			['Currency', provider.currency, current.currency]
		];
		return candidates
			.filter(
				([, observed, recorded]) =>
					observed != null && recorded != null && String(observed) !== String(recorded)
			)
			.map(([label, observed, recorded]) => ({
				label,
				observed: label === 'Amount' ? formatCents(observed) : String(observed),
				recorded: label === 'Amount' ? formatCents(recorded) : String(recorded)
			}));
	}

	function matchCandidateLabel(candidate) {
		return `${formatDate(candidate.entry_date)} · ${candidate.description} · ${formatCents(
			candidate.amount_cents
		)}`;
	}

	function selectedMatchCandidate(item) {
		const candidates = item.match_candidates ?? [];
		if (!candidates.length) return null;
		return (
			candidates.find((candidate) => candidate.id === item.matched_entry_id) ??
			candidates[0] ??
			null
		);
	}

	function monthLabel(value) {
		const date = new Date(`${value}-01T12:00:00`);
		if (Number.isNaN(date.getTime())) return String(value || '');
		return date.toLocaleDateString(undefined, {
			month: 'short',
			year: 'numeric'
		});
	}

	function startOfLocalDay(value) {
		if (!value) return null;
		return new Date(`${String(value).slice(0, 10)}T00:00:00`);
	}

	function endOfLocalDay(value) {
		if (!value) return null;
		return new Date(`${String(value).slice(0, 10)}T23:59:59.999`);
	}

	function resolveTransactionPeriodBounds() {
		if (transactionPeriodKey === 'all') return { from: null, to: null };
		if (transactionPeriodKey === 'this_year') {
			return {
				from: startOfLocalDay(
					data.fiscal_year_from || `${data.year || new Date().getFullYear()}-01-01`
				),
				to: endOfLocalDay(today || new Date().toISOString().slice(0, 10))
			};
		}
		if (transactionPeriodKey === 'last_year') {
			const currentStart =
				startOfLocalDay(
					data.fiscal_year_from || `${data.year || new Date().getFullYear()}-01-01`
				) ?? new Date();
			const start = new Date(currentStart);
			start.setFullYear(start.getFullYear() - 1);
			const end = new Date(currentStart);
			end.setDate(end.getDate() - 1);
			return { from: start, to: endOfLocalDay(localDateParam(end)) };
		}
		const todayDate = new Date();
		const currentYear = todayDate.getFullYear();
		const currentMonth = todayDate.getMonth();
		const currentQuarter = Math.floor(currentMonth / 3);
		const now = new Date(todayDate);
		const start = new Date(todayDate);
		switch (transactionPeriodKey) {
			case 'last_month':
				start.setMonth(currentMonth - 1, 1);
				now.setMonth(currentMonth, 0);
				break;
			case 'this_quarter':
				start.setMonth(currentQuarter * 3, 1);
				break;
			case 'last_quarter':
				start.setMonth((currentQuarter - 1) * 3, 1);
				now.setMonth(currentQuarter * 3, 0);
				break;
			case 'this_year':
				start.setMonth(0, 1);
				break;
			case 'last_year':
				start.setFullYear(currentYear - 1, 0, 1);
				now.setFullYear(currentYear - 1, 11, 31);
				break;
			case 'custom':
				return {
					from: startOfLocalDay(transactionFrom),
					to: endOfLocalDay(transactionTo)
				};
			default:
				start.setMonth(currentMonth, 1);
				break;
		}
		return {
			from: new Date(start.setHours(0, 0, 0, 0)),
			to: new Date(now.setHours(23, 59, 59, 999))
		};
	}

	function getTransactionAccountOptions(query = '') {
		const normalized = String(query || '')
			.trim()
			.toLowerCase();
		if (!normalized) return transactionAccountOptions;
		return transactionAccountOptions.filter((account) => {
			const haystack =
				`${account.code} ${account.name} ${account.display_group || ''}`.toLowerCase();
			return haystack.includes(normalized);
		});
	}

	function transactionAmountPresentation(entry) {
		const cashLines = (entry.lines ?? []).filter((line) =>
			['asset', 'liability'].includes(line.account?.kind)
		);
		if (!cashLines.length) {
			return {
				sign: '',
				className: 'text-surface-700-300'
			};
		}
		const sourceLine =
			cashLines.find((line) => Number(line.credit_cents || 0) > 0) ??
			cashLines.find((line) => Number(line.debit_cents || 0) > 0) ??
			null;
		if (!sourceLine) {
			return {
				sign: '',
				className: 'text-surface-700-300'
			};
		}
		if (Number(sourceLine.credit_cents || 0) > 0) {
			return {
				sign: '-',
				className: 'text-amber-900 dark:text-warning-300'
			};
		}
		return {
			sign: '+',
			className: 'text-success-900 dark:text-success-300'
		};
	}

	function canonicalTransactionSource(entry) {
		const entryType = String(entry?.entry_type || '')
			.trim()
			.toLowerCase();
		const rawSource = String(entry?.source || '')
			.trim()
			.toLowerCase();
		const metadata = entry?.metadata && typeof entry.metadata === 'object' ? entry.metadata : {};
		const provider = String(metadata.provider || '')
			.trim()
			.toLowerCase();
		const sourceTxId = String(metadata.source_transaction_id || '')
			.trim()
			.toLowerCase();
		if (entryType === 'opening_balance' || rawSource === 'opening_balance') {
			return 'opening_balance';
		}
		if (
			rawSource === 'mercury' ||
			(rawSource === 'bank_feed' &&
				(provider === 'mercury' ||
					metadata.mercury_internal_transfer === true ||
					String(metadata.mercury_internal_transfer) === 'true'))
		) {
			return 'mercury';
		}
		if (
			rawSource === 'stripe' ||
			(rawSource === 'bank_feed' &&
				(provider === 'stripe' || provider === 'stripe_financial_connections'))
		) {
			return 'stripe';
		}
		if (
			rawSource === 'bank_csv' ||
			(rawSource === 'bank_feed' && provider === 'manual' && sourceTxId.startsWith('csv:'))
		) {
			return 'bank_csv';
		}
		if (rawSource === 'bank_feed' && provider === 'manual' && sourceTxId.startsWith('manual:')) {
			return 'manual';
		}
		return rawSource || entryType || 'manual';
	}

	function transactionEditLineLabel(entry, line, index) {
		const isDebit = Number(line?.debit_cents || 0) > 0;
		const isCredit = Number(line?.credit_cents || 0) > 0;
		const kind =
			line?.account?.kind ||
			accounts.find((account) => account.id === line?.account_id)?.kind ||
			'';
		const isCashRole = ['asset', 'liability'].includes(kind);
		const entryType = String(entry?.entry_type || '')
			.trim()
			.toLowerCase();

		if (entryType === 'transfer') {
			if (isDebit) return 'Transferred to';
			if (isCredit) return 'Paid from';
		}
		if (entryType === 'opening_balance') {
			if (isCashRole) return 'Account';
			if (kind === 'equity') return 'Opening balance equity';
		}
		if (entryType === 'expense') {
			if (!isCashRole && isDebit) return 'Category';
			if (isCashRole && isCredit) return 'Paid from';
		}
		if (['income', 'donation', 'membership'].includes(entryType)) {
			if (isCashRole && isDebit) return 'Deposited to';
			if (!isCashRole && isCredit) return 'Category';
		}
		if (!isCashRole && ['income', 'expense'].includes(kind)) {
			return 'Category';
		}
		if (isCashRole && isCredit) {
			return 'Paid from';
		}
		if (isCashRole && isDebit) {
			return 'Deposited to';
		}
		if (isDebit) return `Debit account ${index + 1}`;
		if (isCredit) return `Credit account ${index + 1}`;
		return `Account ${index + 1}`;
	}
	function groupAccountsByKind(list) {
		return accountKinds.reduce((result, kind) => {
			const grouped = new Map();
			for (const account of list.filter((candidate) => candidate.kind === kind)) {
				const displayGroup = String(account.display_group || 'Other').trim() || 'Other';
				if (!grouped.has(displayGroup)) grouped.set(displayGroup, []);
				grouped.get(displayGroup).push(account);
			}
			result[kind] = Array.from(grouped, ([displayGroup, accounts]) => ({
				displayGroup,
				accounts
			}));
			return result;
		}, {});
	}

	function groupKey(kind, displayGroup) {
		return `${kind}::${displayGroup}`;
	}

	let confirmDialogOpen = $state(false);
	let confirmDialogTitle = $state('Confirm action');
	let confirmDialogDescription = $state('');
	/** @type {Array<{ label: string; value: string }>} */
	let confirmDialogDetails = $state([]);
	let confirmDialogWarning = $state('');
	let confirmDialogConfirmLabel = $state('Confirm');
	/** @type {HTMLElement | null} */
	let confirmDialogReturnFocusEl = $state(null);
	/** @type {HTMLFormElement | null} */
	let pendingConfirmForm = null;
	/** @type {HTMLButtonElement | null} */
	let pendingConfirmSubmitter = null;

	/**
	 * @param {string} fallbackId
	 */
	async function restoreConnectedFocusIfDetached(fallbackId) {
		await tick();
		if (typeof document === 'undefined') return;
		const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		const isDisabled =
			activeEl instanceof HTMLButtonElement ||
			activeEl instanceof HTMLInputElement ||
			activeEl instanceof HTMLSelectElement ||
			activeEl instanceof HTMLTextAreaElement
				? activeEl.disabled
				: false;
		if (!activeEl || activeEl === document.body || !activeEl.isConnected || isDisabled) {
			const fallbackEl = document.getElementById(fallbackId);
			if (fallbackEl instanceof HTMLElement) {
				fallbackEl.focus({ preventScroll: true });
			}
		}
	}

	/**
	 * @param {MouseEvent} event
	 * @param {{
	 *   title: string;
	 *   description: string;
	 *   details?: Array<{ label: string; value: string }>;
	 *   warning?: string;
	 *   confirmLabel: string;
	 * }} config
	 */
	function openFormConfirmDialog(event, config) {
		event.preventDefault();
		const submitter = event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null;
		const formEl = submitter?.form instanceof HTMLFormElement ? submitter.form : null;
		if (!formEl || !submitter || submitter.disabled) return;
		pendingConfirmForm = formEl;
		pendingConfirmSubmitter = submitter;
		confirmDialogTitle = config.title;
		confirmDialogDescription = config.description;
		confirmDialogDetails = (config.details || []).filter((item) => item.value);
		confirmDialogWarning = config.warning || '';
		confirmDialogConfirmLabel = config.confirmLabel;
		confirmDialogReturnFocusEl = submitter;
		confirmDialogOpen = true;
	}

	/**
	 * @param {MouseEvent} event
	 * @param {string} description
	 */
	function confirmVoid(event, description) {
		const txDescription = description || 'this transaction';
		openFormConfirmDialog(event, {
			title: 'Void transaction?',
			description: `Void “${txDescription}”? This creates a reversal entry and preserves the audit trail.`,
			details: [{ label: 'Transaction', value: txDescription }],
			warning: 'This creates a reversal entry in the ledger and cannot be undone.',
			confirmLabel: 'Void transaction'
		});
	}

	/**
	 * @param {MouseEvent} event
	 * @param {{ title?: string | null; report_period_start?: string | null; report_period_end?: string | null }} snapshot
	 */
	function confirmUnpublishSnapshot(event, snapshot) {
		const snapshotTitle = snapshot?.title || 'this snapshot';
		const periodStart = formatDate(snapshot?.report_period_start);
		const periodEnd = formatDate(snapshot?.report_period_end);
		const period =
			periodStart && periodEnd ? `${periodStart} to ${periodEnd}` : periodStart || periodEnd || '';
		openFormConfirmDialog(event, {
			title: 'Unpublish snapshot?',
			description: `Unpublish “${snapshotTitle}”? Anyone visiting its public link will immediately see “Report not found”.`,
			details: [
				{ label: 'Snapshot', value: snapshotTitle },
				{ label: 'Period', value: period }
			],
			warning:
				'Public links to this snapshot will stop working immediately, and there is no Republish button to restore it.',
			confirmLabel: 'Unpublish snapshot'
		});
	}

	/**
	 * @param {MouseEvent} event
	 * @param {{ description?: string | null; amount_cents?: number | null; transaction_date?: string | null }} item
	 */
	function confirmIgnoreFeedItem(event, item) {
		const itemDescription = String(item?.description || 'Bank activity');
		const numericCents = Number(item?.amount_cents ?? 0);
		const formattedAmount = `${numericCents >= 0 ? '+' : ''}${formatCents(item?.amount_cents)}`;
		const formattedDate = formatDate(item?.transaction_date);
		openFormConfirmDialog(event, {
			title: 'Ignore bank feed item?',
			description: `Ignore “${itemDescription}”? It will be removed from the Bank Review queue.`,
			details: [
				{ label: 'Item', value: itemDescription },
				{ label: 'Amount', value: formattedAmount },
				{ label: 'Date', value: formattedDate }
			],
			warning:
				'Ignored items are permanently hidden from the Bank Review queue and cannot be restored from the UI.',
			confirmLabel: 'Ignore item'
		});
	}

	function clearPendingConfirm() {
		confirmDialogOpen = false;
		pendingConfirmForm = null;
		pendingConfirmSubmitter = null;
	}

	async function executeConfirmedAction() {
		const formEl = pendingConfirmForm;
		const submitter = pendingConfirmSubmitter;
		clearPendingConfirm();
		await tick();
		if (!formEl || !formEl.isConnected) return;
		if (!submitter || !submitter.isConnected || submitter.disabled) return;
		formEl.requestSubmit(submitter);
	}

	function enhanceDashboardVoid() {
		return () => {
			return async ({ result, update }) => {
				const didComplete = await completeFormUpdate(update, result);
				if (didComplete) {
					await restoreConnectedFocusIfDetached('accounting-recent-activity-card');
				}
			};
		};
	}

	function enhanceUnpublishSnapshot() {
		return () => {
			return async ({ result, update }) => {
				const didComplete = await completeFormUpdate(update, result);
				if (didComplete) {
					await restoreConnectedFocusIfDetached('accounting-published-snapshots-card');
				}
			};
		};
	}

	$effect(() => {
		accountGroups = groupAccountsByKind(accounts);
		editingGroupKey = '';
		editingGroupValue = '';
	});

	/** @type {HTMLButtonElement | null} */
	let addJournalLineBtnEl = $state(null);

	function addJournalLine() {
		journalLines = [...journalLines, { account_id: '', debit: '', credit: '', description: '' }];
	}

	async function removeJournalLine(index) {
		if (journalLines.length <= 2) return;
		const nextLines = journalLines.filter((_, rowIndex) => rowIndex !== index);
		journalLines = nextLines;
		await tick();
		if (typeof document !== 'undefined' && nextLines.length > 0) {
			const targetIndex = Math.min(index, nextLines.length - 1);
			const targetSelect = document.getElementById(`journal-line-account-${targetIndex + 1}`);
			if (targetSelect instanceof HTMLElement) {
				targetSelect.focus();
				return;
			}
		}
		addJournalLineBtnEl?.focus();
	}

	function updateJournalLine(index, key, value) {
		journalLines = journalLines.map((line, rowIndex) =>
			rowIndex === index ? { ...line, [key]: value } : line
		);
	}

	function requestInlineSave(event) {
		event.currentTarget.form?.requestSubmit();
	}

	function accountLabel(account) {
		return `${account.code} · ${account.name}`;
	}

	function bankFeedLabel(account) {
		const mappedAccount = accounts.find((candidate) => candidate.id === account.account_id);
		const suffix = mappedAccount ? ` · ${accountLabel(mappedAccount)}` : '';
		const mask = account.mask ? ` · •••• ${account.mask}` : '';
		return `${account.display_name || 'Bank feed'}${suffix}${mask}`;
	}

	function firstFeedValue(values = []) {
		for (const value of values) {
			const cleaned = String(value ?? '').trim();
			if (cleaned) return cleaned;
		}
		return '';
	}

	function mercuryFeedDetails(item) {
		if (item.provider !== 'mercury') return [];
		const raw = item.raw ?? {};
		return [
			{
				label: 'To/From',
				value: firstFeedValue([
					raw.counterpartyName,
					raw.counterparty_name,
					raw.merchantName,
					raw.merchant_name
				])
			},
			{
				label: 'Method',
				value: firstFeedValue([raw.method, raw.kind, raw.transactionType, raw.transaction_type])
			},
			{
				label: 'Memo',
				value: firstFeedValue([
					raw.externalMemo,
					raw.external_memo,
					raw.bankDescription,
					raw.bank_description,
					raw.note,
					raw.memo
				])
			},
			{
				label: 'Account',
				value: firstFeedValue([
					raw.account?.name,
					raw.accountName,
					raw.account_name,
					raw.cardName,
					raw.card_name,
					raw.external_account_id
				])
			}
		].filter((detail) => detail.value);
	}

	function getReviewSelection(item) {
		const state = reviewSelections[item.id] ?? {};
		const hasAccountId = Object.hasOwn(state, 'accountId');
		const hasCategoryAccountId = Object.hasOwn(state, 'categoryAccountId');
		const hasCategoryQuery = Object.hasOwn(state, 'categoryQuery');
		const accountId = hasAccountId
			? state.accountId
			: item.account_id || mappedBankFeedAccounts[0]?.account_id || '';
		const fallbackCategory =
			item.amount_cents >= 0 ? incomeAccounts[0]?.id : expenseAccounts[0]?.id;
		const categoryAccountId = hasCategoryAccountId
			? state.categoryAccountId
			: item.suggested_account_id || fallbackCategory || '';
		const categoryAccount = accounts.find((account) => account.id === categoryAccountId);
		const categoryQuery = hasCategoryQuery
			? state.categoryQuery
			: categoryAccount
				? accountLabel(categoryAccount)
				: '';
		return {
			accountId,
			categoryAccountId,
			categoryQuery,
			categoryOpen: activeReviewCategoryItemId === item.id
		};
	}

	function setReviewSelection(itemId, patch) {
		reviewSelections = {
			...reviewSelections,
			[itemId]: {
				...(reviewSelections[itemId] ?? {}),
				...patch
			}
		};
	}

	function getReviewCategoryOptions(item, query = '') {
		const sourceAccounts = [...incomeAccounts, ...expenseAccounts, ...cashAccounts].filter(
			(account, index, list) => list.findIndex((candidate) => candidate.id === account.id) === index
		);
		const normalized = query.trim().toLowerCase();
		if (!normalized) return sourceAccounts;
		return sourceAccounts.filter((account) => {
			const haystack =
				`${account.code} ${account.name} ${account.display_group || ''}`.toLowerCase();
			return haystack.includes(normalized);
		});
	}

	function reviewCategoryMeta(account) {
		if (['asset', 'liability'].includes(account.kind)) return 'Transfer';
		const direction = account.kind === 'income' ? 'Money in' : 'Money out';
		return `${direction} · ${account.display_group || 'Other'}`;
	}

	function selectReviewCategory(itemId, account) {
		activeReviewCategoryItemId = '';
		setReviewSelection(itemId, {
			categoryAccountId: account.id,
			categoryQuery: accountLabel(account)
		});
	}

	function updateReviewCategoryQuery(itemId, amountCents, query) {
		const normalized = query.trim();
		const matches = getReviewCategoryOptions({ amount_cents: amountCents }, query);
		activeReviewCategoryItemId = itemId;
		setReviewSelection(itemId, {
			categoryQuery: query,
			// Clear selection when query is empty; auto-select only on exact single match
			categoryAccountId: !normalized
				? ''
				: matches.length === 1
					? matches[0].id
					: reviewSelections[itemId]?.categoryAccountId
		});
	}

	function startTransactionFiltering() {
		transactionViewMode = 'filtered';
	}

	function startTransactionEdit(entry) {
		transactionViewMode = 'filtered';
		editingTransactionId = entry.id;
		editingTransactionDraft = {
			entryDate: entry.entry_date || '',
			description: entry.description || '',
			memo: entry.memo || '',
			lineAccounts: (entry.lines ?? []).map((line) => ({
				lineId: line.id,
				accountId: line.account_id || '',
				query: line.account ? accountLabel(line.account) : ''
			}))
		};
	}

	function stopTransactionEdit() {
		editingTransactionId = '';
		editingTransactionDraft = {
			entryDate: '',
			description: '',
			memo: '',
			lineAccounts: []
		};
	}

	function updateTransactionLineAccount(lineId, accountId, query = '') {
		editingTransactionDraft = {
			...editingTransactionDraft,
			lineAccounts: (editingTransactionDraft.lineAccounts ?? []).map((line) =>
				line.lineId === lineId ? { ...line, accountId, query } : line
			)
		};
	}

	function updateTransactionLineAccountQuery(lineId, query) {
		editingTransactionDraft = {
			...editingTransactionDraft,
			lineAccounts: (editingTransactionDraft.lineAccounts ?? []).map((line) =>
				line.lineId === lineId ? { ...line, query } : line
			)
		};
	}

	function getEditingTransactionLine(lineId) {
		return (
			(editingTransactionDraft.lineAccounts ?? []).find((line) => line.lineId === lineId) ?? null
		);
	}

	function isSavingTransaction(entryId) {
		return Boolean(savingTransactionIds[entryId]);
	}

	function setSavingTransaction(entryId, value) {
		savingTransactionIds = {
			...savingTransactionIds,
			[entryId]: value
		};
	}

	const receiptFileAccept =
		'image/jpeg,image/png,image/webp,application/pdf,text/plain,text/csv,.txt,.csv';

	const reportVisibilityOptions = [
		{
			key: 'activity',
			name: 'showActivity',
			shortLabel: 'Activity',
			fullLabel: 'Activity report',
			defaultChecked: true
		},
		{
			key: 'position',
			name: 'showPosition',
			shortLabel: 'Position',
			fullLabel: 'Position report',
			defaultChecked: true
		},
		{
			key: 'budgets',
			name: 'showBudgets',
			shortLabel: 'Budgets',
			fullLabel: 'Budgets',
			defaultChecked: false
		},
		{
			key: 'cash',
			name: 'showCash',
			shortLabel: 'Cash totals',
			fullLabel: 'Cash totals',
			defaultChecked: true
		},
		{
			key: 'notes',
			name: 'showNotes',
			shortLabel: 'Notes',
			fullLabel: 'Notes',
			defaultChecked: true
		}
	];

	function receiptViewHref(receiptId) {
		return `/api/groups/${encodeURIComponent(groupSlug)}/accounting/receipts/${encodeURIComponent(receiptId)}`;
	}

	function receiptsForFeedItem(item) {
		const receipts = [...(item.receipts ?? []), ...(item.matched_entry?.receipts ?? [])];
		return Array.from(
			new Map(
				receipts.filter((receipt) => receipt?.id).map((receipt) => [receipt.id, receipt])
			).values()
		);
	}

	function clearReceiptInput(formElement) {
		const input = formElement?.querySelector('input[name="receipt"]');
		if (input) input.value = '';
	}

	function isReceiptUploading(kind, id) {
		return uploadingReceiptTarget === `${kind}:${id}`;
	}

	function enhanceTransactionEdit(entryId) {
		return ({ submitter }) => {
			const isReceiptUpload = submitter?.name === 'attachReceipt';
			const isVoidAction = submitter?.getAttribute('formaction') === '?/voidEntry';
			if (isReceiptUpload) uploadingReceiptTarget = `entry:${entryId}`;
			else setSavingTransaction(entryId, true);
			return async ({ result, update, formElement }) => {
				try {
					const didComplete = await completeFormUpdate(update, result, {
						onSuccess: async () => {
							if (isReceiptUpload) {
								clearReceiptInput(formElement);
								receiptUploadEntryId = '';
							} else {
								stopTransactionEdit();
							}
						}
					});
					if (didComplete && isVoidAction) {
						await restoreConnectedFocusIfDetached('accounting-ledger-entries');
					}
				} finally {
					if (isReceiptUpload) uploadingReceiptTarget = '';
					else setSavingTransaction(entryId, false);
				}
			};
		};
	}

	function groupBankReviewItems(items) {
		const grouped = new Map();
		for (const item of items) {
			const accountId = item.account_id || '';
			const account = accounts.find((candidate) => candidate.id === accountId);
			const key = accountId || '__unassigned__';
			if (!grouped.has(key)) {
				grouped.set(key, {
					accountId,
					account,
					items: []
				});
			}
			grouped.get(key).items.push(item);
		}
		return Array.from(grouped.values()).sort((left, right) => {
			const leftIndex = mappedBankFeedAccounts.findIndex(
				(account) => account.account_id === left.accountId
			);
			const rightIndex = mappedBankFeedAccounts.findIndex(
				(account) => account.account_id === right.accountId
			);
			if (leftIndex === rightIndex)
				return String(left.accountId).localeCompare(String(right.accountId));
			if (leftIndex === -1) return 1;
			if (rightIndex === -1) return -1;
			return leftIndex - rightIndex;
		});
	}

	function isPostingFeedItem(feedItemId) {
		return Boolean(postingFeedItemIds[feedItemId]);
	}

	function setPostingFeedItem(feedItemId, value) {
		postingFeedItemIds = {
			...postingFeedItemIds,
			[feedItemId]: value
		};
	}

	function rotateRequestId(key) {
		if (!globalThis.crypto?.randomUUID) return;
		requestIds = { ...requestIds, [key]: globalThis.crypto.randomUUID() };
	}

	function enhanceIdempotentForm(key) {
		return () =>
			async ({ result, update }) => {
				const succeeded = result?.type === 'success' && !result.data?.accounting_error;
				await completeFormUpdate(update, result, {
					reset: succeeded,
					succeeded,
					onSuccess: () => {
						rotateRequestId(key);
						clearDirtyForm(key);
						if (key === 'journal') {
							resetJournalLines();
						}
					}
				});
			};
	}

	/**
	 * @param {string} key
	 * @param {{ reset?: boolean }} [options]
	 */
	function enhanceGuardedForm(key, { reset = true } = {}) {
		return () =>
			async ({ result, update }) => {
				const succeeded = result?.type === 'success' && !result.data?.accounting_error;
				await completeFormUpdate(update, result, {
					reset: reset && succeeded,
					succeeded,
					onSuccess: () => {
						clearDirtyForm(key);
					}
				});
			};
	}

	const bankReviewGroups = $derived(groupBankReviewItems(reviewableFeedItems));

	function enhancePostFeedItem(feedItemId) {
		return ({ submitter }) => {
			const isReceiptUpload = submitter?.name === 'attachReceipt';
			if (isReceiptUpload) uploadingReceiptTarget = `feed:${feedItemId}`;
			else setPostingFeedItem(feedItemId, true);
			return async ({ result, update, formElement }) => {
				try {
					const didComplete = await completeFormUpdate(update, result, {
						onSuccess: async () => {
							if (isReceiptUpload) {
								clearReceiptInput(formElement);
								receiptUploadFeedItemId = '';
							} else {
								rotateRequestId(`feed:${feedItemId}`);
							}
						}
					});
					if (didComplete && !isReceiptUpload) {
						await restoreConnectedFocusIfDetached('accounting-bank-review-queue');
					}
				} finally {
					if (isReceiptUpload) uploadingReceiptTarget = '';
					else setPostingFeedItem(feedItemId, false);
				}
			};
		};
	}

	function enhanceInlineAccount() {
		return async ({ result, update }) => {
			const didComplete = await completeFormUpdate(update, result);
			if (!didComplete && result.type === 'failure') {
				accountGroups = groupAccountsByKind(accounts);
			}
		};
	}

	async function startGroupEdit(kind, displayGroup) {
		editingGroupKey = groupKey(kind, displayGroup);
		editingGroupValue = displayGroup;
		await tick();
		groupLabelInput?.focus?.();
	}

	function stopGroupEdit() {
		editingGroupKey = '';
		editingGroupValue = '';
	}

	function enhanceGroupEdit() {
		return async ({ result, update }) => {
			await completeFormUpdate(update, result, {
				onSuccess: () => {
					stopGroupEdit();
				}
			});
		};
	}

	async function openMercuryEdit() {
		mercuryEditMode = true;
		await tick();
		mercuryApiKeyInput?.focus?.();
	}

	async function cancelMercuryEdit() {
		clearDirtyForm('mercury');
		mercuryEditMode = false;
		await tick();
		mercuryEditButton?.focus?.();
	}

	function enhanceSaveConnections() {
		return async ({ result, update }) => {
			await completeFormUpdate(update, result, {
				onSuccess: () => {
					clearDirtyForm('mercury');
					mercuryEditMode = false;
				}
			});
		};
	}

	function enhanceSyncAll() {
		syncAllBusy = true;
		return async ({ result, update }) => {
			try {
				await completeFormUpdate(update, result);
			} finally {
				syncAllBusy = false;
			}
		};
	}

	$effect(() => {
		if (!mercuryConnected) mercuryEditMode = true;
	});

	$effect(() => {
		if (!bankFeedAccounts.length || !reviewableFeedItems.length) return;
		let nextSelections = reviewSelections;
		let didChange = false;
		for (const item of reviewableFeedItems) {
			if (Object.hasOwn(nextSelections, item.id)) continue;
			const categoryAccount = accounts.find((account) => account.id === item.suggested_account_id);
			nextSelections = {
				...nextSelections,
				[item.id]: {
					categoryAccountId:
						item.suggested_account_id ||
						(item.amount_cents >= 0 ? incomeAccounts[0]?.id : expenseAccounts[0]?.id) ||
						'',
					categoryQuery: categoryAccount ? accountLabel(categoryAccount) : ''
				}
			};
			didChange = true;
		}
		if (didChange) {
			reviewSelections = nextSelections;
		}
	});

	$effect(() => {
		if (!csvImportAccountId && cashAccounts.length) {
			csvImportAccountId = cashAccounts[0]?.id || '';
			return;
		}
		if (csvImportAccountId && !cashAccounts.some((account) => account.id === csvImportAccountId)) {
			csvImportAccountId = cashAccounts[0]?.id || '';
		}
	});

	$effect(() => {
		const signature = `${data.report_period_key ?? 'this_year'}|${data.report_from ?? ''}|${data.report_to ?? ''}`;
		if (signature === reportSyncSignature) return;
		reportSyncSignature = signature;
		reportPeriodKey = data.report_period_key ?? 'this_year';
		reportFrom = data.report_from ?? '';
		reportTo = data.report_to ?? '';
		if (data.report_filter_active && !page.url.searchParams.has('tab'))
			setActiveTab('reports', { replaceState: true });
	});

	function reportExportHref(format, type) {
		const params = new URLSearchParams();
		params.set('period', reportPeriodKey);
		if (reportPeriodKey === 'custom') {
			if (reportFrom) params.set('from', reportFrom);
			if (reportTo) params.set('to', reportTo);
		}
		if (type) {
			params.set('type', type);
		}
		return `/api/groups/${encodeURIComponent(data.group?.slug)}/accounting/export/report.${format}?${params.toString()}`;
	}

	/** @type {(() => void) | null} */
	let teardownReportPrint = null;

	function printReport(type) {
		teardownReportPrint = printAccountingReport({
			type,
			report,
			groupName: data.group?.name || 'Organization',
			reportPeriodLabel,
			currency,
			formatCents,
			formatDate
		});
	}

	onDestroy(() => {
		unlockSyncDetailsScroll();
		teardownReportPrint?.();
		teardownReportPrint = null;
	});

	async function applyReportFilters(nextPeriod = reportPeriodKey) {
		if (typeof window === 'undefined') return;
		if (nextPeriod === 'custom' && (!reportFrom || !reportTo || reportFrom > reportTo)) return;
		const url = new URL(window.location.href);
		url.searchParams.set('tab', 'reports');
		url.searchParams.set('period', nextPeriod);
		if (nextPeriod === 'custom') {
			url.searchParams.set('from', reportFrom);
			url.searchParams.set('to', reportTo);
		} else {
			url.searchParams.delete('from');
			url.searchParams.delete('to');
		}
		activeTab = 'reports';
		await goto(url.toString(), { replaceState: true, reset: false });
	}

	async function handleAccountBucketChange(event, account, kind) {
		const selectEl = event.currentTarget;
		const nextGroup = String(selectEl.value || '').trim();
		if (!nextGroup) return;

		selectEl.form?.requestSubmit();

		const currentGroups = accountGroups[kind] ?? [];
		const movedAccount = { ...account, display_group: nextGroup };
		const nextKindGroups = [];
		let placed = false;

		for (const group of currentGroups) {
			const remaining = group.accounts.filter((item) => item.id !== account.id);
			if (group.displayGroup === nextGroup) {
				nextKindGroups.push({
					...group,
					accounts: [...remaining, movedAccount]
				});
				placed = true;
			} else if (remaining.length > 0) {
				nextKindGroups.push({
					...group,
					accounts: remaining
				});
			}
		}

		if (!placed) {
			nextKindGroups.push({
				displayGroup: nextGroup,
				accounts: [movedAccount]
			});
		}

		accountGroups = {
			...accountGroups,
			[kind]: nextKindGroups
		};
		bucketAnnouncement = `Moved ${account.name} to ${nextGroup} bucket.`;

		await tick();
		const relocatedSelect = document.querySelector(
			`select[data-bucket-select-id="${CSS.escape(String(account.id))}"]`
		);
		if (relocatedSelect instanceof HTMLElement) relocatedSelect.focus();
	}

	async function connectFinancialAccounts() {
		financialConnectionsBusy = true;
		financialConnectionsMessage = '';
		try {
			const sessionResponse = await fetch(
				`/api/groups/${encodeURIComponent(data.group?.slug)}/accounting/stripe-financial-connections/session`,
				{ method: 'POST' }
			);
			const sessionPayload = await sessionResponse.json().catch(() => ({}));
			if (!sessionResponse.ok) {
				throw new Error(sessionPayload.error || 'Unable to start bank linking.');
			}
			const stripe = await loadStripe(sessionPayload.publishableKey);
			if (!stripe) throw new Error('Unable to load Stripe.');
			const result = await stripe.collectFinancialConnectionsAccounts({
				clientSecret: sessionPayload.clientSecret
			});
			if (result.error) throw new Error(result.error.message || 'Bank linking was cancelled.');
			const completeResponse = await fetch(
				`/api/groups/${encodeURIComponent(data.group?.slug)}/accounting/stripe-financial-connections/complete`,
				{
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({
						session_id: result.financialConnectionsSession?.id || sessionPayload.sessionId
					})
				}
			);
			const completePayload = await completeResponse.json().catch(() => ({}));
			if (!completeResponse.ok) {
				throw new Error(completePayload.error || 'Unable to finish bank linking.');
			}
			financialConnectionsMessage = 'Bank accounts linked. Refreshing activity...';
			await refreshPageData();
		} catch (error) {
			financialConnectionsMessage = error?.message || 'Unable to link bank accounts.';
		} finally {
			financialConnectionsBusy = false;
		}
	}

	const journalJson = $derived(JSON.stringify(journalLines));
	const journalDebitTotal = $derived(
		journalLines.reduce((sum, line) => sum + Math.round(Number(line.debit || 0) * 100), 0)
	);
	const journalCreditTotal = $derived(
		journalLines.reduce((sum, line) => sum + Math.round(Number(line.credit || 0) * 100), 0)
	);
	let today = $state('');
	onMount(() => {
		const date = new Date();
		today = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
		if (globalThis.crypto?.randomUUID) {
			requestIds = {
				recordMoney: globalThis.crypto.randomUUID(),
				transfer: globalThis.crypto.randomUUID(),
				openingBalance: globalThis.crypto.randomUUID(),
				journal: globalThis.crypto.randomUUID(),
				...Object.fromEntries(
					feedItems.map((item) => [`feed:${item.id}`, globalThis.crypto.randomUUID()])
				)
			};
		}
		requestIdsReady = true;
		/** @param {BeforeUnloadEvent} event */
		const warn = (event) => {
			if (!hasUnsavedChanges) return;
			event.preventDefault();
			event.returnValue = '';
		};
		window.addEventListener('beforeunload', warn);
		return () => window.removeEventListener('beforeunload', warn);
	});
	$effect(() => {
		if (!requestIdsReady || !globalThis.crypto?.randomUUID) return;
		const missing = feedItems.filter((item) => !requestIds[`feed:${item.id}`]);
		if (!missing.length) return;
		requestIds = {
			...requestIds,
			...Object.fromEntries(
				missing.map((item) => [`feed:${item.id}`, globalThis.crypto.randomUUID()])
			)
		};
	});
	const selectedYear = $derived(data.year || new Date().getFullYear());
	const yearStart = $derived(data.fiscal_year_from || `${selectedYear}-01-01`);
	const yearEnd = $derived(data.fiscal_year_to || `${selectedYear}-12-31`);
	const fiscalYearOptions = $derived(
		Array.from({ length: 7 }, (_, index) => Number(selectedYear) - 5 + index)
	);
	const fiscalYearSelectOptions = $derived(
		fiscalYearOptions.map((fiscalYear) => ({
			value: String(fiscalYear),
			label: `FY ${fiscalYear}`
		}))
	);
	const fiscalMonths = Array.from({ length: 12 }, (_, index) => ({
		value: index + 1,
		label: new Intl.DateTimeFormat('en-US', { month: 'long' }).format(new Date(2020, index, 1))
	}));

	/**
	 * @param {string | number} rawYear
	 */
	function changeBudgetYear(rawYear) {
		const nextYear = Number(rawYear);
		if (!Number.isInteger(nextYear) || nextYear < 2000 || nextYear > 2200) return;
		const url = new URL(page.url.href);
		url.searchParams.set('tab', 'budgets');
		url.searchParams.set('year', String(nextYear));
		void goto(`${url.pathname}${url.search}`, { reset: false });
	}
</script>

<svelte:head>
	<title
		>{page.url.searchParams.get('tab') === 'banking' ? 'Bank Feeds' : 'Accounting'} | {data.group
			?.name ?? 'Group'}</title
	>
</svelte:head>

{#snippet entryDateField()}
	<label class="label">
		<span class="text-surface-700-300 text-xs font-semibold">Date</span>
		<input class="input preset-tonal-surface" type="date" name="entryDate" value={today} required />
	</label>
{/snippet}

{#snippet currencyAmountField(label = 'Amount', min = '0.01')}
	<label class="label">
		<span class="text-surface-700-300 text-xs font-semibold">{label}</span>
		<div class="relative">
			<span class="text-surface-700-300 absolute top-1/2 left-3.5 -translate-y-1/2 font-semibold"
				>{currencySymbol()}</span
			>
			<input
				class="input preset-tonal-surface pl-7"
				type="number"
				step="0.01"
				{min}
				name="amount"
				placeholder="0.00"
				required
			/>
		</div>
	</label>
{/snippet}

{#snippet accountSelectField(label, name, options, required = false, selectedIndex = -1)}
	<label class="label">
		<span class="text-surface-700-300 text-xs font-semibold">{label}</span>
		<select class="select preset-tonal-surface" {name} {required}>
			{#each options as account, index}
				<option value={account.id} selected={selectedIndex === index}>{account.name}</option>
			{/each}
		</select>
	</label>
{/snippet}

{#snippet visibilityFieldset(
	legendId,
	fieldsetClass,
	containerClass,
	labelVariant = 'short',
	legend
)}
	<fieldset class={fieldsetClass} aria-labelledby={legendId}>
		{@render legend()}
		<div class={containerClass}>
			{#each reportVisibilityOptions as option (option.name)}
				<label class="flex cursor-pointer items-center gap-2 text-sm font-medium">
					<input
						class="checkbox"
						type="checkbox"
						name={option.name}
						checked={option.defaultChecked
							? visibility[option.key] !== false
							: visibility[option.key] === true}
					/>
					<span>{labelVariant === 'full' ? option.fullLabel : option.shortLabel}</span>
				</label>
			{/each}
		</div>
	</fieldset>
{/snippet}

{#snippet receiptLinks(items, linkClass = '')}
	{#each items as receipt (receipt.id)}
		<a
			class={`text-secondary-700 dark:text-primary-500 inline-flex max-w-full items-center gap-1 text-xs font-semibold underline-offset-2 hover:underline pointer-coarse:min-h-11 ${linkClass}`.trim()}
			href={receiptViewHref(receipt.id)}
			target="_blank"
			rel="noreferrer"
			title={`View ${receipt.file_name}`}
		>
			<IconReceipt class="h-3.5 w-3.5 shrink-0" />
			<span class="truncate">{receipt.file_name}</span>
		</a>
	{/each}
{/snippet}

{#snippet inlineReceiptUploader(panelId, containerClass, uploading, disabled, description)}
	<div id={panelId} class={containerClass}>
		<label class="label min-w-0 flex-1">
			<span class="text-surface-700-300 text-xs font-semibold"
				>Receipt · PDF, JPG, PNG, WebP, text, or CSV · up to 10 MB</span
			>
			<input
				class="input preset-tonal-surface text-xs"
				type="file"
				name="receipt"
				accept={receiptFileAccept}
				required
			/>
		</label>
		<button
			class="btn btn-sm preset-filled-primary-500 font-semibold"
			name="attachReceipt"
			type="submit"
			formaction="?/attachReceipt"
			formenctype="multipart/form-data"
			{disabled}
		>
			{uploading ? 'Attaching…' : 'Attach'}<span class="sr-only">, receipt for {description}</span>
		</button>
	</div>
{/snippet}

<div class="space-y-6 pb-8">
	{#if form?.accounting_error || data.accounting_error}
		<div
			class="card border-error-500/30 bg-error-500/10 text-error-700-300 rounded-xl p-4 text-sm font-semibold"
			role="alert"
			aria-live="assertive"
		>
			{form?.accounting_error || data.accounting_error}
		</div>
	{:else if form?.accounting_success}
		<div
			class="card border-success-500/30 bg-success-500/10 text-success-900 dark:text-success-300 rounded-xl p-4 text-sm font-semibold"
		>
			<p role="status">Saved successfully.</p>
			{#if form.accounting_warning}
				<div
					class="card border-warning-500/30 bg-warning-500/10 dark:text-warning-300 mt-3 p-3 text-sm font-semibold text-amber-900"
				>
					<p role="alert">{form.accounting_warning}</p>
					<button
						class="btn btn-sm preset-outlined-surface-500 mt-2 font-semibold"
						type="button"
						onclick={() => setActiveTab('settings')}
					>
						Attach receipt to saved transaction
					</button>
				</div>
			{/if}
		</div>
	{/if}

	<!-- Metric Cards Grid -->
	<section class="grid grid-cols-1 gap-3 sm:grid-cols-2 sm:gap-4 lg:grid-cols-4">
		<!-- Cash on Hand -->
		<div
			class="card preset-tonal-surface border-surface-500/10 border p-5 shadow-sm transition-all duration-200 hover:scale-[1.01] hover:shadow-md"
		>
			<div class="flex items-center justify-between gap-3">
				<div class="min-w-0 space-y-1">
					<p class="text-surface-700-300 text-xs font-semibold tracking-wider uppercase">
						Net position
					</p>
					<p class="text-2xl font-bold tracking-tight [overflow-wrap:anywhere]">
						{formatCents(report.totals?.assets_cents - report.totals?.liabilities_cents)}
					</p>
				</div>
				<div
					class="bg-primary-500/10 text-primary-950 dark:bg-primary-500/20 dark:text-primary-500 shrink-0 rounded-xl p-3"
				>
					<IconBanknote class="h-6 w-6" />
				</div>
			</div>
		</div>
		<!-- Money In -->
		<div
			class="card preset-tonal-surface border-surface-500/10 border p-5 shadow-sm transition-all duration-200 hover:scale-[1.01] hover:shadow-md"
		>
			<div class="flex items-center justify-between gap-3">
				<div class="min-w-0 space-y-1">
					<p class="text-surface-700-300 text-xs font-semibold tracking-wider uppercase">
						Money in · {reportPeriodLabel}
					</p>
					<p
						class="text-success-900 dark:text-success-300 text-2xl font-bold tracking-tight [overflow-wrap:anywhere]"
					>
						{formatCents(report.totals?.income_cents)}
					</p>
				</div>
				<div
					class="bg-success-500/10 text-success-900 dark:bg-success-500/20 dark:text-success-400 shrink-0 rounded-xl p-3"
				>
					<IconArrowDownLeft class="h-6 w-6" />
				</div>
			</div>
		</div>
		<!-- Money Out -->
		<div
			class="card preset-tonal-surface border-surface-500/10 border p-5 shadow-sm transition-all duration-200 hover:scale-[1.01] hover:shadow-md"
		>
			<div class="flex items-center justify-between gap-3">
				<div class="min-w-0 space-y-1">
					<p class="text-surface-700-300 text-xs font-semibold tracking-wider uppercase">
						Money out · {reportPeriodLabel}
					</p>
					<p
						class="dark:text-warning-300 text-2xl font-bold tracking-tight [overflow-wrap:anywhere] text-amber-900"
					>
						{formatCents(report.totals?.expense_cents)}
					</p>
				</div>
				<div
					class="bg-warning-500/10 text-warning-900 dark:bg-warning-500/20 dark:text-warning-400 shrink-0 rounded-xl p-3"
				>
					<IconArrowUpRight class="h-6 w-6" />
				</div>
			</div>
		</div>
		<!-- Net This Year -->
		<div
			class="card preset-tonal-surface border-surface-500/10 border p-5 shadow-sm transition-all duration-200 hover:scale-[1.01] hover:shadow-md"
		>
			<div class="flex items-center justify-between gap-3">
				<div class="min-w-0 space-y-1">
					<p class="text-surface-700-300 text-xs font-semibold tracking-wider uppercase">
						Net · {reportPeriodLabel}
					</p>
					<p
						class="text-2xl font-bold tracking-tight [overflow-wrap:anywhere] {report.totals
							?.net_cents >= 0
							? 'text-secondary-700-300'
							: 'text-error-700-300'}"
					>
						{formatCents(report.totals?.net_cents)}
					</p>
				</div>
				<div
					class="bg-secondary-500/10 text-secondary-500 dark:bg-secondary-500/20 shrink-0 rounded-xl p-3"
				>
					<IconScale class="h-6 w-6" />
				</div>
			</div>
		</div>
	</section>

	<!-- Tabs Navigation Container -->
	<div
		role="navigation"
		aria-label="Accounting sections"
		class="card preset-tonal-surface border-surface-500/10 grid grid-cols-2 gap-1.5 rounded-xl border p-1.5 shadow-sm sm:grid-cols-3 lg:grid-cols-5 2xl:flex 2xl:flex-nowrap 2xl:overflow-x-auto"
	>
		{#each tabs as tab}
			{@const Icon = tab.icon}
			<button
				type="button"
				aria-current={activeTab === tab.id ? 'page' : undefined}
				class="btn btn-sm flex min-w-0 items-center justify-start gap-2 rounded-lg px-3 py-2.5 font-semibold tracking-wide transition-all 2xl:w-auto 2xl:shrink-0 2xl:px-4 {activeTab ===
				tab.id
					? 'preset-filled-primary-500 shadow-sm'
					: 'text-surface-700-300 hover:bg-surface-500/10'}"
				onclick={() => setActiveTab(tab.id)}
			>
				<Icon class="h-4 w-4 shrink-0" />
				<span class="min-w-0 truncate">{tab.label}</span>
			</button>
		{/each}
	</div>

	<!-- Tab Panels -->
	{#if activeTab === 'overview'}
		<section class="card preset-tonal-surface border-surface-500/10 space-y-4 border p-5 shadow-sm">
			<ManageCardHeader
				title="Accounting setup"
				titleClass="text-surface-900-100 text-lg font-bold tracking-tight"
				subtitle={setupComplete
					? 'Your account is ready for regular bookkeeping.'
					: 'Complete these steps to make your reports and bank reviews reliable.'}
				divider={true}
			>
				{#snippet badges()}
					<span
						class="badge {setupComplete
							? 'preset-tonal-success'
							: 'preset-tonal-primary'} font-semibold"
					>
						{setupSteps.filter((step) => step.done).length} of {setupSteps.length} complete
					</span>
				{/snippet}
			</ManageCardHeader>
			<div class="grid gap-3 md:grid-cols-2 xl:grid-cols-5">
				{#each setupSteps as step, index}
					<div
						class="bg-surface-500/5 border-surface-500/10 flex min-w-0 flex-col gap-3 rounded-xl border p-3"
					>
						<div class="flex items-start gap-2">
							<span
								class="{step.done
									? 'text-success-900 dark:text-success-300'
									: 'text-surface-700-300'} mt-0.5 shrink-0"
							>
								{#if step.done}<IconCheckCircle2 class="h-4 w-4" />{:else}<span
										class="inline-flex h-4 w-4 items-center justify-center rounded-full border text-[10px] font-bold"
										>{index + 1}</span
									>{/if}
							</span>
							<div class="min-w-0">
								<h3 class="text-surface-900-100 text-sm font-semibold">{step.label}</h3>
								<p class="text-surface-600-400 mt-1 text-xs leading-relaxed">{step.detail}</p>
							</div>
						</div>
						<button
							class="btn btn-sm {step.done
								? 'preset-tonal-surface'
								: 'preset-outlined-primary-500'} mt-auto w-full justify-center font-semibold"
							type="button"
							onclick={() => setActiveTab(step.tab)}
						>
							{step.action}
						</button>
					</div>
				{/each}
			</div>
		</section>
		<section class="grid gap-6 lg:grid-cols-[minmax(0,1.3fr)_minmax(0,0.7fr)]">
			<!-- Monthly Stats -->
			<div class="card preset-tonal-surface border-surface-500/10 space-y-4 border p-5 shadow-sm">
				<ManageCardHeader
					icon={IconChartColumn}
					title="Monthly Performance"
					titleClass="text-surface-900-100 text-lg font-bold tracking-tight"
					divider={true}
				>
					{#snippet badges()}
						<span class="badge preset-outlined-surface-500 font-semibold"
							>{data.fiscal_year_label || `FY ${data.year}`}</span
						>
					{/snippet}
				</ManageCardHeader>

				<div class="space-y-2">
					{#if report.monthly.length > 0}
						<ResponsiveTableScroll label="Monthly performance summary">
							<table class="w-full min-w-[26rem] border-collapse text-left text-sm">
								<caption class="sr-only">
									Monthly performance for {data.fiscal_year_label || `FY ${data.year}`}
								</caption>
								<thead>
									<tr
										class="text-surface-700-300 border-surface-500/15 border-b text-xs font-bold tracking-wider uppercase"
									>
										<th scope="col" class="px-4 py-2.5 text-left">Month</th>
										<th
											scope="col"
											class="text-success-900 dark:text-success-300 px-4 py-2.5 text-left"
											>Income</th
										>
										<th
											scope="col"
											class="dark:text-warning-300 px-4 py-2.5 text-left text-amber-900"
											>Expenses</th
										>
										<th scope="col" class="px-4 py-2.5 text-right">Net</th>
									</tr>
								</thead>
								<tbody class="divide-surface-500/10 divide-y font-medium">
									{#each report.monthly as month}
										<tr
											class="bg-surface-500/5 hover:bg-surface-500/10 transition-colors duration-150"
										>
											<th
												scope="row"
												class="text-surface-900-100 px-4 py-3 text-left font-semibold whitespace-nowrap"
											>
												{monthLabel(month.month)}
											</th>
											<td
												class="text-success-900 dark:text-success-300 px-4 py-3 whitespace-nowrap tabular-nums"
											>
												{formatCents(month.income_cents)}
											</td>
											<td
												class="dark:text-warning-300 px-4 py-3 whitespace-nowrap text-amber-900 tabular-nums"
											>
												{formatCents(month.expense_cents)}
											</td>
											<td
												class="px-4 py-3 text-right font-bold whitespace-nowrap tabular-nums {month.net_cents >=
												0
													? 'text-surface-900-100'
													: 'text-error-700-300'}"
											>
												{formatCents(month.net_cents)}
											</td>
										</tr>
									{/each}
								</tbody>
							</table>
						</ResponsiveTableScroll>
					{:else}
						<div
							class="bg-surface-500/5 border-surface-500/20 flex flex-col items-center justify-center rounded-xl border border-dashed p-8 text-center"
						>
							<IconChartColumn class="text-surface-400 mb-2 h-8 w-8 opacity-50" />
							<p class="text-surface-700-300 text-sm font-medium">No activity recorded yet.</p>
						</div>
					{/if}
				</div>
			</div>

			<!-- Action Center -->
			<div class="space-y-6">
				<!-- Needs Review -->
				<div class="card preset-tonal-surface border-surface-500/10 space-y-4 border p-5 shadow-sm">
					<ManageCardHeader
						icon={IconListChecks}
						tone="warning"
						title="Needs Review"
						titleClass="text-surface-900-100 text-lg font-bold tracking-tight"
						divider={true}
					>
						{#snippet badges()}
							<span
								class="badge {bankReviewTotal > 0
									? 'preset-filled-warning-500 animate-pulse'
									: 'preset-tonal-success'} font-bold"
							>
								{bankReviewTotal}
							</span>
						{/snippet}
					</ManageCardHeader>

					{#if bankReviewTotal > 0}
						<p class="text-surface-700-300 text-sm leading-relaxed">
							You have <span class="dark:text-warning-300 font-semibold text-amber-900"
								>{bankReviewTotal}</span
							> imported bank transactions awaiting review. Some may have a suggested match to confirm.
						</p>
						<button
							class="btn btn-sm preset-filled-warning-500 flex w-full items-center justify-center gap-2 font-bold"
							type="button"
							onclick={() => setActiveTab('banking')}
						>
							<IconListChecks class="h-4 w-4" />
							<span>Review Transactions</span>
						</button>
					{:else}
						<div class="flex flex-col items-center justify-center py-4 text-center">
							<div
								class="bg-success-500/10 text-success-900 dark:text-success-400 mb-2 rounded-full p-3"
							>
								<IconCheckCircle2 class="h-6 w-6" />
							</div>
							<p class="text-success-900 dark:text-success-300 text-sm font-semibold">
								All caught up!
							</p>
							<p class="text-surface-700-300 mt-1 text-xs">No transaction items need review.</p>
						</div>
					{/if}
				</div>

				<!-- Recent Activity -->
				<div
					id="accounting-recent-activity-card"
					tabindex="-1"
					class="card preset-tonal-surface border-surface-500/10 space-y-4 border p-5 shadow-sm"
				>
					<ManageCardHeader
						icon={IconReceipt}
						tone="secondary"
						title="Recent Activity"
						titleClass="text-surface-900-100 text-lg font-bold tracking-tight"
						divider={true}
					/>

					<div class="space-y-2">
						{#each recentEntries.slice(0, 6) as entry}
							{@const presentation = transactionAmountPresentation(entry)}
							<form
								method="POST"
								use:enhance={enhanceDashboardVoid()}
								action="?/voidEntry"
								class="bg-surface-500/5 hover:bg-surface-500/10 border-surface-500/5 flex flex-wrap items-center justify-between gap-3 rounded-xl border p-3.5 text-sm transition-all duration-150"
							>
								<input type="hidden" name="entryId" value={entry.id} />
								<input type="hidden" name="reason" value="Voided from dashboard" />
								<div class="min-w-[min(100%,10rem)] flex-1 space-y-1">
									<p class="text-surface-900-100 truncate font-semibold">
										{entry.description}
									</p>
									<div class="text-surface-700-300 flex flex-wrap items-center gap-2 text-xs">
										<span>{formatDate(entry.entry_date)}</span>
										<span class="opacity-30">•</span>
										<span
											class="badge preset-outlined-surface-500 px-1.5 py-0 text-[10px] font-medium uppercase"
											>{entry.entry_type}</span
										>
										{#if entry.status === 'void'}
											<span class="badge preset-tonal-error px-1.5 py-0 text-[10px] font-semibold"
												>Voided · reversal recorded</span
											>
										{:else if entry.source === 'reversal'}
											<span class="badge preset-tonal-warning px-1.5 py-0 text-[10px] font-semibold"
												>Reversal</span
											>
										{/if}
									</div>
								</div>
								<ManageActionRow>
									<span class="font-bold tabular-nums {presentation.className}"
										>{presentation.sign}{formatCents(
											Math.abs(Number(entry.amount_cents || 0))
										)}</span
									>
									{#if entry.status !== 'void' && !entry.locked_at}
										<button
											class="btn btn-sm preset-tonal-error px-2.5 py-1 text-xs font-medium"
											type="submit"
											onclick={(event) => confirmVoid(event, entry.description)}
											>Void<span class="sr-only">, transaction {entry.description}</span></button
										>
									{/if}
								</ManageActionRow>
							</form>
						{:else}
							<div
								class="bg-surface-500/5 border-surface-500/20 flex flex-col items-center justify-center rounded-xl border border-dashed p-6 text-center"
							>
								<IconBanknote class="text-surface-400 mb-2 h-8 w-8 opacity-50" />
								<p class="text-surface-700-300 text-sm font-medium">No activity recorded yet.</p>
								<button
									class="btn btn-sm preset-filled-primary-500 mt-3"
									type="button"
									onclick={() => setActiveTab('enter')}
								>
									Add Balance or Entry
								</button>
							</div>
						{/each}
					</div>
				</div>
			</div>
		</section>
	{/if}

	{#if activeTab === 'enter'}
		<section class="grid gap-6 lg:grid-cols-3">
			<!-- Record Money Form -->
			<form
				method="POST"
				use:enhance={enhanceIdempotentForm('recordMoney')}
				action="?/recordMoney"
				enctype="multipart/form-data"
				oninput={() => markFormDirty('recordMoney')}
				onchange={() => markFormDirty('recordMoney')}
				class="card preset-tonal-surface border-surface-500/10 space-y-5 border p-6 shadow-sm lg:col-span-2"
			>
				<input
					type="hidden"
					name="requestId"
					value={requestIds.recordMoney || data.posting_request_ids?.recordMoney || ''}
				/>
				<ManageCardHeader
					icon={IconPlus}
					title="Record Money"
					titleClass="text-surface-900-100 text-lg font-bold tracking-tight"
					divider={true}
				>
					{#snippet actions()}
						<div
							role="group"
							aria-label="Transaction direction"
							class="card bg-surface-500/10 flex flex-wrap gap-1 rounded-lg p-1"
						>
							<button
								type="button"
								aria-pressed={moneyFlow === 'income'}
								class="btn btn-sm rounded px-3 py-1.5 font-semibold transition-all {moneyFlow ===
								'income'
									? 'preset-filled-success-500 text-surface-950 shadow-sm'
									: 'text-surface-700-300'}"
								onclick={() => (moneyFlow = 'income')}
							>
								Money in
							</button>
							<button
								type="button"
								aria-pressed={moneyFlow === 'expense'}
								class="btn btn-sm rounded px-3 py-1.5 font-semibold transition-all {moneyFlow ===
								'expense'
									? 'preset-filled-warning-500 text-surface-950 shadow-sm'
									: 'text-surface-700-300'}"
								onclick={() => (moneyFlow = 'expense')}
							>
								Money out
							</button>
						</div>
					{/snippet}
				</ManageCardHeader>

				<input type="hidden" name="flow" value={moneyFlow} />

				<div class="grid gap-4 sm:grid-cols-2">
					{@render entryDateField()}
					{@render currencyAmountField()}
					{@render accountSelectField(
						moneyFlow === 'income' ? 'Where did it land?' : 'Which account paid?',
						'cashAccountId',
						cashAccounts,
						true
					)}
					<label class="label">
						<span class="text-surface-700-300 text-xs font-semibold">Category</span>
						<select class="select preset-tonal-surface" name="categoryAccountId" required>
							{#each currentCategories as account}
								<option value={account.id}>{account.name}</option>
							{/each}
						</select>
					</label>
					<label class="label sm:col-span-2">
						<span class="text-surface-700-300 text-xs font-semibold">Description</span>
						<input
							class="input preset-tonal-surface"
							name="description"
							placeholder="Bike valet supplies, member dues, grant deposit"
							required
						/>
					</label>
					<label class="label sm:col-span-2">
						<span class="text-surface-700-300 text-xs font-semibold">Note</span>
						<textarea
							class="textarea preset-tonal-surface"
							name="memo"
							rows="2"
							placeholder="Add custom memo or notes..."></textarea>
					</label>
					<label class="label sm:col-span-2">
						<span class="text-surface-700-300 text-xs font-semibold">Receipt</span>
						<input
							class="input preset-tonal-surface file:bg-surface-500/10 file:text-surface-700 hover:file:bg-surface-500/20 file:mr-4 file:rounded-md file:border-0 file:px-3 file:py-1 file:text-xs file:font-semibold"
							type="file"
							name="receipt"
							accept={receiptFileAccept}
						/>
					</label>
				</div>

				<button
					class="btn preset-filled-primary-500 mt-2 flex w-full items-center justify-center gap-2 font-bold sm:w-auto"
					type="submit"
				>
					<IconReceipt class="h-4 w-4" />
					<span>Save Activity</span>
				</button>
			</form>

			<!-- Stacked sidebar forms -->
			<div class="space-y-6">
				<!-- Move Money -->
				<form
					method="POST"
					use:enhance={enhanceIdempotentForm('transfer')}
					action="?/transfer"
					oninput={() => markFormDirty('transfer')}
					onchange={() => markFormDirty('transfer')}
					class="card preset-tonal-surface border-surface-500/10 space-y-4 border p-5 shadow-sm"
				>
					<input
						type="hidden"
						name="requestId"
						value={requestIds.transfer || data.posting_request_ids?.transfer || ''}
					/>
					<ManageCardHeader
						icon={IconArrowRightLeft}
						title="Move Money"
						titleClass="text-surface-900-100 text-lg font-bold tracking-tight"
						divider={true}
					/>
					<div class="space-y-4">
						<input type="hidden" name="entryDate" value={today} />
						{@render accountSelectField('From', 'fromAccountId', cashAccounts)}
						{@render accountSelectField('To', 'toAccountId', cashAccounts, false, 1)}
						{@render currencyAmountField()}
						<input type="hidden" name="description" value="Transfer" />
						<button
							class="btn preset-outlined-primary-500 flex w-full items-center justify-center gap-2 font-bold"
							type="submit"
						>
							<IconArrowRightLeft class="h-4 w-4" />
							<span>Record Transfer</span>
						</button>
					</div>
				</form>

				<!-- Starting Balance -->
				<form
					method="POST"
					use:enhance={enhanceIdempotentForm('openingBalance')}
					action="?/openingBalance"
					oninput={() => markFormDirty('openingBalance')}
					onchange={() => markFormDirty('openingBalance')}
					class="card preset-tonal-surface border-surface-500/10 space-y-4 border p-5 shadow-sm"
				>
					<input
						type="hidden"
						name="requestId"
						value={requestIds.openingBalance || data.posting_request_ids?.openingBalance || ''}
					/>
					<ManageCardHeader
						icon={IconBanknote}
						tone="secondary"
						title="Starting Balance"
						titleClass="text-surface-900-100 text-lg font-bold tracking-tight"
						divider={true}
					/>
					<div class="space-y-4">
						<input type="hidden" name="entryDate" value={today} />
						{@render accountSelectField(
							'Account',
							'accountId',
							cashAccounts.filter((account) => account.kind === 'asset')
						)}
						{@render currencyAmountField()}
						<button class="btn preset-outlined-surface-500 w-full font-semibold" type="submit">
							Save Starting Balance
						</button>
					</div>
				</form>
			</div>
		</section>
	{/if}

	{#if activeTab === 'accounts'}
		<section class="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,22.5rem)]">
			<!-- Buckets & Categories list -->
			<div class="card preset-tonal-surface border-surface-500/10 space-y-5 border p-6 shadow-sm">
				<ManageCardHeader
					icon={IconWalletCards}
					title="Buckets & Categories"
					titleClass="text-surface-900-100 text-lg font-bold tracking-tight"
					divider={true}
				/>

				<p class="sr-only" role="status" aria-live="polite" aria-atomic="true">
					{bucketAnnouncement}
				</p>

				<div class="grid gap-4 sm:grid-cols-2">
					{#each accountKinds as kind}
						{@const bucketOptions = buildAccountingBucketOptions(kind, accountGroups[kind])}
						<div class="bg-surface-900 border-surface-700 min-w-0 space-y-4 border-2 p-4">
							<h3 class="text-surface-700-300 text-xs font-bold tracking-wider uppercase">
								{kind === 'asset'
									? '💼 Where money lives (Assets)'
									: kind === 'income'
										? '📥 Money in (Income)'
										: kind === 'expense'
											? '📤 Money out (Expense)'
											: kind === 'liability'
												? '💸 What we owe (Liability)'
												: '📈 Group balance (Equity)'}
							</h3>
							<div class="space-y-4">
								{#each accountGroups[kind] ?? [] as group, groupIndex (groupKey(kind, group.displayGroup))}
									{@const groupKeyValue = groupKey(kind, group.displayGroup)}
									{@const isEditingGroup = editingGroupKey === groupKeyValue}
									<div class="space-y-3">
										<div class="flex flex-wrap items-center justify-between gap-2">
											{#if isEditingGroup}
												<form
													method="POST"
													action="?/updateAccountGroup"
													use:enhance={enhanceGroupEdit}
													class="flex min-w-0 flex-1 items-center gap-2"
												>
													<input type="hidden" name="kind" value={kind} />
													<input
														type="hidden"
														name="currentDisplayGroup"
														value={group.displayGroup}
													/>
													<label for={`account-group-label-${kind}-${groupIndex}`} class="sr-only">
														Group label for {group.displayGroup}
													</label>
													<input
														id={`account-group-label-${kind}-${groupIndex}`}
														class="input preset-tonal-surface min-w-0 flex-1"
														name="displayGroup"
														value={editingGroupValue}
														bind:this={groupLabelInput}
														oninput={(event) => (editingGroupValue = event.currentTarget.value)}
														onblur={requestInlineSave}
														onkeydown={(event) => {
															if (event.key === 'Escape') {
																event.preventDefault();
																stopGroupEdit();
															}
														}}
													/>
												</form>
											{:else}
												<div class="flex min-w-0 items-center gap-2">
													<div class="text-surface-900-100 min-w-0 truncate text-sm font-bold">
														{group.displayGroup}
													</div>
													<button
														class="btn-icon border-surface-500 bg-surface-950 text-surface-300 hover:border-primary-500 hover:bg-primary-500 hover:text-surface-950 focus-visible:outline-primary-500 inline-flex h-9 w-9 shrink-0 items-center justify-center border-2 transition focus-visible:outline-2 focus-visible:outline-offset-2"
														type="button"
														onclick={() => startGroupEdit(kind, group.displayGroup)}
														aria-label={`Edit ${group.displayGroup} label`}
														title="Edit label"
													>
														<IconPencil class="h-3.5 w-3.5" aria-hidden="true" />
													</button>
												</div>
											{/if}
											<span class="badge preset-tonal-surface text-xs font-semibold">
												{group.accounts.length} subaccount{group.accounts.length === 1 ? '' : 's'}
											</span>
										</div>
										<div
											role="list"
											aria-label={`${group.displayGroup} accounts`}
											class="space-y-2"
										>
											{#each group.accounts as account (account.id)}
												{@const rowBucketOptions = buildAccountingBucketOptions(
													kind,
													bucketOptions,
													group.displayGroup
												)}
												<form
													method="POST"
													action="?/updateAccount"
													use:enhance={enhanceInlineAccount}
													data-account-id={account.id}
													role="listitem"
													class="bg-surface-950 border-surface-700 grid gap-2.5 border-2 p-3 sm:grid-cols-[minmax(0,1fr)_5.5rem] 2xl:grid-cols-[minmax(0,1fr)_6.5rem_minmax(0,11rem)]"
												>
													<input type="hidden" name="accountId" value={account.id} />
													<div class="flex min-w-0 flex-col gap-1">
														<label
															for={`account-name-${account.id}`}
															class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
														>
															Account<span class="sr-only"> name for {account.name}</span>
														</label>
														<input
															id={`account-name-${account.id}`}
															class="border-surface-500 bg-surface-950 text-surface-50 focus:border-primary-500 focus-visible:outline-primary-500 h-9 min-h-9 w-full border-2 px-2.5 text-sm font-medium focus-visible:outline-2 focus-visible:outline-offset-2 pointer-coarse:h-auto pointer-coarse:min-h-11"
															type="text"
															name="name"
															value={account.name}
															onchange={requestInlineSave}
															autocomplete="off"
															spellcheck="false"
														/>
													</div>
													<div class="flex min-w-0 flex-col gap-1">
														<label
															for={`account-code-${account.id}`}
															class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
														>
															Code<span class="sr-only">, account number for {account.name}</span>
														</label>
														<input
															id={`account-code-${account.id}`}
															class="border-surface-500 bg-surface-950 text-surface-50 focus:border-primary-500 focus-visible:outline-primary-500 h-9 min-h-9 w-full border-2 px-2.5 font-mono text-sm focus-visible:outline-2 focus-visible:outline-offset-2 pointer-coarse:h-auto pointer-coarse:min-h-11"
															type="text"
															name="code"
															value={account.code}
															onchange={requestInlineSave}
															autocomplete="off"
															spellcheck="false"
														/>
													</div>
													<div class="flex min-w-0 flex-col gap-1 sm:col-span-2 2xl:col-span-1">
														<label
															for={`account-bucket-${account.id}`}
															class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
														>
															Bucket<span class="sr-only"> for {account.name}</span>
														</label>
														<select
															id={`account-bucket-${account.id}`}
															data-bucket-select-id={account.id}
															name="displayGroup"
															value={group.displayGroup}
															onchange={(event) => handleAccountBucketChange(event, account, kind)}
															class="border-surface-500 bg-surface-950 text-surface-50 focus:border-primary-500 focus-visible:outline-primary-500 h-9 min-h-9 w-full min-w-9 border-2 py-1 pr-8 pl-2.5 text-xs font-bold focus-visible:outline-2 focus-visible:outline-offset-2 pointer-coarse:h-auto pointer-coarse:min-h-11"
														>
															{#each rowBucketOptions as option (option)}
																<option value={option}>{option}</option>
															{/each}
														</select>
													</div>
												</form>
											{/each}
										</div>
									</div>
								{/each}
							</div>
						</div>
					{/each}
				</div>
			</div>

			<!-- Add Bucket Form -->
			<form
				method="POST"
				use:enhance={enhanceGuardedForm('createAccount')}
				action="?/createAccount"
				oninput={() => markFormDirty('createAccount')}
				onchange={() => markFormDirty('createAccount')}
				class="card preset-tonal-surface border-surface-500/10 h-fit space-y-4 border p-5 shadow-sm"
			>
				<ManageCardHeader
					icon={IconPlus}
					title="Add Bucket"
					titleClass="text-surface-900-100 text-lg font-bold tracking-tight"
					divider={true}
				/>
				<div class="space-y-4">
					<label class="label">
						<span class="text-surface-700-300 text-xs font-semibold">Name</span>
						<input
							class="input preset-tonal-surface"
							name="name"
							placeholder="e.g. Stripe Account, General Fund"
							required
						/>
					</label>
					<label class="label">
						<span class="text-surface-700-300 text-xs font-semibold">Code</span>
						<input
							class="input preset-tonal-surface"
							name="code"
							placeholder="e.g. 1000, 5010"
							required
						/>
					</label>
					<label class="label">
						<span class="text-surface-700-300 text-xs font-semibold">Type</span>
						<select class="select preset-tonal-surface" name="kind">
							<option value="expense">Money out (Expense)</option>
							<option value="income">Money in (Income)</option>
							<option value="asset">Where money lives (Asset)</option>
							<option value="liability">What we owe (Liability)</option>
							<option value="equity">Group balance (Equity)</option>
						</select>
					</label>
					<label class="label">
						<span class="text-surface-700-300 text-xs font-semibold">Label group</span>
						<input
							class="input preset-tonal-surface"
							name="displayGroup"
							placeholder="e.g. Operating Expenses"
						/>
					</label>
					<button class="btn preset-filled-primary-500 mt-2 w-full font-bold" type="submit"
						>Add Bucket</button
					>
				</div>
			</form>
		</section>
	{/if}

	{#if activeTab === 'budgets'}
		<section class="grid gap-6 lg:grid-cols-[minmax(0,22.5rem)_minmax(0,1fr)]">
			<!-- Set Budget Form -->
			<form
				method="POST"
				use:enhance
				action="?/updateBudget"
				class="card preset-tonal-surface border-surface-500/10 h-fit space-y-4 border p-5 shadow-sm"
			>
				<ManageCardHeader
					icon={IconBadgeDollarSign}
					title="Set Budget · {data.fiscal_year_label || `FY ${data.year}`}"
					titleClass="text-surface-900-100 text-lg font-bold tracking-tight"
					divider={true}
				/>
				<div class="space-y-4">
					<input type="hidden" name="year" value={data.year} />
					<label class="label">
						<span class="text-surface-700-300 text-xs font-semibold">Category</span>
						<select class="select preset-tonal-surface" name="accountId">
							{#each budgetAccounts as account}
								<option value={account.id}>{account.name}</option>
							{/each}
						</select>
					</label>
					{@render currencyAmountField('Fiscal-year limit', '0')}
					<label class="label">
						<span class="text-surface-700-300 text-xs font-semibold">Notes</span>
						<textarea
							class="textarea preset-tonal-surface"
							name="notes"
							rows="3"
							placeholder="Optional details..."></textarea>
					</label>
					<button class="btn preset-filled-primary-500 mt-2 w-full font-bold" type="submit"
						>Save Budget</button
					>
				</div>
			</form>

			<!-- Budget vs Actual list -->
			<div class="card preset-tonal-surface border-surface-500/10 space-y-5 border p-6 shadow-sm">
				<ManageCardHeader
					icon={IconChartColumn}
					tone="secondary"
					title="Budget vs Actual · {data.fiscal_year_label || `FY ${data.year}`}"
					titleClass="text-surface-900-100 text-lg font-bold tracking-tight"
					divider={true}
				>
					{#snippet actions()}
						<ActionSelectForm
							id="accounting-budget-fiscal-year"
							name="year"
							label="Fiscal year"
							srLabelSuffix=", budget"
							submitLabel="Apply"
							options={fiscalYearSelectOptions}
							value={String(selectedYear)}
							onSubmit={(nextYear) => changeBudgetYear(nextYear)}
							class="flex flex-wrap items-center gap-2"
							labelClass="text-xs font-semibold whitespace-nowrap"
							selectClass="select preset-tonal-surface h-9 w-auto text-sm pointer-coarse:h-auto pointer-coarse:min-h-11"
							buttonClass="btn btn-sm preset-filled-primary-500 h-9 px-3 font-semibold"
						/>
					{/snippet}
				</ManageCardHeader>

				<div class="grid gap-4 sm:grid-cols-2">
					{#each data.budgets as budget}
						{@const used =
							budget.amount_cents > 0
								? Math.round((budget.actual_cents / budget.amount_cents) * 100)
								: 0}
						{@const usedBar = Math.min(100, used)}
						{@const colorClass =
							used < 75 ? 'bg-success-500' : used <= 100 ? 'bg-warning-500' : 'bg-error-500'}

						<div
							class="bg-surface-500/5 border-surface-500/5 min-w-0 space-y-2 rounded-xl border p-4"
						>
							<div class="flex flex-wrap items-start justify-between gap-2">
								<div class="min-w-0 flex-1 space-y-0.5">
									<span class="text-surface-900-100 block truncate text-sm font-bold"
										>{budget.account?.name}</span
									>
									{#if budget.notes}
										<p class="text-surface-700-300 truncate text-xs italic">{budget.notes}</p>
									{/if}
								</div>
								<span
									class="badge preset-outlined-surface-500 shrink-0 px-2 py-0.5 text-[10px] font-bold"
									>{used}% used</span
								>
							</div>

							<div
								class="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1 pt-1 text-xs font-semibold"
							>
								<span class="text-surface-700 dark:text-surface-300 font-medium"
									>Actual: {formatCents(budget.actual_cents)}</span
								>
								<span class="text-surface-700-300">Limit: {formatCents(budget.amount_cents)}</span>
							</div>

							<div class="bg-surface-500/20 mt-1.5 h-2.5 overflow-hidden rounded-full">
								<div
									class="{colorClass} h-full rounded-full transition-all duration-300"
									style="width: {usedBar}%"
								></div>
							</div>
						</div>
					{:else}
						<div
							class="bg-surface-500/5 border-surface-500/20 flex flex-col items-center justify-center rounded-xl border border-dashed p-8 text-center sm:col-span-2"
						>
							<IconBadgeDollarSign class="text-surface-400 mb-2 h-8 w-8 opacity-50" />
							<p class="text-surface-700-300 text-sm font-medium">No budgets created yet.</p>
						</div>
					{/each}
				</div>
			</div>
		</section>
	{/if}

	{#if activeTab === 'reports'}
		<!-- Reports toolbar -->
		<div class="card preset-tonal-surface border-surface-500/10 border px-4 py-3 shadow-sm">
			<ManageCardHeader
				icon={IconFileText}
				title="Financial Reports"
				titleClass="text-surface-900-100 text-sm font-bold"
			>
				{#snippet badges()}
					<span class="text-surface-700-300 text-xs font-medium">{reportPeriodLabel}</span>
					{#if report.from && report.to}
						<span class="text-surface-700-300 text-xs"
							>{formatDate(report.from)} – {formatDate(report.to)}</span
						>
					{/if}
				{/snippet}
				{#snippet actions()}
					<select
						class="select preset-tonal-surface h-9 text-sm pointer-coarse:h-auto pointer-coarse:min-h-11"
						aria-label="Reporting period"
						bind:value={reportPeriodKey}
						onchange={(event) => {
							const nextPeriod = event.currentTarget.value;
							reportPeriodKey = nextPeriod;
							if (nextPeriod !== 'custom') void applyReportFilters(nextPeriod);
						}}
					>
						{#each reportPeriodOptions as option}
							<option value={option.value}>{option.label}</option>
						{/each}
					</select>
					{#if reportPeriodKey === 'custom'}
						<label class="sr-only" for="report-period-from">From</label>
						<input
							id="report-period-from"
							class="input preset-tonal-surface h-9 w-full text-sm sm:w-32 pointer-coarse:h-auto pointer-coarse:min-h-11"
							type="date"
							aria-label="Report period start date"
							bind:value={reportFrom}
							required
						/>
						<label class="sr-only" for="report-period-to">To</label>
						<input
							id="report-period-to"
							class="input preset-tonal-surface h-9 w-full text-sm sm:w-32 pointer-coarse:h-auto pointer-coarse:min-h-11"
							type="date"
							aria-label="Report period end date"
							bind:value={reportTo}
							required
						/>
						<button
							class="btn btn-sm preset-filled-primary-500 h-9 items-center gap-1.5 font-bold"
							type="button"
							disabled={!reportFrom || !reportTo || reportDateRangeInvalid}
							onclick={() => void applyReportFilters('custom')}
						>
							<IconCheckCircle2 class="h-3.5 w-3.5" />
							Apply
						</button>
						{#if reportDateRangeInvalid}
							<p
								class="text-error-800 dark:text-error-300 w-full text-xs font-semibold"
								role="alert"
							>
								Start date must be on or before the end date.
							</p>
						{/if}
					{/if}
				{/snippet}
			</ManageCardHeader>
		</div>

		<!-- Report cards: P&L + Balance Sheet side by side -->
		<section class="grid gap-6 lg:grid-cols-2">
			<!-- Profit & Loss -->
			<div class="card preset-tonal-surface border-surface-500/10 flex flex-col border shadow-sm">
				<ManageCardHeader
					icon={IconFileText}
					iconVariant="tile"
					padded={true}
					divider={true}
					title="Profit & Loss"
					titleClass="text-surface-900-100 text-base font-bold tracking-tight"
				>
					{#snippet badges()}
						<span
							class="badge preset-outlined-surface-500 px-2 py-0.5 text-[10px] font-bold tracking-[0.2em] uppercase"
						>
							P&amp;L
						</span>
					{/snippet}
					{#snippet actions()}
						<button
							class="btn btn-sm preset-tonal-surface h-8 items-center gap-1 px-2.5 text-xs font-semibold"
							type="button"
							onclick={() => printReport('pl')}
						>
							<IconPrinter class="h-3 w-3" />
							PDF
						</button>
						<a
							class="btn btn-sm preset-tonal-surface h-8 items-center gap-1 px-2.5 text-xs font-semibold"
							href={reportExportHref('csv', 'pl')}
						>
							<IconFileText class="h-3 w-3" />
							CSV
						</a>
					{/snippet}
				</ManageCardHeader>
				<div class="divide-surface-500/10 flex-1 divide-y">
					<div class="p-5">
						<div class="mb-3 flex items-center justify-between">
							<h3
								class="text-success-900 dark:text-success-300 flex items-center gap-1.5 text-xs font-bold tracking-wider uppercase"
							>
								<IconArrowDownLeft class="h-3.5 w-3.5" />
								Money In
							</h3>
							<span class="text-success-900 dark:text-success-300 text-xs font-bold tabular-nums">
								{formatCents(report.totals?.income_cents)}
							</span>
						</div>
						<div class="divide-surface-500/10 divide-y">
							{#each report.income as account}
								<div class="flex items-center justify-between py-2 text-sm">
									<span class="text-surface-700-300 truncate pr-4"
										>{account.code} · {account.name}</span
									>
									<span
										class="text-success-900 dark:text-success-300 shrink-0 font-semibold tabular-nums"
									>
										{formatCents(account.period_balance_cents)}
									</span>
								</div>
							{:else}
								<p class="text-surface-700-300 py-2 text-xs italic">No income recorded.</p>
							{/each}
						</div>
					</div>
					<div class="p-5">
						<div class="mb-3 flex items-center justify-between">
							<h3
								class="dark:text-warning-300 flex items-center gap-1.5 text-xs font-bold tracking-wider text-amber-900 uppercase"
							>
								<IconArrowUpRight class="h-3.5 w-3.5" />
								Money Out
							</h3>
							<span class="dark:text-warning-300 text-xs font-bold text-amber-900 tabular-nums">
								{formatCents(report.totals?.expense_cents)}
							</span>
						</div>
						<div class="divide-surface-500/10 divide-y">
							{#each report.expenses as account}
								<div class="flex items-center justify-between py-2 text-sm">
									<span class="text-surface-700-300 truncate pr-4"
										>{account.code} · {account.name}</span
									>
									<span
										class="dark:text-warning-300 shrink-0 font-semibold text-amber-900 tabular-nums"
									>
										{formatCents(account.period_balance_cents)}
									</span>
								</div>
							{:else}
								<p class="text-surface-700-300 py-2 text-xs italic">No expenses recorded.</p>
							{/each}
						</div>
					</div>
				</div>
				<div
					class="border-surface-500/20 bg-surface-500/5 flex items-center justify-between border-t px-5 py-3.5"
				>
					<span class="text-surface-900-100 text-sm font-bold">Net Activity</span>
					<span
						class="text-sm font-bold tabular-nums {report.totals?.net_cents >= 0
							? 'text-success-900 dark:text-success-300'
							: 'text-error-700-300'}"
					>
						{formatCents(report.totals?.net_cents)}
					</span>
				</div>
			</div>

			<!-- Balance Sheet -->
			<div class="card preset-tonal-surface border-surface-500/10 flex flex-col border shadow-sm">
				<ManageCardHeader
					icon={IconLandmark}
					tone="secondary"
					iconVariant="tile"
					padded={true}
					divider={true}
					title="What We Have / Owe"
					titleClass="text-surface-900-100 text-base font-bold tracking-tight"
				>
					{#snippet badges()}
						<span
							class="badge preset-outlined-surface-500 px-2 py-0.5 text-[10px] font-bold tracking-[0.2em] uppercase"
						>
							Balance Sheet
						</span>
					{/snippet}
					{#snippet actions()}
						<button
							class="btn btn-sm preset-tonal-surface h-8 items-center gap-1 px-2.5 text-xs font-semibold"
							type="button"
							onclick={() => printReport('bs')}
						>
							<IconPrinter class="h-3 w-3" />
							PDF
						</button>
						<a
							class="btn btn-sm preset-tonal-surface h-8 items-center gap-1 px-2.5 text-xs font-semibold"
							href={reportExportHref('csv', 'bs')}
						>
							<IconFileText class="h-3 w-3" />
							CSV
						</a>
					{/snippet}
				</ManageCardHeader>
				<div class="divide-surface-500/10 flex-1 divide-y">
					<div class="p-5">
						<div class="mb-3 flex items-center justify-between">
							<h3
								class="text-surface-700-300 flex items-center gap-1.5 text-xs font-bold tracking-wider uppercase"
							>
								<IconBanknote class="h-3.5 w-3.5" />
								What We Have (Assets)
							</h3>
							<span class="text-surface-700 dark:text-surface-300 text-xs font-bold tabular-nums">
								{formatCents(report.totals?.assets_cents)}
							</span>
						</div>
						<div class="divide-surface-500/10 divide-y">
							{#each report.assets as account}
								<div class="flex items-center justify-between py-2 text-sm">
									<span class="text-surface-700-300 truncate pr-4"
										>{account.code} · {account.name}</span
									>
									<span class="text-surface-900-100 shrink-0 font-semibold tabular-nums">
										{formatCents(account.balance_cents)}
									</span>
								</div>
							{:else}
								<p class="text-surface-700-300 py-2 text-xs italic">No assets recorded.</p>
							{/each}
						</div>
					</div>
					<div class="p-5">
						<div class="mb-3 flex items-center justify-between">
							<h3
								class="text-error-700-300 flex items-center gap-1.5 text-xs font-bold tracking-wider uppercase"
							>
								<IconScale class="h-3.5 w-3.5" />
								What We Owe (Liabilities)
							</h3>
							<span class="text-error-700-300 text-xs font-bold tabular-nums">
								{formatCents(report.totals?.liabilities_cents)}
							</span>
						</div>
						<div class="divide-surface-500/10 divide-y">
							{#each report.liabilities as account}
								<div class="flex items-center justify-between py-2 text-sm">
									<span class="text-surface-700-300 truncate pr-4"
										>{account.code} · {account.name}</span
									>
									<span class="text-error-700-300 shrink-0 font-semibold tabular-nums">
										{formatCents(account.balance_cents)}
									</span>
								</div>
							{:else}
								<p class="text-surface-700-300 py-2 text-xs italic">No liabilities recorded.</p>
							{/each}
						</div>
					</div>
					<div class="p-5">
						<div class="mb-3 flex items-center justify-between">
							<h3 class="text-secondary-700-300 text-xs font-bold tracking-wider uppercase">
								Equity
							</h3>
							<span class="text-secondary-700-300 text-xs font-bold tabular-nums">
								{formatCents(report.totals?.equity_cents)}
							</span>
						</div>
						<div class="divide-surface-500/10 divide-y">
							{#each report.equity as account}
								<div class="flex items-center justify-between py-2 text-sm">
									<span class="text-surface-700-300 truncate pr-4"
										>{account.code} · {account.name}</span
									>
									<span class="text-secondary-700-300 shrink-0 font-semibold tabular-nums">
										{formatCents(account.balance_cents)}
									</span>
								</div>
							{:else}
								<p class="text-surface-700-300 py-2 text-xs italic">No equity accounts recorded.</p>
							{/each}
							{#if retainedActivityCents(report) !== 0}
								<div class="flex items-center justify-between py-2 text-sm">
									<span class="text-surface-700-300 truncate pr-4">Retained activity</span>
									<span class="text-secondary-700-300 shrink-0 font-semibold tabular-nums">
										{formatCents(retainedActivityCents(report))}
									</span>
								</div>
							{/if}
						</div>
					</div>
				</div>
				<div
					class="border-surface-500/20 bg-surface-500/5 flex items-center justify-between border-t px-5 py-3.5"
				>
					<span class="text-surface-900-100 text-sm font-bold">Net Position</span>
					<span class="text-surface-900-100 text-sm font-bold tabular-nums">
						{formatCents(report.totals?.assets_cents - report.totals?.liabilities_cents)}
					</span>
				</div>
			</div>
		</section>

		<!-- Publish Snapshot Form -->
		{#if data.settings?.public_reports_enabled === true}
			<form
				method="POST"
				use:enhance
				action="?/publishSnapshot"
				class="card preset-tonal-surface border-surface-500/10 space-y-5 border p-6 shadow-sm"
			>
				<ManageCardHeader
					icon={IconUpload}
					title="Publish Fixed Snapshot"
					titleClass="text-surface-900-100 text-lg font-bold tracking-tight"
					divider={true}
				/>
				<div class="grid gap-4 md:grid-cols-3">
					<label class="label">
						<span class="text-surface-700-300 text-xs font-semibold">Title</span>
						<input
							class="input preset-tonal-surface"
							name="title"
							value="Financial snapshot {data.year}"
							required
						/>
					</label>
					<label class="label">
						<span class="text-surface-700-300 text-xs font-semibold">From</span>
						<input
							class="input preset-tonal-surface"
							type="date"
							name="from"
							value={yearStart}
							required
						/>
					</label>
					<label class="label">
						<span class="text-surface-700-300 text-xs font-semibold">To</span>
						<input
							class="input preset-tonal-surface"
							type="date"
							name="to"
							value={today < yearEnd ? today : yearEnd}
							required
						/>
					</label>
				</div>
				{#snippet snapshotVisibilityLegend()}
					<legend
						id="snapshot-visibility-legend"
						class="text-surface-700-300 mb-2 p-0 text-xs font-semibold"
						>Snapshot Visibility Settings</legend
					>
				{/snippet}
				{@render visibilityFieldset(
					'snapshot-visibility-legend',
					'm-0 min-w-0 border-0 p-0',
					'bg-surface-500/5 border-surface-500/5 flex flex-wrap gap-x-6 gap-y-2 rounded-xl border p-4',
					'short',
					snapshotVisibilityLegend
				)}
				<label class="label">
					<span class="text-surface-700-300 text-xs font-semibold">Notes</span>
					<textarea
						class="textarea preset-tonal-surface"
						name="notes"
						rows="2"
						placeholder="Add optional details for this snapshot..."></textarea>
				</label>
				<button
					class="btn preset-filled-primary-500 mt-2 flex w-full items-center justify-center gap-2 font-bold sm:w-auto"
					type="submit"
				>
					<IconUpload class="h-4 w-4" />
					<span>Publish Snapshot</span>
				</button>
			</form>
		{:else}
			<div class="card preset-tonal-warning border-warning-500/20 space-y-3 rounded-xl border p-5">
				<h2 class="text-base font-bold">Public snapshots are turned off</h2>
				<p class="text-surface-700-300 text-sm leading-relaxed">
					Enable public financial snapshots in Settings to publish a new report. Turning this off
					does not remove existing public links; unpublish them from the Published Snapshots list.
				</p>
				<button
					class="btn btn-sm preset-filled-primary-500 w-fit font-semibold"
					type="button"
					onclick={() => setActiveTab('settings')}
				>
					Open Settings
				</button>
			</div>
		{/if}
	{/if}

	{#if activeTab === 'transactions'}
		<section class="space-y-6">
			<div class="card preset-tonal-surface border-surface-500/10 space-y-6 border p-6 shadow-sm">
				<!-- Header section -->
				<ManageCardHeader
					icon={IconArrowRightLeft}
					iconVariant="tile"
					divider={true}
					title="Transactions Ledger"
					titleClass="text-surface-900-100 text-lg font-bold tracking-tight"
					subtitle="{ledgerTotal
						? `Showing ${ledgerRangeStart}-${ledgerRangeEnd} of ${ledgerTotal} records`
						: 'No records found'} · {transactionPeriodLabel}"
				>
					{#snippet actions()}
						<form method="POST" use:enhance action="?/autoMatch">
							<button
								class="btn btn-sm preset-filled-secondary-500 flex items-center gap-2 font-bold shadow-sm transition-all hover:scale-[1.02]"
								type="submit"
							>
								<IconListChecks class="h-4 w-4" />
								<span>Auto-Match Activity</span>
							</button>
						</form>
					{/snippet}
				</ManageCardHeader>

				<!-- Filters section -->
				<div class="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
					<!-- Search -->
					<label class="label flex flex-col gap-1.5">
						<span class="text-surface-700-300 text-xs font-semibold"
							>Search<span class="sr-only"> transactions</span></span
						>
						<div class="relative">
							<span
								class="text-surface-700-300 pointer-events-none absolute inset-y-0 left-0 flex items-center pl-3"
							>
								<IconSearch class="h-4 w-4" />
							</span>
							<input
								class="input preset-tonal-surface pl-9"
								type="search"
								placeholder="Search descriptions…"
								value={transactionSearch}
								oninput={(event) => {
									transactionSearch = event.currentTarget.value;
									startTransactionFiltering();
								}}
								onkeydown={(event) => {
									if (event.key === 'Enter') {
										event.preventDefault();
										void applyLedgerFilters(1);
									}
								}}
							/>
						</div>
					</label>

					<!-- Account Filter -->
					<label class="label flex flex-col gap-1.5">
						<span class="text-surface-700-300 text-xs font-semibold">Account</span>
						<select
							class="select preset-tonal-surface"
							value={transactionAccountId}
							onchange={(event) => {
								transactionAccountId = event.currentTarget.value;
								startTransactionFiltering();
							}}
						>
							<option value="all">All accounts</option>
							{#each transactionAccountOptions as account}
								<option value={account.id}>{accountLabel(account)}</option>
							{/each}
						</select>
					</label>

					<!-- Source Filter -->
					<label class="label flex flex-col gap-1.5">
						<span class="text-surface-700-300 text-xs font-semibold">Source</span>
						<select
							class="select preset-tonal-surface"
							value={transactionSource}
							onchange={(event) => {
								transactionSource = event.currentTarget.value;
								startTransactionFiltering();
							}}
						>
							<option value="all">All sources</option>
							{#each transactionSourceOptions as source}
								<option value={source}>{source.replaceAll('_', ' ')}</option>
							{/each}
						</select>
					</label>

					<!-- Date Range Filter -->
					<label class="label flex flex-col gap-1.5">
						<span class="text-surface-700-300 text-xs font-semibold">Date range</span>
						<select
							class="select preset-tonal-surface"
							value={transactionPeriodKey}
							onchange={(event) => {
								transactionPeriodKey = event.currentTarget.value;
								startTransactionFiltering();
							}}
						>
							{#each transactionPeriodOptions as option}
								<option value={option.value}>{option.label}</option>
							{/each}
						</select>
					</label>
				</div>
				<ManageActionRow align="end">
					{#if transactionViewMode === 'filtered' || ledgerFiltersActive}
						<button
							class="btn btn-sm preset-tonal-surface font-semibold"
							type="button"
							onclick={showRecentTransactions}
						>
							Clear filters
						</button>
					{/if}
					<button
						class="btn btn-sm preset-filled-primary-500 font-bold"
						type="button"
						onclick={() => void applyLedgerFilters(1)}
						disabled={transactionDateRangeInvalid}
					>
						Apply filters
					</button>
				</ManageActionRow>

				<!-- Custom Date selectors -->
				{#if transactionPeriodKey === 'custom'}
					<div
						class="border-surface-500/10 grid gap-4 border-t pt-4 sm:grid-cols-2"
						transition:slide={{ duration: 150 }}
					>
						<label class="label flex flex-col gap-1.5">
							<span class="text-surface-700-300 text-xs font-semibold">From</span>
							<input
								class="input preset-tonal-surface"
								type="date"
								value={transactionFrom}
								onchange={(event) => {
									transactionFrom = event.currentTarget.value;
									startTransactionFiltering();
								}}
							/>
						</label>
						<label class="label flex flex-col gap-1.5">
							<span class="text-surface-700-300 text-xs font-semibold">To</span>
							<input
								class="input preset-tonal-surface"
								type="date"
								value={transactionTo}
								onchange={(event) => {
									transactionTo = event.currentTarget.value;
									startTransactionFiltering();
								}}
							/>
						</label>
					</div>
				{/if}
				{#if transactionDateRangeInvalid}
					<p class="text-error-800 dark:text-error-300 text-xs font-semibold" role="alert">
						Start date must be on or before the end date.
					</p>
				{/if}

				<!-- Ledger Entries -->
				<div id="accounting-ledger-entries" tabindex="-1" class="space-y-4">
					{#each transactionDisplayEntries as entry}
						<form
							method="POST"
							use:enhance={enhanceTransactionEdit(entry.id)}
							action="?/updateTransaction"
							class="block w-full text-left"
						>
							<input type="hidden" name="entryId" value={entry.id} />
							<input
								type="hidden"
								name="lineAccountsJson"
								value={JSON.stringify(editingTransactionDraft.lineAccounts ?? [])}
							/>

							{#if editingTransactionId === entry.id}
								<!-- Edit Mode Layout -->
								<div
									class="card preset-tonal-surface border-surface-500/15 border-l-secondary-500 space-y-5 rounded-2xl border border-l-4 p-5 shadow-md sm:p-6"
								>
									<!-- Header info -->
									<ManageCardHeader
										as="h3"
										icon={IconPencil}
										tone="secondary"
										iconVariant="tile"
										divider={true}
										title="Edit Transaction"
										titleClass="text-surface-900-100 text-sm font-bold"
										subtitle="{entry.entry_type} · {entry.source || 'manual'}"
									>
										{#snippet badges()}
											<span
												class="badge preset-tonal-secondary text-[10px] font-bold tracking-wider uppercase"
											>
												Editing
											</span>
										{/snippet}
									</ManageCardHeader>

									<!-- Edit Grid fields -->
									<div class="grid gap-4 sm:grid-cols-[10rem_minmax(0,1fr)]">
										<label class="label">
											<span class="text-surface-700-300 text-xs font-semibold"> Date </span>
											<input
												class="input preset-tonal-surface"
												type="date"
												name="entryDate"
												value={editingTransactionDraft.entryDate}
												oninput={(event) =>
													(editingTransactionDraft = {
														...editingTransactionDraft,
														entryDate: event.currentTarget.value
													})}
												required
											/>
										</label>
										<label class="label">
											<span class="text-surface-700-300 text-xs font-semibold"> Description </span>
											<input
												class="input preset-tonal-surface"
												type="text"
												name="description"
												value={editingTransactionDraft.description}
												oninput={(event) =>
													(editingTransactionDraft = {
														...editingTransactionDraft,
														description: event.currentTarget.value
													})}
												required
											/>
										</label>
									</div>

									<label class="label">
										<span class="text-surface-700-300 text-xs font-semibold">
											Memo (Optional)
										</span>
										<textarea
											class="textarea preset-tonal-surface"
											name="memo"
											rows="2"
											value={editingTransactionDraft.memo}
											oninput={(event) =>
												(editingTransactionDraft = {
													...editingTransactionDraft,
													memo: event.currentTarget.value
												})}
											placeholder="Optional internal memo"></textarea>
									</label>

									<!-- Line accounts allocation -->
									<div class="border-surface-500/10 space-y-3 border-t pt-4">
										<h4
											class="text-surface-700-300 text-[10px] font-bold tracking-widest uppercase"
										>
											Account Allocations
										</h4>
										<div class="grid gap-4 sm:grid-cols-2">
											{#each entry.lines ?? [] as line, index}
												{@const lineDraft = getEditingTransactionLine(line.id)}
												{@const lineLabel = transactionEditLineLabel(entry, line, index)}
												<div class="flex flex-col gap-1.5">
													<span class="text-surface-700-300 text-xs font-semibold">
														{lineLabel}
													</span>
													<SearchableSelect
														items={getTransactionAccountOptions(lineDraft?.query ?? '')}
														query={lineDraft?.query ??
															(line.account ? accountLabel(line.account) : '')}
														ariaLabel={lineLabel}
														placeholder="Search accounts"
														emptyMessage="No matching accounts."
														itemLabel={accountLabel}
														itemMeta={(account) => account.display_group || 'Other'}
														onQueryChange={(value) =>
															updateTransactionLineAccountQuery(line.id, value)}
														onSelect={(account) =>
															updateTransactionLineAccount(
																line.id,
																account.id,
																accountLabel(account)
															)}
													/>
												</div>
											{/each}
										</div>
									</div>

									<!-- Actions -->
									<ManageActionRow align="end" class="border-surface-500/10 border-t pt-4">
										<button
											class="btn btn-sm preset-outlined-surface-500 font-semibold"
											type="button"
											onclick={stopTransactionEdit}
											disabled={isSavingTransaction(entry.id)}
										>
											Cancel
										</button>
										<button
											class="btn btn-sm preset-filled-secondary-500 flex items-center gap-2 font-bold"
											type="submit"
											disabled={isSavingTransaction(entry.id)}
										>
											{#if isSavingTransaction(entry.id)}
												<IconRefreshCw class="h-4 w-4 animate-spin" />
												<span>Saving...</span>
											{:else}
												<span>Save Changes</span>
											{/if}
										</button>
									</ManageActionRow>
								</div>
							{:else}
								<!-- View Mode Layout -->
								{@const presentation = transactionAmountPresentation(entry)}
								{@const isDebit = presentation.sign === '+'}
								{@const isCredit = presentation.sign === '-'}
								{@const entryDateObj = entry.entry_date
									? new Date(String(entry.entry_date).slice(0, 10) + 'T12:00:00')
									: null}
								<div
									class="group bg-surface-500/5 hover:bg-surface-500/10 border-surface-500/10 flex flex-col justify-between gap-3 rounded-xl border p-3.5 transition-all duration-150 sm:flex-row sm:items-center"
								>
									<!-- Left side: Date Badge & Desc/Memo & Lines -->
									<div class="flex min-w-0 flex-1 items-start gap-3">
										<!-- Transaction Icon / Date Indicator -->
										<div
											class="bg-surface-500/10 flex h-14 w-14 shrink-0 flex-col items-center justify-center rounded-lg text-center"
										>
											{#if entryDateObj && !Number.isNaN(entryDateObj.getTime())}
												<span
													class="text-surface-700-300 text-[10px] leading-tight font-extrabold tracking-wider uppercase"
												>
													{entryDateObj.toLocaleString(undefined, { month: 'short' })}
												</span>
												<span class="text-surface-900-100 text-lg leading-none font-extrabold">
													{entryDateObj.getDate()}
												</span>
											{:else}
												<span class="text-surface-700-300">—</span>
											{/if}
										</div>

										<!-- Details -->
										<div class="min-w-0 flex-1 space-y-1">
											<div class="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
												<h3
													class="text-surface-900-100 min-w-0 truncate text-sm leading-snug font-semibold"
												>
													{entry.description}
												</h3>
												<div class="flex min-w-0 flex-wrap items-center gap-1">
													<span
														class="badge preset-tonal-surface px-1.5 py-0.5 text-[9px] font-semibold capitalize"
													>
														{entry.entry_type.replaceAll('_', ' ')}
													</span>
													{#if entry.status === 'void'}
														<span
															class="badge preset-tonal-error px-1.5 py-0.5 text-[9px] font-semibold"
															>Voided</span
														>
													{:else if entry.source === 'reversal'}
														<span
															class="badge preset-tonal-warning px-1.5 py-0.5 text-[9px] font-semibold"
															>Reversal</span
														>
													{/if}
													{#if entry.locked_at}
														<span
															class="badge preset-tonal-surface px-1.5 py-0.5 text-[9px] font-semibold"
															>Reconciled · locked</span
														>
													{/if}
													{#if (entry.receipts ?? []).length}
														<span
															class="badge preset-tonal-surface flex items-center gap-0.5 px-1.5 py-0.5 text-[9px] font-semibold"
															title="{(entry.receipts ?? []).length} Receipt(s)"
														>
															<IconReceipt class="h-2.5 w-2.5" />
															<span>{entry.receipts.length}</span>
														</span>
													{/if}
												</div>
											</div>

											<!-- Accounts & Memo -->
											<div class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 pt-0.5">
												<div class="flex min-w-0 flex-wrap gap-1">
													{#each entry.lines ?? [] as line}
														<span
															class="bg-surface-500/10 text-surface-700-300 max-w-full truncate rounded px-1.5 py-0.5 font-mono text-xs font-medium"
														>
															{line.account?.code} · {line.account?.name || 'Unknown'}
														</span>
													{/each}
												</div>
												{#if entry.memo}
													<span class="text-surface-700-300 text-xs opacity-60">•</span>
													<span
														class="text-surface-700-300 max-w-full truncate text-xs italic sm:max-w-[200px] md:max-w-[300px]"
														title={entry.memo}
													>
														"{entry.memo}"
													</span>
												{/if}
											</div>
											{#if (entry.receipts ?? []).length > 0}
												<div class="flex flex-wrap gap-x-3 gap-y-1">
													{@render receiptLinks(entry.receipts)}
												</div>
											{/if}
											{#if entry.status === 'posted'}
												<div class="flex flex-wrap items-center gap-2">
													<button
														class="btn btn-sm text-secondary-700 dark:text-primary-500 px-2 py-1 text-xs font-semibold underline-offset-2 hover:underline"
														type="button"
														disabled={isReceiptUploading('entry', entry.id)}
														aria-expanded={receiptUploadEntryId === entry.id}
														aria-controls={receiptUploadEntryId === entry.id
															? `entry-receipt-uploader-${entry.id}`
															: undefined}
														onclick={() =>
															(receiptUploadEntryId =
																receiptUploadEntryId === entry.id ? '' : entry.id)}
													>
														{receiptUploadEntryId === entry.id ? 'Cancel receipt' : 'Add receipt'}
													</button>
												</div>
											{/if}
											{#if receiptUploadEntryId === entry.id}
												{@render inlineReceiptUploader(
													`entry-receipt-uploader-${entry.id}`,
													'bg-surface-500/5 border-surface-500/10 flex flex-wrap items-end gap-2 rounded-lg border p-2',
													isReceiptUploading('entry', entry.id),
													isReceiptUploading('entry', entry.id) || isSavingTransaction(entry.id),
													entry.description
												)}
											{/if}
										</div>
									</div>

									<!-- Right side: Amount & Source & Actions -->
									<div
										class="border-surface-500/10 flex shrink-0 flex-wrap items-center justify-between gap-3 border-t pt-2.5 sm:justify-end sm:border-t-0 sm:pt-0"
									>
										<!-- Source Badge for Mobile -->
										<span
											class="text-surface-700-300 text-[9px] font-bold tracking-wider uppercase sm:hidden"
										>
											{entry.source || 'manual'}
										</span>

										<div class="flex min-w-0 flex-wrap items-center justify-end gap-2.5">
											<div class="text-right">
												<p
													class="text-base font-bold [overflow-wrap:anywhere] tabular-nums {presentation.className}"
												>
													{presentation.sign}{formatCents(
														Math.abs(Number(entry.amount_cents || 0))
													)}
												</p>
											</div>

											{#if entry.status !== 'void' && !entry.locked_at}
												<button
													class="text-surface-700-300 hover:text-surface-900-100 flex h-11 w-11 shrink-0 items-center justify-center rounded-lg transition-colors"
													type="button"
													disabled={isReceiptUploading('entry', entry.id)}
													onclick={() => startTransactionEdit(entry)}
													aria-label={`Edit transaction ${entry.description}`}
													title="Edit transaction"
												>
													<IconPencil class="h-4 w-4" />
												</button>
												<button
													class="btn btn-sm preset-tonal-error min-h-11 px-3 text-sm font-semibold"
													type="submit"
													formaction="?/voidEntry"
													name="reason"
													value="Voided from transaction ledger"
													formnovalidate
													disabled={isReceiptUploading('entry', entry.id)}
													onclick={(event) => confirmVoid(event, entry.description)}
													>Void<span class="sr-only">, transaction {entry.description}</span
													></button
												>
											{/if}
										</div>
									</div>
								</div>
							{/if}
						</form>
					{:else}
						<div
							class="border-surface-500/20 bg-surface-500/5 rounded-2xl border border-dashed p-10 text-center"
						>
							<p class="text-surface-700-300 text-sm font-medium">
								No transactions match the current filters.
							</p>
						</div>
					{/each}
				</div>
				<ManageActionRow class="border-surface-500/10 border-t pt-4">
					{#snippet lead()}
						<p class="text-surface-600-400 text-sm">
							{ledgerTotal
								? `Showing ${ledgerRangeStart}-${ledgerRangeEnd} of ${ledgerTotal}`
								: 'No ledger entries'}
						</p>
					{/snippet}
					<button
						class="btn btn-sm preset-tonal-surface font-semibold"
						type="button"
						disabled={ledgerPage <= 1}
						onclick={() => void applyLedgerFilters(ledgerPage - 1)}>Previous</button
					>
					<span class="text-surface-700-300 text-xs font-semibold"
						>Page {ledgerPage} of {ledgerTotalPages}</span
					>
					<button
						class="btn btn-sm preset-tonal-surface font-semibold"
						type="button"
						disabled={ledgerPage >= ledgerTotalPages}
						onclick={() => void applyLedgerFilters(ledgerPage + 1)}>Next</button
					>
				</ManageActionRow>
			</div>
		</section>
	{/if}

	{#if activeTab === 'banking'}
		<section class="space-y-4">
			<!-- Header -->
			<ManageCardHeader title="Bank Feeds" titleClass="text-2xl font-bold tracking-tight">
				{#snippet badges()}
					<span
						class="badge {bankReviewTotal > 0
							? 'preset-filled-warning-500'
							: 'preset-tonal-success'} font-bold"
					>
						{bankReviewTotal}
					</span>
				{/snippet}
				{#snippet actions()}
					<form method="POST" use:enhance={enhanceSyncAll} action="?/syncAll">
						<button
							class="btn btn-sm preset-filled-primary-500 font-bold"
							type="submit"
							disabled={syncAllBusy}
						>
							<IconRefreshCw class="h-4 w-4 {syncAllBusy ? 'animate-spin' : ''}" />
							<span>{syncAllBusy ? 'Syncing…' : 'Sync All'}</span>
						</button>
					</form>
				{/snippet}
			</ManageCardHeader>

			<section class="card preset-tonal-surface border-surface-500/10 space-y-4 border p-4 sm:p-5">
				<button
					class="flex w-full flex-wrap items-center justify-between gap-2 text-left"
					type="button"
					aria-expanded={showConnections}
					aria-controls="bank-connections-content"
					onclick={() => (showConnections = !showConnections)}
				>
					<span class="min-w-[min(100%,11rem)] flex-1"
						><span class="block text-base font-bold">Connections</span><span
							class="text-surface-600-400 mt-1 block text-xs"
							>{mercuryConnected
								? mercuryScheduleActive
									? 'Mercury automatic sync is on'
									: 'Mercury automatic sync is off'
								: 'Manage provider connections, account mappings, and imports'}</span
						></span
					>
					<span class="flex flex-wrap items-center gap-2"
						>{#if mercuryConnected}<span
								class="badge {mercuryScheduleActive
									? 'preset-tonal-success'
									: 'preset-tonal-surface'} text-[9px] font-bold uppercase"
								>{mercuryScheduleActive ? 'Hourly sync on' : 'Sync off'}</span
							>{/if}<IconChevronDown
							class="h-4 w-4 shrink-0 transition-transform duration-180 {showConnections
								? 'rotate-180'
								: ''}"
							aria-hidden="true"
						/></span
					>
				</button>
				<div id="bank-connections-content">
					{#if showConnections}
						<div transition:slide={{ duration: 180 }} class="space-y-4">
							<section class="space-y-4">
								<ManageCardHeader
									as="h3"
									title="Connection health"
									titleClass="text-base font-bold"
									subtitle="Connection, sync attempt, last success, and current data freshness."
									divider={true}
								/>
								<div class="grid gap-3 lg:grid-cols-2">
									{#each healthConnections as connection (connection.id)}
										<div
											class="bg-surface-500/5 border-surface-500/10 min-w-0 space-y-2 rounded-xl border p-3"
										>
											<div class="flex flex-wrap items-center justify-between gap-2">
												<p class="font-semibold capitalize">
													{connection.display_name || connection.provider.replaceAll('_', ' ')}
												</p>
												<span
													class="badge {['active', 'connected'].includes(connection.status)
														? 'preset-tonal-success'
														: 'preset-tonal-warning'} text-[10px] font-bold uppercase"
													>{['active', 'connected'].includes(connection.status)
														? 'Connected'
														: connection.status || 'Unknown'}</span
												>
											</div>
											<p class="text-sm font-semibold">{syncStatusLabel(connection)}</p>
											<div class="grid gap-x-3 gap-y-1 text-xs sm:grid-cols-2">
												<p>
													<span class="text-surface-700-300">Last attempt:</span>
													{formatTimestamp(connection.last_sync_attempt_at)}
												</p>
												<p>
													<span class="text-surface-700-300">Last success:</span>
													{formatTimestamp(
														connection.last_sync_success_at || connection.last_synced_at
													)}
												</p>
												<p class="sm:col-span-2">
													<span class="text-surface-700-300">Data freshness:</span>
													{connectionFreshness(connection)}
												</p>
												{#if connection.next_sync_at}<p class="sm:col-span-2">
														<span class="text-surface-700-300">Next scheduled sync:</span>
														{formatTimestamp(connection.next_sync_at)}
													</p>{/if}
											</div>
											{#if connection.last_sync_error_message}<p
													class="border-warning-500/20 bg-warning-500/10 rounded-lg border p-2 text-xs"
													role="alert"
												>
													{connection.last_sync_error_message}
												</p>{/if}
										</div>
									{/each}
									{#if mercuryConnected}
										<div
											class="bg-surface-500/5 border-surface-500/10 min-w-0 space-y-2 rounded-xl border p-3"
										>
											<div class="flex flex-wrap items-center justify-between gap-2">
												<p class="font-semibold">Mercury</p>
												<span
													class="badge {mercuryConnection?.status === 'disabled'
														? 'preset-tonal-warning'
														: 'preset-tonal-success'} text-[10px] font-bold uppercase"
													>{mercuryConnection?.status === 'disabled'
														? 'Disabled'
														: 'Connected'}</span
												>
											</div>
											<p class="text-sm font-semibold">{syncStatusLabel(mercuryConnection)}</p>
											<div class="grid gap-x-3 gap-y-1 text-xs sm:grid-cols-2">
												<p>
													<span class="text-surface-700-300">Last attempt:</span>
													{formatTimestamp(mercuryConnection?.last_sync_attempt_at)}
												</p>
												<p>
													<span class="text-surface-700-300">Last success:</span>
													{formatTimestamp(
														mercuryConnection?.last_sync_success_at ||
															mercuryConnection?.last_synced_at
													)}
												</p>
												<p class="sm:col-span-2">
													<span class="text-surface-700-300">Data freshness:</span>
													{connectionFreshness(mercuryConnection)}
												</p>
												{#if mercuryConnection?.next_sync_at}<p class="sm:col-span-2">
														<span class="text-surface-700-300">Next scheduled sync:</span>
														{formatTimestamp(mercuryConnection.next_sync_at)}
													</p>{/if}
											</div>
											{#if mercuryConnection?.last_sync_error_message}<p
													class="border-warning-500/20 bg-warning-500/10 rounded-lg border p-2 text-xs"
													role="alert"
												>
													{mercuryConnection.last_sync_error_message}
												</p>{/if}
											<ManageActionRow class="border-surface-500/10 border-t pt-2">
												{#snippet lead()}
													<form
														method="POST"
														use:enhance
														action="?/saveConnections"
														class="flex min-w-0 flex-wrap items-center gap-2"
													>
														<input type="hidden" name="mercurySyncEnabled" value="false" />
														<label
															class="flex min-w-[min(100%,10rem)] flex-1 cursor-pointer items-start gap-2 text-xs font-medium"
															><input
																class="checkbox mt-0.5"
																type="checkbox"
																name="mercurySyncEnabled"
																checked={data.settings?.mercury_sync_enabled === true}
															/><span>Sync Mercury automatically each hour</span></label
														>
														<button
															class="btn btn-sm preset-tonal-surface font-semibold"
															type="submit">Save</button
														>
													</form>
												{/snippet}
												<form method="POST" use:enhance={enhanceSyncAll} action="?/syncMercury">
													<button
														class="btn btn-sm preset-outlined-primary-500 font-semibold"
														type="submit"
														disabled={syncAllBusy || mercuryConnection?.status === 'disabled'}
														><IconRefreshCw
															class="h-3.5 w-3.5 {syncAllBusy ? 'animate-spin' : ''}"
														/>{syncAllBusy ? 'Syncing…' : 'Sync now'}</button
													>
												</form>
											</ManageActionRow>
											<p class="text-surface-700-300 text-xs leading-relaxed">
												Confirmed transfers between two separately mapped Mercury accounts post as
												one ledger transfer. Ambiguous or unmatched activity stays in Bank Review.
											</p>
										</div>
									{/if}
								</div>
							</section>
							<div class="card preset-tonal-surface p-5">
								<div class="grid gap-6 md:grid-cols-2">
									<!-- Connected Accounts -->
									<div class="min-w-0 space-y-3">
										<p class="text-surface-700-300 text-xs font-bold tracking-wider uppercase">
											Connected Accounts
										</p>

										{#if mercuryConnected}
											<div
												class="card preset-tonal-success flex flex-wrap items-center justify-between gap-3 p-3"
											>
												<div class="min-w-0">
													<p class="text-sm font-semibold [overflow-wrap:anywhere]">
														Mercury · ••••{data.settings?.mercury_api_key_hint || '????'}
													</p>
													{#if mercuryConnection?.last_synced_at}
														<p class="text-xs opacity-70">
															Synced {formatDate(mercuryConnection.last_synced_at)}
														</p>
													{/if}
												</div>
												<button
													bind:this={mercuryEditButton}
													class="btn btn-sm preset-tonal-surface shrink-0 font-semibold"
													type="button"
													aria-label="Edit Mercury connection"
													title="Edit Mercury connection"
													aria-expanded={mercuryEditMode}
													aria-controls={mercuryEditMode ? 'mercury-connection-form' : undefined}
													onclick={mercuryEditMode ? cancelMercuryEdit : openMercuryEdit}
												>
													<IconPencil class="h-3.5 w-3.5" />
												</button>
											</div>
										{/if}
										{#if !mercuryConnected || mercuryEditMode}
											<form
												id="mercury-connection-form"
												method="POST"
												use:enhance={enhanceSaveConnections}
												action="?/saveConnections"
												oninput={() => markFormDirty('mercury')}
												onchange={() => markFormDirty('mercury')}
												class="flex flex-wrap items-center gap-2"
											>
												<input
													bind:this={mercuryApiKeyInput}
													class="input preset-tonal-surface min-w-[min(100%,11rem)] flex-1 text-sm"
													type="password"
													aria-label="Mercury API key"
													name="mercuryApiKey"
													placeholder={mercuryConnected
														? 'Replace Mercury API key…'
														: 'Mercury API key…'}
													autocomplete="off"
													required={!mercuryConnected || mercuryEditMode}
												/>
												<ManageActionRow>
													<button
														class="btn btn-sm preset-filled-primary-500 font-bold"
														type="submit"
													>
														{mercuryConnected ? 'Update' : 'Save'}
													</button>
													{#if mercuryConnected}
														<button
															class="btn btn-sm preset-tonal-surface"
															type="button"
															onclick={cancelMercuryEdit}>Cancel</button
														>
													{/if}
												</ManageActionRow>
											</form>
										{/if}

										{#if bankFeedAccounts.length > 0}
											<div class="space-y-1.5">
												{#each bankFeedAccounts as providerAccount}
													<form
														method="POST"
														use:enhance
														action="?/updateProviderAccountMapping"
														class="card preset-tonal-surface flex flex-col gap-3 p-3 text-sm sm:flex-row sm:items-center sm:justify-between"
													>
														<input
															type="hidden"
															name="providerAccountId"
															value={providerAccount.id}
														/>
														<div class="min-w-0">
															<div class="flex min-w-0 items-center gap-2">
																<span class="truncate font-semibold"
																	>{bankFeedLabel(providerAccount)}</span
																>
																<span
																	class="badge preset-outlined-surface-500 shrink-0 px-1.5 py-0.5 text-[9px] font-bold uppercase"
																>
																	{providerAccount.provider}
																</span>
															</div>
															{#if !providerAccount.account_id}
																<p
																	class="dark:text-warning-300 mt-1 text-xs font-semibold text-amber-900"
																>
																	Map this feed before reviewing its transactions.
																</p>
															{/if}
														</div>
														<select
															class="select preset-tonal-surface w-full text-xs sm:max-w-[240px]"
															name="accountId"
															aria-label={`Ledger account for ${bankFeedLabel(providerAccount)}`}
															value={providerAccount.account_id || ''}
															onchange={requestInlineSave}
														>
															<option value="">Unmapped</option>
															{#each cashAccounts as account}
																<option value={account.id}>{accountLabel(account)}</option>
															{/each}
														</select>
													</form>
												{/each}
											</div>
										{/if}

										{#if !stripeConnected}
											<div class="border-warning-500/20 bg-warning-500/10 rounded-xl border p-3">
												<ManageActionRow>
													{#snippet lead()}
														<p class="text-sm leading-snug font-semibold">
															Connect Stripe to link bank accounts
														</p>
													{/snippet}
													<a
														class="btn btn-sm preset-filled-primary-500 font-bold"
														href={stripeConnectUrl}
													>
														<IconCreditCard class="h-4 w-4" />
														<span>Connect Stripe</span>
													</a>
												</ManageActionRow>
											</div>
										{/if}
										<button
											class="btn btn-sm preset-outlined-primary-500 w-full font-bold"
											type="button"
											disabled={!stripeConnected || financialConnectionsBusy}
											onclick={connectFinancialAccounts}
										>
											<IconLandmark class="h-4 w-4" />
											<span
												>{financialConnectionsBusy
													? 'Opening Stripe…'
													: 'Connect Bank Account'}</span
											>
										</button>
										<p class="text-surface-700-300 text-xs leading-snug font-medium">
											Stripe lists $0.30 per institution per account holder per month for
											transaction data.
											<a
												class="text-secondary-700 dark:text-primary-500 underline underline-offset-2"
												href="https://stripe.com/financial-connections"
												target="_blank"
												rel="noreferrer">View Stripe pricing</a
											>. Mercury imports do not use Financial Connections.
										</p>
										{#if financialConnectionsMessage}
											<p class="card preset-tonal-primary p-2 text-xs font-semibold">
												{financialConnectionsMessage}
											</p>
										{/if}
									</div>

									<!-- Manual Import -->
									<div class="space-y-3">
										<p class="text-surface-700-300 text-xs font-bold tracking-wider uppercase">
											Import CSV
										</p>
										<form
											method="POST"
											use:enhance
											action="?/importBankCsv"
											enctype="multipart/form-data"
											class="space-y-3"
										>
											<input
												class="input preset-tonal-surface text-sm"
												type="file"
												aria-label="Bank transactions CSV file"
												name="csvFile"
												accept=".csv,text/csv"
												required
											/>
											<select
												class="select preset-tonal-surface text-sm"
												name="accountId"
												aria-label="Import CSV into account"
												bind:value={csvImportAccountId}
												disabled={!cashAccounts.length}
												required
											>
												<option value=""
													>{cashAccounts.length
														? 'Select target account…'
														: 'No bank accounts available'}</option
												>
												{#each cashAccounts as account}
													<option value={account.id}>{accountLabel(account)}</option>
												{/each}
											</select>
											<button
												class="btn btn-sm preset-outlined-primary-500 w-full font-bold"
												type="submit"
												disabled={!cashAccounts.length}
											>
												<IconUpload class="h-4 w-4" />
												<span>Import CSV</span>
											</button>
										</form>
									</div>
								</div>
							</div>

							{#if syncRuns.length}
								{@const latestSync = syncRuns[0]}
								<ManageActionRow class="bg-surface-500/5 rounded-xl px-3 py-2.5">
									{#snippet lead()}
										<div class="min-w-0">
											<p class="text-xs font-semibold">Latest provider sync</p>
											<p class="text-surface-700-300 mt-0.5 truncate text-xs">
												{latestSync.provider.replaceAll('_', ' ')} · {latestSync.status} · {formatTimestamp(
													latestSync.started_at
												)}
											</p>
										</div>
									{/snippet}
									<button
										class="btn btn-sm preset-tonal-surface font-semibold"
										type="button"
										aria-haspopup="dialog"
										onclick={() => openSyncDetails(latestSync)}
										>View details<span class="sr-only"
											>, latest {latestSync.provider.replaceAll('_', ' ')} sync</span
										></button
									>
								</ManageActionRow>
								<dialog
									bind:this={syncDetailsDialog}
									aria-labelledby="provider-sync-dialog-title"
									class="bg-surface-50-950 text-surface-950-50 border-surface-500/15 m-auto w-[min(94vw,34rem)] max-w-none rounded-2xl border p-0 shadow-2xl backdrop:bg-black/60"
									onclose={handleSyncDetailsClose}
									onclick={(event) => {
										if (isDialogBackdropClick(event)) closeSyncDetails();
									}}
								>
									{#if selectedSyncRun}
										<div class="space-y-4 p-5">
											<div class="flex items-start justify-between gap-4">
												<div>
													<h3 id="provider-sync-dialog-title" class="text-lg font-bold capitalize">
														{selectedSyncRun.provider.replaceAll('_', ' ')} sync details
													</h3>
													<p class="text-surface-700-300 mt-1 text-xs">
														{selectedSyncRun.trigger} · {formatTimestamp(
															selectedSyncRun.started_at
														)}
													</p>
												</div>
												<span
													class="badge {selectedSyncRun.status === 'succeeded'
														? 'preset-tonal-success'
														: selectedSyncRun.status === 'failed' ||
															  selectedSyncRun.status === 'partial'
															? 'preset-tonal-warning'
															: 'preset-tonal-surface'} text-[10px] font-bold uppercase"
													>{selectedSyncRun.status}</span
												>
											</div>
											<dl class="grid grid-cols-2 gap-3 text-sm">
												<div>
													<dt class="text-surface-700-300 text-xs">Finished</dt>
													<dd class="mt-1">{formatTimestamp(selectedSyncRun.completed_at)}</dd>
												</div>
												<div>
													<dt class="text-surface-700-300 text-xs">New</dt>
													<dd class="mt-1">{Number(selectedSyncRun.inserted_count || 0)}</dd>
												</div>
												<div>
													<dt class="text-surface-700-300 text-xs">Updated</dt>
													<dd class="mt-1">{Number(selectedSyncRun.updated_count || 0)}</dd>
												</div>
												<div>
													<dt class="text-surface-700-300 text-xs">Corrections</dt>
													<dd class="mt-1">{Number(selectedSyncRun.correction_count || 0)}</dd>
												</div>
												<div>
													<dt class="text-surface-700-300 text-xs">Skipped</dt>
													<dd class="mt-1">{Number(selectedSyncRun.skipped_count || 0)}</dd>
												</div>
												<div>
													<dt class="text-surface-700-300 text-xs">
														Internal transfers auto-posted
													</dt>
													<dd class="mt-1">
														{Number(selectedSyncRun.metadata?.auto_posted_internal_transfers || 0)}
													</dd>
												</div>
											</dl>
											{#if selectedSyncRun.error_message}<p
													class="border-warning-500/20 bg-warning-500/10 rounded-lg border p-3 text-sm"
													role="alert"
												>
													{selectedSyncRun.error_message}
												</p>{/if}
											<div class="border-surface-500/10 flex justify-end border-t pt-3">
												<form method="dialog">
													<button class="btn btn-sm preset-filled-primary-500 font-semibold"
														>Close</button
													>
												</form>
											</div>
										</div>
									{/if}
								</dialog>
							{/if}
						</div>
					{/if}
				</div>
			</section>
			{#if providerCorrectionItems.length}
				<section
					class="card preset-tonal-surface border-warning-500/20 space-y-3 border p-4 sm:p-5"
				>
					<ManageCardHeader
						as="h3"
						title="Provider correction review"
						titleClass="text-base font-bold"
						subtitle="Acknowledge or dismiss provider updates. Acknowledging a correction records the review; posted ledger entries stay unchanged and any accounting edit remains manual."
					/>
					{#each providerCorrectionItems as item (item.id)}
						{@const changes = providerCorrectionRows(item.provider_correction)}
						<div
							class="bg-surface-500/5 border-surface-500/10 flex flex-col gap-3 rounded-xl border p-3 sm:flex-row sm:items-start sm:justify-between"
						>
							<div class="min-w-0 flex-1">
								<p class="text-sm font-semibold [overflow-wrap:anywhere]">
									{item.description || 'Provider activity'}
									<span class="text-surface-700-300 font-normal"
										>· {item.provider} · {item.status}</span
									>
								</p>
								<p class="text-surface-700-300 mt-1 text-xs">
									Observed {formatTimestamp(item.provider_correction?.observed_at)}
								</p>
								<div class="mt-2 space-y-1 text-xs">
									{#each changes as change}
										<p class="[overflow-wrap:anywhere]">
											<span class="font-semibold">{change.label}:</span> provider {change.observed} ·
											recorded {change.recorded}
										</p>
									{:else}
										<p class="text-surface-700-300">
											Provider facts changed; review the sync record before deciding.
										</p>
									{/each}
								</div>
							</div>
							<ManageActionRow>
								<form method="POST" use:enhance action="?/resolveProviderCorrection">
									<input type="hidden" name="feedItemId" value={item.id} /><input
										type="hidden"
										name="decision"
										value="accept"
									/><button
										class="btn btn-sm preset-outlined-primary-500 font-semibold"
										type="submit">Acknowledge</button
									>
								</form>
								<form method="POST" use:enhance action="?/resolveProviderCorrection">
									<input type="hidden" name="feedItemId" value={item.id} /><input
										type="hidden"
										name="decision"
										value="dismiss"
									/><button class="btn btn-sm preset-tonal-surface font-semibold" type="submit"
										>Dismiss</button
									>
								</form>
							</ManageActionRow>
						</div>
					{/each}
				</section>
			{/if}

			<ReconciliationWorkspace
				{data}
				{cashAccounts}
				{today}
				{accountLabel}
				{formatDate}
				{formatCents}
			/>

			{#if bankReviewTotalPages > 1}
				<ManageActionRow
					class="border-surface-500/10 bg-surface-500/5 rounded-2xl border px-4 py-3"
				>
					{#snippet lead()}
						<p class="text-sm font-semibold">
							Showing {bankReviewRangeStart}-{bankReviewRangeEnd} of {bankReviewTotal}
						</p>
					{/snippet}
					<button
						class="btn btn-sm preset-tonal-surface font-semibold"
						type="button"
						disabled={!bankReviewHasPrev}
						onclick={() => setBankReviewPage(bankReviewPage - 1)}
					>
						Previous
					</button>
					<span class="text-surface-700-300 text-xs font-semibold tracking-wider uppercase">
						Page {bankReviewPage} of {bankReviewTotalPages}
					</span>
					<button
						class="btn btn-sm preset-tonal-surface font-semibold"
						type="button"
						disabled={!bankReviewHasNext}
						onclick={() => setBankReviewPage(bankReviewPage + 1)}
					>
						Next
					</button>
				</ManageActionRow>
			{/if}

			<!-- Transaction Review -->
			<div id="accounting-bank-review-queue" tabindex="-1">
				{#if bankReviewGroups.length > 0}
					<div class="space-y-3">
						{#each bankReviewGroups as group (group.accountId)}
							<div
								class="card preset-tonal-surface transition-opacity duration-150 {group.items.some(
									(item) => isPostingFeedItem(item.id)
								)
									? 'opacity-75'
									: ''}"
							>
								<!-- Group header -->
								<ManageCardHeader
									as="h3"
									icon={IconLandmark}
									padded={true}
									divider={true}
									title={group.account ? accountLabel(group.account) : 'Unassigned'}
									titleClass="text-sm font-bold"
								>
									{#snippet badges()}
										<span class="badge preset-tonal-surface px-2 py-0.5 text-[10px] font-semibold"
											>{group.items.length}</span
										>
									{/snippet}
								</ManageCardHeader>

								<!-- Transactions -->
								<div class="divide-surface-500/10 divide-y">
									{#each group.items as item (item.id)}
										{@const selection = getReviewSelection(item)}
										{@const categoryOptions = getReviewCategoryOptions(
											item,
											selection.categoryQuery
										)}
										{@const selectedMatch = selectedMatchCandidate(item)}
										{@const mercuryDetails = mercuryFeedDetails(item)}
										{@const itemReceipts = receiptsForFeedItem(item)}
										<form
											method="POST"
											use:enhance={enhancePostFeedItem(item.id)}
											action="?/postFeedItem"
											class="px-4 py-3 transition-opacity duration-100 {isPostingFeedItem(item.id)
												? 'opacity-60'
												: ''}"
										>
											<input type="hidden" name="feedItemId" value={item.id} />
											<input
												type="hidden"
												name="accountId"
												value={group.accountId || selection.accountId}
											/>
											<input
												type="hidden"
												name="categoryAccountId"
												value={selection.categoryAccountId}
											/>

											<!-- Line 1: description + amount -->
											<div
												class="mb-2 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1"
											>
												<p
													class="min-w-[min(100%,10rem)] flex-1 truncate text-sm leading-snug font-semibold capitalize"
												>
													{String(item.description || 'Bank activity').toLowerCase()}
												</p>
												<div class="flex min-w-0 flex-wrap items-center gap-2">
													<span
														class="text-sm font-bold tabular-nums {item.amount_cents >= 0
															? 'text-success-900 dark:text-success-400'
															: 'text-error-800 dark:text-error-400'}"
													>
														{item.amount_cents >= 0 ? '+' : ''}{formatCents(item.amount_cents)}
													</span>
													<span class="text-surface-700-300 text-xs"
														>{formatDate(item.transaction_date)} · {item.provider}</span
													>
													{#if item.status === 'matched'}
														<span
															class="badge preset-tonal-success px-1.5 py-0.5 text-[9px] font-bold uppercase"
															>Match found</span
														>
													{/if}
												</div>
											</div>

											{#if (item.match_candidates ?? []).length > 0}
												<div
													class="bg-surface-500/5 border-surface-500/10 mb-2 flex max-w-3xl flex-col gap-2 rounded-lg border p-2 sm:flex-row sm:items-center"
												>
													<select
														class="select preset-tonal-surface min-w-0 flex-1 py-1 text-xs pointer-coarse:min-h-11 pointer-coarse:py-2"
														name="entryId"
														value={selectedMatch?.id || ''}
														aria-label="Existing transaction match"
													>
														{#each item.match_candidates as candidate}
															<option value={candidate.id}>
																{matchCandidateLabel(candidate)}
																{candidate.reason ? ` (${candidate.reason})` : ''}
															</option>
														{/each}
													</select>
													<button
														class="btn btn-sm preset-outlined-primary-500 shrink-0 font-bold"
														formaction="?/matchFeedItem"
														type="submit"
														formnovalidate
														disabled={isPostingFeedItem(item.id) ||
															isReceiptUploading('feed', item.id)}
													>
														Match
													</button>
												</div>
											{/if}

											{#if mercuryDetails.length > 0}
												<div class="mb-2 flex flex-wrap gap-1.5">
													{#each mercuryDetails as detail}
														<span
															class="badge preset-tonal-surface max-w-full px-2 py-1 text-[10px] font-semibold normal-case"
														>
															<span class="text-surface-700-300">{detail.label}:</span>
															<span class="ml-1 truncate">{detail.value}</span>
														</span>
													{/each}
												</div>
											{/if}

											<div class="mb-2 flex flex-wrap items-center gap-2">
												{@render receiptLinks(itemReceipts, 'rounded-md px-1.5 py-1')}
												<button
													class="btn btn-sm preset-outlined-surface-500 px-2 py-1 text-xs font-semibold"
													type="button"
													disabled={isReceiptUploading('feed', item.id)}
													aria-expanded={receiptUploadFeedItemId === item.id}
													aria-controls={receiptUploadFeedItemId === item.id
														? `feed-receipt-uploader-${item.id}`
														: undefined}
													onclick={() =>
														(receiptUploadFeedItemId =
															receiptUploadFeedItemId === item.id ? '' : item.id)}
												>
													{receiptUploadFeedItemId === item.id ? 'Cancel receipt' : 'Add receipt'}
												</button>
											</div>

											{#if receiptUploadFeedItemId === item.id}
												{@render inlineReceiptUploader(
													`feed-receipt-uploader-${item.id}`,
													'bg-surface-500/5 border-surface-500/10 mb-3 flex flex-wrap items-end gap-2 rounded-lg border p-3',
													isReceiptUploading('feed', item.id),
													isReceiptUploading('feed', item.id) || isPostingFeedItem(item.id),
													item.description
												)}
											{/if}

											{#if !group.accountId}
												<label class="label mb-2 max-w-xl">
													<span class="text-surface-700-300 text-xs font-semibold"
														>Bank or card account</span
													>
													<select
														class="select preset-tonal-surface"
														value={selection.accountId}
														onchange={(event) =>
															setReviewSelection(item.id, { accountId: event.currentTarget.value })}
													>
														<option value="">Select the account this activity came from…</option>
														{#each cashAccounts as account}
															<option value={account.id}>{accountLabel(account)}</option>
														{/each}
													</select>
												</label>
											{/if}

											<!-- Line 2: category + actions -->
											<div class="flex w-full max-w-xl flex-col gap-2 sm:flex-row sm:items-center">
												<div class="w-full min-w-0 flex-1 sm:w-auto">
													<SearchableSelect
														items={categoryOptions}
														query={selection.categoryQuery}
														ariaLabel={`Category or transfer account for ${item.description || 'this transaction'}`}
														placeholder="Category or transfer account…"
														emptyMessage="No matches."
														itemLabel={accountLabel}
														itemMeta={(account) => reviewCategoryMeta(account)}
														onQueryChange={(value) =>
															updateReviewCategoryQuery(item.id, item.amount_cents, value)}
														onSelect={(account) => selectReviewCategory(item.id, account)}
													/>
												</div>
												<div class="flex shrink-0 gap-2">
													<button
														class="btn btn-sm preset-filled-primary-500 min-h-11 flex-1 font-bold sm:min-h-0 sm:flex-none"
														type="submit"
														formnovalidate
														disabled={isPostingFeedItem(item.id) ||
															isReceiptUploading('feed', item.id) ||
															(!group.accountId && !selection.accountId)}
													>
														{#if isPostingFeedItem(item.id)}
															<IconRefreshCw class="h-3.5 w-3.5 animate-spin" />
														{:else}
															Post
														{/if}
													</button>
													<button
														class="btn btn-sm preset-tonal-error min-h-11 flex-1 font-medium sm:min-h-0 sm:flex-none"
														formaction="?/ignoreFeedItem"
														type="submit"
														formnovalidate
														disabled={isPostingFeedItem(item.id) ||
															isReceiptUploading('feed', item.id)}
														onclick={(event) => confirmIgnoreFeedItem(event, item)}
													>
														Ignore
													</button>
												</div>
											</div>
										</form>
									{/each}
								</div>
							</div>
						{/each}
					</div>
				{:else}
					<div
						class="card preset-tonal-surface flex flex-col items-center justify-center p-16 text-center"
					>
						<div class="preset-tonal-success mb-4 rounded-full p-4">
							<IconCheckCircle2 class="text-success-900 dark:text-success-400 h-10 w-10" />
						</div>
						<h3 class="text-lg font-bold">All caught up!</h3>
						<p class="text-surface-700-300 mt-1 max-w-xs text-sm">
							No bank feeds need review. Open Connections to sync, connect an account, or import a
							CSV.
						</p>
					</div>
				{/if}
			</div>
		</section>
	{/if}

	{#if activeTab === 'advanced'}
		<section class="max-w-4xl space-y-6">
			<!-- Advanced Journal Form -->
			<form
				method="POST"
				use:enhance={enhanceIdempotentForm('journal')}
				action="?/journal"
				oninput={() => markFormDirty('journal')}
				onchange={() => markFormDirty('journal')}
				class="card preset-tonal-surface border-surface-500/10 space-y-5 border p-6 shadow-sm"
			>
				<input
					type="hidden"
					name="requestId"
					value={requestIds.journal || data.posting_request_ids?.journal || ''}
				/>
				<ManageCardHeader
					icon={IconBookOpen}
					title="Advanced Journal"
					titleClass="text-surface-900-100 text-lg font-bold tracking-tight"
					divider={true}
				/>
				<input type="hidden" name="linesJson" value={journalJson} />

				<div class="grid gap-4 sm:grid-cols-2">
					{@render entryDateField()}
					<label class="label">
						<span class="text-surface-700-300 text-xs font-semibold">Description</span>
						<input
							class="input preset-tonal-surface"
							name="description"
							placeholder="e.g. Closing ledger adjustments"
							required
						/>
					</label>
				</div>

				<div class="mt-4 space-y-3">
					<!-- Table Headers on desktop -->
					<div
						class="text-surface-700-300 hidden grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.5fr)_auto] gap-2 px-2 text-xs font-bold tracking-wider uppercase md:grid"
					>
						<div>Account</div>
						<div>Debit ($)</div>
						<div>Credit ($)</div>
						<div>Line Note</div>
						<div class="w-8"></div>
					</div>

					{#each journalLines as line, index}
						<div
							class="bg-surface-500/5 hover:bg-surface-500/10 border-surface-500/5 grid gap-2 rounded-xl border p-3 transition-colors md:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.5fr)_auto]"
						>
							<div class="flex min-w-0 flex-col gap-1">
								<label
									for={`journal-line-account-${index + 1}`}
									class="text-surface-700-300 text-[10px] font-bold tracking-wider uppercase md:sr-only"
								>
									Account<span class="sr-only"> for row {index + 1}</span>
								</label>
								<select
									id={`journal-line-account-${index + 1}`}
									class="select preset-tonal-surface text-sm"
									value={line.account_id}
									onchange={(event) =>
										updateJournalLine(index, 'account_id', event.currentTarget.value)}
									required
								>
									<option value="">Select Account</option>
									{#each accounts as account}
										<option value={account.id}>{account.code} · {account.name}</option>
									{/each}
								</select>
							</div>

							<div class="flex min-w-0 flex-col gap-1">
								<label
									for={`journal-line-debit-${index + 1}`}
									class="text-surface-700-300 text-[10px] font-bold tracking-wider uppercase md:sr-only"
								>
									Debit<span class="sr-only"> for row {index + 1}</span>
								</label>
								<input
									id={`journal-line-debit-${index + 1}`}
									class="input preset-tonal-surface text-sm"
									placeholder="Debit"
									type="number"
									step="0.01"
									value={line.debit}
									oninput={(event) => updateJournalLine(index, 'debit', event.currentTarget.value)}
								/>
							</div>

							<div class="flex min-w-0 flex-col gap-1">
								<label
									for={`journal-line-credit-${index + 1}`}
									class="text-surface-700-300 text-[10px] font-bold tracking-wider uppercase md:sr-only"
								>
									Credit<span class="sr-only"> for row {index + 1}</span>
								</label>
								<input
									id={`journal-line-credit-${index + 1}`}
									class="input preset-tonal-surface text-sm"
									placeholder="Credit"
									type="number"
									step="0.01"
									value={line.credit}
									oninput={(event) => updateJournalLine(index, 'credit', event.currentTarget.value)}
								/>
							</div>

							<div class="flex min-w-0 flex-col gap-1">
								<label
									for={`journal-line-note-${index + 1}`}
									class="text-surface-700-300 text-[10px] font-bold tracking-wider uppercase md:sr-only"
								>
									Line Note<span class="sr-only"> for row {index + 1}</span>
								</label>
								<input
									id={`journal-line-note-${index + 1}`}
									class="input preset-tonal-surface text-sm"
									placeholder="Line note"
									value={line.description}
									oninput={(event) =>
										updateJournalLine(index, 'description', event.currentTarget.value)}
								/>
							</div>

							<button
								class="btn btn-icon btn-sm preset-outlined-surface-500 hover:preset-filled-error-500 mt-2 shrink-0 self-center hover:text-white md:mt-0"
								type="button"
								onclick={() => removeJournalLine(index)}
								disabled={journalLines.length <= 2}
								aria-label={`Remove journal line ${index + 1}`}
								title="Remove Line"
							>
								<span aria-hidden="true">×</span>
							</button>
						</div>
					{/each}
				</div>

				<ManageActionRow
					class="bg-surface-500/5 border-surface-500/5 mt-4 rounded-xl border p-4 text-sm font-semibold"
				>
					{#snippet lead()}
						<div class="flex flex-wrap gap-x-4 gap-y-1">
							<div>
								Debits: <span class="text-success-900 dark:text-success-300 font-bold"
									>{formatCents(journalDebitTotal)}</span
								>
							</div>
							<div>
								Credits: <span class="text-secondary-700-300 font-bold"
									>{formatCents(journalCreditTotal)}</span
								>
							</div>
						</div>
					{/snippet}

					<button
						bind:this={addJournalLineBtnEl}
						class="btn btn-sm preset-outlined-surface-500 font-semibold"
						type="button"
						onclick={addJournalLine}
					>
						+ Add Line
					</button>
				</ManageActionRow>

				<ManageActionRow gap="gap-3" class="pt-2">
					<button
						class="btn preset-filled-primary-500 flex items-center justify-center gap-2 font-bold"
						type="submit"
						disabled={journalDebitTotal !== journalCreditTotal || journalDebitTotal === 0}
					>
						<IconCheckCircle2 class="h-4 w-4" />
						<span>Post Journal</span>
					</button>
					{#if journalDebitTotal !== journalCreditTotal}
						<span class="text-error-800 dark:text-error-300 animate-pulse text-xs font-semibold"
							>Debits and credits must balance.</span
						>
					{/if}
				</ManageActionRow>
			</form>
		</section>
	{/if}

	{#if activeTab === 'settings'}
		<section class="grid gap-6 lg:grid-cols-2">
			<!-- Public Defaults Form -->
			<form
				method="POST"
				use:enhance={enhanceGuardedForm('saveSettings', { reset: false })}
				action="?/saveSettings"
				oninput={() => markFormDirty('saveSettings')}
				onchange={() => markFormDirty('saveSettings')}
				class="card preset-tonal-surface border-surface-500/10 space-y-5 border p-6 shadow-sm"
			>
				<ManageCardHeader
					icon={IconCog}
					title="Public Reporting Defaults"
					titleClass="text-surface-900-100 text-lg font-bold tracking-tight"
					divider={true}
				/>

				<div class="space-y-4">
					<label class="flex cursor-pointer items-center gap-2.5 py-1 text-sm font-semibold">
						<input
							class="checkbox"
							type="checkbox"
							name="publicReportsEnabled"
							checked={data.settings?.public_reports_enabled}
						/>
						<span>Allow public financial snapshots</span>
					</label>
					<p class="text-surface-600-400 -mt-2 text-xs leading-relaxed">
						This controls whether managers can publish new snapshots. Existing public links remain
						available until you unpublish them below.
					</p>

					<label class="label">
						<span class="text-surface-700-300 text-xs font-semibold">Fiscal year starts in</span>
						<select
							class="select preset-tonal-surface"
							name="fiscalYearStartMonth"
							value={data.settings?.fiscal_year_start_month || 1}
							required
						>
							{#each fiscalMonths as month}
								<option value={month.value}>{month.label}</option>
							{/each}
						</select>
					</label>

					{#snippet defaultVisibilityLegend()}
						<legend
							id="default-visibility-legend"
							class="text-surface-700-300 mb-2 p-0 text-xs font-semibold"
							>Visible Reports by Default</legend
						>
					{/snippet}
					{@render visibilityFieldset(
						'default-visibility-legend',
						'm-0 mt-2 min-w-0 border-0 p-0',
						'bg-surface-500/5 border-surface-500/5 grid grid-cols-1 gap-x-4 gap-y-2 rounded-xl border p-4 sm:grid-cols-2',
						'full',
						defaultVisibilityLegend
					)}

					<button
						class="btn preset-filled-primary-500 mt-2 w-full font-bold sm:w-auto"
						type="submit">Save Settings</button
					>
				</div>
			</form>

			<!-- Published Snapshots List -->
			<div
				id="accounting-published-snapshots-card"
				tabindex="-1"
				class="card preset-tonal-surface border-surface-500/10 space-y-5 border p-6 shadow-sm"
			>
				<ManageCardHeader
					icon={IconFileText}
					tone="secondary"
					title="Published Snapshots"
					titleClass="text-surface-900-100 text-lg font-bold tracking-tight"
					divider={true}
				/>
				<div class="space-y-3">
					{#each data.public_reports as snapshot}
						<form
							method="POST"
							use:enhance={enhanceUnpublishSnapshot()}
							action="?/unpublishSnapshot"
							class="bg-surface-500/5 hover:bg-surface-500/10 border-surface-500/5 flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4 text-sm transition-all duration-150"
						>
							<input type="hidden" name="reportId" value={snapshot.id} />
							<div class="min-w-[min(100%,10rem)] flex-1 space-y-1">
								<p class="text-surface-900-100 truncate font-bold">
									{snapshot.title}
								</p>
								<p class="text-surface-700-300 text-xs">
									{formatDate(snapshot.report_period_start)} to {formatDate(
										snapshot.report_period_end
									)}
								</p>
								{#if snapshot.slug}
									<a
										class="text-secondary-700 dark:text-primary-500 mt-1 inline-flex items-center gap-1 text-xs font-semibold hover:underline pointer-coarse:min-h-11"
										href={`/groups/${data.group?.slug}/reports/${snapshot.slug}`}
										target="_blank"
									>
										<span>Public link</span>
										<IconExternalLink class="h-3 w-3" />
									</a>
								{/if}
							</div>
							<ManageActionRow>
								<button
									class="btn btn-sm preset-outlined-surface-500 font-medium"
									type="submit"
									disabled={!snapshot.published}
									onclick={(event) => confirmUnpublishSnapshot(event, snapshot)}
								>
									Unpublish
								</button>
							</ManageActionRow>
						</form>
					{:else}
						<div
							class="bg-surface-500/5 border-surface-500/20 flex flex-col items-center justify-center rounded-xl border border-dashed p-8 text-center"
						>
							<IconUpload class="text-surface-400 mb-2 h-8 w-8 opacity-50" />
							<p class="text-surface-700-300 text-sm font-medium">
								No public snapshots published yet.
							</p>
						</div>
					{/each}
				</div>
			</div>

			<!-- Exports -->
			<div class="card preset-tonal-surface border-surface-500/10 space-y-5 border p-6 shadow-sm">
				<ManageCardHeader
					icon={IconFileText}
					title="Exports"
					titleClass="text-surface-900-100 text-lg font-bold tracking-tight"
					divider={true}
				/>
				<p class="text-surface-700-300 text-sm leading-relaxed">
					Download the complete general ledger history for this group in CSV format for local backup
					or importing into other tools.
				</p>
				<a
					class="btn preset-outlined-primary-500 flex h-fit w-full items-center justify-center gap-2 font-bold sm:w-auto"
					href={`/api/groups/${data.group?.slug}/accounting/export/entries.csv`}
				>
					<IconFileText class="h-4 w-4" />
					<span>Download entries CSV</span>
				</a>
			</div>

			<!-- Receipt Review -->
			<div class="card preset-tonal-surface border-surface-500/10 space-y-5 border p-6 shadow-sm">
				<ManageCardHeader
					icon={IconReceipt}
					tone="secondary"
					title="Receipt Review"
					titleClass="text-surface-900-100 text-lg font-bold tracking-tight"
					divider={true}
				/>
				<form
					method="POST"
					use:enhance
					action="?/attachReceipt"
					enctype="multipart/form-data"
					class="bg-surface-500/5 border-surface-500/10 space-y-3 rounded-xl border p-4"
				>
					<div>
						<h3 class="text-sm font-bold">Attach a receipt to an existing transaction</h3>
						<p class="text-surface-600-400 mt-1 text-xs leading-relaxed">
							Use this fallback if a transaction or bank feed row is no longer on screen. Receipts
							can also be added directly from those rows and remain available after reconciliation.
						</p>
					</div>
					<label class="label">
						<span class="text-surface-700-300 text-xs font-semibold">Posted transaction</span>
						<select
							class="select preset-tonal-surface"
							name="entryId"
							required
							disabled={!receiptAttachableEntries.length}
						>
							<option value="">Select a transaction…</option>
							{#each receiptAttachableEntries as entry (entry.id)}
								<option value={entry.id}>
									{formatDate(entry.entry_date)} · {entry.description} · {formatCents(
										entry.amount_cents
									)}{entry.locked_at ? ' · Reconciled' : ''}
								</option>
							{/each}
						</select>
					</label>
					<label class="label">
						<span class="text-surface-700-300 text-xs font-semibold">Receipt file</span>
						<input
							class="input preset-tonal-surface file:bg-surface-500/10 file:text-surface-700 hover:file:bg-surface-500/20 file:mr-4 file:rounded-md file:border-0 file:px-3 file:py-1 file:text-xs file:font-semibold"
							type="file"
							name="receipt"
							accept={receiptFileAccept}
							required
						/>
					</label>
					<button
						class="btn preset-outlined-primary-500 w-full font-semibold sm:w-auto"
						type="submit"
						disabled={!receiptAttachableEntries.length}
					>
						Attach receipt
					</button>
				</form>
				<div class="space-y-3">
					<div class="flex flex-wrap items-end justify-between gap-3">
						<label class="label min-w-[min(100%,11rem)] flex-1">
							<span class="text-surface-700-300 text-xs font-semibold"
								>Search receipt filenames</span
							>
							<input
								class="input preset-tonal-surface"
								type="search"
								bind:value={receiptSearch}
								placeholder="Search filenames…"
							/>
						</label>
						<button
							class="btn btn-sm preset-filled-primary-500 font-semibold"
							type="button"
							onclick={() => void applyHistoryFilters('receipt', 1)}>Search</button
						>
					</div>
					{#each receipts as receipt}
						<form
							method="POST"
							use:enhance
							action="?/reclassifyReceipt"
							class="bg-surface-500/5 hover:bg-surface-500/10 border-surface-500/5 space-y-3 rounded-xl border p-4 transition-colors duration-150"
						>
							<input type="hidden" name="receiptId" value={receipt.id} />
							<ManageCardHeader
								as="h4"
								title={receipt.file_name}
								titleClass="text-surface-900-100 text-sm font-bold"
								divider={true}
							>
								{#snippet badges()}
									<span
										class="badge preset-outlined-surface-500 px-1.5 py-0.5 text-[10px] font-semibold capitalize"
										>{receipt.classification_status}</span
									>
								{/snippet}
								{#snippet actions()}
									<a
										class="btn btn-sm preset-outlined-primary-500 px-2 py-1 text-xs font-semibold"
										href={receiptViewHref(receipt.id)}
										target="_blank"
										rel="noreferrer">View</a
									>
								{/snippet}
							</ManageCardHeader>

							<div class="grid gap-2 sm:grid-cols-3">
								<div class="min-w-0">
									<label for={`receipt-vendor-${receipt.id}`} class="sr-only">
										Vendor for {receipt.file_name || 'receipt'}
									</label>
									<input
										id={`receipt-vendor-${receipt.id}`}
										class="input preset-tonal-surface w-full text-xs"
										name="vendor"
										placeholder="Vendor"
										required
									/>
								</div>
								<div class="min-w-0">
									<label for={`receipt-amount-${receipt.id}`} class="sr-only">
										Amount for {receipt.file_name || 'receipt'}
									</label>
									<input
										id={`receipt-amount-${receipt.id}`}
										class="input preset-tonal-surface w-full text-xs"
										name="amount"
										type="number"
										step="0.01"
										placeholder="Amount"
										required
									/>
								</div>
								<button
									class="btn btn-sm preset-filled-primary-500 text-xs font-bold"
									type="submit"
								>
									Classify
								</button>
							</div>
						</form>
					{:else}
						<div
							class="bg-surface-500/5 border-surface-500/20 flex flex-col items-center justify-center rounded-xl border border-dashed p-8 text-center"
						>
							<IconReceipt class="text-surface-400 mb-2 h-8 w-8 opacity-50" />
							<p class="text-surface-700-300 text-sm font-medium">No receipts uploaded yet.</p>
						</div>
					{/each}
					{#if receiptsTotalPages > 1}
						<ManageActionRow class="border-surface-500/10 border-t pt-3">
							{#snippet lead()}
								<p class="text-surface-600-400 text-xs">
									Showing {(receiptsPage - 1) * receiptsPageSize + 1}-{Math.min(
										receiptsPage * receiptsPageSize,
										receiptsTotal
									)} of {receiptsTotal}
								</p>
							{/snippet}
							<button
								class="btn btn-sm preset-tonal-surface"
								type="button"
								disabled={receiptsPage <= 1}
								onclick={() => setHistoryPage('receipt_page', receiptsPage - 1)}>Previous</button
							>
							<span class="text-surface-700-300 text-xs"
								>Page {receiptsPage} of {receiptsTotalPages}</span
							>
							<button
								class="btn btn-sm preset-tonal-surface"
								type="button"
								disabled={receiptsPage >= receiptsTotalPages}
								onclick={() => setHistoryPage('receipt_page', receiptsPage + 1)}>Next</button
							>
						</ManageActionRow>
					{/if}
				</div>
			</div>

			<!-- Audit Trail -->
			<div
				class="card preset-tonal-surface border-surface-500/10 space-y-5 border p-6 shadow-sm lg:col-span-2"
			>
				<ManageCardHeader
					icon={IconCog}
					title="Audit Trail"
					titleClass="text-surface-900-100 text-lg font-bold tracking-tight"
					divider={true}
				/>
				<div class="flex flex-wrap items-end justify-between gap-3">
					<label class="label min-w-[min(100%,11rem)] flex-1">
						<span class="text-surface-700-300 text-xs font-semibold">Search event types</span>
						<input
							class="input preset-tonal-surface"
							type="search"
							bind:value={auditSearch}
							placeholder="e.g. post_entry, reconcile…"
						/>
					</label>
					<button
						class="btn btn-sm preset-filled-primary-500 font-semibold"
						type="button"
						onclick={() => void applyHistoryFilters('audit', 1)}>Search</button
					>
				</div>
				<div class="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
					{#each auditEvents as event}
						<div
							class="bg-surface-500/5 hover:bg-surface-500/10 border-surface-500/5 min-w-0 space-y-1 rounded-xl border p-4 transition-colors duration-150"
						>
							<div class="flex flex-wrap items-start justify-between gap-2">
								<span class="text-surface-900-100 text-xs font-bold [overflow-wrap:anywhere]"
									>{event.event_type}</span
								>
								<span class="text-surface-700-300 text-[9px] font-medium"
									>{formatDate(event.created_at)}</span
								>
							</div>
							<p class="text-surface-700-300 text-[10px] font-semibold tracking-wider uppercase">
								{event.entity_type}
							</p>
						</div>
					{:else}
						<div
							class="bg-surface-500/5 border-surface-500/20 col-span-full flex flex-col items-center justify-center rounded-xl border border-dashed p-8 text-center"
						>
							<p class="text-surface-700-300 text-sm font-medium">No audit events logged yet.</p>
						</div>
					{/each}
				</div>
				{#if auditTotalPages > 1}
					<ManageActionRow class="border-surface-500/10 border-t pt-3">
						{#snippet lead()}
							<p class="text-surface-600-400 text-xs">
								Showing {(auditPage - 1) * auditPageSize + 1}-{Math.min(
									auditPage * auditPageSize,
									auditTotal
								)} of {auditTotal}
							</p>
						{/snippet}
						<button
							class="btn btn-sm preset-tonal-surface"
							type="button"
							disabled={auditPage <= 1}
							onclick={() => setHistoryPage('audit_page', auditPage - 1)}>Previous</button
						>
						<span class="text-surface-700-300 text-xs">Page {auditPage} of {auditTotalPages}</span>
						<button
							class="btn btn-sm preset-tonal-surface"
							type="button"
							disabled={auditPage >= auditTotalPages}
							onclick={() => setHistoryPage('audit_page', auditPage + 1)}>Next</button
						>
					</ManageActionRow>
				{/if}
			</div>
		</section>
	{/if}
</div>

<!-- Pass `open` one-way (not `bind:open`) so Svelte 5 SSR does not wrap this page in `$$renderer.copy()`, which breaks `<svelte:head><title>` precedence over ManageLayout. -->
<ConfirmDialog
	open={confirmDialogOpen}
	title={confirmDialogTitle}
	description={confirmDialogDescription}
	details={confirmDialogDetails}
	warning={confirmDialogWarning}
	confirmLabel={confirmDialogConfirmLabel}
	cancelLabel="Cancel"
	tone="danger"
	returnFocusEl={confirmDialogReturnFocusEl}
	onConfirm={executeConfirmedAction}
	onCancel={clearPendingConfirm}
/>

<UnsavedNavigationDialog
	open={leaveConfirmOpen}
	title={leaveConfirmMode === 'switch' ? 'Discard unsaved accounting edits?' : 'Leave Accounting?'}
	description={leaveConfirmMode === 'switch'
		? 'You have unsaved accounting edits on this tab. If you switch tabs now, your changes will be lost.'
		: 'You have unsaved accounting edits. If you leave now, your changes will be lost.'}
	confirmLabel={leaveConfirmMode === 'switch' ? 'Discard and switch' : 'Leave accounting'}
	cancelLabel={leaveConfirmMode === 'switch' ? 'Keep editing' : 'Stay in accounting'}
	onConfirm={unsavedNavigationGuard.confirmLeave}
	onCancel={unsavedNavigationGuard.cancelLeave}
/>
