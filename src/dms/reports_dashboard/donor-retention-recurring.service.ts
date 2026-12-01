import { Injectable, Logger } from "@nestjs/common";
import { DataSource } from "typeorm";
import {
  formatCount,
  formatPkrCompact,
  monthBounds,
  toNumber,
} from "./report-format.util";

export interface DonorRetentionRecurringQuery {
  period?: string;
}

export interface DonorRetentionCardDetailsQuery {
  period?: string;
  card: string;
  page?: number | string;
  pageSize?: number | string;
}

const COMPLETED_DON = `('completed', 'success', 'paid', 'verified')`;
const COMPLETED_INST = `('completed', 'paid', 'success')`;

@Injectable()
export class DonorRetentionRecurringService {
  private readonly logger = new Logger(DonorRetentionRecurringService.name);

  constructor(private readonly dataSource: DataSource) {}

  private async q(sql: string, params: any[] = []): Promise<any[]> {
    try {
      return await this.dataSource.query(sql, params);
    } catch (err: any) {
      this.logger.warn(
        `Donor retention query failed: ${err?.message || err}`,
      );
      return [];
    }
  }

  private methodBucketSql(alias = "donation_method") {
    return `
      CASE
        WHEN LOWER(COALESCE(${alias}, '')) IN ('stripe', 'payfast', 'card', 'online', 'credit_card')
          OR COALESCE(stripe_subscription_id, '') <> ''
          THEN 'PayFast (card)'
        WHEN LOWER(COALESCE(${alias}, '')) IN ('bank_transfer', 'bank', 'transfer', 'ibft', 'cheque', 'check')
          THEN 'Bank transfer'
        WHEN LOWER(COALESCE(${alias}, '')) IN ('cash', 'manual', 'offline', 'in_kind')
          THEN 'Manual / cash'
        ELSE 'Other'
      END
    `;
  }

