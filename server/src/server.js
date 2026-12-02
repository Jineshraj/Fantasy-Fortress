import 'dotenv/config'
import http from 'http'
import { processTelegramMessage } from './services/telegramBotService.js'
import { executeDailySyncPipeline } from '../scripts/runNightlySyncCron.js'
import { getActiveGameweek } from './services/sheetsService.js'
import { pipelineMutex } from './lib/mutex.js'
import { safeSecretEqual, answerTelegramCallback, dispatchTelegramReply } from './lib/telegramTransport.js'

const PORT = process.env.PORT || 3000

// Bounded in-memory deduplication for Telegram retries (M-11)
const processedUpdateIds = new Set()
const MAX_TRACKED_UPDATES = 500
function markUpdateProcessed(updateId) {
  if (updateId === undefined || updateId === null) return false
  if (processedUpdateIds.has(updateId)) return true
  processedUpdateIds.add(updateId)
  if (processedUpdateIds.size > MAX_TRACKED_UPDATES) {
    const oldest = processedUpdateIds.values().next().value
    processedUpdateIds.delete(oldest)
  }
  return false
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`)

  // 1. Health Check Endpoint (For Render / Uptime Monitors)
  if (url.pathname === '/health' || url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(
      JSON.stringify({
        status: 'healthy',
        service: 'Fantasy Fortress Backend Engine',
        uptime: process.uptime(),
        timestamp: new Date().toISOString(),
      })
    )
    return
  }

  // 2. Telegram Webhook Endpoint
  if (url.pathname === '/webhook/telegram' && req.method === 'POST') {
    const webhookSecret = process.env.TELEGRAM_WEBHOOK_SECRET
    if (!webhookSecret) {
      console.error('[Security] TELEGRAM_WEBHOOK_SECRET is not configured! Denying webhook request.')
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Unauthorized: TELEGRAM_WEBHOOK_SECRET is required' }))
      return
    }

    const headerSecret = String(req.headers['x-telegram-bot-api-secret-token'] || '')
    if (!safeSecretEqual(headerSecret, webhookSecret)) {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Unauthorized: Invalid Telegram webhook secret' }))
      return
    }

    const contentType = req.headers['content-type'] || ''
    if (!contentType.includes('application/json')) {
      res.writeHead(415, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Unsupported Media Type: Expected application/json' }))
      return
    }

    const chunks = []
    let totalBytes = 0
    let bodyTooLarge = false
    const MAX_BODY_SIZE = 1e6 // 1MB max payload

    req.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      totalBytes += buf.length
      if (totalBytes > MAX_BODY_SIZE) {
        bodyTooLarge = true
        res.writeHead(413, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Payload too large' }))
        req.destroy()
        return
      }
      chunks.push(buf)
    })
    req.on('end', async () => {
      if (bodyTooLarge) return
      try {
        // M-09: Decode complete Buffer payload once to avoid splitting multi-byte UTF-8
        const body = Buffer.concat(chunks).toString('utf8')
        const update = JSON.parse(body)

        // M-11: Ignore duplicate Telegram retries
        if (markUpdateProcessed(update.update_id)) {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: true, deduplicated: true }))
          return
        }

        const botToken = String(process.env.TELEGRAM_BOT_TOKEN || '').replace(/['"]/g, '').trim()

        // H-03: Acknowledge callback queries promptly so Telegram clears loading spinner
        if (update.callback_query?.id) {
          await answerTelegramCallback(update.callback_query.id, botToken)
        }

        const result = await processTelegramMessage(update)
        await dispatchTelegramReply(result, botToken)

        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
      } catch (err) {
        console.error('[Webhook Error]', err)
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Internal server error' }))
      }
    })
    return
  }

  // 3. Automated External Cron Trigger Endpoint (For Cron-Job.org / Render Cron) (Fixes HIGH-10 & P0-2)
  if ((url.pathname === '/api/sync' || url.pathname === '/cron/sync') && (req.method === 'POST' || req.method === 'GET')) {
    const cronSecret = process.env.CRON_SECRET
    const authHeader = String(req.headers['authorization'] || '')
    const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : ''
    // Keep ?secret= query param only for GET cron triggers (cron-job.org); prefer Bearer header
    const secretParam = req.method === 'GET' ? (url.searchParams.get('secret') || '') : ''

    const authorized =
      Boolean(cronSecret) &&
      (safeSecretEqual(bearerToken, cronSecret) || (secretParam && safeSecretEqual(secretParam, cronSecret)))

    if (!authorized) {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Unauthorized: Valid CRON_SECRET is required' }))
      return
    }

    // H-05: Reject overlapping sync requests immediately with 409 Conflict
    if (pipelineMutex.isLocked) {
      res.writeHead(409, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ success: false, error: 'Pipeline sync is already in progress' }))
      return
    }

    const gwParam = url.searchParams.get('gw')
    try {
      const targetGw = gwParam ? Number(gwParam) : await getActiveGameweek()
      if (isNaN(targetGw) || targetGw < 1 || targetGw > 38) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Invalid gameweek parameter. Must be between 1 and 38.' }))
        return
      }
      console.log(`[HTTP Trigger] Initiating pipeline sync for GW${targetGw}...`)

      // Execute pipeline asynchronously (executeDailySyncPipeline acquires pipelineMutex)
      executeDailySyncPipeline(targetGw).catch((err) => console.error('[Sync Error]', err))

      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          success: true,
          message: `Pipeline sync initiated for GW${targetGw}`,
          timestamp: new Date().toISOString(),
        })
      )
    } catch (err) {
      console.error('[Cron Trigger Error]', err)
      res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Internal server error' }))
    }
    return
  }

  // 404 Fallback
  res.writeHead(404, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ error: 'Not Found' }))
})

server.listen(PORT, () => {
  console.log(`\n===========================================================`)
  console.log(`🚀 FANTASY FORTRESS PRODUCTION SERVER RUNNING ON PORT ${PORT}`)
  console.log(`- Health Check:  http://localhost:${PORT}/health`)
  console.log(`- Telegram Hook: http://localhost:${PORT}/webhook/telegram`)
  console.log(`- Cron Trigger:  http://localhost:${PORT}/api/sync`)
  console.log(`===========================================================\n`)
})
