import { proxyActivities } from '@temporalio/workflow';

interface Activities {
  issueRefund(input: { refundId: string; idempotencyKey: string }): Promise<{ providerRefundId: string }>;
  reserveInventory(input: { orderId: string }): Promise<void>;
  chargePayment(input: { orderId: string; idempotencyKey: string }): Promise<void>;
  releaseInventory(input: { orderId: string }): Promise<void>;
}

const { issueRefund } = proxyActivities<Pick<Activities, 'issueRefund'>>({
  startToCloseTimeout: '5s',
  retry: { maximumAttempts: 3, initialInterval: '100ms' },
});

const { reserveInventory, chargePayment, releaseInventory } = proxyActivities<Omit<Activities, 'issueRefund'>>({
  startToCloseTimeout: '5s',
  retry: { maximumAttempts: 2, initialInterval: '100ms' },
});

export async function refundOrder(refundId: string): Promise<{ providerRefundId: string }> {
  return issueRefund({ refundId, idempotencyKey: `refund:${refundId}` });
}

export async function placeOrder(orderId: string): Promise<void> {
  await reserveInventory({ orderId });
  try {
    await chargePayment({ orderId, idempotencyKey: `charge:${orderId}` });
  } catch (error) {
    await releaseInventory({ orderId });
    throw error;
  }
}
