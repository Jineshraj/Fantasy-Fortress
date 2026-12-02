import test from 'node:test'
import assert from 'node:assert/strict'

import { isSameClub, normalizeName, resolvePlayerDetails, validateAndMatchRoster } from '../src/services/rosterValidator.js'
import { parseLineupDeterministic } from '../src/services/aiExtractor.js'
import { resolveExactTabName } from '../src/services/sheetsService.js'
import { lookupPlayerInMap, applyLineupChangeStandingsGuard } from '../src/services/scoringEngine.js'
import { resolveH2HFixtureOutcome } from '../src/services/h2hScoringService.js'
import { getSpreadsheetId, escapeSheetValue, escapeSheetRow, validateTabName } from '../src/lib/sheetUtils.js'
import { AsyncMutex } from '../src/lib/mutex.js'
import { safeSecretEqual, dispatchTelegramReply } from '../src/lib/telegramTransport.js'

test('§1 C-01: getSpreadsheetId fails fast when GOOGLE_SHEET_ID is unset', () => {
  const prev = process.env.GOOGLE_SHEET_ID
  delete process.env.GOOGLE_SHEET_ID
  try {
    assert.throws(() => getSpreadsheetId(), /GOOGLE_SHEET_ID/i)
  } finally {
    if (prev !== undefined) process.env.GOOGLE_SHEET_ID = prev
  }
})

test('§2 C-02: lookupPlayerInMap resolves GW1 plain keys when allowPlainFallback=true, and protects GW2+ from cross-team collisions', () => {
  const gw1Map = new Map([['lamine yamal', { pts: 12, club: 'FC Barcelona' }]])
  assert.deepEqual(
    lookupPlayerInMap(gw1Map, 'Lamine Yamal', 'Aguilas Dorados', null, { allowPlainFallback: true }),
    { pts: 12, club: 'FC Barcelona' }
  )

  // GW2+ map has both composite and plain keys; Aguilas must NOT match Aztec Blinders plain key
  const gw2Map = new Map([
    ['aztec blinders_pedro porro', { pts: 9, club: 'Tottenham Hotspur' }],
    ['pedro porro', { pts: 9, club: 'Tottenham Hotspur' }],
  ])
  assert.equal(
    lookupPlayerInMap(gw2Map, 'Pedro Porro', 'Aguilas Dorados', null, { allowPlainFallback: false }),
    undefined
  )
  assert.deepEqual(
    lookupPlayerInMap(gw2Map, 'Pedro Porro', 'Aztec Blinders', null, { allowPlainFallback: false }),
    { pts: 9, club: 'Tottenham Hotspur' }
  )
})

test('§4 H-01: isSameClub separates rival clubs and rejects empty clubs', () => {
  assert.equal(isSameClub('Manchester United', 'Manchester City'), false)
  assert.equal(isSameClub('Man Utd', 'Man City'), false)
  assert.equal(isSameClub('Borussia Dortmund', 'Borussia Mönchengladbach'), false)
  assert.equal(isSameClub('Inter Milan', 'AC Milan'), false)
  assert.equal(isSameClub('AS Roma', 'SS Lazio'), false)
  assert.equal(isSameClub('Atlético de Madrid', 'Athletic Bilbao'), false)
  assert.equal(isSameClub('Paris Saint-Germain', 'Paris FC'), false)
  assert.equal(isSameClub('Olympique Lyonnais', 'Olympique de Marseille'), false)
  assert.equal(isSameClub('', 'Arsenal FC'), false)
  assert.equal(isSameClub('Arsenal FC', ''), false)

  // Legitimate aliases still match
  assert.equal(isSameClub('FC Barcelona', 'Barcelona'), true)
  assert.equal(isSameClub('Manchester City', 'Man City'), true)
  assert.equal(isSameClub('Borussia Dortmund', 'BVB'), true)
  assert.equal(isSameClub('Paris Saint-Germain', 'PSG'), true)
  assert.equal(isSameClub('Racing Santander', 'Real Racing Club'), true)
})

test('§5 H-02 & §11 M-03: escapeSheetValue and validateTabName neutralize injection', () => {
  assert.equal(escapeSheetValue('=HYPERLINK("http://evil")'), "'=HYPERLINK(\"http://evil\")")
  assert.equal(escapeSheetValue('+SUM(A1)'), "'+SUM(A1)")
  assert.equal(escapeSheetValue('-1+1'), "'-1+1")
  assert.equal(escapeSheetValue('@cmd'), "'@cmd")
  assert.equal(escapeSheetValue('Lamine Yamal'), 'Lamine Yamal')
  assert.equal(escapeSheetValue(12), 12)
  assert.deepEqual(escapeSheetRow(['=1+1', 'Yamal', 24]), ["'=1+1", 'Yamal', 24])

  assert.equal(validateTabName('Aguilas Dorados'), 'Aguilas Dorados')
  assert.throws(() => validateTabName("Bad'Tab"))
  assert.throws(() => validateTabName(''))
})

test('§6 H-03 & §17: webhook reply dispatcher sends batch cards and safeSecretEqual checks constant-time', async () => {
  const sent = []
  const mockFetch = async (_url, opts) => {
    sent.push(JSON.parse(opts.body))
    return { ok: true, json: async () => ({ ok: true }) }
  }

  const batchResult = {
    chatId: '12345',
    isBatch: true,
    summaryText: '<b>Summary</b>',
    messages: ['*Team 1*', '*Team 2*'],
  }
  const count = await dispatchTelegramReply(batchResult, 'dummy-token', { fetchImpl: mockFetch, sleepMs: 0 })
  assert.equal(count, 3)
  assert.equal(sent[0].parse_mode, 'HTML')
  assert.equal(sent[1].text, '*Team 1*')
  assert.equal(sent[2].text, '*Team 2*')

  assert.equal(safeSecretEqual('secret123', 'secret123'), true)
  assert.equal(safeSecretEqual('secret123', 'secret124'), false)
  assert.equal(safeSecretEqual('', 'secret123'), false)
})

