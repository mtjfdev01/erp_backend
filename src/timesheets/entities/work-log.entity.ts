import { Entity, Column, ManyToOne, JoinColumn, Index } from "typeorm";
import { BaseEntity } from "../../utils/base_utils/entities/baseEntity";
import { User } from "../../users/user.entity";
import { Task } from "../../tasks/entities/task.entity";

@Entity("work_logs")
@Index("idx_work_logs_user_started", ["user_id", "started_at"])
@Index("idx_work_logs_task", ["task_id"])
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

  /**
   * Free-text description of the work.
   * Required when task_id is null; optional note when a task is linked.
   */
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
