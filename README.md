# Tsukimi

Windows 向けの高速ファイラー。人が普段使いするための画面と、Claude などの AI エージェントが使うための CLI / MCP サーバーを、同じファイル操作エンジンの上に載せる。

## 構成

| クレート | 役割 |
| --- | --- |
| `tsukimi-core` | ファイル操作エンジン。すべての変更はここを通り、操作ログ（journal）に記録され、Undo できる |
| `tsukimi-cli` | `tsukimi` コマンド。結果を JSON で返すので、スクリプトや AI から扱える |
| `tsukimi-mcp` | MCP サーバー（stdio）。core の機能を AI のツールとして公開する |
| `tsukimi-app` | Tauri の GUI（お試し版）。タブ、フォルダ容量の列、表示切り替え（詳細・一覧・ボックス）、横に詳細、検索、一括リネーム、見た目のカスタマイズ |

## 安全の考え方

AI にはすべての操作を許す。そのかわり、すべてを取り返せる状態に保つ。

- 変更は `journal.jsonl` に追記され、`undo` で巻き戻せる（巻き戻し自体も記録される）
- 削除は Tsukimi 独自のゴミ箱へ移動するだけ。容量超過で黙って消えることはない
- 既存ファイルを上書きしない
- journal とゴミ箱が入ったデータフォルダは、人間からも AI からも操作できない
- GUI・CLI・MCP が同じデータフォルダを使うので、操作ログと Undo は共通。変更はプロセスをまたぐロックで 1 つずつ行う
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

## MCP サーバー

AI（Claude Code など）から Tsukimi の操作を道具として使う。変更はすべて journal に「どの AI がやったか」付きで残り、GUI の Ctrl+Z や `tsukimi undo` からも戻せる。

```sh
# Claude Code に登録する例（範囲を作業フォルダに絞る）
claude mcp add tsukimi -- C:\path\to\tsukimi-mcp.exe --agent claude --root C:\Users\me\work
```

| ツール | 内容 |
| --- | --- |
| `list_dir` / `stat` / `folder_size` / `search` / `history` | 読むだけ |
| `make_dir` / `move_path` / `copy_path` / `rename` | 変更（上書きはしない、`rename` はまとめて 1 回で戻せる） |
| `trash` | Tsukimi のゴミ箱へ（消えない） |
| `undo` | id 指定でその操作を、id なしなら**その AI 自身の**直前の操作を戻す。人の操作は戻さない |

`--root` を付けないと PC 全体に届く（起動時に警告を出す）。

## GUI の操作

| キー | 動作 |
| --- | --- |
| Ctrl+T / Ctrl+W | タブを開く / 閉じる（中クリックでも閉じる） |
| Ctrl+Tab / Ctrl+Shift+Tab, Ctrl+1〜9 | タブ移動 |
| Enter / ダブルクリック | 開く（フォルダの中クリックは新しいタブ） |
| Alt+← / Alt+→ / Alt+↑, Backspace | 戻る / 進む / 上へ |
| Delete | Tsukimi のゴミ箱へ |
| Ctrl+C / Ctrl+X / Ctrl+V | コピー / 切り取り / 貼り付け（Windows ではエクスプローラーとの間でも使える）。名前がぶつかったら「置き換え・両方残す・とばす」を選べる |
| ドラッグ | フォルダやタブの上に落とすと移動（別のドライブならコピー。Ctrl でコピー、Shift で移動）。タブの上で少し待つとそのタブが開く |
| F2 / Ctrl+Shift+N | 名前の変更 / 新しいフォルダ |
| Ctrl+Z | 直前の操作を取り消す |
| Ctrl+L / F5 | アドレス欄 / 再読み込み |
| Ctrl+F | 検索（入力で今のフォルダを絞り込み、Enter でサブフォルダまで検索、Esc でやめる） |
| Ctrl+Shift+1 / 2 / 3 / 4 | 詳細 / 一覧 / ボックス / 大きいボックス表示（ツールバーの表示ボタンからも選べる） |
| Space | 大きく見る（← → で前後、Enter で開く、Space / Esc で閉じる） |
| Ctrl+P | 前に開いたフォルダへ名前の一部で飛ぶ（Ctrl+Enter で新しいタブ、Shift+Delete で候補から消す） |
| Alt+P | 横に詳細（選んだ画像・動画・文字ファイルの中身と大きさ・日付）を出す / しまう |
| （ボックス表示で）動画を1つ選んで1秒待つ | その箱の中で音なしで再生（何の動画か分かる）。画像はボックス表示なら最初から中身が見える |
| F2（複数選択時） | 一括リネーム（ルールは保存できる） |
| Ctrl+ホイール, Ctrl+- / Ctrl+= | 項目の大きさを変える（詳細・ボックス・大きいボックスで別々に覚える） |
| Ctrl+0 | 大きさを 100% に戻す |

- 列の幅はヘッダーの区切りをドラッグして変える
- サイドバーのカテゴリとショートカットは右クリックで編集、ドラッグで並べ替え。フォルダを一覧からドラッグしても追加できる
- 右上の歯車で設定（各部の色、背景画像、プリセット）。画像ファイルの右クリックから背景画像にもできる
- 設定は `%LOCALAPPDATA%\tsukimi\settings.json` に保存される

### 一括リネームのルール

`{name}` 元の名前（拡張子なし）、`{ext}` 拡張子（`.` 付き）、`{n}` 連番（桁数は自動）、`{n:3}` 3 桁の連番、`{date}` 更新日 `YYYYMMDD`、`{time}` 更新時刻 `HHMMSS`、`{parent}` フォルダ名、`{orig}` 元の名前そのまま。検索と置換（正規表現も可）は `{name}` に先に効く。名前がぶつかる・Windows で使えない名前になる場合は実行できない。まとめて 1 回の Ctrl+Z で戻せる。

UI スレッドはディスクを一切待たない。読み込みはタブごとに番号を持ち、遅れて届いた古い結果は捨てる。タブ切り替えは何も待たないので、遅いドライブを開いているタブがあっても他のタブは固まらない。

## Windows で試す

GitHub Actions の最新の `ci` 実行から `tsukimi-windows` をダウンロードし、`tsukimi-app.exe` を起動する。WebView2（Windows 11 は標準搭載）が必要。

## 今後

- GUI: 常駐とトレイ、画像プレビュー（透過はチェック柄背景）、コピー/貼り付け、右クリックメニュー
- 重い処理とシェル拡張を UI スレッドから切り離す
- ドライブごとのゴミ箱（別ドライブへのコピーを避ける）
- フォルダを開く既定アプリ / Win+E の置き換え
