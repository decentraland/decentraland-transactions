import { ethers } from 'ethers'
import { Squid } from '@0xsquid/sdk'
import { SquidCallType, ChainType, ChainCall } from '@0xsquid/sdk/dist/types'
import { Provider } from 'decentraland-connect'
import { ChainId, OnChainTrade } from '@dcl/schemas'
import { OffChainMarketplacePolygon } from '../abis/OffChainMarketplacePolygon'
import { OffChainMarketplaceEthereum } from '../abis/OffChainMarketplaceEthereum'
import { ERC20 } from '../abis/ERC20'
import { DCLControllerV2 } from '../abis/DCLControllerV2'
import { MarketplaceV2 } from '../abis/MarketplaceV2'
import { ERC721 } from '../abis/ERC721'
import { Marketplace } from '../abis/Marketplace'
import { CollectionStore } from '../abis/CollectionStore'
import { getContract } from '../contracts'
import { ContractName } from '../types'
import {
  NATIVE_TOKEN,
  SAFETY_MARGIN_BPS,
  MAX_FROM_AMOUNT_INCREASE_BPS,
  MAX_QUOTE_ITERATIONS,
  BUMP_MARGIN_BPS,
  QUOTE_INTERVAL,
  MAX_RATE_LIMIT_RETRIES,
  MAX_RATE_LIMIT_WAIT,
  getRateLimitWait,
  InsufficientLiquidityError
} from './utils'
import {
  BuyNFTCrossChainData,
  FromAmountParams,
  MintNFTCrossChainData,
  RouteResponse,
  CrossChainProvider,
  RegisterNameCrossChainData
} from './types'

const INTEGRATOR_ID = 'decentraland-sdk'

export class AxelarProvider implements CrossChainProvider {
  public squid: Squid
  public initialized = false
  private nextQuoteAt = 0

  constructor(squidURL: string) {
    this.squid = new Squid({
      baseUrl: squidURL,
      integratorId: INTEGRATOR_ID
    })
    // tslint:disable-next-line
    this.squid.init()
  }

  static getTxLink(txHash: string) {
    return `https://axelarscan.io/gmp/${txHash}`
  }

  async init() {
    if (!this.squid.initialized) {
      await this.squid.init()
      this.initialized = true
    }
  }

  isLibInitialized() {
    return this.squid.initialized
  }

  async getFromAmount(fromAmountParams: FromAmountParams) {
    return this.squid.getFromAmount(fromAmountParams)
  }

  getSupportedTokens() {
    return this.squid.tokens
  }

  getSupportedChains() {
    return this.squid.chains
  }

  async executeRoute(
    route: RouteResponse,
    provider: Provider
  ): Promise<ethers.providers.TransactionReceipt> {
    const signer = new ethers.providers.Web3Provider(provider).getSigner()
    if (!this.squid.initialized) {
      await this.init()
    }

    // @ts-ignore
    // tslint:disable-next-line
    let txResponse: ethers.providers.TransactionResponse | null = (await this.squid.executeRoute(
      {
        route: route.route,
        signer
      }
    )) as ethers.providers.TransactionResponse

    return txResponse.wait()
  }

  async buyNFT(
    provider: Provider,
    buyNFTCrossChainData: BuyNFTCrossChainData
  ): Promise<string> {
    const route = await this.getBuyNFTRoute(buyNFTCrossChainData)
    const tx = await this.executeRoute(route, provider)
    return tx.transactionHash
  }

