import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { DataSource, In, Repository } from "typeorm";
import { Donor } from "../donor/entities/donor.entity";
import { DonorMerge } from "./entities/donor-merge.entity";
import { User } from "src/users/user.entity";
import {
  DonorMergeExecuteDto,
  DonorMergeFindDuplicatesDto,
  DonorMergePreviewDto,
} from "./dto/donor-merge.dto";

/** Profile fields the user can pick from master vs secondary. */
export const DONOR_MERGE_PICKABLE_FIELDS = [
  "name",
  "first_name",
  "last_name",
  "email",
  "phone",
  "cnic",
  "address",
  "city",
  "country",
  "postal_code",
  "notes",
  "source",
  "date_of_birth",
  "donor_type",
  "business_type",
  "area_of_interest",
] as const;

type PickableField = (typeof DONOR_MERGE_PICKABLE_FIELDS)[number];

/** Tables with a numeric donor_id FK we re-point on merge. */
const DONOR_FK_TABLES: Array<{ table: string; column?: string }> = [
  { table: "donations" },
  { table: "recurring_donations" },
  { table: "recurring_donation_plans" },
  { table: "manual_recurring_pledges" },
  { table: "donor_interactions" },
  { table: "donor_followups" },
  { table: "communication_logs" },
  { table: "donor_pipeline_stage_history" },
  { table: "donor_audit_logs" },
  { table: "donor_organization_affiliations" },
  { table: "user_donors" },
  { table: "recurring_reminder_logs" },
];

function normPhone(v: unknown): string {
  return String(v || "").replace(/\D/g, "");
}

function normEmail(v: unknown): string {
  return String(v || "").trim().toLowerCase();
}

function normCnic(v: unknown): string {
  return String(v || "").replace(/\D/g, "");
}

function normName(v: unknown): string {
  return String(v || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function donorLabel(d: Donor): string {
  return (
    [d.name, [d.first_name, d.last_name].filter(Boolean).join(" ")]
      .filter(Boolean)[0] ||
    d.email ||
    d.phone ||
    `Donor #${d.id}`
  );
}

function snapshotDonor(d: Donor): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of DONOR_MERGE_PICKABLE_FIELDS) {
    out[f] = (d as any)[f] ?? null;
  }
  out.id = d.id;
  out.total_donated = d.total_donated;
  out.donation_count = d.donation_count;
  out.last_donation_date = d.last_donation_date;
  out.is_archived = d.is_archived;
  out.is_active = d.is_active;
  out.alternate_contacts = d.alternate_contacts;
  out.merged_into_donor_id = d.merged_into_donor_id;
  return out;
}

@Injectable()
export class DonorMergesService {
  private readonly logger = new Logger(DonorMergesService.name);

  constructor(
    @InjectRepository(Donor)
    private readonly donorRepo: Repository<Donor>,
    @InjectRepository(DonorMerge)
    private readonly mergeRepo: Repository<DonorMerge>,
    private readonly dataSource: DataSource,
  ) {}

  private assertActiveDonor(d: Donor | null, id: number): Donor {
    if (!d || d.is_archived) {
      throw new NotFoundException(`Donor #${id} not found`);
    }
    if (d.merged_into_donor_id) {
      throw new BadRequestException(
        `Donor #${id} is already merged into #${d.merged_into_donor_id}`,
      );
    }
    return d;
  }

