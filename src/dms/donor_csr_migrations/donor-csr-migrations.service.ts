import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { DataSource, Repository } from "typeorm";
import { Donor, DonorType } from "../donor/entities/donor.entity";
import { Organization } from "../organizations/entities/organization.entity";
import { CsrPoc } from "../organizations/entities/csr-poc.entity";
import {
  DonorOrganizationAffiliation,
  OrganizationAffiliationRole,
} from "../organizations/entities/donor-organization-affiliation.entity";
import { User } from "src/users/user.entity";
import {
  DonorCsrMigration,
  DonorCsrMigrationMode,
} from "./entities/donor-csr-migration.entity";
import {
  DonorCsrMigrationExecuteDto,
  DonorCsrMigrationPreviewDto,
  DonorCsrMigrationSearchDto,
} from "./dto/donor-csr-migration.dto";
import { DEFAULT_POC_TYPE } from "../organizations/constants/poc-types.constants";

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
  return {
    id: d.id,
    name: d.name,
    first_name: d.first_name,
    last_name: d.last_name,
    email: d.email,
    phone: d.phone,
    cnic: d.cnic,
    address: d.address,
    city: d.city,
    country: d.country,
    donor_type: d.donor_type,
    business_type: d.business_type,
    business_type_other: d.business_type_other,
    area_of_interest: d.area_of_interest,
    source: d.source,
    total_donated: d.total_donated,
    donation_count: d.donation_count,
    last_donation_date: d.last_donation_date,
    is_active: d.is_active,
    is_archived: d.is_archived,
  };
}

@Injectable()
export class DonorCsrMigrationsService {
  private readonly logger = new Logger(DonorCsrMigrationsService.name);

  constructor(
    @InjectRepository(Donor)
    private readonly donorRepo: Repository<Donor>,
    @InjectRepository(Organization)
    private readonly orgRepo: Repository<Organization>,
    @InjectRepository(CsrPoc)
    private readonly pocRepo: Repository<CsrPoc>,
    @InjectRepository(DonorCsrMigration)
    private readonly migrationRepo: Repository<DonorCsrMigration>,
    private readonly dataSource: DataSource,
  ) {}

  private assertConvertibleDonor(d: Donor | null, id: number): Donor {
    if (!d || d.is_archived) {
      throw new NotFoundException(`Donor #${id} not found`);
    }
    if (d.merged_into_donor_id) {
      throw new BadRequestException(
        `Donor #${id} is already merged into #${d.merged_into_donor_id}`,
      );
    }
    if (d.migrated_to_csr_donor_id) {
      throw new BadRequestException(
        `Donor #${id} is already converted to CSR donor #${d.migrated_to_csr_donor_id}`,
      );
    }
    if (d.donor_type === DonorType.CSR) {
      throw new BadRequestException(
        `Donor #${id} is already marked as a CSR contact type`,
      );
    }
    return d;
  }

  private async countDonationsForDonor(donorId: number) {
    try {
      const rows = await this.dataSource.query(
        `SELECT COUNT(*)::int AS c
         FROM "donations"
         WHERE "donor_id" = $1
           AND COALESCE("is_archived", false) = false
           AND "organization_id" IS NULL`,
        [donorId],
      );
      return Number(rows?.[0]?.c || 0);
    } catch (err: any) {
      this.logger.warn(`countDonationsForDonor: ${err?.message || err}`);
      return 0;
    }
  }

