import {
  Controller,
  Get,
  Query,
  HttpStatus,
  Res,
  UseGuards,
} from "@nestjs/common";
import { Response } from "express";
import { ManagementOverviewService } from "./management-overview.service";
import { JwtGuard } from "src/auth/jwt.guard";
import { PermissionsGuard } from "../../permissions/guards/permissions.guard";
import { RequiredPermissions } from "../../permissions/decorators/require-permission.decorator";

@Controller("dms/management-overview")
@UseGuards(JwtGuard, PermissionsGuard)
export class ManagementOverviewController {
  constructor(
    private readonly managementOverviewService: ManagementOverviewService,
  ) {}

  @Get("filters")
  @RequiredPermissions([
    "fund_raising.reports.view",
    "fund_raising.dashboard.view",
    "fund_raising.management_overview.view",
    "fund_raising.management_overview.list_view",
    "fund_raising.reports_dashboard.view",
    "super_admin",
    "fund_raising_manager",
    "fund_raising_user",
    "reconciler",
  ])
  async getFilters(@Res() res: Response) {
    try {
      const data = await this.managementOverviewService.getFilterOptions();
      return res.status(HttpStatus.OK).json({
        success: true,
        message: "Management overview filters retrieved",
        data,
      });
    } catch (error) {
      return res.status(HttpStatus.BAD_REQUEST).json({
        success: false,
        message: error.message || "Failed to load management overview filters",
        data: null,
      });
    }
  }

  @Get()
  @RequiredPermissions([
    "fund_raising.reports.view",
    "fund_raising.dashboard.view",
    "fund_raising.management_overview.view",
    "fund_raising.management_overview.list_view",
    "fund_raising.reports_dashboard.view",
    "super_admin",
    "fund_raising_manager",
    "fund_raising_user",
    "reconciler",
  ])
  async getOverview(
    @Query("period") period?: string,
    @Query("project") project?: string,
    @Query("date") date?: string,
    @Query("start_date") start_date?: string,
    @Query("end_date") end_date?: string,
    @Query("region_id") region_id?: string,
    @Query("district_id") district_id?: string,
    @Query("city_id") city_id?: string,
    @Query("user_id") user_id?: string,
    @Res() res?: Response,
  ) {
    try {
      const data = await this.managementOverviewService.getOverview({
        period,
        project,
        date,
        start_date,
        end_date,
        region_id,
        district_id,
        city_id,
        user_id,
      });

      return res.status(HttpStatus.OK).json({
        success: true,
        message: "Management overview retrieved successfully",
        data,
      });
    } catch (error) {
      return res.status(HttpStatus.BAD_REQUEST).json({
        success: false,
        message: error.message || "Failed to load management overview",
        data: null,
      });
    }
  }
}
