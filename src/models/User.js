import mongoose from "mongoose";
import bcrypt from "bcryptjs";

// Contact Details Schema
const ContactDetailsSchema = new mongoose.Schema(
  {
    // email: { type: String, required: true },
    phones: {
      type: [
        {
          number: { type: String, required: true },
          type: {
            type: String,
            enum: ["mobile", "home", "work"],
            default: "mobile",
          },
        },
      ],
      validate: [arrayLimit, "{PATH} exceeds the limit of 2"],
    },
    addresses: {
      type: [
        {
          street: { type: String, required: true },
          city: { type: String, required: true },
          state: { type: String },
          zipCode: { type: String },
          country: { type: String, required: true },
          type: { type: String, enum: ["home", "work"], default: "home" },
        },
      ],
      validate: [arrayLimit, "{PATH} exceeds the limit of 2"],
    },
    socialLinks: [
      {
        platform: {
          type: String,
          enum: ["linkedin", "github", "twitter", "portfolio"],
          default: "linkedin",
          required: true,
        }, // e.g., 'linkedin', 'github', 'twitter', 'portfolio'
        url: { type: String, required: true },
      },
    ],
  },
  { _id: false },
);

// Personal Details Schema
const PersonalDetailsSchema = new mongoose.Schema(
  {
    firstName: { type: String, default: "" },
    lastName: { type: String, default: "" },
    profileName: { type: String, default: "" },
    profileDescription: { type: String, default: "", maxlength: 160 },
    jobRole: { type: String, default: "" },
  },
  { _id: false },
);

// Education Schema
const EducationSchema = new mongoose.Schema(
  {
    standard: { type: String, required: true }, // e.g., "Bachelor's Degree", "Class 12"
    institution: { type: String, required: true },
    university: { type: String },
    location: { type: String },
    passingYear: { type: Number, required: true },
    grade: { type: String }, // e.g., "A+", "3.8/4.0"
    specialization: { type: String }, // e.g., "Computer Science"
  },
  { timestamps: true },
);

// Experience Schema
const ExperienceSchema = new mongoose.Schema(
  {
    companyName: { type: String, required: true },
    role: { type: String, required: true },
    location: { type: String },
    roleDescription: { type: String },
    startDate: { type: Date, required: true },
    endDate: { type: Date },
    isCurrentlyWorking: { type: Boolean, default: false },
    responsibilities: [{ type: String }],
    technologiesUsed: [{ type: String }],
    projects: [
      new mongoose.Schema(
        {
          projectId: { type: mongoose.Schema.Types.ObjectId, required: true },
          title: { type: String, required: true },
        },
        { _id: false },
      ),
    ],
    // Projects explicitly linked to this role by the member. Company-matched
    // Professional projects are merged with these on read/write.
    manualProjectIds: [{ type: mongoose.Schema.Types.ObjectId }],
  },
  { timestamps: true },
);

// Project Schema
const ProjectSchema = new mongoose.Schema(
  {
    title: { type: String, required: true },
    description: { type: String, required: true },
    projectType: {
      type: String,
      enum: ["Personal", "Professional"],
      default: "Personal",
    },
    company: {
      type: String,
      required: function () {
        return this.projectType === "Professional";
      },
      sparse: true,
      trim: true,
    },
    technologies: [{ type: String }],
    projectUrl: { type: String },
    githubRepo: { type: String },
  },
  { timestamps: true },
);

// Skill Schema
const SkillSchema = new mongoose.Schema(
  {
    name: { type: String, required: true },
    category: { type: String, required: true }, // e.g., "Programming Languages", "Frameworks", "Tools"
    level: {
      type: String,
      enum: ["BEGINNER", "INTERMEDIATE", "ADVANCED", "EXPERT"],
      required: true,
    },
    yearsOfExperience: { type: Number, min: 0 },
  },
  { timestamps: true },
);

