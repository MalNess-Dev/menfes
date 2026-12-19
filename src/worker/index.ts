import dotenv from "dotenv";
import path from "path";
import http from "http";
import { eq } from "drizzle-orm";

// Load .env.local first, then fallback to .env
dotenv.config({ path: path.resolve(process.cwd(), ".env.local") });
dotenv.config({ path: path.resolve(process.cwd(), ".env") });
import { db, closeDatabase, toSqliteDateTime, withDbTimeout } from "../lib/db";
import { menfess } from "../lib/schema";
import {
  recoverHangingJobs,
  getNextPendingMenfess,
  getTodayPublishedCount,
  getQueueConfig,
  isBotPaused,
  getRandomDelayMs,
  getBotStatus,
  seedBotStatus,
  setBotHalted,
} from "../lib/queue";
import { renderAllSlides, createStoryImageFromSlide } from "../lib/template";
import {
  publishImage,
  publishAlbum,
  publishStory,
  buildCaption,
  IgCheckpointError,
  IgLoginRequiredError,
  IgFeedbackRequiredError,
  isGraphConfigured,
} from "../lib/instagram";
import { clearAllTempMedia, getPublicBaseUrl, getTempMedia } from "../lib/mediaHost";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const formatError = (error: unknown) => {
  const err = error instanceof Error ? error : new Error(String(error));
  return `${err.name}: ${err.message.slice(0, 300)}`;
};

/**
 * Menjalankan server web sederhana untuk Render & UptimeRobot.
 * Menjamin Render Web Service mendeteksi port terbuka dan tidak terkena timeout.
 */
function startWebServer() {
  const PORT = process.env.PORT || 10000;

  const server = http.createServer((req, res) => {
    const url = req.url || "/";
    if (url === "/" || url === "/ping") {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Bot Menfess Instagram UNJ berjalan dengan baik! 🚀");
      return;
    }
    if (url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          status: "ok",
          service: "unj-menfess-worker",
          uptimeSeconds: Math.floor(process.uptime()),
          timestamp: new Date().toISOString(),
          botPaused: isBotPaused(),
        })
      );
      return;
    }
    if (url.startsWith("/media/") && url.endsWith(".jpg")) {
      const token = url.slice("/media/".length, -".jpg".length);
      if (/^[a-f0-9]{32}$/.test(token)) {
        const mediaBuffer = getTempMedia(token);
        if (mediaBuffer) {
          res.writeHead(200, {
            "Content-Type": "image/jpeg",
            "Content-Length": mediaBuffer.length.toString(),
            "Cache-Control": "no-store",
          });
          res.end(mediaBuffer);
          return;
        }
      }
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Media Not Found or Expired");
      return;
    }
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not Found");
  });

  server.listen(Number(PORT), "0.0.0.0", () => {
    console.log(`🌐 [Web Server] Server aktif di port ${PORT} (0.0.0.0:${PORT})`);
    console.log(`   Endpoint UptimeRobot / Render: GET / atau GET /health`);
  });
  return server;
}