  async preview(dto: DonorCsrMigrationPreviewDto) {
    const sourceId = Number(dto.source_donor_id);
    const mode: DonorCsrMigrationMode =
      dto.mode === "attach_existing" ? "attach_existing" : "create_new";

    const source = this.assertConvertibleDonor(
      await this.donorRepo.findOne({ where: { id: sourceId } }),
      sourceId,
    );

    let targetOrg: Organization | null = null;
    if (mode === "attach_existing") {
      const csrId = Number(dto.csr_donor_id);
      if (!Number.isFinite(csrId) || csrId <= 0) {
        throw new BadRequestException(
          "csr_donor_id is required when attaching to an existing CSR donor",
        );
      }
      targetOrg = await this.orgRepo.findOne({
        where: { id: csrId, is_archived: false },
      });
      if (!targetOrg) {
        throw new NotFoundException(`CSR donor #${csrId} not found`);
      }
    }

    const donationCount = await this.countDonationsForDonor(sourceId);
    const existingPoc = await this.pocRepo.findOne({
      where: { legacy_donor_id: sourceId },
    });

    return {
      mode,
      source: {
        id: source.id,
        label: donorLabel(source),
        ...snapshotDonor(source),
        donations_to_repoint: donationCount,
      },
      target_csr: targetOrg
        ? {
            id: targetOrg.id,
            name: targetOrg.name,
            email: targetOrg.email,
            phone: targetOrg.phone,
            city: targetOrg.city,
            country: targetOrg.country,
          }
        : {
            id: null,
            name: donorLabel(source),
            email: source.email || null,
            phone: source.phone || null,
            city: source.city || null,
            country: source.country || null,
            address: source.address || null,
          },
      suggested_poc: {
        name: donorLabel(source),
        email: source.email || null,
        phone: source.phone || null,
        cnic: source.cnic || null,
        existing_poc_id: existingPoc?.id ?? null,
      },
      effects: [
        mode === "create_new"
          ? "Create a new CSR donor (company) from the form values"
          : `Attach to existing CSR donor #${targetOrg?.id}`,
        existingPoc
          ? `Reuse existing POC #${existingPoc.id} linked to this individual`
          : "Create a CSR POC from the individual contact details",
        `Update ${donationCount} donation(s) with organization_id + csr_poc_id so they appear under CSR`,
        "Mark the individual donor as converted (hidden from normal donor lists)",
      ],
    };
  }

