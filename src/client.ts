import {
  ApiError,
  AuthenticationError,
  CHARGE_ERROR_CODES,
  ChargeError,
  CheckoutRefusedError,
  DominaiteError,
  RateLimitError,
  REFUND_ERROR_CODES,
  RefundError,
  type RefundErrorCode,
  REVOKE_ERROR_CODES,
  RevokeError,
  STOREFRONT_ERROR_CODES,
  StorefrontError,
  type StorefrontErrorCode,
  TERMINAL_PAYMENT_ERROR_CODES,
  TerminalPaymentError,
  type TerminalPaymentErrorCode,
  TransportError,
  withRequestId,
} from './errors.js'
import { countCodePoints, MAX_FIELD_CODE_POINTS, normalizeIdempotencyKey } from './idempotency.js'
import { signRequest } from './signing.js'
import { TERMINAL_PAYMENT_FINAL_STATUSES } from './types.js'
import type {
  Agreement,
  ChargePaymentMethodParams,
  CheckoutSession,
  CheckoutStatus,
  CreateAgreementParams,
  CreateCheckoutSessionParams,
  CreatedWebhookEndpoint,
  CreatePlanParams,
  CreateRefundParams,
  CreateTerminalPaymentParams,
  CreateWebhookEndpointParams,
  DominaiteClientOptions,
  GetTerminalPaymentOptions,
  IntegrationContract,
  ListTransactionsParams,
  PaymentMethodCharge,
  Ping,
  Plan,
  Refund,
  RefundList,
  RetryOptions,
  StoredPaymentMethod,
  TerminalPayment,
  Transaction,
  TransactionPage,
  UpdatePlanParams,
  WaitForTerminalPaymentOptions,
  WebhookEndpoint,
} from './types.js'

/** The sandbox merchant API. Pass it as `baseUrl` while you integrate. */
export const SANDBOX_BASE_URL = 'https://api.staging.dominaite.com/payments'
/** The production merchant API. Pass it as `baseUrl` to take live payments. */
export const PRODUCTION_BASE_URL = 'https://api.dominaite.com/payments'
const BASE_URL_REQUIRED =
  `baseUrl is required. Use ${SANDBOX_BASE_URL} for the sandbox or ${PRODUCTION_BASE_URL} for production.`
const SESSIONS_PATH = '/merchant-api/checkout/sessions'
const PAYMENT_METHODS_PATH = '/merchant-api/payment-methods'
const PAYMENTS_PATH = '/merchant-api/payments'
const PING_PATH = '/merchant-api/ping'
const INTEGRATION_CONTRACT_PATH = '/merchant-api/integration/contract'
const PLANS_PATH = '/merchant-api/plans'
const AGREEMENTS_PATH = '/merchant-api/agreements'
const WEBHOOKS_PATH = '/merchant-api/webhooks'
const TRANSACTIONS_PATH = '/merchant-api/transactions'
const TERMINAL_PAYMENTS_PATH = '/merchant-api/terminal-payments'
/** The longest hold the read accepts: waitSeconds above this is a validation error. */
const TERMINAL_PAYMENT_MAX_WAIT_SECONDS = 25
/** A long poll gets this much time on top of its wait, so the default timeout never cuts it. */
const LONG_POLL_MARGIN_MS = 10_000
/** The default overall limit of waitForTerminalPayment: 90 s to claim, 300 s for the result, and a margin. */
const DEFAULT_TERMINAL_PAYMENT_WAIT_MS = 400_000
/** A poll that came back sooner than this without a final status is followed by a short pause. */
const TERMINAL_PAYMENT_MIN_POLL_MS = 1_000
const TERMINAL_PAYMENT_TID_MAX_CODE_POINTS = 50
const TERMINAL_PAYMENT_REFERENCE_MAX_CODE_POINTS = 64
const DEFAULT_TIMEOUT_MS = 45_000 // serverless cold starts hit 10+s on dev; 15s was a coin flip
const SDK_VERSION = '0.8.0'
/** The API takes an ISO 4217 code in uppercase and answers 400 INVALID_FORMAT to anything else. */
const CURRENCY_PATTERN = /^[A-Z]{3}$/
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
/**
 * A payment method id is opaque (pm_...), so this only pins what keeps it a single path
 * segment: no slash, no query, no whitespace, nothing that needs percent-encoding. The
 * id goes into the signed canonical path verbatim, so anything else would sign one
 * path and request another.
 */
const PAYMENT_METHOD_ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/
/** The shape the API issues (pm_ and 32 hex). The API signs it in lowercase. */
const STORED_PAYMENT_METHOD_ID_PATTERN = /^pm_[0-9a-f]{32}$/i
/** A refund id (re_...) is opaque too, and goes into the signed path the same way. */
const REFUND_ID_PATTERN = PAYMENT_METHOD_ID_PATTERN
/** Plan (plan_...) and agreement (agr_...) ids are case-sensitive handles, signed verbatim too. */
const HANDLE_PATTERN = PAYMENT_METHOD_ID_PATTERN
/** Hard ceiling on a response body. Past this the read is abandoned, not buffered. */
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024
/** Hosts allowed to be reached over plain http, for local development only. */
const PLAINTEXT_ALLOWED_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])
/**
 * Statuses that stay generic on the payment-method routes even when the envelope
 * carries a code: validation (400), authentication (401, 403) and rate limiting (429)
 * mean the same thing on every route and keep their usual errors. Revoke keeps 404
 * generic too. Everything else with a code is the gateway telling this route something
 * specific (a decline, an unknown outcome, a refusal) and arrives as ChargeError /
 * RevokeError, unless it is one of the generic server codes below.
 */
const GENERIC_CHARGE_FAILURE_STATUSES = new Set([400, 401, 403, 429])
const GENERIC_REVOKE_FAILURE_STATUSES = new Set([400, 401, 403, 404, 429])
/**
 * The 5xx codes any route can answer, from the gateway's error boundary and its key
 * check: the API being unavailable, not the route refusing. They arrive as
 * TransportError with the code kept, unless the route documents the code itself.
 */
const GENERIC_SERVER_ERROR_CODES: ReadonlySet<string> = new Set([
  'INTERNAL_ERROR',
  'SERVICE_UNAVAILABLE',
  'MERCHANT_API_UNAVAILABLE',
])
/** Retries after the first attempt, unless the client options say otherwise. */
const DEFAULT_MAX_RETRIES = 2
/** The first retry waits a random time up to this; each further retry doubles the ceiling. */
const RETRY_BASE_DELAY_MS = 500
/** No retry waits longer than this. */
const RETRY_MAX_DELAY_MS = 8_000
/** The code the API sends while card payments are briefly off: always worth a retry. */
const PAYMENT_PROCESSING_UNAVAILABLE = 'PAYMENT_PROCESSING_UNAVAILABLE'
/** Ping warns above this clock skew; the gateway rejects requests at 300 seconds. */
const CLOCK_SKEW_WARNING_SECONDS = 60
/** A Dominaite-Sdk-Notice value is cut to this length before it is read. */
const MAX_NOTICE_LENGTH = 512
/** A client warns for at most this many distinct notice values. */
const MAX_SEEN_NOTICES = 32
/** A Dominaite-Request-Id value is cut to this length in the debug line. */
const MAX_REQUEST_ID_LENGTH = 128

/** A parsed reply, whatever its status. Auth and rate-limit failures never get this far. */
interface Reply {
  status: number
  /** The Dominaite-Request-Id header, or metadata.requestId from the body. Null when neither. */
  requestId: string | null
  /** The whole JSON body ({} for a 204). */
  envelope: Record<string, unknown>
  /** envelope.data when the gateway wrapped the answer, the envelope itself otherwise. */
  payload: Record<string, unknown>
  /** envelope.error when present, {} otherwise. */
  error: Record<string, unknown>
}

/**
 * Server-side client for the Dominaite merchant API.
 *
 * Keep your API secret on the server. Never ship it to a browser, never commit it,
 * never log it. Card details never touch your backend or this SDK - the payer enters
 * them inside the hosted checkout widget.
 *
 * Usage:
 *
 *   const client = new DominaiteClient({
 *     keyId: process.env.DOMINAITE_KEY_ID,
 *     secret: process.env.DOMINAITE_SECRET,
 *     baseUrl: process.env.DOMINAITE_BASE_URL, // required: SANDBOX_BASE_URL or PRODUCTION_BASE_URL
 *   })
 *   const session = await client.createCheckoutSession({
 *     amount: 2500,                  // minor units: 25.00 EUR
 *     currency: 'EUR',
 *     orderReference: 'order-1042',  // your own order id
 *     idempotencyKey: orderIdempotencyKey({
 *       scope: 'checkout', orderId: 'order-1042', amountMinor: 2500, currency: 'EUR',
 *     }),
 *     customer: { firstName: 'Ana', lastName: 'Kirova', email: 'ana@example.com' },
 *   })
 *   // Hand session.cashierKey + session.cashierToken to the embed snippet.
 */
export class DominaiteClient {
  static readonly SESSIONS_PATH = SESSIONS_PATH
  static readonly PAYMENT_METHODS_PATH = PAYMENT_METHODS_PATH
  static readonly PAYMENTS_PATH = PAYMENTS_PATH
  static readonly PING_PATH = PING_PATH

  readonly #keyId: string
  readonly #secret: string
  readonly #baseUrl: string
  readonly #timeoutMs: number
  readonly #fetch: typeof globalThis.fetch
  readonly #userAgent: string
  readonly #onWarning: ((message: string) => void) | undefined
  readonly #onDebug: ((line: string) => void) | undefined
  readonly #maxRetries: number
  readonly #sleep: (ms: number) => Promise<void>
  readonly #random: () => number
  /** The notice values this client has warned about, so each one warns once. */
  readonly #seenNotices = new Set<string>()

  constructor(options: DominaiteClientOptions) {
    if (!options?.keyId?.startsWith('dmk_')) {
      throw new TypeError('keyId must start with dmk_')
    }
    if (!options?.secret?.startsWith('dms_')) {
      throw new TypeError('secret must start with dms_')
    }

    this.#keyId = options.keyId
    this.#secret = options.secret
    this.#baseUrl = normalizeBaseUrl(options.baseUrl)
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.#userAgent = buildUserAgent(options.userAgent)
    this.#onWarning = optionalCallback(options.onWarning, 'onWarning')
    this.#onDebug = optionalCallback(options.onDebug, 'onDebug')
    this.#maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES
    if (!Number.isSafeInteger(this.#maxRetries) || this.#maxRetries < 0) {
      throw new TypeError('maxRetries must be a whole number of 0 or more')
    }
    this.#sleep = optionalFunction(options.sleep, 'sleep') ?? delay
    this.#random = optionalFunction(options.random, 'random') ?? Math.random

    const fetchImpl = options.fetch ?? globalThis.fetch
    if (typeof fetchImpl !== 'function') {
      throw new TypeError('No global fetch available. Use Node 20+ or pass options.fetch')
    }
    this.#fetch = fetchImpl
  }

  /**
   * Checks your credentials, your signing and your clock without creating anything.
   *
   * Make this your first live call: it separates the setup problems from the payment
   * ones. Throws AuthenticationError (key id, secret, signature, clock or IP
   * allowlist), ApiError (unexpected response), or TransportError (network or 5xx).
   *
   * Watch clockSkewSeconds - the gateway rejects requests once it passes 300.
   */
  async ping(): Promise<Ping> {
    // GET signs an EMPTY idempotency key and an EMPTY body.
    const reply = await this.#request('GET', PING_PATH, null, '')
    const response = withMeta(reply.payload as unknown as Ping, reply)
    const skew = Number(response.clockSkewSeconds)
    if (Number.isFinite(skew) && Math.abs(skew) > CLOCK_SKEW_WARNING_SECONDS) {
      this.#warn(
        `dominaite-node: clock skew is ${skew} s; requests fail at 300 s. Sync this server's clock.`,
        'DominaiteWarning',
      )
    }
    return response
  }

