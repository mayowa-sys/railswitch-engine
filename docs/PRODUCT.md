# Product principles

RailSwitch collects subscription payments that would otherwise be lost. Its users are merchants in Nigeria; the people it contacts are their customers.

When two goals conflict, the higher one wins:

1. **Never charge a customer twice for a cycle.** If it's unclear whether money arrived, stop and leave it for a person. A late payment is better than a double charge.
2. **Never tell a customer something untrue about money.** Amounts and account numbers come from billing data, never from a model.
3. **Recover the payment.** A failed card is normal here, so move to the next way to pay instead of giving up.
4. **Respect the customer.** Retry when they are likely to have money, make pausing and cancelling easy, and never threaten.
5. **Keep it simple for merchants.** Predictable API errors, signed webhooks, and a record of every state change.

## Choices that follow

- Code decides, AI words it. Models can write a message or suggest a retry time. They can't change a charge, an amount or a state, and every AI feature works without the model.
- An event that isn't valid in the current state does nothing. It isn't an error to work around.
- Each payment method has one way to say "this cycle is paid": through the state machine.

## Not goals

- Holding customer funds, or storing card numbers.
- A general payment gateway. We sit on top of one.
