import { buildMicrositeUrl, normalizeMicrositeSlug } from '#lib/microsites/host';
import {
	isCustomDomainIngressEnabled,
	listGroupSiteDomainOrders,
	listGroupSiteDomains,
	reconcileDomainPaymentReturn
} from '#lib/server/groupSiteDomains';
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

export const load = async ({ parent, cookies, url, fetch }) => {
	const parentData = await parent();
	const canManageGroup = Boolean(
		parentData.can_manage_group || parentData.is_owner || parentData.is_admin
	);
	const serviceSupabase = canManageGroup ? createServiceSupabaseClient() : null;
	const domainReturn = await reconcileDomainPaymentReturn({
		serviceSupabase,
		group: parentData.group,
		searchParams: url.searchParams,
		fetch
	});

	const [
		senderDomainsResult,
		emailHistoryResult,
		audienceSummary,
		siteDomains,
		siteDomainOrders,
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
			? listGroupSiteDomains(serviceSupabase, parentData.group.id).catch(() => [])
			: [],
		serviceSupabase
			? listGroupSiteDomainOrders(serviceSupabase, parentData.group.id, 20).catch(() => [])
			: [],
		listGroupSubscriberWelcomeFailures({
			cookies,
			groupSlug: parentData.group.slug
		})
	]);

	const requestedView = (url.searchParams.get('view') || '').trim();
	const initialView = EMAIL_STUDIO_VIEWS.has(requestedView)
		? requestedView
		: domainReturn?.openPurchase
			? 'senders'
			: 'compose';

	const micrositeSlug = normalizeMicrositeSlug(
		parentData.group?.microsite_slug || parentData.group?.slug
	);
	const includedMicrositeUrl = buildMicrositeUrl(micrositeSlug, url);

	return {
		group: parentData.group,
		defaultActionUrl: new URL(
			`/groups/${encodeURIComponent(parentData.group.slug)}`,
			url.origin
		).toString(),
		includedMicrositeUrl,
		customDomainIngressEnabled: isCustomDomainIngressEnabled(),
		senderDomains: senderDomainsResult?.ok ? senderDomainsResult.data : [],
		emailHistory: emailHistoryResult?.ok ? emailHistoryResult.data : [],
		siteDomains,
		siteDomainOrders,
		domainReturn,
		initialView,
		audienceSummary,
		welcomeFailures: welcomeFailuresResult?.ok ? welcomeFailuresResult.data : []
	};
};
