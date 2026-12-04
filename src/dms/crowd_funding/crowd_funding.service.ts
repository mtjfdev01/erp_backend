import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { In, Repository } from "typeorm";
import {
  CrowdfundingCampaign,
  CrowdfundingCampaignStatus,
} from "./entities/crowdfunding-campaign.entity";
import {
  CrowdfundingFundraiser,
  CrowdfundingFundraiserStatus,
} from "./entities/crowdfunding-fundraiser.entity";
import { CreateCrowdfundingCampaignDto } from "./dto/create-crowdfunding-campaign.dto";
import { UpdateCrowdfundingCampaignDto } from "./dto/update-crowdfunding-campaign.dto";
import { CreateCrowdfundingFundraiserDto } from "./dto/create-crowdfunding-fundraiser.dto";
import { UpdateCrowdfundingFundraiserDto } from "./dto/update-crowdfunding-fundraiser.dto";
import { CrowdfundingFiltersDto } from "./dto/crowdfunding-filters.dto";
import { AidPerson } from "../aid/entities/aid-person.entity";
import { Donation } from "../../donations/entities/donation.entity";

const PAID_STATUSES = ["paid", "completed", "success"];

@Injectable()
export class CrowdFundingService {
  constructor(
    @InjectRepository(CrowdfundingCampaign)
    private readonly campaignRepo: Repository<CrowdfundingCampaign>,
    @InjectRepository(CrowdfundingFundraiser)
    private readonly fundraiserRepo: Repository<CrowdfundingFundraiser>,
    @InjectRepository(AidPerson)
    private readonly aidPersonRepo: Repository<AidPerson>,
    @InjectRepository(Donation)
    private readonly donationRepo: Repository<Donation>,
  ) {}