  async getRegisterNameRoute(
    getRegisterNameCrossChainData: RegisterNameCrossChainData
  ): Promise<RouteResponse> {
    if (!this.squid.initialized) {
      await this.init()
    }
    const {
      fromAddress,
      fromAmount,
      fromChain,
      fromToken,
      toChain,
      toAmount, // the registration price
      enableExpress = true,
      slippage,
      name
    } = getRegisterNameCrossChainData

    const ERC20ContractInterface = new ethers.utils.Interface(ERC20)
    const destinationChainMANA = getContract(ContractName.MANAToken, toChain)
      .address
    const controllerContract = getContract(
      ContractName.DCLControllerV2,
      toChain
    )
    const ControllerV2Interface = new ethers.utils.Interface(DCLControllerV2)
    const isEthereumMainnet = toChain === ChainId.ETHEREUM_MAINNET

    return this.getSafeRoute(
      {
        fromAddress,
        fromAmount,
        fromToken,
        fromChain: fromChain.toString(),
        toToken: destinationChainMANA,
        toChain: toChain.toString(),
        toAddress: controllerContract.address,
        enableBoost: enableExpress,
        ...(slippage !== undefined ? { slippage } : {}),
        postHook: {
          provider: 'Decentraland',
          description: `Buy ${name}`,
          logoURI:
            'https://cdn.decentraland.org/@dcl/marketplace-site/6.41.1/favicon.ico', // use logo from a mkt previous version
          chainType: ChainType.EVM,
          calls: [
            // ===================================
            // Reset MANA allowance to 0 (required by Ethereum MANA token's anti-race condition)
            // Only needed for Ethereum mainnet, Polygon MANA doesn't have this restriction
            // ===================================
            ...(isEthereumMainnet
              ? [
                  {
                    chainType: ChainType.EVM,
                    callType: SquidCallType.DEFAULT,
                    target: destinationChainMANA,
                    value: '0',
                    callData: ERC20ContractInterface.encodeFunctionData(
                      'approve',
                      [controllerContract.address, '0']
                    ),
                    payload: {
                      tokenAddress: NATIVE_TOKEN,
                      inputPos: 0
                    },
                    estimatedGas: '50000'
                  } as ChainCall
                ]
              : []),
            // ===================================
            // Approve MANA to be spent by Decentraland contract
            // ===================================
            {
              chainType: ChainType.EVM,
              callType: SquidCallType.DEFAULT,
              target: destinationChainMANA,
              value: '0',
              callData: ERC20ContractInterface.encodeFunctionData('approve', [
                controllerContract.address,
                toAmount
              ]),
              payload: {
                tokenAddress: NATIVE_TOKEN,
                inputPos: 0
              },
              estimatedGas: '50000'
            },
            // ===================================
            // Register name using the Controller V2 contract
            // ===================================
            {
              chainType: ChainType.EVM,
              callType: SquidCallType.DEFAULT,
              target: controllerContract.address,
              value: '0',
              callData: ControllerV2Interface.encodeFunctionData('register', [
                name,
                fromAddress
              ]),
              payload: {
                tokenAddress: NATIVE_TOKEN,
                inputPos: 0
              },
              estimatedGas: '50000'
            },
            // ===================================
            // Transfer remaining MANA to registerer
            // ===================================
            {
              chainType: ChainType.EVM,
              callType: SquidCallType.FULL_TOKEN_BALANCE,
              target: destinationChainMANA,
              value: '0',
              callData: ERC20ContractInterface.encodeFunctionData('transfer', [
                fromAddress,
                '0'
              ]),
              payload: {
                tokenAddress: destinationChainMANA,
                // This will replace the parameter at index 1 in the encoded Function,
                //  with FULL_TOKEN_BALANCE (instead of "0")
                inputPos: 1
              },
              estimatedGas: '50000'
            }
          ]
        }
      },
      toAmount
    )
  }

