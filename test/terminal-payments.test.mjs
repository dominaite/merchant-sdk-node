import assert from 'node:assert/strict'
import { createHash, createHmac } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  ApiError,
  AuthenticationError,
  DominaiteClient,
  ErrorCodes,
  TERMINAL_PAYMENT_ERROR_CODES,
  TERMINAL_PAYMENT_FINAL_STATUSES,
  TERMINAL_PAYMENT_STATUSES,
  TRANSACTION_STATUSES,
  TerminalPaymentError,
  TransportError,
  isPaid,
  isTerminal,
} from '../dist/esm/index.js'
import { VECTOR } from './vector.mjs'

// test/terminal-payments-contract.json is the terminalPayments block of the live contract
// (jq -S '.data.terminalPayments'). The constants below are pinned to it.
const CONTRACT = JSON.parse(
  readFileSync(fileURLToPath(new URL('./terminal-payments-contract.json', import.meta.url)), 'utf8'),
)

const KEY_ID = 'dmk_0123456789abcdef0123456789abcdef'
const BASE_URL = 'https://dev.example.test/payments'
const PAYMENT_ID = '3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b'
const SALE_KEY = 'terminal-receipt-1042-10100-EUR'
const PATH = '/merchant-api/terminal-payments'

const PENDING = {
  id: PAYMENT_ID,
  status: 'pending',
  tid: 'T0001234',
  amount: 10100,
  currency: 'EUR',
  reference: 'receipt-1042',
  terminalReference: 'TP0123456789ABCDEF',
  createdAt: '2026-12-01T10:00:00Z',
  expiresAt: '2026-12-01T10:01:30Z',
}
const CREATE_PARAMS = {
  tid: 'T0001234',
  amount: 10100,
  currency: 'EUR',
  reference: 'receipt-1042',
  idempotencyKey: SALE_KEY,
}

/** Answers each call with the next scripted step ({ status, body }), repeating the last one. */
function scripted(steps) {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    const step = steps[Math.min(calls.length - 1, steps.length - 1)]
    return new Response(JSON.stringify(step.body), {
      status: step.status,
      headers: { 'Content-Type': 'application/json' },
    })
  }
  return { fetchImpl, calls }
}

const ok = (data, status = 200) => ({ status, body: { success: true, data } })
const refused = (status, code, message = 'refused') => ({
  status,
  body: { success: false, error: { code, message } },
})

/** Retries and pauses run at once in tests. */
const noWait = async () => {}

function makeClient(fetchImpl, extra = {}) {
  return new DominaiteClient({
    keyId: KEY_ID,
    secret: VECTOR.secret,
    baseUrl: BASE_URL,
    fetch: fetchImpl,
    sleep: noWait,
    ...extra,
  })
}

/** The signature computed from the documented scheme, independently of signRequest(). */
function expectedSignature({ timestamp, method, path, idempotencyKey, body }) {
  const bodyHash = createHash('sha256').update(body, 'utf8').digest('hex')
  return createHmac('sha256', Buffer.from(VECTOR.secret, 'utf8'))
    .update([timestamp, method, path, idempotencyKey, bodyHash].join('\n'), 'utf8')
    .digest('hex')
}

async function rejects(run) {
  try {
    await run()
  } catch (error) {
    return error
  }
  assert.fail('expected the call to reject')
}

test('createTerminalPayment posts the sale to the terminal payments path, signed with its idempotency key', async () => {
  const { fetchImpl, calls } = scripted([ok(PENDING, 201)])

  const payment = await makeClient(fetchImpl).createTerminalPayment(CREATE_PARAMS)

  assert.equal(payment.id, PAYMENT_ID)
  assert.equal(payment.status, 'pending')
  assert.equal(calls.length, 1)
  const { url, init } = calls[0]
  assert.equal(url, BASE_URL + CONTRACT.createPath)
  assert.equal(CONTRACT.createPath, PATH)
  assert.equal(init.method, 'POST')
  assert.equal(init.body, '{"tid":"T0001234","amount":10100,"currency":"EUR","reference":"receipt-1042"}')
  assert.equal(init.headers['Idempotency-Key'], SALE_KEY)
  assert.equal(
    init.headers['X-Signature'],
    expectedSignature({
      timestamp: init.headers['X-Timestamp'],
      method: 'POST',
      path: PATH,
      idempotencyKey: SALE_KEY,
      body: init.body,
    }),
  )
})

