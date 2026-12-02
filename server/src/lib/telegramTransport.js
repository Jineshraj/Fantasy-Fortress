import crypto from 'crypto'

/**
 * Constant-time string comparison using SHA-256 digests so lengths never leak.
 */
export function safeSecretEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false
  const digestA = crypto.createHash('sha256').update(a, 'utf8').digest()
  const digestB = crypto.createHash('sha256').update(b, 'utf8').digest()
  return crypto.timingSafeEqual(digestA, digestB)
}

/**
 * Answers a Telegram inline callback query to clear the client loading spinner.
 */
export async function answerTelegramCallback(callbackQueryId, botToken, fetchImpl = fetch) {
  if (!callbackQueryId || !botToken) return
  try {
    await fetchImpl(`https://api.telegram.org/bot${botToken}/answerCallbackQuery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ callback_query_id: callbackQueryId }),
    })
  } catch (err) {
    console.warn('[Telegram Webhook] Failed to answer callback query:', err.message)
  }
}

/**
 * Sends a single message or a throttled batch of WhatsApp export cards via Telegram Bot API.
 */
export async function dispatchTelegramReply(result, botToken, { fetchImpl = fetch, sleepMs = 300 } = {}) {
  if (!result || !result.chatId || !botToken) return 0
  const sendUrl = `https://api.telegram.org/bot${botToken}/sendMessage`
  const postMessage = async (text, options = {}) => {
    await fetchImpl(sendUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: result.chatId,
        text,
        ...options,
      }),
    })
  }

  let sentCount = 0
  if (result.isBatch && Array.isArray(result.messages)) {
    if (result.summaryText) {
      await postMessage(result.summaryText, { parse_mode: 'HTML' })
      sentCount++
    }
    for (const msg of result.messages) {
      await postMessage(msg)
      sentCount++
      if (sleepMs > 0) {
        await new Promise((r) => setTimeout(r, sleepMs))
      }
    }
  } else if (result.text) {
    await postMessage(result.text, result.options || {})
    sentCount++
  }
  return sentCount
}
