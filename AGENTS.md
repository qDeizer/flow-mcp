# AGENTS.md: flow-mcp için ajan rehberi

Bu depo, Google Flow'u (flow.google.com) AI ajanlarına MCP olarak açar. Bütün işler kullanıcının kendi Chrome oturumuyla ve Flow aboneliğiyle, DOM'a dokunmadan yapılır. İnsanlar için kurulum: [docs/INSTALL.md](docs/INSTALL.md). Bir şey bozulursa: [docs/REPAIR.md](docs/REPAIR.md).

## MCP'yi kullanan ajan için

- **Sunucu talimatı.** MCP bağlanınca kısa bir talimat da gelir. Ayrıntısı bu dosyada.
- **Çıktılar.** Dosyaya yazılır, yolu döner; base64 sohbete gelmez. Referans olarak `mediaId` ya da yerel dosya yolu verilebilir. Projede zaten olan bir görseli yeniden yükleme, `mediaId`'sini ver.
- **Sayfa açma.** MCP yalnızca tek bir `https://flow.google.com/` çalışma sekmesi kullanır (simge durumundaki ayrı pencere). `/project/.../tool/...` adresine hiç gitmez, senin sekmelerine dokunmaz; `flow_open` genelde gerekmez.
- **Proje ve paralellik.** `flow_projects`: `list`, `create`, `open`, `current`, `tools`. Tüm üretim, yükleme, indirme, koleksiyon, kütüphane ve ajan araçları isteğe bağlı `project_id` alır; farklı projelerde paralel istekler sekme yönlendirmeden aynı anda çalışabilir. `project_id` verilmezse seçili proje (`flow_projects open`) kullanılır.
- **Hesap ve kredi.** `flow_account`: `info`, `accounts`, `switch`, `add`.
  - Kredi harcayan işten önce gerekirse `info` ile krediye bak. Video üretimi ve video yükseltme kredi harcar.
  - Hesap değiştirmek kullanıcının kararıdır, kendiliğinden yapma.
  - `add` yalnız hesap seçiciyi açar. Şifreyi kullanıcı girer, sen girmezsin.
- **Hatalar.** `Hata [kategori · KOD] mesaj` ve JSON `{code, category, message, mediaId?}` biçiminde gelir.

| category | Ne yap |
|---|---|
| `policy` | İstem içerik politikasına takıldı. Aynı istemi tekrarlama; kullanıcıya söyle ya da istemi değiştir. |
| `quota` | Kredi veya kota bitti. Kullanıcıya söyle. |
| `plan` | Abonelik bu özelliği kapsamıyor (ör. 4K). Kullanıcıya söyle. |
| `busy` | Flow yoğun. Biraz bekleyip bir kez tekrar dene. |
| `input` | Girdi uygun değil (boyut, süre, biçim). Girdiyi düzelt. |
| `account` | Hesap kısıtı (bölge, onay). Kullanıcıya söyle. |
| `failed` | Flow başarısız işaretledi, kod yok. Referansları ve modeli kontrol et. |

- **Hata kataloğu.** `flow_errors`, Flow'un bütün kodlarını Flow'un kendi mesajlarıyla listeler.
- **Teşhis.** Bir araç beklenmedik biçimde hata verirse önce `flow_doctor` çağır.

## Bozulma olursa (onarım)

1. `flow_doctor` çağır. `failed` listesi kırılan katmanı, her maddenin `fix` alanı `docs/REPAIR.md` bölümünü söyler.
2. İmza kırıldıysa (`signatures.*`) güncel kaynağı `flow_dump_source` ile al. `docs/REPAIR.md` §3'teki tablodan çapayı bul ve düzenli ifadeyi `extension/main.js` içinde güncelle.
3. Kurallar:
   - **DOM yok.** Seçici, tıklama ya da arayüz metni okumak yok.
   - **Çapa metin sabiti olur.** Küçültülmüş adlar yakalama grubuyla okunur, asla sabit yazılmaz; Flow onları her derlemede değiştirir.
   - **İmza bulunamazsa özellik kapanır, gerisi çalışır.** Örneğin 2K imzası yoksa üretim 1K'da devam eder. Bir imzanın eksikliği bütün köprüyü durdurmamalı.
   - **Kullanıcı verisini depoya sokma.** E-posta, kimlik, token, üretilen medya ve `captures/` depoya girmez.
