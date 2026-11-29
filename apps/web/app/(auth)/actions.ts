"use server";

import { redirect } from "next/navigation";
import { headers } from "next/headers";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { sendVerificationEmail } from "@/lib/email";
import {
  signUpSchema,
  signInSchema,
  forgotPasswordSchema,
  resetPasswordSchema,
} from "@/lib/validation";

export type ActionState = { error?: string; success?: string };

const WEAK_PASSWORD_MESSAGE =
  "Kata sandi terlalu lemah. Gunakan minimal 8 karakter dengan kombinasi huruf dan angka.";

/** Maps common Supabase signUp errors to Indonesian copy; falls back to a generic message. */
function mapSignUpError(error: { code?: string; message: string }): string {
  if (error.code === "user_already_exists" || /already registered/i.test(error.message)) {
    return "Email sudah terdaftar. Silakan masuk atau gunakan email lain.";
  }
  if (error.code === "weak_password") {
    return WEAK_PASSWORD_MESSAGE;
  }
  return "Gagal membuat akun. Silakan coba lagi.";
}

/** Maps common Supabase resetPassword (updateUser) errors to Indonesian copy. */
function mapResetPasswordError(error: { code?: string; message: string }): string {
  if (
    error.code === "session_not_found" ||
    error.code === "session_expired" ||
    /session/i.test(error.message)
  ) {
    return "Tautan reset tidak valid atau sudah kedaluwarsa. Silakan minta tautan baru.";
  }
  if (error.code === "weak_password") {
    return WEAK_PASSWORD_MESSAGE;
  }
  if (error.code === "same_password") {
    return "Kata sandi baru tidak boleh sama dengan kata sandi lama.";
  }
  return "Gagal memperbarui kata sandi. Silakan coba lagi.";
}

function siteUrl() {
  const h = headers();
  const origin =
    process.env.NEXT_PUBLIC_SITE_URL ??
    `${h.get("x-forwarded-proto") ?? "http"}://${h.get("host") ?? "localhost:3000"}`;
  return origin;
}

export async function signUp(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const parsed = signUpSchema.safeParse({
    fullName: formData.get("fullName"),
    email: formData.get("email"),
    password: formData.get("password"),
  });
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? "Data tidak valid" };
  }

  const { email, password, fullName } = parsed.data;
  const redirectTo = formData.get("redirectTo") as string;

  // Verification link lands on onboarding (or the invite redirect) after confirming.
  const verifyRedirect = `${siteUrl()}/auth/callback?next=${encodeURIComponent(redirectTo || "/onboarding?verified=1")}`;

  // App-managed confirmation: when configured, create the user + mint our own
  // confirmation link (generateLink does NOT send an email), then send a branded
  // email via Resend. Supabase's built-in "Confirm signup" email must be disabled
  // in the dashboard so users don't get two mails.
  if (process.env.SUPABASE_SERVICE_ROLE_KEY && process.env.RESEND_API_KEY) {
    const admin = createAdminClient();
    const { data, error } = await admin.auth.admin.generateLink({
      type: "signup",
      email,
      password,
      options: { data: { full_name: fullName }, redirectTo: verifyRedirect },
    });
    if (error) return { error: mapSignUpError(error) };

    const link = data.properties?.action_link;
    if (link) {
      await sendVerificationEmail({ to: email, verifyUrl: link, fullName });
    }
    return { success: "Akun berhasil dibuat. Periksa email Anda untuk verifikasi." };
  }

  // Fallback for local dev without service-role / Resend: Supabase sends its default
  // confirmation email, still redirecting through the same callback.
  const supabase = createClient();
  const { error } = await supabase.auth.signUp({
    email,
    password,
    options: { data: { full_name: fullName }, emailRedirectTo: verifyRedirect },
  });

  if (error) return { error: mapSignUpError(error) };
  return { success: "Akun berhasil dibuat. Periksa email Anda untuk verifikasi." };
}

export async function signIn(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const parsed = signInSchema.safeParse({
    email: formData.get("email"),
    password: formData.get("password"),
  });
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? "Data tidak valid" };
  }

  const supabase = createClient();
  const { error } = await supabase.auth.signInWithPassword(parsed.data);
  if (error) {
    if (error.code === "email_not_confirmed") {
      return { error: "Email belum diverifikasi. Periksa kotak masuk Anda untuk tautan verifikasi." };
    }
    return { error: "Email atau kata sandi salah." };
  }

  const rawRedirect = String(formData.get("redirectTo") ?? "").trim();
  const redirectTo =
    rawRedirect.startsWith("/") && !rawRedirect.startsWith("//") ? rawRedirect : "/dashboard";
  redirect(redirectTo);
}

export async function forgotPassword(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const parsed = forgotPasswordSchema.safeParse({ email: formData.get("email") });
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? "Email tidak valid" };
  }

  const supabase = createClient();
  await supabase.auth.resetPasswordForEmail(parsed.data.email, {
    redirectTo: `${siteUrl()}/auth/callback?next=/reset-password`,
  });

  // Neutral response to avoid user enumeration.
  return { success: "Jika akun terdaftar, kami telah mengirim tautan reset ke email Anda." };
}

export async function resetPassword(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const parsed = resetPasswordSchema.safeParse({ password: formData.get("password") });
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? "Kata sandi tidak valid" };
  }

  const supabase = createClient();
  const { error } = await supabase.auth.updateUser({ password: parsed.data.password });
  if (error) return { error: mapResetPasswordError(error) };

  redirect("/sign-in?reset=1");
}

export async function signOut() {
  const supabase = createClient();
  await supabase.auth.signOut();
  redirect("/sign-in");
}

/** Sign out triggered by the inactivity timer; lands on sign-in with a notice. */
export async function signOutIdle() {
  const supabase = createClient();
  await supabase.auth.signOut();
  redirect("/sign-in?timeout=1");
}
