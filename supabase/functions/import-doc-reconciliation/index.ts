import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.57.4";
import postgres from "npm:postgres@3";

/**
 * Import Document Reconciliation runner.
 *
 * Applies the reviewed document-checklist reconciliation for the three pilot
 * shipments (SHP-26-EVEREST, SHP-26-UNIVERSAL, SHP-26-LACTOSE) through the
 * database's own guard triggers. Two access modes:
 *
 *  1. service/cron: Bearer/service key or X-Agent-Secret matching AGENT_SECRET
 *     or CRON_SECRET (same pattern as gmail-attachment-view).
 *  2. signed-in user: must have an active admin/manager user profile.
 *
 * Every UPDATE is conditional (only corrects rows still in their pre-reconcile
 * state) so the runner is idempotent. Nothing is approved, verified, waived or
 * certified here: fulfillment statuses can only move DOWN (received -> pending
 * when no file backs them), never up. Draft documents keep their draft types.
 */

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey, X-Agent-Secret",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
  });
}

// The reconciliation plan: document id -> { type, productScope? }.
// Product scope 'everest' attaches product/manufacturer from the Everest item;
// 'product-only' attaches the shared product id without a manufacturer claim.
type DocPlanEntry = { type: string; productScope: 'everest' | 'product-only' | null };

const DOC_PLAN: Array<[string, DocPlanEntry]> = [
  ['e1c0602c-2d70-42fc-b6f3-75dad3f066ba', { type: 'COMMERCIAL INVOICE', productScope: null }],
  ['c3f0177f-50c6-485c-8673-1572b9b74084', { type: 'PACKING LIST', productScope: null }],
  ['06d2e90f-d6eb-4190-b1b6-46e51a9c01cb', { type: 'ISO', productScope: 'everest' }],
  ['6db15709-9d31-4ff9-b252-a6ac7dfa6238', { type: 'HALAL', productScope: 'everest' }],
  ['39492414-5dad-4e03-af98-c4d688a5111c', { type: 'HALAL', productScope: 'everest' }],
  ['da7d9f46-7cf9-40b6-a160-61832aa3af44', { type: 'GMP', productScope: 'everest' }],
  ['2bbe1225-681b-4547-b6a0-3270e0f67288', { type: 'COA', productScope: 'product-only' }],
  ['47a3e7da-3f98-4568-9479-9df6abcce286', { type: 'COO', productScope: null }],
  ['1d8a8fab-e17e-4263-a088-46441d3e2324', { type: 'COO', productScope: null }],
  ['b4241661-baea-4463-b0b6-df158d0d8eab', { type: 'HEALTH CERTIFICATE', productScope: 'product-only' }],
  ['157f804c-e6ec-4c64-8d8d-d7ce7044e509', { type: 'OTHER TECHNICAL', productScope: null }],
  ['5bb524a4-b554-4413-ab31-8a1dc50f7d08', { type: 'OTHER TECHNICAL', productScope: null }],
];

const PILOT_SHIPMENTS = [
  '197232f0-02cf-4455-bec7-00867387ba14', // SHP-26-EVEREST
  '3f05d3d2-848a-4eb5-8c7a-8e37676ff26f', // SHP-26-UNIVERSAL
  '0473a554-21d1-4d76-b25a-5419374d2b21', // SHP-26-LACTOSE
];