  async findDuplicates(dto: DonorMergeFindDuplicatesDto = {}) {
    const page = Math.max(1, Number(dto.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(dto.pageSize) || 20));
    const matchRaw = String(dto.match_by || "phone,email,cnic")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    const usePhone = matchRaw.includes("phone");
    const useEmail = matchRaw.includes("email");
    const useCnic = matchRaw.includes("cnic");
    const useName = matchRaw.includes("name");

    const donors = await this.donorRepo
      .createQueryBuilder("d")
      .where("d.is_archived = false")
      .andWhere("d.merged_into_donor_id IS NULL")
      .orderBy("d.id", "ASC")
      .getMany();

    type Bucket = { key: string; reason: string; donors: Donor[] };
    const buckets = new Map<string, Bucket>();

    const add = (key: string, reason: string, d: Donor) => {
      if (!key) return;
      const full = `${reason}:${key}`;
      const existing = buckets.get(full);
      if (existing) {
        if (!existing.donors.some((x) => x.id === d.id)) existing.donors.push(d);
      } else {
        buckets.set(full, { key, reason, donors: [d] });
      }
    };

    for (const d of donors) {
      if (usePhone) {
        const p = normPhone(d.phone);
        if (p.length >= 7) add(p, "phone", d);
      }
      if (useEmail) {
        const e = normEmail(d.email);
        if (e.includes("@")) add(e, "email", d);
      }
      if (useCnic) {
        const c = normCnic(d.cnic);
        if (c.length >= 10) add(c, "cnic", d);
      }
      if (useName) {
        const n = normName(d.name || `${d.first_name || ""} ${d.last_name || ""}`);
        if (n.length >= 4) add(n, "name", d);
      }
    }

    const groups = Array.from(buckets.values())
      .filter((b) => b.donors.length >= 2)
      .map((b) => ({
        match_reason: b.reason,
        match_value: b.key,
        donor_count: b.donors.length,
        donors: b.donors.map((d) => ({
          id: d.id,
          name: donorLabel(d),
          email: d.email,
          phone: d.phone,
          cnic: d.cnic,
          city: d.city,
          source: d.source,
          total_donated: d.total_donated,
          donation_count: d.donation_count,
          created_at: d.created_at,
        })),
      }))
      .sort((a, b) => b.donor_count - a.donor_count || a.match_reason.localeCompare(b.match_reason));

    const totalItems = groups.length;
    const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
    const start = (page - 1) * pageSize;
    const data = groups.slice(start, start + pageSize);

    return {
      data,
      pagination: { page, pageSize, totalItems, totalPages },
    };
  }

  private async countRelated(donorId: number) {
    const counts: Record<string, number> = {};
    for (const { table, column } of DONOR_FK_TABLES) {
      const col = column || "donor_id";
      try {
        const rows = await this.dataSource.query(
          `SELECT COUNT(*)::int AS c FROM "${table}" WHERE "${col}" = $1`,
          [donorId],
        );
        counts[table] = Number(rows?.[0]?.c || 0);
      } catch (err: any) {
        this.logger.warn(
          `countRelated skip ${table}: ${err?.message || err}`,
        );
        counts[table] = 0;
      }
    }
    return counts;
  }

  async preview(dto: DonorMergePreviewDto) {
    const masterId = Number(dto.master_donor_id);
    const secondaryId = Number(dto.secondary_donor_id);
    if (masterId === secondaryId) {
      throw new BadRequestException("Master and secondary must be different");
    }
    const [master, secondary] = await Promise.all([
      this.donorRepo.findOne({ where: { id: masterId } }),
      this.donorRepo.findOne({ where: { id: secondaryId } }),
    ]);
    this.assertActiveDonor(master, masterId);
    this.assertActiveDonor(secondary, secondaryId);

    const fields = DONOR_MERGE_PICKABLE_FIELDS.map((field) => {
      const masterVal = (master as any)[field] ?? null;
      const secondaryVal = (secondary as any)[field] ?? null;
      const chosenId =
        dto.field_choices?.[field] != null
          ? Number(dto.field_choices[field])
          : masterVal != null && String(masterVal).trim() !== ""
            ? masterId
            : secondaryVal != null && String(secondaryVal).trim() !== ""
              ? secondaryId
              : masterId;
      const chosenVal =
        chosenId === secondaryId ? secondaryVal : masterVal;
      return {
        field,
        master_value: masterVal,
        secondary_value: secondaryVal,
        chosen_donor_id: chosenId,
        chosen_value: chosenVal,
        differs:
          String(masterVal ?? "").trim() !== String(secondaryVal ?? "").trim(),
      };
    });

    const altPhones: string[] = [];
    const altEmails: string[] = [];
    const mPhone = normPhone(master.phone);
    const sPhone = normPhone(secondary.phone);
    if (sPhone && sPhone !== mPhone) altPhones.push(String(secondary.phone));
    const mEmail = normEmail(master.email);
    const sEmail = normEmail(secondary.email);
    if (sEmail && sEmail !== mEmail) altEmails.push(String(secondary.email));

    return {
      master: {
        id: master.id,
        label: donorLabel(master),
        ...snapshotDonor(master),
        related_counts: await this.countRelated(masterId),
      },
      secondary: {
        id: secondary.id,
        label: donorLabel(secondary),
        ...snapshotDonor(secondary),
        related_counts: await this.countRelated(secondaryId),
      },
      fields,
      pickable_fields: [...DONOR_MERGE_PICKABLE_FIELDS],
      alternate_contacts: {
        phones: altPhones,
        emails: altEmails,
      },
    };
  }

