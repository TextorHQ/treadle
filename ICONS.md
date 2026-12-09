# Icons

Treadle is a Textor product. It wears the Textor brand and has one mark of its own, the treadle, drawn in the style of the Textor needle and Mordant's drop. Colours, faces and sizes come from Loom, the design system Textor and its projects share: [TextorHQ/loom](https://github.com/TextorHQ/loom), with docs at [loom.textorhq.com](https://loom.textorhq.com).

## The mark

A treadle is the pedal under a loom. Press it and the threads tied to it lift out of the cloth, and only those. Treadle does that for a company: the roles a person holds decide what opens for them.

The mark is a treadle lifting one piece of cloth. Put it beside Textor's needle and Mordant's drop and the three read as one family: the same cloth, and a different thing passing through it.

- Grid: 64 by 64, the needle's grid. The paths are in `design/logo/treadle.json`.
- The cloth is the needle's own: two pieces 21 wide on the line 36 to 46.
- The stem is 14 wide, the needle's width, with a gap of 4 to each piece of cloth.
- The piece the treadle lifts is the 22 missing from the line, raised to 8 to 18. The pedal is 36 wide and 8 tall, 4 under the cloth.
- Corners are softened by 1.2, as the needle's are, so the mark sits well beside Fraunces.
- The mark is `ink` on `paper`, and `paper` on `ink`. It takes no other colour.
- Under 24 pixels use the heavier treadle, `compact` in the same file. It is the one in the favicon.
- No outline, shadow or gradient.
- Keep the width of the stem clear on each side.

## The name

"Treadle" in Fraunces SemiBold, outlined. The outline is stored in `design/logo/wordmark.json`, so the logo loads no font.

The logo has the geometry of Textor's own lockup, as Mordant's does: the mark to the left, the name to the right, the same sizes and the same gap. The name is one colour, the mark's.

## Files

`npm run logo` in `site/` writes all of these from Loom's colours. The docs workflow fails when they are stale.

| File | Use |
| --- | --- |
| `design/logo/mark.svg`, `mark-dark.svg` | The treadle, for light and for dark paper |
| `design/logo/mark-ink.svg` | The treadle in `currentColor` |
| `design/logo/lockup.svg`, `lockup-dark.svg` | The treadle with the name, for light and for dark paper |
| `design/logo/lockup-ink.svg` | The treadle with the name in `currentColor` |
| `design/logo/favicon.svg`, `site/public/favicon.svg` | Favicon. An ink square with the heavier treadle in paper |
| `design/logo/app-icon.svg`, `app-icon-tinted.svg` | App icon and avatar, 1024 square |
| `site/public/logo.svg`, `logo-dark.svg`, `site/src/assets/logo.svg`, `logo-dark.svg` | The logo in the site's header and in the docs' top bar |
| `site/public/mark.svg`, `mark-dark.svg` | The treadle that ends the front page's rail |

## Fonts

The site ships three font files, the same ones the Textor site and Mordant ship: Fraunces 600, and Hanken Grotesk 400 and 600. Both faces are under the SIL Open Font License. The licence texts sit beside the files.

## Do not

- Redraw, recolour or tilt the treadle.
- Use the Textor needle or Mordant's drop as Treadle's mark.
- Put the mark inside a circle or a rounded square. The app icon's corners belong to the system.
- Set the name in another face.