test('a replay of the same key answers the same payment and sends the same bytes', async () => {
  const { fetchImpl, calls } = scripted([ok(PENDING, 201), ok(PENDING, 200)])
  const client = makeClient(fetchImpl)

  const first = await client.createTerminalPayment(CREATE_PARAMS)
  const replay = await client.createTerminalPayment(CREATE_PARAMS)

  assert.equal(replay.id, first.id)
  assert.equal(calls[0].init.body, calls[1].init.body)
  assert.equal(calls[0].init.headers['Idempotency-Key'], calls[1].init.headers['Idempotency-Key'])
})

test('a create is sent again with the same key after a network failure or a 503 SERVICE_UNAVAILABLE', async () => {
  const sent = []
  let attempt = 0
  const fetchImpl = async (url, init) => {
    sent.push(`${init.body}|${init.headers['Idempotency-Key']}`)
    attempt++
    if (attempt === 1) {
      throw new TypeError('fetch failed')
    }
    if (attempt === 2) {
      return new Response(JSON.stringify(refused(503, 'SERVICE_UNAVAILABLE').body), { status: 503 })
    }
    return new Response(JSON.stringify({ success: true, data: PENDING }), { status: 201 })
  }

  const payment = await makeClient(fetchImpl).createTerminalPayment(CREATE_PARAMS)

  assert.equal(payment.id, PAYMENT_ID)
  assert.equal(sent.length, 3)
  assert.equal(new Set(sent).size, 1)
})

test('createTerminalPayment throws a TypeError before it sends on a bad argument', async () => {
  const { fetchImpl, calls } = scripted([ok(PENDING, 201)])
  const client = makeClient(fetchImpl)
  const bad = [
    { ...CREATE_PARAMS, idempotencyKey: undefined },
    { ...CREATE_PARAMS, tid: '' },
    { ...CREATE_PARAMS, tid: 'T'.repeat(51) },
    { ...CREATE_PARAMS, amount: 0 },
    { ...CREATE_PARAMS, amount: 10.5 },
    { ...CREATE_PARAMS, currency: 'eur' },
    { ...CREATE_PARAMS, reference: 'r'.repeat(65) },
  ]
  for (const params of bad) {
    await assert.rejects(client.createTerminalPayment(params), TypeError, JSON.stringify(params))
  }
  assert.equal(calls.length, 0)
})

test('getTerminalPayment reads the id in lowercase and puts waitSeconds in the query, not in the signature', async () => {
  const { fetchImpl, calls } = scripted([ok({ ...PENDING, status: 'claimed' })])
  const client = makeClient(fetchImpl)

  const payment = await client.getTerminalPayment(PAYMENT_ID.toUpperCase(), { waitSeconds: 25 })
  await client.getTerminalPayment(PAYMENT_ID)

  assert.equal(payment.status, 'claimed')
  const path = `${PATH}/${PAYMENT_ID}`
  assert.equal(CONTRACT.statusPathTemplate.replace('{id}', PAYMENT_ID), path)
  assert.equal(calls[0].url, `${BASE_URL}${path}?waitSeconds=25`)
  assert.equal(calls[0].init.method, 'GET')
  assert.equal(calls[0].init.headers['Idempotency-Key'], undefined)
  assert.equal(
    calls[0].init.headers['X-Signature'],
    expectedSignature({
      timestamp: calls[0].init.headers['X-Timestamp'],
      method: 'GET',
      path,
      idempotencyKey: '',
      body: '',
    }),
  )
  assert.equal(calls[1].url, BASE_URL + path)
})

test('waitSeconds must be a whole number from 0 to the contract maximum, and the id a UUID', async () => {
  const { fetchImpl, calls } = scripted([ok(PENDING)])
  const client = makeClient(fetchImpl)

  await client.getTerminalPayment(PAYMENT_ID, { waitSeconds: 0 })
  await client.getTerminalPayment(PAYMENT_ID, { waitSeconds: CONTRACT.maxWaitSeconds })
  assert.equal(calls.length, 2)

  for (const waitSeconds of [CONTRACT.maxWaitSeconds + 1, -1, 1.5, Number.NaN, '5']) {
    await assert.rejects(client.getTerminalPayment(PAYMENT_ID, { waitSeconds }), TypeError, String(waitSeconds))
  }
  await assert.rejects(client.getTerminalPayment('not-a-uuid'), TypeError)
  assert.equal(calls.length, 2)
})

