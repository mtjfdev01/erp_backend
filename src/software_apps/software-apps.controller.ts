import {
  Body,
  Controller,
  Get,
  HttpStatus,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  Res,
  UseGuards,
} from "@nestjs/common";
import { Response } from "express";
import { JwtGuard } from "../auth/jwt.guard";
import { PermissionsGuard } from "../permissions/guards/permissions.guard";
import { RequiredPermissions } from "../permissions/decorators/require-permission.decorator";
import { CurrentUser } from "../auth/current-user.decorator";
import { SoftwareAppsService } from "./software-apps.service";
import { SoftwareAppStatus } from "./entities/software-app.entity";
import { SoftwareLinkStatus } from "./entities/user-software-assignment.entity";
import {
  SOFTWARE_APPS_ADMIN_GUARD,
  SOFTWARE_ASSIGNMENTS_ADMIN_GUARD,
  SOFTWARE_ASSIGNMENTS_UPDATE_GUARD,
  SOFTWARE_BACKFILL_GUARD,
} from "./software-apps.constants";

@Controller("software-apps")
@UseGuards(JwtGuard, PermissionsGuard)
export class SoftwareAppsController {
  constructor(private readonly softwareAppsService: SoftwareAppsService) {}

  @Get()
  @RequiredPermissions([...SOFTWARE_APPS_ADMIN_GUARD])
  async list(@Res() res: Response) {
    const data = await this.softwareAppsService.listApps();
    return res.status(HttpStatus.OK).json({
      success: true,
      message: "Software apps retrieved",
      data,
    });
  }

  @Get("assignments/user/:userId")
  @RequiredPermissions([...SOFTWARE_ASSIGNMENTS_ADMIN_GUARD])
  async getUserBoard(
    @Param("userId", ParseIntPipe) userId: number,
    @Res() res: Response,
  ) {
    try {
      const data =
        await this.softwareAppsService.getUserAssignmentBoard(userId);
      return res.status(HttpStatus.OK).json({
        success: true,
        message: "User software assignments retrieved",
        data,
      });
    } catch (error: any) {
      return res.status(error?.status || HttpStatus.BAD_REQUEST).json({
        success: false,
        message: error?.message || "Failed to load assignments",
        data: null,
      });
    }
  }

  @Get("assignments/user/:userId/audits")
  @RequiredPermissions([...SOFTWARE_ASSIGNMENTS_ADMIN_GUARD])
  async audits(
    @Param("userId", ParseIntPipe) userId: number,
    @Query("limit") limit: string,
    @Res() res: Response,
  ) {
    const data = await this.softwareAppsService.listAssignmentAudits(
      userId,
      limit ? parseInt(limit, 10) : 50,
    );
    return res.status(HttpStatus.OK).json({
      success: true,
      message: "Assignment audits retrieved",
      data,
    });
  }

  @Post("assignments/user/:userId")
  @RequiredPermissions([...SOFTWARE_ASSIGNMENTS_UPDATE_GUARD])
  async upsertOne(
    @Param("userId", ParseIntPipe) userId: number,
    @Body()
    body: {
      app_key: string;
      is_active?: boolean;
      link_status?: SoftwareLinkStatus;
      local_user_ref?: string | null;
      link_notes?: string | null;
    },
    @CurrentUser() currentUser: any,
    @Res() res: Response,
  ) {
    try {
      if (!body?.app_key) {
        return res.status(HttpStatus.BAD_REQUEST).json({
          success: false,
          message: "app_key is required",
        });
      }
      const result = await this.softwareAppsService.upsertAssignment({
        userId,
        appKey: body.app_key,
        is_active: body.is_active,
        link_status: body.link_status,
        local_user_ref: body.local_user_ref,
        link_notes: body.link_notes,
        changedBy: currentUser?.id ?? null,
      });
      return res.status(HttpStatus.OK).json(result);
    } catch (error: any) {
      return res.status(error?.status || HttpStatus.BAD_REQUEST).json({
        success: false,
        message: error?.message || "Assignment update failed",
        status: "failed",
      });
    }
  }

  @Post("assignments/user/:userId/bulk")
  @RequiredPermissions([...SOFTWARE_ASSIGNMENTS_UPDATE_GUARD])
  async bulk(
    @Param("userId", ParseIntPipe) userId: number,
    @Body()
    body: {
      items: Array<{
        app_key: string;
        is_active: boolean;
        link_status?: SoftwareLinkStatus;
        local_user_ref?: string | null;
      }>;
    },
    @CurrentUser() currentUser: any,
    @Res() res: Response,
  ) {
    const items = Array.isArray(body?.items) ? body.items : [];
    const data = await this.softwareAppsService.bulkUpsertAssignments({
      userId,
      items,
      changedBy: currentUser?.id ?? null,
    });
    const failed = data.filter((r) => r.success === false).length;
    return res.status(HttpStatus.OK).json({
      success: failed === 0,
      message:
        failed === 0
          ? "Assignments saved"
          : `${failed} assignment(s) failed`,
      data,
    });
  }

  /**
   * Dry-run / apply backfill for DMS + Internal Chat (shared identity).
   * Safe to re-run. Never deletes users or assignments.
   */
  @Post("backfill")
  @RequiredPermissions([...SOFTWARE_BACKFILL_GUARD])
  async backfill(
    @Body()
    body: { dry_run?: boolean; app_keys?: string[] },
    @CurrentUser() currentUser: any,
    @Res() res: Response,
  ) {
    try {
      const data = await this.softwareAppsService.backfillLocalApps({
        dryRun: body?.dry_run !== false,
        appKeys: body?.app_keys,
        changedBy: currentUser?.id ?? null,
      });
      return res.status(HttpStatus.OK).json({
        success: true,
        message: data.dry_run
          ? "Backfill dry run completed (no writes)"
          : "Backfill applied",
        data,
      });
    } catch (error: any) {
      return res.status(error?.status || HttpStatus.BAD_REQUEST).json({
        success: false,
        message: error?.message || "Backfill failed",
        data: null,
      });
    }
  }

  @Get("identity/candidates")
  @RequiredPermissions([...SOFTWARE_ASSIGNMENTS_ADMIN_GUARD])
  async identityCandidates(
    @Query("email") email: string,
    @Res() res: Response,
  ) {
    const data =
      await this.softwareAppsService.findIdentityCandidatesByEmail(email);
    return res.status(HttpStatus.OK).json({
      success: true,
      message: data.ambiguous
        ? "Ambiguous email matches — do not auto-merge"
        : data.unresolved
          ? "No matching central user"
          : "Candidate matches",
      data,
    });
  }

  /** Keep parameterized update last so it does not swallow static paths. */
  @Patch(":appKey")
  @RequiredPermissions([...SOFTWARE_APPS_ADMIN_GUARD])
  async updateApp(
    @Param("appKey") appKey: string,
    @Body()
    body: {
      display_name?: string;
      icon_url?: string | null;
      launch_url?: string | null;
      status?: SoftwareAppStatus;
      oidc_client_id?: string | null;
      oidc_callback_url?: string | null;
      sort_order?: number;
      notes?: string | null;
    },
    @Res() res: Response,
  ) {
    try {
      const data = await this.softwareAppsService.updateApp(appKey, body || {});
      return res.status(HttpStatus.OK).json({
        success: true,
        message: "Software app updated",
        data,
      });
    } catch (error: any) {
      return res.status(error?.status || HttpStatus.BAD_REQUEST).json({
        success: false,
        message: error?.message || "Update failed",
        data: null,
      });
    }
  }
}
