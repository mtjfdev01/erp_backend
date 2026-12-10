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

/**
 * Maps an OIDC issuer+subject to an existing central User.
 * Additive only — never recreates or renumbers users.id.
 * Ambiguous matches must not auto-merge; leave unlinked for admin review.
 */
@Entity("central_identity_links")
@Unique(["issuer", "subject"])
export class CentralIdentityLink {
  @PrimaryGeneratedColumn()
  id: number;

  @Index()
  @Column({ type: "int" })
  user_id: number;

  @ManyToOne(() => User, { onDelete: "RESTRICT" })
  @JoinColumn({ name: "user_id" })
  user: User;

  @Column({ type: "varchar", length: 512 })
  issuer: string;

  @Column({ type: "varchar", length: 256 })
  subject: string;

  @Column({ type: "varchar", length: 256, nullable: true })
  email_at_link: string | null;

  @Column({ type: "boolean", default: true })
  is_verified: boolean;

  @CreateDateColumn({ type: "timestamp" })
  created_at: Date;

  @UpdateDateColumn({ type: "timestamp" })
  updated_at: Date;
}
