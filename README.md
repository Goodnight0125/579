# 世界圈 · 武器球對決

這是一個用 HTML、React、Tailwind CSS 和 Canvas 製作的 2D 自動戰鬥遊戲。

## 啟動方式

1. 安裝 Node.js。
2. 在這個資料夾執行：

```bash
node server.js
```

3. 用瀏覽器打開：

```text
http://127.0.0.1:3000
```

## 檔案說明

- `index.html`：網頁入口，載入 React、Tailwind、Babel 和遊戲腳本。
- `styles.css`：全域樣式。
- `core.js`：共用工具、圖示、音效與遊戲輔助函式。
- `roster.js`：角色資料、陣營、技能與特殊邏輯。
- `app.js`：主要 UI、Canvas 繪製、遊戲模式與戰鬥流程。
- `server.js`：本機靜態伺服器。

## 玩法概念

選擇不同角色球，啟動對戰後角色會自動移動、碰撞、施放技能和發射投射物，直到分出勝負。
