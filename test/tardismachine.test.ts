import { once } from 'node:events'
import net from 'node:net'
import { after, before, describe, test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EXCHANGES, type FilterForExchange, getExchangeDetails, init } from 'tardis-dev'
import { WebSocketServer } from 'ws'
import type { TardisMachine as TardisMachineType } from '../dist/index.js'
import { assert, snapshot } from './assertions.ts'
import { startRecordedApi } from './recordedapi.ts'

let port: number
let httpReplayDataFeedsUrl: string
let httpReplayNormalizedUrl: string
let wsReplayNormalizedUrl: string
let wsReplayUrl: string

function closeServer(server: net.Server) {
  return new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
}

async function listenOnPort(targetPort: number) {
  const server = net.createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(targetPort, () => {
      server.removeListener('error', reject)
      resolve()
    })
  })
  return server
}

async function reservePortPair() {
  for (let attempt = 0; attempt < 20; attempt++) {
    const httpServer = await listenOnPort(0)
    const httpPort = (httpServer.address() as net.AddressInfo).port
    try {
      const wsServer = await listenOnPort(httpPort + 1)
      return { httpPort, httpServer, wsServer }
    } catch {
      await closeServer(httpServer)
    }
  }
  throw new Error('Could not find a free consecutive port pair')
}

const serializeOptions = (options: any) => {
  return encodeURIComponent(JSON.stringify(options))
}

async function* responseLines(response: Response) {
  assert.ok(response.body)

  const decoder = new TextDecoder()
  let buffered = ''

  for await (const chunk of response.body) {
    buffered += decoder.decode(chunk, { stream: true })

    let newlineIndex
    while ((newlineIndex = buffered.indexOf('\n')) !== -1) {
      const line = buffered.slice(0, newlineIndex)
      buffered = buffered.slice(newlineIndex + 1)
      if (line !== '') yield line
    }
  }

  buffered += decoder.decode()
  if (buffered !== '') yield buffered
}

