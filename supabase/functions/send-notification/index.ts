import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function normalizePhone(phone: string): string | null {
  const clean = phone.replace(/\D/g, "");
  if (clean.length < 8 || clean.length > 15) return null;
  if (clean.startsWith("0")) return "+62" + clean.slice(1);
  if (clean.startsWith("62")) return "+" + clean;
  if (clean.startsWith("8")) return "+62" + clean;
  return "+" + clean;
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
    const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
    const notificationSecret = Deno.env.get("NOTIFICATION_SECRET") || "";

    if (!supabaseUrl || !supabaseServiceKey) {
      throw new Error("Missing database connection parameters in environment.");
    }

    const supabaseClient = createClient(supabaseUrl, supabaseServiceKey);
    const payload = await req.json();

    const {
      event,
      userId,
      title,
      body,
      emailSubject,
      emailBody,
      emailTo,
      whatsappTemplate,
      whatsappComponents,
      leaveRequestId,
    } = payload;

    // 1. Database-trigger batch path (`leave_submitted` via pg_net):
    //    Derive recipients and content strictly from the database (never trust
    //    caller-supplied recipientUserIds or HTML) and only for fresh pending requests.
    if (event === "leave_submitted") {
      if (!leaveRequestId || typeof leaveRequestId !== "string") {
        return new Response(JSON.stringify({ error: "leaveRequestId is required for leave_submitted event" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const { data: leaveRequest, error: leaveErr } = await supabaseClient
        .from("leave_requests")
        .select(`
          company_id,
          employee_id,
          status,
          created_at,
          start_date,
          end_date,
          days,
          reason,
          employees (
            full_name,
            user_id
          )
        `)
        .eq("id", leaveRequestId)
        .single();

      if (leaveErr || !leaveRequest) {
        return new Response(JSON.stringify({ error: "Leave request not found" }), {
          status: 404,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const ageMs = Date.now() - new Date(leaveRequest.created_at).getTime();
      if (leaveRequest.status !== "pending" || ageMs > 15 * 60 * 1000) {
        return new Response(JSON.stringify({ error: "Leave request is no longer eligible for initial notification" }), {
          status: 409,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const empObj = leaveRequest.employees as any;
      const empRecord = Array.isArray(empObj) ? empObj[0] : empObj;
      const applicantUserId: string | null = empRecord?.user_id ?? null;

      const { data: members } = await supabaseClient
        .from("company_members")
        .select("user_id")
        .eq("company_id", leaveRequest.company_id)
        .in("role", ["owner", "admin", "manager"]);

      const recipientUserIds = (members ?? [])
        .map((m: any) => m.user_id as string)
        .filter((uid) => uid && uid !== applicantUserId);

      if (recipientUserIds.length === 0) {
        return new Response(JSON.stringify({ success: true, skipped: "no_recipients" }), {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const employeeName = escapeHtml(empRecord?.full_name || "Karyawan");
      const startDate = escapeHtml(String(leaveRequest.start_date));
      const endDate = escapeHtml(String(leaveRequest.end_date));
      const days = Number(leaveRequest.days);
      const reason = escapeHtml(leaveRequest.reason || "-");

      const notificationTitle = "Pengajuan Cuti Baru";
      const notificationBody = `${empRecord?.full_name || "Karyawan"} mengajukan cuti (${leaveRequest.start_date} s/d ${leaveRequest.end_date})`;
      const resolvedEmailSubject = `Pengajuan Cuti Baru - ${empRecord?.full_name || "Karyawan"}`;
      const resolvedEmailBody = `
        <p>Halo,</p>
        <p>Karyawan <strong>${employeeName}</strong> telah mengajukan cuti baru di Nexis.</p>
        <p><strong>Detail Pengajuan:</strong></p>
        <ul>
          <li>Tanggal: ${startDate} s/d ${endDate} (${days} hari)</li>
          <li>Alasan: ${reason}</li>
        </ul>
        <p>Silakan masuk ke dashboard Nexis untuk memproses pengajuan ini.</p>
      `;

      const { data: tokens } = await supabaseClient
        .from("expo_push_tokens")
        .select("token")
        .in("user_id", recipientUserIds);

      const pushTokens = tokens?.map((t: any) => t.token) || [];
      let pushResult = null;
      if (pushTokens.length > 0) {
        const messages = pushTokens.map((token: string) => ({
          to: token,
          sound: "default",
          title: notificationTitle,
          body: notificationBody,
          data: { event: "leave_submitted", leaveRequestId },
        }));

        const pushResponse = await fetch("https://exp.host/--/api/v2/push/send", {
          method: "POST",
          headers: {
            Accept: "application/json",
            "Accept-encoding": "gzip, deflate",
            "Content-Type": "application/json",
          },
          body: JSON.stringify(messages),
        });
        pushResult = await pushResponse.json();
      }

      const resendApiKey = Deno.env.get("RESEND_API_KEY");
      const emailFrom = Deno.env.get("EMAIL_FROM") || "Nexis <onboarding@resend.dev>";
      const emailResults: unknown[] = [];

      if (resendApiKey) {
        const recipientEmails: string[] = [];
        for (const rId of recipientUserIds) {
          const { data: uData, error: uErr } = await supabaseClient.auth.admin.getUserById(rId);
          if (!uErr && uData?.user?.email) recipientEmails.push(uData.user.email);
        }

        if (recipientEmails.length > 0) {
          const emailResponse = await fetch("https://api.resend.com/emails", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${resendApiKey}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              from: emailFrom,
              to: recipientEmails,
              subject: resolvedEmailSubject,
              html: resolvedEmailBody,
            }),
          });
          emailResults.push(await emailResponse.json());
        }
      }

      return new Response(
        JSON.stringify({
          success: true,
          event: "leave_submitted",
          recipientsProcessed: recipientUserIds.length,
          pushTokensFound: pushTokens.length,
          pushResult,
          emailResults,
        }),
        { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }

    // 2. Single-user notification path — MUST be authenticated so Nexis cannot
    //    be used as an unauthenticated email/WhatsApp/push relay.
    const authHeader = req.headers.get("Authorization") || "";
    const bearerToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (!bearerToken) {
      return new Response(JSON.stringify({ error: "Missing Authorization header." }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const isPrivilegedServiceCaller =
      bearerToken === supabaseServiceKey ||
      (notificationSecret.length > 0 && bearerToken === notificationSecret);

    if (!userId || typeof userId !== "string") {
      return new Response(JSON.stringify({ error: "userId parameter is required" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    if (!isPrivilegedServiceCaller) {
      const { data: callerAuth, error: callerErr } = await supabaseClient.auth.getUser(bearerToken);
      if (callerErr || !callerAuth?.user) {
        return new Response(JSON.stringify({ error: "Invalid or expired user token." }), {
          status: 401,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const callerId = callerAuth.user.id;
      if (callerId !== userId) {
        // Verify caller is owner/admin/manager in a company that employs or includes `userId`.
        const { data: callerMemberships } = await supabaseClient
          .from("company_members")
          .select("company_id")
          .eq("user_id", callerId)
          .in("role", ["owner", "admin", "manager"]);

        const managedCompanyIds = (callerMemberships ?? []).map((m: any) => m.company_id as string);
        if (managedCompanyIds.length === 0) {
          return new Response(JSON.stringify({ error: "Forbidden notification target." }), {
            status: 403,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        const [{ count: memberMatch }, { count: empMatch }] = await Promise.all([
          supabaseClient
            .from("company_members")
            .select("user_id", { count: "exact", head: true })
            .in("company_id", managedCompanyIds)
            .eq("user_id", userId),
          supabaseClient
            .from("employees")
            .select("id", { count: "exact", head: true })
            .in("company_id", managedCompanyIds)
            .eq("user_id", userId),
        ]);

        if ((memberMatch ?? 0) === 0 && (empMatch ?? 0) === 0) {
          return new Response(JSON.stringify({ error: "Forbidden: target user is outside your company." }), {
            status: 403,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
      }
    }

    const { data: tokens } = await supabaseClient
      .from("expo_push_tokens")
      .select("token")
      .eq("user_id", userId);

    const pushTokens = tokens?.map((t: any) => t.token) || [];
    let pushResult = null;
    if (pushTokens.length > 0) {
      const messages = pushTokens.map((token: string) => ({
        to: token,
        sound: "default",
        title: title || "Nexis Notification",
        body: body || "",
        data: { userId },
      }));

      const pushResponse = await fetch("https://exp.host/--/api/v2/push/send", {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Accept-encoding": "gzip, deflate",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(messages),
      });
      pushResult = await pushResponse.json();
    }

    let emailResult = null;
    const resendApiKey = Deno.env.get("RESEND_API_KEY");
    const emailFrom = Deno.env.get("EMAIL_FROM") || "Nexis <onboarding@resend.dev>";

    // Only privileged service callers may override `emailTo`; user-JWT callers
    // always resolve email from `auth.users` for `userId` to prevent relay abuse.
    let targetEmail = isPrivilegedServiceCaller ? emailTo : undefined;
    if (!targetEmail) {
      const { data: userData, error: userErr } = await supabaseClient.auth.admin.getUserById(userId);
      if (!userErr && userData?.user) {
        targetEmail = userData.user.email;
      }
    }

    if (resendApiKey && targetEmail && emailSubject && emailBody) {
      const emailResponse = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${resendApiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: emailFrom,
          to: targetEmail,
          subject: emailSubject,
          html: emailBody,
        }),
      });
      emailResult = await emailResponse.json();
    }

    let whatsappResult: unknown = { status: "skipped", reason: "not_opted_in_or_missing_phone" };
    const { data: profile, error: profileErr } = await supabaseClient
      .from("profiles")
      .select("phone, whatsapp_opt_in")
      .eq("id", userId)
      .single();

    const whatsappToken = Deno.env.get("WHATSAPP_TOKEN");
    const whatsappPhoneId = Deno.env.get("WHATSAPP_PHONE_NUMBER_ID");

    if (!profileErr && profile && profile.whatsapp_opt_in && profile.phone) {
      const formattedPhone = normalizePhone(profile.phone);
      if (!formattedPhone) {
        whatsappResult = { status: "skipped", reason: "invalid_phone_format" };
      } else if (!whatsappToken || !whatsappPhoneId) {
        whatsappResult = { status: "skipped", reason: "missing_env" };
      } else {
        let templateName = whatsappTemplate;
        let components = whatsappComponents;

        if (!templateName) {
          const titleLower = (title || "").toLowerCase();
          if (titleLower.includes("cuti") && titleLower.includes("setuju")) {
            templateName = "leave_approved";
            components = [{ type: "body", parameters: [{ type: "text", text: body || "" }] }];
          } else if (titleLower.includes("cuti") && titleLower.includes("tolak")) {
            templateName = "leave_rejected";
            components = [{ type: "body", parameters: [{ type: "text", text: body || "" }] }];
          } else if (titleLower.includes("klaim") && titleLower.includes("setuju")) {
            templateName = "claim_approved";
            components = [{ type: "body", parameters: [{ type: "text", text: body || "" }] }];
          } else if (titleLower.includes("klaim") && titleLower.includes("tolak")) {
            templateName = "claim_rejected";
            components = [{ type: "body", parameters: [{ type: "text", text: body || "" }] }];
          } else if (titleLower.includes("slip") || titleLower.includes("gaji") || titleLower.includes("payslip")) {
            templateName = "payslip_ready";
            components = [{ type: "body", parameters: [{ type: "text", text: body || "" }] }];
          } else {
            templateName = "generic_notification";
            components = [
              {
                type: "body",
                parameters: [
                  { type: "text", text: title || "Nexis" },
                  { type: "text", text: body || "" },
                ],
              },
            ];
          }
        }

        const whatsappResponse = await fetch(`https://graph.facebook.com/v19.0/${whatsappPhoneId}/messages`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${whatsappToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            messaging_product: "whatsapp",
            to: formattedPhone,
            type: "template",
            template: {
              name: templateName,
              language: { code: "id" },
              components: components || [],
            },
          }),
        });
        whatsappResult = await whatsappResponse.json();
      }
    }

    return new Response(JSON.stringify({ success: true, pushResult, emailResult, whatsappResult }), {
      status: 200,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (error: any) {
    console.error("[Notification] Error:", error);
    return new Response(JSON.stringify({ error: error.message }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
