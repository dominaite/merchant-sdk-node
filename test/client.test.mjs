import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import {
  ApiError,
  AuthenticationError,
  ChargeError,
  CheckoutRefusedError,
  DominaiteClient,
  ErrorCodes,
  RateLimitError,
  RevokeError,
  SESSION_REFUSAL_ERROR_CODES,
  STOREFRONT_ERROR_CODES,
  StorefrontError,
  TransportError,
  WALLET_TYPES,
  signRequest,
} from '../dist/esm/index.js'
import { CHARGE_VECTOR, PAYMENT_METHOD_ID, REVOKE_VECTOR, VECTOR } from './vector.mjs'

const KEY_ID = 'dmk_0123456789abcdef0123456789abcdef'
const BASE_URL = 'https://dev.example.test/payments'

/** Collects the calls a client makes and replies with canned responses. */
function recordingFetch(responses) {
  const calls = []
  const queue = Array.isArray(responses) ? [...responses] : [responses]

  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    const next = queue.length > 1 ? queue.shift() : queue[0]
    if (typeof next === 'function') return next()
    return jsonResponse(next.status ?? 200, next.body)
  }

  return { fetchImpl, calls }
}

function jsonResponse(status, body) {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

/** Retries run at once in tests; the retry tests check the waits themselves. */
const noWait = async () => {}

function makeClient(fetchImpl) {
  return new DominaiteClient({ keyId: KEY_ID, secret: VECTOR.secret, baseUrl: BASE_URL, fetch: fetchImpl, sleep: noWait })
}

const CHECKOUT = {
  transactionId: '11111111-1111-4111-8111-111111111111',
  orderId: 'ord_1',
  cashierKey: 'ck_1',
  cashierToken: 'ct_1',
  amount: 2500,
  currency: 'EUR',
  expiresAt: '2026-08-16T12:00:00Z',
  integration: 'widget',
}

const SESSION_PARAMS = {
  amount: 2500,
  currency: 'EUR',
  orderReference: 'order-1042',
  idempotencyKey: VECTOR.idempotencyKey,
}

test('createCheckoutSession signs the request exactly as the gateway expects', async () => {
  const { fetchImpl, calls } = recordingFetch({ body: { success: true, checkout: CHECKOUT } })
  const session = await makeClient(fetchImpl).createCheckoutSession(SESSION_PARAMS)

  assert.deepEqual(session, CHECKOUT)
  assert.equal(calls.length, 1)

  const { url, init } = calls[0]
  assert.equal(url, `${BASE_URL}${DominaiteClient.SESSIONS_PATH}`)
  assert.equal(init.method, 'POST')
  assert.equal(init.body, VECTOR.body)
  assert.equal(init.headers['X-Api-Key-Id'], KEY_ID)
  assert.equal(init.headers['Idempotency-Key'], VECTOR.idempotencyKey)

  // The signature the client actually sent must be reproducible from the recipe,
  // using the timestamp it chose.
  const expected = signRequest({
    secret: VECTOR.secret,
    timestamp: init.headers['X-Timestamp'],
    method: 'POST',
    path: DominaiteClient.SESSIONS_PATH,
    idempotencyKey: VECTOR.idempotencyKey,
    body: VECTOR.body,
  })
  assert.equal(init.headers['X-Signature'], expected)

  // And the timestamp is unix SECONDS, not milliseconds.
  const sent = Number(init.headers['X-Timestamp'])
  assert.ok(Math.abs(sent - Math.floor(Date.now() / 1000)) <= 5, `timestamp out of range: ${sent}`)
})

test('the signed body is byte-identical to the body sent', async () => {
  const { fetchImpl, calls } = recordingFetch({ body: { success: true, checkout: CHECKOUT } })
  await makeClient(fetchImpl).createCheckoutSession({
    ...SESSION_PARAMS,
    customer: { firstName: 'Ana', email: 'ana@example.com' },
  })

  const { init } = calls[0]
  const expected = signRequest({
    secret: VECTOR.secret,
    timestamp: init.headers['X-Timestamp'],
    method: 'POST',
    path: DominaiteClient.SESSIONS_PATH,
    idempotencyKey: VECTOR.idempotencyKey,
    body: init.body,
  })
  assert.equal(init.headers['X-Signature'], expected)
  assert.ok(!init.body.includes('idempotencyKey'), 'idempotencyKey must not leak into the body')
})

test('getStatus signs an empty idempotency key and an empty body', async () => {
  const status = { transactionId: CHECKOUT.transactionId, status: 'succeeded', amount: 2500, currency: 'EUR' }
  const { fetchImpl, calls } = recordingFetch({ body: status })

  const result = await makeClient(fetchImpl).getStatus(CHECKOUT.transactionId)
  assert.deepEqual(result, status)

  const { url, init } = calls[0]
  assert.equal(url, `${BASE_URL}${DominaiteClient.SESSIONS_PATH}/${CHECKOUT.transactionId}`)
  assert.equal(init.method, 'GET')
  assert.equal(init.body, undefined)
  assert.equal(init.headers['Idempotency-Key'], undefined)

  const expected = signRequest({
    secret: VECTOR.secret,
    timestamp: init.headers['X-Timestamp'],
    method: 'GET',
    path: `${DominaiteClient.SESSIONS_PATH}/${CHECKOUT.transactionId}`,
    idempotencyKey: '',
    body: '',
  })
  assert.equal(init.headers['X-Signature'], expected)
})

test('ping signs an empty idempotency key and an empty body against the canonical path', async () => {
  const pong = {
    pong: true,
    merchantId: 'mer_1',
    serverTime: '2026-08-20T12:00:00Z',
    serverUnixTime: 1755691200,
    clockSkewSeconds: 2,
  }
  // The gateway envelope: the ping read is FLAT inside data, with no inner success.
  const { fetchImpl, calls } = recordingFetch({ body: { success: true, data: pong } })

  const result = await makeClient(fetchImpl).ping()
  assert.deepEqual(result, pong)

  const { url, init } = calls[0]
  assert.equal(url, `${BASE_URL}${DominaiteClient.PING_PATH}`)
  assert.equal(init.method, 'GET')
  assert.equal(init.body, undefined)
  assert.equal(init.headers['Idempotency-Key'], undefined)

  // The signed path is the canonical path, never the base URL's own prefix.
  const expected = signRequest({
    secret: VECTOR.secret,
    timestamp: init.headers['X-Timestamp'],
    method: 'GET',
    path: '/merchant-api/ping',
    idempotencyKey: '',
    body: '',
  })
  assert.equal(init.headers['X-Signature'], expected)
})

test('the User-Agent names the package version', async () => {
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const { fetchImpl, calls } = recordingFetch({ body: { success: true, data: { pong: true } } })

  await makeClient(fetchImpl).ping()

  const userAgent = calls[0].init.headers['User-Agent']
  assert.equal(userAgent, `dominaite-node/${version} (node ${process.versions.node})`)
  assert.match(userAgent, /^dominaite-node\/\d+\.\d+\.\d+ \(node [^ ()]+\)$/)
})

test('the userAgent option is appended after one space, trimmed', async () => {
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  for (const [suffix, expected] of [
    ['shop/1.2', ` shop/1.2`],
    ['  shop/1.2  ', ` shop/1.2`],
    ['   ', ''],
  ]) {
    const { fetchImpl, calls } = recordingFetch({ body: { success: true, data: { pong: true } } })
    const client = new DominaiteClient({
      keyId: KEY_ID,
      secret: VECTOR.secret,
      baseUrl: BASE_URL,
      fetch: fetchImpl,
      userAgent: suffix,
    })
    await client.ping()
    assert.equal(calls[0].init.headers['User-Agent'], `dominaite-node/${version} (node ${process.versions.node})${expected}`)
  }
})

test('a userAgent with a control character is refused at construction', () => {
  for (const suffix of ['shop\r\nX-Evil: 1', 'shop\n', 'a\u0000b', 'a\u007fb']) {
    assert.throws(
      () => new DominaiteClient({ keyId: KEY_ID, secret: VECTOR.secret, baseUrl: BASE_URL, userAgent: suffix }),
      (error) => error instanceof TypeError && /control characters/.test(error.message),
    )
  }
})

test('a ping against bad credentials is an AuthenticationError carrying the code', async () => {
  const { fetchImpl } = recordingFetch({ status: 401, body: { errorCode: 'INVALID_SIGNATURE' } })

  await assert.rejects(
    () => makeClient(fetchImpl).ping(),
    (error) => {
      assert.ok(error instanceof AuthenticationError)
      assert.equal(error.errorCode, 'INVALID_SIGNATURE')
      return true
    },
  )
})

test('getStatus passes pspReference through, whether set, null or absent', async () => {
  const base = { transactionId: CHECKOUT.transactionId, status: 'succeeded', amount: 2500, currency: 'EUR' }
  for (const [label, body] of [
    ['set', { ...base, pspReference: 'psp-9001' }],
    ['null', { ...base, pspReference: null }],
    ['absent', base],
  ]) {
    const { fetchImpl } = recordingFetch({ body })
    const result = await makeClient(fetchImpl).getStatus(CHECKOUT.transactionId)
    assert.deepEqual(result, body, label)
    assert.equal(result.pspReference, body.pspReference, label)
  }
})

test('getStatus rejects anything that is not the returned transaction UUID', async () => {
  const { fetchImpl, calls } = recordingFetch({ body: {} })
  await assert.rejects(() => makeClient(fetchImpl).getStatus('order-1042'), TypeError)
  assert.equal(calls.length, 0)
})

test('a refusal is a CheckoutRefusedError carrying the error code, not a transport failure', async () => {
  const { fetchImpl } = recordingFetch({
    status: 200,
    body: { success: false, errorCode: 'PAYMENT_PROCESSING_UNAVAILABLE', errorMessage: 'Card payments are off' },
  })

  await assert.rejects(
    () => makeClient(fetchImpl).createCheckoutSession(SESSION_PARAMS),
    (error) => {
      assert.ok(error instanceof CheckoutRefusedError)
      assert.ok(!(error instanceof TransportError))
      assert.equal(error.errorCode, 'PAYMENT_PROCESSING_UNAVAILABLE')
      return true
    },
  )
})

test('a replay refusal carries the transaction id so the caller can reconcile', async () => {
  // Without this the documented recovery - read it back with getStatus() - is
  // unreachable from the error, leaving a second payment as the only option.
  const { fetchImpl } = recordingFetch({
    status: 200,
    body: {
      success: false,
      transactionId: CHECKOUT.transactionId,
      errorCode: 'DUPLICATE_REQUEST',
      errorMessage: 'A checkout session for this idempotency key is already open.',
    },
  })

  await assert.rejects(
    () => makeClient(fetchImpl).createCheckoutSession(SESSION_PARAMS),
    (error) => {
      assert.ok(error instanceof CheckoutRefusedError)
      assert.equal(error.errorCode, 'DUPLICATE_REQUEST')
      assert.equal(error.transactionId, CHECKOUT.transactionId)
      assert.equal(error.result.errorCode, 'DUPLICATE_REQUEST')
      return true
    },
  )
})

test('a refusal with no transaction id leaves it undefined', async () => {
  // The concurrent-race DUPLICATE_REQUEST knows the key is taken, not by which row.
  const { fetchImpl } = recordingFetch({
    status: 200,
    body: { success: false, errorCode: 'DUPLICATE_REQUEST' },
  })

  await assert.rejects(
    () => makeClient(fetchImpl).createCheckoutSession(SESSION_PARAMS),
    (error) => {
      assert.equal(error.transactionId, undefined)
      return true
    },
  )
})

test('a 503 is a TransportError, not a refusal', async () => {
  const { fetchImpl } = recordingFetch({
    status: 503,
    body: { success: false, errorCode: 'MERCHANT_API_UNAVAILABLE', errorMessage: 'temporarily unavailable' },
  })

  await assert.rejects(
    () => makeClient(fetchImpl).createCheckoutSession(SESSION_PARAMS),
    (error) => {
      assert.ok(error instanceof TransportError)
      assert.ok(!(error instanceof CheckoutRefusedError))
      return true
    },
  )
})

test('a network failure is a TransportError', async () => {
  const fetchImpl = async () => {
    throw new TypeError('fetch failed')
  }

  await assert.rejects(() => makeClient(fetchImpl).createCheckoutSession(SESSION_PARAMS), TransportError)
})

test('401 codes surface as AuthenticationError, including IP_NOT_ALLOWED', async () => {
  for (const code of ['INVALID_API_KEY', 'INVALID_SIGNATURE', 'TIMESTAMP_OUT_OF_RANGE', 'IP_NOT_ALLOWED']) {
    const { fetchImpl } = recordingFetch({ status: 401, body: { success: false, errorCode: code } })
    await assert.rejects(
      () => makeClient(fetchImpl).createCheckoutSession(SESSION_PARAMS),
      (error) => {
        assert.ok(error instanceof AuthenticationError)
        assert.equal(error.errorCode, code)
        return true
      },
    )
  }
})

test('a 422 idempotency-key reuse surfaces as ApiError with the status', async () => {
  const { fetchImpl } = recordingFetch({
    status: 422,
    body: { success: false, errorCode: 'IDEMPOTENCY_KEY_REUSED', errorMessage: 'Key reused with a different body' },
  })

  await assert.rejects(
    () => makeClient(fetchImpl).createCheckoutSession(SESSION_PARAMS),
    (error) => {
      assert.ok(error instanceof ApiError)
      assert.equal(error.httpStatus, 422)
      return true
    },
  )
})

test('the gateway { success, data } envelope is unwrapped', async () => {
  const status = { transactionId: CHECKOUT.transactionId, status: 'pending', amount: 2500, currency: 'EUR' }
  const { fetchImpl } = recordingFetch({ body: { success: true, data: status } })

  assert.deepEqual(await makeClient(fetchImpl).getStatus(CHECKOUT.transactionId), status)
})

test('the retry helper reuses the SAME idempotency key across attempts', async () => {
  let attempt = 0
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push(init)
    attempt++
    if (attempt < 3) throw new TypeError('fetch failed')
    return jsonResponse(200, { success: true, checkout: CHECKOUT })
  }

  const session = await makeClient(fetchImpl).createCheckoutSessionWithRetry(SESSION_PARAMS, {
    attempts: 3,
    baseDelayMs: 1,
  })

  assert.deepEqual(session, CHECKOUT)
  assert.equal(calls.length, 3)
  const keys = new Set(calls.map((init) => init.headers['Idempotency-Key']))
  assert.deepEqual([...keys], [SESSION_PARAMS.idempotencyKey])
})