describe('tardis-machine', { concurrency: true }, () => {
  let tardisMachine: TardisMachineType
  let api: Awaited<ReturnType<typeof startRecordedApi>>
  const cacheDir = mkdtempSync(path.join(os.tmpdir(), 'tardis-machine-test-'))

  async function createMachine() {
    const { TardisMachine } = await import('../dist/index.js')
    const machine = new TardisMachine({ cacheDir })
    // The constructor points tardis-dev at the real API.
    init({ endpoint: api.endpoint, cacheDir })
    return machine
  }

  before(async () => {
    api = await startRecordedApi()
    tardisMachine = await createMachine()

    for (let attempt = 0; attempt < 20; attempt++) {
      const { httpPort, httpServer, wsServer } = await reservePortPair()
      await Promise.all([closeServer(httpServer), closeServer(wsServer)])
      try {
        await tardisMachine.start(httpPort) // start server
        port = httpPort
        break
      } catch (error: any) {
        if (error?.code !== 'EADDRINUSE' || attempt === 19) throw error
      }
    }

    httpReplayDataFeedsUrl = `http://localhost:${port}/replay`
    httpReplayNormalizedUrl = `http://localhost:${port}/replay-normalized`
    wsReplayNormalizedUrl = `ws://localhost:${port + 1}/ws-replay-normalized`
    wsReplayUrl = `ws://localhost:${port + 1}/ws-replay`
  })

  after(async () => {
    await tardisMachine.stop()
    api.close()
    rmSync(cacheDir, { recursive: true, force: true })
  })

  test('routes health checks with or without a trailing slash', async () => {
    for (const path of ['/health-check', '/health-check/']) {
      const response = await fetch(`http://localhost:${port}${path}`)
      const body = (await response.json()) as { status: string }

      assert.equal(response.status, 200)
      assert.equal(body.status, 'Healthy')
    }
  })

  test('returns 404 for unknown routes and unsupported methods', async () => {
    const unknownRoute = await fetch(`http://localhost:${port}/unknown`)
    const unsupportedMethod = await fetch(`http://localhost:${port}/health-check`, { method: 'POST' })

    assert.equal(unknownRoute.status, 404)
    assert.equal(unsupportedMethod.status, 404)
  })

  test('releases the HTTP port when the WebSocket port is unavailable', async () => {
    const { httpPort, httpServer, wsServer: blocker } = await reservePortPair()

    try {
      await closeServer(httpServer)
      const machine = await createMachine()

      await assert.rejects(machine.start(httpPort), (error: any) => error.code === 'EADDRINUSE')
      await assert.rejects(fetch(`http://localhost:${httpPort}/health-check`))
    } finally {
      await closeServer(blocker)
    }
  })

  test('enforces WebSocket protocol limits without destabilizing the server', { timeout: 15_000 }, async () => {
    const plainRequest = await fetch(`http://localhost:${port + 1}/`)
    const acceptedLargeRequest = await fetch(`http://localhost:${port + 1}/${'x'.repeat(19_000)}`)
    const rejectedOversizedRequest = await fetch(`http://localhost:${port + 1}/${'x'.repeat(21_000)}`)

    assert.equal(plainRequest.status, 426)
    assert.equal(acceptedLargeRequest.status, 426)
    assert.equal(rejectedOversizedRequest.status, 431)

    const unknownRoute = await waitForWebSocketClose(`ws://localhost:${port + 1}/unknown?padding=${'x'.repeat(18_000)}`)
    assert.equal(unknownRoute.code, 1008)

    const oversizedPayload = await waitForWebSocketClose(
      `${wsReplayUrl}?exchange=bitmex&from=2019-06-01&to=2019-06-01T00:01:00Z`,
      (socket) => socket.send('x'.repeat(512 * 1024 + 1))
    )
    assert.equal(oversizedPayload.code, 1009)

    const unsupportedExchange = await waitForWebSocketClose(
      `${wsReplayUrl}?exchange=${'x'.repeat(200)}&from=2019-06-01&to=2019-06-01T00:01:00Z`
    )
    assert.equal(unsupportedExchange.code, 1011)
    assert.ok(Buffer.byteLength(unsupportedExchange.reason) <= 123)

    const healthCheckResponse = await fetch(`http://localhost:${port}/health-check`)
    assert.equal(healthCheckResponse.status, 200)
  })

  describe('HTTP GET /replay-normalized', () => {
    test('replays Bitmex ETHUSD trades and order book changes', { timeout: 1000 * 60 * 10 }, async (context) => {
      const options = {
        exchange: 'bitmex',
        symbols: ['ETHUSD'],
        from: '2019-06-01',
        to: '2019-06-01 00:01',
        dataTypes: ['trade', 'book_change']
      }

      const response = await fetch(`${httpReplayNormalizedUrl}?options=${serializeOptions(options)}`)

      assert.equal(response.status, 200)

      const messagesStream = responseLines(response)

      const messages = []
      for await (let line of messagesStream) {
        const message = JSON.parse(line)

        messages.push(JSON.stringify(message))
      }

      snapshot(context, messages)
    })

    test(
      'replays Bitmex ETHUSD order book real time quotes and 6 second 5 levels snapshots',
      { timeout: 1000 * 60 * 10 },
      async (context) => {
        const options = {
          exchange: 'bitmex',
          symbols: ['ETHUSD'],
          from: '2019-06-01',
          to: '2019-06-01 00:01',
          dataTypes: ['quote', 'book_snapshot_5_6s']
        }

        const response = await fetch(`${httpReplayNormalizedUrl}?options=${serializeOptions(options)}`)

        assert.equal(response.status, 200)

        const messagesStream = responseLines(response)

        const messages = []
        for await (let line of messagesStream) {
          const message = JSON.parse(line)

          messages.push(JSON.stringify(message))
        }

        snapshot(context, messages)
      }
    )

    test('replays Bitmex XBTUSD and Deribit BTC-PERPETUAL trade 1 second bars', { timeout: 1000 * 60 * 10 }, async (context) => {
      const options = [
        {
          exchange: 'bitmex',
          symbols: ['ETHUSD'],
          from: '2019-06-01',
          to: '2019-06-01 00:01',
          dataTypes: ['trade_bar_1s']
        },
        {
          exchange: 'deribit',
          symbols: ['BTC-PERPETUAL'],
          from: '2019-06-01',
          to: '2019-06-01 00:01',
          dataTypes: ['trade_bar_1s']
        }
      ]

      const response = await fetch(`${httpReplayNormalizedUrl}?options=${serializeOptions(options)}`)

      assert.equal(response.status, 200)

      const messagesStream = responseLines(response)

      const messages = []
      for await (let line of messagesStream) {
        const message = JSON.parse(line)

        messages.push(JSON.stringify(message))
      }

      snapshot(context, messages)
    })
  })

  describe('HTTP GET /replay', () => {
    test('invalid params', async () => {
      let response = await fetch(
        `${httpReplayDataFeedsUrl}?options=${serializeOptions({
          exchange: 'binance',
          from: 'sdf',
          to: 'ssd'
        })}`
      )
      assert.equal(response.status, 500)

      response = await fetch(
        `${httpReplayDataFeedsUrl}?options=${serializeOptions({
          exchange: 'binance',
          from: '2019-06-05 00:00Z',
          to: '2019-05-05 00:05Z'
        })}`
      )

      assert.equal(response.status, 500)
    })

    test('replays five minutes of Bitmex ETHUSD trades and order book updates', { timeout: 1000 * 60 * 10 }, async () => {
      const filters: FilterForExchange['bitmex'][] = [
        {
          channel: 'trade',
          symbols: ['ETHUSD']
        },
        {
          channel: 'orderBookL2',
          symbols: ['ETHUSD']
        }
      ]

      const options = {
        exchange: 'bitmex',
        from: '2019-05-01',
        to: '2019-05-01T00:05:00Z',
        filters
      }

      const response = await fetch(`${httpReplayDataFeedsUrl}?options=${serializeOptions(options)}`)

      assert.equal(response.status, 200)

      const ethTradeMessages = responseLines(response)

      let receivedTradesCount = 0
      let receivedOrderBookUpdatesCount = 0

      for await (let line of ethTradeMessages) {
        const { message } = JSON.parse(line)

        if (message.table == 'trade') {
          receivedTradesCount++
        }

        if (message.table == 'orderBookL2') {
          receivedOrderBookUpdatesCount++
        }
      }

      assert.equal(receivedTradesCount, 164)
      assert.equal(receivedOrderBookUpdatesCount, 5375)
    })

    test(
      'returns the upstream authorization error for restricted data',
      { timeout: 30 * 1000, skip: process.env.RUN_LIVE_TESTS !== '1' },
      async () => {
        const options = {
          exchange: 'bitmex',
          from: '2019-05-02',
          to: '2019-05-02T00:01:00Z'
        }

        const response = await fetch(`${httpReplayDataFeedsUrl}?options=${serializeOptions(options)}`)

        assert.equal(response.status, 401)
      }
    )
  })

  describe('WS /ws-replay', () => {
    test('subscribes to five minutes of historical Coinbase ZEC-USDC trades', { timeout: 10 * 60 * 1000 }, async (context) => {
      let messages: string[] = []
      const simpleCoinbaseClient = new SimpleWebsocketClient(
        `${wsReplayUrl}?exchange=coinbase&from=2019-06-01&to=2019-06-01T00:05:00Z`,
        (message) => {
          messages.push(message as string)
        },
        () => {
          simpleCoinbaseClient.send({
            type: 'subscribe',
            channels: [
              {
                name: 'matches',
                product_ids: ['ZEC-USDC']
              }
            ]
          })
        }
      )

      await simpleCoinbaseClient.closed()
      snapshot(context, messages)
    })

    test('subscribes to five minutes of historical Crypto Facilities PI_XBTUSD trades', { timeout: 10 * 60 * 1000 }, async (context) => {
      let messages: string[] = []
      const simpleCFClient = new SimpleWebsocketClient(
        `${wsReplayUrl}?exchange=cryptofacilities&from=2019-06-01&to=2019-06-01T00:05:00Z`,
        (message) => {
          messages.push(message as string)
        },
        () => {
          simpleCFClient.send({
            event: 'subscribe',
            feed: 'trade',
            product_ids: ['PI_XBTUSD']
          })
        }
      )

      await simpleCFClient.closed()
      snapshot(context, messages)
    })

    test('subscribes to five minutes of historical Bitstamp LTCUSD trades', { timeout: 10 * 60 * 1000 }, async (context) => {
      let messages: string[] = []
      const simpleBitstampClient = new SimpleWebsocketClient(
        `${wsReplayUrl}?exchange=bitstamp&from=2019-06-01&to=2019-06-01T00:05:00Z`,
        (message) => {
          messages.push(message as string)
        },
        () => {
          simpleBitstampClient.send({
            event: 'bts:subscribe',
            data: {
              channel: 'live_trades_ltcusd'
            }
          })
        }
      )

      await simpleBitstampClient.closed()
      snapshot(context, messages)
    })

    test('subscribes to five minutes of historical OKEX BTC-USDT trades', { timeout: 10 * 60 * 1000 }, async (context) => {
      let messages: string[] = []
      const simpleOkexClient = new SimpleWebsocketClient(
        `${wsReplayUrl}?exchange=okex&from=2019-06-01&to=2019-06-01T00:05:00Z`,
        (message) => {
          messages.push(message as string)
        },
        () => {
          simpleOkexClient.send({ op: 'subscribe', args: ['spot/trade:BTC-USDT'] })
        }
      )

      await simpleOkexClient.closed()
      snapshot(context, messages)
    })

    test('subscribes to five minutes of historical BitMEX ADAM19 trades', { timeout: 10 * 60 * 1000 }, async (context) => {
      let trades: string[] = []
      const wsURL = `${wsReplayUrl}?exchange=bitmex&from=2019-06-01&to=2019-06-01T00:05:00Z`
      const simpleBitmexWSClient = new SimpleWebsocketClient(
        wsURL,
        (message) => {
          const parsedMessage = JSON.parse(message)
          if (parsedMessage.action != 'insert') return

          parsedMessage.data.forEach((trade: any) => {
            if (trade.symbol != 'ADAM19') return

            trades.push(JSON.stringify(trade))
          })
        },
        () => {
          simpleBitmexWSClient.send({
            op: 'subscribe',
            args: ['trade:ADAM19']
          })
        }
      )

      await simpleBitmexWSClient.closed()
      snapshot(context, trades)
    })

    test('keeps five-minute BitMEX and Deribit replay sessions synchronized', { timeout: 5 * 60 * 1000 }, async (context) => {
      const bitmexMessages: string[] = []
      const deribitMessages: string[] = []

      const simpleBitmexWSClient = new SimpleWebsocketClient(
        `${wsReplayUrl}?exchange=bitmex&from=2019-06-01&to=2019-06-01T00:05:00Z&session=common`,
        (message) => {
          bitmexMessages.push(message)
        },
        () => {
          simpleBitmexWSClient.send({
            op: 'subscribe',
            args: ['trade:XBTUSD', 'orderBookL2:XBTUSD']
          })
        }
      )

      const simpleDeribitWSClient = new SimpleWebsocketClient(
        `${wsReplayUrl}?exchange=deribit&from=2019-06-01&to=2019-06-01T00:05:00Z&session=common`,
        (message) => {
          deribitMessages.push(message)
        },
        () => {
          simpleDeribitWSClient.send({
            jsonrpc: '2.0',
            method: 'public/subscribe',
            params: {
              channels: ['book.BTC-PERPETUAL.raw']
            }
          })

          simpleDeribitWSClient.send({
            jsonrpc: '2.0',
            method: 'public/subscribe',
            params: {
              channels: ['trades.BTC-PERPETUAL.raw']
            }
          })
        }
      )

      const [bitmexClosedAt, deribitClosedAt] = await Promise.all([simpleBitmexWSClient.closed(), simpleDeribitWSClient.closed()])
      // both clients should close in the same moment basically
      assert.ok(Math.abs(deribitClosedAt - bitmexClosedAt) < 100)

      snapshot(context, bitmexMessages)
      snapshot(context, deribitMessages)
    })

    test('subscribes to five minutes of historical Binance btcusdt trades', { timeout: 10 * 60 * 1000 }, async (context) => {
      let messages: string[] = []
      const simpleBinanceClient = new SimpleWebsocketClient(
        `${wsReplayUrl}?exchange=binance&from=2019-07-01&to=2019-07-01T00:05:00Z`,
        (message) => {
          messages.push(message as string)
        },
        () => {
          simpleBinanceClient.send({ method: 'SUBSCRIBE', params: ['btcusdt@trade'] })
        }
      )

      await simpleBinanceClient.closed()
      snapshot(context, messages)
    })
  })

  describe('WS /ws-replay-normalized', () => {
    test('replays Bitmex XBTUSD and Deribit BTC-PERPETUAL trade 1 second bars', { timeout: 1000 * 60 * 10 }, async (context) => {
      const options = [
        {
          exchange: 'bitmex',
          symbols: ['ETHUSD'],
          from: '2019-06-01',
          to: '2019-06-01T00:01Z',
          dataTypes: ['trade_bar_1s']
        },
        {
          exchange: 'deribit',
          symbols: ['BTC-PERPETUAL'],
          from: '2019-06-01',
          to: '2019-06-01T00:01Z',
          dataTypes: ['trade_bar_1s']
        }
      ]

      let messages: string[] = []

      const simpleWSClient = new SimpleWebsocketClient(`${wsReplayNormalizedUrl}?options=${serializeOptions(options)}`, (message) => {
        messages.push(message)
      })

      await simpleWSClient.closed()

      snapshot(context, messages)
    })
  })

  describe('WS /ws-stream-normalized', () => {
    test('closes with 1011 on unsupported streaming exchange without destabilizing the server', { timeout: 5000 }, async () => {
      const options = { exchange: 'unsupported-exchange', symbols: ['BTCUSD'], dataTypes: ['trade'] }
      const client = new WebSocket(`ws://localhost:${port + 1}/ws-stream-normalized?options=${serializeOptions(options)}`)
      const [closeEvent] = await once(client, 'close', { signal: AbortSignal.timeout(3000) })

      assert.equal(closeEvent.code, 1011)
      const health = await fetch(`http://localhost:${port}/health-check`)
      assert.equal(health.status, 200)
    })

    test('closes the exchange connection when the client leaves a silent stream', { timeout: 5000 }, async () => {
      const exchange = new WebSocketServer({ port: 0 })
      await once(exchange, 'listening')
      process.env.WSS_URL_OKEX_SPREADS = `ws://localhost:${(exchange.address() as net.AddressInfo).port}`

      try {
        const options = { exchange: 'okex-spreads', symbols: ['BTC-USDT_BTC-USDT-SWAP'], dataTypes: ['trade'], timeoutIntervalMS: 0 }
        const client = new WebSocket(`ws://localhost:${port + 1}/ws-stream-normalized?options=${serializeOptions(options)}`)
        const signal = AbortSignal.timeout(3000)
        const [exchangeConnection] = await once(exchange, 'connection', { signal })
        const exchangeConnectionClosed = once(exchangeConnection, 'close', { signal })

        client.close()
        await exchangeConnectionClosed
      } finally {
        delete process.env.WSS_URL_OKEX_SPREADS
        for (const connection of exchange.clients) connection.terminate()
        exchange.close()
      }
    })

    test('continues a trade bar after the exchange connection restarts', { timeout: 5000 }, async () => {
      const exchange = new WebSocketServer({ port: 0 })
      await once(exchange, 'listening')
      process.env.WSS_URL_COINBASE = `ws://localhost:${(exchange.address() as net.AddressInfo).port}`

      let tradeId = 0
      exchange.on('connection', (connection) => {
        connection.once('message', () => {
          tradeId++
          const time = new Date().toISOString()
          connection.send(
            JSON.stringify({ type: 'match', trade_id: tradeId, product_id: 'BTC-USD', price: '100', size: '1', time, side: 'buy' })
          )
          if (tradeId === 1) connection.close()
        })
      })

      try {
        const options = { exchange: 'coinbase', symbols: ['BTC-USD'], dataTypes: ['trade_bar_2ticks'] }
        const client = new WebSocket(`ws://localhost:${port + 1}/ws-stream-normalized?options=${serializeOptions(options)}`)
        const signal = AbortSignal.timeout(4000)
        const [event] = await once(client, 'message', { signal })
        const exchangeConnectionsClosed = Promise.all([...exchange.clients].map((connection) => once(connection, 'close', { signal })))
        client.close()
        await exchangeConnectionsClosed

        assert.equal(JSON.parse(event.data).trades, 2)
      } finally {
        delete process.env.WSS_URL_COINBASE
        for (const connection of exchange.clients) connection.terminate()
        exchange.close()
      }
    })

    test(
      'streams normalized real-time messages for each supported exchange as single consolidated stream',
      { timeout: 1000 * 60 * 4, skip: process.env.RUN_LIVE_TESTS !== '1' },
      async () => {
        const exchangesWithDerivativeInfo = [
          'binance-futures',
          'bitfinex-derivatives',
          'cryptofacilities',
          'deribit',
          'okex-futures',
          'okex-swap',
          'bybit',
          'phemex',
          'ftx',
          'delta',
          'binance-delivery',
          'huobi-dm',
          'huobi-dm-swap',
          'huobi-dm-linear-swap',
          'gate-io-futures',
          'coinflex'
        ]
        const excludedExchanges = new Set([
          'bitmex',
          'binance-dex',
          'binance-jersey',
          'coinbase-international',
          'coinflex',
          'dydx',
          'ftx',
          'ftx-us',
          'huobi-dm-options',
          'mango',
          'okex-spreads',
          'okcoin',
          'serum',
          'star-atlas'
        ])

        const options = (
          await Promise.all(
            EXCHANGES.filter((exchange) => excludedExchanges.has(exchange) === false).map(async (exchange) => {
              const exchangeDetails = await getExchangeDetails(exchange)
              const dataTypes: any[] = ['trade', 'trade_bar_10ms', 'book_change', 'book_snapshot_3_0ms']

              if (exchangesWithDerivativeInfo.includes(exchange)) {
                dataTypes.push('derivative_ticker')
              }

              var symbols = exchangeDetails.availableSymbols
                .filter((s) => s.id !== undefined)
                .filter((s) => s.availableTo === undefined || new Date(s.availableTo).valueOf() > new Date().valueOf())
                .slice(0, 2)
                .map((s) => s.id)

              return {
                exchange,
                symbols,
                withDisconnectMessages: true,
                withErrorMessages: true,
                timeoutIntervalMS: 30 * 1000,
                dataTypes: dataTypes
              }
            })
          )
        ).filter((option) => option.symbols.length > 0)

        let count = 0
        const countsByExchange: Record<string, number> = {}
        const errorCountsByExchange: Record<string, number> = {}
        const lastErrorByExchange: Record<string, string> = {}

        await new Promise<void>((resolve, reject) => {
          let settled = false

          const summarize = () => {
            const exchangesWithNoMessages = options
              .map((option) => option.exchange)
              .filter((exchange) => (countsByExchange[exchange] ?? 0) === 0)

            const exchangesWithErrors = Object.entries(errorCountsByExchange)
              .sort((left, right) => right[1] - left[1])
              .map(([exchange, errorCount]) => ({
                exchange,
                errorCount,
                lastError: lastErrorByExchange[exchange]
              }))

            return {
              totalMessages: count,
              exchangesWithNoMessages,
              exchangesWithErrors
            }
          }

          const ws = new SimpleWebsocketClient(
            `ws://localhost:${port + 1}/ws-stream-normalized?options=${serializeOptions(options)}`,
            (message) => {
              const parsedMessage = JSON.parse(message)

              if (parsedMessage.type === 'error') {
                errorCountsByExchange[parsedMessage.exchange] = (errorCountsByExchange[parsedMessage.exchange] ?? 0) + 1
                lastErrorByExchange[parsedMessage.exchange] = parsedMessage.details
                return
              }

              count++
              countsByExchange[parsedMessage.exchange] = (countsByExchange[parsedMessage.exchange] ?? 0) + 1

              if (count > 20000 && !settled) {
                settled = true
                clearInterval(progressInterval)
                clearTimeout(diagnosticTimeout)
                ws.close()
                void ws.closed().then(() => resolve())
              }
            },
            () => {},
            (error) => {
              if (settled) {
                return
              }

              settled = true
              clearInterval(progressInterval)
              clearTimeout(diagnosticTimeout)
              reject(error)
            }
          )

          const progressInterval = setInterval(() => {
            console.log('WS /ws-stream-normalized progress', summarize())
          }, 30 * 1000)

          const diagnosticTimeout = setTimeout(
            () => {
              if (settled) {
                return
              }

              settled = true
              clearInterval(progressInterval)
              ws.close()
              reject(new Error(`WS /ws-stream-normalized diagnostic timeout: ${JSON.stringify(summarize())}`))
            },
            1000 * 60 * 3 + 30 * 1000
          )
        })
      }
    )
  })
})

