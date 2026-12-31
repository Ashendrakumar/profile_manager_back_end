import User from "../models/User.js";
import * as storage from "../services/storageService.js";
import { maybeSendCertificationExpiry } from "../services/notificationService.js";

// ==================== Helper Functions ====================

// Get full download URL. Passes through values that are already absolute
// (R2 URLs, Google avatars) and prefixes relative local paths with baseUrl.
const getDownloadUrl = (filePath) => {
  if (!filePath) return null;
  return storage.resolveUrl(filePath);
};

// Shape a resume subdocument for API responses with an absolute download URL.
const formatResume = (resume) => ({
  _id: resume._id,
  fileName: resume.fileName,
  filePath: resume.filePath,
  downloadUrl: getDownloadUrl(resume.filePath),
  isPrimary: resume.isPrimary,
  uploadedAt: resume.createdAt,
});

const normalizeCompanyName = (companyName) => {
  return typeof companyName === "string"
    ? companyName.trim().toLowerCase()
    : "";
};

const getProjectsByCompany = (projects = []) => {
  const map = new Map();

  for (const project of projects) {
    if (project.projectType !== "Professional") continue;

    const companyKey = normalizeCompanyName(project.company);
    if (!companyKey || !project._id || !project.title) continue;

    const projectLinks = map.get(companyKey) || [];
    projectLinks.push({
      projectId: project._id.toString(),
      title: project.title,
    });
    map.set(companyKey, projectLinks);
  }

  return map;
};

const getProjectLinksById = (projects = []) => {
  const map = new Map();
  for (const project of projects) {
    if (!project?._id || !project?.title) continue;
    map.set(project._id.toString(), {
      projectId: project._id.toString(),
      title: project.title,
    });
  }
  return map;
};