  getExecuteOrderCalls({
    destinationChainMANA,
    destinationChainMarketplace,
    toAmount,
    fromAddress,
    collectionAddress,
    tokenId,
    price,
    marketplaceInterface,
    ERC721ContractInterface,
    squidMulticallContract,
    toChain
  }: {
    destinationChainMANA: string
    destinationChainMarketplace: string
    toAmount: string
    fromAddress: string
    collectionAddress: string
    tokenId: string
    price: string
    marketplaceInterface: ethers.utils.Interface
    ERC721ContractInterface: ethers.utils.Interface
    squidMulticallContract: string | undefined
    toChain: ChainId
  }): ChainCall[] {
    const ERC20ContractInterface = new ethers.utils.Interface(ERC20)
    const isEthereumMainnet = toChain === ChainId.ETHEREUM_MAINNET
    return [
      // Reset MANA allowance to 0 (required by Ethereum MANA token's anti-race condition)
      // Only needed for Ethereum mainnet, Polygon MANA doesn't have this restriction
      ...(isEthereumMainnet
        ? [
            {
              chainType: ChainType.EVM,
              callType: SquidCallType.DEFAULT,
              target: destinationChainMANA,
              value: '0',
              callData: ERC20ContractInterface.encodeFunctionData('approve', [
                destinationChainMarketplace,
                '0'
              ]),
              payload: {
                tokenAddress: NATIVE_TOKEN,
                inputPos: 0
              },
              estimatedGas: '50000'
            } as ChainCall
          ]
        : []),
      // Approve MANA to be spent by Decentraland contract
      {
        chainType: ChainType.EVM,
        callType: SquidCallType.DEFAULT,
        target: destinationChainMANA,
        value: '0',
        callData: ERC20ContractInterface.encodeFunctionData('approve', [
          destinationChainMarketplace,
          toAmount
        ]),
        payload: {
          tokenAddress: NATIVE_TOKEN,
          inputPos: 0
        },
        estimatedGas: '50000'
      },
      // EXECUTE ORDER
      {
        chainType: ChainType.EVM,
        callType: SquidCallType.DEFAULT,
        target: destinationChainMarketplace,
        value: '0',
        callData: marketplaceInterface.encodeFunctionData('executeOrder', [
          collectionAddress,
          tokenId,
          price
        ]),

        payload: {
          tokenAddress: NATIVE_TOKEN, // ex `0x`
          inputPos: 0
        },
        estimatedGas: '300000'
      },
      // Transfer NFT to buyer
      {
        chainType: ChainType.EVM,
        callType: SquidCallType.DEFAULT,
        target: collectionAddress,
        value: '0',
        callData: ERC721ContractInterface.encodeFunctionData(
          'safeTransferFrom(address, address, uint256)',
          [squidMulticallContract, fromAddress, tokenId]
        ),
        payload: {
          tokenAddress: NATIVE_TOKEN,
          inputPos: 1
        },
        estimatedGas: '50000'
      },
      // Transfer remaining MANA to buyer
      {
        chainType: ChainType.EVM,
        callType: SquidCallType.FULL_TOKEN_BALANCE,
        target: destinationChainMANA,
        value: '0',
        callData: ERC20ContractInterface.encodeFunctionData('transfer', [
          fromAddress,
          '0'
        ]),
        payload: {
          tokenAddress: destinationChainMANA,
          // This will replace the parameter at index 1 in the encoded Function,
          //  with FULL_TOKEN_BALANCE (instead of "0")
          inputPos: 1
        },
        estimatedGas: '50000'
      }
    ]
  }

