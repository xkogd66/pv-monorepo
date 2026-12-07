// config/index.js
require("dotenv").config();
const debug = require("debug");
const debugConfig = debug("pv:config");
const config = {
  // Server Configuration
  server: {
    port: process.env.PORT || 3000,
    environment: process.env.NODE_ENV || "development",
  },

  // CORS Configuration
  cors: {
    origin: [
      "https://photos.ekskog.me",
      "http://localhost:5173", // Development
      "http://localhost:3000", // Alternative dev port
      "capacitor://localhost", // iOS Capacitor app
      "ionic://localhost", // Additional Capacitor fallback
      // Shortcuts on macOS run the "Get Contents of URL" action from a file://
      // context, which sends `Origin: null`. Only the upload route accepts a
      // device token anyway, so this adds no browsing capability.
      "null",
    ],
    credentials: true,
    methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "x-auth-token"],
  },

  // Temporal & Shared Storage
  temporal: {
    address: process.env.TEMPORAL_ADDRESS || "localhost:7233",
    namespace: process.env.TEMPORAL_NAMESPACE || "photovault",
    taskQueue: process.env.TASK_QUEUE || process.env.TEMPORAL_TASK_QUEUE,
    nfsPath: process.env.NFS_PATH || "/nfs-storage", // The shared mount point
  },

  // MinIO Configuration
  minio: {
    endpoint: process.env.MINIO_ENDPOINT || "mjolnir",
    port: parseInt(process.env.MINIO_PORT) || 9000,
    useSSL: process.env.MINIO_USE_SSL === "true",
    accessKey: process.env.MINIO_ACCESS_KEY,
    secretKey: process.env.MINIO_SECRET_KEY,
    bucketName: process.env.MINIO_BUCKET_NAME || "pv",
    // When set, presigned video upload URLs use this public base URL so the
    // browser can PUT files directly to MinIO, bypassing pv-api and any proxy size limits.
    // Example: "https://objects.ekskog.net"
    publicUrl: process.env.MINIO_PUBLIC_URL || null,
  },

  // AVIF Converter Configuration
  converter: {
    url: process.env.AVIF_CONVERTER_URL,
    timeout: parseInt(process.env.AVIF_CONVERTER_TIMEOUT, 10) || 30000,
  },

  // METADATA Configuration
  metadata: {
    url: process.env.METADATA_SERVICE_URL || "http://pv-metadata-service",
    timeout: parseInt(process.env.METADATA_TIMEOUT, 10) || 30000,
  },

  // Authentication Configuration
  auth: {
    jwtSecret: process.env.JWT_SECRET,
    jwtExpiresIn: process.env.JWT_EXPIRES_IN || "24h",
  },

  // Database Configuration
  database: {
    host: process.env.DB_HOST || "mariadb-service.data.svc.cluster.local",
    port: process.env.DB_PORT || 3306,
    user: process.env.DB_USER || "root",
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME || "pv",
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0,
    connectTimeout: 60000,
  },

  mapbox_token: process.env.MAPBOX_TOKEN, // Kubernetes Configuration (if applicable)
  kubernetes: {
    serviceName: process.env.K8S_SERVICE_NAME || "pv-api-service",
    namespace: process.env.K8S_NAMESPACE || "pv",
    publicUrl: process.env.PUBLIC_API_URL || "https://vault-api.ekskog.net",
  },
};

debugConfig("Configuration loaded:", {
  database: {
    host: config.database.host,
    port: config.database.port,
    user: config.database.user,
    database: config.database.database,
  },
  minio: {
    endpoint: config.minio.endpoint,
    port: config.minio.port,
    bucketName: config.minio.bucketName,
  },
});

module.exports = config;
