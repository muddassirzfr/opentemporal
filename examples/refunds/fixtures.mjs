import assert from 'node:assert/strict';

export function createFixture(scenario) {
  const refundsByKey = new Map();
  const refundRequests = [];
  const issuedRefunds = [];
  const reservations = new Set();
  const reserved = [];
  const released = [];
  const charges = new Set();
  const [operationId] = scenario.args;

  return {
    activities: {
      async issueRefund({ refundId, idempotencyKey }) {
        refundRequests.push({ refundId, idempotencyKey });
        if (idempotencyKey && refundsByKey.has(idempotencyKey)) {
          return refundsByKey.get(idempotencyKey);
        }
        const refund = { providerRefundId: `provider-refund-${issuedRefunds.length + 1}` };
        issuedRefunds.push(refund);
        if (idempotencyKey) refundsByKey.set(idempotencyKey, refund);
        return refund;
      },
      async reserveInventory({ orderId }) {
        reserved.push(orderId);
        reservations.add(orderId);
      },
      async chargePayment({ idempotencyKey }) {
        charges.add(idempotencyKey);
      },
      async releaseInventory({ orderId }) {
        released.push(orderId);
        reservations.delete(orderId);
      },
    },
    verify(outcome) {
      if (scenario.fault.activity === 'issueRefund') {
        assert.ok(refundRequests.length >= 2, 'The simulated provider must receive the initial request and a retry.');
        assert.ok(refundRequests.every(({ refundId, idempotencyKey }) =>
          refundId === operationId && idempotencyKey === refundRequests[0].idempotencyKey && idempotencyKey),
        'Refund requests must use the same non-empty idempotency key for the same refund.');
        assert.equal(issuedRefunds.length, 1, `Expected one provider refund; observed ${issuedRefunds.length}.`);
        assert.deepEqual(outcome.result, issuedRefunds[0], 'The workflow must return the original provider refund.');
      } else {
        assert.ok(reserved.includes(operationId), 'Inventory must have been reserved before payment failed.');
        assert.ok(released.includes(operationId), 'The matching inventory reservation was never released.');
        assert.equal(reservations.size, 0, 'The failed payment left inventory reserved.');
        assert.equal(charges.size, 0, 'The failed payment unexpectedly charged the order.');
      }
    },
  };
}
