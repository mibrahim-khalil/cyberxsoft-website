require("dotenv").config();

const app = require("./src/app");
const connectDatabase = require("./src/config/db");

const PORT = process.env.PORT || 5000;
const HOST = process.env.HOST || "0.0.0.0";

const startServer = async () => {
  try {
    await connectDatabase();

    // Express 5 passes a listen error (for example "port in use") to this
    // callback. Exit so a process manager notices instead of showing a
    // false "running" message.
    app.listen(PORT, HOST, (error) => {
      if (error) {
        console.error(`Failed to listen on port ${PORT}:`, error.message);
        process.exit(1);
      }

      console.log(`CyberX Soft backend running on http://localhost:${PORT}`);
    });
  } catch (error) {
    console.error("Failed to start backend:", error.message);
    process.exit(1);
  }
};

startServer();