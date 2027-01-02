import { Module } from "@nestjs/common";
import { TypeOrmModule } from "@nestjs/typeorm";
import { ConfigModule } from "@nestjs/config";
import { AppController } from "./app.controller";
import { AppService } from "./app.service";
import { StoreModule } from "./store/store.module";
import { ProcurementsModule } from "./procurements/procurements.module";
import { ProgramModule } from "./program/program.module";
import { AccountsAndFinanceModule } from "./accounts-and-finance/accounts-and-finance.module";
import { AuthModule } from "./auth/auth.module";
import { UsersModule } from "./users/users.module";
import { SoftwareAppsModule } from "./software_apps/software-apps.module";
import { AdminModule } from "./admin/admin.module";
import { PermissionsModule } from "./permissions/permissions.module";
import { EventEmitterModule } from "@nestjs/event-emitter";
import { DonationsModule } from "./donations/donations.module";
import { DmsModule } from "./dms/dms.module";
import { DmsCronsModule } from "./crons/dms_crons/dms-crons.module";
import { DonationsReportModule } from "./crons/donations_report/donations-report.module";
import { SocialPostsBufferCronModule } from "./crons/social_posts_buffer/social-posts-buffer-cron.module";
import { GeographicModule } from "./dms/geographic/geographic.module";
import { MessagesModule } from "./website/messages/messages.module";
import { NewsletterModule } from "./website/newsletter/newsletter.module";
import { VolunteerModule } from "./volunteer/volunteer.module";
import { EmailModule } from "./email/email.module";
import { NotificationsModule } from "./notifications/notifications.module";
import { GoldSilverPriceModule } from "./zakat/gold_silver_price/gold_silver_price.module";
import { ScheduleModule } from "@nestjs/schedule";
import { areCronJobsEnabled } from "./crons/cron-env";
import { QrCodeModule } from "./qr_code/qr_code.module";
import { DashboardModule } from "./dashboard/dashboard.module";
import { TasksModule } from "./tasks/tasks.module";
import { TimesheetsModule } from "./timesheets/timesheets.module";
import { ComplaintsModule } from "./complaints/complaints.module";
import { ProgressTrackingModule } from "./progress_tracking/progress-tracking.module";
import { NewDashboardModule } from "./new_dashboard/new_dashboard.module";
import { DonorAuthModule } from "./donor_auth/donor-auth.module";
import { DonorPortalModule } from "./donor_portal/donor-portal.module";
import { DataImportModule } from "./data_import/data-import.module";
import { S3StorageModule } from "./utils/storage/s3-storage.module";
import { KnowledgeBaseModule } from './knowledge_base/knowledge_base.module';
import { CeoOfficeModule } from "./ceo_office/ceo-office.module";
import { CeoComplaintsModule } from "./ceo_complaints/ceo-complaints.module";
import { ExternalModule } from "./external/external.module";
import { ChatModule } from "./chat/chat.module";
import { ApiKeysModule } from "./api-keys/api-keys.module";
import { PreventHardDeleteBootstrap } from "./database/prevent-hard-delete.bootstrap";
import { TasksSchemaBootstrap } from "./database/tasks-schema.bootstrap";
import { ComplaintReferenceCounterBootstrap } from "./database/complaint-reference-counter.bootstrap";

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true, // Makes ConfigService available globally
    }),
    S3StorageModule,
    TypeOrmModule.forRoot({
      type: "postgres",
      // host: process.env.DB_HOST,
      // port: parseInt(process.env.DB_PORT),
      // username: process.env.DB_USERNAME,
      // password: process.env.DB_PASSWORD,
      // database: process.env.DB_NAME,
      url: process.env.DATABASE_URL,
      ssl: process.env.SSL === "true"
      ? { rejectUnauthorized: false }
      : false,     
      autoLoadEntities: true,
      synchronize: false,
      extra: {
        max: 5,
        connectionTimeoutMillis: 60000,
        query_timeout: 180000,
        statement_timeout: 180000,
      },
    }),
    // Crons off in development (set ENABLE_CRONS=true to force-enable locally)
    ScheduleModule.forRoot({ cronJobs: areCronJobsEnabled() }),
    StoreModule,
    ProcurementsModule,
    ProgramModule,
    AccountsAndFinanceModule,
    AuthModule,
    UsersModule,
    SoftwareAppsModule,
    AdminModule,
    PermissionsModule,
    EventEmitterModule.forRoot(),
    DonationsModule,
    DmsModule,
    DmsCronsModule,
    DonationsReportModule,
    SocialPostsBufferCronModule,
    GeographicModule,
    MessagesModule,
    NewsletterModule,
    VolunteerModule,
    EmailModule,
    NotificationsModule,
    GoldSilverPriceModule,
    QrCodeModule,
    DashboardModule,
    TasksModule,
    TimesheetsModule,
    ComplaintsModule,
    ProgressTrackingModule,
    NewDashboardModule,
    DonorAuthModule,
    DonorPortalModule,
    DataImportModule,
    KnowledgeBaseModule,
    CeoOfficeModule,
    CeoComplaintsModule,
    ExternalModule,
    ChatModule,
    ApiKeysModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    PreventHardDeleteBootstrap,
    TasksSchemaBootstrap,
    ComplaintReferenceCounterBootstrap,
  ],
})
export class AppModule {}
