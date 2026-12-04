import {
  Column,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
} from "typeorm";
import { BaseEntity } from "../../../utils/base_utils/entities/baseEntity";
import { User } from "../../../users/user.entity";
import { OperationalQuery } from "./operational-query.entity";
import { OperationalQueryActivityType } from "../operational-query.constants";

/**
 * Append-only activity log for Operational Queries.
 * Separate from DMS fundraising Events (`/events`).
 */
@Entity("operational_query_activities")
@Index("idx_oqa_query", ["operational_query_id"])
@Index("idx_oqa_type", ["activity_type"])
export class OperationalQueryActivity extends BaseEntity {
  @Column({ type: "int" })
  operational_query_id: number;

  @ManyToOne(() => OperationalQuery, (q) => q.activities, {
    onDelete: "CASCADE",
  })
  @JoinColumn({ name: "operational_query_id" })
  operational_query: OperationalQuery;

  @Column({ type: "varchar", length: 64 })
  activity_type: OperationalQueryActivityType | string;

  @Column({ type: "int", nullable: true, default: null })
  actor_id: number | null;

  @ManyToOne(() => User, { nullable: true, onDelete: "SET NULL" })
  @JoinColumn({ name: "actor_id" })
  actor: User | null;

  @Column({ type: "text", nullable: true, default: null })
  message: string | null;

  @Column({ type: "jsonb", nullable: true, default: null })
  meta: Record<string, unknown> | null;
}
