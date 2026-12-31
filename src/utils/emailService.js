import "dotenv/config";
import config from "../config/config.js";

const BREVO_API_KEY = config.brevoApiKey || process.env.BREVO_API_KEY;
const SENDER_EMAIL = config.emailUser || process.env.EMAIL_USER;
const SENDER_NAME = "Profile Manager";

/**
 * True when the Brevo HTTPS email API is configured. When it is not, OTP
 * sending still throws (so registration fails loudly) while optional
 * notifications are skipped silently.
 */
export const isEmailConfigured = () => Boolean(BREVO_API_KEY && SENDER_EMAIL);

/**
 * Low-level email sender shared by OTP and notification emails.
 * Uses Brevo's HTTPS API so it works the same locally and on Render and is
 * never affected by SMTP ports being blocked.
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
        "[email] BREVO_API_KEY / EMAIL_USER not configured; skipping:",
        subject,
      );
      return { skipped: true };
    }
    throw new Error(
      "Email service is not configured (BREVO_API_KEY / EMAIL_USER missing)",
    );
  }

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
    throw new Error(
      `Failed to send email: ${data.message || response.status}`,
    );
  }

  console.log(`Email sent (${subject}):`, data.messageId);
  return data;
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