async function runWorker() {
  // 1. Jalankan server web terlebih dahulu agar port langsung terbuka bagi Render
  const server = startWebServer();
  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(memoryTimer);
    clearAllTempMedia();
    console.log(`[Worker] Menerima ${signal}; menutup worker dengan bersih...`);
    server.close();
    await closeDatabase();
    process.exit(0);
  };
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.on("unhandledRejection", (reason) => {
    console.error("[Worker] Unhandled rejection:", formatError(reason));
    void shutdown("unhandledRejection");
  });
  let activeJobId: number | null = null;
  let lastMemoryLogAt = 0;
  const memoryTimer = setInterval(() => {
    const memory = process.memoryUsage();
    const heapMB = Math.round(memory.heapUsed / 1024 / 1024);
    const rssMB = Math.round(memory.rss / 1024 / 1024);
    const now = Date.now();
    // Only log memory when actively processing a job, RSS is elevated (>= 250MB), or every 15 minutes
    if (activeJobId !== null || rssMB >= 250 || now - lastMemoryLogAt >= 15 * 60_000) {
      lastMemoryLogAt = now;
      console.log(
        `[Worker] Memory heap=${heapMB}MB rss=${rssMB}MB activeQueueItems=${activeJobId ? 1 : 0}`
      );
    }
  }, 60_000);
  memoryTimer.unref();

  console.log("==================================================================");
  console.log("🚀 Simple IG Menfess Worker Started");
  console.log("==================================================================");

  const igUser = process.env.IG_USERNAME?.trim() || "";
  const igPass = process.env.IG_PASSWORD?.trim() || "";
  const igSid = process.env.IG_SESSIONID?.trim() || "";
  const igGraphUserId = process.env.IG_GRAPH_USER_ID?.trim() || "";
  const igGraphToken = process.env.IG_GRAPH_ACCESS_TOKEN?.trim() || "";
  const publicBaseUrl = getPublicBaseUrl();
  const isMock = process.env.IG_DEV_MOCK === "true";

  console.log("📋 Pengecekan Kredensial Instagram (.env / .env.local):");
  console.log(`   • IG_GRAPH_USER_ID      : ${igGraphUserId || "(KOSONG)"}`);
  console.log(`   • IG_GRAPH_ACCESS_TOKEN : ${igGraphToken ? "SET (" + igGraphToken.length + " karakter)" : "(KOSONG)"}`);
  console.log(`   • PUBLIC_BASE_URL       : ${publicBaseUrl || "(KOSONG - di Render otomatis pakai RENDER_EXTERNAL_URL)"}`);
  console.log(`   • IG_USERNAME           : ${igUser ? "@" + igUser : "(KOSONG)"}`);
  console.log(`   • IG_PASSWORD           : ${igPass ? "****** (" + igPass.length + " karakter)" : "(KOSONG)"}`);
  console.log(`   • IG_SESSIONID          : ${igSid ? igSid.slice(0, 10) + "..." : "(KOSONG)"}`);
  console.log(`   • IG_DEV_MOCK           : ${isMock ? "AKTIF (Mode Simulasi)" : "TIDAK AKTIF"}`);
  console.log("------------------------------------------------------------------");

  // 1. Recover any jobs stuck in 'processing' from a previous crash/restart
  try {
    await seedBotStatus();
    await recoverHangingJobs();
  } catch (err) {
    console.error("[Worker] Startup database error:", formatError(err));
  }

  // Continuous worker loop
  let errorBackoffMs = 5_000;
  let lastBlockedKey: string | null = null;
  const logBlockedOnce = (key: string, logFn: () => void) => {
    if (lastBlockedKey !== key) {
      lastBlockedKey = key;
      logFn();
    }
  };

  while (true) {
    if (shuttingDown) break;
    const config = getQueueConfig();

    // Check if worker was halted due to checkpoint or login failure
    try {
      const botStatus = await getBotStatus();
      if (botStatus?.isHalted) {
        const reason = botStatus.haltReason || "Instagram Checkpoint / Login Failure";
        logBlockedOnce(`halted:${reason}`, () => {
          console.warn("\n==================================================================");
          console.warn("🛑 [WORKER HALTED] Bot sedang dalam status BERHENTI.");
          console.warn(`Alasan: ${reason}`);
          console.warn("Selesaikan verifikasi pada akun Instagram, lalu jalankan:");
          console.warn("👉 npm run admin resume");
          console.warn("==================================================================\n");
        });
        await sleep(30000);
        continue;
      }
    } catch (err) {
      const msg = formatError(err);
      logBlockedOnce(`db-status:${msg}`, () => {
        console.error("[Worker] Error checking bot status:", msg);
      });
      await sleep(errorBackoffMs);
      errorBackoffMs = Math.min(300_000, errorBackoffMs * 2);
      continue;
    }

    // Check if worker is paused via BOT_PAUSED env flag
    if (isBotPaused()) {
      logBlockedOnce("paused", () => {
        console.log("[Worker] BOT_PAUSED=true terdeteksi. Worker dijeda (menunggu hingga BOT_PAUSED=false)...");
      });
      await sleep(30000);
      continue;
    }

    // Check daily post limit
    try {
      const todayCount = await getTodayPublishedCount();
      if (todayCount >= config.maxDailyPosts) {
        logBlockedOnce(`daily-limit:${todayCount}/${config.maxDailyPosts}`, () => {
          console.log(
            `[Worker] Batas posting harian tercapai (${todayCount}/${config.maxDailyPosts}). Tidur selama 30 menit...`
          );
        });
        await sleep(30 * 60 * 1000);
        continue;
      }
    } catch (err) {
      const msg = formatError(err);
      logBlockedOnce(`db-daily:${msg}`, () => {
        console.error("[Worker] Error checking daily post count:", msg);
      });
      await sleep(errorBackoffMs);
      errorBackoffMs = Math.min(300_000, errorBackoffMs * 2);
      continue;
    }

    // Check if Instagram credentials exist before picking jobs
    const hasCreds =
      isGraphConfigured() ||
      Boolean(process.env.IG_SESSIONID?.trim()) ||
      Boolean(process.env.IG_USERNAME?.trim() && process.env.IG_PASSWORD?.trim()) ||
      process.env.IG_DEV_MOCK === "true";

    if (!hasCreds) {
      logBlockedOnce("no-creds", () => {
        console.log(
          "[Worker] ⚠️ Kredensial Instagram belum diisi di file .env (isi IG_USERNAME & IG_PASSWORD atau IG_SESSIONID). Antrean ditahan aman tanpa gagal."
        );
      });
      await sleep(30000);
      continue;
    }

    // Fetch next pending job
    let job;
    try {
      job = await getNextPendingMenfess();
    } catch (err) {
      const msg = formatError(err);
      logBlockedOnce(`db-query:${msg}`, () => {
        console.error("[Worker] Database query error:", msg);
      });
      await sleep(errorBackoffMs);
      errorBackoffMs = Math.min(300_000, errorBackoffMs * 2);
      continue;
    }

    // Clear blocked state once checks & DB query succeed
    if (lastBlockedKey !== null) {
      console.log("[Worker] Kondisi normal kembali, melanjutkan pemantauan antrean.");
      lastBlockedKey = null;
    }
    errorBackoffMs = 5_000;

    if (!job) {
      // No pending jobs, poll every 10 seconds
      await sleep(10000);
      continue;
    }

    console.log(`\n[Worker] Memproses Menfess #${job.id} (Percobaan: ${job.retryCount + 1}/3)...`);

    // Lock job into 'processing'
    try {
      await withDbTimeout(db.update(menfess).set({ status: "processing" }).where(eq(menfess.id, job.id)));
    } catch (err) {
      const msg = formatError(err);
      logBlockedOnce(`db-lock:${job.id}:${msg}`, () => {
        console.error(`[Worker] Gagal mengupdate status ke processing untuk #${job.id}:`, msg);
      });
      await sleep(errorBackoffMs);
      errorBackoffMs = Math.min(300_000, errorBackoffMs * 2);
      continue;
    }
    activeJobId = job.id;

    let isCheckpointError = false;
    let haltMessage = "";
    let slideBuffers: Buffer[] = [];

    try {
      // 1. Generate JPEG buffers for slides according to chosen template
      let templateStyle: "comic" | "unj-classic" | "cyber" | "scrapbook" = "comic";
      if (job.senderDevice && job.senderDevice.includes("template:")) {
        const parsed = job.senderDevice.split("template:")[1]?.trim();
        if (parsed && ["comic", "unj-classic", "cyber", "scrapbook"].includes(parsed)) {
          templateStyle = parsed as "comic" | "unj-classic" | "cyber" | "scrapbook";
        }
      }

      console.log(`[Worker] Membuat gambar template (${templateStyle}) untuk Menfess #${job.id}...`);
      slideBuffers = await renderAllSlides(job.recipient, job.sender, job.message, templateStyle);
      const totalSlides = slideBuffers.length;
      console.log(`[Worker] Berhasil merender ${totalSlides} slide (${templateStyle}) untuk Menfess #${job.id}.`);

      // 2. Build caption
      const caption = buildCaption(job.recipient, job.sender, job.id);

      // 3. Post to Instagram
      let pubResult: { mediaId: string; code?: string };
      if (totalSlides === 1) {
        console.log(`[Worker] Mengunggah foto tunggal ke Instagram...`);
        pubResult = await publishImage(slideBuffers[0], caption);
      } else {
        console.log(`[Worker] Mengunggah album carousel (${totalSlides} slide) ke Instagram...`);
        pubResult = await publishAlbum(slideBuffers, caption);
      }
      const mediaId = pubResult.mediaId;
      const postCode = pubResult.code;

      // 4. Update status to 'published'
      await withDbTimeout(db
        .update(menfess)
        .set({
          status: "published",
          igMediaId: mediaId,
          slideCount: totalSlides,
          publishedAt: toSqliteDateTime(),
          errorMessage: null,
        })
        .where(eq(menfess.id, job.id)));

      const postUrlDisplay = postCode ? ` (https://www.instagram.com/p/${postCode}/)` : "";
      console.log(`✅ [Worker] Menfess #${job.id} BERHASIL diposting ke Feed! Media ID: ${mediaId}${postUrlDisplay}`);

      // Release extra slide buffers early so V8 can GC before story generation / sleep
      const firstSlideBuffer = slideBuffers[0];
      slideBuffers.length = 0;

      // 5. Otomatis upload ke Instagram Story (SG) berformat reshare postingan yang langsung terhubung ke postingan
      const autoStory = process.env.AUTO_POST_STORY !== "false";
      if (autoStory && firstSlideBuffer) {
        // Berikan jeda 4 detik agar Instagram menyelesaikan replikasi database CDN media feed baru
        console.log(`[Worker] Menunggu 4 detik agar media feed #${job.id} terindeks sepenuhnya di CDN Instagram...`);
        await new Promise((r) => setTimeout(r, 4000));

        let storyUploaded = false;
        let lastStoryError: Error | null = null;

        for (let attempt = 1; attempt <= 2 && !storyUploaded; attempt++) {
          let storyBuffer: Buffer | undefined;
          try {
            console.log(`[Worker] [Percobaan ${attempt}] Menyiapkan gambar Story (SG) untuk Menfess #${job.id}...`);
            storyBuffer = await createStoryImageFromSlide(firstSlideBuffer, {
              menfessId: job.id,
              recipient: job.recipient,
              sender: job.sender,
              templateStyle,
            });

            console.log(`[Worker] [Percobaan ${attempt}] Mengunggah Menfess #${job.id} ke Instagram Story (SG)...`);
            const storyId = await publishStory(
              storyBuffer,
              attempt === 1
                ? { feedMediaId: mediaId, postCode }
                : {} // Retry clean without metadata if first try fails
            );
            console.log(`📸 [Worker] Menfess #${job.id} BERHASIL diunggah ke Story (SG)! Story ID: ${storyId}`);
            storyUploaded = true;
          } catch (storyError: unknown) {
            lastStoryError = storyError as Error;
            console.warn(
              `⚠️ [Worker] [Percobaan ${attempt}] Gagal mengunggah ke Story untuk #${job.id}: ${formatError(lastStoryError)}`
            );
            if (attempt < 2) {
              await new Promise((r) => setTimeout(r, 2000));
            }
          } finally {
            storyBuffer = undefined;
          }
        }

        if (!storyUploaded && lastStoryError) {
          console.warn(`⚠️ [Worker] Peringatan: Story untuk #${job.id} dilewati setelah 2 percobaan. Postingan feed tetap aman.`);
        }
      }
    } catch (error: unknown) {
      const err = error as Error;
      console.error(`❌ [Worker] Gagal memposting Menfess #${job.id}: ${formatError(err)}`);

      // Check for Checkpoint or Login Required
      if (
        error instanceof IgCheckpointError ||
        error instanceof IgLoginRequiredError ||
        err.name === "IgCheckpointError" ||
        err.name === "IgLoginRequiredError" ||
        err.message?.toLowerCase().includes("checkpoint") ||
        err.message?.toLowerCase().includes("login_required")
      ) {
        isCheckpointError = true;
        haltMessage = `Instagram Checkpoint / Login Gagal: ${err.message.slice(0, 300)}`;

        // Save halt state to database so admin status can display it
        await setBotHalted(haltMessage);

        console.error("\n==================================================================");
        console.error("🛑 [WORKER BERHENTI / HALTED]");
        console.error("Terdeteksi IgCheckpointError atau IgLoginRequiredError pada akun Instagram.");
        console.error(`Alasan: ${haltMessage}`);
        console.error("Worker otomatis dihentikan untuk melindungi akun.");
        console.error("Alasan ini disimpan di database dan tampil di: npm run admin status");
        console.error("==================================================================\n");
      }

      const isFeedbackLimit =
        error instanceof IgFeedbackRequiredError ||
        err.name === "IgFeedbackRequiredError" ||
        err.message?.toLowerCase().includes("feedback_required");

      if (isFeedbackLimit) {
        // Return job to pending without consuming retryCount, and cool down for 30 minutes
        await withDbTimeout(db
          .update(menfess)
          .set({
            status: "pending",
            errorMessage: err.message.slice(0, 500),
          })
          .where(eq(menfess.id, job.id)));

        console.warn(
          `⏳ [Worker] Instagram membatasi aksi sementara (feedback_required) pada #${job.id}. Menunggu cooldown 30 menit agar akun aman...`
        );
        slideBuffers.length = 0;
        activeJobId = null;
        await sleep(30 * 60 * 1000);
        continue;
      }

      const nextRetry = job.retryCount + 1;
      const willFailPermanently = nextRetry >= 3 || isCheckpointError;

      await withDbTimeout(db
        .update(menfess)
        .set({
          retryCount: nextRetry,
          status: willFailPermanently ? "failed" : "pending",
          errorMessage: isCheckpointError ? haltMessage : (err.message || "Error saat pemrosesan").slice(0, 500),
        })
        .where(eq(menfess.id, job.id)));

      if (isCheckpointError) {
        await shutdown("Instagram checkpoint/login failure");
      }

      // Brief backoff after a failed attempt instead of waiting the full post interval
      slideBuffers.length = 0;
      activeJobId = null;
      await sleep(15000);
      continue;
    }

    slideBuffers.length = 0;
    activeJobId = null;
    errorBackoffMs = 5_000;

    // Wait random delay between successful posts (5 to 15 minutes by default)
    const delayMs = getRandomDelayMs(config.minDelaySeconds, config.maxDelaySeconds);
    const delayMin = (delayMs / 60000).toFixed(1);
    console.log(`[Worker] Menunggu jeda aman ${delayMin} menit sebelum postingan berikutnya...`);
    await sleep(delayMs);
  }
  clearInterval(memoryTimer);
}

// Start worker
runWorker().catch((err) => {
  console.error("Fatal worker error:", formatError(err));
  process.exit(1);
});
