import { resolveUrl } from "../services/storageService.js";

/**
 * Convert a stored upload value into an absolute URL the portfolio can reach.
 * Local paths (e.g. "/uploads/portfolios/x.pdf") get the API host prefixed;
 * values already absolute (Cloudflare R2 URLs, Google avatars) pass through.
 */
const toAbsoluteUrl = (filePath) => resolveUrl(filePath);

const links = [
  { label: "About", url: "/about" },
  { label: "Education", url: "/education" },
  { label: "Experience", url: "/experience" },
  { label: "Projects", url: "/projects" },
  { label: "Skills", url: "/skills" },
  { label: "Contact", url: "/contact" },
];

/**
 * Pick the resume to expose on the portfolio: the one marked primary, falling
 * back to the most recent resume, then to the legacy single `resume` field.
 */
const getPrimaryResumePath = (user) => {
  const resumes = user.resumes || [];
  if (resumes.length > 0) {
    const primary = resumes.find((r) => r.isPrimary) || resumes[resumes.length - 1];
    return primary.filePath;
  }
  return user.resume || "";
};

/**
 * @param {object} user
 * @param {object} [privacy] the user's Setting.privacy; every show* flag
 *   defaults to true so users without settings see the full portfolio.
 */
const mapUserToPortfolio = (user, privacy = {}) => {
  if (!user) return null;
  const {
    showEmail = true,
    showPhone = true,
    showAddress = true,
    showResumeDownload = true,
    showCertifications = true,
  } = privacy;
  const name = user.personalDetails?.profileName || user.username || "";
  const resumePath = showResumeDownload ? getPrimaryResumePath(user) : "";
  const phones = showPhone ? user.contactDetails?.phones || [] : [];
  const addresses = showAddress ? user.contactDetails?.addresses || [] : [];
  const certifications = showCertifications
    ? [...(user.certifications || [])].sort(
        (a, b) => new Date(b.issueDate) - new Date(a.issueDate),
      )
    : [];
  const sortedExperience = [...(user.experience || [])].sort((a, b) => {
    const aTime = (a.isCurrentlyWorking ? new Date() : new Date(a.endDate ?? a.startDate)).getTime();
    const bTime = (b.isCurrentlyWorking ? new Date() : new Date(b.endDate ?? b.startDate)).getTime();
    return bTime - aTime; // descending — latest first
  });

  return {
    projectNavbarData: {
      projectName: name,
      projectOptionName: "",
      profileImage: toAbsoluteUrl(user.profileImage),
      projectNavLink: links,
    },

    contactData: {
      title: "Contact",
      sub_title:
        "Feel free to connect for opportunities, collaborations, or any further information.",
      fName: name,
      role: user.personalDetails?.jobRole || "Software Engineer",

      contact: [
        ...(showEmail
          ? [
              {
                title: "Email",
                displayName: user.email,
                link: `mailto:${user.email}?subject=${encodeURIComponent(`${name} : Contact Form Portfolio` || "Inquiry")}
          ?body=${encodeURIComponent("Hello " + name + ",\n\nI would like to connect with you regarding...")}`,
                icon: "fa fa-envelope",
              },
            ]
          : []),
        ...phones.map((p) => ({
          title: "Contact",
          displayName: p.number,
          link: `tel:${p.number}`,
          icon: "fa fa-mobile",
        })),
        ...phones.map((p) => ({
          title: "WhatsApp",
          displayName: p.number,
          link: `https://wa.me/${p.number}`,
          icon: "fa fa-brands fa-whatsapp",
        })),
        ...addresses.map((a) => ({
          title: "Address",
          displayName: `${a.city}, ${a.state}, ${a.country}`,
          link:
            "https://www.google.com/maps?q=" +
            encodeURIComponent(
              `${a.street}, ${a.city}, ${a.state}, ${a.country}`,
            ),
          icon: "fa fa-map-marker-alt",
        })),
      ],

      contactFormSection: {
        title: "Contact Me",
        image: "",
        sub_title:
          "Feel free to connect for opportunities, collaborations, or any further information.",
      },
    },

    aboutData: {
      title: name,
      description: user.personalDetails?.profileDescription || "",
    },

    resumeData: {
      resumeLink: toAbsoluteUrl(resumePath),
      downloadLink: toAbsoluteUrl(resumePath),
      downloadText: "Resume",
      downloadIcon: "fa fa-download",
      resumeName: `${user.username}-Resume`,
      resumeHeading: "Resume",

      educationData: {
        title: "Education",
        sub_title:
          "Knowledge, learning, and continuous improvement that build a strong foundation for future success.",
        educationItems:
          user.education?.map((edu) => ({
            title: edu.standard,
            institution: edu.institution,
            date: edu.passingYear?.toString(),
            location: edu.location || "",
            details: edu.specialization || "",
            percentage: edu.grade || "",
          })) || [],
      },

      projectData: {
        title: "Featured Projects",
        sub_title:
          "A showcase of meaningful work, creative ideas, and practical achievements delivered with passion.",
        projects:
          user.projects?.map((p) => ({
            projectImg: "",
            projectOrg: p.company || "Personal",
            projectLink: p.projectUrl || "#",
            name: p.title,
            projectHeading: p.title,
            projectRole:
              user.experience?.find((exp) => exp.companyName === p.company)
                ?.role || "",
            teamMembers: "1",
            githubRepo: p.githubRepo || "",
            projectDetail: {
              description: p.description,
              keyFeatures: [],
              technologiesUsed: p.technologies || [],
              challengesSolved: [],
              outcome: "",
            },
          })) || [],
      },

      experienceData: {
        title: "Professional Experience",
        sub_title:
          "A journey of growth, dedication, and valuable contributions across different roles and responsibilities.",
        experienceItems:
          sortedExperience?.map((exp) => ({
            jobRole: exp.role,
            org_title: exp.companyName,
            location: exp.location,
            orgLogo: "",
            org_link: "",
            date: `${exp.startDate?.toLocaleDateString()} - ${
              exp.isCurrentlyWorking
                ? "Present"
                : exp.endDate?.toLocaleDateString()
            }`,
            projectsHandled: exp.projects?.length || 0,
            roleDescription: exp.roleDescription || "",
            responsibilities: exp.responsibilities || [],
            technologiesUsed: exp.technologiesUsed || [],
          })) || [],
      },

      skillsData: {
        title: "Technical Expertise",
        sub_title:
          "Skills, tools, and capabilities developed through hands-on experience and continuous learning.",
        skillItems:
          user.skills?.map((s) => ({
            name: s.name,
            icon: `${s?.name?.toLowerCase()?.trim()}`,
            level: mapSkillLevel(s.level),
            category: s.category || "",
          })) || [],
      },

      certificationData: {
        title: "Certifications",
        sub_title:
          "Industry-recognised credentials that validate expertise and a commitment to continuous learning.",
        certificationItems: certifications.map((c) => ({
          name: c.name,
          issuer: c.issuingOrganization,
          issueDate: c.issueDate?.toLocaleDateString(),
          expiryDate: c.expirationDate?.toLocaleDateString() || "",
          credentialId: c.credentialId || "",
          credentialUrl: c.credentialUrl || "",
          description: c.description || "",
        })),
      },
    },

    footerData: {
      footerText: `Copyright © ${new Date().getFullYear()} ${user.username}. All rights reserved.`,
      footerLinks: links,
    },

    socialLinks:
      user.contactDetails?.socialLinks?.map((s) => ({
        name: s.platform,
        link: s.url,
        icon: `fab fa-${s.platform?.toLowerCase()?.trim()}`,
        color: "#000",
      })) || [],
  };
};

// Helper for skill level conversion
const mapSkillLevel = (level) => {
  switch (level) {
    case "BEGINNER":
      return "40";
    case "INTERMEDIATE":
      return "60";
    case "ADVANCED":
      return "80";
    case "EXPERT":
      return "95";
    default:
      return "50";
  }
};

export default mapUserToPortfolio;
