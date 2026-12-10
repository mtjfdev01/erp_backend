import {
  Controller,
  Get,
  HttpStatus,
  Query,
  Res,
  UseGuards,
} from "@nestjs/common";
import { Response } from "express";
import { JwtGuard } from "../auth/jwt.guard";
import { CurrentUser } from "../auth/current-user.decorator";
import { SoftwareAppsService } from "./software-apps.service";

/**
 * Lightweight SSO helpers for product backends.
 * Full OIDC Authorization Code + PKCE clients should still be registered
 * per app; until an IdP is fronted, products call access-check with the
 * central session / handoff JWT.
 */
@Controller("sso")
export class SsoController {
  constructor(private readonly softwareAppsService: SoftwareAppsService) {}

  /**
   * Product backends: verify central user is active AND assigned+ready for app_key.
   * Call on each protected session establish / periodic refresh.
   */
  @Get("access-check")
  @UseGuards(JwtGuard)
  async accessCheck(
    @Query("app_key") appKey: string,
    @CurrentUser() currentUser: any,
    @Res() res: Response,
  ) {
    if (!appKey?.trim()) {
      return res.status(HttpStatus.BAD_REQUEST).json({
        success: false,
        allowed: false,
        message: "app_key is required",
      });
    }

    try {
      const { app, assignment } =
        await this.softwareAppsService.assertLaunchAccess(
          currentUser.id,
          appKey.trim(),
        );
      return res.status(HttpStatus.OK).json({
        success: true,
        allowed: true,
        message: "Access allowed",
        data: {
          user_id: currentUser.id,
          app_key: app.app_key,
          link_status: assignment.link_status,
          local_user_ref: assignment.local_user_ref,
        },
      });
    } catch (error: any) {
      return res.status(error?.status || HttpStatus.FORBIDDEN).json({
        success: false,
        allowed: false,
        message: error?.message || "Access denied",
        data: null,
      });
    }
  }
}
