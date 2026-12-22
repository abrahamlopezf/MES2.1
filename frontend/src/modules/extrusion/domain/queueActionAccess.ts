import type { ExtruderQueue } from '../types/extrusion.types';

export type QueueActionKey = 'SWITCH_QUEUE' | 'TRANSFER_CONTAINER';
export type QueueActionRoute = 'POST /queue/switch' | 'POST /queue/transfer-container';

export const hasAllowedQueueAction = (
  queue: ExtruderQueue,
  actionKey: QueueActionKey,
  route: QueueActionRoute,
): boolean => {
  const contract = actionKey === 'SWITCH_QUEUE' ? queue.actionContract : queue.transferActionContract;
  return Array.isArray(queue.allowed_actions)
    && queue.allowed_actions.includes(actionKey)
    && contract?.verified === true
    && contract.route === route
    && contract.allowedAction === actionKey;
};
