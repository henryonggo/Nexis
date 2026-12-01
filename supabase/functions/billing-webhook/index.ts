import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, stripe-signature, x-webhook-secret",
};

const VALID_PAID_PLANS = new Set(["starter", "growth", "pro", "enterprise"]);

function timingSafeHexEqual(a: string, b: string): boolean {
  const cleanA = a.trim().toLowerCase();
  const cleanB = b.trim().toLowerCase();
  if (cleanA.length === 0 || cleanA.length !== cleanB.length) return false;
  let diff = 0;
  for (let i = 0; i < cleanA.length; i++) {
    diff |= cleanA.charCodeAt(i) ^ cleanB.charCodeAt(i);
  }
  return diff === 0;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function verifyStripeSignature(rawBody: string, sigHeader: string, secret: string): Promise<boolean> {
  const parts = sigHeader.split(",").map((p) => p.trim());
  const timestamp = parts.find((p) => p.startsWith("t="))?.slice(2);
  const signatures = parts.filter((p) => p.startsWith("v1=")).map((p) => p.slice(3));
  if (!timestamp || signatures.length === 0) return false;

  const tsSeconds = Number(timestamp);
  if (!Number.isFinite(tsSeconds) || Math.abs(Date.now() / 1000 - tsSeconds) > 300) {
    return false;
  }

  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(`${timestamp}.${rawBody}`));
  const expectedHex = bytesToHex(new Uint8Array(mac));
  return signatures.some((sig) => timingSafeHexEqual(sig, expectedHex));
}

async function verifyMidtransSignature(
  orderId: string,
  statusCode: string,
  grossAmount: string,
  serverKey: string,
  signatureKey: string,
): Promise<boolean> {
  const encoder = new TextEncoder();
  const digest = await crypto.subtle.digest(
    "SHA-512",
    encoder.encode(`${orderId}${statusCode}${grossAmount}${serverKey}`),
  );
  const expectedHex = bytesToHex(new Uint8Array(digest));
  return timingSafeHexEqual(signatureKey, expectedHex);
}