const normalizeIdList = (value) => {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const ids = [];
  for (const raw of value) {
    if (raw === null || raw === undefined) continue;
    const id = String(raw).trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
};

// Keep only ids that still belong to one of the member's projects.
const validateProjectIds = (ids, user) => {
  const validIds = new Set(
    (user.projects || []).map((project) => project._id.toString()),
  );
  return normalizeIdList(ids).filter((id) => validIds.has(id));
};

// Merge company-matched Professional projects with the member's manual links.
const buildExperienceProjectLinks = (exp, projectMap, projectLinksById) => {
  const merged = new Map();
  const companyKey = normalizeCompanyName(exp.companyName);
  if (companyKey) {
    for (const link of projectMap.get(companyKey) || []) {
      merged.set(link.projectId, link);
    }
  }
  const manualIds = normalizeIdList(exp.manualProjectIds);
  const validManualIds = [];
  for (const id of manualIds) {
    const project = projectLinksById.get(id);
    if (!project) continue;
    validManualIds.push(id);
    if (!merged.has(id)) merged.set(id, project);
  }
  return {
    links: Array.from(merged.values()),
    manualProjectIds: validManualIds,
  };
};

const syncExperienceProjectLinks = (user) => {
  if (!user?.experience || !user?.projects) return;

  const projectMap = getProjectsByCompany(user.projects);
  const projectLinksById = getProjectLinksById(user.projects);

  user.experience.forEach((exp) => {
    const { links, manualProjectIds } = buildExperienceProjectLinks(
      exp,
      projectMap,
      projectLinksById,
    );
    // Drop links to projects that were deleted while the experience existed.
    exp.manualProjectIds = manualProjectIds;
    exp.projects = links;
  });
};

// Project links supplied in a body are accepted as either `projectIds` or
// `manualProjectIds`. Computed fields (`projects`, `_id`) are never assignable.
const pickExperienceProjectIds = (body = {}) => {
  const raw =
    body.projectIds !== undefined ? body.projectIds : body.manualProjectIds;
  return raw === undefined ? undefined : normalizeIdList(raw);
};

const sanitizeExperienceBody = (body = {}) => {
  const {
    projectIds,
    manualProjectIds,
    projects,
    _id,
    ...rest
  } = body || {};
  return rest;
};

// The nine weighted completion sections (weights in calculateProfileCompletion
// total 100%). Order matches the labels added to `completedSections`.
const COMPLETION_SECTIONS = [
  { key: "personalDetails", label: "Personal Details" },
  { key: "contactDetails", label: "Contact Details" },
  { key: "education", label: "Education" },
  { key: "experience", label: "Experience" },
  { key: "projects", label: "Projects" },
  { key: "skills", label: "Skills" },
  { key: "portfolio", label: "Portfolio" },
  { key: "profileImage", label: "Profile Image" },
  { key: "resume", label: "Resume" },
];

const calculateProfileCompletion = (user) => {
  if (!user) return { percentage: 0, completedSections: [] };

  const weights = {
    personalDetails: 15,
    contactDetails: 15,
    education: 10,
    experience: 15,
    projects: 10,
    skills: 10,
    portfolio: 10,
    profileImage: 5,
    resume: 10,
  };

  const completedSections = [];
  let totalPercentage = 0;

  // Check Personal Details (15%)
  const personalDetailsComplete =
    user.personalDetails?.firstName &&
    user.personalDetails?.lastName &&
    user.personalDetails?.jobRole;
  if (personalDetailsComplete) {
    completedSections.push("Personal Details");
    totalPercentage += weights.personalDetails;
  }

  // Check Contact Details (15%)
  const contactDetailsComplete =
    user.email &&
    user.contactDetails?.phones?.length > 0 &&
    user.contactDetails?.addresses?.length > 0;
  if (contactDetailsComplete) {
    completedSections.push("Contact Details");
    totalPercentage += weights.contactDetails;
  }

  // Check Education (10%)
  if (user.education && user.education.length > 0) {
    completedSections.push("Education");
    totalPercentage += weights.education;
  }

  // Check Experience (15%)
  if (user.experience && user.experience.length > 0) {
    completedSections.push("Experience");
    totalPercentage += weights.experience;
  }

  // Check Projects (10%)
  if (user.projects && user.projects.length > 0) {
    completedSections.push("Projects");
    totalPercentage += weights.projects;
  }

  // Check Skills (10%)
  if (user.skills && user.skills.length > 0) {
    completedSections.push("Skills");
    totalPercentage += weights.skills;
  }

  // Check Portfolio (10%)
  const portfolioComplete = user.portfolio?.link && user.portfolio.link.trim();
  if (portfolioComplete) {
    completedSections.push("Portfolio");
    totalPercentage += weights.portfolio;
  }

  // Check Profile Image (5%)
  if (user.profileImage && user.profileImage.trim()) {
    completedSections.push("Profile Image");
    totalPercentage += weights.profileImage;
  }

  // Check Resume (10%)
  if (user.resumes?.length > 0 || (user.resume && user.resume.trim())) {
    completedSections.push("Resume");
    totalPercentage += weights.resume;
  }

  return {
    percentage: totalPercentage,
    completedSections,
    lastCalculatedAt: new Date(),
  };
};

// ==================== Personal Details ====================

// Get personal details
const getPersonalDetails = async (req, res) => {
  try {
    const userId = req.user.userId;
    const user = await User.findById(userId).select("personalDetails");

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    const personalDetails = {
      firstName: user.personalDetails?.firstName || "",
      lastName: user.personalDetails?.lastName || "",
      profileName: user.personalDetails?.profileName || "",
      jobRole: user.personalDetails?.jobRole || "",
      profileDescription: user.personalDetails?.profileDescription || "",
    };

    res.json({ personalDetails });
  } catch (err) {
    res.status(500).json({
      message: "Failed to fetch personal details",
      error: err.message,
    });
  }
};

// Save personal details
const savePersonalDetails = async (req, res) => {
  try {
    const userId = req.user.userId;
    const { firstName, lastName, profileName, jobRole, profileDescription } =
      req.body;

    const updateData = {};
    if (firstName !== undefined)
      updateData["personalDetails.firstName"] = firstName;
    if (lastName !== undefined)
      updateData["personalDetails.lastName"] = lastName;
    if (profileName !== undefined)
      updateData["personalDetails.profileName"] = profileName;
    if (jobRole !== undefined) updateData["personalDetails.jobRole"] = jobRole;
    if (profileDescription !== undefined)
      updateData["personalDetails.profileDescription"] = profileDescription;

    let user = await User.findByIdAndUpdate(
      userId,
      { $set: updateData },
      { new: true, runValidators: true },
    ).select(
      "personalDetails contactDetails email education experience projects skills portfolio profileImage resume resumes",
    );

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    // Recalculate profile completion
    const completion = calculateProfileCompletion(user);
    user.profileCompletion = {
      percentage: completion.percentage,
      completedSections: completion.completedSections,
      lastCalculatedAt: completion.lastCalculatedAt,
    };
    await user.save();

    res.json({
      message: "Personal details saved successfully",
      personalDetails: {
        firstName: user.personalDetails?.firstName || "",
        lastName: user.personalDetails?.lastName || "",
        profileName: user.personalDetails?.profileName || "",
        jobRole: user.personalDetails?.jobRole || "",
        profileDescription: user.personalDetails?.profileDescription || "",
      },
      profileCompletion: user.profileCompletion,
    });
  } catch (err) {
    res.status(400).json({
      message: "Failed to save personal details",
      error: err.message,
    });
  }
};

// ==================== Contact Details ====================

// Get contact details
const getContactDetails = async (req, res) => {
  try {
    const userId = req.user.userId;
    const user = await User.findById(userId).select(
      "email contactDetails resume resumes profileImage",
    );

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }
    const personContact = {
      email: user.email,
      resumes: (user.resumes || []).map(formatResume),

      profileImage: user.profileImage,
      profileImageUrl: getDownloadUrl(user.profileImage),
      ...(user.contactDetails?.toObject?.() || user.contactDetails || null),
    };
    res.json({ contactDetails: personContact });
  } catch (err) {
    res
      .status(500)
      .json({ message: "Failed to fetch contact details", error: err.message });
  }
};

// Update contact details
const updateContactDetails = async (req, res) => {
  try {
    const userId = req.user.userId;
    const { email, phones, addresses, socialLinks } = req.body;

    const updateData = {};
    if (email !== undefined) updateData["email"] = email;
    if (phones !== undefined) updateData["contactDetails.phones"] = phones;
    if (addresses !== undefined)
      updateData["contactDetails.addresses"] = addresses;
    if (socialLinks !== undefined)
      updateData["contactDetails.socialLinks"] = socialLinks;

    let user = await User.findByIdAndUpdate(
      userId,
      { $set: updateData },
      { new: true, runValidators: true },
    ).select(
      "contactDetails email personalDetails education experience projects skills portfolio profileImage resume resumes",
    );

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    // Recalculate profile completion
    const completion = calculateProfileCompletion(user);
    user.profileCompletion = {
      percentage: completion.percentage,
      completedSections: completion.completedSections,
      lastCalculatedAt: completion.lastCalculatedAt,
    };
    await user.save();

    res.json({
      message: "Contact details updated successfully",
      contactDetails: user.contactDetails,
      profileCompletion: user.profileCompletion,
    });
  } catch (err) {
    res.status(400).json({
      message: "Failed to update contact details",
      error: err.message,
    });
  }
};

// ==================== Education ====================

// Get all education entries
const getEducation = async (req, res) => {
  try {
    const userId = req.user.userId;
    const user = await User.findById(userId).select("education");

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    res.json({ education: user.education || [] });
  } catch (err) {
    res
      .status(500)
      .json({ message: "Failed to fetch education", error: err.message });
  }
};

