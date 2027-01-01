import { Injectable, Logger } from "@nestjs/common";
import { DataSource } from "typeorm";
import {
  formatYmdInPakistan,
  todayYmdInPakistan,
} from "../utils/pakistan-time.util";
import { pctChange, toNumber } from "../dms/reports_dashboard/report-format.util";

export interface TeamPerformanceQuery {
  period?: string;
  region_id?: number;
  date?: string;
  start_date?: string;
  end_date?: string;
}

interface MonthWindow {
  year: number;
  month: number;
  period: string;
  start: string;
  end: string;
  prevStart: string;
  prevEnd: string;
  label: string;
  prevLabel: string;
}

const UNASSIGNED_REGION_ID = 0;

@Injectable()
export class TeamPerformanceService {
  private readonly logger = new Logger(TeamPerformanceService.name);

  constructor(private readonly dataSource: DataSource) {}

  private async q(sql: string, params: any[] = []): Promise<any[]> {
    try {
      return await this.dataSource.query(sql, params);
    } catch (err: any) {
      this.logger.warn(`Team performance query failed: ${err?.message || err}`);
      throw err;
    }
  }

  private pad(n: number): string {
    return String(n).padStart(2, "0");
  }

  private currentPeriodYm(): string {
    return todayYmdInPakistan().slice(0, 7);
  }

  private isYmd(value?: string): value is string {
    return Boolean(value && /^\d{4}-\d{2}-\d{2}$/.test(value));
  }

