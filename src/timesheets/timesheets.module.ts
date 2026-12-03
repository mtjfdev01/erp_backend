import { Module } from "@nestjs/common";
import { TypeOrmModule } from "@nestjs/typeorm";
import { JwtModule } from "@nestjs/jwt";
import { TimesheetsService } from "./timesheets.service";
import { TimesheetsController } from "./timesheets.controller";
import { WorkLog } from "./entities/work-log.entity";
import { Task } from "../tasks/entities/task.entity";
import { User } from "../users/user.entity";
import { PermissionsModule } from "../permissions";

@Module({
  imports: [
    TypeOrmModule.forFeature([WorkLog, Task, User]),
    JwtModule.register({
      secret: process.env.JWT_SECRET || "your-secret-key",
      signOptions: { expiresIn: "24h" },
    }),
    PermissionsModule,
  ],
  controllers: [TimesheetsController],
  providers: [TimesheetsService],
  exports: [TimesheetsService],
})
export class TimesheetsModule {}