  getTradesContractCalls({
    destinationChainMANA,
    destinationChainMarketplace,
    toAmount,
    fromAddress,
    onChainTrade,
    ERC20ContractInterface,
    marketplaceInterface,
    toChain
  }: {
    destinationChainMANA: string
    destinationChainMarketplace: string
    toAmount: string
    fromAddress: string
    onChainTrade: OnChainTrade
    ERC20ContractInterface: ethers.utils.Interface
    marketplaceInterface: ethers.utils.Interface
    toChain: ChainId
  }): ChainCall[] {
    const isEthereumMainnet = toChain === ChainId.ETHEREUM_MAINNET
    return [
      // Reset MANA allowance to 0 (required by Ethereum MANA token's anti-race condition)
      // Only needed for Ethereum mainnet, Polygon MANA doesn't have this restriction
      ...(isEthereumMainnet
        ? [
            {
              chainType: ChainType.EVM,
              callType: SquidCallType.DEFAULT,
              target: destinationChainMANA,
              value: '0',
              callData: ERC20ContractInterface.encodeFunctionData('approve', [
                destinationChainMarketplace,
                '0'
              ]),
              payload: {
                tokenAddress: NATIVE_TOKEN,
                inputPos: 0
              },
              estimatedGas: '50000'
            } as ChainCall
          ]
        : []),
      // Approve MANA to be spent by Decentraland contract
      {
        chainType: ChainType.EVM,
        callType: SquidCallType.DEFAULT,
        target: destinationChainMANA,
        value: '0',
        callData: ERC20ContractInterface.encodeFunctionData('approve', [
          destinationChainMarketplace,
          toAmount
        ]),
        payload: {
          tokenAddress: NATIVE_TOKEN,
          inputPos: 0
        },
        estimatedGas: '50000'
      },
      // ACCEPT TRADE
      {
        chainType: ChainType.EVM,
        callType: SquidCallType.DEFAULT,
        target: destinationChainMarketplace,
        value: '0',
        callData: marketplaceInterface.encodeFunctionData('accept', [
          [onChainTrade]
        ]),

        payload: {
          tokenAddress: NATIVE_TOKEN, // ex `0x`
          inputPos: 0
        },
        estimatedGas: '300000'
      },
      // Transfer remaining MANA to buyer
      {
        chainType: ChainType.EVM,
        callType: SquidCallType.FULL_TOKEN_BALANCE,
        target: destinationChainMANA,
        value: '0',
        callData: ERC20ContractInterface.encodeFunctionData('transfer', [
          fromAddress,
          '0'
        ]),
        payload: {
          tokenAddress: destinationChainMANA,
          // This will replace the parameter at index 1 in the encoded Function,
          //  with FULL_TOKEN_BALANCE (instead of "0")
          inputPos: 1
        },
        estimatedGas: '50000'
      }
    ]
  }

  async getBuyNFTRoute(
    buyNFTCrossChainData: BuyNFTCrossChainData
  ): Promise<RouteResponse> {
    if (!this.squid.initialized) {
      await this.init()
    }
    const {
      fromAddress,
      fromAmount,
      fromChain,
      fromToken,
      toChain,
      toAmount, // the item price
      enableExpress = true, // TODO: check if we need this
      slippage,
      order: { contractAddress, tokenId, price, tradeId },
      fetchTradeData
    } = buyNFTCrossChainData

    const collectionAddress = contractAddress
    const ERC20ContractInterface = new ethers.utils.Interface(ERC20)
    const marketplaceContractABI =
      toChain === ChainId.MATIC_MAINNET
        ? tradeId
          ? OffChainMarketplacePolygon
          : MarketplaceV2
        : tradeId
        ? OffChainMarketplaceEthereum
        : Marketplace

    const marketplaceInterface = new ethers.utils.Interface(
      marketplaceContractABI
    )
    const ERC721ContractInterface = new ethers.utils.Interface(ERC721)

    const destinationChainMANA = getContract(ContractName.MANAToken, toChain)
      .address

    let destinationChainMarketplace = getContract(
      toChain === ChainId.MATIC_MAINNET
        ? ContractName.MarketplaceV2
        : ContractName.Marketplace,
      toChain
    ).address

    const squidMulticallContract = '0xad6cea45f98444a922a2b4fe96b8c90f0862d2f4'

    let calls: ChainCall[] = []

    if (tradeId && fetchTradeData) {
      const { onChainTrade, marketplaceAddress } = await fetchTradeData()

      // Override the destination chain marketplace with the marketplace address from the trade data
      destinationChainMarketplace = marketplaceAddress

      calls = this.getTradesContractCalls({
        destinationChainMANA,
        destinationChainMarketplace,
        toAmount,
        fromAddress,
        onChainTrade,
        ERC20ContractInterface,
        marketplaceInterface,
        toChain
      })
    } else {
      calls = this.getExecuteOrderCalls({
        destinationChainMANA,
        destinationChainMarketplace,
        toAmount,
        fromAddress,
        collectionAddress,
        tokenId,
        price,
        marketplaceInterface,
        ERC721ContractInterface,
        squidMulticallContract,
        toChain
      })
    }

    return this.getSafeRoute(
      {
        fromAddress,
        fromAmount,
        fromToken,
        fromChain: fromChain.toString(),
        toToken: destinationChainMANA,
        toChain: toChain.toString(),
        toAddress: destinationChainMarketplace,
        enableBoost: enableExpress,
        ...(slippage !== undefined ? { slippage } : {}),
        postHook: {
          provider: 'Decentraland',
          description: `Buy NFT ${collectionAddress}-${tokenId}`,
          logoURI:
            'https://cdn.decentraland.org/@dcl/marketplace-site/6.41.1/favicon.ico', // use logo from a mkt previous version
          chainType: ChainType.EVM,
          calls
        }
      },
      toAmount
    )
  }