  private slugify(input: string): string {
    return String(input || "")
      .trim()
      .toLowerCase()
      .replace(/['"]/g, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 200);
  }

  private randomCode(length = 8): string {
    const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let out = "";
    for (let i = 0; i < length; i += 1) {
      out += alphabet[Math.floor(Math.random() * alphabet.length)];
    }
    return out;
  }

  private async uniqueCampaignSlug(base: string, excludeId?: number) {
    let slug = this.slugify(base) || `campaign-${Date.now()}`;
    let n = 0;
    while (true) {
      const candidate = n === 0 ? slug : `${slug}-${n}`;
      const existing = await this.campaignRepo.findOne({
        where: { slug: candidate, is_archived: false },
      });
      if (!existing || (excludeId && existing.id === excludeId)) {
        return candidate;
      }
      n += 1;
    }
  }

  private async uniqueFundraiserSlug(
    campaignId: number,
    base: string,
    excludeId?: number,
  ) {
    let slug = this.slugify(base) || `fundraiser-${Date.now()}`;
    let n = 0;
    while (true) {
      const candidate = n === 0 ? slug : `${slug}-${n}`;
      const existing = await this.fundraiserRepo.findOne({
        where: {
          campaign_id: campaignId,
          slug: candidate,
          is_archived: false,
        },
      });
      if (!existing || (excludeId && existing.id === excludeId)) {
        return candidate;
      }
      n += 1;
    }
  }

  private async uniqueShareCode(): Promise<string> {
    for (let i = 0; i < 12; i += 1) {
      const code = this.randomCode(8);
      const existing = await this.fundraiserRepo.findOne({
        where: { share_code: code },
      });
      if (!existing) return code;
    }
    return `${this.randomCode(6)}${Date.now().toString(36).slice(-4)}`.toUpperCase();
  }

  private async assertBeneficiary(beneficiaryId?: number | null) {
    if (beneficiaryId == null) return null;
    const id = Number(beneficiaryId);
    if (!Number.isInteger(id) || id <= 0) {
      throw new BadRequestException("Invalid beneficiary_id");
    }
    const person = await this.aidPersonRepo.findOne({
      where: { id, is_archived: false },
    });
    if (!person) {
      throw new NotFoundException(
        `Beneficiary (aid person) #${id} not found`,
      );
    }
    return person;
  }

  private attachAudit(userId?: number | null, existing?: any) {
    if (!userId || userId <= 0) return existing || {};
    const patch: any = { updated_by: { id: userId } };
    if (!existing) patch.created_by = { id: userId };
    return patch;
  }

  // —— Campaigns ——

  async createCampaign(
    dto: CreateCrowdfundingCampaignDto,
    userId?: number | null,
  ): Promise<CrowdfundingCampaign> {
    await this.assertBeneficiary(dto.beneficiary_id);
    const slug = await this.uniqueCampaignSlug(dto.slug || dto.title);
    const row = this.campaignRepo.create({
      title: dto.title.trim(),
      slug,
      summary: dto.summary?.trim() || null,
      story: dto.story?.trim() || null,
      cover_image_url: dto.cover_image_url || null,
      goal_amount: dto.goal_amount ?? null,
      currency: dto.currency || "PKR",
      status: dto.status || CrowdfundingCampaignStatus.DRAFT,
      start_at: dto.start_at ? new Date(dto.start_at) : null,
      end_at: dto.end_at ? new Date(dto.end_at) : null,
      beneficiary_id: dto.beneficiary_id ?? null,
      allow_open_fundraisers: dto.allow_open_fundraisers ?? true,
      require_fundraiser_approval: dto.require_fundraiser_approval ?? true,
      is_featured: dto.is_featured ?? false,
      share_message: dto.share_message?.trim() || null,
      raised_amount: 0,
      donor_count: 0,
      fundraiser_count: 0,
      ...this.attachAudit(userId),
    } as Partial<CrowdfundingCampaign>);
    return this.campaignRepo.save(row);
  }

  async updateCampaign(
    id: number,
    dto: UpdateCrowdfundingCampaignDto,
    userId?: number | null,
  ): Promise<CrowdfundingCampaign> {
    const row = await this.findCampaignOrFail(id);
    if (dto.beneficiary_id !== undefined) {
      await this.assertBeneficiary(dto.beneficiary_id);
      row.beneficiary_id = dto.beneficiary_id;
    }
    if (dto.title !== undefined) row.title = dto.title.trim();
    if (dto.slug !== undefined || dto.title !== undefined) {
      row.slug = await this.uniqueCampaignSlug(
        dto.slug || dto.title || row.title,
        row.id,
      );
    }
    if (dto.summary !== undefined) row.summary = dto.summary?.trim() || null;
    if (dto.story !== undefined) row.story = dto.story?.trim() || null;
    if (dto.cover_image_url !== undefined) {
      row.cover_image_url = dto.cover_image_url || null;
    }
    if (dto.goal_amount !== undefined) row.goal_amount = dto.goal_amount;
    if (dto.currency !== undefined) row.currency = dto.currency || "PKR";
    if (dto.status !== undefined) row.status = dto.status;
    if (dto.start_at !== undefined) {
      row.start_at = dto.start_at ? new Date(dto.start_at) : null;
    }
    if (dto.end_at !== undefined) {
      row.end_at = dto.end_at ? new Date(dto.end_at) : null;
    }
    if (dto.allow_open_fundraisers !== undefined) {
      row.allow_open_fundraisers = dto.allow_open_fundraisers;
    }
    if (dto.require_fundraiser_approval !== undefined) {
      row.require_fundraiser_approval = dto.require_fundraiser_approval;
    }
    if (dto.is_featured !== undefined) row.is_featured = dto.is_featured;
    if (dto.share_message !== undefined) {
      row.share_message = dto.share_message?.trim() || null;
    }
    Object.assign(row, this.attachAudit(userId, row));
    return this.campaignRepo.save(row);
  }

  async findCampaignOrFail(id: number): Promise<CrowdfundingCampaign> {
    const row = await this.campaignRepo.findOne({
      where: { id, is_archived: false },
      relations: ["beneficiary"],
    });
    if (!row) throw new NotFoundException(`Crowdfunding campaign #${id} not found`);
    return row;
  }

  async findCampaignBySlugOrFail(slug: string): Promise<CrowdfundingCampaign> {
    const row = await this.campaignRepo.findOne({
      where: { slug: String(slug).trim(), is_archived: false },
      relations: ["beneficiary"],
    });
    if (!row) {
      throw new NotFoundException(`Crowdfunding campaign "${slug}" not found`);
    }
    return row;
  }

  async listCampaigns(query: CrowdfundingFiltersDto) {
    const page = Math.max(1, Number(query.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(query.pageSize) || 10));
    const allowedSort = [
      "id",
      "title",
      "status",
      "goal_amount",
      "raised_amount",
      "created_at",
      "updated_at",
      "start_at",
      "end_at",
    ];
    const sortField = allowedSort.includes(String(query.sortField || ""))
      ? String(query.sortField)
      : "created_at";
    const sortOrder =
      String(query.sortOrder || "DESC").toUpperCase() === "ASC" ? "ASC" : "DESC";

    const qb = this.campaignRepo
      .createQueryBuilder("c")
      .leftJoinAndSelect("c.beneficiary", "beneficiary")
      .where("c.is_archived = false");

    if (query.search?.trim()) {
      const term = `%${query.search.trim()}%`;
      qb.andWhere(
        `(c.title ILIKE :term OR c.slug ILIKE :term OR c.summary ILIKE :term OR beneficiary.full_name ILIKE :term)`,
        { term },
      );
    }
    if (query.status) {
      qb.andWhere("c.status = :status", { status: query.status });
    }
    if (query.beneficiary_id) {
      qb.andWhere("c.beneficiary_id = :bid", {
        bid: Number(query.beneficiary_id),
      });
    }

    qb.orderBy(`c.${sortField}`, sortOrder)
      .skip((page - 1) * pageSize)
      .take(pageSize);

    const [data, total] = await qb.getManyAndCount();
    return {
      data,
      total,
      page,
      pageSize,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
    };
  }

  async softDeleteCampaign(id: number, userId?: number | null) {
    const row = await this.findCampaignOrFail(id);
    row.is_archived = true;
    row.status = CrowdfundingCampaignStatus.ARCHIVED;
    Object.assign(row, this.attachAudit(userId, row));
    await this.campaignRepo.save(row);
    return { id: row.id, archived: true };
  }

  // —— Fundraisers ——

  async createFundraiser(
    dto: CreateCrowdfundingFundraiserDto,
    userId?: number | null,
    opts?: { isPublic?: boolean },
  ): Promise<CrowdfundingFundraiser> {
    const campaign = await this.findCampaignOrFail(dto.campaign_id);
    if (campaign.status !== CrowdfundingCampaignStatus.ACTIVE) {
      throw new BadRequestException(
        "Fundraisers can only be created for active crowdfunding campaigns",
      );
    }
    if (opts?.isPublic && !campaign.allow_open_fundraisers) {
      throw new BadRequestException(
        "This campaign does not accept open peer-to-peer fundraisers",
      );
    }

    let status =
      dto.status ||
      (campaign.require_fundraiser_approval
        ? CrowdfundingFundraiserStatus.PENDING
        : CrowdfundingFundraiserStatus.ACTIVE);
    if (opts?.isPublic && campaign.require_fundraiser_approval) {
      status = CrowdfundingFundraiserStatus.PENDING;
    }

    const slug = await this.uniqueFundraiserSlug(
      campaign.id,
      dto.slug || dto.display_name,
    );
    const share_code = await this.uniqueShareCode();

    const row = this.fundraiserRepo.create({
      campaign_id: campaign.id,
      slug,
      share_code,
      display_name: dto.display_name.trim(),
      email: dto.email?.trim() || null,
      phone: dto.phone?.trim() || null,
      personal_message: dto.personal_message?.trim() || null,
      cover_image_url: dto.cover_image_url || null,
      goal_amount: dto.goal_amount ?? null,
      status,
      donor_id: dto.donor_id ?? null,
      user_id: dto.user_id ?? userId ?? null,
      raised_amount: 0,
      donor_count: 0,
      ...this.attachAudit(userId),
    } as Partial<CrowdfundingFundraiser>);
    const saved = await this.fundraiserRepo.save(row);
    await this.refreshCampaignFundraiserCount(campaign.id);
    return this.findFundraiserOrFail(saved.id);
  }

  async updateFundraiser(
    id: number,
    dto: UpdateCrowdfundingFundraiserDto,
    userId?: number | null,
  ): Promise<CrowdfundingFundraiser> {
    const row = await this.findFundraiserOrFail(id);
    if (dto.display_name !== undefined) {
      row.display_name = dto.display_name.trim();
    }
    if (dto.slug !== undefined || dto.display_name !== undefined) {
      row.slug = await this.uniqueFundraiserSlug(
        row.campaign_id,
        dto.slug || dto.display_name || row.display_name,
        row.id,
      );
    }
    if (dto.email !== undefined) row.email = dto.email?.trim() || null;
    if (dto.phone !== undefined) row.phone = dto.phone?.trim() || null;
    if (dto.personal_message !== undefined) {
      row.personal_message = dto.personal_message?.trim() || null;
    }
    if (dto.cover_image_url !== undefined) {
      row.cover_image_url = dto.cover_image_url || null;
    }
    if (dto.goal_amount !== undefined) row.goal_amount = dto.goal_amount;
    if (dto.status !== undefined) {
      row.status = dto.status;
      if (dto.status !== CrowdfundingFundraiserStatus.REJECTED) {
        row.rejection_reason = null;
      }
    }
    if (dto.rejection_reason !== undefined) {
      row.rejection_reason = dto.rejection_reason?.trim() || null;
    }
    if (dto.donor_id !== undefined) row.donor_id = dto.donor_id;
    if (dto.user_id !== undefined) row.user_id = dto.user_id;
    Object.assign(row, this.attachAudit(userId, row));
    await this.fundraiserRepo.save(row);
    await this.refreshCampaignFundraiserCount(row.campaign_id);
    return this.findFundraiserOrFail(row.id);
  }

  async findFundraiserOrFail(id: number): Promise<CrowdfundingFundraiser> {
    const row = await this.fundraiserRepo.findOne({
      where: { id, is_archived: false },
      relations: ["campaign", "campaign.beneficiary", "donor", "user"],
    });
    if (!row) {
      throw new NotFoundException(`Crowdfunding fundraiser #${id} not found`);
    }
    return row;
  }

  async findFundraiserByShareCodeOrFail(
    shareCode: string,
  ): Promise<CrowdfundingFundraiser> {
    const row = await this.fundraiserRepo.findOne({
      where: {
        share_code: String(shareCode).trim().toUpperCase(),
        is_archived: false,
      },
      relations: ["campaign", "campaign.beneficiary", "donor"],
    });
    if (!row) {
      throw new NotFoundException(
        `Fundraiser with code "${shareCode}" not found`,
      );
    }
    return row;
  }

  async listFundraisers(query: CrowdfundingFiltersDto) {
    const page = Math.max(1, Number(query.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(query.pageSize) || 10));
    const allowedSort = [
      "id",
      "display_name",
      "status",
      "goal_amount",
      "raised_amount",
      "created_at",
      "updated_at",
    ];
    const sortField = allowedSort.includes(String(query.sortField || ""))
      ? String(query.sortField)
      : "created_at";
    const sortOrder =
      String(query.sortOrder || "DESC").toUpperCase() === "ASC" ? "ASC" : "DESC";

    const qb = this.fundraiserRepo
      .createQueryBuilder("f")
      .leftJoinAndSelect("f.campaign", "campaign")
      .leftJoinAndSelect("campaign.beneficiary", "beneficiary")
      .leftJoinAndSelect("f.donor", "donor")
      .where("f.is_archived = false");

    if (query.campaign_id) {
      qb.andWhere("f.campaign_id = :cid", { cid: Number(query.campaign_id) });
    }
    if (query.status) {
      qb.andWhere("f.status = :status", { status: query.status });
    }
    if (query.search?.trim()) {
      const term = `%${query.search.trim()}%`;
      qb.andWhere(
        `(f.display_name ILIKE :term OR f.email ILIKE :term OR f.phone ILIKE :term OR f.share_code ILIKE :term OR f.slug ILIKE :term)`,
        { term },
      );
    }

    qb.orderBy(`f.${sortField}`, sortOrder)
      .skip((page - 1) * pageSize)
      .take(pageSize);

    const [data, total] = await qb.getManyAndCount();
    return {
      data,
      total,
      page,
      pageSize,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
    };
  }

  async softDeleteFundraiser(id: number, userId?: number | null) {
    const row = await this.findFundraiserOrFail(id);
    row.is_archived = true;
    row.status = CrowdfundingFundraiserStatus.ENDED;
    Object.assign(row, this.attachAudit(userId, row));
    await this.fundraiserRepo.save(row);
    await this.refreshCampaignFundraiserCount(row.campaign_id);
    return { id: row.id, archived: true };
  }

  async approveFundraiser(id: number, userId?: number | null) {
    return this.updateFundraiser(
      id,
      { status: CrowdfundingFundraiserStatus.ACTIVE, rejection_reason: null },
      userId,
    );
  }

  async rejectFundraiser(
    id: number,
    reason: string | undefined,
    userId?: number | null,
  ) {
    return this.updateFundraiser(
      id,
      {
        status: CrowdfundingFundraiserStatus.REJECTED,
        rejection_reason: reason || "Rejected by admin",
      },
      userId,
    );
  }

  private async refreshCampaignFundraiserCount(campaignId: number) {
    const count = await this.fundraiserRepo.count({
      where: {
        campaign_id: campaignId,
        is_archived: false,
        status: In([
          CrowdfundingFundraiserStatus.ACTIVE,
          CrowdfundingFundraiserStatus.PENDING,
          CrowdfundingFundraiserStatus.PAUSED,
        ]),
      },
    });
    await this.campaignRepo.update(campaignId, { fundraiser_count: count });
  }

  // —— Public ——

  async getPublicCampaigns() {
    const rows = await this.campaignRepo.find({
      where: {
        is_archived: false,
        status: CrowdfundingCampaignStatus.ACTIVE,
      },
      relations: ["beneficiary"],
      order: { is_featured: "DESC", created_at: "DESC" },
      take: 100,
    });
    return rows.map((c) => this.toPublicCampaign(c));
  }

  async getPublicCampaign(identifier: string) {
    const bySlug = await this.campaignRepo.findOne({
      where: { slug: identifier, is_archived: false },
      relations: ["beneficiary"],
    });
    const campaign =
      bySlug ||
      (await this.campaignRepo.findOne({
        where: {
          id: Number(identifier) || -1,
          is_archived: false,
        },
        relations: ["beneficiary"],
      }));
    if (
      !campaign ||
      campaign.status !== CrowdfundingCampaignStatus.ACTIVE
    ) {
      throw new NotFoundException("Active crowdfunding campaign not found");
    }
    const fundraisers = await this.fundraiserRepo.find({
      where: {
        campaign_id: campaign.id,
        is_archived: false,
        status: CrowdfundingFundraiserStatus.ACTIVE,
      },
      order: { raised_amount: "DESC" as any, created_at: "DESC" },
      take: 50,
    });
    return {
      ...this.toPublicCampaign(campaign),
      fundraisers: fundraisers.map((f) => this.toPublicFundraiser(f, false)),
    };
  }

  async getPublicFundraiser(shareCodeOrSlug: string, campaignSlug?: string) {
    let row: CrowdfundingFundraiser | null = null;
    const code = String(shareCodeOrSlug).trim();
    row = await this.fundraiserRepo.findOne({
      where: {
        share_code: code.toUpperCase(),
        is_archived: false,
      },
      relations: ["campaign", "campaign.beneficiary"],
    });
    if (!row && campaignSlug) {
      const campaign = await this.findCampaignBySlugOrFail(campaignSlug);
      row = await this.fundraiserRepo.findOne({
        where: {
          campaign_id: campaign.id,
          slug: this.slugify(code) || code,
          is_archived: false,
        },
        relations: ["campaign", "campaign.beneficiary"],
      });
    }
    if (!row || row.status !== CrowdfundingFundraiserStatus.ACTIVE) {
      throw new NotFoundException("Active fundraiser page not found");
    }
    if (row.campaign?.status !== CrowdfundingCampaignStatus.ACTIVE) {
      throw new NotFoundException("Parent campaign is not active");
    }
    return this.toPublicFundraiser(row, true);
  }

  private toPublicCampaign(c: CrowdfundingCampaign) {
    return {
      id: c.id,
      title: c.title,
      slug: c.slug,
      summary: c.summary,
      story: c.story,
      cover_image_url: c.cover_image_url,
      goal_amount: Number(c.goal_amount || 0),
      raised_amount: Number(c.raised_amount || 0),
      donor_count: c.donor_count || 0,
      fundraiser_count: c.fundraiser_count || 0,
      currency: c.currency,
      start_at: c.start_at,
      end_at: c.end_at,
      is_featured: c.is_featured,
      allow_open_fundraisers: c.allow_open_fundraisers,
      require_fundraiser_approval: c.require_fundraiser_approval,
      share_message: c.share_message,
      beneficiary: c.beneficiary
        ? {
            id: c.beneficiary.id,
            full_name: c.beneficiary.full_name,
            photo_url: c.beneficiary.photo_url,
            city: (c.beneficiary as any).city || null,
          }
        : null,
    };
  }

  private toPublicFundraiser(
    f: CrowdfundingFundraiser,
    includeCampaign: boolean,
  ) {
    return {
      id: f.id,
      display_name: f.display_name,
      slug: f.slug,
      share_code: f.share_code,
      personal_message: f.personal_message,
      cover_image_url: f.cover_image_url,
      goal_amount: Number(f.goal_amount || 0),
      raised_amount: Number(f.raised_amount || 0),
      donor_count: f.donor_count || 0,
      campaign_id: f.campaign_id,
      ...(includeCampaign && f.campaign
        ? { campaign: this.toPublicCampaign(f.campaign) }
        : {}),
    };
  }

  // —— Donation attribution ——

  async assertAcceptsDonation(params: {
    crowdfunding_campaign_id?: number | null;
    crowdfunding_fundraiser_id?: number | null;
  }): Promise<{
    crowdfunding_campaign_id: number | null;
    crowdfunding_fundraiser_id: number | null;
  }> {
    let campaignId = params.crowdfunding_campaign_id
      ? Number(params.crowdfunding_campaign_id)
      : null;
    let fundraiserId = params.crowdfunding_fundraiser_id
      ? Number(params.crowdfunding_fundraiser_id)
      : null;

    if (!campaignId && !fundraiserId) {
      return { crowdfunding_campaign_id: null, crowdfunding_fundraiser_id: null };
    }

    if (fundraiserId) {
      const fundraiser = await this.findFundraiserOrFail(fundraiserId);
      if (fundraiser.status !== CrowdfundingFundraiserStatus.ACTIVE) {
        throw new BadRequestException(
          "This fundraiser page is not accepting donations",
        );
      }
      if (
        fundraiser.campaign?.status !== CrowdfundingCampaignStatus.ACTIVE
      ) {
        throw new BadRequestException(
          "The parent crowdfunding campaign is not accepting donations",
        );
      }
      if (campaignId && campaignId !== fundraiser.campaign_id) {
        throw new BadRequestException(
          "crowdfunding_campaign_id does not match the fundraiser's campaign",
        );
      }
      campaignId = fundraiser.campaign_id;
      return {
        crowdfunding_campaign_id: campaignId,
        crowdfunding_fundraiser_id: fundraiserId,
      };
    }

    const campaign = await this.findCampaignOrFail(campaignId!);
    if (campaign.status !== CrowdfundingCampaignStatus.ACTIVE) {
      throw new BadRequestException(
        "This crowdfunding campaign is not accepting donations",
      );
    }
    return {
      crowdfunding_campaign_id: campaign.id,
      crowdfunding_fundraiser_id: null,
    };
  }

  async refreshRaisedTotals(params: {
    crowdfunding_campaign_id?: number | null;
    crowdfunding_fundraiser_id?: number | null;
  }) {
    const campaignId = params.crowdfunding_campaign_id
      ? Number(params.crowdfunding_campaign_id)
      : null;
    const fundraiserId = params.crowdfunding_fundraiser_id
      ? Number(params.crowdfunding_fundraiser_id)
      : null;

    if (fundraiserId) {
      const agg = await this.donationRepo
        .createQueryBuilder("d")
        .select("COALESCE(SUM(COALESCE(d.paid_amount, d.amount)), 0)", "raised")
        .addSelect("COUNT(DISTINCT d.donor_id)", "donors")
        .where("d.is_archived = false")
        .andWhere("d.crowdfunding_fundraiser_id = :fid", { fid: fundraiserId })
        .andWhere("LOWER(COALESCE(d.status, '')) IN (:...statuses)", {
          statuses: PAID_STATUSES,
        })
        .getRawOne();
      await this.fundraiserRepo.update(fundraiserId, {
        raised_amount: Number(agg?.raised || 0),
        donor_count: Number(agg?.donors || 0),
      });
    }

    if (campaignId) {
      const agg = await this.donationRepo
        .createQueryBuilder("d")
        .select("COALESCE(SUM(COALESCE(d.paid_amount, d.amount)), 0)", "raised")
        .addSelect("COUNT(DISTINCT d.donor_id)", "donors")
        .where("d.is_archived = false")
        .andWhere("d.crowdfunding_campaign_id = :cid", { cid: campaignId })
        .andWhere("LOWER(COALESCE(d.status, '')) IN (:...statuses)", {
          statuses: PAID_STATUSES,
        })
        .getRawOne();
      await this.campaignRepo.update(campaignId, {
        raised_amount: Number(agg?.raised || 0),
        donor_count: Number(agg?.donors || 0),
      });
    }
  }

  async listCampaignDonations(
    campaignId: number,
    query: CrowdfundingFiltersDto,
  ) {
    await this.findCampaignOrFail(campaignId);
    const page = Math.max(1, Number(query.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(query.pageSize) || 10));

    const qb = this.donationRepo
      .createQueryBuilder("d")
      .leftJoinAndSelect("d.donor", "donor")
      .where("d.is_archived = false")
      .andWhere("d.crowdfunding_campaign_id = :cid", { cid: campaignId });

    if (query.search?.trim()) {
      const term = `%${query.search.trim()}%`;
      qb.andWhere(
        `(donor.name ILIKE :term OR d.transaction_id ILIKE :term OR CAST(d.id AS text) ILIKE :term)`,
        { term },
      );
    }

    qb.orderBy("d.created_at", "DESC")
      .skip((page - 1) * pageSize)
      .take(pageSize);

    const [data, total] = await qb.getManyAndCount();
    return {
      data,
      total,
      page,
      pageSize,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
    };
  }
}
