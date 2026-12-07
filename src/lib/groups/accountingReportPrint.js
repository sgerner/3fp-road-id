import { escapeHtml } from '#lib/markdown.js';

/**
 * @typedef {{
 *   code?: string | null,
 *   name?: string | null,
 *   period_balance_cents?: number | null,
 *   balance_cents?: number | null
 * }} AccountingReportRow
 */

/**
 * @typedef {{
 *   from?: string | null,
 *   to?: string | null,
 *   totals?: {
 *     income_cents?: number | null,
 *     expense_cents?: number | null,
 *     net_cents?: number | null,
 *     assets_cents?: number | null,
 *     liabilities_cents?: number | null,
 *     equity_cents?: number | null
 *   } | null,
 *   income?: AccountingReportRow[] | null,
 *   expenses?: AccountingReportRow[] | null,
 *   assets?: AccountingReportRow[] | null,
 *   liabilities?: AccountingReportRow[] | null,
 *   equity?: AccountingReportRow[] | null
 * }} AccountingReportData
 */

/**
 * @typedef {{
 *   type: 'pl' | 'bs' | string,
 *   report?: AccountingReportData | null,
 *   groupName?: string | null,
 *   reportPeriodLabel?: string | null,
 *   currency?: string | null,
 *   formatCents?: (cents: unknown) => string,
 *   formatDate?: (value: unknown) => string,
 *   window?: any,
 *   document?: any
 * }} AccountingReportPrintOptions
 */

/** @type {(() => void) | null} */
let activePrintTeardown = null;

/**
 * Computes retained activity cents not yet reflected in explicit equity account rows.
 *
 * @param {AccountingReportData | null | undefined} financialReport
 */
export function retainedActivityCents(financialReport) {
	return (
		Number(financialReport?.totals?.equity_cents || 0) -
		(financialReport?.equity ?? []).reduce(
			(sum, account) => sum + Number(account.balance_cents || 0),
			0
		)
	);
}

/**
 * @param {string | null | undefined} type
 */
function getAccountingReportTitle(type) {
	return type === 'pl' ? 'Profit & Loss Statement' : 'Balance Sheet';
}

/**
 * @param {unknown} cents
 * @param {string | null | undefined} currency
 */
function defaultFormatCents(cents, currency = 'usd') {
	const numericCents = Number(cents);
	if (!Number.isFinite(numericCents)) return '—';
	const amount = numericCents / 100;
	const code = String(currency || 'usd').toUpperCase();
	try {
		return new Intl.NumberFormat('en-US', {
			style: 'currency',
			currency: code
		}).format(amount);
	} catch {
		return `${code} ${amount.toFixed(2)}`;
	}
}

/**
 * @param {unknown} value
 */
function defaultFormatDate(value) {
	if (!value) return '';
	const date = new Date(`${String(value).slice(0, 10)}T12:00:00`);
	if (Number.isNaN(date.getTime())) return '—';
	return date.toLocaleDateString(undefined, {
		month: 'short',
		day: 'numeric',
		year: 'numeric'
	});
}

/**
 * Builds an accessible printable financial statement table with a visually hidden caption,
 * scoped column headers, and scoped account row headers.
 *
 * @param {{
 *   caption: string,
 *   rowsHtml: string,
 *   amountHeader?: string
 * }} params
 */
function buildStatementTableHtml({ caption, rowsHtml, amountHeader = 'Amount' }) {
	return `
					<table>
						<caption class="sr-only">${escapeHtml(caption)}</caption>
						<thead>
							<tr>
								<th scope="col">Account</th>
								<th scope="col" class="amount">${escapeHtml(amountHeader)}</th>
							</tr>
						</thead>
						<tbody>
							${rowsHtml}
						</tbody>
					</table>`;
}

/**
 * Builds isolated HTML and print styles for Profit & Loss ('pl') and Balance Sheet ('bs') statements.
 *
 * @param {AccountingReportPrintOptions} options
 */