async function timingSafeStringEqual(a: string, b: string): Promise<boolean> {
  if (!a || !b) return false;
  const encoder = new TextEncoder();
  const [digestA, digestB] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ]);
  const bytesA = new Uint8Array(digestA);
  const bytesB = new Uint8Array(digestB);
  let diff = 0;
  for (let i = 0; i < bytesA.length; i++) {
    diff |= bytesA[i] ^ bytesB[i];
  }
  return diff === 0;
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
    const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";

    if (!supabaseUrl || !supabaseServiceKey) {
      throw new Error("Missing database connection parameters in environment.");
    }

    const supabaseClient = createClient(supabaseUrl, supabaseServiceKey);

    const bodyText = await req.text();
    let payload: any;
    try {
      payload = JSON.parse(bodyText);
    } catch {
      return new Response(JSON.stringify({ error: "Invalid JSON payload." }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    let companyId: string | null = null;
    let plan: string | null = null;
    let npwp: string | null = null;
    let bpjsKes: string | null = null;
    let bpjsTk: string | null = null;
    let billingEmail: string | null = null;
    let gatewaySubscriptionId: string | null = null;
    let gatewayCustomerId: string | null = null;
    let gatewayInvoiceId: string | null = null;
    let amount = 0;
    let isPaymentSuccess = false;

    if (payload.type && typeof payload.type === "string" && payload.type.startsWith("checkout.session.")) {
      // 1. Stripe Checkout Session — require valid Stripe-Signature HMAC
      const stripeSecret = Deno.env.get("STRIPE_WEBHOOK_SECRET") || "";
      const stripeSig = req.headers.get("stripe-signature") || "";
      if (!stripeSecret || !(await verifyStripeSignature(bodyText, stripeSig, stripeSecret))) {
        return new Response(JSON.stringify({ error: "Invalid or missing Stripe webhook signature." }), {
          status: 401,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const session = payload.data?.object || {};
      const metadata = session.metadata || {};

      companyId = metadata.company_id || metadata.companyId;
      plan = metadata.plan;
      npwp = metadata.npwp;
      bpjsKes = metadata.bpjs_kes || metadata.bpjsKes;
      bpjsTk = metadata.bpjs_tk || metadata.bpjsTk;
      billingEmail = metadata.billing_email || metadata.billingEmail || session.customer_details?.email;

      gatewaySubscriptionId = session.subscription || null;
      gatewayCustomerId = session.customer || null;
      gatewayInvoiceId = session.invoice || session.id || null;
      amount = session.amount_total ? Math.round(session.amount_total / 100) : 0;
      isPaymentSuccess = payload.type === "checkout.session.completed";
    } else if (payload.transaction_status && payload.order_id) {
      // 2. Midtrans notification — require valid SHA-512 signature_key
      const midtransServerKey = Deno.env.get("MIDTRANS_SERVER_KEY") || "";
      const sigOk =
        midtransServerKey &&
        typeof payload.signature_key === "string" &&
        typeof payload.status_code === "string" &&
        typeof payload.gross_amount === "string" &&
        (await verifyMidtransSignature(
          String(payload.order_id),
          payload.status_code,
          payload.gross_amount,
          midtransServerKey,
          payload.signature_key,
        ));
      if (!sigOk) {
        return new Response(JSON.stringify({ error: "Invalid or missing Midtrans signature_key." }), {
          status: 401,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      isPaymentSuccess = ["settlement", "capture", "accept"].includes(payload.transaction_status);
      amount = payload.gross_amount ? Math.round(parseFloat(payload.gross_amount)) : 0;
      gatewayInvoiceId = payload.order_id;

      if (payload.custom_field1) {
        try {
          const meta = JSON.parse(payload.custom_field1);
          companyId = meta.company_id || meta.companyId;
          plan = meta.plan;
          npwp = meta.npwp;
          bpjsKes = meta.bpjs_kes || meta.bpjsKes;
          bpjsTk = meta.bpjs_tk || meta.bpjsTk;
          billingEmail = meta.billing_email || meta.billingEmail;
        } catch {
          console.warn("[Billing Webhook] custom_field1 is not valid JSON");
        }
      }
    } else {
      // 3. Sandbox/Mock format — strictly disabled unless explicitly enabled AND secret-authenticated
      const allowMock = Deno.env.get("ALLOW_MOCK_BILLING_WEBHOOK") === "true";
      const mockSecret = Deno.env.get("BILLING_WEBHOOK_SECRET") || "";
      const providedSecret = req.headers.get("x-webhook-secret") || "";
      if (!allowMock || !mockSecret || !(await timingSafeStringEqual(providedSecret, mockSecret))) {
        return new Response(JSON.stringify({ error: "Unauthorized billing webhook payload." }), {
          status: 401,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      companyId = payload.company_id || payload.companyId;
      plan = payload.plan;
      npwp = payload.npwp;
      bpjsKes = payload.bpjs_kes || payload.bpjsKes || payload.bpjs_kes_no;
      bpjsTk = payload.bpjs_tk || payload.bpjsTk || payload.bpjs_tk_no;
      billingEmail = payload.billing_email || payload.billingEmail;

      gatewaySubscriptionId = payload.subscription_id || `sub_${crypto.randomUUID().slice(0, 8)}`;
      gatewayInvoiceId = payload.invoice_id || `inv_${crypto.randomUUID().slice(0, 8)}`;
      amount = payload.amount || 0;
      isPaymentSuccess = payload.status !== "failed";
    }

    if (!companyId || !plan || !VALID_PAID_PLANS.has(plan)) {
      return new Response(
        JSON.stringify({ error: "Missing or invalid checkout parameters: company_id and paid plan required." }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }

    if (!isPaymentSuccess) {
      return new Response(
        JSON.stringify({ success: true, message: "Payment status is not successful, skipped updates." }),
        { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }

    const nowIso = new Date().toISOString();
    const periodEndIso = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
    const normalizedAmount = Math.max(0, Math.round(Number(amount) || 0));
    const cleanOpt = (v: unknown): string | null => {
      if (typeof v !== "string") return null;
      const trimmed = v.trim();
      return trimmed.length > 0 ? trimmed : null;
    };
    const cleanNpwp = cleanOpt(npwp);
    const cleanBpjsKes = cleanOpt(bpjsKes);
    const cleanBpjsTk = cleanOpt(bpjsTk);
    const cleanBillingEmail = cleanOpt(billingEmail);
    const cleanGatewaySubId = cleanOpt(gatewaySubscriptionId);
    const cleanGatewayCustId = cleanOpt(gatewayCustomerId);
    const cleanGatewayInvId = cleanOpt(gatewayInvoiceId);

    // 4. Idempotency check: if this gateway invoice was already settled, acknowledge without duplicating rows
    if (cleanGatewayInvId) {
      const { data: existingInv, error: existingInvErr } = await supabaseClient
        .from("invoices")
        .select("id, company_id")
        .eq("gateway_invoice_id", cleanGatewayInvId)
        .maybeSingle();
      if (existingInvErr) throw existingInvErr;
      if (existingInv) {
        if (existingInv.company_id !== companyId) {
          return new Response(
            JSON.stringify({ error: "Invoice already belongs to a different company." }),
            { status: 409, headers: { ...corsHeaders, "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            success: true,
            idempotent: true,
            message: "Webhook already processed for this invoice.",
          }),
          { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } },
        );
      }
    }

    // 5. Reuse/update existing subscription by gateway_subscription_id when present (e.g. Stripe retries/renewals)
    let subId: string;
    if (cleanGatewaySubId) {
      const { data: existingSub, error: existingSubErr } = await supabaseClient
        .from("subscriptions")
        .select("id, company_id")
        .eq("gateway_subscription_id", cleanGatewaySubId)
        .maybeSingle();
      if (existingSubErr) throw existingSubErr;

      if (existingSub) {
        if (existingSub.company_id !== companyId) {
          return new Response(
            JSON.stringify({ error: "Subscription already belongs to a different company." }),
            { status: 409, headers: { ...corsHeaders, "Content-Type": "application/json" } },
          );
        }
        const subUpdate: Record<string, unknown> = {
          status: "active",
          plan_id: plan,
          plan,
          current_period_start: nowIso,
          current_period_end: periodEndIso,
          updated_at: nowIso,
        };
        if (cleanGatewayCustId) subUpdate.gateway_customer_id = cleanGatewayCustId;
        const { error: subUpdateErr } = await supabaseClient
          .from("subscriptions")
          .update(subUpdate)
          .eq("id", existingSub.id)
          .eq("company_id", companyId);
        if (subUpdateErr) throw subUpdateErr;
        subId = existingSub.id;
      } else {
        const { data: sub, error: subErr } = await supabaseClient
          .from("subscriptions")
          .insert({
            company_id: companyId,
            status: "active" as const,
            plan_id: plan,
            plan,
            quantity: 1,
            gateway_subscription_id: cleanGatewaySubId,
            gateway_customer_id: cleanGatewayCustId,
            current_period_start: nowIso,
            current_period_end: periodEndIso,
            updated_at: nowIso,
          })
          .select("id")
          .single();
        if (subErr) throw subErr;
        subId = sub.id;
      }
    } else {
      const { data: sub, error: subErr } = await supabaseClient
        .from("subscriptions")
        .insert({
          company_id: companyId,
          status: "active" as const,
          plan_id: plan,
          plan,
          quantity: 1,
          gateway_subscription_id: `sub_${crypto.randomUUID().slice(0, 8)}`,
          gateway_customer_id: cleanGatewayCustId,
          current_period_start: nowIso,
          current_period_end: periodEndIso,
          updated_at: nowIso,
        })
        .select("id")
        .single();
      if (subErr) throw subErr;
      subId = sub.id;
    }

    const { error: invErr } = await supabaseClient.from("invoices").insert({
      company_id: companyId,
      subscription_id: subId,
      amount: normalizedAmount,
      status: "paid",
      gateway_invoice_id: cleanGatewayInvId || `inv_${crypto.randomUUID().slice(0, 8)}`,
      created_at: nowIso,
    });
    if (invErr) throw invErr;

    // Preserve pre-saved legal/tax fields (from create-billing-checkout) when omitted by the gateway webhook,
    // and clear pending_plan now that the upgrade is active.
    const billingPatch: Record<string, unknown> = {
      plan,
      pending_plan: null,
      subscription_id: subId,
      updated_at: nowIso,
    };
    if (cleanNpwp) billingPatch.npwp = cleanNpwp;
    if (cleanBpjsKes) billingPatch.bpjs_kes_no = cleanBpjsKes;
    if (cleanBpjsTk) billingPatch.bpjs_tk_no = cleanBpjsTk;
    if (cleanBillingEmail) billingPatch.billing_email = cleanBillingEmail;

    const { error: billErr } = await supabaseClient
      .from("company_billing")
      .update(billingPatch)
      .eq("company_id", companyId);
    if (billErr) throw billErr;

    const { error: compErr } = await supabaseClient.from("companies").update({ plan }).eq("id", companyId);
    if (compErr) throw compErr;

    return new Response(JSON.stringify({ success: true, message: "Subscription activated successfully." }), {
      status: 200,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (error: any) {
    console.error("[Billing Webhook] Error processing webhook:", error);
    return new Response(JSON.stringify({ error: error.message }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
