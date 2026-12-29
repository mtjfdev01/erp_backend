export enum AidPersonGender {
  MALE = "male",
  FEMALE = "female",
  OTHER = "other",
}

export enum AidMaritalStatus {
  SINGLE = "single",
  ENGAGED = "engaged",
  MARRIED = "married",
  /** @deprecated prefer WIDOW — kept for existing rows */
  WIDOWED = "widowed",
  WIDOW = "widow",
  WIDOWER = "widower",
  DIVORCED = "divorced",
  SEPARATED = "separated",
  KHULA = "khula",
  ABANDONED = "abandoned",
}

export enum AidEducationLevel {
  NONE = "none",
  PRIMARY = "primary",
  MIDDLE = "middle",
  MATRIC = "matric",
  INTERMEDIATE = "intermediate",
  BACHELORS = "bachelors",
  MASTERS = "masters",
  RELIGIOUS = "religious",
  OTHER = "other",
}

/** Top-level literacy branch (Educated / UnEducated). */
export enum AidLiteracyStatus {
  EDUCATED = "educated",
  UNEDUCATED = "uneducated",
}

/**
 * Second-level literacy/occupation category under literacy_status.
 * Educated: student | job | self_employed | business | others
 * Uneducated: skilled_laborer | laborer | self_employed | others
 */
export enum AidLiteracyCategory {
  STUDENT = "student",
  JOB = "job",
  SELF_EMPLOYED = "self_employed",
  BUSINESS = "business",
  SKILLED_LABORER = "skilled_laborer",
  LABORER = "laborer",
  OTHERS = "others",
}

/** Property ownership type when has_land = true. */
export enum AidPropertyType {
  AGRI = "agri",
  COMMERCIAL = "commercial",
  PLOT = "plot",
  OTHERS = "others",
}

/** Resident / housing type. */
export enum AidResidentType {
  OWN_HOUSE = "own_house",
  RENTED = "rented",
  SHAM_LOT = "sham_lot",
}

export enum AidLivestockAnimalType {
  GOAT = "goat",
  COW = "cow",
  BUFFALO = "buffalo",
}

export enum AidLivestockOwnership {
  PERSONAL = "personal",
  SHARING = "sharing",
}

export enum AidNectaStatus {
  CLEAR = "clear",
  NOT_CLEAR = "not_clear",
}

export enum AidBispStatus {
  ELIGIBLE = "eligible",
  NOT_ELIGIBLE = "not_eligible",
}

export enum AidHouseholdRole {
  HEAD = "head",
  SPOUSE = "spouse",
  CHILD = "child",
  PARENT = "parent",
  SIBLING = "sibling",
  GUARDIAN = "guardian",
  OTHER = "other",
}

/** Relation of `to_person` relative to `from_person` (ego). */
export enum AidKinshipRelation {
  FATHER = "father",
  MOTHER = "mother",
  SPOUSE = "spouse",
  SON = "son",
  DAUGHTER = "daughter",
  CHILD = "child",
  BROTHER = "brother",
  SISTER = "sister",
  SIBLING = "sibling",
  UNCLE = "uncle",
  AUNT = "aunt",
  COUSIN = "cousin",
  GRANDFATHER = "grandfather",
  GRANDMOTHER = "grandmother",
  MATERNAL_GRANDFATHER = "maternal_grandfather",
  MATERNAL_GRANDMOTHER = "maternal_grandmother",
  GRANDCHILD = "grandchild",
  GUARDIAN = "guardian",
  CUSTODY_HOLDER = "custody_holder",
  IN_LAW = "in_law",
  OTHER = "other",
}

export enum AidWriterRelation {
  SELF = "self",
  FATHER = "father",
  MOTHER = "mother",
  SPOUSE = "spouse",
  GUARDIAN = "guardian",
  RELATIVE = "relative",
  OTHER = "other",
}

/** How the case entered data entry (intake channel). */
export enum AidCaseSource {
  WALK_IN = "walk_in",
  FIELD_SURVEY = "field_survey",
  REFERRAL = "referral",
  CALL_CENTER = "call_center",
}

