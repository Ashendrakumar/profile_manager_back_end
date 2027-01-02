import "dotenv/config";
import nodemailer from "nodemailer";
import config from "../config/config.js";

const BREVO_API_KEY = config.brevoApiKey || process.env.BREVO_API_KEY;
const SENDER_EMAIL = config.emailUser || process.env.EMAIL_USER;
const SENDER_NAME = "Profile Manager";

/**
 * SMTP fallback settings. Used automatically when the Brevo HTTPS API is not
 * configured or rejects the request (for example, because the Brevo account
 * has an IP allowlist that does not include this server).
 *
 * A typical Brevo SMTP relay setup:
 *   EMAIL_SERVICE=            (leave empty)
 *   EMAIL_HOST=smtp-relay.brevo.com
 *   EMAIL_PORT=587
 *   EMAIL_SECURE=false
 *   EMAIL_USER=<your Brevo login email>
 *   EMAIL_PASS=<SMTP key from Brevo: SMTP & API -> SMTP tab>
 */
const getSmtpConfig = () => {
  const user = process.env.EMAIL_USER;
  const pass = process.env.EMAIL_PASS;
  const host = process.env.EMAIL_HOST;
  const service = process.env.EMAIL_SERVICE;

  if (!user || !pass || (!host && !service)) return null;

  if (service && !host) {
    return { service, auth: { user, pass } };
  }

  const port = parseInt(process.env.EMAIL_PORT, 10) || 587;
  const secure =
    String(process.env.EMAIL_SECURE).toLowerCase() === "true" || port === 465;
  return {
    host,
    port,
    secure,
    auth: { user, pass },
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 15000,
  };
};

/**
 * True when at least one email transport is configured (Brevo API or SMTP).
 * When nothing is configured, OTP sending throws (so registration fails
 * loudly) while optional notifications are skipped silently.
 */
export const isEmailConfigured = () =>
  Boolean(SENDER_EMAIL && (BREVO_API_KEY || getSmtpConfig()));

const sendViaBrevo = async ({ to, name, subject, htmlContent }) => {
  const response = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "api-key": BREVO_API_KEY,
    },
    body: JSON.stringify({
      sender: { name: SENDER_NAME, email: SENDER_EMAIL },
      to: [{ email: to, name }],
      subject,
      htmlContent,
    }),
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    console.error("Brevo email error:", data);
    const detail = data.message || `HTTP ${response.status}`;
    const err = new Error(`Brevo API error: ${detail}`);
    err.provider = "brevo";
    err.status = response.status;
    err.details = data;

    if (
      response.status === 401 &&
      typeof data.message === "string" &&
      data.message.toLowerCase().includes("ip address")
    ) {
      console.error(
        "[email] Brevo is rejecting this server's IP address. Disable the IP " +
          "restriction or add the server IP at " +
          "https://app.brevo.com/security/authorised_ips",
      );
    }
    throw err;
  }

  console.log(`Email sent via Brevo (${subject}):`, data.messageId);
  return data;
};

const sendViaSmtp = async ({ to, name, subject, htmlContent }) => {
  const smtp = getSmtpConfig();
  if (!smtp) return null;

  const transporter = nodemailer.createTransport(smtp);
  const info = await transporter.sendMail({
    from: { name: SENDER_NAME, address: SENDER_EMAIL },
    to: { name, address: to },
    subject,
    html: htmlContent,
  });
  console.log(`Email sent via SMTP (${subject}):`, info.messageId);
  return { messageId: info.messageId, transport: "smtp" };
};

/**
 * Low-level email sender shared by OTP and notification emails.
 * Tries Brevo's HTTPS API first (works the same locally and on Render and is
 * never affected by SMTP ports being blocked), then falls back to SMTP if
 * EMAIL_* credentials are configured.
 *
 * @param {object} params
 * @param {string} params.to          recipient email address
 * @param {string} [params.name]      recipient display name
 * @param {string} params.subject     email subject
 * @param {string} params.htmlContent email HTML body
 * @param {boolean} [params.allowUnconfigured] return { skipped: true } instead of throwing when unconfigured
 */
export const sendEmail = async ({
  to,
  name = "there",
  subject,
  htmlContent,
  allowUnconfigured = false,
}) => {
  if (!isEmailConfigured()) {
    if (allowUnconfigured) {
      console.warn(
        "[email] No email transport configured (BREVO_API_KEY/EMAIL_USER or SMTP); skipping:",
        subject,
      );
      return { skipped: true };
    }
    throw new Error(
      "Email service is not configured (set BREVO_API_KEY + EMAIL_USER, or EMAIL_HOST/EMAIL_SERVICE + EMAIL_USER + EMAIL_PASS)",
    );
  }

  const payload = { to, name, subject, htmlContent };
  const errors = [];

  if (BREVO_API_KEY && SENDER_EMAIL) {
    try {
      return await sendViaBrevo(payload);
    } catch (err) {
      errors.push(err.message);
      console.error("[email] Brevo delivery failed:", err.message);
    }
  }

  try {
    const smtpResult = await sendViaSmtp(payload);
    if (smtpResult) return smtpResult;
  } catch (err) {
    errors.push(`SMTP fallback failed: ${err.message}`);
    console.error("[email] SMTP fallback failed:", err.message);
  }

  throw new Error(`Failed to send email (${errors.join("; ")})`);
};

/**
 * Wrap notification content in a consistent, escaped HTML shell.
 */
export const buildEmailHtml = ({ title, intro, body = "", ctaText, ctaUrl }) => {
  const escape = (value) =>
    String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  return `
    <div style="font-family:sans-serif;max-width:520px;margin:auto;padding:24px;color:#1f2937;">
      <h2 style="color:#312e81;">${escape(title)}</h2>
      <p>${escape(intro)}</p>
      ${body ? `<div>${body}</div>` : ""}
      ${
        ctaText && ctaUrl
          ? `<p style="margin-top:24px;"><a href="${escape(ctaUrl)}" style="display:inline-block;padding:10px 18px;background:#4f46e5;color:#ffffff;border-radius:6px;text-decoration:none;">${escape(ctaText)}</a></p>`
          : ""
      }
      <p style="margin-top:24px;font-size:12px;color:#6b7280;">You can change which emails you receive in Profile Manager → Settings → Notifications.</p>
    </div>
  `;
};

/**
 * Send a one-time-password email.
 *
 * @param {string} email - recipient's email address
 * @param {string} otp   - the OTP code to send (e.g. "482913")
 * @param {string} [name] - recipient's display name
 */
export const sendOtpEmail = async (email, otp, name = "there") => {
  await sendEmail({
    to: email,
    name,
    subject: "Your Verification Code",
    htmlContent: `
      <div style="font-family:sans-serif;max-width:400px;margin:auto;padding:24px;">
        <h2>Hi ${name},</h2>
        <p>Your verification code is:</p>
        <p style="font-size:32px;font-weight:bold;letter-spacing:4px;color:#312e81;">${otp}</p>
        <p>This code expires in 10 minutes.</p>
      </div>
    `,
  });
  console.log("OTP email sent");
};