  /**
   * Reads the public integration contract: the API's own description of its routes,
   * fields, statuses, error codes, webhook events and signing rules. Every key may read it.
   * Use it to compare what your integration expects with the live API.
   *
   * Throws RateLimitError, ApiError or TransportError.
   */
  async getIntegrationContract(): Promise<IntegrationContract> {
    // GET signs an EMPTY idempotency key and an EMPTY body. The route is public, so the API
    // does not check the signature, but sending it costs nothing.
    const reply = await this.#send('GET', INTEGRATION_CONTRACT_PATH, null, '')
    const data = readObject(reply, 'contract')
    return withMeta({ ...data, version: stringOr(data['version'], '') }, reply)
  }

  /**
   * Creates a hosted checkout session for one payment.
   *
   * idempotencyKey is required: derive it from the order with orderIdempotencyKey(), so a
   * reload or a retry replays the same session instead of opening a second payment. A
   * missing or empty key throws TypeError before anything is sent.
   *
   * With verifyOnly: true the session saves the payer's card without a payment: send
   * amount 0 or leave it out. Every other session needs an amount above 0; anything else
   * throws TypeError before anything is sent.
   *
   * Throws AuthenticationError (wrong credentials, bad signature, clock off, IP not
   * allowlisted - fix config, do not retry; 403 INSUFFICIENT_SCOPE for a key without the
   * payments scope; 403 VERIFY_ONLY_NOT_ENABLED for verifyOnly on an account without it),
   * CheckoutRefusedError (the gateway refused;
   * inspect errorCode), StorefrontError (the website this session belongs to is not
   * whitelisted, inactive or not the key's own - fix the storefront, do not retry),
   * RateLimitError (429 - wait out retryAfterSeconds, then retry with the same key),
   * ApiError (unexpected response), or TransportError (network or 5xx - safe to retry
   * WITH the same idempotencyKey).
   */
  async createCheckoutSession(params: CreateCheckoutSessionParams): Promise<CheckoutSession> {
    return this.#createCheckoutSession(params, {})
  }

  async #createCheckoutSession(params: CreateCheckoutSessionParams, options: SendOptions): Promise<CheckoutSession> {
    const { idempotencyKey, body } = this.#prepareSessionRequest(params)
    const reply = await this.#send('POST', SESSIONS_PATH, body, idempotencyKey, options)
    if (reply.status >= 400) {
      throw rejection(reply)
    }
    const response = reply.payload

    if (response['success'] !== true || typeof response['checkout'] !== 'object' || response['checkout'] === null) {
      const errorCode = typeof response['errorCode'] === 'string' ? response['errorCode'] : 'UNKNOWN'
      const errorMessage =
        typeof response['errorMessage'] === 'string' ? response['errorMessage'] : 'The checkout session was refused.'
      // A storefront-bound key replayed for another storefront is refused at HTTP 200. It is
      // the same configuration problem as the 400, so it gets the same error.
      if (isStorefrontErrorCode(errorCode)) {
        throw withRequestId(new StorefrontError(reply.status, errorCode, errorMessage, reply.envelope), reply.requestId)
      }
      // A replay refusal names the transaction your key collided with. Carry it (and
      // the whole payload) so the caller can reconcile with getStatus() instead of
      // minting a second payment for the same order.
      throw withRequestId(
        new CheckoutRefusedError(
          errorCode,
          errorMessage,
          typeof response['transactionId'] === 'string' ? response['transactionId'] : undefined,
          response,
        ),
        reply.requestId,
      )
    }

