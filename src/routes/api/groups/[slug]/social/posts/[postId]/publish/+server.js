import { createSocialPostPublishHandler } from '#lib/server/social/postRoutes';

const PUBLISHABLE_STATUSES = new Set(['draft', 'scheduled', 'queued', 'failed', 'cancelled']);

export const POST = createSocialPostPublishHandler({
	allowedStatuses: PUBLISHABLE_STATUSES,
	formatStatusError: (status) => `Post status '${status}' cannot be published now.`,
	failureMessage: 'Publish failed.',
	serializePost: true,
	errorLabel: 'Unable to publish social post now',
	errorMessage: 'Unable to publish post.'
});
