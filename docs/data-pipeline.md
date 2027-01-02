# 資料處理 Pipeline

Coffee Pocket 目前的重點是整理臺南咖啡廳資料，先把不同來源匯入資料庫，再用 Google Places / Google Maps 補齊名稱、Place ID、評論與店家資訊。

目前流程已改成「每個步驟分開跑」。舊版 `google_places.py` 會同時做 Places 查詢、抓少量評論、再丟 LLM 萃取；這條一站式流程現在先暫停使用，避免資料更新、評論爬取、LLM 處理混在一起。

## 目前流程

### 1. 取得資料與匯入

先把不同來源的咖啡廳資料放進 `cafes` / `reviews_raw`。

1. 抓 Cafe Nomad 臺南資料：

   ```bash
   uv run python -m coffee_pocket.agents.sources.cafenomad
   ```

2. 匯入 Google 地圖清單，參考臺南清單腳本：

   ```bash
   uv run python -m coffee_pocket.agents.sources.tainan_list --headful
   uv run python -m coffee_pocket.agents.sources.tainan_list --from-json --write-db
   ```

   第一行會打開 Google Maps 清單並輸出 `data/tainan_list.json`。確認 JSON 內容後，再用第二行寫入資料庫。

3. 匯入 IG / 手動整理資料：

   目前手動清單放在 `insert_manual_cafes.py` 裡的 `CAFES`，資料來源可參考 `data/ig/greenyaya.314.txt`。

   ```bash
   uv run python -m coffee_pocket.agents.sources.insert_manual_cafes
   uv run python -m coffee_pocket.agents.sources.insert_manual_cafes --apply
   ```

   第一行只預覽，第二行才寫入資料庫。

### 2. 資料更新與清理

資料進資料庫後，再分開做 Place API 更新、重複檢查、刪除。

1. 使用 Google Places API 更新咖啡廳名稱與 Place ID：

   ```bash
   uv run python -m coffee_pocket.agents.prepare.recheck_place_ids
   uv run python -m coffee_pocket.agents.prepare.recheck_place_ids --apply
   ```

   如果只想處理剛匯入、還沒有 `google_place_id` 的店家：

   ```bash
   uv run python -m coffee_pocket.agents.prepare.recheck_place_ids --only-missing-pid --apply
   ```

2. 檢查是否有重複資料：

   ```bash
   uv run python -m coffee_pocket.agents.prepare.dedupe_cafes
   uv run python -m coffee_pocket.agents.prepare.dedupe_cafes --apply
   ```

   這支腳本會先把重複資料標記成 `duplicate_of`，不是直接刪除。

3. 刪除被標記為重複或找不到的資料：

   ```bash
   uv run python -m coffee_pocket.agents.prepare.cleanup_cafes
   uv run python -m coffee_pocket.agents.prepare.cleanup_cafes --yes
   ```

   第一行只預覽，第二行才刪除。

### 2.5 定期更新（歇業、搬遷、座標、新店）

歇業、暫停營業、恢復營業和座標每月會自動更新一次，說明在 [monthly-refresh.md](monthly-refresh.md)。下面是手動流程，用來寫入查證過的搬遷和新店。

先下載臺南市門牌坐標資料，放到 `data/doorplate/tainan.csv`（已加入 `.gitignore`）。下載頁：<https://data.gov.tw/dataset/120044>，每年更新一次。匯入和更新腳本都用它核對「地址」和「座標」是否指向同一個地方。

```bash
# 1. 完整備份到 repo 以外（~/Coffee-Pocket-backups/<時間>/）
uv run python -m coffee_pocket.agents.maintenance.backup_db

# 2. 只列差異，不寫入
uv run python -m coffee_pocket.agents.prepare.refresh_cafes --batch data/refresh/2027-01.json

# 3. 抽查沒問題再寫入；可以重跑，第二次應該是 0 筆
uv run python -m coffee_pocket.agents.prepare.refresh_cafes --batch data/refresh/2027-01.json --apply

# 還原 cafes（先預覽，加 --apply 才寫入；備份後新增的店會隱藏，不會刪除）
uv run python -m coffee_pocket.agents.maintenance.backup_db --restore-cafes <備份資料夾>
```