test('a long poll is not cut by a short timeoutMs, a read without waitSeconds still is', async () => {
  // The answer takes 150 ms; the client timeout is 50 ms. Only a call that asked to wait may outlast it.
  const slow = async (url, init) => {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 150)
      init.signal.addEventListener('abort', () => {
        clearTimeout(timer)
        reject(init.signal.reason)
      })
    })
    return new Response(JSON.stringify({ success: true, data: PENDING }), { status: 200 })
  }
  const client = makeClient(slow, { timeoutMs: 50, maxRetries: 0 })

  const payment = await client.getTerminalPayment(PAYMENT_ID, { waitSeconds: 25 })
  assert.equal(payment.id, PAYMENT_ID)

  const error = await rejects(() => client.getTerminalPayment(PAYMENT_ID))
  assert.ok(error instanceof TransportError, String(error))
})

test('waitForTerminalPayment loops the long poll until the status is final', async () => {
  const { fetchImpl, calls } = scripted([
    ok(PENDING),
    ok({ ...PENDING, status: 'claimed' }),
    ok({ ...PENDING, status: 'claimed' }),
    ok({
      ...PENDING,
      status: 'approved',
      transaction: { id: 'txn-1', status: 'succeeded', linkedAt: '2026-12-01T10:00:09Z' },
    }),
  ])

  const payment = await makeClient(fetchImpl).waitForTerminalPayment(PAYMENT_ID)

  assert.equal(payment.status, 'approved')
  assert.equal(payment.transaction.id, 'txn-1')
  assert.equal(payment.transaction.status, 'succeeded')
  assert.equal(calls.length, 4)
  for (const { url } of calls) {
    assert.equal(url, `${BASE_URL}${PATH}/${PAYMENT_ID}?waitSeconds=${CONTRACT.maxWaitSeconds}`)
  }
})

test('waitForTerminalPayment resolves on every final status, unknown included, and never throws for one', async () => {
  for (const status of CONTRACT.finalStatuses) {
    const { fetchImpl, calls } = scripted([
      ok({ ...PENDING, status: 'claimed' }),
      ok({ ...PENDING, status, result: {} }),
    ])
    const payment = await makeClient(fetchImpl).waitForTerminalPayment(PAYMENT_ID)
    assert.equal(payment.status, status)
    assert.equal(calls.length, 2, status)
  }
})

test('waitForTerminalPayment stops at its overall time limit and answers the last payment it read', async () => {
  const calls = []
  const fetchImpl = async (url) => {
    calls.push(url)
    await new Promise((resolve) => setTimeout(resolve, 10))
    return new Response(JSON.stringify({ success: true, data: { ...PENDING, status: 'claimed' } }), { status: 200 })
  }
  const started = Date.now()

  const payment = await makeClient(fetchImpl).waitForTerminalPayment(PAYMENT_ID, { giveUpAfterMs: 100 })

  assert.equal(payment.status, 'claimed')
  assert.ok(Date.now() - started < 5_000, 'it must not run on after the limit')
  assert.ok(calls.length >= 2, 'it kept polling until the limit')
  // A poll never holds longer than the time that is left: 100 ms rounds up to 1 second.
  assert.ok(calls.every((url) => url.endsWith('?waitSeconds=1') || url.endsWith('?waitSeconds=0')), calls.join())
})

test('a limit of 0 reads once', async () => {
  const { fetchImpl, calls } = scripted([ok({ ...PENDING, status: 'claimed' })])

  const payment = await makeClient(fetchImpl).waitForTerminalPayment(PAYMENT_ID, { giveUpAfterMs: 0 })

  assert.equal(payment.status, 'claimed')
  assert.equal(calls.length, 1)
  assert.ok(calls[0].url.endsWith('?waitSeconds=0'))
})

test('the default limit leaves room for a full long poll, and sits above the claim plus result windows', async () => {
  const { fetchImpl, calls } = scripted([ok({ ...PENDING, status: 'approved' })])
  await makeClient(fetchImpl).waitForTerminalPayment(PAYMENT_ID)
  assert.ok(calls[0].url.endsWith(`?waitSeconds=${CONTRACT.maxWaitSeconds}`))
  assert.ok(CONTRACT.claimWindowSeconds + CONTRACT.resultWindowSeconds < 400)
})