    return withMeta(response['checkout'] as CheckoutSession, reply)
  }

  /**
   * @deprecated createCheckoutSession() retries by itself now, with the client's maxRetries.
   * This stays as a thin wrapper: it runs createCheckoutSession() with `attempts` (total,
   * default 3) and `baseDelayMs` (default 500) for this one call, and warns on each retry.
   *
   * createCheckoutSession with retries on TransportError and on PAYMENT_PROCESSING_UNAVAILABLE,
   * sending your idempotency key unchanged on every attempt - which is what makes the retry
   * safe: the API never opens a second payment for a key it has already seen.
   *
   * PAYMENT_PROCESSING_UNAVAILABLE is retried in both forms the gateway sends it: a 503,
   * and an HTTP 200 refusal (CheckoutRefusedError). Either way card payments are briefly
   * off and nothing was created. When the attempts run out the last error comes back as
   * it arrived.
   *
   * Other refusals and authentication failures are not retried; they will not change. Neither
   * is a 429: retrying into a limiter that just said stop makes it worse, so the
   * RateLimitError comes straight back with retryAfterSeconds for you to honour.
   *
   * If an earlier attempt did reach the gateway and its session is still open and unexpired,
   * the retry is a clean replay: the gateway answers with that ORIGINAL session (same
   * transactionId and cashier fields), so a response lost to a timeout is recovered. Any
   * other state comes back as a replay refusal (CheckoutRefusedError: DUPLICATE_REQUEST,
   * ALREADY_PROCESSED, PRIOR_ATTEMPT_FAILED, IDEMPOTENCY_KEY_REUSED); reconcile those with
   * getStatus(error.transactionId).
   */
  async createCheckoutSessionWithRetry(
    params: CreateCheckoutSessionParams,
    options: RetryOptions = {},
  ): Promise<CheckoutSession> {
    const attempts = options.attempts ?? 3
    const baseDelayMs = options.baseDelayMs ?? RETRY_BASE_DELAY_MS
    if (!Number.isInteger(attempts) || attempts < 1) {
      throw new TypeError('attempts must be a positive integer')
    }

    return this.#createCheckoutSession(params, {
      maxRetries: attempts - 1,
      baseDelayMs,
      onRetry: (reason, attempt) =>
        this.#warn(
          `dominaite-node: retrying createCheckoutSessionWithRetry after ${reason} (attempt ${attempt} of ${attempts})`,
          'DominaiteWarning',
        ),
    })
  }

  /**
   * Reads the payment status of one of your checkout sessions.
   *
   * Status values: pending, processing, succeeded, failed, refunded, partially_refunded,
   * cancelled, disputed, requires_capture, abandoned. While a session is still payable the
   * response carries expiresAt; amounts are integers in MINOR units. An unknown transaction
   * id throws an ApiError with httpStatus 404.
   *
   * succeeded is the only value that means the payment is complete. Keep polling on
   * pending, processing and requires_capture - none of them is terminal.
   *
   * requires_capture is NOT "unpaid": the payer has already paid and the funds are held
   * awaiting capture. Never treat it as an abandoned order.
   *
   * Treat any status you do not recognise as still-open too: a value the API adds later
   * should make you keep polling, never silently close an order that is still live.
   *
   * Poll after the payer returns to you, or on your order timeout - not in a tight loop;
   * the endpoint is rate limited (120 per minute per key, 240 per minute per IP) and going over throws
   * RateLimitError.
   */
  async getStatus(transactionId: string): Promise<CheckoutStatus> {
    const normalized = String(transactionId ?? '').trim().toLowerCase()
    if (!UUID_PATTERN.test(normalized)) {
      throw new TypeError('transactionId must be the UUID returned by createCheckoutSession()')
    }

    // GET signs an EMPTY idempotency key and an EMPTY body.
    const reply = await this.#request('GET', `${SESSIONS_PATH}/${normalized}`, null, '')
    const response = reply.payload
    // Passed through as sent, except the card on file: the gateway omits its null fields
    // on the wire, and the caller gets one shape for it, not two. When the gateway sent no
    // storedPaymentMethod at all there is no key here either (there is no card).
    const stored = response['storedPaymentMethod']
    if (isPlainObject(stored)) {
      return withMeta({ ...response, storedPaymentMethod: toStoredPaymentMethod(stored) } as CheckoutStatus, reply)
    }
    return withMeta(response as CheckoutStatus, reply)
  }

  /**
   * Charges a card kept on file, off-session: no widget, no payer present.
   *
   * paymentMethodId is the id from getStatus().storedPaymentMethod of a session you
   * created with saveCard. The charge is signed like a session and carries the
   * Idempotency-Key you pass (required; derive it from the billing period or the order),
   * so retrying after a timeout WITH THE SAME KEY never charges the card twice; the
   * gateway replays its first answer.
   *
   * Send agreementId to make the charge under an agreement from createAgreement(): the
   * gateway holds it to the agreement's terms, and the charge carries the agreementId back.
   *
   * A decline is not an exception: the gateway answers HTTP 402 and this resolves with a
   * charge whose status is 'failed'. Its declineClass says whether to give up on the card
   * (hard), wait (soft_funds, soft_other) or bring the customer back for a hosted session
   * (soft_sca_required). declineClass can be null, for example when nobody declined the
   * payment, and getStatus(charge.transactionId) carries the latest class. Never read null
   * as hard. 'pending' is not terminal - poll getStatus(charge.transactionId).
   *
   * Throws ChargeError when the gateway answered with a code instead of a charge (the full
   * list is CHARGE_ERROR_CODES): CHARGE_OUTCOME_UNKNOWN (502, the charge MAY have happened -
   * poll error.charge.transactionId, never retry under a new key), CHARGE_FAILED (502,
   * nothing charged), PAYMENT_METHOD_NOT_FOUND or AGREEMENT_NOT_FOUND (404),
   * PAYMENT_METHOD_NOT_ACTIVE, CHARGE_IN_PROGRESS or DUPLICATE_REQUEST (409),
   * IDEMPOTENCY_KEY_REUSED or an agreement term the charge breaks (422),
   * PAYMENT_PROCESSING_UNAVAILABLE (503, retry later with the same key) or
   * PAYMENT_METHOD_CHARGES_DISABLED (503). If we never switched stored-card charges on for
   * your account, a retry on PAYMENT_METHOD_CHARGES_DISABLED does not help: ask us. If they
   * are on, retry later with the same key. A storefront refusal is a StorefrontError, as on
   * sessions. Otherwise AuthenticationError, RateLimitError, ApiError (400 validation, or a
   * 404 without a code) or TransportError (network, or a 5xx such as INTERNAL_ERROR that is
   * not a charge code - safe to retry with the same key).
   */
  async chargePaymentMethod(
    paymentMethodId: string,
    params: ChargePaymentMethodParams,
  ): Promise<PaymentMethodCharge> {
    const id = normalizePaymentMethodId(paymentMethodId)
    const { idempotencyKey, body } = this.#prepareChargeRequest(params)
    // A charge code on a 5xx is the charge's own answer, not the API being down: only
    // PAYMENT_PROCESSING_UNAVAILABLE among them is retried.
    const reply = await this.#send('POST', `${PAYMENT_METHODS_PATH}/${id}/charges`, body, idempotencyKey, {
      ownCodes: CHARGE_ERROR_CODES,
    })

    const data = isPlainObject(reply.envelope['data']) ? reply.envelope['data'] : undefined
    const charge = data !== undefined && typeof data['chargeId'] === 'string' ? toCharge(data) : undefined
    const errorCode = stringOr(reply.error['code'], '')

    // 201 (200 on a durable replay): the charge was placed, whatever its status. 402: the
    // provider declined; the envelope says success=false but the charge is right there,
    // status 'failed' with its decline class, so it is a result, not an exception.
    if (charge !== undefined && (reply.envelope['success'] === true || reply.status === 402)) {
      return withMeta(charge, reply)
    }

    if (
      errorCode !== '' &&
      reply.status >= 400 &&
      !GENERIC_CHARGE_FAILURE_STATUSES.has(reply.status) &&
      !isStorefrontErrorCode(errorCode) &&
      !(reply.status >= 500 && isGenericServerCode(errorCode, CHARGE_ERROR_CODES))
    ) {
      throw withRequestId(
        new ChargeError(
          reply.status,
          errorCode,
          stringOr(reply.error['message'], 'The charge was refused.'),
          charge,
          reply.envelope,
        ),
        reply.requestId,
      )
    }
    if (reply.status >= 400) {
      throw rejection(reply)
    }
    throw withRequestId(new ApiError(reply.status, 'The API answered the charge without a charge body'), reply.requestId)
  }

  /**
   * Revokes a card kept on file. The saved credential is deleted at the payment provider
   * and the method's status becomes 'revoked'; a later chargePaymentMethod() on it is
   * refused with PAYMENT_METHOD_NOT_ACTIVE. Resolves with nothing on success (HTTP 204),
   * and again on an already revoked method, so retrying a timed-out revoke is safe.
   *
   * Throws RevokeError when the gateway refused and nothing changed:
   * MERCHANT_API_UNAVAILABLE (503, retry later) or UPSTREAM_CONTRACT_ERROR (502, the
   * provider refused for good - contact support with the id). An id that is not yours
   * throws an ApiError with httpStatus 404. Any other 5xx (INTERNAL_ERROR, for example) is a
   * TransportError with the code kept. Not a payment operation: no idempotency key is signed.
   */
  async revokePaymentMethod(paymentMethodId: string): Promise<void> {
    const id = normalizePaymentMethodId(paymentMethodId)
    // DELETE signs an EMPTY idempotency key and an EMPTY body, like GET.
    const reply = await this.#send('DELETE', `${PAYMENT_METHODS_PATH}/${id}`, null, '')
    if (reply.status < 400) {
      return
    }

    const errorCode = stringOr(reply.error['code'], '')
    if (
      errorCode !== '' &&
      !GENERIC_REVOKE_FAILURE_STATUSES.has(reply.status) &&
      !(reply.status >= 500 && isGenericServerCode(errorCode, REVOKE_ERROR_CODES))
    ) {
      throw withRequestId(
        new RevokeError(reply.status, errorCode, stringOr(reply.error['message'], 'The revoke was refused.'), reply.envelope),
        reply.requestId,
      )
    }
    throw rejection(reply)
  }

  /**
   * Refunds a payment, in full or in part. Answers once the refund is queued (HTTP 202),
   * not once the money has moved: read the outcome with getRefund(), or wait for the
   * payment.refunded webhook. A refund that fails sends no webhook, so poll getRefund() if
   * you need to know about failures.
   *
   * transactionId is the id the checkout session or the charge returned (payments key), or,
   * with a terminal key, the `transaction.id` of a terminal payment you started with
   * createTerminalPayment(). Each key sees only its own kind: the other kind answers 404
   * PAYMENT_NOT_FOUND, and so does a terminal sale until its read shows `transaction`. Omit
   * params.amount to refund everything still refundable; otherwise it is MINOR units of
   * the payment's currency (use toMinorUnits()). The refund is signed and carries the
   * Idempotency-Key you pass (required; derive it from your return or credit note), so
   * retrying WITH THE SAME KEY never refunds twice: the gateway answers with the same
   * refund as it stands now.
   *
   * Throws RefundError when the gateway answered with a code: PAYMENT_NOT_FOUND (404),
   * PAYMENT_NOT_REFUNDABLE or REFUND_AMOUNT_EXCEEDED (422, nothing queued, the key is not
   * burnt), IDEMPOTENCY_KEY_REUSED (422), DUPLICATE_REQUEST (409, retryable with the same
   * key), IDEMPOTENCY_KEY_REQUIRED (400). Otherwise AuthenticationError (403 INSUFFICIENT_SCOPE for a
   * key that can call no refund route, such as a reporting key), RateLimitError,
   * ApiError, or TransportError (network or 5xx, nothing queued on a 500 - retry with the
   * same key).
   */
  async createRefund(transactionId: string, params: CreateRefundParams): Promise<Refund> {
    const id = normalizeTransactionId(transactionId)
    const { idempotencyKey, body } = this.#prepareRefundRequest(params)
    const reply = await this.#send('POST', `${PAYMENTS_PATH}/${id}/refunds`, body, idempotencyKey)
    return readRefund(reply)
  }

  /**
   * Reads one refund of one of your payments: pending, processing, succeeded or failed.
   * A failed refund resolves too, with failureCode saying why and amount null; it is not
   * an exception.
   *
   * Throws RefundError: REFUND_NOT_FOUND (404, retryable) right after createRefund() means
   * the refund is not picked up yet, so poll again for up to 60 seconds; PAYMENT_NOT_FOUND
   * (404) for no payment of the kind your key refunds. Otherwise AuthenticationError (403
   * INSUFFICIENT_SCOPE for a key that can call no refund route, such as a reporting key),
   * RateLimitError, ApiError or TransportError.
   */
  async getRefund(transactionId: string, refundId: string): Promise<Refund> {
    const id = normalizeTransactionId(transactionId)
    const refund = normalizeRefundId(refundId)
    // GET signs an EMPTY idempotency key and an EMPTY body.
    const reply = await this.#send('GET', `${PAYMENTS_PATH}/${id}/refunds/${refund}`, null, '')
    return readRefund(reply)
  }

  /**
   * Lists the refunds of one of your payments that were created through this API, newest
   * first, with the payment's totals: refundedAmount counts every refund of the payment,
   * the dashboard's included, and refundableAmount is what a new refund could take right
   * now. A payment without refunds resolves with an empty list.
   *
   * Throws RefundError PAYMENT_NOT_FOUND (404) for no payment of the kind your key refunds.
   * Otherwise AuthenticationError (403 INSUFFICIENT_SCOPE for a key that can call no refund
   * route, such as a reporting key), RateLimitError, ApiError or TransportError.
   */
  async listRefunds(transactionId: string): Promise<RefundList> {
    const id = normalizeTransactionId(transactionId)
    // GET signs an EMPTY idempotency key and an EMPTY body.
    const reply = await this.#send('GET', `${PAYMENTS_PATH}/${id}/refunds`, null, '')
    const data = reply.envelope['data']
    if (reply.status < 300 && isPlainObject(data) && Array.isArray(data['refunds'])) {
      return withMeta({
        ...data,
        transactionId: stringOr(data['transactionId'], ''),
        currency: stringOr(data['currency'], ''),
        refundedAmount: typeof data['refundedAmount'] === 'number' ? data['refundedAmount'] : 0,
        refundableAmount: typeof data['refundableAmount'] === 'number' ? data['refundableAmount'] : 0,
        refunds: data['refunds'].filter(isPlainObject).map(toRefund),
      }, reply)
    }
    throw refundFailure(reply, 'The API answered the refund list without a list body')
  }

  /**
   * Starts a card payment on one of your terminals from your register. Answers the new
   * payment, status pending (HTTP 201), or the same payment on a replay (HTTP 200). Nothing
   * is charged yet: the Dominaite POS app on the terminal has 90 seconds to take the request,
   * then the customer pays on the terminal. Follow it with waitForTerminalPayment().
   *
   * Needs a terminal key (scope terminal-payments). The Idempotency-Key is required and
   * signed: derive it from your sale (the receipt or basket id) and its attempt number, never
   * at random per call. A retry of the same attempt (network error, 5xx) sends the same key. A
   * new attempt uses the next number. The same key with the same body answers the same payment
   * and never starts a second one, so the client retries this call after a network failure or
   * a 5xx. The exception is IDENTITY_UNAVAILABLE (503): it is the route's own answer and is
   * never sent again, and a new attempt needs a new key. A new key always starts a new
   * payment. amount is MINOR units of the gateway's exponent (10100 is 101.00 EUR, 1500 is
   * 1,500 HUF).
   *
   * Throws TerminalPaymentError when the gateway answered with a code: TERMINAL_BUSY (409,
   * retryable with the SAME key, or read your own earlier attempt instead),
   * TERMINAL_NOT_FOUND, TERMINAL_NOT_IN_POS_MODE, TERMINAL_PAYMENT_CURRENCY_MISMATCH,
   * IDEMPOTENCY_KEY_REUSED, and TERMINAL_PAYMENT_NO_DEVICE, TERMINAL_PAYMENT_MULTIPLE_DEVICES,
   * TERMINAL_PAYMENT_DEVICE_OFFLINE or IDENTITY_UNAVAILABLE, where the request was cancelled
   * and a retry needs a NEW key (after DEVICE_OFFLINE: at once if the terminal was only asleep). Otherwise AuthenticationError (403 INSUFFICIENT_SCOPE for a
   * key without the scope, 403 TERMINAL_PAYMENTS_NOT_ENABLED), RateLimitError, ApiError, or
   * TransportError (network or 5xx: retry with the same key).
   */
  async createTerminalPayment(params: CreateTerminalPaymentParams): Promise<TerminalPayment> {
    const { idempotencyKey, body } = this.#prepareTerminalPaymentRequest(params)
    // IDENTITY_UNAVAILABLE on a 503 is the route's own answer (the request was cancelled and
    // a retry needs a new key), so it is not retried. SERVICE_UNAVAILABLE is, with the same key.
    const reply = await this.#send('POST', TERMINAL_PAYMENTS_PATH, body, idempotencyKey, {
      ownCodes: ['IDENTITY_UNAVAILABLE'],
    })
    return readTerminalPayment(reply)
  }

  /**
   * Reads one terminal payment. With options.waitSeconds (a whole number, 0 to 25) the answer
   * is held until the status is final, or until the wait ends with the status as it is then.
   * Without it the answer is immediate. A long wait is not cut by timeoutMs: this call waits
   * at least waitSeconds plus 10 seconds.
   *
   * Only the read carries `transaction`, the linked payment record, and only once it is
   * linked. The status can be any string: an unrecognised one comes back as it was sent.
   *
   * Throws TerminalPaymentError TERMINAL_PAYMENT_NOT_FOUND (404) for an id that is not yours
   * (or at another location than your key's). Otherwise AuthenticationError, RateLimitError,
   * ApiError, or TransportError.
   */
  async getTerminalPayment(id: string, options: GetTerminalPaymentOptions = {}): Promise<TerminalPayment> {
    const normalized = normalizeTerminalPaymentId(id)
    const waitSeconds = options?.waitSeconds
    if (
      waitSeconds !== undefined &&
      (!Number.isInteger(waitSeconds) || waitSeconds < 0 || waitSeconds > TERMINAL_PAYMENT_MAX_WAIT_SECONDS)
    ) {
      throw new TypeError(`waitSeconds must be a whole number from 0 to ${TERMINAL_PAYMENT_MAX_WAIT_SECONDS}`)
    }
    // GET signs the path WITHOUT the query string, an EMPTY idempotency key and an EMPTY body.
    const reply = await this.#send('GET', `${TERMINAL_PAYMENTS_PATH}/${normalized}`, null, '', {
      query: waitSeconds === undefined ? '' : `?waitSeconds=${waitSeconds}`,
      ...(waitSeconds === undefined ? {} : { timeoutMs: Math.max(this.#timeoutMs, waitSeconds * 1000 + LONG_POLL_MARGIN_MS) }),
    })
    return readTerminalPayment(reply)
  }

  /**
   * Reads a terminal payment with the long poll, again and again, until its status is one of
   * TERMINAL_PAYMENT_FINAL_STATUSES, and answers that payment. By default it gives up 400
   * seconds after the call (options.giveUpAfterMs).
   *
   * A final status is a result, never an exception: approved, declined, cancelled, expired
   * and unknown all resolve. `unknown` means the terminal may have charged the card and we do
   * not know yet. Do not charge the customer again by any other way (another request,
   * another terminal, cash) until you know. It can still move to approved or declined: read
   * it again later with getTerminalPayment(). The limit is checked between reads, so one read
   * can run past it: a long poll holds up to 25 seconds, and the client's retries on a network
   * error or a 5xx add more. If the limit passes first, the last payment
   * read resolves with a status that is not final: check it before you act on it. A status
   * this SDK does not know counts as not final.
   *
   * A TransportError or any other error thrown here does not mean the payment failed: it may
   * still be live on the terminal. Read it again, and never start a second one for the sale.
   */
  async waitForTerminalPayment(id: string, options: WaitForTerminalPaymentOptions = {}): Promise<TerminalPayment> {
    const normalized = normalizeTerminalPaymentId(id)
    const giveUpAfterMs = options?.giveUpAfterMs ?? DEFAULT_TERMINAL_PAYMENT_WAIT_MS
    if (typeof giveUpAfterMs !== 'number' || !Number.isFinite(giveUpAfterMs) || giveUpAfterMs < 0) {
      throw new TypeError('giveUpAfterMs must be a number of milliseconds, 0 or more')
    }
    const deadline = Date.now() + giveUpAfterMs
    for (;;) {
      const started = Date.now()
      const waitSeconds = Math.min(TERMINAL_PAYMENT_MAX_WAIT_SECONDS, Math.ceil(Math.max(0, deadline - started) / 1000))
      const payment = await this.getTerminalPayment(normalized, { waitSeconds })
      const now = Date.now()
      if (isFinalTerminalPaymentStatus(payment.status) || now >= deadline) {
        return payment
      }
      // A read that came back at once without a final status must not turn into a tight loop.
      if (now - started < TERMINAL_PAYMENT_MIN_POLL_MS) {
        await this.#sleep(Math.min(TERMINAL_PAYMENT_MIN_POLL_MS, deadline - now))
      }
    }
  }

  /**
   * Creates a plan: a recurring price you sell. Answers the new plan. The same
   * idempotencyKey with the same body answers the same plan again, so a create whose answer
   * you lost is safe to repeat. Amount, currency and interval never change: for a new
   * price, create a new plan and archive the old one with deletePlan().
   *
   * Throws ApiError: a validation code on a 400, or IDEMPOTENCY_KEY_REUSED (422) when the
   * key was first used with another body. Otherwise AuthenticationError, RateLimitError or
   * TransportError (network or 5xx: retry with the same key).
   */
  async createPlan(params: CreatePlanParams): Promise<Plan> {
    const { idempotencyKey, body } = prepareKeyedBody(params)
    const reply = await this.#send('POST', PLANS_PATH, body, idempotencyKey)
    return withMeta(toPlan(readObject(reply, 'plan')), reply)
  }

  /**
   * Lists your plans: at most 200, active plans first, newest first within a status. The
   * route has no pages; read a plan with getPlan() when you have more.
   *
   * Throws AuthenticationError, RateLimitError, ApiError or TransportError.
   */
  async listPlans(): Promise<Plan[]> {
    // GET signs an EMPTY idempotency key and an EMPTY body.
    const reply = await this.#send('GET', PLANS_PATH, null, '')
    return readArray(reply, 'plan list').map((plan) => withMeta(toPlan(plan), reply))
  }

  /**
   * Reads one of your plans. planId is the plan_ id exactly as createPlan() returned it:
   * it is case-sensitive.
   *
   * Throws ApiError PLAN_NOT_FOUND (404) for a plan that is not yours. Otherwise
   * AuthenticationError, RateLimitError, ApiError or TransportError.
   */
  async getPlan(planId: string): Promise<Plan> {
    const id = normalizeHandle(planId, 'planId', 'the plan_ id returned by createPlan()')
    const reply = await this.#send('GET', `${PLANS_PATH}/${id}`, null, '')
    return withMeta(toPlan(readObject(reply, 'plan')), reply)
  }

  /**
   * Changes the name, the trial or the cancel page of one of your plans (PATCH) and answers
   * the plan as it is now. Send at least one of them. A trial change reaches only the
   * agreements created after it. Amount, currency and interval never change.
   *
   * The Idempotency-Key is optional here: the API does not replay a plan update, and
   * repeating the same update is harmless. The SDK sends and signs a key only when you
   * give one.
   *
   * Throws ApiError: PLAN_NOT_FOUND (404), or a validation code on a 400. Otherwise
   * AuthenticationError, RateLimitError or TransportError.
   */
  async updatePlan(planId: string, params: UpdatePlanParams): Promise<Plan> {
    const id = normalizeHandle(planId, 'planId', 'the plan_ id returned by createPlan()')
    if (!isPlainObject(params)) {
      throw new TypeError('params must be an object with the fields to change')
    }
    const { idempotencyKey: providedKey, ...bodyParams } = params
    // No key signs an EMPTY key and sends no Idempotency-Key header.
    const idempotencyKey = providedKey === undefined || providedKey === null ? '' : normalizeIdempotencyKey(providedKey)
    const reply = await this.#send('PATCH', `${PLANS_PATH}/${id}`, encodeBody(bodyParams), idempotencyKey)
    return withMeta(toPlan(readObject(reply, 'plan')), reply)
  }

  /**
   * Archives one of your plans: it takes no new agreements, and the agreements it already
   * has keep billing. Resolves on HTTP 204. Archiving an archived plan resolves again, so a
   * timed-out call is safe to repeat.
   *
   * Throws ApiError PLAN_NOT_FOUND (404) for a plan that is not yours. Otherwise
   * AuthenticationError, RateLimitError, ApiError or TransportError.
   */
  async deletePlan(planId: string): Promise<void> {
    const id = normalizeHandle(planId, 'planId', 'the plan_ id returned by createPlan()')
    // DELETE signs an EMPTY idempotency key and an EMPTY body, like GET.
    const reply = await this.#send('DELETE', `${PLANS_PATH}/${id}`, null, '')
    if (reply.status >= 400) {
      throw rejection(reply)
    }
  }

  /**
   * Subscribes one of your customers to a plan. The agreement starts pending and charges
   * nothing: the subscription session (createCheckoutSession() with agreementId) takes the
   * first payment, saves the card and activates it. With scheduled charges on, the platform
   * then charges each period. The same idempotencyKey with the same body answers the same
   * agreement again.
   *
   * Throws ApiError: PLAN_NOT_FOUND or PAYMENT_METHOD_NOT_FOUND (404); PLAN_NOT_ACTIVE or
   * PAYMENT_METHOD_NOT_ACTIVE (409); AGREEMENT_CONSENT_REQUIRED, MAX_AMOUNT_BELOW_PLAN_AMOUNT,
   * PAYMENT_METHOD_CURRENCY_MISMATCH, PAYMENT_METHOD_CURRENCY_UNKNOWN or
   * IDEMPOTENCY_KEY_REUSED (422); a validation code on a 400. Nothing is created on any of
   * them. Otherwise AuthenticationError, RateLimitError or TransportError (network or 5xx:
   * retry with the same key).
   */
  async createAgreement(params: CreateAgreementParams): Promise<Agreement> {
    const { idempotencyKey, body } = prepareKeyedBody(params)
    const reply = await this.#send('POST', AGREEMENTS_PATH, body, idempotencyKey)
    return withMeta(toAgreement(readObject(reply, 'agreement')), reply)
  }

  /**
   * Reads one of your agreements: its status, the next charge date, why it is past_due,
   * and its own copy of the price. agreementId is the agr_ id exactly as createAgreement()
   * returned it: it is case-sensitive.
   *
   * Throws ApiError AGREEMENT_NOT_FOUND (404) for an agreement that is not yours. Otherwise
   * AuthenticationError, RateLimitError, ApiError or TransportError.
   */
  async getAgreement(agreementId: string): Promise<Agreement> {
    const id = normalizeHandle(agreementId, 'agreementId', 'the agr_ id returned by createAgreement()')
    const reply = await this.#send('GET', `${AGREEMENTS_PATH}/${id}`, null, '')
    return withMeta(toAgreement(readObject(reply, 'agreement')), reply)
  }

  /**
   * Cancels one of your agreements: pending, active or past_due. No further charge is
   * scheduled; a charge already placed is not reversed. Resolves on HTTP 204. Cancelling a
   * cancelled agreement resolves again, so a timed-out call is safe to repeat.
   *
   * Throws ApiError: AGREEMENT_NOT_FOUND (404), or AGREEMENT_ENDED (409) when the agreement
   * already completed or failed. Otherwise AuthenticationError, RateLimitError or
   * TransportError.
   */
  async cancelAgreement(agreementId: string): Promise<void> {
    const id = normalizeHandle(agreementId, 'agreementId', 'the agr_ id returned by createAgreement()')
    // DELETE signs an EMPTY idempotency key and an EMPTY body, like GET.
    const reply = await this.#send('DELETE', `${AGREEMENTS_PATH}/${id}`, null, '')
    if (reply.status >= 400) {
      throw rejection(reply)
    }
  }

  /**
   * Registers a webhook endpoint: the API delivers the events you name to url, signed with
   * the endpoint's secret. Needs a key with the webhooks:manage scope.
   *
   * The answer carries the whsec_ secret ONCE. Store it at once: a repeat with the same
   * idempotencyKey answers the same endpoint with secret null, and no other route shows
   * it. For that reason the client sends this call once and never retries it, whatever
   * maxRetries says: a retry after an answer that was lost on the way would come back
   * with secret null. A create that got no answer, a timeout or a 5xx may still have
   * registered the endpoint, so repeat it with the SAME key. If that answer has no secret,
   * delete that endpoint and create it again with a NEW key.
   *
   * Throws ApiError: WEBHOOK_URL_REJECTED (400) for a URL that is not HTTPS on a public
   * host; WEBHOOK_LIMIT_REACHED (409) at 25 active endpoints; WEBHOOK_ALREADY_REGISTERED
   * (409) when the key registered an endpoint more than a day ago that still exists (its
   * id is at result.error.params.webhookId); DUPLICATE_REQUEST (409, retry with the same
   * key); IDEMPOTENCY_KEY_REUSED (422); a validation code on a 400. Otherwise
   * AuthenticationError (403 INSUFFICIENT_SCOPE without webhooks:manage), RateLimitError
   * or TransportError.
   */
  async createWebhookEndpoint(params: CreateWebhookEndpointParams): Promise<CreatedWebhookEndpoint> {
    const { idempotencyKey, body } = prepareKeyedBody(params)
    // Never retried: a replay answers secret null, so a retry would lose the secret.
    const reply = await this.#send('POST', WEBHOOKS_PATH, body, idempotencyKey, { maxRetries: 0 })
    const data = readObject(reply, 'webhook endpoint')
    return withMeta({ ...toWebhookEndpoint(data), secret: stringOrNull(data['secret']) }, reply)
  }

  /**
   * Lists your webhook endpoints, newest first, never with a secret: every active endpoint
   * and the newest inactive ones. The route has no pages. Needs a key with the
   * webhooks:manage scope.
   *
   * Throws AuthenticationError (403 INSUFFICIENT_SCOPE without webhooks:manage),
   * RateLimitError, ApiError or TransportError.
   */
  async listWebhookEndpoints(): Promise<WebhookEndpoint[]> {
    // GET signs an EMPTY idempotency key and an EMPTY body.
    const reply = await this.#send('GET', WEBHOOKS_PATH, null, '')
    return readArray(reply, 'webhook endpoint list').map((endpoint) => withMeta(toWebhookEndpoint(endpoint), reply))
  }

  /**
   * Deletes one of your webhook endpoints: it stops receiving deliveries at once. Resolves
   * on HTTP 204. Needs a key with the webhooks:manage scope.
   *
   * A repeat answers 404: the endpoint is gone. So a delete retried after a lost answer
   * rejects with WEBHOOK_NOT_FOUND; treat that as done.
   *
   * Throws ApiError WEBHOOK_NOT_FOUND (404) for an id that is unknown, not yours or already
   * deleted. Otherwise AuthenticationError (403 INSUFFICIENT_SCOPE without
   * webhooks:manage), RateLimitError or TransportError.
   */
  async deleteWebhookEndpoint(webhookId: string): Promise<void> {
    const id = normalizeWebhookId(webhookId)
    // DELETE signs an EMPTY idempotency key and an EMPTY body, like GET.
    const reply = await this.#send('DELETE', `${WEBHOOKS_PATH}/${id}`, null, '')
    if (reply.status >= 400) {
      throw rejection(reply)
    }
  }

  /**
   * Lists your card-not-present payments created in a window, one page at a time, oldest
   * first: checkout payments, saved-card and subscription charges, and verify-only
   * sessions. Refunds are not rows of their own: they show on their payment as
   * refundedAmount and status. Needs a key with the transactions:read scope.
   *
   * Page through a window like this:
   *
   *   let cursor: string | undefined
   *   do {
   *     const page = await client.listTransactions({ from, to, cursor })
   *     for (const transaction of page.items) { ... }
   *     cursor = page.nextCursor ?? undefined
   *   } while (cursor)
   *
   * The window is from (inclusive) to to (exclusive), at most 31 days. The parameters go
   * in the query string, which is not signed: the SDK signs the path only.
   *
   * settledFrom (inclusive) and settledTo (exclusive) are dates. Send both to list only the
   * payments the acquirer settled in that window; from and to still apply on createdAt.
   * fee, netAmount, settledAt and payoutId are null until the payment is settled.
   *
   * Throws ApiError with a validation code on a 400 (window, status, limit or cursor).
   * Otherwise AuthenticationError (403 INSUFFICIENT_SCOPE without transactions:read),
   * RateLimitError or TransportError.
   */
  async listTransactions(params: ListTransactionsParams): Promise<TransactionPage> {
    const query = transactionQuery(params)
    // GET signs the path WITHOUT the query string, an EMPTY idempotency key and an EMPTY body.
    const reply = await this.#send('GET', TRANSACTIONS_PATH, null, '', { query })
    const data = readObject(reply, 'transaction page')
    const items = data['items']
    return withMeta(
      {
        ...data,
        items: Array.isArray(items) ? items.filter(isPlainObject).map(toTransaction) : [],
        nextCursor: stringOrNull(data['nextCursor']),
      },
      reply,
    )
  }

  #prepareSessionRequest(params: CreateCheckoutSessionParams): { idempotencyKey: string; body: string } {
    validateMoneyParams(params, params?.verifyOnly === true)
    const { idempotencyKey: providedKey, ...bodyParams } = params
    return { idempotencyKey: normalizeIdempotencyKey(providedKey), body: encodeBody(bodyParams) }
  }

  #prepareChargeRequest(params: ChargePaymentMethodParams): { idempotencyKey: string; body: string } {
    validateMoneyParams(params)
    if (params.description !== undefined && typeof params.description !== 'string') {
      throw new TypeError('description must be a string')
    }

    // Every field goes out as given, in the order given, so a field the gateway adds
    // later needs no new SDK release. The key is a header, never a body field.
    const { idempotencyKey: providedKey, ...bodyParams } = params
    return { idempotencyKey: normalizeIdempotencyKey(providedKey), body: encodeBody(bodyParams) }
  }

  #prepareRefundRequest(params: CreateRefundParams): { idempotencyKey: string; body: string } {
    if (typeof params !== 'object' || params === null) {
      throw new TypeError('params must be an object carrying idempotencyKey')
    }

    // A full refund is an absent amount, never a null one: null is refused here.
    if (params.amount !== undefined) {
      if (!Number.isSafeInteger(params.amount) || params.amount <= 0) {
        throw new TypeError(
          'amount must be a positive integer in MINOR units (e.g. 2500 for 25.00 EUR); ' +
            'omit it to refund everything still refundable',
        )
      }
    }
    if (params.reason !== undefined && typeof params.reason !== 'string') {
      throw new TypeError('reason must be a string')
    }

    // Every field goes out as given, so a field the gateway adds later needs no new SDK
    // release. The key is a header, never a body field.
    const { idempotencyKey: providedKey, ...bodyParams } = params
    return { idempotencyKey: normalizeIdempotencyKey(providedKey), body: encodeBody(bodyParams) }
  }

  #prepareTerminalPaymentRequest(params: CreateTerminalPaymentParams): { idempotencyKey: string; body: string } {
    if (!isPlainObject(params)) {
      throw new TypeError('params must be an object')
    }
    if (typeof params.tid !== 'string' || params.tid.trim() === '') {
      throw new TypeError('tid must be the terminal\'s TID, a non-empty string')
    }
    if (countCodePoints(params.tid) > TERMINAL_PAYMENT_TID_MAX_CODE_POINTS) {
      throw new TypeError(`tid must be at most ${TERMINAL_PAYMENT_TID_MAX_CODE_POINTS} characters`)
    }
    if (!Number.isSafeInteger(params.amount) || params.amount <= 0) {
      throw new TypeError('amount must be a positive integer in MINOR units (e.g. 2500 for 25.00 EUR)')
    }
    if (typeof params.currency !== 'string' || !CURRENCY_PATTERN.test(params.currency)) {
      throw new TypeError('currency must be a three-letter uppercase ISO 4217 code, e.g. EUR')
    }
    if (params.reference !== undefined) {
      if (typeof params.reference !== 'string') {
        throw new TypeError('reference must be a string')
      }
      if (countCodePoints(params.reference) > TERMINAL_PAYMENT_REFERENCE_MAX_CODE_POINTS) {
        throw new TypeError(`reference must be at most ${TERMINAL_PAYMENT_REFERENCE_MAX_CODE_POINTS} characters`)
      }
    }

    // Every field goes out as given, so a field the gateway adds later needs no new SDK
    // release. The key is a header, never a body field.
    const { idempotencyKey: providedKey, ...bodyParams } = params
    return { idempotencyKey: normalizeIdempotencyKey(providedKey), body: encodeBody(bodyParams) }
  }

  /** Sends and applies the generic failure rules: 5xx is transport, 4xx is ApiError. */
  async #request(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    body: string | null,
    idempotencyKey: string,
  ): Promise<Reply> {
    const reply = await this.#send(method, path, body, idempotencyKey)
    if (reply.status >= 400) {
      throw rejection(reply)
    }
    return reply
  }

  /**
   * Sends one call, with the client's retry policy. A GET, and a POST that carries an
   * idempotency key, are retried on a transport failure, a 5xx the route does not own, and
   * PAYMENT_PROCESSING_UNAVAILABLE. Every attempt sends the same path, key and body bytes;
   * only the timestamp, and so the signature, is fresh. A 429 is never retried. The last
   * attempt's answer or error is what the caller gets.
   */
  async #send(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    body: string | null,
    idempotencyKey: string,
    options: SendOptions = {},
  ): Promise<Reply> {
    const safeToRepeat = method === 'GET' || (method === 'POST' && idempotencyKey !== '')
    const maxRetries = safeToRepeat ? (options.maxRetries ?? this.#maxRetries) : 0
    const baseDelayMs = options.baseDelayMs ?? RETRY_BASE_DELAY_MS
    for (let attempt = 0; ; attempt++) {
      let reason: string | null
      try {
        const reply = await this.#sendOnce(method, path, body, idempotencyKey, options.query ?? '', attempt, options.timeoutMs ?? this.#timeoutMs)
        reason = attempt < maxRetries ? retryReason(reply, options.ownCodes ?? []) : null
        if (reason === null) {
          return reply
        }
      } catch (error) {
        if (attempt >= maxRetries || !(error instanceof TransportError) || error instanceof OversizedBodyError) {
          throw error
        }
        reason = error.name
      }
      options.onRetry?.(reason, attempt + 2)
      await this.#sleep(retryDelayMs(attempt, baseDelayMs, this.#random))
    }
  }

  /**
   * Signs, sends and parses one request. Transport failures, redirects, non-JSON bodies,
   * authentication failures (401, 403) and rate limiting (429) throw here because they
   * mean the same thing on every route. Any other status comes back parsed, so a route
   * can read the code and the data the gateway attached before deciding what it is.
   */
  async #sendOnce(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    body: string | null,
    idempotencyKey: string,
    query: string,
    attempt: number,
    timeoutMs: number,
  ): Promise<Reply> {
    const started = performance.now()
    const outcome: Outcome = { status: 'error', requestId: null }
    try {
      return await this.#exchange(method, path, body, idempotencyKey, query, outcome, timeoutMs)
    } catch (error) {
      throw withRequestId(error, outcome.requestId === '' ? null : outcome.requestId)
    } finally {
      if (this.#onDebug !== undefined) {
        // The signed path only: no query string, no base URL, no body, no signature.
        let line = `dominaite-node: ${method} ${path} ${outcome.status} ${Math.round(performance.now() - started)}ms`
        if (outcome.requestId !== null && outcome.requestId !== '') {
          line += ` request_id=${outcome.requestId}`
        }
        if (idempotencyKey !== '') {
          line += ` idempotency_key=${idempotencyKey}`
        }
        if (attempt > 0) {
          line += ` retry=${attempt}`
        }
        callSafely(this.#onDebug, line)
      }
    }
  }

  /** One signed round trip. Records the status and the request id in `outcome` for the debug line. */
  async #exchange(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    body: string | null,
    idempotencyKey: string,
    query: string,
    outcome: Outcome,
    timeoutMs: number,
  ): Promise<Reply> {
    const json = body ?? ''
    const timestamp = Math.floor(Date.now() / 1000).toString()
    const signature = signRequest({
      secret: this.#secret,
      timestamp,
      method,
      path,
      idempotencyKey,
      body: json,
    })

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      // Some edges block requests without a real User-Agent - always send one.
      'User-Agent': this.#userAgent,
      'X-Api-Key-Id': this.#keyId,
      'X-Timestamp': timestamp,
      'X-Signature': signature,
    }
    if (idempotencyKey !== '') {
      headers['Idempotency-Key'] = idempotencyKey
    }

    let response: Response
    try {
      // The query string goes on the URL only: the signature covers the path alone.
      response = await this.#fetch(this.#baseUrl + path + query, {
        method,
        headers,
        // Never follow a redirect: the hop would carry the signed headers to whatever
        // host the Location names, 301/302/303 would silently turn the POST into a GET,
        // and the answer coming back would be that host's, not the gateway's.
        redirect: 'manual',
        ...(body === null ? {} : { body }),
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (error) {
      throw new TransportError(`Could not reach the Dominaite API: ${describe(error)}`)
    }

    // Every response, whatever its status or body, before anything below can throw.
    outcome.status = response.status
    outcome.requestId = cleanHeader(response.headers?.get('Dominaite-Request-Id'), MAX_REQUEST_ID_LENGTH)
    this.#readNotice(response.headers?.get('Dominaite-Sdk-Notice'))

    // Node hands back the real 3xx here; a spec-compliant runtime hands back an opaque
    // redirect instead - status 0, no body. Both mean the same thing.
    if ((response.status >= 300 && response.status < 400) || response.type === 'opaqueredirect') {
      // Not retryable, and not a response we will parse. The Dominaite API never emits
      // 3xx, so a redirect means something between you and it is answering instead.
      const status = response.type === 'opaqueredirect' ? 'opaque redirect' : `HTTP ${response.status}`
      throw new ApiError(
        response.status,
        `Unexpected redirect response (${status}); the Dominaite API never redirects. ` +
          'Check your baseUrl and any proxy in front of it.',
      )
    }

    // 204 carries nothing to parse; the status is the whole answer.
    if (response.status === 204) {
      return { status: 204, requestId: outcome.requestId || null, envelope: {}, payload: {}, error: {} }
    }

    let raw: string
    try {
      raw = await readBoundedText(response)
    } catch (error) {
      if (error instanceof TransportError) {
        throw error
      }
      throw new TransportError(`Could not read the Dominaite API response: ${describe(error)}`)
    }

    let decoded: unknown
    try {
      decoded = JSON.parse(raw)
    } catch {
      throw nonJson(response.status)
    }
    if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded)) {
      throw nonJson(response.status)
    }

    // The gateway wraps responses as { success, data, ... }; unwrap when present.
    // Error responses carry the machine-readable code at error.code.
    const envelope = decoded as Record<string, unknown>
    const payload = isPlainObject(envelope['data']) ? envelope['data'] : envelope
    const envelopeError = isPlainObject(envelope['error']) ? envelope['error'] : {}
    // The header wins; an API that does not send it yet still has the id in the body.
    if (!outcome.requestId) {
      const metadata = envelope['metadata']
      outcome.requestId = isPlainObject(metadata) ? cleanHeader(asString(metadata['requestId']), MAX_REQUEST_ID_LENGTH) : null
    }
    const requestId = outcome.requestId || null

    if (response.status === 401 || response.status === 403) {
      const errorCode = stringOr(payload['errorCode'], stringOr(envelopeError['code'], 'UNAUTHORIZED'))
      throw new AuthenticationError(
        errorCode,
        accessDeniedMessage(response.status, errorCode, stringOr(envelopeError['message'], '')),
        response.status,
      )
    }
    if (response.status === 429) {
      // Deliberately not a TransportError: the retry helper would hammer a limiter that
      // is already telling us to stop. The caller waits out retryAfterSeconds instead.
      const retryAfterSeconds = parseRetryAfterSeconds(response.headers?.get('Retry-After'))
      const errorCode = stringOr(envelopeError['code'], stringOr(payload['errorCode'], ''))
      const wait =
        retryAfterSeconds === null
          ? 'Retry with the same idempotency key after backing off.'
          : `Wait ${retryAfterSeconds}s (retryAfterSeconds), then retry with the same idempotency key.`
      throw new RateLimitError(
        `Rate limit exceeded (HTTP 429${errorCode === '' ? '' : ` ${errorCode}`}). ${wait}`,
        retryAfterSeconds,
        errorCode === '' ? undefined : errorCode,
        envelope,
      )
    }

    return { status: response.status, requestId, envelope, payload, error: envelopeError }
  }

  /** Warns once per distinct Dominaite-Sdk-Notice value. A missing header does nothing. */
  #readNotice(header: string | null | undefined): void {
    const value = cleanHeader(header, MAX_NOTICE_LENGTH)
    if (value === null || value === '' || this.#seenNotices.has(value)) {
      return
    }
    if (this.#seenNotices.size >= MAX_SEEN_NOTICES) {
      return
    }
    this.#seenNotices.add(value)
    const notice = describeNotice(value)
    this.#warn(notice.message, notice.deprecated ? 'DeprecationWarning' : 'DominaiteWarning')
  }

  /** Hands one warning to onWarning, or to process.emitWarning. A sink that throws is ignored. */
  #warn(message: string, type: 'DeprecationWarning' | 'DominaiteWarning'): void {
    if (this.#onWarning !== undefined) {
      callSafely(this.#onWarning, message)
      return
    }
    try {
      process.emitWarning(message, { type, code: 'DOMINAITE_SDK' })
    } catch {
      // A warning must never fail the request (for example under --throw-deprecation).
    }
  }
}