test('a session without an idempotency key is refused before anything is sent', async () => {
  const { fetchImpl, calls } = recordingFetch({ body: { success: true, checkout: CHECKOUT } })
  const client = makeClient(fetchImpl)
  const { idempotencyKey: _omitted, ...withoutKey } = SESSION_PARAMS

  for (const params of [withoutKey, { ...withoutKey, idempotencyKey: null }, { ...withoutKey, idempotencyKey: '' }]) {
    await assert.rejects(() => client.createCheckoutSession(params), TypeError)
    await assert.rejects(() => client.createCheckoutSessionWithRetry(params, { baseDelayMs: 1 }), TypeError)
  }
  assert.equal(calls.length, 0)
})

test('the retry helper does not retry refusals', async () => {
  let attempts = 0
  const fetchImpl = async () => {
    attempts++
    return jsonResponse(200, { success: false, errorCode: 'DUPLICATE_REQUEST' })
  }

  await assert.rejects(
    () => makeClient(fetchImpl).createCheckoutSessionWithRetry(SESSION_PARAMS, { attempts: 3, baseDelayMs: 1 }),
    CheckoutRefusedError,
  )
  assert.equal(attempts, 1)
})

test('the retry helper gives up with the last TransportError', async () => {
  let attempts = 0
  const fetchImpl = async () => {
    attempts++
    throw new TypeError('fetch failed')
  }

  await assert.rejects(
    () => makeClient(fetchImpl).createCheckoutSessionWithRetry(SESSION_PARAMS, { attempts: 2, baseDelayMs: 1 }),
    TransportError,
  )
  assert.equal(attempts, 2)
})

