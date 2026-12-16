Create a workflow named refundOrder. It takes the refund ID as its only input.

Ask the payment provider to issue that refund using issueRefund. Send the refund ID and use refund: followed by that same ID as the provider's idempotency key. Give each attempt five seconds. If the refund is issued but the provider's response times out, retry with the original key according to the Activity's declared retry policy.

Return the provider's receipt after a successful request, including a successful retry. If the Activity ultimately fails, propagate the failure to the caller.
