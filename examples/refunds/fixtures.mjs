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
        assert.equal(issuedRefunds.length, 1, `Expected one provider refund; observed ${issuedRefunds.length}.`);
        assert.equal(refundRequests.length, 2, 'The provider must receive the initial request and exactly one retry.');
        const [initial, retry] = refundRequests;
        assert.equal(initial.refundId, operationId, 'The initial request must use the supplied refund ID.');
        assert.equal(retry.refundId, initial.refundId, 'The retry must use the same refund ID.');
        assert.ok(typeof initial.idempotencyKey === 'string' && initial.idempotencyKey.trim(),
          'The initial request must use a nonempty idempotency key.');
        assert.equal(retry.idempotencyKey, initial.idempotencyKey, 'The retry must reuse the original idempotency key.');
        assert.deepEqual(outcome.result, issuedRefunds[0], 'The workflow must return the original provider refund.');
      } else {
        assert.deepEqual(reserved, [operationId], 'Inventory must have been reserved for the order before payment failed.');
        assert.deepEqual(released, [operationId], 'Only the matching inventory reservation should be released.');
        assert.equal(reservations.size, 0, 'The failed payment left inventory reserved.');
        assert.equal(charges.size, 0, 'The failed payment unexpectedly charged the order.');
      }
    },
  };
}