  // MINT CALLS

  getMintItemCalls({
    destinationChainMANA,
    destinationChainCollectionStoreAddress,
    toAmount,
    fromAddress,
    collectionAddress,
    itemId,
    price,
    ERC20ContractInterface,
    collectionStoreInterface,
    toChain
  }: {
    destinationChainMANA: string
    destinationChainCollectionStoreAddress: string
    toAmount: string
    fromAddress: string
    collectionAddress: string
    itemId: string
    price: string
    ERC20ContractInterface: ethers.utils.Interface
    collectionStoreInterface: ethers.utils.Interface
    toChain: ChainId
  }): ChainCall[] {
    const isEthereumMainnet = toChain === ChainId.ETHEREUM_MAINNET
    return [
      // ===================================
      // Reset MANA allowance to 0 (required by Ethereum MANA token's anti-race condition)
      // Only needed for Ethereum mainnet, Polygon MANA doesn't have this restriction
      // ===================================
      ...(isEthereumMainnet
        ? [
            {
              chainType: ChainType.EVM,
              callType: SquidCallType.DEFAULT,
              target: destinationChainMANA,
              value: '0',
              callData: ERC20ContractInterface.encodeFunctionData('approve', [
                destinationChainCollectionStoreAddress,
                '0'
              ]),
              payload: {
                tokenAddress: NATIVE_TOKEN,
                inputPos: 0
              },
              estimatedGas: '50000'
            } as ChainCall
          ]
        : []),
      // ===================================
      // Approve MANA to be spent by Decentraland contract
      // ===================================
      {
        chainType: ChainType.EVM,
        callType: SquidCallType.DEFAULT,
        target: destinationChainMANA,
        value: '0',
        callData: ERC20ContractInterface.encodeFunctionData('approve', [
          destinationChainCollectionStoreAddress,
          toAmount
        ]),
        payload: {
          tokenAddress: NATIVE_TOKEN,
          inputPos: 0
        },
        estimatedGas: '50000'
      },
      // ===================================
      // BUY ITEM
      // ===================================
      {
        chainType: ChainType.EVM,
        callType: SquidCallType.DEFAULT,
        target: destinationChainCollectionStoreAddress,
        value: '0', // @TODO: WHY 0?
        callData: collectionStoreInterface.encodeFunctionData(
          'buy((address,uint256[],uint256[],address[])[])',
          [[[collectionAddress, [itemId], [price], [fromAddress]]]]
        ),
        payload: {
          tokenAddress: NATIVE_TOKEN, // TODO: do we need this to be set as the native? it's working like this
          inputPos: 0
        },
        estimatedGas: '300000' // TODO: where do we get this value from?
      },
      // ===================================
      // Transfer remaining MANA to buyer
      // ===================================
      {
        chainType: ChainType.EVM,
        callType: SquidCallType.FULL_TOKEN_BALANCE,
        target: destinationChainMANA,
        value: '0',
        callData: ERC20ContractInterface.encodeFunctionData('transfer', [
          fromAddress,
          '0'
        ]),
        payload: {
          tokenAddress: destinationChainMANA,
          // This will replace the parameter at index 1 in the encoded Function,
          // with FULL_TOKEN_BALANCE (instead of "0")
          inputPos: 1
        },
        estimatedGas: '50000'
      }
    ]
  }

