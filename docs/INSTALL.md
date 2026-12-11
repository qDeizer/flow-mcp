# Kurulum rehberi

flow-mcp üç parçadan oluşur:

- **Chrome eklentisi:** Flow sayfasına bağlanır.
- **Yerel MCP sunucusu:** Node ile çalışır.
- **MCP istemcisi:** Claude Code, Codex, Claude Desktop vb.

Bütün işler senin Chrome'undaki Google oturumuyla ve Flow aboneliğinle yapılır. API anahtarı gerekmez.

## Gerekenler

| Gereken | Not |
|---|---|
| Google Chrome (ya da Chromium tabanlı bir tarayıcı) | Eklenti burada çalışır; Chrome açık olmalı |
| Node.js 20 veya üstü | `node -v` |
| git | Güncelleme (`flow_update`) için |
| Flow'a giriş yapmış bir Google hesabı | Araç (applet) kurulu olması gerekmez; MCP doğrudan Flow servislerini kullanır |

## 1. Kodu indir

Kodu herhangi bir proje klasörüne koy. Not deposu ya da senkronize edilen bir klasör olmasın.

```bash
git clone https://github.com/qDeizer/flow-mcp.git ~/Projeler/flow-mcp
```

```bash
cd ~/Projeler/flow-mcp && npm install
```

## 2. Eklentiyi yükle

1. Chrome'da `chrome://extensions` adresini aç.
2. Sağ üstten **Geliştirici modu**nu aç.
3. **Paketlenmemiş öğe yükle** düğmesine bas ve `~/Projeler/flow-mcp/extension` klasörünü seç.
4. "Flow MCP Bridge" görünmeli, sürümü `package.json` ile aynı olmalı (ör. 0.3.0).

Eklenti sonradan güncellenirse `flow_reload_extension` ya da `flow_update apply` onu kendisi yeniden yükler. Elle yenilemen gerekmez.

## 3. MCP istemcisine ekle

Aşağıdaki örneklerde `<yol>` yerine klonladığın klasörün tam yolunu yaz (ör. `/Users/ad/Projeler/flow-mcp`).

**Claude Code**
```bash
claude mcp add --scope user flow -- node <yol>/src/server.js
```

**Codex** (`~/.codex/config.toml`)
```toml
[mcp_servers.flow]
command = "node"
args = ["<yol>/src/server.js"]
```

**Claude Desktop, Cursor ve JSON yapılandırması kullanan diğer istemciler**
```json
{
  "mcpServers": {
    "flow": { "command": "node", "args": ["<yol>/src/server.js"] }
  }
}
```

Birden çok ajan aynı anda bağlanabilir. İlk açılan sunucu hub olur, sonrakiler ona eş (peer) olarak bağlanır ve hepsi aynı Chrome'u paylaşır.

## 4. İlk çalıştırma

1. Chrome açık olsun. Bir Flow sekmesi açman gerekmez.
2. İstemcide `flow_doctor` çağır. Bütün maddeler `ok: true` olmalı.
3. `flow_account` (info) ile hesabını ve kredini gör.
4. Bir deneme yap: `flow_generate_image` ile `{"prompt": "a paper boat on a pond, watercolor", "model": "🍌 Nano Banana 2 Lite"}`.

MCP gerekli Flow sayfasını kendi çalışma sekmesinde açar. Bu sekme simge durumundaki ayrı bir penceredir; senin sekmelerine dokunmaz.

## Hesap ve proje seçimi

- Varsayılan seçim `~/.flow-mcp/state.json` dosyasında tutulur: `authuser`, `projectId` (`toolId` gerekmez).
- **Hesap:** `flow_account accounts` Chrome'da açık hesapları listeler. `flow_account switch {"account": "e-posta" | 1}` ile geçilir. Hesap yoksa `flow_account add` hesap seçicisini görünür bir sekmede açar; şifreyi sen girersin.
- **Proje:** `flow_projects list`, `create`, `open`. `open` yalnız varsayılan projeyi günceller, Chrome'u yönlendirmez. Ayrıca her üretim/kütüphane/ajan/yükleme aracı doğrudan `project_id` parametresi alabilir; böylece farklı projelerde paralel çalışılabilir. Seçim yoksa en son proje kullanılır; proje hiç yoksa `flow-mcp` adında bir proje oluşturulur.

## Ortam değişkenleri

| Değişken | Varsayılan | Anlam |
|---|---|---|
| `FLOW_MCP_OUT_DIR` | `~/Pictures/flow-mcp` | Çıktıların yazıldığı klasör |
| `FLOW_MCP_IMAGE_MODEL` | `🍌 Nano Banana 3` | Varsayılan görsel modeli |
| `FLOW_MCP_PORT` | `17345` | Eklenti ile hub arasındaki yerel port (eklentide de aynı olmalı) |
| `FLOW_MCP_PROJECT_ID` | – | `state.json` boşsa kullanılacak varsayılan proje |

## Güncelleme

- Ajan şunu çağırır: önce `flow_update` (check), yeni sürüm varsa `flow_update apply`, sonra MCP sunucusunu yeniden başlatır.
- Elle güncellemek için:

```bash
cd ~/Projeler/flow-mcp && git pull --ff-only && npm install
```

Ardından `flow_reload_extension` çağır ya da `chrome://extensions` sayfasında eklentiyi yenile. Son olarak MCP istemcisinde sunucuyu yeniden başlat.

## Kaldırma

1. İstemciden kaldır (Claude Code: `claude mcp remove --scope user flow`).
2. `chrome://extensions` sayfasında eklentiyi kaldır.
3. `~/.flow-mcp` klasörünü ve kod klasörünü sil.

## Sık sorunlar

| Belirti | Çözüm |
|---|---|
| `EXTENSION_NOT_CONNECTED` | Chrome açık mı? Eklenti yüklü ve açık mı? Hub portu dolu olabilir. |
| `version` maddesi uyumsuz | `flow_reload_extension` çağır; olmazsa `chrome://extensions` sayfasında yenile. |
| `NO_TOOL` | Hesapta araç yok: Flow'da bir araç ekle ya da `flow_projects open` ile `tool_id` ver. |
| `Hata [policy · …]` | Flow içerik politikası reddetti. İstemi değiştir. |
| `Hata [quota · …]` / `[plan · …]` | Kredi ya da abonelik yetmiyor. `flow_account info` ile bak. |
| Başka bir şey | `flow_doctor`, sonra [REPAIR.md](REPAIR.md). |
