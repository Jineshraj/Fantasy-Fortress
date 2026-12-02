/**
 * Shared Google Sheets safety & configuration utilities.
 */

/**
 * Returns GOOGLE_SHEET_ID from environment, failing fast if unset.
 * Evaluated lazily so pure unit tests can import modules without .env.
 */
export function getSpreadsheetId() {
  const id = String(process.env.GOOGLE_SHEET_ID || '').trim()
  if (!id) {
    throw new Error('GOOGLE_SHEET_ID environment variable is required')
  }
  return id
}

/**
 * Neutralizes spreadsheet formula injection when writing under USER_ENTERED.
 * Numbers and booleans pass through untouched; only strings beginning with
 * =, +, -, or @ are prefixed with a literal apostrophe (').
 */
export function escapeSheetValue(val) {
  if (typeof val !== 'string') return val
  if (/^[=+\-@]/.test(val)) {
    return `'${val}`
  }
  return val
}

export function escapeSheetRow(row) {
  return Array.isArray(row) ? row.map(escapeSheetValue) : row
}

export function escapeSheetRows(rows) {
  return Array.isArray(rows) ? rows.map(escapeSheetRow) : rows
}

/**
 * Validates a Google Sheet tab name before interpolating it into an A1 range.
 * Rejects empty strings, single quotes, and unsafe punctuation.
 */
export function validateTabName(tabName) {
  const clean = String(tabName || '').trim()
  if (!clean || clean.includes("'") || !/^[\w\s.&()-]+$/.test(clean)) {
    throw new Error(`Unsafe or invalid Google Sheet tab name: "${tabName}"`)
  }
  return clean
}