  async execute(dto: DonorCsrMigrationExecuteDto, user?: User) {
    const sourceId = Number(dto.source_donor_id);
    const mode: DonorCsrMigrationMode =
      dto.mode === "attach_existing" ? "attach_existing" : "create_new";

    return this.dataSource.transaction(async (manager) => {
      const donorRepo = manager.getRepository(Donor);
      const orgRepo = manager.getRepository(Organization);
      const pocRepo = manager.getRepository(CsrPoc);
      const affiliationRepo = manager.getRepository(DonorOrganizationAffiliation);
      const migrationRepo = manager.getRepository(DonorCsrMigration);

      const source = this.assertConvertibleDonor(
        await donorRepo.findOne({ where: { id: sourceId } }),
        sourceId,
      );
      const sourceSnap = snapshotDonor(source);

      let createdCsrDonor = false;
      let csr: Organization | null = null;

      if (mode === "attach_existing") {
        const csrId = Number(dto.csr_donor_id);
        if (!Number.isFinite(csrId) || csrId <= 0) {
          throw new BadRequestException(
            "csr_donor_id is required when attaching to an existing CSR donor",
          );
        }
        csr = await orgRepo.findOne({
          where: { id: csrId, is_archived: false },
        });
        if (!csr) {
          throw new NotFoundException(`CSR donor #${csrId} not found`);
        }
      } else {
        const name = String(dto.csr_name || donorLabel(source)).trim();
        if (!name) {
          throw new BadRequestException("CSR donor name is required");
        }
        csr = orgRepo.create({
          name,
          registration_number: dto.csr_registration_number?.trim() || null,
          email: (dto.csr_email ?? source.email)?.trim() || null,
          phone: (dto.csr_phone ?? source.phone)?.trim() || null,
          address: (dto.csr_address ?? source.address)?.trim() || null,
          city: (dto.csr_city ?? source.city)?.trim() || null,
          country: (dto.csr_country ?? source.country)?.trim() || null,
          notes: dto.notes?.trim()
            ? `Converted from individual donor #${sourceId}. ${dto.notes.trim()}`
            : `Converted from individual donor #${sourceId}`,
          is_active: true,
          ...(user?.id
            ? { created_by: { id: user.id } as any }
            : {}),
        });
        csr = await orgRepo.save(csr);
        createdCsrDonor = true;
      }

      let createdCsrPoc = false;
      let poc: CsrPoc | null = null;

      if (dto.existing_poc_id) {
        poc = await pocRepo.findOne({
          where: {
            id: Number(dto.existing_poc_id),
            csr_donor_id: csr.id,
            is_archived: false,
          },
        });
        if (!poc) {
          throw new BadRequestException(
            "existing_poc_id does not belong to the selected CSR donor",
          );
        }
        if (!poc.legacy_donor_id) {
          poc.legacy_donor_id = sourceId;
          poc = await pocRepo.save(poc);
        }
      } else {
        const byLegacy = await pocRepo.findOne({
          where: { legacy_donor_id: sourceId },
        });
        if (byLegacy) {
          if (
            byLegacy.csr_donor_id &&
            byLegacy.csr_donor_id !== csr.id
          ) {
            throw new BadRequestException(
              `This individual is already linked as POC #${byLegacy.id} on CSR donor #${byLegacy.csr_donor_id}`,
            );
          }
          byLegacy.csr_donor_id = csr.id;
          byLegacy.is_active = true;
          byLegacy.is_archived = false;
          poc = await pocRepo.save(byLegacy);
        } else {
          if (dto.poc_is_primary !== false) {
            await pocRepo
              .createQueryBuilder()
              .update(CsrPoc)
              .set({ is_primary: false })
              .where("csr_donor_id = :csrId", { csrId: csr.id })
              .andWhere("is_archived = false")
              .andWhere("is_primary = true")
              .execute();
          }
          poc = pocRepo.create({
            type: DEFAULT_POC_TYPE,
            csr_donor_id: csr.id,
            name: String(dto.poc_name || donorLabel(source)).trim(),
            email: source.email || null,
            phone: source.phone || null,
            cnic: source.cnic || null,
            business_type: source.business_type || null,
            business_type_other: source.business_type_other || null,
            area_of_interest: source.area_of_interest || null,
            role: OrganizationAffiliationRole.CONTACT,
            is_primary: dto.poc_is_primary !== false,
            notes: `Converted from individual donor #${sourceId}`,
            legacy_donor_id: sourceId,
            is_active: true,
          });
          poc = await pocRepo.save(poc);
          createdCsrPoc = true;
        }
      }

      // Keep legacy affiliation bridge used by CSR donation scoping
      const existingAff = await affiliationRepo.findOne({
        where: {
          donor_id: sourceId,
          organization_id: csr.id,
          is_archived: false,
        },
      });
      if (!existingAff) {
        await affiliationRepo.save(
          affiliationRepo.create({
            donor_id: sourceId,
            organization_id: csr.id,
            role: OrganizationAffiliationRole.CONTACT,
            is_primary: true,
            notes: `Auto-created by Convert to CSR (#${sourceId} → CSR #${csr.id})`,
          }),
        );
      }

      const donationRows = await manager.query(
        `SELECT id FROM "donations"
         WHERE "donor_id" = $1
           AND COALESCE("is_archived", false) = false
           AND "organization_id" IS NULL`,
        [sourceId],
      );
      const donationIds = (donationRows || [])
        .map((r: any) => Number(r.id))
        .filter((n: number) => Number.isFinite(n) && n > 0);

      if (donationIds.length) {
        await manager.query(
          `UPDATE "donations"
           SET "organization_id" = $1,
               "csr_poc_id" = $2
           WHERE "id" = ANY($3::int[])`,
          [csr.id, poc.id, donationIds],
        );
      }

      const now = new Date();
      source.migrated_to_csr_donor_id = csr.id;
      source.migrated_to_csr_at = now;
      source.donor_type = DonorType.CSR;
      source.is_active = false;
      source.updated_by = user || null;
      await donorRepo.save(source);

      const migration = migrationRepo.create({
        source_donor_id: sourceId,
        csr_donor_id: csr.id,
        csr_poc_id: poc.id,
        mode,
        status: "completed",
        source_snapshot: sourceSnap,
        csr_snapshot: {
          id: csr.id,
          name: csr.name,
          email: csr.email,
          phone: csr.phone,
          city: csr.city,
          country: csr.country,
        },
        moved_records: {
          donations: { count: donationIds.length, ids: donationIds },
        },
        created_csr_donor: createdCsrDonor,
        created_csr_poc: createdCsrPoc,
        notes: dto.notes || null,
        migrated_by_id: user?.id ?? null,
        migrated_at: now,
      });
      const saved = await migrationRepo.save(migration);
      return this.findOne(saved.id);
    });
  }

