import {
  Body,
  Controller,
  Get,
  HttpStatus,
  Param,
  Post,
  Query,
  Res,
} from "@nestjs/common";
import { Response } from "express";
import { CrowdFundingService } from "./crowd_funding.service";
import { CreateCrowdfundingFundraiserDto } from "./dto/create-crowdfunding-fundraiser.dto";

@Controller("public/crowd-funding")
export class PublicCrowdFundingController {
  constructor(private readonly crowdFundingService: CrowdFundingService) {}

  @Get("campaigns")
  async list(@Res() res: Response) {
    try {
      const data = await this.crowdFundingService.getPublicCampaigns();
      return res.status(HttpStatus.OK).json({
        success: true,
        message: "Active crowdfunding campaigns",
        data,
      });
    } catch (error: any) {
      return res.status(HttpStatus.BAD_REQUEST).json({
        success: false,
        message: error?.message || "Failed to list campaigns",
        data: [],
      });
    }
  }

  @Get("campaigns/:identifier")
  async getCampaign(
    @Param("identifier") identifier: string,
    @Res() res: Response,
  ) {
    try {
      const data =
        await this.crowdFundingService.getPublicCampaign(identifier);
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

  @Get("fundraisers/:shareCode")
  async getFundraiser(
    @Param("shareCode") shareCode: string,
    @Query("campaign") campaignSlug: string,
    @Res() res: Response,
  ) {
    try {
      const data = await this.crowdFundingService.getPublicFundraiser(
        shareCode,
        campaignSlug,
      );
      return res.status(HttpStatus.OK).json({
        success: true,
        message: "Fundraiser page retrieved",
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

  /** Public P2P signup — creates pending/active fundraiser under an open campaign. */
  @Post("fundraisers")
  async createPublicFundraiser(
    @Body() dto: CreateCrowdfundingFundraiserDto,
    @Res() res: Response,
  ) {
    try {
      const data = await this.crowdFundingService.createFundraiser(
        dto,
        null,
        { isPublic: true },
      );
      return res.status(HttpStatus.CREATED).json({
        success: true,
        message:
          data.status === "pending"
            ? "Fundraiser submitted for approval"
            : "Fundraiser page created",
        data: {
          id: data.id,
          share_code: data.share_code,
          slug: data.slug,
          status: data.status,
          campaign_id: data.campaign_id,
          display_name: data.display_name,
        },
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
}
