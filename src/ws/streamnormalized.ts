import { decode } from 'node:querystring'
import { combine, compute, Exchange, streamNormalized } from 'tardis-dev'
import { debug } from '../debug.ts'
import { constructDataTypeFilter, getComputables, getNormalizers, StreamNormalizedRequestOptions } from '../helpers.ts'
import type { MachineWebSocket } from './server.ts'

const MAX_BACKPRESSURE_WAIT_MS = 135_000

export async function streamNormalizedWS(ws: MachineWebSocket, query: string) {
  let messages: AsyncIterableIterator<any> | undefined

  try {
    const startTimestamp = new Date().getTime()
    const parsedQuery = decode(query)
    const optionsString = parsedQuery['options'] as string
    const streamNormalizedOptions = JSON.parse(optionsString) as StreamNormalizedRequestOptions

    debug('WebSocket /ws-stream-normalized started, options: %o', streamNormalizedOptions)

    const options = Array.isArray(streamNormalizedOptions) ? streamNormalizedOptions : [streamNormalizedOptions]
    let subSequentErrorsCount: { [key in Exchange]?: number } = {}

    const messagesIterables = options.map((option) => {
      // let's map from provided options to options and normalizers that needs to be added for dataTypes provided in options
      const messages = streamNormalized(
        {
          ...option,
          withDisconnectMessages: true,
          onError: (error) => {
            const exchange = option.exchange as Exchange
            if (subSequentErrorsCount[exchange] === undefined) {
              subSequentErrorsCount[exchange] = 0
            }

            subSequentErrorsCount[exchange]!++

            if (option.withErrorMessages && !ws.closed) {
              ws.send(
                JSON.stringify({
                  type: 'error',
                  exchange,
                  localTimestamp: new Date(),
                  details: error.message,
                  subSequentErrorsCount: subSequentErrorsCount[exchange]
                })
              )
            }

            debug('WebSocket /ws-stream-normalized %s WS connection error: %o', exchange, error)
          }
        },
        ...getNormalizers(option.dataTypes)
      )
      // separately check if any computables are needed for given dataTypes
      const computables = getComputables(option.dataTypes)

      if (computables.length > 0) {
        return compute(messages, ...computables)
      }

      return messages
    })

    const filterByDataType = constructDataTypeFilter(options)
    messages = messagesIterables.length === 1 ? messagesIterables[0] : combine(...messagesIterables)

    // A quiet exchange may not send another message for a long time, so do not wait for one to notice that the client left.
    ws.onclose = () => {
      messages?.return?.().catch((error) => debug('WebSocket /ws-stream-normalized cleanup error: %o', error))
    }

    for await (const message of messages) {
      if (ws.closed) {
        return
      }

      const exchange = message.exchange as Exchange

      if (subSequentErrorsCount[exchange] !== undefined && subSequentErrorsCount[exchange]! >= 50) {
        ws.end(1011, `Too many subsequent errors when connecting to  ${exchange} WS API`)
        return
      }

      if (!filterByDataType(message)) {
        continue
      }

      // handle backpressure in case of slow clients
      const bufferedAmount = ws.getBufferedAmount()
      if (bufferedAmount > 0) {
        const drainStartedAt = Date.now()
        const drained = await ws.drain(MAX_BACKPRESSURE_WAIT_MS)
        if (ws.closed) return

        if (!drained) {
          ws.end(1008, 'Too much backpressure')
          return
        }

        if (Date.now() - message.localTimestamp.valueOf() >= 6) {
          debug('Slow client, waited %d ms, buffered amount: %d', Date.now() - drainStartedAt, bufferedAmount)
        }
      }

      ws.send(JSON.stringify(message))

      if (message.type !== 'disconnect') {
        subSequentErrorsCount[exchange] = 0
      }
    }

    await ws.drain()

    ws.end(1000, 'WS stream-normalized finished')

    const endTimestamp = new Date().getTime()

    debug(
      'WebSocket /ws-stream-normalized finished, options: %o, time: %d seconds',
      streamNormalizedOptions,
      (endTimestamp - startTimestamp) / 1000
    )
  } catch (e: any) {
    if (!ws.closed) {
      ws.end(1011, e.toString())
    }

    debug('WebSocket /ws-stream-normalized  error: %o', e)
    console.error('WebSocket /ws-stream-normalized error:', e)
  } finally {
    // this will close underlying open WS connections
    if (messages !== undefined) {
      await messages.return?.()
    }
  }
}
