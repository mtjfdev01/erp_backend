import { Entity, Column, ManyToOne, JoinColumn, Index } from "typeorm";
import { BaseEntity } from "../../utils/base_utils/entities/baseEntity";
import { User } from "../../users/user.entity";
import { Task } from "../../tasks/entities/task.entity";
import { Initiative } from "./initiative.entity";
import { OperationalQuery } from "../../dms/operational_queries/entities/operational-query.entity";

@Entity("work_logs")
@Index("idx_work_logs_user_started", ["user_id", "started_at"])
@Index("idx_work_logs_task", ["task_id"])
@Index("idx_work_logs_initiative", ["initiative_id"])
export class WorkLog extends BaseEntity {
  @ManyToOne(() => User, { nullable: false, onDelete: "CASCADE" })
  @JoinColumn({ name: "user_id" })
  user: User;

  @Column({ type: "int" })
  user_id: number;

  /** Optional link to an Admin Task. */
  @ManyToOne(() => Task, { nullable: true, onDelete: "SET NULL" })
  @JoinColumn({ name: "task_id" })
  task: Task | null;

  @Column({ type: "int", nullable: true })
  task_id: number | null;

  /** Optional link to an initiative or ongoing system. Null on older logs. */
  @ManyToOne(() => Initiative, { nullable: true, onDelete: "SET NULL" })
  @JoinColumn({ name: "initiative_id" })
  initiative: Initiative | null;

  @Column({ type: "int", nullable: true, default: null })
  initiative_id: number | null;

  /**
   * initiative = time spent on an initiative or system.
   * general = General / Admin. Null on logs saved before this field existed.
   */
  @Column({ type: "varchar", length: 20, nullable: true, default: null })
  work_scope: string | null;

  /** Optional operational query this support time belongs to. */
  @ManyToOne(() => OperationalQuery, { nullable: true, onDelete: "SET NULL" })
  @JoinColumn({ name: "operational_query_id" })
  operational_query: OperationalQuery | null;

  @Column({ type: "int", nullable: true, default: null })
  operational_query_id: number | null;

  /** Free-text description of the work. */
  @Column({ type: "text", nullable: true })
  description: string | null;

  @Column({ type: "timestamp" })
  started_at: Date;

  @Column({ type: "timestamp" })
  ended_at: Date;

  /** Stored duration in seconds (ended_at - started_at). */
  @Column({ type: "int", default: 0 })
  duration_seconds: number;
}
