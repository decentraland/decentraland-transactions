// Stub the Squid SDK at the module level so AxelarProvider's constructor does
// not attempt network calls during init(). Tests replace `provider.squid`
// with a per-case mock to control getRoute responses.
jest.mock('@0xsquid/sdk', () => ({
  Squid: jest.fn().mockImplementation(() => ({
    initialized: false,
    init: jest.fn().mockResolvedValue(undefined),
    getRoute: jest.fn(),
    chains: [],
    tokens: []
  }))
}))

import { AxelarProvider } from '../src/crossChain/AxelarProvider'
import {
  InsufficientLiquidityError,
  MAX_QUOTE_ITERATIONS,
  MAX_RATE_LIMIT_RETRIES,
  MAX_RATE_LIMIT_WAIT,
  QUOTE_INTERVAL,
  SAFETY_MARGIN_BPS
} from '../src/crossChain/utils'

describe('AxelarProvider', () => {
  describe('#getSafeRoute', () => {
    let provider: AxelarProvider
    let mockGetRoute: jest.Mock

    // The trade size used across most tests; chosen to make the slippage math
    // easy to follow (price = 1000, requiredMin = 1005, maxFromAmount = 1050).
    const initialFromAmount = '1000'
    const destinationPrice = '1000'

    // Minimum delivery that satisfies requiredMin = price × (1 + 0.5%) = 1005.
    const SUFFICIENT_TO_AMOUNT_MIN = '1005'

    function buildRouteRequest(
      fromAmount: string = initialFromAmount,
      extra: Record<string, unknown> = {}
    ) {
      return {
        fromAddress: '0x0000000000000000000000000000000000000001',
        fromAmount,
        fromToken: '0x0000000000000000000000000000000000000002',
        fromChain: '1',
        toToken: '0x0000000000000000000000000000000000000003',
        toChain: '137',
        toAddress: '0x0000000000000000000000000000000000000004',
        enableBoost: true,
        postHook: { calls: [] },
        ...extra
      } as any
    }

    function fakeRouteResponse(toAmountMin: string) {
      return {
        route: {
          estimate: { toAmount: toAmountMin, toAmountMin },
          params: { fromAmount: '0' }
        }
      }
    }

    // Helper: invoke the private method via cast. Encapsulation is enforced
    // at the type level for callers; tests need direct access to exercise
    // every branch without standing up the full destination-call mocks.
    // Runs the waits between quotes, which use fake timers.
    async function callGetSafeRoute(
      request: ReturnType<typeof buildRouteRequest>,
      price: string = destinationPrice
    ): Promise<any> {
      const route = (provider as any).getSafeRoute(request, price)
      route.catch(() => undefined) // The caller handles it once the timers ran
      await jest.runAllTimersAsync()
      return route
    }

    function rateLimitError(retryAfter?: number) {
      return Object.assign(new Error('Request failed with status code 429'), {
        response: { status: 429, data: { retryAfter } }
      })
    }

    beforeEach(() => {
      jest.useFakeTimers()
      provider = new AxelarProvider('http://test.invalid')
      mockGetRoute = jest.fn()
      // Replace the squid instance with a minimal mock; the real one is also
      // calling init() in the background which we don't need for these tests.
      ;(provider as any).squid = {
        initialized: true,
        getRoute: mockGetRoute
      }
    })

    afterEach(() => {
      jest.useRealTimers()
      jest.clearAllMocks()
    })

    describe('when a larger amount gets a slightly worse price', () => {
      beforeEach(() => {
        // Delivers 98% of the amount, minus a price impact that grows with it
        mockGetRoute.mockImplementation(({ fromAmount }) => {
          const amount = Number(fromAmount)
          return Promise.resolve(
            fakeRouteResponse(
              String(Math.floor(amount * (0.98 - (amount / 1e9) * 0.02)))
            )
          )
        })
      })

      it('should get a sufficient route on the second quote', async () => {
        const route = await callGetSafeRoute(
          buildRouteRequest('1000000000'),
          '960000000'
        )

        expect(Number(route.route.estimate.toAmountMin)).toBeGreaterThanOrEqual(
          964800000
        )
        expect(mockGetRoute).toHaveBeenCalledTimes(2)
      })
    })

    describe('when the bump only exceeds the max because of its margin', () => {
      beforeEach(() => {
        // 1000 × 1003.995 / 957 = 1049.1, and 1050.2 with the margin. The max is 1050
        mockGetRoute
          .mockResolvedValueOnce(fakeRouteResponse('957000000'))
          .mockResolvedValueOnce(fakeRouteResponse('1005000000'))
      })

      it('should quote the max amount', async () => {
        await callGetSafeRoute(buildRouteRequest('1000000000'), '999000000')

        expect(mockGetRoute).toHaveBeenLastCalledWith(
          expect.objectContaining({ fromAmount: '1050000000' })
        )
      })
    })

    describe('when more than one quote is needed', () => {
      let startTimes: number[]

      beforeEach(() => {
        startTimes = []
        mockGetRoute.mockImplementation(() => {
          startTimes.push(Date.now())
          return Promise.resolve(
            fakeRouteResponse(startTimes.length === 1 ? '990' : '1005')
          )
        })
      })

      it('should wait between them to stay within the rate limit', async () => {
        await callGetSafeRoute(buildRouteRequest())

        expect(startTimes[1] - startTimes[0]).toBe(QUOTE_INTERVAL)
      })
    })

    describe('when several routes are requested at the same time', () => {
      let startTimes: number[]
      let gaps: () => number[]

      beforeEach(() => {
        startTimes = []
        gaps = () => startTimes.slice(1).map((time, i) => time - startTimes[i])
      })

      describe('and Squid accepts all the quotes', () => {
        beforeEach(() => {
          mockGetRoute.mockImplementation(() => {
            startTimes.push(Date.now())
            return Promise.resolve(fakeRouteResponse(SUFFICIENT_TO_AMOUNT_MIN))
          })
        })

        it('should give each quote its own turn', async () => {
          await Promise.all([
            callGetSafeRoute(buildRouteRequest()),
            callGetSafeRoute(buildRouteRequest()),
            callGetSafeRoute(buildRouteRequest())
          ])

          expect(gaps()).toEqual([QUOTE_INTERVAL, QUOTE_INTERVAL])
        })
      })

      describe('and Squid rejects the first quote for exceeding the rate limit', () => {
        beforeEach(() => {
          mockGetRoute.mockImplementation(() => {
            startTimes.push(Date.now())
            return startTimes.length === 1
              ? Promise.reject(rateLimitError(1))
              : Promise.resolve(fakeRouteResponse(SUFFICIENT_TO_AMOUNT_MIN))
          })
        })

        it('should repeat it after the turns already taken', async () => {
          await Promise.all([
            callGetSafeRoute(buildRouteRequest()),
            callGetSafeRoute(buildRouteRequest()),
            callGetSafeRoute(buildRouteRequest())
          ])

          expect(gaps()).toEqual([
            QUOTE_INTERVAL,
            QUOTE_INTERVAL,
            QUOTE_INTERVAL
          ])
        })
      })
    })

    describe('when Squid rejects a quote for exceeding the rate limit', () => {
      let startTimes: number[]
      let retryAfter: number | undefined

      beforeEach(() => {
        startTimes = []
        mockGetRoute.mockImplementation(() => {
          startTimes.push(Date.now())
          return startTimes.length === 1
            ? Promise.reject(rateLimitError(retryAfter))
            : Promise.resolve(fakeRouteResponse(SUFFICIENT_TO_AMOUNT_MIN))
        })
      })

      describe('and it says how long to wait', () => {
        beforeEach(() => {
          retryAfter = 3
        })

        it('should repeat the quote after that time', async () => {
          await callGetSafeRoute(buildRouteRequest())

          expect(startTimes[1] - startTimes[0]).toBe(3000)
        })

        it('should repeat it with the same amount', async () => {
          await callGetSafeRoute(buildRouteRequest())

          expect(mockGetRoute).toHaveBeenLastCalledWith(
            expect.objectContaining({ fromAmount: initialFromAmount })
          )
        })
      })

      describe('and it does not say how long to wait', () => {
        beforeEach(() => {
          retryAfter = undefined
        })

        it('should repeat the quote after the usual interval', async () => {
          await callGetSafeRoute(buildRouteRequest())

          expect(startTimes[1] - startTimes[0]).toBe(QUOTE_INTERVAL)
        })
      })

      describe('and it asks for a wait that is too long', () => {
        beforeEach(() => {
          retryAfter = MAX_RATE_LIMIT_WAIT / 1000 + 1
        })

        it('should throw the error of Squid without repeating the quote', async () => {
          await expect(callGetSafeRoute(buildRouteRequest())).rejects.toThrow(
            'Request failed with status code 429'
          )
          expect(mockGetRoute).toHaveBeenCalledTimes(1)
        })
      })
    })

    describe('when Squid keeps rejecting the quote for exceeding the rate limit', () => {
      beforeEach(() => {
        mockGetRoute.mockImplementation(() => Promise.reject(rateLimitError(1)))
      })

      it('should throw the error of Squid after the last retry', async () => {
        await expect(callGetSafeRoute(buildRouteRequest())).rejects.toThrow(
          'Request failed with status code 429'
        )
        expect(mockGetRoute).toHaveBeenCalledTimes(1 + MAX_RATE_LIMIT_RETRIES)
      })
    })

    describe('when Squid fails with another status', () => {
      beforeEach(() => {
        mockGetRoute.mockImplementation(() =>
          Promise.reject(
            Object.assign(new Error('Request failed with status code 500'), {
              response: { status: 500, data: {} }
            })
          )
        )
      })

      it('should throw the error of Squid without repeating the quote', async () => {
        await expect(callGetSafeRoute(buildRouteRequest())).rejects.toThrow(
          'Request failed with status code 500'
        )
        expect(mockGetRoute).toHaveBeenCalledTimes(1)
      })
    })

    describe('when the quote fails for another reason', () => {
      beforeEach(() => {
        mockGetRoute.mockImplementation(() =>
          Promise.reject(new Error('Price impact is above 6%'))
        )
      })

      it('should throw the error of Squid without repeating the quote', async () => {
        await expect(callGetSafeRoute(buildRouteRequest())).rejects.toThrow(
          'Price impact is above 6%'
        )
        expect(mockGetRoute).toHaveBeenCalledTimes(1)
      })
    })

    describe('when toAmountMin meets requiredMin on the first quote', () => {
      it('should return the route without re-quoting', async () => {
        mockGetRoute.mockResolvedValueOnce(
          fakeRouteResponse(SUFFICIENT_TO_AMOUNT_MIN)
        )

        const route = await callGetSafeRoute(buildRouteRequest())

        expect(route).toBeDefined()
        expect(mockGetRoute).toHaveBeenCalledTimes(1)
      })
    })

    describe('when the first quote is short but the bumped quote meets requiredMin', () => {
      it('should return the second route after bumping fromAmount', async () => {
        mockGetRoute
          .mockResolvedValueOnce(fakeRouteResponse('990'))
          .mockResolvedValueOnce(fakeRouteResponse(SUFFICIENT_TO_AMOUNT_MIN))

        const route = await callGetSafeRoute(buildRouteRequest())

        expect(route).toBeDefined()
        expect(mockGetRoute).toHaveBeenCalledTimes(2)

        const firstFromAmount = BigInt(mockGetRoute.mock.calls[0][0].fromAmount)
        const secondFromAmount = BigInt(
          mockGetRoute.mock.calls[1][0].fromAmount
        )
        expect(secondFromAmount).toBeGreaterThan(firstFromAmount)
      })
    })

    describe('when toAmountMin remains just below requiredMin every iteration', () => {
      it('should call squid.getRoute MAX_QUOTE_ITERATIONS times and throw InsufficientLiquidityError', async () => {
        // Mock toAmountMin = 1003 (below 1005) but high enough that the bump
        // stays under maxFromAmount (1050) on every iteration. Bump factor =
        // 1005 / 1003 ≈ 1.002, so fromAmount grows by ~0.2% per call and
        // never reaches the 5% cap before iterations are exhausted.
        mockGetRoute.mockResolvedValue(fakeRouteResponse('1003'))

        await expect(callGetSafeRoute(buildRouteRequest())).rejects.toThrow(
          InsufficientLiquidityError
        )
        expect(mockGetRoute).toHaveBeenCalledTimes(MAX_QUOTE_ITERATIONS)
      })
    })

    describe('when the proportional bump on the first iteration would exceed MAX_FROM_AMOUNT_INCREASE_BPS', () => {
      it('should throw InsufficientLiquidityError after a single quote', async () => {
        // toAmountMin = 100 → bump = 1000 × 1005 / 100 = 10050, which is far
        // above maxFromAmount = 1050.
        mockGetRoute.mockResolvedValueOnce(fakeRouteResponse('100'))

        const errPromise = callGetSafeRoute(buildRouteRequest())

        await expect(errPromise).rejects.toThrow(InsufficientLiquidityError)
        expect(mockGetRoute).toHaveBeenCalledTimes(1)
      })
    })

    describe('when liquidity degrades on a later iteration so the bump exceeds the max', () => {
      it('should throw InsufficientLiquidityError mid-loop without exhausting iterations', async () => {
        // First quote: tiny shortfall → small bump (~0.2%), keeps going.
        // Second quote: liquidity collapses → bump would be ~6.6%, over cap.
        mockGetRoute
          .mockResolvedValueOnce(fakeRouteResponse('1003')) // small shortfall
          .mockResolvedValueOnce(fakeRouteResponse('950')) // big shortfall

        await expect(callGetSafeRoute(buildRouteRequest())).rejects.toThrow(
          InsufficientLiquidityError
        )
        expect(mockGetRoute).toHaveBeenCalledTimes(2)
      })
    })

    describe('when Squid returns a degenerate route with toAmountMin = 0', () => {
      it('should throw InsufficientLiquidityError without dividing by zero', async () => {
        mockGetRoute.mockResolvedValueOnce(fakeRouteResponse('0'))

        await expect(callGetSafeRoute(buildRouteRequest())).rejects.toThrow(
          InsufficientLiquidityError
        )
        expect(mockGetRoute).toHaveBeenCalledTimes(1)
      })
    })

    describe('when the request includes slippage', () => {
      it('should forward a non-zero slippage to squid.getRoute', async () => {
        mockGetRoute.mockResolvedValueOnce(
          fakeRouteResponse(SUFFICIENT_TO_AMOUNT_MIN)
        )

        await callGetSafeRoute(buildRouteRequest('1000', { slippage: 0.5 }))

        expect(mockGetRoute).toHaveBeenCalledWith(
          expect.objectContaining({ slippage: 0.5 })
        )
      })

      it('should forward slippage = 0 instead of dropping it', async () => {
        mockGetRoute.mockResolvedValueOnce(
          fakeRouteResponse(SUFFICIENT_TO_AMOUNT_MIN)
        )

        await callGetSafeRoute(buildRouteRequest('1000', { slippage: 0 }))

        expect(mockGetRoute).toHaveBeenCalledWith(
          expect.objectContaining({ slippage: 0 })
        )
      })
    })

    describe('when the requiredMin is computed', () => {
      it('should apply SAFETY_MARGIN_BPS on top of the destination price', async () => {
        // For price = 10000 and SAFETY_MARGIN_BPS = 50 (0.5%), requiredMin
        // becomes 10050. A toAmountMin of 10049 should fail and trigger a
        // bump; 10050 should succeed without bumping.
        const price = '10000'
        const justBelow = String(
          10000 + Math.floor((10000 * SAFETY_MARGIN_BPS) / 10000) - 1
        )
        const exactly = String(
          10000 + Math.floor((10000 * SAFETY_MARGIN_BPS) / 10000)
        )

        mockGetRoute
          .mockResolvedValueOnce(fakeRouteResponse(justBelow))
          .mockResolvedValueOnce(fakeRouteResponse(exactly))

        const route = await callGetSafeRoute(
          buildRouteRequest(initialFromAmount),
          price
        )

        expect(route).toBeDefined()
        expect(mockGetRoute).toHaveBeenCalledTimes(2)
      })
    })
  })
})

describe('InsufficientLiquidityError', () => {
  describe('when constructed and re-thrown across the prototype chain', () => {
    it('should remain detectable via instanceof after extending Error', () => {
      const err = new InsufficientLiquidityError('100', '200', '300')

      expect(err).toBeInstanceOf(InsufficientLiquidityError)
      expect(err).toBeInstanceOf(Error)
    })

    it('should expose the failure context as readonly fields', () => {
      const err = new InsufficientLiquidityError('100', '200', '300')

      expect(err.toAmountMin).toBe('100')
      expect(err.requiredMin).toBe('200')
      expect(err.maxFromAmount).toBe('300')
      expect(err.name).toBe('InsufficientLiquidityError')
    })
  })
})
