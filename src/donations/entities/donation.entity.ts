import { BaseEntity } from "src/utils/base_utils/entities/baseEntity";
import { Column, Entity, ManyToOne, JoinColumn, Index, OneToMany } from "typeorm";
import { Donor } from "../../dms/donor/entities/donor.entity";
import { DonationAttachment } from "./donation-attachment.entity";
import { Organization } from "../../dms/organizations/entities/organization.entity";
import { CsrPoc } from "../../dms/organizations/entities/csr-poc.entity";
import { User } from "../../users/user.entity";
import { SQL_APP_TODAY } from "../../utils/pakistan-time.util";

//nullabe true to all column
@Entity("donations")
export class Donation extends BaseEntity {
  /**
   * Opaque public id (12-char hex). Not the PK — internal `id` stays for ERP/FKs.
   * Used later for website / public URLs so sequential ids are not enumerable.
   */
  @Index({ unique: true })
  @Column({
    name: "donation_public_id",
    type: "varchar",
    length: 12,
    nullable: true,
    default: null,
  })
  donation_public_id: string | null;

  // Foreign key relationship to Donor
  @ManyToOne(() => Donor, { nullable: true, onDelete: "SET NULL" })
  @JoinColumn({ name: "donor_id" })
  donor: Donor;

  @Column({ nullable: true, default: null })
  donor_id: number;

  /**
   * Soft / org credit for corporate gifts. Additive nullable — existing donations
   * keep donor_id only; never required. Does not replace hard credit on donor_id.
   */
  @Column({ type: "int", nullable: true, default: null })
  organization_id: number | null;

  @ManyToOne(() => Organization, { nullable: true, onDelete: "SET NULL" })
  @JoinColumn({ name: "organization_id" })
  organization: Organization | null;

  /** Optional POC contact when the gift is tied to a specific CSR contact. */
  @Column({ type: "int", nullable: true, default: null })
  csr_poc_id: number | null;

  @ManyToOne(() => CsrPoc, { nullable: true, onDelete: "SET NULL" })
  @JoinColumn({ name: "csr_poc_id" })
  csr_poc: CsrPoc | null;

  @Column({ type: "bigint", nullable: true, default: null })
  @Index()
  campaign_id: number | null;

  @Column({ type: "bigint", nullable: true, default: null })
  appeal_id: number | null;

  /** Peer-to-peer / crowdfunding parent campaign attribution. */
  @Column({ type: "bigint", nullable: true, default: null })
  @Index()
  crowdfunding_campaign_id: number | null;

  /** Peer-to-peer fundraiser page attribution (optional). */
  @Column({ type: "bigint", nullable: true, default: null })
  @Index()
  crowdfunding_fundraiser_id: number | null;

  @Column({ type: "bigint", nullable: true, default: null })
  sub_program_id: number | null;

  @Column({ type: "bigint", nullable: true, default: null })
  event_id: number | null;

  @Column({ nullable: true, default: null })
  project_id: string;

  @Column({ type: "varchar", nullable: true, default: null })
  project_name: string;

  @Column({ type: "int", nullable: true, default: null })
  amount: number;

  @Column({ type: "int", nullable: true, default: null })
  paid_amount: number;
  // Business calendar day in APP_TIMEZONE (not DB UTC CURRENT_DATE)
  @Column({
    type: "date",
    default: () => SQL_APP_TODAY,
    nullable: true,
  })
  date: Date;

  //  currency
  @Column({ type: "varchar", nullable: true, default: null })
  currency: string;

  @Column({ type: "varchar", nullable: true, default: null })
  donation_type: string;

  @Column({ type: "varchar", nullable: true, default: null })
  donation_method: string;

  @Column({ type: "varchar", nullable: true, default: null })
  donation_source: string;

  /** Marketing attribution captured from the donor's landing URL. */
  @Index()
  @Column({ type: "varchar", length: 255, nullable: true, default: null })
  utm_source: string | null;

  @Index()
  @Column({ type: "varchar", length: 255, nullable: true, default: null })
  utm_medium: string | null;

