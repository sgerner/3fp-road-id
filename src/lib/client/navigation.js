import { goto, refreshAll } from '$app/navigation';
import {
	createClientNavigationHelpers,
	guardUnsavedNavigation,
	isNonShallowNavigation
} from '#lib/client/navigationCore.js';

const helpers = createClientNavigationHelpers({ goto, refreshAll });

export const {
	applyFormUpdate,
	completeFormUpdate,
	navigateAfterMutation,
	refreshPageData,
	replaceClientLocation,
	replaceShallowQueryParam,
	replaceShallowState
} = helpers;

export { guardUnsavedNavigation, isNonShallowNavigation };
