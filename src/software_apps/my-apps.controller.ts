import {
  Controller,
  Get,
  HttpStatus,
  Param,
  Post,
  Res,
  UseGuards,
} from "@nestjs/common";
import { Response } from "express";
import { JwtService } from "@nestjs/jwt";
import { JwtGuard } from "../auth/jwt.guard";
import { CurrentUser } from "../auth/current-user.decorator";
import { SoftwareAppsService } from "./software-apps.service";
import { SOFTWARE_APP_KEYS } from "./software-apps.constants";

@Controller("my-apps")
@UseGuards(JwtGuard)
export class MyAppsController {
  constructor(
    private readonly softwareAppsService: SoftwareAppsService,
    private readonly jwtService: JwtService,
  ) {}

  @Get()
  async list(@CurrentUser() currentUser: any, @Res() res: Response) {
    try {
      const data = await this.softwareAppsService.listMyApps(currentUser.id);
      return res.status(HttpStatus.OK).json({
        success: true,
        message: data.length
          ? "Assigned applications"
          : "No applications available",
        data,
      });
    } catch (error: any) {
      return res.status(error?.status || HttpStatus.FORBIDDEN).json({
        success: false,
        message: error?.message || "Unable to load apps",
        data: [],
      });
    }
  }

  /**
   * Launch an assigned+ready app. Returns URL with optional hash handoff
   * for same-browser SSO (token never placed in query string).
   */
  @Post(":appKey/launch")
  async launch(
    @Param("appKey") appKey: string,
    @CurrentUser() currentUser: any,
    @Res() res: Response,
  ) {
    try {
      const { user, app } = await this.softwareAppsService.assertLaunchAccess(
        currentUser.id,
        appKey,
      );

      let handoffToken: string | null = null;
      // Pilot: DMS + Internal Chat share this identity store — issue handoff JWT.
      if (
        appKey === SOFTWARE_APP_KEYS.DMS ||
        appKey === SOFTWARE_APP_KEYS.INTERNAL_CHAT
      ) {
        handoffToken = await this.jwtService.signAsync({
          id: user.id,
          email: user.email,
          role: user.role,
          department: user.department,
        });
      }

      const launch_url = this.softwareAppsService.buildLaunchUrl(
        app.launch_url!,
        handoffToken,
      );

      return res.status(HttpStatus.OK).json({
        success: true,
        message: "Launch ready",
        data: {
          app_key: app.app_key,
          display_name: app.display_name,
          launch_url,
          // Hint for client: open in same tab / new tab; do not append token yourself
          uses_hash_handoff: !!handoffToken,
        },
      });
    } catch (error: any) {
      return res.status(error?.status || HttpStatus.FORBIDDEN).json({
        success: false,
        message: error?.message || "Launch denied",
        data: null,
      });
    }
  }
}
