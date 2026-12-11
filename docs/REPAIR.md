# Onarım rehberi (ajanlar için)

flow-mcp Google'ın resmî bir API'si değil. Flow'un kendi araçlarının kullandığı `flow-sdk` köprüsünden ve Flow'un iç kodundan geçer. Google Flow'u güncellediğinde bir şeyler kırılabilir. Bu rehber, kırılan parçayı bulup düzeltmen, test etmen ve düzeltmeyi depoya geri göndermen içindir.

**Temel kural:** DOM'a (düğmelere, metin kutularına, CSS seçicilerine) asla dokunma. Her iç parça içerik imzasıyla bulunur. İmzanın çapası bir metin sabitidir (`"CREATE_PROJECT"`, `"Tile is not a video tile"` gibi). Küçültülmüş adlar (`_.hU`, `Za`, `Xda`) yakalama grubuyla okunur, koda asla sabit yazılmaz. İmza bulunamazsa özellik kibarca kapanmalı ve normal SDK yolu çalışmaya devam etmeli.

## 0. Önce teşhis

```
flow_doctor
```

Çıktıdaki `failed` listesi hangi katmanın kırıldığını söyler. Her maddenin `fix` alanı bu dosyadaki bir bölüme işaret eder.

Katmanlar, alttan üste:

```
MCP istemcisi ─stdio─ src/server.js (hub/peer) ─ws:17345─ extension/background.js
   ─port─ extension/relay.js ─CustomEvent─ extension/main.js (sayfanın MAIN dünyası)
      ├─ flow-sdk köprüsü: araç (applet) portu, FLOW_* istekleri
      ├─ kök enjektör kancası: Flow servisleri (kredi, profil, projeler, store, ajan)
      └─ içerik imzaları: derin katman (2K, düşünme, x2–x4), kütüphane, düzenleme, hatalar
```

<a id="1-hub-ve-eklenti"></a>
## 1. Hub ve eklenti

| Belirti | Neden | Çözüm |
|---|---|---|
| `extension: false` | Chrome kapalı, eklenti yüklü değil ya da kapalı | Chrome'u aç, `chrome://extensions` sayfasında "Flow MCP Bridge"i aç |
| `hub: false` | Port 17345 başka bir süreçte | `lsof -i :17345`; eski bir `node src/server.js` sürecini kapat |
| `flow_page: false` | Çalışma sekmesi açılamadı | Chrome'da pencere açılabiliyor mu bak; `flow_open {"url":"https://flow.google.com/","focus":true}` |
| `TIMEOUT: tabs` ya da bağlantı sürekli kopuyor | Eski eklenti sürümü | `flow_reload_extension` |

Arka plan betiği (`background.js`) çökerse Chrome onu yeniden başlatır. Çalışma sekmesinin kimliği `chrome.storage.local` (`workerTab`) içinde tutulur.

<a id="2-surum-uyumsuzlugu"></a>
## 2. Sürüm uyumsuzluğu

`package.json` ile `extension/manifest.json` aynı sürümü taşımalı. Sunucu, eklentinin `hello` mesajındaki sürümle karşılaştırır.

- Eklenti eskiyse `flow_reload_extension` çağır. Eklenti kendini yeniden yükler, köprülü sekmeleri de yeniler.
- Bu işe yaramazsa (ör. manifest izinleri değiştiyse) `chrome://extensions` sayfasında eklentinin yenile düğmesine bas.
- Sunucu eskiyse `flow_update apply` çağır, sonra MCP istemcisinde sunucuyu yeniden başlat.

<a id="3-imzalar"></a>
## 3. İçerik imzaları

`flow_doctor` içindeki `signatures.<grup>.missing` listesi hangi imzanın tutmadığını söyler. Onarım adımları:

