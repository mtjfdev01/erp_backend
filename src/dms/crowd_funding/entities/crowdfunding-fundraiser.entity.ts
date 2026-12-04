import {
  Column,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
} from "typeorm";
import { BaseEntity } from "../../../utils/base_utils/entities/baseEntity";
import { User } from "../../../users/user.entity";
import { Donor } from "../../donor/entities/donor.entity";
import { CrowdfundingCampaign } from "./crowdfunding-campaign.entity";

export enum CrowdfundingFundraiserStatus {
  PENDING = "pending",
  ACTIVE = "active",
  PAUSED = "paused",
  REJECTED = "rejected",
  ENDED = "ended",
}

@Entity("crowdfunding_fundraisers")
@Index("idx_cf_fundraisers_campaign", ["campaign_id"])
@Index("idx_cf_fundraisers_status", ["status"])
@Index("uq_cf_fundraisers_share_code", ["share_code"], { unique: true })
@Index("uq_cf_fundraisers_campaign_slug", ["campaign_id", "slug"], {
  unique: true,
  where: '"is_archived" = false',
})
export class CrowdfundingFundraiser extends BaseEntity {
  @Column({ type: "int" })
  campaign_id: number;

  @ManyToOne(() => CrowdfundingCampaign, (c) => c.fundraisers, {
    onDelete: "CASCADE",
  })
  @JoinColumn({ name: "campaign_id" })
  campaign: CrowdfundingCampaign;

  /** URL slug unique within the campaign. */
  @Column({ type: "varchar", length: 220 })
  slug: string;

  /** Short public code for share links (unique globally). */
  @Column({ type: "varchar", length: 16 })
  share_code: string;

  @Column({ type: "varchar", length: 200 })
  display_name: string;

  @Column({ type: "varchar", length: 255, nullable: true, default: null })
  email: string | null;

  @Column({ type: "varchar", length: 40, nullable: true, default: null })
  phone: string | null;

  @Column({ type: "text", nullable: true, default: null })
  personal_message: string | null;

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

  @Column({
    type: "varchar",
    length: 20,
    default: CrowdfundingFundraiserStatus.PENDING,
  })
  status: CrowdfundingFundraiserStatus;

  /** Optional CRM donor linked as the fundraiser. */
  @Column({ type: "int", nullable: true, default: null })
  donor_id: number | null;

  @ManyToOne(() => Donor, { nullable: true, onDelete: "SET NULL" })
  @JoinColumn({ name: "donor_id" })
  donor: Donor | null;

  /** Optional staff user running this page. */
  @Column({ type: "int", nullable: true, default: null })
  user_id: number | null;

  @ManyToOne(() => User, { nullable: true, onDelete: "SET NULL" })
  @JoinColumn({ name: "user_id" })
  user: User | null;

  @Column({ type: "text", nullable: true, default: null })
  rejection_reason: string | null;
}