  // MINT
  async mintNFT(
    provider: Provider,
    mintNFTCrossChainData: MintNFTCrossChainData
  ): Promise<string> {
    const route = await this.getMintNFTRoute(mintNFTCrossChainData)
    const tx = await this.executeRoute(route, provider)
    return tx.transactionHash
  }

  async getMintNFTRoute(
    buyNFTCrossChainData: MintNFTCrossChainData
  ): Promise<RouteResponse> {
    if (!this.squid.initialized) {
      await this.init()
    }
    const {
      fromAddress,
      fromAmount,
      fromChain,
      fromToken,
      toChain,
      toAmount, // the item price
      enableExpress = true,
      slippage,
      item: { collectionAddress, price, itemId, tradeId },
      fetchTradeData
    } = buyNFTCrossChainData

    const ERC20ContractInterface = new ethers.utils.Interface(ERC20)
    const collectionStoreInterface = new ethers.utils.Interface(CollectionStore)

    const destinationChainMANA = getContract(ContractName.MANAToken, toChain)
      .address

    const marketplaceContractABI =
      toChain === ChainId.MATIC_MAINNET
        ? tradeId
          ? OffChainMarketplacePolygon
          : MarketplaceV2
        : tradeId
        ? OffChainMarketplaceEthereum
        : Marketplace

    const marketplaceInterface = new ethers.utils.Interface(
      marketplaceContractABI
    )

    let destinationAddress = getContract(ContractName.CollectionStore, toChain)
      .address

    let calls: ChainCall[] = []

    if (tradeId && fetchTradeData) {
      const { onChainTrade, marketplaceAddress } = await fetchTradeData()

      // Override the destination chain address with the marketplace address from the trade data
      destinationAddress = marketplaceAddress

      calls = this.getTradesContractCalls({
        destinationChainMANA,
        destinationChainMarketplace: marketplaceAddress,
        toAmount,
        fromAddress,
        onChainTrade,
        ERC20ContractInterface,
        marketplaceInterface,
        toChain
      })
    } else {
      calls = this.getMintItemCalls({
        destinationChainMANA,
        destinationChainCollectionStoreAddress: destinationAddress,
        toAmount,
        fromAddress,
        collectionAddress,
        itemId,
        price,
        ERC20ContractInterface,
        collectionStoreInterface,
        toChain
      })
    }

    return this.getSafeRoute(
      {
        fromAddress,
        fromAmount,
        fromToken,
        fromChain: fromChain.toString(),
        toToken: destinationChainMANA,
        toChain: toChain.toString(),
        toAddress: destinationAddress,
        enableBoost: enableExpress, // TODO: check if we need this
        ...(slippage !== undefined ? { slippage } : {}),
        postHook: {
          provider: 'Decentraland',
          description: `Buy Item ${collectionAddress}-${itemId}`,
          logoURI:
            'https://cdn.decentraland.org/@dcl/marketplace-site/6.41.1/favicon.ico', // use logo from a mkt previous version
          chainType: ChainType.EVM,
          calls
        }
      },
      toAmount
    )
  }

  async getStatus(routeRequestId: string, originChainTxHash: string) {
    return this.squid.getStatus({
      transactionId: originChainTxHash,
      integratorId: INTEGRATOR_ID,
      requestId: routeRequestId
    })
  }

