import {
  Body,
  Controller,
  Delete,
  Get,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Request,
  Res,
  UseGuards,
} from "@nestjs/common";
import { Response } from "express";
import { TimesheetsService } from "./timesheets.service";
import { CreateWorkLogDto } from "./dto/create-work-log.dto";
import { UpdateWorkLogDto } from "./dto/update-work-log.dto";
import { JwtGuard } from "src/auth/jwt.guard";
import { PermissionsGuard } from "../permissions/guards/permissions.guard";
import { RequiredPermissions } from "../permissions/decorators/require-permission.decorator";
import {
  TIMESHEETS_CREATE_GUARD,
  TIMESHEETS_DELETE_GUARD,
  TIMESHEETS_LIST_GUARD,
  TIMESHEETS_UPDATE_GUARD,
  TIMESHEETS_VIEW_GUARD,
} from "../permissions/timesheets-permissions.constants";

@Controller("timesheets")
@UseGuards(JwtGuard, PermissionsGuard)
export class TimesheetsController {
  constructor(private readonly timesheetsService: TimesheetsService) {}

  private actorFromReq(req: any) {
    return {
      id: Number(req.user?.id),
      role: req.user?.role,
      department: req.user?.department,
    };
  }

  @Post()
  @RequiredPermissions([...TIMESHEETS_CREATE_GUARD])
  async create(
    @Body() dto: CreateWorkLogDto,
    @Request() req: any,
    @Res() res: Response,
  ) {
    try {
      const data = await this.timesheetsService.create(dto, req.user?.id);
      return res.status(HttpStatus.CREATED).json({
        success: true,
        message: "Work log created successfully",
        data,
      });
    } catch (error: any) {
      const status = error?.status || HttpStatus.BAD_REQUEST;
      return res.status(status).json({
        success: false,
        message: error?.message || "Failed to create work log",
        data: null,
      });
    }
  }

  @Get("summary")
  @RequiredPermissions([...TIMESHEETS_LIST_GUARD])
  async summary(
    @Query("start_date") startDate: string,
    @Query("end_date") endDate: string,
    @Query("team_filter") teamFilter: string,
    @Query("team_filter_user_id") teamFilterUserId: string,
    @Request() req: any,
    @Res() res: Response,
  ) {
    try {
      const data = await this.timesheetsService.summary({
        actor: this.actorFromReq(req),
        startDate,
        endDate,
        teamFilter: teamFilter || "me",
        teamFilterUserId: teamFilterUserId || undefined,
      });
      return res.status(HttpStatus.OK).json({
        success: true,
        message: "Timesheet summary retrieved successfully",
        data,
      });
    } catch (error: any) {
      return res.status(HttpStatus.BAD_REQUEST).json({
        success: false,
        message: error?.message || "Failed to load summary",
        data: null,
      });
    }
  }

  /**
   * Manager dashboard — scoped team activity + listing.
   * Must be registered before :id.
   */
  @Get("dashboard")
  @RequiredPermissions([...TIMESHEETS_LIST_GUARD])
  async dashboard(
    @Query("start_date") startDate: string,
    @Query("end_date") endDate: string,
    @Query("team_filter") teamFilter: string,
    @Query("team_filter_user_id") teamFilterUserId: string,
    @Query("search") search: string,
    @Query("page") page: string,
    @Query("pageSize") pageSize: string,
    @Request() req: any,
    @Res() res: Response,
  ) {
    try {
      const data = await this.timesheetsService.dashboard({
        actor: this.actorFromReq(req),
        startDate: startDate || undefined,
        endDate: endDate || undefined,
        teamFilter: teamFilter || "entire",
        teamFilterUserId: teamFilterUserId || undefined,
        search: search || undefined,
        page: page ? Number(page) : 1,
        pageSize: pageSize ? Number(pageSize) : 25,
      });
      return res.status(HttpStatus.OK).json({
        success: true,
        message: "Timesheets dashboard retrieved successfully",
        data,
      });
    } catch (error: any) {
      const status = error?.status || HttpStatus.BAD_REQUEST;
      return res.status(status).json({
        success: false,
        message: error?.message || "Failed to load timesheets dashboard",
        data: null,
      });
    }
  }

  @Get()
  @RequiredPermissions([...TIMESHEETS_LIST_GUARD])
  async list(
    @Query("start_date") startDate: string,
    @Query("end_date") endDate: string,
    @Query("task_id") taskId: string,
    @Query("team_filter") teamFilter: string,
    @Query("team_filter_user_id") teamFilterUserId: string,
    @Query("page") page: string,
    @Query("pageSize") pageSize: string,
    @Request() req: any,
    @Res() res: Response,
  ) {
    try {
      const result = await this.timesheetsService.list({
        actor: this.actorFromReq(req),
        startDate: startDate || undefined,
        endDate: endDate || undefined,
        taskId: taskId ? Number(taskId) : undefined,
        teamFilter: teamFilter || "me",
        teamFilterUserId: teamFilterUserId || undefined,
        page: page ? Number(page) : 1,
        pageSize: pageSize ? Number(pageSize) : 50,
      });
      return res.status(HttpStatus.OK).json({
        success: true,
        message: "Work logs retrieved successfully",
        ...result,
      });
    } catch (error: any) {
      return res.status(HttpStatus.BAD_REQUEST).json({
        success: false,
        message: error?.message || "Failed to list work logs",
        data: [],
      });
    }
  }

  @Get(":id")
  @RequiredPermissions([...TIMESHEETS_VIEW_GUARD])
  async findOne(
    @Param("id") id: string,
    @Request() req: any,
    @Res() res: Response,
  ) {
    try {
      const data = await this.timesheetsService.findOne(
        +id,
        this.actorFromReq(req),
      );
      return res.status(HttpStatus.OK).json({
        success: true,
        message: "Work log retrieved successfully",
        data,
      });
    } catch (error: any) {
      const status = error?.status || HttpStatus.BAD_REQUEST;
      return res.status(status).json({
        success: false,
        message: error?.message || "Failed to load work log",
        data: null,
      });
    }
  }

  @Patch(":id")
  @RequiredPermissions([...TIMESHEETS_UPDATE_GUARD])
  async update(
    @Param("id") id: string,
    @Body() dto: UpdateWorkLogDto,
    @Request() req: any,
    @Res() res: Response,
  ) {
    try {
      const data = await this.timesheetsService.update(+id, dto, req.user?.id);
      return res.status(HttpStatus.OK).json({
        success: true,
        message: "Work log updated successfully",
        data,
      });
    } catch (error: any) {
      const status = error?.status || HttpStatus.BAD_REQUEST;
      return res.status(status).json({
        success: false,
        message: error?.message || "Failed to update work log",
        data: null,
      });
    }
  }

  @Delete(":id")
  @RequiredPermissions([...TIMESHEETS_DELETE_GUARD])
  async remove(
    @Param("id") id: string,
    @Request() req: any,
    @Res() res: Response,
  ) {
    try {
      await this.timesheetsService.softDelete(+id, req.user?.id);
      return res.status(HttpStatus.OK).json({
        success: true,
        message: "Work log deleted successfully",
        data: null,
      });
    } catch (error: any) {
      const status = error?.status || HttpStatus.BAD_REQUEST;
      return res.status(status).json({
        success: false,
        message: error?.message || "Failed to delete work log",
        data: null,
      });
    }
  }
}
