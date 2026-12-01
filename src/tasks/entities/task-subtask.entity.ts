import {
  Entity,
  Column,
  ManyToOne,
  OneToMany,
  JoinColumn,
  PrimaryGeneratedColumn,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
} from "typeorm";
import { Task, TaskPriority, TaskStatus } from "./task.entity";
import { User } from "../../users/user.entity";

@Entity("task_subtasks")
export class TaskSubtask {
  @PrimaryGeneratedColumn("increment")
  id: number;

  @Index("idx_task_subtasks_task_id")
  @Column({ type: "int" })
  task_id: number;

  @ManyToOne(() => Task, (task) => task.subtasks, {
    nullable: false,
    onDelete: "RESTRICT",
  })
  @JoinColumn({ name: "task_id" })
  task: Task;

  @Index("idx_task_subtasks_parent_subtask_id")
  @Column({ type: "int", nullable: true })
  parent_subtask_id: number | null;

  @ManyToOne(() => TaskSubtask, (subtask) => subtask.children, {
    nullable: true,
    onDelete: "RESTRICT",
  })
  @JoinColumn({ name: "parent_subtask_id" })
  parent_subtask: TaskSubtask | null;

  @OneToMany(() => TaskSubtask, (subtask) => subtask.parent_subtask)
  children: TaskSubtask[];

  @Column({ type: "varchar" })
  title: string;

  @Column({ type: "text", nullable: true })
  description: string;

  @Column({
    type: "enum",
    enum: TaskStatus,
    default: TaskStatus.OPEN,
  })
  status: TaskStatus;

  @Column({
    type: "enum",
    enum: TaskPriority,
    default: TaskPriority.MEDIUM,
  })
  priority: TaskPriority;

  /**
   * Depth in the hierarchy:
   * 1 = Direct subtask of root task (Level 2 overall)
   * 2 = Nested subtask (Level 3 overall)
   * 3 = Level 4 subtask (Level 4 overall, max depth permitted)
   */
  @Column({ type: "int", default: 1 })
  depth: number;

  @Column({ type: "int", array: true, nullable: true })
  assigned_user_ids: number[];

  @Column({ type: "jsonb", nullable: true })
  assigned_users_meta: Array<{
    user_id: number;
    department?: string;
    first_name?: string;
    last_name?: string;
    email?: string;
  }>;

  @Column({ type: "date", nullable: true })
  start_date: Date;

  @Column({ type: "date", nullable: true })
  due_date: Date;

  @Column({ type: "date", nullable: true })
  completed_date: Date;

  @Column({ type: "int", default: 0 })
  progress: number;

  @Column({ type: "text", array: true, nullable: true })
  mov_items: string[];

  @Column({ type: "text", nullable: true })
  last_progress_notes: string;

  @Column({ type: "int", nullable: true })
  created_by_id: number;

  @ManyToOne(() => User, { nullable: true, onDelete: "SET NULL" })
  @JoinColumn({ name: "created_by_id" })
  created_by: User;

  @Column({ type: "int", nullable: true })
  updated_by_id: number;

  @ManyToOne(() => User, { nullable: true, onDelete: "SET NULL" })
  @JoinColumn({ name: "updated_by_id" })
  updated_by: User;

  @CreateDateColumn({ type: "timestamp", default: () => "CURRENT_TIMESTAMP" })
  created_at: Date;

  @UpdateDateColumn({ type: "timestamp", default: () => "CURRENT_TIMESTAMP" })
  updated_at: Date;
}
