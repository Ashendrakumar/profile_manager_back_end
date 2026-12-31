// src/server.js

import app from "./app.js";
import connectDB from "./config/db.js";
import config from "./config/config.js";
import { startNotificationScheduler } from "./services/notificationService.js";

connectDB().then(() => {
  // Warn members about expiring certifications (opt-in per user).
  startNotificationScheduler();
});

app.listen(config.port, () => {
  console.log(`http://localhost:${config.port}`);
});