// Add education entry
const addEducation = async (req, res) => {
  try {
    const userId = req.user.userId;
    const educationData = req.body;

    let user = await User.findById(userId).select(
      "education personalDetails contactDetails email experience projects skills portfolio profileImage resume resumes",
    );
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    user.education.push(educationData);

    // Recalculate profile completion
    const completion = calculateProfileCompletion(user);
    user.profileCompletion = {
      percentage: completion.percentage,
      completedSections: completion.completedSections,
      lastCalculatedAt: completion.lastCalculatedAt,
    };

    await user.save();

    const newEducation = user.education[user.education.length - 1];
    res.status(201).json({
      message: "Education added successfully",
      education: newEducation,
      profileCompletion: user.profileCompletion,
    });
  } catch (err) {
    res
      .status(400)
      .json({ message: "Failed to add education", error: err.message });
  }
};

// Update education entry
const updateEducation = async (req, res) => {
  try {
    const userId = req.user.userId;
    const { educationId } = req.params;
    const updateData = req.body;

    let user = await User.findOne({ _id: userId }).select(
      "education personalDetails contactDetails email experience projects skills portfolio profileImage resume resumes",
    );
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    const educationIndex = user.education.findIndex(
      (edu) => edu._id.toString() === educationId,
    );

    if (educationIndex === -1) {
      return res.status(404).json({ message: "Education entry not found" });
    }

    Object.assign(user.education[educationIndex], updateData);

    // Recalculate profile completion
    const completion = calculateProfileCompletion(user);
    user.profileCompletion = {
      percentage: completion.percentage,
      completedSections: completion.completedSections,
      lastCalculatedAt: completion.lastCalculatedAt,
    };

    await user.save();

    res.json({
      message: "Education updated successfully",
      education: user.education[educationIndex],
      profileCompletion: user.profileCompletion,
    });
  } catch (err) {
    res
      .status(400)
      .json({ message: "Failed to update education", error: err.message });
  }
};

// Delete education entry
const deleteEducation = async (req, res) => {
  try {
    const userId = req.user.userId;
    const { educationId } = req.params;

    let user = await User.findById(userId).select(
      "education personalDetails contactDetails email experience projects skills portfolio profileImage resume resumes",
    );

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    const educationIndex = user.education.findIndex(
      (edu) => edu._id.toString() === educationId,
    );

    if (educationIndex === -1) {
      return res.status(404).json({ message: "Education not found" });
    }

    user.education.splice(educationIndex, 1);

    // Recalculate profile completion
    const completion = calculateProfileCompletion(user);
    user.profileCompletion = {
      percentage: completion.percentage,
      completedSections: completion.completedSections,
      lastCalculatedAt: completion.lastCalculatedAt,
    };

    await user.save();

    res.json({
      message: "Education deleted successfully",
      profileCompletion: user.profileCompletion,
    });
  } catch (err) {
    res
      .status(400)
      .json({ message: "Failed to delete education", error: err.message });
  }
};

// ==================== Experience ====================

// Get all experience entries
const getExperience = async (req, res) => {
  try {
    const userId = req.user.userId;
    const user = await User.findById(userId).select("experience projects");

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    const projectMap = getProjectsByCompany(user.projects || []);
    const projectLinksById = getProjectLinksById(user.projects || []);
    const experienceWithProjects = (user.experience || []).map((exp) => {
      const { links, manualProjectIds } = buildExperienceProjectLinks(
        exp,
        projectMap,
        projectLinksById,
      );
      return {
        ...exp.toObject(),
        projects: links,
        manualProjectIds,
      };
    });

    res.json({ experience: experienceWithProjects });
  } catch (err) {
    res
      .status(500)
      .json({ message: "Failed to fetch experience", error: err.message });
  }
};

// Add experience entry
const addExperience = async (req, res) => {
  try {
    const userId = req.user.userId;
    const experienceData = sanitizeExperienceBody(req.body);
    const requestedProjectIds = pickExperienceProjectIds(req.body);

    let user = await User.findById(userId).select(
      "experience projects skills personalDetails contactDetails email education projects skills portfolio profileImage resume resumes",
    );
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    if (requestedProjectIds !== undefined) {
      experienceData.manualProjectIds = validateProjectIds(
        requestedProjectIds,
        user,
      );
    }

    user.experience.push(experienceData);
    syncExperienceProjectLinks(user);

    // Recalculate profile completion
    const completion = calculateProfileCompletion(user);
    user.profileCompletion = {
      percentage: completion.percentage,
      completedSections: completion.completedSections,
      lastCalculatedAt: completion.lastCalculatedAt,
    };

    await user.save();

    const newExperience = user.experience[user.experience.length - 1];
    res.status(201).json({
      message: "Experience added successfully",
      experience: newExperience,
    });
  } catch (err) {
    res
      .status(400)
      .json({ message: "Failed to add experience", error: err.message });
  }
};

// Update experience entry
const updateExperience = async (req, res) => {
  try {
    const userId = req.user.userId;
    const { experienceId } = req.params;
    const updateData = sanitizeExperienceBody(req.body);
    const requestedProjectIds = pickExperienceProjectIds(req.body);

    let user = await User.findOne({ _id: userId }).select(
      "experience projects skills personalDetails contactDetails email education portfolio profileImage resume resumes",
    );
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    const experienceIndex = user.experience.findIndex(
      (exp) => exp._id.toString() === experienceId,
    );

    if (experienceIndex === -1) {
      return res.status(404).json({ message: "Experience entry not found" });
    }

    const experience = user.experience[experienceIndex];
    Object.assign(experience, updateData);
    if (requestedProjectIds !== undefined) {
      experience.manualProjectIds = validateProjectIds(
        requestedProjectIds,
        user,
      );
    }
    syncExperienceProjectLinks(user);

    // Recalculate profile completion
    const completion = calculateProfileCompletion(user);
    user.profileCompletion = {
      percentage: completion.percentage,
      completedSections: completion.completedSections,
      lastCalculatedAt: completion.lastCalculatedAt,
    };

    await user.save();

    res.json({
      message: "Experience updated successfully",
      experience: user.experience[experienceIndex],
      profileCompletion: user.profileCompletion,
    });
  } catch (err) {
    res
      .status(400)
      .json({ message: "Failed to update experience", error: err.message });
  }
};