- 批次檔放人工核對過的搬遷和新店，每筆都要有公開來源 `source_url`。
- 超過 20% 的店會被標為歇業，或有座標落在臺南市外時，腳本會拒絕寫入。
- 歇業只改 `business_status`，不刪資料列，收藏和投票都會留著。列表、地圖、搜尋只顯示營業中的店。
- 查不到、或 place id 指到別的地址時，只列在 `review:*`，不會改資料。
- 每家店會呼叫一次 Places Details。Google 的回應只在記憶體裡用來核對 place id 和營業狀態，地址與座標不會寫進資料庫。
- `cafenomad` 只新增沒看過的店，不會蓋掉既有的名稱、地址和座標。

資料來源標示：門牌坐標為臺南市政府民政局提供，依政府資料開放授權條款第 1 版使用；部分新店資料來自 © OpenStreetMap contributors（ODbL）與 Cafe Nomad。

### 3. 生成拼音與 slug

咖啡廳名稱與資訊都確定後，為新店家產生 `name_pinyin` 與 `slug`，方便前端搜尋與路由使用：

```bash
uv run python -m coffee_pocket.agents.prepare.generate_pinyin
uv run python -m coffee_pocket.agents.prepare.generate_pinyin --apply
```

第一行只預覽，第二行才寫入資料庫。這一步必須等到**咖啡廳名稱更新完成**後再執行，否則會以舊名稱產生拼音。建議放在資料清理（Step 2）完成後跑，或是在資訊補充（Step 4）結束後補跑一次。

### 4. 資訊補充

最後再透過自動化工具補齊評論、營業資訊、評分、照片等內容。

```bash
uv run python -m coffee_pocket.agents.enrich.google_scraper --limit 5 --headful --update-cafe
```

常用模式：

```bash
# 第一次使用前，先登入 Google，讓瀏覽器保存登入狀態
uv run python -m coffee_pocket.agents.enrich.google_scraper --login

# 只補 Place ID，不爬評論
uv run python -m coffee_pocket.agents.enrich.google_scraper --resolve-only

# 跳過還沒有 google_place_id 的店家，只爬已確認的店
uv run python -m coffee_pocket.agents.enrich.google_scraper --no-missing --update-cafe
```

工具會把評論與店家資訊存到 `data/reviews/<google_place_id>.json`。加上 `--update-cafe` 時，也會把可用的店家資訊寫回 `cafes`。

v2.0 變動：

- 預設改抓 **「最相關」** (`--sort relevance`)，每店最多 **200 筆**評論（`MAX_REVIEWS_DEFAULT=200`）。
- 想改回「最新」可加 `--sort newest`。

#### 4.1 補齊圖庫（gallery）

`google_scraper` 只會把第一張封面圖寫進 `cafes.cover_image_url`。若要前端詳細頁的橫向圖庫，要另外跑 `google_photos_scraper`，它會點開照片頁的「全部」tab，從上往下抓 15 張：

- 第 1 張 → `cafes.cover_image_url`（覆蓋原本的封面，確保跟圖庫第一張一致）
- 第 2–15 張 → `cafes.photos`（jsonb 陣列，每筆 `{"url": ..., "source": "r2", "kind": "all"}`）

所有圖會以 WebP 上傳到 R2，key 為 `cafes/<place_id>.webp`（cover）與 `cafes/<place_id>/<1..14>.webp`（gallery）。重跑時同 key 直接覆寫，不會留孤兒檔。

```bash
# 跑一間驗證（不寫資料庫、只印抓到的 URL）
uv run python -m coffee_pocket.agents.enrich.google_photos_scraper --cafe-id <uuid> --dry-run --headful

# 真的寫回去
uv run python -m coffee_pocket.agents.enrich.google_photos_scraper --cafe-id <uuid>

# 跑「整個資料庫還沒抓過圖庫」的店(預設只挑 photos 內還沒有 kind="all" 的列)
uv run python -m coffee_pocket.agents.enrich.google_photos_scraper

# 批次:跑 limit N 家
uv run python -m coffee_pocket.agents.enrich.google_photos_scraper --limit 5

# 已經有圖庫的店也重新抓一次
uv run python -m coffee_pocket.agents.enrich.google_photos_scraper --rescrape --limit 10

# 不用查資料庫,直接用 place_id 或 Google Maps URL 試（會強制 dry-run）
uv run python -m coffee_pocket.agents.enrich.google_photos_scraper --place-id <place_id>
uv run python -m coffee_pocket.agents.enrich.google_photos_scraper --url "https://maps.google.com/?cid=..."
```

