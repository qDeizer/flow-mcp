# flow-mcp

Google Flow'daki araçların (applet) kullandığı `flow-sdk` köprüsünü AI ajanlarına MCP olarak açar. Bütün çağrılar senin Chrome'undaki Google oturumunla ve Flow aboneliğinle çalışır. API anahtarı gerekmez.

## Neden DOM ya da ağ isteği değil

Flow araçları (Parallax Poster, SVG Editor vb.) sandbox bir iframe'de çalışan React uygulamalarıdır. Host sayfayla tek bir `MessagePort` üzerinden konuşurlar. Protokol şu:

```
applet → host : { type: 'FLOW_GEN_IMAGE', id: 7, payload: { prompt, modelDisplayName, aspectRatio, ... } }
host → applet : { type: 'FLOW_RESPONSE', id: 7, payload: { mediaId, base64?, mimeType? } }   // ya da { error }
```

Bu sözleşme Google'ın kullanıcıların kendi yazdığı bütün araçlar için sabit tuttuğu SDK'dır. SDK kaynağındaki yorumda "public SDK interfaces" olarak geçiyor. DOM'dan ve iç `batchexecute` RPC'lerinden çok daha az değişir. Ayrıca reCAPTCHA ve oturum işini host sayfa kendisi halleder.

Eklenti `flow.google.com` sayfasında host'un applet portuna bağlanır:

- Host'un `port1.onmessage` işleyicisini yakalar. İşleyici, gövdesinde `FLOW_CANCEL` geçmesinden tanınır.
- Bu işleyiciye kendi isteklerini verir. İstek kimlikleri 1,5 milyardan başlar; applet'lerin kendi kimlikleri bu aralığa hiç ulaşmaz.
- Yanıtları `port1.postMessage` üzerinde, applet'e ulaşmadan yakalar.
- Arayüze dokunmaz.

## Bileşenler

| Parça | Görev |
|---|---|
| `extension/main.js` | Sayfanın MAIN dünyasında köprü: port yakalama, istek/yanıt, araç kaynağını (`compile` mesajı) yakalama |
| `extension/relay.js` | İzole dünyada aktarıcı (sayfa ↔ eklenti) |
| `extension/background.js` | `ws://127.0.0.1:17345/ext` hub'ına bağlanır, istekleri Flow sekmesine yönlendirir |
| `src/server.js` | MCP sunucusu (stdio) ve yerel WebSocket hub |

**Birden çok ajan:**
- İlk açılan `flow-mcp` hub olur; sonrakiler ona eş (peer) olarak bağlanır. Böylece birkaç ajan aynı Chrome'u paylaşır.
- Eşlerin kimliği `~/.flow-mcp/token` ile doğrulanır.
- Hub yalnız `chrome-extension://` kökenli bağlantıyı eklenti olarak kabul eder.

## Kurulum

1. Bağımlılıkları kur: `npm install` (zaten kurulu).
2. Eklentiyi Chrome'a yükle:
   1. `chrome://extensions` sayfasını aç.
   2. Sağ üstten **Geliştirici modu**nu aç.
   3. **Paketlenmemiş öğe yükle** ile `~/Projeler/flow-mcp/extension` klasörünü seç.
3. Flow sekmesini yenile, sonra bir araç aç (…/project/<id>/tool/<id>).
4. MCP istemcisine ekle. Claude Code için:
   ```bash
   claude mcp add --scope user flow -- node /path/to/flow-mcp/src/server.js
   ```

**Ortam değişkenleri:**
- `FLOW_MCP_OUT_DIR`: çıktı klasörü. Varsayılan `~/Pictures/flow-mcp`.
- `FLOW_MCP_IMAGE_MODEL`: görsel modeli. Varsayılan `🍌 Nano Banana 3`.
- `FLOW_MCP_PORT`: hub portu. Varsayılan `17345`.

## Araçlar

