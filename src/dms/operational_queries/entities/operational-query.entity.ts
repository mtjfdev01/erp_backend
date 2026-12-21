import {
  Entity,
  Column,
  ManyToOne,
  OneToMany,
  JoinColumn,
  Index,
} from "typeorm";
import { BaseEntity } from "../../../utils/base_utils/entities/baseEntity";
import { User } from "../../../users/user.entity";
import { OperationalQueryActivity } from "./operational-query-activity.entity";
import {
  OperationalQueryKind,
  OperationalQueryStatus,
} from "../operational-query.constants";

/**
 * Polymorphic operational change request / notice.
 * subject_type + subject_id identify the record; action + payload describe the change.
 * Activity bus lives in operational_query_activities (not DMS Events).
 */
@Entity("operational_queries")
@Index("idx_oq_subject", ["subject_type", "subject_id"])
@Index("idx_oq_status", ["status"])
@Index("idx_oq_approver", ["approver_id"])
@Index("idx_oq_requested_by", ["requested_by_id"])
@Index("idx_oq_parent", ["parent_id"])
@Index("idx_oq_kind", ["query_kind"])
export class OperationalQuery extends BaseEntity {
  /**
   * actional | informative | warning
   * (legacy rows may still have approval / notice)
   */
  @Column({
    type: "varchar",
    length: 20,
    default: OperationalQueryKind.ACTIONAL,
  })
  query_kind: OperationalQueryKind | string;

  /** Parent approval OQ when this row is a notice / follow-up. */
  @Column({ type: "int", nullable: true, default: null })
  parent_id: number | null;

  @ManyToOne(() => OperationalQuery, { nullable: true, onDelete: "SET NULL" })
  @JoinColumn({ name: "parent_id" })
  parent: OperationalQuery | null;

  @Column({ type: "varchar", length: 80 })
  subject_type: string;

  @Column({ type: "int" })
  subject_id: number;

  @Column({ type: "varchar", length: 80 })
  action: string;

  @Column({ type: "varchar", length: 255 })
  title: string;

  /** Optional for automated informative notices (system fills a summary when useful). */
  @Column({ type: "text", nullable: true, default: null })
  reason: string | null;

  /** Requested change fields (e.g. { status, removal_date }). */
  @Column({ type: "jsonb", default: {} })
  payload: Record<string, unknown>;

  /** Snapshot before change — preserved forever for audit / rollback visibility. */
  @Column({ type: "jsonb", default: {} })
  previous_payload: Record<string, unknown>;

  /** Display helpers (shop name, box no, etc.). */
  @Column({ type: "jsonb", nullable: true, default: null })
  subject_meta: Record<string, unknown> | null;

  @Column({ type: "int" })
  requested_by_id: number;

  @ManyToOne(() => User, { nullable: false, onDelete: "CASCADE" })
  @JoinColumn({ name: "requested_by_id" })
  requested_by: User;

  /** Primary decider (approve / reject / cross-question). */
  @Column({ type: "int" })
  approver_id: number;

  @ManyToOne(() => User, { nullable: false, onDelete: "CASCADE" })
  @JoinColumn({ name: "approver_id" })
  approver: User;

  /** CC notify list (direct managers, hierarchy, CEO, etc.). */
  @Column({ type: "int", array: true, default: [] })
  notify_user_ids: number[];

  @Column({
    type: "varchar",
    length: 32,
    default: OperationalQueryStatus.PENDING,
  })
  status: OperationalQueryStatus | string;

  @Column({ type: "text", nullable: true, default: null })
  review_note: string | null;

  @Column({ type: "int", nullable: true, default: null })
  decided_by_id: number | null;

  @ManyToOne(() => User, { nullable: true, onDelete: "SET NULL" })
  @JoinColumn({ name: "decided_by_id" })
  decided_by: User | null;

  @Column({ type: "timestamp", nullable: true, default: null })
  decided_at: Date | null;

  /** When the payload was successfully applied to the subject. */
  @Column({ type: "timestamp", nullable: true, default: null })
  applied_at: Date | null;

  /** Optional link to a Tasking initiative or ongoing system. */
  @Column({ type: "int", nullable: true, default: null })
  initiative_id: number | null;

  /** Open query is waiting on an external vendor. */
  @Column({ type: "boolean", default: false })
  waiting_on_vendor: boolean;

  @OneToMany(() => OperationalQueryActivity, (a) => a.operational_query)
  activities: OperationalQueryActivity[];
}