// Delete experience entry
const deleteExperience = async (req, res) => {
  try {
    const userId = req.user.userId;
    const { experienceId } = req.params;

    let user = await User.findById(userId).select(
      "experience projects skills personalDetails contactDetails email education portfolio profileImage resume resumes",
    );

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    const experienceIndex = user.experience.findIndex(
      (exp) => exp._id.toString() === experienceId,
    );

    if (experienceIndex === -1) {
      return res.status(404).json({ message: "Experience not found" });
    }

    user.experience.splice(experienceIndex, 1);

    // Recalculate profile completion
    const completion = calculateProfileCompletion(user);
    user.profileCompletion = {
      percentage: completion.percentage,
      completedSections: completion.completedSections,
      lastCalculatedAt: completion.lastCalculatedAt,
    };

    await user.save();

    res.json({
      message: "Experience deleted successfully",
      profileCompletion: user.profileCompletion,
    });
  } catch (err) {
    res
      .status(400)
      .json({ message: "Failed to delete experience", error: err.message });
  }
};

const getCompanies = async (req, res) => {
  try {
    const userId = req.user.userId;
    const user = await User.findById(userId).select("experience");

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }
    const companies = user.experience.map((exp) => {
      return {
        companyName: exp.companyName,
        id: exp._id,
      };
    });

    res.json({ companies: companies || [] });
  } catch (err) {
    res
      .status(500)
      .json({ message: "Failed to fetch experience", error: err.message });
  }
};
// ==================== Projects ====================

// Get all projects
const getProjects = async (req, res) => {
  try {
    const userId = req.user.userId;
    const user = await User.findById(userId).select("projects");

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    res.json({ projects: user.projects || [] });
  } catch (err) {
    res
      .status(500)
      .json({ message: "Failed to fetch projects", error: err.message });
  }
};

// Add project
const addProject = async (req, res) => {
  try {
    const userId = req.user.userId;
    const projectData = req.body;

    let user = await User.findById(userId).select(
      "projects experience skills personalDetails contactDetails email education portfolio profileImage resume resumes",
    );
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    user.projects.push(projectData);
    syncExperienceProjectLinks(user);

    // Recalculate profile completion
    const completion = calculateProfileCompletion(user);
    user.profileCompletion = {
      percentage: completion.percentage,
      completedSections: completion.completedSections,
      lastCalculatedAt: completion.lastCalculatedAt,
    };

    await user.save();

    const newProject = user.projects[user.projects.length - 1];
    res.status(201).json({
      message: "Project added successfully",
      project: newProject,
      profileCompletion: user.profileCompletion,
    });
  } catch (err) {
    res
      .status(400)
      .json({ message: "Failed to add project", error: err.message });
  }
};

// Update project
const updateProject = async (req, res) => {
  try {
    const userId = req.user.userId;
    const { projectId } = req.params;
    const updateData = req.body;

    let user = await User.findOne({ _id: userId }).select(
      "projects experience skills personalDetails contactDetails email education portfolio profileImage resume resumes",
    );
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    const projectIndex = user.projects.findIndex(
      (proj) => proj._id.toString() === projectId,
    );

    if (projectIndex === -1) {
      return res.status(404).json({ message: "Project not found" });
    }

    Object.assign(user.projects[projectIndex], updateData);
    syncExperienceProjectLinks(user);

    // Recalculate profile completion
    const completion = calculateProfileCompletion(user);
    user.profileCompletion = {
      percentage: completion.percentage,
      completedSections: completion.completedSections,
      lastCalculatedAt: completion.lastCalculatedAt,
    };

    await user.save();

    res.json({
      message: "Project updated successfully",
      project: user.projects[projectIndex],
      profileCompletion: user.profileCompletion,
    });
  } catch (err) {
    res
      .status(400)
      .json({ message: "Failed to update project", error: err.message });
  }
};

// Delete project
const deleteProject = async (req, res) => {
  try {
    const userId = req.user.userId;
    const { projectId } = req.params;

    let user = await User.findById(userId).select(
      "projects experience skills personalDetails contactDetails email education portfolio profileImage resume resumes",
    );
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    const projectIndex = user.projects.findIndex(
      (proj) => proj._id.toString() === projectId,
    );

    if (projectIndex === -1) {
      return res.status(404).json({ message: "Project not found" });
    }

    user.projects.splice(projectIndex, 1);
    syncExperienceProjectLinks(user);

    // Recalculate profile completion
    const completion = calculateProfileCompletion(user);
    user.profileCompletion = {
      percentage: completion.percentage,
      completedSections: completion.completedSections,
      lastCalculatedAt: completion.lastCalculatedAt,
    };

    await user.save();

    res.json({
      message: "Project deleted successfully",
      profileCompletion: user.profileCompletion,
    });
  } catch (err) {
    res
      .status(400)
      .json({ message: "Failed to delete project", error: err.message });
  }
};

// ==================== Skills ====================

// Get all skills
const getSkills = async (req, res) => {
  try {
    const userId = req.user.userId;
    const user = await User.findById(userId).select("skills");

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    res.json({ skills: user.skills || [] });
  } catch (err) {
    res
      .status(500)
      .json({ message: "Failed to fetch skills", error: err.message });
  }
};

