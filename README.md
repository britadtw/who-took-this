# 這張誰拍的？

免登入、給 3～12 位朋友的照片聚會遊戲。每人交一張自己拍的照片和一句故事，大家猜完，房主才翻開作者。最後一張改成口頭猜故事。

[開啟遊戲](https://who-took-this.britad.com/) · [管理後台](https://who-took-this.britad.com/admin)

開桌時會抽出三個照片主題，也可瀏覽六類共 72 題、再抽一組或自行改題。完賽後可查看本局與跨局累計的猜題成績；房主按「再玩一局」後，同桌玩家會自動回到收照片畫面。續局沿用原連結、座位、累計分數與到期時間，清除上一局的照片與故事。

## 本機試玩

需要 Node.js 22.13 以上，使用內建 SQLite，無須安裝套件。

```sh
npm start
```

在同一個 Wi-Fi 的手機上開終端機列出的區網網址，從該網址開房，複製邀請到 LINE。電腦單機試玩可開 http://localhost:3237 ，首頁有獨立示範。若從 localhost 開房，邀請優先帶入可找到的私人 IPv4 位址；如有多張網卡，直接從手機可達的區網網址開桌。

正常上傳流程透過瀏覽器解碼影像，長邊縮至 1280px，再以 Canvas 重新輸出 JPEG；不傳原始檔名或原始 EXIF。支援的相簿格式依裝置瀏覽器而定，無法解碼時可改用 JPG、PNG 或截圖。

房間預設 24 小時到期，屆時 API 停止讀取；服務啟動時與每分鐘刪除過期房間及照片。房主可在大廳及結束頁立即刪除。一般邀請可加入尚未開場的房間，個人身分存在該瀏覽器。房主備份連結只交給房主自己。每 1.5 秒同步一次，玩家重整後回到最新一輪。

## 執行環境

- `PORT` 預設 3237，`HOST` 預設 0.0.0.0。只限本機時可指定 127.0.0.1。
- `PHOTO_DB` 預設 data/rooms.sqlite。Docker 持久化請掛載可供 node 使用者寫入的 /app/data。
- `PUBLIC_ORIGIN` 為部署後完整來源網址，例如 https://photos.example.com，供 LINE 預覽圖片使用。跨網路試玩需要一個手機能連上的 HTTPS 網址。
- `MIN_FREE_GB` 是磁碟至少要留多少 GB，預設 1；低於這個數就暫停收照片。同一個網路每小時最多開 60 桌、每天最多交 1 GB 照片。
- 登入失敗和用量依 `CF-Connecting-IP` 區分訪客。`TRUST_PROXY=1` 僅在部署於受信任反向代理（如 nginx）後方時啟用，讓後台登入失敗限流改依 `X-Forwarded-For` 區分來源 IP。
- `npm test` 執行遊戲規則與 HTTP 整合測試。
- 首頁泡麵照片為 AI 生成的虛構遊戲示範。玩家照片僅在房間內顯示。

[完整企劃與試玩判準](docs/concept.md)

## 營運後台

開啟 `/admin`，用 `ADMIN_PASSWORD` 登入。直接執行 Node 也接受別名 `ADMIN_TOKEN`。兩者皆未設定時，後台頁面與 API 回應 404。開發機的 `npm start` 會載入專案內的 `.env.local`，可將密碼存成一行 `ADMIN_PASSWORD=你的隨機密碼`。登入有效 12 小時，登出或重啟服務會撤銷工作階段。

- **即時房況**列出現存房間、進行中的回合，以及近 30 秒有同步的玩家和房間。部署前可查看是否有人正在玩。
- **近 14 天營運**依台灣日期統計首頁及邀請頁瀏覽、開桌、開場與完賽次數。各階段按發生當日計數，統計從升級後開始，刪房後保留匿名總數。
- **房間管理**可按主題、房號或階段搜尋，查看人數、照片數、回合與到期時間，逐桌刪除，或先預覽再清理已完賽／過期房間。
- **快照**可下載當下的 SQLite 資料庫。快照包含當時有效的房間、私人照片及身分憑證，獨立於線上房間的 24 小時清除機制。還原時先停服務，保存現有資料卷，再用快照替換 `/app/data/rooms.sqlite`，確認檔案可由容器的 node 使用者讀寫後重啟。逾期房間會在啟動時清除。

## 部署到家用主機

**GitHub Actions** 使用與其他三個作品相同的共用部署 action。PR 在 GitHub 託管的 Ubuntu 執行語法檢查與測試。推送 main 或從 main 手動觸發且驗證成功後，才在 self-hosted runner 建置、替換容器與等待健康檢查。

1. 在獨立 repo 設定 self-hosted runner，並確認主機有 Docker、共用 action 需要的權限，以及 nginx 使用的 `main_network`。
2. 在 Repo Secrets 設定 `ADMIN_PASSWORD`；如使用既有部署通知，沿用 `TELEGRAM_BOT_TOKEN` 和 `TELEGRAM_CHAT_ID`。
3. 預設規劃為主機埠 `3516`、容器埠 `3237`、公開來源 `https://who-took-this.britad.com`。可用 Repo Variables `HOST_PORT`、`PUBLIC_ORIGIN` 覆寫。網域與主機埠須在實際主機配置。
4. nginx 在 `main_network` 將該網域轉給 `http://who-took-this:3237`，保留 Host 並傳遞 X-Forwarded-Proto；沿用主機現有的 HTTPS 或 Cloudflare Tunnel 入口。部署動作掛載 `who-took-this-data:/app/data`。
5. 驗證公開路徑 `/api/health`、`/admin` 與邀請預覽網址，再從不同網路的兩支手機加入同一桌。容器的 HEALTHCHECK 同時檢查 HTTP 與 SQLite 是否可讀。

**手動 Compose** 可在有 Docker 的主機測試相同映像。複製 `.env.example` 為 `.env`，設定 `ADMIN_PASSWORD`、上線網址 `PUBLIC_ORIGIN`，執行：

```sh
docker compose up -d --build --wait
docker compose ps
```

預設入口為 http://127.0.0.1:3516 ，適合主機上的反向代理或 Tunnel。需要區網直接連入時可在 `.env` 設定 `HOST_BIND=0.0.0.0`。Compose 掛載與 Actions 同名的持久資料卷；同一主機擇一方式管理服務。更換版本或重啟時保留資料卷。

## 搜尋與 AI 收錄

- 公開頁只有首頁 `/`：伺服器把 `public/home.html` 的玩法、範例、FAQ 與 JSON-LD 插入首頁，並輸出 canonical 與可索引的 robots 標記。FAQ 結構化資料必須和頁面上的問答逐字一致，測試會檢查。
- `/robots.txt`、`/sitemap.xml`、`/llms.txt` 由 `server.mjs` 產生，網址來源為 `PUBLIC_ORIGIN`。
- 私人路由：房間頁 `/r/:id`（含失效頁）與 `/admin` 回傳 `noindex`，不列入 sitemap，也不輸出首頁的說明區塊。
- 修改人數、題庫數量或照片保存時間時，同步更新 `public/home.html` 與 `server.mjs` 的 `llms.txt`。

## 首頁廣告

正式站只在不含查詢參數與片段的首頁啟用一則手動 AdSense 廣告。版位在公開介紹和常見問題之間，捲動接近才由 `public/home-ad.js` 載入。維持 britad.com 的自動廣告關閉。測試時攔截 Google 廣告請求，不點擊廣告。
