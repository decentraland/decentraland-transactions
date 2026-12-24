export const NATIVE_TOKEN = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE'

// Iterative routing parameters used by AxelarProvider when the destination call
// has a fixed price (trade accept, executeOrder, mint, name register). The lib
// re-quotes Squid until route.estimate.toAmountMin >= price × (1 + safety),
// bumping fromAmount each iteration. If fromAmount would need to grow beyond
// MAX_FROM_AMOUNT_INCREASE_BPS over the caller's value, an
// InsufficientLiquidityError is thrown so the consumer can block the purchase.

// Margin applied on top of the destination price when validating toAmountMin.
// 0.5% absorbs rounding and tiny extra fees that may occur between quote and
// execution.
export const SAFETY_MARGIN_BPS = 50

// Maximum % increase over the caller-provided fromAmount before giving up.
// Acts as the user-facing slippage cap: if the destination chain's MANA pools
// require more than 5% extra MANA on the source chain to guarantee delivery,
// the route is rejected. The marketplace UI can catch
// InsufficientLiquidityError and block the buy button.
export const MAX_FROM_AMOUNT_INCREASE_BPS = 500

// Hard ceiling on re-quote attempts (calls to squid.getRoute). Convergence is
// typically 0–2 calls since toAmountMin scales near-linearly with fromAmount
// for normal trade sizes.
export const MAX_QUOTE_ITERATIONS = 4

// Margin added on top of the proportional bump of fromAmount. A larger trade
// gets a slightly worse price, so raising fromAmount by exactly the shortfall
// lands at or just below requiredMin, and each new quote only gets closer to it.
export const BUMP_MARGIN_BPS = 10

// Squid accepts about one quote per second from the same address and answers
// 429 to the rest, so quotes are started at least this many milliseconds apart.
// It is longer than a second because browsers send a CORS preflight before the
// first quote but not before the next one, which brings them closer.
export const QUOTE_INTERVAL = 1500

// Attempts to repeat a quote that Squid rejected with a 429, and the longest
// wait it can ask for (in milliseconds) before giving up instead.
export const MAX_RATE_LIMIT_RETRIES = 2
export const MAX_RATE_LIMIT_WAIT = 5000

/**
 * Milliseconds to wait before repeating a request that Squid rejected for
 * exceeding its rate limit, or undefined if it failed for any other reason.
 */
export function getRateLimitWait(error: any): number | undefined {
  if (!error || !error.response || error.response.status !== 429) {
    return undefined
  }
  const retryAfter = Number(
    error.response.data && error.response.data.retryAfter
  )
  return Math.max(retryAfter > 0 ? retryAfter * 1000 : 0, QUOTE_INTERVAL)
}

export class InsufficientLiquidityError extends Error {
  public readonly toAmountMin: string
  public readonly requiredMin: string
  public readonly maxFromAmount: string

  constructor(toAmountMin: string, requiredMin: string, maxFromAmount: string) {
    super(
      `Cross-chain route cannot guarantee delivery of ${requiredMin} (got ${toAmountMin} as toAmountMin) within ${maxFromAmount} max fromAmount`
    )
    this.name = 'InsufficientLiquidityError'
    this.toAmountMin = toAmountMin
    this.requiredMin = requiredMin
    this.maxFromAmount = maxFromAmount

    // Restore the prototype chain explicitly so `instanceof` works when
    // TypeScript compiles to ES5 (subclassing Error otherwise loses it).
    Object.setPrototypeOf(this, InsufficientLiquidityError.prototype)
  }
}
