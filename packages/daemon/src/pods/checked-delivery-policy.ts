import type { Pod } from '@autopod/shared';
import { AutopodError } from '@autopod/shared';

export function requiresCheckedDelivery(pod: Pick<Pod, 'options'>): boolean {
  return pod.options.output === 'pr' || pod.options.output === 'branch';
}

export const checkedDeliveryRequiredMessage =
  'Branch and PR delivery require passing checks tied to the exact source, or a fresh human validation decision for that source. Run fresh checks, or review the saved source and override validation. An eligible saved-work draft PR is review-only.';

export function assertValidationBypassAllowed(pod: Pick<Pod, 'options'>): void {
  if (requiresCheckedDelivery(pod)) {
    throw new AutopodError(checkedDeliveryRequiredMessage, 'CHECKED_DELIVERY_REQUIRED', 409);
  }
}