腳本與 `google_scraper` 共用同一個 Playwright persistent profile，所以登入狀態是共享的；如果還沒登入，先用 `google_scraper --login` 跑一次。失敗（找不到照片按鈕、tab DOM 變動等）只會 log 警告並跳過，不會擋住其他店；後端 worker 也把這步設為非阻塞，photos 沒進來不影響評論／標籤的後續處理。

### 4. 評論語意萃取（LLM）

爬蟲拿到的 Google 評論、手動匯入的 Instagram 貼文都是原始文字，需要透過 LLM 抽出結構化標籤（是否有插座、是否適合讀書 / 討論 / 多人聊天、是否可訂位、限時規則⋯⋯）。這一步會把訊號寫進 `reviews_raw.extracted_signals`。

目前支援的標籤定義在 [`specs/semantic_layer.yaml`](../specs/semantic_layer.yaml)，prompt 與 schema 在 [`src/coffee_pocket/agents/process/google_places.py`](../src/coffee_pocket/agents/process/google_places.py)。Cafe Nomad 來源不需要跑 LLM（它的欄位本身就是結構化的，由 `sources/cafenomad.py` 直接映射）。

1. 處理 Google 評論（讀取 `data/reviews/*.json`）：

   ```bash
   # 只處理還沒抽過 signals 的評論
   uv run python -m coffee_pocket.agents.process.google_extract

   # 想先試少量資料：
   uv run python -m coffee_pocket.agents.process.google_extract --limit 2

   # prompt 或 schema 更新後，要重新抽全部評論：
   uv run python -m coffee_pocket.agents.process.google_extract --reprocess

   # 只想 upsert 評論，不跑 LLM：
   uv run python -m coffee_pocket.agents.process.google_extract --no-llm
   ```

2. 處理 Instagram 貼文（讀取 `data/ig/*.txt`）：

   ```bash
   # 只抽還沒處理過的貼文
   uv run python -m coffee_pocket.agents.sources.instagram_extract

   # 先預覽匹配結果，不寫資料庫：
   uv run python -m coffee_pocket.agents.sources.instagram_extract --dry-run

   # 重新抽全部
   uv run python -m coffee_pocket.agents.sources.instagram_extract --reprocess
   ```

跑這一步需要 `OPENAI_API_KEY`（或 `OPENROUTER_API_KEY`，視 `llm.py` 設定）。失敗的批次會寫到 `dead_letter` 表，方便事後追查。

### 6. 標籤彙整（Semantic Layer）

最後把多個來源（cafe_nomad 結構化欄位 + Google / IG 的 LLM signals）彙整成最終的 `cafe_tags` 與 `tag_evidence`：

```bash
# 全部咖啡廳
uv run python -m coffee_pocket.agents.process.semantic

# 只跑某一家驗證
uv run python -m coffee_pocket.agents.process.semantic --cafe-id <cafe-uuid>

# 先試少量
uv run python -m coffee_pocket.agents.process.semantic --limit 5
```

v2.0 標籤體系（2026-05 改版）：

- 覆蓋率類（互斥：`*_most` 為 True 時 `*_few` 不寫入）
  - `socket_most` / `socket_few`
  - `large_table_most` / `large_table_few`
- 新增 boolean：`wifi_available`、`high_cp_value`、`scooter_parking_easy`、`car_parking_easy`、`has_resident_cat`、`has_resident_dog`
- 既有 boolean：`reservable`、`outdoor_seating`
- Score（0–100）：`study_friendly`、`discussion_friendly`、`group_chat_friendly`
- Structured：`time_limit`（**只保留 status**：`unlimited` / `limited` / `conditional`，不再記錄 `duration_minutes`）
- 廢棄（pipeline 不再寫入，DB 舊資料保留）：`socket_available`、`pet_friendly`

彙整邏輯：

- Boolean 標籤：需「**正向證據數 ≥ N** 且 **正向 / 該店 Google+IG 評論總數 ≥ R**」才成立。預設 N=2、R=15%；`has_resident_*` R=10%；`reservable`/`outdoor_seating` 仍是 1 筆即可。社群編輯永遠覆寫。
- `high_cp_value`：採「正向佔比 ≥ 0.6」規則（一半一半 → False），需 ≥ 2 筆證據。
- Score 標籤：正負訊號加總，clip 到 0–100。
- Structured `time_limit`：依來源優先順序取 canonical value。
- 已被 community 鎖定的標籤（`locked_by_community=true`）不會被自動覆寫。

注意：cafe_nomad 來源沒有「訂位」、「多人聊天」相關欄位，所以這兩個標籤只會在有 Google / IG 訊號的咖啡廳上產生。`noise_level` 三個來源都遵循同一方向（**5 = 最安靜，1 = 最吵**）。

