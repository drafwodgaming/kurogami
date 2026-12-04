import { Client, Events, GatewayIntentBits } from 'discord.js'
import { loadCommands } from '../handlers/command.handler.js'
import { loadComponents } from '../handlers/component.handler.js'
import { loadEvents } from '../handlers/event.handler.js'
import registerCommands from './services/command-registration.service.js'
import dbService from './services/mongo/database.service.js'

const INTENTS = [
  GatewayIntentBits.Guilds,
  GatewayIntentBits.GuildMembers,
  GatewayIntentBits.GuildVoiceStates
]

const HEARTBEAT_INTERVAL = 30_000

const getConfig = () => ({
  token: process.env.DISCORD_TOKEN,
  clientId: process.env.DISCORD_CLIENT_ID,
  restVersion: process.env.REST_VERSION,
  mongoUrl: process.env.MONGO_URL,
  uptimeKumaPushUrl: process.env.UPTIME_KUMA_PUSH_URL
})

const createPushMonitor = (client, pushUrl, logger) => {
  let interval = null
  let connected = false
  let hasConnected = false
  let requestInProgress = false
  let pendingHeartbeat = null

  if (!pushUrl) {
    logger.warn('Uptime Kuma Push URL is not configured')
    return () => {}
  }

  const sendHeartbeat = async (status, message) => {
    pendingHeartbeat = { status, message }

    if (requestInProgress) return

    requestInProgress = true

    try {
      while (pendingHeartbeat) {
        const heartbeat = pendingHeartbeat
        pendingHeartbeat = null

        const url = new URL(pushUrl)

        url.searchParams.set('status', heartbeat.status)
        url.searchParams.set('msg', heartbeat.message)
        url.searchParams.delete('ping')

        const response = await fetch(url, {
          method: 'GET',
          signal: AbortSignal.timeout(10_000)
        })

        if (!response.ok) {
          logger.warn(`Uptime Kuma heartbeat failed: HTTP ${response.status}`)
        }
      }
    } catch (error) {
      logger.warn(`Uptime Kuma heartbeat error: ${error.message}`)
    } finally {
      requestInProgress = false
    }
  }

  const setGatewayStatus = (status, message) => {
    connected = status === 'up'

    if (connected) hasConnected = true

    if (hasConnected) {
      void sendHeartbeat(status, message)
    }
  }

  client.once(Events.ClientReady, () => {
    logger.info('Discord Gateway connected')
    setGatewayStatus('up', 'Discord Gateway connected')
  })

  client.on(Events.ShardDisconnect, (event, shardId) => {
    logger.warn(
      `Discord Gateway disconnected | Shard: ${shardId} | Code: ${event.code} | Reason: ${event.reason || 'No reason provided'}`
    )

    setGatewayStatus('down', 'Discord Gateway disconnected')
  })

  client.on(Events.ShardReconnecting, shardId => {
    logger.warn(`Discord Gateway reconnecting | Shard: ${shardId}`)
    setGatewayStatus('down', 'Discord Gateway reconnecting')
  })

  client.on(Events.ShardResume, (replayed, shardId) => {
    logger.info(`Discord Gateway connection resumed | Shard: ${shardId} | Replayed: ${replayed}`)
    setGatewayStatus('up', 'Discord Gateway connection resumed')
  })

  interval = setInterval(() => {
    if (!hasConnected) return

    const status = connected && client.isReady() ? 'up' : 'down'
    const message = status === 'up' ? 'Discord Gateway connected' : 'Discord Gateway disconnected'

    void sendHeartbeat(status, message)
  }, HEARTBEAT_INTERVAL)

  interval.unref()

  logger.info('Uptime Kuma Push Monitor initialized')

  return () => {
    if (interval) clearInterval(interval)
    interval = null
    pendingHeartbeat = null
  }
}

const createShutdown = (client, logger, stopPushMonitor) => {
  let isShuttingDown = false

  return async reason => {
    if (isShuttingDown) return
    isShuttingDown = true

    logger.warn(`Shutting down... Reason: ${reason}`)

    stopPushMonitor()

    await Promise.allSettled([dbService.disconnect(), client.destroy()])

    logger.info('Bot shut down successfully')
    process.exit(0)
  }
}

const setupProcessListeners = (shutdown, logger) => {
  process.once('SIGINT', () => shutdown('SIGINT'))
  process.once('SIGTERM', () => shutdown('SIGTERM'))

  process.on('unhandledRejection', error => {
    logger.error('Unhandled Rejection:', error)
    shutdown('unhandled_rejection')
  })

  process.on('uncaughtException', error => {
    logger.error('Uncaught Exception:', error)
    shutdown('uncaught_exception')
  })
}

const loadBotData = async (config, logger) => {
  const [commands, components] = await Promise.all([
    loadCommands(logger),
    loadComponents(logger),
    dbService.connect(config.mongoUrl, logger)
  ])

  return { commands, components }
}

const startBot = async logger => {
  logger.info('Starting Discord Bot...')

  const config = getConfig()
  const client = new Client({ intents: INTENTS })

  let stopPushMonitor = () => {}

  const shutdown = createShutdown(client, logger, () => stopPushMonitor())

  setupProcessListeners(shutdown, logger)

  const { commands, components } = await loadBotData(config, logger)

  await loadEvents(client, logger, { commands, ...components })

  const commandData = [...commands.values()].map(command => command.data)

  if (commandData.length) {
    await registerCommands(config, logger, commandData)
  }

  stopPushMonitor = createPushMonitor(client, config.uptimeKumaPushUrl, logger)

  await client.login(config.token)

  logger.info(`Bot started as ${client.user?.displayName ?? client.user?.username}`)
}

export default startBot
