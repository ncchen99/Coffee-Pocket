# 每月自動更新店家資料

每月 2 日 04:30（台北時間），Cloud Scheduler 會啟動 Cloud Run Job `cafe-refresh`，核對所有店家的營業狀態和座標。一次約 1 到 2 分鐘，上限 20 分鐘，不受 Supabase Edge Function 的執行時間限制。

選 2 日是因為 Google 在美國太平洋時間的每月 1 日重置 Places 免費額度，台北的 1 日清晨還算在上個月。

同專案的 `supabase-keepalive` 負責避免資料庫閒置暫停，和這個任務無關，兩個都要留著。

## 會做什麼

1. 取得鎖。如果已經有另一份在執行，這次直接結束。
2. 用 place id 向 Places API 查每家店，每次執行最多 600 次呼叫（含重試）。
3. 算出差異，檢查門檻。
4. 把所有資料表備份到私有的 Cloud Storage。
5. 寫入，再讀一次確認結果和預期相同。
6. 寫出報告。

| 情況 | 處理 |
| --- | --- |
| 來源明確標示永久歇業、暫停營業、恢復營業，而且店名和位置都對得上 | 自動更新 |
| 座標離地址的門牌超過 80 公尺 | 自動改用門牌座標 |
| 店名對不上、place id 指到別的地址或外縣市、place id 失效 | 只列入待確認 |
| 已標永久歇業的店又顯示營業中 | 只列入待確認 |
| Cafe Nomad、OpenStreetMap 上有，但資料庫沒有的店 | 只列入新店候選 |

出現以下任一情況，整批都不寫入，job 會失敗並寄信：

- 新標永久歇業超過 5 家，或超過營業中店家的 2%
- 會從列表消失的店（歇業加暫停營業）超過 10 家
- 更新超過 20 家
- 有座標落在臺南市外
- 超過 5% 的店查詢失敗
- 備份失敗，或備份的店家數少於資料庫

Google 回傳的店名和位置只在記憶體裡比對，不會寫進資料庫、報告或 log。報告改附 Google 地圖連結，要看對方的資料請點進去。

## 看結果

用專案 Owner 的 Google 帳號開啟：<https://storage.cloud.google.com/coffee-pocket-496808-cafe-refresh/reports/latest.md>

報告有各類筆數、待確認清單和新店候選，第一次出現的項目會標【新】。同樣的內容也在 [Cloud Run 的執行記錄](https://console.cloud.google.com/run/jobs/details/asia-northeast1/cafe-refresh/executions?project=coffee-pocket-496808)裡。

失敗時，Cloud Monitoring 的「每月資料更新失敗（cafe-refresh）」會寄信到 Owner 的信箱。job 沒有成功啟動也會通知。成功時不寄信。

## 處理待確認和新店

查證後，把搬遷或新店寫進 `data/refresh/` 的批次檔，再照 [data-pipeline.md 的 2.5 節](data-pipeline.md)手動執行。每月任務不會讀批次檔。

## 暫停、手動執行、調整時間

```bash
source services/refresh/env.sh

# 暫停與恢復
gcloud scheduler jobs pause  $JOB --location $REGION
gcloud scheduler jobs resume $JOB --location $REGION

# 手動執行：只預覽
gcloud run jobs execute $JOB --region $REGION --args=--dry-run --wait
# 手動執行：通過門檻就寫入
gcloud run jobs execute $JOB --region $REGION --wait
# 測試門檻和通知：假裝有 6 家歇業，不呼叫 Places，也不會寫入
gcloud run jobs execute $JOB --region $REGION --args=--apply,--simulate-closed=6 --wait

# 調整時間
gcloud scheduler jobs update http $JOB --location $REGION --schedule="30 4 2 * *"
```

如果歇業真的超過門檻，先看報告確認每一家，再用 `refresh_cafes --apply` 在本機寫入（它的上限是 20%），不要放寬每月任務的門檻。

## 還原

備份在 `gs://coffee-pocket-496808-cafe-refresh/backups/`，保留 90 天，刪除後 Cloud Storage 還會再留 7 天。裡面有使用者資料，用完請刪掉本機的副本。

```bash
source services/refresh/env.sh
mkdir -m 700 /tmp/cafe-restore
gcloud storage ls gs://$BUCKET/backups/
gcloud storage cp gs://$BUCKET/backups/<時間>.tar.gz /tmp/cafe-restore/
tar xzf /tmp/cafe-restore/<時間>.tar.gz -C /tmp/cafe-restore

uv run python -m coffee_pocket.agents.maintenance.backup_db --restore-cafes /tmp/cafe-restore/<時間>           # 先預覽
uv run python -m coffee_pocket.agents.maintenance.backup_db --restore-cafes /tmp/cafe-restore/<時間> --apply
rm -r /tmp/cafe-restore
```

還原指令只處理 `cafes`，因為每月任務只會改這張表。它會把備份之後的所有變更都蓋回去，包括使用者在這段期間的編輯，所以先看預覽。備份後才新增的店會隱藏，不會刪除。

## 部署與維護

| 檔案 | 用途 |
| --- | --- |
| `services/refresh/setup.sh` | 第一次建立雲端資源，可以重跑 |
| `services/refresh/deploy.sh` | 改程式後重新建置並更新 job |
| `services/refresh/env.sh` | 專案、地區、名稱、排程時間 |
| `services/refresh/alert-policy.json` | 失敗警示的設定 |
| `src/coffee_pocket/agents/prepare/monthly_refresh.py` | 每月任務本體，門檻在 `MONTHLY_LIMITS` |

- 合併到 main 不會自動部署 job，要在本機執行 `services/refresh/deploy.sh`。需要 Docker 和 `gcloud` 登入。
- 門牌資料包在映像檔裡。臺南市每年更新一次，下載新的 CSV 後重新部署。
- 換 Supabase service role key 或 Places key 時，新增 secret 版本並停用舊的：
  `gcloud secrets versions add supabase-service-role-key --data-file=-`（從標準輸入貼上，不要留在指令紀錄裡）。
- 執行身分 `cafe-refresh` 只能讀這兩個 secret、在 `backups/` 新增檔案，以及讀寫 `state/` 和 `reports/`。它讀不到也刪不掉備份。`cafe-refresh-scheduler` 只能啟動這個 job。

## 費用

預估每月約 US$0.10 到 0.15，依 2027-01-02 的官方定價：

- Cloud Scheduler：第 4 個 job，US$0.10。每個帳單帳戶前 3 個免費。
- Places Details Pro：每月約 330 次，每月前 5,000 次免費。
- Cloud Run：每月約 120 vCPU 秒，免費額度是 240,000。
- Secret Manager：2 個版本，前 6 個免費。Artifact Registry：約 0.2 GB，前 0.5 GB 免費。
- Cloud Storage：約 4 份備份，共 50 MB 左右，不到 US$0.01。
- 失敗警示：目前免費。Google 預告最早 2027-09-01 起，每個警示條件每月收 US$0.35。