  async execute(dto: DonorMergeExecuteDto, user?: User) {
    const masterId = Number(dto.master_donor_id);
    const secondaryId = Number(dto.secondary_donor_id);
    if (masterId === secondaryId) {
      throw new BadRequestException("Master and secondary must be different");
    }

    return this.dataSource.transaction(async (manager) => {
      const donorRepo = manager.getRepository(Donor);
      const mergeRepo = manager.getRepository(DonorMerge);

      const master = await donorRepo.findOne({ where: { id: masterId } });
      const secondary = await donorRepo.findOne({
        where: { id: secondaryId },
      });
      this.assertActiveDonor(master, masterId);
      this.assertActiveDonor(secondary, secondaryId);

      const masterSnap = snapshotDonor(master);
      const secondarySnap = snapshotDonor(secondary);

      const choices: Record<string, number> = {};
      for (const field of DONOR_MERGE_PICKABLE_FIELDS) {
        const pick = Number(dto.field_choices?.[field] ?? masterId);
        choices[field] = pick === secondaryId ? secondaryId : masterId;
        const val =
          choices[field] === secondaryId
            ? (secondary as any)[field]
            : (master as any)[field];
        (master as any)[field] = val ?? null;
      }

      // Preserve secondary contacts that differ
      const phones = new Set<string>(
        Array.isArray(master.alternate_contacts?.phones)
          ? master.alternate_contacts.phones
          : [],
      );
      const emails = new Set<string>(
        Array.isArray(master.alternate_contacts?.emails)
          ? master.alternate_contacts.emails
          : [],
      );
      const mPhone = normPhone(master.phone);
      const sPhone = normPhone(secondary.phone);
      if (sPhone && sPhone !== mPhone && secondary.phone) {
        phones.add(String(secondary.phone).trim());
      }
      const mEmail = normEmail(master.email);
      const sEmail = normEmail(secondary.email);
      if (sEmail && sEmail !== mEmail && secondary.email) {
        emails.add(String(secondary.email).trim());
      }
      const alt = {
        phones: Array.from(phones),
        emails: Array.from(emails),
      };
      master.alternate_contacts = alt;

      // Aggregate donation stats
      master.total_donated =
        Number(master.total_donated || 0) + Number(secondary.total_donated || 0);
      master.donation_count =
        Number(master.donation_count || 0) +
        Number(secondary.donation_count || 0);
      const mLast = master.last_donation_date
        ? new Date(master.last_donation_date).getTime()
        : 0;
      const sLast = secondary.last_donation_date
        ? new Date(secondary.last_donation_date).getTime()
        : 0;
      if (sLast > mLast) {
        master.last_donation_date = secondary.last_donation_date;
      }
      if (secondary.recurring) master.recurring = true;
      if (secondary.multi_time_donor || master.donation_count > 1) {
        master.multi_time_donor = true;
      }

      const moved_records: Record<string, { count: number; ids: number[] }> =
        {};

      for (const { table, column } of DONOR_FK_TABLES) {
        const col = column || "donor_id";
        try {
          const idRows = await manager.query(
            `SELECT id FROM "${table}" WHERE "${col}" = $1`,
            [secondaryId],
          );
          const ids = (idRows || [])
            .map((r: any) => Number(r.id))
            .filter((n: number) => Number.isFinite(n) && n > 0);

          if (ids.length) {
            // user_donors has unique (user_id, donor_id) — skip conflicts
            if (table === "user_donors") {
              await manager.query(
                `DELETE FROM "${table}" ud
                 WHERE ud."${col}" = $1
                   AND EXISTS (
                     SELECT 1 FROM "${table}" x
                     WHERE x.user_id = ud.user_id AND x."${col}" = $2
                   )`,
                [secondaryId, masterId],
              );
            }
            if (table === "donor_organization_affiliations") {
              // best-effort: move remaining
            }
            await manager.query(
              `UPDATE "${table}" SET "${col}" = $1 WHERE "${col}" = $2`,
              [masterId, secondaryId],
            );
          }
          moved_records[table] = { count: ids.length, ids };
        } catch (err: any) {
          this.logger.warn(
            `merge move skip ${table}: ${err?.message || err}`,
          );
          moved_records[table] = { count: 0, ids: [] };
        }
      }

      const now = new Date();
      secondary.merged_into_donor_id = masterId;
      secondary.merged_at = now;
      secondary.is_active = false;
      // Soft-merge only — keep profile readable for audit / banner (lists exclude via merged_into_donor_id)
      secondary.is_archived = false;
      secondary.updated_by = user || null;

      master.updated_by = user || null;

      await donorRepo.save(master);
      await donorRepo.save(secondary);

      const merge = mergeRepo.create({
        master_donor_id: masterId,
        secondary_donor_id: secondaryId,
        status: "completed",
        field_choices: choices,
        master_snapshot: masterSnap,
        secondary_snapshot: secondarySnap,
        moved_records,
        alternate_contacts_kept: alt,
        notes: dto.notes || null,
        merged_by_id: user?.id ?? null,
        merged_at: now,
      });
      const saved = await mergeRepo.save(merge);
      return this.findOne(saved.id);
    });
  }

