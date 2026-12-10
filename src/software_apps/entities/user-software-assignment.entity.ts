import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  Unique,
  UpdateDateColumn,
} from "typeorm";
import { User } from "../../users/user.entity";
import { SoftwareApp } from "./software-app.entity";

export enum SoftwareLinkStatus {
  PENDING_SETUP = "pending_setup",
  READY = "ready",
  FAILED = "failed",
}

/**
 * Additive assignment of a central User to a registered software app.
 * Does not alter the users table. Unique (user_id, software_app_id) —
 * deactivate with is_active=false instead of deleting (safe retries).
 */
@Entity("user_software_assignments")
@Unique(["user_id", "software_app_id"])
export class UserSoftwareAssignment {
  @PrimaryGeneratedColumn()
  id: number;

  @Index()
  @Column({ type: "int" })
  user_id: number;

  @ManyToOne(() => User, { onDelete: "RESTRICT" })
  @JoinColumn({ name: "user_id" })
  user: User;

  @Index()
  @Column({ type: "int" })
  software_app_id: number;

  @ManyToOne(() => SoftwareApp, (app) => app.assignments, {
    onDelete: "RESTRICT",
  })
  @JoinColumn({ name: "software_app_id" })
  software_app: SoftwareApp;

  /** Assigned vs deactivated. Soft flag — row retained for audit/idempotency. */
  @Column({ default: true })
  is_active: boolean;

  @Column({
    type: "enum",
    enum: SoftwareLinkStatus,
    default: SoftwareLinkStatus.PENDING_SETUP,
  })
  link_status: SoftwareLinkStatus;

  /** Optional local app user id / subject once linked. */
  @Column({ type: "varchar", length: 128, nullable: true })
  local_user_ref: string | null;

  @Column({ type: "text", nullable: true })
  link_notes: string | null;

  @Column({ type: "int", nullable: true })
  assigned_by: number | null;

  @Column({ type: "timestamp", nullable: true })
  assigned_at: Date | null;

  @Column({ type: "int", nullable: true })
  deactivated_by: number | null;

  @Column({ type: "timestamp", nullable: true })
  deactivated_at: Date | null;

  @CreateDateColumn({ type: "timestamp" })
  created_at: Date;

  @UpdateDateColumn({ type: "timestamp" })
  updated_at: Date;
}