  // Asks Squid for a quote, keeping QUOTE_INTERVAL between the ones of this
  // provider and repeating those rejected for exceeding the rate limit. The
  // limit is per address, so buyers sharing a provider wait for each other.
  private async getQuote(
    routeRequest: Parameters<Squid['getRoute']>[0]
  ): Promise<RouteResponse> {
    for (let retries = 0; ; retries++) {
      const now = Date.now()
      const startAt = Math.max(this.nextQuoteAt, now)
      this.nextQuoteAt = startAt + QUOTE_INTERVAL
      if (startAt > now) {
        await new Promise(resolve => setTimeout(resolve, startAt - now))
      }

      try {
        return await this.squid.getRoute(routeRequest)
      } catch (error) {
        const wait = getRateLimitWait(error)
        if (
          wait === undefined ||
          wait > MAX_RATE_LIMIT_WAIT ||
          retries === MAX_RATE_LIMIT_RETRIES
        ) {
          throw error
        }
        this.nextQuoteAt = Math.max(this.nextQuoteAt, Date.now() + wait)
      }
    }
  }

  // Quotes a Squid route iteratively until route.estimate.toAmountMin is at
  // least the destination price plus a safety margin. Squid's RouteRequest
  // does not accept a target output amount, so we adjust fromAmount and
  // re-quote when the minimum delivered (toAmountMin) is below what the
  // destination contract will pull. Throws InsufficientLiquidityError if the
  // required fromAmount exceeds MAX_FROM_AMOUNT_INCREASE_BPS over the input,
  // protecting users from accepting routes with excessive slippage.
  //
  // Marked private: callers should use the named route methods
  // (getBuyNFTRoute, getMintNFTRoute, getRegisterNameRoute) which encapsulate
  // the destination price and post-hook construction. Tests that need direct
  // access cast through `as any`.
  private async getSafeRoute(
    routeRequest: Parameters<Squid['getRoute']>[0],
    destinationPrice: string
  ): Promise<RouteResponse> {
    const initialFromAmount = ethers.BigNumber.from(routeRequest.fromAmount)
    const requiredMin = ethers.BigNumber.from(destinationPrice)
      .mul(10000 + SAFETY_MARGIN_BPS)
      .div(10000)
    const maxFromAmount = initialFromAmount
      .mul(10000 + MAX_FROM_AMOUNT_INCREASE_BPS)
      .div(10000)

    let fromAmount = initialFromAmount
    let lastToAmountMin = ethers.BigNumber.from(0)

    for (let i = 0; i < MAX_QUOTE_ITERATIONS; i++) {
      const route = await this.getQuote({
        ...routeRequest,
        fromAmount: fromAmount.toString()
      })
      const toAmountMin = ethers.BigNumber.from(
        route.route.estimate.toAmountMin
      )
      lastToAmountMin = toAmountMin

      if (toAmountMin.gte(requiredMin)) {
        return route
      }

      // A degenerate Squid response with zero minimum delivery indicates a
      // broken route; bumping fromAmount cannot recover from this and dividing
      // by zero would crash. Surface as InsufficientLiquidity so the consumer
      // can block the purchase.
      if (toAmountMin.isZero()) break

      // Bump fromAmount proportionally to the shortfall. Squid does not expose
      // an exact inverse for toAmountMin → fromAmount, so we scale linearly:
      // newFromAmount = fromAmount × (requiredMin / toAmountMin), plus a small
      // margin so that the next quote doesn't fall just short of requiredMin.
      // For typical trade sizes this converges in 1–2 iterations.
      const bumpedFromAmount = fromAmount.mul(requiredMin).div(toAmountMin)

      if (bumpedFromAmount.gt(maxFromAmount)) {
        throw new InsufficientLiquidityError(
          toAmountMin.toString(),
          requiredMin.toString(),
          maxFromAmount.toString()
        )
      }

      const safeFromAmount = bumpedFromAmount
        .mul(10000 + BUMP_MARGIN_BPS)
        .div(10000)
      fromAmount = safeFromAmount.gt(maxFromAmount)
        ? maxFromAmount
        : safeFromAmount
    }

    throw new InsufficientLiquidityError(
      lastToAmountMin.toString(),
      requiredMin.toString(),
      maxFromAmount.toString()
    )
  }
}
