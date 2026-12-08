import {
  Body,
  Controller,
  Get,
  HttpStatus,
  Param,
  Post,
  Req,
  Res,
  UseGuards,
} from "@nestjs/common";
import { Response } from "express";
import { JwtGuard } from "src/auth/jwt.guard";
import { PermissionsGuard } from "src/permissions/guards/permissions.guard";
import { RequiredPermissions } from "src/permissions/decorators/require-permission.decorator";
import {
  DONOR_CSR_MIGRATIONS_CREATE_GUARD,
  DONOR_CSR_MIGRATIONS_HISTORY_GUARD,
  DONOR_CSR_MIGRATIONS_LIST_VIEW_GUARD,
  DONOR_CSR_MIGRATIONS_REVERSE_GUARD,
  DONOR_CSR_MIGRATIONS_VIEW_GUARD,
} from "src/permissions/donor-csr-migrations-permissions.constants";
import { DonorCsrMigrationsService } from "./donor-csr-migrations.service";
import {
  DonorCsrMigrationExecuteDto,
  DonorCsrMigrationPreviewDto,
  DonorCsrMigrationSearchDto,
} from "./dto/donor-csr-migration.dto";

@Controller("donor-csr-migrations")
@UseGuards(JwtGuard, PermissionsGuard)
export class DonorCsrMigrationsController {
  constructor(private readonly migrationsService: DonorCsrMigrationsService) {}

  @Post("search")
  @RequiredPermissions([...DONOR_CSR_MIGRATIONS_LIST_VIEW_GUARD])
  async search(@Body() dto: DonorCsrMigrationSearchDto, @Res() res: Response) {
    try {
      const result = await this.migrationsService.search(dto || {});
      return res.status(HttpStatus.OK).json({
        success: true,
        message: "CSR conversion history fetched",
        data: result.data,
        pagination: result.pagination,
      });
    } catch (error: any) {
      return res.status(HttpStatus.BAD_REQUEST).json({
        success: false,
        message: error?.message || "Failed to fetch conversion history",
        data: [],
        pagination: null,
      });
    }
  }

  @Post("preview")
  @RequiredPermissions([...DONOR_CSR_MIGRATIONS_CREATE_GUARD])
  async preview(
    @Body() dto: DonorCsrMigrationPreviewDto,
    @Res() res: Response,
  ) {
    try {
      const data = await this.migrationsService.preview(dto);
      return res.status(HttpStatus.OK).json({
        success: true,
        message: "CSR conversion preview ready",
        data,
      });
    } catch (error: any) {
      const status =
        error?.status === 404 ? HttpStatus.NOT_FOUND : HttpStatus.BAD_REQUEST;
      return res.status(status).json({
        success: false,
        message: error?.message || "Failed to preview conversion",
        data: null,
      });
    }
  }

  @Post("execute")
  @RequiredPermissions([...DONOR_CSR_MIGRATIONS_CREATE_GUARD])
  async execute(
    @Body() dto: DonorCsrMigrationExecuteDto,
    @Req() req: any,
    @Res() res: Response,
  ) {
    try {
      const data = await this.migrationsService.execute(dto, req?.user);
      return res.status(HttpStatus.CREATED).json({
        success: true,
        message: "Donor converted to CSR",
        data,
      });
    } catch (error: any) {
      const status =
        error?.status === 404 ? HttpStatus.NOT_FOUND : HttpStatus.BAD_REQUEST;
      return res.status(status).json({
        success: false,
        message: error?.message || "Failed to convert donor to CSR",
        data: null,
      });
    }
  }

  @Get("history/:donorId")
  @RequiredPermissions([...DONOR_CSR_MIGRATIONS_HISTORY_GUARD])
  async history(@Param("donorId") donorId: string, @Res() res: Response) {
    try {
      const data = await this.migrationsService.historyForDonor(+donorId);
      return res.status(HttpStatus.OK).json({
        success: true,
        message: "Donor CSR conversion history fetched",
        data,
      });
    } catch (error: any) {
      return res.status(HttpStatus.BAD_REQUEST).json({
        success: false,
        message: error?.message || "Failed to fetch history",
        data: [],
      });
    }
  }

  @Get(":id")
  @RequiredPermissions([...DONOR_CSR_MIGRATIONS_VIEW_GUARD])
  async findOne(@Param("id") id: string, @Res() res: Response) {
    try {
      const data = await this.migrationsService.findOne(+id);
      return res.status(HttpStatus.OK).json({
        success: true,
        message: "CSR conversion fetched",
        data,
      });
    } catch (error: any) {
      const status =
        error?.status === 404 ? HttpStatus.NOT_FOUND : HttpStatus.BAD_REQUEST;
      return res.status(status).json({
        success: false,
        message: error?.message || "Failed to fetch conversion",
        data: null,
      });
    }
  }

  @Post(":id/reverse")
  @RequiredPermissions([...DONOR_CSR_MIGRATIONS_REVERSE_GUARD])
  async reverse(
    @Param("id") id: string,
    @Req() req: any,
    @Res() res: Response,
  ) {
    try {
      const data = await this.migrationsService.reverse(+id, req?.user);
      return res.status(HttpStatus.OK).json({
        success: true,
        message: "CSR conversion reversed",
        data,
      });
    } catch (error: any) {
      const status =
        error?.status === 404 ? HttpStatus.NOT_FOUND : HttpStatus.BAD_REQUEST;
      return res.status(status).json({
        success: false,
        message: error?.message || "Failed to reverse conversion",
        data: null,
      });
    }
  }
}
