/**
 * One-shot: generate yesterday's donations report and email to dev@.
 * Usage: npx ts-node -r tsconfig-paths/register scripts/send-dev-donations-report.ts
 */
import "dotenv/config";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "../src/app.module";
import { DonationsReportService } from "../src/crons/donations_report/donations-report.service";

async function main() {
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ["error", "warn", "log"],
  });
  try {
    const service = app.get(DonationsReportService);
    const ok = await service.generateAndSendDailyReport(
      "dev@mtjfoundation.org",
    );
    console.log(
      ok
        ? "Yesterday donations report sent to dev@mtjfoundation.org"
        : "Report generated but email send failed",
    );
    process.exitCode = ok ? 0 : 1;
  } finally {
    await app.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
