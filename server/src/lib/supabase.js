import { createClient } from '@supabase/supabase-js'

const supabaseUrl = process.env.SUPABASE_URL || ''
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY || ''

export const supabase =
  supabaseUrl && serviceRoleKey
    ? createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false } })
    : null

export function isSupabaseConfigured() {
  return Boolean(supabaseUrl && serviceRoleKey)
}

export function assertSupabaseServiceRole() {
  if (!supabaseUrl || !serviceRoleKey) {
    throw new Error('[Supabase] SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required for server operations')
  }
}
