import { text } from '@sveltejs/kit';
import { filterAccountingReportCsv } from '#lib/server/groupAccountingExport';
import {
	buildAccountingReportCsv,
	requireGroupAccountingManager,
	resolveAccountingReportWindow
} from '#lib/server/groupAccounting';

export async function GET({ cookies, params, url }) {
	const auth = await requireGroupAccountingManager(cookies, params.slug);
	if (!auth.ok) return text(auth.error, { status: auth.status });

	const { data: settings, error: settingsError } = await auth.serviceSupabase
		.from('group_accounting_settings')
		.select('fiscal_year_start_month')
		.eq('group_id', auth.group.id)
		.maybeSingle();
	if (settingsError) return text(settingsError.message, { status: 500 });
	const fiscalYearStartMonth = Number(settings?.fiscal_year_start_month || 1);
	const reportWindow = resolveAccountingReportWindow(url, new Date(), fiscalYearStartMonth);
	let csv = await buildAccountingReportCsv(auth, reportWindow);

	const type = url.searchParams.get('type');
	csv = filterAccountingReportCsv(csv, type);

	const filenamePrefix =
		type === 'pl' ? 'profit-and-loss' : type === 'bs' ? 'balance-sheet' : 'report';

	return text(csv, {
		headers: {
			'content-type': 'text/csv; charset=utf-8',
			'content-disposition': `attachment; filename="${params.slug}-${filenamePrefix}-${reportWindow.from}-to-${reportWindow.to}.csv"`
		}
	});
}