1. **Güncel kaynağı al.** `flow_dump_source` çağır. Çalışma sekmesinde aracı açar, sayfanın yüklediği bütün JS paketlerini `captures/host.js` dosyasına yazar. `captures/` dizini git'e girmez.
2. **Çapayı ara.** Aşağıdaki tablodaki metin sabitini `captures/host.js` içinde ara: `grep -o '.{300}"CREATE_PROJECT".{300}' captures/host.js`.
3. **Kodu karşılaştır.** Çevresindeki kodu `extension/main.js` içindeki düzenli ifadeyle karşılaştır. Genelde değişen şey küçültülmüş adlar ya da argüman sırasıdır.
4. **İfadeyi güncelle.** Çapa metin sabiti kalsın, değişken adlarını `[\w$]+` ile yakala. Yeni bir küçültülmüş adı sabit yazma.
5. **Çevrimdışı dene:**
   ```bash
   node -e 'const s=require("fs").readFileSync("captures/host.js","utf8");console.log(s.match(/BURAYA_IFADE/))'
   ```
6. **Canlı dene.** `flow_reload_extension`, sonra `flow_doctor`, sonra aşağıdaki test listesindeki ilgili komut.

### İmza tablosu

Bütün imzalar `extension/main.js` içindeki `deepInit()` fonksiyonunda tanımlıdır; ajan imzaları ayrıca `agentSig()` içindedir.

| Grup / madde | Çapa (aranacak metin) | Ne yakalanır |
|---|---|---|
| generation.dispatcher | `{type:"generate_image",inputs:` | Dağıtıcı fonksiyon (`hU`) ve store'un tutulduğu özellik |
| generation.appletTag | `imageResolution:"1k",references:` … `count:1,submittedAt:new Date` | Araç isteklerini 1K'ya kilitleyen alan (2K için silinir) |
| generation.thinking | `thinkingLevel:a.` | Düşünme düzeyi alanı |
| generation.newId | `return{seed:` ve `id:yield` | Yeni medya kimliği üreticisi (x2–x4 için) |
| store.class | `generate_image` çağrısının ilk argümanı + `this.<özellik>=_.<inject>(_.<Sınıf>)` | Medya store sınıfı |
| library.tiles | `(b=b.itemId)?(a=a.` ve `case "set_favorited":` … `case "set_parent_collection_id":` | Kart haritası ve `single_tile` alan adları |
| library.kinds / video | `"Tile is not a scene tile"`, `"… character tile"`, `"… video tile"` | Tür denetim fonksiyonları |
| library.character | `displayName:c.displayName` … `if(c.<x>===2)` | Karakter türü alanı |
| library.characterRef | `var c=b.oa,d=b.mutation` … `d.mediaId` … `.seed` | `copy_media_into_entity` alanları |
| library.scene / addScene | `` `projects/${a}` `` + `case "create_scene":` ; `c.position` | Sahne oluşturma ve klip ekleme alanları |
| edit.upscale | `mutationKey:["UPSAMPLE_IMAGE"]` | İndirme servisi sınıfı ve özellik |
| edit.upscaleVideo | `mutationKey:["UPSAMPLE_VIDEO"]` | Video yükseltme servisi |
| edit.trim | `b.mediaId);var d=c.` … `===null?void 0:` | `set_video_trim_seconds` başlangıç ve bitiş alanları |
| edit.cover | `type:"set_project_thumbnail"` | Proje deposu, medya ve bayrak alanları |
| edit.frame | `aspectRatio:c.aspectRatio,fileName:c.displayName` | `save_video_frame` alanları |
| edit.crop | `workflowId:c.workflowId` … `.mf({mediaId:c.` | `crop_image` alanları |
| account.profile | `queryKey:["USER_PROFILE"]` | Profil servisi (`email()`, `displayName()`) |
| account.credits | `queryKey:["CREDITS"]` | Kredi servisi (`subscriptionCredits()`, `topUpCredits()`) |
| projects.create | `mutationKey:["CREATE_PROJECT"]` | Mutasyon kurucusu, sarmalayıcı (`injectMutation`) ve sahibi servis |
| projects.list | `queryKey:c!==void 0?["PROJECTS",c]` | Liste kurucusu ve sayfa anahtarı |
| projects.tools | `queryKey:["APPLETS"]` | Araç sorgusu kurucusu ve servis (yalnız proje sayfasında yüklenir) |
| errors.table | `PUBLIC_ERROR_UNSPECIFIED:0,` | Kod → sayı tablosu |
| errors.message | `.message}` ile biten `(a,b,c)` fonksiyonu, `source:b` | Flow'un kendi hata mesajı fonksiyonu |
| errors.extract | `{mediaId:…,workflowId:…,inputs:…,ng:_.X(…)}` | Başarısız medya kaydı ve kod çıkarıcı (ikisi de sarmalanır) |
| errors.sources | `case "FLOW_GET_LAYERED_SVG":var v=_.` | Görsel ve video mesaj kaynağı |
| agent | `"CREATION_AGENT_SESSION"`, `sendMessage(Object.assign({},{oa:b,Db:d,Of:` | Ajan servisi, oturum kaydı, içerik kurucuları |
| inject (bkz. §4) | `typeof a==="number"?a:0\|(a.optional&&8)` | Angular `inject` fonksiyonunun adı |