| Araç | Ne yapar | Kredi |
|---|---|---|
| `flow_status` | Eklenti, sekmeler, aktif araç, derin katman durumu | – |
| `flow_library` | Kütüphane: listele (medya/sahne/karakter/koleksiyon), yeniden adlandır, favori, koleksiyona taşı, çöp/geri al, karakter oluştur ve referans ekle, sahne oluştur ve klip ekle, 2K yükseltme, video kesme, kırpma, kareden görsel, proje kapağı, ham depo işlemi (`raw`) | – |
| `flow_agent` | Flow'un kendi ajanıyla sohbet; `session_id` ile çok turlu | ajan üretirse ✔ |
| `flow_reload_extension` | Eklentiyi yeniden yükler, köprülü Flow sekmelerini yeniler (0.2+) | – |
| `flow_open` | Flow sekmesini bir araç adresine götürür | – |
| `flow_generate_image` | Görsel üretir (Nano Banana 3), dosyaya yazar, mediaId döndürür. `resolution: 2k`, `thinking`, `count` 1–4 derin katmandan | ✔ |
| `flow_generate_video` | Video üretir (Veo); `count` 1–4 ve 1080p/4k derin katmandan | ✔ |
| `flow_generate_text` | Gemini ile metin üretir; görsel, video ve ses girdisi alabilir | ? |
| `flow_decompose_layers` | Görseli saydam katmanlara ayırır | ✔ |
| `flow_generate_svg_layers` | Katmanlı SVG üretir | ✔ |
| `flow_upload` / `flow_save` | Yerel dosyayı Flow'a gizli ya da görünür olarak yükler | – |
| `flow_get_media` / `flow_get_media_url` | mediaId'yi dosyaya yazar ya da adresini verir | – |
| `flow_collection` | Koleksiyon bulur ya da oluşturur | – |
| `flow_pull_tool_source` | Açık aracın kaynak dosyalarını klasöre yazar | – |
| `flow_request` | Ham `FLOW_*` isteği gönderir (kaçış kapısı) | duruma göre |

**Ajan verimliliği:**
- Görseller sohbete base64 olarak dökülmez; dosyaya yazılır ve yolu döner.
- Referanslar ya mediaId ya da yerel dosya yolu olabilir; dosyalar gizli olarak yüklenir.

## Host'un kabul ettiği istekler

`FLOW_GEN_IMAGE`, `FLOW_DECOMPOSE_IMAGE_LAYERS`, `FLOW_GENERATE_SVG_LAYERS`, `FLOW_GET_LAYERED_SVG`, `FLOW_GEN_TEXT`, `FLOW_GEN_VIDEO`, `FLOW_GEN_VIDEO_EXPERIMENTAL`, `FLOW_SAVE`, `FLOW_UPLOAD`, `FLOW_COLLECTION_CREATE`, `FLOW_COLLECTION_GET_OR_CREATE`, `FLOW_DOWNLOAD`, `FLOW_SHOW_TOAST`, `FLOW_SELECT_MEDIA`, `FLOW_SELECT_MEDIA_MULTI`, `FLOW_CAPTURE_CAMERA`, `FLOW_CAMERA_STREAM_START`, `FLOW_CAMERA_STREAM_STOP`, `FLOW_MEDIA_GET_BASE64`, `FLOW_MEDIA_GET_URL`, `FLOW_RESOLVE_DROPPED_MEDIA`, `FLOW_STORAGE_*`.

Payload biçimleri `captures/flow-sdk.reference.js` dosyasında. Bu dosya, sayfadan alınan SDK'nın yerel başvuru kopyası ve git'e girmez.

## Doğrulanan modeller ve seçenekler (11 Aralık 2026, canlı)

Testler önce sayfaya enjekte edilen köprüyle, sonra gerçek eklenti + MCP zinciriyle (`test/client.mjs`) yapıldı; çıktılar `~/Pictures/flow-mcp/` altında.

MCP zinciri testi: `node test/client.mjs flow_status '{}' flow_generate_image '{"prompt":"..."}'`

| Test | Sonuç |
|---|---|
| Görsel, 🍌 Nano Banana 3 | 1024×1024 JPEG, ~20 sn (normal yol; 2k için derin katmana bak) |
| Görsel, 🍌 Nano Banana 2.1 / 🍌 Nano Banana 2 Lite | çalışıyor (15 sn / 8 sn) |
| `FLOW_UPLOAD` (gizli) + referanslı görsel | aynı nesne, istenen değişiklikle üretildi |
| Video, Veo 3.1 - Lite, ilk kare + istem | 8 sn, 1280×720 MP4, ~60 sn |
| Metin (Gemini) | çalışıyor |
| MCP zinciri: görsel, dosya referansı, mediaId referansı | 15–26 sn, beklendiği gibi |
| MCP zinciri: Veo 3.1 - Lite, yerel dosyadan ilk kare | 8 sn 1280×720, ~70 sn |

