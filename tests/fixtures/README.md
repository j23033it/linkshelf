# Public provider fixtures

Captured on 2026-10-26 using `User-Agent: linkshelf/0.1`. All accounts are
well-known public accounts. No user bookmarks or migration exports were read.
FxTwitter responses retain only fields needed by the parser; unrelated profile
biographies, counters and avatars are omitted. The vx response is a public post.
Tests never contact these services.

- `fx-thread.json`: `https://api.fxtwitter.com/2/thread/1002103360646823936`
  (Naval's public “How to Get Rich” thread, first window).
- `fx-long.json`: `https://api.fxtwitter.com/2/status/1889755723078443244`
  (Sam Altman's public OpenAI roadmap; `is_note_tweet=true`, full text in `text`).
- `fx-quote.json`: `https://api.fxtwitter.com/2/status/2113766354386084338`
  (OpenAI's public security update, containing `status.quote`).
- `fx-image.json`: `https://api.fxtwitter.com/2/status/2110442001749659890`
  (OpenAI's public European business report, containing `media.photos`).
- `vx-status.json`: `https://api.vxtwitter.com/i/status/1002103360646823936`
  (Naval, same root as the Fx thread).

The root thread response had 31 entries in `thread` (including the focal post).
Calling the last ID `1002107808202960896` returned an overlapping window of 41
entries, starting at the original root and ending at `1129483486081966080`.
There is no explicit completeness flag in these responses.

Additional synthetic test payloads exercise disconnected posts, foreign authors,
branches, tombstones, missing ancestors, fallback errors and Syndication.

- `fx-article.json` and `vx-article.json`: public post `https://x.com/sora_biz/status/2103443907598336160`, captured 2026-10-29 from `https://api.fxtwitter.com/2/status/2103443907598336160` and `https://api.vxtwitter.com/i/status/2103443907598336160`. Fields and blocks were reduced; the caption and a missing-entity atomic block are synthetic for coverage.
