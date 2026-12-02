import { matchLineupWithAI } from './universalAiMatcher.js'
import { extractLineupWithAI } from './aiExtractor.js'
import { validateAndMatchRoster } from './rosterValidator.js'
import { upsertLineupToSheet, fetchTeamSquadFromSheet, resolveExactTabName, fetchSubmittedTeamsFromSheet, getActiveGameweek, REAL_16_TABS } from './sheetsService.js'
import { formatTeamWhatsAppPoints, formatAllTeamsWhatsAppPoints, formatGwStandingsWhatsApp, formatSeasonStandingsWhatsApp } from './whatsappFormatterService.js'

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

// Active Gameweek tracking (dynamic fallback to Google Sheet with manual admin override)
let explicitAdminGw = null

export async function getCurrentActiveGw() {
  if (explicitAdminGw !== null) return explicitAdminGw
  try {
    return await getActiveGameweek()
  } catch (e) {
    return 1
  }
}

/**
 * Returns allowed admin Telegram user IDs from .env
 */
function getAllowedAdminIds() {
  const envAdmins = process.env.ALLOWED_ADMIN_IDS || ''
  return envAdmins
    .split(',')
    .map((id) => id.trim())
    .filter((id) => id.length > 0)
}

/**
 * Checks if a Telegram user is an authorized admin
 */
export function isAuthorizedAdmin(userId) {
  const allowedIds = getAllowedAdminIds()
  if (allowedIds.length === 0) {
    console.warn(`[Security] ALLOWED_ADMIN_IDS is not configured in .env! Denying access to User ID: ${userId}`)
    return false
  }
  return allowedIds.includes(String(userId))
}

/**
 * Returns the interactive admin keyboard buttons with live active GW display
 */
export function getAdminKeyboard(gw = 1) {
  return {
    reply_markup: {
      keyboard: [
        [{ text: `📌 Active: GW${gw}` }, { text: '📊 Missing Teams' }],
        [{ text: '📋 Export WhatsApp Points' }, { text: '❓ Help' }],
      ],
      resize_keyboard: true,
      persistent: true,
    },
  }
}

/**
 * Generates an inline keyboard with all 16 teams + 'Export All' + Standings buttons
 */
export function getExportPointsInlineKeyboard(gw = 1) {
  const inline_keyboard = [
    [{ text: `📤 Export All (16 Teams + Standings)`, callback_data: `exp_all_${gw}` }],
    [
      { text: `📊 GW${gw} Standings`, callback_data: `exp_gwst_${gw}` },
      { text: `🏆 Season Standings`, callback_data: `exp_sst_${gw}` },
    ]
  ]

  // Add 16 teams in 2-column rows
  for (let i = 0; i < REAL_16_TABS.length; i += 2) {
    const row = []
    const t1 = REAL_16_TABS[i]
    row.push({ text: t1, callback_data: `exp_team_${t1}_${gw}` })
    if (i + 1 < REAL_16_TABS.length) {
      const t2 = REAL_16_TABS[i + 1]
      row.push({ text: t2, callback_data: `exp_team_${t2}_${gw}` })
    }
    inline_keyboard.push(row)
  }

  return { reply_markup: { inline_keyboard } }
}

/**
 * Main Telegram Webhook Payload Processor
 */