**Davranış notları**
- Görsel ve video istekleri mediaId'yi hemen döndürür; üretim arka planda sürer. Sonuç `FLOW_MEDIA_GET_BASE64` ile beklenir. MCP bunu otomatik yapar; üretim başarısızsa hata o adımda gelir.
- Geçersiz görsel model adı önden reddedilmez, üretim sonradan başarısız olur. Başarısız üretimden kredi alınmaz (Flow kartı: "sizden ödeme alınmadı").
- Hata mesajları Flow tarafından genelleştirilir ("Video üretme hizmeti kullanılamıyor"). Ayrıntı için Flow sekmesindeki kartlara bakılabilir.

**Derin katman (0.2, 11 Aralık 2026)**

SDK çevirmeni görseli `imageResolution:"1k"` ve `count:1` olarak sabitliyor. Ayrıca her araç isteğine bir "araç kimliği" alanı ekliyor ve sunucu bu alanı taşıyan istekleri 1K ile sınırlıyor. Derin katman (`extension/main.js`) şöyle çalışıyor:

- Flow'un kendi JS'inde iç dağıtıcıyı **içerik imzasıyla** buluyor. İmza kalıcı metinlere ve kod biçimine dayanıyor (`{type:"generate_image",inputs:`, `imageResolution:"1k",…,count:1,…`, `thinkingLevel:`, `return{seed:…id:yield`), küçültülmüş adlara değil. Şu anki adlar: dağıtıcı `hU`, araç alanı `hj`, düşünme `nf`, kimlik üretici `VI`; her açılışta yeniden bulunuyor.
- Yalnız bizim isteğimiz geçerken çözünürlüğü ve düşünme düzeyini yazıyor, araç alanını siliyor, x2–x4 için ek medya kimlikleri ekliyor.
- İmzalardan biri bulunamazsa istek değişmeden normal SDK yolundan gidiyor. Yanıtta `path`, `applied` ve `resolutionCheck` (gerçek piksel boyutu) yazıyor.
- DOM'a dokunmuyor, ağ isteği taklit etmiyor. Flow'un kendi kodu, reCAPTCHA ve token dahil isteği kendisi gönderiyor.