  async findOne(id: number) {
    const row = await this.migrationRepo.findOne({
      where: { id },
      relations: [
        "source_donor",
        "csr_donor",
        "csr_poc",
        "migrated_by",
        "reversed_by",
      ],
    });
    if (!row) {
      throw new NotFoundException(`CSR conversion #${id} not found`);
    }
    return row;
  }

  async historyForDonor(donorId: number) {
    return this.migrationRepo.find({
      where: { source_donor_id: donorId },
      relations: ["csr_donor", "csr_poc", "migrated_by", "reversed_by"],
      order: { id: "DESC" },
    });
  }

  async search(dto: DonorCsrMigrationSearchDto = {}) {
    const page = Math.max(1, Number(dto.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(dto.pageSize) || 20));
    const status = dto.status || "completed";
    const search = String(dto.search || "").trim();

    const qb = this.migrationRepo
      .createQueryBuilder("m")
      .leftJoinAndSelect("m.source_donor", "source_donor")
      .leftJoinAndSelect("m.csr_donor", "csr_donor")
      .leftJoinAndSelect("m.csr_poc", "csr_poc")
      .leftJoinAndSelect("m.migrated_by", "migrated_by")
      .orderBy("m.id", "DESC");

    if (status !== "all") {
      qb.andWhere("m.status = :status", { status });
    }
    if (search) {
      const term = `%${search}%`;
      qb.andWhere(
        `(CAST(m.source_donor_id AS text) LIKE :term
          OR CAST(m.csr_donor_id AS text) LIKE :term
          OR LOWER(COALESCE(source_donor.name, '')) LIKE LOWER(:term)
          OR LOWER(COALESCE(csr_donor.name, '')) LIKE LOWER(:term)
          OR LOWER(COALESCE(m.notes, '')) LIKE LOWER(:term))`,
        { term },
      );
    }

    const [data, totalItems] = await qb
      .skip((page - 1) * pageSize)
      .take(pageSize)
      .getManyAndCount();

    return {
      data,
      pagination: {
        page,
        pageSize,
        totalItems,
        totalPages: Math.max(1, Math.ceil(totalItems / pageSize)),
      },
    };
  }

  async reverse(id: number, user?: User) {
    return this.dataSource.transaction(async (manager) => {
      const migrationRepo = manager.getRepository(DonorCsrMigration);
      const donorRepo = manager.getRepository(Donor);
      const pocRepo = manager.getRepository(CsrPoc);
      const orgRepo = manager.getRepository(Organization);

      const migration = await migrationRepo.findOne({ where: { id } });
      if (!migration) {
        throw new NotFoundException(`CSR conversion #${id} not found`);
      }
      if (migration.status === "reversed") {
        throw new BadRequestException("This conversion was already reversed");
      }

      const donationIds = migration.moved_records?.donations?.ids || [];
      if (donationIds.length) {
        await manager.query(
          `UPDATE "donations"
           SET "organization_id" = NULL,
               "csr_poc_id" = NULL
           WHERE "id" = ANY($1::int[])
             AND "organization_id" = $2`,
          [donationIds, migration.csr_donor_id],
        );
      }

      const source = await donorRepo.findOne({
        where: { id: migration.source_donor_id },
      });
      if (source) {
        source.migrated_to_csr_donor_id = null;
        source.migrated_to_csr_at = null;
        source.donor_type = DonorType.INDIVIDUAL;
        source.is_active = true;
        source.updated_by = user || null;
        await donorRepo.save(source);
      }

      if (migration.created_csr_poc && migration.csr_poc_id) {
        const poc = await pocRepo.findOne({
          where: { id: migration.csr_poc_id },
        });
        if (poc) {
          poc.is_archived = true;
          poc.is_active = false;
          poc.legacy_donor_id = null;
          await pocRepo.save(poc);
        }
      }

      if (migration.created_csr_donor) {
        const org = await orgRepo.findOne({
          where: { id: migration.csr_donor_id },
        });
        if (org) {
          org.is_archived = true;
          org.is_active = false;
          await orgRepo.save(org);
        }
      }

      const now = new Date();
      migration.status = "reversed";
      migration.reversed_by_id = user?.id ?? null;
      migration.reversed_at = now;
      await migrationRepo.save(migration);
      return this.findOne(migration.id);
    });
  }
}