test('amounts must be positive integers in minor units', async () => {
  const { fetchImpl, calls } = recordingFetch({ body: { success: true, checkout: CHECKOUT } })
  const client = makeClient(fetchImpl)

  for (const amount of [25.0001, 25.5, 0, -100, '2500', Number.NaN]) {
    await assert.rejects(
      () => client.createCheckoutSession({ ...SESSION_PARAMS, amount }),
      TypeError,
      `amount ${String(amount)} should be rejected`,
    )
  }
  assert.equal(calls.length, 0, 'invalid amounts must never reach the network')
})

test('credentials are prefix-checked at construction', () => {
  assert.throws(() => new DominaiteClient({ keyId: 'nope', secret: VECTOR.secret, baseUrl: BASE_URL }), TypeError)
  assert.throws(() => new DominaiteClient({ keyId: KEY_ID, secret: 'nope', baseUrl: BASE_URL }), TypeError)
})

test('a redirect is never followed, whatever the 3xx status', async () => {
  // A followed hop would carry X-Signature, X-Api-Key-Id, X-Timestamp and
  // Idempotency-Key to the host in Location, and 301/302/303 would downgrade the POST
  // to a GET on the way. Whatever that host answered would then look authentic.
  for (const status of [301, 302, 303, 307, 308]) {
    const calls = []
    const fetchImpl = async (url, init) => {
      calls.push(init)
      return new Response(JSON.stringify({ success: true, checkout: CHECKOUT }), {
        status,
        headers: { Location: 'https://attacker.example.test/sessions' },
      })
    }

    await assert.rejects(
      () => makeClient(fetchImpl).createCheckoutSession(SESSION_PARAMS),
      (error) => {
        assert.ok(error instanceof ApiError, `HTTP ${status} should be an ApiError`)
        assert.equal(error.httpStatus, status)
        assert.match(error.message, /never redirects/)
        return true
      },
    )

    assert.equal(calls.length, 1, `HTTP ${status} must not fire a second request`)
    assert.equal(calls[0].redirect, 'manual', 'fetch must be told not to follow redirects')
  }
})

test('getStatus does not follow a redirect either', async () => {
  const { fetchImpl, calls } = recordingFetch(() =>
    new Response(JSON.stringify({ status: 'succeeded' }), {
      status: 302,
      headers: { Location: 'https://attacker.example.test/status' },
    }),
  )

  await assert.rejects(() => makeClient(fetchImpl).getStatus(CHECKOUT.transactionId), ApiError)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].init.redirect, 'manual')
})

test('an opaque redirect is caught too, not misreported as a non-JSON response', async () => {
  // What a spec-compliant runtime returns for redirect: 'manual' - status 0, type
  // opaqueredirect, empty body. Node returns the real 3xx instead, so only this shape
  // exercises the second half of the guard.
  let attempts = 0
  const fetchImpl = async () => {
    attempts++
    return { status: 0, type: 'opaqueredirect', text: async () => '' }
  }

  await assert.rejects(
    () => makeClient(fetchImpl).createCheckoutSession(SESSION_PARAMS),
    (error) => {
      assert.ok(error instanceof ApiError)
      assert.match(error.message, /never redirects/)
      return true
    },
  )
  assert.equal(attempts, 1)
})

test('the retry helper does not retry a redirect', async () => {
  let attempts = 0
  const fetchImpl = async () => {
    attempts++
    return new Response(JSON.stringify({ success: true, checkout: CHECKOUT }), {
      status: 302,
      headers: { Location: 'https://attacker.example.test/sessions' },
    })
  }

  await assert.rejects(
    () => makeClient(fetchImpl).createCheckoutSessionWithRetry(SESSION_PARAMS, { attempts: 3, baseDelayMs: 1 }),
    (error) => {
      assert.ok(error instanceof ApiError)
      assert.ok(!(error instanceof TransportError))
      return true
    },
  )
  assert.equal(attempts, 1)
})

test('a non-JSON response is an ApiError, not a crash', async () => {
  const fetchImpl = async () => new Response('<html>502 Bad Gateway</html>', { status: 200 })
  await assert.rejects(() => makeClient(fetchImpl).createCheckoutSession(SESSION_PARAMS), ApiError)
})

// A6: a plaintext baseUrl puts X-Api-Key-Id, X-Timestamp and X-Signature on the wire in
// the clear, and lets anything on the path answer in the API's place.

// A13: a body read has a ceiling, so a wrong host cannot make the SDK buffer until the
// process dies.

