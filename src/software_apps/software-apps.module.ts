import { Module } from "@nestjs/common";
import { TypeOrmModule } from "@nestjs/typeorm";
import { JwtModule } from "@nestjs/jwt";
import { SoftwareApp } from "./entities/software-app.entity";
import { UserSoftwareAssignment } from "./entities/user-software-assignment.entity";
import { SoftwareAssignmentAudit } from "./entities/software-assignment-audit.entity";
import { CentralIdentityLink } from "./entities/central-identity-link.entity";
import { User } from "../users/user.entity";
import { SoftwareAppsService } from "./software-apps.service";
import { SoftwareAppsController } from "./software-apps.controller";
import { MyAppsController } from "./my-apps.controller";
import { SsoController } from "./sso.controller";
import { PermissionsModule } from "../permissions/permissions.module";

@Module({
  imports: [
    TypeOrmModule.forFeature([
      SoftwareApp,
      UserSoftwareAssignment,
      SoftwareAssignmentAudit,
      CentralIdentityLink,
      User,
    ]),
    JwtModule.register({
      secret: process.env.JWT_SECRET || "your-secret-key",
      signOptions: { expiresIn: "24h" },
    }),
    PermissionsModule,
  ],
  controllers: [SoftwareAppsController, MyAppsController, SsoController],
  providers: [SoftwareAppsService],
  exports: [SoftwareAppsService],
})
export class SoftwareAppsModule {}
