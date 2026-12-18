// Yeni bir uygulama anahtarı üretir ve .env'e eklenecek satırı yazdırır.
// Kullanım: node scripts/new-app-key.mjs <uygulama_adi> [arac1,arac2]
import { generateAppKey } from "../lib/apps.mjs";

const [name, tools = ""] = process.argv.slice(2);
if (!name || !/^[a-zA-Z0-9_\-]{1,40}$/.test(name)) {
  console.error("Kullanım: node scripts/new-app-key.mjs <uygulama_adi> [arac1,arac2]");
  console.error("Uygulama adı yalnızca harf, rakam, _ ve - içerebilir.");
  process.exit(1);
}

const key = generateAppKey();
console.log("\n.env içindeki ROBI_APPS değerine ekleyin (birden fazla uygulama ';' ile ayrılır):\n");
console.log(`${name}|${key}|${tools}`);
console.log("\nYazılımınızda kullanılacak ayarlar:");
console.log("  BASE_URL = https://<robi-adresi>/v1/chat/completions");
console.log(`  API_KEY  = ${key}`);
console.log("  MODEL    = robi\n");
console.log("Anahtarı koda veya repoya yazmayın. Sızarsa satırı ROBI_APPS'ten silip yeni anahtar üretin.\n");