  async findOne(id: number) {
    const row = await this.mergeRepo.findOne({
      where: { id, is_archived: false },
      relations: ["master_donor", "secondary_donor", "merged_by", "unmerged_by"],
    });
    if (!row) throw new NotFoundException("Merge record not found");
    return {
      ...row,
      master_label: row.master_donor
        ? donorLabel(row.master_donor)
        : `Donor #${row.master_donor_id}`,
      secondary_label: row.secondary_donor
        ? donorLabel(row.secondary_donor)
        : `Donor #${row.secondary_donor_id}`,
      merged_by_name: row.merged_by
        ? [row.merged_by.first_name, row.merged_by.last_name]
            .filter(Boolean)
            .join(" ") || row.merged_by.email
        : null,
    };
  }

  async search(payload: Record<string, any> = {}) {
    const pagination = payload.pagination || {};
    const page = Math.max(1, Number(pagination.page) || 1);
    let pageSize = Number(pagination.pageSize);
    if (!Number.isFinite(pageSize) || pageSize <= 0) pageSize = 20;
    pageSize = Math.min(pageSize, 100);
    const filters = payload.filters || payload;

    const qb = this.mergeRepo
      .createQueryBuilder("m")
      .leftJoinAndSelect("m.master_donor", "master")
      .leftJoinAndSelect("m.secondary_donor", "secondary")
      .leftJoinAndSelect("m.merged_by", "merged_by")
      .where("m.is_archived = false");

    if (filters.status) {
      qb.andWhere("m.status = :status", { status: filters.status });
    }
    if (filters.donor_id) {
      const did = Number(filters.donor_id);
      qb.andWhere(
        "(m.master_donor_id = :did OR m.secondary_donor_id = :did)",
        { did },
      );
    }
    if (filters.search) {
      const term = `%${String(filters.search).trim().toLowerCase()}%`;
      qb.andWhere(
        `(LOWER(COALESCE(master.name, '')) LIKE :term
          OR LOWER(COALESCE(secondary.name, '')) LIKE :term
          OR CAST(m.master_donor_id AS text) LIKE :term
          OR CAST(m.secondary_donor_id AS text) LIKE :term)`,
        { term },
      );
    }

    const totalItems = await qb.getCount();
    const rows = await qb
      .orderBy("m.merged_at", "DESC")
      .addOrderBy("m.id", "DESC")
      .skip((page - 1) * pageSize)
      .take(pageSize)
      .getMany();

    return {
      data: rows.map((row) => ({
        id: row.id,
        status: row.status,
        master_donor_id: row.master_donor_id,
        secondary_donor_id: row.secondary_donor_id,
        master_label: row.master_donor
          ? donorLabel(row.master_donor)
          : `Donor #${row.master_donor_id}`,
        secondary_label: row.secondary_donor
          ? donorLabel(row.secondary_donor)
          : `Donor #${row.secondary_donor_id}`,
        merged_at: row.merged_at,
        unmerged_at: row.unmerged_at,
        merged_by_id: row.merged_by_id,
        moved_records: row.moved_records,
        notes: row.notes,
      })),
      pagination: {
        page,
        pageSize,
        totalItems,
        totalPages: Math.max(1, Math.ceil(totalItems / pageSize)),
      },
    };
  }

