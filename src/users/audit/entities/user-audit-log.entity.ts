import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
} from "typeorm";
import { User } from "../../user.entity";
import { UserAuditChange } from "../user-audit.types";

/**
 * Additive user change history. Does not alter the users table.
 * Secrets (password hashes/enc) are never stored in changes.
 */
@Entity("user_audit_logs")
@Index("idx_user_audit_logs_user_id", ["user_id"])
@Index("idx_user_audit_logs_created_at", ["created_at"])
export class UserAuditLog {
  @PrimaryGeneratedColumn("increment")
  id: number;

  @Column({ type: "int" })
  user_id: number;

  @ManyToOne(() => User, { onDelete: "CASCADE" })
  @JoinColumn({ name: "user_id" })
  user: User;

  @Column({ type: "varchar", length: 40 })
  action: string;

  @Column({ type: "varchar", length: 40, default: "staff_ui" })
  source: string;

  @Column({ type: "jsonb", default: [] })
  changes: UserAuditChange[];

  @Column({ type: "int", nullable: true })
  performed_by_id: number | null;

  @ManyToOne(() => User, { nullable: true, onDelete: "SET NULL" })
  @JoinColumn({ name: "performed_by_id" })
  performed_by: User | null;

  @Column({ type: "jsonb", nullable: true })
  metadata: Record<string, unknown> | null;

  @CreateDateColumn({ type: "timestamptz", default: () => "CURRENT_TIMESTAMP" })
  created_at: Date;
}
