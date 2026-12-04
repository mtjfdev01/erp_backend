import { Module, forwardRef } from "@nestjs/common";
import { TypeOrmModule } from "@nestjs/typeorm";
import { JwtModule } from "@nestjs/jwt";
import { OperationalQuery } from "./entities/operational-query.entity";
import { OperationalQueryActivity } from "./entities/operational-query-activity.entity";
import { OperationalQueriesService } from "./operational-queries.service";
import { OperationalQueriesController } from "./operational-queries.controller";
import { OperationalQueryRoutingService } from "./operational-query-routing.service";
import { DonationBoxModule } from "../donation_box/donation-box.module";
import { NotificationsModule } from "../../notifications/notifications.module";
import { PermissionsModule } from "../../permissions/permissions.module";
import { User } from "../../users/user.entity";

@Module({
  imports: [
    TypeOrmModule.forFeature([
      OperationalQuery,
      OperationalQueryActivity,
      User,
    ]),
    JwtModule.register({
      secret: process.env.JWT_SECRET || "your-secret-key",
      signOptions: { expiresIn: "24h" },
    }),
    PermissionsModule,
    NotificationsModule,
    forwardRef(() => DonationBoxModule),
  ],
  controllers: [OperationalQueriesController],
  providers: [OperationalQueriesService, OperationalQueryRoutingService],
  exports: [OperationalQueriesService],
})
export class OperationalQueriesModule {}
