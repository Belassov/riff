# Translating Riff

Riff's UI text lives only in `src/i18n/locales/`. English (`en/`) is the source of truth for keys; Russian (`ru/`)
is complete and is the original UI language. Every other language may be partial: a missing key shows the
English text (per key, at runtime), so a half-done translation is never broken.

Supported languages (`src/i18n/langs.ts`): `en`, `ru`, `uk`, `de`, `es`, `fr`, `pt-BR`, `zh-CN`, `ja`.

## Files

```
src/i18n/locales/
  en/index.ts        all namespaces of English (bundled with the app) — `Messages = typeof en`
  en/<ns>.ts         one file per namespace: common, app, backend, settings, headphones, listening, overlays,
                     eq, playlist, sidebar, library, smart, dupes, stats, player, startup, whatsnew, header, spotify
  ru/…               same layout, complete
  <code>/index.ts    every other language: `const messages: Locale = { … }; export default messages;`
```

A translation is one object with the same nesting as English. Put it all in `<code>/index.ts`, or mirror the
English layout (`<code>/settings.ts` … imported by `<code>/index.ts`) — both work; mirroring is easier to review.
Copy the English namespace file, keep every key and the nesting, replace the strings. Never add keys that English
does not have, never rename keys. Comments in the English files explain context — read them.

Each locale is a lazy chunk: only the active language is loaded.

## Placeholders

`{name}` is filled in by the code: keep every placeholder of the English string, exactly as written (you may move
it inside the sentence). Numbers are formatted for your language automatically (`{n}` 7842 → «7 842», «7.842»).
Some placeholders are filled with UI elements (a key badge, a bold name) — they look the same, just keep them.

## Plurals

A plural message is `p({ … })` (import `p` from `../../types`). The count is always `{n}`. Give the forms your
language uses (CLDR / `Intl.PluralRules`); `other` is always required:

| Language | Forms |
|---|---|
| en, de | `one`, `other` |
| es | `one`, `many` (1 000 000 …, same text as `other`), `other` |
| fr, pt-BR | `one` (0 and 1), `many` (1 000 000 …, same text as `other`), `other` |
| ru, uk | `one` (1, 21, 31 …), `few` (2–4, 22–24 …), `many` (0, 5–20, 25 …), `other` (fractions) |
| zh-CN, ja | `other` only |

```ts
tracks: p({ one: '{n} Titel', other: '{n} Titel' }),          // de
tracks: p({ other: '{n} 首曲目' }),                              // zh-CN
tracks: p({ one: '{n} трек', few: '{n} треки', many: '{n} треків', other: '{n} трека' }), // uk
```

`npx vitest run src/i18n` checks every locale: only English keys, the same placeholders, the plural forms your
language needs.

## Style

- Short, plain, friendly. Sentence case («Output device», not «Output Device»). No exclamation marks.
- Labels as in native Windows / music apps in your language (Windows Settings, Media Player, foobar2000,
  MusicBee, Apple Music). Use the Windows terms for Windows things (tray, taskbar, notifications).
- Hints are one line. Buttons are verbs.
- Terms: `src/i18n/GLOSSARY.md` — translate each term once and reuse it. Names stay as they are: Riff, AutoEQ,
  Spotify, Discord, Windows, WASAPI, ReplayGain, LUFS, FLAC, style names (Kinetic, Riso …), key names (Ctrl, Shift).
- Units: your language's convention (a space before «%» in de / fr / ru; «24-bit» vs «24 Bit» …) — see
  `common.unit` in `en/common.ts`.
- `kw` / `…Kw` strings are search keywords (settings search, command palette), not shown: your words + keep the
  English technical words (wasapi, replaygain, eq …). The palette always searches the English titles as well.
- `common.lang.*`: «System default» etc. Language self-names in `langs.ts` are never translated.
- Display headings use `text-transform: uppercase` in some styles — write normal case.
- Long words (German) are fine: the layout ellipsizes or wraps; don't shorten the meaning.

## Backend strings

Namespace `backend` is shown by the Rust side (tray menu, Windows notifications, taskbar buttons, dialog titles,
error messages). Translate it like any other namespace; the UI sends it to the backend.

## Check your work

```
npx vitest run src/i18n          # keys, placeholders, plural forms
npx tsc --noEmit -p .            # the object has the right shape
npm run dev                      # http://localhost:1420/?lang=<code> — the browser mock pretends the OS language
```
In the app: Settings → System → Language.

## Adding a language

1. `src/i18n/langs.ts`: `{ code, name }` (name in the language itself) + the primary-subtag mapping in `BY_PRIMARY`.
2. `src/i18n/locales/<code>/index.ts` (start with `{}`).
3. If its script needs glyphs the bundled fonts lack: Cyrillic / Latin are covered; CJK falls back to system fonts
   per `lang` (`--cjk` in `src/styles/tokens.css`). Other scripts: add a `:root:lang(xx){--cjk:…}` fallback.
4. Rust plural rules for counted backend strings: `plural_category` in `crates/riff-core/src/i18n.rs`.
