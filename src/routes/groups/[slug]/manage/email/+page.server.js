import { redirect } from '@sveltejs/kit';
import { parseDomainReturnParams } from '#lib/groups/domainOrderStatus';
import { listGroupSiteDomains } from '#lib/server/groupSiteDomains';
import { createServiceSupabaseClient } from '#lib/server/supabaseClient';
import { listGroupEmailSendingDomains } from '#lib/server/groupEmailDomains';
import { listGroupSubscriberWelcomeFailures } from '#lib/server/groupSubscriberWelcome';
import { listMembershipEmailHistory } from '#lib/server/memberships';

const EMAIL_STUDIO_VIEWS = new Set(['compose', 'review', 'campaigns', 'subscribers', 'senders']);

async function loadAudienceSummary(serviceSupabase, groupId) {
	if (!serviceSupabase || !groupId) {
		return {
			active: 0,
			past_due: 0,
			cancelled: 0,
			newsletter: 0,
			total: 0
		};
	}

	const statuses = ['active', 'past_due', 'cancelled'];
	const entries = await Promise.all(
		statuses.map(async (status) => {
			const { count } = await serviceSupabase
				.from('group_memberships')
				.select('id', { count: 'exact', head: true })
				.eq('group_id', groupId)
				.eq('status', status);
			return [status, count ?? 0];
		})
	);

	const summary = Object.fromEntries(entries);
	const { count: newsletterSubscribers } = await serviceSupabase
		.from('group_email_subscribers')
		.select('id', { count: 'exact', head: true })
		.eq('group_id', groupId)
		.eq('status', 'subscribed');
	return {
		...summary,
		newsletter: newsletterSubscribers ?? 0,
		total:
			(summary.active || 0) +
			(summary.past_due || 0) +
			(summary.cancelled || 0) +
			(newsletterSubscribers ?? 0)
	};
}

export const load = async ({ parent, cookies, url }) => {
	const parentData = await parent();
	const canManageSiteDomains =
		parentData.can_edit !== undefined
			? Boolean(parentData.can_edit)
			: Boolean(parentData.is_owner || parentData.is_admin);

	const returnParams = parseDomainReturnParams(url.searchParams);
	if (returnParams.hasDomainReturn && canManageSiteDomains) {
		const targetParams = new URLSearchParams();
		targetParams.set('view', 'address');
		for (const [key, value] of url.searchParams.entries()) {
			if (key === 'view') continue;
			targetParams.append(key, value);
		}
		throw redirect(
			303,
			`/groups/${encodeURIComponent(parentData.group.slug)}/manage/presence?${targetParams.toString()}`
		);
	}

	const canManageGroup = Boolean(parentData.can_manage_group || canManageSiteDomains);
	const serviceSupabase = canManageGroup ? createServiceSupabaseClient() : null;

	const [
		senderDomainsResult,
		emailHistoryResult,
		audienceSummary,
		rawSiteDomains,
		welcomeFailuresResult
	] = await Promise.all([
		listGroupEmailSendingDomains({
			cookies,
			groupSlug: parentData.group.slug
		}),
		listMembershipEmailHistory({
			cookies,
			groupSlug: parentData.group.slug
		}),
		loadAudienceSummary(serviceSupabase, parentData.group.id),
		serviceSupabase
			? listGroupSiteDomains(serviceSupabase, parentData.group.id).catch(
					() => /** @type {any[]} */ ([])
				)
			: Promise.resolve(/** @type {any[]} */ ([])),
		listGroupSubscriberWelcomeFailures({
			cookies,
			groupSlug: parentData.group.slug
		})
	]);

	const siteDomains = (Array.isArray(rawSiteDomains) ? rawSiteDomains : [])
		.filter((row) => Boolean(row?.domain))
		.map((row) => ({
			id: row.id,
			domain: row.domain,
			source: row.source,
			status: row.status
		}));

	const requestedView = (url.searchParams.get('view') || '').trim();
	const initialView = EMAIL_STUDIO_VIEWS.has(requestedView) ? requestedView : 'compose';

	return {
		group: parentData.group,
		canManageSiteDomains,
		defaultActionUrl: new URL(
			`/groups/${encodeURIComponent(parentData.group.slug)}`,
			url.origin
		).toString(),
		senderDomains: senderDomainsResult?.ok ? senderDomainsResult.data : [],
		emailHistory: emailHistoryResult?.ok ? emailHistoryResult.data : [],
		siteDomains,
		initialView,
		audienceSummary,
		welcomeFailures: welcomeFailuresResult?.ok ? welcomeFailuresResult.data : []
	};
};
