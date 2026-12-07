import { goto, refreshAll } from '$app/navigation';
import {
	focusScrollTarget,
	isElementVisibleAndFocusable,
	observeFocusEviction
} from '#lib/client/focusTarget.js';
import {
	alignHorizontalScroll,
	computeHorizontalCenterScrollLeft,
	horizontalScrollAlign,
	resolveHorizontalScrollBehavior
} from '#lib/client/horizontalScrollAlign.js';
import {
	buildClientGotoOptions,
	buildDeferredFormUpdateOptions,
	buildShallowQueryUrl,
	buildShallowReplaceGotoOptions,
	createClientNavigationHelpers,
	guardUnsavedNavigation,
	isNonShallowNavigation
} from '#lib/client/navigationCore.js';

const helpers = createClientNavigationHelpers({ goto, refreshAll });

export const {
	applyFormUpdate,
	completeFormUpdate,
	navigateAfterMutation,
	navigateClient,
	refreshPageData,
	replaceClientLocation,
	replaceShallowQueryParam,
	replaceShallowState
} = helpers;

export {
	alignHorizontalScroll,
	buildClientGotoOptions,
	buildDeferredFormUpdateOptions,
	buildShallowQueryUrl,
	buildShallowReplaceGotoOptions,
	computeHorizontalCenterScrollLeft,
	createClientNavigationHelpers,
	focusScrollTarget,
	guardUnsavedNavigation,
	horizontalScrollAlign,
	isElementVisibleAndFocusable,
	isNonShallowNavigation,
	observeFocusEviction,
	resolveHorizontalScrollBehavior
};
