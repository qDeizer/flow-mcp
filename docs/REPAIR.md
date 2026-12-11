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
   ─port─ extension/relay.js ─CustomEvent─ extension/main.js (sayfanın MAIN dünyası, https://flow.google.com/)
      ├─ kök enjektör kancası: Angular EnvironmentInjector (INJ.env)
      ├─ bellekte modül yükleyici: Flow'un lazy proje/projeler chunk'larını URL değiştirmeden yükler
      └─ doğrudan servisler + içerik imzaları: üretim (1K/2K, düşünme, x1–x4, video, metin, katman, SVG), yükleme, medya, kütüphane, düzenleme, ajan, hesap, projeler, hatalar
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
| modules | `path:"projects"`, `path:"project/:projectId"`, `path:"tool/:appletId"` | Modül yükleyici (`_.qo`), lazy modül kimlikleri ve `flow-project-shell` bileşeni (`_.Mw`) |
| core.tilesSvc / tilesQuery | `queryKey(a){return["PROJECT_TILES",a]}`, `case "create_collection":` | Root `ProjectTilesService` (`_.QN`), `ZM(projectId, mut)` metodu ve `_.$4b` karo sorgusu |
| core.mediaSvc / urlSigner | `queryKey:["MEDIA",c]`, `options:"d"`, `case 7:switch` | `MediaService` (`_.EK`), `UrlSigner` (`_.YJ`), medya durum/hata/URL yardımcıları (`_.Vt`, `_.eL`, `_.uRb`, `_.Ht`, `_.QM`) |
| core.projectMetaSvc / imageSvc | `tools/PINHOLE/projects/${c}`, `mutationKey:["UPLOAD_IMAGE"]` | Proje meta servisi (`_.NK`) ve görsel servisi (`_.tN`) |
| core.newId / toPrompt / toAspectRatio | `return{seed:` + `id:yield`, `type:"text",content:a`, `toUpperCase()` | Kimlik üretici (`_.VI`), istem dönüştürücü (`_.wJ`), oran eşleyici (`_.yS`/`_.gxb`/`_.qL`) |
| generation | `imageResolution:"1k"`, `type:"generate_image"`, `thinkingLevel:a.`, `videoModelFamilyId`, `"experimentalSettings"` | Doğrudan `generate_image` ve `generate_videos` alan adları (`Pc`, `Ya`, `zp`, `pn`, `wf`, `nf`, `ci`, `pBa`, `Qta`, `Wm`, `E0`, `zla`) |
| upload | `isHidden:!0`, `type:"upload_image"`, `type:"upload_video"` | Gizli/görünür görsel ve video yükleme alan adları |
| library.tiles / collOut | `case "set_favorited":` … `case "set_parent_collection_id":`, `"create_collection"` | `single_tile` alan adları ve koleksiyon dönüş alanı |
| library.kinds / video | `"Tile is not a scene tile"`, `"… character tile"`, `"… video tile"` | Tür denetim fonksiyonları |
| library.character / characterRef | `displayName:c.displayName` … `if(c.<x>===2)`, `d.mediaId` … `.seed` | Karakter türü ve `copy_media_into_entity` alanları |
| library.scene / addScene | `` `projects/${a}` `` + `case "create_scene":` ; `c.position` | Sahne oluşturma ve klip ekleme alanları |
| edit.upscale / upscaleVideo | `mutationKey:["UPSAMPLE_IMAGE"]`, `mutationKey:["UPSAMPLE_VIDEO"]` | Görsel (`_.UN`, çocuk enjektörle) ve video (`_.RN`, root) yükseltme servisleri |
| edit.trim / cover / frame / crop | `===null?void 0:`, `type:"set_project_thumbnail"`, `fileName:c.displayName`, `workflowId:c.workflowId` | Video kesme, proje kapağı, kare kaydetme ve kırpma alanları |
| account.profile / credits | `queryKey:["USER_PROFILE"]`, `queryKey:["CREDITS"]` | Profil (`email()`, `displayName()`, `serviceTier()`) ve kredi servisi |
| projects.create / list / tools | `mutationKey:["CREATE_PROJECT"]`, `["PROJECTS",c]`, `queryKey:["APPLETS"]` | Proje ve araç sorgu/mutasyon kurucuları |
| errors.table / message / extract / sources | `PUBLIC_ERROR_UNSPECIFIED:0,`, `.message}`, `ng:_.X(…)`, `FLOW_GET_LAYERED_SVG` | Hata tablosu, Flow'un kendi mesajı, kod çıkarıcı ve mesaj kaynağı |
| agent | `"CREATION_AGENT_SESSION"`, `sendMessage(Object.assign({},{oa:b,Db:d,Of:` | Ajan servisi (`_.sT`, `flow-project-shell` sağlayıcılarıyla çocuk enjektörden) |
| extra (text / decompose / svg) | `"flow-applet-view-page"`, `["GENERATE_TEXT"]`, `["DECOMPOSE_IMAGE_LAYERS"]`, `["GENERATE_SVG_LAYERS"]` | Tek kullanımlık çocuk enjektörle mutasyon fonksiyonlarının bellekte çıkarılması (iframe yok) |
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
## 5. Çalışma alanı (hesap ve varsayılan proje)

- Varsayılan hesap ve proje seçimi `~/.flow-mcp/state.json` dosyasında (`authuser`, `projectId`; `toolId` artık kullanılmaz). Dosyayı silmek varsayılana döndürür.
- MCP yalnız tek bir `https://flow.google.com/` (veya `?authuser=N`) çalışma sekmesi açar; `/project/...` veya `/tool/...` adreslerine yönlendirmez.
- Tüm proje tabanlı araçlar isteğe bağlı `project_id` parametresi alır; paralel istekler farklı projelerde sekme değiştirmeden aynı anda çalışabilir.
- Flow'un proje modülü (`path:"project/:projectId"`) ve projeler modülü (`path:"projects"`) bellekte yüklenir (`ensureModules`). Bu rota imzası bozulursa `signatures.modules` başarısız olur.
- Köprü hangi sekmeyi kullanır: önce çalışma sekmesi, sonra en son bağlanan Flow sekmesi (`pickTab`). `flow_pull_tool_source` / `flow_request` gibi araç odaklı kaçış kapıları gerekirse `/tool/` sekmesini tercih eder.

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
