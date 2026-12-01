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
  DONOR_MERGES_CREATE_GUARD,
  DONOR_MERGES_HISTORY_GUARD,
  DONOR_MERGES_LIST_VIEW_GUARD,
  DONOR_MERGES_UNMERGE_GUARD,
  DONOR_MERGES_VIEW_GUARD,
} from "src/permissions/donor-merges-permissions.constants";
import { DonorMergesService } from "./donor-merges.service";
import {
  DonorMergeExecuteDto,
  DonorMergeFindDuplicatesDto,
  DonorMergePreviewDto,
} from "./dto/donor-merge.dto";

@Controller("donor-merges")
@UseGuards(JwtGuard, PermissionsGuard)
export class DonorMergesController {
  constructor(private readonly mergesService: DonorMergesService) {}

  @Post("duplicates/search")
  @RequiredPermissions([...DONOR_MERGES_LIST_VIEW_GUARD])
  async findDuplicates(
    @Body() dto: DonorMergeFindDuplicatesDto,
    @Res() res: Response,
  ) {
    try {
      const result = await this.mergesService.findDuplicates(dto || {});
      return res.status(HttpStatus.OK).json({
        success: true,
        message: "Duplicate donor groups fetched",
        data: result.data,
        pagination: result.pagination,
      });
    } catch (error: any) {
      return res.status(HttpStatus.BAD_REQUEST).json({
        success: false,
        message: error?.message || "Failed to find duplicates",
        data: [],
        pagination: null,
      });
    }
  }

  @Post("search")
  @RequiredPermissions([...DONOR_MERGES_LIST_VIEW_GUARD])
  async search(@Body() payload: Record<string, any>, @Res() res: Response) {
    try {
      const result = await this.mergesService.search(payload || {});
      return res.status(HttpStatus.OK).json({
        success: true,
        message: "Merge history fetched",
        data: result.data,
        pagination: result.pagination,
      });
    } catch (error: any) {
      return res.status(HttpStatus.BAD_REQUEST).json({
        success: false,
        message: error?.message || "Failed to fetch merge history",
        data: [],
        pagination: null,
      });
    }
  }

  @Post("preview")
  @RequiredPermissions([...DONOR_MERGES_CREATE_GUARD])
  async preview(@Body() dto: DonorMergePreviewDto, @Res() res: Response) {
    try {
      const data = await this.mergesService.preview(dto);
      return res.status(HttpStatus.OK).json({
        success: true,
        message: "Merge preview ready",
        data,
      });
    } catch (error: any) {
      const status =
        error?.status === 404 ? HttpStatus.NOT_FOUND : HttpStatus.BAD_REQUEST;
      return res.status(status).json({
        success: false,
        message: error?.message || "Failed to preview merge",
        data: null,
      });
    }
  }

  @Post("execute")
  @RequiredPermissions([...DONOR_MERGES_CREATE_GUARD])
  async execute(
    @Body() dto: DonorMergeExecuteDto,
    @Req() req: any,
    @Res() res: Response,
  ) {
    try {
      const data = await this.mergesService.execute(dto, req?.user);
      return res.status(HttpStatus.OK).json({
        success: true,
        message: `Donor #${dto.secondary_donor_id} merged into #${dto.master_donor_id}`,
        data,
      });
    } catch (error: any) {
      const status =
        error?.status === 404 ? HttpStatus.NOT_FOUND : HttpStatus.BAD_REQUEST;
      return res.status(status).json({
        success: false,
        message: error?.message || "Failed to merge donors",
        data: null,
      });
    }
  }

  @Get("donor/:donorId/history")
  @RequiredPermissions([...DONOR_MERGES_HISTORY_GUARD])
  async historyForDonor(
    @Param("donorId") donorId: string,
    @Res() res: Response,
  ) {
    try {
      const data = await this.mergesService.historyForDonor(Number(donorId));
      return res.status(HttpStatus.OK).json({
        success: true,
        message: "Donor merge history fetched",
        data,
      });
    } catch (error: any) {
      return res.status(HttpStatus.BAD_REQUEST).json({
        success: false,
        message: error?.message || "Failed to load donor merge history",
        data: [],
      });
    }
  }

  @Get(":id")
  @RequiredPermissions([...DONOR_MERGES_VIEW_GUARD])
  async findOne(@Param("id") id: string, @Res() res: Response) {
    try {
      const data = await this.mergesService.findOne(Number(id));
      return res.status(HttpStatus.OK).json({
        success: true,
        message: "Merge record fetched",
        data,
      });
    } catch (error: any) {
      const status =
        error?.status === 404 ? HttpStatus.NOT_FOUND : HttpStatus.BAD_REQUEST;
      return res.status(status).json({
        success: false,
        message: error?.message || "Failed to fetch merge record",
        data: null,
      });
    }
  }

  @Post(":id/unmerge")
  @RequiredPermissions([...DONOR_MERGES_UNMERGE_GUARD])
  async unmerge(
    @Param("id") id: string,
    @Req() req: any,
    @Res() res: Response,
  ) {
    try {
      const data = await this.mergesService.unmerge(Number(id), req?.user);
      return res.status(HttpStatus.OK).json({
        success: true,
        message: "Donors unmerged successfully",
        data,
      });
    } catch (error: any) {
      const status =
        error?.status === 404 ? HttpStatus.NOT_FOUND : HttpStatus.BAD_REQUEST;
      return res.status(status).json({
        success: false,
        message: error?.message || "Failed to unmerge donors",
        data: null,
      });
    }
  }
}