test('a status this SDK does not know comes back as sent, and keeps the wait going', async () => {
  const future = {
    ...PENDING,
    status: 'on_hold',
    futureField: { nested: true },
    result: { resultCode: '00', futureMember: 1 },
  }
  const { fetchImpl, calls } = scripted([ok(future, 201), ok(future), ok(future), ok({ ...future, status: 'approved' })])
  const client = makeClient(fetchImpl)

  const created = await client.createTerminalPayment(CREATE_PARAMS)
  assert.equal(created.status, 'on_hold')
  assert.deepEqual(created.futureField, { nested: true })
  assert.equal(created.result.futureMember, 1)

  const read = await client.getTerminalPayment(PAYMENT_ID)
  assert.equal(read.status, 'on_hold')

  const waited = await client.waitForTerminalPayment(PAYMENT_ID)
  assert.equal(waited.status, 'approved')
  assert.equal(calls.length, 4)
  // Fields the API leaves out stay absent.
  assert.equal('claimedAt' in created, false)
  assert.equal('transaction' in created, false)
})

test('409 TERMINAL_BUSY surfaces as a retryable TerminalPaymentError with its code', async () => {
  const { fetchImpl, calls } = scripted([refused(409, 'TERMINAL_BUSY', 'Another request is on this terminal.')])

  const error = await rejects(() => makeClient(fetchImpl).createTerminalPayment(CREATE_PARAMS))

  assert.ok(error instanceof TerminalPaymentError)
  assert.ok(error instanceof ApiError)
  assert.equal(error.errorCode, ErrorCodes.TERMINAL_BUSY)
  assert.equal(error.httpStatus, 409)
  assert.equal(error.retryable, true)
  assert.equal(error.message, 'Another request is on this terminal.')
  assert.equal(calls.length, 1, 'a 4xx is never sent again by the client')
})

test('every outcome of the contract arrives as the class the README promises', async () => {
  for (const outcome of CONTRACT.outcomes) {
    const { fetchImpl, calls } = scripted([refused(outcome.httpStatus, outcome.code)])
    const error = await rejects(() => makeClient(fetchImpl, { maxRetries: 1 }).createTerminalPayment(CREATE_PARAMS))
    const label = `${outcome.code} (${outcome.httpStatus})`
    if (outcome.httpStatus === 403) {
      assert.ok(error instanceof AuthenticationError, label)
      assert.equal(error.errorCode, outcome.code, label)
    } else if (outcome.code === 'SERVICE_UNAVAILABLE') {
      assert.ok(error instanceof TransportError, label)
      assert.equal(error.errorCode, outcome.code, label)
      assert.equal(calls.length, 2, `${label} is retried with the same key`)
    } else {
      assert.ok(error instanceof TerminalPaymentError, label)
      assert.equal(error.errorCode, outcome.code, label)
      assert.equal(error.httpStatus, outcome.httpStatus, label)
      assert.equal(error.retryable, outcome.retry, label)
      assert.equal(calls.length, 1, `${label} is not sent again`)
    }
  }
})

test('a missing terminal payment on a read is a TerminalPaymentError', async () => {
  const { fetchImpl } = scripted([refused(404, 'TERMINAL_PAYMENT_NOT_FOUND')])

  const error = await rejects(() => makeClient(fetchImpl).getTerminalPayment(PAYMENT_ID))

  assert.ok(error instanceof TerminalPaymentError)
  assert.equal(error.errorCode, 'TERMINAL_PAYMENT_NOT_FOUND')
  assert.equal(error.retryable, false)
})

test('403 TERMINAL_PAYMENTS_NOT_ENABLED says what to switch on', async () => {
  const { fetchImpl } = scripted([refused(403, 'TERMINAL_PAYMENTS_NOT_ENABLED')])

  const error = await rejects(() => makeClient(fetchImpl).createTerminalPayment(CREATE_PARAMS))

  assert.ok(error instanceof AuthenticationError)
  assert.equal(error.httpStatus, 403)
  assert.match(error.message, /location/)
})

