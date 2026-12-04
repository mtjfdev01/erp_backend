import {
  Column,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  OneToMany,
} from "typeorm";
import { BaseEntity } from "../../../utils/base_utils/entities/baseEntity";
import { AidPerson } from "../../aid/entities/aid-person.entity";
import { CrowdfundingFundraiser } from "./crowdfunding-fundraiser.entity";

export enum CrowdfundingCampaignStatus {
  DRAFT = "draft",
  ACTIVE = "active",
  PAUSED = "paused",
  ENDED = "ended",
  ARCHIVED = "archived",
}

@Entity("crowdfunding_campaigns")
@Index("idx_cf_campaigns_status", ["status"])
@Index("idx_cf_campaigns_beneficiary", ["beneficiary_id"])
export class CrowdfundingCampaign extends BaseEntity {
  @Column({ type: "varchar", length: 200 })
  title: string;

  @Column({ type: "varchar", length: 220, unique: true })
  slug: string;

  @Column({ type: "varchar", length: 500, nullable: true, default: null })
  summary: string | null;

  @Column({ type: "text", nullable: true, default: null })
  story: string | null;

  @Column({ type: "text", nullable: true, default: null })
  cover_image_url: string | null;

  @Column({ type: "decimal", precision: 14, scale: 2, nullable: true })
  goal_amount: number | null;

  @Column({
    type: "decimal",
    precision: 14,
    scale: 2,
    nullable: false,
    default: 0,
  })
  raised_amount: number;

  @Column({ type: "int", nullable: false, default: 0 })
  donor_count: number;

  @Column({ type: "int", nullable: false, default: 0 })
  fundraiser_count: number;

  @Column({ type: "varchar", length: 10, default: "PKR" })
  currency: string;

  @Column({
    type: "varchar",
    length: 20,
    default: CrowdfundingCampaignStatus.DRAFT,
  })
  status: CrowdfundingCampaignStatus;

  @Column({ type: "timestamptz", nullable: true, default: null })
  start_at: Date | null;

  @Column({ type: "timestamptz", nullable: true, default: null })
  end_at: Date | null;

  /**
   * Charity beneficiary from Aid / People module (`aid_people`).
   * Crowdfunding does not duplicate beneficiary demographics.
   */
  @Column({ type: "int", nullable: true, default: null })
  beneficiary_id: number | null;

  @ManyToOne(() => AidPerson, { nullable: true, onDelete: "SET NULL" })
  @JoinColumn({ name: "beneficiary_id" })
  beneficiary: AidPerson | null;

  /** Anyone can create a personal P2P page under this campaign. */
  @Column({ type: "boolean", default: true })
  allow_open_fundraisers: boolean;

  /** New fundraiser pages start as pending until staff approve. */
  @Column({ type: "boolean", default: true })
  require_fundraiser_approval: boolean;

  @Column({ type: "boolean", default: false })
  is_featured: boolean;

  /** Optional default WhatsApp/share blurb for fundraisers. */
  @Column({ type: "text", nullable: true, default: null })
  share_message: string | null;

  @OneToMany(() => CrowdfundingFundraiser, (f) => f.campaign)
  fundraisers: CrowdfundingFundraiser[];
}
