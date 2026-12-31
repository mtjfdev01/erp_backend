import { Injectable, Logger } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Brackets, Repository, SelectQueryBuilder } from "typeorm";
import { Donation } from "../donations/entities/donation.entity";
import { Donor } from "../dms/donor/entities/donor.entity";
import {
  DonationBox,
  BoxStatus,
} from "../dms/donation_box/entities/donation-box.entity";
import { DonationBoxDonation } from "../dms/donation_box/donation_box_donation/entities/donation_box_donation.entity";
import { Event } from "../dms/events/entities/event.entity";
import { Campaign } from "../dms/campaigns/entities/campaign.entity";
import { RecurringDonation } from "../donations/recurring_donations/entities/recurring-donation.entity";
import { Region } from "../dms/geographic/regions/entities/region.entity";
import { District } from "../dms/geographic/districts/entities/district.entity";
import { City } from "../dms/geographic/cities/entities/city.entity";
import { User, Department } from "../users/user.entity";
import {
  formatCount,
  formatPkrCompact,
  toNumber,
} from "../dms/reports_dashboard/report-format.util";

/** Donation status considered "COMPLETED" */
const COMPLETED_STATUS = "completed";

/** SQL fragment: donation is recurring-linked (donor flag, bank recurrence, intent, or ledger). */
const RECURRING_DONATION_FILTER = `(
  EXISTS (
    SELECT 1 FROM donors donor
    WHERE donor.id = {alias}.donor_id
      AND donor.is_archived = false
      AND donor.recurring = true
  )
  OR {alias}.recurrence_id IS NOT NULL
  OR {alias}.manual_recurring_intent IS NOT NULL
  OR EXISTS (
    SELECT 1 FROM recurring_donations rd
    WHERE rd.is_archived = false
      AND rd.initial_donation_id = {alias}.id
  )
)`;

@Injectable()
export class DashboardAggregateService {
  private readonly logger = new Logger(DashboardAggregateService.name);

  constructor(
    @InjectRepository(Donation)
    private readonly donationRepo: Repository<Donation>,
    @InjectRepository(Donor)
    private readonly donorRepo: Repository<Donor>,
    @InjectRepository(DonationBoxDonation)
    private readonly donationBoxDonationRepo: Repository<DonationBoxDonation>,
    @InjectRepository(DonationBox)
    private readonly donationBoxRepo: Repository<DonationBox>,
    @InjectRepository(Event)
    private readonly eventRepo: Repository<Event>,
    @InjectRepository(Campaign)
    private readonly campaignRepo: Repository<Campaign>,
    @InjectRepository(RecurringDonation)
    private readonly recurringDonationRepo: Repository<RecurringDonation>,
    @InjectRepository(Region)
    private readonly regionRepo: Repository<Region>,
    @InjectRepository(District)
    private readonly districtRepo: Repository<District>,
    @InjectRepository(City)
    private readonly cityRepo: Repository<City>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
  ) {}

  /**
   * Get date range (start inclusive, end inclusive) for fundraising overview.
   * If months is set, use last N months; else if year is set use that year;
   * else last 24 months (active year + previous year).
   */
  private getFundraisingDateRange(query: { year?: number; months?: number }): {
    start: Date;
    end: Date;
  } {
    const now = new Date();
    let start: Date;
    let end = new Date(now);
    end.setUTCMonth(end.getUTCMonth() + 1);
    end.setUTCDate(0);
    end.setUTCHours(23, 59, 59, 999);

    if (query.months != null && Number(query.months) === 24) {
      // Active calendar year + previous calendar year (through end of current month)
      const year = now.getUTCFullYear();
      start = new Date(Date.UTC(year - 1, 0, 1, 0, 0, 0, 0));
    } else if (query.months != null) {
      start = new Date(now);
      start.setUTCMonth(start.getUTCMonth() - query.months);
      start.setUTCDate(1);
      start.setUTCHours(0, 0, 0, 0);
    } else if (query.year != null) {
      start = new Date(Date.UTC(query.year, 0, 1, 0, 0, 0, 0));
      end = new Date(Date.UTC(query.year, 11, 31, 23, 59, 59, 999));
    } else {
      const year = now.getUTCFullYear();
      start = new Date(Date.UTC(year - 1, 0, 1, 0, 0, 0, 0));
    }
    return { start, end };
  }

  private toDateOnly(d: Date): string {
    return d.toISOString().slice(0, 10);
  }

  private applyRecurringDonationFilter(
    qb: SelectQueryBuilder<Donation>,
    alias = "d",
  ): SelectQueryBuilder<Donation> {
    return qb.andWhere(
      RECURRING_DONATION_FILTER.replace(/\{alias\}/g, alias),
    );
  }