function buildAccountingReportHtml(options) {
	const {
		type,
		report: rawReport,
		groupName: rawGroupName,
		reportPeriodLabel: rawPeriodLabel,
		currency = 'usd',
		formatCents: customFormatCents,
		formatDate: customFormatDate
	} = options ?? { type: 'bs' };

	const isPL = type === 'pl';
	const reportTitle = getAccountingReportTitle(type);
	const groupName = rawGroupName || 'Organization';
	const report = rawReport ?? {};
	const reportPeriodLabel = rawPeriodLabel || 'Reporting period';
	const formatCents = customFormatCents ?? ((cents) => defaultFormatCents(cents, currency));
	const formatDate = customFormatDate ?? defaultFormatDate;

	const periodStr =
		report.from && report.to
			? `${formatDate(report.from)} – ${formatDate(report.to)}`
			: reportPeriodLabel;

	let sectionsHtml = '';

	if (isPL) {
		const incomeList = Array.isArray(report.income) ? report.income : [];
		const expenseList = Array.isArray(report.expenses) ? report.expenses : [];

		const incomeRows =
			incomeList
				.map(
					(acc) => `
				<tr>
					<th scope="row" class="code-name">${escapeHtml(acc.code)} &middot; ${escapeHtml(acc.name)}</th>
					<td class="amount positive">${escapeHtml(formatCents(acc.period_balance_cents))}</td>
				</tr>
			`
				)
				.join('') || `<tr><td colspan="2" class="empty">No income recorded.</td></tr>`;

		const expenseRows =
			expenseList
				.map(
					(acc) => `
				<tr>
					<th scope="row" class="code-name">${escapeHtml(acc.code)} &middot; ${escapeHtml(acc.name)}</th>
					<td class="amount negative">${escapeHtml(formatCents(acc.period_balance_cents))}</td>
				</tr>
			`
				)
				.join('') || `<tr><td colspan="2" class="empty">No expenses recorded.</td></tr>`;

		sectionsHtml = `
				<div class="section">
					<div class="section-header">
						<span>Money In</span>
						<span class="total">${escapeHtml(formatCents(report.totals?.income_cents))}</span>
					</div>
					${buildStatementTableHtml({ caption: 'Money In', rowsHtml: incomeRows })}
				</div>

				<div class="section">
					<div class="section-header">
						<span>Money Out</span>
						<span class="total">${escapeHtml(formatCents(report.totals?.expense_cents))}</span>
					</div>
					${buildStatementTableHtml({ caption: 'Money Out', rowsHtml: expenseRows })}
				</div>

				<div class="grand-total-row">
					<span>Net Activity</span>
					<span class="${(report.totals?.net_cents ?? 0) >= 0 ? 'positive' : 'negative'}">
						${escapeHtml(formatCents(report.totals?.net_cents))}
					</span>
				</div>
			`;
	} else {
		const assetList = Array.isArray(report.assets) ? report.assets : [];
		const liabilityList = Array.isArray(report.liabilities) ? report.liabilities : [];
		const equityList = Array.isArray(report.equity) ? report.equity : [];

		const assetRows =
			assetList
				.map(
					(acc) => `
				<tr>
					<th scope="row" class="code-name">${escapeHtml(acc.code)} &middot; ${escapeHtml(acc.name)}</th>
					<td class="amount">${escapeHtml(formatCents(acc.balance_cents))}</td>
				</tr>
			`
				)
				.join('') || `<tr><td colspan="2" class="empty">No assets recorded.</td></tr>`;

		const liabilityRows =
			liabilityList
				.map(
					(acc) => `
				<tr>
					<th scope="row" class="code-name">${escapeHtml(acc.code)} &middot; ${escapeHtml(acc.name)}</th>
					<td class="amount negative">${escapeHtml(formatCents(acc.balance_cents))}</td>
				</tr>
			`
				)
				.join('') || `<tr><td colspan="2" class="empty">No liabilities recorded.</td></tr>`;

		const equityRows =
			equityList
				.map(
					(acc) => `
				<tr>
					<th scope="row" class="code-name">${escapeHtml(acc.code)} &middot; ${escapeHtml(acc.name)}</th>
					<td class="amount">${escapeHtml(formatCents(acc.balance_cents))}</td>
				</tr>
			`
				)
				.join('') || `<tr><td colspan="2" class="empty">No equity accounts recorded.</td></tr>`;

		const retainedActivity = retainedActivityCents(report);
		const equityTableRows = `${equityRows}${
			retainedActivity !== 0
				? `<tr><th scope="row" class="code-name">Retained activity</th><td class="amount">${escapeHtml(formatCents(retainedActivity))}</td></tr>`
				: ''
		}`;

		const netPosition =
			(report.totals?.assets_cents || 0) - (report.totals?.liabilities_cents || 0);

		sectionsHtml = `
				<div class="section">
					<div class="section-header">
						<span>What We Have (Assets)</span>
						<span class="total">${escapeHtml(formatCents(report.totals?.assets_cents))}</span>
					</div>
					${buildStatementTableHtml({ caption: 'What We Have (Assets)', rowsHtml: assetRows })}
				</div>

				<div class="section">
					<div class="section-header">
						<span>What We Owe (Liabilities)</span>
						<span class="total">${escapeHtml(formatCents(report.totals?.liabilities_cents))}</span>
					</div>
					${buildStatementTableHtml({ caption: 'What We Owe (Liabilities)', rowsHtml: liabilityRows })}
				</div>

				<div class="section">
					<div class="section-header">
						<span>Equity</span>
						<span class="total">${escapeHtml(formatCents(report.totals?.equity_cents))}</span>
					</div>
					${buildStatementTableHtml({ caption: 'Equity', rowsHtml: equityTableRows })}
				</div>

				<div class="grand-total-row">
					<span>Net Position</span>
					<span class="${netPosition >= 0 ? 'positive' : 'negative'}">
						${escapeHtml(formatCents(netPosition))}
					</span>
				</div>
			`;
	}

	return `
			<!DOCTYPE html>
			<html lang="en">
			<head>
				<meta charset="UTF-8">
				<title>${escapeHtml(groupName)} - ${escapeHtml(reportTitle)}</title>
				<style>
					@page {
						size: letter;
						margin: 1in;
					}
					body {
						font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
						color: #1e293b;
						margin: 0;
						padding: 40px;
						line-height: 1.5;
					}
					.header {
						border-bottom: 2px solid #e2e8f0;
						padding-bottom: 20px;
						margin-bottom: 30px;
					}
					.org-name {
						font-size: 14px;
						font-weight: 600;
						text-transform: uppercase;
						letter-spacing: 0.1em;
						color: #64748b;
						margin-bottom: 4px;
					}
					.report-title {
						font-size: 28px;
						font-weight: 800;
						color: #0f172a;
						margin: 0 0 8px 0;
					}
					.period {
						font-size: 14px;
						color: #475569;
						font-weight: 500;
					}
					.section {
						margin-bottom: 30px;
						page-break-inside: avoid;
					}
					.section-header {
						display: flex;
						justify-content: space-between;
						align-items: baseline;
						border-bottom: 1.5px solid #cbd5e1;
						padding-bottom: 6px;
						margin-bottom: 10px;
						font-weight: 700;
						font-size: 15px;
						color: #334155;
						text-transform: uppercase;
						letter-spacing: 0.05em;
					}
					.section-header .total {
						font-size: 16px;
						font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
					}
					.sr-only {
						position: absolute;
						width: 1px;
						height: 1px;
						padding: 0;
						margin: -1px;
						overflow: hidden;
						clip: rect(0, 0, 0, 0);
						white-space: nowrap;
						border: 0;
					}
					table {
						width: 100%;
						border-collapse: collapse;
					}
					thead th {
						padding: 6px 0;
						border-bottom: 1px solid #cbd5e1;
						font-size: 11px;
						font-weight: 700;
						text-transform: uppercase;
						letter-spacing: 0.05em;
						color: #64748b;
						text-align: left;
					}
					thead th.amount {
						text-align: right;
					}
					tbody th,
					td {
						padding: 8px 0;
						border-bottom: 1px dashed #e2e8f0;
						font-size: 14px;
					}
					tbody th {
						font-weight: 400;
						text-align: left;
					}
					tr:last-child th,
					tr:last-child td {
						border-bottom: none;
					}
					.code-name {
						color: #475569;
					}
					.amount {
						text-align: right;
						font-weight: 500;
						font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
					}
					.empty {
						color: #94a3b8;
						font-style: italic;
						padding: 12px 0;
					}
					.positive {
						color: #15803d;
					}
					.negative {
						color: #b91c1c;
					}
					.grand-total-row {
						display: flex;
						justify-content: space-between;
						align-items: center;
						border-top: 2.5px double #cbd5e1;
						border-bottom: 2.5px double #cbd5e1;
						padding: 12px 0;
						margin-top: 40px;
						font-weight: 800;
						font-size: 18px;
						color: #0f172a;
						page-break-inside: avoid;
					}
					.grand-total-row span:last-child {
						font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
					}
					@media print {
						body {
							padding: 0;
							font-size: 12pt;
						}
					}
				</style>
			</head>
			<body>
				<div class="container">
					<div class="header">
						<div class="org-name">${escapeHtml(groupName)}</div>
						<h1 class="report-title">${escapeHtml(reportTitle)}</h1>
						<div class="period">${escapeHtml(reportPeriodLabel)} &middot; ${escapeHtml(periodStr)}</div>
					</div>

					${sectionsHtml}
				</div>
			</body>
			</html>
		`;
}