  async historyForDonor(donorId: number) {
    const id = Number(donorId);
    if (!Number.isFinite(id) || id <= 0) {
      throw new BadRequestException("Invalid donor id");
    }
    const rows = await this.mergeRepo.find({
      where: [
        { master_donor_id: id, is_archived: false },
        { secondary_donor_id: id, is_archived: false },
      ],
      relations: ["master_donor", "secondary_donor", "merged_by"],
      order: { merged_at: "DESC", id: "DESC" },
    });
    return rows.map((row) => ({
      id: row.id,
      status: row.status,
      role:
        row.master_donor_id === id
          ? "master"
          : row.secondary_donor_id === id
            ? "secondary"
            : "related",
      master_donor_id: row.master_donor_id,
      secondary_donor_id: row.secondary_donor_id,
      master_label: row.master_donor
        ? donorLabel(row.master_donor)
        : `Donor #${row.master_donor_id}`,
      secondary_label: row.secondary_donor
        ? donorLabel(row.secondary_donor)
        : `Donor #${row.secondary_donor_id}`,
      merged_at: row.merged_at,
      unmerged_at: row.unmerged_at,
      moved_records: row.moved_records,
      notes: row.notes,
    }));
  }

  async unmerge(id: number, user?: User) {
    return this.dataSource.transaction(async (manager) => {
      const mergeRepo = manager.getRepository(DonorMerge);
      const donorRepo = manager.getRepository(Donor);
      const merge = await mergeRepo.findOne({
        where: { id, is_archived: false },
      });
      if (!merge) throw new NotFoundException("Merge record not found");
      if (merge.status === "unmerged") {
        throw new BadRequestException("This merge was already unmerged");
      }

      const master = await donorRepo.findOne({
        where: { id: merge.master_donor_id },
      });
      const secondary = await donorRepo.findOne({
        where: { id: merge.secondary_donor_id },
      });
      if (!master || !secondary) {
        throw new BadRequestException(
          "Cannot unmerge — master or secondary donor missing",
        );
      }

      const moved = merge.moved_records || {};
      for (const { table, column } of DONOR_FK_TABLES) {
        const col = column || "donor_id";
        const info = moved[table];
        const ids = Array.isArray(info?.ids) ? info.ids : [];
        if (!ids.length) continue;
        try {
          await manager.query(
            `UPDATE "${table}" SET "${col}" = $1 WHERE id = ANY($2::int[]) AND "${col}" = $3`,
            [merge.secondary_donor_id, ids, merge.master_donor_id],
          );
        } catch (err: any) {
          this.logger.warn(
            `unmerge move skip ${table}: ${err?.message || err}`,
          );
        }
      }

      // Restore secondary profile from snapshot (best-effort)
      const snap = merge.secondary_snapshot || {};
      for (const field of DONOR_MERGE_PICKABLE_FIELDS) {
        if (Object.prototype.hasOwnProperty.call(snap, field)) {
          (secondary as any)[field] = snap[field];
        }
      }
      secondary.merged_into_donor_id = null;
      secondary.merged_at = null;
      secondary.is_archived = false;
      secondary.is_active = true;
      secondary.updated_by = user || null;

      // Restore master pickable fields from master snapshot
      const mSnap = merge.master_snapshot || {};
      for (const field of DONOR_MERGE_PICKABLE_FIELDS) {
        if (Object.prototype.hasOwnProperty.call(mSnap, field)) {
          (master as any)[field] = mSnap[field];
        }
      }
      if (mSnap.alternate_contacts !== undefined) {
        master.alternate_contacts = mSnap.alternate_contacts as any;
      }
      if (mSnap.total_donated != null) {
        master.total_donated = Number(mSnap.total_donated) as any;
      }
      if (mSnap.donation_count != null) {
        master.donation_count = Number(mSnap.donation_count) as any;
      }
      master.updated_by = user || null;

      await donorRepo.save(secondary);
      await donorRepo.save(master);

      merge.status = "unmerged";
      merge.unmerged_at = new Date();
      merge.unmerged_by_id = user?.id ?? null;
      await mergeRepo.save(merge);

      return this.findOne(merge.id);
    });
  }
}
