import User from "../models/User.js";
import Setting from "../models/Setting.js";
import config from "../config/config.js";
import {
  buildEmailHtml,
  isEmailConfigured,
  sendEmail,
} from "../utils/emailService.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const PROFILE_REMINDER_INTERVAL_MS = 7 * DAY_MS;
const CERTIFICATION_REMINDER_INTERVAL_MS = 7 * DAY_MS;
const CERTIFICATION_EXPIRY_WINDOW_MS = 30 * DAY_MS;

const NOTIFICATION_DEFAULTS = {
  emailNotifications: true,
  securityAlerts: true,
  profileReminders: true,
  certificationExpiry: true,
  productUpdates: false,
};

const getNotificationSettings = async (userId) => {
  const setting = await Setting.findOne({ user: userId })
    .select("notifications")
    .lean();
  return { ...NOTIFICATION_DEFAULTS, ...(setting?.notifications || {}) };
};

/**
 * Whether the user has opted in to a notification category. The
 * `emailNotifications` switch is a master switch over every category.
 */
const isEnabled = async (userId, key) => {
  if (!isEmailConfigured()) return false;
  const prefs = await getNotificationSettings(userId);
  return Boolean(prefs.emailNotifications && prefs[key]);
};

const displayName = (user) =>
  user?.personalDetails?.profileName ||
  [user?.personalDetails?.firstName, user?.personalDetails?.lastName]
    .filter(Boolean)
    .join(" ") ||
  user?.username ||
  "there";

const send = async (userId, key, { subject, title, intro, body, ctaText, ctaUrl }) => {
  try {
    if (!(await isEnabled(userId, key))) return false;
    const user = await User.findById(userId)
      .select("username email personalDetails")
      .lean();
    if (!user?.email) return false;

    await sendEmail({
      to: user.email,
      name: displayName(user),
      subject,
      htmlContent: buildEmailHtml({ title, intro, body, ctaText, ctaUrl }),
    });
    return true;
  } catch (err) {
    console.error(`[notifications] Failed to send ${key} email:`, err.message);
    return false;
  }
};

// ==================== Security alerts ====================

/**
 * Email the member about a security-sensitive account change (new sign-in,
 * password change). Honours `notifications.securityAlerts`.
 */
export const notifySecurityAlert = async (
  userId,
  { title, message, subject = "Security alert for your Profile Manager account" },
) => {
  return send(userId, "securityAlerts", {
    subject,
    title,
    intro: message,
    ctaText: "Review account security",
    ctaUrl: `${config.frontendUrl}/settings`,
  });
};

// ==================== Profile reminders ====================

const getMissingProfileSections = (user) => {
  const missing = [];
  if (
    !(
      user.personalDetails?.firstName &&
      user.personalDetails?.lastName &&
      user.personalDetails?.jobRole
    )
  ) {
    missing.push("Personal details");
  }
  if (
    !(
      user.email &&
      user.contactDetails?.phones?.length > 0 &&
      user.contactDetails?.addresses?.length > 0
    )
  ) {
    missing.push("Contact details");
  }
  if (!user.education?.length) missing.push("Education");
  if (!user.experience?.length) missing.push("Experience");
  if (!user.projects?.length) missing.push("Projects");
  if (!user.skills?.length) missing.push("Skills");
  if (!user.portfolio?.link?.trim()) missing.push("Portfolio");
  if (!user.profileImage?.trim()) missing.push("Profile image");
  if (!(user.resumes?.length > 0 || user.resume?.trim())) missing.push("Resume");
  return missing;
};

/**
 * Nudge a member to finish their profile. Throttled to once every 7 days per
 * user via `lastProfileReminderAt`. Honours `notifications.profileReminders`.
 */
export const maybeSendProfileReminder = async (userId) => {
  try {
    if (!(await isEnabled(userId, "profileReminders"))) return false;

    const user = await User.findById(userId).select(
      "username email personalDetails contactDetails education experience projects skills portfolio profileImage resume resumes lastProfileReminderAt",
    );
    if (!user?.email) return false;

    const now = new Date();
    if (
      user.lastProfileReminderAt &&
      now - new Date(user.lastProfileReminderAt) <
        PROFILE_REMINDER_INTERVAL_MS
    ) {
      return false;
    }

    const missing = getMissingProfileSections(user);
    if (missing.length === 0) return false;

    const body = `
      <p>Your profile is missing:</p>
      <ul>${missing.map((item) => `<li>${item}</li>`).join("")}</ul>
    `;

    const sent = await send(userId, "profileReminders", {
      subject: "Finish your Profile Manager profile",
      title: `Hi ${displayName(user)}, your profile is almost there`,
      intro: `You have ${missing.length} section${missing.length === 1 ? "" : "s"} left to complete. Finishing them unlocks your portfolio and gives visitors the full picture.`,
      body,
      ctaText: "Complete your profile",
      ctaUrl: `${config.frontendUrl}/profile`,
    });

    if (sent) {
      await User.updateOne(
        { _id: userId },
        { $set: { lastProfileReminderAt: now } },
      );
    }
    return sent;
  } catch (err) {
    console.error("[notifications] Profile reminder failed:", err.message);
    return false;
  }
};

