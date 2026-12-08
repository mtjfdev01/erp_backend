import {
  Controller,
  Get,
  HttpStatus,
  Res,
  UseGuards,
} from "@nestjs/common";
import { Response } from "express";
import { ReconciliationDeskService } from "./reconciliation-desk.service";
import { JwtGuard } from "src/auth/jwt.guard";
import { PermissionsGuard } from "../../permissions/guards/permissions.guard";
import { RequiredPermissions } from "../../permissions/decorators/require-permission.decorator";
import { RECONCILIATION_DESK_ACCESS_GUARD } from "../../permissions/reconciliation-permissions.constants";

@Controller("dms/reconciliation-desk")
@UseGuards(JwtGuard, PermissionsGuard)
export class ReconciliationDeskController {
  constructor(
    private readonly reconciliationDeskService: ReconciliationDeskService,
  ) {}

  @Get()
  @RequiredPermissions([...RECONCILIATION_DESK_ACCESS_GUARD])
  async getDesk(@Res() res?: Response) {
    try {
      const data = await this.reconciliationDeskService.getDesk();
      return res.status(HttpStatus.OK).json({
        success: true,
        message: "Reconciliation desk retrieved successfully",
        data,
      });
    } catch (error) {
      return res.status(HttpStatus.BAD_REQUEST).json({
        success: false,
        message: error.message || "Failed to load reconciliation desk",
        data: null,
      });
    }
  }
}