// Add skill
const addSkill = async (req, res) => {
  try {
    const userId = req.user.userId;
    const skillData = req.body;

    let user = await User.findById(userId).select(
      "skills personalDetails contactDetails email education experience projects portfolio profileImage resume resumes",
    );
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    user.skills.push(skillData);

    // Recalculate profile completion
    const completion = calculateProfileCompletion(user);
    user.profileCompletion = {
      percentage: completion.percentage,
      completedSections: completion.completedSections,
      lastCalculatedAt: completion.lastCalculatedAt,
    };

    await user.save();

    const newSkill = user.skills[user.skills.length - 1];
    res.status(201).json({
      message: "Skill added successfully",
      skill: newSkill,
      profileCompletion: user.profileCompletion,
    });
  } catch (err) {
    res
      .status(400)
      .json({ message: "Failed to add skill", error: err.message });
  }
};

// Update skill
const updateSkill = async (req, res) => {
  try {
    const userId = req.user.userId;
    const { skillId } = req.params;
    const updateData = req.body;

    let user = await User.findOne({ _id: userId }).select(
      "skills personalDetails contactDetails email education experience projects portfolio profileImage resume resumes",
    );
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    const skillIndex = user.skills.findIndex(
      (skill) => skill._id.toString() === skillId,
    );

    if (skillIndex === -1) {
      return res.status(404).json({ message: "Skill not found" });
    }

    Object.assign(user.skills[skillIndex], updateData);

    // Recalculate profile completion
    const completion = calculateProfileCompletion(user);
    user.profileCompletion = {
      percentage: completion.percentage,
      completedSections: completion.completedSections,
      lastCalculatedAt: completion.lastCalculatedAt,
    };

    await user.save();

    res.json({
      message: "Skill updated successfully",
      skill: user.skills[skillIndex],
      profileCompletion: user.profileCompletion,
    });
  } catch (err) {
    res
      .status(400)
      .json({ message: "Failed to update skill", error: err.message });
  }
};

// Delete skill
const deleteSkill = async (req, res) => {
  try {
    const userId = req.user.userId;
    const { skillId } = req.params;

    let user = await User.findById(userId).select(
      "skills personalDetails contactDetails email education experience projects portfolio profileImage resume resumes",
    );

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    const skillIndex = user.skills.findIndex(
      (skill) => skill._id.toString() === skillId,
    );

    if (skillIndex === -1) {
      return res.status(404).json({ message: "Skill not found" });
    }

    user.skills.splice(skillIndex, 1);

    // Recalculate profile completion
    const completion = calculateProfileCompletion(user);
    user.profileCompletion = {
      percentage: completion.percentage,
      completedSections: completion.completedSections,
      lastCalculatedAt: completion.lastCalculatedAt,
    };

    await user.save();

    res.json({
      message: "Skill deleted successfully",
      profileCompletion: user.profileCompletion,
    });
  } catch (err) {
    res
      .status(400)
      .json({ message: "Failed to delete skill", error: err.message });
  }
};

// ==================== Skill suggestions ====================

