import "dotenv/config";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "./app.module";
import { IoAdapter } from "@nestjs/platform-socket.io";
import * as cookieParser from "cookie-parser";
import * as bodyParser from "body-parser";
import { areCronJobsEnabled } from "./crons/cron-env";

async function bootstrap() {
  const app = await NestFactory.create(AppModule);

  if (areCronJobsEnabled()) {
    console.log("⏰ Cron jobs: ENABLED");
  } else {
    console.log(
      "⏰ Cron jobs: DISABLED (non-production). Set ENABLE_CRONS=true to enable.",
    );
  }

  // Configure WebSocket adapter for Socket.IO
  console.log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
  console.log("🔌 Initializing Socket.IO WebSocket adapter...");
  app.useWebSocketAdapter(new IoAdapter(app));
  console.log("✅ Socket.IO adapter configured successfully");
  console.log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");

  // Define allowed origins (normalized - no trailing slashes, lowercase)
  const allowedOrigins = [
    "http://localhost:5173", // Local development
    "http://192.168.100.243:3002", // Local LAN development alternative (for testing across local network devices)
    "http://localhost:3001", // Special origin - bypasses JWT authentication (see ConditionalJwtGuard)
    "http://localhost:3000",
    "https://donation.mtjfoundation.org",
    "http://31.97.223.158:8081",
    "https://mtjf-erp.vercel.app",
    "http://localhost:3002",
    "http://192.168.0.106:5173",
    "https://mtjf-site.vercel.app",
    "https://mtjf-site-nextjs.vercel.app",
    "https://www.mtjfoundation.org",
    "http://192.168.100.243:3002",
    "https://mtjfoundation.org", // Add non-www version
    "http://18.143.123.75", // EOceans IP - add protocol
    "https://18.143.123.75", // EOceans IP - HTTPS version
    "https://erp.mtjfoundation.pk",
    "https://chattask.up.railway.app",
    "https://mtjf-erp-backend.up.railway.app",
    "https://chat-task-gamma.vercel.app",
    // Extra origins from env (comma-separated), e.g. custom preview hosts
    ...String(process.env.CORS_ALLOWED_ORIGINS || "")
      .split(",")
      .map((o) => o.trim())
      .filter(Boolean),
  ];

  // Normalize origin for comparison (remove trailing slash, convert to lowercase)
  const normalizeOrigin = (origin: string): string => {
    return origin.toLowerCase().replace(/\/$/, "");
  };

  /** Production + Vercel preview deployments for the ERP FE app. */
  const isMtjfErpVercelOrigin = (origin: string): boolean =>
    /^https:\/\/mtjf-erp(-[a-z0-9-]+)?\.vercel\.app$/i.test(origin);

  // Stripe + Resend webhooks need raw body for signature verification; all other routes use JSON.
  // Never run json/urlencoded parsers on multipart — they can consume the stream and break Multer uploads.
  app.use((req, res, next) => {
    const contentType = String(req.headers["content-type"] || "").toLowerCase();
    if (contentType.includes("multipart/form-data")) {
      return next();
    }
    if (
      req.originalUrl === "/donations/public/stripe/webhook" ||
      req.originalUrl === "/email/public/resend/webhook"
    ) {
      return bodyParser.raw({ type: "application/json" })(req, res, next);
    }
    // UPDATED: Increase JSON/urlencoded payload limits to 25MB for PDF & audio attachments
    return bodyParser.json({ limit: "25mb" })(req, res, next);
  });
  app.use((req, res, next) => {
    const contentType = String(req.headers["content-type"] || "").toLowerCase();
    if (contentType.includes("multipart/form-data")) {
      return next();
    }
    return bodyParser.urlencoded({ limit: "25mb", extended: true })(
      req,
      res,
      next,
    );
  });

  app.enableCors({
    origin: (origin, callback) => {
      // Allow requests with no origin (like mobile apps or curl requests)
      if (!origin) {
        console.log("No origin header - allowing request");
        return callback(null, true);
      }

      // Normalize the incoming origin
      const normalizedOrigin = normalizeOrigin(origin);

      // During development, allow all localhost origins
      if (
        process.env.NODE_ENV !== "production" &&
        (normalizedOrigin.startsWith("http://localhost:") ||
          normalizedOrigin.startsWith("http://127.0.0.1:") ||
          normalizedOrigin.startsWith("http://192.168.100.243:") || // Allow local subnet ports during development
          normalizedOrigin.startsWith("http://192.168.2.131:"))
      ) {
        console.log("Development mode: Allowing origin:", origin);
        return callback(null, true);
      }

      // Check if normalized origin matches any allowed origin (normalized)
      const normalizedAllowedOrigins = allowedOrigins.map(normalizeOrigin);
      const isAllowedOrigin =
        normalizedAllowedOrigins.includes(normalizedOrigin) ||
        isMtjfErpVercelOrigin(normalizedOrigin);

      if (isAllowedOrigin) {
        console.log(
          "✅ Allowed origin:",
          origin,
          "(normalized:",
          normalizedOrigin + ")",
        );
        callback(null, true);
      } else {
        console.log(
          "❌ Blocked by CORS:",
          origin,
          "(normalized:",
          normalizedOrigin + ")",
        );
        console.log("Allowed origins:", normalizedAllowedOrigins);
        callback(new Error("Not allowed by CORS"));
      }
    },
    credentials: true,
    methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "Accept",
      "Origin",
      "X-Requested-With",
      "Cookie",
      "X-Api-Key",
    ],
    exposedHeaders: ["Set-Cookie", "Authorization"],
    preflightContinue: false,
    optionsSuccessStatus: 204,
  });

  // Add a middleware to log all requests
  app.use((req, res, next) => {
    console.log("Incoming request:", {
      method: req.method,
      url: req.url,
      // origin: req.headers.origin,
      // headers: req.headers
    });
    next();
  });

  app.use(cookieParser());

  const port = process.env.PORT ?? 3000;
  await app.listen(port);
  // await app.listen(3000, '0.0.0.0');
  console.log(`Application is running on: ${await app.getUrl()}`);
  console.log("Allowed origins:", allowedOrigins);
}
bootstrap();