  async getOverview(query: DonorRetentionRecurringQuery = {}) {
    const bounds = monthBounds(query.period);
    const monthName = bounds.label.split(" ")[0];
    const periodYm =
      query.period ||
      `${bounds.year}-${String(bounds.monthIndex + 1).padStart(2, "0")}`;

    const now = new Date();
    const thisMonthStart = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-01`;
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    const yearAgo = new Date(now);
    yearAgo.setFullYear(yearAgo.getFullYear() - 1);
    const yearAgoStr = yearAgo.toISOString().slice(0, 10);
    const twoYearsAgo = new Date(now);
    twoYearsAgo.setFullYear(twoYearsAgo.getFullYear() - 2);
    const twoYearsAgoStr = twoYearsAgo.toISOString().slice(0, 10);

    // ── Recurring plan health ─────────────────────────────────────────
    const planStats = await this.q(`
      WITH subs AS (
        SELECT
          rd.id,
          COALESCE(rd.amount, 0)::numeric AS amount,
          rd.created_at,
          rd.donation_method,
          rd.stripe_subscription_id,
          LOWER(COALESCE(rd.status, '')) AS status
        FROM recurring_donations rd
        WHERE COALESCE(rd.is_archived, false) = false
          AND rd.parent_id IS NULL
          AND COALESCE(rd.record_type, 'subscription') = 'subscription'
          AND LOWER(COALESCE(rd.status, '')) NOT IN ('cancelled', 'canceled')
      ),
      paid AS (
        SELECT
          i.parent_id,
          COUNT(*)::int AS paid_cnt,
          COALESCE(SUM(COALESCE(i.amount, 0)), 0) AS paid_sum
        FROM recurring_donations i
        WHERE COALESCE(i.is_archived, false) = false
          AND i.parent_id IS NOT NULL
          AND LOWER(COALESCE(i.status, '')) IN ${COMPLETED_INST}
        GROUP BY i.parent_id
      )
      SELECT
        COUNT(*)::int AS registered,
        COUNT(*) FILTER (WHERE p.paid_cnt > 0)::int AS paying,
        COUNT(*) FILTER (WHERE p.paid_cnt IS NULL OR p.paid_cnt = 0)::int AS never_paid,
        COALESCE(SUM(s.amount), 0) AS committed,
        COALESCE(SUM(s.amount) FILTER (WHERE p.paid_cnt > 0), 0) AS paying_committed,
        COALESCE(AVG(s.amount) FILTER (WHERE p.paid_cnt > 0), 0) AS avg_paying_amount,
        COALESCE(SUM(s.amount) FILTER (WHERE p.paid_cnt IS NULL OR p.paid_cnt = 0), 0) AS awaiting_first
      FROM subs s
      LEFT JOIN paid p ON p.parent_id = s.id
    `);

    const registered = toNumber(planStats[0]?.registered);
    const paying = toNumber(planStats[0]?.paying);
    const neverPaid = toNumber(planStats[0]?.never_paid);
    const committed = toNumber(planStats[0]?.committed);
    const avgPaying = toNumber(planStats[0]?.avg_paying_amount);
    const awaitingFirst = toNumber(planStats[0]?.awaiting_first);
    const realRunRate = paying * avgPaying;
    const payingPct = registered > 0 ? (paying / registered) * 100 : 0;
    const neverPct = registered > 0 ? (neverPaid / registered) * 100 : 0;

    const collectedPeriod = await this.q(
      `
      SELECT COALESCE(SUM(COALESCE(amount, 0)), 0) AS total
      FROM recurring_donations
      WHERE COALESCE(is_archived, false) = false
        AND parent_id IS NOT NULL
        AND LOWER(COALESCE(status, '')) IN ${COMPLETED_INST}
        AND COALESCE(DATE(paid_at), DATE(created_at)) >= $1::date
        AND COALESCE(DATE(paid_at), DATE(created_at)) <= $2::date
      `,
      [bounds.start, bounds.end],
    );
    const collectedInPeriod = toNumber(collectedPeriod[0]?.total);

    const collectedMonth = await this.q(
      `
      SELECT COALESCE(SUM(COALESCE(amount, 0)), 0) AS total
      FROM recurring_donations
      WHERE COALESCE(is_archived, false) = false
        AND parent_id IS NOT NULL
        AND LOWER(COALESCE(status, '')) IN ${COMPLETED_INST}
        AND COALESCE(DATE(paid_at), DATE(created_at)) >= $1::date
        AND COALESCE(DATE(paid_at), DATE(created_at)) <= $2::date
      `,
      [thisMonthStart, today],
    );
    const collectedThisMonth = toNumber(collectedMonth[0]?.total);

    // Installment funnel: plans with at least N completed installments
    const funnelRows = await this.q(`
      WITH paid AS (
        SELECT parent_id, COUNT(*)::int AS paid_cnt
        FROM recurring_donations
        WHERE COALESCE(is_archived, false) = false
          AND parent_id IS NOT NULL
          AND LOWER(COALESCE(status, '')) IN ${COMPLETED_INST}
        GROUP BY parent_id
      ),
      subs AS (
        SELECT id FROM recurring_donations
        WHERE COALESCE(is_archived, false) = false
          AND parent_id IS NULL
          AND COALESCE(record_type, 'subscription') = 'subscription'
          AND LOWER(COALESCE(status, '')) NOT IN ('cancelled', 'canceled')
      )
      SELECT
        (SELECT COUNT(*)::int FROM subs) AS registered,
        COUNT(*) FILTER (WHERE COALESCE(p.paid_cnt, 0) >= 1)::int AS n1,
        COUNT(*) FILTER (WHERE COALESCE(p.paid_cnt, 0) >= 2)::int AS n2,
        COUNT(*) FILTER (WHERE COALESCE(p.paid_cnt, 0) >= 3)::int AS n3,
        COUNT(*) FILTER (WHERE COALESCE(p.paid_cnt, 0) >= 6)::int AS n6
      FROM subs s
      LEFT JOIN paid p ON p.parent_id = s.id
    `);
    const f = funnelRows[0] || {};
    const funnelCounts = {
      registered: toNumber(f.registered),
      first: toNumber(f.n1),
      second: toNumber(f.n2),
      third: toNumber(f.n3),
      sixth: toNumber(f.n6),
    };
    const dropPct = (from: number, to: number) =>
      from > 0 ? Math.round(((from - to) / from) * 100) : 0;

    // Never-paid by age
    const neverAge = await this.q(`
      WITH never_paid AS (
        SELECT
          s.id,
          COALESCE(s.amount, 0)::numeric AS amount,
          CURRENT_DATE - DATE(s.created_at) AS age_days
        FROM recurring_donations s
        WHERE COALESCE(s.is_archived, false) = false
          AND s.parent_id IS NULL
          AND COALESCE(s.record_type, 'subscription') = 'subscription'
          AND LOWER(COALESCE(s.status, '')) NOT IN ('cancelled', 'canceled')
          AND NOT EXISTS (
            SELECT 1 FROM recurring_donations i
            WHERE i.parent_id = s.id
              AND COALESCE(i.is_archived, false) = false
              AND LOWER(COALESCE(i.status, '')) IN ${COMPLETED_INST}
          )
      )
      SELECT
        COUNT(*) FILTER (WHERE age_days BETWEEN 0 AND 7)::int AS d0_7_cnt,
        COALESCE(SUM(amount) FILTER (WHERE age_days BETWEEN 0 AND 7), 0) AS d0_7_amt,
        COUNT(*) FILTER (WHERE age_days BETWEEN 8 AND 30)::int AS d8_30_cnt,
        COALESCE(SUM(amount) FILTER (WHERE age_days BETWEEN 8 AND 30), 0) AS d8_30_amt,
        COUNT(*) FILTER (WHERE age_days BETWEEN 31 AND 90)::int AS d31_90_cnt,
        COALESCE(SUM(amount) FILTER (WHERE age_days BETWEEN 31 AND 90), 0) AS d31_90_amt,
        COUNT(*) FILTER (WHERE age_days > 90)::int AS d90_cnt,
        COALESCE(SUM(amount) FILTER (WHERE age_days > 90), 0) AS d90_amt
      FROM never_paid
    `);
    const na = neverAge[0] || {};

    // Activation by payment method
    const byMethod = await this.q(`
      WITH subs AS (
        SELECT
          rd.id,
          ${this.methodBucketSql("rd.donation_method")} AS method_bucket
        FROM recurring_donations rd
        WHERE COALESCE(rd.is_archived, false) = false
          AND rd.parent_id IS NULL
          AND COALESCE(rd.record_type, 'subscription') = 'subscription'
          AND LOWER(COALESCE(rd.status, '')) NOT IN ('cancelled', 'canceled')
      ),
      paid AS (
        SELECT DISTINCT parent_id
        FROM recurring_donations
        WHERE COALESCE(is_archived, false) = false
          AND parent_id IS NOT NULL
          AND LOWER(COALESCE(status, '')) IN ${COMPLETED_INST}
      )
      SELECT
        s.method_bucket AS method,
        COUNT(*)::int AS registered,
        COUNT(*) FILTER (WHERE p.parent_id IS NOT NULL)::int AS paying
      FROM subs s
      LEFT JOIN paid p ON p.parent_id = s.id
      GROUP BY s.method_bucket
      ORDER BY registered DESC
    `);

    // Weekly sign-ups vs activated (last 8 ISO weeks)
    const weekly = await this.q(`
      WITH weeks AS (
        SELECT
          gs AS week_start,
          gs + 6 AS week_end,
          ROW_NUMBER() OVER (ORDER BY gs) AS week_num
        FROM generate_series(
          DATE_TRUNC('week', CURRENT_DATE)::date - INTERVAL '7 weeks',
          DATE_TRUNC('week', CURRENT_DATE)::date,
          INTERVAL '1 week'
        ) AS gs
      ),
      signed AS (
        SELECT
          DATE_TRUNC('week', created_at)::date AS week_start,
          id
        FROM recurring_donations
        WHERE COALESCE(is_archived, false) = false
          AND parent_id IS NULL
          AND COALESCE(record_type, 'subscription') = 'subscription'
          AND created_at >= DATE_TRUNC('week', CURRENT_DATE) - INTERVAL '7 weeks'
      ),
      activated AS (
        SELECT DISTINCT s.id, DATE_TRUNC('week', s.created_at)::date AS week_start
        FROM recurring_donations s
        INNER JOIN recurring_donations i ON i.parent_id = s.id
        WHERE COALESCE(s.is_archived, false) = false
          AND s.parent_id IS NULL
          AND COALESCE(i.is_archived, false) = false
          AND LOWER(COALESCE(i.status, '')) IN ${COMPLETED_INST}
          AND s.created_at >= DATE_TRUNC('week', CURRENT_DATE) - INTERVAL '7 weeks'
      )
      SELECT
        w.week_num,
        COALESCE(COUNT(DISTINCT s.id), 0)::int AS signed_up,
        COALESCE(COUNT(DISTINCT a.id), 0)::int AS paid_first
      FROM weeks w
      LEFT JOIN signed s ON s.week_start = w.week_start
      LEFT JOIN activated a ON a.week_start = w.week_start AND a.id = s.id
      GROUP BY w.week_num
      ORDER BY w.week_num
    `);

    // ── Donor retention KPIs (donations table) ────────────────────────
    const retention = await this.q(
      `
      WITH donor_gifts AS (
        SELECT
          donor_id,
          DATE(date) AS gift_date,
          COALESCE(paid_amount, amount, 0)::numeric AS amt
        FROM donations
        WHERE COALESCE(is_archived, false) = false
          AND donor_id IS NOT NULL
          AND LOWER(COALESCE(status, '')) IN ${COMPLETED_DON}
          AND date IS NOT NULL
      ),
      donors_last_12 AS (
        SELECT DISTINCT donor_id FROM donor_gifts
        WHERE gift_date >= $1::date AND gift_date <= CURRENT_DATE
      ),
      donors_prev_12 AS (
        SELECT DISTINCT donor_id FROM donor_gifts
        WHERE gift_date >= $2::date AND gift_date < $1::date
      ),
      retained AS (
        SELECT COUNT(*)::int AS cnt
        FROM donors_prev_12 p
        INNER JOIN donors_last_12 l ON l.donor_id = p.donor_id
      ),
      lapsed_ly AS (
        SELECT
          COUNT(*)::int AS cnt,
          COALESCE(SUM(ly_amt), 0) AS total
        FROM (
          SELECT
            p.donor_id,
            COALESCE(SUM(g.amt), 0) AS ly_amt
          FROM donors_prev_12 p
          LEFT JOIN donors_last_12 l ON l.donor_id = p.donor_id
          LEFT JOIN donor_gifts g
            ON g.donor_id = p.donor_id
            AND g.gift_date >= $2::date AND g.gift_date < $1::date
          WHERE l.donor_id IS NULL
          GROUP BY p.donor_id
        ) lapsed_donors
      ),
      first_gift AS (
        SELECT donor_id, MIN(gift_date) AS first_date
        FROM donor_gifts
        GROUP BY donor_id
      ),
      new_month AS (
        SELECT
          COUNT(*)::int AS cnt,
          COUNT(*) FILTER (
            WHERE EXISTS (
              SELECT 1 FROM donations d
              WHERE d.donor_id = f.donor_id
                AND DATE(d.date) = f.first_date
                AND LOWER(COALESCE(d.donation_source, d.donation_method, '')) 
                  IN ('website', 'online', 'payfast', 'stripe', 'card')
            )
          )::int AS online_cnt
        FROM first_gift f
        WHERE f.first_date >= $3::date AND f.first_date <= $4::date
      ),
      last_gift AS (
        SELECT donor_id, MAX(gift_date) AS last_date
        FROM donor_gifts
        GROUP BY donor_id
      ),
      reactivated AS (
        SELECT COUNT(DISTINCT g.donor_id)::int AS cnt
        FROM donor_gifts g
        INNER JOIN last_gift lg ON lg.donor_id = g.donor_id
        WHERE g.gift_date >= $3::date AND g.gift_date <= $4::date
          AND EXISTS (
            SELECT 1 FROM donor_gifts older
            WHERE older.donor_id = g.donor_id
              AND older.gift_date < g.gift_date - INTERVAL '12 months'
          )
          AND NOT EXISTS (
            SELECT 1 FROM donor_gifts mid
            WHERE mid.donor_id = g.donor_id
              AND mid.gift_date < $3::date
              AND mid.gift_date >= $3::date - INTERVAL '12 months'
          )
      ),
      ltv AS (
        SELECT COALESCE(AVG(lifetime), 0) AS avg_ltv
        FROM (
          SELECT donor_id, SUM(amt) AS lifetime
          FROM donor_gifts
          GROUP BY donor_id
        ) t
      )
      SELECT
        (SELECT COUNT(*)::int FROM donors_prev_12) AS prev_pool,
        (SELECT cnt FROM retained) AS retained_cnt,
        (SELECT cnt FROM lapsed_ly) AS lapsed_cnt,
        (SELECT total FROM lapsed_ly) AS lapsed_amt,
        (SELECT cnt FROM new_month) AS new_cnt,
        (SELECT online_cnt FROM new_month) AS new_online,
        (SELECT cnt FROM reactivated) AS reactivated_cnt,
        (SELECT avg_ltv FROM ltv) AS avg_ltv
      `,
      [yearAgoStr, twoYearsAgoStr, thisMonthStart, today],
    );
    const r = retention[0] || {};
    const prevPool = toNumber(r.prev_pool);
    const retainedCnt = toNumber(r.retained_cnt);
    const retentionPct =
      prevPool > 0 ? Math.round((retainedCnt / prevPool) * 100) : 0;
    const newCnt = toNumber(r.new_cnt);
    const newOnline = toNumber(r.new_online);
    const newOnlinePct = newCnt > 0 ? Math.round((newOnline / newCnt) * 100) : 0;

    // RFM segments
    const rfm = await this.q(`
      WITH donor_gifts AS (
        SELECT
          donor_id,
          DATE(date) AS gift_date,
          COALESCE(paid_amount, amount, 0)::numeric AS amt
        FROM donations
        WHERE COALESCE(is_archived, false) = false
          AND donor_id IS NOT NULL
          AND LOWER(COALESCE(status, '')) IN ${COMPLETED_DON}
          AND date IS NOT NULL
      ),
      stats AS (
        SELECT
          donor_id,
          COUNT(*)::int AS freq,
          SUM(amt) AS total_amt,
          MAX(gift_date) AS last_gift,
          MIN(gift_date) AS first_gift,
          CURRENT_DATE - MAX(gift_date) AS days_since
        FROM donor_gifts
        GROUP BY donor_id
      ),
      thresholds AS (
        SELECT COALESCE(AVG(total_amt) * 1.5, 0) AS high_amt
        FROM stats
      ),
      tagged AS (
        SELECT
          s.*,
          CASE
            WHEN s.days_since <= 90 AND s.freq >= 4 AND s.total_amt >= t.high_amt THEN 'champions'
            WHEN s.days_since <= 90 AND s.freq >= 3 THEN 'loyal'
            WHEN s.first_gift >= CURRENT_DATE - INTERVAL '90 days' THEN 'new_quarter'
            WHEN s.days_since BETWEEN 181 AND 365 AND s.freq >= 2 THEN 'at_risk'
            WHEN s.days_since > 365 THEN 'lapsed'
            WHEN s.freq = 1 AND s.days_since > 90 THEN 'one_time'
            ELSE 'other'
          END AS segment
        FROM stats s
        CROSS JOIN thresholds t
      )
      SELECT
        segment,
        COUNT(*)::int AS cnt,
        COALESCE(SUM(total_amt), 0) AS total_amt
      FROM tagged
      WHERE segment <> 'other'
      GROUP BY segment
    `);
    const rfmMap = Object.fromEntries(
      rfm.map((row) => [row.segment, row]),
    );

    // Cohort retention: first gift month → % who gave again in M+n
    const cohort = await this.q(`
      WITH donor_gifts AS (
        SELECT donor_id, DATE_TRUNC('month', date)::date AS gift_month
        FROM donations
        WHERE COALESCE(is_archived, false) = false
          AND donor_id IS NOT NULL
          AND LOWER(COALESCE(status, '')) IN ${COMPLETED_DON}
          AND date >= DATE_TRUNC('month', CURRENT_DATE) - INTERVAL '6 months'
          AND date < DATE_TRUNC('month', CURRENT_DATE) + INTERVAL '1 month'
      ),
      firsts AS (
        SELECT donor_id, MIN(gift_month) AS first_month
        FROM (
          SELECT donor_id, DATE_TRUNC('month', date)::date AS gift_month
          FROM donations
          WHERE COALESCE(is_archived, false) = false
            AND donor_id IS NOT NULL
            AND LOWER(COALESCE(status, '')) IN ${COMPLETED_DON}
            AND date IS NOT NULL
        ) x
        GROUP BY donor_id
        HAVING MIN(gift_month) >= DATE_TRUNC('month', CURRENT_DATE) - INTERVAL '6 months'
          AND MIN(gift_month) < DATE_TRUNC('month', CURRENT_DATE)
      ),
      months AS (
        SELECT DISTINCT first_month FROM firsts ORDER BY first_month
      )
      SELECT
        TO_CHAR(f.first_month, 'Mon YYYY') AS cohort_label,
        f.first_month,
        COUNT(DISTINCT f.donor_id)::int AS cohort_size,
        COUNT(DISTINCT f.donor_id) FILTER (
          WHERE EXISTS (
            SELECT 1 FROM donor_gifts g
            WHERE g.donor_id = f.donor_id
              AND g.gift_month = f.first_month + INTERVAL '1 month'
          )
        )::int AS m1,
        COUNT(DISTINCT f.donor_id) FILTER (
          WHERE EXISTS (
            SELECT 1 FROM donor_gifts g
            WHERE g.donor_id = f.donor_id
              AND g.gift_month = f.first_month + INTERVAL '2 months'
          )
        )::int AS m2,
        COUNT(DISTINCT f.donor_id) FILTER (
          WHERE EXISTS (
            SELECT 1 FROM donor_gifts g
            WHERE g.donor_id = f.donor_id
              AND g.gift_month = f.first_month + INTERVAL '3 months'
          )
        )::int AS m3,
        COUNT(DISTINCT f.donor_id) FILTER (
          WHERE EXISTS (
            SELECT 1 FROM donor_gifts g
            WHERE g.donor_id = f.donor_id
              AND g.gift_month = f.first_month + INTERVAL '4 months'
          )
        )::int AS m4,
        COUNT(DISTINCT f.donor_id) FILTER (
          WHERE EXISTS (
            SELECT 1 FROM donor_gifts g
            WHERE g.donor_id = f.donor_id
              AND g.gift_month = f.first_month + INTERVAL '5 months'
          )
        )::int AS m5,
        COUNT(DISTINCT f.donor_id) FILTER (
          WHERE EXISTS (
            SELECT 1 FROM donor_gifts g
            WHERE g.donor_id = f.donor_id
              AND g.gift_month = f.first_month + INTERVAL '6 months'
          )
        )::int AS m6
      FROM firsts f
      GROUP BY f.first_month
      ORDER BY f.first_month
    `);

    const pctOf = (n: number, d: number) =>
      d > 0 ? Math.round((n / d) * 100) : null;

    const segmentMeta: Record<
      string,
      { title: string; criteria: string; action: string; tone: string }
    > = {
      champions: {
        title: "Champions",
        criteria: "Gave in last 90 days, 4+ gifts, high amount",
        action: "Personal call from management",
        tone: "green",
      },
      loyal: {
        title: "Loyal regulars",
        criteria: "3+ gifts, recent",
        action: "Invite to monthly membership",
        tone: "blue",
      },
      new_quarter: {
        title: "New this quarter",
        criteria: "First gift in last 90 days",
        action: "Welcome + impact WhatsApp series",
        tone: "teal",
      },
      at_risk: {
        title: "At risk",
        criteria: "Regular, but no gift in 6–12 months",
        action: "Call center check-in",
        tone: "amber",
      },
      lapsed: {
        title: "Lapsed",
        criteria: "No gift in 12+ months",
        action: "Reactivation campaign",
        tone: "red",
      },
      one_time: {
        title: "One-time",
        criteria: "Single gift, older than 90 days",
        action: "Project update + second ask",
        tone: "slate",
      },
    };

    const neverPaidBuckets = [
      {
        id: "0_7",
        label: "0–7 days",
        count: toNumber(na.d0_7_cnt),
        amount_formatted: formatPkrCompact(toNumber(na.d0_7_amt)),
        action: "Automatic WhatsApp reminder with payment link",
      },
      {
        id: "8_30",
        label: "8–30 days",
        count: toNumber(na.d8_30_cnt),
        amount_formatted: formatPkrCompact(toNumber(na.d8_30_amt)),
        action: "Call center: help complete first payment",
      },
      {
        id: "31_90",
        label: "31–90 days",
        count: toNumber(na.d31_90_cnt),
        amount_formatted: formatPkrCompact(toNumber(na.d31_90_amt)),
        action: "Call + offer bank transfer instead of card",
      },
      {
        id: "90_plus",
        label: "90+ days",
        count: toNumber(na.d90_cnt),
        amount_formatted: formatPkrCompact(toNumber(na.d90_amt)),
        action: "Close plan — stop counting it as committed",
      },
    ];

    const methodItems = byMethod.map((row) => {
      const reg = toNumber(row.registered);
      const pay = toNumber(row.paying);
      return {
        id: String(row.method),
        method: String(row.method),
        paying: pay,
        registered: reg,
        success_pct: reg > 0 ? Math.round((pay / reg) * 100) : 0,
        bar_pct: reg > 0 ? Math.round((pay / reg) * 100) : 0,
      };
    });

    const weeklyItems = weekly.map((row) => {
      const signed = toNumber(row.signed_up);
      const paid = toNumber(row.paid_first);
      return {
        id: `w${row.week_num}`,
        label: `W${row.week_num}`,
        signed_up: signed,
        paid_first: paid,
        conversion_pct: signed > 0 ? Math.round((paid / signed) * 100) : 0,
      };
    });
    const weekMax = Math.max(
      1,
      ...weeklyItems.map((w) => Math.max(w.signed_up, w.paid_first)),
    );

    const committedBar = Math.max(committed, realRunRate, collectedThisMonth, 1);

    return {
      sample_data: false,
      badge: "Live DMS recurring + donations",
      title: "Donor Retention & Recurring",
      subtitle:
        "Who keeps giving, who is slipping away, and recurring plan health",
      filters: {
        period: periodYm,
        period_label: bounds.label,
      },
      retention_cards: {
        retention_12m: {
          title: "12-month retention",
          value: `${retentionPct}%`,
          value_tone: "amber",
          footer: "Donors who gave again within a year",
        },
        lapsed_ly: {
          title: "Gave last year, not this year",
          value: formatCount(toNumber(r.lapsed_cnt)),
          value_tone: "red",
          footer: `${formatPkrCompact(toNumber(r.lapsed_amt))} last year from them`,
        },
        new_donors: {
          title: `New donors (${monthName.slice(0, 3)})`,
          value: formatCount(newCnt),
          value_tone: "green",
          footer: `${newOnlinePct}% came online`,
        },
        reactivated: {
          title: `Reactivated (${monthName.slice(0, 3)})`,
          value: formatCount(toNumber(r.reactivated_cnt)),
          value_tone: "blue",
          footer: "Lapsed 12+ months, gave again",
        },
        avg_ltv: {
          title: "Avg lifetime value",
          value: formatPkrCompact(toNumber(r.avg_ltv)),
          value_tone: "default",
          footer: "Per de-duplicated donor",
        },
      },
      rfm_segments: {
        title: "Donor segments (RFM)",
        subtitle:
          "Recency · frequency · amount — each segment gets its own follow-up channel",
        items: Object.keys(segmentMeta).map((key) => {
          const meta = segmentMeta[key];
          const row = rfmMap[key];
          return {
            id: key,
            title: meta.title,
            criteria: meta.criteria,
            count: formatCount(toNumber(row?.cnt)),
            amount_formatted: formatPkrCompact(toNumber(row?.total_amt)),
            action: meta.action,
            tone: meta.tone,
          };
        }),
      },
      plan_health: {
        title: "Recurring plan health",
        subtitle: `Subscriptions & installments · ${bounds.label}`,
        cards: {
          registered_plans: {
            title: "Registered plans",
            value: formatCount(registered),
            footer: "Open subscriptions",
          },
          paying_plans: {
            title: "Paying plans",
            value: formatCount(paying),
            footer: `${payingPct.toFixed(1)}% paid at least once`,
            value_tone: "green",
          },
          never_paid: {
            title: "Never paid",
            value: formatCount(neverPaid),
            footer: `${neverPct.toFixed(1)}% — no installment yet`,
            value_tone: "red",
          },
          committed_monthly: {
            title: "Committed monthly",
            value: formatPkrCompact(committed),
            footer: `All ${formatCount(registered)} plans`,
          },
          collected_in_period: {
            title: `Collected in ${monthName}`,
            value: formatPkrCompact(collectedInPeriod),
            footer: "Completed installments",
            value_tone: "green",
          },
          collected_this_month: {
            title: "This month so far",
            value: formatPkrCompact(collectedThisMonth),
            footer: `${thisMonthStart.slice(8)}–${today.slice(8)} ${monthName}`,
            value_tone: "blue",
          },
          awaiting_first: {
            title: "Awaiting 1st installment",
            value: formatPkrCompact(awaitingFirst),
            footer: "Value of never-paid plans",
            value_tone: "amber",
          },
        },
        promised_vs_actual: {
          title: "Promised vs actually coming in",
          items: [
            {
              id: "committed",
              label: `Committed monthly (all ${formatCount(registered)} plans)`,
              amount_formatted: formatPkrCompact(committed),
              bar_pct: Math.round((committed / committedBar) * 100),
              tone: "blue",
            },
            {
              id: "run_rate",
              label: "Real run-rate (est.)",
              amount_formatted: formatPkrCompact(realRunRate),
              bar_pct: Math.round((realRunRate / committedBar) * 100),
              tone: "indigo",
              footnote: `${formatCount(paying)} paying × avg ${formatPkrCompact(avgPaying)}`,
            },
            {
              id: "collected_month",
              label: "Collected this month",
              amount_formatted: formatPkrCompact(collectedThisMonth),
              bar_pct: Math.round((collectedThisMonth / committedBar) * 100),
              tone: "green",
            },
          ],
        },
        installment_funnel: {
          title: "Installment funnel",
          items: [
            {
              id: "registered",
              label: "Registered",
              count: funnelCounts.registered,
              drop_pct: null,
            },
            {
              id: "1st",
              label: "1st installment",
              count: funnelCounts.first,
              drop_pct: dropPct(funnelCounts.registered, funnelCounts.first),
            },
            {
              id: "2nd",
              label: "2nd installment",
              count: funnelCounts.second,
              drop_pct: dropPct(funnelCounts.first, funnelCounts.second),
            },
            {
              id: "3rd",
              label: "3rd installment",
              count: funnelCounts.third,
              drop_pct: dropPct(funnelCounts.second, funnelCounts.third),
            },
            {
              id: "6th",
              label: "6th installment",
              count: funnelCounts.sixth,
              drop_pct: dropPct(funnelCounts.third, funnelCounts.sixth),
            },
          ],
        },
        never_paid_by_age: {
          title: "Never-paid plans, by age",
          items: neverPaidBuckets,
        },
        activation_by_method: {
          title: "Activation by payment method",
          subtitle:
            "If card activation stays lowest, the problem is checkout — not donor intent.",
          items: methodItems,
        },
      },
      weekly_activation: {
        title: "Weekly sign-ups vs activated",
        subtitle: "Signed up vs paid 1st installment · last 8 weeks",
        max: weekMax,
        items: weeklyItems,
        insights: [
          `Headline committed (${formatPkrCompact(committed)}) overstates income vs paying run-rate (${formatPkrCompact(realRunRate)}).`,
          `${neverPct.toFixed(0)}% of plans never paid once — fixing first payment beats chasing new sign-ups.`,
          "Plans unpaid 90+ days should be closed so dashboards stop counting them as committed.",
          "Track 2nd-installment retention monthly — that is where paying becomes habit.",
        ],
      },
      cohort_retention: {
        title: "Cohort retention",
        subtitle:
          "% of donors from each first-gift month who gave again in later months",
        columns: ["M+1", "M+2", "M+3", "M+4", "M+5", "M+6"],
        rows: cohort.map((row) => {
          const size = toNumber(row.cohort_size);
          const cells = [row.m1, row.m2, row.m3, row.m4, row.m5, row.m6].map(
            (n) => pctOf(toNumber(n), size),
          );
          return {
            id: String(row.first_month),
            label: String(row.cohort_label),
            size,
            cells,
          };
        }),
      },
      meta: {
        generated_at: new Date().toISOString(),
        period_start: bounds.start,
        period_end: bounds.end,
        disclaimer:
          "Retention from completed donations; plan health from recurring_donations ledger.",
      },
    };
  }

  /**
   * Drill-down list for a KPI / RFM / plan card. Same definitions as getOverview.
   */
  async getCardDetails(query: DonorRetentionCardDetailsQuery) {
    const card = String(query.card || "").trim();
    if (!card) {
      throw new Error("card is required");
    }

    const page = Math.max(1, Number(query.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(query.pageSize) || 25));
    const offset = (page - 1) * pageSize;

    const bounds = monthBounds(query.period);
    const now = new Date();
    const thisMonthStart = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-01`;
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    const yearAgo = new Date(now);
    yearAgo.setFullYear(yearAgo.getFullYear() - 1);
    const yearAgoStr = yearAgo.toISOString().slice(0, 10);
    const twoYearsAgo = new Date(now);
    twoYearsAgo.setFullYear(twoYearsAgo.getFullYear() - 2);
    const twoYearsAgoStr = twoYearsAgo.toISOString().slice(0, 10);

    const donorNameExpr = `
      COALESCE(
        NULLIF(TRIM(d.name), ''),
        NULLIF(TRIM(CONCAT(COALESCE(d.first_name, ''), ' ', COALESCE(d.last_name, ''))), ''),
        NULLIF(TRIM(d.email), ''),
        CASE WHEN d.id IS NOT NULL THEN 'Donor #' || d.id::text ELSE NULL END,
        'Unknown donor'
      )
    `;

    const donorGiftCte = `
      donor_gifts AS (
        SELECT
          donor_id,
          DATE(date) AS gift_date,
          COALESCE(paid_amount, amount, 0)::numeric AS amt
        FROM donations
        WHERE COALESCE(is_archived, false) = false
          AND donor_id IS NOT NULL
          AND LOWER(COALESCE(status, '')) IN ${COMPLETED_DON}
          AND date IS NOT NULL
      )
    `;

    const paginate = async (
      title: string,
      subtitle: string,
      entity: "donor" | "plan",
      columns: Array<{ key: string; label: string }>,
      countSql: string,
      countParams: any[],
      rowsSql: string,
      rowsParams: any[],
      summaryMeta?: { amountLabel?: string },
    ) => {
      const countRows = await this.q(countSql, countParams);
      const totalItems = toNumber(countRows[0]?.cnt ?? countRows[0]?.count);
      const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
      const rows = await this.q(rowsSql, [...rowsParams, pageSize, offset]);

      const summary: Record<string, unknown> = {
        total_count: totalItems,
        total_count_formatted: formatCount(totalItems),
      };
      if (countRows[0]?.total_amount != null) {
        const amount = toNumber(countRows[0].total_amount);
        summary.total_amount = amount;
        summary.total_amount_formatted = formatPkrCompact(amount);
        summary.total_amount_label =
          summaryMeta?.amountLabel || "Total collection";
      }

      return {
        card,
        title,
        subtitle,
        entity,
        columns,
        summary,
        rows: rows.map((row) => {
          const out: Record<string, unknown> = { ...row };
          if (entity === "donor" && row.donor_id != null) {
            out.link = `/dms/donors/view/${row.donor_id}`;
          }
          if (entity === "plan" && row.plan_id != null) {
            out.link = `/dms/recurring-donations/view/${row.plan_id}`;
          }
          if (row.lifetime_amount != null) {
            out.lifetime_amount = formatPkrCompact(toNumber(row.lifetime_amount));
          }
          if (row.ly_amount != null) {
            out.ly_amount = formatPkrCompact(toNumber(row.ly_amount));
          }
          if (row.plan_amount != null) {
            out.plan_amount = formatPkrCompact(toNumber(row.plan_amount));
          }
          if (row.paid_total != null) {
            out.paid_total = formatPkrCompact(toNumber(row.paid_total));
          }
          return out;
        }),
        pagination: {
          page,
          pageSize,
          totalItems,
          totalPages,
        },
      };
    };

    const donorColumns = [
      { key: "donor_name", label: "Donor" },
      { key: "email", label: "Email" },
      { key: "phone", label: "Phone" },
      { key: "last_gift", label: "Last gift" },
      { key: "lifetime_amount", label: "Lifetime value" },
    ];

    const planColumns = [
      { key: "donor_name", label: "Donor" },
      { key: "email", label: "Email" },
      { key: "phone", label: "Phone" },
      { key: "plan_amount", label: "Plan amount" },
      { key: "status", label: "Status" },
      { key: "created_at", label: "Signed up" },
    ];

    // ── Retention KPI cards ───────────────────────────────────────────
    if (card === "retention_12m") {
      return paginate(
        "12-month retention · donors",
        "Gave in the prior 12 months and again in the last 12 months",
        "donor",
        donorColumns,
        `
        WITH ${donorGiftCte},
        donors_last_12 AS (
          SELECT DISTINCT donor_id FROM donor_gifts
          WHERE gift_date >= $1::date AND gift_date <= CURRENT_DATE
        ),
        donors_prev_12 AS (
          SELECT DISTINCT donor_id FROM donor_gifts
          WHERE gift_date >= $2::date AND gift_date < $1::date
        )
        SELECT COUNT(*)::int AS cnt
        FROM donors_prev_12 p
        INNER JOIN donors_last_12 l ON l.donor_id = p.donor_id
        `,
        [yearAgoStr, twoYearsAgoStr],
        `
        WITH ${donorGiftCte},
        donors_last_12 AS (
          SELECT DISTINCT donor_id FROM donor_gifts
          WHERE gift_date >= $1::date AND gift_date <= CURRENT_DATE
        ),
        donors_prev_12 AS (
          SELECT DISTINCT donor_id FROM donor_gifts
          WHERE gift_date >= $2::date AND gift_date < $1::date
        ),
        retained AS (
          SELECT p.donor_id
          FROM donors_prev_12 p
          INNER JOIN donors_last_12 l ON l.donor_id = p.donor_id
        )
        SELECT
          r.donor_id,
          ${donorNameExpr} AS donor_name,
          d.email,
          d.phone,
          TO_CHAR((SELECT MAX(gift_date) FROM donor_gifts g WHERE g.donor_id = r.donor_id), 'YYYY-MM-DD') AS last_gift,
          (SELECT COALESCE(SUM(amt), 0) FROM donor_gifts g WHERE g.donor_id = r.donor_id) AS lifetime_amount
        FROM retained r
        LEFT JOIN donors d ON d.id = r.donor_id
        ORDER BY lifetime_amount DESC NULLS LAST, r.donor_id
        LIMIT $3 OFFSET $4
        `,
        [yearAgoStr, twoYearsAgoStr],
      );
    }

    if (card === "lapsed_ly") {
      return paginate(
        "Gave last year, not this year",
        "Donors in the prior 12-month pool with no gift in the last 12 months",
        "donor",
        [
          ...donorColumns.slice(0, 4),
          { key: "ly_amount", label: "Last-year amount" },
        ],
        `
        WITH ${donorGiftCte},
        donors_last_12 AS (
          SELECT DISTINCT donor_id FROM donor_gifts
          WHERE gift_date >= $1::date AND gift_date <= CURRENT_DATE
        ),
        donors_prev_12 AS (
          SELECT DISTINCT donor_id FROM donor_gifts
          WHERE gift_date >= $2::date AND gift_date < $1::date
        ),
        lapsed AS (
          SELECT
            p.donor_id,
            COALESCE(SUM(g.amt), 0) AS ly_amt
          FROM donors_prev_12 p
          LEFT JOIN donors_last_12 l ON l.donor_id = p.donor_id
          LEFT JOIN donor_gifts g
            ON g.donor_id = p.donor_id
            AND g.gift_date >= $2::date AND g.gift_date < $1::date
          WHERE l.donor_id IS NULL
          GROUP BY p.donor_id
        )
        SELECT
          COUNT(*)::int AS cnt,
          COALESCE(SUM(ly_amt), 0) AS total_amount
        FROM lapsed
        `,
        [yearAgoStr, twoYearsAgoStr],
        `
        WITH ${donorGiftCte},
        donors_last_12 AS (
          SELECT DISTINCT donor_id FROM donor_gifts
          WHERE gift_date >= $1::date AND gift_date <= CURRENT_DATE
        ),
        donors_prev_12 AS (
          SELECT DISTINCT donor_id FROM donor_gifts
          WHERE gift_date >= $2::date AND gift_date < $1::date
        ),
        lapsed AS (
          SELECT
            p.donor_id,
            COALESCE(SUM(g.amt), 0) AS ly_amt,
            MAX(g.gift_date) AS last_gift
          FROM donors_prev_12 p
          LEFT JOIN donors_last_12 l ON l.donor_id = p.donor_id
          LEFT JOIN donor_gifts g
            ON g.donor_id = p.donor_id
            AND g.gift_date >= $2::date AND g.gift_date < $1::date
          WHERE l.donor_id IS NULL
          GROUP BY p.donor_id
        )
        SELECT
          x.donor_id,
          ${donorNameExpr} AS donor_name,
          d.email,
          d.phone,
          TO_CHAR(x.last_gift, 'YYYY-MM-DD') AS last_gift,
          x.ly_amt AS ly_amount
        FROM lapsed x
        LEFT JOIN donors d ON d.id = x.donor_id
        ORDER BY x.ly_amt DESC NULLS LAST, x.donor_id
        LIMIT $3 OFFSET $4
        `,
        [yearAgoStr, twoYearsAgoStr],
        { amountLabel: "Total collection last year" },
      );
    }

    if (card === "new_donors") {
      return paginate(
        "New donors (this month)",
        "First completed gift in the current month (same window as the overview card)",
        "donor",
        [
          { key: "donor_name", label: "Donor" },
          { key: "email", label: "Email" },
          { key: "phone", label: "Phone" },
          { key: "first_gift", label: "First gift" },
          { key: "lifetime_amount", label: "Lifetime value" },
        ],
        `
        WITH ${donorGiftCte},
        first_gift AS (
          SELECT donor_id, MIN(gift_date) AS first_date
          FROM donor_gifts
          GROUP BY donor_id
        )
        SELECT COUNT(*)::int AS cnt
        FROM first_gift f
        WHERE f.first_date >= $1::date AND f.first_date <= $2::date
        `,
        [thisMonthStart, today],
        `
        WITH ${donorGiftCte},
        first_gift AS (
          SELECT donor_id, MIN(gift_date) AS first_date, SUM(amt) AS lifetime_amount
          FROM donor_gifts
          GROUP BY donor_id
        )
        SELECT
          d.id AS donor_id,
          ${donorNameExpr} AS donor_name,
          d.email,
          d.phone,
          TO_CHAR(f.first_date, 'YYYY-MM-DD') AS first_gift,
          f.lifetime_amount
        FROM first_gift f
        INNER JOIN donors d ON d.id = f.donor_id
        WHERE f.first_date >= $1::date AND f.first_date <= $2::date
        ORDER BY f.first_date DESC, d.id
        LIMIT $3 OFFSET $4
        `,
        [thisMonthStart, today],
      );
    }

    if (card === "reactivated") {
      return paginate(
        "Reactivated (this month)",
        "Lapsed 12+ months, then gave again this month (same window as the overview card)",
        "donor",
        donorColumns,
        `
        WITH ${donorGiftCte},
        last_gift AS (
          SELECT donor_id, MAX(gift_date) AS last_date
          FROM donor_gifts
          GROUP BY donor_id
        ),
        reactivated AS (
          SELECT DISTINCT g.donor_id
          FROM donor_gifts g
          INNER JOIN last_gift lg ON lg.donor_id = g.donor_id
          WHERE g.gift_date >= $1::date AND g.gift_date <= $2::date
            AND EXISTS (
              SELECT 1 FROM donor_gifts older
              WHERE older.donor_id = g.donor_id
                AND older.gift_date < g.gift_date - INTERVAL '12 months'
            )
            AND NOT EXISTS (
              SELECT 1 FROM donor_gifts mid
              WHERE mid.donor_id = g.donor_id
                AND mid.gift_date < $1::date
                AND mid.gift_date >= $1::date - INTERVAL '12 months'
            )
        )
        SELECT COUNT(*)::int AS cnt FROM reactivated
        `,
        [thisMonthStart, today],
        `
        WITH ${donorGiftCte},
        last_gift AS (
          SELECT donor_id, MAX(gift_date) AS last_date
          FROM donor_gifts
          GROUP BY donor_id
        ),
        reactivated AS (
          SELECT DISTINCT g.donor_id
          FROM donor_gifts g
          INNER JOIN last_gift lg ON lg.donor_id = g.donor_id
          WHERE g.gift_date >= $1::date AND g.gift_date <= $2::date
            AND EXISTS (
              SELECT 1 FROM donor_gifts older
              WHERE older.donor_id = g.donor_id
                AND older.gift_date < g.gift_date - INTERVAL '12 months'
            )
            AND NOT EXISTS (
              SELECT 1 FROM donor_gifts mid
              WHERE mid.donor_id = g.donor_id
                AND mid.gift_date < $1::date
                AND mid.gift_date >= $1::date - INTERVAL '12 months'
            )
        )
        SELECT
          d.id AS donor_id,
          ${donorNameExpr} AS donor_name,
          d.email,
          d.phone,
          TO_CHAR((SELECT MAX(gift_date) FROM donor_gifts g WHERE g.donor_id = d.id), 'YYYY-MM-DD') AS last_gift,
          (SELECT COALESCE(SUM(amt), 0) FROM donor_gifts g WHERE g.donor_id = d.id) AS lifetime_amount
        FROM reactivated r
        INNER JOIN donors d ON d.id = r.donor_id
        ORDER BY lifetime_amount DESC NULLS LAST, d.id
        LIMIT $3 OFFSET $4
        `,
        [thisMonthStart, today],
      );
    }

    if (card === "avg_ltv") {
      return paginate(
        "Donors by lifetime value",
        "All donors with completed gifts, ranked by lifetime total",
        "donor",
        donorColumns,
        `
        WITH ${donorGiftCte}
        SELECT COUNT(DISTINCT donor_id)::int AS cnt FROM donor_gifts
        `,
        [],
        `
        WITH ${donorGiftCte},
        totals AS (
          SELECT
            donor_id,
            SUM(amt) AS lifetime_amount,
            MAX(gift_date) AS last_gift
          FROM donor_gifts
          GROUP BY donor_id
        )
        SELECT
          d.id AS donor_id,
          ${donorNameExpr} AS donor_name,
          d.email,
          d.phone,
          TO_CHAR(t.last_gift, 'YYYY-MM-DD') AS last_gift,
          t.lifetime_amount
        FROM totals t
        INNER JOIN donors d ON d.id = t.donor_id
        ORDER BY t.lifetime_amount DESC NULLS LAST, d.id
        LIMIT $1 OFFSET $2
        `,
        [],
      );
    }

    // ── RFM segments ──────────────────────────────────────────────────
    const rfmKey = card.startsWith("rfm_") ? card.slice(4) : "";
    const rfmTitles: Record<string, string> = {
      champions: "Champions",
      loyal: "Loyal regulars",
      new_quarter: "New this quarter",
      at_risk: "At risk",
      lapsed: "Lapsed (RFM)",
      one_time: "One-time",
    };
    if (card.startsWith("rfm_") && rfmTitles[rfmKey]) {
      const segment = rfmKey;
      return paginate(
        `RFM · ${rfmTitles[segment]}`,
        "Donors in this segment (same rules as the overview cards)",
        "donor",
        [
          ...donorColumns.slice(0, 4),
          { key: "gift_count", label: "Gifts" },
          { key: "lifetime_amount", label: "Lifetime value" },
        ],
        `
        WITH ${donorGiftCte},
        stats AS (
          SELECT
            donor_id,
            COUNT(*)::int AS freq,
            SUM(amt) AS total_amt,
            MAX(gift_date) AS last_gift,
            MIN(gift_date) AS first_gift,
            CURRENT_DATE - MAX(gift_date) AS days_since
          FROM donor_gifts
          GROUP BY donor_id
        ),
        thresholds AS (
          SELECT COALESCE(AVG(total_amt) * 1.5, 0) AS high_amt FROM stats
        ),
        tagged AS (
          SELECT
            s.donor_id,
            CASE
              WHEN s.days_since <= 90 AND s.freq >= 4 AND s.total_amt >= t.high_amt THEN 'champions'
              WHEN s.days_since <= 90 AND s.freq >= 3 THEN 'loyal'
              WHEN s.first_gift >= CURRENT_DATE - INTERVAL '90 days' THEN 'new_quarter'
              WHEN s.days_since BETWEEN 181 AND 365 AND s.freq >= 2 THEN 'at_risk'
              WHEN s.days_since > 365 THEN 'lapsed'
              WHEN s.freq = 1 AND s.days_since > 90 THEN 'one_time'
              ELSE 'other'
            END AS segment
          FROM stats s
          CROSS JOIN thresholds t
        )
        SELECT COUNT(*)::int AS cnt FROM tagged WHERE segment = $1
        `,
        [segment],
        `
        WITH ${donorGiftCte},
        stats AS (
          SELECT
            donor_id,
            COUNT(*)::int AS freq,
            SUM(amt) AS total_amt,
            MAX(gift_date) AS last_gift,
            MIN(gift_date) AS first_gift,
            CURRENT_DATE - MAX(gift_date) AS days_since
          FROM donor_gifts
          GROUP BY donor_id
        ),
        thresholds AS (
          SELECT COALESCE(AVG(total_amt) * 1.5, 0) AS high_amt FROM stats
        ),
        tagged AS (
          SELECT
            s.*,
            CASE
              WHEN s.days_since <= 90 AND s.freq >= 4 AND s.total_amt >= t.high_amt THEN 'champions'
              WHEN s.days_since <= 90 AND s.freq >= 3 THEN 'loyal'
              WHEN s.first_gift >= CURRENT_DATE - INTERVAL '90 days' THEN 'new_quarter'
              WHEN s.days_since BETWEEN 181 AND 365 AND s.freq >= 2 THEN 'at_risk'
              WHEN s.days_since > 365 THEN 'lapsed'
              WHEN s.freq = 1 AND s.days_since > 90 THEN 'one_time'
              ELSE 'other'
            END AS segment
          FROM stats s
          CROSS JOIN thresholds t
        )
        SELECT
          d.id AS donor_id,
          ${donorNameExpr} AS donor_name,
          d.email,
          d.phone,
          TO_CHAR(tg.last_gift, 'YYYY-MM-DD') AS last_gift,
          tg.freq AS gift_count,
          tg.total_amt AS lifetime_amount
        FROM tagged tg
        INNER JOIN donors d ON d.id = tg.donor_id
        WHERE tg.segment = $1
        ORDER BY tg.total_amt DESC NULLS LAST, d.id
        LIMIT $2 OFFSET $3
        `,
        [segment],
      );
    }

    // ── Plan health cards ─────────────────────────────────────────────
    const openSubsFilter = `
      COALESCE(s.is_archived, false) = false
      AND s.parent_id IS NULL
      AND COALESCE(s.record_type, 'subscription') = 'subscription'
      AND LOWER(COALESCE(s.status, '')) NOT IN ('cancelled', 'canceled')
    `;
    const paidExists = `
      EXISTS (
        SELECT 1 FROM recurring_donations i
        WHERE i.parent_id = s.id
          AND COALESCE(i.is_archived, false) = false
          AND LOWER(COALESCE(i.status, '')) IN ${COMPLETED_INST}
      )
    `;

    const planDonorJoin = `
      LEFT JOIN donors d ON d.id = s.donor_id
    `;

    if (
      card === "registered_plans" ||
      card === "committed_monthly" ||
      card === "paying_plans" ||
      card === "never_paid" ||
      card === "awaiting_first"
    ) {
      const titles: Record<string, { title: string; subtitle: string; filter: string }> = {
        registered_plans: {
          title: "Registered plans",
          subtitle: "Open subscriptions (not cancelled)",
          filter: "TRUE",
        },
        committed_monthly: {
          title: "Committed monthly · plans",
          subtitle: "Same open subscriptions that make up committed monthly",
          filter: "TRUE",
        },
        paying_plans: {
          title: "Paying plans",
          subtitle: "At least one completed installment",
          filter: paidExists,
        },
        never_paid: {
          title: "Never paid · plans",
          subtitle: "No completed installment yet",
          filter: `NOT ${paidExists}`,
        },
        awaiting_first: {
          title: "Awaiting 1st installment",
          subtitle: "Never-paid plans (value listed as plan amount)",
          filter: `NOT ${paidExists}`,
        },
      };
      const meta = titles[card];
      return paginate(
        meta.title,
        meta.subtitle,
        "plan",
        planColumns,
        `
        SELECT COUNT(*)::int AS cnt
        FROM recurring_donations s
        WHERE ${openSubsFilter}
          AND (${meta.filter})
        `,
        [],
        `
        SELECT
          s.id AS plan_id,
          s.donor_id,
          ${donorNameExpr} AS donor_name,
          d.email,
          d.phone,
          COALESCE(s.amount, 0) AS plan_amount,
          COALESCE(s.status, '') AS status,
          TO_CHAR(s.created_at, 'YYYY-MM-DD') AS created_at
        FROM recurring_donations s
        ${planDonorJoin}
        WHERE ${openSubsFilter}
          AND (${meta.filter})
        ORDER BY COALESCE(s.amount, 0) DESC, s.id
        LIMIT $1 OFFSET $2
        `,
        [],
      );
    }

    if (card === "collected_in_period" || card === "collected_this_month") {
      const rangeStart = card === "collected_in_period" ? bounds.start : thisMonthStart;
      const rangeEnd = card === "collected_in_period" ? bounds.end : today;
      return paginate(
        card === "collected_in_period"
          ? `Collected in ${bounds.label}`
          : "Collected this month so far",
        "Completed installments in the date range",
        "plan",
        [
          { key: "donor_name", label: "Donor" },
          { key: "email", label: "Email" },
          { key: "paid_total", label: "Amount" },
          { key: "paid_on", label: "Paid on" },
          { key: "status", label: "Status" },
        ],
        `
        SELECT COUNT(*)::int AS cnt
        FROM recurring_donations i
        WHERE COALESCE(i.is_archived, false) = false
          AND i.parent_id IS NOT NULL
          AND LOWER(COALESCE(i.status, '')) IN ${COMPLETED_INST}
          AND COALESCE(DATE(i.paid_at), DATE(i.created_at)) >= $1::date
          AND COALESCE(DATE(i.paid_at), DATE(i.created_at)) <= $2::date
        `,
        [rangeStart, rangeEnd],
        `
        SELECT
          i.id AS plan_id,
          i.donor_id,
          ${donorNameExpr} AS donor_name,
          d.email,
          COALESCE(i.amount, 0) AS paid_total,
          TO_CHAR(COALESCE(DATE(i.paid_at), DATE(i.created_at)), 'YYYY-MM-DD') AS paid_on,
          COALESCE(i.status, '') AS status
        FROM recurring_donations i
        LEFT JOIN donors d ON d.id = i.donor_id
        WHERE COALESCE(i.is_archived, false) = false
          AND i.parent_id IS NOT NULL
          AND LOWER(COALESCE(i.status, '')) IN ${COMPLETED_INST}
          AND COALESCE(DATE(i.paid_at), DATE(i.created_at)) >= $1::date
          AND COALESCE(DATE(i.paid_at), DATE(i.created_at)) <= $2::date
        ORDER BY COALESCE(DATE(i.paid_at), DATE(i.created_at)) DESC, i.id
        LIMIT $3 OFFSET $4
        `,
        [rangeStart, rangeEnd],
      );
    }

    // Never-paid by age buckets
    const ageMap: Record<string, { title: string; where: string }> = {
      never_age_0_7: {
        title: "Never-paid · 0–7 days",
        where: "age_days BETWEEN 0 AND 7",
      },
      never_age_8_30: {
        title: "Never-paid · 8–30 days",
        where: "age_days BETWEEN 8 AND 30",
      },
      never_age_31_90: {
        title: "Never-paid · 31–90 days",
        where: "age_days BETWEEN 31 AND 90",
      },
      never_age_90_plus: {
        title: "Never-paid · 90+ days",
        where: "age_days > 90",
      },
    };
    if (ageMap[card]) {
      const meta = ageMap[card];
      return paginate(
        meta.title,
        "Open subscriptions with no completed installment",
        "plan",
        [
          ...planColumns.slice(0, 4),
          { key: "age_days", label: "Age (days)" },
          { key: "created_at", label: "Signed up" },
        ],
        `
        WITH never_paid AS (
          SELECT
            s.id,
            CURRENT_DATE - DATE(s.created_at) AS age_days
          FROM recurring_donations s
          WHERE ${openSubsFilter}
            AND NOT ${paidExists}
        )
        SELECT COUNT(*)::int AS cnt FROM never_paid WHERE ${meta.where}
        `,
        [],
        `
        WITH never_paid AS (
          SELECT
            s.id AS plan_id,
            s.donor_id,
            s.amount,
            s.status,
            s.created_at,
            CURRENT_DATE - DATE(s.created_at) AS age_days
          FROM recurring_donations s
          WHERE ${openSubsFilter}
            AND NOT ${paidExists}
        )
        SELECT
          np.plan_id,
          np.donor_id,
          ${donorNameExpr} AS donor_name,
          d.email,
          d.phone,
          COALESCE(np.amount, 0) AS plan_amount,
          np.age_days,
          TO_CHAR(np.created_at, 'YYYY-MM-DD') AS created_at
        FROM never_paid np
        LEFT JOIN donors d ON d.id = np.donor_id
        WHERE ${meta.where}
        ORDER BY np.age_days DESC, np.plan_id
        LIMIT $1 OFFSET $2
        `,
        [],
      );
    }

    throw new Error(`Unknown card: ${card}`);
  }
}