export async function processTelegramMessage(update) {
  // 1. Handle Callback Query (Inline Keyboard Clicks)
  if (update.callback_query) {
    const cb = update.callback_query
    const chatId = cb.message?.chat?.id
    const userId = cb.from?.id || chatId
    const data = cb.data || ''

    if (!isAuthorizedAdmin(userId)) {
      return { chatId, text: '⛔ <b>Access Denied</b>', options: { parse_mode: 'HTML' } }
    }

    // Handle "Export All Teams + Standings"
    if (data.startsWith('exp_all_')) {
      const gw = parseInt(data.replace('exp_all_', ''), 10) || (await getCurrentActiveGw())
      const allResults = await formatAllTeamsWhatsAppPoints(gw)
      const messages = allResults.filter(r => r.success).map(r => r.message)

      return {
        chatId,
        isBatch: true,
        messages,
        summaryText: `✅ <b>Exported All 16 Teams &amp; Standings for GW${gw}!</b>\n(Sent ${messages.length} WhatsApp-ready messages below)`,
      }
    }

    // Handle "GW Standings Only"
    if (data.startsWith('exp_gwst_')) {
      const gw = parseInt(data.replace('exp_gwst_', ''), 10) || (await getCurrentActiveGw())
      try {
        const gwMsg = await formatGwStandingsWhatsApp(gw)
        return { chatId, text: gwMsg }
      } catch (err) {
        return { chatId, text: `⚠️ <b>Error generating GW${gw} standings:</b>\n${escapeHtml(err.message)}`, options: { parse_mode: 'HTML' } }
      }
    }

    // Handle "Season Standings Only"
    if (data.startsWith('exp_sst_')) {
      const gw = parseInt(data.replace('exp_sst_', ''), 10) || (await getCurrentActiveGw())
      try {
        const sMsg = await formatSeasonStandingsWhatsApp(gw)
        return { chatId, text: sMsg }
      } catch (err) {
        return { chatId, text: `⚠️ <b>Error generating Season standings:</b>\n${escapeHtml(err.message)}`, options: { parse_mode: 'HTML' } }
      }
    }

    // Handle "Export Single Team"
    if (data.startsWith('exp_team_')) {
      const parts = data.replace('exp_team_', '').split('_')
      const targetGw = parseInt(parts.pop(), 10) || (await getCurrentActiveGw())
      const teamName = parts.join('_')

      try {
        const teamMsg = await formatTeamWhatsAppPoints(teamName, targetGw)
        return {
          chatId,
          text: teamMsg,
        }
      } catch (err) {
        return {
          chatId,
          text: `⚠️ <b>Error generating points for ${escapeHtml(teamName)} (GW${targetGw}):</b>\n${escapeHtml(err.message)}`,
          options: { parse_mode: 'HTML' },
        }
      }
    }

    return null
  }

  const message = update.message
  if (!message || !message.text) return null

  const chatId = message.chat.id
  const userId = message.from?.id || chatId
  const text = message.text.trim()

  // 0. Security Whitelist Check MUST run BEFORE any Google Sheets reads (M-11)
  if (!isAuthorizedAdmin(userId)) {
    console.warn(`[Security] Blocked unauthorized access from User ID: ${userId}`)
    return {
      chatId,
      text: '⛔ <b>Access Denied</b>\n\nThis bot is private to authorized Fantasy Football League Admins.',
      options: { parse_mode: 'HTML' },
    }
  }

  const currentGw = await getCurrentActiveGw()

  // 0b. Handle /start centrally so both webhook and polling behave identically (H-03 / L-02)
  if (text === '/start' || text.startsWith('/start ')) {
    return {
      chatId,
      text:
        `👋 <b>Welcome Admin to Fantasy Fortress Admin Bot!</b>\n\n` +
        `• Forward any WhatsApp lineup message to parse &amp; save to Google Sheets.\n` +
        `• Tap <b>📋 Export WhatsApp Points</b> to get weekly WhatsApp points cards.`,
      options: { parse_mode: 'HTML', ...getAdminKeyboard(currentGw) },
    }
  }

  // 1. Handle Command: Set Custom Gameweek (e.g. /setgw 1, /gw 1)
  const setGwMatch = text.match(/^\/(?:setgw|gw)\s+(\d+)$/i)
  if (setGwMatch) {
    const requestedGw = parseInt(setGwMatch[1], 10)
    if (isNaN(requestedGw) || requestedGw < 1 || requestedGw > 38) {
      return {
        chatId,
        text: '⚠️ <b>Invalid Gameweek:</b> Gameweek must be between 1 and 38.',
        options: { parse_mode: 'HTML', ...getAdminKeyboard(currentGw) },
      }
    }
    explicitAdminGw = requestedGw
    const submittedList = await fetchSubmittedTeamsFromSheet(explicitAdminGw)

    const replyText =
      `🎯 <b>ACTIVE GAMEWEEK LOCKED TO GW${explicitAdminGw}</b>\n\n` +
      `📊 Progress: <b>${submittedList.length} / 16 Teams Submitted</b>\n\n` +
      `All forwarded lineups will strictly save under <b>GW${explicitAdminGw}</b>.`

    return { chatId, text: replyText, options: { parse_mode: 'HTML', ...getAdminKeyboard(explicitAdminGw) } }
  }

  // 2. Handle Tap on Active GW Button (e.g. 📌 Active: GW1)
  if (text.startsWith('📌 Active: GW')) {
    const submittedList = await fetchSubmittedTeamsFromSheet(currentGw)

    const replyText =
      `📌 <b>CURRENT ACTIVE TARGET: GW${currentGw}</b>\n\n` +
      `📊 Live Sheet Progress: <b>${submittedList.length} / 16 Teams Submitted</b>\n\n` +
      `💡 <b>To switch to a different Gameweek:</b>\n` +
      `Type <code>/setgw &lt;number&gt;</code> (example: <code>/setgw ${currentGw + 1}</code>).`

    return { chatId, text: replyText, options: { parse_mode: 'HTML', ...getAdminKeyboard(currentGw) } }
  }

  // 3. Handle Command: Check Missing Teams (Dynamically reads Google Sheet Lineup_Rosters tab)
  if (text === '📊 Missing Teams' || text === '/missing') {
    const submittedList = await fetchSubmittedTeamsFromSheet(currentGw)
    const submittedSet = new Set(submittedList)
    const missing = REAL_16_TABS.filter((t) => !submittedSet.has(t))

    let replyText =
      `📊 <b>GW${currentGw} SUBMISSION PROGRESS</b>\n` +
      `✅ <b>${submittedList.length} / 16 Teams Submitted</b>\n\n`

    if (missing.length === 0) {
      replyText += `🎉 <b>All 16 teams have submitted for GW${currentGw}!</b>`
    } else {
      replyText +=
        `⏳ <b>STILL MISSING (${missing.length}):</b>\n` +
        missing.map((t, i) => `${i + 1}. ${escapeHtml(t)}`).join('\n')
    }

    return { chatId, text: replyText, options: { parse_mode: 'HTML', ...getAdminKeyboard(currentGw) } }
  }

  // 4. Handle Standings Shortcut Commands (/standings, /season)
  const standingsMatch = text.match(/^\/standings(?:\s+(\d+))?$/i)
  if (standingsMatch) {
    const gw = standingsMatch[1] ? parseInt(standingsMatch[1], 10) : currentGw
    if (isNaN(gw) || gw < 1 || gw > 38) {
      return { chatId, text: '⚠️ <b>Invalid Gameweek:</b> Gameweek must be between 1 and 38.', options: { parse_mode: 'HTML' } }
    }
    try {
      const gwMsg = await formatGwStandingsWhatsApp(gw)
      return { chatId, text: gwMsg }
    } catch (err) {
      return { chatId, text: `⚠️ <b>Error:</b> ${escapeHtml(err.message)}`, options: { parse_mode: 'HTML' } }
    }
  }

  const seasonMatch = text.match(/^\/season(?:\s+(\d+))?$/i)
  if (seasonMatch) {
    const gw = seasonMatch[1] ? parseInt(seasonMatch[1], 10) : currentGw
    if (isNaN(gw) || gw < 1 || gw > 38) {
      return { chatId, text: '⚠️ <b>Invalid Gameweek:</b> Gameweek must be between 1 and 38.', options: { parse_mode: 'HTML' } }
    }
    try {
      const sMsg = await formatSeasonStandingsWhatsApp(gw)
      return { chatId, text: sMsg }
    } catch (err) {
      return { chatId, text: `⚠️ <b>Error:</b> ${escapeHtml(err.message)}`, options: { parse_mode: 'HTML' } }
    }
  }

  // 5. Handle Export WhatsApp Points Menu (Button or Command)
  if (text === '📋 Export WhatsApp Points' || text === '/export' || text === '/points' || text.match(/^\/points\s+(\d+)$/i)) {
    const customGwMatch = text.match(/^\/points\s+(\d+)$/i)
    const targetGw = customGwMatch ? parseInt(customGwMatch[1], 10) : currentGw
    if (isNaN(targetGw) || targetGw < 1 || targetGw > 38) {
      return { chatId, text: '⚠️ <b>Invalid Gameweek:</b> Gameweek must be between 1 and 38.', options: { parse_mode: 'HTML' } }
    }

    const replyText =
      `📋 <b>EXPORT WHATSAPP POINTS (GW${targetGw})</b>\n\n` +
      `Select a team or standings below, or tap <b>Export All</b> to send everything:`

    return {
      chatId,
      text: replyText,
      options: {
        parse_mode: 'HTML',
        ...getExportPointsInlineKeyboard(targetGw),
      },
    }
  }

  // 5b. Handle Specific Team Export via Command (e.g. /points Reds 3, /points all 3)
  const teamExportMatch = text.match(/^\/points\s+([a-zA-Z\s\(\)]+?)(?:\s+(\d+))?$/i)
  if (teamExportMatch) {
    const rawTarget = teamExportMatch[1].trim()
    const customGw = teamExportMatch[2] ? parseInt(teamExportMatch[2], 10) : currentGw
    if (isNaN(customGw) || customGw < 1 || customGw > 38) {
      return { chatId, text: '⚠️ <b>Invalid Gameweek:</b> Gameweek must be between 1 and 38.', options: { parse_mode: 'HTML' } }
    }

    if (rawTarget.toLowerCase() === 'all') {
      const allResults = await formatAllTeamsWhatsAppPoints(customGw)
      const messages = allResults.filter(r => r.success).map(r => r.message)

      return {
        chatId,
        isBatch: true,
        messages,
        summaryText: `✅ <b>Exported All 16 Teams &amp; Standings for GW${customGw}!</b>\n(Sent ${messages.length} WhatsApp-ready messages below)`,
      }
    }

    const resolved = resolveExactTabName(rawTarget)
    if (resolved) {
      try {
        const teamMsg = await formatTeamWhatsAppPoints(resolved, customGw)
        return {
          chatId,
          text: teamMsg,
        }
      } catch (err) {
        return {
          chatId,
          text: `⚠️ <b>Error generating points for ${escapeHtml(resolved)} (GW${customGw}):</b>\n${escapeHtml(err.message)}`,
          options: { parse_mode: 'HTML' },
        }
      }
    }
    return {
      chatId,
      text: `⚠️ <b>Unknown team:</b> "${escapeHtml(rawTarget)}". Please use one of the 16 league team names.`,
      options: { parse_mode: 'HTML' },
    }
  }

  // 6. Handle Command: Help
  if (text === '❓ Help' || text === '/help') {
    const replyText =
      `📖 <b>Fantasy Fortress Admin Bot Guide:</b>\n\n` +
      `• <b>Forward any WhatsApp lineup message</b> : Bot parses, auto-fills 11+4, and saves to Google Sheet.\n` +
      `• <b>📋 Export WhatsApp Points</b> : Generates WhatsApp-ready copy-paste cards for teams, GW standings &amp; Season standings.\n` +
      `• <code>/points all [gw]</code> : Export all 16 teams + GW &amp; Season standings.\n` +
      `• <code>/points &lt;team&gt; [gw]</code> : Export specific team (e.g. <code>/points Reds 3</code>).\n` +
      `• <code>/standings [gw]</code> : Export GW Standings.\n` +
      `• <code>/season [gw]</code> : Export Season Standings.\n` +
      `• <code>/setgw &lt;number&gt;</code> : Lock target gameweek manually (e.g. <code>/setgw 3</code>).\n` +
      `• <b>📊 Missing Teams</b> : Shows live missing teams for GW${currentGw} directly from Google Sheet.`

    return { chatId, text: replyText, options: { parse_mode: 'HTML', ...getAdminKeyboard(currentGw) } }
  }

  // 7. Handle Message: Process Lineup Text using 2-Stage Universal AI Matcher
  try {
    console.log(`[Telegram Bot] Processing lineup text for GW${currentGw}...`)

    // Step A: Fast Team Name Extraction
    const initialParsed = await extractLineupWithAI(text)
    const teamName = resolveExactTabName(initialParsed.team_name)
    console.log(`[Telegram Bot] Resolved Team Tab: "${teamName}"`)

    // M-03: Fail closed when team cannot be resolved to one of the 16 franchises
    if (!teamName || !REAL_16_TABS.includes(teamName)) {
      return {
        chatId,
        text:
          `⚠️ <b>TEAM NOT IDENTIFIED:</b> Could not match "<code>${escapeHtml(initialParsed.team_name || 'empty')}</code>" to any of the 16 franchises.\n\n` +
          `Nothing was saved. Please include the exact Team Name in the message and forward again.`,
        options: { parse_mode: 'HTML', ...getAdminKeyboard(currentGw) },
      }
    }

    // Step B: Dynamically load official squad for this team from Google Sheets
    const officialSquad = await fetchTeamSquadFromSheet(teamName)

    // Step C: Universal AI Matching - Passes raw text AND official squad to AI to match all nicknames/initials
    let finalParsed = initialParsed
    if (officialSquad && officialSquad.length > 0) {
      try {
        finalParsed = await matchLineupWithAI(text, officialSquad)
      } catch (e) {
        console.warn('[Telegram Bot] Universal matcher error, using initial parsed:', e.message)
      }
    }

    finalParsed.gameweek = currentGw
    finalParsed.team_name = teamName

    // Step D: Validate formation and auto-fill any missing spots
    const validatedLineup = validateAndMatchRoster(finalParsed, officialSquad)

    // Safety guard: reject saving if lineup has fewer than 11 starters
    if (!validatedLineup || !validatedLineup.starters || validatedLineup.starters.length < 11) {
      const identifiedCount = validatedLineup?.starters?.length || 0
      const warningDetails = validatedLineup?.warnings?.length
        ? `\n\n<b>Diagnostics:</b>\n` + validatedLineup.warnings.map((w) => `• ${escapeHtml(w)}`).join('\n')
        : ''
      return {
        chatId,
        text:
          `⚠️ <b>LINEUP REJECTED:</b> Only ${identifiedCount} / 11 starters identified for <b>${escapeHtml(teamName)}</b>.\n\n` +
          `Refusing to save an incomplete lineup to the database. Please verify player names/formatting and submit again.${warningDetails}`,
        options: { parse_mode: 'HTML', ...getAdminKeyboard(currentGw) },
      }
    }

    // Check prior submission status before upsert so SAVED vs UPDATED reflects actual history
    const priorSubmittedList = await fetchSubmittedTeamsFromSheet(currentGw)
    const isUpdate = priorSubmittedList.some((t) => t.toLowerCase() === teamName.toLowerCase())

    // Step E: True UPSERT to Lineup_Rosters tab (Replaces existing team rows, 0 duplicates)
    await upsertLineupToSheet(validatedLineup)

    // Fetch live submitted teams list after upsert
    const submittedList = await fetchSubmittedTeamsFromSheet(currentGw)
    const missingCount = 16 - submittedList.length

    const startingGk = (validatedLineup.starters || []).find(
      (p) => (p.pos || '').toUpperCase() === 'GK' || (p.pos || '').toUpperCase() === 'GKP'
    )

    let replyText =
      (isUpdate ? `✅ <b>UPDATED &amp; VALIDATED:</b> ` : `✅ <b>SAVED &amp; VALIDATED:</b> `) +
      `<b>${escapeHtml(teamName)}</b> (GW${currentGw})\n` +
      `🧤 Goalkeeper: <b>${escapeHtml(startingGk ? startingGk.name : '⚠️ None')}</b>\n` +
      `📐 Formation: <b>${escapeHtml(validatedLineup.formation)}</b> ${validatedLineup.isFormationValid ? '✅' : '⚠️'}\n` +
      `👑 Captain: <b>${escapeHtml(validatedLineup.captain)}</b>\n` +
      `⚔️ Vice: <b>${escapeHtml(validatedLineup.vice_captain)}</b>\n\n`

    if (finalParsed.parserSource === 'DETERMINISTIC_FALLBACK') {
      replyText += `⚠️ <b>NOTICE: Parsed via Backup Fallback Parser (Groq AI was unreachable). Please verify Captain, VC &amp; Bench carefully!</b>\n\n`
    } else {
      replyText += `🧠 <b>Engine: ${escapeHtml(finalParsed.modelUsed || 'Groq AI')}</b>\n\n`
    }

    replyText +=
      `📊 Progress: <b>${submittedList.length} / 16 Teams Submitted</b>\n` +
      `⏳ Still Missing: <b>${missingCount} teams</b>`

    if (validatedLineup.autoFillNotices && validatedLineup.autoFillNotices.length > 0) {
      replyText += `\n\nℹ️ <b>Auto-Fill Applied:</b>\n` + validatedLineup.autoFillNotices.map((n) => `• ${escapeHtml(n)}`).join('\n')
    }

    if (validatedLineup.warnings && validatedLineup.warnings.length > 0) {
      replyText += `\n\n⚠️ <b>Warnings:</b>\n` + validatedLineup.warnings.map((w) => escapeHtml(w)).join('\n')
    }

    return { chatId, text: replyText, options: { parse_mode: 'HTML', ...getAdminKeyboard(currentGw) } }
  } catch (error) {
    console.error('[Telegram Bot Error]', error)
    const replyText =
      `⚠️ <b>Lineup Parsing Error</b>\n\n` +
      `${escapeHtml(error.message)}\n\n` +
      `<i>Please check your raw text and try forwarding again.</i>`
    return { chatId, text: replyText, options: { parse_mode: 'HTML', ...getAdminKeyboard(currentGw) } }
  }
}
