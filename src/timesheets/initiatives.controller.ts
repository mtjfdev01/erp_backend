import {
  Body,
  Controller,
  Get,
  HttpStatus,
  Param,
  Patch,
  Post,
  Request,
  Res,
  UseGuards,
} from "@nestjs/common";
import { Response } from "express";
import { InitiativesService } from "./initiatives.service";
import { UpsertInitiativeDto } from "./dto/upsert-initiative.dto";
import { JwtGuard } from "src/auth/jwt.guard";
import { PermissionsGuard } from "../permissions/guards/permissions.guard";
import { RequiredPermissions } from "../permissions/decorators/require-permission.decorator";
import {
  TIMESHEETS_CREATE_GUARD,
  TIMESHEETS_LIST_GUARD,
  TIMESHEETS_UPDATE_GUARD,
  TIMESHEETS_VIEW_GUARD,
} from "../permissions/timesheets-permissions.constants";

@Controller("initiatives")
@UseGuards(JwtGuard, PermissionsGuard)
export class InitiativesController {
  constructor(private readonly initiativesService: InitiativesService) {}

  @Get()
  @RequiredPermissions([...TIMESHEETS_LIST_GUARD])
  async list(@Request() req: any, @Res() res: Response) {
    try {
      const data = await this.initiativesService.list(req.user?.id);
      return res.status(HttpStatus.OK).json({
        success: true,
        message: "Initiatives retrieved successfully",
        data,
      });
    } catch (error: any) {
      return res.status(HttpStatus.BAD_REQUEST).json({
        success: false,
        message: error?.message || "Failed to load initiatives",
        data: null,
      });
    }
  }

  @Get("options")
  @RequiredPermissions([...TIMESHEETS_LIST_GUARD])
  async options(@Request() req: any, @Res() res: Response) {
    try {
      const data = await this.initiativesService.options(req.user?.id);
      return res.status(HttpStatus.OK).json({
        success: true,
        message: "Initiative options retrieved successfully",
        data,
      });
    } catch (error: any) {
      return res.status(HttpStatus.BAD_REQUEST).json({
        success: false,
        message: error?.message || "Failed to load initiative options",
        data: [],
      });
    }
  }

  @Post()
  @RequiredPermissions([...TIMESHEETS_CREATE_GUARD])
  async create(
    @Body() dto: UpsertInitiativeDto,
    @Request() req: any,
    @Res() res: Response,
  ) {
    try {
      const data = await this.initiativesService.create(dto, req.user?.id);
      return res.status(HttpStatus.CREATED).json({
        success: true,
        message: "Initiative saved successfully",
        data,
      });
    } catch (error: any) {
      const status = error?.status || HttpStatus.BAD_REQUEST;
      return res.status(status).json({
        success: false,
        message: error?.message || "Failed to save initiative",
        data: null,
      });
    }
  }

  @Get(":id/tasks")
  @RequiredPermissions([...TIMESHEETS_LIST_GUARD])
  async tasks(
    @Param("id") id: string,
    @Request() req: any,
    @Res() res: Response,
  ) {
    try {
      const data = await this.initiativesService.tasksForInitiative(
        +id,
        req.user?.id,
      );
      return res.status(HttpStatus.OK).json({
        success: true,
        data,
      });
    } catch (error: any) {
      const status = error?.status || HttpStatus.BAD_REQUEST;
      return res.status(status).json({
        success: false,
        message: error?.message || "Failed to load tasks",
        data: [],
      });
    }
  }

  @Get(":id/open-queries")
  @RequiredPermissions([...TIMESHEETS_LIST_GUARD])
  async openQueries(
    @Param("id") id: string,
    @Request() req: any,
    @Res() res: Response,
  ) {
    try {
      const data = await this.initiativesService.openQueriesForInitiative(
        +id,
        req.user?.id,
      );
      return res.status(HttpStatus.OK).json({
        success: true,
        data,
      });
    } catch (error: any) {
      const status = error?.status || HttpStatus.BAD_REQUEST;
      return res.status(status).json({
        success: false,
        message: error?.message || "Failed to load queries",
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
      const data = await this.initiativesService.findOne(+id, req.user?.id);
      return res.status(HttpStatus.OK).json({
        success: true,
        data,
      });
    } catch (error: any) {
      const status = error?.status || HttpStatus.BAD_REQUEST;
      return res.status(status).json({
        success: false,
        message: error?.message || "Failed to load initiative",
        data: null,
      });
    }
  }

  @Patch(":id")
  @RequiredPermissions([...TIMESHEETS_UPDATE_GUARD])
  async update(
    @Param("id") id: string,
    @Body() dto: UpsertInitiativeDto,
    @Request() req: any,
    @Res() res: Response,
  ) {
    try {
      const data = await this.initiativesService.update(
        +id,
        dto,
        req.user?.id,
      );
      return res.status(HttpStatus.OK).json({
        success: true,
        message: "Initiative updated successfully",
        data,
      });
    } catch (error: any) {
      const status = error?.status || HttpStatus.BAD_REQUEST;
      return res.status(status).json({
        success: false,
        message: error?.message || "Failed to update initiative",
        data: null,
      });
    }
  }
}
