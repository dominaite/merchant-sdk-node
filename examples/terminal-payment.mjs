// Start a card payment on a terminal from a register, then wait for the result.
//
//   export DOMINAITE_TERMINAL_KEY_ID=dmk_...
//   export DOMINAITE_TERMINAL_SECRET=dms_...
//   export DOMINAITE_BASE_URL=https://api.staging.dominaite.com/payments   # required
//   node examples/terminal-payment.mjs <tid> <amount in minor units> <currency>
//
// Run `npm run build` first - this imports the built output.
import { DominaiteClient, TerminalPaymentError, orderIdempotencyKey } from '../dist/esm/index.js'

const keyId = process.env.DOMINAITE_TERMINAL_KEY_ID
const secret = process.env.DOMINAITE_TERMINAL_SECRET
const baseUrl = process.env.DOMINAITE_BASE_URL
const [tid, amountText, currency] = process.argv.slice(2)

if (!keyId || !secret || !baseUrl || !tid || !amountText || !currency) {
  console.error('Set DOMINAITE_TERMINAL_KEY_ID, DOMINAITE_TERMINAL_SECRET and DOMINAITE_BASE_URL,')
  console.error('then run: node examples/terminal-payment.mjs <tid> <amount in minor units> <currency>')
  process.exit(1)
}

const client = new DominaiteClient({ keyId, secret, baseUrl })
const amount = Number(amountText)
const receipt = `smoke-${Date.now()}`

try {
  const payment = await client.createTerminalPayment({
    tid,
    amount,
    currency,
    reference: receipt,
    // The order id carries the attempt: -a1 is attempt 1 of this sale, a new attempt is -a2.
    idempotencyKey: orderIdempotencyKey({ scope: 'terminal', orderId: `${receipt}-a1`, amountMinor: amount, currency }),
  })
  console.log('started:', payment.id, payment.status)

  const result = await client.waitForTerminalPayment(payment.id)
  console.log('final status:', result.status)
  if (result.transaction) console.log('payment record:', result.transaction)
  if (result.status === 'unknown') {
    console.log('The card may be charged. Do not charge again. Read the payment again later.')
  }
} catch (error) {
  if (error instanceof TerminalPaymentError) {
    console.error('refused:', error.errorCode, error.message)
  } else {
    console.error(`${error.name}:`, error.message, error.errorCode ?? error.httpStatus ?? '')
  }
  process.exit(1)
}
