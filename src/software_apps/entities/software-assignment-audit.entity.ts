import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from "typeorm";

@Entity("software_assignment_audits")
export class SoftwareAssignmentAudit {
  @PrimaryGeneratedColumn()
  id: number;

  @Index()
  @Column({ type: "int" })
  user_id: number;

  @Index()
  @Column({ type: "int" })
  software_app_id: number;

  @Column({ type: "varchar", length: 64 })
  action: string;

  @Column({ type: "jsonb", nullable: true })
  previous_state: Record<string, any> | null;

  @Column({ type: "jsonb", nullable: true })
  new_state: Record<string, any> | null;

  @Column({ type: "int", nullable: true })
  changed_by: number | null;

  @Column({ type: "text", nullable: true })
  note: string | null;

  @CreateDateColumn({ type: "timestamp" })
  created_at: Date;
}