/** Per-call settings for #send. */
interface SendOptions {
  /** The query string, appended to the URL and never signed. */
  query?: string
  /** Codes this route answers on a 5xx as its own refusal: not retried, except PAYMENT_PROCESSING_UNAVAILABLE. */
  ownCodes?: readonly string[]
  /** Overrides the client's maxRetries for this call. */
  maxRetries?: number
  /** Overrides the base delay for this call. */
  baseDelayMs?: number
  /** Overrides the client's timeoutMs for each attempt of this call (a long poll needs more). */
  timeoutMs?: number
  /** Called before each retry with the reason and the number of the attempt about to run. */
  onRetry?: (reason: string, attempt: number) => void
}

/**
 * Why a parsed reply is worth another attempt, or null when it is not: a 5xx the route does
 * not own, or PAYMENT_PROCESSING_UNAVAILABLE in either place the API puts it.
 */
function retryReason(reply: Reply, ownCodes: readonly string[]): string | null {
  const refusalCode = stringOr(reply.payload['errorCode'], '')
  const errorCode = stringOr(reply.error['code'], '')
  if (refusalCode === PAYMENT_PROCESSING_UNAVAILABLE || errorCode === PAYMENT_PROCESSING_UNAVAILABLE) {
    return PAYMENT_PROCESSING_UNAVAILABLE
  }
  if (reply.status >= 500 && !ownCodes.includes(errorCode)) {
    return errorCode === '' ? `HTTP ${reply.status}` : errorCode
  }
  return null
}

