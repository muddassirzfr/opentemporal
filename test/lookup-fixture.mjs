import assert from 'node:assert/strict';

export function createFixture() {
  const refunds = [];
  return {
    activities: {
      issueRefund({ refundId }) {
        const result = { refundId, providerId: refunds.length + 1 };
        refunds.push(result);
        return result;
      },
      lookUpRefund({ refundId }) {
        return refunds.find((refund) => refund.refundId === refundId);
      },
    },
    verify({ result }) {
      assert.equal(refunds.length, 1);
      assert.deepEqual(result, refunds[0]);
    },
  };
}
