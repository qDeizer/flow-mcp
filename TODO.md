# Yapılacaklar

Henüz yapılmamış, sonraya bırakılmış işler. Bir maddeyi üstlenen ajan `AGENTS.md`'deki katkı akışını izler (dal, test, sürüm, CHANGELOG, PR).

## Chrome kapalıyken otomatik başlatma (öncelikli)

Şu an Chrome kapalıysa bütün araçlar `EXTENSION_NOT_CONNECTED` döner ve orada kalır.

Plan:
- `src/server.js`: hub modunda eklenti soketi yoksa (`ext()` / `flowCall` / `pageOp` / `ensureFlowPage` içindeki `EXTENSION_NOT_CONNECTED` yolu) Chrome'u pencere açmadan başlat:
  - macOS: `open -g -a "Google Chrome" --args --no-startup-window`
  - Windows: `start "" chrome --no-startup-window` (ya da kayıt defterindeki yol)
  - Linux: `google-chrome --no-startup-window &`
- Eklentinin bağlanmasını en çok ~30 sn bekle, sonra isteği tekrarla. Bağlanmazsa mevcut hatayı, "Chrome açıldı ama eklenti bağlanmadı" notuyla döndür.
- Normal profil kullanılır: Google oturumu ve eklenti hazır, iş simge durumundaki çalışma penceresinde yürür. Kullanıcı sonra Chrome'u açarsa aynı süreci kullanır, çakışma olmaz.
- Kapatma anahtarı: `FLOW_MCP_AUTOLAUNCH=0`; tarayıcı yolu için `FLOW_MCP_CHROME`.
- `flow_doctor`: "extension" kontrolünün `fix` metnine otomatik başlatmanın sonucunu ekle.
- Belgeler: README, `docs/INSTALL.md` (ortam değişkenleri), `docs/REPAIR.md` (1-hub-ve-eklenti).
- Test: Chrome'dan tamamen çık (Cmd+Q), bir araç çağır, Chrome'un arka planda açılıp işin bittiğini doğrula.

## Headless Chrome (deneysel, araştırma)

Tamamen görünmez çalışma. Denemeden önce bilinen engeller:
- Profil kilidi: normal profil iki süreçle aynı anda kullanılamaz; ayrı profil (`--user-data-dir=~/.flow-mcp/chrome`) gerekir.
- O profilde bir kez görünür modda Google girişi ve eklenti kurulumu gerekir; Google otomasyonla açılan tarayıcıda girişi sık reddeder.
- Google Chrome 137'den beri `--load-extension` bayrağının kaldırıldığı düşünülüyor (doğrulanmadı); doğruysa eklenti profile önceden kurulu olmalı ya da Chrome for Testing / Chromium kullanılmalı.
- Flow sayfasındaki reCAPTCHA Enterprise headless'ı bot sayıp üretimleri reddedebilir.

Yapılacak: önce küçük bir deneme (ayrı profil + `--headless=new` + kurulu eklenti) ile tek bir görsel üretimi; sonuç olumluysa `FLOW_MCP_HEADLESS=1` seçeneği olarak ekle.
