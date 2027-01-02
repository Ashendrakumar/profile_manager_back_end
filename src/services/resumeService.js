import PDFDocument from "pdfkit";

/**
 * Resume PDF generation from the public portfolio data shape
 * (the same data returned by GET /api/portfolio/:id via mapUserToPortfolio).
 *
 * Templates are plain vector PDFs rendered with PDFKit using the standard
 * built-in PDF fonts, so generation needs no headless browser or font files.
 */

export const RESUME_TEMPLATES = [
  {
    id: "classic",
    name: "Classic",
    description: "Timeless centered header with serif typography.",
  },
  {
    id: "modern",
    name: "Modern",
    description: "Bold accent header band with clean section headings.",
  },
  {
    id: "minimal",
    name: "Minimal",
    description: "Airy, understated layout with generous spacing.",
  },
  {
    id: "compact",
    name: "Compact (ATS)",
    description: "Dense single-column layout optimized for ATS parsing.",
  },
];

export const RESUME_TEMPLATE_IDS = RESUME_TEMPLATES.map((t) => t.id);

const DEFAULT_TEMPLATE = "classic";

// ---------------------------------------------------------------------------
// Text / date helpers
// ---------------------------------------------------------------------------

const stripHtml = (value) =>
  String(value ?? "")
    .replace(/<\s*br\s*\/?>/gi, " ")
    .replace(/<\s*\/\s*(p|div|li|h[1-6])\s*>/gi, " ")
    .replace(/<\s*li[^>]*>/gi, "• ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) =>
      String.fromCodePoint(parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_, num) => String.fromCodePoint(Number(num)));

const clean = (value) =>
  stripHtml(typeof value === "number" ? String(value) : value)
    .replace(/\s+/g, " ")
    .trim();

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

/**
 * Parse the loose date strings the portfolio mapper produces
 * ("17/3/2025", "3/7/2022", ISO strings, "2019") without timezone surprises.
 */