## `src` 腳本分類

`src/coffee_pocket/agents` 已依階段拆成子資料夾：

```text
agents/
  sources/      # Step 1：資料來源匯入
  prepare/      # Step 2：Place ID 更新、重複檢查、清理
  enrich/       # Step 3：資訊補充
  process/      # LLM / semantic 處理
  maintenance/  # 一次性修復與稽核工具
  shared/       # 跨階段共用工具
```

### 現行主流程

| 階段 | 檔案 | 用途 | 狀態 |
| --- | --- | --- | --- |
| 1. 取得資料與匯入 | `src/coffee_pocket/agents/sources/cafenomad.py` | 抓 Cafe Nomad 臺南資料，寫入 `cafes` / `reviews_raw` | 使用中 |
| 1. 取得資料與匯入 | `src/coffee_pocket/agents/sources/candidates.py` | 從 Cafe Nomad、OpenStreetMap 找新店候選，只列清單 | 使用中 |
| 1. 取得資料與匯入 | `src/coffee_pocket/agents/sources/tainan_list.py` | 匯入 Google Maps 臺南清單 | 使用中 |
| 1. 取得資料與匯入 | `src/coffee_pocket/agents/sources/insert_manual_cafes.py` | 匯入手動整理的 IG / 人工清單 | 使用中 |
| 2. 資料更新與清理 | `src/coffee_pocket/agents/prepare/recheck_place_ids.py` | 用 Places API 更新名稱、Place ID，並標記可疑重複 | 使用中 |
| 2. 資料更新與清理 | `src/coffee_pocket/agents/prepare/refresh_cafes.py` | 更新歇業狀態、搬遷、座標，並加入新店 | 使用中 |
| 2. 資料更新與清理 | `src/coffee_pocket/agents/prepare/monthly_refresh.py` | 每月自動更新，在 Cloud Run Job 執行 | 使用中 |
| 2. 資料更新與清理 | `src/coffee_pocket/agents/prepare/dedupe_cafes.py` | 互動式檢查重複店家，標記 `duplicate_of` | 使用中 |
| 2. 資料更新與清理 | `src/coffee_pocket/agents/prepare/cleanup_cafes.py` | 刪除 `not_found` 與 `duplicate_of` 資料 | 使用中 |
| 2. 資料更新與清理 | `src/coffee_pocket/agents/prepare/generate_pinyin.py` | 為新店家產生 `name_pinyin` 與 `slug` | 使用中 |
| 3. 資訊補充 | `src/coffee_pocket/agents/enrich/google_scraper.py` | 補齊評論與店家資訊 | 使用中 |
| 3. 資訊補充 | `src/coffee_pocket/agents/enrich/google_photos_scraper.py` | 從「全部」抓 15 張照片，寫回 `cover_image_url` + `photos[14]` | 使用中 |
| 共用 | `src/coffee_pocket/agents/shared/places_lookup.py` | Places API 共用查詢工具 | 使用中，輔助模組 |
| 共用 | `src/coffee_pocket/agents/shared/doorplate.py` | 用門牌資料查座標、核對地址 | 使用中，輔助模組 |
| 維護 | `src/coffee_pocket/agents/maintenance/backup_db.py` | 備份全部資料表、還原 `cafes` | 使用中 |
| 共用 | `src/coffee_pocket/storage.py` | 上傳店家封面與圖庫照片到 R2（WebP） | 使用中，輔助模組 |
| 共用 | `src/coffee_pocket/config.py` / `db.py` | 環境變數與 Supabase 連線 | 使用中，基礎模組 |

### LLM / Semantic 流程

| 檔案 | 用途 | 狀態 |
| --- | --- | --- |
| `src/coffee_pocket/agents/process/google_extract.py` | 讀取 `data/reviews/*.json`，把評論寫入 `reviews_raw` 並跑 LLM 抽 signals | 使用中（Step 5） |
| `src/coffee_pocket/agents/sources/instagram_extract.py` | 讀取 `data/ig/*.txt`，匹配店家後跑 LLM 抽 signals | 使用中（Step 5） |
| `src/coffee_pocket/agents/process/semantic.py` | 彙整 `reviews_raw.extracted_signals` 成 `cafe_tags` / `tag_evidence` | 使用中（Step 6） |
| `src/coffee_pocket/agents/process/google_places.py` | 共用 LLM schema / prompt（`Signal` model + `SYSTEM_PROMPT`），舊版一站式流程已停用 | 作為 schema / prompt 來源，被 `google_extract` 與 `instagram_extract` 共用 |
| `src/coffee_pocket/llm.py` | LLM JSON helper | 使用中 |