// Canonical skill catalogue. Technologies/certifications are matched against
// these names and aliases to suggest a clean skill name, category and level.
const SKILL_CATALOG = [
  // Programming languages
  { name: "JavaScript", category: "Programming Languages", aliases: ["js", "es6", "ecmascript"], level: "INTERMEDIATE" },
  { name: "TypeScript", category: "Programming Languages", aliases: ["ts"], level: "INTERMEDIATE" },
  { name: "Python", category: "Programming Languages", aliases: ["py"], level: "INTERMEDIATE" },
  { name: "Java", category: "Programming Languages", aliases: [], level: "INTERMEDIATE" },
  { name: "C++", category: "Programming Languages", aliases: ["cpp"], level: "INTERMEDIATE" },
  { name: "C#", category: "Programming Languages", aliases: ["csharp", "c sharp"], level: "INTERMEDIATE" },
  { name: "Go", category: "Programming Languages", aliases: ["golang"], level: "INTERMEDIATE" },
  { name: "Rust", category: "Programming Languages", aliases: [], level: "INTERMEDIATE" },
  { name: "Ruby", category: "Programming Languages", aliases: [], level: "INTERMEDIATE" },
  { name: "PHP", category: "Programming Languages", aliases: [], level: "INTERMEDIATE" },
  { name: "Kotlin", category: "Programming Languages", aliases: [], level: "INTERMEDIATE" },
  { name: "Swift", category: "Programming Languages", aliases: [], level: "INTERMEDIATE" },
  { name: "SQL", category: "Databases", aliases: [], level: "INTERMEDIATE" },
  { name: "HTML", category: "Web Development", aliases: ["html5"], level: "INTERMEDIATE" },
  { name: "CSS", category: "Web Development", aliases: ["css3"], level: "INTERMEDIATE" },
  // Frameworks & libraries
  { name: "React", category: "Frameworks & Libraries", aliases: ["react.js", "reactjs"], level: "INTERMEDIATE" },
  { name: "React Native", category: "Frameworks & Libraries", aliases: ["react-native"], level: "INTERMEDIATE" },
  { name: "Next.js", category: "Frameworks & Libraries", aliases: ["nextjs", "next js"], level: "INTERMEDIATE" },
  { name: "Node.js", category: "Frameworks & Libraries", aliases: ["node", "nodejs", "node js"], level: "INTERMEDIATE" },
  { name: "Express", category: "Frameworks & Libraries", aliases: ["express.js", "expressjs"], level: "INTERMEDIATE" },
  { name: "Angular", category: "Frameworks & Libraries", aliases: ["angularjs"], level: "INTERMEDIATE" },
  { name: "Vue.js", category: "Frameworks & Libraries", aliases: ["vue", "vuejs", "vue js"], level: "INTERMEDIATE" },
  { name: "Django", category: "Frameworks & Libraries", aliases: [], level: "INTERMEDIATE" },
  { name: "Flask", category: "Frameworks & Libraries", aliases: [], level: "INTERMEDIATE" },
  { name: "Spring Boot", category: "Frameworks & Libraries", aliases: ["spring", "springboot"], level: "INTERMEDIATE" },
  { name: ".NET", category: "Frameworks & Libraries", aliases: ["dotnet", "asp.net"], level: "INTERMEDIATE" },
  { name: "Tailwind CSS", category: "Frameworks & Libraries", aliases: ["tailwind", "tailwindcss"], level: "INTERMEDIATE" },
  { name: "Redux", category: "Frameworks & Libraries", aliases: ["redux toolkit"], level: "INTERMEDIATE" },
  { name: "GraphQL", category: "Frameworks & Libraries", aliases: [], level: "INTERMEDIATE" },
  { name: "REST APIs", category: "Frameworks & Libraries", aliases: ["rest", "rest api", "restful", "restful api"], level: "INTERMEDIATE" },
  { name: "Bootstrap", category: "Frameworks & Libraries", aliases: [], level: "INTERMEDIATE" },
  // Databases & backend services
  { name: "MongoDB", category: "Databases", aliases: ["mongo"], level: "INTERMEDIATE" },
  { name: "PostgreSQL", category: "Databases", aliases: ["postgres"], level: "INTERMEDIATE" },
  { name: "MySQL", category: "Databases", aliases: ["my sql"], level: "INTERMEDIATE" },
  { name: "Redis", category: "Databases", aliases: [], level: "INTERMEDIATE" },
  { name: "Firebase", category: "Cloud & DevOps", aliases: [], level: "INTERMEDIATE" },
  { name: "Supabase", category: "Cloud & DevOps", aliases: [], level: "INTERMEDIATE" },
  // Cloud & DevOps
  { name: "AWS", category: "Cloud & DevOps", aliases: ["amazon web services"], level: "INTERMEDIATE" },
  { name: "Microsoft Azure", category: "Cloud & DevOps", aliases: ["azure"], level: "INTERMEDIATE" },
  { name: "Google Cloud Platform", category: "Cloud & DevOps", aliases: ["gcp", "google cloud"], level: "INTERMEDIATE" },
  { name: "Docker", category: "Cloud & DevOps", aliases: ["containerization"], level: "INTERMEDIATE" },
  { name: "Kubernetes", category: "Cloud & DevOps", aliases: ["k8s"], level: "INTERMEDIATE" },
  { name: "CI/CD", category: "Cloud & DevOps", aliases: ["cicd", "continuous integration", "jenkins", "github actions", "gitlab ci"], level: "INTERMEDIATE" },
  { name: "Terraform", category: "Cloud & DevOps", aliases: [], level: "INTERMEDIATE" },
  { name: "Nginx", category: "Cloud & DevOps", aliases: [], level: "INTERMEDIATE" },
  { name: "Cloud Architecture", category: "Cloud & DevOps", aliases: ["solutions architect", "cloud architect"], level: "ADVANCED" },
  // Tools
  { name: "Git", category: "Tools", aliases: ["github", "gitlab", "bitbucket"], level: "INTERMEDIATE" },
  { name: "Linux", category: "Tools", aliases: ["unix"], level: "INTERMEDIATE" },
  { name: "Jira", category: "Tools", aliases: [], level: "INTERMEDIATE" },
  { name: "Figma", category: "Design", aliases: [], level: "INTERMEDIATE" },
  { name: "UI/UX Design", category: "Design", aliases: ["ui/ux", "ui ux", "ui design", "ux design", "user experience"], level: "INTERMEDIATE" },
  // Data & AI
  { name: "Machine Learning", category: "Data & AI", aliases: ["ml"], level: "INTERMEDIATE" },
  { name: "Deep Learning", category: "Data & AI", aliases: [], level: "ADVANCED" },
  { name: "TensorFlow", category: "Data & AI", aliases: [], level: "INTERMEDIATE" },
  { name: "PyTorch", category: "Data & AI", aliases: [], level: "INTERMEDIATE" },
  { name: "Pandas", category: "Data & AI", aliases: [], level: "INTERMEDIATE" },
  { name: "Data Analysis", category: "Data & AI", aliases: ["data analytics", "data analysis"], level: "INTERMEDIATE" },
  { name: "Power BI", category: "Data & AI", aliases: ["powerbi"], level: "INTERMEDIATE" },
  { name: "Tableau", category: "Data & AI", aliases: [], level: "INTERMEDIATE" },
  // Security & process
  { name: "Cybersecurity", category: "Security", aliases: ["cyber security", "security+", "cissp", "ceh", "information security"], level: "INTERMEDIATE" },
  { name: "Agile / Scrum", category: "Soft Skills", aliases: ["agile", "scrum", "kanban"], level: "INTERMEDIATE" },
  { name: "Project Management", category: "Soft Skills", aliases: ["pmp", "prince2"], level: "INTERMEDIATE" },
  { name: "Communication", category: "Soft Skills", aliases: [], level: "INTERMEDIATE" },
  { name: "Leadership", category: "Soft Skills", aliases: [], level: "INTERMEDIATE" },
  { name: "Problem Solving", category: "Soft Skills", aliases: [], level: "INTERMEDIATE" },
];

const normalizeSkillKey = (value) =>
  String(value ?? "").trim().toLowerCase().replace(/\s+/g, " ");