export enum AidRequestType {
  HEALTH = "health",
  EDUCATION = "education",
  RATION = "ration",
  MARRIAGE_GIFT = "marriage_gift",
  FINANCIAL_ASSISTANCE = "financial_assistance",
  CLEAN_WATER = "clean_water",
  APNA_GHAR = "apna_ghar",
  DISASTER_RELIEF = "disaster_relief",
  KASB_SKILL_DEVELOPMENT = "kasb_skill_development",
  SEEDS_OF_CHANGE = "seeds_of_change",
  AAS_LAB_DIAGNOSTICS = "aas_lab_diagnostics",
  COMMUNITY_SERVICES = "community_services",
  OTHER = "other",
  /** @deprecated legacy values kept for existing rows */
  CASH = "cash",
  MEDICAL = "medical",
}

/** Overall application pipeline (list filter source of truth). */
export enum AidApplicationStatus {
  /** Intake saved; not yet in verification pipeline. */
  DRAFT = "draft",
  /**
   * Missing required details / returned for completion.
   * Editable; can be resubmitted or considered again for verification.
   */
  INCOMPLETE = "incomplete",
  /** One or more required documents flagged as missing. */
  INCOMPLETE_DOCS = "incomplete_docs",
  SUBMITTED = "submitted",
  UNDER_REVIEW = "under_review",
  /**
   * Field process / investigation finished by assignee.
   * Awaiting Program manager recommendation / forward.
   */
  VERIFICATION_COMPLETED = "verification_completed",
  /** Investigator submitted — awaiting Program manager review. */
  MANAGER_REVIEW = "manager_review",
  /**
   * Health application added without verification.
   * Awaiting Health manager (doctor) recommendation.
   */
  DOCTOR_REVIEW_REQUIRED = "doctor_review_required",
  REJECTED = "rejected",
  /**
   * Verification stopped — beneficiary / case is outside the service area.
   * Terminal for the verification pipeline (shown on applications list).
   */
  OUT_OF_AREA = "out_of_area",
  /**
   * Program manager forwarded — awaiting MEAL approval
   * before the case can go to CEO.
   */
  MEAL_APPROVAL_REQUIRED = "meal_approval_required",
  CEO_APPROVAL_REQUIRED = "ceo_approval_required",
  SUCCESSFUL = "successful",
  DELIVERED = "delivered",
}

export enum AidCeoApprovalStatus {
  NOT_REQUIRED = "not_required",
  PENDING = "pending",
  APPROVED = "approved",
  REJECTED = "rejected",
}

export enum AidDeliveryStatus {
  NOT_STARTED = "not_started",
  PENDING = "pending",
  DELIVERED = "delivered",
  PARTIAL = "partial",
  CANCELLED = "cancelled",
}

export enum AidAttachmentContext {
  PROFILE = "profile",
  VERIFICATION = "verification",
  DELIVERY = "delivery",
  SITE_VISIT = "site_visit",
  MEPCO_BILL = "mepco_bill",
  CNIC = "cnic",
  BAY_FORM = "bay_form",
  DEATH_CERTIFICATE = "death_certificate",
  MARRIAGE_CERTIFICATE = "marriage_certificate",
  EDUCATION_CERTIFICATE = "education_certificate",
  E_STAMP_PAPER = "e_stamp_paper",
  OTHERS = "others",
  ZAKAT = "zakat",
  CONSENT = "consent",
  /** Ongoing doctor prescriptions / treatment receipts on Health intake */
  HEALTH_PRESCRIPTION = "health_prescription",
  /** Disbursement proof uploads */
  DISBURSEMENT_HANDOVER = "disbursement_handover",
  DISBURSEMENT_RECEIPT = "disbursement_receipt",
  DISBURSEMENT_CNIC = "disbursement_cnic",
}

/** Installment / disbursement ledger status (child of approved application). */
export enum AidDisbursementStatus {
  QUEUED = "queued",
  DUE = "due",
  OVERDUE = "overdue",
  DELIVERED = "delivered",
  AWAITING_VERIFICATION = "awaiting_verification",
  ON_HOLD = "on_hold",
  CANCELLED = "cancelled",
}

export enum AidDisbursementMode {
  CASH = "cash",
  BANK = "bank",
  IN_KIND_STORE = "in_kind_store",
  LAB_VOUCHER = "lab_voucher",
  OTHER = "other",
}

export enum AidDisbursementRecipientType {
  BENEFICIARY = "beneficiary",
  FAMILY_MEMBER = "family_member",
}
