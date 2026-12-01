import { Column, Entity, Index, JoinColumn, ManyToOne } from "typeorm";
import { BaseEntity } from "src/utils/base_utils/entities/baseEntity";
import { Donor } from "src/dms/donor/entities/donor.entity";
import { User } from "src/users/user.entity";

export type DonorMergeStatus = "completed" | "unmerged";

@Entity("donor_merges")
@Index("idx_donor_merges_master", ["master_donor_id"])
@Index("idx_donor_merges_secondary", ["secondary_donor_id"])
@Index("idx_donor_merges_status", ["status"])
export class DonorMerge extends BaseEntity {
  @Column({ type: "int" })
  master_donor_id: number;

  @ManyToOne(() => Donor, { nullable: false, eager: false, onDelete: "CASCADE" })
  @JoinColumn({ name: "master_donor_id" })
  master_donor: Donor;

  @Column({ type: "int" })
  secondary_donor_id: number;

  @ManyToOne(() => Donor, { nullable: false, eager: false, onDelete: "CASCADE" })
  @JoinColumn({ name: "secondary_donor_id" })
  secondary_donor: Donor;

  @Column({ type: "varchar", length: 20, default: "completed" })
  status: DonorMergeStatus;

  /** Field → which donor id won (master or secondary). */
  @Column({ type: "jsonb", nullable: true, default: null })
  field_choices: Record<string, number> | null;

  /** Snapshot of secondary donor before merge (for unmerge / audit). */
  @Column({ type: "jsonb", nullable: true, default: null })
  secondary_snapshot: Record<string, unknown> | null;

  /** Snapshot of master donor before field apply. */
  @Column({ type: "jsonb", nullable: true, default: null })
  master_snapshot: Record<string, unknown> | null;

  /**
   * Counts / ids moved per table, e.g.
   * { donations: { count: 3, ids: [1,2,3] }, ... }
   */
  @Column({ type: "jsonb", nullable: true, default: null })
  moved_records: Record<string, { count: number; ids?: number[] }> | null;

  @Column({ type: "jsonb", nullable: true, default: null })
  alternate_contacts_kept: {
    phones?: string[];
    emails?: string[];
  } | null;

  @Column({ type: "text", nullable: true, default: null })
  notes: string | null;

  @Column({ type: "int", nullable: true, default: null })
  merged_by_id: number | null;

  @ManyToOne(() => User, { nullable: true, eager: false, onDelete: "SET NULL" })
  @JoinColumn({ name: "merged_by_id" })
  merged_by: User | null;

  @Column({ type: "timestamptz", nullable: true, default: null })
  merged_at: Date | null;

  @Column({ type: "int", nullable: true, default: null })
  unmerged_by_id: number | null;

  @ManyToOne(() => User, { nullable: true, eager: false, onDelete: "SET NULL" })
  @JoinColumn({ name: "unmerged_by_id" })
  unmerged_by: User | null;

  @Column({ type: "timestamptz", nullable: true, default: null })
  unmerged_at: Date | null;
}
