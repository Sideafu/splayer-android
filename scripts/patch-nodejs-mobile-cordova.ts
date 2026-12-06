import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { access, cp, mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";

const execFileAsync = promisify(execFile);

const currentFile = fileURLToPath(import.meta.url);
const rootDir = path.resolve(path.dirname(currentFile), "..");

const pluginLinkPath = path.join(rootDir, "node_modules", "nodejs-mobile-cordova");

let pluginRoot: string;
try {
  pluginRoot = await realpath(pluginLinkPath);
} catch {
  console.log("nodejs-mobile-cordova is not installed. Skipping patch.");
  process.exit(0);
}
const gradleFile = path.join(pluginRoot, "src", "android", "build.gradle");
const nodeJsFile = path.join(
  pluginRoot,
  "src",
  "android",
  "java",
  "com",
  "janeasystems",
  "cdvnodejsmobile",
  "NodeJS.java",
);
const original = await readFile(gradleFile, "utf8");

const projectBlock =
  "String projectWWW; // www assets folder from the Application project.\n" +
  '    if ( file("${project.projectDir}/src/main/assets/www/").exists() ) {\n' +
  "        // www folder for cordova-android >= 7\n" +
  '        projectWWW = "${project.projectDir}/src/main/assets/www";\n' +
  '    } else if (file("${project.projectDir}/assets/www/").exists()) {\n' +
  "        // www folder for cordova-android < 7\n" +
  '        projectWWW = "${project.projectDir}/assets/www";\n' +
  "    } else {\n" +
  "        throw new GradleException('nodejs-mobile-cordova couldn\\'t find the www folder in the Android project.');\n" +
  "    }";

const replacementBlock =
  "String projectWWW; // www assets folder from the Application project.\n" +
  '    if ( file("${rootProject.projectDir}/app/src/main/assets/public/").exists() ) {\n' +
  "        // public folder for Capacitor Android\n" +
  '        projectWWW = "${rootProject.projectDir}/app/src/main/assets/public";\n' +
  '    } else if ( file("${rootProject.projectDir}/app/src/main/assets/www/").exists() ) {\n' +
  "        // www folder for cordova-android >= 7\n" +
  '        projectWWW = "${rootProject.projectDir}/app/src/main/assets/www";\n' +
  '    } else if ( file("${rootProject.projectDir}/app/assets/www/").exists() ) {\n' +
  "        // www folder for cordova-android < 7\n" +
  '        projectWWW = "${rootProject.projectDir}/app/assets/www";\n' +
  '    } else if ( file("${project.projectDir}/src/main/assets/public/").exists() ) {\n' +
  "        // public folder for Capacitor Android when the plugin is evaluated in the app module\n" +
  '        projectWWW = "${project.projectDir}/src/main/assets/public";\n' +
  '    } else if ( file("${project.projectDir}/src/main/assets/www/").exists() ) {\n' +
  "        // www folder for cordova-android >= 7\n" +
  '        projectWWW = "${project.projectDir}/src/main/assets/www";\n' +
  '    } else if (file("${project.projectDir}/assets/www/").exists()) {\n' +
  "        // www folder for cordova-android < 7\n" +
  '        projectWWW = "${project.projectDir}/assets/www";\n' +
  "    } else {\n" +
  "        throw new GradleException('nodejs-mobile-cordova couldn\\'t find the www folder in the Android project.');\n" +
  "    }";

let patchedGradle = original;

if (
  !original.includes("${rootProject.projectDir}/app/src/main/assets/public/") &&
  original.includes("String projectWWW;")
) {
  patchedGradle = patchedGradle.replace(projectBlock, replacementBlock);
}

// Capacitor 会在 app 和 Cordova 聚合模块各应用一次脚本，原生库只需由 app 构建
if (!patchedGradle.includes('if (project.name == "app") {\nandroid {')) {
  patchedGradle = patchedGradle.replace(
    "android {\n    defaultConfig {",
    'if (project.name == "app") {\nandroid {\n    defaultConfig {',
  );
  patchedGradle = patchedGradle.replace(
    "\n}\n\nimport org.gradle.internal.os.OperatingSystem;",
    "\n}\n}\n\nimport org.gradle.internal.os.OperatingSystem;",
  );
}

// Node 18 运行时没有 x86，插件默认 ABI 列表需同步去掉
const x86AbiList = '["armeabi-v7a", "x86", "arm64-v8a", "x86_64"]';
const noX86AbiList = '["armeabi-v7a", "arm64-v8a", "x86_64"]';
const x86AbiListEscaped = x86AbiList.replace(/"/g, '\\"');
const noX86AbiListEscaped = noX86AbiList.replace(/"/g, '\\"');

patchedGradle = patchedGradle
  .split(x86AbiList)
  .join(noX86AbiList)
  .split(x86AbiListEscaped)
  .join(noX86AbiListEscaped);

if (patchedGradle !== original) {
  await writeFile(gradleFile, patchedGradle, "utf8");
}

const originalNodeJs = await readFile(nodeJsFile, "utf8");
const patchedNodeJs = originalNodeJs.replace(
  "if (BuildConfig.DEBUG) {",
  "if (Log.isLoggable(LOGTAG, Log.DEBUG)) {",
);
if (patchedNodeJs !== originalNodeJs) {
  await writeFile(nodeJsFile, patchedNodeJs, "utf8");
}

// Node 18 的 NAPI_MODULE_X 会丢弃 flags，手工注册以保持 linked builtin 行为
const node18BridgeRegistration = `// Node 18 的 NAPI_MODULE_X 会丢弃 flags，改为手工注册以保持 linked 行为
// 字段序对应 Node 18 的 napi_module，类型不符时聚合初始化会编译失败
static napi_module cordova_bridge_module = {
  NAPI_MODULE_VERSION,
  NM_F_LINKED,
  __FILE__,
  Init,
  "cordova_bridge",
  NULL,
  {0},
};

#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wdeprecated-declarations"
__attribute__((constructor)) static void register_cordova_bridge() {
  napi_module_register(&cordova_bridge_module);
}
#pragma GCC diagnostic pop`;

const bridgeFile = path.join(pluginRoot, "src", "common", "cordova-bridge", "cordova-bridge.cpp");
const originalBridge = await readFile(bridgeFile, "utf8");
const patchedBridge = originalBridge.replace(
  "// Register the native module at libnode startup\nNAPI_MODULE_X(cordova_bridge, Init, NULL, NM_F_LINKED)",
  node18BridgeRegistration,
);
if (patchedBridge !== originalBridge) {
  await writeFile(bridgeFile, patchedBridge, "utf8");
}

// Node 18 运行时：优先本地目录，缺失时从官方 release 下载并校验
const nodeRuntimeVersion = "18.20.4";
const nodeRuntimeGithubUrl = `https://github.com/nodejs-mobile/nodejs-mobile/releases/download/v${nodeRuntimeVersion}/nodejs-mobile-v${nodeRuntimeVersion}-android.zip`;
// 优先走 gh-proxy 加速，失败后回退 GitHub 直连
const nodeRuntimeUrls = [
  `${process.env.SPLAYER_GITHUB_PROXY ?? "https://gh-proxy.com/"}${nodeRuntimeGithubUrl}`,
  nodeRuntimeGithubUrl,
];
const nodeRuntimeZipSha256 = "bd7321eaa1a7602fbe0bb87302df2d79d87835cf4363fbdd17c350dbb485c2af";
const nodeRuntimeCacheDir = path.join(rootDir, ".cache", `nodejs-mobile-v${nodeRuntimeVersion}`);

// 分片并发下载，单连接限速时明显提速
const nodeRuntimeDownloadThreads = 6;
const nodeRuntimeZipSize = 57287354;

const downloadChunk = async (url: string, start: number, end: number, output: string) => {
  const attempts: [string, string[]][] = [
    ["curl", ["-fsSL", "--max-time", "600", "-r", `${start}-${end}`, "-o", output, url]],
    ["wget", ["-q", "--header", `Range: bytes=${start}-${end}`, "-O", output, url]],
  ];
  for (let retry = 0; retry < 3; retry++) {
    for (const [command, args] of attempts) {
      try {
        await execFileAsync(command, args, { timeout: 600_000 });
        const { size } = await stat(output);
        if (size === end - start + 1) return;
      } catch {
        continue;
      }
    }
  }
  throw new Error(`分片下载失败: bytes=${start}-${end}`);
};

const downloadInParallel = async (url: string, output: string) => {
  const chunkSize = Math.ceil(nodeRuntimeZipSize / nodeRuntimeDownloadThreads);
  const parts: string[] = [];
  const tasks: Promise<void>[] = [];

  for (let index = 0; index < nodeRuntimeDownloadThreads; index++) {
    const start = index * chunkSize;
    const end = Math.min(start + chunkSize - 1, nodeRuntimeZipSize - 1);
    if (start > end) break;
    const partPath = `${output}.part${index}`;
    parts.push(partPath);
    tasks.push(downloadChunk(url, start, end, partPath));
  }

  await Promise.all(tasks);

  const buffers: Buffer[] = [];
  for (const partPath of parts) buffers.push(await readFile(partPath));
  await writeFile(output, Buffer.concat(buffers));
  for (const partPath of parts) await rm(partPath, { force: true });
};

// 并发被限流时回退单线程整包下载
const downloadSingle = async (url: string, output: string) => {
  const attempts: [string, string[]][] = [
    ["curl", ["-fsSL", "--max-time", "900", "-o", output, url]],
    ["wget", ["-q", "-O", output, url]],
  ];
  for (const [command, args] of attempts) {
    try {
      await execFileAsync(command, args, { timeout: 900_000 });
      const { size } = await stat(output);
      if (size === nodeRuntimeZipSize) return;
    } catch {
      continue;
    }
  }
  throw new Error("整包下载失败");
};

const downloadNodeRuntime = async () => {
  await mkdir(nodeRuntimeCacheDir, { recursive: true });
  const zipPath = path.join(nodeRuntimeCacheDir, "runtime.zip");

  const isZipValid = async () => {
    try {
      const buffer = await readFile(zipPath);
      return createHash("sha256").update(buffer).digest("hex") === nodeRuntimeZipSha256;
    } catch {
      return false;
    }
  };

  // 已有完整包时直接复用，避免重复下载
  if (!(await isZipValid())) {
    console.log(`下载 Node ${nodeRuntimeVersion} 运行时...`);
    let downloaded = false;
    for (const url of nodeRuntimeUrls) {
      try {
        await downloadInParallel(url, zipPath);
        if (await isZipValid()) {
          downloaded = true;
          break;
        }
        console.log("分片拼接后校验失败，改用单线程整包下载");
      } catch (error) {
        console.log("分片下载失败：", error instanceof Error ? error.message : error);
      }
      try {
        await downloadSingle(url, zipPath);
        if (await isZipValid()) {
          downloaded = true;
          break;
        }
        console.log("整包下载后校验失败，尝试下一个源");
      } catch (error) {
        console.log("整包下载失败：", error instanceof Error ? error.message : error);
      }
    }
    if (!downloaded) throw new Error("下载 Node 运行时失败");
  }

  execFileSync("unzip", ["-oq", zipPath, "-d", nodeRuntimeCacheDir], { stdio: "ignore" });
  return nodeRuntimeCacheDir;
};

// 运行时目录：环境变量优先，其次仓库内 vendor，再次下载缓存，最后临时目录
const nodeRuntimeCandidates = [
  process.env.SPLAYER_NODE_RUNTIME_DIR,
  path.join(rootDir, "vendor", "nodejs-mobile-v18.20.4", "ext"),
  nodeRuntimeCacheDir,
  path.join(rootDir, ".scratch", "njm", "ext"),
].filter((candidate): candidate is string => Boolean(candidate));

const nodeRuntimeAbis = ["arm64-v8a", "armeabi-v7a", "x86_64"];

const installNodeRuntime = async () => {
  let nodeRuntimeDir = "";
  for (const candidate of nodeRuntimeCandidates) {
    try {
      await access(path.join(candidate, "include", "node", "node_version.h"));
      nodeRuntimeDir = candidate;
      break;
    } catch {
      continue;
    }
  }

  if (!nodeRuntimeDir) {
    try {
      nodeRuntimeDir = await downloadNodeRuntime();
    } catch (error) {
      console.error("获取 Node 18 运行时失败：", error);
      // 拿不到运行时就不能出包，否则会用 Node 12 运行库构建
      process.exitCode = 1;
      return;
    }
  }

  const sourceInclude = path.join(nodeRuntimeDir, "include", "node");
  const versionHeader = await readFile(path.join(sourceInclude, "node_version.h"), "utf8");
  if (!/NODE_MAJOR_VERSION\s+18/.test(versionHeader)) {
    throw new Error(`运行时版本不是 Node 18：${nodeRuntimeDir}`);
  }

  const libnodeRoot = path.join(pluginRoot, "libs", "android", "libnode");

  // 替换头文件，确保 CMake 编译时用的是 Node 18 头
  await rm(path.join(libnodeRoot, "include", "node"), { recursive: true, force: true });
  await cp(sourceInclude, path.join(libnodeRoot, "include", "node"), { recursive: true });

  // 沿用插件的 libnode.so.gz 约定，供 prepare-android-embedded 解压
  for (const abi of nodeRuntimeAbis) {
    const sourceSo = path.join(nodeRuntimeDir, "bin", abi, "libnode.so");
    const gzPath = path.join(libnodeRoot, "bin", abi, "libnode.so.gz");
    await mkdir(path.dirname(gzPath), { recursive: true });
    await writeFile(gzPath, gzipSync(await readFile(sourceSo)));
  }

  // Node 18 官方产物不提供 32 位 x86
  await rm(path.join(libnodeRoot, "bin", "x86"), { recursive: true, force: true });

  console.log(`已替换 Node 18.20.4 运行时：${libnodeRoot}`);
};

await installNodeRuntime();

console.log(`Patched nodejs-mobile-cordova for Capacitor compatibility: ${pluginRoot}`);
