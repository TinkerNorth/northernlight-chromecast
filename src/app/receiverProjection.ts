import { DISH_NAMESPACE } from '../domain/protocol';
import {
    buildStatusMessage,
    deriveScreenView,
    deriveStatus,
    sameStatus,
    type ScreenView
} from '../domain/receiverView';
import { deepFreeze } from '../domain/report';
import type { ScreenRenderer } from '../ui/screen';
import { attempt, type ReceiverRuntime } from './receiverRuntime';

/**
 * Write a screen view, touching only what changed since the last write. The
 * screen is shown before its line is written: a live region is only read aloud
 * when its text changes while it is on the page.
 * @param renderer - Screen renderer.
 * @param previous - View on screen, or null before the first write.
 * @param view - View to show.
 */
export function showScreen(
    renderer: ScreenRenderer,
    previous: ScreenView | null,
    view: ScreenView
): void {
    if (previous?.hidden !== view.hidden) {
        renderer.setHidden(view.hidden);
    }

    if (previous?.status !== view.status) {
        renderer.setStatus(view.status);
    }
}

/**
 * Tell every sender when the status they would read has changed, and keep
 * the application state text on their Cast card in step with the screen.
 * @param rt - Receiver runtime.
 * @param view - Screen view derived from the state.
 */
function publishStatus(rt: ReceiverRuntime, view: ScreenView): void {
    const status = deriveStatus(rt.state);

    if (!sameStatus(rt.broadcastStatus, status)) {
        rt.broadcastStatus = status;
        attempt(() => {
            rt.castRuntime.broadcastCustomMessage(
                DISH_NAMESPACE,
                deepFreeze(buildStatusMessage(status, rt, null))
            );
        });
    }

    if (rt.applicationState !== view.status) {
        rt.applicationState = view.status;
        attempt(() => {
            rt.castRuntime.setApplicationState(view.status);
        });
    }
}

/**
 * Publish the state after a transition: one notify, from which the screen,
 * the senders' status and the Cast card are all rebuilt. Nothing is written
 * before start or after stop, and senders are told nothing until Cast is
 * ready to carry it.
 * @param rt - Receiver runtime.
 */
export function publish(rt: ReceiverRuntime): void {
    const { lifecycle } = rt.state;

    if (lifecycle === 'created' || lifecycle === 'stopped') {
        return;
    }

    const view = deriveScreenView(rt.state, rt.words);

    showScreen(rt.renderer, rt.screenView, view);
    rt.screenView = view;

    if (lifecycle === 'ready') {
        publishStatus(rt, view);
    }
}