/** Full jitter: a random wait between 0 and base * 2^attempt, capped at RETRY_MAX_DELAY_MS. */
function retryDelayMs(attempt: number, baseDelayMs: number, random: () => number): number {
  const ceiling = Math.min(RETRY_MAX_DELAY_MS, baseDelayMs * 2 ** attempt)
  return Math.floor(random() * ceiling)
}

/** A body that is not a JSON object: a 5xx is a proxy or the API failing, anything else unexpected. */
function nonJson(status: number): DominaiteError {
  if (status >= 500) {
    return new TransportError(
      `The Dominaite API is unavailable (HTTP ${status}, not a JSON answer); retry with the same idempotency key.`,
      { httpStatus: status },
    )
  }
  return new ApiError(status, 'The API returned a non-JSON response')
}

/** What #send learns from the response, for the debug line. */
interface Outcome {
  status: number | 'error'
  requestId: string | null
}

/**
 * The warning for one Dominaite-Sdk-Notice value, for example
 * `deprecated; current="0.7.0"; sunset="2027-01-31"; info="https://..."`. sunset and info
 * are optional. Any first token other than `deprecated` is passed on as it came.
 */
function describeNotice(value: string): { message: string; deprecated: boolean } {
  const parts = value.split(';').map((part) => part.trim())
  if ((parts[0] ?? '').toLowerCase() !== 'deprecated') {
    return { message: `dominaite-node ${SDK_VERSION}: ${value}`, deprecated: false }
  }
  const params: Record<string, string> = {}
  for (const part of parts.slice(1)) {
    const equals = part.indexOf('=')
    if (equals <= 0) {
      continue
    }
    let paramValue = part.slice(equals + 1).trim()
    if (paramValue.length >= 2 && paramValue.startsWith('"') && paramValue.endsWith('"')) {
      paramValue = paramValue.slice(1, -1)
    }
    params[part.slice(0, equals).trim().toLowerCase()] = paramValue
  }
  let message = `dominaite-node ${SDK_VERSION} is deprecated`
  if (params['current']) {
    message += `; upgrade to ${params['current']}`
  }
  if (params['sunset']) {
    message += ` (sunset ${params['sunset']})`
  }
  message += '.'
  if (params['info']) {
    message += ` ${params['info']}`
  }
  return { message, deprecated: true }
}