### 一次性修復或稽核工具

這些檔案不是日常流程的一部分，先保留，避免之後需要追查資料修復歷史時找不到工具。

| 檔案 | 用途 | 狀態 |
| --- | --- | --- |
| `src/coffee_pocket/agents/maintenance/audit_place_matches.py` | 稽核既有 `google_place_id` 是否疑似配錯店 | 必要時才跑 |
| `src/coffee_pocket/agents/maintenance/restore_dedup_cafe_nomad.py` | 還原 dedupe 後遺失的 Cafe Nomad 資料 | 一次性修復 |
| `src/coffee_pocket/agents/maintenance/restore_post_dedup.py` | 修復 dedupe 後被覆寫 / 被刪光的資料 | 一次性修復 |

### 依賴關係

- `sources/tainan_list.py` 會共用 `enrich/google_scraper.py` 裡的瀏覽器啟動工具。
- `sources/insert_manual_cafes.py`、`prepare/recheck_place_ids.py`、`enrich/google_scraper.py`、`maintenance/audit_place_matches.py` 都依賴 `shared/places_lookup.py`。
- `maintenance/restore_dedup_cafe_nomad.py` 依賴 `sources/cafenomad.py`。
- `maintenance/restore_post_dedup.py` 依賴 `sources/cafenomad.py`、`shared/places_lookup.py`、`process/semantic.py`。
- `sources/instagram_extract.py` 與 `process/google_extract.py` 仍引用 `process/google_places.py` 的 LLM schema / prompt；目前主流程暫停 LLM 時不要跑。

## 建議保留與刪除

保留：

- 現行主流程腳本。
- Places API 共用工具與 Supabase / R2 基礎模組。
- 一次性修復腳本，因為它們記錄了資料修復邏輯，日後查問題可能用得到。

暫時不要跑：

- `agents/process/google_places.py`（一站式舊流程，仍保留 schema / prompt 給其他 process 腳本共用）

可以直接清掉：

- `__pycache__/`
- `*.pyc`
- 本機臨時 log，但 `data/audit/*.log` 若需要追查歷史可先保留。

## 環境設定

需要的環境變數可參考 `.env.example`：

```bash
SUPABASE_URL=
SUPABASE_SERVICE_ROLE_KEY=
SUPABASE_ANON_KEY=
GOOGLE_PLACES_API_KEY=
OPENROUTER_API_KEY=
OPENROUTER_MODEL=
```

- `GOOGLE_PLACES_API_KEY`：`agents/prepare/recheck_place_ids.py` 與 `agents/enrich/google_scraper.py` 的 Place ID 補齊會用到。
- `OPENAI_API_KEY` / `OPENROUTER_API_KEY`：Step 5（`google_extract` / `instagram_extract`）跑 LLM 才需要；只跑 Step 1–4 可以不填。

## 檢查方式

地址與座標的規則有單元測試，不需要網路或資料庫：

```bash
uv run python -m unittest discover -s tests
```

其他腳本用模組匯入檢查，確認路徑與依賴都能載入：

```bash
uv run python - <<'PY'
import importlib

modules = [
    "coffee_pocket.agents.sources.cafenomad",
    "coffee_pocket.agents.sources.tainan_list",
    "coffee_pocket.agents.sources.insert_manual_cafes",
    "coffee_pocket.agents.prepare.recheck_place_ids",
    "coffee_pocket.agents.prepare.dedupe_cafes",
    "coffee_pocket.agents.prepare.cleanup_cafes",
    "coffee_pocket.agents.prepare.generate_pinyin",
    "coffee_pocket.agents.enrich.google_scraper",
    "coffee_pocket.agents.enrich.google_photos_scraper",
    "coffee_pocket.agents.shared.places_lookup",
    "coffee_pocket.agents.process.google_places",
    "coffee_pocket.agents.process.google_extract",
    "coffee_pocket.agents.process.semantic",
    "coffee_pocket.agents.sources.instagram_extract",
    "coffee_pocket.agents.maintenance.audit_place_matches",
    "coffee_pocket.agents.maintenance.restore_dedup_cafe_nomad",
    "coffee_pocket.agents.maintenance.restore_post_dedup",
]

for name in modules:
    importlib.import_module(name)

print("ok")
PY
```
