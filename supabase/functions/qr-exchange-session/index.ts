// Supabase Edge Function: qr-exchange-session
// Exchanges a mobile-authenticated QR web_sessions token (one-time use)
// for a real Supabase Auth JWT session (access_token + refresh_token),
// allowing the Web Portal to operate cleanly under strict RLS policies.

import { serve } from "https://deno.land/std@0.177.0/http/server.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2"

const allowedOrigins = (Deno.env.get('ALLOWED_ORIGINS') ?? '*')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)

function getCorsHeaders(req: Request): Record<string, string> {
    const origin = req.headers.get('Origin') ?? ''
    const allowAll = allowedOrigins.includes('*')
    const isAllowed = allowAll || (origin !== '' && allowedOrigins.includes(origin))
    return {
        'Access-Control-Allow-Origin': isAllowed ? (origin || '*') : (allowedOrigins[0] || '*'),
        'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
    }
}

function jsonResponse(body: Record<string, unknown>, status: number, corsHeaders: Record<string, string>) {
    return new Response(JSON.stringify(body), {
        status,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
}

serve(async (req) => {
    const corsHeaders = getCorsHeaders(req)

    if (req.method === 'OPTIONS') {
        return new Response(null, { headers: corsHeaders })
    }

    if (req.method !== 'POST') {
        return jsonResponse({ error: 'Method not allowed' }, 405, corsHeaders)
    }

    try {
        const apiKeyHeader = req.headers.get('apikey')?.trim()
        const authHeader = req.headers.get('Authorization')?.trim()
        if (!apiKeyHeader && !authHeader) {
            return jsonResponse({ error: 'Unauthorized' }, 401, corsHeaders)
        }

        let payload: { session_token?: string }
        try {
            payload = await req.json()
        } catch {
            return jsonResponse({ error: 'Invalid JSON body' }, 400, corsHeaders)
        }

        const sessionToken = (payload?.session_token ?? '').trim()
        if (!sessionToken || !sessionToken.startsWith('cc_') || sessionToken.length < 12 || sessionToken.length > 128) {
            return jsonResponse({ error: 'Invalid session_token' }, 400, corsHeaders)
        }

        const supabaseUrl = Deno.env.get('SUPABASE_URL')
        const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
        const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY') || apiKeyHeader

        if (!supabaseUrl || !supabaseServiceKey || !supabaseAnonKey) {
            return jsonResponse({ error: 'Server auth configuration missing' }, 500, corsHeaders)
        }

        const supabaseAdmin = createClient(supabaseUrl, supabaseServiceKey, {
            auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
        })

        // 1. Inspect the session first to return clear status before consuming it
        const { data: sessionRow, error: lookupError } = await supabaseAdmin
            .from('web_sessions')
            .select('id, status, user_id, authenticated_at, expires_at')
            .eq('session_token', sessionToken)
            .maybeSingle()

        if (lookupError || !sessionRow) {
            return jsonResponse({ error: 'QR session not found' }, 404, corsHeaders)
        }

        if (sessionRow.status !== 'authenticated' || !sessionRow.user_id) {
            return jsonResponse({ error: `QR session is ${sessionRow.status || 'not authenticated'}` }, 409, corsHeaders)
        }

        // Allow a 5-minute grace window after expires_at in case scan finished near expiry
        const graceCutoff = Date.now() - 5 * 60 * 1000
        if (new Date(sessionRow.expires_at).getTime() < graceCutoff) {
            await supabaseAdmin
                .from('web_sessions')
                .update({ status: 'expired' })
                .eq('id', sessionRow.id)
                .eq('status', 'authenticated')
            return jsonResponse({ error: 'QR session expired. Please refresh and scan again.' }, 410, corsHeaders)
        }

        // 2. Load Supabase Auth user for this user_id
        const { data: userResult, error: userError } = await supabaseAdmin.auth.admin.getUserById(sessionRow.user_id)
        if (userError || !userResult?.user) {
            console.error('getUserById error:', userError?.message)
            return jsonResponse({ error: 'Account not found for this QR session' }, 404, corsHeaders)
        }

        const authUser = userResult.user
        if (!authUser.email) {
            return jsonResponse(
                { error: 'This mobile account does not have an email linked yet. Please sign in with Email or Google in the mobile app first.' },
                400,
                corsHeaders
            )
        }

        // 3. Atomically consume the QR session (strictly single-use — prevents replay)
        const { data: claimed, error: claimError } = await supabaseAdmin
            .from('web_sessions')
            .update({ status: 'expired' })
            .eq('id', sessionRow.id)
            .eq('status', 'authenticated')
            .select('id')
            .maybeSingle()

        if (claimError || !claimed) {
            return jsonResponse({ error: 'QR session already used or expired. Please refresh QR.' }, 409, corsHeaders)
        }

        // 4. Generate a GoTrue magiclink hashed_token (does NOT send an email)
        const { data: linkData, error: linkError } = await supabaseAdmin.auth.admin.generateLink({
            type: 'magiclink',
            email: authUser.email,
        })

        const hashedToken = linkData?.properties?.hashed_token
        if (linkError || !hashedToken) {
            console.error('generateLink error:', linkError?.message)
            return jsonResponse({ error: 'Failed to create web auth token' }, 500, corsHeaders)
        }

        // 5. Exchange hashed_token server-side for a real Supabase Auth session (access_token + refresh_token)
        const supabaseAuthClient = createClient(supabaseUrl, supabaseAnonKey, {
            auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
        })

        let { data: otpData, error: otpError } = await supabaseAuthClient.auth.verifyOtp({
            token_hash: hashedToken,
            type: 'email',
        })

        if (otpError || !otpData?.session?.access_token) {
            const fallback = await supabaseAuthClient.auth.verifyOtp({
                token_hash: hashedToken,
                type: 'magiclink',
            })
            if (!fallback.error && fallback.data?.session?.access_token) {
                otpData = fallback.data
                otpError = null
            }
        }

        if (otpError || !otpData?.session?.access_token || !otpData?.session?.refresh_token) {
            console.error('verifyOtp error:', otpError?.message)
            return jsonResponse({ error: 'Failed to establish authenticated web session' }, 500, corsHeaders)
        }

        return jsonResponse(
            {
                access_token: otpData.session.access_token,
                refresh_token: otpData.session.refresh_token,
                expires_in: otpData.session.expires_in,
                expires_at: otpData.session.expires_at,
                user: {
                    id: authUser.id,
                    email: authUser.email,
                    displayName:
                        authUser.user_metadata?.display_name ||
                        authUser.user_metadata?.full_name ||
                        authUser.email.split('@')[0] ||
                        'Creator',
                },
            },
            200,
            corsHeaders
        )
    } catch (err) {
        const msg = err instanceof Error ? err.message : 'Internal server error'
        console.error('qr-exchange-session error:', msg)
        return jsonResponse({ error: 'Internal server error' }, 500, corsHeaders)
    }
})
