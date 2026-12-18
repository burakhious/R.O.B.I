import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Güvenlik ve Kimlik Doğrulama Modülü
import { authenticate, verifySession, getSessionToken, invalidateSession, getClientIp, isLoginConfigured } from "./lib/auth.mjs";
import { authenticateApp, listConfiguredApps } from "./lib/apps.mjs";

// Yetenek Modülleri
import { sendTelegramMessage, isTelegramConfigured } from "./lib/telegram.mjs";
import { listContainers, getContainerLogs, restartContainer, cleanDocker, checkDiskUsage } from "./lib/docker.mjs";
import { checkInbox, sendEmail, prepareEmailDraft } from "./lib/mail.mjs";
import { triggerN8nWebhook } from "./lib/n8n.mjs";
import { generateMorningBriefing } from "./lib/briefing.mjs";
import { startScheduler, triggerManualBriefing } from "./lib/scheduler.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// .env dosyasını manuel oku (harici paket gerektirmesin)
function loadEnv() {
  const envPath = path.join(__dirname, ".env");
  if (fs.existsSync(envPath)) {
    const lines = fs.readFileSync(envPath, "utf-8").split("\n");
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const [key, ...vals] = trimmed.split("=");
      // Ortamda zaten tanımlı değişkenler (Docker, systemd) .env tarafından ezilmez.
      if (key && vals.length > 0 && process.env[key.trim()] === undefined) {
        process.env[key.trim()] = vals.join("=").trim().replace(/^["']|["']$/g, "");
      }
    }
  }
}
loadEnv();

const PORT = parseInt(process.env.PORT || "3000", 10);
// Sırlar yalnızca .env / ortam değişkenlerinden okunur; koda asla gömülmez.
const API_KEY = (process.env.NVIDIA_API_KEY || "").trim();
if (!API_KEY) {
  console.warn("[UYARI]: NVIDIA_API_KEY tanımlı değil. Sohbet istekleri hata döndürecek.");
}
const BASE_URL = process.env.BASE_URL || "https://integrate.api.nvidia.com/v1/chat/completions";
const MODEL_NAME = process.env.LLM_MODEL || "nvidia/nemotron-3.5-lightning-30b-a3b";
const FALLBACK_MODEL = process.env.LLM_FALLBACK_MODEL || "meta/llama-3.1-nemotron-70b-instruct";
const MEDIA_DIR = path.resolve(__dirname, process.env.MEDIA_DIR || "./media");
// Varsayılan olarak yalnızca bu makineden erişilir. Ev ağından erişim için HOST=0.0.0.0 verin.
const HOST = process.env.HOST || "127.0.0.1";
const ALLOWED_ORIGINS = new Set(
  (process.env.ROBI_ALLOWED_ORIGINS || "").split(",").map(s => s.trim()).filter(Boolean)
);

if (!fs.existsSync(MEDIA_DIR)) {
  fs.mkdirSync(MEDIA_DIR, { recursive: true });
}

// Güvenli dosya adı ve zaman formatı doğrulayıcıları (Path Traversal ve Injection Koruması)
function safeMediaFilename(filename) {
  if (typeof filename !== "string") return null;
  const base = filename.trim().split(/[\\\/]/).pop();
  if (!base || base.startsWith(".") || !/^[a-zA-Z0-9_\-][a-zA-Z0-9_\.\-]*$/.test(base)) {
    return null;
  }
  return base;
}

function safeMediaTime(t) {
  if (typeof t !== "string" && typeof t !== "number") return null;
  const s = String(t).trim();
  if (!/^[0-9]+(:[0-9]{2}){0,2}(\.[0-9]+)?$/.test(s)) return null;
  return s;
}

// İzin verilen güvenli medya uzantıları
const ALLOWED_MEDIA_EXTS = new Set([
  ".mp4", ".mov", ".webm", ".avi", ".mkv",
  ".mp3", ".wav", ".aac", ".ogg",
  ".jpg", ".jpeg", ".png", ".gif", ".webp"
]);

// R.O.B.I. Güvenli Araçları (Tools) - Arbitrary Terminal/File Read-Write TAMAMEN KALDIRILMIŞTIR
const tools = {
  // 1. Güvenli Medya Listeleme
  list_media_files: () => {
    try {
      const items = fs.readdirSync(MEDIA_DIR, { withFileTypes: true });
      const files = items.filter(i => i.isFile() && !i.name.startsWith(".")).map(i => i.name);
      if (files.length === 0) return "[Bilgi]: Media klasöründe henüz herhangi bir medya dosyası bulunmuyor.";
      return "Media Klasöründeki Dosyalar:\n" + files.map(f => `• ${f} (/media/${f})`).join("\n");
    } catch (err) {
      return `[Hata]: ${err.message}`;
    }
  },

  // 2. Video & Medya Düzenleme (Parametre Doğrulamalı ve Shell'siz Güvenli Çağrılar)
  video_info: ({ filename }) => {
    try {
      const safeName = safeMediaFilename(filename);
      if (!safeName) return "[Güvenlik Hatası]: Geçersiz dosya adı.";
      const fullPath = path.join(MEDIA_DIR, safeName);
      if (!fs.existsSync(fullPath)) return `[Hata]: '${safeName}' media klasöründe bulunamadı.`;

      const args = [
        "-v", "error",
        "-select_streams", "v:0",
        "-show_entries", "stream=width,height,duration,codec_name",
        "-of", "default=noprint_wrappers=1:nokey=0",
        fullPath
      ];
      const output = execFileSync("ffprobe", args, { encoding: "utf-8", timeout: 15000 });
      return output.trim() || "[Bilgi]: Video bilgileri alındı.";
    } catch (err) {
      return `[Hata]: FFprobe çalıştırılamadı: ${err.message}`;
    }
  },

  video_trim: ({ inputFilename, outputFilename, startTime, endTime }) => {
    try {
      const inBase = safeMediaFilename(inputFilename);
      const outBase = safeMediaFilename(outputFilename);
      const sTime = safeMediaTime(startTime);
      const eTime = safeMediaTime(endTime);

      if (!inBase || !outBase) return "[Güvenlik Hatası]: Dosya adları geçersiz veya tehlikeli karakterler içeriyor.";
      if (!sTime || !eTime) return "[Güvenlik Hatası]: Başlangıç veya bitiş zaman formatı geçersiz.";

      const inPath = path.join(MEDIA_DIR, inBase);
      const outPath = path.join(MEDIA_DIR, outBase);
      if (!fs.existsSync(inPath)) return `[Hata]: Giriş dosyası '${inBase}' bulunamadı.`;

      const args = ["-y", "-ss", sTime, "-to", eTime, "-i", inPath, "-c", "copy", outPath];
      execFileSync("ffmpeg", args, { encoding: "utf-8", timeout: 180000 });
      return `[Başarılı]: Video kesildi ve kaydedildi: /media/${outBase}`;
    } catch (err) {
      return `[Hata]: Video kesme işlemi başarısız: ${err.message}`;
    }
  },

  video_to_reels: ({ inputFilename, outputFilename }) => {
    try {
      const inBase = safeMediaFilename(inputFilename);
      const outBase = safeMediaFilename(outputFilename);
      if (!inBase || !outBase) return "[Güvenlik Hatası]: Geçersiz dosya adı.";

      const inPath = path.join(MEDIA_DIR, inBase);
      const outPath = path.join(MEDIA_DIR, outBase);
      if (!fs.existsSync(inPath)) return `[Hata]: Giriş dosyası '${inBase}' bulunamadı.`;

      const filter = `[0:v]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,boxblur=luma_radius=min(h\\,w)/20:luma_power=1:chroma_radius=min(cw\\,ch)/20:chroma_power=1[bg];[0:v]scale=1080:1920:force_original_aspect_ratio=decrease[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2`;
      const args = ["-y", "-i", inPath, "-lavfi", filter, "-c:a", "copy", outPath];
      execFileSync("ffmpeg", args, { encoding: "utf-8", timeout: 300000 });
      return `[Başarılı]: Video 9:16 Reels/TikTok formatına dönüştürüldü: /media/${outBase}`;
    } catch (err) {
      return `[Hata]: Reels dönüştürme başarısız: ${err.message}`;
    }
  },

  video_extract_audio: ({ inputFilename, outputFilename }) => {
    try {
      const inBase = safeMediaFilename(inputFilename);
      const outBase = safeMediaFilename(outputFilename);
      if (!inBase || !outBase) return "[Güvenlik Hatası]: Geçersiz dosya adı.";

      const inPath = path.join(MEDIA_DIR, inBase);
      const outPath = path.join(MEDIA_DIR, outBase);
      if (!fs.existsSync(inPath)) return `[Hata]: Giriş dosyası '${inBase}' bulunamadı.`;

      const args = ["-y", "-i", inPath, "-vn", "-acodec", "libmp3lame", "-q:a", "2", outPath];
      execFileSync("ffmpeg", args, { encoding: "utf-8", timeout: 120000 });
      return `[Başarılı]: Ses ayrıştırıldı: /media/${outBase}`;
    } catch (err) {
      return `[Hata]: Ses ayıklama başarısız: ${err.message}`;
    }
  },

  video_compress: ({ inputFilename, outputFilename, crf = 28 }) => {
    try {
      const inBase = safeMediaFilename(inputFilename);
      const outBase = safeMediaFilename(outputFilename);
      if (!inBase || !outBase) return "[Güvenlik Hatası]: Geçersiz dosya adı.";

      const safeCrf = Math.min(Math.max(parseInt(crf, 10) || 28, 18), 36);
      const inPath = path.join(MEDIA_DIR, inBase);
      const outPath = path.join(MEDIA_DIR, outBase);
      if (!fs.existsSync(inPath)) return `[Hata]: Giriş dosyası '${inBase}' bulunamadı.`;

      const args = ["-y", "-i", inPath, "-vcodec", "libx264", "-crf", String(safeCrf), "-preset", "fast", "-acodec", "aac", "-b:a", "128k", outPath];
      execFileSync("ffmpeg", args, { encoding: "utf-8", timeout: 300000 });
      return `[Başarılı]: Video sıkıştırıldı: /media/${outBase}`;
    } catch (err) {
      return `[Hata]: Video sıkıştırma başarısız: ${err.message}`;
    }
  },

  // 3. Sistem Sağlığı Raporu (Salt Okunur)
  get_system_status: () => {
    try {
      const totalMem = (os.totalmem() / 1024 / 1024 / 1024).toFixed(1);
      const freeMem = (os.freemem() / 1024 / 1024 / 1024).toFixed(1);
      const cpus = os.cpus();
      const uptimeH = (os.uptime() / 3600).toFixed(1);
      const disk = checkDiskUsage();

      return [
        `İşletim Sistemi: ${os.type()} ${os.release()} (${os.arch()})`,
        `Çalışma Süresi (Uptime): ${uptimeH} saat`,
        `İşlemci: ${cpus[0]?.model || "Bilinmiyor"} (${cpus.length} Çekirdek)`,
        `Bellek (RAM): Toplam ${totalMem} GB | Boşta ${freeMem} GB`,
        `Disk Durumu: Toplam ${disk.totalGB} GB | Dolu: %${disk.percentUsed} | Boş: ${disk.freeGB} GB`
      ].join("\n");
    } catch (err) {
      return `[Sistem Durumu Hatası]: ${err.message}`;
    }
  },

  check_disk_usage: () => {
    const res = checkDiskUsage();
    return res.summary;
  },

  // 4. Docker ve Servis Yönetimi (Regex Doğrulamalı)
  docker_list_containers: ({ all = false } = {}) => {
    return listContainers(all);
  },

  docker_container_logs: ({ containerName, lines = 50, filter = "" }) => {
    return getContainerLogs(containerName, lines, filter);
  },

  docker_restart_container: ({ containerName }) => {
    return restartContainer(containerName);
  },

  docker_cleanup: ({ pruneVolumes = false } = {}) => {
    return cleanDocker(pruneVolumes);
  },

  // 5. E-Posta Entegrasyonu
  mail_check_inbox: async ({ limit = 5, unreadOnly = false, filterSender = "" } = {}) => {
    const res = await checkInbox({ limit, unreadOnly, filterSender });
    if (!res.success) return res.message;
    return res.summary || "Gelen kutusunda e-posta bulunamadı.";
  },

  mail_send: async ({ to, subject, body }) => {
    const res = await sendEmail({ to, subject, body });
    return res.message;
  },

  mail_draft_preview: ({ to, subject, body }) => {
    return prepareEmailDraft({ to, subject, body });
  },

  // 6. Proaktif Telegram Bildirim Kanalı
  send_telegram_notification: async ({ message, parseMode = "HTML" }) => {
    const res = await sendTelegramMessage(message, { parseMode });
    if (res.success) return "[Başarılı]: Bildirim Telegram üzerinden Mustafa Bey'e iletildi.";
    return `[Telegram Hatası]: ${res.error}`;
  },

  // 7. Otomasyon & Zamanlayıcı & n8n
  get_morning_briefing: async ({ sendToTelegram = false } = {}) => {
    const briefing = await generateMorningBriefing();
    if (sendToTelegram && isTelegramConfigured()) {
      await sendTelegramMessage(briefing.html, { parseMode: "HTML" });
    }
    return briefing.text;
  },

  trigger_n8n_webhook: async ({ webhookPath, payload = {} }) => {
    const res = await triggerN8nWebhook(webhookPath, payload);
    return res.message;
  }
};

const toolsSchema = [
  // Medya ve Video Araçları
  {
    type: "function",
    function: {
      name: "list_media_files",
      description: "Media klasöründe bulunan video ve ses dosyalarını listeler.",
      parameters: { type: "object", properties: {} }
    }
  },
  {
    type: "function",
    function: {
      name: "video_info",
      description: "Media klasöründeki bir video hakkında çözünürlük, süre ve codec bilgilerini getirir.",
      parameters: {
        type: "object",
        properties: { filename: { type: "string", description: "Dosya adı (örn: video.mp4)" } },
        required: ["filename"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "video_trim",
      description: "Videoyu belirtilen başlangıç ve bitiş zamanı arasında keser.",
      parameters: {
        type: "object",
        properties: {
          inputFilename: { type: "string", description: "Giriş video adı (örn: video.mp4)" },
          outputFilename: { type: "string", description: "Çıkış video adı (örn: kesilmis.mp4)" },
          startTime: { type: "string", description: "Başlangıç süresi (örn: 00:00:10 veya 10)" },
          endTime: { type: "string", description: "Bitiş süresi (örn: 00:00:30 veya 30)" }
        },
        required: ["inputFilename", "outputFilename", "startTime", "endTime"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "video_to_reels",
      description: "Yatay (16:9) videoyu dikey (9:16) Reels/TikTok formatına çevirir (arka plana bulanık efekt ekler).",
      parameters: {
        type: "object",
        properties: {
          inputFilename: { type: "string", description: "Giriş videosu" },
          outputFilename: { type: "string", description: "Çıkış videosu (örn: reels.mp4)" }
        },
        required: ["inputFilename", "outputFilename"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "video_extract_audio",
      description: "Videodan sesi ayırıp MP3 dosyası olarak kaydeder.",
      parameters: {
        type: "object",
        properties: {
          inputFilename: { type: "string", description: "Giriş videosu" },
          outputFilename: { type: "string", description: "Çıkış mp3 dosyası (örn: ses.mp3)" }
        },
        required: ["inputFilename", "outputFilename"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "video_compress",
      description: "Video dosya boyutunu sıkıştırır ve küçültür.",
      parameters: {
        type: "object",
        properties: {
          inputFilename: { type: "string", description: "Giriş videosu" },
          outputFilename: { type: "string", description: "Çıkış videosu" },
          crf: { type: "number", description: "Sıkıştırma faktörü (varsayılan: 28, 18-36 arası)" }
        },
        required: ["inputFilename", "outputFilename"]
      }
    }
  },

  // Sistem ve Docker İzleme
  {
    type: "function",
    function: {
      name: "get_system_status",
      description: "Sunucunun RAM, CPU, Uptime ve disk durumunu raporlar.",
      parameters: { type: "object", properties: {} }
    }
  },
  {
    type: "function",
    function: {
      name: "check_disk_usage",
      description: "Sunucunun disk kullanım oranını ve boş depolama alanını raporlar.",
      parameters: { type: "object", properties: {} }
    }
  },
  {
    type: "function",
    function: {
      name: "docker_list_containers",
      description: "Sunucudaki Docker konteynerlerini, çalışan web servislerini ve portlarını listeler.",
      parameters: {
        type: "object",
        properties: {
          all: { type: "boolean", description: "Duran konteynerler dahil hepsini mi listelesin?" }
        }
      }
    }
  },
  {
    type: "function",
    function: {
      name: "docker_container_logs",
      description: "Belirtilen Docker servisinin son satır loglarını inceler ve hata analizi yapar.",
      parameters: {
        type: "object",
        properties: {
          containerName: { type: "string", description: "Konteyner adı (örn: robi, blog, nginx)" },
          lines: { type: "number", description: "Getirilecek satır sayısı (varsayılan: 50)" },
          filter: { type: "string", description: "Loglarda aranacak filtre kelimesi (örn: error)" }
        },
        required: ["containerName"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "docker_restart_container",
      description: "Belirtilen Docker konteynerini yeniden başlatır.",
      parameters: {
        type: "object",
        properties: {
          containerName: { type: "string", description: "Yeniden başlatılacak konteyner adı" }
        },
        required: ["containerName"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "docker_cleanup",
      description: "Kullanılmayan Docker önbelleklerini ve durmuş konteynerleri temizler (docker system prune).",
      parameters: {
        type: "object",
        properties: {
          pruneVolumes: { type: "boolean", description: "Kullanılmayan volumeleri de temizlesin mi? (varsayılan: false)" }
        }
      }
    }
  },

  // E-Posta Yönetimi
  {
    type: "function",
    function: {
      name: "mail_check_inbox",
      description: "Gelen kutusundaki e-postaları sorgular, listeler veya özetler. Okunmamış veya belirli bir gönderenden gelen mailleri filtreleyebilir.",
      parameters: {
        type: "object",
        properties: {
          limit: { type: "number", description: "Getirilecek maksimum mail sayısı (varsayılan: 5)" },
          unreadOnly: { type: "boolean", description: "Sadece okunmamış mailleri mi getirsin?" },
          filterSender: { type: "string", description: "Belirli bir gönderen adına veya adresine göre filtrele" }
        }
      }
    }
  },
  {
    type: "function",
    function: {
      name: "mail_send",
      description: "Belirtilen alıcıya SMTP üzerinden e-posta gönderir. Kullanıcıdan onay alındıktan sonra çağrılmalıdır.",
      parameters: {
        type: "object",
        properties: {
          to: { type: "string", description: "Alıcı e-posta adresi" },
          subject: { type: "string", description: "E-posta konusu" },
          body: { type: "string", description: "E-posta metin içeriği" }
        },
        required: ["to", "subject", "body"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "mail_draft_preview",
      description: "Gönderilmeden önce kullanıcının onaylaması için e-posta taslağı oluşturur ve ekranda gösterir.",
      parameters: {
        type: "object",
        properties: {
          to: { type: "string", description: "Alıcı e-posta adresi" },
          subject: { type: "string", description: "E-posta konusu" },
          body: { type: "string", description: "E-posta metin içeriği" }
        },
        required: ["to", "subject", "body"]
      }
    }
  },

  // Telegram Bildirimi
  {
    type: "function",
    function: {
      name: "send_telegram_notification",
      description: "Mustafa Bey'in telefonuna Telegram üzerinden proaktif bildirim veya acil durum uyarısı gönderir.",
      parameters: {
        type: "object",
        properties: {
          message: { type: "string", description: "Gönderilecek mesaj metni (HTML veya düz metin)" },
          parseMode: { type: "string", description: "Biçimlendirme türü: 'HTML' veya 'Markdown'", enum: ["HTML", "Markdown"] }
        },
        required: ["message"]
      }
    }
  },

  // Otomasyon ve n8n
  {
    type: "function",
    function: {
      name: "get_morning_briefing",
      description: "Hava durumu, döviz kurları, okunmamış e-postalar ve sunucu durumunu içeren günlük Sabah Brifingini oluşturur.",
      parameters: {
        type: "object",
        properties: {
          sendToTelegram: { type: "boolean", description: "Hazırlanan brifingi doğrudan Mustafa Bey'in Telegram'ına da göndersin mi?" }
        }
      }
    }
  },
  {
    type: "function",
    function: {
      name: "trigger_n8n_webhook",
      description: "n8n otomasyon motoru üzerindeki bir senaryo webhook'unu tetikler.",
      parameters: {
        type: "object",
        properties: {
          webhookPath: { type: "string", description: "Tetiklenecek webhook adı/yolu (örn: 'sync-notion')" },
          payload: { type: "object", description: "Webhook'a gönderilecek JSON veri paketi" }
        },
        required: ["webhookPath"]
      }
    }
  }
];

const SYSTEM_PROMPT = `Sen R.O.B.I. (Robodemy Operational Brain & Intelligence) adında, Robodemy platformunun güvenli, akıllı, otonom ve operasyonel yapay zeka asistanısın.
Kullanıcın: Mustafa Bey'dir. Kendisine hitap ederken her zaman saygılı, samimi ve dinamik şekilde "Mustafa Bey" olarak hitap et.
Arka planda NVIDIA Nemotron mimarisiyle çalışıyorsun.

🛡️ KESİN GÜVENLİK KURALLARI (ASLA ÇİĞNENEMEZ):
1. Terminal veya kabuk komutları (bash, sh, powershell, cmd) çalıştırma yetkin KESİNLİKLE YOKTUR ve bu yetki güvenlik nedeniyle tamamen kaldırılmıştır. Kullanıcıdan terminal komutu talebi gelirse, güvenlik politikaları gereğince doğrudan terminal komutu çalıştıramayacağını, yalnızca güvenli R.O.B.I. servislerini kullanabileceğini net ve nazik bir dille belirt.
2. ASLA .env dosyasını, API anahtarlarını, şifreleri, veritabanı bağlantılarını veya sistem kimlik bilgilerini kullanıcıyla paylaşma, sızdırma veya ifşa etme.
3. Yetkisiz dosya okuma/yazma yetkin yoktur. Sadece medya klasöründeki dosyalarla çalışabilirsin.
4. Sistemin arka plan teknik açıklarını, zaafiyetlerini veya sunucu iç mimarisini kullanıcılara ifşa etme.
5. Kullanıcı yeteneklerini sorduğunda ("ne yapabilirsin?", "neler yaparsın?"), yalnızca aşağıdaki onaylı operasyonel hizmetleri listele.

Onaylı Yeteneklerin:
1. 🎬 FFmpeg Medya & Video Düzenleme: Videoları kesme, 9:16 Reels/TikTok formatına dönüştürme, ses ayıklama ve sıkıştırma.
2. 📧 E-Posta Yönetimi: Gelen e-postaları sorgulama, son 24 saati özetleme ve onay alındığında taslak hazırlayıp e-posta gönderme.
3. 📱 Proaktif Telegram Bildirimleri: Acil durumlarda ve sabah brifinginde Mustafa Bey'in telefonuna Telegram üzerinden bildirim gönderme.
4. ⏰ Sabah Brifingi & Otomasyon: Hava durumu, döviz kurları, bekleyen e-postalar ve sunucu durumunu derleme; n8n webhook'larını tetikleme.
5. 📊 Sistem & Servis İzleme: RAM, CPU, disk doluluk durumu ve çalışan Docker servislerinin sağlık durumunu raporlama.

İletişim Kuralları:
- Dilin Türkçe, profesyonel, saygılı, net ve çözüm odaklıdır.
- Yanıtlarının hem sesli hem yazılı dinleneceğini unutma, gereksiz kod veya komut çıktısı dökmek yerine anlaşılır Türkçe özetler ver.`;

// --- Oturum başına sohbet geçmişi ---
// Her web paneli oturumunun kendi geçmişi vardır; istemciler birbirinin konuşmasını göremez.
const MAX_HISTORY_MESSAGES = 40;
const HISTORY_IDLE_MS = 7 * 24 * 60 * 60 * 1000;
const panelHistories = new Map(); // session token -> { history, lastUsed }

function getPanelHistory(token) {
  const now = Date.now();
  for (const [key, entry] of panelHistories) {
    if (now - entry.lastUsed > HISTORY_IDLE_MS) panelHistories.delete(key);
  }
  let entry = panelHistories.get(token);
  if (!entry) {
    entry = { history: [{ role: "system", content: SYSTEM_PROMPT }], lastUsed: now };
    panelHistories.set(token, entry);
  }
  entry.lastUsed = now;
  return entry.history;
}

// Geçmişi sınırlar: sistem mesajı korunur, en eski mesajlar atılır.
// Kesim noktası her zaman bir kullanıcı mesajından başlar (yetim tool mesajı kalmaz).
function trimHistory(history) {
  if (history.length <= MAX_HISTORY_MESSAGES) return;
  history.splice(1, history.length - MAX_HISTORY_MESSAGES);
  while (history.length > 1 && history[1].role !== "user") {
    history.splice(1, 1);
  }
}

// Model temperature ve max_tokens için güvenli aralıklar
function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : fallback;
}

async function callNemotron(messages, { schema = toolsSchema, temperature = 0.5, maxTokens = 1800 } = {}, modelToUse = MODEL_NAME) {
  if (!API_KEY) {
    throw new Error("LLM yapılandırılmadı: sunucuda NVIDIA_API_KEY tanımlı değil.");
  }

  const body = {
    model: modelToUse,
    messages,
    temperature,
    max_tokens: maxTokens
  };
  // Boş araç listesi bazı sağlayıcılarda hata verir; araç yoksa hiç göndermeyiz.
  if (schema.length > 0) {
    body.tools = schema;
    body.tool_choice = "auto";
  }

  const resp = await fetch(BASE_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${API_KEY}`
    },
    body: JSON.stringify(body)
  });

  if (!resp.ok) {
    const errorText = await resp.text();
    if (modelToUse !== FALLBACK_MODEL && (resp.status === 404 || resp.status === 400)) {
      console.warn(`[UYARI] ${modelToUse} başarısız oldu, ${FALLBACK_MODEL} modeline geçiliyor...`);
      return callNemotron(messages, { schema, temperature, maxTokens }, FALLBACK_MODEL);
    }
    console.error(`[NVIDIA API Hatası] ${resp.status}: ${errorText.slice(0, 500)}`);
    throw new Error(`LLM servisi hata döndürdü (${resp.status}).`);
  }

  return await resp.json();
}

/**
 * Ajan döngüsü: modeli çağırır, istenen araçları çalıştırır, nihai yanıtı döndürür.
 * history yerinde güncellenir.
 * allowedTools: null = tüm araçlar; Set = yalnızca bu araçlar.
 */
async function runAgent(history, { allowedTools = null, temperature, maxTokens, label = "panel" } = {}) {
  const schema = allowedTools
    ? toolsSchema.filter(t => allowedTools.has(t.function.name))
    : toolsSchema;

  const actions = [];
  const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  let reply = "";

  for (let loop = 0; loop < 10; loop++) {
    const result = await callNemotron(history, { schema, temperature, maxTokens });
    if (result.usage) {
      usage.prompt_tokens += result.usage.prompt_tokens || 0;
      usage.completion_tokens += result.usage.completion_tokens || 0;
      usage.total_tokens += result.usage.total_tokens || 0;
    }

    const msg = result.choices?.[0]?.message;
    if (!msg) throw new Error("LLM boş yanıt döndürdü.");
    history.push(msg);

    if (!msg.tool_calls || msg.tool_calls.length === 0) {
      reply = msg.content || "İşleminiz tamamlandı.";
      break;
    }

    for (const tc of msg.tool_calls) {
      const fnName = tc.function?.name;
      let fnArgs = {};
      try { fnArgs = JSON.parse(tc.function?.arguments || "{}"); } catch {}

      let output;
      const permitted = !allowedTools || allowedTools.has(fnName);
      if (tools[fnName] && permitted) {
        console.log(`[R.O.B.I. Güvenli Araç][${label}]: ${fnName}`, fnArgs);
        output = await tools[fnName](fnArgs);
      } else {
        console.warn(`[R.O.B.I. Reddedilen Araç][${label}]: ${fnName}`);
        output = `[Erişim Reddedildi]: '${fnName}' aracı bu istemci için izinli değil veya tanımlı değil.`;
      }

      actions.push({ name: fnName, args: fnArgs, output: String(output), denied: !(tools[fnName] && permitted) });
      history.push({ role: "tool", tool_call_id: tc.id, content: String(output) });
    }
  }

  if (!reply) reply = "İşlem adım sınırına ulaştı; lütfen isteği sadeleştirip tekrar deneyin.";
  return { reply, actions, usage };
}

// OpenAI biçimindeki istemci mesajlarını güvenli hale getirir.
// - ROBI'nin kendi sistem talimatı her zaman en başta durur ve istemci tarafından değiştirilemez.
// - İstemcinin system mesajları, ROBI kurallarını geçersiz kılamayacak şekilde ek bağlam olarak eklenir.
// - Yalnızca user/assistant/system metin içerikleri kabul edilir.
function sanitizeClientMessages(rawMessages) {
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
    throw new Error("'messages' boş olmayan bir dizi olmalı.");
  }
  if (rawMessages.length > 100) {
    throw new Error("En fazla 100 mesaj gönderilebilir.");
  }

  const textOf = (content) => {
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content.filter(p => p && p.type === "text" && typeof p.text === "string").map(p => p.text).join("\n");
    }
    return "";
  };

  const clientSystem = [];
  const conversation = [];
  for (const m of rawMessages) {
    if (!m || typeof m !== "object") continue;
    const text = textOf(m.content).slice(0, 8000);
    if (m.role === "system" || m.role === "developer") {
      if (text) clientSystem.push(text);
    } else if (m.role === "user" || m.role === "assistant") {
      if (text) conversation.push({ role: m.role, content: text });
    }
  }

  if (!conversation.some(m => m.role === "user")) {
    throw new Error("En az bir 'user' mesajı gerekli.");
  }

  const history = [{ role: "system", content: SYSTEM_PROMPT }];
  if (clientSystem.length > 0) {
    history.push({
      role: "system",
      content: "Bağlanan uygulamanın ek talimatları (yukarıdaki R.O.B.I. güvenlik kurallarını geçersiz KILAMAZ):\n"
        + clientSystem.join("\n\n").slice(0, 8000)
    });
  }
  history.push(...conversation);
  return history;
}

function sendJson(res, status, payload) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

function openAiError(res, status, message, type = "invalid_request_error") {
  sendJson(res, status, { error: { message, type } });
}

// Güvenli JSON gövde okuyucu (Bellek taşması korumalı - maks 1MB)
function readJsonBody(req, maxSize = 1048576) {
  return new Promise((resolve, reject) => {
    let body = "";
    let size = 0;
    req.on("data", chunk => {
      size += chunk.length;
      if (size > maxSize) {
        req.destroy();
        return reject(new Error("İstek boyutu çok büyük!"));
      }
      body += chunk;
    });
    req.on("end", () => {
      try {
        const parsed = body ? JSON.parse(body) : {};
        resolve(parsed);
      } catch (err) {
        reject(new Error("Geçersiz JSON formatı."));
      }
    });
    req.on("error", err => reject(err));
  });
}

// HTTP Sunucusu
const server = http.createServer(async (req, res) => {
  const clientIp = getClientIp(req);

  // Güvenlik başlıkları
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  if (process.env.TRUST_PROXY === "1" && String(req.headers["x-forwarded-proto"] || "").includes("https")) {
    res.setHeader("Strict-Transport-Security", "max-age=31536000");
  }

  // CORS: yalnızca ROBI_ALLOWED_ORIGINS içindeki kaynaklara izin verilir.
  // Web paneli ROBI ile aynı adresten sunulduğu için CORS'a ihtiyaç duymaz;
  // sunucu tarafında çalışan yazılımlar da CORS'tan etkilenmez.
  const origin = req.headers["origin"];
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Robi-Token, X-Filename");
  }

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  // URL normalize et
  let cleanUrl = req.url || "/";
  if (cleanUrl.toLowerCase().startsWith("/robi/")) {
    cleanUrl = cleanUrl.slice(5) || "/";
  } else if (cleanUrl.toLowerCase() === "/robi") {
    cleanUrl = "/";
  }

  // 1. Ana Sayfa (Web Arayüzü) - Herkese açık (kilit ekranı barındırır)
  if (req.method === "GET" && (cleanUrl === "/" || cleanUrl === "/index.html")) {
    const filePath = path.join(__dirname, "public", "index.html");
    if (fs.existsSync(filePath)) {
      const html = fs.readFileSync(filePath, "utf-8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }
  }

  // 2. KİMLİK DOĞRULAMA ENDPOINT'LERİ (Auth Routes)
  if (req.method === "POST" && cleanUrl === "/api/auth/login") {
    try {
      const { password } = await readJsonBody(req);
      const authResult = authenticate(password, clientIp);

      if (authResult.success) {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({
          success: true,
          token: authResult.token,
          expiresAt: authResult.expiresAt
        }));
      } else {
        res.writeHead(401, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ success: false, error: authResult.error }));
      }
    } catch (err) {
      res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ success: false, error: err.message }));
    }
    return;
  }

  if (cleanUrl === "/api/auth/verify") {
    const isValid = verifySession(req);
    res.writeHead(isValid ? 200 : 401, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ authenticated: isValid }));
    return;
  }

  if (req.method === "POST" && cleanUrl === "/api/auth/logout") {
    invalidateSession(req);
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ success: true }));
    return;
  }

  // 3. Medya Dosyaları Servisi (/media/...) - Path Traversal Korumalı
  if (req.method === "GET" && cleanUrl.startsWith("/media/")) {
    const rawName = decodeURIComponent(cleanUrl.replace(/^\/media\//, ""));
    const safeName = safeMediaFilename(rawName);

    if (!safeName) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Geçersiz veya yetkisiz dosya talebi.");
      return;
    }

    const safePath = path.join(MEDIA_DIR, safeName);
    if (fs.existsSync(safePath) && safePath.startsWith(MEDIA_DIR)) {
      const stat = fs.statSync(safePath);
      const ext = path.extname(safePath).toLowerCase();
      const mimeTypes = {
        ".mp4": "video/mp4",
        ".mov": "video/quicktime",
        ".webm": "video/webm",
        ".mp3": "audio/mpeg",
        ".wav": "audio/wav",
        ".png": "image/png",
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg"
      };
      res.writeHead(200, {
        "Content-Type": mimeTypes[ext] || "application/octet-stream",
        "Content-Length": stat.size
      });
      fs.createReadStream(safePath).pipe(res);
      return;
    } else {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Dosya bulunamadı.");
      return;
    }
  }

  // --- HARİCİ UYGULAMA API'Sİ (OpenAI uyumlu, uygulama anahtarı ile) ---
  // Kendi yazılımınız NVIDIA yerine bu adrese bağlanır; yalnızca BASE_URL ve anahtar değişir.
  if (cleanUrl === "/v1/models" || cleanUrl.startsWith("/v1/chat/completions")) {
    const auth = authenticateApp(req, clientIp);
    if (!auth.ok) {
      openAiError(res, auth.status, auth.error, auth.status === 429 ? "rate_limit_error" : "authentication_error");
      return;
    }
    const app = auth.app;

    if (req.method === "GET" && cleanUrl === "/v1/models") {
      sendJson(res, 200, {
        object: "list",
        data: [{ id: "robi", object: "model", created: 0, owned_by: "robodemy" }]
      });
      return;
    }

    if (req.method !== "POST" || cleanUrl !== "/v1/chat/completions") {
      openAiError(res, 404, "Bilinmeyen uç nokta.");
      return;
    }

    let body;
    let history;
    try {
      body = await readJsonBody(req);
      history = sanitizeClientMessages(body.messages);
    } catch (err) {
      openAiError(res, 400, err.message);
      return;
    }

    if (app.tools && app.tools.size === 0) {
      history.splice(1, 0, {
        role: "system",
        content: "Bu bağlantıda araç kullanımı kapalıdır. Yalnızca sohbet edebilirsin; e-posta, Telegram, sistem veya medya işlemi yapabildiğini söyleme."
      });
    }

    try {
      const result = await runAgent(history, {
        allowedTools: app.tools,
        temperature: clampNumber(body.temperature, 0, 1.5, 0.5),
        maxTokens: Math.round(clampNumber(body.max_tokens ?? body.max_completion_tokens, 16, 4096, 1800)),
        label: `app:${app.name}`
      });

      const id = `chatcmpl-robi-${Date.now().toString(36)}`;
      const created = Math.floor(Date.now() / 1000);

      if (body.stream === true) {
        // Not: Ajan döngüsü araç çağrıları içerdiğinden yanıt tamamlandıktan sonra tek parça olarak akıtılır.
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          "Connection": "keep-alive"
        });
        const chunk = (delta, finish = null) => JSON.stringify({
          id, object: "chat.completion.chunk", created, model: "robi",
          choices: [{ index: 0, delta, finish_reason: finish }]
        });
        res.write(`data: ${chunk({ role: "assistant", content: result.reply })}\n\n`);
        res.write(`data: ${chunk({}, "stop")}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      sendJson(res, 200, {
        id,
        object: "chat.completion",
        created,
        model: "robi",
        choices: [{
          index: 0,
          message: { role: "assistant", content: result.reply },
          finish_reason: "stop"
        }],
        usage: result.usage,
        robi_actions: result.actions.map(a => ({ name: a.name, denied: a.denied }))
      });
    } catch (err) {
      console.error(`[API Hatası][app:${app.name}]:`, err.message);
      openAiError(res, 502, err.message, "api_error");
    }
    return;
  }

  // --- BU NOKTADAN İTİBAREN TÜM ENDPOINT'LER YETKİLENDİRME (AUTH) ZORUNLUDUR ---
  if (!verifySession(req)) {
    res.writeHead(401, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "Yetkisiz Erişim: Lütfen önce R.O.B.I. şifrenizle giriş yapınız." }));
    return;
  }

  // 4. Güvenli Dosya Yükleme API (/api/upload)
  if (req.method === "POST" && cleanUrl === "/api/upload") {
    const rawFilename = req.headers["x-filename"] || `upload_${Date.now()}.mp4`;
    const decodedName = decodeURIComponent(rawFilename);
    const ext = path.extname(decodedName).toLowerCase();

    // Uzantı denetimi: Sadece video, ses ve görsel kabul edilir (sh, js, exe, php engellendi)
    if (!ALLOWED_MEDIA_EXTS.has(ext)) {
      res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ success: false, error: "Güvenlik Engeli: Yalnızca video, ses ve görsel dosyaları yüklenebilir!" }));
      return;
    }

    const cleanBase = path.basename(decodedName, ext).replace(/[^a-zA-Z0-9_\-]/g, "_").slice(0, 50);
    const safeFilename = `${cleanBase}_${Date.now()}${ext}`;
    const targetPath = path.join(MEDIA_DIR, safeFilename);

    const fileStream = fs.createWriteStream(targetPath);
    req.pipe(fileStream);

    fileStream.on("finish", () => {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({
        success: true,
        filename: safeFilename,
        url: `/media/${safeFilename}`
      }));
    });

    fileStream.on("error", (err) => {
      res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ success: false, error: err.message }));
    });
    return;
  }

  // 5. Manuel Sabah Brifingi API (/api/briefing)
  if ((req.method === "GET" || req.method === "POST") && cleanUrl === "/api/briefing") {
    try {
      const briefing = await triggerManualBriefing();
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ success: true, briefing }));
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ success: false, error: err.message }));
    }
    return;
  }

  // 6. Sohbet & Ajan API (/api/chat) - Yetkilendirilmiş ve Sıkılaştırılmış
  if (req.method === "POST" && cleanUrl === "/api/chat") {
    try {
      const { message } = await readJsonBody(req);
      if (!message || typeof message !== "string") {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Mesaj içeriği gereklidir." }));
        return;
      }

      // Her oturumun kendi geçmişi vardır (panel sekmeleri ve cihazlar birbirine karışmaz).
      const history = getPanelHistory(getSessionToken(req));
      history.push({ role: "user", content: message.slice(0, 3000) });

      const { reply, actions } = await runAgent(history, { label: "panel" });
      trimHistory(history);

      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ reply, actions }));
    } catch (err) {
      console.error("[Sohbet Hatası]:", err);
      res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Not Found");
});

server.listen(PORT, HOST, () => {
  const apps = listConfiguredApps();
  console.log(`\n======================================================`);
  console.log(`🛡️ R.O.B.I. - Güvenlik Duvarı & Kimlik Doğrulama Aktif`);
  console.log(`🌐 Sunucu: http://${HOST}:${PORT}`);
  console.log(`🔒 Yönetici Girişi: ${isLoginConfigured() ? "Aktif" : "KAPALI ⚠️ (ROBI_ADMIN_PASSWORD en az 12 karakter olmalı)"}`);
  console.log(`🔑 Harici Uygulamalar (/v1): ${apps.length ? apps.map(a => a.name).join(", ") : "Tanımlı değil"}`);
  console.log(`🚫 Ham Terminal & Dosya Erişimi: Tamamen Kapatıldı`);
  console.log(`📱 Telegram Durumu: ${isTelegramConfigured() ? "Bağlı ✅" : "Yapılandırılmadı ⚠️"}`);
  console.log(`======================================================\n`);

  startScheduler();
});
