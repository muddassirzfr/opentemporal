# Refund and order requirements

Draft a version 1 workflow graph for the two workflows below. Use the graph format in the project README and the Activity contracts in `workflow-check.json`. Return a JSON graph with both named workflow exports. Use a five-second start-to-close timeout for each Activity.

- **`refundOrder(refundId)`.** Ask `issueRefund` to refund the supplied ID. Pass both `refundId` and an `idempotencyKey` derived from that same ID with the prefix `refund:`. If the provider issues the refund but its response times out, Temporal will retry using the declared policy. Return the provider receipt when the Activity succeeds. Propagate the failure if the Activity ultimately fails.
- **`placeOrder(orderId)`.** Reserve inventory for the order, then charge its payment. Pass `orderId` to both Activities and derive the payment `idempotencyKey` from it with the prefix `charge:`. On payment success, complete without a result. On payment failure, release inventory for the same order, then propagate the failure. If the reservation fails, propagate that failure without charging. If releasing inventory fails, surface the release failure.