class SimpleWebsocketClient {
  private readonly _socket: WebSocket
  private readonly _closed: Promise<number>
  constructor(
    url: string,
    onMessageCB: (message: string) => void,
    onOpen: () => void = () => {},
    onError: (error: Error) => void = () => {}
  ) {
    this._socket = new WebSocket(url)
    this._socket.binaryType = 'arraybuffer'
    this._socket.addEventListener('message', (event) => onMessageCB(webSocketMessageToString(event.data)))
    this._socket.addEventListener('open', onOpen)
    this._socket.addEventListener('error', (event) => {
      const error = new Error('WebSocket connection failed', { cause: event })
      console.log('SimpleWebsocketClient Error', error)
      onError(error)
    })
    this._closed = new Promise<number>((resolve) => {
      this._socket.addEventListener('close', () => resolve(Date.now()), { once: true })
    })
  }

  public send(payload: any) {
    this._socket.send(JSON.stringify(payload))
  }

  public close() {
    this._socket.close()
  }

  public closed() {
    return this._closed
  }
}

function webSocketMessageToString(data: string | ArrayBuffer) {
  return typeof data === 'string' ? data : Buffer.from(data).toString()
}

function waitForWebSocketClose(url: string, onOpen: (socket: WebSocket) => void = () => {}) {
  return new Promise<{ code: number; reason: string }>((resolve, reject) => {
    const socket = new WebSocket(url)
    const timeout = setTimeout(() => {
      socket.close()
      reject(new Error(`Timed out waiting for WebSocket close: ${url.slice(0, 200)}`))
    }, 10_000)

    socket.addEventListener('open', () => onOpen(socket))
    socket.addEventListener('error', () => {})
    socket.addEventListener('close', (event) => {
      clearTimeout(timeout)
      resolve({ code: event.code, reason: event.reason })
    })
  })
}
