# Tsukimi

Windows 向けの高速ファイラー。人が普段使いするための画面と、Claude などの AI エージェントが使うための CLI / MCP サーバーを、同じファイル操作エンジンの上に載せる。

## 構成

| クレート | 役割 |
| --- | --- |
| `tsukimi-core` | ファイル操作エンジン。すべての変更はここを通り、操作ログ（journal）に記録され、Undo できる |
| `tsukimi-cli` | `tsukimi` コマンド。結果を JSON で返すので、スクリプトや AI から扱える |
| （予定）`tsukimi-mcp` | MCP サーバー。core の機能を AI のツールとして公開する |
| `tsukimi-app` | Tauri の GUI（お試し版）。タブ、フォルダ容量の列、テーマの即時切り替え |

## 安全の考え方

AI にはすべての操作を許す。そのかわり、すべてを取り返せる状態に保つ。

- 変更は `journal.jsonl` に追記され、`undo` で巻き戻せる（巻き戻し自体も記録される）
- 削除は Tsukimi 独自のゴミ箱へ移動するだけ。容量超過で黙って消えることはない
- 既存ファイルを上書きしない
- journal とゴミ箱が入ったデータフォルダは、人間からも AI からも操作できない
- `--root` を指定したときは、シンボリックリンクや `..` を解決してから範囲を判定する。`C:\work` を許可しても `C:\work-secret` には届かない

## CLI

```sh
tsukimi ls C:\Users\me\Downloads
tsukimi size C:\Users\me\Downloads          # フォルダ容量を並列計算
tsukimi --agent claude trash C:\tmp\old.zip  # AI の操作として記録
tsukimi undo                                 # 直前の操作を取り消す
tsukimi log --limit 20
```

データフォルダは `TSUKIMI_DATA_DIR`、なければ `%LOCALAPPDATA%\tsukimi`。

## GUI の操作

| キー | 動作 |
| --- | --- |
| Ctrl+T / Ctrl+W | タブを開く / 閉じる（中クリックでも閉じる） |
| Ctrl+Tab / Ctrl+Shift+Tab, Ctrl+1〜9 | タブ移動 |
| Enter / ダブルクリック | 開く（フォルダの中クリックは新しいタブ） |
| Alt+← / Alt+→ / Alt+↑, Backspace | 戻る / 進む / 上へ |
| Delete | Tsukimi のゴミ箱へ |
| F2 / Ctrl+Shift+N | 名前の変更 / 新しいフォルダ |
| Ctrl+Z | 直前の操作を取り消す |
| Ctrl+L / F5 | アドレス欄 / 再読み込み |

UI スレッドはディスクを一切待たない。読み込みはタブごとに番号を持ち、遅れて届いた古い結果は捨てる。タブ切り替えは何も待たないので、遅いドライブを開いているタブがあっても他のタブは固まらない。

## Windows で試す

GitHub Actions の最新の `ci` 実行から `tsukimi-windows` をダウンロードし、`tsukimi-app.exe` を起動する。WebView2（Windows 11 は標準搭載）が必要。

## 今後

- MCP サーバー（`rmcp`）
- GUI: 常駐とトレイ、画像プレビュー（透過はチェック柄背景）、コピー/貼り付け、右クリックメニュー
- 重い処理とシェル拡張を UI スレッドから切り離す
- ドライブごとのゴミ箱（別ドライブへのコピーを避ける）
- フォルダを開く既定アプリ / Win+E の置き換え
