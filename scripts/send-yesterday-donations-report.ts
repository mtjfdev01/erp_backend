/**
 * One-shot: generate yesterday's donations report and email it.
 * Usage: npx ts-node -r tsconfig-paths/register scripts/send-yesterday-donations-report.ts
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
    const ok = await service.generateAndSendDailyReport();
    console.log(
      ok
        ? "Yesterday donations report sent to default recipients"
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
