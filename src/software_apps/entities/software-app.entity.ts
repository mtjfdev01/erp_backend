import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  OneToMany,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from "typeorm";
import { UserSoftwareAssignment } from "./user-software-assignment.entity";

export enum SoftwareAppStatus {
  ACTIVE = "active",
  INACTIVE = "inactive",
  UNAVAILABLE = "unavailable",
}

@Entity("software_apps")
export class SoftwareApp {
  @PrimaryGeneratedColumn()
  id: number;

  /** Stable internal app ID used for assignments (not the OIDC client id). */
  @Index({ unique: true })
  @Column({ type: "varchar", length: 64 })
  app_key: string;

  @Column({ type: "varchar", length: 128 })
  display_name: string;

  @Column({ type: "varchar", length: 512, nullable: true })
  icon_url: string | null;

  @Column({ type: "varchar", length: 64, nullable: true })
  icon_key: string | null;

  /** Launch URL; null/empty means not configured — do not offer launch. */
  @Column({ type: "varchar", length: 1024, nullable: true })
  launch_url: string | null;

  @Column({
    type: "enum",
    enum: SoftwareAppStatus,
    default: SoftwareAppStatus.UNAVAILABLE,
  })
  status: SoftwareAppStatus;

  /** OIDC client id for this app (sign-in), separate from app_key. */
  @Column({ type: "varchar", length: 128, nullable: true })
  oidc_client_id: string | null;

  @Column({ type: "varchar", length: 1024, nullable: true })
  oidc_callback_url: string | null;

  @Column({ type: "int", default: 100 })
  sort_order: number;

  @Column({ type: "text", nullable: true })
  notes: string | null;

  @OneToMany(() => UserSoftwareAssignment, (a) => a.software_app)
  assignments: UserSoftwareAssignment[];

  @CreateDateColumn({ type: "timestamp" })
  created_at: Date;

  @UpdateDateColumn({ type: "timestamp" })
  updated_at: Date;
}
