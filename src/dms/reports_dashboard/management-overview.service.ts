import { Injectable } from "@nestjs/common";
import { DataSource } from "typeorm";
import {
  COMPLETED_DONATION_STATUSES,
  FAILED_DONATION_STATUSES,
  PENDING_DONATION_STATUSES,
  formatCount,
  formatPkrCompact,
  pctChange,
  ptsChange,
  toNumber,
} from "./report-format.util";

export interface ManagementOverviewQuery {
  period?: string;
  project?: string;
  date?: string;
  start_date?: string;
  end_date?: string;
  region_id?: string | number;
  district_id?: string | number;
  city_id?: string | number;
  user_id?: string | number;
}

type OverviewSlice = {
  start: string;
  end: string;
  prevStart: string;
  prevEnd: string;
  label: string;
  prevLabel: string;
  year: number;
  monthIndex: number;
  project: string;
  userId: number | null;
  geoActive: boolean;
  cityIds: number[];
  cityNames: string[];
  placeNames: string[];
};

@Injectable()
export class ManagementOverviewService {
  constructor(private readonly dataSource: DataSource) {}

  private async q(sql: string, params: any[] = []): Promise<any[]> {
    try {
      return await this.dataSource.query(sql, params);
    } catch {
      return [];
    }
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

  private isDateOnly(value?: string): boolean {
    return Boolean(value && /^\d{4}-\d{2}-\d{2}$/.test(value));
  }

  private addDays(dateOnly: string, days: number): string {
    const d = new Date(`${dateOnly}T00:00:00`);
    d.setDate(d.getDate() + days);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  private daysBetween(start: string, end: string): number {
    const a = new Date(`${start}T00:00:00`).getTime();
    const b = new Date(`${end}T00:00:00`).getTime();
    return Math.max(1, Math.round((b - a) / 86400000) + 1);
  }

  private formatDayLabel(dateOnly: string): string {
    const d = new Date(`${dateOnly}T00:00:00`);
    return d.toLocaleString("en-GB", {
      day: "numeric",
      month: "short",
      year: "numeric",
    });
  }

  async getFilterOptions() {
    const [regions, districts, cities, users] = await Promise.all([
      this.q(
        `SELECT id, name FROM regions WHERE COALESCE(is_active, true) = true ORDER BY name ASC`,
      ),
      this.q(
        `SELECT id, name, region_id FROM districts WHERE COALESCE(is_active, true) = true ORDER BY name ASC`,
      ),
      this.q(
        `SELECT id, name, district_id, region_id FROM cities WHERE COALESCE(is_active, true) = true ORDER BY name ASC`,
      ),
      this.q(
        `SELECT id, first_name, last_name, email, department
         FROM "user"
         WHERE department = 'fund_raising'
           AND COALESCE(is_archived, false) = false
         ORDER BY first_name ASC, last_name ASC`,
      ),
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
        .filter((u) => String(u.department || "") === "fund_raising")
        .map((u) => ({
          id: u.id,
          name:
            [u.first_name, u.last_name].filter(Boolean).join(" ").trim() ||
            u.email ||
            `User #${u.id}`,
          department: "fund_raising",
        })),
    };
  }

  private defaultOverviewWindow() {
    const now = new Date();
    const year = now.getFullYear();
    const monthIndex = now.getMonth();
    const pad = (n: number) => String(n).padStart(2, "0");
    const endDay = new Date(year, monthIndex + 1, 0).getDate();
    const start = `${year - 1}-01-01`;
    const end = `${year}-${pad(monthIndex + 1)}-${pad(endDay)}`;
    const span = this.daysBetween(start, end);
    const prevEnd = this.addDays(start, -1);
    const prevStart = this.addDays(prevEnd, -(span - 1));
    return {
      start,
      end,
      prevStart,
      prevEnd,
      label: `${year - 1} – ${now.toLocaleString("en-US", { month: "long", year: "numeric" })}`,
      prevLabel: "prior period",
      year,
      monthIndex,
    };
  }

  private async resolveSlice(
    query: ManagementOverviewQuery,
  ): Promise<OverviewSlice> {
    const window = this.defaultOverviewWindow();
    let start = window.start;
    let end = window.end;
    let prevStart = window.prevStart;
    let prevEnd = window.prevEnd;
    let label = window.label;
    let prevLabel = window.prevLabel;
    let year = window.year;
    let monthIndex = window.monthIndex;

    if (this.isDateOnly(query.date)) {
      start = query.date!;
      end = query.date!;
      prevStart = this.addDays(start, -1);
      prevEnd = prevStart;
      label = this.formatDayLabel(start);
      prevLabel = this.formatDayLabel(prevStart);
      const d = new Date(`${start}T00:00:00`);
      year = d.getFullYear();
      monthIndex = d.getMonth();
    } else if (
      this.isDateOnly(query.start_date) ||
      this.isDateOnly(query.end_date)
    ) {
      start = this.isDateOnly(query.start_date)
        ? query.start_date!
        : window.start;
      end = this.isDateOnly(query.end_date) ? query.end_date! : window.end;
      if (start > end) {
        const swap = start;
        start = end;
        end = swap;
      }
      const span = this.daysBetween(start, end);
      prevEnd = this.addDays(start, -1);
      prevStart = this.addDays(prevEnd, -(span - 1));
      label = `${this.formatDayLabel(start)} – ${this.formatDayLabel(end)}`;
      prevLabel = "prior period";
      const d = new Date(`${end}T00:00:00`);
      year = d.getFullYear();
      monthIndex = d.getMonth();
    }

    const cityId = this.toPositiveId(query.city_id);
    const districtId = this.toPositiveId(query.district_id);
    const regionId = this.toPositiveId(query.region_id);
    const geoActive = Boolean(cityId || districtId || regionId);
    const cityIds: number[] = [];
    const cityNames: string[] = [];
    const placeNames = new Set<string>();

    if (cityId) {
      const rows = await this.q(
        `SELECT id, name FROM cities WHERE id = $1 AND COALESCE(is_active, true) = true`,
        [cityId],
      );
      if (rows[0]) {
        cityIds.push(Number(rows[0].id));
        const name = this.normalizePlace(rows[0].name);
        if (name) {
          cityNames.push(name);
          placeNames.add(name);
        }
      }
    } else if (districtId) {
      const districtRows = await this.q(
        `SELECT id, name FROM districts WHERE id = $1 AND COALESCE(is_active, true) = true`,
        [districtId],
      );
      if (districtRows[0]) {
        placeNames.add(this.normalizePlace(districtRows[0].name));
      }
      const cityRows = await this.q(
        `SELECT id, name FROM cities WHERE district_id = $1 AND COALESCE(is_active, true) = true`,
        [districtId],
      );
      cityRows.forEach((c) => {
        cityIds.push(Number(c.id));
        const name = this.normalizePlace(c.name);
        if (name) {
          cityNames.push(name);
          placeNames.add(name);
        }
      });
    } else if (regionId) {
      const regionRows = await this.q(
        `SELECT id, name FROM regions WHERE id = $1 AND COALESCE(is_active, true) = true`,
        [regionId],
      );
      if (regionRows[0]) {
        placeNames.add(this.normalizePlace(regionRows[0].name));
      }
      const districtRows = await this.q(
        `SELECT id, name FROM districts WHERE region_id = $1 AND COALESCE(is_active, true) = true`,
        [regionId],
      );
      districtRows.forEach((d) =>
        placeNames.add(this.normalizePlace(d.name)),
      );
      const cityRows = await this.q(
        `SELECT id, name FROM cities WHERE region_id = $1 AND COALESCE(is_active, true) = true`,
        [regionId],
      );
      cityRows.forEach((c) => {
        cityIds.push(Number(c.id));
        const name = this.normalizePlace(c.name);
        if (name) {
          cityNames.push(name);
          placeNames.add(name);
        }
      });
    }

    let userId = this.toPositiveId(query.user_id);
    if (userId) {
      const userRows = await this.q(
        `SELECT id FROM "user"
         WHERE id = $1
           AND department = 'fund_raising'
           AND COALESCE(is_archived, false) = false`,
        [userId],
      );
      userId = userRows[0] ? Number(userRows[0].id) : null;
    }

    const project = String(query.project || "all").trim() || "all";

    return {
      start,
      end,
      prevStart,
      prevEnd,
      label,
      prevLabel,
      year,
      monthIndex,
      project,
      userId,
      geoActive,
      cityIds: Array.from(new Set(cityIds)),
      cityNames: Array.from(new Set(cityNames)),
      placeNames: Array.from(placeNames).filter(Boolean),
    };
  }

  private pushParam(params: any[], value: unknown): string {
    params.push(value);
    return `$${params.length}`;
  }

  private projectSql(alias: string, slice: OverviewSlice, params: any[]): string {
    if (!slice.project || slice.project === "all") return "";
    const project = slice.project.toLowerCase();
    const idExpr = `LOWER(TRIM(COALESCE(${alias}.project_id, '')))`;
    const nameExpr = `LOWER(TRIM(COALESCE(${alias}.project_name, '')))`;

    if (project === "general") {
      return ` AND (
        (${idExpr} = '' AND ${nameExpr} = '')
        OR ${idExpr} IN ('general', 'general-donation', 'general_donation', 'na', 'n/a')
        OR ${nameExpr} IN ('general', 'general donation', 'n/a', 'na')
      )`;
    }

    const needles =
      project === "clean_water"
        ? ["clean_water", "clean-water", "clean water"]
        : [project.replace(/_/g, " "), project.replace(/_/g, "-"), project];
    const parts = needles.map((needle) => {
      const p = this.pushParam(params, `%${needle}%`);
      return `${idExpr} LIKE ${p} OR ${nameExpr} LIKE ${p}`;
    });
    return ` AND (${parts.join(" OR ")})`;
  }

  private donationSliceSql(
    slice: OverviewSlice,
    params: any[],
    donationAlias = "d",
    donorAlias = "donor",
  ): string {
    let sql = "";
    if (slice.userId) {
      sql += ` AND ${donationAlias}.created_by = ${this.pushParam(params, slice.userId)}`;
    }
    if (!slice.geoActive) return sql;

    sql += ` AND LOWER(COALESCE(${donationAlias}.donation_source, '')) != 'website'`;
    if (!slice.cityNames.length && !slice.placeNames.length) {
      return `${sql} AND 1 = 0`;
    }

    const geoParts: string[] = [];
    if (slice.cityNames.length) {
      const p = this.pushParam(params, slice.cityNames);
      geoParts.push(
        `LOWER(TRIM(COALESCE(${donationAlias}.city, ''))) = ANY(${p})`,
      );
      geoParts.push(
        `LOWER(TRIM(COALESCE(${donorAlias}.city, ''))) = ANY(${p})`,
      );
    }
    slice.placeNames.forEach((name) => {
      const p = this.pushParam(params, `%${name}%`);
      geoParts.push(
        `LOWER(COALESCE(${donationAlias}.geo_search, '')) LIKE ${p}`,
      );
      geoParts.push(`LOWER(COALESCE(${donorAlias}.geo_search, '')) LIKE ${p}`);
    });
    return `${sql} AND (${geoParts.join(" OR ")})`;
  }

  private donorSliceSql(
    slice: OverviewSlice,
    params: any[],
    alias = "u",
  ): string {
    let sql = "";
    if (slice.userId) {
      const p = this.pushParam(params, slice.userId);
      sql += ` AND (${alias}.created_by = ${p} OR ${alias}.assigned_to = ${p})`;
    }
    if (!slice.geoActive) return sql;
    if (!slice.cityNames.length && !slice.placeNames.length) {
      return `${sql} AND 1 = 0`;
    }
    const geoParts: string[] = [];
    if (slice.cityNames.length) {
      const p = this.pushParam(params, slice.cityNames);
      geoParts.push(`LOWER(TRIM(COALESCE(${alias}.city, ''))) = ANY(${p})`);
    }
    slice.placeNames.forEach((name) => {
      const p = this.pushParam(params, `%${name}%`);
      geoParts.push(`LOWER(COALESCE(${alias}.geo_search, '')) LIKE ${p}`);
    });
    return `${sql} AND (${geoParts.join(" OR ")})`;
  }

  private recurringSliceSql(slice: OverviewSlice, params: any[]): string {
    let sql = "";
    if (slice.userId) {
      const p = this.pushParam(params, slice.userId);
      sql += ` AND (rd.created_by = ${p} OR donor.assigned_to = ${p} OR donor.created_by = ${p})`;
    }
    if (!slice.geoActive) return sql;
    return `${sql}${this.donorSliceSql(
      { ...slice, userId: null },
      params,
      "donor",
    )}`;
  }

  private boxSliceSql(slice: OverviewSlice, params: any[], alias = "box"): string {
    let sql = "";
    if (slice.userId) {
      sql += ` AND ${alias}.created_by = ${this.pushParam(params, slice.userId)}`;
    }
    if (!slice.geoActive) return sql;
    if (!slice.cityIds.length) return `${sql} AND 1 = 0`;
    return `${sql} AND ${alias}.city_id = ANY(${this.pushParam(params, slice.cityIds)})`;
  }

  private boxCollectionSliceSql(slice: OverviewSlice, params: any[]): string {
    let sql = "";
    if (slice.userId) {
      sql += ` AND b.collected_by_id = ${this.pushParam(params, slice.userId)}`;
    }
    if (!slice.geoActive) return sql;
    if (!slice.cityIds.length) return `${sql} AND 1 = 0`;
    return `${sql} AND box.city_id = ANY(${this.pushParam(params, slice.cityIds)})`;
  }

  private includeBoxCollections(slice: OverviewSlice): boolean {
    return !slice.project || slice.project === "all";
  }

  private async sumBoxCollections(
    slice: OverviewSlice,
    start: string,
    end: string,
  ): Promise<number> {
    if (!this.includeBoxCollections(slice)) return 0;
    const params: any[] = [start, end];
    const rows = await this.q(
      `
      SELECT COALESCE(SUM(COALESCE(b.collection_amount, 0)), 0) AS total
      FROM donation_box_donations b
      LEFT JOIN donation_boxes box ON box.id = b.donation_box_id
      WHERE b.is_archived = false
        AND b.collection_date >= $1::date AND b.collection_date <= $2::date
        ${this.boxCollectionSliceSql(slice, params)}
      `,
      params,
    );
    return toNumber(rows[0]?.total);
  }

  async getOverview(query: ManagementOverviewQuery = {}) {
    const slice = await this.resolveSlice(query);
    const completedIn = COMPLETED_DONATION_STATUSES.map((s) => `'${s}'`).join(
      ",",
    );
    const pendingIn = PENDING_DONATION_STATUSES.map((s) => `'${s}'`).join(",");
    const failedIn = FAILED_DONATION_STATUSES.map((s) => `'${s}'`).join(",");

    const raisedParams: any[] = [slice.start, slice.end];
    const raisedSql = `
      SELECT COALESCE(SUM(COALESCE(d.paid_amount, d.amount, 0)), 0) AS total
      FROM donations d
      LEFT JOIN donors donor ON donor.id = d.donor_id
      WHERE d.is_archived = false
        AND LOWER(COALESCE(d.status, '')) IN (${completedIn})
        AND d.date >= $1::date AND d.date <= $2::date
        ${this.projectSql("d", slice, raisedParams)}
        ${this.donationSliceSql(slice, raisedParams)}
    `;
    const raisedDonations = toNumber(
      (await this.q(raisedSql, raisedParams))[0]?.total,
    );
    const raisedBoxes = await this.sumBoxCollections(
      slice,
      slice.start,
      slice.end,
    );
    const raised = raisedDonations + raisedBoxes;
    const raisedPrevParams: any[] = [slice.prevStart, slice.prevEnd];
    const raisedPrevSql = `
      SELECT COALESCE(SUM(COALESCE(d.paid_amount, d.amount, 0)), 0) AS total
      FROM donations d
      LEFT JOIN donors donor ON donor.id = d.donor_id
      WHERE d.is_archived = false
        AND LOWER(COALESCE(d.status, '')) IN (${completedIn})
        AND d.date >= $1::date AND d.date <= $2::date
        ${this.projectSql("d", slice, raisedPrevParams)}
        ${this.donationSliceSql(slice, raisedPrevParams)}
    `;
    const raisedPrevDonations = toNumber(
      (await this.q(raisedPrevSql, raisedPrevParams))[0]?.total,
    );
    const raisedPrevBoxes = await this.sumBoxCollections(
      slice,
      slice.prevStart,
      slice.prevEnd,
    );
    const raisedPrev = raisedPrevDonations + raisedPrevBoxes;
    const raisedDelta = pctChange(raised, raisedPrev);

    const pendingParams: any[] = [];
    const pendingLive = await this.q(
      `
      SELECT
        COUNT(*)::int AS cnt,
        COALESCE(SUM(COALESCE(d.paid_amount, d.amount, 0)), 0) AS total,
        COUNT(*) FILTER (WHERE d.created_at < NOW() - INTERVAL '7 days')::int AS older_7
      FROM donations d
      LEFT JOIN donors donor ON donor.id = d.donor_id
      WHERE d.is_archived = false
        AND LOWER(COALESCE(d.status, '')) IN (${pendingIn})
        ${this.projectSql("d", slice, pendingParams)}
        ${this.donationSliceSql(slice, pendingParams)}
    `,
      pendingParams,
    );

    const boxPendingParams: any[] = [];
    const boxPending = await this.q(
      `
      SELECT
        COUNT(*)::int AS cnt,
        COALESCE(SUM(COALESCE(b.collection_amount, 0)), 0) AS total,
        COUNT(*) FILTER (WHERE b.created_at < NOW() - INTERVAL '7 days')::int AS older_7
      FROM donation_box_donations b
      LEFT JOIN donation_boxes box ON box.id = b.donation_box_id
      WHERE b.is_archived = false
        AND LOWER(COALESCE(b.status, '')) = 'pending'
        ${this.boxCollectionSliceSql(slice, boxPendingParams)}
    `,
      boxPendingParams,
    );
    const pendingCountAll =
      toNumber(pendingLive[0]?.cnt) + toNumber(boxPending[0]?.cnt);
    const pendingAmountAll =
      toNumber(pendingLive[0]?.total) + toNumber(boxPending[0]?.total);
    const pendingOlder7 =
      toNumber(pendingLive[0]?.older_7) + toNumber(boxPending[0]?.older_7);

    const failedParams: any[] = [slice.start, slice.end];
    const failedSql = `
      SELECT
        COUNT(*) FILTER (
          WHERE LOWER(COALESCE(d.status, '')) IN (${failedIn})
        )::int AS failed_cnt,
        COALESCE(SUM(
          CASE WHEN LOWER(COALESCE(d.status, '')) IN (${failedIn})
            THEN COALESCE(d.paid_amount, d.amount, 0) ELSE 0 END
        ), 0) AS failed_amt,
        COUNT(*)::int AS started_cnt
      FROM donations d
      LEFT JOIN donors donor ON donor.id = d.donor_id
      WHERE d.is_archived = false
        AND LOWER(COALESCE(d.donation_source, '')) = 'website'
        AND d.date >= $1::date AND d.date <= $2::date
        ${this.projectSql("d", slice, failedParams)}
        ${this.donationSliceSql(slice, failedParams)}
    `;
    const failedRows = slice.geoActive
      ? [{ failed_cnt: 0, failed_amt: 0, started_cnt: 0 }]
      : await this.q(failedSql, failedParams);
    const failedCnt = toNumber(failedRows[0]?.failed_cnt);
    const failedAmt = toNumber(failedRows[0]?.failed_amt);
    const startedCnt = toNumber(failedRows[0]?.started_cnt);
    const failRate = startedCnt > 0 ? (failedCnt / startedCnt) * 100 : 0;

    const failedPrevParams: any[] = [slice.prevStart, slice.prevEnd];
    const failedPrevSql = `
      SELECT
        COUNT(*) FILTER (
          WHERE LOWER(COALESCE(d.status, '')) IN (${failedIn})
        )::int AS failed_cnt,
        COALESCE(SUM(
          CASE WHEN LOWER(COALESCE(d.status, '')) IN (${failedIn})
            THEN COALESCE(d.paid_amount, d.amount, 0) ELSE 0 END
        ), 0) AS failed_amt,
        COUNT(*)::int AS started_cnt
      FROM donations d
      LEFT JOIN donors donor ON donor.id = d.donor_id
      WHERE d.is_archived = false
        AND LOWER(COALESCE(d.donation_source, '')) = 'website'
        AND d.date >= $1::date AND d.date <= $2::date
        ${this.projectSql("d", slice, failedPrevParams)}
        ${this.donationSliceSql(slice, failedPrevParams)}
    `;
    const failedPrevRows = slice.geoActive
      ? [{ failed_cnt: 0, started_cnt: 0 }]
      : await this.q(failedPrevSql, failedPrevParams);
    const failedPrevCnt = toNumber(failedPrevRows[0]?.failed_cnt);
    const startedPrevCnt = toNumber(failedPrevRows[0]?.started_cnt);
    const failRatePrev =
      startedPrevCnt > 0 ? (failedPrevCnt / startedPrevCnt) * 100 : 0;
    const failDelta = ptsChange(failRate, failRatePrev);

    const donorParams: any[] = [];
    const donorRows = await this.q(
      `
      SELECT
        COUNT(*)::int AS total,
        COUNT(*) FILTER (
          WHERE LOWER(COALESCE(source, '')) IN ('website', 'online', 'payfast', 'stripe')
        )::int AS online_cnt,
        COUNT(*) FILTER (
          WHERE LOWER(COALESCE(source, '')) NOT IN ('website', 'online', 'payfast', 'stripe')
             OR source IS NULL
        )::int AS offline_cnt
      FROM donors u
      WHERE COALESCE(u.is_archived, false) = false
        ${this.donorSliceSql(slice, donorParams, "u")}
    `,
      donorParams,
    );
    const donorsTotal = toNumber(donorRows[0]?.total);
    const donorsOnline = slice.geoActive
      ? 0
      : toNumber(donorRows[0]?.online_cnt);
    const donorsOffline = toNumber(donorRows[0]?.offline_cnt);

    const recurringParams: any[] = [];
    let recurring = (
      await this.q(
        `
        SELECT
          COUNT(*) FILTER (WHERE LOWER(COALESCE(rd.status, '')) = 'active')::int AS active_plans,
          COUNT(*)::int AS all_plans,
          COALESCE(SUM(
            CASE WHEN LOWER(COALESCE(rd.status, '')) = 'active'
              THEN COALESCE(rd.amount, 0) ELSE 0 END
          ), 0) AS active_amount,
          COALESCE(SUM(COALESCE(rd.amount, 0)), 0) AS committed_amount,
          COUNT(*) FILTER (
            WHERE LOWER(COALESCE(rd.status, '')) = 'active'
              AND COALESCE(rd.amount, 0) > 0
          )::int AS paying_plans
        FROM recurring_donations rd
        LEFT JOIN donors donor ON donor.id = rd.donor_id
        WHERE rd.is_archived = false
          AND rd.parent_id IS NULL
          ${this.recurringSliceSql(slice, recurringParams)}
      `,
        recurringParams,
      )
    )[0];
    if (!recurring || toNumber(recurring.all_plans) === 0) {
      const fallbackParams: any[] = [];
      recurring = (
        await this.q(
          `
          SELECT
            COUNT(*) FILTER (WHERE LOWER(COALESCE(rd.status, '')) = 'active')::int AS active_plans,
            COUNT(*)::int AS all_plans,
            COALESCE(SUM(
              CASE WHEN LOWER(COALESCE(rd.status, '')) = 'active'
                THEN COALESCE(rd.amount, 0) ELSE 0 END
            ), 0) AS active_amount,
            COALESCE(SUM(COALESCE(rd.amount, 0)), 0) AS committed_amount,
            COUNT(*) FILTER (
              WHERE LOWER(COALESCE(rd.status, '')) = 'active'
                AND COALESCE(rd.amount, 0) > 0
            )::int AS paying_plans
          FROM recurring_donations rd
          LEFT JOIN donors donor ON donor.id = rd.donor_id
          WHERE rd.is_archived = false
            ${this.recurringSliceSql(slice, fallbackParams)}
        `,
          fallbackParams,
        )
      )[0];
    }
    const runRate = toNumber(recurring?.active_amount);
    const committed = toNumber(recurring?.committed_amount);
    const paying = toNumber(recurring?.paying_plans);
    const plans =
      toNumber(recurring?.active_plans) || toNumber(recurring?.all_plans);

    const trendStart = new Date(slice.year, slice.monthIndex - 11, 1);
    const pad = (n: number) => String(n).padStart(2, "0");
    const trendStartStr = `${trendStart.getFullYear()}-${pad(trendStart.getMonth() + 1)}-01`;
    const trendParams: any[] = [trendStartStr, slice.end];
    const trendRows = await this.q(
      `
      SELECT
        to_char(date_trunc('month', d.date), 'YYYY-MM') AS ym,
        COALESCE(SUM(
          CASE WHEN LOWER(COALESCE(d.status, '')) IN (${completedIn})
            THEN COALESCE(d.paid_amount, d.amount, 0) ELSE 0 END
        ), 0) AS completed_amt,
        COALESCE(SUM(
          CASE WHEN LOWER(COALESCE(d.status, '')) IN (${pendingIn})
            THEN COALESCE(d.paid_amount, d.amount, 0) ELSE 0 END
        ), 0) AS pending_amt
      FROM donations d
      LEFT JOIN donors donor ON donor.id = d.donor_id
      WHERE d.is_archived = false
        AND d.date >= $1::date AND d.date <= $2::date
        ${this.projectSql("d", slice, trendParams)}
        ${this.donationSliceSql(slice, trendParams)}
      GROUP BY 1
      ORDER BY 1
      `,
      trendParams,
    );
    const trendMap = new Map(
      trendRows.map((r) => [
        String(r.ym),
        {
          completed: toNumber(r.completed_amt),
          pending: toNumber(r.pending_amt),
        },
      ]),
    );
    if (this.includeBoxCollections(slice)) {
      const boxTrendParams: any[] = [trendStartStr, slice.end];
      const boxTrendRows = await this.q(
        `
        SELECT
          to_char(date_trunc('month', b.collection_date), 'YYYY-MM') AS ym,
          COALESCE(SUM(COALESCE(b.collection_amount, 0)), 0) AS completed_amt
        FROM donation_box_donations b
        LEFT JOIN donation_boxes box ON box.id = b.donation_box_id
        WHERE b.is_archived = false
          AND b.collection_date >= $1::date AND b.collection_date <= $2::date
          ${this.boxCollectionSliceSql(slice, boxTrendParams)}
        GROUP BY 1
        `,
        boxTrendParams,
      );
      boxTrendRows.forEach((row) => {
        const ym = String(row.ym);
        const current = trendMap.get(ym) || { completed: 0, pending: 0 };
        current.completed += toNumber(row.completed_amt);
        trendMap.set(ym, current);
      });
    }
    const months: string[] = [];
    const completedSeries: number[] = [];
    const pendingSeries: number[] = [];
    const labels: number[] = [];
    for (let i = 11; i >= 0; i -= 1) {
      const d = new Date(slice.year, slice.monthIndex - i, 1);
      const ym = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
      months.push(d.toLocaleString("en-US", { month: "short" }));
      const cell = trendMap.get(ym) || { completed: 0, pending: 0 };
      const cM = Math.round(cell.completed / 1_000_000);
      const pM = Math.round(cell.pending / 1_000_000);
      completedSeries.push(cM);
      pendingSeries.push(pM);
      labels.push(cM + pM);
    }

    const channelParams: any[] = [slice.start, slice.end];
    const channelRows = await this.q(
      `
      SELECT
        CASE
          WHEN d.organization_id IS NOT NULL THEN 'csr'
          WHEN LOWER(COALESCE(d.donation_method, '')) IN ('in_kind', 'inkind', 'in-kind') THEN 'in_kind'
          WHEN LOWER(COALESCE(d.donation_source, '')) = 'website'
            OR LOWER(COALESCE(d.donation_method, '')) IN ('online', 'stripe', 'stripe_embed', 'payfast')
            THEN 'online'
          WHEN LOWER(COALESCE(d.donation_source, '')) LIKE '%recurring%'
            OR LOWER(COALESCE(d.donation_method, '')) LIKE '%recurring%'
            THEN 'recurring'
          ELSE 'offline'
        END AS channel,
        COALESCE(SUM(COALESCE(d.paid_amount, d.amount, 0)), 0) AS total
      FROM donations d
      LEFT JOIN donors donor ON donor.id = d.donor_id
      WHERE d.is_archived = false
        AND LOWER(COALESCE(d.status, '')) IN (${completedIn})
        AND d.date >= $1::date AND d.date <= $2::date
        ${this.projectSql("d", slice, channelParams)}
        ${this.donationSliceSql(slice, channelParams)}
      GROUP BY 1
      `,
      channelParams,
    );
    const channelMap: Record<string, number> = {
      online: 0,
      offline: 0,
      csr: 0,
      donation_boxes: 0,
      recurring: 0,
      in_kind: 0,
    };
    for (const row of channelRows) {
      const key = String(row.channel || "offline");
      channelMap[key] = (channelMap[key] || 0) + toNumber(row.total);
    }
    if (slice.geoActive) {
      channelMap.online = 0;
    }
    channelMap.donation_boxes = await this.sumBoxCollections(
      slice,
      slice.start,
      slice.end,
    );

    const channelDefs = [
      { id: "online", label: "Online (PayFast)" },
      { id: "offline", label: "Offline (bank / cash)" },
      { id: "csr", label: "CSR" },
      { id: "donation_boxes", label: "Donation boxes" },
      { id: "recurring", label: "Recurring" },
      { id: "in_kind", label: "In-kind (valued)" },
    ].filter((c) => !(slice.geoActive && c.id === "online"));
    const channelTotal =
      Object.values(channelMap).reduce((a, b) => a + b, 0) || 1;
    const channelMax = Math.max(...Object.values(channelMap), 1);
    const raisedByChannel = channelDefs.map((c) => {
      const amount = channelMap[c.id] || 0;
      return {
        id: c.id,
        label: c.label,
        amount_formatted: formatPkrCompact(amount),
        share_pct: Math.round((amount / channelTotal) * 100),
        bar_pct: Math.round((amount / channelMax) * 100),
      };
    });

    const projectParams: any[] = [slice.start, slice.end];
    const projectRows = await this.q(
      `
      SELECT
        CASE
          WHEN NULLIF(TRIM(COALESCE(d.project_name, '')), '') IS NULL
            AND NULLIF(TRIM(COALESCE(d.project_id, '')), '') IS NULL
            THEN 'Unassigned (N/A)'
          ELSE COALESCE(
            NULLIF(TRIM(d.project_name), ''),
            NULLIF(TRIM(d.project_id), ''),
            'Unassigned (N/A)'
          )
        END AS project_label,
        COALESCE(SUM(COALESCE(d.paid_amount, d.amount, 0)), 0) AS total
      FROM donations d
      LEFT JOIN donors donor ON donor.id = d.donor_id
      WHERE d.is_archived = false
        AND LOWER(COALESCE(d.status, '')) IN (${completedIn})
        AND d.date >= $1::date AND d.date <= $2::date
        ${this.projectSql("d", slice, projectParams)}
        ${this.donationSliceSql(slice, projectParams)}
      GROUP BY 1
      ORDER BY total DESC
      LIMIT 12
      `,
      projectParams,
    );
    const projectMax = Math.max(
      ...projectRows.map((r) => toNumber(r.total)),
      1,
    );
    const fundsByProject = projectRows.map((r, idx) => {
      const amount = toNumber(r.total);
      const label = String(r.project_label || "Unassigned (N/A)");
      return {
        id: `p${idx}`,
        label,
        amount_formatted: formatPkrCompact(amount).replace(/^PKR\s*/, ""),
        bar_pct: Math.round((amount / projectMax) * 100),
        tone: /unassigned|n\/a/i.test(label) ? "amber" : "blue",
      };
    });

    const asOf = new Date().toLocaleString("en-GB", {
      day: "numeric",
      month: "short",
      year: "numeric",
    });

    const projectLabels: Record<string, string> = {
      general: "General Donation",
      health: "Health",
      education: "Education",
      clean_water: "Clean Water",
    };

    return {
      filters: {
        period:
          query.period ||
          `${slice.year}-${String(slice.monthIndex + 1).padStart(2, "0")}`,
        period_label: slice.label,
        project: slice.project || "all",
        project_label:
          slice.project && slice.project !== "all"
            ? projectLabels[slice.project] || slice.project
            : "All projects",
        date: query.date || "",
        start_date: query.start_date || "",
        end_date: query.end_date || "",
        region_id: this.toPositiveId(query.region_id),
        district_id: this.toPositiveId(query.district_id),
        city_id: this.toPositiveId(query.city_id),
        user_id: slice.userId,
        hide_online: slice.geoActive,
      },
      sample_data: false,
      subtitle: `All channels · Completed donations and box collections · ${slice.label} vs ${slice.prevLabel} · as of ${asOf}`,
      cards: {
        raised_completed: {
          title: "Raised (completed)",
          value: formatPkrCompact(raised),
          raw_value: raised,
          delta: `${raisedDelta.text} vs ${slice.prevLabel}`,
          delta_trend: raisedDelta.trend,
          footer: "Includes donation box collections · excludes pending and failed",
          value_tone: "green",
        },
        pending_verification: {
          title: "Pending verification",
          value: formatPkrCompact(pendingAmountAll),
          raw_value: pendingAmountAll,
          delta: `${formatCount(pendingCountAll)} records`,
          delta_trend: "neutral",
          footer: `${formatCount(pendingOlder7)} older than 7 days`,
          value_tone: "amber",
        },
        failed_online: {
          title: "Failed online payments",
          value: `${failRate.toFixed(1)}%`,
          raw_value: failRate,
          delta: `${failDelta.text} vs ${slice.prevLabel}`,
          delta_trend: failDelta.trend,
          footer: `${formatPkrCompact(failedAmt)} not recovered`,
          value_tone: "red",
        },
        registered_donors: {
          title: "Registered donors",
          value: formatCount(donorsTotal),
          raw_value: donorsTotal,
          delta: `${formatCount(donorsOnline)} online · ${formatCount(donorsOffline)} offline`,
          delta_trend: "neutral",
          footer: "Before de-duplication",
          value_tone: "default",
        },
        recurring_run_rate: {
          title: "Recurring run-rate (est.)",
          value: formatPkrCompact(runRate),
          raw_value: runRate,
          delta: `${formatCount(paying)} paying of ${formatCount(plans)} plans`,
          delta_trend: "neutral",
          footer: `Committed ${formatPkrCompact(committed)} incl. never-paid`,
          value_tone: "blue",
        },
      },
      monthly_trend: {
        title: "Monthly collection trend",
        subtitle: "PKR millions · completed vs pending verification",
        months,
        completed: completedSeries,
        pending: pendingSeries,
        labels,
      },
      raised_by_channel: {
        title: "Raised by channel",
        subtitle: `Share of completed amount, ${slice.label}`,
        items: raisedByChannel,
      },
      funds_by_project: {
        title: "Funds by project",
        subtitle: '"Unassigned" = donations saved with Project N/A',
        items: fundsByProject,
      },
      meta: {
        generated_at: new Date().toISOString(),
        disclaimer:
          "Live totals from DMS donations, donors, recurring, and box collections.",
      },
    };
  }
}