/** A response header cut to `max` characters, without control characters. Null when absent. */
function cleanHeader(value: string | null | undefined, max: number): string | null {
  if (typeof value !== 'string') {
    return null
  }
  return value.slice(0, max).replace(/[\u0000-\u001f\u007f]/g, '').trim()
}

/** An injected function, or undefined when not set. */
function optionalFunction<T extends (...args: never[]) => unknown>(value: T | undefined | null, name: string): T | undefined {
  if (value === undefined || value === null) {
    return undefined
  }
  if (typeof value !== 'function') {
    throw new TypeError(`${name} must be a function`)
  }
  return value
}

/** A caller's hook: a function, or undefined when not set. */
function optionalCallback<T extends (value: string) => void>(value: T | undefined | null, name: string): T | undefined {
  if (value === undefined || value === null) {
    return undefined
  }
  if (typeof value !== 'function') {
    throw new TypeError(`${name} must be a function`)
  }
  return value
}

/** Calls a caller's hook. A hook that throws must never fail the request. */
function callSafely(hook: (value: string) => void, value: string): void {
  try {
    hook(value)
  } catch {
    // Ignored on purpose: logging is not allowed to break a payment call.
  }
}

/**
 * The message of an AuthenticationError. The clock hint is for 401 only: a 403 means the
 * key signed correctly, so the key id, secret and clock are fine, and the key may not call
 * the route.
 */
function accessDeniedMessage(httpStatus: number, errorCode: string, apiMessage: string): string {
  if (httpStatus === 401) {
    return 'Authentication failed - check your key id, secret, and server clock.'
  }
  if (errorCode === 'INSUFFICIENT_SCOPE') {
    // The API's own message names the scope the route needs.
    const scope = apiMessage === '' ? 'This API key does not have the scope this route requires' : apiMessage
    return (
      `${scope.replace(/\.+$/, '')}. ` +
      "A key's scopes are fixed when it is issued: use a key that holds this scope."
    )
  }
  if (errorCode === 'TERMINAL_PAYMENTS_NOT_ENABLED') {
    return (
      'Terminal payments are not switched on for the terminal\'s location. Nothing was created. ' +
      'An Owner or Admin of your account switches them on in the location\'s settings.'
    )
  }
  if (errorCode === 'VERIFY_ONLY_NOT_ENABLED') {
    return (
      'Verify-only sessions are not enabled for your account. Nothing was created. ' +
      'We switch it on for your account: contact Dominaite support.'
    )
  }
  return `Access denied (HTTP 403 ${errorCode}): this API key may not call this route.`
}

/**
 * The generic reading of a failed reply: 5xx is the API being unavailable, 4xx a rejection.
 * Either way the code the API sent stays on the error.
 */
