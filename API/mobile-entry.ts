import { mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// Android 无 /tmp，把临时目录改到应用可写路径
const embeddedTmpDir = path.join(__dirname, "tmp");
mkdirSync(embeddedTmpDir, { recursive: true });
process.env["TMPDIR"] = embeddedTmpDir;
// 直接覆盖函数，避免 os.tmpdir() 缓存旧路径
os.tmpdir = () => embeddedTmpDir;
console.log("[embedded-api] tmpdir =", os.tmpdir());

process.env["SP_API_PORT"] = process.env["SP_API_PORT"] || "1145";
process.env["SP_API_HOST"] = process.env["SP_API_HOST"] || "127.0.0.1";
process.env["SP_EMBEDDED"] = "1";

process.on("uncaughtException", (error) => {
  console.error("[embedded-api] uncaughtException", error);
});

process.on("unhandledRejection", (reason) => {
  console.error("[embedded-api] unhandledRejection", reason);
});

void import("./mobile-server");
