# Değişiklikler

Sürüm `package.json` ve `extension/manifest.json` içinde aynıdır. `flow_update` bu sürümü `origin/main` ile karşılaştırır.

## 0.3.0 (11 Aralık 2026)
- Gizli çalışma penceresi: MCP kendi sekmesini simge durumundaki ayrı pencerede açar, kullanıcı sekmelerine dokunmaz. Gerekli proje ve araç kendiliğinden açılır.
- `flow_projects` (list/create/open/current/tools), `flow_account` (info/accounts/switch/add), `flow_errors`.
- Kök enjektör `document_start` anında yakalanır; kütüphane, ajan, hesap ve kredi üretim yapmadan çalışır.
- Tipli hatalar: Flow'un `PUBLIC_ERROR_*` kodları Flow'un kendi mesajıyla; başarısız üretimin nedeni `mediaId` ile.
- Ajan rehberi (`AGENTS.md`), `docs/INSTALL.md`, `docs/REPAIR.md`; `flow_doctor`, `flow_update`, `flow_dump_source`; MCP sunucu talimatı.
- Eski imzalardaki küçültülmüş adlar kaldırıldı (yükseltme, video yükseltme, kırpma, sahne).

## 0.2.x (11 Aralık 2026)
- Derin katman: 2K görsel, düşünme düzeyi, x2–x4, video 1080p/4k ve adet.
- Kütüphane, karakter ve referans, sahne; Flow ajanı (ekli görsel/video/karakter ile); 2K yükseltme, video yükseltme, kırpma, video kesme, kareden görsel, proje kapağı; eklentinin kendini yeniden yüklemesi.

## 0.1.0 (11 Aralık 2026)
- İlk sürüm: flow-sdk köprüsü (Chrome eklentisi + yerel MCP hub/peer), görsel/video/metin üretimi, yükleme, indirme.
