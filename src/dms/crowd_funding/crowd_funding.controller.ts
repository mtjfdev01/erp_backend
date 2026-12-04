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
import { JwtGuard } from "src/auth/jwt.guard";
import { PermissionsGuard } from "../../permissions/guards/permissions.guard";
import { RequiredPermissions } from "../../permissions/decorators/require-permission.decorator";
import { CrowdFundingService } from "./crowd_funding.service";
import { CreateCrowdfundingCampaignDto } from "./dto/create-crowdfunding-campaign.dto";
import { UpdateCrowdfundingCampaignDto } from "./dto/update-crowdfunding-campaign.dto";
import { CreateCrowdfundingFundraiserDto } from "./dto/create-crowdfunding-fundraiser.dto";
import { UpdateCrowdfundingFundraiserDto } from "./dto/update-crowdfunding-fundraiser.dto";
import { CrowdfundingFiltersDto } from "./dto/crowdfunding-filters.dto";

const VIEW_GUARD = [
  "fund_raising.crowd_funding.list_view",
  "fund_raising.crowd_funding.view",
  "super_admin",
  "fund_raising_manager",
] as const;

const CREATE_GUARD = [
  "fund_raising.crowd_funding.create",
  "super_admin",
  "fund_raising_manager",
] as const;

const UPDATE_GUARD = [
  "fund_raising.crowd_funding.update",
  "super_admin",
  "fund_raising_manager",
] as const;

const DELETE_GUARD = [
  "fund_raising.crowd_funding.delete",
  "super_admin",
  "fund_raising_manager",
] as const;

@Controller("dms/crowd-funding")
@UseGuards(JwtGuard, PermissionsGuard)
export class CrowdFundingController {
  constructor(private readonly crowdFundingService: CrowdFundingService) {}

  // —— Campaigns ——

  @Post("campaigns")
  @RequiredPermissions([...CREATE_GUARD])
  async createCampaign(
    @Body() dto: CreateCrowdfundingCampaignDto,
    @Request() req: any,
    @Res() res: Response,
  ) {
    try {
      const data = await this.crowdFundingService.createCampaign(
        dto,
        req.user?.id,
      );
      return res.status(HttpStatus.CREATED).json({
        success: true,
        message: "Crowdfunding campaign created",
        data,
      });
    } catch (error: any) {
      return res
        .status(error?.status || HttpStatus.BAD_REQUEST)
        .json({
          success: false,
          message: error?.message || "Failed to create campaign",
          data: null,
        });
    }
  }

  @Get("campaigns")
  @RequiredPermissions([...VIEW_GUARD])
  async listCampaigns(
    @Query() query: CrowdfundingFiltersDto,
    @Res() res: Response,
  ) {
    try {
      const result = await this.crowdFundingService.listCampaigns(query);
      return res.status(HttpStatus.OK).json({
        success: true,
        message: "Crowdfunding campaigns retrieved",
        data: result.data,
        pagination: {
          total: result.total,
          page: result.page,
          pageSize: result.pageSize,
          totalPages: result.totalPages,
        },
      });
    } catch (error: any) {
      return res.status(HttpStatus.BAD_REQUEST).json({
        success: false,
        message: error?.message || "Failed to list campaigns",
        data: [],
      });
    }
  }

  @Get("campaigns/:id")
  @RequiredPermissions([...VIEW_GUARD])
  async getCampaign(@Param("id") id: string, @Res() res: Response) {
    try {
      const data = await this.crowdFundingService.findCampaignOrFail(+id);
      return res.status(HttpStatus.OK).json({
        success: true,
        message: "Crowdfunding campaign retrieved",
        data,
      });
    } catch (error: any) {
      return res
        .status(error?.status || HttpStatus.NOT_FOUND)
        .json({
          success: false,
          message: error?.message || "Campaign not found",
          data: null,
        });
    }
  }

  @Get("campaigns/:id/donations")
  @RequiredPermissions([...VIEW_GUARD])
  async listCampaignDonations(
    @Param("id") id: string,
    @Query() query: CrowdfundingFiltersDto,
    @Res() res: Response,
  ) {
    try {
      const result = await this.crowdFundingService.listCampaignDonations(
        +id,
        query,
      );
      return res.status(HttpStatus.OK).json({
        success: true,
        message: "Campaign donations retrieved",
        data: result.data,
        pagination: {
          total: result.total,
          page: result.page,
          pageSize: result.pageSize,
          totalPages: result.totalPages,
        },
      });
    } catch (error: any) {
      return res
        .status(error?.status || HttpStatus.BAD_REQUEST)
        .json({
          success: false,
          message: error?.message || "Failed to list donations",
          data: [],
        });
    }
  }

  @Patch("campaigns/:id")
  @RequiredPermissions([...UPDATE_GUARD])
  async updateCampaign(
    @Param("id") id: string,
    @Body() dto: UpdateCrowdfundingCampaignDto,
    @Request() req: any,
    @Res() res: Response,
  ) {
    try {
      const data = await this.crowdFundingService.updateCampaign(
        +id,
        dto,
        req.user?.id,
      );
      return res.status(HttpStatus.OK).json({
        success: true,
        message: "Crowdfunding campaign updated",
        data,
      });
    } catch (error: any) {
      return res
        .status(error?.status || HttpStatus.BAD_REQUEST)
        .json({
          success: false,
          message: error?.message || "Failed to update campaign",
          data: null,
        });
    }
  }