| Test (sayfa içi, eklentinin aynı kodu) | Sonuç |
|---|---|
| 1:1, 2k | 2048×2048 (normal yol 1024×1024) |
| 16:9, 2k + düşünme yüksek + x2 | iki görsel, ikisi 2720×1530 (arayüzün 2K'sıyla aynı); normal yol 1344×756 |
| Yalnız çözünürlük 2k, araç alanı korunarak | 1K (kök neden bu alan) |
| Model anahtarını `BELUGA_THINKING_HIGH` olarak zorlamak | Flow reddetti: "Hizmet geçici olarak kullanılamıyor" |

| MCP zinciri (eklenti 0.2): 16:9, 2k + düşünme yüksek + x2 | iki dosya, ikisi 2720×1530, 21,9 sn |
| MCP zinciri: video Veo 3.1 Lite x2 | iki farklı 8 sn 1280×720 MP4, 53,5 sn |

Düşünme düzeyi: Flow'un geçmiş görünümü derin katmanla üretilen satırda "Düşünme düzeyi Yüksek · 2K" gösteriyor, normal yolda "Orta · 1K". Değer sunucuya ulaşıp kaydediliyor; görsel kaliteye etkisi ayrıca ölçülmedi.

Doğrulanmayan: video 1080p/4k. Arayüzde Omni/Veo Lite için bu seçenek zaten yok.

**Kütüphane (`flow_library`)**

Arayüzün kullandığı depoya, aynı dağıtıcıdan `{type:"single_tile", …}` işlemleri gönderiliyor. Alan adları yürütücünün `"set_favorited"`/`"set_trashed"`/`"set_display_name"`/`"set_parent_collection_id"` dallarından imzayla okunuyor.

Depo bağı, bu sayfa oturumunda dağıtıcıdan geçen ilk istekte (herhangi bir üretimde) yakalanıyor. Ondan önce `NO_STORE` hatası dönüyor.

MCP zincirinde doğrulananlar: list, rename, favorite (aç/kapa), move (ada göre koleksiyon, köke geri), trash, restore, create_character. Sayfa yenilendikten sonra ad ve çöp durumu korunuyor, yani değişiklikler sunucuya yazılıyor.

Doğrulanan diğer işlemler:
- create_character, add_character_reference (`copy_media_into_entity`; yuva 0)
- create_scene (`create_scene` + `UX`/`oc`), add_to_scene. Test sahnesi 3 klip oldu ve sayfa yenilendikten sonra korundu.
- `list` türleri Flow'un kendi denetleyicilerinden geliyor. Bu denetleyiciler `"Tile is not a scene tile"` gibi metinlerden bulunuyor.

**Flow ajanı (`flow_agent`)**

Depo nesnesinin kök enjektörü (`holder.X.get(holder.constructor) === holder` olan alan), ajan servisini verir. Servis, `sendMessage` kaynağında `"CREATION_AGENT_SESSION"` geçen sınıf. Akış şöyle:
1. Oturum kaydı ve içerik dönüştürücü imzayla bulunur.
2. `sendMessage({oa, Db, Of, Af:"CHAT_PAGE", Tq:<tur no>})` gönderilir.
3. Yanıt, oturum durumundan yapısal olarak okunur: `{text}` yanıt, `[{text}]` düşünceler.

MCP zincirinde doğrulananlar:
- Proje sorusu ("Bu projede toplam 8 video var.").
- Aynı `session_id` ile ikinci tur, ajan önceki soruyu hatırladı.

Ajanın kendi araçları (kamera kontrollü video, uzatma, ses, storyboard vb.) bu yoldan istenebilir.

**Ajana ek (`flow_agent` `attachments`)**

Projedeki görsel, video ya da karakter, yükleme yapmadan kimliğiyle mesaja eklenir (arayüzde isteme sürüklemekle aynı: `{mediaType, mediaId}` / `{mediaType:'CHARACTER', nc}`). Test: tilki görseli eklenip "ekte ne var" sorulunca ajan "karla kaplı alanda oturan kızıl tilki" dedi.

**Düzenleme ve indirme (`flow_library`)**

| İşlem | Yol | MCP testi |
|---|---|---|
| `upscale` 2k | İndirme servisi (kök enjektörden) `UPSAMPLE_IMAGE`, `Io:1` | 1K tilki → 2048×2048 dosya |
| `upscale` 4k | `Io:2` | Bu abonelikte `MODEL_ACCESS_DENIED`; araç açıkça söylüyor |
| `trim_video` | `single_tile` → `set_video_trim_seconds` (`zh`/`uh`) | Kesme ve geri alma çalıştı |
| `crop` | `crop_image` (`{top,left,bottom,right}` 0–1) | Orta yarı → 512×1024 yeni medya |
| `save_frame` | `save_video_frame` (video, saniye) | Omni videosunun 3. saniyesi → 1280×720 görsel |
| `set_project_cover` | Proje deposu `set_project_thumbnail` + kullanıcı seçimi bayrağı | Ana sayfadaki proje kartı balon görseline geçti |

| `upscale_video` 1080p/4k | Yükseltme servisinin `UPSAMPLE_VIDEO` işlemi (ana pakette, kök enjektörden); dosya hazır olana kadar beklenir | Omni 720p video → 1920×1080, 6 sn (`<id>_upsampled`) |

**Krediler (arayüzde görünen)**
- Görsel: 0
- Veo 3.1 - Lite: 10
- Omni 1.2 Flash 720p/12 sn: 42

**Video modları**
- Kareden video: `first_frame` / `last_frame`.
- Referanslı ("içerik öğeleri"): `references`, `audio_references`.
- Uzatma: `source_video` + `source_video_mode: 'extend'` + `duration_seconds`.
- Deneysel yol `experimental_settings.experiments.codec` ile ProRes ya da DNxHR çıktısı isteyebilir.

## Sınırlar

- Chrome açık olmalı ve bir Flow sekmesinde bir araç açık olmalı. Köprü, o anki son açılan aracın portunu kullanır.
- Bu, Google'ın resmî bir dış API'si değil. Kendi oturumunla, Flow'un kendi araçlarının kullandığı yol üzerinden yapılan bir otomasyon. Google SDK protokolünü değiştirirse `main.js` güncellenmelidir. Derin katmanın imzaları tutmazsa yalnız 2k/x2–x4/düşünme kaybolur; normal üretim sürer. Protokol sürümlü ve araçlarla geriye uyumlu tutulduğu için bu düşük olasılık.
- Medya seçici, kamera ve mikrofon gibi kullanıcı etkileşimi isteyen istekler MCP'de anlamlı değil.