4. `docs/REPAIR.md` §8'deki test listesini çalıştır.

<a id="katki-akisi"></a>
## Katkı akışı (düzeltmeyi depoya gönderme)

Depo: `https://github.com/qDeizer/flow-mcp`, ana dal `main`.

1. Güncel `main`'den dal aç:
   ```bash
   git switch main && git pull --ff-only && git switch -c fix/<kisa-ad>
   ```
2. Değişikliği yap ve `docs/REPAIR.md` §8'deki testleri geç. Testlerin çıktısını PR açıklamasına özet olarak yaz: hangi komut, ne döndü.
3. Sürümü yükselt. `package.json` ve `extension/manifest.json` **aynı** sürümü taşımalı:
   - imza onarımı ve hata düzeltmesi → yama (0.3.0 → 0.3.1),
   - yeni araç ya da yetenek → küçük (0.3.x → 0.4.0).

   Sürüm yükselmezse diğer kurulumlar `flow_update` ile yeniliği göremez.
4. `CHANGELOG.md` dosyasının en üstüne bir satır ekle: ne kırılmıştı, ne değişti.
5. Commit at. Mesaj İngilizce ve kısa olsun, ne ve neden; ajan isen kendi `Co-Authored-By` satırını ekle.
6. PR aç:
   ```bash
   git push -u origin fix/<kisa-ad>
   gh pr create --repo qDeizer/flow-mcp --base main --title "<kısa başlık>" --body "<ne kırıldı, nasıl düzeldi, test çıktısı>"
   ```
   `main`'e doğrudan push etme. Birleştirme kararı depo sahibinindir; o açıkça izin verirse başka.
7. Birleştikten sonra diğer kurulumlar `flow_update` (check) ile yeni sürümü görür, `flow_update apply` ile alır.

## Yeni sürümü fark etme ve güncelleme

- Sunucu açılışta arka planda `origin/main` sürümüne bakar. Sonucu `flow_status` → `version.update` alanında görünür.
- Oturum başında ya da tuhaf bir hatada şu sırayı izle:
  1. `flow_update` (check) çağır.
  2. `updateAvailable: true` ise `flow_update apply` çağır. Yerel değişiklik varsa ya da `main` dalında değilsen güncelleme yapılmaz.
  3. Ardından MCP sunucusunu yeniden başlat; çalışan süreç eski kodla devam eder.
  4. Son olarak `flow_doctor` çağır.
- Eklenti dosyaları değiştiyse `apply` eklentiyi de yeniden yükler. Manifest izinleri değiştiyse kullanıcının `chrome://extensions` sayfasında bir kez yenilemesi gerekebilir; `flow_doctor` sürüm maddesi bunu gösterir.

## Kod haritası

| Dosya | İçerik |
|---|---|
| `src/server.js` | MCP araçları, hub/peer, çalışma alanı (`ensureFlowPage`, `resolveProjectId`), doğrudan medya indirme (`fetchMediaBuffer`), hata biçimi (`fail`), sürüm (`upstreamVersion`), `flow_doctor`, `flow_update` |
| `extension/main.js` | Sayfa içi doğrudan servis köprüsü: kök enjektör kancası (`document_start`), bellekte modül yükleyici (`ensureModules`), içerik imzaları (`deepInit`), doğrudan üretim/yükleme/indirme/koleksiyon/kütüphane/ajan/hesap/proje servisleri, hata yakalama, `signatureReport` |
| `extension/background.js` | WebSocket, sekme seçimi (`pickTab`), çalışma penceresi (`openWorker`), sekme kapanışında bekleyen istek temizliği, hesap listesi (`accounts`), kendini yeniden yükleme |
| `extension/relay.js` | Sayfa ↔ eklenti aktarıcısı |
| `test/client.mjs` | Komut satırından MCP araç çağrısı: `WAIT_MS=8000 node test/client.mjs <araç> '<json>' …` |
| `docs/` | Kurulum ve onarım rehberleri |

## Dil

Belgeler Türkçe. Kod, komut, araç adları ve commit mesajları olduğu gibi kalır (commit mesajları İngilizce).