function rejection(reply: Reply): DominaiteError {
  // Carry the machine-readable code: a validation rejection like
  // IDEMPOTENCY_KEY_REQUIRED is only actionable if the caller can branch on it.
  const errorCode = stringOr(reply.payload['errorCode'], stringOr(reply.error['code'], ''))
  if (reply.status >= 500) {
    return withRequestId(new TransportError(
      `The Dominaite API is unavailable (HTTP ${reply.status}${errorCode === '' ? '' : ` ${errorCode}`}); ` +
        'retry with the same idempotency key.',
      { httpStatus: reply.status, errorCode: errorCode === '' ? undefined : errorCode, result: reply.envelope },
    ), reply.requestId)
  }
  const message = stringOr(reply.payload['errorMessage'], stringOr(reply.error['message'], 'Request rejected'))
  if (isStorefrontErrorCode(errorCode)) {
    return withRequestId(new StorefrontError(reply.status, errorCode, message, reply.envelope), reply.requestId)
  }
  return withRequestId(
    new ApiError(reply.status, message, errorCode === '' ? undefined : errorCode, reply.envelope),
    reply.requestId,
  )
}

/**
 * A refund reply: the refund on a 2xx, a RefundError for the refund codes on a 4xx, and the
 * generic reading otherwise (5xx is transport, so a 500 is retried with the same key).
 */
function readRefund(reply: Reply): Refund {
  const data = reply.envelope['data']
  if (reply.status < 300 && isPlainObject(data) && typeof data['refundId'] === 'string') {
    return withMeta(toRefund(data), reply)
  }

  throw refundFailure(reply, 'The API answered the refund without a refund body')
}

/** The error for a refund route reply that carried no refund: a RefundError for the refund codes. */
function refundFailure(reply: Reply, noBodyMessage: string): DominaiteError {
  const errorCode = stringOr(reply.error['code'], '')
  if (reply.status >= 400 && reply.status < 500 && isRefundErrorCode(errorCode)) {
    return withRequestId(
      new RefundError(reply.status, errorCode, stringOr(reply.error['message'], 'The refund was refused.'), reply.envelope),
      reply.requestId,
    )
  }
  if (reply.status >= 400) {
    return rejection(reply)
  }
  return withRequestId(new ApiError(reply.status, noBodyMessage, undefined, reply.envelope), reply.requestId)
}

function isRefundErrorCode(code: string): code is RefundErrorCode {
  return (REFUND_ERROR_CODES as readonly string[]).includes(code)
}

/**
 * A terminal payment reply: the payment on a 2xx, a TerminalPaymentError for the route's codes
 * on a 4xx (and IDENTITY_UNAVAILABLE on its 503), and the generic reading otherwise.
 */
function readTerminalPayment(reply: Reply): TerminalPayment {
  const data = reply.envelope['data']
  if (reply.status < 300 && isPlainObject(data) && typeof data['id'] === 'string' && typeof data['status'] === 'string') {
    return withMeta(toTerminalPayment(data), reply)
  }

  const errorCode = stringOr(reply.error['code'], '')
  if (
    errorCode !== '' &&
    isTerminalPaymentErrorCode(errorCode) &&
    ((reply.status >= 400 && reply.status < 500) || (reply.status >= 500 && errorCode === 'IDENTITY_UNAVAILABLE'))
  ) {
    throw withRequestId(
      new TerminalPaymentError(
        reply.status,
        errorCode,
        stringOr(reply.error['message'], 'The terminal payment request was refused.'),
        reply.envelope,
      ),
      reply.requestId,
    )
  }
  if (reply.status >= 400) {
    throw rejection(reply)
  }
  throw withRequestId(
    new ApiError(reply.status, 'The API answered the terminal payment without a payment body', undefined, reply.envelope),
    reply.requestId,
  )
}

function isTerminalPaymentErrorCode(code: string): code is TerminalPaymentErrorCode {
  return (TERMINAL_PAYMENT_ERROR_CODES as readonly string[]).includes(code)
}

const FINAL_TERMINAL_PAYMENT_STATUSES: ReadonlySet<string> = new Set(TERMINAL_PAYMENT_FINAL_STATUSES)

function isFinalTerminalPaymentStatus(status: string): boolean {
  return FINAL_TERMINAL_PAYMENT_STATUSES.has(status)
}

/** Passes the payment through as sent: absent fields stay absent, unknown fields and statuses survive. */
function toTerminalPayment(data: Record<string, unknown>): TerminalPayment {
  const { cancelReason, ...rest } = data
  return {
    ...rest,
    ...(typeof cancelReason === 'string' ? { cancelReason } : {}),
    id: String(data['id']),
    status: stringOr(data['status'], ''),
    tid: stringOr(data['tid'], ''),
    amount: numberOr(data['amount'], 0),
    currency: stringOr(data['currency'], ''),
    terminalReference: stringOr(data['terminalReference'], ''),
    createdAt: stringOr(data['createdAt'], ''),
    expiresAt: stringOr(data['expiresAt'], ''),
  }
}

/**
 * The refund as one shape: the gateway omits amount, failureCode, failureMessage and
 * completedAt when they are null, so read absent as null.
 */
function toRefund(data: Record<string, unknown>): Refund {
  return {
    ...data,
    refundId: String(data['refundId']),
    transactionId: stringOr(data['transactionId'], ''),
    status: stringOr(data['status'], ''),
    amount: typeof data['amount'] === 'number' ? data['amount'] : null,
    currency: stringOr(data['currency'], ''),
    failureCode: typeof data['failureCode'] === 'string' ? data['failureCode'] : null,
    failureMessage: typeof data['failureMessage'] === 'string' ? data['failureMessage'] : null,
    completedAt: typeof data['completedAt'] === 'string' ? data['completedAt'] : null,
  }
}

/** Storefront refusals keep their own error on sessions and charges alike. */
function isStorefrontErrorCode(code: string): code is StorefrontErrorCode {
  return (STOREFRONT_ERROR_CODES as readonly string[]).includes(code)
}

/** A generic server code the route does not document as its own. */
function isGenericServerCode(code: string, routeCodes: readonly string[]): boolean {
  return GENERIC_SERVER_ERROR_CODES.has(code) && !routeCodes.includes(code)
}

/**
 * The charge body as one shape: the gateway omits declineClass and declineCode when they
 * are null (every 201, and a 502 CHARGE_FAILED row), so read absent as null. Anything
 * else the gateway sends is carried through.
 */
function toCharge(data: Record<string, unknown>): PaymentMethodCharge {
  return {
    ...data,
    chargeId: String(data['chargeId']),
    status: stringOr(data['status'], ''),
    declineClass: typeof data['declineClass'] === 'string' ? data['declineClass'] : null,
    declineCode: typeof data['declineCode'] === 'string' ? data['declineCode'] : null,
    transactionId: stringOr(data['transactionId'], ''),
    agreementId: typeof data['agreementId'] === 'string' ? data['agreementId'] : null,
    sequence: typeof data['sequence'] === 'number' ? data['sequence'] : 0,
  }
}

/**
 * Same rule for the card on file: brand, last4 and the expiry are absent when unreported,
 * and retiredReason is absent unless the platform retired the card.
 */
function toStoredPaymentMethod(data: Record<string, unknown>): StoredPaymentMethod {
  return {
    ...data,
    id: stringOr(data['id'], ''),
    brand: typeof data['brand'] === 'string' ? data['brand'] : null,
    last4: typeof data['last4'] === 'string' ? data['last4'] : null,
    expiryMonth: typeof data['expiryMonth'] === 'number' ? data['expiryMonth'] : null,
    expiryYear: typeof data['expiryYear'] === 'number' ? data['expiryYear'] : null,
    status: stringOr(data['status'], ''),
    retiredReason: typeof data['retiredReason'] === 'string' ? data['retiredReason'] : null,
  }
}

/** The checks shared by every request that moves money: amount, currency, orderReference. */
function validateMoneyParams(
  params: { amount?: number; currency: string; orderReference: string },
  verifyOnly = false,
): void {
  const requiredFields = verifyOnly
    ? (['currency', 'orderReference'] as const)
    : (['amount', 'currency', 'orderReference'] as const)
  for (const required of requiredFields) {
    if (params?.[required] === undefined || params[required] === null) {
      throw new TypeError(`Missing required parameter: ${required}`)
    }
  }
  if (verifyOnly) {
    // The platform sets the verification amount, so the gateway takes 0 or nothing.
    if (params.amount !== undefined && params.amount !== 0) {
      throw new TypeError('amount must be 0 or left out with verifyOnly: the platform sets the verification amount')
    }
  } else if (!Number.isSafeInteger(params.amount) || (params.amount as number) <= 0) {
    throw new TypeError(
      'amount must be a positive integer in MINOR units (e.g. 2500 for 25.00 EUR)',
    )
  }

  if (typeof params.currency !== 'string' || !CURRENCY_PATTERN.test(params.currency)) {
    throw new TypeError('currency must be a three-letter uppercase ISO 4217 code, e.g. EUR')
  }
  if (typeof params.orderReference !== 'string' || params.orderReference === '') {
    throw new TypeError('orderReference must be a non-empty string')
  }
  if (countCodePoints(params.orderReference) > MAX_FIELD_CODE_POINTS) {
    throw new TypeError(
      `orderReference must be at most ${MAX_FIELD_CODE_POINTS} characters`,
    )
  }
}

/** Splits idempotencyKey (required) off the params and encodes the rest as given. */
function prepareKeyedBody(params: Record<string, unknown>): { idempotencyKey: string; body: string } {
  if (!isPlainObject(params)) {
    throw new TypeError('params must be an object')
  }
  const { idempotencyKey: providedKey, ...bodyParams } = params
  return { idempotencyKey: normalizeIdempotencyKey(providedKey), body: encodeBody(bodyParams) }
}

/** envelope.data of a 2xx reply when it is an object; the rejection otherwise. */
function readObject(reply: Reply, what: string): Record<string, unknown> {
  const data = reply.envelope['data']
  if (reply.status < 300 && isPlainObject(data)) {
    return data
  }
  if (reply.status >= 400) {
    throw rejection(reply)
  }
  throw withRequestId(
    new ApiError(reply.status, `The API answered without a ${what} body`, undefined, reply.envelope),
    reply.requestId,
  )
}

/** The objects in envelope.data of a 2xx reply when it is an array; the rejection otherwise. */
function readArray(reply: Reply, what: string): Record<string, unknown>[] {
  const data = reply.envelope['data']
  if (reply.status < 300 && Array.isArray(data)) {
    return data.filter(isPlainObject)
  }
  if (reply.status >= 400) {
    throw rejection(reply)
  }
  throw withRequestId(
    new ApiError(reply.status, `The API answered without a ${what}`, undefined, reply.envelope),
    reply.requestId,
  )
}

function toPlan(data: Record<string, unknown>): Plan {
  return {
    ...data,
    id: stringOr(data['id'], ''),
    name: stringOr(data['name'], ''),
    amount: numberOr(data['amount'], 0),
    currency: stringOr(data['currency'], ''),
    intervalUnit: stringOr(data['intervalUnit'], ''),
    intervalCount: numberOr(data['intervalCount'], 1),
    periodCount: numberOrNull(data['periodCount']),
    trialDays: numberOr(data['trialDays'], 0),
    status: stringOr(data['status'], ''),
    cancelUrl: stringOrNull(data['cancelUrl']),
    createdAt: stringOr(data['createdAt'], ''),
    archivedAt: stringOrNull(data['archivedAt']),
  }
}

