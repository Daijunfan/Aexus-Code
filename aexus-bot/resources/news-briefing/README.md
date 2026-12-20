# Aexus news briefing export

Use the deployed PPT Master Python from the employee workspace. Plan the edition before drawing slides. Give each page one clear reading purpose. Keep headline, source, and window readable in the resulting deck.

## Prepare the brief

The brief keeps `edition`, `window`, `overview`, and `items`. Each story requires `title`, `summary`, `impact`, `source`, and an absolute HTTP(S) `url`. A short `topic` and `time` are optional. Keep the explanatory text distinct from any numbers or facts displayed separately.

The optional `theme` chooses one editorial style for this edition. Use `dispatch` for a concise bulletin, `field` for source images and scene reporting, and `analysis` for quantitative or research-heavy coverage. Choose an appropriate style for the current material and check the previous edition's design. Layout still varies by story.

The optional `pages` array is the content order. Each entry includes `layout`, one-based `items`, and an optional slide `title`. The exporter plans pages when this array is omitted. Each story appears once. The cover precedes the content pages.

| Layout | Content that fits | Story fields |
| --- | --- | --- |
| `metrics` | One to three source-backed numbers with clear units | `metrics` array of `label` and `value` |
| `comparison` | Concrete dimensions that belong in an editable table | `evidence` array with up to three `label` and `value` rows |
| `timeline` | A chronological report or a documented process | `flow` array of two to four `label` and `value` steps |
| `photo` | A source image that provides the main evidence | `visual` with `file`, `credit`, and optional `url` |
| `story` | A substantive account that reads as a headline and prose | Standard story fields |
| `briefs` | Two or three short news items on the same page | Standard story fields for each item |

Use one of `metrics`, `evidence`, or `flow` on a story. A related source image can accompany a structured story. Merge short prose stories into a shared page and keep each title and source distinct. Named data, units, and source caveats carry more value than repeating prose to fill space.

For Aexus News images, use `channel.image` with the actual channel, post, and media IDs. Save the decoded image below the input brief directory and credit its role. The exporter preserves the full image in the allocated frame.

## Review the deliverable

```sh
python /path/to/news-briefing/render.py brief.json brief.pptx --ppt-master /path/to/ppt-master --preview-dir preview
```

The exporter automatically selects the platform CJK typeface (`PingFang SC` on macOS, `Noto Sans CJK SC` / `Source Han Sans SC` on Linux, overridable via `--font` or `AEXUS_BRIEFING_FONT`). Passing `--preview-dir` converts `brief.pptx` to PDF and PNG slide images (`slide-*.png`) using LibreOffice with an isolated user profile (safe for concurrent runs) and `pdftoppm`.

Open `brief.pptx` (or inspect every rendered `preview/slide-*.png`) at reading size. Compare the visual emphasis, story order, and density with the previous edition. Check each slide for readability, appropriate layout, intact source images and figures, and links beside the corresponding story. Adjust the brief, generate again, and reopen the revised file to see the result.

Upload only the deck you have opened and reviewed. If visual review is unavailable, deliver the text briefing and keep the presentation as a draft.
