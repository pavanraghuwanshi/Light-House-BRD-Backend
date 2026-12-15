import express from "express";
import { createServer } from "http";
import cookieParser from "cookie-parser";
import cors from "cors";
import dotenv from "dotenv";
import compression from "compression";
import fs from "fs";
import { dbConnections } from "./Database/db.js";
import authRoute from "./Routes/auth.route.js";
import userRoute from "./Routes/user.route.js";
import incidentRoute from "./Routes/incident.route.js";
import zoneRoute from "./Routes/zone.route.js";
import clusterRoute from "./Routes/cluster.route.js";
import centreRoute from "./Routes/centre.route.js";
import { setupSocket } from "./Utils/socket/socket.js";

dotenv.config();

const app = express();
const server = createServer(app);

// Global Middleware
app.use(compression());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());

// Enable CORS for all origins, methods, headers, and credentials
const corsOptions = {
  origin: (origin, callback) => callback(null, true),
  credentials: true,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"],
  allowedHeaders: ["*"],
  exposedHeaders: ["*"],
  optionsSuccessStatus: 200,
};

app.use(cors(corsOptions));
app.options("*", cors(corsOptions));

// Ensure uploads directory exists
if (!fs.existsSync("uploads")) {
  fs.mkdirSync("uploads", { recursive: true });
}

// Serve static uploads with unrestricted cross-origin access
app.use(
  "/uploads",
  cors(corsOptions),
  express.static("uploads", {
    setHeaders: (res) => {
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    },
  })
);

// Health Check
app.get("/", (req, res) => {
  return res.status(200).json({
    success: true,
    message: "Pre-K Division National Incident & Safety Reporting Portal API Server (BRD v1.1)",
    status: 200,
    statusText: "OK",
  });
});

// Pre-K Portal API Routes (BRD v1.1)
app.use("/auth", authRoute);
app.use("/api", userRoute);
app.use("/api", incidentRoute);
app.use("/api", zoneRoute);
app.use("/api", clusterRoute);
app.use("/api", centreRoute);

// WebSocket Setup
setupSocket(server);

// Start server
const PORT = process.env.PORT || 3000;
server.listen(PORT, async () => {
  try {
    console.log(`Pre-K Safety Portal Backend is running on port ${PORT}`);
  } catch (error) {
    console.error("Failed to start server:", error);
    process.exit(1);
  }
});

export default app;