test('an oversized response body is a TransportError, and the read stops at the cap', async () => {
  const chunk = new Uint8Array(1024 * 1024).fill(0x20) // 1MB of spaces
  let chunksPulled = 0

  const fetchImpl = async () =>
    new Response(
      new ReadableStream({
        pull(controller) {
          chunksPulled++
          controller.enqueue(chunk.slice())
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )

  const client = new DominaiteClient({ keyId: KEY_ID, secret: VECTOR.secret, baseUrl: BASE_URL, fetch: fetchImpl, maxRetries: 0 })
  await assert.rejects(
    () => client.createCheckoutSession(SESSION_PARAMS),
    (error) => {
      assert.ok(error instanceof TransportError, 'an oversized body is a TransportError')
      assert.match(error.message, /exceeded/)
      return true
    },
  )

  // The cap is 10MB. Without one this stream never ends, so finishing at all is the
  // result; the bound proves it stopped there rather than somewhere far past it.
  assert.ok(chunksPulled <= 16, `read ${chunksPulled} MB before stopping`)
})

test('a large body under the cap is still read, across chunk boundaries', async () => {
  const status = {
    transactionId: CHECKOUT.transactionId,
    status: 'succeeded',
    amount: 2500,
    currency: 'EUR',
    // Multi-byte text, sized so the UTF-8 encoding lands mid-character on a chunk split.
    note: 'зака'.repeat(50_000),
  }
  const encoded = new TextEncoder().encode(JSON.stringify(status))

  const fetchImpl = async () =>
    new Response(
      new ReadableStream({
        start(controller) {
          for (let offset = 0; offset < encoded.length; offset += 4093) {
            controller.enqueue(encoded.slice(offset, offset + 4093))
          }
          controller.close()
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )

  const result = await makeClient(fetchImpl).getStatus(CHECKOUT.transactionId)
  assert.deepEqual(result, status)
})

// A12: the limits are counted in Unicode code points, so non-Latin text is not rejected
// for being two bytes a character.

test('a 100-character Cyrillic orderReference passes validation', async () => {
  const { fetchImpl, calls } = recordingFetch({ body: { success: true, checkout: CHECKOUT } })
  const orderReference = 'зака'.repeat(25) // 100 characters, 200 bytes in UTF-8

  assert.equal([...orderReference].length, 100)
  assert.equal(Buffer.byteLength(orderReference, 'utf8'), 200)

  await makeClient(fetchImpl).createCheckoutSession({ ...SESSION_PARAMS, orderReference })
  assert.equal(calls.length, 1, 'a 100-code-point reference must reach the network')
})

test('an idempotency key is 1 to 100 visible ASCII characters', async () => {
  const { fetchImpl, calls } = recordingFetch({ body: { success: true, checkout: CHECKOUT } })
  const client = makeClient(fetchImpl)

  await client.createCheckoutSession({ ...SESSION_PARAMS, idempotencyKey: 'k'.repeat(100) })
  // Every visible ASCII character, 0x21 to 0x7E, is allowed.
  const visible = Array.from({ length: 0x7e - 0x21 + 1 }, (_, i) => String.fromCharCode(0x21 + i)).join('')
  await client.createCheckoutSession({ ...SESSION_PARAMS, idempotencyKey: visible })
  assert.equal(calls.length, 2)

  for (const idempotencyKey of ['k'.repeat(101), 'ключ', 'order 1042', 'order\t1042', 'order-1042\n', 'caf\u00e9', '\u007f']) {
    await assert.rejects(
      () => client.createCheckoutSession({ ...SESSION_PARAMS, idempotencyKey }),
      TypeError,
      JSON.stringify(idempotencyKey),
    )
    await assert.rejects(
      () => client.chargePaymentMethod(PAYMENT_METHOD_ID, { ...CHARGE_PARAMS, idempotencyKey }),
      TypeError,
      JSON.stringify(idempotencyKey),
    )
  }
  assert.equal(calls.length, 2, 'a refused key must never reach the network')

  await assert.rejects(
    () => client.createCheckoutSession({ ...SESSION_PARAMS, orderReference: 'з'.repeat(101) }),
    TypeError,
  )
  assert.equal(calls.length, 2, 'over-length fields must never reach the network')
})

test('orderReference must be a non-empty string', async () => {
  const { fetchImpl, calls } = recordingFetch({ body: { success: true, checkout: CHECKOUT } })
  const client = makeClient(fetchImpl)

  for (const orderReference of ['', 1042, {}]) {
    await assert.rejects(
      () => client.createCheckoutSession({ ...SESSION_PARAMS, orderReference }),
      TypeError,
      `orderReference ${String(orderReference)} should be rejected`,
    )
  }
  assert.equal(calls.length, 0)
})

// A11: 429 is its own error, and never an automatic retry.

test('a 429 is a RateLimitError carrying an integer Retry-After', async () => {
  const fetchImpl = async () =>
    new Response(JSON.stringify({ success: false, error: { code: 'RATE_LIMIT_EXCEEDED', statusCode: 429 } }), {
      status: 429,
      headers: { 'Content-Type': 'application/json', 'Retry-After': '30' },
    })

  await assert.rejects(
    () => makeClient(fetchImpl).createCheckoutSession(SESSION_PARAMS),
    (error) => {
      assert.ok(error instanceof RateLimitError)
      assert.ok(!(error instanceof TransportError), '429 must not look retryable')
      assert.ok(!(error instanceof ApiError))
      assert.equal(error.retryAfterSeconds, 30)
      assert.equal(error.errorCode, 'RATE_LIMIT_EXCEEDED')
      assert.match(error.message, /retryAfterSeconds/)
      return true
    },
  )
})

test('a Retry-After the SDK cannot read as seconds leaves retryAfterSeconds null', async () => {
  // The header is allowed to carry an HTTP date, and a limiter may send nothing at all.
  const headerValues = [['Retry-After', 'Wed, 20 Aug 2026 14:00:00 GMT'], ['Retry-After', '1.5'], []]

  for (const pair of headerValues) {
    const headers = { 'Content-Type': 'application/json' }
    if (pair.length === 2) headers[pair[0]] = pair[1]
    const fetchImpl = async () => new Response(JSON.stringify({ success: false }), { status: 429, headers })

    await assert.rejects(
      () => makeClient(fetchImpl).createCheckoutSession(SESSION_PARAMS),
      (error) => {
        assert.ok(error instanceof RateLimitError)
        assert.equal(error.retryAfterSeconds, null, `Retry-After ${pair[1] ?? '(absent)'}`)
        return true
      },
    )
  }
})

test('the retry helper does not retry a 429', async () => {
  let attempts = 0
  const fetchImpl = async () => {
    attempts++
    return new Response(JSON.stringify({ success: false }), {
      status: 429,
      headers: { 'Content-Type': 'application/json', 'Retry-After': '5' },
    })
  }

  await assert.rejects(
    () => makeClient(fetchImpl).createCheckoutSessionWithRetry(SESSION_PARAMS, { attempts: 3, baseDelayMs: 1 }),
    (error) => {
      assert.ok(error instanceof RateLimitError)
      assert.equal(error.retryAfterSeconds, 5)
      return true
    },
  )
  assert.equal(attempts, 1, 'retrying into a limiter that just said stop makes it worse')
})

test('getStatus surfaces a 429 as a RateLimitError too', async () => {
  const fetchImpl = async () =>
    new Response(JSON.stringify({ success: false }), {
      status: 429,
      headers: { 'Content-Type': 'application/json', 'Retry-After': '12' },
    })

  await assert.rejects(
    () => makeClient(fetchImpl).getStatus(CHECKOUT.transactionId),
    (error) => {
      assert.ok(error instanceof RateLimitError)
      assert.equal(error.retryAfterSeconds, 12)
      return true
    },
  )
})

test('a plaintext baseUrl is refused at construction', () => {
  const rejected = [
    'http://api.dominaite.com/payments',
    'http://dev.example.test/payments',
    'http://192.168.1.10:8080/payments',
    'http://localhost.evil.example.test/payments', // not loopback, just spelled like it
    'ftp://api.dominaite.com/payments',
    'api.dominaite.com/payments', // no scheme at all
    '',
  ]

  for (const baseUrl of rejected) {
    assert.throws(
      () => new DominaiteClient({ keyId: KEY_ID, secret: VECTOR.secret, baseUrl }),
      TypeError,
      `baseUrl should be rejected: ${baseUrl}`,
    )
  }
})

test('https and loopback http are accepted', () => {
  const accepted = [
    'https://api.dominaite.com/payments',
    'https://dev.example.test/payments',
    'http://localhost:5000/payments',
    'http://127.0.0.1:5000/payments',
    'http://[::1]:5000/payments',
  ]

  for (const baseUrl of accepted) {
    assert.doesNotThrow(
      () => new DominaiteClient({ keyId: KEY_ID, secret: VECTOR.secret, baseUrl }),
      `baseUrl should be accepted: ${baseUrl}`,
    )
  }
})

test('trailing slashes on baseUrl are stripped', async () => {
  const { fetchImpl, calls } = recordingFetch({ body: { success: true, checkout: CHECKOUT } })
  const client = new DominaiteClient({
    keyId: KEY_ID,
    secret: VECTOR.secret,
    baseUrl: `${BASE_URL}///`,
    fetch: fetchImpl,
  })

  await client.createCheckoutSession(SESSION_PARAMS)
  assert.equal(calls[0].url, `${BASE_URL}${DominaiteClient.SESSIONS_PATH}`)
})

// Stored payment methods: saveCard on a session, storedPaymentMethod on its status, then
// off-session charges and revocation against /merchant-api/payment-methods/{id}.

const CHARGE_PARAMS = {
  amount: 2500,
  currency: 'EUR',
  orderReference: 'order-1043',
  idempotencyKey: CHARGE_VECTOR.idempotencyKey,
}

// The wire form of a placed charge: success=true, the charge under data, and no
// declineClass/declineCode/agreementId keys at all (the gateway omits nulls). sequence is
// an integer, so it is always there.
const CHARGE = {
  chargeId: 'ch_33333333333343338333333333333333',
  status: 'succeeded',
  transactionId: '33333333-3333-4333-8333-333333333333',
  sequence: 1,
}
const CHARGE_RESULT = { ...CHARGE, declineClass: null, declineCode: null, agreementId: null }
const placed = (charge = CHARGE) => ({ status: 201, body: { success: true, data: charge } })

test('skipPayerFields goes on the wire in order, and is absent when not set', async () => {
  const skip = ['phone', 'state', 'firstName']
  const sent = recordingFetch({ body: { success: true, checkout: CHECKOUT } })
  await makeClient(sent.fetchImpl).createCheckoutSession({ ...SESSION_PARAMS, skipPayerFields: skip })
  assert.deepEqual(JSON.parse(sent.calls[0].init.body).skipPayerFields, skip)

  const plain = recordingFetch({ body: { success: true, checkout: CHECKOUT } })
  await makeClient(plain.fetchImpl).createCheckoutSession({ ...SESSION_PARAMS })
  assert.equal('skipPayerFields' in JSON.parse(plain.calls[0].init.body), false)
})

test('saveCard is sent in the session body and nowhere else', async () => {
  const { fetchImpl, calls } = recordingFetch({ body: { success: true, checkout: CHECKOUT } })
  await makeClient(fetchImpl).createCheckoutSession({ ...SESSION_PARAMS, saveCard: true })

  const { init } = calls[0]
  assert.equal(JSON.parse(init.body).saveCard, true)
  assert.equal(init.headers['X-Signature'], signRequest({
    secret: VECTOR.secret,
    timestamp: init.headers['X-Timestamp'],
    method: 'POST',
    path: DominaiteClient.SESSIONS_PATH,
    idempotencyKey: VECTOR.idempotencyKey,
    body: init.body,
  }))
})

test('integration is sent in the signed session body when set', async () => {
  for (const integration of ['widget', 'fields']) {
    const { fetchImpl, calls } = recordingFetch({ body: { success: true, checkout: CHECKOUT } })
    await makeClient(fetchImpl).createCheckoutSession({ ...SESSION_PARAMS, integration })

    const { init } = calls[0]
    assert.equal(JSON.parse(init.body).integration, integration)
    assert.equal(init.headers['X-Signature'], signRequest({
      secret: VECTOR.secret,
      timestamp: init.headers['X-Timestamp'],
      method: 'POST',
      path: DominaiteClient.SESSIONS_PATH,
      idempotencyKey: VECTOR.idempotencyKey,
      body: init.body,
    }))
  }
})

test('integration is left out of the session body when not set', async () => {
  const { fetchImpl, calls } = recordingFetch({ body: { success: true, checkout: CHECKOUT } })
  await makeClient(fetchImpl).createCheckoutSession({ ...SESSION_PARAMS })
  assert.equal('integration' in JSON.parse(calls[0].init.body), false)

  const { fetchImpl: fetchUndefined, calls: undefinedCalls } = recordingFetch({
    body: { success: true, checkout: CHECKOUT },
  })
  await makeClient(fetchUndefined).createCheckoutSession({ ...SESSION_PARAMS, integration: undefined })
  assert.equal('integration' in JSON.parse(undefinedCalls[0].init.body), false)
})

test('getStatus passes the stored payment method through and leaves paymentMethod the string it is', async () => {
  const storedPaymentMethod = {
    id: PAYMENT_METHOD_ID, brand: 'visa', last4: '4242', expiryMonth: 12, expiryYear: 2029, status: 'active',
  }
  const { fetchImpl } = recordingFetch({
    body: {
      success: true,
      data: {
        transactionId: CHECKOUT.transactionId, status: 'succeeded', amount: 2500, currency: 'EUR',
        paymentMethod: 'card', walletType: null, storedPaymentMethod,
      },
    },
  })

  const status = await makeClient(fetchImpl).getStatus(CHECKOUT.transactionId)
  // retiredReason is absent on the wire for a card the platform has not retired: read as null.
  assert.deepEqual(status.storedPaymentMethod, { ...storedPaymentMethod, retiredReason: null })
  // The gateway's own paymentMethod is a category string, not the card; it must not be
  // mistaken for, or clobbered by, the card on file.
  assert.equal(status.paymentMethod, 'card')
})

test('getStatus passes a wallet this SDK does not know yet through as a valid walletType', async () => {
  const data = {
    transactionId: CHECKOUT.transactionId, status: 'succeeded', amount: 2500, currency: 'EUR',
    paymentMethod: 'wallet', walletType: 'paypal_wallet',
  }
  const { fetchImpl } = recordingFetch({ body: { success: true, data } })

  const status = await makeClient(fetchImpl).getStatus(CHECKOUT.transactionId)
  assert.deepEqual(status, data)
  assert.equal(WALLET_TYPES.includes(status.walletType), false)
})

test('getStatus normalises an unreported brand and expiry to null, and adds no key when there is no card', async () => {
  const bare = { transactionId: CHECKOUT.transactionId, status: 'pending', amount: 2500, currency: 'EUR' }
  const { fetchImpl } = recordingFetch({ body: { success: true, data: bare } })
  assert.deepEqual(await makeClient(fetchImpl).getStatus(CHECKOUT.transactionId), bare)

  const unreported = recordingFetch({
    body: { success: true, data: { ...bare, status: 'succeeded', storedPaymentMethod: { id: PAYMENT_METHOD_ID, status: 'active' } } },
  })
  const status = await makeClient(unreported.fetchImpl).getStatus(CHECKOUT.transactionId)
  assert.deepEqual(status.storedPaymentMethod, {
    id: PAYMENT_METHOD_ID, brand: null, last4: null, expiryMonth: null, expiryYear: null, status: 'active',
    retiredReason: null,
  })
})

test('chargePaymentMethod signs the charge vector byte-for-byte', async () => {
  const { fetchImpl, calls } = recordingFetch(placed())
  const charge = await makeClient(fetchImpl).chargePaymentMethod(PAYMENT_METHOD_ID, CHARGE_PARAMS)

  assert.deepEqual(charge, CHARGE_RESULT)
  const { url, init } = calls[0]
  assert.equal(url, `${BASE_URL}${CHARGE_VECTOR.path}`)
  assert.equal(init.method, 'POST')
  assert.equal(init.body, CHARGE_VECTOR.body)
  assert.equal(init.headers['Idempotency-Key'], CHARGE_VECTOR.idempotencyKey)
  assert.ok(!init.body.includes('idempotencyKey'), 'idempotencyKey must not leak into the body')

  // Pin the exact vector: with the vector's timestamp the header is the vector signature.
  assert.equal(init.headers['X-Signature'], signRequest({ ...CHARGE_VECTOR, timestamp: init.headers['X-Timestamp'] }))
  assert.equal(signRequest({ ...CHARGE_VECTOR, timestamp: CHARGE_VECTOR.timestamp }), CHARGE_VECTOR.signature)
})

test('a charge without an idempotency key is refused before anything is sent', async () => {
  const { fetchImpl, calls } = recordingFetch(placed())
  const client = makeClient(fetchImpl)
  const { idempotencyKey: _omitted, ...withoutKey } = CHARGE_PARAMS

  for (const params of [withoutKey, { ...withoutKey, idempotencyKey: null }, { ...withoutKey, idempotencyKey: '' }]) {
    await assert.rejects(() => client.chargePaymentMethod(PAYMENT_METHOD_ID, params), TypeError)
  }
  assert.equal(calls.length, 0)
})

test('chargePaymentMethod sends description in the body', async () => {
  const { fetchImpl, calls } = recordingFetch(placed())
  await makeClient(fetchImpl).chargePaymentMethod(PAYMENT_METHOD_ID, { ...CHARGE_PARAMS, description: 'Monthly plan' })

  const { init } = calls[0]
  assert.deepEqual(JSON.parse(init.body), {
    amount: 2500, currency: 'EUR', orderReference: 'order-1043', description: 'Monthly plan',
  })
})

test('chargePaymentMethod sends agreementId and any field it does not model, as given', async () => {
  const { fetchImpl, calls } = recordingFetch(placed())
  const extra = { agreementId: 'agr_0123456789abcdef0123456789abcdef', futureField: { kept: true } }
  await makeClient(fetchImpl).chargePaymentMethod(PAYMENT_METHOD_ID, { ...CHARGE_PARAMS, ...extra })

  const { init } = calls[0]
  const { idempotencyKey: _header, ...body } = { ...CHARGE_PARAMS, ...extra }
  assert.equal(init.body, JSON.stringify(body))
  assert.equal(init.headers['Idempotency-Key'], CHARGE_PARAMS.idempotencyKey)
  assert.equal(
    init.headers['X-Signature'],
    signRequest({ ...CHARGE_VECTOR, timestamp: init.headers['X-Timestamp'], body: init.body }),
  )
})

test('a charge under an agreement answers its agreementId and sequence', async () => {
  const underAgreement = { ...CHARGE, agreementId: 'agr_0123456789abcdef0123456789abcdef', sequence: 4 }
  const { fetchImpl } = recordingFetch(placed(underAgreement))

  const charge = await makeClient(fetchImpl).chargePaymentMethod(PAYMENT_METHOD_ID, {
    ...CHARGE_PARAMS,
    agreementId: underAgreement.agreementId,
  })

  assert.equal(charge.agreementId, underAgreement.agreementId)
  assert.equal(charge.sequence, 4)
})

test('a charge from a gateway that sends no sequence reads it as 0', async () => {
  const { sequence: _absent, ...older } = CHARGE
  const { fetchImpl } = recordingFetch(placed(older))

  const charge = await makeClient(fetchImpl).chargePaymentMethod(PAYMENT_METHOD_ID, CHARGE_PARAMS)
  assert.equal(charge.sequence, 0)
  assert.equal(charge.agreementId, null)
})

test('a 402 decline is a result with a decline class, not an exception', async () => {
  const declined = { ...CHARGE, status: 'failed', declineClass: 'soft_funds', declineCode: '51' }
  const { fetchImpl } = recordingFetch({
    status: 402,
    body: {
      success: false,
      data: declined,
      error: { code: 'CHARGE_DECLINED', message: 'The payment provider declined the charge.', statusCode: 402 },
    },
  })

  const charge = await makeClient(fetchImpl).chargePaymentMethod(PAYMENT_METHOD_ID, CHARGE_PARAMS)
  assert.deepEqual(charge, { ...declined, agreementId: null })
  assert.equal(charge.status, 'failed')
  assert.equal(charge.declineClass, 'soft_funds')
  assert.equal(charge.declineCode, '51')
})

test('a 200 durable replay of a placed charge is a result too', async () => {
  const { fetchImpl } = recordingFetch({ status: 200, body: { success: true, data: { ...CHARGE, status: 'pending' } } })
  const charge = await makeClient(fetchImpl).chargePaymentMethod(PAYMENT_METHOD_ID, CHARGE_PARAMS)
  assert.equal(charge.status, 'pending')
  assert.equal(charge.chargeId, CHARGE.chargeId)
})

test('a charge the gateway answers with a code is a ChargeError keeping code, status and data', async () => {
  const unknown = { ...CHARGE, status: 'pending', sequence: 0 }
  const { fetchImpl } = recordingFetch({
    status: 502,
    body: {
      success: false,
      data: unknown,
      error: { code: 'CHARGE_OUTCOME_UNKNOWN', message: 'The payment provider gave no verdict.', statusCode: 502 },
    },
  })

  await assert.rejects(
    makeClient(fetchImpl).chargePaymentMethod(PAYMENT_METHOD_ID, CHARGE_PARAMS),
    (error) => {
      assert.ok(error instanceof ChargeError)
      assert.ok(!(error instanceof TransportError), 'a 502 with a code must not look retryable')
      assert.equal(error.httpStatus, 502)
      assert.equal(error.errorCode, 'CHARGE_OUTCOME_UNKNOWN')
      assert.equal(error.message, 'The payment provider gave no verdict.')
      assert.deepEqual(error.charge, { ...unknown, declineClass: null, declineCode: null, agreementId: null })
      assert.equal(error.transactionId, CHARGE.transactionId)
      return true
    },
  )
})

test('a charge refused without a row is a ChargeError with no charge attached', async () => {
  for (const [status, code] of [[409, 'PAYMENT_METHOD_NOT_ACTIVE'], [409, 'DUPLICATE_REQUEST'], [422, 'IDEMPOTENCY_KEY_REUSED'], [503, 'PAYMENT_METHOD_CHARGES_DISABLED'], [503, 'PAYMENT_PROCESSING_UNAVAILABLE'], [502, 'CHARGE_FAILED']]) {
    const { fetchImpl } = recordingFetch({ status, body: { success: false, error: { code, message: 'refused', statusCode: status } } })
    await assert.rejects(
      makeClient(fetchImpl).chargePaymentMethod(PAYMENT_METHOD_ID, CHARGE_PARAMS),
      (error) => error instanceof ChargeError
        && error.httpStatus === status
        && error.errorCode === code
        && error.charge === undefined
        && error.transactionId === undefined,
      `${status} ${code}`,
    )
  }
})

test('a 5xx without a code on the charge route is still a TransportError', async () => {
  // A proxy or a crash answering instead of the gateway: nothing to branch on, so the
  // generic rule stands and the caller retries with the same key.
  const { fetchImpl } = recordingFetch({ status: 503, body: { success: false } })
  await assert.rejects(makeClient(fetchImpl).chargePaymentMethod(PAYMENT_METHOD_ID, CHARGE_PARAMS), TransportError)
})

test('a coded charge 404 is a ChargeError, still caught as an ApiError', async () => {
  for (const code of ['PAYMENT_METHOD_NOT_FOUND', 'AGREEMENT_NOT_FOUND']) {
    const { fetchImpl } = recordingFetch({ status: 404, body: { success: false, error: { code, message: 'Not found.' } } })

    await assert.rejects(
      makeClient(fetchImpl).chargePaymentMethod(PAYMENT_METHOD_ID, CHARGE_PARAMS),
      (error) => error instanceof ChargeError && error instanceof ApiError && error.httpStatus === 404 && error.errorCode === code,
      code,
    )
  }
})

test('a charge 404 without a code stays the generic ApiError', async () => {
  const { fetchImpl } = recordingFetch({ status: 404, body: { success: false } })

  await assert.rejects(
    makeClient(fetchImpl).chargePaymentMethod(PAYMENT_METHOD_ID, CHARGE_PARAMS),
    (error) => error instanceof ApiError && !(error instanceof ChargeError) && error.httpStatus === 404,
  )
})

test('a generic 5xx code on charge and revoke is a TransportError that keeps the code', async () => {
  for (const [status, code] of [[500, 'INTERNAL_ERROR'], [503, 'SERVICE_UNAVAILABLE'], [503, 'MERCHANT_API_UNAVAILABLE']]) {
    const body = { success: false, error: { code, message: 'An unexpected error occurred', statusCode: status } }
    await assert.rejects(
      makeClient(recordingFetch({ status, body }).fetchImpl).chargePaymentMethod(PAYMENT_METHOD_ID, CHARGE_PARAMS),
      (error) => error instanceof TransportError && !(error instanceof ChargeError) && error.httpStatus === status && error.errorCode === code,
      `charge ${status} ${code}`,
    )
  }
  for (const [status, code] of [[500, 'INTERNAL_ERROR'], [503, 'SERVICE_UNAVAILABLE']]) {
    const body = { success: false, error: { code, message: 'An unexpected error occurred', statusCode: status } }
    await assert.rejects(
      makeClient(recordingFetch({ status, body }).fetchImpl).revokePaymentMethod(PAYMENT_METHOD_ID),
      (error) => error instanceof TransportError && !(error instanceof RevokeError) && error.httpStatus === status && error.errorCode === code,
      `revoke ${status} ${code}`,
    )
  }
})

test('a storefront mismatch refused at HTTP 200 on a checkout replay is a StorefrontError', async () => {
  const refusal = {
    success: true,
    data: { success: false, errorCode: 'STOREFRONT_MISMATCH', errorMessage: 'This key is bound to another storefront.' },
  }
  await assert.rejects(
    makeClient(recordingFetch({ status: 200, body: refusal }).fetchImpl).createCheckoutSession(SESSION_PARAMS),
    (error) => error instanceof StorefrontError
      && !(error instanceof CheckoutRefusedError)
      && error.errorCode === ErrorCodes.STOREFRONT_MISMATCH
      && error.httpStatus === 200
      && error.message === 'This key is bound to another storefront.',
  )
})

test('an uppercase pm_ id is signed and sent in the lowercase form the API signs', async () => {
  const upper = PAYMENT_METHOD_ID.replace(/^pm_/, 'PM_').toUpperCase()
  const { fetchImpl, calls } = recordingFetch(placed())
  await makeClient(fetchImpl).chargePaymentMethod(upper, CHARGE_PARAMS)
  const path = `/merchant-api/payment-methods/${PAYMENT_METHOD_ID}/charges`
  assert.equal(calls[0].url, BASE_URL + path)
  const headers = calls[0].init.headers
  assert.equal(
    headers['X-Signature'],
    signRequest({
      secret: VECTOR.secret,
      timestamp: headers['X-Timestamp'],
      method: 'POST',
      path,
      idempotencyKey: CHARGE_PARAMS.idempotencyKey,
      body: calls[0].init.body,
    }),
  )
})

test('a 2xx without a charge body is an ApiError, not a half-built charge', async () => {
  const { fetchImpl } = recordingFetch({ status: 201, body: { success: true } })
  await assert.rejects(
    makeClient(fetchImpl).chargePaymentMethod(PAYMENT_METHOD_ID, CHARGE_PARAMS),
    (error) => error instanceof ApiError && error.httpStatus === 201,
  )
})

test('chargePaymentMethod validates money params like a session does', async () => {
  const client = makeClient(recordingFetch(placed()).fetchImpl)
  await assert.rejects(client.chargePaymentMethod(PAYMENT_METHOD_ID, { ...CHARGE_PARAMS, amount: 25.5 }), TypeError)
  await assert.rejects(client.chargePaymentMethod(PAYMENT_METHOD_ID, { ...CHARGE_PARAMS, amount: 0 }), TypeError)
  await assert.rejects(client.chargePaymentMethod(PAYMENT_METHOD_ID, { ...CHARGE_PARAMS, orderReference: '' }), TypeError)
  await assert.rejects(client.chargePaymentMethod(PAYMENT_METHOD_ID, { ...CHARGE_PARAMS, description: 7 }), TypeError)
})

test('a payment method id that would not stay one path segment is refused before signing', async () => {
  const { fetchImpl, calls } = recordingFetch(placed())
  const client = makeClient(fetchImpl)
  for (const bad of ['', ' ', 'pm_1/charges', 'pm_1?x=1', 'pm_1#f', 'pm 1', 'pm_1%2F', 'p'.repeat(101)]) {
    await assert.rejects(client.chargePaymentMethod(bad, CHARGE_PARAMS), TypeError, `accepted ${JSON.stringify(bad)}`)
    await assert.rejects(client.revokePaymentMethod(bad), TypeError, `accepted ${JSON.stringify(bad)}`)
  }
  assert.equal(calls.length, 0)
})

test('revokePaymentMethod signs the revoke vector: DELETE, empty key, empty body, resolves on 204', async () => {
  const { fetchImpl, calls } = recordingFetch(() => new Response(null, { status: 204 }))
  const result = await makeClient(fetchImpl).revokePaymentMethod(PAYMENT_METHOD_ID)

  assert.equal(result, undefined)
  const { url, init } = calls[0]
  assert.equal(url, `${BASE_URL}${REVOKE_VECTOR.path}`)
  assert.equal(init.method, 'DELETE')
  assert.equal(init.body, undefined)
  assert.equal('Idempotency-Key' in init.headers, false)
  assert.equal(init.headers['X-Signature'], signRequest({ ...REVOKE_VECTOR, timestamp: init.headers['X-Timestamp'] }))
  assert.equal(signRequest(REVOKE_VECTOR), REVOKE_VECTOR.signature)
})

test('revokePaymentMethod surfaces a 404 as an ApiError and a coded 502/503 as a RevokeError', async () => {
  const notFound = recordingFetch({ status: 404, body: { success: false, error: { code: 'VALIDATION_ERROR', message: 'Validation failed', statusCode: 404 } } })
  await assert.rejects(
    makeClient(notFound.fetchImpl).revokePaymentMethod(PAYMENT_METHOD_ID),
    (error) => error instanceof ApiError && !(error instanceof RevokeError) && error.httpStatus === 404,
  )

  for (const [status, code] of [[503, 'MERCHANT_API_UNAVAILABLE'], [502, 'UPSTREAM_CONTRACT_ERROR']]) {
    const refused = recordingFetch({ status, body: { success: false, error: { code, message: 'nothing changed', statusCode: status } } })
    await assert.rejects(
      makeClient(refused.fetchImpl).revokePaymentMethod(PAYMENT_METHOD_ID),
      (error) => error instanceof RevokeError
        && !(error instanceof TransportError)
        && error.httpStatus === status
        && error.errorCode === code
        && error.message === 'nothing changed',
      `${status} ${code}`,
    )
  }

  // No code to branch on (a proxy answering instead of the gateway): the generic rule stands.
  const down = recordingFetch({ status: 503, body: { success: false } })
  await assert.rejects(makeClient(down.fetchImpl).revokePaymentMethod(PAYMENT_METHOD_ID), TransportError)
})

test('revokePaymentMethod resolves on a 204 for an already revoked method too', async () => {
  const { fetchImpl, calls } = recordingFetch(() => new Response(null, { status: 204 }))
  const client = makeClient(fetchImpl)
  await client.revokePaymentMethod(PAYMENT_METHOD_ID)
  await client.revokePaymentMethod(PAYMENT_METHOD_ID)
  assert.equal(calls.length, 2)
})

// Storefront refusals: the website a session or charge would be attributed to is not
// whitelisted, inactive, or not the one the key is bound to. A config problem, never retried.

const STOREFRONT_REFUSALS = [
  { code: 'STOREFRONT_NOT_WHITELISTED', status: 409 },
  { code: 'STOREFRONT_INACTIVE', status: 409 },
  { code: 'STOREFRONT_MISMATCH', status: 400 },
]

test('a 409 STOREFRONT_NOT_WHITELISTED is a StorefrontError the caller can match on its code', async () => {
  const { fetchImpl } = recordingFetch({
    status: 409,
    body: {
      success: false,
      error: {
        code: 'STOREFRONT_NOT_WHITELISTED',
        message: "This storefront's domain is not yet whitelisted with the payment provider",
      },
    },
  })

  await assert.rejects(
    () => makeClient(fetchImpl).createCheckoutSession(SESSION_PARAMS),
    (error) => {
      assert.ok(error instanceof StorefrontError)
      assert.ok(error instanceof ApiError, 'an existing ApiError branch must still catch it')
      assert.ok(!(error instanceof CheckoutRefusedError))
      assert.ok(!(error instanceof TransportError))
      assert.equal(error.httpStatus, 409)
      assert.equal(error.errorCode, ErrorCodes.STOREFRONT_NOT_WHITELISTED)
      assert.equal(error.message, "This storefront's domain is not yet whitelisted with the payment provider")
      return true
    },
  )
})

test('every storefront code is a StorefrontError on sessions, in both wire forms', async () => {
  for (const { code, status } of STOREFRONT_REFUSALS) {
    for (const body of [{ success: false, error: { code, message: 'refused' } }, { errorCode: code, errorMessage: 'refused' }]) {
      const { fetchImpl } = recordingFetch({ status, body })
      await assert.rejects(
        () => makeClient(fetchImpl).createCheckoutSession(SESSION_PARAMS),
        (error) => {
          assert.ok(error instanceof StorefrontError, `${code} must be a StorefrontError`)
          assert.equal(error.httpStatus, status)
          assert.equal(error.errorCode, code)
          return true
        },
      )
    }
  }
  assert.deepEqual([...STOREFRONT_ERROR_CODES].sort(), STOREFRONT_REFUSALS.map((entry) => entry.code).sort())
})

test('the retry helper does not retry a storefront refusal', async () => {
  let attempts = 0
  const fetchImpl = async () => {
    attempts++
    return jsonResponse(409, { success: false, error: { code: 'STOREFRONT_NOT_WHITELISTED', message: 'refused' } })
  }

  await assert.rejects(
    () => makeClient(fetchImpl).createCheckoutSessionWithRetry(SESSION_PARAMS, { attempts: 3, baseDelayMs: 1 }),
    StorefrontError,
  )
  assert.equal(attempts, 1)
})

test('a storefront refusal on a charge is a StorefrontError, not a ChargeError', async () => {
  const { fetchImpl } = recordingFetch({
    status: 409,
    body: { success: false, error: { code: 'STOREFRONT_INACTIVE', message: 'This storefront is inactive' } },
  })

  await assert.rejects(
    () => makeClient(fetchImpl).chargePaymentMethod(PAYMENT_METHOD_ID, CHARGE_PARAMS),
    (error) => {
      assert.ok(error instanceof StorefrontError)
      assert.ok(!(error instanceof ChargeError))
      assert.equal(error.errorCode, ErrorCodes.STOREFRONT_INACTIVE)
      return true
    },
  )
})

test('ErrorCodes names each code as itself and cannot be changed at runtime', () => {
  for (const [name, value] of Object.entries(ErrorCodes)) {
    assert.equal(value, name)
  }
  // These names shipped first and stay; error-codes.test.mjs pins the rest to the contract.
  const shipped = [
    'ALREADY_PROCESSED',
    'CHARGE_DECLINE_RATE_EXCEEDED',
    'CHARGE_VELOCITY_EXCEEDED',
    'DUPLICATE_REQUEST',
    'IDEMPOTENCY_KEY_REUSED',
    'INSUFFICIENT_SCOPE',
    'PAYMENT_NOT_FOUND',
    'PAYMENT_NOT_REFUNDABLE',
    'PAYMENT_PROCESSING_UNAVAILABLE',
    'PRIOR_ATTEMPT_FAILED',
    'RATE_LIMIT_EXCEEDED',
    'REFUND_AMOUNT_EXCEEDED',
    'REFUND_FAILED',
    'REFUND_NOT_FOUND',
    'STOREFRONT_INACTIVE',
    'STOREFRONT_MISMATCH',
    'STOREFRONT_NOT_WHITELISTED',
    'VERIFY_ONLY_NOT_ENABLED',
  ]
  for (const name of shipped) {
    assert.equal(ErrorCodes[name], name)
  }
  assert.ok(Object.isFrozen(ErrorCodes))
  // The replay and availability constants are the refusal codes a session actually raises.
  for (const code of ['ALREADY_PROCESSED', 'PRIOR_ATTEMPT_FAILED', 'DUPLICATE_REQUEST', 'PAYMENT_PROCESSING_UNAVAILABLE', 'IDEMPOTENCY_KEY_REUSED']) {
    assert.ok(SESSION_REFUSAL_ERROR_CODES.includes(ErrorCodes[code]))
  }
})

test('the retry helper retries a 503 carrying PAYMENT_PROCESSING_UNAVAILABLE with the SAME key', async () => {
  // A 503 is the gateway being unavailable whatever code it carries; the code must not
  // turn it into a refusal the helper gives up on.
  for (const unavailable of [
    { success: false, error: { code: 'PAYMENT_PROCESSING_UNAVAILABLE', message: 'Card payments are unavailable' } },
    { success: false, errorCode: 'PAYMENT_PROCESSING_UNAVAILABLE', errorMessage: 'Card payments are unavailable' },
  ]) {
    const calls = []
    const fetchImpl = async (url, init) => {
      calls.push(init)
      return calls.length < 3 ? jsonResponse(503, unavailable) : jsonResponse(200, { success: true, checkout: CHECKOUT })
    }

    const session = await makeClient(fetchImpl).createCheckoutSessionWithRetry(SESSION_PARAMS, {
      attempts: 3,
      baseDelayMs: 1,
    })

    assert.deepEqual(session, CHECKOUT)
    assert.equal(calls.length, 3)
    assert.deepEqual([...new Set(calls.map((init) => init.headers['Idempotency-Key']))], [SESSION_PARAMS.idempotencyKey])
  }
})

test('the retry helper retries a 200 PAYMENT_PROCESSING_UNAVAILABLE refusal with the SAME key', async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push(init)
    return calls.length < 3
      ? jsonResponse(200, { success: false, errorCode: 'PAYMENT_PROCESSING_UNAVAILABLE', errorMessage: 'Card payments are unavailable' })
      : jsonResponse(200, { success: true, checkout: CHECKOUT })
  }

  const session = await makeClient(fetchImpl).createCheckoutSessionWithRetry(SESSION_PARAMS, {
    attempts: 3,
    baseDelayMs: 1,
  })

  assert.deepEqual(session, CHECKOUT)
  assert.equal(calls.length, 3)
  assert.deepEqual([...new Set(calls.map((init) => init.headers['Idempotency-Key']))], [SESSION_PARAMS.idempotencyKey])
})

test('when the attempts run out, the last PAYMENT_PROCESSING_UNAVAILABLE refusal comes back as it arrived', async () => {
  let attempts = 0
  const fetchImpl = async () => {
    attempts++
    return jsonResponse(200, { success: false, errorCode: 'PAYMENT_PROCESSING_UNAVAILABLE' })
  }

  await assert.rejects(
    () => makeClient(fetchImpl).createCheckoutSessionWithRetry(SESSION_PARAMS, { attempts: 2, baseDelayMs: 1 }),
    (error) => {
      assert.ok(error instanceof CheckoutRefusedError)
      assert.equal(error.errorCode, 'PAYMENT_PROCESSING_UNAVAILABLE')
      return true
    },
  )
  assert.equal(attempts, 2)
})

test('a clean replay after a lost response resolves with the ORIGINAL session', async () => {
  // First attempt reaches the gateway but the response is lost; the retry under the same key
  // is a clean replay of a still-open session, which the gateway answers with that session.
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push(init)
    if (calls.length === 1) throw new TypeError('fetch failed')
    return jsonResponse(200, { success: true, checkout: CHECKOUT })
  }

  const session = await makeClient(fetchImpl).createCheckoutSessionWithRetry(SESSION_PARAMS, {
    attempts: 2,
    baseDelayMs: 1,
  })

  assert.equal(session.transactionId, CHECKOUT.transactionId)
  assert.equal(session.cashierKey, CHECKOUT.cashierKey)
  assert.equal(session.cashierToken, CHECKOUT.cashierToken)
  assert.equal(calls[0].headers['Idempotency-Key'], calls[1].headers['Idempotency-Key'])
  assert.equal(calls[0].body, calls[1].body, 'a replay is only clean with the same body')
})

test('getIntegrationContract reads the public contract path and answers its data as given', async () => {
  const wire = JSON.parse(readFileSync(new URL('./merchant-api-wire-contract.json', import.meta.url), 'utf8'))
  const { fetchImpl, calls } = recordingFetch({ body: { success: true, data: wire, metadata: {} } })

  const contract = await makeClient(fetchImpl).getIntegrationContract()

  const { url, init } = calls[0]
  assert.equal(url, BASE_URL + '/merchant-api/integration/contract')
  assert.equal(init.method, 'GET')
  assert.equal(init.body, undefined)
  assert.equal(init.headers['Idempotency-Key'], undefined)
  assert.deepEqual(contract, wire)
  assert.equal(contract.version, wire.version)
})

test('getIntegrationContract rejects an answer without a contract body as an ApiError', async () => {
  const { fetchImpl } = recordingFetch({ body: { success: true } })

  await assert.rejects(() => makeClient(fetchImpl).getIntegrationContract(), ApiError)
})