/**
 * Mounts a hidden same-origin `<iframe srcdoc>` to print an accounting statement and returns
 * an idempotent teardown callback for `afterprint`, `matchMedia('print')`, and `onDestroy`.
 *
 * @param {AccountingReportPrintOptions} options
 * @returns {() => void}
 */
export function printAccountingReport(options) {
	if (activePrintTeardown) {
		const previousTeardown = activePrintTeardown;
		activePrintTeardown = null;
		previousTeardown();
	}

	const targetWindow = options?.window ?? (typeof window !== 'undefined' ? window : null);
	const targetDocument =
		options?.document ??
		targetWindow?.document ??
		(typeof document !== 'undefined' ? document : null);

	if (
		!targetWindow ||
		!targetDocument ||
		!targetDocument.body ||
		typeof targetDocument.createElement !== 'function' ||
		typeof targetDocument.body.appendChild !== 'function'
	) {
		return () => {};
	}

	const groupName = options?.groupName || 'Organization';
	const reportTitle = getAccountingReportTitle(options?.type);
	const printDocumentTitle = `${groupName} - ${reportTitle}`;
	const html = buildAccountingReportHtml(options);

	const iframe = targetDocument.createElement('iframe');
	iframe.setAttribute('aria-hidden', 'true');
	iframe.setAttribute('tabindex', '-1');
	iframe.style.position = 'fixed';
	iframe.style.right = '0';
	iframe.style.bottom = '0';
	iframe.style.width = '0';
	iframe.style.height = '0';
	iframe.style.border = '0';
	iframe.style.opacity = '0';
	iframe.style.pointerEvents = 'none';

	let cleanedUp = false;
	let titleOverridden = false;
	let previousTitle = '';
	/** @type {any} */
	let frameWindow = null;
	/** @type {MediaQueryList | null} */
	let parentPrintMedia = null;
	/** @type {MediaQueryList | null} */
	let framePrintMedia = null;

	const handleAfterPrint = () => {
		teardown();
	};

	/** @param {MediaQueryListEvent | { matches: boolean }} event */
	const handlePrintMediaChange = (event) => {
		if (!event.matches) {
			teardown();
		}
	};

	function teardown() {
		if (cleanedUp) return;
		cleanedUp = true;

		if (activePrintTeardown === teardown) {
			activePrintTeardown = null;
		}

		iframe.removeEventListener?.('load', handleLoad);
		targetWindow.removeEventListener?.('afterprint', handleAfterPrint);
		parentPrintMedia?.removeEventListener?.('change', handlePrintMediaChange);

		if (frameWindow && frameWindow !== targetWindow) {
			frameWindow.removeEventListener?.('afterprint', handleAfterPrint);
		}
		if (framePrintMedia && framePrintMedia !== parentPrintMedia) {
			framePrintMedia.removeEventListener?.('change', handlePrintMediaChange);
		}

		if (typeof iframe.remove === 'function') {
			iframe.remove();
		} else {
			iframe.parentNode?.removeChild?.(iframe);
		}

		if (titleOverridden) {
			targetDocument.title = previousTitle;
			titleOverridden = false;
		}
	}

	function handleLoad() {
		if (cleanedUp) return;
		iframe.removeEventListener?.('load', handleLoad);

		frameWindow = iframe.contentWindow ?? null;
		if (!frameWindow || typeof frameWindow.print !== 'function') {
			teardown();
			return;
		}

		previousTitle = typeof targetDocument.title === 'string' ? targetDocument.title : '';
		targetDocument.title = printDocumentTitle;
		titleOverridden = true;

		targetWindow.addEventListener?.('afterprint', handleAfterPrint);
		parentPrintMedia =
			typeof targetWindow.matchMedia === 'function' ? targetWindow.matchMedia('print') : null;
		parentPrintMedia?.addEventListener?.('change', handlePrintMediaChange);

		if (frameWindow !== targetWindow) {
			frameWindow.addEventListener?.('afterprint', handleAfterPrint);
			framePrintMedia =
				typeof frameWindow.matchMedia === 'function' ? frameWindow.matchMedia('print') : null;
			if (framePrintMedia && framePrintMedia !== parentPrintMedia) {
				framePrintMedia.addEventListener?.('change', handlePrintMediaChange);
			}
		}

		try {
			frameWindow.focus?.();
			frameWindow.print();
		} catch {
			teardown();
		}
	}

	activePrintTeardown = teardown;
	iframe.addEventListener('load', handleLoad);
	iframe.srcdoc = html;
	targetDocument.body.appendChild(iframe);

	return teardown;
}