test('§7 H-04: applyLineupChangeStandingsGuard preserves changed team row in place without shifting', () => {
  const backupRows = [
    ['Rank', 'Team Name', 'Total Points', 'GW1'],
    [1, 'Aguilas Dorados', 100, 50],
    [2, 'Choakers FC', 90, 45],
    [3, 'Reds', 80, 40],
  ]
  const currentStandings = [
    [1, 'Choakers FC', 120, 45],
    [2, 'Aguilas Dorados', 110, 50],
    [3, 'Reds', 85, 40],
  ]
  const guarded = applyLineupChangeStandingsGuard(currentStandings, backupRows, ['Aguilas Dorados'])
  assert.equal(guarded.length, 3)
  assert.deepEqual(guarded[0], [1, 'Choakers FC', 120, 45])
  assert.deepEqual(guarded[1], [1, 'Aguilas Dorados', 100, 50])
  assert.deepEqual(guarded[2], [3, 'Reds', 85, 40])
})

test('§8 H-05: AsyncMutex serializes concurrent executions', async () => {
  const mutex = new AsyncMutex()
  const trace = []
  await Promise.all([
    mutex.runExclusive(async () => {
      trace.push('start1')
      await new Promise((r) => setTimeout(r, 15))
      trace.push('end1')
    }),
    mutex.runExclusive(async () => {
      trace.push('start2')
      trace.push('end2')
    }),
  ])
  assert.deepEqual(trace, ['start1', 'end1', 'start2', 'end2'])
})

test('§10 M-01: normalizeName transliterates non-ASCII letters before stripping', () => {
  assert.equal(normalizeName('Sørloth'), 'sorloth')
  assert.equal(normalizeName('Đurić'), 'duric')
  assert.equal(normalizeName('Lewandowski ł'), 'lewandowski l')
  assert.equal(normalizeName('Straßburg'), 'strassburg')
  assert.equal(normalizeName('Çalhanoğlu ı'), 'calhanoglu i')
})

test('§11 M-03: resolveExactTabName fails closed (returns null) for unknown/empty teams', () => {
  assert.equal(resolveExactTabName(''), null)
  assert.equal(resolveExactTabName(null), null)
  assert.equal(resolveExactTabName('Random Unknown FC'), null)
  assert.equal(resolveExactTabName('Aguilas Dorados'), 'Aguilas Dorados')
  assert.equal(resolveExactTabName('Chokers FC'), 'Choakers FC')
})

test('§13 M-05: resolveH2HFixtureOutcome skips unscored fixtures instead of creating 0-0 draws', () => {
  assert.equal(resolveH2HFixtureOutcome({ h2hScore: 0, hasData: false }, { h2hScore: 40, hasData: true }, 'A', 'B'), null)
  assert.equal(resolveH2HFixtureOutcome(undefined, { h2hScore: 40, hasData: true }, 'A', 'B'), null)
  assert.deepEqual(resolveH2HFixtureOutcome({ h2hScore: 55, hasData: true }, { h2hScore: 42, hasData: true }, 'A', 'B'), {
    scoreA: 55,
    scoreB: 42,
    winner: 'A',
  })
})

test('§19 L-04: resolvePlayerDetails records minutes in diagCollector on tier 7 fallback', () => {
  const diag = []
  const res = resolvePlayerDetails({
    rawName: 'Unknown Sub',
    clubName: 'Arsenal FC',
    livePos: 'D',
    minutes: 75,
    diagCollector: diag,
  })
  assert.equal(res.resolvedBy, 'tier7_live_fallback')
  assert.equal(diag.length, 1)
  assert.equal(diag[0].minutes, 75)
})

test('§18 H-06: deterministic parser flags missing captain/vice markers and surfaces warning without rejecting', () => {
  const raw = [
    'Team Name: Aguilas Dorados',
    'Goalkeepers',
    'Bart Verbruggen',
    'Defenders',
    'Gianluca Mancini',
    'Romain Perraud',
    'David Hancko',
    'Midfielders',
    'Lamine Yamal',
    'Bradley Barcola',
    'Said El Mala',
    'Enzo Fernandez',
    'Forwards',
    'Anastasios Douvikas',
    'Phillip Tietz',
    'Folarin Balogun',
  ].join('\n')

  const parsed = parseLineupDeterministic(raw)
  assert.ok(parsed)
  assert.equal(parsed.captainDefaulted, true)
  assert.equal(parsed.viceDefaulted, true)

  const squad = [
    { name: 'Bart Verbruggen', pos: 'GKP' },
    { name: 'Gianluca Mancini', pos: 'DEF' },
    { name: 'Romain Perraud', pos: 'DEF' },
    { name: 'David Hancko', pos: 'DEF' },
    { name: 'Lamine Yamal', pos: 'MID' },
    { name: 'Bradley Barcola', pos: 'MID' },
    { name: 'Said El Mala', pos: 'MID' },
    { name: 'Enzo Fernandez', pos: 'MID' },
    { name: 'Anastasios Douvikas', pos: 'FWD' },
    { name: 'Phillip Tietz', pos: 'FWD' },
    { name: 'Folarin Balogun', pos: 'FWD' },
  ]
  const validated = validateAndMatchRoster(parsed, squad)
  assert.equal(validated.starters.length, 11)
  assert.ok(validated.warnings.some((w) => w.includes('Captain marker missing/unmatched')))
  assert.ok(validated.warnings.some((w) => w.includes('Vice-captain marker missing/unmatched')))
})
