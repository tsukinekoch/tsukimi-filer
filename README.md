# Tsukimi

Windows 向けの高速ファイラー。人が普段使いするための画面と、Claude などの AI エージェントが使うための CLI / MCP サーバーを、同じファイル操作エンジンの上に載せる。

## 構成

| クレート | 役割 |
| --- | --- |
| `tsukimi-core` | ファイル操作エンジン。すべての変更はここを通り、操作ログ（journal）に記録され、Undo できる |
| `tsukimi-cli` | `tsukimi` コマンド。結果を JSON で返すので、スクリプトや AI から扱える |
| （予定）`tsukimi-mcp` | MCP サーバー。core の機能を AI のツールとして公開する |
| （予定）`tsukimi-app` | Tauri の常駐型 GUI。エクスプローラーの代わりにフォルダを開く |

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

## 今後

- MCP サーバー（`rmcp`）
- Tauri GUI（常駐、タブ、容量列、テーマの即時切り替え、透過画像のチェック柄背景）
- 重い処理とシェル拡張を UI スレッドから切り離す
- ドライブごとのゴミ箱（別ドライブへのコピーを避ける）
- フォルダを開く既定アプリ / Win+E の置き換え
