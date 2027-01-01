import {
  Controller,
  Get,
  Query,
  HttpStatus,
  Logger,
  Res,
  UseGuards,
} from "@nestjs/common";
import { Response } from "express";
import { DashboardAggregateService } from "./dashboard-aggregate.service";
import { TeamPerformanceService } from "./team-performance.service";
import { ConditionalJwtGuard } from "../auth/guards/conditional-jwt.guard";
import { PermissionsGuard } from "../permissions/guards/permissions.guard";
import { RequiredPermissions } from "../permissions";
import {
  DashboardFundraisingCardDetailsQueryDto,
  DashboardFundraisingOverviewQueryDto,
  DashboardTeamPerformanceQueryDto,
} from "./dto/dashboard-query.dto";

@Controller("dashboard")
@UseGuards(ConditionalJwtGuard, PermissionsGuard)
export class DashboardController {
  private readonly logger = new Logger(DashboardController.name);

  constructor(
    private readonly aggregateService: DashboardAggregateService,
    private readonly teamPerformanceService: TeamPerformanceService,
  ) {}

  /**
   * GET /dashboard/fundraising-overview?months=24 | ?year=2024
   * Returns cards (totals by category), period, cumulative series, and raised-per-month for charts.
   * Default window is 24 months (active year + previous year) when months/year/dates omitted.
   */
  @Get("fundraising-overview")
  @RequiredPermissions([
    "dms.dashboard.view",
    "fund_raising.dashboard.view",
    "super_admin",
    "fund_raising_manager",
  ])
  async getFundraisingOverview(
    @Query() query: DashboardFundraisingOverviewQueryDto,
    @Res() res: Response,
  ) {
    try {
      const data = await this.aggregateService.getFundraisingOverview({
        year: query.year,
        months: query.months,
        donation_type: query.donation_type,
        donation_method: query.donation_method,
        ref: query.ref,
        projects: query.projects,
        date: query.date,
        start_date: query.start_date,
        end_date: query.end_date,
        region_id: query.region_id,
        district_id: query.district_id,
        city_id: query.city_id,
        user_id: query.user_id,
      });
      return res.status(HttpStatus.OK).json({
        success: true,
        message: "Fundraising overview retrieved",
        data,
      });
    } catch (error: any) {
      this.logger.error(
        `fundraising-overview failed query=${JSON.stringify(query)}: ${error?.message || error}`,
        error?.stack,
      );
      return res.status(HttpStatus.BAD_REQUEST).json({
        success: false,
        message: error.message,
        data: null,
      });
    }
  }

  /**
   * GET /dashboard/fundraising-overview/filters
   * Region / district / city / user options for the fundraising dashboard.
   */
  @Get("fundraising-overview/filters")
  @RequiredPermissions([
    "dms.dashboard.view",
    "fund_raising.dashboard.view",
    "super_admin",
    "fund_raising_manager",
  ])
  async getFundraisingOverviewFilters(@Res() res: Response) {
    try {
      const data = await this.aggregateService.getFundraisingFilterOptions();
      return res.status(HttpStatus.OK).json({
        success: true,
        message: "Fundraising dashboard filters retrieved",
        data,
      });
    } catch (error: any) {
      this.logger.error(
        `fundraising-overview/filters failed: ${error?.message || error}`,
        error?.stack,
      );
      return res.status(HttpStatus.BAD_REQUEST).json({
        success: false,
        message: error.message,
        data: null,
      });
    }
  }

  /**
   * GET /dashboard/fundraising-team-performance?period=YYYY-MM&region_id=
   * Staff and region performance for the Fund Raising Dashboard Team Performance tab.
   */
  @Get("fundraising-team-performance")
  @RequiredPermissions([
    "dms.dashboard.view",
    "fund_raising.dashboard.view",
    "super_admin",
    "fund_raising_manager",
  ])
  async getFundraisingTeamPerformance(
    @Query() query: DashboardTeamPerformanceQueryDto,
    @Res() res: Response,
  ) {
    try {
      const data = await this.teamPerformanceService.getTeamPerformance({
        period: query.period,
        region_id: query.region_id,
        date: query.date,
        start_date: query.start_date,
        end_date: query.end_date,
      });
      return res.status(HttpStatus.OK).json({
        success: true,
        message: "Fundraising team performance retrieved",
        data,
      });
    } catch (error: any) {
      this.logger.error(
        `fundraising-team-performance failed query=${JSON.stringify(query)}: ${error?.message || error}`,
        error?.stack,
      );
      return res.status(HttpStatus.BAD_REQUEST).json({
        success: false,
        message: error.message,
        data: null,
      });
    }
  }

  /**
   * GET /dashboard/fundraising-overview/details?card=online_donations_amount&...
   * Paginated drill-down rows for a fundraising overview KPI card.
   */
  @Get("fundraising-overview/details")
  @RequiredPermissions([
    "dms.dashboard.view",
    "fund_raising.dashboard.view",
    "super_admin",
    "fund_raising_manager",
  ])
  async getFundraisingOverviewCardDetails(
    @Query() query: DashboardFundraisingCardDetailsQueryDto,
    @Res() res: Response,
  ) {
    try {
      const data = await this.aggregateService.getFundraisingCardDetails({
        card: query.card,
        year: query.year,
        months: query.months,
        date: query.date,
        start_date: query.start_date,
        end_date: query.end_date,
        page: query.page,
        pageSize: query.pageSize,
        recurring_only: query.recurring_only,
        region_id: query.region_id,
        district_id: query.district_id,
        city_id: query.city_id,
        user_id: query.user_id,
      });
      return res.status(HttpStatus.OK).json({
        success: true,
        message: "Fundraising card details retrieved",
        data,
      });
    } catch (error: any) {
      this.logger.error(
        `fundraising-overview/details failed query=${JSON.stringify(query)}: ${error?.message || error}`,
        error?.stack,
      );
      return res.status(HttpStatus.BAD_REQUEST).json({
        success: false,
        message: error.message || "Failed to load card details",
        data: null,
      });
    }
  }

  /**
   * GET /dashboard/recurring-performance
   * Same payload shape as fundraising-overview, with recurring-only filter applied.
   */
  @Get("recurring-performance")
  @RequiredPermissions([
    "fund_raising.recurring_performance.view",
    "super_admin",
    "fund_raising_manager",
  ])
  async getRecurringPerformance(
    @Query() query: DashboardFundraisingOverviewQueryDto,
    @Res() res: Response,
  ) {
    try {
      const data = await this.aggregateService.getFundraisingOverview({
        year: query.year,
        months: query.months,
        donation_type: query.donation_type,
        donation_method: query.donation_method,
        ref: query.ref,
        projects: query.projects,
        date: query.date,
        start_date: query.start_date,
        end_date: query.end_date,
        recurring_only: true,
        region_id: query.region_id,
        district_id: query.district_id,
        city_id: query.city_id,
        user_id: query.user_id,
      });
      return res.status(HttpStatus.OK).json({
        success: true,
        message: "Recurring performance retrieved",
        data,
      });
    } catch (error: any) {
      this.logger.error(
        `recurring-performance failed query=${JSON.stringify(query)}: ${error?.message || error}`,
        error?.stack,
      );
      return res.status(HttpStatus.BAD_REQUEST).json({
        success: false,
        message: error.message,
        data: null,
      });
    }
  }
}