  @Delete("campaigns/:id")
  @RequiredPermissions([...DELETE_GUARD])
  async deleteCampaign(
    @Param("id") id: string,
    @Request() req: any,
    @Res() res: Response,
  ) {
    try {
      const data = await this.crowdFundingService.softDeleteCampaign(
        +id,
        req.user?.id,
      );
      return res.status(HttpStatus.OK).json({
        success: true,
        message: "Crowdfunding campaign archived",
        data,
      });
    } catch (error: any) {
      return res
        .status(error?.status || HttpStatus.BAD_REQUEST)
        .json({
          success: false,
          message: error?.message || "Failed to archive campaign",
          data: null,
        });
    }
  }

  // —— Fundraisers ——

  @Post("fundraisers")
  @RequiredPermissions([...CREATE_GUARD])
  async createFundraiser(
    @Body() dto: CreateCrowdfundingFundraiserDto,
    @Request() req: any,
    @Res() res: Response,
  ) {
    try {
      const data = await this.crowdFundingService.createFundraiser(
        dto,
        req.user?.id,
      );
      return res.status(HttpStatus.CREATED).json({
        success: true,
        message: "Fundraiser page created",
        data,
      });
    } catch (error: any) {
      return res
        .status(error?.status || HttpStatus.BAD_REQUEST)
        .json({
          success: false,
          message: error?.message || "Failed to create fundraiser",
          data: null,
        });
    }
  }

  @Get("fundraisers")
  @RequiredPermissions([...VIEW_GUARD])
  async listFundraisers(
    @Query() query: CrowdfundingFiltersDto,
    @Res() res: Response,
  ) {
    try {
      const result = await this.crowdFundingService.listFundraisers(query);
      return res.status(HttpStatus.OK).json({
        success: true,
        message: "Fundraisers retrieved",
        data: result.data,
        pagination: {
          total: result.total,
          page: result.page,
          pageSize: result.pageSize,
          totalPages: result.totalPages,
        },
      });
    } catch (error: any) {
      return res.status(HttpStatus.BAD_REQUEST).json({
        success: false,
        message: error?.message || "Failed to list fundraisers",
        data: [],
      });
    }
  }

  @Get("fundraisers/:id")
  @RequiredPermissions([...VIEW_GUARD])
  async getFundraiser(@Param("id") id: string, @Res() res: Response) {
    try {
      const data = await this.crowdFundingService.findFundraiserOrFail(+id);
      return res.status(HttpStatus.OK).json({
        success: true,
        message: "Fundraiser retrieved",
        data,
      });
    } catch (error: any) {
      return res
        .status(error?.status || HttpStatus.NOT_FOUND)
        .json({
          success: false,
          message: error?.message || "Fundraiser not found",
          data: null,
        });
    }
  }

  @Patch("fundraisers/:id")
  @RequiredPermissions([...UPDATE_GUARD])
  async updateFundraiser(
    @Param("id") id: string,
    @Body() dto: UpdateCrowdfundingFundraiserDto,
    @Request() req: any,
    @Res() res: Response,
  ) {
    try {
      const data = await this.crowdFundingService.updateFundraiser(
        +id,
        dto,
        req.user?.id,
      );
      return res.status(HttpStatus.OK).json({
        success: true,
        message: "Fundraiser updated",
        data,
      });
    } catch (error: any) {
      return res
        .status(error?.status || HttpStatus.BAD_REQUEST)
        .json({
          success: false,
          message: error?.message || "Failed to update fundraiser",
          data: null,
        });
    }
  }

  @Post("fundraisers/:id/approve")
  @RequiredPermissions([...UPDATE_GUARD])
  async approveFundraiser(
    @Param("id") id: string,
    @Request() req: any,
    @Res() res: Response,
  ) {
    try {
      const data = await this.crowdFundingService.approveFundraiser(
        +id,
        req.user?.id,
      );
      return res.status(HttpStatus.OK).json({
        success: true,
        message: "Fundraiser approved",
        data,
      });
    } catch (error: any) {
      return res
        .status(error?.status || HttpStatus.BAD_REQUEST)
        .json({
          success: false,
          message: error?.message || "Failed to approve fundraiser",
          data: null,
        });
    }
  }

  @Post("fundraisers/:id/reject")
  @RequiredPermissions([...UPDATE_GUARD])
  async rejectFundraiser(
    @Param("id") id: string,
    @Body() body: { reason?: string },
    @Request() req: any,
    @Res() res: Response,
  ) {
    try {
      const data = await this.crowdFundingService.rejectFundraiser(
        +id,
        body?.reason,
        req.user?.id,
      );
      return res.status(HttpStatus.OK).json({
        success: true,
        message: "Fundraiser rejected",
        data,
      });
    } catch (error: any) {
      return res
        .status(error?.status || HttpStatus.BAD_REQUEST)
        .json({
          success: false,
          message: error?.message || "Failed to reject fundraiser",
          data: null,
        });
    }
  }

  @Delete("fundraisers/:id")
  @RequiredPermissions([...DELETE_GUARD])
  async deleteFundraiser(
    @Param("id") id: string,
    @Request() req: any,
    @Res() res: Response,
  ) {
    try {
      const data = await this.crowdFundingService.softDeleteFundraiser(
        +id,
        req.user?.id,
      );
      return res.status(HttpStatus.OK).json({
        success: true,
        message: "Fundraiser archived",
        data,
      });
    } catch (error: any) {
      return res
        .status(error?.status || HttpStatus.BAD_REQUEST)
        .json({
          success: false,
          message: error?.message || "Failed to archive fundraiser",
          data: null,
        });
    }
  }
}
