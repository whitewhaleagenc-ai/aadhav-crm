// PM2: pm2 start ecosystem.config.js
module.exports = {
  apps: [{
    name: "aadhav-crm",
    script: "server.js",
    instances: 1,
    env: {
      NODE_ENV: "production",
      PORT: 3000,
      COOKIE_SECURE: "1",
      META_APP_SECRET: "",
      META_VERIFY_TOKEN: "",
      // Backblaze B2 for call recordings (README 5a) – leave empty to keep them on this server
      S3_ENDPOINT: "",
      S3_BUCKET: "",
      S3_ACCESS_KEY: "",
      S3_SECRET_KEY: "",
    },
  }],
};
