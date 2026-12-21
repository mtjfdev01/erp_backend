import { Module } from "@nestjs/common";
import { TypeOrmModule } from "@nestjs/typeorm";
import { JwtModule } from "@nestjs/jwt";
import { TimesheetsService } from "./timesheets.service";
import { TimesheetsController } from "./timesheets.controller";
import { WorkLog } from "./entities/work-log.entity";
import { Initiative } from "./entities/initiative.entity";
import { Task } from "../tasks/entities/task.entity";
import { OperationalQuery } from "../dms/operational_queries/entities/operational-query.entity";
import { User } from "../users/user.entity";
import { PermissionsModule } from "../permissions";
import { InitiativesService } from "./initiatives.service";
import { InitiativesController } from "./initiatives.controller";

@Module({
  imports: [
    TypeOrmModule.forFeature([WorkLog, Task, Initiative, OperationalQuery, User]),
    JwtModule.register({
      secret: process.env.JWT_SECRET || "your-secret-key",
      signOptions: { expiresIn: "24h" },
    }),
    PermissionsModule,
  ],
  controllers: [TimesheetsController, InitiativesController],
  providers: [TimesheetsService, InitiativesService],
  exports: [TimesheetsService, InitiativesService],
})
export class TimesheetsModule {}