// ==================== Certification expiry ====================

const formatDate = (date) =>
  date ? new Date(date).toLocaleDateString("en-GB") : "";

/**
 * Warn a member about certifications expiring within the next 30 days.
 * Throttled to once every 7 days per user via `lastCertificationReminderAt`.
 * Honours `notifications.certificationExpiry`.
 */
export const maybeSendCertificationExpiry = async (userId) => {
  try {
    if (!(await isEnabled(userId, "certificationExpiry"))) return false;

    const user = await User.findById(userId).select(
      "username email personalDetails certifications lastCertificationReminderAt",
    );
    if (!user?.email) return false;

    const now = new Date();
    if (
      user.lastCertificationReminderAt &&
      now - new Date(user.lastCertificationReminderAt) <
        CERTIFICATION_REMINDER_INTERVAL_MS
    ) {
      return false;
    }

    const soon = now.getTime() + CERTIFICATION_EXPIRY_WINDOW_MS;
    const expiring = (user.certifications || []).filter((cert) => {
      if (!cert.expirationDate) return false;
      const expiry = new Date(cert.expirationDate).getTime();
      return expiry >= now.getTime() && expiry <= soon;
    });
    if (expiring.length === 0) return false;

    const items = expiring
      .map(
        (cert) =>
          `<li><strong>${cert.name}</strong> (${cert.issuingOrganization}) expires on ${formatDate(cert.expirationDate)}</li>`,
      )
      .join("");

    const sent = await send(userId, "certificationExpiry", {
      subject: "A certification is expiring soon",
      title: "Certification expiry reminder",
      intro: `${expiring.length} of your certifications will expire within the next 30 days.`,
      body: `<ul>${items}</ul>`,
      ctaText: "Review certifications",
      ctaUrl: `${config.frontendUrl}/certifications`,
    });

    if (sent) {
      await User.updateOne(
        { _id: userId },
        { $set: { lastCertificationReminderAt: now } },
      );
    }
    return sent;
  } catch (err) {
    console.error(
      "[notifications] Certification expiry reminder failed:",
      err.message,
    );
    return false;
  }
};

// ==================== Product updates ====================

/**
 * Tell opted-in members about a new feature or milestone. Honours
 * `notifications.productUpdates` (off by default).
 */
export const notifyProductUpdate = async (
  userId,
  { title, message, subject = "What's new in Profile Manager", ctaText, ctaUrl },
) => {
  return send(userId, "productUpdates", {
    subject,
    title,
    intro: message,
    ctaText,
    ctaUrl,
  });
};

// ==================== Scheduler ====================

/**
 * Check every user with a certification expiring in the next 30 days.
 * Per-user throttling happens inside maybeSendCertificationExpiry.
 */
export const checkExpiringCertifications = async () => {
  const now = new Date();
  const soon = new Date(now.getTime() + CERTIFICATION_EXPIRY_WINDOW_MS);
  const users = await User.find({
    "certifications.expirationDate": { $gte: now, $lte: soon },
  })
    .select("_id")
    .lean();

  for (const user of users) {
    await maybeSendCertificationExpiry(user._id);
  }
  return users.length;
};

let schedulerTimer = null;
let initialTimer = null;

/**
 * Periodic background job that warns members before certifications expire.
 * Runs once shortly after boot and then every 6 hours. Unref'd timers so they
 * never keep the process alive during scripts/tests.
 */
export const startNotificationScheduler = () => {
  if (process.env.DISABLE_NOTIFICATION_SCHEDULER === "true") return;
  if (schedulerTimer) return;

  const run = () =>
    checkExpiringCertifications().catch((err) =>
      console.error(
        "[notifications] Certification expiry sweep failed:",
        err.message,
      ),
    );

  initialTimer = setTimeout(run, 60 * 1000);
  initialTimer.unref?.();

  schedulerTimer = setInterval(run, 6 * 60 * 60 * 1000);
  schedulerTimer.unref?.();
};
