import { Entity, Column, Index } from "typeorm";
import { BaseEntity } from "../../utils/base_utils/entities/baseEntity";
import {
  INITIATIVE_TYPE_NEW,
  InitiativeType,
} from "../initiative.constants";

@Entity("initiatives")
@Index("idx_initiatives_type", ["type"])
@Index("idx_initiatives_status", ["status"])
export class Initiative extends BaseEntity {
  @Column({ type: "varchar", length: 255 })
  title: string;

  /** new_initiative | ongoing_system */
  @Column({ type: "varchar", length: 32, default: INITIATIVE_TYPE_NEW })
  type: InitiativeType | string;

  /** One or more of MTJF, AAS Lab, AAS Clinics, Alhasanain College. */
  @Column({ type: "jsonb", default: [] })
  entities: string[];

  @Column({ type: "varchar", length: 160 })
  owner: string;

  @Column({ type: "int", nullable: true, default: null })
  owner_id: number | null;

  @Column({ type: "text", nullable: true, default: null })
  outcome: string | null;

  @Column({ type: "date", nullable: true, default: null })
  start_date: string | null;

  @Column({ type: "date", nullable: true, default: null })
  target_date: string | null;

  @Column({ type: "varchar", length: 40 })
  status: string;

  @Column({ type: "int", nullable: true, default: null })
  pct: number | null;

  @Column({ type: "varchar", length: 500, nullable: true, default: null })
  support: string | null;

  @Column({ type: "varchar", length: 500, nullable: true, default: null })
  measure: string | null;

  @Column({ type: "text", nullable: true, default: null })
  remarks: string | null;

  @Column({ type: "varchar", length: 255, nullable: true, default: null })
  vendor: string | null;

  @Column({ type: "varchar", length: 80, default: "Monthly" })
  review_cycle: string;
}
