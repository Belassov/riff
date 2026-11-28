/** Namespace `header`. */
import { p } from '../../types';

export const header = {
  tabs: {
    label: 'セクション',
    playlists: 'プレイリスト',
    playlistsTip: 'プレイリスト (Ctrl 1)',
    library: 'ライブラリ',
    libraryTip: 'ライブラリ (Ctrl 2) · もう一度押すとすべてのアルバム',
  },
  search: {
    tip: '曲、アルバム、コマンドを検索 (Ctrl K)',
    short: '検索',
    full: '曲、アルバム、コマンドを検索',
  },
  btn: {
    eq: 'イコライザー (Ctrl E)',
    layout: '外観：スタイル、テーマ、パネル (Ctrl Shift L)',
    mini: 'ミニプレーヤー (Ctrl M)',
    settings: '設定 (Ctrl ,)',
  },
  scan: {
    walking: 'ファイルを検索中',
    reading: 'タグを読み込み中',
    covers: 'カバー',
  },
  toast: {
    ready: p({ other: 'ライブラリの準備ができました：{n} 曲' }),
    grew: p({ other: 'ライブラリを更新しました：+{n} 曲 · 合計 {total} 曲' }),
    shrank: p({ other: 'ライブラリを更新しました：−{n} 曲 · 合計 {total} 曲' }),
    folderEmpty: 'このフォルダーには音楽が見つかりませんでした',
    unchanged: 'ライブラリは最新です。変更はありません',
    headphones: 'ヘッドホンで聴いていますか？ Riff で音を整えられます',
  },
};
