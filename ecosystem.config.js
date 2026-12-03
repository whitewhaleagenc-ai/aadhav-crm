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
    },
  }],
};
