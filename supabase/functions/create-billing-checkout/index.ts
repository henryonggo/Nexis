import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const VALID_PAID_PLANS = new Set(["starter", "growth", "pro", "enterprise"]);

function sanitizeReturnUrl(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) return "";
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "";
    return parsed.toString();
  } catch {
    return "";
  }
}

serve(async (req) => {
  // Handle CORS preflight requests
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
    const supabaseAnonKey = Deno.env.get("SUPABASE_ANON_KEY") || "";
    const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";

    if (!supabaseUrl || !supabaseServiceKey || !supabaseAnonKey) {
      throw new Error("Missing database connection parameters in environment.");
    }

    // 1. Get user authorization header
    const authHeader = req.headers.get("Authorization") || "";
    if (!authHeader.startsWith("Bearer ")) {
      return new Response(JSON.stringify({ error: "Missing or invalid authorization header" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const token = authHeader.slice(7).trim();
    if (!token) {
      return new Response(JSON.stringify({ error: "Missing bearer token" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Create Supabase Client using anon key + caller's JWT (RLS enforced)
    const userClient = createClient(supabaseUrl, supabaseAnonKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
      },
      global: {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      },
    });

    const { data: { user }, error: authError } = await userClient.auth.getUser();
    if (authError || !user) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Parse request body
    const {
      companyId,
      plan,
      billingEmail,
      npwp,
      bpjsKes,
      bpjsTk,
      returnUrl,
    } = await req.json();

    if (!companyId || !plan || !billingEmail || !npwp || !bpjsKes || !bpjsTk) {
      return new Response(JSON.stringify({ error: "Missing required checkout parameters" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    if (typeof plan !== "string" || !VALID_PAID_PLANS.has(plan)) {
      return new Response(JSON.stringify({ error: "Invalid paid plan selected" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // 2. Verify caller is owner of the company
    const { data: membership, error: membershipErr } = await userClient
      .from("company_members")
      .select("role")
      .eq("company_id", companyId)
      .eq("user_id", user.id)
      .single();

    if (membershipErr || !membership || membership.role !== "owner") {
      console.warn(`[Billing Checkout] Unauthorized attempt by user ${user.id} on company ${companyId}`);
      return new Response(JSON.stringify({ error: "Only the company owner can initiate checkouts." }), {
        status: 403,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    console.log(`[Billing Checkout] Owner authorized. Persisting legal details for company ${companyId}...`);

    // 3. Create service role client for secure updates
    const serviceClient = createClient(supabaseUrl, supabaseServiceKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
      },
    });

    // Update company_billing table with legal info immediately (plan stays unchanged, pending_plan is updated)
    const { error: billingUpdateErr } = await serviceClient
      .from("company_billing")
      .update({
        npwp,
        bpjs_kes_no: bpjsKes,
        bpjs_tk_no: bpjsTk,
        billing_email: billingEmail,
        pending_plan: plan,
        updated_at: new Date().toISOString(),
      })
      .eq("company_id", companyId);

    if (billingUpdateErr) {
      console.error("[Billing Checkout] Error updating company_billing:", billingUpdateErr.message);
      throw new Error(`Failed to update billing details: ${billingUpdateErr.message}`);
    }

    // 4. Create Gateway checkout session (mocked for development)
    const sessionId = `checkout_sess_${crypto.randomUUID().slice(0, 12)}`;
    const safeReturnUrl = sanitizeReturnUrl(returnUrl);
    const checkoutUrl = `https://checkout.xendit.co/v2/mock-session-${sessionId}?return=${encodeURIComponent(safeReturnUrl)}`;

    console.log(`[Billing Checkout] Session created. Redirecting to ${checkoutUrl}`);

    return new Response(JSON.stringify({ checkoutUrl, sessionId, status: "pending" }), {
      status: 200,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });

  } catch (error: any) {
    console.error("[Billing Checkout] Error:", error);
    return new Response(JSON.stringify({ error: error.message }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
