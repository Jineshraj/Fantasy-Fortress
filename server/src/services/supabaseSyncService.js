import 'dotenv/config'
import { google } from 'googleapis'
import { getGoogleAuth } from '../lib/auth.js'
import { supabase, assertSupabaseServiceRole } from '../lib/supabase.js'
import { TEAM_STADIUM_MAP } from './scoringEngine.js'
import { normalizeName } from './rosterValidator.js'
import { getSpreadsheetId } from '../lib/sheetUtils.js'

async function upsertInChunks(table, rows, onConflict, chunkSize = 50) {
  let ok = true
  for (let i = 0; i < rows.length; i += chunkSize) {
    const chunk = rows.slice(i, i + chunkSize)
    let attempts = 3
    let lastErr = null
    while (attempts > 0) {
      try {
        const { error } = await supabase.from(table).upsert(chunk, { onConflict })
        if (error) {
          lastErr = error
          attempts--
          if (attempts > 0) await new Promise((r) => setTimeout(r, 1000))
        } else {
          lastErr = null
          break
        }
      } catch (err) {
        lastErr = err
        attempts--
        if (attempts > 0) await new Promise((r) => setTimeout(r, 1000))
      }
    }
    if (lastErr) {
      ok = false
      console.warn(`[Supabase] ${table} Upsert Error (chunk ${Math.floor(i / chunkSize) + 1}):`, lastErr.message || lastErr)
    }
  }
  return ok
}

/**
 * Synchronizes Google Sheets verified data into Supabase PostgreSQL
 * @param {number} targetGw - Target Gameweek
 * @param {Map} teamResults - Optional in-memory team results from scoring engine
 */