const parseLooseDate = (raw) => {
  const s = clean(raw);
  if (!s) return null;
  if (/^present$/i.test(s)) return "Present";

  // Year only (education passing years)
  if (/^\d{4}$/.test(s)) return s;

  // d/m/Y or m/d/Y (Indian/UK formatting is what toLocaleDateString emits here)
  const slash = /^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})$/.exec(s);
  if (slash) {
    let a = Number(slash[1]);
    let b = Number(slash[2]);
    let y = Number(slash[3]);
    if (y < 100) y += 2000;
    // Prefer day-first when unambiguous; otherwise day-first as well since
    // the mapper runs on the server's en-GB/en-IN style locale.
    let day = a;
    let month = b;
    if (month > 12 && day <= 12) {
      day = b;
      month = a;
    }
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${MONTHS[month - 1]} ${y}`;
    }
  }

  const parsed = new Date(s);
  if (!Number.isNaN(parsed.getTime())) {
    return `${MONTHS[parsed.getMonth()]} ${parsed.getFullYear()}`;
  }
  return s;
};

const formatDateRange = (raw) => {
  const s = clean(raw);
  if (!s) return "";
  const parts = s
    .split(/\s*[-–—]\s*/)
    .map(parseLooseDate)
    .filter(Boolean);
  return parts.join(" – ");
};

const isHttpUrl = (value) => /^https?:\/\//i.test(clean(value));

const prettyUrl = (value) =>
  clean(value).replace(/^https?:\/\/(www\.)?/i, "").replace(/\/+$/, "");

// ---------------------------------------------------------------------------
// Resume model from the portfolio API payload
// ---------------------------------------------------------------------------

export const buildResumeData = (portfolio = {}) => {
  const contactData = portfolio.contactData || {};
  const resumeData = portfolio.resumeData || {};
  const aboutData = portfolio.aboutData || {};

  const name =
    clean(contactData.fName) ||
    clean(portfolio.projectNavbarData?.projectName) ||
    "Profile";
  const role = clean(contactData.role);
  const summary = clean(
    aboutData.description || aboutData["sub-description"] || "",
  );

  // Contacts: dedupe by value so phone/WhatsApp copies collapse into one.
  const contacts = [];
  const seenValues = new Set();
  const pushContact = (label, value, url, text) => {
    const v = clean(value);
    if (!v) return;
    const key = v.toLowerCase();
    if (seenValues.has(key)) return;
    seenValues.add(key);
    contacts.push({ label, value: v, url: url || "", text: text || v });
  };

  for (const item of contactData.contact || []) {
    const label = clean(item?.title);
    const value = clean(item?.displayName);
    if (!value) continue;
    if (/^email$/i.test(label)) {
      pushContact("Email", value, `mailto:${value}`, value);
    } else if (/^address$/i.test(label)) {
      pushContact("Address", value, "", value);
    } else if (/^whatsapp$/i.test(label)) {
      // Skip — the same number is already listed under "Contact".
      pushContact("Phone", value, `tel:${value}`, value);
    } else {
      pushContact(label || "Phone", value, item?.link || "", value);
    }
  }

  for (const social of portfolio.socialLinks || []) {
    const link = clean(social?.link);
    if (!isHttpUrl(link)) continue;
    const label =
      clean(social?.name).charAt(0).toUpperCase() +
      clean(social?.name).slice(1);
    pushContact(label || "Link", link, link, `${label}: ${prettyUrl(link)}`);
  }

  const experience = (resumeData.experienceData?.experienceItems || [])
    .map((item) => ({
      role: clean(item?.jobRole),
      company: clean(item?.org_title),
      location: clean(item?.location),
      period: formatDateRange(item?.date),
      description: clean(item?.roleDescription),
      responsibilities: (item?.responsibilities || []).map(clean).filter(Boolean),
      technologies: (item?.technologiesUsed || []).map(clean).filter(Boolean),
    }))
    .filter((item) => item.role || item.company);

  const projects = (resumeData.projectData?.projects || [])
    .map((item) => {
      const detail = item?.projectDetail || {};
      const techRaw = Array.isArray(detail.technologiesUsed)
        ? detail.technologiesUsed
        : Object.values(detail.technologiesUsed || {});
      return {
        name: clean(item?.name || item?.projectHeading),
        role: clean(item?.projectRole),
        org: clean(item?.projectOrg),
        period: formatDateRange(item?.date),
        link: isHttpUrl(item?.projectLink) ? clean(item?.projectLink) : "",
        description: clean(detail.description),
        outcome: clean(detail.outcome),
        technologies: techRaw
          .map((t) => clean(typeof t === "string" ? t : t?.name || t))
          .filter(Boolean),
      };
    })
    .filter((item) => item.name);

  const skillItems = (resumeData.skillsData?.skillItems || [])
    .map((item) => ({
      name: clean(item?.name),
      category: clean(item?.category),
      level: clean(item?.level),
    }))
    .filter((item) => item.name);
  const hasSkillCategories = skillItems.some((s) => s.category);
  const skillGroups = [];
  if (hasSkillCategories) {
    const byCategory = new Map();
    for (const s of skillItems) {
      const key = s.category || "Other";
      if (!byCategory.has(key)) byCategory.set(key, []);
      byCategory.get(key).push(s.name);
    }
    for (const [category, names] of byCategory) {
      skillGroups.push({ category, items: names.join(", ") });
    }
  } else if (skillItems.length) {
    skillGroups.push({
      category: "",
      items: skillItems.map((s) => s.name).join(", "),
    });
  }

  const education = (resumeData.educationData?.educationItems || [])
    .map((item) => ({
      degree: clean(item?.title),
      institution: clean(item?.institution),
      location: clean(item?.location),
      year: parseLooseDate(item?.date) || clean(item?.date),
      specialization: clean(item?.details),
      grade: clean(item?.percentage),
    }))
    .filter((item) => item.degree || item.institution);

  const certifications = (
    resumeData.certificationData?.certificationItems || []
  )
    .map((item) => {
      const issued = parseLooseDate(item?.issueDate);
      const expires = parseLooseDate(item?.expiryDate);
      const dateBits = [];
      if (issued && issued !== "Present") dateBits.push(`Issued ${issued}`);
      if (expires && expires !== "Present") dateBits.push(`Expires ${expires}`);
      return {
        name: clean(item?.name),
        issuer: clean(item?.issuer),
        date: dateBits.join(" · "),
        credentialId: clean(item?.credentialId),
        credentialUrl: isHttpUrl(item?.credentialUrl)
          ? clean(item?.credentialUrl)
          : "",
        description: clean(item?.description),
      };
    })
    .filter((item) => item.name);

  return {
    name,
    role,
    summary,
    contacts,
    experience,
    projects,
    skills: skillGroups,
    education,
    certifications,
  };
};

// ---------------------------------------------------------------------------
// PDF layout helpers
// ---------------------------------------------------------------------------

const TEMPLATE_THEMES = {
  classic: {
    font: "Times-Roman",
    bold: "Times-Bold",
    italic: "Times-Italic",
    nameSize: 24,
    roleSize: 11.5,
    bodySize: 10,
    smallSize: 8.8,
    sectionSize: 11.5,
    color: "#111827",
    muted: "#4b5563",
    accent: "#111827",
    marginX: 56,
    marginTop: 48,
    marginBottom: 48,
    headerStyle: "classic",
    sectionStyle: "classic",
    entryGap: 9,
    sectionGap: 13,
    lineGap: 1.4,
  },
  modern: {
    font: "Helvetica",
    bold: "Helvetica-Bold",
    italic: "Helvetica-Oblique",
    nameSize: 26,
    roleSize: 12,
    bodySize: 9.8,
    smallSize: 8.6,
    sectionSize: 10.6,
    color: "#1f2937",
    muted: "#5b6573",
    accent: "#0f7a5f",
    bandColor: "#0f4c40",
    marginX: 48,
    marginTop: 42,
    marginBottom: 46,
    headerStyle: "modern",
    sectionStyle: "modern",
    entryGap: 9,
    sectionGap: 14,
    lineGap: 1.6,
  },
  minimal: {
    font: "Helvetica",
    bold: "Helvetica-Bold",
    italic: "Helvetica-Oblique",
    nameSize: 23,
    roleSize: 10.5,
    bodySize: 9.6,
    smallSize: 8.4,
    sectionSize: 9.4,
    color: "#111827",
    muted: "#6b7280",
    accent: "#111827",
    marginX: 58,
    marginTop: 54,
    marginBottom: 50,
    headerStyle: "minimal",
    sectionStyle: "minimal",
    entryGap: 11,
    sectionGap: 18,
    lineGap: 2,
  },
  compact: {
    font: "Helvetica",
    bold: "Helvetica-Bold",
    italic: "Helvetica-Oblique",
    nameSize: 18,
    roleSize: 11,
    bodySize: 9.2,
    smallSize: 8.4,
    sectionSize: 10,
    color: "#000000",
    muted: "#333333",
    accent: "#000000",
    marginX: 42,
    marginTop: 36,
    marginBottom: 36,
    headerStyle: "compact",
    sectionStyle: "compact",
    entryGap: 5,
    sectionGap: 9,
    lineGap: 1,
  },
};

const createCtx = (doc, theme) => {
  const pageW = doc.page.width;
  const pageH = doc.page.height;
  const ctx = {
    doc,
    theme,
    pageW,
    pageH,
    x: theme.marginX,
    width: pageW - theme.marginX * 2,
    y: theme.marginTop,
    contentBottom() {
      return this.pageH - theme.marginBottom;
    },
    newPage() {
      doc.addPage();
      this.y = theme.marginTop;
    },
    ensure(needed) {
      if (this.y + needed > this.contentBottom()) this.newPage();
    },
  };
  return ctx;
};

const textHeight = (doc, text, width, options = {}) =>
  doc.heightOfString(text, { width, ...options });

const drawText = (
  ctx,
  text,
  x,
  y,
  {
    width,
    font = ctx.theme.font,
    size = ctx.theme.bodySize,
    color = ctx.theme.color,
    align = "left",
    lineGap = ctx.theme.lineGap,
    characterSpacing = 0,
    link,
    underline = false,
  } = {},
) => {
  const { doc } = ctx;
  doc
    .font(font)
    .fontSize(size)
    .fillColor(color)
    .text(text, x, y, {
      width,
      align,
      lineGap,
      characterSpacing,
      link,
      underline,
    });
};

// Draw a line (experience role / project name) with a right-aligned date.
const drawEntryRow = (
  ctx,
  left,
  right,
  { font, size = ctx.theme.bodySize + 0.6, rightColor = ctx.theme.muted } = {},
) => {
  const { theme, doc } = ctx;
  const rightW = right ? Math.min(150, ctx.width * 0.4) : 0;
  const gap = right ? 12 : 0;
  const leftW = ctx.width - rightW - gap;

  doc.font(font || theme.bold).fontSize(size);
  const leftH = textHeight(doc, left, leftW, { lineGap: theme.lineGap });
  let rightH = 0;
  if (right) {
    doc.font(theme.font).fontSize(theme.smallSize);
    rightH = textHeight(doc, right, rightW, {
      align: "right",
      lineGap: theme.lineGap,
    });
  }
  const rowH = Math.max(leftH, rightH);
  ctx.ensure(rowH);

  drawText(ctx, left, ctx.x, ctx.y, {
    width: leftW,
    font: font || theme.bold,
    size,
    color: theme.color,
  });
  if (right) {
    drawText(ctx, right, ctx.x + ctx.width - rightW, ctx.y, {
      width: rightW,
      color: rightColor,
      size: theme.smallSize,
      align: "right",
    });
  }
  ctx.y += rowH;
};

const drawParagraph = (
  ctx,
  text,
  {
    font = ctx.theme.font,
    size = ctx.theme.bodySize,
    color = ctx.theme.color,
    indent = 0,
    width = ctx.width - indent,
    lineGap = ctx.theme.lineGap,
  } = {},
) => {
  if (!text) return;
  const { doc } = ctx;
  doc.font(font).fontSize(size);
  const h = textHeight(doc, text, width, { lineGap });
  ctx.ensure(h);
  drawText(ctx, text, ctx.x + indent, ctx.y, {
    width,
    font,
    size,
    color,
    lineGap,
  });
  ctx.y += h;
};

// Bullet / plain-item list; compact and ATS templates use a simple dash-free
// hanging list for maximum parser friendliness.
const drawList = (ctx, items, { font, size, color } = {}) => {
  const { theme } = ctx;
  for (const item of items) {
    const bullet = theme.headerStyle === "compact" ? "•" : "•";
    const indent = theme.headerStyle === "compact" ? 8 : 12;
    const bulletW = 9;
    const textW = ctx.width - indent;
    ctx.doc.font(font || theme.font).fontSize(size || theme.bodySize);
    const h = textHeight(ctx.doc, item, textW - bulletW, {
      lineGap: theme.lineGap,
    });
    ctx.ensure(h);
    drawText(ctx, bullet, ctx.x + indent, ctx.y, {
      width: bulletW,
      font: font || theme.font,
      size: size || theme.bodySize,
      color: color || theme.color,
      lineGap: theme.lineGap,
    });
    drawText(ctx, item, ctx.x + indent + bulletW, ctx.y, {
      width: textW - bulletW,
      font: font || theme.font,
      size: size || theme.bodySize,
      color: color || theme.color,
      lineGap: theme.lineGap,
    });
    ctx.y += h + (theme.headerStyle === "compact" ? 1 : 2.2);
  }
};

const drawRule = (ctx, { color = ctx.theme.muted, width = 0.6, y = null } = {}) => {
  const yy = y ?? ctx.y;
  ctx.doc
    .moveTo(ctx.x, yy)
    .lineTo(ctx.x + ctx.width, yy)
    .lineWidth(width)
    .strokeColor(color)
    .stroke();
};

const drawSectionTitle = (ctx, title) => {
  const { theme, doc } = ctx;
  const label = title.toUpperCase();
  const style = theme.sectionStyle;

  if (style === "modern") {
    ctx.ensure(theme.sectionSize + 14);
    ctx.y += 2;
    // Accent square + bold accent heading + hairline
    doc.rect(ctx.x, ctx.y + 1.5, 7, 7).fill(theme.accent);
    drawText(ctx, label, ctx.x + 12, ctx.y, {
      width: ctx.width - 12,
      font: theme.bold,
      size: theme.sectionSize,
      color: theme.accent,
      characterSpacing: 0.9,
      lineGap: 0,
    });
    ctx.y += theme.sectionSize + 5;
    drawRule(ctx, { color: "#d7e2de", width: 0.7 });
    ctx.y += 6;
    return;
  }

  if (style === "minimal") {
    ctx.ensure(theme.sectionSize + 12);
    ctx.y += 3;
    drawText(ctx, label, ctx.x, ctx.y, {
      width: ctx.width,
      font: theme.bold,
      size: theme.sectionSize,
      color: theme.muted,
      characterSpacing: 1.4,
      lineGap: 0,
    });
    ctx.y += theme.sectionSize + 4;
    drawRule(ctx, { color: "#d1d5db", width: 0.5 });
    ctx.y += 7;
    return;
  }

  if (style === "compact") {
    ctx.ensure(theme.sectionSize + 8);
    drawText(ctx, label, ctx.x, ctx.y, {
      width: ctx.width,
      font: theme.bold,
      size: theme.sectionSize,
      color: theme.color,
      lineGap: 0,
    });
    ctx.y += theme.sectionSize + 2.5;
    drawRule(ctx, { color: "#000000", width: 0.8 });
    ctx.y += 4.5;
    return;
  }

  // classic
  ctx.ensure(theme.sectionSize + 10);
  drawText(ctx, label, ctx.x, ctx.y, {
    width: ctx.width,
    font: theme.bold,
    size: theme.sectionSize,
    color: theme.color,
    characterSpacing: 0.8,
    lineGap: 0,
  });
  ctx.y += theme.sectionSize + 2.5;
  drawRule(ctx, { color: theme.color, width: 0.7 });
  ctx.y += 6;
};

const drawFooter = (ctx, name) => {
  const { doc, theme } = ctx;
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    const y = doc.page.height - Math.max(18, theme.marginBottom / 2);
    doc.font(theme.font).fontSize(7.5).fillColor(theme.muted);
    doc.text(
      `${name}  •  Page ${i + 1} of ${range.count}`,
      theme.marginX,
      y,
      {
        width: doc.page.width - theme.marginX * 2,
        align: "center",
        lineBreak: false,
      },
    );
  }
};

// ---------------------------------------------------------------------------
// Header styles
// ---------------------------------------------------------------------------

const drawHeader = (ctx, data) => {
  const { theme, doc } = ctx;
  const contactLine = data.contacts.map((c) => c.text).join("  •  ");

  if (theme.headerStyle === "modern") {
    // Full-width dark band; compute height dynamically from wrapped text.
    const padX = theme.marginX;
    const innerW = ctx.pageW - padX * 2;
    const padTop = 26;
    const padBottom = 20;

    doc.font(theme.bold).fontSize(theme.nameSize);
    const nameH = textHeight(doc, data.name, innerW, { lineGap: 0 });
    let roleH = 0;
    if (data.role) {
      doc.font(theme.font).fontSize(theme.roleSize);
      roleH = textHeight(doc, data.role, innerW, { lineGap: 0 });
    }
    let contactH = 0;
    if (contactLine) {
      doc.font(theme.font).fontSize(theme.smallSize);
      contactH = textHeight(doc, contactLine, innerW, { lineGap: 1.2 });
    }
    const bandH =
      padTop +
      nameH +
      (roleH ? 3 + roleH : 0) +
      (contactH ? 8 + contactH : 0) +
      padBottom;

    doc.rect(0, 0, ctx.pageW, bandH).fill(theme.bandColor);

    let y = padTop;
    drawText(ctx, data.name, padX, y, {
      width: innerW,
      font: theme.bold,
      size: theme.nameSize,
      color: "#ffffff",
      lineGap: 0,
    });
    y += nameH;
    if (roleH) {
      y += 3;
      drawText(ctx, data.role, padX, y, {
        width: innerW,
        font: theme.font,
        size: theme.roleSize,
        color: "#d7efe8",
        lineGap: 0,
      });
      y += roleH;
    }
    if (contactH) {
      y += 8;
      drawText(ctx, contactLine, padX, y, {
        width: innerW,
        font: theme.font,
        size: theme.smallSize,
        color: "#eef7f4",
        lineGap: 1.2,
      });
      y += contactH;
    }
    ctx.y = bandH + 18;
    return;
  }

  if (theme.headerStyle === "minimal") {
    ctx.ensure(theme.nameSize + 12);
    drawText(ctx, data.name, ctx.x, ctx.y, {
      width: ctx.width,
      font: theme.bold,
      size: theme.nameSize,
      color: theme.color,
      lineGap: 0,
    });
    ctx.y += textHeight(doc, data.name, ctx.width, { lineGap: 0 });
    if (data.role) {
      ctx.y += 3;
      drawText(ctx, data.role, ctx.x, ctx.y, {
        width: ctx.width,
        font: theme.font,
        size: theme.roleSize,
        color: theme.muted,
        characterSpacing: 0.4,
        lineGap: 0,
      });
      ctx.y += textHeight(doc, data.role, ctx.width, {
        lineGap: 0,
        characterSpacing: 0.4,
      });
    }
    if (contactLine) {
      ctx.y += 9;
      doc.font(theme.font).fontSize(theme.smallSize);
      const h = textHeight(doc, contactLine, ctx.width, { lineGap: 1.4 });
      drawText(ctx, contactLine, ctx.x, ctx.y, {
        width: ctx.width,
        font: theme.font,
        size: theme.smallSize,
        color: theme.muted,
        lineGap: 1.4,
      });
      ctx.y += h;
    }
    ctx.y += 12;
    drawRule(ctx, { color: theme.color, width: 0.8 });
    ctx.y += 16;
    return;
  }

  if (theme.headerStyle === "compact") {
    drawText(ctx, data.name, ctx.x, ctx.y, {
      width: ctx.width,
      font: theme.bold,
      size: theme.nameSize,
      color: theme.color,
      lineGap: 0,
    });
    ctx.y += textHeight(doc, data.name, ctx.width, { lineGap: 0 });
    if (data.role) {
      ctx.y += 1;
      drawText(ctx, data.role, ctx.x, ctx.y, {
        width: ctx.width,
        font: theme.font,
        size: theme.roleSize,
        color: theme.color,
        lineGap: 0,
      });
      ctx.y += textHeight(doc, data.role, ctx.width, { lineGap: 0 });
    }
    if (contactLine) {
      ctx.y += 3;
      doc.font(theme.font).fontSize(theme.smallSize);
      const h = textHeight(doc, contactLine, ctx.width, { lineGap: 1 });
      drawText(ctx, contactLine, ctx.x, ctx.y, {
        width: ctx.width,
        font: theme.font,
        size: theme.smallSize,
        color: theme.muted,
        lineGap: 1,
      });
      ctx.y += h;
    }
    ctx.y += 6;
    drawRule(ctx, { color: "#000000", width: 1 });
    ctx.y += 9;
    return;
  }

  // classic: centered serif header with double rule
  doc.font(theme.bold).fontSize(theme.nameSize);
  const nameH = textHeight(doc, data.name, ctx.width, {
    align: "center",
    lineGap: 0,
  });
  let roleH = 0;
  if (data.role) {
    doc.font(theme.italic).fontSize(theme.roleSize);
    roleH = textHeight(doc, data.role, ctx.width, {
      align: "center",
      lineGap: 0,
    });
  }
  let contactH = 0;
  if (contactLine) {
    doc.font(theme.font).fontSize(theme.smallSize);
    contactH = textHeight(doc, contactLine, ctx.width, {
      align: "center",
      lineGap: 1.4,
    });
  }

  drawText(ctx, data.name, ctx.x, ctx.y, {
    width: ctx.width,
    font: theme.bold,
    size: theme.nameSize,
    color: theme.color,
    align: "center",
    lineGap: 0,
  });
  ctx.y += nameH;
  if (data.role) {
    ctx.y += 3;
    drawText(ctx, data.role, ctx.x, ctx.y, {
      width: ctx.width,
      font: theme.italic,
      size: theme.roleSize,
      color: theme.muted,
      align: "center",
      lineGap: 0,
    });
    ctx.y += roleH;
  }
  if (contactLine) {
    ctx.y += 8;
    drawText(ctx, contactLine, ctx.x, ctx.y, {
      width: ctx.width,
      font: theme.font,
      size: theme.smallSize,
      color: theme.muted,
      align: "center",
      lineGap: 1.4,
    });
    ctx.y += contactH;
  }
  ctx.y += 10;
  drawRule(ctx, { color: theme.color, width: 1 });
  ctx.y += 2.5;
  drawRule(ctx, { color: theme.color, width: 0.4 });
  ctx.y += 14;
};

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

const drawSummary = (ctx, data) => {
  if (!data.summary) return;
  drawSectionTitle(ctx, "Summary");
  drawParagraph(ctx, data.summary);
  ctx.y += ctx.theme.sectionGap;
};

const drawExperience = (ctx, data) => {
  if (!data.experience.length) return;
  const { theme } = ctx;
  drawSectionTitle(ctx, "Experience");
  data.experience.forEach((item, index) => {
    ctx.ensure(52);
    drawEntryRow(ctx, item.role || item.company, item.period);

    const orgBits = [item.company, item.location].filter(Boolean);
    if (orgBits.length) {
      const orgLine = orgBits.join("  ·  ");
      ctx.doc.font(theme.italic).fontSize(theme.bodySize);
      const h = textHeight(ctx.doc, orgLine, ctx.width, {
        lineGap: theme.lineGap,
      });
      ctx.ensure(h);
      drawText(ctx, orgLine, ctx.x, ctx.y, {
        width: ctx.width,
        font: theme.italic,
        size: theme.bodySize,
        color: theme.headerStyle === "modern" ? theme.accent : theme.muted,
        lineGap: theme.lineGap,
      });
      ctx.y += h;
    }

    ctx.y += 2;
    if (item.description) {
      drawParagraph(ctx, item.description);
      ctx.y += 1;
    }
    if (item.responsibilities.length) {
      ctx.y += 1;
      drawList(ctx, item.responsibilities);
    }
    if (item.technologies.length) {
      ctx.y += 0.5;
      drawParagraph(ctx, `Technologies: ${item.technologies.join(", ")}`, {
        size: theme.bodySize - 0.6,
        color: theme.muted,
      });
    }
    if (index < data.experience.length - 1) ctx.y += theme.entryGap;
  });
  ctx.y += theme.sectionGap;
};

const drawProjects = (ctx, data) => {
  if (!data.projects.length) return;
  const { theme } = ctx;
  drawSectionTitle(ctx, "Projects");
  data.projects.forEach((item, index) => {
    ctx.ensure(58);
    drawEntryRow(ctx, item.name, item.period);

    const meta = [item.role, item.org].filter(Boolean).join("  @  ");
    if (meta && meta.toLowerCase() !== "personal") {
      ctx.doc.font(theme.italic).fontSize(theme.bodySize);
      const h = textHeight(ctx.doc, meta, ctx.width, {
        lineGap: theme.lineGap,
      });
      ctx.ensure(h);
      drawText(ctx, meta, ctx.x, ctx.y, {
        width: ctx.width,
        font: theme.italic,
        size: theme.bodySize,
        color: theme.headerStyle === "modern" ? theme.accent : theme.muted,
        lineGap: theme.lineGap,
      });
      ctx.y += h;
    }

    ctx.y += 2;
    if (item.description) {
      drawParagraph(ctx, item.description);
      ctx.y += 1;
    }
    if (item.outcome) {
      drawParagraph(ctx, `Outcome: ${item.outcome}`, {
        color: theme.muted,
      });
    }
    if (item.technologies.length) {
      drawParagraph(ctx, `Technologies: ${item.technologies.join(", ")}`, {
        size: theme.bodySize - 0.6,
        color: theme.muted,
      });
    }
    if (item.link) {
      const label = `Link: ${prettyUrl(item.link)}`;
      ctx.doc.font(theme.font).fontSize(theme.bodySize - 0.6);
      const h = textHeight(ctx.doc, label, ctx.width, {
        lineGap: theme.lineGap,
      });
      ctx.ensure(h);
      drawText(ctx, label, ctx.x, ctx.y, {
        width: ctx.width,
        size: theme.bodySize - 0.6,
        color: theme.headerStyle === "modern" ? theme.accent : theme.muted,
        link: item.link,
        underline: theme.headerStyle !== "compact",
      });
      ctx.y += h;
    }
    if (index < data.projects.length - 1) ctx.y += theme.entryGap;
  });
  ctx.y += theme.sectionGap;
};

const drawSkills = (ctx, data) => {
  if (!data.skills.length) return;
  const { theme } = ctx;
  drawSectionTitle(ctx, "Skills");
  if (ctx.theme.headerStyle === "compact") {
    // Single flat line keeps ATS keyword parsing simple.
    const flat = data.skills.map((g) => g.items).join(", ");
    drawParagraph(ctx, flat, { size: theme.bodySize });
  } else {
    data.skills.forEach((group) => {
      if (group.category) {
        const label = `${group.category}: `;
        const { doc } = ctx;
        doc.font(theme.bold).fontSize(theme.bodySize);
        const labelW = doc.widthOfString(label);
        doc.font(theme.font).fontSize(theme.bodySize);
        const h = textHeight(
          doc,
          label + group.items,
          ctx.width,
          { lineGap: theme.lineGap },
        );
        ctx.ensure(h);
        drawText(ctx, label, ctx.x, ctx.y, {
          width: labelW + 2,
          font: theme.bold,
          size: theme.bodySize,
          color: theme.color,
        });
        drawText(ctx, group.items, ctx.x + labelW, ctx.y, {
          width: ctx.width - labelW,
          font: theme.font,
          size: theme.bodySize,
          color: theme.color,
        });
        // Re-draw the rest on wrapped lines if the combined text is taller
        // than one line; PDFKit wrapped within the narrower column above.
        ctx.y += h;
      } else {
        drawParagraph(ctx, group.items);
      }
      ctx.y += 2.5;
    });
  }
  ctx.y += theme.sectionGap - 2;
};

const drawEducation = (ctx, data) => {
  if (!data.education.length) return;
  const { theme } = ctx;
  drawSectionTitle(ctx, "Education");
  data.education.forEach((item, index) => {
    const right = [item.year, item.grade].filter(Boolean).join("  ·  ");
    drawEntryRow(ctx, item.degree || item.institution, right);
    const sub = [item.institution, item.location, item.specialization]
      .filter(Boolean)
      .join("  ·  ");
    if (sub) {
      ctx.doc.font(theme.italic).fontSize(theme.bodySize);
      const h = textHeight(ctx.doc, sub, ctx.width, {
        lineGap: theme.lineGap,
      });
      ctx.ensure(h);
      drawText(ctx, sub, ctx.x, ctx.y, {
        width: ctx.width,
        font: theme.italic,
        size: theme.bodySize,
        color: theme.muted,
        lineGap: theme.lineGap,
      });
      ctx.y += h;
    }
    if (index < data.education.length - 1) ctx.y += Math.max(4, theme.entryGap - 4);
  });
  ctx.y += theme.sectionGap;
};

const drawCertifications = (ctx, data) => {
  if (!data.certifications.length) return;
  const { theme } = ctx;
  drawSectionTitle(ctx, "Certifications");
  data.certifications.forEach((item, index) => {
    drawEntryRow(ctx, item.name, item.date);
    const sub = [item.issuer, item.credentialId ? `Credential ID: ${item.credentialId}` : ""]
      .filter(Boolean)
      .join("  ·  ");
    if (sub) {
      ctx.doc.font(theme.italic).fontSize(theme.bodySize);
      const h = textHeight(ctx.doc, sub, ctx.width, {
        lineGap: theme.lineGap,
      });
      ctx.ensure(h);
      drawText(ctx, sub, ctx.x, ctx.y, {
        width: ctx.width,
        font: theme.italic,
        size: theme.bodySize,
        color: theme.muted,
        lineGap: theme.lineGap,
      });
      ctx.y += h;
    }
    if (item.description) {
      ctx.y += 1;
      drawParagraph(ctx, item.description);
    }
    if (item.credentialUrl) {
      const label = `Verify: ${prettyUrl(item.credentialUrl)}`;
      ctx.doc.font(theme.font).fontSize(theme.bodySize - 0.6);
      const h = textHeight(ctx.doc, label, ctx.width, {
        lineGap: theme.lineGap,
      });
      ctx.ensure(h);
      drawText(ctx, label, ctx.x, ctx.y, {
        width: ctx.width,
        size: theme.bodySize - 0.6,
        color: theme.headerStyle === "modern" ? theme.accent : theme.muted,
        link: item.credentialUrl,
        underline: theme.headerStyle !== "compact",
      });
      ctx.y += h;
    }
    if (index < data.certifications.length - 1) ctx.y += Math.max(4, theme.entryGap - 4);
  });
  ctx.y += theme.sectionGap;
};

// ---------------------------------------------------------------------------
// Public renderers
// ---------------------------------------------------------------------------

export const normalizeTemplateId = (template) => {
  const id = clean(template).toLowerCase();
  if (id === "ats") return "compact";
  return RESUME_TEMPLATE_IDS.includes(id) ? id : DEFAULT_TEMPLATE;
};

/**
 * Render the resume model to a PDF buffer.
 * @param {ReturnType<typeof buildResumeData>} data
 * @param {string} [templateId]
 * @returns {Promise<Buffer>}
 */
export const renderResumePdf = (data, templateId = DEFAULT_TEMPLATE) => {
  const id = normalizeTemplateId(templateId);
  const theme = TEMPLATE_THEMES[id];

  const doc = new PDFDocument({
    size: "A4",
    margins: { top: 0, bottom: 0, left: 0, right: 0 },
    bufferPages: true,
    info: {
      Title: `${data.name} - Resume`,
      Author: data.name,
      Creator: "Profile Manager",
    },
  });

  const chunks = [];
  const finished = new Promise((resolve, reject) => {
    doc.on("data", (chunk) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });

  const ctx = createCtx(doc, theme);
  drawHeader(ctx, data);

  drawSummary(ctx, data);
  drawExperience(ctx, data);
  drawProjects(ctx, data);
  drawSkills(ctx, data);
  drawEducation(ctx, data);
  drawCertifications(ctx, data);

  drawFooter(ctx, data.name);
  doc.end();

  return finished;
};

/**
 * Build the PDF directly from the portfolio API payload.
 */
export const generateResumePdf = async (portfolio, templateId) => {
  const data = buildResumeData(portfolio);
  const pdf = await renderResumePdf(data, templateId);
  return { data, pdf, template: normalizeTemplateId(templateId) };
};

const sanitizeFileName = (value) =>
  clean(value)
    .replace(/[^a-zA-Z0-9._ -]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "") || "Resume";

export const buildResumeFileName = (name, templateId) => {
  const template = RESUME_TEMPLATES.find(
    (t) => t.id === normalizeTemplateId(templateId),
  );
  const title = template ? template.name.replace(/[()]/g, "").replace(/\s+/g, "-") : "Resume";
  return `${sanitizeFileName(name)}-${title}-Resume.pdf`;
};