  /**
   * Fundraising overview: cards (totals by category), cumulative series, and raised-per-month for charts.
   * When donation-level filters are provided, computes directly from the donations table.
   * Otherwise uses precomputed aggregation tables for performance.
   * Pass recurring_only=true to limit donation/donor aggregates to recurring activity
   * (used by Recurring Performance dashboard; default false leaves existing behavior).
   */
  async getFundraisingOverview(query: {
    year?: number;
    months?: number;
    donation_type?: string;
    donation_method?: string;
    ref?: string;
    projects?: string;
    date?: string;
    start_date?: string;
    end_date?: string;
    recurring_only?: boolean;
    region_id?: number;
    district_id?: number;
    city_id?: number;
    user_id?: number;
  }): Promise<{
    cards: {
      total_donations_amount: number;
      total_donations_count: number;
      individual_donors_count: number;
      corporate_donors_count: number;
      recurring_donors_count: number;
      recurring_donations_amount: number;
      recurring_donations_count: number;
      total_recurring_collection: number;
      total_pending_installments_amount: number;
      multi_time_donors_count: number;
      active_donation_boxes_count: number;
      donation_box_donations_amount: number;
      events_count: number;
      campaigns_count: number;
      /** All ledger subscriptions (same as Recurring Donors list total) */
      registered_recurring_donors_count: number;
      /** Subscriptions with no paid installment (list "pending") */
      outstanding_donors_count: number;
      /** Sum of active subscription pledge amounts */
      committed_amount: number;
      /** Active subscriptions normalized to monthly run-rate */
      committed_monthly_amount: number;
      /** Completed recurring installments in the current calendar month */
      this_month_recurring_collection: number;
      /** CSR / corporate gift amount in period */
      csr_donations_amount: number;
      /** Website (online) completed donations amount */
      online_donations_amount: number;
      /** Non-website (offline) completed donations amount (excludes in-kind) */
      offline_donations_amount: number;
      /** In-kind completed donations amount (donation.amount / valued) */
      in_kind_donations_amount: number;
    };
    hide_online: boolean;
    period: {
      start: string;
      end: string;
      months: number | null;
    };
    cumulative: Array<{
      month: string;
      month_start_date: string;
      total_cumulative: number;
    }>;
    recurring_donations_series: Array<{
      month: string;
      month_start_date: string;
      month_amount: number;
      total_cumulative: number;
    }>;
    recurring_donors_series: Array<{
      month: string;
      month_start_date: string;
      donors_count: number;
      total_cumulative: number;
    }>;
  }> {
    const MONTH_NAMES = [
      "Jan",
      "Feb",
      "Mar",
      "Apr",
      "May",
      "Jun",
      "Jul",
      "Aug",
      "Sep",
      "Oct",
      "Nov",
      "Dec",
    ];
    const formatMonth = (d: Date) =>
      MONTH_NAMES[d.getUTCMonth()] + " " + d.getUTCFullYear();
    const recurringOnly = query.recurring_only === true;
    const slice = await this.resolveFundraisingSlice(query);
    const hideOnline = slice.geo.active;

    // Date range behavior (simple):
    // - if `date` set: that day only
    // - else if start_date/end_date set: use those bounds
    // - else: use months/year fallback
    let start: Date;
    let end: Date;
    if (query.date) {
      start = new Date(query.date);
      end = new Date(query.date);
      end.setUTCDate(end.getUTCDate() + 1);
      start.setUTCHours(0, 0, 0, 0);
      end.setUTCHours(0, 0, 0, 0);
    } else if (query.start_date || query.end_date) {
      start = query.start_date
        ? new Date(query.start_date)
        : new Date("1970-01-01");
      end = query.end_date ? new Date(query.end_date) : new Date();
      start.setUTCHours(0, 0, 0, 0);
      end.setUTCHours(23, 59, 59, 999);
    } else {
      const r = this.getFundraisingDateRange({
        year: query.year,
        months: query.months,
      });
      start = r.start;
      end = r.end;
    }

    // 1) donations: completed + not archived, filter by donation.date
    let donationsAggQb = this.donationRepo
      .createQueryBuilder("d")
      .leftJoin("d.donor", "donor")
      .select("COALESCE(SUM(d.amount), 0)", "amount_sum")
      .addSelect("COALESCE(COUNT(d.id), 0)", "count")
      .where("d.is_archived = false")
      .andWhere("LOWER(d.status) = :status", { status: COMPLETED_STATUS })
      .andWhere("d.date BETWEEN :start AND :end", { start, end });
    if (recurringOnly) {
      donationsAggQb = this.applyRecurringDonationFilter(donationsAggQb);
    }
    this.applyDonationSliceFilters(donationsAggQb, slice);
    const donationsAgg = await donationsAggQb.getRawOne<{
      amount_sum: string;
      count: string;
    }>();

    const totalDonationsAmount = Number(donationsAgg?.amount_sum ?? 0);
    const totalDonationsCount = Number(donationsAgg?.count ?? 0);

    // Cumulative series by month (donations only)
    let monthRowsQb = this.donationRepo
      .createQueryBuilder("d")
      .leftJoin("d.donor", "donor")
      .select("DATE_TRUNC('month', d.date)", "month_start")
      .addSelect("COALESCE(SUM(d.amount), 0)", "month_total")
      .where("d.is_archived = false")
      .andWhere("LOWER(d.status) = :status", { status: COMPLETED_STATUS })
      .andWhere("d.date BETWEEN :start AND :end", { start, end })
      .groupBy("month_start")
      .orderBy("month_start", "ASC");
    if (recurringOnly) {
      monthRowsQb = this.applyRecurringDonationFilter(monthRowsQb);
    }
    this.applyDonationSliceFilters(monthRowsQb, slice);
    const monthRows = await monthRowsQb.getRawMany<{
      month_start: Date;
      month_total: string;
    }>();

    let running = 0;
    const cumulative = monthRows.map((r) => {
      const monthStart = new Date(r.month_start);
      const monthTotal = Number(r.month_total ?? 0);
      running += monthTotal;
      return {
        month: formatMonth(monthStart),
        month_start_date: monthStart.toISOString().slice(0, 10),
        total_cumulative: running,
      };
    });

    // 2) donors counts (individual / corporate / multi-time — global flags)
    let donorCountsQb = this.donorRepo
      .createQueryBuilder("u")
      .select(
        "COALESCE(SUM(CASE WHEN u.donor_type = 'individual' THEN 1 ELSE 0 END), 0)",
        "individual_donors_count",
      )
      .addSelect(
        "COALESCE(SUM(CASE WHEN u.donor_type = 'csr' THEN 1 ELSE 0 END), 0)",
        "corporate_donors_count",
      )
      .addSelect(
        "COALESCE(SUM(CASE WHEN u.multi_time_donor = true THEN 1 ELSE 0 END), 0)",
        "multi_time_donors_count",
      )
      .where("u.is_archived = false");
    if (recurringOnly) {
      donorCountsQb = donorCountsQb.andWhere("u.recurring = true");
    }
    this.applyDonorSliceFilters(donorCountsQb, "u", slice);
    const donorCounts = await donorCountsQb.getRawOne<{
      individual_donors_count: string;
      corporate_donors_count: string;
      multi_time_donors_count: string;
    }>();

    // 2b) Recurring donors + installment donations — same date range as donations cards
    const recurringInstallmentsQb = this.recurringDonationRepo
      .createQueryBuilder("rd")
      .leftJoin(Donor, "donor", "donor.id = rd.donor_id")
      .select("COALESCE(SUM(rd.amount), 0)", "amount_sum")
      .addSelect("COALESCE(COUNT(rd.id), 0)", "count")
      .where("rd.is_archived = false")
      .andWhere("rd.record_type = :installment", { installment: "installment" })
      .andWhere("LOWER(COALESCE(rd.status, '')) IN (:...statuses)", {
        statuses: ["completed", "paid", "success"],
      })
      .andWhere("COALESCE(rd.paid_at, rd.created_at) BETWEEN :start AND :end", {
        start,
        end,
      });
    this.applyRecurringSliceFilters(recurringInstallmentsQb, slice);
    const recurringInstallmentsAgg = await recurringInstallmentsQb.getRawOne<{
      amount_sum: string;
      count: string;
    }>();

    // Recurring donors card = subscriptions with ≥1 completed installment in range
    const recurringDonorsQb = this.recurringDonationRepo
      .createQueryBuilder("rd")
      .leftJoin(Donor, "donor", "donor.id = rd.donor_id")
      .select("COALESCE(COUNT(rd.id), 0)", "subscription_count")
      .where("rd.is_archived = false")
      .andWhere("rd.record_type = :subscription", { subscription: "subscription" })
      .andWhere(
        `EXISTS (
          SELECT 1 FROM recurring_donations inst
          WHERE inst.parent_id = rd.id
            AND inst.record_type = 'installment'
            AND inst.is_archived = false
            AND LOWER(COALESCE(inst.status, '')) IN ('completed', 'paid', 'success')
            AND COALESCE(inst.paid_at, inst.created_at) BETWEEN :start AND :end
        )`,
        { start, end },
      );
    this.applyRecurringSliceFilters(recurringDonorsQb, slice);
    const recurringDonorsAgg = await recurringDonorsQb.getRawOne<{
      subscription_count: string;
    }>();

    // Both Recurring Donors and Recurring Donations (count) match list
    // filter "Has paid installments" (subscription rows with ≥1 paid installment).
    const recurringDonorsCount = Number(
      recurringDonorsAgg?.subscription_count ?? 0,
    );
    const recurringDonationsAmount = Number(
      recurringInstallmentsAgg?.amount_sum ?? 0,
    );
    const recurringDonationsCount = recurringDonorsCount;
    // Alias: total collected via completed recurring installments in range
    const totalRecurringCollection = recurringDonationsAmount;

    // Pending installments: active subscriptions with no completed installment yet
    // (same meaning as Recurring Donations list "pending"), amount = pledged subscription amount
    const pendingInstallmentsQb = this.recurringDonationRepo
      .createQueryBuilder("rd")
      .leftJoin(Donor, "donor", "donor.id = rd.donor_id")
      .select("COALESCE(SUM(rd.amount), 0)", "amount_sum")
      .where("rd.is_archived = false")
      .andWhere("rd.record_type = :subscription", { subscription: "subscription" })
      .andWhere("LOWER(COALESCE(rd.status, '')) IN (:...activeStatuses)", {
        activeStatuses: ["active", "past_due", "trialing"],
      })
      .andWhere("rd.created_at BETWEEN :start AND :end", { start, end })
      .andWhere(
        `NOT EXISTS (
          SELECT 1 FROM recurring_donations inst
          WHERE inst.parent_id = rd.id
            AND inst.record_type = 'installment'
            AND inst.is_archived = false
            AND LOWER(COALESCE(inst.status, '')) IN ('completed', 'paid', 'success')
        )`,
      );
    this.applyRecurringSliceFilters(pendingInstallmentsQb, slice);
    const pendingInstallmentsAgg = await pendingInstallmentsQb.getRawOne<{
      amount_sum: string;
    }>();

    const totalPendingInstallmentsAmount = Number(
      pendingInstallmentsAgg?.amount_sum ?? 0,
    );

    // --- Additive Recurring Performance KPIs (do not replace existing cards) ---

    // Subscriptions registered in the selected date range
    const registeredRecurringQb = this.recurringDonationRepo
      .createQueryBuilder("rd")
      .leftJoin(Donor, "donor", "donor.id = rd.donor_id")
      .where("rd.is_archived = false")
      .andWhere("rd.record_type = :subscription", { subscription: "subscription" })
      .andWhere("rd.created_at BETWEEN :start AND :end", { start, end });
    this.applyRecurringSliceFilters(registeredRecurringQb, slice);
    const registeredRecurringDonorsCount = await registeredRecurringQb.getCount();

    // Due donors registered in range with no paid installment yet
    const outstandingDonorsQb = this.recurringDonationRepo
      .createQueryBuilder("rd")
      .leftJoin(Donor, "donor", "donor.id = rd.donor_id")
      .select("COALESCE(COUNT(rd.id), 0)", "count")
      .where("rd.is_archived = false")
      .andWhere("rd.record_type = :subscription", { subscription: "subscription" })
      .andWhere("rd.created_at BETWEEN :start AND :end", { start, end })
      .andWhere(
        `NOT EXISTS (
          SELECT 1 FROM recurring_donations inst
          WHERE inst.parent_id = rd.id
            AND inst.record_type = 'installment'
            AND inst.is_archived = false
            AND LOWER(COALESCE(inst.status, '')) IN ('completed', 'paid', 'success')
        )`,
      );
    this.applyRecurringSliceFilters(outstandingDonorsQb, slice);
    const outstandingDonorsAgg = await outstandingDonorsQb.getRawOne<{
      count: string;
    }>();

    const outstandingDonorsCount = Number(outstandingDonorsAgg?.count ?? 0);

    // Committed Amount: active subscription pledges registered in range
    const committedAmountQb = this.recurringDonationRepo
      .createQueryBuilder("rd")
      .leftJoin(Donor, "donor", "donor.id = rd.donor_id")
      .select("COALESCE(SUM(rd.amount), 0)", "amount_sum")
      .where("rd.is_archived = false")
      .andWhere("rd.record_type = :subscription", { subscription: "subscription" })
      .andWhere("LOWER(COALESCE(rd.status, '')) IN (:...activeStatuses)", {
        activeStatuses: ["active", "past_due", "trialing"],
      })
      .andWhere("rd.created_at BETWEEN :start AND :end", { start, end });
    this.applyRecurringSliceFilters(committedAmountQb, slice);
    const committedAmountAgg = await committedAmountQb.getRawOne<{
      amount_sum: string;
    }>();

    const committedAmount = Number(committedAmountAgg?.amount_sum ?? 0);

    // Committed Monthly: normalize each active subscription (in range) to a monthly run-rate
    const committedMonthlyQb = this.recurringDonationRepo
      .createQueryBuilder("rd")
      .leftJoin(Donor, "donor", "donor.id = rd.donor_id")
      .select(
        `COALESCE(SUM(
          CASE
            WHEN LOWER(COALESCE(rd.billing_interval, 'month')) = 'day'
              THEN (COALESCE(rd.amount, 0)::numeric * 30.0)
                   / GREATEST(COALESCE(rd.billing_interval_count, 1), 1)
            WHEN LOWER(COALESCE(rd.billing_interval, 'month')) = 'week'
              THEN (COALESCE(rd.amount, 0)::numeric * (52.0 / 12.0))
                   / GREATEST(COALESCE(rd.billing_interval_count, 1), 1)
            WHEN LOWER(COALESCE(rd.billing_interval, 'month')) = 'year'
              THEN (COALESCE(rd.amount, 0)::numeric / 12.0)
                   / GREATEST(COALESCE(rd.billing_interval_count, 1), 1)
            ELSE
              COALESCE(rd.amount, 0)::numeric
                / GREATEST(COALESCE(rd.billing_interval_count, 1), 1)
          END
        ), 0)`,
        "amount_sum",
      )
      .where("rd.is_archived = false")
      .andWhere("rd.record_type = :subscription", { subscription: "subscription" })
      .andWhere("LOWER(COALESCE(rd.status, '')) IN (:...activeStatuses)", {
        activeStatuses: ["active", "past_due", "trialing"],
      })
      .andWhere("rd.created_at BETWEEN :start AND :end", { start, end });
    this.applyRecurringSliceFilters(committedMonthlyQb, slice);
    const committedMonthlyAgg = await committedMonthlyQb.getRawOne<{
      amount_sum: string;
    }>();

    const committedMonthlyAmount = Math.round(
      Number(committedMonthlyAgg?.amount_sum ?? 0),
    );

    // This month collection: current calendar month ∩ selected date range
    const now = new Date();
    const calendarMonthStart = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0),
    );
    const calendarMonthEnd = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0, 23, 59, 59, 999),
    );
    const thisMonthStart =
      start > calendarMonthStart ? start : calendarMonthStart;
    const thisMonthEnd = end < calendarMonthEnd ? end : calendarMonthEnd;

    let thisMonthRecurringCollection = 0;
    if (thisMonthStart <= thisMonthEnd) {
      const thisMonthCollectionQb = this.recurringDonationRepo
        .createQueryBuilder("rd")
        .leftJoin(Donor, "donor", "donor.id = rd.donor_id")
        .select("COALESCE(SUM(rd.amount), 0)", "amount_sum")
        .where("rd.is_archived = false")
        .andWhere("rd.record_type = :installment", { installment: "installment" })
        .andWhere("LOWER(COALESCE(rd.status, '')) IN (:...statuses)", {
          statuses: ["completed", "paid", "success"],
        })
        .andWhere(
          "COALESCE(rd.paid_at, rd.created_at) BETWEEN :thisMonthStart AND :thisMonthEnd",
          { thisMonthStart, thisMonthEnd },
        );
      this.applyRecurringSliceFilters(thisMonthCollectionQb, slice);
      const thisMonthCollectionAgg = await thisMonthCollectionQb.getRawOne<{
        amount_sum: string;
      }>();

      thisMonthRecurringCollection = Number(
        thisMonthCollectionAgg?.amount_sum ?? 0,
      );
    }

    // 2c) Recurring donations monthly series (installment amounts)
    const recurringDonationMonthQb = this.recurringDonationRepo
      .createQueryBuilder("rd")
      .leftJoin(Donor, "donor", "donor.id = rd.donor_id")
      .select(
        "DATE_TRUNC('month', COALESCE(rd.paid_at, rd.created_at))",
        "month_start",
      )
      .addSelect("COALESCE(SUM(rd.amount), 0)", "month_amount")
      .where("rd.is_archived = false")
      .andWhere("rd.record_type = :installment", { installment: "installment" })
      .andWhere("LOWER(COALESCE(rd.status, '')) IN (:...statuses)", {
        statuses: ["completed", "paid", "success"],
      })
      .andWhere("COALESCE(rd.paid_at, rd.created_at) BETWEEN :start AND :end", {
        start,
        end,
      })
      .groupBy("month_start")
      .orderBy("month_start", "ASC");
    this.applyRecurringSliceFilters(recurringDonationMonthQb, slice);
    const recurringDonationMonthRows = await recurringDonationMonthQb.getRawMany<{
      month_start: Date;
      month_amount: string;
    }>();

    let recurringDonationsRunning = 0;
    const recurring_donations_series = recurringDonationMonthRows.map((r) => {
      const monthStart = new Date(r.month_start);
      const monthAmount = Number(r.month_amount ?? 0);
      recurringDonationsRunning += monthAmount;
      return {
        month: formatMonth(monthStart),
        month_start_date: monthStart.toISOString().slice(0, 10),
        month_amount: monthAmount,
        total_cumulative: recurringDonationsRunning,
      };
    });

    // 2d) Recurring donors monthly series — paid installments only
    const recurringDonorMonthQb = this.recurringDonationRepo
      .createQueryBuilder("rd")
      .leftJoin(Donor, "donor", "donor.id = rd.donor_id")
      .select(
        "DATE_TRUNC('month', COALESCE(rd.paid_at, rd.created_at))",
        "month_start",
      )
      .addSelect("COALESCE(COUNT(DISTINCT rd.donor_id), 0)", "donors_count")
      .where("rd.is_archived = false")
      .andWhere("rd.donor_id IS NOT NULL")
      .andWhere("rd.record_type = :installment", { installment: "installment" })
      .andWhere("LOWER(COALESCE(rd.status, '')) IN (:...statuses)", {
        statuses: ["completed", "paid", "success"],
      })
      .andWhere("COALESCE(rd.paid_at, rd.created_at) BETWEEN :start AND :end", {
        start,
        end,
      })
      .groupBy("month_start")
      .orderBy("month_start", "ASC");
    this.applyRecurringSliceFilters(recurringDonorMonthQb, slice);
    const recurringDonorMonthRows = await recurringDonorMonthQb.getRawMany<{
      month_start: Date;
      donors_count: string;
    }>();

    let recurringDonorsRunning = 0;
    const recurring_donors_series = recurringDonorMonthRows.map((r) => {
      const monthStart = new Date(r.month_start);
      const donorsCount = Number(r.donors_count ?? 0);
      recurringDonorsRunning += donorsCount;
      return {
        month: formatMonth(monthStart),
        month_start_date: monthStart.toISOString().slice(0, 10),
        donors_count: donorsCount,
        total_cumulative: recurringDonorsRunning,
      };
    });

    // 3–5) Non-recurring KPIs: omit (zero) on recurring-only dashboard
    let activeDonationBoxesCount = 0;
    let donationBoxDonationsAmount = 0;
    let eventsCount = 0;
    let campaignsCount = 0;
    let csrDonationsAmount = 0;
    let onlineDonationsAmount = 0;
    let offlineDonationsAmount = 0;
    let inKindDonationsAmount = 0;

    if (!recurringOnly) {
      const activeBoxesQb = this.donationBoxRepo
        .createQueryBuilder("box")
        .where("box.is_archived = false")
        .andWhere("box.is_active = true")
        .andWhere("box.status = :boxStatus", { boxStatus: BoxStatus.ACTIVE });
      this.applyBoxSliceFilters(activeBoxesQb, "box", slice);
      activeDonationBoxesCount = await activeBoxesQb.getCount();

      const donationBoxAggQb = this.donationBoxDonationRepo
        .createQueryBuilder("b")
        .leftJoin("b.donation_box", "box")
        .select("COALESCE(SUM(b.collection_amount), 0)", "amount_sum")
        .where("b.is_archived = false")
        .andWhere("b.collection_date BETWEEN :start AND :end", { start, end });
      this.applyBoxCollectionSliceFilters(donationBoxAggQb, slice);
      const donationBoxAgg = await donationBoxAggQb.getRawOne<{
        amount_sum: string;
      }>();

      donationBoxDonationsAmount = Number(donationBoxAgg?.amount_sum ?? 0);

      [eventsCount, campaignsCount] = await Promise.all([
        this.eventRepo.count({ where: { is_archived: false } }),
        this.campaignRepo.count({ where: { is_archived: false } }),
      ]);

      // Mutually exclusive channels (no CSR inside Online/Offline).
      // IMPORTANT: do NOT use NOT(donor_type = 'csr' OR ...) — NULL donor_type makes
      // the whole OR unknown and drops valid Online rows (list uses IS NULL OR != 'csr').
      const inKindExpr = `LOWER(COALESCE(d.donation_method, '')) = 'in_kind'`;
      const onlineExpr = `LOWER(COALESCE(d.donation_source, '')) = 'website'`;
      // Same CSR definition as DonationsService.applyExcludeCsrDonationsFilter (positive form)
      const isCsrExpr = `(
        d.organization_id IS NOT NULL
        OR d.csr_poc_id IS NOT NULL
        OR donor.donor_type = 'csr'
        OR (
          d.donor_id IS NOT NULL
          AND d.donor_id IN (
            SELECT poc.legacy_donor_id
            FROM csr_pocs poc
            WHERE poc.legacy_donor_id IS NOT NULL
              AND poc.is_archived = false
          )
        )
      )`;
      // Same as list _exclude_csr (NULL-safe)
      const notCsrExpr = `(
        d.organization_id IS NULL
        AND d.csr_poc_id IS NULL
        AND (donor.id IS NULL OR donor.donor_type IS NULL OR donor.donor_type != 'csr')
        AND (
          d.donor_id IS NULL
          OR d.donor_id NOT IN (
            SELECT poc.legacy_donor_id
            FROM csr_pocs poc
            WHERE poc.legacy_donor_id IS NOT NULL
              AND poc.is_archived = false
          )
        )
      )`;

      const channelQb = this.donationRepo
        .createQueryBuilder("d")
        .leftJoin("d.donor", "donor")
        .select(
          `COALESCE(SUM(CASE
            WHEN ${inKindExpr} THEN d.amount ELSE 0 END), 0)`,
          "in_kind_amount",
        )
        .addSelect(
          `COALESCE(SUM(CASE
            WHEN NOT (${inKindExpr}) AND ${isCsrExpr}
            THEN d.amount ELSE 0 END), 0)`,
          "csr_amount",
        )
        .addSelect(
          `COALESCE(SUM(CASE
            WHEN NOT (${inKindExpr}) AND ${notCsrExpr} AND ${onlineExpr}
            THEN d.amount ELSE 0 END), 0)`,
          "online_amount",
        )
        .addSelect(
          `COALESCE(SUM(CASE
            WHEN NOT (${inKindExpr}) AND ${notCsrExpr} AND NOT (${onlineExpr})
            THEN d.amount ELSE 0 END), 0)`,
          "offline_amount",
        )
        .where("d.is_archived = false")
        .andWhere("LOWER(d.status) = :status", { status: COMPLETED_STATUS })
        .andWhere("d.date BETWEEN :start AND :end", { start, end });
      this.applyDonationSliceFilters(channelQb, slice);

      this.logger.log(
        `[COMPARE][dashboard Online/channels]\nSQL:\n${channelQb.getQuery()}\nPARAMS: ${JSON.stringify(channelQb.getParameters())}\nperiod: ${JSON.stringify({
          start: this.toDateOnly(start),
          end: this.toDateOnly(end),
        })}`,
      );

      const channelAgg = await channelQb.getRawOne<{
        csr_amount: string;
        online_amount: string;
        offline_amount: string;
        in_kind_amount: string;
      }>();

      csrDonationsAmount = Number(channelAgg?.csr_amount ?? 0);
      onlineDonationsAmount = hideOnline
        ? 0
        : Number(channelAgg?.online_amount ?? 0);
      offlineDonationsAmount = Number(channelAgg?.offline_amount ?? 0);
      inKindDonationsAmount = Number(channelAgg?.in_kind_amount ?? 0);

      this.logger.log(
        `[COMPARE][dashboard Online/channels] online=${onlineDonationsAmount} offline=${offlineDonationsAmount} csr=${csrDonationsAmount} in_kind=${inKindDonationsAmount}`,
      );
    }

    // Total = exclusive channels + boxes + recurring (CSR not folded into Online)
    const totalCollectedAmount =
      onlineDonationsAmount +
      offlineDonationsAmount +
      csrDonationsAmount +
      inKindDonationsAmount +
      donationBoxDonationsAmount +
      totalRecurringCollection;

    const cards = {
      total_donations_amount: totalCollectedAmount,
      total_donations_count: totalDonationsCount,
      individual_donors_count: Number(
        donorCounts?.individual_donors_count ?? 0,
      ),
      corporate_donors_count: Number(donorCounts?.corporate_donors_count ?? 0),
      recurring_donors_count: recurringDonorsCount,
      recurring_donations_amount: recurringDonationsAmount,
      recurring_donations_count: recurringDonationsCount,
      total_recurring_collection: totalRecurringCollection,
      total_pending_installments_amount: totalPendingInstallmentsAmount,
      multi_time_donors_count: Number(
        donorCounts?.multi_time_donors_count ?? 0,
      ),
      active_donation_boxes_count: Number(activeDonationBoxesCount ?? 0),
      donation_box_donations_amount: donationBoxDonationsAmount,
      events_count: Number(eventsCount ?? 0),
      campaigns_count: Number(campaignsCount ?? 0),
      registered_recurring_donors_count: registeredRecurringDonorsCount,
      outstanding_donors_count: outstandingDonorsCount,
      committed_amount: committedAmount,
      committed_monthly_amount: committedMonthlyAmount,
      this_month_recurring_collection: thisMonthRecurringCollection,
      csr_donations_amount: csrDonationsAmount,
      online_donations_amount: onlineDonationsAmount,
      offline_donations_amount: offlineDonationsAmount,
      in_kind_donations_amount: inKindDonationsAmount,
    };

    const hasExplicitDates = Boolean(
      query.date || query.start_date || query.end_date || query.year,
    );
    const periodMonths = hasExplicitDates
      ? null
      : Number(query.months != null ? query.months : 24);

    return {
      cards,
      hide_online: hideOnline,
      period: {
        start: this.toDateOnly(start),
        end: this.toDateOnly(end),
        months: Number.isFinite(periodMonths) ? periodMonths : null,
      },
      cumulative,
      recurring_donations_series,
      recurring_donors_series,
    };
  }

  private resolveFundraisingWindow(query: {
    year?: number;
    months?: number;
    date?: string;
    start_date?: string;
    end_date?: string;
  }): { start: Date; end: Date } {
    if (query.date) {
      const start = new Date(query.date);
      const end = new Date(query.date);
      end.setUTCDate(end.getUTCDate() + 1);
      start.setUTCHours(0, 0, 0, 0);
      end.setUTCHours(0, 0, 0, 0);
      return { start, end };
    }
    if (query.start_date || query.end_date) {
      const start = query.start_date
        ? new Date(query.start_date)
        : new Date("1970-01-01");
      const end = query.end_date ? new Date(query.end_date) : new Date();
      start.setUTCHours(0, 0, 0, 0);
      end.setUTCHours(23, 59, 59, 999);
      return { start, end };
    }
    return this.getFundraisingDateRange({
      year: query.year,
      months: query.months,
    });
  }

  private channelExprs() {
    const inKindExpr = `LOWER(COALESCE(d.donation_method, '')) = 'in_kind'`;
    const onlineExpr = `LOWER(COALESCE(d.donation_source, '')) = 'website'`;
    const isCsrExpr = `(
      d.organization_id IS NOT NULL
      OR d.csr_poc_id IS NOT NULL
      OR donor.donor_type = 'csr'
      OR (
        d.donor_id IS NOT NULL
        AND d.donor_id IN (
          SELECT poc.legacy_donor_id
          FROM csr_pocs poc
          WHERE poc.legacy_donor_id IS NOT NULL
            AND poc.is_archived = false
        )
      )
    )`;
    const notCsrExpr = `(
      d.organization_id IS NULL
      AND d.csr_poc_id IS NULL
      AND (donor.id IS NULL OR donor.donor_type IS NULL OR donor.donor_type != 'csr')
      AND (
        d.donor_id IS NULL
        OR d.donor_id NOT IN (
          SELECT poc.legacy_donor_id
          FROM csr_pocs poc
          WHERE poc.legacy_donor_id IS NOT NULL
            AND poc.is_archived = false
        )
      )
    )`;
    return { inKindExpr, onlineExpr, isCsrExpr, notCsrExpr };
  }

  private donorNameSql(alias = "donor") {
    return `
      COALESCE(
        NULLIF(TRIM(${alias}.name), ''),
        NULLIF(TRIM(CONCAT(COALESCE(${alias}.first_name, ''), ' ', COALESCE(${alias}.last_name, ''))), ''),
        NULLIF(TRIM(${alias}.email), ''),
        CASE WHEN ${alias}.id IS NOT NULL THEN 'Donor #' || ${alias}.id::text ELSE NULL END,
        'Unknown donor'
      )
    `;
  }

  /**
   * Paginated drill-down for fundraising overview KPI cards.
   */
  async getFundraisingCardDetails(query: {
    card: string;
    year?: number;
    months?: number;
    date?: string;
    start_date?: string;
    end_date?: string;
    page?: number;
    pageSize?: number;
    recurring_only?: boolean;
    region_id?: number;
    district_id?: number;
    city_id?: number;
    user_id?: number;
  }) {
    const card = String(query.card || "").trim();
    if (!card) throw new Error("card is required");

    const page = Math.max(1, Number(query.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(query.pageSize) || 25));
    const offset = (page - 1) * pageSize;
    const { start, end } = this.resolveFundraisingWindow(query);
    const recurringOnly = query.recurring_only === true;
    const slice = await this.resolveFundraisingSlice(query);
    const { inKindExpr, onlineExpr, isCsrExpr, notCsrExpr } =
      this.channelExprs();
    const donorName = this.donorNameSql("donor");

    const titles: Record<string, { title: string; subtitle: string }> = {
      total_donations_amount: {
        title: "Total Collected · donations",
        subtitle:
          "Completed donations in period (boxes & recurring are separate cards)",
      },
      total_donations_count: {
        title: "Donations (count)",
        subtitle: "Completed donations in the reporting period",
      },
      online_donations_amount: {
        title: "Online Donations",
        subtitle: "Website · completed · CSR & In Kind excluded",
      },
      offline_donations_amount: {
        title: "Offline Donations",
        subtitle: "Non-website · completed · CSR & In Kind excluded",
      },
      csr_donations_amount: {
        title: "CSR Donations",
        subtitle: "Corporate gifts in period",
      },
      in_kind_donations_amount: {
        title: "In Kind Donations",
        subtitle: "Valued in-kind donations in period",
      },
      donation_box_donations_amount: {
        title: "Donation Box Collection",
        subtitle: "Box collections in period",
      },
      total_recurring_collection: {
        title: "Total Recurring Collection",
        subtitle: "Completed installments in period",
      },
      this_month_recurring_collection: {
        title: "This Month Collection",
        subtitle: "Completed installments this calendar month ∩ period",
      },
      individual_donors_count: {
        title: "Individual Donors",
        subtitle: "Non-archived individual donors",
      },
      corporate_donors_count: {
        title: "Corporate Donors",
        subtitle: "Non-archived CSR donors",
      },
      multi_time_donors_count: {
        title: "Multi-time Donors",
        subtitle: "Donors flagged multi-time",
      },
      recurring_donors_count: {
        title: "Active Recurring Donors",
        subtitle: "Subscriptions with ≥1 paid installment in period",
      },
      recurring_donations_count: {
        title: "Active Recurring Donations",
        subtitle: "Subscriptions with ≥1 paid installment in period",
      },
      total_pending_installments_amount: {
        title: "Due Installments",
        subtitle: "Active subscriptions awaiting first installment",
      },
      outstanding_donors_count: {
        title: "Due Donors",
        subtitle: "Registered in period, no paid installment yet",
      },
      registered_recurring_donors_count: {
        title: "Registered Recurring Donors",
        subtitle: "Subscriptions registered in period",
      },
      committed_amount: {
        title: "Committed Amount",
        subtitle: "Active subscription pledges registered in period",
      },
      committed_monthly_amount: {
        title: "Committed Monthly",
        subtitle: "Monthly run-rate of active recurring in period",
      },
      active_donation_boxes_count: {
        title: "Active Donation Boxes",
        subtitle: "Currently active collection units",
      },
      events_count: {
        title: "Events",
        subtitle: "Non-archived events",
      },
      campaigns_count: {
        title: "Campaigns",
        subtitle: "Non-archived campaigns",
      },
    };

    const meta = titles[card];
    if (!meta) throw new Error(`Unknown card: ${card}`);

    const pack = (
      entity: string,
      columns: Array<{ key: string; label: string }>,
      rows: any[],
      totalItems: number,
      totalAmount?: number,
      amountLabel = "Total collection",
    ) => {
      const summary: Record<string, unknown> = {
        total_count: totalItems,
        total_count_formatted: formatCount(totalItems),
      };
      if (totalAmount != null) {
        summary.total_amount = totalAmount;
        summary.total_amount_formatted = formatPkrCompact(totalAmount);
        summary.total_amount_label = amountLabel;
      }
      return {
        card,
        title: meta.title,
        subtitle: meta.subtitle,
        entity,
        columns,
        summary,
        rows,
        pagination: {
          page,
          pageSize,
          totalItems,
          totalPages: Math.max(1, Math.ceil(totalItems / pageSize)),
        },
        period: {
          start: this.toDateOnly(start),
          end: this.toDateOnly(end),
        },
      };
    };

    const donationColumns = [
      { key: "donor_name", label: "Donor" },
      { key: "email", label: "Email" },
      { key: "phone", label: "Phone" },
      { key: "amount", label: "Amount" },
      { key: "date", label: "Date" },
      { key: "status", label: "Status" },
    ];

    const mapDonationRows = (rows: any[]) =>
      rows.map((row) => ({
        id: row.id,
        donor_id: row.donor_id,
        donor_name: row.donor_name,
        email: row.email,
        phone: row.phone,
        amount: formatPkrCompact(toNumber(row.amount)),
        date: row.date
          ? new Date(row.date).toISOString().slice(0, 10)
          : null,
        status: row.status,
        link: row.donor_id ? `/dms/donors/view/${row.donor_id}` : null,
        donation_link: `/donations/online_donations/view/${row.id}`,
      }));

    // ── Donation channel / total cards ────────────────────────────────
    const donationChannelWhere: Record<string, string> = {
      online_donations_amount: `NOT (${inKindExpr}) AND ${notCsrExpr} AND ${onlineExpr}`,
      offline_donations_amount: `NOT (${inKindExpr}) AND ${notCsrExpr} AND NOT (${onlineExpr})`,
      csr_donations_amount: `NOT (${inKindExpr}) AND ${isCsrExpr}`,
      in_kind_donations_amount: inKindExpr,
      total_donations_amount: "TRUE",
      total_donations_count: "TRUE",
    };

    if (donationChannelWhere[card]) {
      if (recurringOnly) {
        throw new Error("This card is not available on recurring-only dashboard");
      }
      if (card === "online_donations_amount" && slice.geo.active) {
        return pack("donation", donationColumns, [], 0, 0, "Total collection");
      }
      const whereExtra = donationChannelWhere[card];
      const baseQb = () => {
        let qb = this.donationRepo
          .createQueryBuilder("d")
          .leftJoin("d.donor", "donor")
          .where("d.is_archived = false")
          .andWhere("LOWER(d.status) = :status", { status: COMPLETED_STATUS })
          .andWhere("d.date BETWEEN :start AND :end", { start, end })
          .andWhere(whereExtra);
        this.applyDonationSliceFilters(qb, slice);
        return qb;
      };

      const countRow = await baseQb()
        .select("COUNT(d.id)", "cnt")
        .addSelect("COALESCE(SUM(d.amount), 0)", "total_amount")
        .getRawOne<{ cnt: string; total_amount: string }>();

      const rows = await baseQb()
        .select("d.id", "id")
        .addSelect("d.donor_id", "donor_id")
        .addSelect(donorName, "donor_name")
        .addSelect("donor.email", "email")
        .addSelect("donor.phone", "phone")
        .addSelect("d.amount", "amount")
        .addSelect("d.date", "date")
        .addSelect("d.status", "status")
        .orderBy("d.date", "DESC")
        .addOrderBy("d.id", "DESC")
        .offset(offset)
        .limit(pageSize)
        .getRawMany();

      return pack(
        "donation",
        donationColumns,
        mapDonationRows(rows),
        toNumber(countRow?.cnt),
        toNumber(countRow?.total_amount),
        "Total collection",
      );
    }

    // ── Donation box collections ──────────────────────────────────────
    if (card === "donation_box_donations_amount") {
      const boxCountQb = this.donationBoxDonationRepo
        .createQueryBuilder("b")
        .leftJoin("b.donation_box", "box")
        .select("COUNT(b.id)", "cnt")
        .addSelect("COALESCE(SUM(b.collection_amount), 0)", "total_amount")
        .where("b.is_archived = false")
        .andWhere("b.collection_date BETWEEN :start AND :end", { start, end });
      this.applyBoxCollectionSliceFilters(boxCountQb, slice);
      const countRow = await boxCountQb.getRawOne<{
        cnt: string;
        total_amount: string;
      }>();

      const boxRowsQb = this.donationBoxDonationRepo
        .createQueryBuilder("b")
        .leftJoin("b.donation_box", "box")
        .select("b.id", "id")
        .addSelect("box.box_id_no", "box_code")
        .addSelect("box.shop_name", "shop_name")
        .addSelect("box.id", "box_id")
        .addSelect("b.collection_amount", "amount")
        .addSelect("b.collection_date", "date")
        .addSelect("b.status", "status")
        .where("b.is_archived = false")
        .andWhere("b.collection_date BETWEEN :start AND :end", { start, end })
        .orderBy("b.collection_date", "DESC")
        .addOrderBy("b.id", "DESC")
        .offset(offset)
        .limit(pageSize);
      this.applyBoxCollectionSliceFilters(boxRowsQb, slice);
      const rows = await boxRowsQb.getRawMany();

      return pack(
        "box_collection",
        [
          { key: "box_code", label: "Unit" },
          { key: "shop_name", label: "Shop" },
          { key: "amount", label: "Amount" },
          { key: "date", label: "Collection date" },
          { key: "status", label: "Status" },
        ],
        rows.map((row) => ({
          id: row.id,
          box_code: row.box_code || (row.box_id ? `Box #${row.box_id}` : "—"),
          shop_name: row.shop_name || "—",
          amount: formatPkrCompact(toNumber(row.amount)),
          date: row.date
            ? new Date(row.date).toISOString().slice(0, 10)
            : null,
          status: row.status,
          link: row.box_id ? `/dms/donation-box/view/${row.box_id}` : null,
        })),
        toNumber(countRow?.cnt),
        toNumber(countRow?.total_amount),
      );
    }

    // ── Recurring installment collection ──────────────────────────────
    if (
      card === "total_recurring_collection" ||
      card === "this_month_recurring_collection"
    ) {
      let rangeStart = start;
      let rangeEnd = end;
      if (card === "this_month_recurring_collection") {
        const now = new Date();
        const calendarMonthStart = new Date(
          Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0),
        );
        const calendarMonthEnd = new Date(
          Date.UTC(
            now.getUTCFullYear(),
            now.getUTCMonth() + 1,
            0,
            23,
            59,
            59,
            999,
          ),
        );
        rangeStart = start > calendarMonthStart ? start : calendarMonthStart;
        rangeEnd = end < calendarMonthEnd ? end : calendarMonthEnd;
      }

      if (rangeStart > rangeEnd) {
        return pack("installment", donationColumns, [], 0, 0);
      }

      const installmentCountQb = this.recurringDonationRepo
        .createQueryBuilder("rd")
        .leftJoin(Donor, "donor", "donor.id = rd.donor_id")
        .select("COUNT(rd.id)", "cnt")
        .addSelect("COALESCE(SUM(rd.amount), 0)", "total_amount")
        .where("rd.is_archived = false")
        .andWhere("rd.record_type = :installment", { installment: "installment" })
        .andWhere("LOWER(COALESCE(rd.status, '')) IN (:...statuses)", {
          statuses: ["completed", "paid", "success"],
        })
        .andWhere(
          "COALESCE(rd.paid_at, rd.created_at) BETWEEN :start AND :end",
          { start: rangeStart, end: rangeEnd },
        );
      this.applyRecurringSliceFilters(installmentCountQb, slice);
      const countRow = await installmentCountQb.getRawOne<{
        cnt: string;
        total_amount: string;
      }>();

      const installmentRowsQb = this.recurringDonationRepo
        .createQueryBuilder("rd")
        .leftJoin(Donor, "donor", "donor.id = rd.donor_id")
        .select("rd.id", "id")
        .addSelect("rd.donor_id", "donor_id")
        .addSelect("rd.parent_id", "plan_id")
        .addSelect(donorName, "donor_name")
        .addSelect("donor.email", "email")
        .addSelect("donor.phone", "phone")
        .addSelect("rd.amount", "amount")
        .addSelect("COALESCE(rd.paid_at, rd.created_at)", "date")
        .addSelect("rd.status", "status")
        .where("rd.is_archived = false")
        .andWhere("rd.record_type = :installment", { installment: "installment" })
        .andWhere("LOWER(COALESCE(rd.status, '')) IN (:...statuses)", {
          statuses: ["completed", "paid", "success"],
        })
        .andWhere(
          "COALESCE(rd.paid_at, rd.created_at) BETWEEN :start AND :end",
          { start: rangeStart, end: rangeEnd },
        )
        .orderBy("COALESCE(rd.paid_at, rd.created_at)", "DESC")
        .addOrderBy("rd.id", "DESC")
        .offset(offset)
        .limit(pageSize);
      this.applyRecurringSliceFilters(installmentRowsQb, slice);
      const rows = await installmentRowsQb.getRawMany();

      return pack(
        "installment",
        donationColumns,
        rows.map((row) => ({
          id: row.id,
          donor_id: row.donor_id,
          donor_name: row.donor_name,
          email: row.email,
          phone: row.phone,
          amount: formatPkrCompact(toNumber(row.amount)),
          date: row.date
            ? new Date(row.date).toISOString().slice(0, 10)
            : null,
          status: row.status,
          link: row.donor_id
            ? `/dms/donors/view/${row.donor_id}`
            : row.plan_id
              ? `/dms/recurring-donations/view/${row.plan_id}`
              : null,
        })),
        toNumber(countRow?.cnt),
        toNumber(countRow?.total_amount),
      );
    }

    // ── Donor flag cards ──────────────────────────────────────────────
    if (
      card === "individual_donors_count" ||
      card === "corporate_donors_count" ||
      card === "multi_time_donors_count"
    ) {
      const qbBase = () => {
        let qb = this.donorRepo
          .createQueryBuilder("donor")
          .where("donor.is_archived = false");
        if (card === "individual_donors_count") {
          qb = qb.andWhere("donor.donor_type = :t", { t: "individual" });
        } else if (card === "corporate_donors_count") {
          qb = qb.andWhere("donor.donor_type = :t", { t: "csr" });
        } else {
          qb = qb.andWhere("donor.multi_time_donor = true");
        }
        if (recurringOnly) qb = qb.andWhere("donor.recurring = true");
        this.applyDonorSliceFilters(qb, "donor", slice);
        return qb;
      };

      const totalItems = await qbBase().getCount();
      const rows = await qbBase()
        .select("donor.id", "donor_id")
        .addSelect(donorName, "donor_name")
        .addSelect("donor.email", "email")
        .addSelect("donor.phone", "phone")
        .addSelect("donor.donor_type", "donor_type")
        .addSelect("donor.last_donation_date", "last_gift")
        .addSelect("donor.total_donated", "lifetime_amount")
        .orderBy("donor.total_donated", "DESC")
        .addOrderBy("donor.id", "DESC")
        .offset(offset)
        .limit(pageSize)
        .getRawMany();

      return pack(
        "donor",
        [
          { key: "donor_name", label: "Donor" },
          { key: "email", label: "Email" },
          { key: "phone", label: "Phone" },
          { key: "last_gift", label: "Last gift" },
          { key: "lifetime_amount", label: "Lifetime value" },
        ],
        rows.map((row) => ({
          donor_id: row.donor_id,
          donor_name: row.donor_name,
          email: row.email,
          phone: row.phone,
          last_gift: row.last_gift
            ? new Date(row.last_gift).toISOString().slice(0, 10)
            : null,
          lifetime_amount: formatPkrCompact(toNumber(row.lifetime_amount)),
          link: `/dms/donors/view/${row.donor_id}`,
        })),
        totalItems,
      );
    }

    // ── Recurring subscription cards ──────────────────────────────────
    const paidExistsSql = `
      EXISTS (
        SELECT 1 FROM recurring_donations inst
        WHERE inst.parent_id = rd.id
          AND inst.record_type = 'installment'
          AND inst.is_archived = false
          AND LOWER(COALESCE(inst.status, '')) IN ('completed', 'paid', 'success')
          AND COALESCE(inst.paid_at, inst.created_at) BETWEEN :start AND :end
      )
    `;
    const noPaidEverSql = `
      NOT EXISTS (
        SELECT 1 FROM recurring_donations inst
        WHERE inst.parent_id = rd.id
          AND inst.record_type = 'installment'
          AND inst.is_archived = false
          AND LOWER(COALESCE(inst.status, '')) IN ('completed', 'paid', 'success')
      )
    `;

    if (
      card === "recurring_donors_count" ||
      card === "recurring_donations_count" ||
      card === "total_pending_installments_amount" ||
      card === "outstanding_donors_count" ||
      card === "registered_recurring_donors_count" ||
      card === "committed_amount" ||
      card === "committed_monthly_amount"
    ) {
      const qbBase = () => {
        let qb = this.recurringDonationRepo
          .createQueryBuilder("rd")
          .leftJoin(Donor, "donor", "donor.id = rd.donor_id")
          .where("rd.is_archived = false")
          .andWhere("rd.record_type = :subscription", {
            subscription: "subscription",
          });

        if (
          card === "recurring_donors_count" ||
          card === "recurring_donations_count"
        ) {
          qb = qb.andWhere(paidExistsSql, { start, end });
        } else if (card === "total_pending_installments_amount") {
          qb = qb
            .andWhere("LOWER(COALESCE(rd.status, '')) IN (:...activeStatuses)", {
              activeStatuses: ["active", "past_due", "trialing"],
            })
            .andWhere("rd.created_at BETWEEN :start AND :end", { start, end })
            .andWhere(noPaidEverSql);
        } else if (card === "outstanding_donors_count") {
          qb = qb
            .andWhere("rd.created_at BETWEEN :start AND :end", { start, end })
            .andWhere(noPaidEverSql);
        } else if (card === "registered_recurring_donors_count") {
          qb = qb.andWhere("rd.created_at BETWEEN :start AND :end", {
            start,
            end,
          });
        } else if (
          card === "committed_amount" ||
          card === "committed_monthly_amount"
        ) {
          qb = qb
            .andWhere("LOWER(COALESCE(rd.status, '')) IN (:...activeStatuses)", {
              activeStatuses: ["active", "past_due", "trialing"],
            })
            .andWhere("rd.created_at BETWEEN :start AND :end", { start, end });
        }
        this.applyRecurringSliceFilters(qb, slice);
        return qb;
      };

      const countQb = qbBase().select("COUNT(rd.id)", "cnt");
      if (
        card === "total_pending_installments_amount" ||
        card === "committed_amount"
      ) {
        countQb.addSelect("COALESCE(SUM(rd.amount), 0)", "total_amount");
      }
      const countRow = await countQb.getRawOne<{
        cnt: string;
        total_amount?: string;
      }>();

      const rows = await qbBase()
        .select("rd.id", "plan_id")
        .addSelect("rd.donor_id", "donor_id")
        .addSelect(donorName, "donor_name")
        .addSelect("donor.email", "email")
        .addSelect("donor.phone", "phone")
        .addSelect("rd.amount", "plan_amount")
        .addSelect("rd.status", "status")
        .addSelect("rd.created_at", "created_at")
        .orderBy("rd.amount", "DESC")
        .addOrderBy("rd.id", "DESC")
        .offset(offset)
        .limit(pageSize)
        .getRawMany();

      return pack(
        "plan",
        [
          { key: "donor_name", label: "Donor" },
          { key: "email", label: "Email" },
          { key: "phone", label: "Phone" },
          { key: "plan_amount", label: "Plan amount" },
          { key: "status", label: "Status" },
          { key: "created_at", label: "Signed up" },
        ],
        rows.map((row) => ({
          plan_id: row.plan_id,
          donor_id: row.donor_id,
          donor_name: row.donor_name,
          email: row.email,
          phone: row.phone,
          plan_amount: formatPkrCompact(toNumber(row.plan_amount)),
          status: row.status,
          created_at: row.created_at
            ? new Date(row.created_at).toISOString().slice(0, 10)
            : null,
          link: row.donor_id
            ? `/dms/donors/view/${row.donor_id}`
            : `/dms/recurring-donations/view/${row.plan_id}`,
        })),
        toNumber(countRow?.cnt),
        countRow?.total_amount != null
          ? toNumber(countRow.total_amount)
          : undefined,
        card === "committed_amount" ? "Committed amount" : "Total pledges",
      );
    }

    // ── Active boxes / events / campaigns ─────────────────────────────
    if (card === "active_donation_boxes_count") {
      const boxCountQb = this.donationBoxRepo
        .createQueryBuilder("box")
        .where("box.is_archived = false")
        .andWhere("box.is_active = true")
        .andWhere("box.status = :status", { status: BoxStatus.ACTIVE });
      this.applyBoxSliceFilters(boxCountQb, "box", slice);
      const totalItems = await boxCountQb.getCount();
      const boxRowsQb = this.donationBoxRepo
        .createQueryBuilder("box")
        .select("box.id", "box_id")
        .addSelect("box.box_id_no", "box_code")
        .addSelect("box.shop_name", "shop_name")
        .addSelect("box.status", "status")
        .addSelect("box.active_since", "active_since")
        .where("box.is_archived = false")
        .andWhere("box.is_active = true")
        .andWhere("box.status = :status", { status: BoxStatus.ACTIVE })
        .orderBy("box.id", "DESC")
        .offset(offset)
        .limit(pageSize);
      this.applyBoxSliceFilters(boxRowsQb, "box", slice);
      const rows = await boxRowsQb.getRawMany();

      return pack(
        "box",
        [
          { key: "box_code", label: "Unit ID" },
          { key: "shop_name", label: "Shop" },
          { key: "status", label: "Status" },
          { key: "active_since", label: "Active since" },
        ],
        rows.map((row) => ({
          box_id: row.box_id,
          box_code: row.box_code || `Box #${row.box_id}`,
          shop_name: row.shop_name || "—",
          status: row.status,
          active_since: row.active_since
            ? new Date(row.active_since).toISOString().slice(0, 10)
            : null,
          link: `/dms/donation-box/view/${row.box_id}`,
        })),
        totalItems,
      );
    }

    if (card === "events_count") {
      const totalItems = await this.eventRepo.count({
        where: { is_archived: false },
      });
      const rows = await this.eventRepo
        .createQueryBuilder("e")
        .select("e.id", "id")
        .addSelect("e.title", "title")
        .addSelect("e.status", "status")
        .addSelect("e.start_at", "start_date")
        .where("e.is_archived = false")
        .orderBy("e.id", "DESC")
        .offset(offset)
        .limit(pageSize)
        .getRawMany();

      return pack(
        "event",
        [
          { key: "title", label: "Event" },
          { key: "status", label: "Status" },
          { key: "start_date", label: "Start" },
        ],
        rows.map((row) => ({
          id: row.id,
          title: row.title || `Event #${row.id}`,
          status: row.status,
          start_date: row.start_date
            ? new Date(row.start_date).toISOString().slice(0, 10)
            : null,
          link: `/dms/events/view/${row.id}`,
        })),
        totalItems,
      );
    }

    if (card === "campaigns_count") {
      const totalItems = await this.campaignRepo.count({
        where: { is_archived: false },
      });
      const rows = await this.campaignRepo
        .createQueryBuilder("c")
        .select("c.id", "id")
        .addSelect("c.title", "title")
        .addSelect("c.status", "status")
        .addSelect("c.start_at", "start_date")
        .where("c.is_archived = false")
        .orderBy("c.id", "DESC")
        .offset(offset)
        .limit(pageSize)
        .getRawMany();

      return pack(
        "campaign",
        [
          { key: "title", label: "Campaign" },
          { key: "status", label: "Status" },
          { key: "start_date", label: "Start" },
        ],
        rows.map((row) => ({
          id: row.id,
          title: row.title || `Campaign #${row.id}`,
          status: row.status,
          start_date: row.start_date
            ? new Date(row.start_date).toISOString().slice(0, 10)
            : null,
          link: `/dms/campaigns/view/${row.id}`,
        })),
        totalItems,
      );
    }

    throw new Error(`Unknown card: ${card}`);
  }

  /**
   * Lightweight public/website stats: only the two recurring-donor KPIs.
   * Same definitions as fundraising-overview cards.
   */
  async getRecurringDonorsCounts(): Promise<{
    registered_recurring_donors_count: number;
    recurring_donors_count: number;
  }> {
    const [registeredRecurringDonorsCount, recurringDonorsAgg] =
      await Promise.all([
        this.recurringDonationRepo
          .createQueryBuilder("rd")
          .where("rd.is_archived = false")
          .andWhere("rd.record_type = :subscription", {
            subscription: "subscription",
          })
          .getCount(),
        this.recurringDonationRepo
          .createQueryBuilder("rd")
          .select("COALESCE(COUNT(rd.id), 0)", "subscription_count")
          .where("rd.is_archived = false")
          .andWhere("rd.record_type = :subscription", {
            subscription: "subscription",
          })
          .andWhere(
            `EXISTS (
              SELECT 1 FROM recurring_donations inst
              WHERE inst.parent_id = rd.id
                AND inst.record_type = 'installment'
                AND inst.is_archived = false
                AND LOWER(COALESCE(inst.status, '')) IN ('completed', 'paid', 'success')
            )`,
          )
          .getRawOne<{ subscription_count: string }>(),
      ]);

    return {
      registered_recurring_donors_count: Number(
        registeredRecurringDonorsCount ?? 0,
      ),
      recurring_donors_count: Number(
        recurringDonorsAgg?.subscription_count ?? 0,
      ),
    };
  }

  async getFundraisingFilterOptions() {
    const [regions, districts, cities, users] = await Promise.all([
      this.regionRepo.find({
        where: { is_active: true },
        select: ["id", "name"],
        order: { name: "ASC" },
      }),
      this.districtRepo.find({
        where: { is_active: true },
        select: ["id", "name", "region_id"],
        order: { name: "ASC" },
      }),
      this.cityRepo.find({
        where: { is_active: true },
        select: ["id", "name", "district_id", "region_id"],
        order: { name: "ASC" },
      }),
      this.userRepo
        .createQueryBuilder("user")
        .select([
          "user.id",
          "user.first_name",
          "user.last_name",
          "user.email",
          "user.department",
        ])
        .where("user.department = :department", {
          department: Department.FUND_RAISING,
        })
        .andWhere("user.is_archived = :archived", { archived: false })
        .orderBy("user.first_name", "ASC")
        .addOrderBy("user.last_name", "ASC")
        .getMany(),
    ]);

    return {
      regions: regions.map((r) => ({ id: r.id, name: r.name })),
      districts: districts.map((d) => ({
        id: d.id,
        name: d.name,
        region_id: d.region_id,
      })),
      cities: cities.map((c) => ({
        id: c.id,
        name: c.name,
        district_id: c.district_id,
        region_id: c.region_id,
      })),
      users: users
        .filter((u) => u.department === Department.FUND_RAISING)
        .map((u) => ({
          id: u.id,
          name:
            [u.first_name, u.last_name].filter(Boolean).join(" ").trim() ||
            u.email ||
            `User #${u.id}`,
          department: u.department,
        })),
    };
  }

  private toPositiveId(value: unknown): number | null {
    const n = Number(value);
    return Number.isInteger(n) && n > 0 ? n : null;
  }

  private normalizePlace(value: string | null | undefined): string {
    return String(value || "")
      .trim()
      .toLowerCase();
  }

  private async resolveFundraisingSlice(query: {
    region_id?: number;
    district_id?: number;
    city_id?: number;
    user_id?: number;
  }): Promise<{
    userId: number | null;
    geo: {
      active: boolean;
      cityIds: number[];
      cityNames: string[];
      placeNames: string[];
    };
  }> {
    const requestedUserId = this.toPositiveId(query.user_id);
    let userId: number | null = null;
    if (requestedUserId) {
      const fundRaisingUser = await this.userRepo.findOne({
        where: {
          id: requestedUserId,
          department: Department.FUND_RAISING,
          is_archived: false,
        },
        select: ["id"],
      });
      userId = fundRaisingUser?.id ?? null;
    }
    const cityId = this.toPositiveId(query.city_id);
    const districtId = this.toPositiveId(query.district_id);
    const regionId = this.toPositiveId(query.region_id);
    const geo = {
      active: Boolean(cityId || districtId || regionId),
      cityIds: [] as number[],
      cityNames: [] as string[],
      placeNames: [] as string[],
    };

    if (!geo.active) {
      return { userId, geo };
    }

    let cities: City[] = [];
    const placeNames = new Set<string>();

    if (cityId) {
      const city = await this.cityRepo.findOne({
        where: { id: cityId, is_active: true },
      });
      if (city) {
        cities = [city];
        placeNames.add(this.normalizePlace(city.name));
      }
    } else if (districtId) {
      const district = await this.districtRepo.findOne({
        where: { id: districtId, is_active: true },
      });
      if (district) placeNames.add(this.normalizePlace(district.name));
      cities = await this.cityRepo.find({
        where: { district_id: districtId, is_active: true },
      });
    } else if (regionId) {
      const region = await this.regionRepo.findOne({
        where: { id: regionId, is_active: true },
      });
      if (region) placeNames.add(this.normalizePlace(region.name));
      cities = await this.cityRepo.find({
        where: { region_id: regionId, is_active: true },
      });
      const districts = await this.districtRepo.find({
        where: { region_id: regionId, is_active: true },
        select: ["id", "name"],
      });
      districts.forEach((d) => placeNames.add(this.normalizePlace(d.name)));
    }

    cities.forEach((c) => {
      geo.cityIds.push(c.id);
      const name = this.normalizePlace(c.name);
      if (name) {
        geo.cityNames.push(name);
        placeNames.add(name);
      }
    });
    geo.cityNames = Array.from(new Set(geo.cityNames));
    geo.placeNames = Array.from(placeNames).filter(Boolean);
    return { userId, geo };
  }

  private applyDonationSliceFilters<T>(
    qb: SelectQueryBuilder<T>,
    slice: Awaited<ReturnType<DashboardAggregateService["resolveFundraisingSlice"]>>,
  ): void {
    if (slice.userId) {
      qb.andWhere("d.created_by = :sliceUserId", { sliceUserId: slice.userId });
    }
    if (!slice.geo.active) return;

    qb.andWhere("LOWER(COALESCE(d.donation_source, '')) != :websiteSource", {
      websiteSource: "website",
    });

    if (!slice.geo.cityNames.length && !slice.geo.placeNames.length) {
      qb.andWhere("1 = 0");
      return;
    }

    qb.andWhere(
      new Brackets((outer) => {
        if (slice.geo.cityNames.length) {
          outer.orWhere(
            "LOWER(TRIM(COALESCE(d.city, ''))) IN (:...sliceCityNames)",
            { sliceCityNames: slice.geo.cityNames },
          );
          outer.orWhere(
            "LOWER(TRIM(COALESCE(donor.city, ''))) IN (:...sliceCityNames)",
            { sliceCityNames: slice.geo.cityNames },
          );
        }
        slice.geo.placeNames.forEach((name, index) => {
          outer.orWhere(
            `LOWER(COALESCE(d.geo_search, '')) LIKE :slicePlace${index}`,
            { [`slicePlace${index}`]: `%${name}%` },
          );
          outer.orWhere(
            `LOWER(COALESCE(donor.geo_search, '')) LIKE :slicePlace${index}`,
            { [`slicePlace${index}`]: `%${name}%` },
          );
        });
      }),
    );
  }

  private applyDonorSliceFilters<T>(
    qb: SelectQueryBuilder<T>,
    alias: string,
    slice: Awaited<ReturnType<DashboardAggregateService["resolveFundraisingSlice"]>>,
  ): void {
    if (slice.userId) {
      qb.andWhere(
        new Brackets((outer) => {
          outer.orWhere(`${alias}.created_by = :sliceUserId`, {
            sliceUserId: slice.userId,
          });
          outer.orWhere(`${alias}.assigned_to = :sliceUserId`, {
            sliceUserId: slice.userId,
          });
        }),
      );
    }
    if (!slice.geo.active) return;
    if (!slice.geo.cityNames.length && !slice.geo.placeNames.length) {
      qb.andWhere("1 = 0");
      return;
    }
    qb.andWhere(
      new Brackets((outer) => {
        if (slice.geo.cityNames.length) {
          outer.orWhere(
            `LOWER(TRIM(COALESCE(${alias}.city, ''))) IN (:...sliceCityNames)`,
            { sliceCityNames: slice.geo.cityNames },
          );
        }
        slice.geo.placeNames.forEach((name, index) => {
          outer.orWhere(
            `LOWER(COALESCE(${alias}.geo_search, '')) LIKE :sliceDonorPlace${index}`,
            { [`sliceDonorPlace${index}`]: `%${name}%` },
          );
        });
      }),
    );
  }

  private applyRecurringSliceFilters<T>(
    qb: SelectQueryBuilder<T>,
    slice: Awaited<ReturnType<DashboardAggregateService["resolveFundraisingSlice"]>>,
  ): void {
    if (slice.userId) {
      qb.andWhere(
        new Brackets((outer) => {
          outer.orWhere("rd.created_by = :sliceUserId", {
            sliceUserId: slice.userId,
          });
          outer.orWhere("donor.assigned_to = :sliceUserId", {
            sliceUserId: slice.userId,
          });
          outer.orWhere("donor.created_by = :sliceUserId", {
            sliceUserId: slice.userId,
          });
        }),
      );
    }
    if (!slice.geo.active) return;
    this.applyDonorSliceFilters(qb, "donor", {
      ...slice,
      userId: null,
    });
  }

  private applyBoxSliceFilters<T>(
    qb: SelectQueryBuilder<T>,
    alias: string,
    slice: Awaited<ReturnType<DashboardAggregateService["resolveFundraisingSlice"]>>,
  ): void {
    if (slice.userId) {
      qb.andWhere(`${alias}.created_by = :sliceUserId`, {
        sliceUserId: slice.userId,
      });
    }
    if (!slice.geo.active) return;
    if (!slice.geo.cityIds.length) {
      qb.andWhere("1 = 0");
      return;
    }
    qb.andWhere(`${alias}.city_id IN (:...sliceCityIds)`, {
      sliceCityIds: slice.geo.cityIds,
    });
  }

  private applyBoxCollectionSliceFilters<T>(
    qb: SelectQueryBuilder<T>,
    slice: Awaited<ReturnType<DashboardAggregateService["resolveFundraisingSlice"]>>,
  ): void {
    if (slice.userId) {
      qb.andWhere("b.collected_by_id = :sliceUserId", {
        sliceUserId: slice.userId,
      });
    }
    if (!slice.geo.active) return;
    if (!slice.geo.cityIds.length) {
      qb.andWhere("1 = 0");
      return;
    }
    qb.andWhere("box.city_id IN (:...sliceCityIds)", {
      sliceCityIds: slice.geo.cityIds,
    });
  }
}