test('the status, final status and error code lists are the contract lists, in order', () => {
  assert.deepEqual([...TERMINAL_PAYMENT_STATUSES], CONTRACT.statuses.map((entry) => entry.value))
  assert.deepEqual([...TERMINAL_PAYMENT_FINAL_STATUSES], CONTRACT.finalStatuses)
  assert.deepEqual([...TERMINAL_PAYMENT_ERROR_CODES], CONTRACT.outcomes.map((entry) => entry.code))
  assert.ok(TERMINAL_PAYMENT_FINAL_STATUSES.every((status) => TERMINAL_PAYMENT_STATUSES.includes(status)))
  for (const code of TERMINAL_PAYMENT_ERROR_CODES) {
    assert.equal(ErrorCodes[code], code, code)
  }
})

test('the terminal payment lists are separate from the online lists, which this change leaves as they were', () => {
  // The online lists, as they were before terminal payments.
  assert.deepEqual([...TRANSACTION_STATUSES].sort(), [
    'abandoned', 'cancelled', 'disputed', 'failed', 'partially_refunded', 'pending',
    'processing', 'refunded', 'requires_capture', 'succeeded',
  ])
  const onlineTerminal = TRANSACTION_STATUSES.filter((status) => isTerminal(status)).sort()
  assert.deepEqual(onlineTerminal, ['abandoned', 'cancelled', 'failed', 'partially_refunded', 'refunded', 'succeeded'])
  assert.deepEqual(TRANSACTION_STATUSES.filter((status) => isPaid(status)), ['succeeded'])
  // cancelled is in both lists with another meaning, so a terminal payment never uses isTerminal().
  assert.ok(TERMINAL_PAYMENT_FINAL_STATUSES.includes('cancelled') && isTerminal('cancelled'))
  // The other terminal payment statuses are not online statuses at all.
  for (const status of ['claimed', 'approved', 'declined', 'unknown', 'expired']) {
    assert.equal(TRANSACTION_STATUSES.includes(status), false, status)
  }
})

test('an answer without a status is an ApiError, not a payment with an empty status', async () => {
  const { id, status, ...noStatus } = PENDING
  for (const data of [noStatus, { ...noStatus, id }, { ...PENDING, status: 7 }]) {
    const { fetchImpl } = scripted([ok(data)])
    const client = makeClient(fetchImpl)
    assert.ok((await rejects(() => client.getTerminalPayment(PAYMENT_ID))) instanceof ApiError)
    assert.ok((await rejects(() => client.waitForTerminalPayment(PAYMENT_ID))) instanceof ApiError)
  }
})

test('a cancelled payment exposes cancelReason on a read and on a same-key replay, and one without it has none', async () => {
  const cancelled = { ...PENDING, status: 'cancelled', cancelReason: 'TERMINAL_PAYMENT_DEVICE_OFFLINE' }
  const { fetchImpl } = scripted([ok(cancelled, 201), ok(cancelled, 200), ok(cancelled, 200), ok(PENDING, 200)])
  const client = makeClient(fetchImpl)

  const created = await client.createTerminalPayment(CREATE_PARAMS)
  const replay = await client.createTerminalPayment(CREATE_PARAMS)
  const read = await client.getTerminalPayment(PAYMENT_ID)
  const pending = await client.getTerminalPayment(PAYMENT_ID)

  assert.equal(created.cancelReason, 'TERMINAL_PAYMENT_DEVICE_OFFLINE')
  assert.equal(replay.cancelReason, 'TERMINAL_PAYMENT_DEVICE_OFFLINE')
  assert.equal(read.cancelReason, 'TERMINAL_PAYMENT_DEVICE_OFFLINE')
  assert.equal(pending.cancelReason, undefined)
  assert.equal('cancelReason' in pending, false)
})

test('a cancelReason that is not a string never fails the read and is not passed on', async () => {
  const { fetchImpl } = scripted([ok({ ...PENDING, status: 'cancelled', cancelReason: 42 })])

  const read = await makeClient(fetchImpl).getTerminalPayment(PAYMENT_ID)

  assert.equal(read.status, 'cancelled')
  assert.equal(read.cancelReason, undefined)
})

test('the contract lists cancelReason as an optional string and the two retry-with-new-key outcomes', () => {
  const field = CONTRACT.responseFields.find((f) => f.path === 'cancelReason')
  assert.equal(field.type, 'string')
  assert.equal(field.required, false)
  const retry = CONTRACT.outcomes.filter((o) => o.retryWithNewKey === true).map((o) => o.code).sort()
  assert.deepEqual(retry, ['IDENTITY_UNAVAILABLE', 'TERMINAL_PAYMENT_DEVICE_OFFLINE'])
})