const SKILL_ALIAS_INDEX = (() => {
  const index = new Map();
  for (const entry of SKILL_CATALOG) {
    for (const alias of [entry.name, ...entry.aliases]) {
      const key = normalizeSkillKey(alias);
      if (key && !index.has(key)) index.set(key, entry);
    }
  }
  return index;
})();

const stripVersionSuffix = (key) =>
  key.replace(/\s+v?\d+(\.\d+)*$/, "").trim();

const lookupCatalogSkill = (rawName) => {
  const key = normalizeSkillKey(rawName);
  if (!key) return null;
  return (
    SKILL_ALIAS_INDEX.get(key) ||
    SKILL_ALIAS_INDEX.get(stripVersionSuffix(key)) ||
    null
  );
};

const escapeRegExp = (value) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const catalogEntriesMentionedIn = (text) => {
  const haystack = ` ${normalizeSkillKey(text)} `;
  if (!haystack.trim()) return [];
  const matches = [];
  for (const entry of SKILL_CATALOG) {
    const aliases = [entry.name, ...entry.aliases]
      .map(normalizeSkillKey)
      .filter((alias) => alias.length >= 2);
    const hit = aliases.some((alias) =>
      new RegExp(
        `(^|[^a-z0-9+#.])${escapeRegExp(alias)}(?=$|[^a-z0-9+#.])`,
      ).test(haystack),
    );
    if (hit) matches.push(entry);
  }
  return matches;
};

// Suggest matching skills from the technologies used in experience/projects
// and from certifications. Nothing is added automatically; the member accepts
// the suggestions they want from the Skills screen.
const getSkillSuggestions = async (req, res) => {
  try {
    const userId = req.user.userId;
    const user = await User.findById(userId).select(
      "skills experience projects certifications",
    );
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    const existingSkillKeys = new Set(
      (user.skills || [])
        .map((skill) => normalizeSkillKey(skill.name))
        .filter(Boolean),
    );

    const candidates = new Map();

    const addCandidate = ({ name, category, level, source, evidence }) => {
      const key = normalizeSkillKey(name);
      if (!key || existingSkillKeys.has(key)) return;
      const existing = candidates.get(key);
      if (existing) {
        if (!existing.sources.includes(source)) existing.sources.push(source);
        if (evidence && !existing.evidence.includes(evidence)) {
          existing.evidence.push(evidence);
        }
        return;
      }
      candidates.set(key, {
        name: String(name).trim(),
        category: category || "Others",
        level: level || "INTERMEDIATE",
        source,
        sources: [source],
        evidence: evidence ? [evidence] : [],
      });
    };

    const addTechnology = (rawTech, evidence) => {
      if (typeof rawTech !== "string" || !rawTech.trim()) return;
      const displayName = rawTech.trim();
      const catalog = lookupCatalogSkill(displayName);
      addCandidate({
        name: catalog?.name || displayName,
        category: catalog?.category || "Others",
        level: catalog?.level || "INTERMEDIATE",
        source: "technology",
        evidence,
      });
    };

    for (const exp of user.experience || []) {
      const roleLabel = [exp.companyName, exp.role].filter(Boolean).join(" — ");
      const evidence = `Experience: ${roleLabel || "role"}`;
      for (const tech of exp.technologiesUsed || []) {
        addTechnology(tech, evidence);
      }
    }

    for (const project of user.projects || []) {
      const evidence = `Project: ${project.title}`;
      for (const tech of project.technologies || []) {
        addTechnology(tech, evidence);
      }
    }

    for (const cert of user.certifications || []) {
      const evidence = `Certification: ${cert.name}`;
      const mentioned = catalogEntriesMentionedIn(
        `${cert.name} ${cert.issuingOrganization || ""}`,
      );
      if (mentioned.length > 0) {
        for (const entry of mentioned) {
          addCandidate({
            name: entry.name,
            category: entry.category,
            level: entry.level,
            source: "certification",
            evidence,
          });
        }
      } else if (cert.name) {
        addCandidate({
          name: cert.name.trim(),
          category: "Others",
          level: "INTERMEDIATE",
          source: "certification",
          evidence,
        });
      }
    }

    const suggestions = Array.from(candidates.values()).sort((a, b) => {
      if (b.evidence.length !== a.evidence.length) {
        return b.evidence.length - a.evidence.length;
      }
      return a.name.localeCompare(b.name);
    });

    res.json({ suggestions });
  } catch (err) {
    res.status(500).json({
      message: "Failed to generate skill suggestions",
      error: err.message,
    });
  }
};

// ==================== Certifications ====================

const CERTIFICATION_FIELDS = [
  "name",
  "issuingOrganization",
  "issueDate",
  "expirationDate",
  "credentialId",
  "credentialUrl",
  "description",
];

// The front-end uses different field names (title/issuer/expiryDate); accept
// either spelling and map to the model's field names.
const CERTIFICATION_ALIASES = {
  title: "name",
  issuer: "issuingOrganization",
  expiryDate: "expirationDate",
};

const pickCertificationData = (body = {}) => {
  const data = {};
  for (const [alias, field] of Object.entries(CERTIFICATION_ALIASES)) {
    if (body[alias] !== undefined) data[field] = body[alias];
  }
  for (const field of CERTIFICATION_FIELDS) {
    if (body[field] !== undefined) data[field] = body[field];
  }
  // An empty string from a cleared date input means "no expiry".
  if (data.expirationDate === "") data.expirationDate = null;
  return data;
};

const toDateString = (date) =>
  date ? new Date(date).toISOString().slice(0, 10) : "";