  private formatDayLabel(ymd: string): string {
    const [year, month, day] = ymd.split("-").map(Number);
    return new Date(Date.UTC(year, month - 1, day)).toLocaleString("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
      timeZone: "UTC",
    });
  }

  private resolveStaffWindow(
    month: MonthWindow,
    query: TeamPerformanceQuery,
  ): { start: string; end: string; label: string; custom: boolean } {
    if (this.isYmd(query.date)) {
      return {
        start: query.date,
        end: query.date,
        label: this.formatDayLabel(query.date),
        custom: true,
      };
    }
    const start = this.isYmd(query.start_date) ? query.start_date : "";
    const end = this.isYmd(query.end_date) ? query.end_date : "";
    if (start || end) {
      const rangeStart = start || end;
      const rangeEnd = end || start;
      const orderedStart = rangeStart <= rangeEnd ? rangeStart : rangeEnd;
      const orderedEnd = rangeStart <= rangeEnd ? rangeEnd : rangeStart;
      return {
        start: orderedStart,
        end: orderedEnd,
        label:
          orderedStart === orderedEnd
            ? this.formatDayLabel(orderedStart)
            : `${this.formatDayLabel(orderedStart)} – ${this.formatDayLabel(orderedEnd)}`,
        custom: true,
      };
    }
    return {
      start: month.start,
      end: month.end,
      label: month.label,
      custom: false,
    };
  }

  private shiftYmd(ymd: string, days: number): string {
    const [year, month, day] = ymd.split("-").map(Number);
    const date = new Date(Date.UTC(year, month - 1, day + days));
    return `${date.getUTCFullYear()}-${this.pad(date.getUTCMonth() + 1)}-${this.pad(date.getUTCDate())}`;
  }

  private inclusiveDays(start: string, end: string): number {
    const startMs = Date.parse(`${start}T00:00:00Z`);
    const endMs = Date.parse(`${end}T00:00:00Z`);
    return Math.max(1, Math.round((endMs - startMs) / 86400000) + 1);
  }

  private resolvePreviousWindow(
    month: MonthWindow,
    current: { start: string; end: string; custom: boolean },
  ): { start: string; end: string; label: string } {
    if (!current.custom) {
      return {
        start: month.prevStart,
        end: month.prevEnd,
        label: month.prevLabel,
      };
    }
    const days = this.inclusiveDays(current.start, current.end);
    const end = this.shiftYmd(current.start, -1);
    const start = this.shiftYmd(end, -(days - 1));
    return {
      start,
      end,
      label:
        start === end
          ? this.formatDayLabel(start)
          : `${this.formatDayLabel(start)} – ${this.formatDayLabel(end)}`,
    };
  }

  private monthWindow(periodYm?: string): MonthWindow {
    const raw = periodYm && /^\d{4}-\d{2}$/.test(periodYm) ? periodYm : this.currentPeriodYm();
    const [year, month] = raw.split("-").map(Number);
    const endDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const prevYear = month === 1 ? year - 1 : year;
    const prevMonth = month === 1 ? 12 : month - 1;
    const prevEndDay = new Date(Date.UTC(prevYear, prevMonth, 0)).getUTCDate();
    const labelOf = (y: number, m: number) =>
      new Date(Date.UTC(y, m - 1, 1)).toLocaleString("en-US", {
        month: "long",
        year: "numeric",
        timeZone: "UTC",
      });
    return {
      year,
      month,
      period: `${year}-${this.pad(month)}`,
      start: `${year}-${this.pad(month)}-01`,
      end: `${year}-${this.pad(month)}-${this.pad(endDay)}`,
      prevStart: `${prevYear}-${this.pad(prevMonth)}-01`,
      prevEnd: `${prevYear}-${this.pad(prevMonth)}-${this.pad(prevEndDay)}`,
      label: labelOf(year, month),
      prevLabel: labelOf(prevYear, prevMonth),
    };
  }

  private yearMonths(window: MonthWindow): Array<{
    year: number;
    month: number;
    start: string;
    end: string;
    label: string;
    key: string;
  }> {
    const months = [];
    for (let month = 1; month <= 12; month += 1) {
      const date = new Date(Date.UTC(window.year, month - 1, 1));
      const endDay = new Date(Date.UTC(window.year, month, 0)).getUTCDate();
      months.push({
        year: window.year,
        month,
        start: `${window.year}-${this.pad(month)}-01`,
        end: `${window.year}-${this.pad(month)}-${this.pad(endDay)}`,
        label: date.toLocaleString("en-US", {
          month: "short",
          timeZone: "UTC",
        }),
        key: `${window.year}-${this.pad(month)}`,
      });
    }
    return months;
  }

  private staffName(row: {
    first_name?: string;
    last_name?: string;
    email?: string;
    id?: number;
  }): string {
    const name = [row.first_name, row.last_name].filter(Boolean).join(" ").trim();
    return name || row.email || `User #${row.id}`;
  }

  private regionIdsOf(value: unknown): number[] {
    if (!Array.isArray(value)) return [];
    return value
      .map((id) => Number(id))
      .filter((id) => Number.isInteger(id) && id > 0);
  }

  private money(n: number): number {
    return Math.round(toNumber(n) * 100) / 100;
  }

  private achievedPct(collected: number, target: number): number | null {
    if (!target || target <= 0) return null;
    return Math.round((collected / target) * 1000) / 10;
  }

  private offlineWhere(alias = "d", donorAlias = "donor"): string {
    return `
      COALESCE(${alias}.is_archived, false) = false
      AND LOWER(COALESCE(${alias}.status, '')) = 'completed'
      AND LOWER(COALESCE(${alias}.donation_method, '')) <> 'in_kind'
      AND LOWER(COALESCE(${alias}.donation_source, '')) <> 'website'
      AND ${alias}.organization_id IS NULL
      AND ${alias}.csr_poc_id IS NULL
      AND (${donorAlias}.id IS NULL OR ${donorAlias}.donor_type IS NULL OR ${donorAlias}.donor_type <> 'csr')
    `;
  }

  private boxCollectionWhere(alias = "b"): string {
    return `
      COALESCE(${alias}.is_archived, false) = false
      AND LOWER(COALESCE(${alias}.status::text, '')) NOT IN ('cancelled', 'rejected')
    `;
  }

  async getTeamPerformance(query: TeamPerformanceQuery = {}) {
    const window = this.monthWindow(query.period);
    const staffWindow = this.resolveStaffWindow(window, query);
    const previousWindow = this.resolvePreviousWindow(window, staffWindow);
    const regionFilter = Number(query.region_id);
    const regionId =
      Number.isInteger(regionFilter) && regionFilter > 0 ? regionFilter : null;
    const months = this.yearMonths(window);
    const seriesStart = months[0].start;
    const seriesEnd = months[months.length - 1].end;

    const [regions, cities, districts, staffRows, targetRows] = await Promise.all([
      this.q(
        `SELECT id, name
         FROM regions
         WHERE COALESCE(is_active, true) = true
           AND COALESCE(is_archived, false) = false
         ORDER BY name ASC`,
      ),
      this.q(
        `SELECT id, name, region_id, district_id
         FROM cities
         WHERE COALESCE(is_active, true) = true
           AND COALESCE(is_archived, false) = false`,
      ),
      this.q(
        `SELECT id, region_id
         FROM districts
         WHERE COALESCE(is_active, true) = true
           AND COALESCE(is_archived, false) = false`,
      ),
      this.q(
        `SELECT id, first_name, last_name, email, assigned_regions, assigned_districts, assigned_cities, "isActive"
         FROM "user"
         WHERE department = 'fund_raising'
           AND COALESCE(is_archived, false) = false
         ORDER BY first_name ASC, last_name ASC`,
      ),
      this.q(
        `
        SELECT user_id, target_type, COALESCE(target_amount, 0) AS target_amount
        FROM user_targets
        WHERE COALESCE(is_archived, false) = false
          AND (
            (period_start IS NOT NULL
              AND period_start <= $2::date
              AND period_end >= $1::date)
            OR
            (period_start IS NULL
              AND make_date(period_year, period_month, 1) <= $2::date
              AND (make_date(period_year, period_month, 1)
                + INTERVAL '1 month' - INTERVAL '1 day') >= $1::date)
          )
        `,
        [staffWindow.start, staffWindow.end],
      ),
    ]);

    const regionNameById = new Map<number, string>();
    regions.forEach((r) => regionNameById.set(Number(r.id), String(r.name)));

    const cityRegionById = new Map<number, number>();
    const districtRegionById = new Map<number, number>();
    const cityNameRegions = new Map<string, Set<number>>();
    districts.forEach((d) => {
      const districtId = Number(d.id);
      const rid = Number(d.region_id);
      if (districtId && rid) districtRegionById.set(districtId, rid);
    });
    cities.forEach((c) => {
      const cityId = Number(c.id);
      const rid = Number(c.region_id) || districtRegionById.get(Number(c.district_id)) || 0;
      if (cityId && rid) cityRegionById.set(cityId, rid);
      const name = String(c.name || "")
        .trim()
        .toLowerCase();
      if (!name || !rid) return;
      if (!cityNameRegions.has(name)) cityNameRegions.set(name, new Set());
      cityNameRegions.get(name)!.add(rid);
    });

    const staffRegionIds = (row: {
      assigned_regions?: unknown;
      assigned_districts?: unknown;
      assigned_cities?: unknown;
    }): number[] => {
      const ids = new Set<number>(this.regionIdsOf(row.assigned_regions));
      this.regionIdsOf(row.assigned_districts).forEach((districtId) => {
        const rid = districtRegionById.get(districtId);
        if (rid) ids.add(rid);
      });
      this.regionIdsOf(row.assigned_cities).forEach((cityId) => {
        const rid = cityRegionById.get(cityId);
        if (rid) ids.add(rid);
      });
      return Array.from(ids);
    };

    const uniqueCityRegion = (cityName: string): number => {
      const set = cityNameRegions.get(cityName);
      if (!set || set.size !== 1) return UNASSIGNED_REGION_ID;
      return Array.from(set)[0];
    };

    const staffById = new Map<
      number,
      {
        id: number;
        name: string;
        regionIds: number[];
        isActive: boolean;
      }
    >();
    staffRows.forEach((row) => {
      staffById.set(Number(row.id), {
        id: Number(row.id),
        name: this.staffName(row),
        regionIds: staffRegionIds(row),
        isActive: row.isActive !== false,
      });
    });

    const targetByUser = new Map<number, number>();
    targetRows.forEach((row) => {
      const userId = Number(row.user_id);
      targetByUser.set(
        userId,
        this.money((targetByUser.get(userId) || 0) + toNumber(row.target_amount)),
      );
    });

    const [
      staffDonations,
      staffBoxes,
      staffDonors,
      staffActivities,
      offlineByCityThis,
      offlineByCityPrev,
      boxesByCityThis,
      boxesByCityPrev,
      boxCounts,
      offlineMonthly,
      boxesMonthly,
    ] = await Promise.all([
      this.q(
        `
        SELECT d.created_by AS user_id, COALESCE(SUM(d.amount), 0) AS amount
        FROM donations d
        LEFT JOIN donors donor ON donor.id = d.donor_id
        WHERE COALESCE(d.is_archived, false) = false
          AND LOWER(COALESCE(d.status, '')) = 'completed'
          AND LOWER(COALESCE(d.donation_method, '')) <> 'in_kind'
          AND d.created_by IS NOT NULL
          AND d.date BETWEEN $1::date AND $2::date
        GROUP BY d.created_by
        `,
        [staffWindow.start, staffWindow.end],
      ),
      this.q(
        `
        SELECT b.collected_by_id AS user_id, COALESCE(SUM(b.collection_amount), 0) AS amount
        FROM donation_box_donations b
        WHERE ${this.boxCollectionWhere("b")}
          AND b.collected_by_id IS NOT NULL
          AND b.collection_date BETWEEN $1::date AND $2::date
        GROUP BY b.collected_by_id
        `,
        [staffWindow.start, staffWindow.end],
      ),
      this.q(
        `
        SELECT created_by AS user_id, COUNT(*)::int AS cnt
        FROM donors
        WHERE COALESCE(is_archived, false) = false
          AND created_by IS NOT NULL
          AND created_at::date BETWEEN $1::date AND $2::date
        GROUP BY created_by
        `,
        [staffWindow.start, staffWindow.end],
      ),
      this.q(
        `
        SELECT created_by AS user_id, COUNT(*)::int AS cnt
        FROM donor_interactions
        WHERE COALESCE(is_archived, false) = false
          AND created_by IS NOT NULL
          AND activity_datetime::date BETWEEN $1::date AND $2::date
        GROUP BY created_by
        `,
        [staffWindow.start, staffWindow.end],
      ),
      this.q(
        `
        SELECT
          LOWER(TRIM(COALESCE(NULLIF(d.city, ''), donor.city, ''))) AS city_name,
          COALESCE(SUM(d.amount), 0) AS amount
        FROM donations d
        LEFT JOIN donors donor ON donor.id = d.donor_id
        WHERE ${this.offlineWhere("d", "donor")}
          AND d.date BETWEEN $1::date AND $2::date
        GROUP BY 1
        `,
        [staffWindow.start, staffWindow.end],
      ),
      this.q(
        `
        SELECT
          LOWER(TRIM(COALESCE(NULLIF(d.city, ''), donor.city, ''))) AS city_name,
          COALESCE(SUM(d.amount), 0) AS amount
        FROM donations d
        LEFT JOIN donors donor ON donor.id = d.donor_id
        WHERE ${this.offlineWhere("d", "donor")}
          AND d.date BETWEEN $1::date AND $2::date
        GROUP BY 1
        `,
        [previousWindow.start, previousWindow.end],
      ),
      this.q(
        `
        SELECT box.city_id, COALESCE(SUM(b.collection_amount), 0) AS amount
        FROM donation_box_donations b
        LEFT JOIN donation_boxes box ON box.id = b.donation_box_id
        WHERE ${this.boxCollectionWhere("b")}
          AND b.collection_date BETWEEN $1::date AND $2::date
        GROUP BY box.city_id
        `,
        [staffWindow.start, staffWindow.end],
      ),
      this.q(
        `
        SELECT box.city_id, COALESCE(SUM(b.collection_amount), 0) AS amount
        FROM donation_box_donations b
        LEFT JOIN donation_boxes box ON box.id = b.donation_box_id
        WHERE ${this.boxCollectionWhere("b")}
          AND b.collection_date BETWEEN $1::date AND $2::date
        GROUP BY box.city_id
        `,
        [previousWindow.start, previousWindow.end],
      ),
      this.q(
        `
        SELECT city_id, COUNT(*)::int AS cnt
        FROM donation_boxes
        WHERE COALESCE(is_archived, false) = false
          AND COALESCE(is_active, true) = true
          AND LOWER(COALESCE(status::text, '')) = 'active'
        GROUP BY city_id
        `,
      ),
      this.q(
        `
        SELECT
          to_char(d.date, 'YYYY-MM') AS month_key,
          LOWER(TRIM(COALESCE(NULLIF(d.city, ''), donor.city, ''))) AS city_name,
          COALESCE(SUM(d.amount), 0) AS amount
        FROM donations d
        LEFT JOIN donors donor ON donor.id = d.donor_id
        WHERE ${this.offlineWhere("d", "donor")}
          AND d.date BETWEEN $1::date AND $2::date
        GROUP BY 1, 2
        `,
        [seriesStart, seriesEnd],
      ),
      this.q(
        `
        SELECT
          to_char(b.collection_date, 'YYYY-MM') AS month_key,
          box.city_id,
          COALESCE(SUM(b.collection_amount), 0) AS amount
        FROM donation_box_donations b
        LEFT JOIN donation_boxes box ON box.id = b.donation_box_id
        WHERE ${this.boxCollectionWhere("b")}
          AND b.collection_date BETWEEN $1::date AND $2::date
        GROUP BY 1, 2
        `,
        [seriesStart, seriesEnd],
      ),
    ]);

    const donationByUser = new Map<number, number>();
    staffDonations.forEach((row) =>
      donationByUser.set(Number(row.user_id), this.money(row.amount)),
    );
    const boxesByUser = new Map<number, number>();
    staffBoxes.forEach((row) =>
      boxesByUser.set(Number(row.user_id), this.money(row.amount)),
    );
    const donorsByUser = new Map<number, number>();
    staffDonors.forEach((row) =>
      donorsByUser.set(Number(row.user_id), toNumber(row.cnt)),
    );
    const activitiesByUser = new Map<number, number>();
    staffActivities.forEach((row) =>
      activitiesByUser.set(Number(row.user_id), toNumber(row.cnt)),
    );

    const extraStaffIds = new Set<number>();
    [donationByUser, boxesByUser, donorsByUser, activitiesByUser].forEach((map) => {
      map.forEach((_, userId) => {
        if (!staffById.has(userId)) extraStaffIds.add(userId);
      });
    });
    if (extraStaffIds.size) {
      const extras = await this.q(
        `SELECT id, first_name, last_name, email, assigned_regions, assigned_districts, assigned_cities, "isActive"
         FROM "user"
         WHERE id = ANY($1::int[])`,
        [Array.from(extraStaffIds)],
      );
      extras.forEach((row) => {
        staffById.set(Number(row.id), {
          id: Number(row.id),
          name: this.staffName(row),
          regionIds: staffRegionIds(row),
          isActive: row.isActive !== false,
        });
      });
    }

    const staff = Array.from(staffById.values())
      .filter((person) => {
        if (!regionId) return true;
        return person.regionIds.includes(regionId);
      })
      .map((person) => {
        const collected = donationByUser.get(person.id) || 0;
        const boxesCollection = boxesByUser.get(person.id) || 0;
        const totalCollected = this.money(collected + boxesCollection);
        const target = targetByUser.get(person.id) || 0;
        const regionNames = person.regionIds
          .map((id) => regionNameById.get(id))
          .filter(Boolean);
        return {
          user_id: person.id,
          staff_name: person.name,
          region: regionNames.length ? regionNames.join(", ") : "Unassigned",
          region_ids: person.regionIds,
          target,
          collected,
          boxes_collection: boxesCollection,
          total_collected: totalCollected,
          collected_achieved: this.achievedPct(totalCollected, target),
          new_donors: donorsByUser.get(person.id) || 0,
          activities: activitiesByUser.get(person.id) || 0,
        };
      })
      .sort((a, b) => {
        if (b.total_collected !== a.total_collected) {
          return b.total_collected - a.total_collected;
        }
        return a.staff_name.localeCompare(b.staff_name);
      });

    const emptyRegion = () => ({
      offline: 0,
      boxes: 0,
      lastOffline: 0,
      lastBoxes: 0,
      donationBoxes: 0,
    });
    const regionStats = new Map<number, ReturnType<typeof emptyRegion>>();
    const ensureRegion = (id: number) => {
      if (!regionStats.has(id)) regionStats.set(id, emptyRegion());
      return regionStats.get(id)!;
    };
    regions.forEach((r) => ensureRegion(Number(r.id)));
    ensureRegion(UNASSIGNED_REGION_ID);

    offlineByCityThis.forEach((row) => {
      const rid = uniqueCityRegion(String(row.city_name || ""));
      ensureRegion(rid).offline += toNumber(row.amount);
    });
    offlineByCityPrev.forEach((row) => {
      const rid = uniqueCityRegion(String(row.city_name || ""));
      ensureRegion(rid).lastOffline += toNumber(row.amount);
    });
    boxesByCityThis.forEach((row) => {
      const rid = cityRegionById.get(Number(row.city_id)) || UNASSIGNED_REGION_ID;
      ensureRegion(rid).boxes += toNumber(row.amount);
    });
    boxesByCityPrev.forEach((row) => {
      const rid = cityRegionById.get(Number(row.city_id)) || UNASSIGNED_REGION_ID;
      ensureRegion(rid).lastBoxes += toNumber(row.amount);
    });
    boxCounts.forEach((row) => {
      const rid = cityRegionById.get(Number(row.city_id)) || UNASSIGNED_REGION_ID;
      ensureRegion(rid).donationBoxes += toNumber(row.cnt);
    });

    const activeStaffByRegion = new Map<number, number>();
    staffById.forEach((person) => {
      if (!person.isActive) return;
      if (!person.regionIds.length) {
        activeStaffByRegion.set(
          UNASSIGNED_REGION_ID,
          (activeStaffByRegion.get(UNASSIGNED_REGION_ID) || 0) + 1,
        );
        return;
      }
      person.regionIds.forEach((id) => {
        activeStaffByRegion.set(id, (activeStaffByRegion.get(id) || 0) + 1);
      });
    });

    const targetByRegion = new Map<number, number>();
    staffById.forEach((person) => {
      const target = targetByUser.get(person.id) || 0;
      if (!target) return;
      if (!person.regionIds.length) {
        targetByRegion.set(
          UNASSIGNED_REGION_ID,
          (targetByRegion.get(UNASSIGNED_REGION_ID) || 0) + target,
        );
        return;
      }
      person.regionIds.forEach((id) => {
        targetByRegion.set(id, (targetByRegion.get(id) || 0) + target);
      });
    });

    const monthlyMap = new Map<string, Map<number, number>>();
    months.forEach((m) => monthlyMap.set(m.key, new Map()));
    offlineMonthly.forEach((row) => {
      const monthKey = String(row.month_key);
      const rid = uniqueCityRegion(String(row.city_name || ""));
      const bucket = monthlyMap.get(monthKey);
      if (!bucket) return;
      bucket.set(rid, (bucket.get(rid) || 0) + toNumber(row.amount));
    });
    boxesMonthly.forEach((row) => {
      const monthKey = String(row.month_key);
      const rid = cityRegionById.get(Number(row.city_id)) || UNASSIGNED_REGION_ID;
      const bucket = monthlyMap.get(monthKey);
      if (!bucket) return;
      bucket.set(rid, (bucket.get(rid) || 0) + toNumber(row.amount));
    });

    const regionRows = Array.from(regionStats.entries())
      .filter(([id]) => {
        if (regionId) return id === regionId;
        return id !== UNASSIGNED_REGION_ID || (regionStats.get(id)?.offline || 0) + (regionStats.get(id)?.boxes || 0) > 0
          || (activeStaffByRegion.get(id) || 0) > 0;
      })
      .map(([id, stats]) => {
        const collected = this.money(stats.offline + stats.boxes);
        const lastCollected = this.money(stats.lastOffline + stats.lastBoxes);
        const vs = pctChange(collected, lastCollected);
        const target = this.money(targetByRegion.get(id) || 0);
        return {
          region_id: id,
          region_name:
            id === UNASSIGNED_REGION_ID
              ? "Unassigned"
              : regionNameById.get(id) || `Region #${id}`,
          collected,
          last_month_collected: lastCollected,
          vs_last_month: {
            pct:
              lastCollected === 0
                ? collected > 0
                  ? null
                  : 0
                : Math.round(((collected - lastCollected) / lastCollected) * 1000) / 10,
            text: vs.text,
            trend: vs.trend,
          },
          active_staff: activeStaffByRegion.get(id) || 0,
          donation_boxes: stats.donationBoxes,
          offline_collections: this.money(stats.offline),
          box_collections: this.money(stats.boxes),
          target,
          collected_against_target: this.achievedPct(collected, target),
        };
      })
      .sort((a, b) => b.collected - a.collected);

    const chartRegionIds = regionRows
      .filter((r) => r.region_id !== UNASSIGNED_REGION_ID || r.collected > 0)
      .map((r) => r.region_id);

    const monthlyByRegion = {
      year: window.year,
      labels: months.map((m) => m.label),
      series: chartRegionIds.map((id) => ({
        region_id: id,
        region_name:
          id === UNASSIGNED_REGION_ID
            ? "Unassigned"
            : regionNameById.get(id) || `Region #${id}`,
        values: months.map((m) =>
          m.month > window.month
            ? null
            : this.money(monthlyMap.get(m.key)?.get(id) || 0),
        ),
      })),
    };

    return {
      period: {
        period: window.period,
        label: window.label,
        start: window.start,
        end: window.end,
        previous_label: previousWindow.label,
        previous_start: previousWindow.start,
        previous_end: previousWindow.end,
        staff_start: staffWindow.start,
        staff_end: staffWindow.end,
        staff_label: staffWindow.label,
        staff_custom_dates: staffWindow.custom,
      },
      generated_on: formatYmdInPakistan(),
      regions_filter: regions.map((r) => ({ id: Number(r.id), name: r.name })),
      staff,
      regions: regionRows,
      collected_against_target: regionRows.map((r) => ({
        region_id: r.region_id,
        region_name: r.region_name,
        collected: r.collected,
        target: r.target,
        achieved: r.collected_against_target,
      })),
      monthly_by_region: monthlyByRegion,
    };
  }
}