**Bulgu ipuçları:**

- Bir servis sınıfını bulmak için iki yol var: kaynağında çapa metnini taşıyan sınıf (`classWith`) ya da `this.<özellik>=_.<inject>(_.<Sınıf>)` deseni (`injectedClass`).
- Bazı servisler kökten değil bileşen düzeyinden sağlanır. Örnekler: medya store, ajan, proje oluşturma. Bunlar enjeksiyon kancasının sınıf başına tuttuğu ilk örnekten (`INJ.byToken`) alınır.
- Sorgu ve mutasyon kurucuları için "kurucu ayarlarını al" yöntemi kullanılır. `injectMutation`/`injectQuery` sarmalayıcısı bir anlığına `f => f` yapılır, kurucu çağrılır, dönen ayarlardaki `queryFn`/`mutationFn` doğrudan çağrılır (`builderOptions`). Enjeksiyon bağlamı gerekmez.
- Proto mesajlarındaki alan getter adları da küçültülmüştür. Kimlik ve başlık davranışla okunur: UUID döndüren getter kimlik, `toString()` başına uyan metin başlık (`protoId`, `protoTitle`).

<a id="4-kok-enjektor"></a>
## 4. Kök enjektör

Eklenti `document_start` anında `window.default_AiSandboxAngularFrontend` nesnesine bir setter kancası koyar. Flow, `inject` fonksiyonunu bu nesneye atadığında kanca onu sarar ve servis oluşturulurken kök enjektörü (`R3Injector`: `scopes` Set'i ve `get` metodu olan nesne) yakalar.

- Fonksiyonun adı `deepInit` içinde imzayla bulunur ve `localStorage['flowMcp.injectName']` anahtarına yazılır. Kanca bir sonraki sayfa yüklemesinde bu adı kullanır, ayrıca fonksiyonun şeklini doğrular: `function(a,b){return X(a,Y(b))}`.
- **`injector: yok` ise:**
  - Flow paketi değişmiş ve ad henüz önbellekte değil olabilir. Bir kez `flow_reload_extension` çağır: ilk yüklemede ad yazılır, ikincisinde kanca tutar.
  - Hâlâ yoksa kaynağın başına bak: `head -c 200 captures/host.js` → `this.default_…Frontend=…||{}` biçimi değiştiyse `hookNamespace` bölümünü güncelle.
  - Şekil doğrulaması tutmuyorsa `INJECT_SHAPE` ifadesini yeni `inject` fonksiyonuna göre güncelle.
- **Eski yol:** Enjektör hiç yakalanmazsa ilk üretimde dağıtıcıya gelen store'dan da bulunur (`envInjector`).

<a id="5-calisma-alani"></a>
## 5. Çalışma alanı (proje ve araç)

- Seçim `~/.flow-mcp/state.json` dosyasında. Bozuk bir seçim bütün üretimleri bozar; dosyayı silmek her şeyi varsayılana döndürür.
- **`NO_APPLET`:** Araç açılmadı. Flow aracı farklı bir adrese yönlendirebilir (hesabın kendi kopyası, `/u/N/` yolu). `openTool` aynı projedeki herhangi bir aracı kabul eder ve kimliğini kaydeder.
- **`NO_TOOL`:** Hesapta araç yok.
- Araç listesi yalnız proje sayfasında yüklenir. Ana sayfadayken `listTools` önce bir proje açar.
- Köprü hangi sekmeyi kullanır: önce çalışma sekmesi, sonra en son bağlanan araç sekmesi (`pickTab`).

<a id="6-flow-sdk-protokolu"></a>
## 6. flow-sdk protokolü

`FLOW_*` isteklerinin biçimi değişirse (nadir, araçlarla geriye uyumlu tutulur) şu adımları izle:

1. `flow_pull_tool_source` ile açık aracın güncel kaynağını al.
2. `captures/flow-sdk.reference.js` ile karşılaştır.
3. Değişeni `src/server.js` içindeki ilgili aracın `flowCall(...)` gövdesinde düzelt.
4. Ana köprü `FLOW_CANCEL` geçen port işleyicisini yakalar (`isAppletHostHandler`). Bu metin değişirse köprü tamamen durur.

<a id="7-guncelleme"></a>
## 7. Güncelleme ve sürüm

- `flow_update` (check) şunları yapar: `git fetch`, `origin/main`'e göre geride/ileride sayısını bulur, uzak `package.json` sürümünü okur ve değişiklik listesini verir.
- `flow_update apply` şunları yapar: yerel değişiklik yoksa ve `main` dalındaysan `git pull --ff-only`; `package*.json` değiştiyse `npm install`; `extension/` değiştiyse eklentiyi yeniden yükler. Ardından sunucu yeniden başlatılmalı.
- Sunucu açılışta da arka planda kontrol eder. Sonucu `flow_status.version.update` alanında görünür.

<a id="8-test-listesi"></a>
## 8. Test listesi

Değişiklikten sonra en az şunları çalıştır. `test/client.mjs` her çağrıda yeni bir hub açar; eklentinin bağlanması 3–6 sn sürer.

```bash
cd ~/Projeler/flow-mcp
WAIT_MS=8000 node test/client.mjs flow_reload_extension '{}'
WAIT_MS=8000 node test/client.mjs flow_doctor '{}'
WAIT_MS=8000 node test/client.mjs flow_account '{}' flow_projects '{"action":"list"}' flow_projects '{"action":"tools"}'
WAIT_MS=8000 node test/client.mjs flow_generate_image '{"prompt":"a paper boat on a pond, watercolor","model":"🍌 Nano Banana 2 Lite"}'
WAIT_MS=8000 node test/client.mjs flow_library '{"action":"list"}'
```

Dokunduğun özelliğe göre şunları da çalıştır:

- `flow_generate_image` ile `resolution: "2k"` (beklenen: 2048 ya da 2720 piksel) ve `count: 2`
- `flow_library` işlemleri: `upscale`, `crop`, `trim_video`
- `flow_agent`
- `flow_account` ile `switch`

Video üretimi ve video yükseltme kredi harcar; yalnız gerektiğinde dene.

**Güvenlik:** İçerik politikası hatalarını test etmek için uygunsuz, telifli ya da gerçek kişi içeren içerik üretmeye çalışma. Hata yolu `flow_errors` kataloğu ve zararsız bir başarısızlıkla (ör. olmayan bir referans kimliği → `failed`) doğrulanır.

## 9. Düzeltmeyi depoya gönder

Akışın ayrıntısı [AGENTS.md](../AGENTS.md#katki-akisi) dosyasında. Kısaca:

1. Bir dal aç.
2. Testleri geç.
3. `package.json` ve `extension/manifest.json` sürümünü aynı değere yükselt.
4. `CHANGELOG.md`'ye ekle.
5. Commit at, `gh pr create --repo qDeizer/flow-mcp` ile PR aç.

Birleşince diğer kurulumlar `flow_update` ile yeni sürümü görür.
