// One-time gate to invoke import-gmail-sync-worker with the service role key.
// Caller must present a secret that exists, unused, in import_one_time_trigger.
// The row is consumed atomically on first successful use, then the table is dropped.

import { createClient } from 'npm:@supabase/supabase-js@2.57.4';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-trigger-secret',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL') || '';
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
    const supabase = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } });

    const secret = req.headers.get('x-trigger-secret') || '';
    const { data: rows, error } = await supabase
      .from('import_one_time_trigger')
      .select('id')
      .eq('secret', secret)
      .is('used_at', null)
      .limit(1);
    if (error || !rows || rows.length === 0) {
      return new Response(JSON.stringify({ error: 'Invalid or already-used trigger secret' }), {
        status: 403,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const body = await req.json().catch(() => ({}));
    if (body.mode === 'diag_oauth') {
      const mailbox = String(body.mailboxEmail || '').toLowerCase();
      const { data: conn, error: connErr } = await supabase
        .from('gmail_connections')
        .select('id, refresh_token')
        .eq('email_address', mailbox)
        .maybeSingle();
      if (connErr || !conn?.refresh_token) {
        return new Response(JSON.stringify({ diag: 'no_connection_or_refresh_token', connErr: connErr?.message || null }), {
          status: 200,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
      const gRes = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: Deno.env.get('GOOGLE_CLIENT_ID') || '',
          client_secret: Deno.env.get('GOOGLE_CLIENT_SECRET') || '',
          refresh_token: conn.refresh_token,
          grant_type: 'refresh_token',
        }),
      });
      const gJson = await gRes.json().catch(() => ({}));
      return new Response(JSON.stringify({
        diag: 'oauth_refresh_probe',
        google_status: gRes.status,
        google_error: gJson.error || null,
        google_error_description: gJson.error_description || null,
        edge_has_client_id: Boolean(Deno.env.get('GOOGLE_CLIENT_ID')),
        edge_has_client_secret: Boolean(Deno.env.get('GOOGLE_CLIENT_SECRET')),
        refresh_token_length: conn.refresh_token.length,
      }), {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }
    const res = await fetch(`${supabaseUrl}/functions/v1/import-gmail-sync-worker`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${serviceKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const payload = await res.text();

    await supabase
      .from('import_one_time_trigger')
      .update({ used_at: new Date().toISOString() })
      .eq('secret', secret);

    return new Response(payload, {
      status: res.status,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: err instanceof Error ? err.message : 'Unknown error' }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});