  @Index()
  @Column({ type: "varchar", length: 255, nullable: true, default: null })
  utm_campaign: string | null;

  @Column({ type: "varchar", length: 255, nullable: true, default: null })
  utm_term: string | null;

  @Column({ type: "varchar", length: 255, nullable: true, default: null })
  utm_content: string | null;

  /**
   * Staff who referred this gift (from website ?referral_code=).
   * Separate from agency `ref` and from created_by.
   */
  @ManyToOne(() => User, (user) => user.id, {
    nullable: true,
    eager: false,
    onDelete: "SET NULL",
  })
  @JoinColumn({ name: "referred_by" })
  referred_by: User | null;

  @Column({ type: "varchar", nullable: true, default: null })
  country: string;

  @Column({ type: "varchar", nullable: true, default: null })
  city: string;

  @Column({ type: "text", nullable: true, default: null })
  address: string;

  /** Normalized lowercase search blob built from country, city, and address. */
  @Column({ type: "text", nullable: true, default: null })
  geo_search: string;

  @Column({ type: "varchar", nullable: true, default: "pending" })
  status: string;

  @Column({ type: "varchar", nullable: true, default: null })
  err_msg: string;

  // ⭐ NEW: Cheque payment fields
  @Column({ type: "varchar", nullable: true, default: null })
  cheque_number: string;

  @Column({ type: "varchar", nullable: true, default: null })
  bank_name: string;

  // Optional bank field for manual donation entries
  @Column({ type: "varchar", nullable: true, default: null })
  bank: string;

  // Optional transaction reference for manual donation entries
  @Column({ type: "varchar", nullable: true, default: null })
  transaction_id: string;

  // Order ID returned by the bank
  @Column({ type: "varchar", nullable: true, default: null })
  orderId: string;

  //   recurrence id in case of recurring donation and is returned by meezan bank
  @Column({ type: "int", nullable: true, default: null })
  recurrence_id: number;

  @Column({ type: "boolean", nullable: true, default: false })
  message_sent: boolean;

  @Column({ type: "boolean", nullable: true, default: false })
  email_sent: boolean;

  // for campaign tracking and agency performance monitoring
  @Column({ type: "varchar", nullable: true, default: null })
  ref: string;

  // Add note column  and noted_by also default nullable and have default null value
  @Column({ type: "text", nullable: true, default: null })
  note: string;

  @Column({ type: "int", nullable: true, default: null })
  noted_by: number;

  /** Optional: names for on-behalf dedications (free text). */
  @Column({ type: "text", nullable: true, default: null })
  on_behalf_names: string | null;

  /** Bank reconciliation — Faysal / other statement imports (additive, nullable). */
  @Column({ type: "varchar", nullable: true, default: null })
  tran_seq_no: string | null;

  @Column({ type: "date", nullable: true, default: null })
  effect_date: Date | null;

  @Column({ type: "varchar", nullable: true, default: null })
  tran_type: string | null;

  @Column({ type: "text", nullable: true, default: null })
  tran_description: string | null;

  @Column({ type: "varchar", nullable: true, default: null })
  stan: string | null;

  @Column({ type: "varchar", nullable: true, default: null })
  reference_no: string | null;

  /**
   * Website non-Stripe recurring intent. Enrolled at create (including pending).
   * Shape: { enroll, pledge_mode?, prepaid_months?, frequency?, lines[], activated_at? }
   */
  @Column({ type: "jsonb", nullable: true, default: null })
  manual_recurring_intent: Record<string, unknown> | null;

  /** Set when staff reconciles (approve/reject); defaults from req.user. */
  @Column({ type: "int", nullable: true, default: null })
  reconciled_by: number | null;

  @Column({ type: "timestamptz", nullable: true, default: null })
  reconciled_at: Date | null;

  /** approved | rejected — null until first reconcile action. */
  @Column({ type: "varchar", length: 32, nullable: true, default: null })
  reconciled_status: string | null;

  @OneToMany(() => DonationAttachment, (attachment) => attachment.donation)
  attachments: DonationAttachment[];
}