// Portfolio Schema
const PortfolioSchema = new mongoose.Schema(
  {
    link: {
      type: String,
      sparse: true,
      trim: true,
      default: "", // if link is empty then isGenerated should be false
    },
    isGenerated: {
      type: Boolean,
      required: true,
      default: false, // if link is there then isGenerated should be true
    },
  },
  { timestamps: true },
);

// Certification Schema
const CertificationSchema = new mongoose.Schema(
  {
    name: { type: String, required: true }, // e.g. "AWS Certified Solutions Architect"
    issuingOrganization: { type: String, required: true }, // e.g. "Amazon Web Services"
    issueDate: { type: Date, required: true },
    expirationDate: { type: Date }, // omit if it doesn't expire
    credentialId: { type: String },
    credentialUrl: { type: String }, // link to verify the credential
    description: { type: String, trim: true },
  },
  { timestamps: true },
);

// Helper function to limit array length
function arrayLimit(val) {
  return val.length <= 2;
}

// A user can store multiple resumes; exactly one is marked primary and that
// is the one surfaced on the public portfolio. Resumes can either be uploaded
// by the user or generated from their profile data using a PDF template.
const ResumeSchema = new mongoose.Schema(
  {
    fileName: { type: String, required: true },
    filePath: { type: String, required: true },
    isPrimary: { type: Boolean, default: false },
    source: {
      type: String,
      enum: ["uploaded", "generated"],
      default: "uploaded",
    },
    template: { type: String, default: "" },
  },
  { timestamps: true },
);

const UserSchema = new mongoose.Schema(
  {
    username: { type: String, required: true, unique: true },
    password: { type: String, required: false, default: null }, // null for OAuth-only users
    email: { type: String, required: true, unique: true },
    role: {
      type: String,
      enum: ["admin", "user"],
      default: "user",
      required: true,
    },
    // OAuth providers
    googleId: { type: String, sparse: true, default: null }, // Google's 'sub' field
    authProvider: {
      type: String,
      enum: ["local", "google"],
      default: "local",
    },
    // OTP Email Verification
    isVerified: { type: Boolean, default: false },
    otp: { type: String, default: null },
    otpExpiry: { type: Date, default: null },
    // Profile sections
    personalDetails: { type: PersonalDetailsSchema },
    contactDetails: { type: ContactDetailsSchema },
    education: [EducationSchema],
    experience: [ExperienceSchema],
    projects: [ProjectSchema],
    skills: [SkillSchema],
    portfolio: { type: PortfolioSchema },
    profileImage: { type: String, default: "" },
    // Legacy single-resume field, kept for backward compatibility with
    // existing data. New uploads are stored in `resumes`.
    resume: { type: String, default: "" },
    resumes: { type: [ResumeSchema], default: [] },
    certifications: [CertificationSchema],
    // Refresh tokens: only SHA-256 hashes are stored, one per active session.
    refreshTokens: [
      new mongoose.Schema(
        {
          tokenHash: { type: String, required: true },
          expiresAt: { type: Date, required: true },
          createdAt: { type: Date, default: Date.now },
        },
        { _id: false },
      ),
    ],
    // Throttling timestamps for notification emails.
    lastProfileReminderAt: { type: Date, default: null },
    lastCertificationReminderAt: { type: Date, default: null },
    // Profile Completion Tracking
    profileCompletion: {
      percentage: {
        type: Number,
        default: 0,
      },
      completedSections: {
        type: [String],
        default: [],
      },
      lastCalculatedAt: {
        type: Date,
      },
    },
  },
  { timestamps: true },
);

// Pre-save hook to hash passwords and auto-populate personal details
UserSchema.pre("save", async function () {
  // Hash password only if it is modified and not null (OAuth users have no password)
  if (this.isModified("password") && this.password) {
    const salt = await bcrypt.genSalt(10);
    this.password = await bcrypt.hash(this.password, salt);
  }
});

// Optional: helper method for login
UserSchema.methods.comparePassword = function (enteredPassword) {
  return bcrypt.compare(enteredPassword, this.password);
};

export default mongoose.model("User", UserSchema);
