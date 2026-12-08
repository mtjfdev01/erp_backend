import { Column, Entity, Index, JoinColumn, ManyToOne } from "typeorm";
import { BaseEntity } from "src/utils/base_utils/entities/baseEntity";
import { Donor } from "src/dms/donor/entities/donor.entity";
import { Organization } from "src/dms/organizations/entities/organization.entity";
import { CsrPoc } from "src/dms/organizations/entities/csr-poc.entity";
import { User } from "src/users/user.entity";

export type DonorCsrMigrationStatus = "completed" | "reversed";
export type DonorCsrMigrationMode = "create_new" | "attach_existing";

@Entity("donor_csr_migrations")
@Index("idx_donor_csr_migrations_source", ["source_donor_id"])
@Index("idx_donor_csr_migrations_csr", ["csr_donor_id"])
@Index("idx_donor_csr_migrations_status", ["status"])
export class DonorCsrMigration extends BaseEntity {
  @Column({ type: "int" })
  source_donor_id: number;

  @ManyToOne(() => Donor, { nullable: false, eager: false, onDelete: "CASCADE" })
  @JoinColumn({ name: "source_donor_id" })
  source_donor: Donor;

  @Column({ type: "int" })
  csr_donor_id: number;

  @ManyToOne(() => Organization, {
    nullable: false,
    eager: false,
    onDelete: "CASCADE",
  })
  @JoinColumn({ name: "csr_donor_id" })
  csr_donor: Organization;

  @Column({ type: "int", nullable: true, default: null })
  csr_poc_id: number | null;

  @ManyToOne(() => CsrPoc, { nullable: true, eager: false, onDelete: "SET NULL" })
  @JoinColumn({ name: "csr_poc_id" })
  csr_poc: CsrPoc | null;

  @Column({ type: "varchar", length: 32, default: "create_new" })
  mode: DonorCsrMigrationMode;

  @Column({ type: "varchar", length: 20, default: "completed" })
  status: DonorCsrMigrationStatus;

  /** Snapshot of the individual donor before conversion. */
  @Column({ type: "jsonb", nullable: true, default: null })
  source_snapshot: Record<string, unknown> | null;

  /** Snapshot of CSR donor fields used/created. */
  @Column({ type: "jsonb", nullable: true, default: null })
  csr_snapshot: Record<string, unknown> | null;

  /**
   * Donations (and related) re-linked, e.g.
   * { donations: { count: 3, ids: [1,2,3] } }
   */
  @Column({ type: "jsonb", nullable: true, default: null })
  moved_records: Record<string, { count: number; ids?: number[] }> | null;

  @Column({ type: "boolean", default: false })
  created_csr_donor: boolean;

  @Column({ type: "boolean", default: false })
  created_csr_poc: boolean;

  @Column({ type: "text", nullable: true, default: null })
  notes: string | null;

  @Column({ type: "int", nullable: true, default: null })
  migrated_by_id: number | null;

  @ManyToOne(() => User, { nullable: true, eager: false, onDelete: "SET NULL" })
  @JoinColumn({ name: "migrated_by_id" })
  migrated_by: User | null;

  @Column({ type: "timestamptz", nullable: true, default: null })
  migrated_at: Date | null;

  @Column({ type: "int", nullable: true, default: null })
  reversed_by_id: number | null;

  @ManyToOne(() => User, { nullable: true, eager: false, onDelete: "SET NULL" })
  @JoinColumn({ name: "reversed_by_id" })
  reversed_by: User | null;

  @Column({ type: "timestamptz", nullable: true, default: null })
  reversed_at: Date | null;
}