// Shape a certification with both the model's field names and the aliases the
// front-end reads, with dates as YYYY-MM-DD for date inputs.
const formatCertification = (cert) => ({
  _id: cert._id,
  name: cert.name,
  issuingOrganization: cert.issuingOrganization,
  issueDate: toDateString(cert.issueDate),
  expirationDate: toDateString(cert.expirationDate),
  credentialId: cert.credentialId || "",
  credentialUrl: cert.credentialUrl || "",
  description: cert.description || "",
  title: cert.name,
  issuer: cert.issuingOrganization,
  expiryDate: toDateString(cert.expirationDate),
  isExpired: cert.expirationDate
    ? new Date(cert.expirationDate) < new Date()
    : false,
  createdAt: cert.createdAt,
  updatedAt: cert.updatedAt,
});

// Most recently issued first.
const sortCertifications = (certifications = []) =>
  [...certifications].sort(
    (a, b) => new Date(b.issueDate) - new Date(a.issueDate),
  );

const validateCertificationDates = ({ issueDate, expirationDate }) => {
  if (issueDate && isNaN(new Date(issueDate))) return "Invalid issue date";
  if (expirationDate && isNaN(new Date(expirationDate)))
    return "Invalid expiry date";
  if (
    issueDate &&
    expirationDate &&
    new Date(expirationDate) < new Date(issueDate)
  ) {
    return "Expiry date cannot be before the issue date";
  }
  return null;
};

// Get all certifications
const getCertifications = async (req, res) => {
  try {
    const userId = req.user.userId;
    const user = await User.findById(userId).select("certifications");

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    res.json({
      certifications: sortCertifications(user.certifications).map(
        formatCertification,
      ),
    });
  } catch (err) {
    res
      .status(500)
      .json({ message: "Failed to fetch certifications", error: err.message });
  }
};

// Add certification
const addCertification = async (req, res) => {
  try {
    const userId = req.user.userId;
    const certificationData = pickCertificationData(req.body);

    if (
      !certificationData.name ||
      !certificationData.issuingOrganization ||
      !certificationData.issueDate
    ) {
      return res.status(400).json({
        message: "Certificate title, issuer and issue date are required",
      });
    }

    const dateError = validateCertificationDates(certificationData);
    if (dateError) return res.status(400).json({ message: dateError });

    const user = await User.findById(userId).select("certifications");
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    user.certifications.push(certificationData);
    await user.save();

    const newCertification =
      user.certifications[user.certifications.length - 1];
    res.status(201).json({
      message: "Certification added successfully",
      certification: formatCertification(newCertification),
    });

    // Heads-up email if it expires soon (throttled, opt-in).
    if (newCertification.expirationDate) {
      void maybeSendCertificationExpiry(userId);
    }
  } catch (err) {
    res
      .status(400)
      .json({ message: "Failed to add certification", error: err.message });
  }
};

// Update certification
const updateCertification = async (req, res) => {
  try {
    const userId = req.user.userId;
    const { certificationId } = req.params;
    const updateData = pickCertificationData(req.body);

    const user = await User.findById(userId).select("certifications");
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    const certification = user.certifications.id(certificationId);
    if (!certification) {
      return res.status(404).json({ message: "Certification not found" });
    }

    // Validate dates against the resulting values, not just the changed ones.
    const dateError = validateCertificationDates({
      issueDate: updateData.issueDate ?? certification.issueDate,
      expirationDate:
        updateData.expirationDate !== undefined
          ? updateData.expirationDate
          : certification.expirationDate,
    });
    if (dateError) return res.status(400).json({ message: dateError });

    Object.assign(certification, updateData);
    await user.save();

    res.json({
      message: "Certification updated successfully",
      certification: formatCertification(certification),
    });

    if (certification.expirationDate) {
      void maybeSendCertificationExpiry(userId);
    }
  } catch (err) {
    res
      .status(400)
      .json({ message: "Failed to update certification", error: err.message });
  }
};

// Delete certification
const deleteCertification = async (req, res) => {
  try {
    const userId = req.user.userId;
    const { certificationId } = req.params;

    const user = await User.findById(userId).select("certifications");
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    const certification = user.certifications.id(certificationId);
    if (!certification) {
      return res.status(404).json({ message: "Certification not found" });
    }

    certification.deleteOne();
    await user.save();

    res.json({ message: "Certification deleted successfully" });
  } catch (err) {
    res
      .status(400)
      .json({ message: "Failed to delete certification", error: err.message });
  }
};

// ==================== Profile Completion ====================

const getProfileCompletion = async (req, res) => {
  try {
    const userId = req.user.userId;
    const user = await User.findById(userId).select(
      "personalDetails contactDetails email education experience projects skills portfolio profileImage resume resumes profileCompletion",
    );

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    const completion = calculateProfileCompletion(user);
    const missingSections = COMPLETION_SECTIONS.filter(
      (section) => !completion.completedSections.includes(section.label),
    );

    res.json({
      profileCompletion: {
        percentage: completion.percentage,
        completedSections: completion.completedSections,
        missingSections,
        totalSections: COMPLETION_SECTIONS.length,
        remainingSections: missingSections.length,
        lastCalculatedAt: completion.lastCalculatedAt,
      },
    });
  } catch (err) {
    res.status(500).json({
      message: "Failed to fetch profile completion",
      error: err.message,
    });
  }
};

export {
  // Personal Details
  getPersonalDetails,
  savePersonalDetails,
  // Contact Details
  getContactDetails,
  updateContactDetails,
  // Education
  getEducation,
  addEducation,
  updateEducation,
  deleteEducation,
  // Experience
  getExperience,
  addExperience,
  updateExperience,
  deleteExperience,
  getCompanies,
  // Projects
  getProjects,
  addProject,
  updateProject,
  deleteProject,
  // Skills
  getSkills,
  getSkillSuggestions,
  addSkill,
  updateSkill,
  deleteSkill,
  // Certifications
  getCertifications,
  addCertification,
  updateCertification,
  deleteCertification,
  // Profile Completion
  getProfileCompletion,
};