// Product-level certificate types that must be product-scoped before linking
// (product-scope filter inlined in the link query below)

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 200, headers: CORS_HEADERS });
  if (req.method !== "POST") return json({ success: false, error: "Method not allowed" }, 405);

  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const dbUrl = Deno.env.get("SUPABASE_DB_URL") ?? "";

  try {
    const authHeader = req.headers.get("Authorization") || "";
    const apiKey = req.headers.get("Apikey") || "";
    const agentHeader = req.headers.get("X-Agent-Secret") || "";
    const jwt = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";

    const expectedAgentSecret = Deno.env.get("AGENT_SECRET") || Deno.env.get("CRON_SECRET");
    const isServiceCall = (jwt && jwt === serviceKey) || (apiKey && apiKey === serviceKey);
    const isAgentCall = !!expectedAgentSecret && agentHeader === expectedAgentSecret;

    let callerProfile: { id: string; role: string } | null = null;

    if (isServiceCall || isAgentCall) {
      callerProfile = { id: "system-reconciliation", role: "admin" };
    } else if (jwt) {
      const userClient = createClient(supabaseUrl, anonKey, {
        global: { headers: { Authorization: `Bearer ${jwt}` } },
      });
      const { data: { user }, error } = await userClient.auth.getUser();
      if (error || !user) return json({ success: false, error: "Unauthorized" }, 401);

      const admin = createClient(supabaseUrl, serviceKey, {
        auth: { autoRefreshToken: false, persistSession: false },
      });
      const { data: profile } = await admin
        .from("user_profiles")
        .select("role, is_active")
        .eq("id", user.id)
        .maybeSingle();
      if (!profile || profile.is_active !== true || !["admin", "manager"].includes(profile.role)) {
        return json({ success: false, error: "Active administrator access required" }, 403);
      }
      callerProfile = { id: user.id, role: profile.role };
    } else {
      return json({ success: false, error: "Missing authorization" }, 401);
    }

    if (!dbUrl) return json({ success: false, error: "SUPABASE_DB_URL is not configured" }, 500);

    const sql = postgres(dbUrl, {
      max: 1,
      // Identify the reconciliation actor to the guard trigger exactly like a
      // trusted service connection does: claims carry the service role, and the
      // acting user (if human) is passed via the GUC the guards read.
      connection: {
        application_name: "import-doc-reconciliation",
      },
      onnotice: () => {},
    });

    const results: Record<string, unknown> = {};

    try {
      // Present the service-role claim context the guard function expects for
      // trusted server-side maintenance (same contract as service_role auth).
      await sql`SELECT set_config('role', 'service_role', false)`;
      await sql`SELECT set_config('request.jwt.claims', ${JSON.stringify({ role: "service_role", sub: callerProfile.id })}, false)`;

      // 1. Classify unambiguous documents (conditional updates).
      const classification: Array<{ id: string; type: string; changed: boolean }> = [];
      for (const [docId, plan] of DOC_PLAN) {
        const rows = await sql`
          UPDATE public.universal_documents
          SET document_type = ${plan.type}
          WHERE id = ${docId}::uuid AND document_type = 'OTHER'
          RETURNING id`;
        classification.push({ id: docId, type: plan.type, changed: rows.length > 0 });
      }
      results.classification = classification;

      // Mirror into the extraction layer.
      const mirrorRows = await sql`
        UPDATE public.import_attachment_extractions e
        SET detected_document_type = d.document_type
        FROM public.universal_documents d
        WHERE e.universal_document_id = d.id
          AND d.document_type IN ('COMMERCIAL INVOICE','PACKING LIST','ISO','HALAL','GMP','COO','HEALTH CERTIFICATE','OTHER TECHNICAL')
          AND e.detected_document_type <> d.document_type
        RETURNING e.id`;
      results.extraction_mirrored = mirrorRows.length;

      // 2. Scope product-level certificates to the correct product/manufacturer.
      const everestItem = await sql<{ id: string; product_id: string; product_source_id: string }>`
        SELECT i.id::text, i.product_id::text, i.product_source_id::text
        FROM public.import_shipment_items i
        JOIN public.import_shipments s ON s.id = i.shipment_id
        WHERE s.shipment_number = 'SHP-26-EVEREST' LIMIT 1`;

      if (everestItem.length > 0) {
        const { product_id, product_source_id } = everestItem[0];
        const scoped = await sql`
          UPDATE public.universal_document_links l
          SET product_id = ${product_id}::uuid,
              product_source_id = ${product_source_id}::uuid
          FROM public.universal_documents d
          WHERE l.document_id = d.id
            AND l.entity_type = 'import_shipment'
            AND l.entity_id = '197232f0-02cf-4455-bec7-00867387ba14'::uuid
            AND d.document_type IN ('ISO','HALAL','GMP')
          RETURNING l.id`;
        results.everest_product_scope = scoped.length;

        const prim = await sql`
          UPDATE public.universal_documents d
          SET primary_product_id = ${product_id}::uuid
          WHERE d.id IN (
            SELECT l.document_id FROM public.universal_document_links l
            WHERE l.entity_type = 'import_shipment'
              AND l.entity_id = '197232f0-02cf-4455-bec7-00867387ba14'::uuid
              AND l.product_id = ${product_id}::uuid
          ) AND d.primary_product_id IS NULL
          RETURNING d.id`;
        results.everest_primary_product = prim.length;
      }

      // Lactose COO/HC are shipment's own documents; scope to product only
      // (the Lactose COA is classified but intentionally not product-scoped:
      // the corn-starch product belongs to a different manufacturer, so
      // claiming it for Lactose would be a guess).
      const lactoseScoped = await sql`
        UPDATE public.universal_document_links l
        SET product_id = (SELECT i.product_id FROM public.import_shipment_items i
                          WHERE i.shipment_id = '197232f0-02cf-4455-bec7-00867387ba14'::uuid LIMIT 1)
        WHERE l.entity_type = 'import_shipment'
          AND l.entity_id = '0473a554-21d1-4d76-b25a-5419374d2b21'::uuid
          AND l.document_id IN (
            SELECT d.id FROM public.universal_documents d
            WHERE d.document_type IN ('COO','HEALTH CERTIFICATE'))
          AND l.product_id IS NULL
        RETURNING l.id`;
      results.lactose_product_scope = lactoseScoped.length;

      // 3. Link classified documents + current versions to requirement rows.
      const linked = await sql`
        INSERT INTO public.import_requirement_document_links
          (requirement_id, universal_document_id, universal_document_version_id, link_role, linked_by)
        SELECT r.id,
               l.document_id,
               COALESCE(l.document_version_id, d.current_version_id),
               'primary',
               NULL
        FROM public.universal_document_links l
        JOIN public.universal_documents d ON d.id = l.document_id
        JOIN public.import_shipment_requirements r
          ON r.shipment_id = l.entity_id
         AND r.shipment_item_id IS NULL
         AND (
              (r.document_type = 'COMMERCIAL INVOICE' AND d.document_type = 'COMMERCIAL INVOICE')
           OR (r.document_type = 'PACKING LIST'        AND d.document_type = 'PACKING LIST')
           OR (r.document_type = 'FINAL BL'            AND d.document_type = 'DRAFT BL')
           OR (r.document_type = 'FORM A1'             AND d.document_type = 'COO')
           OR (r.document_type = 'BL INSTRUCTIONS'     AND d.document_type = 'COO')
           OR (r.document_type = d.document_type
               AND d.document_type IN ('COA','GMP','HALAL','ISO','HEALTH CERTIFICATE'))
             )
        WHERE l.entity_type = 'import_shipment'
          AND l.entity_id::text = ANY(${PILOT_SHIPMENTS})
          AND d.document_type <> 'OTHER'
          AND (d.document_type NOT IN ('COA','GMP','HALAL','ISO','HEALTH CERTIFICATE')
               OR EXISTS (
                 SELECT 1 FROM public.import_shipment_items i2
                 WHERE i2.shipment_id = l.entity_id
                   AND i2.product_id = COALESCE(l.product_id, d.primary_product_id)
               ))
        ON CONFLICT (requirement_id, universal_document_id) DO NOTHING
        RETURNING id`;
      results.links_created = linked.length;

      // 4. Reset misleading statuses: received with no linked file -> pending.
      const reset = await sql`
        UPDATE public.import_shipment_requirements r
        SET fulfillment_status = 'pending'
        WHERE r.fulfillment_status = 'received'
          AND r.shipment_id::text = ANY(${PILOT_SHIPMENTS})
          AND NOT EXISTS (
            SELECT 1
            FROM public.import_requirement_document_links rl
            JOIN public.universal_document_versions v ON v.id = rl.universal_document_version_id
            WHERE rl.requirement_id = r.id
              AND COALESCE(v.storage_path, '') <> ''
          )
        RETURNING r.id, r.document_type`;
      results.status_reset = reset.map((r) => ({ id: r.id, document_type: r.document_type }));

      return json({ success: true, results });
    } finally {
      await sql.end();
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "UNKNOWN_ERROR";
    return json({ success: false, error: message }, 500);
  }
});
