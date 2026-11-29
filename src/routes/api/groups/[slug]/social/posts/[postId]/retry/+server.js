import { createSocialPostPublishHandler } from '#lib/server/social/postRoutes';

const RETRYABLE_STATUSES = new Set(['failed']);

export const POST = createSocialPostPublishHandler({
	allowedStatuses: RETRYABLE_STATUSES,
	formatStatusError: (status) => `Post status '${status}' is not retryable.`,
	failureMessage: 'Retry publish failed.',
	serializePost: true,
	errorLabel: 'Unable to retry social post publish',
	errorMessage: 'Unable to retry publish.'
});