function toAgreement(data: Record<string, unknown>): Agreement {
  const consent = data['consent']
  return {
    ...data,
    id: stringOr(data['id'], ''),
    planId: stringOr(data['planId'], ''),
    customerReference: stringOr(data['customerReference'], ''),
    storedPaymentMethodId: stringOrNull(data['storedPaymentMethodId']),
    status: stringOr(data['status'], ''),
    amount: numberOr(data['amount'], 0),
    maxAmountPerPeriod: numberOrNull(data['maxAmountPerPeriod']),
    currency: stringOr(data['currency'], ''),
    intervalUnit: stringOr(data['intervalUnit'], ''),
    intervalCount: numberOr(data['intervalCount'], 1),
    periodCount: numberOrNull(data['periodCount']),
    trialDays: numberOr(data['trialDays'], 0),
    nextChargeAt: stringOrNull(data['nextChargeAt']),
    pastDueReason: stringOrNull(data['pastDueReason']),
    pastDueAt: stringOrNull(data['pastDueAt']),
    consent: isPlainObject(consent)
      ? {
          ...consent,
          textVersion: stringOr(consent['textVersion'], ''),
          acceptedAt: stringOrNull(consent['acceptedAt']),
          ip: stringOr(consent['ip'], ''),
          receivedAt: stringOrNull(consent['receivedAt']),
          receivedFromIp: stringOrNull(consent['receivedFromIp']),
        }
      : null,
    version: numberOr(data['version'], 1),
    sequence: numberOr(data['sequence'], 0),
    createdAt: stringOr(data['createdAt'], ''),
    activatedAt: stringOrNull(data['activatedAt']),
    cancelledAt: stringOrNull(data['cancelledAt']),
  }
}

const SETTLED_DATE_PARAMS = new Set(['settledFrom', 'settledTo'])

/** The query string of a transaction list: '?from=...&to=...', every given parameter as given. */
function transactionQuery(params: ListTransactionsParams): string {
  if (!isPlainObject(params)) {
    throw new TypeError('params must be an object with from and to')
  }
  const search = new URLSearchParams()
  for (const [name, value] of Object.entries(params)) {
    if (value === undefined || value === null) {
      continue
    }
    if (value instanceof Date) {
      if (Number.isNaN(value.getTime())) {
        throw new TypeError(`${name} must be a valid Date`)
      }
      // A settlement window takes a date only: the API refuses a time of day.
      search.append(name, SETTLED_DATE_PARAMS.has(name) ? value.toISOString().slice(0, 10) : value.toISOString())
      continue
    }
    search.append(name, String(value))
  }
  for (const name of ['from', 'to']) {
    if ((search.get(name) ?? '') === '') {
      throw new TypeError(`${name} is required: an ISO 8601 UTC instant or a Date`)
    }
  }
  return `?${search.toString()}`
}

function toTransaction(data: Record<string, unknown>): Transaction {
  return {
    ...data,
    transactionId: stringOr(data['transactionId'], ''),
    orderReference: stringOrNull(data['orderReference']),
    type: stringOr(data['type'], ''),
    status: stringOr(data['status'], ''),
    amount: numberOr(data['amount'], 0),
    currency: stringOr(data['currency'], ''),
    createdAt: stringOr(data['createdAt'], ''),
    completedAt: stringOrNull(data['completedAt']),
    storedPaymentMethodId: stringOrNull(data['storedPaymentMethodId']),
    refundedAmount: numberOrNull(data['refundedAmount']),
    fee: numberOrNull(data['fee']),
    netAmount: numberOrNull(data['netAmount']),
    settledAt: stringOrNull(data['settledAt']),
    payoutId: stringOrNull(data['payoutId']),
  }
}

function toWebhookEndpoint(data: Record<string, unknown>): WebhookEndpoint {
  const events = data['events']
  // The list has no secret, and a created endpoint gets its own below: never pass one through.
  const { secret: _secret, ...rest } = data
  return {
    ...rest,
    id: stringOr(data['id'], ''),
    url: stringOr(data['url'], ''),
    events: Array.isArray(events) ? events.filter((event): event is string => typeof event === 'string') : [],
    status: stringOr(data['status'], ''),
    createdAt: stringOr(data['createdAt'], ''),
  }
}

function normalizeWebhookId(webhookId: unknown): string {
  // The API signs the id in lowercase hyphenated form.
  const normalized = String(webhookId ?? '').trim().toLowerCase()
  if (!UUID_PATTERN.test(normalized)) {
    throw new TypeError('webhookId must be the endpoint id returned by createWebhookEndpoint() or listWebhookEndpoints()')
  }
  return normalized
}

function normalizeHandle(value: unknown, name: string, hint: string): string {
  const normalized = String(value ?? '').trim()
  if (!HANDLE_PATTERN.test(normalized)) {
    throw new TypeError(`${name} must be ${hint}`)
  }
  return normalized
}

function normalizePaymentMethodId(paymentMethodId: unknown): string {
  const normalized = String(paymentMethodId ?? '').trim()
  if (!PAYMENT_METHOD_ID_PATTERN.test(normalized)) {
    throw new TypeError('paymentMethodId must be the id from getStatus().storedPaymentMethod')
  }
  // The API signs a pm_ id in lowercase, so an id typed in uppercase would fail the signature.
  return STORED_PAYMENT_METHOD_ID_PATTERN.test(normalized) ? normalized.toLowerCase() : normalized
}

/** The payment id goes into the signed path in the lowercase hyphenated form the gateway signs. */
function normalizeTransactionId(transactionId: unknown): string {
  const normalized = String(transactionId ?? '').trim().toLowerCase()
  if (!UUID_PATTERN.test(normalized)) {
    throw new TypeError('transactionId must be the payment UUID returned by createCheckoutSession() or a charge')
  }
  return normalized
}

/** The terminal payment id goes into the signed path in the lowercase hyphenated form the gateway signs. */
function normalizeTerminalPaymentId(id: unknown): string {
  const normalized = String(id ?? '').trim().toLowerCase()
  if (!UUID_PATTERN.test(normalized)) {
    throw new TypeError('id must be the terminal payment id returned by createTerminalPayment()')
  }
  return normalized
}

function normalizeRefundId(refundId: unknown): string {
  const normalized = String(refundId ?? '').trim()
  if (!REFUND_ID_PATTERN.test(normalized)) {
    throw new TypeError('refundId must be the refundId returned by createRefund()')
  }
  return normalized
}

function encodeBody(bodyParams: Record<string, unknown>): string {
  let body: string
  try {
    body = JSON.stringify(bodyParams)
  } catch {
    throw new TypeError('Request parameters are not JSON-encodable')
  }
  if (typeof body !== 'string') {
    throw new TypeError('Request parameters are not JSON-encodable')
  }
  return body
}

/**
 * Requires a base URL, strips whitespace and trailing slashes, and refuses anything that
 * would put a signed request on the wire in the clear. There is no default: a missing
 * value (an unset environment variable, say) must not quietly send sandbox credentials to
 * production. http:// is allowed only for the loopback names a developer runs a local
 * gateway on; everywhere else the API key id, timestamp and signature would be readable
 * by anything on the path, and the reply would be forgeable.
 */
/**
 * `dominaite-node/<version> (node <version>)`, then the caller's suffix after one space. The
 * operating system is left out on purpose. A suffix with a control character is refused: it
 * would let a caller split the header.
 */
function buildUserAgent(suffix: string | undefined | null): string {
  const base = `dominaite-node/${SDK_VERSION} (node ${process.versions.node})`
  if (suffix === undefined || suffix === null) {
    return base
  }
  if (typeof suffix !== 'string') {
    throw new TypeError('userAgent must be a string')
  }
  if (/[\u0000-\u001f\u007f]/.test(suffix)) {
    throw new TypeError('userAgent must not contain control characters')
  }
  const trimmed = suffix.trim()
  return trimmed === '' ? base : `${base} ${trimmed}`
}

function normalizeBaseUrl(baseUrl: string | undefined | null): string {
  if (baseUrl === undefined || baseUrl === null) {
    throw new TypeError(BASE_URL_REQUIRED)
  }
  if (typeof baseUrl !== 'string') {
    throw new TypeError('baseUrl must be a URL string')
  }

  const trimmed = baseUrl.trim().replace(/\/+$/, '')
  if (trimmed === '') {
    throw new TypeError(BASE_URL_REQUIRED)
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new TypeError(`baseUrl must be an absolute URL, got: ${baseUrl}`)
  }

  if (parsed.protocol === 'https:') {
    return trimmed
  }
  if (parsed.protocol === 'http:' && PLAINTEXT_ALLOWED_HOSTS.has(parsed.hostname)) {
    return trimmed
  }

  throw new TypeError(
    `baseUrl must use https:// (got ${parsed.protocol}//${parsed.host}). ` +
      'Plain http is accepted only for localhost, 127.0.0.1 and ::1.',
  )
}

/**
 * Reads the body with a hard byte ceiling so a wrong or hostile host on the other end
 * cannot make the SDK buffer until the process dies. Counts the bytes as they arrive
 * rather than trusting Content-Length, which the sender controls.
 */
async function readBoundedText(response: Response): Promise<string> {
  const body = response.body as ReadableStream<Uint8Array> | null | undefined
  if (!body || typeof body.getReader !== 'function') {
    // A fetch implementation with no readable stream. Nothing to meter incrementally, so
    // the best available check is the buffer it hands back.
    const text = await response.text()
    if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) {
      throw oversizedBody()
    }
    return text
  }

  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8')
  let total = 0
  let text = ''

  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) {
        break
      }
      total += value.byteLength
      if (total > MAX_RESPONSE_BYTES) {
        throw oversizedBody()
      }
      text += decoder.decode(value, { stream: true })
    }
  } finally {
    // Releases the socket whether we finished or bailed out at the ceiling.
    reader.cancel().catch(() => {})
  }

  return text + decoder.decode()
}

/**
 * An answer that did arrive but was too large to read. Not retried: the API acted on the
 * call, so a retry would only replay it. Callers see a plain TransportError.
 */
class OversizedBodyError extends TransportError {
  constructor(message: string) {
    super(message)
    this.name = 'TransportError'
  }
}

function oversizedBody(): TransportError {
  return new OversizedBodyError(
    `The Dominaite API response exceeded the ${MAX_RESPONSE_BYTES} byte limit and was not read. ` +
      'Check your baseUrl and any proxy in front of it, then retry with the same idempotency key.',
  )
}

/**
 * Retry-After as whole seconds, or null. The header may also carry an HTTP date; this SDK
 * does not translate one, and says so on RateLimitError rather than guessing a number.
 */
function parseRetryAfterSeconds(value: string | null | undefined): number | null {
  if (typeof value !== 'string') {
    return null
  }
  const trimmed = value.trim()
  if (!/^[0-9]+$/.test(trimmed)) {
    return null
  }
  const seconds = Number(trimmed)
  return Number.isSafeInteger(seconds) ? seconds : null
}

/**
 * Puts the reply's request id on a result as a read-only, non-enumerable requestId: it is
 * there to read, and stays out of JSON.stringify, object spreads and deep equality.
 */
function withMeta<T extends object>(value: T, reply: Reply): T {
  Object.defineProperty(value, 'requestId', { value: reply.requestId, enumerable: false, configurable: true })
  return value
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringOr(value: unknown, fallback: string): string {
  return typeof value === 'string' && value !== '' ? value : fallback
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' ? value : fallback
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' ? value : null
}

function describe(error: unknown): string {
  if (error instanceof Error) {
    return error.name === 'TimeoutError' ? 'request timed out' : error.message
  }
  return String(error)
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