export async function syncAllToSupabase(targetGw, teamResults = null) {
  if (targetGw === undefined || targetGw === null) {
    throw new Error('[Supabase Sync] ERROR: targetGw is required. Pass explicit GW or use getActiveGameweek().')
  }
  // M-04 / L-05: Refuse to run without service role key (no silent anon-key fallback)
  assertSupabaseServiceRole()
  if (!supabase) {
    throw new Error('[Supabase Sync] Supabase client could not be initialized.')
  }

  const spreadsheetId = getSpreadsheetId()
  const auth = getGoogleAuth()
  const sheets = google.sheets({ version: 'v4', auth })
  const failedTables = new Set()

  console.log('\n===========================================================')
  console.log(`🗄️ SYNCING COMPLETE LEAGUE DATA TO SUPABASE POSTGRESQL (GW${targetGw})`)
  console.log('===========================================================')

  try {
    // 1. Sync 16 Franchises (teams table)
    console.log('[1/7] Syncing Teams...')
    const teamRows = Object.entries(TEAM_STADIUM_MAP).map(([teamName, info]) => ({
      name: teamName,
      stadium_name: info.stadium,
      home_club: info.homeClub,
    }))
    const { error: teamErr } = await supabase.from('teams').upsert(teamRows, { onConflict: 'name' })
    if (teamErr) {
      failedTables.add('teams')
      console.warn('[Supabase] Teams Upsert Error:', teamErr.message)
    } else console.log(`✅ Synced ${teamRows.length} Teams.`)

    // 2. Sync Master Players Registry (players table)
    console.log('[2/7] Syncing Master Players Registry...')
    try {
      const [playersRes, mappingsRes] = await Promise.all([
        sheets.spreadsheets.values.get({
          spreadsheetId,
          range: 'Players!A2:G',
        }),
        sheets.spreadsheets.values.get({
          spreadsheetId,
          range: 'Player_ID_Mappings!A2:F',
        }).catch(() => ({ data: { values: [] } })),
      ])

      const idMap = new Map()
      for (const m of (mappingsRes.data?.values || [])) {
        const tmId = String(m[0] || '').trim()
        const pName = String(m[1] || '').trim().toLowerCase()
        const pClub = String(m[2] || '').trim().toLowerCase()
        const apiFootballId = String(m[3] || '').trim() || null
        const sofaScoreId = String(m[4] || '').trim() || null
        if (tmId) idMap.set(`tm_${tmId}`, { apiFootballId, sofaScoreId })
        if (pName && pClub) idMap.set(`${pName}|${pClub}`, { apiFootballId, sofaScoreId })
      }

      const playerRows = (playersRes.data.values || []).map((r) => {
        const tmId = String(r[0] || '').trim() || null
        const name = String(r[1] || '').trim()
        let rawPos = String(r[3] || 'MID').toUpperCase().trim()
        let position = 'MID'
        if (rawPos === 'GK' || rawPos === 'GKP') position = 'GK'
        else if (rawPos === 'DEF' || rawPos.startsWith('D')) position = 'DEF'
        else if (rawPos === 'MID' || rawPos.startsWith('M')) position = 'MID'
        else if (rawPos === 'FWD' || rawPos === 'FOR' || rawPos.startsWith('F')) position = 'FWD'

        const club = String(r[4] || '').trim()
        const key = `${name.toLowerCase()}|${club.toLowerCase()}`
        const mapping = (tmId && idMap.get(`tm_${tmId}`)) || idMap.get(key) || {}

        return {
          name,
          club,
          position,
          transfermarkt_id: tmId,
          sofascore_id: mapping.sofaScoreId || null,
          api_football_id: mapping.apiFootballId || null,
        }
      }).filter((p) => p.name && p.club)

      if (playerRows.length > 0) {
        // Fetch existing players from Supabase to handle sync without requiring unique(name,club) constraint
        let existingPlayers = []
        let from = 0
        while (true) {
          const { data, error } = await supabase.from('players').select('id, name, club').range(from, from + 999)
          if (error || !data || data.length === 0) break
          existingPlayers.push(...data)
          if (data.length < 1000) break
          from += 1000
        }

        const existingMap = new Map()
        for (const ep of existingPlayers) {
          existingMap.set(`${ep.name.trim().toLowerCase()}|${ep.club.trim().toLowerCase()}`, ep.id)
        }

        const toInsert = []
        const toUpdate = []

        for (const p of playerRows) {
          const key = `${p.name.trim().toLowerCase()}|${p.club.trim().toLowerCase()}`
          const existingId = existingMap.get(key)
          if (existingId) {
            toUpdate.push({ id: existingId, ...p })
          } else {
            toInsert.push(p)
          }
        }

        if (toInsert.length > 0) {
          for (let i = 0; i < toInsert.length; i += 500) {
            const batch = toInsert.slice(i, i + 500)
            const { error: insErr } = await supabase.from('players').insert(batch)
            if (insErr) {
              failedTables.add('players')
              console.warn('[Supabase] Players Insert Error:', insErr.message)
            }
          }
        }

        if (toUpdate.length > 0) {
          const ok = await upsertInChunks('players', toUpdate, 'id', 100)
          if (!ok) failedTables.add('players')
        }

        console.log(`✅ Synced ${playerRows.length} Master Players (${toInsert.length} new, ${toUpdate.length} updated).`)
      }
    } catch (e) {
      failedTables.add('players')
      console.warn('[Supabase] Players Tab Sync Error:', e.message)
    }

    // 3. Sync Standings Tab (standings table)
    console.log('[3/7] Syncing Master Standings...')
    const standingsRes = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: 'Standings!A2:AO18',
    })
    const standingsData = standingsRes.data.values || []
    const standingsUpserts = []

    for (const r of standingsData) {
      const teamName = String(r[1] || '').trim()
      if (!teamName) continue

      const seasonRank = Number(r[0]) || 0
      const seasonTotal = Number(r[2]) || 0
      const gwScores = []
      for (let w = 1; w <= 38; w++) {
        gwScores.push(Number(r[2 + w]) || 0)
      }

      standingsUpserts.push({
        team_name: teamName,
        season_rank: seasonRank,
        season_total: seasonTotal,
        gw_scores: gwScores,
        updated_at: new Date().toISOString(),
      })
    }

    if (standingsUpserts.length > 0) {
      const { error: stErr } = await supabase.from('standings').upsert(standingsUpserts, { onConflict: 'team_name' })
      if (stErr) {
        failedTables.add('standings')
        console.warn('[Supabase] Standings Upsert Error:', stErr.message)
      } else console.log(`✅ Synced ${standingsUpserts.length} Standings rows.`)
    }

    // 4. Sync Submitted Lineups (lineups table)
    console.log(`[4/7] Syncing GW${targetGw} Submitted Lineups...`)
    const lineupsRes = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: 'Lineup_Rosters!A2:H',
    })
    const lineupsData = (lineupsRes.data.values || []).filter((r) => String(r[0] || '').trim() === String(targetGw))
    const lineupUpserts = lineupsData.map((r) => {
      let parsedDate = new Date().toISOString()
      if (r[7]) {
        const d = new Date(r[7])
        if (!isNaN(d.getTime())) parsedDate = d.toISOString()
      }

      return {
        gameweek: Number(r[0]),
        team_name: String(r[1] || '').trim(),
        player_name: String(r[2] || '').trim(),
        position: String(r[3] || '').trim(),
        role: String(r[4] || '').trim(),
        is_captain: String(r[5] || '').toUpperCase() === 'TRUE',
        is_vice: String(r[6] || '').toUpperCase() === 'TRUE',
        submitted_at: parsedDate,
      }
    }).filter((p) => p.team_name && p.player_name)

    // Deduplicate by (team_name, gameweek, player_name) to avoid Postgres "ON CONFLICT DO UPDATE command cannot affect row a second time"
    const lineupMap = new Map()
    for (const item of lineupUpserts) {
      const key = `${item.team_name.toLowerCase()}|${item.gameweek}|${item.player_name.toLowerCase()}`
      if (lineupMap.has(key)) {
        const existing = lineupMap.get(key)
        if (existing.role === 'STARTER') continue // Prefer STARTER over BENCH
      }
      lineupMap.set(key, item)
    }
    const dedupedLineupUpserts = Array.from(lineupMap.values())

    if (dedupedLineupUpserts.length > 0) {
      const ok = await upsertInChunks('lineups', dedupedLineupUpserts, 'team_name,gameweek,player_name', 50)
      if (!ok) failedTables.add('lineups')
      else console.log(`✅ Synced ${dedupedLineupUpserts.length} GW${targetGw} Lineups.`)
    }

    // 5. Sync Fixtures (fixtures table) — Exact Column Mapping (Fixes CRIT-09)
    console.log(`[5/7] Syncing GW${targetGw} Fixtures...`)
    const fixtureRes = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: 'Fixture_Staging!A2:J',
    })
    const fixtureData = (fixtureRes.data.values || []).filter((r) => String(r[0] || '').trim() === String(targetGw))
    const fixtureUpserts = fixtureData.map((r) => {
      const gw = Number(r[0])
      const matchDate = String(r[1] || '').trim()
      const league = String(r[2] || '').trim()
      const homeTeam = String(r[3] || '').trim()
      const awayTeam = String(r[4] || '').trim()
      const sofaId = String(r[5] || '').trim()
      const afId = String(r[6] || '').trim()
      const status = String(r[7] || 'SCHEDULED').trim().toUpperCase()
      const homeScore = r[8] !== undefined && r[8] !== '' ? Number(r[8]) : null
      const awayScore = r[9] !== undefined && r[9] !== '' ? Number(r[9]) : null

      const matchId = sofaId || afId || `${gw}_${homeTeam}_${awayTeam}`

      return {
        gameweek: gw,
        match_id: matchId,
        league,
        home_team: homeTeam,
        away_team: awayTeam,
        home_score: homeScore,
        away_score: awayScore,
        match_date: matchDate,
        status,
      }
    }).filter((f) => f.home_team && f.away_team)

    const fixMap = new Map()
    for (const f of fixtureUpserts) {
      const key = `${f.gameweek}|${f.match_id}|${f.home_team.toLowerCase()}|${f.away_team.toLowerCase()}`
      fixMap.set(key, f)
    }
    const dedupedFixtures = Array.from(fixMap.values())

    if (dedupedFixtures.length > 0) {
      const ok = await upsertInChunks('fixtures', dedupedFixtures, 'gameweek,match_id,home_team,away_team', 50)
      if (!ok) failedTables.add('fixtures')
      else console.log(`✅ Synced ${dedupedFixtures.length} GW${targetGw} Fixtures.`)
    }

    // 6. Sync Player Gameweek Points & Breakdown (player_gameweek_stats) (Fixes CRIT-08)
    if (teamResults && teamResults.size > 0) {
      console.log(`[6/7] Syncing GW${targetGw} Player Performance Breakdown...`)
      const playerStatRows = []
      const teamScoreRows = []

      // Check if optional breakdown columns exist in Supabase schema
      let hasBreakdownCols = false
      try {
        const { error } = await supabase.from('player_gameweek_stats').select('points_breakdown, match_breakdown').limit(1)
        if (!error) hasBreakdownCols = true
      } catch {}
      if (!hasBreakdownCols) {
        console.warn(
          '[6/7] ⚠️ Breakdown columns are missing in Supabase (points_breakdown, match_breakdown). ' +
            'Per-match splits will NOT be stored. Run the ALTER TABLE migration in server/supabase_schema.sql.'
        )
      }

      for (const [tName, tData] of teamResults.entries()) {
        teamScoreRows.push({
          team_name: tName,
          gameweek: Number(targetGw),
          captain_name: tData.captain,
          effective_captain_name: tData.effective_captain,
          stadium_name: tData.stadium_name,
          stadium_bonus: tData.stadium_bonus,
          stadium_result_label: tData.stadium_label,
          total_points: tData.total_points,
        })

        for (const p of tData.players || []) {
          const row = {
            gameweek: Number(targetGw),
            team_name: tName,
            player_name: p.player_name,
            position: p.position || 'MID',
            role: p.role || 'STARTER',
            minutes: p.minutes !== undefined && p.minutes !== null ? Number(p.minutes) : null,
            // Event breakdown (H-12): sourced from scoringEngine's scoredPlayers
            goals: Number(p.goals || 0),
            assists: Number(p.assists || 0),
            clean_sheet: Boolean(p.isCS || false),
            yellow_cards: Number(p.yellow || 0),
            red_cards: Number(p.red || 0),
            own_goals: Number(p.ownGoals || 0),
            penalty_miss: Number(p.penMiss || 0),
            penalty_save: Number(p.penSave || 0),
            base_points: Number(p.base_pts || 0),
            stadium_bonus: Number(p.stadium_bonus || 0),
            multiplier: Number(p.multiplier ?? 1),
            final_points: Number(p.final_pts || 0),
            is_effective_starter: Boolean(p.isEffectiveStarter),
          }

          if (hasBreakdownCols) {
            row.points_breakdown = p.points_breakdown ?? null
            row.match_breakdown = p.match_breakdown ?? null
          }

          playerStatRows.push(row)
        }
      }

      // A player who played but has no per-match split is exactly the silent
      // failure that hid the missing column. Make it loud.
      if (hasBreakdownCols) {
        const missingSplit = playerStatRows.filter(
          (r) => Number(r.minutes) > 0 && (!Array.isArray(r.match_breakdown) || r.match_breakdown.length === 0)
        )
        if (missingSplit.length > 0) {
          console.warn(
            `[6/7] ⚠️ ${missingSplit.length} player(s) have minutes but no match_breakdown for GW${targetGw}: ` +
              missingSplit
                .slice(0, 8)
                .map((r) => `${r.player_name} (${r.team_name})`)
                .join(', ')
          )
        }
      }

      if (playerStatRows.length > 0) {
        const pStatMap = new Map()
        for (const item of playerStatRows) {
          const key = `${item.gameweek}|${item.team_name.toLowerCase()}|${item.player_name.toLowerCase()}`
          pStatMap.set(key, item)
        }
        const dedupedPStats = Array.from(pStatMap.values())
        const ok = await upsertInChunks('player_gameweek_stats', dedupedPStats, 'gameweek,team_name,player_name', 50)
        if (!ok) failedTables.add('player_gameweek_stats')
        else console.log(`✅ Synced ${dedupedPStats.length} GW${targetGw} Player Stats.`)
      }

      if (teamScoreRows.length > 0) {
        const tScoreMap = new Map()
        for (const item of teamScoreRows) {
          const key = `${item.team_name.toLowerCase()}|${item.gameweek}`
          tScoreMap.set(key, item)
        }
        const dedupedTScores = Array.from(tScoreMap.values())
        const ok = await upsertInChunks('gameweek_team_scores', dedupedTScores, 'team_name,gameweek', 50)
        if (!ok) failedTables.add('gameweek_team_scores')
        else console.log(`✅ Synced ${dedupedTScores.length} GW${targetGw} Team Weekly Scores.`)
      }
    } else {
      console.log('[6/7] Player stats & team weekly scores will sync on next scoring run.')
    }

    if (failedTables.size > 0) {
      const failedList = Array.from(failedTables)
      console.error(`\n❌ [Supabase Sync] FAILED tables for GW${targetGw}: ${failedList.join(', ')}. Skipping D74 'SYNCED' update.`)
      return { success: false, failedTables: failedList }
    }

    console.log('\n🎉 ALL 7 SUPABASE TABLES SYNCHRONIZED SUCCESSFULLY!')

    // D74: Write back 'SYNCED' to Comparison_Dashboard sync_status column
    try {
      const dashRes = await sheets.spreadsheets.values.get({
        spreadsheetId,
        range: 'Comparison_Dashboard!A2:I',
      })
      const dashRows = dashRes.data.values || []
      const updateValues = []
      for (let i = 0; i < dashRows.length; i++) {
        const key = `${normalizeName(String(dashRows[i][0] || ''))}_${normalizeName(String(dashRows[i][1] || ''))}`
        const syncStatus = String(dashRows[i][8] || '').trim().toUpperCase()
        if (syncStatus === 'PENDING') {
          updateValues.push({ rowIndex: i + 2, key, synced: true })
        } else {
          updateValues.push({ rowIndex: i + 2, key, synced: false })
        }
      }

      const syncedCount = updateValues.filter(u => u.synced).length
      if (syncedCount > 0) {
        const syncUpdateBatch = updateValues
          .filter(u => u.synced)
          .map(u => ({
            range: `'Comparison_Dashboard'!I${u.rowIndex}:I${u.rowIndex}`,
            values: [['SYNCED']],
          }))
        if (syncUpdateBatch.length > 0) {
          await sheets.spreadsheets.values.batchUpdate({
            spreadsheetId,
            requestBody: { valueInputOption: 'USER_ENTERED', data: syncUpdateBatch },
          })
          console.log(`[Dashboard] Wrote 'SYNCED' to ${syncedCount} Comparison_Dashboard rows.`)
        }
      }
    } catch (e) {
      console.warn('[Dashboard] Could not update sync_status column:', e.message)
    }

    return { success: true }
  } catch (err) {
    console.error('[Supabase Sync Error]', err)
    return { success: false, error: err.message }
  }
}
