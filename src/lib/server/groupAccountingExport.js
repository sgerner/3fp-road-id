import { parseCsvRows } from './groupAccountingRules.js';

export function filterAccountingReportCsv(csv, type) {
	if (!['pl', 'bs'].includes(type)) return csv;
	const rows = parseCsvRows(csv);
	const selected = rows.filter((row, index) => {
		if (index < 2) return true;
		if (row[0] === 'summary') {
			return (
				type === 'pl' ? ['income', 'expense', 'net'] : ['position', 'retained_activity']
			).includes(row[1]);
		}
		return (
			type === 'pl' ? ['income', 'expense'] : ['asset', 'liability', 'equity', 'retained_activity']
		).includes(row[0]);
	});
	if (
		type === 'bs' &&
		!selected.some(
			(row, index) =>
				index >= 2 && (row[3] === 'Retained activity' || row[1] === 'retained_activity')
		)
	) {
		let assetsCents = 0;
		let liabilitiesCents = 0;
		let equityCents = 0;
		for (const row of selected.slice(2)) {
			const balanceCents = Number(row[6] ?? row[5] ?? 0);
			if (!Number.isFinite(balanceCents)) continue;
			if (row[0] === 'asset') assetsCents += balanceCents;
			else if (row[0] === 'liability') liabilitiesCents += balanceCents;
			else if (row[0] === 'equity') equityCents += balanceCents;
		}
		const retainedCents = assetsCents - liabilitiesCents - equityCents;
		if (retainedCents !== 0) {
			selected.push([
				'equity',
				'equity',
				'',
				'Retained activity',
				'Equity',
				String(retainedCents),
				String(retainedCents)
			]);
		}
	}
	return selected
		.map((row) => row.map((cell) => `"${cell.replace(/"/g, '""')}"`).join(','))
		.join('\n');
}
